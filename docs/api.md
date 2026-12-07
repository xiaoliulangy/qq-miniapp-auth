# API 契约

本文只讲字段。接口在整条链路里的位置、状态机与超时见 [flow.md](flow.md)。

## 通用约定

- 除 `/api/health` 外，所有接口都要求请求头：

  ```
  X-API-Signature: <API_SIGNING_SECRET>
  ```

- **错误也返回 HTTP 200**，调用方必须读 body：

  | 字段 | 含义 |
  |---|---|
  | `ok` | `true` 表示成功 |
  | `code` | 机器可读的错误码 |
  | `error` | 可展示给用户的文案 |
  | `status` | 任务状态（部分接口） |
  | `task` | 任务快照（登录相关接口） |

- 签名不对时不返回 401，而是：

  ```json
  { "ok": false, "code": "SIGNATURE_REQUIRED", "error": "X-API-Signature header is required" }
  { "ok": false, "code": "INVALID_SIGNATURE", "error": "Invalid API signature" }
  ```

  （历史原因：老面板只判断 `ok`，改 401 会让它弹登录框。）

## 任务对象

```json
{
  "id": "3f2a...",
  "type": "qq-login",
  "status": "waiting_scan",
  "qrUrl": "https://...",
  "qrImage": "data:image/png;base64,...",
  "scanned": false,
  "confirmed": false,
  "cancelled": false,
  "logoutStatus": null,
  "released": false,
  "error": null,
  "expiresAt": 1767225600000
}
```

`status` 取值：

| 值 | 含义 |
|---|---|
| `waiting_scan` | 二维码已出，等待扫码 |
| `scanned` | 已扫码，等待手机上确认 |
| `confirmed` | 登录成功 |
| `cancelled` | 已取消 |
| `expired` | 二维码过期 / 任务超时 |
| `failed` | 上游报错 |

`type` 为 `miniapp-code` 时，`status` 还会出现 `login_required`、`success`，并且成功后带 `code`。

## 接口

### GET /api/health

无需签名。

```json
{
  "ok": true,
  "napcatConfigured": true,
  "webUiConfigured": true,
  "qrFileConfigured": false,
  "bridgeConfigured": true,
  "workflowBusy": false,
  "workflowPhase": null,
  "workflowExpiresAt": null,
  "logoutRecoveryRequired": false
}
```

`workflowBusy=true` 时其他人请求会拿到 `WORKFLOW_BUSY`。

### POST /api/qq/login/qrcode

生成一张新二维码，占用全局工作流锁。

请求体：无（可为空）。

```json
{
  "ok": true,
  "task": { "id": "...", "status": "waiting_scan", "qrImage": "data:image/png;base64,..." }
}
```

可能出现的错误码：

| code | 场景 | 建议处理 |
|---|---|---|
| `WORKFLOW_BUSY` | 别人正在扫码 | 读 `task.expiresAt` 提示等待 |
| `GATEWAY_REVIVING` | NapCat 登录标记残留，已触发清库 | 60 秒后重试 |

### POST /api/qq/login/status

```json
{ "taskId": "3f2a...", "refresh": false }
```

`refresh: true` 时会先换一张新码（复用同一个 `taskId`）。

返回 `{ ok, task }`。任务已过期返回 `ok:false, code:"TASK_EXPIRED"`。

轮询建议 1.5–2 秒一次，不要超过二维码有效期（`TASK_TTL_MS`，默认 120 秒）。

### POST /api/qq/miniapp/code

阻塞直到出结果（内部轮询 bridge），最长 `TASK_TTL_MS`。

```json
{ "appId": "wx1234567890", "taskId": "3f2a..." }
```

成功：

```json
{ "ok": true, "code": "0a1b2c...", "nickname": "小明" }
```

失败：

| code | 含义 |
|---|---|
| `LOGIN_REQUIRED` | QQ 还没扫码成功 |
| `TASK_EXPIRED` | 登录任务过期 |
| `MINIAPP_FAILED` | 插件取 code 失败（`error` 里有原因） |
| `LOGOUT_FAILED` | 取到 code 但注销失败，服务已标记待恢复 |

**只有 `ok:true` 时才说明 code 可用**：此时 QQ 已从 NapCat 下线，code 不会与他人冲突。

### POST /api/qq/logout

```json
{ "taskId": "3f2a..." }
```

取消任务并注销 NapCat 上的 QQ。返回 `{ ok: true }`。

### POST /api/qq/reinit

兼容农场面板「初始化扫码」。WebUI 能响应时做轻量重置；不能响应时写触发文件交给看门狗，不等重启。

```json
{ "mode": "soft", "ok": true, "coreReady": false, "isLogin": false,
  "loginPhase": "waiting_qrcode", "needsHostLogin": true, "elapsedMs": 78 }
{ "mode": "hard", "ok": false, "restarting": true, "retryAfterMs": 60000,
  "message": "QQ 内核无响应，已触发自愈，请约 1 分钟后重试取码" }
```

农场 core 拿到结果后统一返回 `200 {ok:true, data:result}`，所以本接口只保证字段齐全，不依赖 `ok` 的真假。

## bridge 内部接口（:9010，不对外）

由 `qq-miniapp-auth` 调用，需要 `Authorization: Bearer <BRIDGE_TOKEN>`（`/health` 除外）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 存活 + 上游地址 |
| POST | `/api/miniapp/login/start` | `{appId}` → `{taskId, status}`，后台异步授权 |
| GET | `/api/miniapp/login/status/:taskId` | 轮询授权结果 |
| POST | `/api/miniapp/login/cancel/:taskId` | 取消 |
| POST | `/api/qq/logout` | 调插件注销 QQ |

## 错误码总表

> **调用方只按 `code` 判断错误类型，不要用正则匹配 `error` 文案。** 文案可能调整、
> 也可能因版本变化含关键字（历史上 `WORKFLOW_BUSY` 的文案含 "NapCat" 被误判成内核故障）。
> 全部 code 的单一来源见 `src/lib/codes.js`，本表与之一致。

| code | HTTP | 说明 |
|---|---|---|
| `SIGNATURE_REQUIRED` | 200 | 缺签名头 |
| `INVALID_SIGNATURE` | 200 | 签名不匹配 |
| `WORKFLOW_BUSY` | 200(body) | 已有其他用户占用，读 `task.expiresAt` 等待 |
| `WORKFLOW_REQUIRED` | 200(body) | 未创建扫码任务 |
| `TASK_EXPIRED` | 200(body) | 任务不存在或已过期 |
| `LOGIN_REQUIRED` | 200(body) | 需要先扫码登录 |
| `LOGOUT_REQUIRED` | 200(body) | 上次注销失败，补注销完成前挡住新请求 |
| `LOGOUT_FAILED` | 200(body) | 注销失败，需人工介入 |
| `GATEWAY_REVIVING` | 200(body) | 已触发清库重启，约 1 分钟后重试 |
| `MINIAPP_FAILED` | 200(body) | 小程序授权失败，`error` 里有原因 |
