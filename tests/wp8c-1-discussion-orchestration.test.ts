import { describe, it, expect, vi } from 'vitest';
import { ProviderError } from '../src/providers/types.js';
import { registerAndRelease } from './helpers.js';
import { chatSpec, type DiscFixture } from './wp8c-1-fixture.js';
import {
  countsOf,
  dbOf,
  discussionRow,
  exitChild,
  fail,
  inputOf,
  makeDisc,
  rebuild,
  setStatus,
  startBody,
  startOpening,
  succeed,
} from './wp8c-1-fixture.js';

// 第八阶段批次 8C-1（设计 V0.4 §6 / §7；TASK-473）：互谈编排服务面——固定轮转 / 表 7.1a 终态钩子 / 暂停与继续 / 插话 /
// 停止 / 重启对账 / 并发推进 / §7.4 历史块。

type Started = { discussionId: string; turnId: string; taskId: string };

const codeOf = (err: unknown): string => (err as { code: string }).code;

/** 真实执行循环把发言驱动到成功，再让执行进程退出（槽位释放 → 终态钩子 → 下一位同步拉起） */
async function step(f: DiscFixture, taskId: string, reply: string): Promise<string> {
  await succeed(f, taskId, reply);
  exitChild(f, taskId);
  return f.calls.at(-1)!.taskId;
}

/** 走完开场（成功），返回第 1 轮首位任务 */
async function toFirstReply(f: DiscFixture): Promise<{ started: Started; first: string }> {
  const started = startOpening(f);
  const first = await step(f, started.taskId, '先列风险再谈收益');
  return { started, first };
}

function rolesOf(f: DiscFixture, discussionId: string): string[] {
  return (dbOf(f.h.rt).prepare('SELECT role FROM discussion_turn WHERE discussionId = ? ORDER BY seqNo').all(discussionId) as { role: string }[]).map((r) => r.role);
}

describe('WP8C-1 发起：参数校验 / 只读准入 / 互斥（§6.1 / §4.3）', () => {
  it('合法入参 → 建 discussion（running）+ 开场回合；开场输入 message=议题原文、historyBlock 带互谈标记与主持人角色行', async () => {
    const f = makeDisc();
    const started = startOpening(f, startBody({ moderator: 'chat-m', maxRounds: 3 }));
    const row = discussionRow(f, started.discussionId);
    expect(row).toMatchObject({
      conversationId: 'c1',
      rootTurnId: started.turnId,
      moderatorAgentId: 'chat-m',
      participantsJson: JSON.stringify(['chat-a', 'chat-b']),
      maxRounds: 3,
      status: 'running',
      currentTurnId: started.taskId,
      roundNo: 0,
      pausedDurationMs: 0,
      pendingInterjectionsJson: '[]',
    });
    expect(row.maxModelCalls).toBe(80); // 预算缺省：参与者 2 × 10 × 3 轮 + 主持人 10 × 2
    expect(row.maxWallClockMs).toBe(1_800_000);
    expect(rolesOf(f, started.discussionId)).toEqual(['opening']);
    const input = inputOf(f, started.taskId);
    expect(input).toMatchObject({ conversationId: 'c1', turnNo: 1, message: '评审发布方案' });
    expect(input.historyBlock.startsWith('<<<DISCUSSION-TRANSCRIPT-BEGIN>>>\n')).toBe(true);
    expect(input.historyBlock).toContain('你是本次互谈的主持人 @chat-m');
    expect(input.historyBlock).toContain('【议题】评审发布方案'); // 开场转写块含议题；不注入会话历史
    expect(f.calls.map((c) => c.taskId)).toEqual([started.taskId]);
  });

  it('参数不合法 → invalid_discussion 且零副作用（任务 / 回合 / 互谈行均为 0）', () => {
    const f = makeDisc();
    for (const body of [startBody({ topic: '   ' }), startBody({ participants: ['chat-a'] }), startBody({ participants: ['chat-a', 'x'] }), startBody({ maxRounds: 9 })]) {
      expect(codeOf(caught(() => startOpening(f, body)))).toBe('invalid_discussion');
    }
    expect(countsOf(f)).toEqual({ tasks: 0, turns: 0, discussions: 0, discussionTurns: 0 });
  });

  it('只读准入：参与者或主持人声明 L1 / L2 / external / 未登记工具 → invalid_discussion 列出违规，零任务', () => {
    // L2 须带 controlledFields 才能通过 Spec 注册准入（R-3）——登记成功后才轮到互谈的只读准入拒绝
    const f = makeDisc({ 'chat-a': [{ toolId: 'l1-op', riskLevel: 'L1' }, { toolId: 'l2-op', riskLevel: 'L2', controlledFields: { paramRanges: {} } }] });
    const err = caught(() => startOpening(f));
    expect(codeOf(err)).toBe('invalid_discussion');
    expect((err as { detail: { violations: unknown[] } }).detail.violations).toEqual([
      { agentId: 'chat-a', toolId: 'l1-op', reason: 'risk_level' },
      { agentId: 'chat-a', toolId: 'l2-op', reason: 'risk_level' },
    ]);
    expect(countsOf(f)).toEqual({ tasks: 0, turns: 0, discussions: 0, discussionTurns: 0 });
  });

  it('会话不存在 → conversation_not_found；同一会话已有进行中 / 暂停的互谈 → discussion_running', async () => {
    const f = makeDisc();
    expect(codeOf(caught(() => f.chat.discussions.start('nope', startBody())))).toBe('conversation_not_found');
    const { started, first } = await toFirstReply(f);
    expect(codeOf(caught(() => startOpening(f)))).toBe('discussion_running');
    f.chat.discussions.pause(started.discussionId);
    await step(f, first, '甲');
    expect(discussionRow(f, started.discussionId).status).toBe('paused');
    expect(codeOf(caught(() => startOpening(f)))).toBe('discussion_running');
  });
});

