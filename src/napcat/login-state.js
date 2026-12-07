/**
 * NapCat 登录态解析适配器。
 *
 * 上游（WebUI / OneBot / 不同 NapCat 版本）返回的字段名和文案并不统一：
 * isLogin / is_login / loggedIn、英文 status / 中文「待确认」……过去这些猜测
 * 散落在 services/login.js 的业务代码里，改一处就可能漏一处。
 *
 * 这里把所有「字段别名 + 文案正则」集中成纯函数，输出一组明确的信号：
 *   { state, message, isLogin, expired, cancelled, waitingScan, scanned, confirmed, error }
 * 业务层只消费信号，不再认识上游的原始字段。
 *
 * 判定顺序与旧版逐字保持一致，避免线上行为漂移。
 */
import { booleanField, firstResultField, truthyField } from "../lib/result.js";

const STATE_FIELDS = ["status", "state", "loginStatus", "login_state", "qrcodeStatus", "scanStatus"];
const MESSAGE_FIELDS = ["loginError", "error", "message", "msg", "wording"];
const QR_VALUE_FIELDS = ["qrcodeurl", "qrcode", "qrUrl", "qr_url", "qrCode", "qr_code"];

const EXPIRED_STATES = new Set(["expired", "timeout"]);
const CONFIRMED_STATES = new Set(["confirmed", "success", "succeeded", "logged_in", "connected"]);

const EXPLICIT_SCAN_FIELDS = [
  "scanned", "isScanned", "isScan", "scan", "hasScan", "hasScanned",
  "qrcodeScanned", "qrScanned", "scanSuccess", "isScanSuccess"
];
const CONFIRM_FIELDS = [
  "confirmed", "isConfirmed", "isConfirm", "confirm", "hasConfirm", "authorized", "isAuthorized"
];
const CANCEL_FIELDS = [
  "cancelled", "canceled", "isCancelled", "isCanceled", "userCancelled", "userCanceled"
];
const LOGIN_FIELDS = ["isLogin", "is_login", "loggedIn", "logged_in"];

const RE = {
  expired: /expired|timeout|二维码.*过期|已过期|失效/,
  cancelled: /cancel|取消|拒绝|rejected/,
  waitingScan: /waiting[_\s-]?scan|wait[_\s-]?for[_\s-]?scan|等待扫码|待扫码|未扫码/,
  explicitScanned: /scanned|scanning|qrcode[_\s-]?scanned|scan[_\s-]?(success|complete|completed)|已扫码|扫码成功/,
  scanned: /scanned|scanning|qrcode[_\s-]?scanned|scan[_\s-]?(success|complete|completed)|(?:^|[_\s-])scan(?:$|[_\s-])|已扫码|扫码成功|待确认|等待确认|confirm/
};

/**
 * 解析一次 CheckLoginStatus 的返回。
 * @param {unknown} result 上游原始结果（可能被 normalizeWebUiResult 展平过）
 * @returns {{state:string,message:string,isLogin:boolean|undefined,expired:boolean,
 *   cancelled:boolean,waitingScan:boolean,scanned:boolean,confirmed:boolean,
 *   error:unknown,qrUrl:unknown}}
 */
export function parseLoginState(result) {
  const source = result && typeof result === "object" ? result : {};
  const state = String(firstResultField(source, STATE_FIELDS) || "").trim().toLowerCase();
  const error = firstResultField(source, MESSAGE_FIELDS);
  const message = String(error || "").trim().toLowerCase();
  const text = `${state} ${message}`;
  const isLogin = booleanField(source, LOGIN_FIELDS);

  const expired = EXPIRED_STATES.has(state) || RE.expired.test(text);
  const cancelled = truthyField(source, CANCEL_FIELDS) || RE.cancelled.test(text);
  const waitingScan = RE.waitingScan.test(text);
  const explicitScanned = truthyField(source, EXPLICIT_SCAN_FIELDS) || RE.explicitScanned.test(text);
  const scanned =
    explicitScanned || (!waitingScan && RE.scanned.test(text));
  const confirmed =
    truthyField(source, CONFIRM_FIELDS) || CONFIRMED_STATES.has(state) || isLogin === true;

  return {
    state,
    message,
    isLogin,
    expired,
    cancelled,
    waitingScan,
    scanned,
    confirmed,
    error,
    qrUrl: firstResultField(source, QR_VALUE_FIELDS)
  };
}
