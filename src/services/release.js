/**
 * 任务释放：取消、过期、注销 QQ、失败恢复。
 *
 * 这里是整条链路最容易出事的地方，几个"看似多余"的判断都对应线上踩过的坑，
 * 改动前请先读注释：
 *   - QQ 本来就没登录时，注销接口会报错 —— 必须视为成功，否则锁永远释放不掉；
 *   - 注销后 NapCat 可能残留 isLogin 标记 —— 只记录，不重启 worker；
 *   - 取码完成后要请宿主机看门狗清库重启，否则下一位用户一直撞 "QQ Is Logined"。
 */
import { CODE } from "../lib/codes.js";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import { httpError } from "../lib/errors.js";
import { bridgeCall } from "../bridge-client.js";
import { isWebUiConfigured, webUiCall } from "../napcat/webui.js";
import { allTasks, findLinkedMiniappTask, getTask, removeTaskAndLinks, removeTaskFromCache, setTaskExpireHandler } from "../store/tasks.js";
import { releaseWorkflow } from "../store/workflow.js";
import { log } from "../lib/logger.js";

/** 上一次注销失败时置位：新的扫码请求会先尝试补注销，避免两个人共用一个会话。 */
let logoutRecoveryRequired = false;
let logoutRecoveryPromise = null;

export function isLogoutRecoveryRequired() {
  return logoutRecoveryRequired;
}

/** 统一重置会话时清空恢复标志；进行中的补注销 promise 由自身 finally 收尾。 */
export function resetLogoutRecovery() {
  logoutRecoveryRequired = false;
  logoutRecoveryPromise = null;
}

const DEFAULT_LOGOUT_METHOD = "NodeIKernelLoginService.offline";

/** 请宿主机看门狗清空 QQ 数据目录并重启 NapCat（容器内无 Docker 权限）。 */
export async function requestGatewayRevive(reason) {
  try {
    await fs.promises.mkdir(config.triggerDir, { recursive: true });
    await fs.promises.writeFile(path.join(config.triggerDir, "revive"), `${new Date().toISOString()} ${reason}\n`);
    log.warn("[auth] requested gateway revive", reason);
  } catch (error) {
    log.warn(`[auth] gateway revive request failed: ${error.message}`);
  }
}

/** NapCat 当前是否已登录 QQ；查不到返回 undefined。 */
export async function napcatSessionLoggedIn() {
  if (!isWebUiConfigured()) return undefined;
  try {
    const status = await webUiCall("/QQLogin/CheckLoginStatus");
    if (!status || typeof status.isLogin !== "boolean") return undefined;
    return status.isLogin;
  } catch {
    return undefined;
  }
}

/** 让 NapCat 取消当前扫码会话（部分版本没有该接口，失败忽略）。 */
export async function requestNapcatLoginCancel() {
  if (!isWebUiConfigured()) return;
  try {
    await webUiCall("/QQLogin/CancelLogin");
  } catch {
    // 本地任务释放已经足够，下一次取码会刷新。
  }
}

/**
 * 注销 NapCat 上的 QQ 会话。
 * 返回 `{ loggedOut:true, method }`，只有确认注销不了才抛错。
 */
