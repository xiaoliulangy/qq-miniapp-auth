/**
 * QQ 扫码登录：发起、轮询、刷新二维码。
 *
 * 三种取码方式，按可用性降级：
 *   1. webui-api   —— 调 NapCat WebUI 的 QQLogin 接口（线上主力方式）
 *   2. napcat-file —— 读 NapCat 落盘的 qrcode.png（老版本 / WebUI 被关掉）
 *   3. onebot      —— 仅探测是否已登录（无二维码能力）
 */
import { CODE } from "../lib/codes.js";
import { config, resolveQrStrategy } from "../config.js";
import { httpError } from "../lib/errors.js";
import { parseLoginState } from "../napcat/login-state.js";
import { log } from "../lib/logger.js";
import { isWebUiConfigured, webUiCall } from "../napcat/webui.js";
import { hasLoggedInUser, napcatCall } from "../napcat/onebot.js";
import { makeQrImage, pickQrValue, readNapcatQrImage } from "../napcat/qr-image.js";
import { makeId, createTask, scheduleTaskExpiry } from "../store/tasks.js";
import {
  acquireWorkflow,
  expireWorkflowIfNeeded,
  getWorkflow,
  makeWorkflowBusyError,
  releaseWorkflow
} from "../store/workflow.js";
import {
  cancelTask,
  ensureLogoutRecovery,
  expireTaskIfNeeded,
  napcatSessionLoggedIn,
  requestGatewayRevive,
  requestNapcatLogout
} from "./release.js";

/** 并发去重：同一瞬间多个取码请求只打一次上游。 */
let loginStartPromise = null;

function createLoginTask(ownerKey, values = {}) {
  const task = createTask("napcat-login", values, ownerKey);
  const workflow = getWorkflow();
  if (workflow && workflow.ownerKey === ownerKey) {
    workflow.loginTaskId = task.id;
    workflow.phase = task.status === "success" ? "awaiting_code" : "login";
    workflow.expiresAt = Math.max(workflow.expiresAt, task.expiresAt);
  }
  return task;
}

/** 发起一次扫码登录，返回新任务。 */
export async function loginStart() {
  const ownerKey = makeId();
  await ensureLogoutRecovery();

  const current = expireWorkflowIfNeeded();
  if (current) throw makeWorkflowBusyError(current);

  if (loginStartPromise) {
    // 上一次取码仍在途中，但工作流已经释放（例如取码失败后 releaseWorkflow）时，
    // 继续挡新请求会让用户一直看到「工作流繁忙」，而 /api/health 里 busy 却是 false。
    // 这种情况按残留处理，直接放行。
    if (!getWorkflow()) {
      log.warn("[auth] dropping stale login start promise");
      loginStartPromise = null;
    } else {
      throw makeWorkflowBusyError(getWorkflow());
    }
  }

  acquireWorkflow(ownerKey);
  const operation = loginStartInternal(ownerKey);
  loginStartPromise = operation;
  try {
    return await operation;
  } catch (error) {
    releaseWorkflow(ownerKey);
    throw error;
  } finally {
    if (loginStartPromise === operation) loginStartPromise = null;
  }
}

/** 策略：只读 NapCat 落盘的 qrcode.png；读不到则探测 OneBot 是否已登录。 */
async function startViaFile(ownerKey) {
  const qrImage = readNapcatQrImage();
  if (qrImage) {
    const task = createLoginTask(ownerKey, { mode: "napcat-file", qrImage });
    try {
      const user = await napcatCall("get_login_info");
      if (hasLoggedInUser(user)) {
        task.status = "success";
        task.user = user;
      }
    } catch {
      // 等待扫码时 get_login_info 被拒是正常的。
    }
    return task;
  }
  try {
    const user = await napcatCall("get_login_info");
    if (hasLoggedInUser(user)) return createLoginTask(ownerKey, { mode: "onebot", status: "success", user });
  } catch {
    // 落到下面这条可操作的错误提示。
  }
  throw httpError(
    "NapCat QR login is not configured. Set NAPCAT_WEBUI_TOKEN/NAPCAT_WEBUI_CONFIG or NAPCAT_QR_IMAGE_PATH, then retry.",
    502
  );
}

/** 策略：只走 NapCat WebUI，配置缺失时直接报错，不降级到落盘文件。 */
function requireWebUi() {
  if (!isWebUiConfigured()) {
    throw httpError("NAPCAT_QR_STRATEGY=webui 但未配置 NAPCAT_WEBUI_TOKEN/NAPCAT_WEBUI_CONFIG", 502);
  }
}

