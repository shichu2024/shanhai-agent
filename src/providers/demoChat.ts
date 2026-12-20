import type { ChatMessage, ChatRequest, ModelProvider, ProviderResponse } from './types.js';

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

export const DEMO_DELEGATE_TARGET = 'chat-worker-demo';
export const DEMO_WORK_CONFIRM = 'work-confirm';
const RESULT_HEAD_CHARS = 120;
const DEMO_DESCRIPTION_HEAD = 400;

type UserTurn = Extract<ChatMessage, { role: 'user' }>;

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
    if (last.role === 'tool_results') return this.summarize(last);
    if (last.role === 'assistant') return replyOf('（演示回复）无新的用户消息。');
    return this.answer(last, declared);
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