export async function requestNapcatLogout(taskId) {
  if ((await napcatSessionLoggedIn()) === false) {
    log.info("[auth] logout skipped: NapCat has no active login session");
    return { loggedOut: true, method: "already-logged-out" };
  }

  let result;
  try {
    result = await bridgeCall(config.bridgeLogoutPath, {
      method: "POST",
      body: { source: "qq-miniapp-auth", taskId }
    });
  } catch (error) {
    // 上游注销失败时再确认一次：若会话已经不存在，失败只是「没有可注销的上下文」。
    if ((await napcatSessionLoggedIn()) === false) {
      log.info(`[auth] logout upstream failed (${error.message}) but session already gone`);
      return { loggedOut: true, method: "already-logged-out" };
    }
    throw error;
  }

  if (result?.loggedOut !== true) {
    throw httpError(result?.error || "NapCat logout did not complete", 502, { payload: result });
  }

  // NapCat 4.18.x 原生注销后可能仍把 WebUI 的 QQLoginStatus 标记留在内存里。
  // 重启 worker 会中断当前会话，因此先查状态，只有确认残留时才记录告警。
  if (isWebUiConfigured()) {
    let status;
    try {
      status = await webUiCall("/QQLogin/CheckLoginStatus");
    } catch (error) {
      log.warn(`[auth] logout status check failed: ${error.message}`);
      status = undefined;
    }
    if (status && status.isLogin !== true) {
      log.info("[auth] logout cleared by native offline, worker restart skipped");
      return { ...result, workerRestarted: false };
    }
    // 不调用 /QQLogin/RestartNapCat：它会重启整个 NapCat，重启后登录服务经常停在
    // loginPhase=offline，此后所有扫码都报 QRCode Get Error。残留的 isLogin 只影响
    // WebUI 展示，下一次取码会重新走 RefreshQRcode/GetQQLoginQrcode。
    log.warn("[auth] logout left stale login flag, worker restart skipped");
    return { ...result, workerRestarted: false, staleLoginFlag: true };
  }
  return result;
}

/** 取消任务：连带取消关联任务、注销 QQ、释放锁。 */
export async function cancelTask(task, reason = "任务已取消", { expired = false } = {}) {
  if (!task) return task;

  // 已经交付过 code 且注销完成的任务，重复 cancel 只做清理。
  if (task.status === "success" && task.logoutStatus === "success" && task.released) {
    if (expired) {
      task.status = "expired";
      task.cancelled = true;
    }
    removeTaskAndLinks(task);
    return task;
  }

  if (task.kind === "napcat-login") {
    const linkedMiniTask = allTasks().find(
      (candidate) =>
        candidate.kind === "miniapp-login" &&
        candidate.loginTaskId === task.id &&
        ["pending", "scanned"].includes(candidate.status)
    );
    if (linkedMiniTask) {
      if (linkedMiniTask.mode === "bridge" && linkedMiniTask.upstreamTaskId) {
        try {
          await bridgeCall(`${config.bridgeMiniCancelPath}/${encodeURIComponent(linkedMiniTask.upstreamTaskId)}`, {
            method: "POST"
          });
        } catch {
          // bridge 侧任务可能已经结束。
        }
      }
      linkedMiniTask.status = expired ? "expired" : "cancelled";
      linkedMiniTask.cancelled = true;
      linkedMiniTask.error = reason;
      linkedMiniTask.released = true;
      linkedMiniTask.logoutStatus = "delegated";
      removeTaskFromCache(linkedMiniTask);
    }
  }

  const needsLogout = task.kind === "miniapp-login" || task.status === "success";
  if (task.kind === "miniapp-login" && task.mode === "bridge" && task.upstreamTaskId) {
    try {
      await bridgeCall(`${config.bridgeMiniCancelPath}/${encodeURIComponent(task.upstreamTaskId)}`, { method: "POST" });
    } catch {
      // bridge 任务可能已完成；下面的注销才是权威释放动作。
    }
  } else if (task.kind === "napcat-login" && !needsLogout) {
    await requestNapcatLoginCancel();
  }

  task.status = expired ? "expired" : "cancelled";
  task.cancelled = true;
  task.error = reason;
  if (task.expirationTimer) {
    clearTimeout(task.expirationTimer);
    task.expirationTimer = undefined;
  }

  if (!needsLogout) {
    task.released = true;
    task.logoutStatus = task.logoutStatus || "not_required";
    releaseWorkflow(task.ownerKey);
    removeTaskAndLinks(task);
    return task;
  }

  if (task.logoutPromise) return task.logoutPromise;

  task.logoutStatus = "pending";
  task.logoutPromise = (async () => {
    try {
      const result = await requestNapcatLogout(task.id);
      task.logoutStatus = "success";
      task.logoutMethod = result.method || DEFAULT_LOGOUT_METHOD;
      task.released = true;
      logoutRecoveryRequired = false;
      const loginTask = task.loginTaskId && getTask(task.loginTaskId);
      if (loginTask) {
        loginTask.logoutStatus = "success";
        loginTask.logoutMethod = task.logoutMethod;
        loginTask.released = true;
      }
      releaseWorkflow(task.ownerKey);
    } catch (error) {
      task.logoutStatus = "failed";
      task.logoutError = error.message;
      task.released = false;
      logoutRecoveryRequired = true;
    } finally {
      task.logoutPromise = null;
      if (task.logoutStatus === "success" || expired) removeTaskAndLinks(task);
    }
    return task;
  })();
  return task.logoutPromise;
}