describe('WP8C-1 固定轮转与终态钩子（表 7.1a / §6.3）', () => {
  it('开场 → 每轮按参与者顺序 → 主持人总结 → ended(rounds_exhausted)；回复输入=固定文案+转写块；总结成功写 summaryTurnId', async () => {
    const f = makeDisc();
    const { started, first } = await toFirstReply(f);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]).toMatchObject({ taskId: first, by: 'portal', opts: { resume: false } });
    const a1 = inputOf(f, first);
    expect(a1.message).toBe('现在轮到你（@chat-a）发言：第 1 / 2 轮。请针对议题与此前的发言给出你的观点；回应他者时请 @ 其名字。');
    expect(a1.historyBlock).toContain('【议题】评审发布方案');
    expect(a1.historyBlock).toContain('[第 0 轮] chat-m：先列风险再谈收益');
    expect(a1.historyBlock).not.toContain('现在轮到你');

    const b1 = await step(f, first, '甲同意');
    expect(inputOf(f, b1).message).toContain('（@chat-b）发言：第 1 / 2 轮');
    expect(inputOf(f, b1).historyBlock).toContain('[第 1 轮] chat-a：甲同意');
    const a2 = await step(f, b1, '乙反对');
    expect(inputOf(f, a2).message).toContain('（@chat-a）发言：第 2 / 2 轮');
    const b2 = await step(f, a2, '甲坚持');
    const summary = await step(f, b2, '乙让步');
    expect(inputOf(f, summary).message).toBe('轮次已结束。请总结以上发言的共识、分歧与建议。');
    const block = inputOf(f, summary).historyBlock;
    expect(block.startsWith('<<<DISCUSSION-TRANSCRIPT-BEGIN>>>\n')).toBe(true);
    expect(block.endsWith('<<<DISCUSSION-TRANSCRIPT-END>>>')).toBe(true);
    expect(block).toContain('[第 1 轮] chat-b：乙反对');
    expect(block).toContain('[第 2 轮] chat-b：乙让步');
    expect(block).not.toContain('现在轮到你');
    await succeed(f, summary, '共识：分阶段发布');
    const beforeExit = f.calls.length;
    exitChild(f, summary);
    expect(f.calls).toHaveLength(beforeExit);
    expect(discussionRow(f, started.discussionId)).toMatchObject({
      status: 'ended',
      endReason: 'rounds_exhausted',
      summaryTurnId: summary,
      roundNo: 2,
    });
    expect(rolesOf(f, started.discussionId)).toEqual(['opening', 'reply', 'reply', 'reply', 'reply', 'summary']);
    // 回合行：userMessage 为议题（开场）或编排指令（回复 / 总结），均为该会话的普通回合
    const turns = f.h.rt.conversations.turnsOf('c1');
    expect(turns.map((t) => t.taskId)).toEqual(f.calls.map((c) => c.taskId));
    expect(turns[0].userMessage).toBe('评审发布方案');
    expect(turns[1].userMessage).toContain('现在轮到你（@chat-a）发言');
  });

  it('开场失败不打断：进入第 1 轮首位，转写记「主持人未能开场」', async () => {
    const f = makeDisc();
    const started = startOpening(f);
    f.h.provider.script.push({ kind: 'error', error: new ProviderError('boom', 'http_500', false) });
    expect((await f.h.rt.tasks.runTask(started.taskId)).status).toBe('failed');
    exitChild(f, started.taskId);
    const first = f.calls.at(-1)!.taskId;
    expect(rolesOf(f, started.discussionId)).toEqual(['opening', 'reply']);
    // 提供方错误的失败类别落库形态为 `Model(provider_error)`（taskManager.ts:716 `${failureClass}(${subClass})`）
    expect(inputOf(f, first).historyBlock).toContain('（主持人未能开场：Model(provider_error)）');
    expect(discussionRow(f, started.discussionId).status).toBe('running');
  });

  it('回复失败：轮内有下一位照常创建；轮末全败 → ended(no_progress) 且不建总结', async () => {
    const f = makeDisc();
    const { started, first } = await toFirstReply(f);
    await fail(f, first);
    exitChild(f, first);
    const b1 = f.calls.at(-1)!.taskId;
    expect(rolesOf(f, started.discussionId)).toEqual(['opening', 'reply', 'reply']);
    expect(inputOf(f, b1).historyBlock).toContain('[第 1 轮] chat-a：（未能发言：Model(provider_error)）');
    await fail(f, b1);
    const before = f.calls.length;
    exitChild(f, b1);
    expect(f.calls).toHaveLength(before);
    expect(discussionRow(f, started.discussionId)).toMatchObject({ status: 'ended', endReason: 'no_progress', summaryTurnId: null });
    expect(rolesOf(f, started.discussionId)).toEqual(['opening', 'reply', 'reply']);
  });

  it('回复失败但轮内有人成功 → 继续；发言被取消按失败处理并记 cancelReason', async () => {
    const f = makeDisc();
    const { started, first } = await toFirstReply(f);
    setStatus(f.h.rt, first, 'cancelled', { cancelReason: 'user' });
    exitChild(f, first);
    const b1 = f.calls.at(-1)!.taskId;
    const a2 = await step(f, b1, '乙认为可行');
    expect(inputOf(f, a2).historyBlock).toContain('[第 1 轮] chat-a：（未能发言：user）');
    expect(inputOf(f, a2).message).toContain('第 2 / 2 轮');
    expect(discussionRow(f, started.discussionId)).toMatchObject({ status: 'running', roundNo: 2 });
  });

  it('发言停在审批（Paused）→ 退出后不推进；批准续跑成功后才推进', async () => {
    const f = makeDisc({ 'chat-a': [{ toolId: 'l3-op', riskLevel: 'L3' }] }, { 'chat-a': { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86_400_000 } } });
    f.h.rt.toolImpls.set('l3-op', (args) => ({ ok: true, echo: args }));
    const { started, first } = await toFirstReply(f);
    f.h.provider.script.push({ kind: 'tool_use', calls: [{ id: 'c1', toolId: 'l3-op', args: { target: 'x' } }] });
    expect((await f.h.rt.tasks.runTask(first)).status).toBe('paused');
    exitChild(f, first);
    expect(f.calls).toHaveLength(2);
    expect(discussionRow(f, started.discussionId)).toMatchObject({ status: 'running', currentTurnId: first });
    f.h.rt.approvals.approve(f.h.rt.approvals.pendingForTask(first)!.requestId, 'human');
    f.chat.resume(first);
    expect(f.calls).toHaveLength(3);
    expect(f.calls[2]).toMatchObject({ taskId: first, opts: { resume: true, resumedBy: 'manual-resume' } });
    f.h.provider.script.push({ kind: 'text', text: JSON.stringify({ reply: '审批后发言' }) });
    expect((await f.h.rt.tasks.runTask(first, null, { resume: true })).status).toBe('succeeded');
    exitChild(f, first);
    expect(f.calls).toHaveLength(4);
    expect(rolesOf(f, started.discussionId)).toEqual(['opening', 'reply', 'reply']);
  });

  it('预算耗尽 / 墙钟到期 → 在创建下一位之前结束，不建总结', async () => {
    const budget = makeDisc();
    const b = startOpening(budget, startBody({ maxModelCalls: 1 }));
    await step(budget, b.taskId, '开场');
    expect(f_calls(budget)).toHaveLength(1);
    expect(discussionRow(budget, b.discussionId)).toMatchObject({ status: 'ended', endReason: 'budget_exhausted', summaryTurnId: null });

    const wall = makeDisc();
    const { started, first } = await toFirstReply(wall);
    wall.clock.t += 1_800_000;
    await step(wall, first, '甲');
    expect(f_calls(wall)).toHaveLength(2);
    expect(discussionRow(wall, started.discussionId)).toMatchObject({ status: 'ended', endReason: 'wall_clock_exceeded', summaryTurnId: null });
  });

  it('累计预算按各发言任务已发生的模型调用计（开场、甲、乙各 1 次 → 已用 3）：加下一位上限超过总预算 → 立即 budget_exhausted；失败 / 被取消的发言照样计入', async () => {
    // 各 Agent 单任务上限 10：已用 1+10=11、2+10=12 不超；3+10=13 超过 12
    const ok = makeDisc();
    const o = startOpening(ok, startBody({ maxModelCalls: 12 }));
    const a = await step(ok, o.taskId, '开场');
    const b = await step(ok, a, '甲');
    await step(ok, b, '乙');
    expect(ok.chat.discussions.store.modelCallsUsed(o.discussionId)).toBe(3);
    // 乙成功后：已用 3 + 下一位上限 10 > 12 → 不再创建下一位（调用数仍为 3）
    expect(f_calls(ok)).toHaveLength(3);
    expect(discussionRow(ok, o.discussionId)).toMatchObject({ status: 'ended', endReason: 'budget_exhausted', summaryTurnId: null });

    // 甲失败：网关重试到上限（3 次调用）后失败，这些调用照样计入 → 1 + 3 + 下一位上限 10 > 12 → 不再创建下一位
    //（若失败的调用不计入，则 1 + 10 = 11 ≤ 12，会继续创建乙——两种结果可区分）
    const failed = makeDisc();
    const fo = startOpening(failed, startBody({ maxModelCalls: 12 }));
    const fa = await step(failed, fo.taskId, '开场');
    await fail(failed, fa);
    exitChild(failed, fa);
    expect(failed.h.rt.tasks.getTask(fa).modelCallCount).toBe(3);
    expect(failed.chat.discussions.store.modelCallsUsed(fo.discussionId)).toBe(4);
    expect(f_calls(failed)).toHaveLength(2);
    expect(discussionRow(failed, fo.discussionId)).toMatchObject({ status: 'ended', endReason: 'budget_exhausted', summaryTurnId: null });

    // 甲被取消（已调用 3 次）：照样计入 → 1 + 3 + 10 > 12
    const cancelled = makeDisc();
    const co = startOpening(cancelled, startBody({ maxModelCalls: 12 }));
    const ca = await step(cancelled, co.taskId, '开场');
    setStatus(cancelled.h.rt, ca, 'cancelled', { cancelReason: 'user', modelCallCount: 3 });
    exitChild(cancelled, ca);
    expect(cancelled.chat.discussions.store.modelCallsUsed(co.discussionId)).toBe(4);
    expect(f_calls(cancelled)).toHaveLength(2);
    expect(discussionRow(cancelled, co.discussionId)).toMatchObject({ status: 'ended', endReason: 'budget_exhausted' });
  });
});

