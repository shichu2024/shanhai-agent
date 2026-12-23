import { describe, expect, it, afterEach } from 'vitest';
import http from 'node:http';
import { startPortalServer, stopPortalServer, type PortalHandle } from '../src/portal/server.js';
import { makeDisc, succeed, fail, startOpening, startBody, exitChild, type DiscFixture } from './wp8c-1-fixture.js';
import { makeTempDir } from './helpers.js';

// 第八阶段批次 8C-2（设计 V0.4 §4.5 / 附录 C ⑫；TASK-475）：会话详情互谈投影的只读扩展——
//   议题 / 发言条目（署名、角色、轮次、任务状态、回复、带入的插话）/ 当前发言指针 / 暂停请求 / 发起人与时间 / 最多发言数。
//   只读：不改编排语义（8C-1 的编排回归不改；仅会话详情投影的全等断言随字段扩展而调整）。

const TOKEN = 'test-token-0000000000000000000000000000';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const JSON_HEADERS = { ...AUTH, 'Content-Type': 'application/json' };
const portals: PortalHandle[] = [];

afterEach(async () => {
  for (const p of portals.splice(0)) await stopPortalServer(p);
});

function discussions(f: DiscFixture): Record<string, unknown>[] {
  return f.chat.discussions.discussionsOf('c1') as unknown as Record<string, unknown>[];
}

function get(port: number, pathName: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathName, headers: AUTH }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** 单轮互谈：开场 → 甲 → 乙 → 总结（最多 4 条发言） */
const oneRound = (): Record<string, unknown> => startBody({ maxRounds: 1 });

