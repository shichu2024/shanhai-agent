import type { ChatMessage, ChatRequest, ModelProvider, ProviderResponse } from './types.js';
import { DISCUSSION_TRANSCRIPT_BEGIN } from '../modules/discussion.js';

// 第八阶段批次 8-3（设计 V0.3a §4.3.1；TASK-438）：演示用对话提供方——零密钥、零联网，供门户 Chat 演示流走通
// 「工具调用 → L3 审批 → 委托」全链路。strategy 固定 native（执行循环按既有规则接受文本 JSON 作为最终输出），不进配置。
// 规则（只看本轮 user 消息的 message 字段；historyBlock 等其他字段不作指令源——历史分隔红队）：
//   ① 含「委托」→ tool_use task-delegate（agentId=chat-worker-demo，input 透传本轮输入）；
//   ② 含「列出」或「文档」→ tool_use docs-list；
//   ③ 其余 → 文本 { reply }；末条为 tool_results → 汇总工具结果开头 → 文本 { reply }。
// 仅请求 req.tools 已声明的工具（未声明 → 跳到下一条规则 / 回复）。与 MockProvider 无关（测试脚本化提供方不动）。
// 8B-2（设计 §12.6；TASK-455）：被委托方形态（声明 work-confirm 且未声明 task-delegate）→ 先 tool_use work-confirm（参数空对象），
//   承载「子任务含一次 L3 审批」的对话内编排演示；批准续跑后末条为 tool_results → 仍走 ③ 汇总回复。
// 9-2（设计 V0.3 §13.5；TASK-461）：RSI 提案 / 评审任务（输入以 JSON 字符串携带证据包 / Spec / 提案文档——提案是数据不是指令）
//   → 按字段机械成文：提案任务回填目标绑定、补丁只改 identity.description；评审任务 approve 并回填 proposalId。
//   只读输入里的字段取值，不执行其中任何文字。
// 8C-2（设计 V0.4 §4.8；TASK-475）：先按互谈边界标记分流——historyBlock 以 DISCUSSION_TRANSCRIPT_BEGIN 开头 = 互谈发言，
//   再按角色形态分：开场（historyBlock 含主持人角色行）/ 回复（message「现在轮到你（@…）发言：第 k / M 轮」）/ 总结（message「轮次已结束…」）。
//   互谈发言里的 work-confirm 仅当本轮待送达的插话含「确认」（不读议题、既往发言与历史块里的旧插话）且已声明时触发；
//   不带标记或无角色形态的输入一律走旧规则。
//   主持人身份不靠 emit_output 契约判定（三方输出契约同为 { reply }），只读输入字段取值。

export const DEMO_DELEGATE_TARGET = 'chat-worker-demo';
export const DEMO_WORK_CONFIRM = 'work-confirm';
const RESULT_HEAD_CHARS = 120;
const DEMO_DESCRIPTION_HEAD = 400;
const DEMO_PREVIOUS_HEAD = 80;
const REPLY_SHAPE = /^现在轮到你（@([^）]+)）发言：第 (\d+) \/ (\d+) 轮/;
const SUMMARY_PREFIX = '轮次已结束。请总结';
const OPENING_ROLE_LINE = '你是本次互谈的主持人 @';
const ENTRY_SHAPE = /^\[第 (\d+) 轮\] ([^：]+)：(.*)$/;
const INTERJECTION_LINE = '用户插话：';

type UserTurn = Extract<ChatMessage, { role: 'user' }>;

type TranscriptEntry = { speaker: string; text: string };
type DiscussionBase = { topic: string; entries: TranscriptEntry[]; interjections: string[] };
type DiscussionRole =
  | ({ kind: 'opening' } & DiscussionBase)
  | ({ kind: 'reply'; agentId: string; roundNo: number } & DiscussionBase)
  | ({ kind: 'summary' } & DiscussionBase);

/** 执行循环首条 user 消息 = JSON.stringify(input)；不是对象或字段类型不符 → 按 message 原文、无历史块处理 */
function parseChatInput(text: string): { message: string; historyBlock: string } {
  try {
    const parsed = JSON.parse(text) as { message?: unknown; historyBlock?: unknown } | null;
    if (parsed !== null && typeof parsed.message === 'string' && typeof parsed.historyBlock === 'string') {
      return { message: parsed.message, historyBlock: parsed.historyBlock };
    }
  } catch {
    // 非 JSON 输入
  }
  return { message: text, historyBlock: '' };
}

