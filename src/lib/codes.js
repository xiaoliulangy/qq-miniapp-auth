/**
 * 对外错误码单一来源。
 *
 * 农场面板必须靠响应体里的 code 判断错误类型，绝不能靠正则猜 error 文案 ——
 * 之前 WORKFLOW_BUSY 的文案里含 "NapCat" 被前端正则误判成内核故障（紫色）。
 * 这里集中列全部 code，新增/改名时改这一处，文档与测试同步即可。
 *
 * 字符串值保持稳定，改动即视为破坏对外契约。
 */
export const CODE = {
  /** 同一时刻已有其他用户占用 NapCat */
  WORKFLOW_BUSY: "WORKFLOW_BUSY",
  /** 没有有效工作流（需先扫码） */
  WORKFLOW_REQUIRED: "WORKFLOW_REQUIRED",
  /** 二维码/取码任务已过期或不存在 */
  TASK_EXPIRED: "TASK_EXPIRED",
  /** 尚未完成扫码登录 */
  LOGIN_REQUIRED: "LOGIN_REQUIRED",
  /** 缺少签名头 */
  SIGNATURE_REQUIRED: "SIGNATURE_REQUIRED",
  /** 签名校验失败 */
  INVALID_SIGNATURE: "INVALID_SIGNATURE",
  /** 上一次注销失败，挡住新请求直到补注销完成 */
  LOGOUT_REQUIRED: "LOGOUT_REQUIRED",
  /** 注销动作失败 */
  LOGOUT_FAILED: "LOGOUT_FAILED",
  /** 小程序授权失败（兜底） */
  MINIAPP_FAILED: "MINIAPP_FAILED",
  /** 已触发宿主机清库重启，需等待后重试 */
  GATEWAY_REVIVING: "GATEWAY_REVIVING"
};

export const ALL_CODES = Object.values(CODE);
