// 第六阶段批次一（§4.1 / D-50）：结构化错误码 → HTTP 状态映射。
// 响应形状对齐 CLI：{ ok:false, code, message, detail? }（cli.ts 错误输出同源字段）。

const STATUS_BY_CODE: Record<string, number> = {
  not_found: 404,
  // ApprovalError 族（CAS 透传，A-34 基础）
  already_decided: 409,
  task_not_paused: 409,
  version_mismatch: 409,
  timeout_applied: 409,
  // TrendError 族（批次 6-2 读面全景消费：结构化 400，不裸抛 500）
  invalid_bound: 400,
  invalid_bucket: 400,
  // EvidenceRefError（批次 6-2：/api/evidence/:ref 引用格式非法）
  invalid_ref: 400,
  // ResumeError（批次 6-3：resume/resume-log taskId 白名单违规，P2-3）
  invalid_task_id: 400,
  // PathEncodingError（TASK-398 / F-11：/api/* 路径参数畸形百分号编码，结构化 400 取代 500 internal_error）
  invalid_path_encoding: 400,
  // EvidenceStore eval 预留位（批次 6-2：格式合法但零执行——不静默、不猜测）
  not_implemented: 501,
  // ChatError 族（第八阶段 8-1b，设计 §4.4.3）：invalid_message = 空消息 / 超长 / 输入契约不符；
  // chat_not_configured = 无可用对话 Agent（agent_required 更名）；turn_not_resumable = 续跑时非 Paused / 快照缺失
  // （task_not_paused 更名，审批族的 task_not_paused 保留）；approval_pending = 仍有待审批；portal_busy = 槽位占用；
  // conversation_not_found / turn_not_found → 404。internal_error（续跑形态 spawn 失败）走末尾 500 兜底
  invalid_message: 400,
  chat_not_configured: 409,
  conversation_not_found: 404,
  turn_not_found: 404,
  turn_not_resumable: 409,
  approval_pending: 409,
  portal_busy: 429,
  // 8B-2（§12.5）：续跑目标判不出唯一（多个子任务同时等待续跑 / 指定 child 但无子任务等待续跑）——冲突态，不猜
  resume_target_ambiguous: 409,
  // 对话端点请求体参数校验（api.ts ChatRequestError 结构化抛出；既有直发码 bad_request 的同码映射）
  bad_request: 400,
  // 8C-1（设计 V0.4 §6.6；TASK-473）：互谈发起参数 / 只读准入违规；同会话已有进行中互谈；互谈不存在；互谈已结束或状态不符
  invalid_discussion: 400,
  discussion_running: 409,
  discussion_not_found: 404,
  discussion_not_running: 409,
};

/** 错误码 → HTTP 状态（未知码 → 500 兜底，不向上抛裸异常面） */
export function apiErrorStatus(code: string): number {
  return STATUS_BY_CODE[code] ?? 500;
}

export interface ApiErrorBody {
  ok: false;
  code: string;
  message: string;
  detail?: unknown;
}

/** 结构化错误载荷（识别带 code 的 Manager 错误；无 code 的通用错误归 internal_error） */
export function apiErrorPayload(err: unknown): { status: number; body: ApiErrorBody } {
  // RegistrationError（批次 6-2）：门户读面仅经 agentCard/insight 触达（无指针版本 / 版本不存在——
  // CLI 面同错误 exit 1）；无结构化 code 字段，按 name 归 404（本层只服务读面，注册校验类不经过此处）。
  if (err instanceof Error && err.name === 'RegistrationError') {
    return { status: 404, body: { ok: false, code: 'not_found', message: err.message } };
  }
  // TaskCreationRejected（8-1b，设计 §4.4.2）：无 code 的输入契约拒绝 → 400 invalid_message，detail.issues = rejected.issues
  // （此前落 500 internal_error）。
  if (err instanceof Error && err.name === 'TaskCreationRejected') {
    return { status: 400, body: { ok: false, code: 'invalid_message', message: err.message, detail: { issues: (err as Error & { issues: unknown }).issues } } };
  }
  if (err instanceof Error && typeof (err as Error & { code?: unknown }).code === 'string') {
    const code = (err as Error & { code: string }).code;
    return {
      status: apiErrorStatus(code),
      body: { ok: false, code, message: err.message, detail: (err as Error & { detail?: unknown }).detail ?? undefined },
    };
  }
  if (err instanceof Error && err.message.startsWith('任务不存在')) {
    return { status: 404, body: { ok: false, code: 'not_found', message: err.message } };
  }
  return {
    status: 500,
    body: { ok: false, code: 'internal_error', message: err instanceof Error ? err.message : String(err) },
  };
}
