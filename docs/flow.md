# 扫码登录完整链路

一次完整的扫码登录 = **取二维码 → 人扫 → 取小程序 code → 注销 QQ → 清库重启**。
本文按这条线把每个环节的代码位置、状态变化、超时和失败分支串起来。

接口字段的细节见 [api.md](api.md)，部署见 [deployment.md](deployment.md)，常见故障见 [troubleshooting.md](troubleshooting.md)。

## 1. 组件与端口

```
 面板 / 调用方
      │  X-API-Signature
      ▼
 qq-miniapp-auth  :8787  ──────────►  bridge  :9010  ──────────►  OpenAuth 插件
      │                                   │                            │
      │                                   └──── OneBot :3000 ◄─────────┤
      └──────────── WebUI :6099 ◄──────────────────────────────────────┘
                                    NapCat（内含 QQNT）
      ▲
      │  写 data/trigger/revive
 qr-watchdog（宿主机 systemd）──► docker stop/start napcat + 清 data/qq
```

| 组件 | 位置 | 职责 |
|---|---|---|
| 调用方 | 农场面板 / 任意客户端 | 展示二维码、轮询状态、发起取码 |
| 本服务 | `src/server.js` → `src/http/api-routes.js` | 对外 4 个接口、签名校验、工作流锁 |
| bridge | `src/bridge/server.js` → `src/bridge/sessions.js` | 把 OpenAuth 包成「异步任务 + 轮询」 |
| OpenAuth 插件 | `deploy/docker/napcat/plugin/index.mjs` | 调 `NodeIKernelLoginService` 签出 code |
| NapCat WebUI | `:6099/api` | `QQLogin/*`：刷新码、取码图、查登录态、注销 |
| NapCat OneBot | `:3000` | `get_login_info`，取到当前登录的 uin / 昵称 |
| qr-watchdog | `deploy/systemd/qr-watchdog.sh` | 消费触发文件清库重启；探针发现内核假死时重启容器 |

## 2. 三条不变量

这三条决定了后面所有"多余"的判断：

1. **一个 NapCat 同时只能挂一个 QQ**，所以整条链路被一把全局锁串起来，第二个人只能排队（`WORKFLOW_BUSY`）。
2. **不需要预先登录**。NapCat 启动后停在 `waiting_qrcode`，二维码是每次请求现刷新出来的（`RefreshQRcode` → `GetQQLoginQrcode`）。
3. **code 与注销绑定**。`publicTask()` 只在这一条同时成立时才把 `code` 放进响应：

   ```js
   code: !login && task.status === "success" && task.logoutStatus === "success" ? task.code : undefined
   ```

   也就是说调用方看到 `code` 的那一刻，QQ 已经从 NapCat 上摘下来了。

## 3. 主链路

### Step 1｜取二维码

`POST /api/qq/login/qrcode` → `src/services/login.js` `loginStart()`

1. `makeId()` 生成本次 `ownerKey`，代表「这一个使用者的这一轮」。
2. `ensureLogoutRecovery()`：如果上一轮注销失败（`logoutRecoveryRequired`），先补注销。补不上直接 503 `LOGOUT_REQUIRED` —— 宁可挡住新人，也不能两个人共用一个 QQ 会话。
3. `expireWorkflowIfNeeded()`：锁还活着就 409 `WORKFLOW_BUSY`，并把 `phase` / `expiresAt` / `retryAfterMs` 一起返回，前端可以算出还要等几秒。
4. `acquireWorkflow(ownerKey)` 拿锁，`phase=login`，`expiresAt=now+120s`。
5. 刷新二维码，**限时 3 秒**：

   ```js
   await Promise.race([webUiCall("/QQLogin/RefreshQRcode"), timeout(3000)])
   ```

   超时就放弃刷新，直接读现有码。这样做是因为登录服务未就绪时该接口会卡满 12 秒上游超时，正好顶爆前端 10 秒的 axios 超时。
6. `GetQQLoginQrcode` 拿到值，`pickQrValue()` 兼容 `qrcode / qrCode / qrUrl / image / base64` 等字段，`makeQrImage()` 再统一成 `data:image/png;base64`：

   | 上游给的东西 | 处理 |
   |---|---|
   | 已经是 `data:image/*` | 原样返回 |
   | 裸 base64（长度 > 128） | 补前缀 |
   | 文本 / http 链接 | 本地用 `qrcode` 渲染成 280px PNG |

7. 返回 `{ok:true, task:{id, status:"waiting_scan", qrImage, expiresAt}}`。

