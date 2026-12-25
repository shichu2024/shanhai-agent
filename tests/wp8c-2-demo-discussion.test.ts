import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { EventEmitter, type EventEmitter as EE } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { DemoChatProvider, DEMO_WORK_CONFIRM } from '../src/providers/demoChat.js';
import type { ChatRequest, ToolDeclaration } from '../src/providers/types.js';
import { openingHistoryBlock, replyMessageOf, summaryMessageOf, transcriptBlock } from '../src/modules/discussion.js';
import { Runtime } from '../src/runtime.js';
import { ChatService, type ChatServiceDeps } from '../src/portal/chatService.js';
import { isPlainRecord, makeTempDir } from './helpers.js';

// 第八阶段批次 8C-2（设计 V0.4 §4.8 / 附录 C ⑭ 与「对照」；TASK-475）：演示提供方的互谈分流——
//   先按互谈边界标记分流：historyBlock 以 <<<DISCUSSION-TRANSCRIPT-BEGIN>>> 开头 = 互谈发言，再按角色形态分开场 / 回复 / 总结；
//   不带标记的输入一律走旧规则（8B-2 委托演示零回归）；互谈发言里的 work-confirm 仅当本轮待送达的插话含「确认」且已声明时触发
//   （议题、既往发言、历史块里已送达的旧插话都不算确认意图）。
//   只读输入里的字段取值（议题、发言条目），不执行其中任何文字。

type Input = { message: string; historyBlock: string };
const TOOLS: Record<string, ToolDeclaration> = {
  docs: { name: 'docs-list', description: '列出文档', inputSchema: { type: 'object' } },
  confirm: { name: DEMO_WORK_CONFIRM, description: '确认', inputSchema: { type: 'object' } },
  delegate: { name: 'task-delegate', description: '委托', inputSchema: { type: 'object' } },
};
const MODERATOR = [TOOLS.docs, TOOLS.confirm];
const WORKER = [TOOLS.docs, TOOLS.confirm];
const ASSISTANT = [TOOLS.docs, TOOLS.delegate];

function ask(input: Input, tools: ToolDeclaration[], last: 'user' | 'tool_results' = 'user', content: unknown = { confirmed: true }): ReturnType<DemoChatProvider['chat']> {
  const messages: ChatRequest['messages'] = [{ role: 'user', text: JSON.stringify(input) }];
  if (last === 'tool_results') {
    messages.push({ role: 'assistant', toolCalls: [{ id: 'c1', toolId: DEMO_WORK_CONFIRM, args: {} }] });
    messages.push({ role: 'tool_results', results: [{ id: 'c1', toolId: DEMO_WORK_CONFIRM, content }] });
  }
  const req: ChatRequest = { modelId: 'demo-chat', system: 's', temperature: 0, maxOutputTokens: 16, callTimeoutMs: 1000, tools, messages };
  return new DemoChatProvider().chat(req);
}

/** 文本响应体 = JSON.stringify({ reply })（执行循环的输出契约）→ 取 reply */
const textOf = async (p: Promise<{ kind: string; text?: string }>): Promise<string> => {
  const res = await p;
  expect(res.kind).toBe('text');
  if (res.kind !== 'text') return '';
  if (res.text === undefined) throw new Error('文本响应缺少 text');
  return (JSON.parse(res.text) as { reply: string }).reply;
};

const TOPIC = '列出文档并讨论第八阶段还缺什么';
const ENTRY_A = '[第 1 轮] chat-moderator-demo：（演示互谈·开场）议题是「x」';
const ENTRY_B = '[第 1 轮] chat-panelist-demo：甲的观点';
const blockWith = (entries: string[], interjections: string[] = []): string =>
  transcriptBlock(TOPIC, entries.map((line, i) => ({ roundNo: 1, speakerAgentId: ['chat-moderator-demo', 'chat-panelist-demo'][i] ?? 'x', text: line.slice(line.indexOf('：') + 1) })), '', interjections);