/** 任务到期自动取消。 */
export async function expireTaskIfNeeded(task) {
  if (!task || task.expiresAt > Date.now()) return task;
  if (["pending", "scanned", "success"].includes(task.status)) {
    const minutes = Math.max(1, Math.round(config.taskTtlMs / 60_000));
    return cancelTask(task, `任务已超过 ${minutes} 分钟，已自动取消并释放`, { expired: true });
  }
  return task;
}

/** 上一次注销失败时的补注销；补不上就挡住新请求（否则两人共用一个 QQ 会话）。 */
export async function ensureLogoutRecovery() {
  if (!logoutRecoveryRequired) return;
  if (!logoutRecoveryPromise) {
    logoutRecoveryPromise = (async () => {
      try {
        const result = await requestNapcatLogout("recovery");
        logoutRecoveryRequired = false;
        for (const task of allTasks()) {
          if (task.logoutStatus === "failed") {
            task.logoutStatus = "success";
            task.logoutMethod = result.method || DEFAULT_LOGOUT_METHOD;
            task.logoutError = undefined;
            task.released = true;
          }
        }
        releaseWorkflow();
      } catch (error) {
        throw httpError(`上一次 QQ 自动注销失败，无法开始下一位用户：${error.message}`, 503, {
          code: CODE.LOGOUT_REQUIRED,
          payload: error.payload
        });
      } finally {
        logoutRecoveryPromise = null;
      }
    })();
  }
  return logoutRecoveryPromise;
}

/**
 * 取码成功后立刻注销 QQ，保证 code 只属于当前用户。
 * 注销完成后请看门狗清库重启，让下一位用户拿到干净二维码。
 */
export async function finalizeMiniappTask(task) {
  if (!task || task.status !== "success" || !task.code) return task;
  if (["success", "failed"].includes(task.logoutStatus)) return task;
  if (task.logoutPromise) return task.logoutPromise;

  task.logoutStatus = "pending";
  task.logoutPromise = (async () => {
    try {
      const result = await requestNapcatLogout(task.id);
      task.logoutStatus = "success";
      task.logoutMethod = result.method || DEFAULT_LOGOUT_METHOD;
      task.released = true;
      logoutRecoveryRequired = false;
      const loginTask = task.kind === "napcat-login" ? task : task.loginTaskId && getTask(task.loginTaskId);
      if (loginTask) {
        loginTask.logoutStatus = "success";
        loginTask.logoutMethod = task.logoutMethod;
        loginTask.released = true;
      }
      await requestGatewayRevive("miniapp-completed");
    } catch (error) {
      task.logoutStatus = "failed";
      task.logoutError = error.message;
      task.released = false;
      logoutRecoveryRequired = true;
    } finally {
      if (task.logoutStatus === "success") releaseWorkflow(task.ownerKey);
      task.logoutPromise = null;
    }
    return task;
  })();
  return task.logoutPromise;
}

/** 把过期回调注册进任务存储（避免 tasks → release 循环依赖）。 */
export function installTaskLifecycle() {
  setTaskExpireHandler(expireTaskIfNeeded);
}

export { findLinkedMiniappTask };