/** 策略分派：auto 为历史默认（WebUI 优先，缺失时降级 file）；webui/file 为显式锁定。 */
async function loginStartInternal(ownerKey) {
  const strategy = resolveQrStrategy(config.qrStrategy);

  if (strategy === "file") return startViaFile(ownerKey);
  if (strategy === "webui") requireWebUi();
  else if (!isWebUiConfigured()) return startViaFile(ownerKey); // auto 降级

  // --- WebUI 模式（auto 已配置 / webui 显式） ---
  try {
    try {
      // 刷新二维码通常 0.1s；登录服务未就绪时会卡满 10s，正好顶爆前端 axios 的
      // 10s 超时。这里限时 3s，超时就放弃刷新，直接读现有二维码。
      await Promise.race([
        webUiCall("/QQLogin/RefreshQRcode"),
        new Promise((_, reject) => setTimeout(() => reject(new Error("refresh timed out")), 3_000))
      ]);
    } catch {
      // 老版本 NapCat 可能直接从 getter 生成新码。
    }

    const result = await webUiCall("/QQLogin/GetQQLoginQrcode");
    const qrValue = pickQrValue(result);
    const qrImage = await makeQrImage(qrValue);
    if (!qrImage) throw httpError("NapCat WebUI did not return a usable QR code", 502);
    return createLoginTask(ownerKey, {
      mode: "webui-api",
      qrUrl: /^https?:\/\//i.test(String(qrValue || "")) ? qrValue : undefined,
      qrImage
    });
  } catch (error) {
    // 取码失败时 NapCat 可能还留着上一轮会话（或 isLogin 残留）。绝不能把旧账号
    // 当成"本次扫码成功"返回：前端会跳过扫码、拿别人的账号去取 code。
    const stale = await napcatSessionLoggedIn();
    if (stale !== true) throw error;

    log.warn("[auth] stale QQ session detected while starting login, logging out before retry");
    try {
      await requestNapcatLogout(`stale-${ownerKey}`);
    } catch (logoutError) {
      log.warn(`[auth] stale session logout failed: ${logoutError.message}`);
    }
    try {
      await webUiCall("/QQLogin/RefreshQRcode");
    } catch {
      // 刷新失败时下面的 getter 仍可能拿到现成二维码。
    }

    let retryError;
    try {
      const retry = await webUiCall("/QQLogin/GetQQLoginQrcode");
      const retryValue = pickQrValue(retry);
      const retryImage = await makeQrImage(retryValue);
      if (retryImage) {
        return createLoginTask(ownerKey, {
          mode: "webui-api",
          qrUrl: /^https?:\/\//i.test(String(retryValue || "")) ? retryValue : undefined,
          qrImage: retryImage
        });
      }
      retryError = httpError("NapCat WebUI did not return a usable QR code", 502);
    } catch (qrError) {
      retryError = qrError;
    }

    // WrapperSession.offLine 注销后 NapCat 的 isLogin 标记不会清掉，取码接口会
    // 一直返回 "QQ Is Logined"，且不会自愈。只能清空 QQ 数据目录 + 重启，通过
    // 共享触发文件交给宿主机 watchdog。
    if (/logined|logged.?in|已登录/i.test(retryError.message || "")) {
      await requestGatewayRevive(`stale-login-flag: ${retryError.message}`);
      throw httpError("NapCat 登录状态需要重置，已触发自动恢复，请约 1 分钟后重试", 503, {
        code: CODE.GATEWAY_REVIVING
      });
    }
    throw retryError;
  }
}

/** 把上游登录态合并进任务（只前进不后退）。字段猜测由 napcat/login-state.js 统一负责。 */
function applyLoginStatus(task, result) {
  const signal = parseLoginState(result);
  const { isLogin, expired, cancelled, scanned, confirmed } = signal;

  task.scanned = task.scanned || scanned || confirmed;
  task.confirmed = task.confirmed || confirmed;
  task.cancelled = task.cancelled || cancelled;
  task.error = signal.error || task.error;

  if (expired) task.status = "expired";
  else if (cancelled) task.status = "cancelled";
  else if (task.confirmed || isLogin === true) task.status = "success";
  else if (scanned || confirmed || task.scanned) task.status = "scanned";
  else task.status = "pending";
  return signal;
}

