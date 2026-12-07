/**
 * 小程序授权取 code。
 *
 * 前置条件是 QQ 已扫码登录成功；真正取 code 的动作交给 bridge（OpenAuth 插件）。
 * 拿到 code 后立刻注销 QQ —— code 只在「成功且已注销」时才对外下发。
 */
import { CODE } from "../lib/codes.js";
import { config } from "../config.js";
import { httpError } from "../lib/errors.js";
import { mapStatus } from "../lib/status.js";
import { log } from "../lib/logger.js";
import { bridgeCall } from "../bridge-client.js";
import { extractUserNickname } from "../napcat/onebot.js";
import { createTask, expiredTaskPayload, getTask, publicTask } from "../store/tasks.js";
import { releaseWorkflow, requireWorkflowOwner } from "../store/workflow.js";
import { cancelTask, expireTaskIfNeeded, finalizeMiniappTask } from "./release.js";
import { loginStatus } from "./login.js";

export function validAppId(appId) {
  return typeof appId === "string" && /^[A-Za-z0-9_-]{3,128}$/.test(appId);
}

/** 发起取 code。appId + 已完成的登录任务 id。 */
export async function miniappStart(appId, loginTaskId) {
  if (!validAppId(appId)) {
    throw httpError("appId must be 3-128 ASCII letters, numbers, '_' or '-'", 400);
  }
  const loginTask = getTask(loginTaskId);

  if (!loginTaskId) {
    throw httpError("请提供二维码登录任务 taskId", 409, {
      code: CODE.WORKFLOW_REQUIRED,
      task: expiredTaskPayload(loginTaskId, "qq-login")
    });
  }
  if (!loginTask || loginTask.kind !== "napcat-login") {
    throw httpError("请先创建 QQ 扫码登录任务", 409, {
      code: CODE.TASK_EXPIRED,
      task: expiredTaskPayload(loginTaskId, "qq-login")
    });
  }
  if (loginTask.status === "expired") {
    throw httpError("Login task expired", 409, { code: CODE.TASK_EXPIRED, task: publicTask(loginTask) });
  }

  const workflow = requireWorkflowOwner(loginTask.ownerKey);
  await loginStatus(loginTask);
  if (loginTask.status !== "success") {
    throw httpError("请先完成 QQ 扫码登录，再获取小程序 code", 409, {
      code: CODE.LOGIN_REQUIRED,
      task: publicTask(loginTask)
    });
  }

  // 同一轮工作流内重复请求复用已有任务，避免重复打 OpenAuth。
  if (workflow.miniappTaskId) {
    const existing = getTask(workflow.miniappTaskId);
    if (
      existing &&
      existing.appId === appId &&
      ["pending", "success", "login_required", "failed"].includes(existing.status)
    ) {
      return existing;
    }
  }
  if (workflow.miniappStartPromise) return workflow.miniappStartPromise;

  const operation = startMiniappThroughBridge(appId, loginTask.ownerKey, workflow);
  workflow.miniappStartPromise = operation;
  try {
    return await operation;
  } finally {
    if (workflow.miniappStartPromise === operation) workflow.miniappStartPromise = null;
  }
}

async function startMiniappThroughBridge(appId, ownerKey, workflow) {
  workflow.phase = "miniapp";
  workflow.expiresAt = Date.now() + config.workflowTtlMs;

  if (!config.bridgeUrl) {
    throw httpError("No mini-app bridge configured. Start bridge.js or set BRIDGE_URL.", 503);
  }

  const result = await bridgeCall(config.bridgeMiniStartPath, {
    method: "POST",
    body: { appId, source: "qq-miniapp-auth" }
  });
  log.info("[auth] miniapp start <-", JSON.stringify(result).slice(0, 400));

  const loginTask = workflow.loginTaskId ? getTask(workflow.loginTaskId) : undefined;
  const task = createTask(
    "miniapp-login",
    {
      mode: "bridge",
      appId,
      loginTaskId: workflow.loginTaskId,
      upstreamTaskId: result.taskId || result.task_id || result.id,
      status: result.code ? "success" : mapStatus(result),
      code: result.code,
      qrUrl: result.qrUrl || result.qr_url || result.url,
      qrImage: result.qrImage || result.qr_image,
      user: result.user,
      nickname:
        extractUserNickname(result.nickname !== undefined ? result.nickname : result.user) ||
        extractUserNickname(loginTask?.user),
      error: result.error || result.message
    },
    ownerKey
  );
  workflow.miniappTaskId = task.id;
  workflow.expiresAt = Math.max(workflow.expiresAt, task.expiresAt);

  if (task.status === "success" && !task.code) {
    task.status = "failed";
    task.error = "Bridge reported success without an authorization code";
  }

  if (task.status === "success") await finalizeMiniappTask(task);
  else if (["failed", "expired", "login_required"].includes(task.status)) releaseWorkflow(ownerKey);
  return task;
}

/** 轮询一次取 code 结果。 */
export async function miniappStatus(task) {
  await expireTaskIfNeeded(task);

  if (task.status === "pending" && task.mode === "bridge") {
    try {
      const result = await bridgeCall(
        `${config.bridgeMiniStatusPath}/${encodeURIComponent(task.upstreamTaskId || task.id)}`
      );
      task.status = result.code ? "success" : mapStatus(result);
      task.code = result.code || task.code;
      task.user = result.user || task.user;
      task.nickname =
        extractUserNickname(result.nickname !== undefined ? result.nickname : result.user) || task.nickname;
      task.qrUrl = result.qrUrl || result.qr_url || task.qrUrl;
      task.qrImage = result.qrImage || result.qr_image || task.qrImage;
      task.error = result.error || result.message;
    } catch (error) {
      task.error = error.message;
      log.error("[auth] miniapp status failed:", error.message);
    }
  }

  if (task.status === "success" && !task.code) {
    task.status = "failed";
    task.error = "Bridge reported success without an authorization code";
  }

  if (task.status === "success") {
    await finalizeMiniappTask(task);
  } else if (["expired", "cancelled"].includes(task.status) && !task.logoutStatus) {
    await cancelTask(task, task.error || "小程序授权任务已取消", { expired: task.status === "expired" });
  } else if (
    ["failed", "expired", "cancelled", "login_required"].includes(task.status) &&
    !["pending", "failed"].includes(task.logoutStatus)
  ) {
    releaseWorkflow(task.ownerKey);
  }
  return task;
}

/** 阻塞等待取 code 完成（前端同步调用 /api/qq/miniapp/code 时使用）。 */
export async function waitForMiniappTask(task, timeoutMs = config.taskTtlMs) {
  const deadline = Date.now() + timeoutMs;
  while (task.status === "pending" && Date.now() < deadline) {
    await miniappStatus(task);
    if (task.status !== "pending") break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (task.status === "pending") {
    await cancelTask(task, "授权任务等待超时，已自动取消", { expired: true });
    task.error = "授权任务等待超时，请重新请求";
  }
  return task;
}