**降级路径**（`isWebUiConfigured()` 为假时）：读 NapCat 落盘的 `qrcode.png`（`napcat-file` 模式）；连这个都没有就用 OneBot 的 `get_login_info` 探测是否已登录（`onebot` 模式），都不行抛 502 并提示该配 `NAPCAT_WEBUI_TOKEN`。

### Step 2｜轮询扫码状态

`POST /api/qq/login/status` → `loginStatus()`

每次调用先 `expireTaskIfNeeded()`（超 120 秒自动 cancel），然后 `CheckLoginStatus`，把结果丢给 `applyLoginStatus()` 做归并。这一步是整条链路最"啰嗦"的地方，因为 NapCat 不同版本返回的字段名不一致：

| 语义 | 认的字段 / 关键词 |
|---|---|
| 过期 | `status=expired/timeout`，或文案含「二维码已过期 / 失效」 |
| 取消 | `cancelled / isCancelled / userCancelled`，或文案含「取消 / 拒绝」 |
| 已扫码 | `scanned / isScanned / qrcodeScanned`，或「已扫码 / 待确认」 |
| 已确认 | `confirmed / authorized`，或 `status=confirmed/success`、`isLogin=true` |

归并规则是**只前进不后退**（`task.scanned = task.scanned || scanned`），避免某一轮上游返回不稳定把状态打回去。

登录成功的瞬间做两件事：

- `GetQQLoginInfo` 补上 `uin` / 昵称（展示用）；
- 把锁切到 `awaiting_code`，并设一个**一次性**截止时间：

  ```js
  if (workflow.phase !== "awaiting_code" || !workflow.codeWaitUntil) {
    workflow.codeWaitUntil = Date.now() + 45_000;
    workflow.expiresAt = workflow.codeWaitUntil;
  }
  ```

  只设一次、后续轮询不再续期。否则前端一直轮询会把锁永远续下去，别人永远看到繁忙。

上游报错时**不抛错**，保持 `pending` 等下一次轮询 —— 扫码过程中 `get_login_info` 被拒是正常现象，不能因此判失败。

### Step 3｜取小程序 code

`POST /api/qq/miniapp/code` → `miniappStart()` + `waitForMiniappTask()`

前置校验按顺序：

1. `appId` 必须是 3–128 位 `[A-Za-z0-9_-]`；
2. `taskId` 必须是存在的 `napcat-login` 任务，否则 409 `TASK_EXPIRED`；
3. `requireWorkflowOwner()`：必须还是这把锁的主人，否则 `WORKFLOW_BUSY`；
4. 再调一次 `loginStatus()` 确认 `status === "success"`，否则 409 `LOGIN_REQUIRED`。

然后 `POST bridge /api/miniapp/login/start`。bridge **立刻返回 `taskId`**，真正的授权在后台跑：

```
bridge 后台：
  get_login_info (15s 超时) ──► 没有 uin → 409 → 会话标 login_required
        │
        └─► OpenAuth 插件（45s 超时）──► code + openId
```

主服务这边 `waitForMiniappTask()` 每 **250ms** 轮询一次 `GET /api/miniapp/login/status/:id`，最长等到任务 TTL（120 秒），超时就 `cancelTask(..., {expired:true})`。

同一轮工作流里重复请求会**复用**已有任务（`workflow.miniappTaskId` + 同 `appId`），不会重复打插件。

`result.code` 存在即视为 `success`；插件报成功但没有 code，会被改判 `failed`（"Bridge reported success without an authorization code"）。

### Step 4｜注销 QQ

`finalizeMiniappTask()` → `requestNapcatLogout()`（`src/services/release.js`）

1. 先 `CheckLoginStatus`，如果 `isLogin === false`，直接返回 `{loggedOut:true, method:"already-logged-out"}`。**这是为了不卡死锁**：QQ 本来就没登录时，注销接口必然报错，把报错当真会让锁永远释放不掉。
2. 否则 `POST bridge /api/qq/logout` → 插件走 `NodeIKernelLoginService.offline`。
3. 注销后再查一次状态：
   - `isLogin !== true` → 干净，`workerRestarted:false`；
   - 仍为 true → 只记 `staleLoginFlag:true` 并打日志，**不重启 worker**。

   代码注释写得很清楚：

   > 不调用 `/QQLogin/RestartNapCat`：它会重启整个 NapCat，重启后登录服务经常停在 `loginPhase=offline`，此后所有扫码都报 `QRCode Get Error`。

