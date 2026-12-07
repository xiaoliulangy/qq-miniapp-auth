import dotenv from "dotenv";
import { numberEnv, trimSlash, parseSecrets } from "./lib/env.js";

dotenv.config();

const DEFAULT_SIGNING_SECRET = "qq-miniapp-auth-default-signing-secret";

const apiSigningSecret = process.env.API_SIGNING_SECRET || process.env.SIGNING_SECRET || DEFAULT_SIGNING_SECRET;

/**
 * 全部运行时配置集中在这里。
 * 字段名与旧版保持一致（外部脚本/测试可能直接读 config.xxx）。
 */
export const config = {
  // ---- HTTP 服务 ----
  host: process.env.HOST || "127.0.0.1",
  port: numberEnv("PORT", 8787),
  corsOrigin: process.env.CORS_ORIGIN || "same-origin",

  // ---- NapCat OneBot（:3000）----
  napcatApiUrl: trimSlash(process.env.NAPCAT_API_URL || "http://127.0.0.1:3000"),
  napcatToken: process.env.NAPCAT_TOKEN || "",

  // ---- NapCat WebUI（:6099/api，取二维码 / 查登录态）----
  napcatWebUiApiUrl: trimSlash(process.env.NAPCAT_WEBUI_API_URL || "http://127.0.0.1:6099/api"),
  napcatWebUiConfig: process.env.NAPCAT_WEBUI_CONFIG || "",
  napcatWebUiToken: process.env.NAPCAT_WEBUI_TOKEN || "",
  napcatWebUiCredential: process.env.NAPCAT_WEBUI_CREDENTIAL || "",

  // ---- 二维码图片兜底（NapCat 落盘的 qrcode.png）----
  napcatQrImagePath: process.env.NAPCAT_QR_IMAGE_PATH || "",

  // ---- 内部 bridge（:9010，OpenAuth 插件转发）----
  bridgeUrl: trimSlash(process.env.BRIDGE_URL || ""),
  bridgeToken: process.env.BRIDGE_TOKEN || "",
  bridgeMiniStartPath: process.env.BRIDGE_MINIAPP_START_PATH || "/api/miniapp/login/start",
  bridgeMiniStatusPath: process.env.BRIDGE_MINIAPP_STATUS_PATH || "/api/miniapp/login/status",
  bridgeMiniCancelPath: process.env.BRIDGE_MINIAPP_CANCEL_PATH || "/api/miniapp/login/cancel",
  bridgeLogoutPath: process.env.BRIDGE_LOGOUT_PATH || "/api/qq/logout",

  // ---- 取码策略 ----
  // auto   : 有 WebUI 走 webui-api，否则读落盘二维码/探测 OneBot（默认，与历史一致）
  // webui  : 只走 NapCat WebUI，配置缺失直接报错，不降级
  // file   : 只读 NapCat 落盘 qrcode.png，不调用 WebUI
  qrStrategy: (process.env.NAPCAT_QR_STRATEGY || "auto").trim().toLowerCase(),

  // ---- 任务时序 ----
  workflowTtlMs: numberEnv("WORKFLOW_TTL_MS", 2 * 60 * 1000),
  codeWaitTtlMs: numberEnv("CODE_WAIT_TTL_MS", 45 * 1000),
  taskTtlMs: numberEnv("TASK_TTL_MS", 2 * 60 * 1000),
  requestTimeoutMs: numberEnv("UPSTREAM_TIMEOUT_MS", 12_000),

  // ---- 安全 ----
  apiSigningSecret,
  miniappSecrets: parseSecrets(process.env.MINIAPP_SECRETS || "{}"),

  // ---- 网关自愈 ----
  // 扫码服务容器内没有 Docker 权限，只能写触发文件交给宿主机看门狗。
  triggerDir: process.env.NAPCAT_TRIGGER_DIR || "/trigger"
};

/**
 * 取码策略归一化：只接受 webui/file，其余（含默认 auto）按历史降级链处理。
 * 单独导出以便测试与运行共用同一份判定，避免复制逻辑漂移。
 */
export function resolveQrStrategy(value = config.qrStrategy) {
  return value === "webui" || value === "file" ? value : "auto";
}

/** 默认签名密钥泄露风险提示：仅告警，不阻断启动（保持向后兼容）。 */
export function warnInsecureDefaults(logger) {
  if (config.apiSigningSecret === DEFAULT_SIGNING_SECRET) {
    logger.warn("[config] API_SIGNING_SECRET 未设置，正在使用内置默认值，请在生产环境显式配置");
  }
}

/**
 * bridge 进程（:9010）自己的配置。
 * 与上面的 config 共用 BRIDGE_TOKEN，但语义不同：这里是「校验入站请求」，
 * config.bridgeToken 是「访问 bridge 时携带的 Bearer」。
 */
export const bridgeConfig = {
  host: process.env.BRIDGE_HOST || "127.0.0.1",
  port: numberEnv("BRIDGE_PORT", 9010),
  token: process.env.BRIDGE_TOKEN || "",
  napcatApiUrl: trimSlash(process.env.NAPCAT_API_URL || "http://127.0.0.1:3000"),
  napcatToken: process.env.NAPCAT_TOKEN || "",
  napcatPluginUrl: trimSlash(
    process.env.NAPCAT_OPEN_AUTH_PLUGIN_URL || "http://127.0.0.1:6099/plugin/qq-miniapp-openauth/api"
  ),
  napcatPluginToken: process.env.NAPCAT_OPEN_AUTH_PLUGIN_TOKEN || "",
  napcatTimeoutMs: numberEnv("NAPCAT_OPEN_AUTH_TIMEOUT_MS", 45_000),
  sessionTtlMs: numberEnv("BRIDGE_TASK_TTL_MS", 2 * 60 * 1000)
};