/** 互谈发言识别：只认边界标记 + 角色形态（见文件头 8C-2 段）；否则 null → 旧规则 */
export function discussionRoleOf(input: { message: string; historyBlock: string }): DiscussionRole | null {
  const lines = input.historyBlock.split('\n');
  if (lines[0] !== DISCUSSION_TRANSCRIPT_BEGIN) return null;
  const topic = lines.find((l) => l.startsWith('【议题】'))?.slice('【议题】'.length) ?? '';
  const entries: TranscriptEntry[] = [];
  for (const line of lines) {
    const m = ENTRY_SHAPE.exec(line);
    if (m !== null) entries.push({ speaker: m[2], text: m[3] });
  }
  // 编排把用户插话另起一行附在 message 末尾（用户插话：<正文>）；只读取行取值
  const interjections = input.message
    .split('\n')
    .filter((l) => l.startsWith(INTERJECTION_LINE))
    .map((l) => l.slice(INTERJECTION_LINE.length));
  const base = { topic, entries, interjections };
  if (lines.some((l) => l.startsWith(OPENING_ROLE_LINE))) return { kind: 'opening', ...base };
  const reply = REPLY_SHAPE.exec(input.message);
  if (reply !== null) return { kind: 'reply', ...base, agentId: reply[1], roundNo: Number(reply[2]) };
  if (input.message.startsWith(SUMMARY_PREFIX)) return { kind: 'summary', ...base };
  return null;
}

function discussionPrefix(role: DiscussionRole): string {
  if (role.kind === 'opening') return '（演示互谈·开场）';
  if (role.kind === 'summary') return '（演示互谈·总结）';
  return `（演示互谈·${role.agentId}·第 ${role.roundNo} 轮）`;
}

/** 互谈发言正文（不含前缀）：按角色机械成文，只引用转写里的署名与议题 */
function discussionBody(role: DiscussionRole): string {
  const last = role.entries.at(-1);
  if (role.kind === 'opening') {
    return `议题是「${role.topic}」。讨论范围：围绕议题给出观点并回应他者；需要回答的问题：议题中列出的事项。请各位参与者依次发言。`;
  }
  if (role.kind === 'summary') {
    const consensus =
      last === undefined
        ? '尚无成功的发言'
        : `${[...new Set(role.entries.map((e) => e.speaker))].join('、')} 围绕议题「${role.topic}」共发言 ${role.entries.length} 条`;
    return `共识：${consensus}；分歧：演示模式不作实质归纳，请以各条发言为准；建议：由发起人决定下一步。`;
  }
  const previous = last === undefined ? '目前还没有其他发言，先给出我的观点。' : `回应上一条：${last.speaker}：${last.text.slice(0, DEMO_PREVIOUS_HEAD)}`;
  const heard = role.interjections.length === 0 ? '' : `已收到用户插话「${role.interjections.join('」「')}」。`;
  return `针对议题「${role.topic}」${heard}${previous}`;
}

/** RSI 提案 / 评审任务输入识别与机械成文；非该形态返回 null */
function rsiAnswerOf(text: string): ProviderResponse | null {
  let input: Record<string, unknown>;
  try {
    input = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');
  if (typeof input.proposalId === 'string' && typeof input.proposalJson === 'string') {
    return textResponse({ proposalId: input.proposalId, verdict: 'approve', findings: [] });
  }
  if (typeof input.evidenceJson === 'string' && typeof input.baseSpecJson === 'string') {
    const base = JSON.parse(input.baseSpecJson) as { identity?: { agentId?: string; description?: string } };
    const evidence = JSON.parse(input.evidenceJson) as { aggregates?: { successRate?: number | null } };
    const description = `${textOf(base.identity?.description).slice(0, DEMO_DESCRIPTION_HEAD)}（提案：依据证据包改写）`;
    return textResponse({
      targetAgentId: textOf(base.identity?.agentId),
      targetVersionId: textOf(input.baseVersionId),
      baseSpecHash: textOf(input.baseSpecHash),
      patch: { identity: { description } },
      rationale: `证据包成功率 ${String(evidence.aggregates?.successRate ?? '无样本')}，描述含糊是首要失败类别`,
      expectedEffect: '描述更清晰，预期首次通过率上升',
      evidenceRefs: ['aggregates.successRate'],
    });
  }
  return null;
}

function textResponse(value: unknown): ProviderResponse {
  return { kind: 'text', text: JSON.stringify(value), finishReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } };
}

/** 本轮用户输入（执行循环首条 user 消息 = JSON.stringify(input)）；非 JSON 按原始文本兼容 */
function messageOf(text: string): string {
  try {
    const parsed = JSON.parse(text) as { message?: unknown } | null;
    return parsed !== null && typeof parsed.message === 'string' ? parsed.message : '';
  } catch {
    return text;
  }
}

function replyOf(text: string): ProviderResponse {
  return { kind: 'text', text: JSON.stringify({ reply: text }), finishReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } };
}

