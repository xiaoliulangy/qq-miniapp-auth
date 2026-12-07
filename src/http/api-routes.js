/**
 * HTTP 路由。
 *
 * 契约提醒（面板侧已对接，改动需同步农场项目）：
 *   - 所有 /api/* 的错误也返回 HTTP 200，靠 body.ok / body.code 判断；
 *   - 签名失败返回 200 + `{ok:false,code:"SIGNATURE_REQUIRED"|"INVALID_SIGNATURE"}`。
 */
import { config } from "../config.js";
import { readJsonBody, sendJson } from "../lib/http.js";
import { log } from "../lib/logger.js";
import { requiresApiSignature, verifyApiSignature } from "./signature.js";
import {
  apiTaskPayload,
  logoutOperationPayload,
  miniappOperationPayload,
  operationErrorPayload,
  taskForRequest
} from "./payloads.js";
import { allTasks, getTask, removeTaskAndLinks, removeTaskFromCache } from "../store/tasks.js";
import { expireWorkflowIfNeeded, resetWorkflow } from "../store/workflow.js";
import { isWebUiConfigured, resetWebUiCredential, webUiCall } from "../napcat/webui.js";
import { readNapcatQrImage } from "../napcat/qr-image.js";
import { isLogoutRecoveryRequired, requestGatewayRevive } from "../services/release.js";
import { loginStart, loginStatus, refreshLogin } from "../services/login.js";
import { miniappStart, miniappStatus, waitForMiniappTask } from "../services/miniapp.js";
import { cancelTask } from "../services/release.js";

/** 轮询接口太吵，不打请求日志。 */
const QUIET_PATHS = new Set(["/api/qq/login/status", "/api/qq/login/status/", "/api/health"]);

const CORS_HEADERS = {
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Signature",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS"
};

/**
 * 兼容农场面板的「初始化扫码」按钮。
 *
 * 农场 core 仍会调用旧版遗留的 POST /api/qq/reinit，并读取
 * mode / coreReady / isLogin / restarting / retryAfterMs 这些字段。
 * 这里保留同样的语义：WebUI 能响应就做轻量重置，否则写 revive 触发文件
 * 交给宿主机看门狗，不在这个 HTTP 请求里等待重启。
 */
async function reinitializeForFarm() {
  const startedAt = Date.now();
  for (const task of allTasks()) removeTaskFromCache(task);
  resetWorkflow();
  resetWebUiCredential();

  let probe;
  try {
    probe = await webUiCall("/QQLogin/CheckLoginStatus");
  } catch (error) {
    log.warn("[auth] manual reinit: WebUI unreachable, requesting revive:", error.message);
    await requestGatewayRevive(`manual-reinit: ${error.message}`);
    return {
      mode: "hard",
      ok: false,
      coreReady: false,
      isLogin: false,
      restarting: true,
      retryAfterMs: 60_000,
      message: "QQ 内核无响应，已触发自愈，请约 1 分钟后重试取码",
      elapsedMs: Date.now() - startedAt,
      softReset: true
    };
  }

  // 限时 3 秒，避免顶爆前端的 10 秒 axios 超时。
  try {
    await Promise.race([
      webUiCall("/QQLogin/RefreshQRcode"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("refresh timed out")), 3_000))
    ]);
  } catch {
    // 刷新失败不影响本次轻量重置；下一次取码会再试。
  }

  const isLogin = probe?.isLogin === true;
  return {
    mode: "soft",
    ok: true,
    coreReady: probe?.coreReady === true || isLogin,
    isLogin,
    loginPhase: String(probe?.loginPhase || ""),
    needsHostLogin: !isLogin,
    elapsedMs: Date.now() - startedAt,
    softReset: true
  };
}

function healthPayload() {
  const workflow = expireWorkflowIfNeeded();
  return {
    ok: true,
    napcatConfigured: Boolean(config.napcatApiUrl),
    webUiConfigured: isWebUiConfigured(),
    qrFileConfigured: Boolean(readNapcatQrImage()),
    bridgeConfigured: Boolean(config.bridgeUrl),
    workflowBusy: Boolean(workflow),
    workflowPhase: workflow?.phase,
    workflowExpiresAt: workflow?.expiresAt,
    logoutRecoveryRequired: isLogoutRecoveryRequired()
  };
}

export async function route(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  const method = request.method || "GET";
  if (!QUIET_PATHS.has(url.pathname)) log.info("[auth] req", method, url.pathname);

  try {
    if (method === "OPTIONS") {
      const headers = { ...CORS_HEADERS };
      if (config.corsOrigin && config.corsOrigin !== "same-origin") {
        headers["Access-Control-Allow-Origin"] = config.corsOrigin;
        headers["Access-Control-Allow-Credentials"] = "true";
      }
      response.writeHead(200, headers);
      response.end();
      return;
    }

    if (requiresApiSignature(url.pathname)) {
      const auth = verifyApiSignature(request);
      if (!auth.ok) {
        sendJson(response, 200, auth);
        return;
      }
    }

    if (url.pathname === "/api/health" && method === "GET") {
      sendJson(response, 200, healthPayload());
      return;
    }

    if (url.pathname === "/api/qq/login/qrcode" && method === "POST") {
      sendJson(response, 200, apiTaskPayload(await loginStart()));
      return;
    }

    if (["/api/qq/login/status", "/api/qq/login/status/"].includes(url.pathname) && method === "POST") {
      const body = await readJsonBody(request);
      const task = taskForRequest(body.taskId, "napcat-login");
      const refresh = body.refresh === true || body.refresh === "true";
      const result = refresh ? await refreshLogin(task) : await loginStatus(task);
      sendJson(response, 200, apiTaskPayload(result));
      return;
    }

    if (url.pathname === "/api/qq/miniapp/code" && method === "POST") {
      const body = await readJsonBody(request);
      const taskId = body.taskId || body.loginTaskId;
      const existing = getTask(taskId);
      const task = existing?.kind === "miniapp-login" ? await miniappStatus(existing) : await miniappStart(body.appId, taskId);
      await waitForMiniappTask(task);
      const payload = miniappOperationPayload(task);
      log.info("[auth] miniapp/code ->", JSON.stringify(payload).slice(0, 300));
      if (["success", "expired", "failed", "cancelled", "login_required"].includes(task.status)) {
        removeTaskAndLinks(task);
      }
      sendJson(response, 200, payload);
      return;
    }

    if (url.pathname === "/api/qq/reinit" && method === "POST") {
      sendJson(response, 200, await reinitializeForFarm());
      return;
    }

    if (url.pathname === "/api/qq/logout" && method === "POST") {
      const body = await readJsonBody(request);
      const taskId = body.taskId || body.loginTaskId;
      const task = taskForRequest(taskId);
      if (task.status === "expired") removeTaskFromCache(task);
      else await cancelTask(task, "QQ 已注销，任务已释放");
      sendJson(response, 200, logoutOperationPayload(task));
      return;
    }

    sendJson(response, url.pathname.startsWith("/api/") ? 200 : 404, { ok: false, error: "Not found" });
  } catch (error) {
    log.error("[auth] !!", url.pathname, error.status || 500, error.message);
    if (url.pathname === "/api/qq/miniapp/code" || url.pathname === "/api/qq/logout") {
      sendJson(response, 200, operationErrorPayload(error));
      return;
    }
    const payload = { ok: false, error: error.message || "Request failed" };
    if (error.code) payload.code = error.code;
    if (error.task) payload.task = error.task;
    sendJson(response, url.pathname.startsWith("/api/") ? 200 : Number.isInteger(error.status) ? error.status : 502, payload);
  }
}

