// 第八阶段批次 8-2（设计 V0.3a §4.1.2；8B-1a §12.2；TASK-436；TASK-480 自 chatConversationPage.ts 拆出）：会话页反馈条纯函数——
//   认证失效判定、写操作结果 → 反馈条、码面文案附加服务端白话原因。

import { CHAT_COPY } from './chatData.js';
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

/** 互谈准入被拒清单（8G D-2，TASK-483）：按参与者归并（保持首次出现顺序）、同一参与者的工具按出现顺序；
 *  名称经 nameOf 解析，解析不到回落 agentId；空清单 → 空串（调用方不附加）。返回纯文本，渲染方写入 HTML 前须转义 */
export function admissionRejectionText(violations: ReadonlyArray<{ agentId: string; toolId: string; reason: string }>, nameOf: (agentId: string) => string): string {
  if (violations.length === 0) return '';
  const groups: Array<{ agentId: string; tools: string[] }> = [];
  const indexOf = new Map<string, number>();
  for (const v of violations) {
    const i = indexOf.get(v.agentId);
    if (i === undefined) {
      indexOf.set(v.agentId, groups.length);
      groups.push({ agentId: v.agentId, tools: [v.toolId] });
    } else {
      groups[i].tools.push(v.toolId);
    }
  }
  return `${CHAT_COPY.admissionRejected}：${groups.map((g) => `${nameOf(g.agentId) || g.agentId}${CHAT_COPY.admissionRejectedSeparator}${g.tools.join('、')}`).join('；')}`;
}

/** 发起互谈被拒时的反馈文案（8G D-2，TASK-483；返修 R1）：错误体带有效的被拒清单 → 服务端给出的原因 + 句号 + 清单
 *  （清单已经说明是谁、哪个工具被拒，不再附码面的通用文案，也不给原因套括号；服务端未给出原因时只给清单）。
 *  没有有效清单（未带、形状不对、空数组）或网络失败 → 与本批修改之前逐字相同。返回纯文本，渲染方写入 HTML 前须转义 */
export function discussionStartFailureText(failure: ApiFailure, nameOf: (agentId: string) => string): string {
  if (failure.kind === 'http') {
    const rejected = admissionRejectionText(failure.violations ?? [], nameOf);
    if (rejected !== '') return failure.message.trim() === '' ? rejected : `${failure.message}。${rejected}`;
  }
  return failureTextWithReason(failure, true);
}
