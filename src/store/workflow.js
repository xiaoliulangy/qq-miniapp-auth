/**
 * 全局互斥锁：NapCat 同一时刻只能服务一个 QQ 号。
 *
 * 一次完整流程 = 扫码登录 → 取 code → 注销，串行占用这把锁；其他人拿到 409
 * WORKFLOW_BUSY。锁带 TTL，且「取码窗口」是固定截止时间，防止前端轮询把锁
 * 永远续下去。
 */
import { CODE } from "../lib/codes.js";
import { config } from "../config.js";
import { httpError } from "../lib/errors.js";
import { getTask } from "./tasks.js";

let activeWorkflow = null;

export function getWorkflow() {
  return activeWorkflow;
}

export function setWorkflow(value) {
  activeWorkflow = value;
}

export function makeWorkflowBusyError(workflow = activeWorkflow) {
  return httpError("当前已有其他用户占用 NapCat，请等待其完成登录和取码后再试", 409, {
    code: CODE.WORKFLOW_BUSY,
    payload: {
      phase: workflow?.phase || "unknown",
      expiresAt: workflow?.expiresAt,
      retryAfterMs: workflow?.expiresAt ? Math.max(0, workflow.expiresAt - Date.now()) : undefined
    }
  });
}

export function expireWorkflowIfNeeded() {
  if (!activeWorkflow || activeWorkflow.expiresAt > Date.now()) return activeWorkflow;

  const loginTask = activeWorkflow.loginTaskId && getTask(activeWorkflow.loginTaskId);
  const miniTask = activeWorkflow.miniappTaskId && getTask(activeWorkflow.miniappTaskId);
  const waitingForRelease = [loginTask, miniTask].some(
    (task) =>
      task &&
      (["pending", "scanned", "success"].includes(task.status) ||
        ["pending", "failed"].includes(task.logoutStatus))
  );
  // awaiting_code 是固定窗口：超过取码截止时间即使还挂着 success 任务也释放，
  // 否则遗留任务会让锁一直生效。
  const codeWindowClosed =
    activeWorkflow.phase === "awaiting_code" &&
    activeWorkflow.codeWaitUntil &&
    Date.now() >= activeWorkflow.codeWaitUntil;

  if (!waitingForRelease || codeWindowClosed) {
    if (codeWindowClosed && loginTask) loginTask.status = "expired";
    activeWorkflow = null;
  }
  return activeWorkflow;
}

export function acquireWorkflow(ownerKey) {
  const current = expireWorkflowIfNeeded();
  if (current && current.ownerKey !== ownerKey) throw makeWorkflowBusyError(current);
  if (!current) {
    activeWorkflow = {
      ownerKey,
      phase: "login",
      acquiredAt: Date.now(),
      expiresAt: Date.now() + config.workflowTtlMs,
      loginTaskId: "",
      miniappTaskId: ""
    };
  }
  return activeWorkflow;
}

export function requireWorkflowOwner(ownerKey) {
  const current = expireWorkflowIfNeeded();
  if (!current) throw httpError("请先创建 QQ 扫码登录任务", 409, { code: CODE.WORKFLOW_REQUIRED });
  if (current.ownerKey !== ownerKey) throw makeWorkflowBusyError(current);
  current.expiresAt = Date.now() + config.workflowTtlMs;
  return current;
}

export function releaseWorkflow(ownerKey) {
  if (!activeWorkflow) return;
  if (ownerKey && activeWorkflow.ownerKey !== ownerKey) return;
  activeWorkflow = null;
}

/** 测试与恢复流程用：无条件释放。 */
export function resetWorkflow() {
  activeWorkflow = null;
}
