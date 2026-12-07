import { CODE } from "../lib/codes.js";
import crypto from "node:crypto";
import { config } from "../config.js";

/** 需要 X-API-Signature 的路径（仅这些入口对外暴露敏感操作）。 */
const SIGNED_PATHS = new Set([
  "/api/qq/login/qrcode",
  "/api/qq/login/status",
  "/api/qq/login/status/",
  "/api/qq/miniapp/code",
  "/api/qq/logout"
]);

export function requiresApiSignature(pathname) {
  return SIGNED_PATHS.has(pathname);
}

/** 定长比较，避免按字节短路泄露签名长度/前缀。 */
function safeEqual(a, b) {
  const left = Buffer.from(String(a), "utf8");
  const right = Buffer.from(String(b), "utf8");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * 校验请求签名。
 * 失败时返回 `{ ok:false, code, error }`，路由层按 200 + 该对象返回（旧版契约，前端按 code 判断）。
 */
export function verifyApiSignature(request) {
  const received = String(request.headers["x-api-signature"] || "");
  if (!received) {
    return { ok: false, code: CODE.SIGNATURE_REQUIRED, error: "X-API-Signature header is required" };
  }
  if (!safeEqual(received, config.apiSigningSecret)) {
    return { ok: false, code: CODE.INVALID_SIGNATURE, error: "Invalid API signature" };
  }
  return { ok: true };
}