4. 注销成功 → `requestGatewayRevive("miniapp-completed")`，往 `NAPCAT_TRIGGER_DIR/revive` 写一行触发文件（容器内没有 Docker 权限，只能这样通知宿主机）。
5. `releaseWorkflow()` 释放锁，任务移出内存表。

注销失败则 `logoutStatus=failed`、`logoutRecoveryRequired=true`，锁不释放，下一个请求会被 `ensureLogoutRecovery()` 挡住 —— 由人工或下一次补注销兜底。

### Step 5｜清库重启（宿主机）

`qr-watchdog.sh` 每 10 秒看一次触发文件，有就执行 `revive()`：

```
停 NapCat → 等 3s → mv data/qq → data/qq_trash_<时间戳>
          → 启动 NapCat → 最多等 60s 直到 /webui 可访问
```

为什么要清库：NapCat 注销后 WebUI 的 `isLogin` 标记会残留，取码接口一直返回 `QQ Is Logined` 且不会自愈，只能把 QQ 数据目录整体换掉。代价是磁盘上会堆 `qq_trash_*`，需要定期清（每个几百 MB）。

冷却：触发式 revive `TRIGGER_COOLDOWN=30s`，探针式 `COOLDOWN=180s`。

### 兼容接口｜`POST /api/qq/reinit`

农场面板的「初始化扫码」按钮仍会经 core 调到这个旧接口，实现在 `src/http/api-routes.js`，字段语义与旧版保持一致：

- **WebUI 能响应**：清空任务表 / 工作流 / 凭证缓存，尝试刷新二维码（限时 3 秒），返回
  `{mode:"soft", ok:true, coreReady, isLogin, loginPhase, needsHostLogin, elapsedMs}`；
- **WebUI 无响应**：写 `trigger/revive` 交给看门狗，立即返回
  `{mode:"hard", ok:false, coreReady:false, restarting:true, retryAfterMs:60000, message}`，HTTP 请求不等重启完成。

农场 core 拿到结果后无论 `ok` 真假都会返回 `200 {ok:true, data:result}`，所以这里必须保证字段齐全，而不是只返回 `ok`。

## 4. 三个状态机

**napcat-login**（内部 `status` → 对外 `status`）

| 内部 | 对外 | 进入条件 |
|---|---|---|
| `pending` | `waiting_scan` | 刚创建，或上游还没识别到扫码 |
| `scanned` | `scanned` | 已扫，等手机确认 |
| `success` | `confirmed` | `isLogin=true` 或确认类字段为真 |
| `cancelled` | `cancelled` | 用户取消 / 上游拒绝 |
| `expired` | `expired` | 二维码过期，或任务超 120s |
| `failed` | `failed` | 上游持续报错 |

**miniapp-login**：`pending → success | login_required | failed | expired | cancelled`

**workflow**：`login → awaiting_code（45s 固定窗口）→ miniapp → 释放`

锁的释放有五个出口：取码成功注销后、任务过期、用户取消、`awaiting_code` 窗口到期、补注销成功。

## 5. 参数表

| 参数 | 默认 | 作用 |
|---|---|---|
| `TASK_TTL_MS` | 120s | 任务（二维码）有效期 |
| `CODE_WAIT_TTL_MS` | 45s | 登录成功后等取码的固定窗口 |
| `WORKFLOW_TTL_MS` | 120s | 全局锁 TTL，每次操作会续期 |
| `UPSTREAM_TIMEOUT_MS` | 12s | 单次 WebUI / OneBot 调用超时 |
| 刷新二维码预算 | 3s（硬编码） | 超过就放弃刷新，直接读现有码 |
| `BRIDGE_TASK_TTL_MS` | 120s | bridge 侧授权会话有效期 |
| `NAPCAT_OPEN_AUTH_TIMEOUT_MS` | 45s | 插件签 code 超时 |
| `get_login_info`（bridge 内） | 15s | 判断"当前有没有登录" |
| 取码轮询间隔 | 250ms（硬编码） | `waitForMiniappTask` |
| `INTERVAL` / `PROBE_INTERVAL` | 脚本默认 10s / 60s，systemd unit 覆盖为 20s / 60s | 看门狗巡检 / 取码探针频率 |
| 探针失败阈值 / 冷却 | 脚本默认 2 次 / 180s，systemd unit 覆盖为 3 次 / 600s | 触发 `docker restart napcat` |
| `TRIGGER_COOLDOWN` | 脚本默认 30s，systemd unit 覆盖为 60s | 两次 revive 的最小间隔 |

> 线上以 `deploy/systemd/napcat-watchdog.service` 里的 Environment 为准；脚本默认值只在直接跑 `qr-watchdog.sh` 时生效。