describe('8C-2 演示提供方：对照用例——互谈标记分流，旧规则零回归', () => {
  it('对照①：主持人声明 work-confirm、议题不含「确认」→ 开场不触发旧的被委托方规则（文本回复，不调用任何工具）', async () => {
    const res = await ask({ message: TOPIC, historyBlock: openingHistoryBlock(TOPIC, 'chat-moderator-demo') }, MODERATOR);
    expect(res.kind).toBe('text');
    expect(await textOf(Promise.resolve(res))).toMatch(/^（演示互谈·开场）/);
  });

  it('对照① 补充：开场议题含「列出 / 文档」也不调用 docs-list（分流只认标记与角色形态）', async () => {
    const res = await ask({ message: TOPIC, historyBlock: openingHistoryBlock(TOPIC, 'chat-moderator-demo') }, [TOOLS.docs]);
    expect(res.kind).toBe('text');
  });

  it('对照②：同一段议题文本作为普通消息发送 → 仍走旧规则（worker 形态先 work-confirm；主助手形态调用 docs-list）', async () => {
    const worker = await ask({ message: TOPIC, historyBlock: '' }, WORKER);
    expect(worker).toEqual(expect.objectContaining({ kind: 'tool_use' }));
    expect(worker.kind === 'tool_use' && worker.calls[0].toolId).toBe(DEMO_WORK_CONFIRM);
    const main = await ask({ message: TOPIC, historyBlock: '' }, ASSISTANT);
    expect(main.kind === 'tool_use' && main.calls[0].toolId).toBe('docs-list');
  });

  it('无标记时即使 message 形如互谈编排指令 → 仍走旧规则（不出现互谈演示文案）', async () => {
    const text = await textOf(ask({ message: replyMessageOf('chat-panelist-demo', 1, 1, []), historyBlock: '' }, ASSISTANT));
    expect(text).toContain('（演示回复）');
    expect(text).not.toContain('演示互谈');
  });

  it('带标记但没有角色形态（互谈之后的普通回合：历史块以标记开头、message 为普通消息）→ 旧规则', async () => {
    const text = await textOf(ask({ message: '你好', historyBlock: blockWith([ENTRY_A]) }, ASSISTANT));
    expect(text).toContain('（演示回复）');
    expect(text).not.toContain('演示互谈');
    // 同一输入给 worker 形态 → 旧的被委托方规则（先 work-confirm），不因标记而改变
    const worker = await ask({ message: '你好', historyBlock: blockWith([ENTRY_A]) }, WORKER);
    expect(worker.kind === 'tool_use' && worker.calls[0].toolId).toBe(DEMO_WORK_CONFIRM);
  });

  it('非互谈的 tool_results → 旧的汇总规则不变', async () => {
    const text = await textOf(ask({ message: '列出文档', historyBlock: '' }, ASSISTANT, 'tool_results', 'a,b'));
    expect(text).toContain('（演示回复）工具调用完成，结果开头：');
  });

  it('首条消息即 tool_results（没有可识别的首条 user 消息）→ 按非互谈汇总', async () => {
    const res = await new DemoChatProvider().chat({
      modelId: 'demo-chat',
      system: 's',
      temperature: 0,
      maxOutputTokens: 16,
      callTimeoutMs: 1000,
      tools: ASSISTANT,
      messages: [{ role: 'tool_results', results: [{ id: 'c1', toolId: 'docs-list', content: 'x' }] }],
    });
    expect(res.kind === 'text' && (JSON.parse(res.text) as { reply: string }).reply).toContain('（演示回复）工具调用完成');
  });
});

