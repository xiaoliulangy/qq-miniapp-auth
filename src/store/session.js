/**
 * 会话状态快照与统一重置入口。
 *
 * 一次扫码会同时改动四个状态源：workflow 锁、tasks 表、注销恢复标志、
 * WebUI 凭证缓存。过去「初始化扫码」在路由层逐个模块手动清理，漏一项就会
 * 留下幽灵锁或陈旧凭证（线上多次「又不行了」的根因之一）。
 *
 * 这里把它们收成两个出口：
 *   - sessionSnapshot()  给 /api/health 用，读取同一时刻的一致快照；
 *   - resetSession()     给 /api/qq/reinit 用，一次性清干净。
 *
 * 依赖方向：api-routes → session → {tasks, workflow, release, webui}，
 * 单向无环；各模块内部逻辑保持不变。
 */
import { allTasks, removeTaskFromCache } from "./tasks.js";
import { expireWorkflowIfNeeded, resetWorkflow } from "./workflow.js";
import { isLogoutRecoveryRequired, resetLogoutRecovery } from "../services/release.js";
import { resetWebUiCredential } from "../napcat/webui.js";

/** 供 /api/health 与排障使用的一致状态快照。 */
export function sessionSnapshot() {
  const workflow = expireWorkflowIfNeeded();
  return {
    workflowBusy: Boolean(workflow),
    workflowPhase: workflow?.phase,
    workflowExpiresAt: workflow?.expiresAt,
    logoutRecoveryRequired: isLogoutRecoveryRequired(),
    taskCount: allTasks().length
  };
}

/** 「初始化扫码」：一次性清空所有会话状态，避免逐个模块清理时漏项。 */
export function resetSession() {
  for (const task of allTasks()) removeTaskFromCache(task);
  resetWorkflow();
  resetLogoutRecovery();
  resetWebUiCredential();
}