## 6. 自愈的三层

| 层 | 触发 | 动作 | 影响面 |
|---|---|---|---|
| L1 任务级 | 任务过期、用户取消、注销失败 | `cancelTask` 清任务并尽量注销；失败则置 `logoutRecoveryRequired` | 只影响当前这一轮 |
| L2 网关级 | 取码遇到残留 `isLogin`（`GATEWAY_REVIVING`）或取码成功注销后 | 写 `trigger/revive` → 看门狗清 `data/qq` 并重启 NapCat | 全部扫码能力中断 30–60s |
| L3 探针级 | 探针连续 2 次拿到 `QRCode Get Error`（进程活着但内核假死） | `docker restart napcat`，**不清数据目录** | 容器重启，QQ 数据保留 |

L3 特意不擦目录：`mv` 正在运行的 QQ 数据目录会让 QQNT 指向一个已改名的旧路径，比不修更糟。擦目录只发生在 L2。

探针有三道前置判断，避免误伤正在扫码的用户：

- `/api/health` 里 `workflowBusy:true` → 输出 `busy`，不计失败；
- `CheckLoginStatus` 返回 `isLogin:true` → 输出 `logined`，这不是故障；
- 缓存的 Credential 失效（`code:-1`）→ 丢弃缓存重新登录，避免"盲着"巡检。

## 7. 排障入口

**先看 `/api/health`**

| 字段 | 为 false 说明 |
|---|---|
| `napcatConfigured` | 没配 `NAPCAT_API_URL` |
| `webUiConfigured` | 没配 token，或 `webui.json` 找不到 → 取码会降级 |
| `qrFileConfigured` | 落盘 `qrcode.png` 不存在（只在降级模式才重要） |
| `bridgeConfigured` | 没配 `BRIDGE_URL` → 取 code 必然 503 |
| `workflowBusy` | 有锁没释放，看 `workflowPhase` 和 `workflowExpiresAt` |
| `logoutRecoveryRequired` | 上次注销失败，新请求会被挡 |

**日志关键字**

| 日志 | 含义 |
|---|---|
| `[auth] req POST /api/...` | 入站请求（轮询和 health 不打） |
| `[webui] credential rejected, re-authenticating once` | Credential 被作废，正在重登 |
| `[auth] stale QQ session detected while starting login` | 取码失败且检测到旧会话，正在先注销 |
| `[auth] logout left stale login flag, worker restart skipped` | 注销后标记残留（正常告警，不是故障） |
| `[auth] requested gateway revive` | 已写触发文件，等看门狗 |
| `[bridge] opauth code length=32` | 插件正常签出 code |
| `[auth] miniapp/code ->` | 取码接口的最终响应体 |
| `qr probe failed consecutive=N` | 探针连续失败，到 2 次会重启容器 |

**直接判定内核死活**（不经过业务代码）：

```bash
# 用 token 换 Credential
hash=$(printf '%s.napcat' "$TOKEN" | sha256sum | cut -d' ' -f1)
curl -s -X POST http://127.0.0.1:6099/api/auth/login \
     -H 'Content-Type: application/json' -d "{\"hash\":\"$hash\"}"
# 带返回的 Credential 查状态
curl -s -X POST http://127.0.0.1:6099/api/QQLogin/CheckLoginStatus \
     -H "Authorization: Bearer $CRED" -H 'Content-Type: application/json' -d '{}'
```

判读：

- `isLogin:false` + `GetQQLoginQrcode` 能出码 → 内核正常，只是没人登录；
- `GetQQLoginQrcode` 返回 `QRCode Get Error` → 内核假死，等 L3 探针，或手动 `docker restart napcat`；
- 返回 `QQ Is Logined` 但又没真登录 → 残留标记，需要 L2 清库。

## 8. 已知限制

- **单实例**。锁和任务表都在进程内存里（`store/workflow.js`、`store/tasks.js`），起两个副本等于两把锁，会互相踩。要水平扩展得先把状态外置。
- **进程重启丢任务**。重启后前端手里的 `taskId` 全部失效，只能重新取码。
- **注销失败会挡人**。`LOGOUT_REQUIRED` 是有意为之：补注销不成功就不放新人进来。
- **L2 会踢掉 NapCat 上所有 QQ**。如果同一个 NapCat 还挂着别的业务号，清库重启会一并断开。
- **二维码 120 秒**。扫完不确认也算过期，需要 `{refresh:true}` 换码。
- **依赖本机时钟**。所有 TTL 都是 `Date.now()`，容器时间漂移会导致任务提前过期。
