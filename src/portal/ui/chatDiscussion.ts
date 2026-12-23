// 第八阶段批次 8C-2（设计 V0.4 §4.5 / §8 V-③；TASK-475）：互谈控制器的纯函数面——流跟随目标、发起表单校验。
//   只做判定，不发请求、不碰 DOM；控制器（chatConversationPage.ts）据此渲染与滚动。

import { CHAT_COPY, type ChatDiscussion } from './chatData.js';

export const DISCUSSION_MIN_PARTICIPANTS = 2;
export const DISCUSSION_MAX_PARTICIPANTS = 4;
export const DISCUSSION_DEFAULT_ROUNDS = 2;
const DISCUSSION_MAX_ROUNDS = 5;

/** 流跟随（§8 V-③）：进行中互谈的当前发言所属回合标识；无进行中互谈或当前发言不在条目里 → null（不滚动） */
export function discussionFollowTurnId(discussions: ReadonlyArray<ChatDiscussion>, turnIdOfTask: (taskId: string) => string | null): string | null {
  const active = discussions.find((d) => d.status === 'running') ?? null;
  if (active === null) return null;
  const speech = active.speeches.find((s) => s.taskId === active.currentTurnId) ?? null;
  return speech === null ? null : turnIdOfTask(speech.taskId);
}

/** 发起互谈的表单校验：议题非空、参与者 2–4 位、轮数 1–5；不合法 → 提示文案，否则 null */
export function discussionStartError(topic: string, participants: ReadonlyArray<string>, maxRounds: number): string | null {
  const unique = new Set(participants);
  const roundsOk = Number.isInteger(maxRounds) && maxRounds >= 1 && maxRounds <= DISCUSSION_MAX_ROUNDS;
  if (topic.trim().length === 0 || unique.size < DISCUSSION_MIN_PARTICIPANTS || unique.size > DISCUSSION_MAX_PARTICIPANTS || !roundsOk) return CHAT_COPY.discussionInvalidForm;
  return null;
}

/** 勾选 / 取消一位参与者（不可变更新）；超过上限时勾选不生效 */
export function toggleDiscussionParticipant(selected: ReadonlyArray<string>, agentId: string, checked: boolean): ReadonlyArray<string> {
  if (!checked) return selected.filter((id) => id !== agentId);
  if (selected.includes(agentId) || selected.length >= DISCUSSION_MAX_PARTICIPANTS) return selected;
  return [...selected, agentId];
}