describe('WP8C-1 插话 / 暂停与继续 / 停止（§6.5 / §7.3）', () => {
  it('插话同时进入下一位发言的 message 与 historyBlock 末尾「用户插话」段（保持先后、位于发言转写之后、结束标记之前），用后清空', async () => {
    const f = makeDisc();
    const { started, first } = await toFirstReply(f);
    expect(f.chat.discussions.interject(started.discussionId, '注意风险')).toEqual({ ok: true, discussionId: started.discussionId, pending: 1 });
    expect(discussionRow(f, started.discussionId).pendingInterjectionsJson).toBe(JSON.stringify(['注意风险']));
    f.chat.discussions.interject(started.discussionId, '补充一句');
    const b1 = await step(f, first, '甲');
    const input = inputOf(f, b1);
    expect(input.message).toContain('\n用户插话：注意风险\n用户插话：补充一句');
    expect(input.historyBlock).toContain('[第 1 轮] chat-a：甲');
    expect(input.historyBlock).toMatch(/【用户插话】\n用户插话：注意风险\n用户插话：补充一句\n<<<DISCUSSION-TRANSCRIPT-END>>>$/);
    expect(input.historyBlock.indexOf('[第 1 轮] chat-a：甲')).toBeLessThan(input.historyBlock.indexOf('【用户插话】'));
    expect(discussionRow(f, started.discussionId).pendingInterjectionsJson).toBe('[]');
    const a2 = await step(f, b1, '乙');
    expect(inputOf(f, a2).message).not.toContain('用户插话');
    expect(inputOf(f, a2).historyBlock).not.toContain('用户插话');
    // 总结位同样带插话
    const b2 = await step(f, a2, '甲二轮');
    f.chat.discussions.interject(started.discussionId, '总结请给出结论');
    const summary = await step(f, b2, '乙二轮');
    expect(inputOf(f, summary).message).toBe('轮次已结束。请总结以上发言的共识、分歧与建议。\n用户插话：总结请给出结论');
    expect(inputOf(f, summary).historyBlock).toMatch(/\[第 2 轮\] chat-b：乙二轮\n【用户插话】\n用户插话：总结请给出结论\n<<<DISCUSSION-TRANSCRIPT-END>>>$/);
    expect(() => f.chat.discussions.interject(started.discussionId, '  ')).toThrowError(expect.objectContaining({ code: 'invalid_message' }));
  });

  it('暂停：当前发言终态处理完毕后生效（不再推进）且不计时；重复暂停幂等成功、不重复写事件；继续时同事务累计暂停时长并立即推进', async () => {
    const f = makeDisc();
    const { started, first } = await toFirstReply(f);
    const eventsOf = (): unknown[] => JSON.parse(discussionRow(f, started.discussionId).eventsJson as string) as unknown[];
    expect(f.chat.discussions.pause(started.discussionId)).toEqual({ ok: true, discussionId: started.discussionId, status: 'running', pauseRequested: true });
    expect(discussionRow(f, started.discussionId)).toMatchObject({ status: 'running', pauseRequested: 1 });
    // 暂停请求尚未生效时重复暂停：成功、不重复写事件
    expect(f.chat.discussions.pause(started.discussionId)).toEqual({ ok: true, discussionId: started.discussionId, status: 'running', pauseRequested: true });
    expect(eventsOf()).toHaveLength(1);
    await succeed(f, first, '甲');
    exitChild(f, first);
    const pausedRow = discussionRow(f, started.discussionId);
    expect(pausedRow).toMatchObject({ status: 'paused', currentTurnId: first, roundNo: 1 });
    expect(pausedRow.pausedAt).not.toBeNull();
    expect(f.calls).toHaveLength(2);
    // 已暂停时再暂停：返回当前状态，不重复写事件
    expect(f.chat.discussions.pause(started.discussionId)).toEqual({ ok: true, discussionId: started.discussionId, status: 'paused', pauseRequested: false });
    expect(eventsOf()).toHaveLength(1);

    // 暂停期间过了 30 分钟：不计入墙钟
    f.clock.t += 1_800_000;
    f.chat.discussions.resume(started.discussionId);
    const resumed = discussionRow(f, started.discussionId);
    expect(resumed).toMatchObject({ status: 'running', pausedAt: null, pauseRequested: 0 });
    expect(resumed.pausedDurationMs).toBe(1_800_000);
    expect(f.calls).toHaveLength(3);
    expect(eventsOf()).toHaveLength(2);
    // 进行中重复继续：成功、不重复累计暂停时长、不重复写事件、不重复推进
    f.clock.t += 5_000;
    expect(f.chat.discussions.resume(started.discussionId)).toEqual({ ok: true, discussionId: started.discussionId, status: 'running' });
    expect(discussionRow(f, started.discussionId).pausedDurationMs).toBe(1_800_000);
    expect(f.calls).toHaveLength(3);
    expect(eventsOf()).toHaveLength(2);
    // 暂停时长已排除：继续后仍可正常走完（不因墙钟到期结束）
    const b1 = f.calls.at(-1)!.taskId;
    const a2 = await step(f, b1, '乙');
    expect(discussionRow(f, started.discussionId).status).toBe('running');
    expect(inputOf(f, a2).message).toContain('第 2 / 2 轮');
  });

  it('暂停请求尚未生效时点继续 = 撤回暂停请求：清暂停标志、返回成功；当前发言结束后照常推进', async () => {
    const f = makeDisc();
    const { started, first } = await toFirstReply(f);
    f.chat.discussions.pause(started.discussionId);
    expect(f.chat.discussions.resume(started.discussionId)).toEqual({ ok: true, discussionId: started.discussionId, status: 'running' });
    expect(discussionRow(f, started.discussionId)).toMatchObject({ status: 'running', pauseRequested: 0, pausedAt: null, pausedDurationMs: 0 });
    expect(f.calls).toHaveLength(2);
    await step(f, first, '甲');
    expect(f.calls).toHaveLength(3);
    expect(discussionRow(f, started.discussionId).status).toBe('running');
  });

  it('重启（门户重启对账）时处于暂停 → 保持暂停不推进；对账幂等；继续后推进', async () => {
    const f = makeDisc();
    const { started, first } = await toFirstReply(f);
    f.chat.discussions.pause(started.discussionId);
    await succeed(f, first, '甲');
    exitChild(f, first);
    const chat2 = rebuild(f);
    chat2.reconcileOnBoot();
    chat2.reconcileOnBoot();
    expect(f.calls).toHaveLength(2);
    expect(discussionRow(f, started.discussionId).status).toBe('paused');
    chat2.discussions.resume(started.discussionId);
    expect(f.calls).toHaveLength(3);
  });

  it('温和停止：库里立即 ended(user_stopped)；当前发言照常跑到终态但不再推进；停止先于总结 → 无总结；之后操作一律 discussion_not_running', async () => {
    const f = makeDisc();
    const { started, first } = await toFirstReply(f);
    expect(f.chat.discussions.stop(started.discussionId)).toEqual({ ok: true, discussionId: started.discussionId, status: 'ended', endReason: 'user_stopped' });
    const stopped = discussionRow(f, started.discussionId);
    expect(stopped).toMatchObject({ status: 'ended', endReason: 'user_stopped', summaryTurnId: null, currentTurnId: first });
    expect(stopped.endedAt).not.toBeNull();
    // 当前发言仍在途（假执行进程不改任务状态 → 仍为 queued），未被取消
    expect(f.h.rt.tasks.getTask(first).status).toBe('queued');
    const before = f.calls.length;
    await succeed(f, first, '甲');
    exitChild(f, first);
    expect(f.calls).toHaveLength(before);
    const row = discussionRow(f, started.discussionId);
    expect(row).toMatchObject({ status: 'ended', endReason: 'user_stopped', summaryTurnId: null });
    expect(row.endedAt).not.toBeNull();
    for (const call of [() => f.chat.discussions.pause(started.discussionId), () => f.chat.discussions.resume(started.discussionId), () => f.chat.discussions.interject(started.discussionId, 'x'), () => f.chat.discussions.stop(started.discussionId)]) {
      expect(codeOf(caught(call))).toBe('discussion_not_running');
    }
  });

  it('立即停止：当前发言任务被取消（cancelReason=user）→ 退出后不推进；暂停中也可停止', async () => {
    const f = makeDisc();
    const { started, first } = await toFirstReply(f);
    f.chat.discussions.stop(started.discussionId, { mode: 'abort' });
    expect(f.h.rt.tasks.getTask(first)).toMatchObject({ status: 'cancelled', cancelReason: 'user' });
    exitChild(f, first);
    expect(f.calls).toHaveLength(2);
    expect(discussionRow(f, started.discussionId)).toMatchObject({ status: 'ended', endReason: 'user_stopped' });

    const g = makeDisc();
    const s2 = startOpening(g);
    const f2 = await step(g, s2.taskId, '开场');
    g.chat.discussions.pause(s2.discussionId);
    await succeed(g, f2, '甲');
    exitChild(g, f2);
    g.chat.discussions.stop(s2.discussionId);
    expect(discussionRow(g, s2.discussionId)).toMatchObject({ status: 'ended', endReason: 'user_stopped' });
  });

  it('互谈不存在 → discussion_not_found', () => {
    const f = makeDisc();
    expect(codeOf(caught(() => f.chat.discussions.pause('nope')))).toBe('discussion_not_found');
  });
});