describe('8C-2 互谈投影：只读扩展字段', () => {
  it('发起后：议题、发起人、最多发言数、开场条目、当前发言指针；暂停请求为假', () => {
    const f = makeDisc();
    const { discussionId, taskId } = startOpening(f, oneRound());
    const [d] = discussions(f);
    expect(d).toMatchObject({
      discussionId,
      topic: '评审发布方案',
      status: 'running',
      roundNo: 0,
      maxRounds: 1,
      maxTurns: 4,
      pauseRequested: false,
      createdBy: 'portal',
      endedAt: null,
      endReason: null,
      currentTurnId: taskId,
      pendingInterjectionTexts: [],
    });
    expect(d!.speeches).toEqual([
      expect.objectContaining({ seqNo: 0, role: 'opening', speakerAgentId: 'chat-m', roundNo: 0, taskId, turnId: expect.any(String), taskStatus: 'queued', interjections: [], reply: null }),
    ]);
    expect(typeof d!.createdAt).toBe('string');
  });

  it('开场成功 + 插话 → 待送达插话文本可读；下一位条目带入插话；已成功条目带回复；失败的发言回复为空且任务状态如实', async () => {
    const f = makeDisc();
    const { discussionId, taskId } = startOpening(f, oneRound());
    await succeed(f, taskId, '（演示互谈·开场）议题是「x」');
    exitChild(f, taskId);
    const next = f.calls.at(-1)!.taskId;
    f.chat.discussions.interject(discussionId, '请补充风险');
    f.chat.discussions.interject(discussionId, '再说说成本');
    expect(discussions(f)[0]).toMatchObject({ pendingInterjectionTexts: ['请补充风险', '再说说成本'] });
    await succeed(f, next, '甲的观点');
    exitChild(f, next);
    const third = f.calls.at(-1)!.taskId;
    const after = discussions(f)[0]!;
    expect(after).toMatchObject({ pendingInterjectionTexts: [], maxTurns: 4, currentTurnId: third });
    const speeches = after.speeches as Record<string, unknown>[];
    expect(speeches.map((s) => [s.role, s.speakerAgentId, s.reply, s.interjections, s.taskStatus])).toEqual([
      ['opening', 'chat-m', '（演示互谈·开场）议题是「x」', [], 'succeeded'],
      ['reply', 'chat-a', '甲的观点', [], 'succeeded'],
      ['reply', 'chat-b', null, ['请补充风险', '再说说成本'], 'queued'],
    ]);
    expect(speeches[2]).toMatchObject({ seqNo: 2, roundNo: 1, taskId: third });
    await fail(f, third);
    exitChild(f, third);
    const failed = discussions(f)[0]!.speeches as Record<string, unknown>[];
    expect(failed[2]).toMatchObject({ taskStatus: 'failed', reply: null });
    // 乙失败但本轮已有成功 → 仍进入总结位
    // 总结位的 roundNo 由 speechAt 固定为 0（不属于任何一轮），投影如实返回
    expect(failed[3]).toMatchObject({ role: 'summary', speakerAgentId: 'chat-m', roundNo: 0, reply: null });
  });

  it('暂停请求 → pauseRequested 为真；暂停生效后 status=paused；继续后恢复 running', async () => {
    const f = makeDisc();
    const { discussionId, taskId } = startOpening(f, oneRound());
    f.chat.discussions.pause(discussionId);
    expect(discussions(f)[0]).toMatchObject({ status: 'running', pauseRequested: true });
    await succeed(f, taskId, '开场');
    exitChild(f, taskId);
    expect(discussions(f)[0]).toMatchObject({ status: 'paused', pauseRequested: false, currentTurnId: taskId });
    f.chat.discussions.resume(discussionId);
    expect(discussions(f)[0]).toMatchObject({ status: 'running', pauseRequested: false });
    expect(f.calls).toHaveLength(2);
  });

  it('停止 → ended / user_stopped / endedAt 非空；总结位条目在成功后带回复', async () => {
    const f = makeDisc();
    const { discussionId, taskId } = startOpening(f, oneRound());
    f.chat.discussions.stop(discussionId);
    expect(discussions(f)[0]).toMatchObject({ status: 'ended', endReason: 'user_stopped', pauseRequested: false });
    expect(typeof discussions(f)[0]!.endedAt).toBe('string');
    exitChild(f, taskId);

    const g = makeDisc();
    const second = startOpening(g, oneRound());
    await succeed(g, second.taskId, '开场');
    exitChild(g, second.taskId);
    await succeed(g, g.calls.at(-1)!.taskId, '甲');
    exitChild(g, g.calls.at(-1)!.taskId);
    await succeed(g, g.calls.at(-1)!.taskId, '乙');
    exitChild(g, g.calls.at(-1)!.taskId);
    const summaryTask = g.calls.at(-1)!.taskId;
    await succeed(g, summaryTask, '（演示互谈·总结）共识：略');
    exitChild(g, summaryTask);
    expect(discussions(g)[0]).toMatchObject({ status: 'ended', endReason: 'rounds_exhausted', summaryTurnId: summaryTask, maxTurns: 4 });
    const speeches = discussions(g)[0]!.speeches as Record<string, unknown>[];
    expect(speeches).toHaveLength(4);
    expect(speeches[3]).toMatchObject({ role: 'summary', speakerAgentId: 'chat-m', reply: '（演示互谈·总结）共识：略', taskStatus: 'succeeded' });
  });

  it('会话详情端点带扩展后的 discussions[]（HTTP）', async () => {
    const f = makeDisc();
    const { discussionId } = startOpening(f, oneRound());
    const handle = await startPortalServer(f.h.rt, { dataDir: makeTempDir('srv'), repoRoot: process.cwd(), host: '127.0.0.1', port: 0, token: TOKEN, chat: f.chat, chatDefaultAgentId: 'chat-m' });
    portals.push(handle);
    const res = await get(handle.port, '/api/chat/conversations/c1');
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { discussions: Record<string, unknown>[] };
    expect(body.discussions).toHaveLength(1);
    expect(body.discussions[0]).toMatchObject({ discussionId, topic: '评审发布方案', maxTurns: 4, pauseRequested: false });
    expect((body.discussions[0]!.speeches as unknown[]).length).toBe(1);
  });
});