describe('8C-2 演示提供方：互谈发言按角色机械成文', () => {
  it('开场 → 文本「（演示互谈·开场）」并带议题', async () => {
    const text = await textOf(ask({ message: TOPIC, historyBlock: openingHistoryBlock(TOPIC, 'chat-moderator-demo') }, MODERATOR));
    expect(text.startsWith('（演示互谈·开场）议题是「')).toBe(true);
    expect(text).toContain(TOPIC);
  });

  it('回复 → 「（演示互谈·<agentId>·第 k 轮）针对议题「…」回应上一条：」并引用最后一条发言的署名', async () => {
    const text = await textOf(ask({ message: replyMessageOf('chat-panelist-demo', 1, 1, []), historyBlock: blockWith([ENTRY_A, ENTRY_B]) }, MODERATOR));
    expect(text.startsWith(`（演示互谈·chat-panelist-demo·第 1 轮）针对议题「${TOPIC}」回应上一条：`)).toBe(true);
    expect(text).toContain('chat-panelist-demo：');
    expect(text).not.toContain('chat-moderator-demo：');
  });

  it('转写块缺【议题】行 → 议题按空串处理，不抛错', async () => {
    const text = await textOf(ask({ message: replyMessageOf('chat-panelist-demo', 1, 1, []), historyBlock: `<<<DISCUSSION-TRANSCRIPT-BEGIN>>>\n[第 1 轮] chat-moderator-demo：议题略` }, MODERATOR));
    expect(text.startsWith('（演示互谈·chat-panelist-demo·第 1 轮）针对议题「」回应上一条：chat-moderator-demo：议题略')).toBe(true);
  });

  it('回复（尚无其他发言）→ 说明目前没有可回应的发言', async () => {
    const text = await textOf(ask({ message: replyMessageOf('chat-panelist-demo', 2, 3, []), historyBlock: blockWith([]) }, MODERATOR));
    expect(text.startsWith('（演示互谈·chat-panelist-demo·第 2 轮）针对议题「')).toBe(true);
    expect(text).toContain('目前还没有其他发言');
  });

  it('回复（用户插话不含「确认」或未声明 work-confirm）→ 文本回复并注明收到的插话', async () => {
    const text = await textOf(
      ask({ message: replyMessageOf('chat-panelist-demo', 1, 1, ['请补充风险']), historyBlock: blockWith([ENTRY_A], ['请补充风险']) }, MODERATOR),
    );
    expect(text.startsWith('（演示互谈·chat-panelist-demo·第 1 轮）')).toBe(true);
    expect(text).toContain('用户插话「请补充风险」');
    const noTool = await ask({ message: replyMessageOf('chat-panelist-demo', 1, 1, ['请先确认再发言']), historyBlock: blockWith([ENTRY_A], ['请先确认再发言']) }, [TOOLS.docs]);
    expect(noTool.kind).toBe('text');
  });

  it('互谈内插话含「确认」且声明 work-confirm → 新 8C 审批路径触发；工具结果返回后以互谈文案回复', async () => {
    const message = replyMessageOf('chat-worker-demo', 1, 1, ['请先确认再发言']);
    const res = await ask({ message, historyBlock: blockWith([ENTRY_A], ['请先确认再发言']) }, WORKER);
    expect(res).toEqual({ kind: 'tool_use', calls: [{ id: 'c1', toolId: DEMO_WORK_CONFIRM, args: {} }], finishReason: 'tool_use', usage: { inputTokens: 0, outputTokens: 0 } });
    const text = await textOf(ask({ message, historyBlock: blockWith([ENTRY_A], ['请先确认再发言']) }, WORKER, 'tool_results'));
    expect(text.startsWith('（演示互谈·chat-worker-demo·第 1 轮）')).toBe(true);
    expect(text).toContain('完成确认');
  });

  it('总结 → 「（演示互谈·总结）共识：…；分歧：…；建议：…」', async () => {
    const text = await textOf(ask({ message: summaryMessageOf([]), historyBlock: blockWith([ENTRY_A, ENTRY_B]) }, MODERATOR));
    expect(text).toMatch(/^（演示互谈·总结）共识：.+；分歧：.+；建议：.+$/);
    expect(text).toContain('chat-moderator-demo、chat-panelist-demo');
    expect(text).toContain('2 条');
  });

  it('总结（无成功发言）→ 共识说明尚无发言', async () => {
    const text = await textOf(ask({ message: summaryMessageOf([]), historyBlock: blockWith([]) }, MODERATOR));
    expect(text).toContain('共识：尚无成功的发言');
  });
});

