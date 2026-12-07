/** 路由层响应体构造。保持与旧版字段完全一致（面板按 code/status 判断）。 */
import {
  expiredTaskPayload,
  findLinkedMiniappTask,
  getTask,
  publicTask,
  taskResponseOk
} from "../store/tasks.js";
import { httpError } from "../lib/errors.js";
import { CODE } from "../lib/codes.js";

export function apiTaskPayload(task, ok = taskResponseOk(task)) {
  const payload = { ok, task: publicTask(task) };
  if (!ok && task?.status === "expired") {
    payload.code = CODE.TASK_EXPIRED;
    payload.error = task.error || "Task expired";
  }
  return payload;
}

export function miniappOperationPayload(task) {
  if (!task) return { ok: false, code: CODE.TASK_EXPIRED, status: "expired" };
  if (task.status === "success" && task.code && task.logoutStatus === "success") {
    return { ok: true, code: task.code, ...(task.nickname ? { nickname: task.nickname } : {}) };
  }
  if (task.status === "success" && task.logoutStatus === "failed") {
    return { ok: false, code: CODE.LOGOUT_FAILED, status: "failed", error: task.logoutError || "QQ logout failed" };
  }
  if (task.status === "expired") {
    return { ok: false, code: CODE.TASK_EXPIRED, status: "expired", error: task.error || "Task expired" };
  }
  return {
    ok: false,
    status: task.status,
    code: task.status === "login_required" ? CODE.LOGIN_REQUIRED : CODE.MINIAPP_FAILED,
    error: task.error || "Mini-app authorization failed"
  };
}

export function logoutOperationPayload(task) {
  if (!task || task.status === "expired") {
    return {
      ok: false,
      code: CODE.TASK_EXPIRED,
      status: "expired",
      error: task?.error || "Task not found or expired"
    };
  }
  if (task.logoutStatus === "failed") {
    return { ok: false, code: CODE.LOGOUT_FAILED, status: task.status, error: task.logoutError || "QQ logout failed" };
  }
  return { ok: true };
}

export function operationErrorPayload(error) {
  if (error?.code === CODE.TASK_EXPIRED || error?.task?.status === "expired") {
    return { ok: false, code: CODE.TASK_EXPIRED, status: "expired", error: error.message || "Task not found or expired" };
  }
  const payload = { ok: false, error: error?.message || "Request failed" };
  if (error?.code) payload.code = error.code;
  if (error?.task?.status) payload.status = error.task.status;
  return payload;
}

/** 取任务并校验类型，不存在时抛带 TASK_EXPIRED 的错误。 */
export function taskForRequest(taskId, kind) {
  const task = taskId ? getTask(taskId) : undefined;
  if (!task || (kind && task.kind !== kind)) {
    throw httpError("Task not found or expired", 404, {
      code: CODE.TASK_EXPIRED,
      task: expiredTaskPayload(
        taskId,
        kind === "napcat-login" ? "qq-login" : kind === "miniapp-login" ? "miniapp-code" : undefined
      )
    });
  }
  return task;
}

/** 取小程序任务：允许传登录任务 id，自动找关联的小程序任务。 */
export function miniTaskForRequest(taskId) {
  const task = getTask(taskId);
  if (task?.kind === "miniapp-login") return task;
  if (task?.kind === "napcat-login") {
    const linked = findLinkedMiniappTask(taskId);
    if (linked) return linked;
  }
  throw httpError("Mini-app task not found", 404);
}