describe('WP8C-1 重启对账与并发推进（§6.4 / §7.1）', () => {
  it('重启后对账：进行中的互谈、当前发言已终态 → 恰好推进一次（重复对账不重复创建）', async () => {
    const f = makeDisc();
    const started = startOpening(f);
    await succeed(f, started.taskId, '开场');
    const chat2 = rebuild(f);
    chat2.reconcileOnBoot();
    expect(f.calls).toHaveLength(2);
    chat2.reconcileOnBoot();
    expect(f.calls).toHaveLength(2);
    expect(discussionRow(f, started.discussionId)).toMatchObject({ status: 'running', currentTurnId: f.calls[1].taskId });
  });

  it('并发双推进：同一发言 settle 两次 / 不同门户实例各推进一次 → 恰一方创建下一位', async () => {
    const f = makeDisc();
    const { started, first } = await toFirstReply(f);
    await succeed(f, first, '甲');
    exitChild(f, first);
    expect(f.calls).toHaveLength(3);
    const chat2 = rebuild(f);
    chat2.discussions.settle(first);
    chat2.discussions.settle(first);
    f.chat.discussions.settle(first);
    expect(f.calls).toHaveLength(3);
    expect(discussionRow(f, started.discussionId).currentTurnId).toBe(f.calls[2].taskId);
    expect(rolesOf(f, started.discussionId)).toEqual(['opening', 'reply', 'reply']);
  });

  it('推进时 CAS 未命中 → 不抛错、互谈状态不变；之后再次 settle 可补推进', async () => {
    const f = makeDisc();
    const started = startOpening(f);
    await succeed(f, started.taskId, '开场');
    const service = f.chat.discussions as unknown as { store: { setCurrent: (...args: unknown[]) => number } };
    const spy = vi.spyOn(service.store, 'setCurrent').mockReturnValue(0);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    exitChild(f, started.taskId);
    expect(f.calls).toHaveLength(1);
    expect(countsOf(f).tasks).toBe(1);
    expect(discussionRow(f, started.discussionId)).toMatchObject({ status: 'running', currentTurnId: started.taskId });
    expect(warn).toHaveBeenCalled();
    spy.mockRestore();
    warn.mockRestore();
    f.chat.discussions.settle(started.taskId);
    expect(f.calls).toHaveLength(2);
  });

  it('主持人缺省取会话主 Agent 时与参与者重复 → invalid_discussion 且零任务', () => {
    const f = makeDisc();
    const err = caught(() => startOpening(f, startBody({ participants: ['chat-m', 'chat-a'] })));
    expect(codeOf(err)).toBe('invalid_discussion');
    expect((err as { detail?: { issues?: string[] } }).detail?.issues).toContain('moderator：不得与参与者重复');
    expect(f.calls).toEqual([]);
    expect(countsOf(f).discussions).toBe(0);
  });

  it('主持人或参与者不是本会话参与者（虽已发布且可对话）→ invalid_discussion 且零任务', () => {
    const f = makeDisc();
    registerAndRelease(f.h.rt, chatSpec('chat-x'));
    for (const body of [startBody({ participants: ['chat-x', 'chat-a'] }), startBody({ participants: ['chat-a', 'chat-b'], moderator: 'chat-x' })]) {
      const err = caught(() => startOpening(f, body));
      expect(codeOf(err)).toBe('invalid_discussion');
      expect((err as { detail?: { issues?: string[] } }).detail?.issues).toContain('chat-x：不是本会话参与者');
    }
    expect(f.calls).toEqual([]);
    expect(countsOf(f).discussions).toBe(0);
  });

  it('发言回合落库失败（appendTurn 抛错）→ 整笔事务回滚（零任务行、零互谈行、零回合行）、不拉起执行进程，原始错误上抛', () => {
    const f = makeDisc();
    const append = vi.spyOn(f.h.rt.conversations, 'appendTurn').mockImplementation(() => {
      throw new Error('落库失败');
    });
    const err = caught(() => startOpening(f));
    append.mockRestore();
    expect((err as Error).message).toBe('落库失败');
    expect(f.calls).toEqual([]);
    expect(countsOf(f)).toEqual({ tasks: 0, turns: 0, discussions: 0, discussionTurns: 0 });
    // 无残留：恢复后同会话可正常发起，回合号从 1 起
    const again = startOpening(f);
    expect(inputOf(f, again.taskId).turnNo).toBe(1);
    expect(countsOf(f).discussions).toBe(1);
  });

  it('settle 对未知任务 / 已结束互谈 / 内部抛出非 Error 值均为空操作且不抛错', async () => {
    const f = makeDisc();
    f.chat.discussions.settle('nope');
    const started = startOpening(f);
    f.chat.discussions.store.end(started.discussionId, 'user_stopped', 'test', new Date().toISOString(), null);
    f.chat.discussions.settle(started.taskId);
    expect(f.calls).toHaveLength(1);
    const other = makeDisc();
    const opening = startOpening(other);
    const store = other.chat.discussions.store as unknown as { turnOfTask: (...args: unknown[]) => unknown };
    const boom = vi.spyOn(store, 'turnOfTask').mockImplementation(() => {
      throw 'boom';
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(() => other.chat.discussions.settle(opening.taskId)).not.toThrow();
    expect(warn).toHaveBeenCalled();
    boom.mockRestore();
    warn.mockRestore();
    expect(countsOf(other).tasks).toBe(1);
  });
});

describe('WP8C-1 历史块（§7.4）：议题始终进入、仅成功总结进入、编排指令与发言不进入', () => {
  const historyOf = (f: DiscFixture, message = '后续问题'): string => inputOf(f, f.chat.accept(message, { conversationId: 'c1' }).taskId).historyBlock;

  it('互谈进行中 / 暂停中：议题 + 状态行；不含编排指令与发言', async () => {
    const f = makeDisc();
    const { started, first } = await toFirstReply(f);
    const running = historyOf(f);
    expect(running).toContain('评审发布方案');
    expect(running).toContain('（互谈进行中，尚未生成总结）');
    expect(running).not.toContain('现在轮到你');
    expect(running).not.toContain('先列风险再谈收益');
    f.chat.discussions.pause(started.discussionId);
    await succeed(f, first, '甲');
    exitChild(f, first);
    expect(historyOf(f)).toContain('（互谈已暂停，尚未生成总结）');
  });

  it('正常结束：议题 + 主持人总结 + 结束原因（不出现「未生成总结」）', async () => {
    const f = makeDisc();
    const { started, first } = await toFirstReply(f);
    const b1 = await step(f, first, '甲');
    const a2 = await step(f, b1, '乙');
    const b2 = await step(f, a2, '甲二');
    const summary = await step(f, b2, '乙二');
    await succeed(f, summary, '共识：分阶段发布');
    exitChild(f, summary);
    expect(discussionRow(f, started.discussionId).endReason).toBe('rounds_exhausted');
    const ended = historyOf(f);
    expect(ended).toContain('评审发布方案');
    expect(ended).toContain('助手（主持人）');
    expect(ended).toContain('共识：分阶段发布');
    expect(ended).toContain('（互谈已结束：rounds_exhausted）');
    expect(ended).not.toContain('未生成总结');
    expect(ended).not.toContain('现在轮到你');
    expect(ended).not.toContain('甲二');
  });

  it('开场失败 / 用户停止：议题仍进入，状态行带「未生成总结」', async () => {
    const f = makeDisc();
    const started = startOpening(f);
    setStatus(f.h.rt, started.taskId, 'failed', { terminalFailureClass: 'Model' });
    exitChild(f, started.taskId);
    const running = historyOf(f);
    expect(running).toContain('评审发布方案');
    expect(running).toContain('（互谈进行中，尚未生成总结）');
    const first = f.calls.at(-1)!.taskId;
    f.chat.discussions.stop(started.discussionId);
    await succeed(f, first, '甲');
    exitChild(f, first);
    const ended = historyOf(f);
    expect(ended).toContain('评审发布方案');
    expect(ended).toContain('（互谈已结束：user_stopped，未生成总结）');
  });
});

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return null;
}

function f_calls(f: DiscFixture): DiscFixture['calls'] {
  return f.calls;
}