describe('8C-2 R1：互谈发言的 work-confirm 只认本轮待送达的插话（R1 返修 P1-①）', () => {
  const CONFIRM_TOPIC = '请确认发布范围';
  const SPOKEN_CONFIRM = '请先确认接口约定';

  it('开场：仅议题含「确认」、已声明 work-confirm → 文本回复，不请求审批', async () => {
    const res = await ask({ message: CONFIRM_TOPIC, historyBlock: openingHistoryBlock(CONFIRM_TOPIC, 'chat-moderator-demo') }, MODERATOR);
    expect(res.kind).toBe('text');
  });

  it('开场：历史块里已送达的旧插话含「确认」、本轮无新插话 → 文本回复', async () => {
    const lines = openingHistoryBlock(CONFIRM_TOPIC, 'chat-moderator-demo').split('\n');
    lines.splice(lines.length - 1, 0, '【用户插话】', `用户插话：${SPOKEN_CONFIRM}`);
    const res = await ask({ message: '补充说明', historyBlock: lines.join('\n') }, MODERATOR);
    expect(res.kind).toBe('text');
  });

  it('回复：仅议题含「确认」、已声明 work-confirm → 文本回复', async () => {
    const res = await ask({ message: replyMessageOf('chat-panelist-demo', 1, 2, []), historyBlock: blockWith([ENTRY_A], []).replace(/【议题】.*/, `【议题】${CONFIRM_TOPIC}`) }, WORKER);
    expect(res.kind).toBe('text');
  });

  it('回复：仅此前发言含「确认」→ 文本回复', async () => {
    const text = await textOf(ask({ message: replyMessageOf('chat-panelist-demo', 1, 2, []), historyBlock: blockWith([ENTRY_A, `[第 1 轮] chat-panelist-demo：${SPOKEN_CONFIRM}`]) }, WORKER));
    expect(text.startsWith('（演示互谈·chat-panelist-demo·第 1 轮）')).toBe(true);
    expect(text).not.toContain('完成确认');
  });

  it('回复：历史块里已送达的旧插话含「确认」、本轮没有新插话 → 文本回复', async () => {
    const text = await textOf(ask({ message: replyMessageOf('chat-panelist-demo', 2, 2, []), historyBlock: blockWith([ENTRY_A], [SPOKEN_CONFIRM]) }, WORKER));
    expect(text.startsWith('（演示互谈·chat-panelist-demo·第 2 轮）')).toBe(true);
    expect(text).not.toContain('完成确认');
  });

  it('总结：仅议题含「确认」→ 文本回复', async () => {
    const res = await ask({ message: summaryMessageOf([]), historyBlock: blockWith([ENTRY_A]).replace(/【议题】.*/, `【议题】${CONFIRM_TOPIC}`) }, MODERATOR);
    expect(res.kind).toBe('text');
  });

  it('正向对照：本轮插话含「确认」且已声明 work-confirm → 请求审批（回复与总结两个角色）', async () => {
    const reply = await ask({ message: replyMessageOf('chat-panelist-demo', 1, 2, [SPOKEN_CONFIRM]), historyBlock: blockWith([ENTRY_A], []) }, WORKER);
    expect(reply).toEqual(expect.objectContaining({ kind: 'tool_use' }));
    const summary = await ask({ message: summaryMessageOf([SPOKEN_CONFIRM]), historyBlock: blockWith([ENTRY_A], []) }, MODERATOR);
    expect(summary.kind === 'tool_use' && summary.calls[0].toolId).toBe(DEMO_WORK_CONFIRM);
  });
});