/** 轮询一次登录状态。 */
export async function loginStatus(task) {
  await expireTaskIfNeeded(task);

  if (["pending", "scanned"].includes(task.status)) {
    try {
      if (task.mode === "webui-api") {
        const result = await webUiCall("/QQLogin/CheckLoginStatus");
        const signal = applyLoginStatus(task, result);
        if (task.status === "success" || signal.isLogin === true) {
          task.user = await webUiCall("/QQLogin/GetQQLoginInfo");
        }
        const nextQrValue = signal.qrUrl || task.qrUrl;
        if (nextQrValue && nextQrValue !== task.qrUrl) {
          task.qrUrl = /^https?:\/\//i.test(String(nextQrValue)) ? nextQrValue : task.qrUrl;
          try {
            task.qrImage = await makeQrImage(nextQrValue);
          } catch {
            /* 二维码渲染失败不影响状态机 */
          }
        }
        task.error = signal.error || task.error;
      } else if (task.mode === "napcat-file") {
        task.qrImage = readNapcatQrImage() || task.qrImage;
        const user = await napcatCall("get_login_info");
        if (hasLoggedInUser(user)) {
          task.user = user;
          task.scanned = true;
          task.confirmed = true;
          task.status = "success";
        }
      } else {
        task.user = await napcatCall("get_login_info");
        if (hasLoggedInUser(task.user)) {
          task.scanned = true;
          task.confirmed = true;
          task.status = "success";
        }
      }
    } catch {
      // WebUI 模式下上游暂时不可用/尚未登录，保持 pending，等下一次轮询。
    }
  }

  if (task.status === "expired") {
    await cancelTask(task, task.error || "二维码已过期，请刷新", { expired: true });
  } else if (task.status === "cancelled") {
    await cancelTask(task, task.error || "登录任务已取消");
  }

  const workflow = getWorkflow();
  if (task.id === workflow?.loginTaskId) {
    if (
      ["cancelled", "expired", "failed"].includes(task.status) &&
      !["pending", "failed"].includes(task.logoutStatus)
    ) {
      if (task.status === "cancelled") {
        task.cancelled = true;
        task.released = true;
        task.logoutStatus = task.logoutStatus || "not_required";
      }
      releaseWorkflow(task.ownerKey);
    } else if (task.status === "success") {
      log.info("[auth] login success", JSON.stringify(task.user || null).slice(0, 160));
      // 等待取码是一次性窗口：只设一次固定截止时间，后续轮询不再续期。
      // 否则前端一直轮询会让工作流永远不过期，其他人只会看到 409 繁忙。
      if (workflow.phase !== "awaiting_code" || !workflow.codeWaitUntil) {
        workflow.phase = "awaiting_code";
        workflow.codeWaitUntil = Date.now() + config.codeWaitTtlMs;
        workflow.expiresAt = workflow.codeWaitUntil;
      }
    }
  }
  return task;
}

/** 刷新二维码（复用同一任务 id，前端不用换 id）。 */
export async function refreshLogin(task) {
  if (!task || task.kind !== "napcat-login") throw httpError("Login task not found", 404);

  const workflow = acquireWorkflow(task.ownerKey);
  workflow.loginTaskId = task.id;
  workflow.miniappTaskId = "";
  workflow.phase = "login";
  workflow.expiresAt = Date.now() + config.workflowTtlMs;

  if (task.mode === "napcat-file") {
    task.qrImage = readNapcatQrImage() || task.qrImage;
    task.status = "pending";
    task.error = undefined;
    task.expiresAt = Date.now() + config.taskTtlMs;
    scheduleTaskExpiry(task);
    return task;
  }
  if (task.mode !== "webui-api") throw httpError("This login mode does not expose QR refresh", 400);

  await webUiCall("/QQLogin/RefreshQRcode");
  const result = await webUiCall("/QQLogin/GetQQLoginQrcode");
  const qrValue = pickQrValue(result);
  const qrImage = await makeQrImage(qrValue);
  if (!qrImage) throw httpError("NapCat WebUI did not return a usable QR code", 502);

  task.qrUrl = /^https?:\/\//i.test(String(qrValue || "")) ? qrValue : undefined;
  task.qrImage = qrImage;
  task.status = "pending";
  task.error = undefined;
  task.expiresAt = Date.now() + config.taskTtlMs;
  scheduleTaskExpiry(task);
  task.scanned = false;
  task.confirmed = false;
  task.cancelled = false;

  const current = getWorkflow();
  if (current?.ownerKey === task.ownerKey) {
    current.phase = "login";
    current.expiresAt = Date.now() + config.workflowTtlMs;
  }
  return task;
}

/** 当前登录的 QQ 账号信息。 */
export async function currentUser() {
  try {
    return await napcatCall("get_login_info");
  } catch (onebotError) {
    if (!isWebUiConfigured()) throw onebotError;
    return webUiCall("/QQLogin/GetQQLoginInfo");
  }
}

