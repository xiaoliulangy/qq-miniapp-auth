# qq-miniapp-auth

NapCat 扫码登录 + 小程序 OpenAuth 取 code 的中间服务。给 QQ 农场面板提供「扫码登录 → 拿 code → 注销」这一整条链路。

```
农场面板 ──► qq-miniapp-auth :8787 ──► bridge :9010 ──► NapCat :6099 ──► QQNT
                    │                                        │
                    └──────────► OneBot :3000 ◄──────────────┘
```

- **不需要预先登录一个 QQ 号**。NapCat 启动后停在 `waiting_qrcode`，面板请求二维码时现取。
- 同一时刻只服务一个 QQ 号：全局互斥锁 + 固定取码窗口，避免两个人共用一个会话。
- 取到 code 后立刻注销 NapCat 上的 QQ，并让宿主机看门狗清库重启，保证下一位用户拿到干净的码。

从请求二维码到清库重启的每一步（含状态机、超时、自愈分层、排障入口）见 [docs/flow.md](docs/flow.md)。

## 目录结构

```
src/
├── server.js              # 扫码 API 入口(:8787)
├── bridge/server.js       # OpenAuth 转发入口(:9010)
├── config.js              # 全部环境变量
├── http/                  # 路由 / 签名 / 响应体
├── napcat/                # NapCat 客户端：WebUI、OneBot、二维码、登录态解析适配器
├── services/              # 业务：登录、取码、注销释放
├── store/                 # 任务表、全局工作流锁、会话快照/重置入口
└── lib/codes.js           # 对外错误码单一来源（面板按 code 判断）
deploy/
├── docker/                # 一体化 compose（NapCat + 本服务）
└── systemd/               # 原生进程 + 自愈看门狗
docs/                      # API 契约、完整链路、部署、排障
test/                      # node:test 用例（含 mock 上游的端到端）
```

## 快速开始

本地跑（NapCat 已在别处运行）：

```bash
cp .env.example .env       # 填 NapCat 地址与 token
npm ci
npm start                  # 同时起 :8787 与 :9010
```

单独起某个进程：

```bash
npm run start:web          # node src/server.js
npm run start:bridge       # node src/bridge/server.js
```

容器化部署（连 NapCat 一起）：

```bash
cd deploy/docker
cp .env.example .env       # 填 WEBUI_TOKEN / OneBot token / 签名密钥
mkdir -p data/{qq,config,plugins,trigger}
cp -r napcat/plugin data/plugins/qq-miniapp-openauth
docker compose up -d --build
```

完整步骤见 [docs/deployment.md](docs/deployment.md)。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查（无需签名） |
| POST | `/api/qq/login/qrcode` | 生成二维码 |
| POST | `/api/qq/login/status` | 轮询扫码状态，`{refresh:true}` 换码 |
| POST | `/api/qq/miniapp/code` | 取小程序 code（阻塞到出结果） |
| POST | `/api/qq/logout` | 主动注销并释放 |
| POST | `/api/qq/reinit` | 兼容农场面板「初始化扫码」：轻量重置或触发看门狗 |

除 `/api/health` 外都需要请求头 `X-API-Signature: <API_SIGNING_SECRET>`。
**错误也返回 HTTP 200**，靠 body 里的 `ok` / `code` 判断 —— 详细契约见 [docs/api.md](docs/api.md)。

## 环境变量

完整清单和默认值见 `.env.example`。最关键的几项：

| 变量 | 说明 |
|---|---|
| `NAPCAT_WEBUI_API_URL` / `NAPCAT_WEBUI_TOKEN` | 取二维码、查登录态 |
| `NAPCAT_API_URL` / `NAPCAT_TOKEN` | OneBot，查当前账号信息 |
| `NAPCAT_OPEN_AUTH_PLUGIN_URL` / `_TOKEN` | 小程序 OpenAuth 插件 |
| `BRIDGE_URL` / `BRIDGE_TOKEN` | 内部 bridge |
| `API_SIGNING_SECRET` | 面板调用本服务的签名 |
| `NAPCAT_TRIGGER_DIR` | 自愈触发文件目录（默认 `/trigger`） |
| `NAPCAT_QR_STRATEGY` | 取码策略：`auto`（默认，WebUI 优先）/ `webui` / `file`，排障时可强制锁定路径 |

> `.env` 含真实密钥，已在 `.gitignore` 中，不要提交。

## 环境要求

- Node.js >= 20（用到内置 `fetch` 与 `AbortSignal.timeout`）
- NapCat 4.18.x + `qq-miniapp-openauth` 插件 + 可用的 QQNT

## 排障

扫码不出码、登录卡住、`WORKFLOW_BUSY` 等常见现象见 [docs/troubleshooting.md](docs/troubleshooting.md)。

## 测试

```bash
npm test        # 25 个用例，含 mock 上游的完整链路
```

测试不依赖真实 QQ / NapCat，可在 CI 直接跑。
