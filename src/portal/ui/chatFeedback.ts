// 第八阶段批次 8-2（设计 V0.3a §4.1.2；8B-1a §12.2；TASK-436；TASK-480 自 chatConversationPage.ts 拆出）：会话页反馈条纯函数——
//   认证失效判定、写操作结果 → 反馈条、码面文案附加服务端白话原因。

import type { ApiResult } from './client.js';
import { NETWORK_ERROR_TEXT, explainFailure, type ApiFailure } from './errors.js';
import type { PageFeedback } from './tasksView.js';
import type { WriteOutcome } from './writeFlow.js';

export function isUnauthorized(...results: ReadonlyArray<ApiResult>): boolean {
  return results.some((r) => !r.ok && r.kind === 'http' && r.status === 401);
}

/** 写操作结果 → 反馈条（成功文案由调用方给；网络 / 码面按 errors.ts 分类） */
export function outcomeFeedback(outcome: WriteOutcome, successText: string): PageFeedback | null {
  if (outcome.kind === 'cancelled-by-user') return null;
  if (outcome.ok) return { kind: 'success', text: successText };
  if (outcome.kind === 'network') return { kind: 'error', text: NETWORK_ERROR_TEXT };
  return { kind: 'error', text: explainFailure({ ok: false, kind: 'http', status: outcome.status, code: outcome.code, message: outcome.message }) };
}

/** 码面文案 + 服务端白话原因（8B-1a：@ 参与者 / 对话形态校验的拒绝原因由服务端按 Agent 给出，码面通用文案须带上原因才可理解）。
 *  仅在 withReason 为真（调用方指明该码的服务端消息面向用户）且消息非空时附加 */
export function failureTextWithReason(failure: ApiFailure, withReason: boolean): string {
  const base = explainFailure(failure);
  const message = failure.kind === 'http' ? failure.message : '';
  return withReason && message.length > 0 ? `${base}（${message}）` : base;
}