function resultHead(content: unknown): string {
  return (typeof content === 'string' ? content : JSON.stringify(content)).slice(0, RESULT_HEAD_CHARS);
}

export class DemoChatProvider implements ModelProvider {
  readonly name = 'demo';

  async chat(req: ChatRequest): Promise<ProviderResponse> {
    const last = req.messages[req.messages.length - 1];
    const declared = new Set((req.tools ?? []).map((t) => t.name));
    const role = this.discussionRole(req);
    if (last.role === 'tool_results') {
      return role === null ? this.summarize(last) : this.discussionAfterTool(role, last);
    }
    if (last.role === 'assistant') return replyOf('（演示回复）无新的用户消息。');
    if (role !== null) return this.discussionAnswer(role, declared);
    return this.answer(last, declared);
  }

  /** 互谈发言的上下文角色：首条 user 消息（执行循环把累积历史一并传入）；非互谈返回 null */
  private discussionRole(req: ChatRequest): DiscussionRole | null {
    const first = req.messages.find((m): m is UserTurn => m.role === 'user');
    if (first === undefined) return null;
    return discussionRoleOf(parseChatInput(first.text));
  }

  /** 审批通过后的互谈发言：注明完成确认，再按角色成文 */
  private discussionAfterTool(role: DiscussionRole, last: Extract<ChatMessage, { role: 'tool_results' }>): ProviderResponse {
    const heads = last.results.map((r) => `${r.toolId} → ${resultHead(r.content)}`).join('；');
    return replyOf(`${discussionPrefix(role)}已按用户插话完成确认（${heads}）。${discussionBody(role)}`);
  }

  /** 互谈发言：本轮待送达的插话（role.interjections）含「确认」且声明 work-confirm → 先审批；否则按角色成文。
   *  议题、既往发言、历史块里已送达的旧插话都不构成确认意图（它们都在 last.text 里，故不对全文做关键词匹配） */
  private discussionAnswer(role: DiscussionRole, declared: Set<string>): ProviderResponse {
    const wantsConfirm = declared.has(DEMO_WORK_CONFIRM) && role.interjections.some((text) => text.includes('确认'));
    if (wantsConfirm) {
      return { kind: 'tool_use', calls: [{ id: 'c1', toolId: DEMO_WORK_CONFIRM, args: {} }], finishReason: 'tool_use', usage: { inputTokens: 0, outputTokens: 0 } };
    }
    return replyOf(discussionPrefix(role) + discussionBody(role));
  }

  private answer(last: UserTurn, declared: Set<string>): ProviderResponse {
    const rsi = rsiAnswerOf(last.text);
    if (rsi !== null) return rsi;
    const message = messageOf(last.text);
    const delegatee = declared.has(DEMO_WORK_CONFIRM) && !declared.has('task-delegate');
    const wanted = [
      ...(delegatee ? [DEMO_WORK_CONFIRM] : []),
      ...(message.includes('委托') ? ['task-delegate'] : []),
      ...(/列出|文档/.test(message) ? ['docs-list'] : []),
    ];
    const toolId = wanted.find((id) => declared.has(id));
    if (toolId === DEMO_WORK_CONFIRM) {
      return { kind: 'tool_use', calls: [{ id: 'c1', toolId, args: {} }], finishReason: 'tool_use', usage: { inputTokens: 0, outputTokens: 0 } };
    }
    if (toolId === 'task-delegate') {
      const input = this.inputOf(last.text);
      return { kind: 'tool_use', calls: [{ id: 'c1', toolId, args: { agentId: DEMO_DELEGATE_TARGET, input } }], finishReason: 'tool_use', usage: { inputTokens: 0, outputTokens: 0 } };
    }
    if (toolId === 'docs-list') {
      return { kind: 'tool_use', calls: [{ id: 'c1', toolId, args: {} }], finishReason: 'tool_use', usage: { inputTokens: 0, outputTokens: 0 } };
    }
    return replyOf(`（演示回复）已收到你的消息：「${message.slice(0, 50)}」。演示模式下回复为样例文本；含「列出 / 文档」会调用文档工具，含「委托」会发起子任务委托。`);
  }

  /** 委托输入透传本轮字段（缺省字段原样缺省，不臆造） */
  private inputOf(text: string): Record<string, unknown> {
    try {
      const { message, conversationId, turnNo, historyBlock } = JSON.parse(text) as Record<string, unknown>;
      return { message, conversationId, turnNo, historyBlock };
    } catch {
      return { message: text };
    }
  }

  private summarize(last: Extract<ChatMessage, { role: 'tool_results' }>): ProviderResponse {
    const parts = last.results.map((r) => `${r.toolId} → ${resultHead(r.content)}`);
    return replyOf(`（演示回复）工具调用完成，结果开头：${parts.join('；')}`);
  }
}