describe('8C-2 演示 Spec 与真实执行循环的互谈演示流', () => {
  function loadSpec(name: string): Record<string, unknown> {
    return JSON.parse(readFileSync(path.resolve('specs', name), 'utf8')) as Record<string, unknown>;
  }

  it('chat-moderator-demo.json / chat-panelist-demo.json 入库，只声明只读文档工具，可通过注册发布', () => {
    for (const [name, agentId] of [
      ['chat-moderator-demo.json', 'chat-moderator-demo'],
      ['chat-panelist-demo.json', 'chat-panelist-demo'],
    ]) {
      const spec = loadSpec(name);
      expect(spec.identity).toMatchObject({ agentId });
      const tools = (spec.toolPolicy as { tools: { toolId: string; riskLevel: string }[] }).tools;
      expect(tools).toEqual([
        { toolId: 'docs-list', riskLevel: 'L0' },
        { toolId: 'docs-read', riskLevel: 'L0' },
      ]);
      expect(spec.approvalPolicy).toBeUndefined();
    }
  });

  it('演示流：开场 → 参与者（插话含「确认」→ work-confirm 审批 → 卡片内批准后续跑）→ 总结 → 互谈结束', async () => {
    const dir = makeTempDir('spec');
    const rt = Runtime.withProvider(new DemoChatProvider(), ['demo-chat', 'glm-4.6'], dir, process.cwd());
    let chat: ChatService | undefined;
    try {
      rt.startup('test');
      for (const name of ['chat-moderator-demo.json', 'chat-panelist-demo.json', 'chat-worker-demo.json']) {
        const spec = loadSpec(name);
        const versionId = rt.registry.registerSpec(spec, 'test', {
          getTool: (id) => {
            const t = rt.registry.getTool(id);
            return t ? { toolId: t.toolId, riskLevel: t.riskLevel, status: t.status, implVersion: t.implVersion, controlledFieldsSchema: t.controlledFieldsSchema } : null;
          },
          modelWhitelist: rt.gateway.modelWhitelist,
        });
        const agentId = isPlainRecord(spec.identity) ? spec.identity.agentId : undefined;
        if (typeof agentId !== 'string') throw new Error(`${name} 的 identity.agentId 应为字符串`);
        rt.registry.release(agentId, versionId, 'test');
      }
      const cm = rt.conversations;
      cm.createConversation('chat-moderator-demo', { conversationId: 'c-demo', title: '互谈演示' });
      cm.addParticipant('c-demo', 'chat-panelist-demo');
      cm.addParticipant('c-demo', 'chat-worker-demo');
      const children: EE[] = [];
      const spawnRun: ChatServiceDeps['spawnRun'] = (taskId, by, opts) => {
        const child = new EventEmitter();
        children.push(child);
        const options = (opts ?? { resume: false }) as { resume?: boolean };
        // 真实执行循环在「子进程」里跑（异步），结束后 emit exit 触发槽位释放与终态钩子
        setTimeout(() => {
          rt.tasks
            .runTask(taskId, null, options.resume ? { resume: true } : undefined)
            .then(() => child.emit('exit', 0, null), () => child.emit('exit', 1, null));
        }, 0);
        return { pid: 4100 + children.length, logFile: `chat-${taskId}.log`, child: child as unknown as ChildProcess };
      };
      chat = new ChatService({ rt, by: 'portal', spawnRun, observeMs: 5 });
      const started = chat.discussions.start('c-demo', { topic: TOPIC, participants: ['chat-worker-demo', 'chat-panelist-demo'], maxRounds: 1 });
      // 开场在途时插话 → 带入下一位（worker）的 message
      chat.discussions.interject(started.discussionId, '请先确认再发言');
      await waitUntil(() => pendingTaskOf(rt) !== null, 'worker 挂起审批', rt);
      const workerTaskId = pendingTaskOf(rt)!;
      expect(rt.tasks.getTask(workerTaskId)).toMatchObject({ status: 'paused', agentId: 'chat-worker-demo' });
      rt.approvals.approve(rt.approvals.pendingForTask(workerTaskId)!.requestId, 'human');
      await chat.resume(workerTaskId);
      await waitUntil(() => discussionStatus(rt, started.discussionId) === 'ended', '互谈结束', rt);
      const row = db(rt).prepare('SELECT status, endReason, summaryTurnId FROM discussion WHERE discussionId = ?').get(started.discussionId) as { status: string; endReason: string; summaryTurnId: string | null };
      expect(row).toMatchObject({ status: 'ended', endReason: 'rounds_exhausted' });
      expect(row.summaryTurnId).not.toBeNull();
      const replies = db(rt)
        .prepare('SELECT ct.taskId AS taskId FROM discussion_turn dt JOIN conversation_turn ct ON ct.turnId = dt.turnId WHERE dt.discussionId = ? ORDER BY dt.seqNo')
        .all(started.discussionId)
        .map((r) => (rt.trace.readEvents((r as { taskId: string }).taskId).find((e) => e.eventType === 'task_succeeded') as unknown as { output: { reply: string } }).output.reply);
      expect(replies).toHaveLength(4);
      expect(replies[0].startsWith('（演示互谈·开场）')).toBe(true);
      expect(replies[1].startsWith('（演示互谈·chat-worker-demo·第 1 轮）')).toBe(true);
      expect(replies[1]).toContain('完成确认');
      expect(replies[2].startsWith('（演示互谈·chat-panelist-demo·第 1 轮）')).toBe(true);
      expect(replies[3].startsWith('（演示互谈·总结）')).toBe(true);
    } finally {
      chat?.close();
      (rt as unknown as { close: () => void }).close();
    }
  });
});

function db(rt: Runtime): import('better-sqlite3').Database {
  return (rt as unknown as { db: import('better-sqlite3').Database }).db;
}

function pendingTaskOf(rt: Runtime): string | null {
  const rows = db(rt).prepare("SELECT taskId FROM task_record WHERE agentId = 'chat-worker-demo' AND status = 'paused'").all() as { taskId: string }[];
  return rows[0]?.taskId ?? null;
}

function discussionStatus(rt: Runtime, discussionId: string): string {
  const row = db(rt).prepare('SELECT status FROM discussion WHERE discussionId = ?').get(discussionId) as { status: string } | undefined;
  return row?.status ?? '';
}

async function waitUntil(probe: () => boolean, what: string, _rt: Runtime): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
