import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import { startPortalServer, stopPortalServer, type PortalHandle } from '../src/portal/server.js';
import { makeDisc, exitChild, startBody, succeed, type DiscFixture } from './wp8c-1-fixture.js';
import { makeTempDir } from './helpers.js';

// 第八阶段批次 8C-1（设计 V0.4 §6.6；TASK-473）：互谈端点——发起 / 停止 / 暂停 / 继续 / 揳话，错误码与状态码，会话详情投影。

const TOKEN = 'test-token-0000000000000000000000000000';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const JSON_HEADERS = { ...AUTH, 'Content-Type': 'application/json' };

interface Portal {
  f: DiscFixture;
  handle: PortalHandle;
}
const portals: Portal[] = [];

afterEach(async () => {
  for (const p of portals.splice(0)) await stopPortalServer(p.handle);
});

async function makePortal(f: DiscFixture = makeDisc()): Promise<Portal> {
  const handle = await startPortalServer(f.h.rt, { dataDir: makeTempDir('srv'), repoRoot: process.cwd(), host: '127.0.0.1', port: 0, token: TOKEN, chat: f.chat, chatDefaultAgentId: 'chat-m' });
  portals.push({ f, handle });
  return { f, handle };
}

function request(port: number, method: string, pathName: string, headers: Record<string, string> = AUTH, body = ''): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const get = (port: number, pathName: string) => request(port, 'GET', pathName);
const post = (port: number, pathName: string, body: unknown = {}) => request(port, 'POST', pathName, JSON_HEADERS, JSON.stringify(body));
const json = (res: { status: number; body: string }): Record<string, unknown> => JSON.parse(res.body) as Record<string, unknown>;

const startPath = '/api/chat/conversations/c1/discussions';
const actionPath = (id: string, action: string): string => `/api/chat/discussions/${id}/${action}`;

async function startDiscussion(p: Portal): Promise<string> {
  const res = json(await post(p.handle.port, startPath, startBody()));
  return res.discussionId as string;
}

describe('WP8C-1 端点：发起互谈与会话详情投影', () => {
  it('POST /api/chat/conversations/:id/discussions → 202 {ok, discussionId, turnId, taskId}；会话详情带 discussions[] 与回合 discussion 字段', async () => {
    const p = await makePortal();
    const res = await post(p.handle.port, startPath, startBody());
    expect(res.status).toBe(202);
    const payload = json(res);
    expect(Object.keys(payload).sort()).toEqual(['discussionId', 'ok', 'taskId', 'turnId']);
    expect(payload.ok).toBe(true);
    expect(p.f.calls.map((c) => c.taskId)).toEqual([payload.taskId]);

    const detail = json(await get(p.handle.port, '/api/chat/conversations/c1'));
    // 8C-2（TASK-475）只读扩展后字段增多：此处核对原有键不变，扩展字段的取值见 tests/wp8c-2-projection.test.ts
    expect(detail.discussions).toEqual([
      expect.objectContaining({
        discussionId: payload.discussionId,
        status: 'running',
        roundNo: 0,
        maxRounds: 2,
        moderatorAgentId: 'chat-m',
        participants: ['chat-a', 'chat-b'],
        endReason: null,
        summaryTurnId: null,
        pendingInterjections: 0,
      }),
    ]);
    const turns = detail.turns as Record<string, unknown>[];
    expect(turns[0].discussion).toEqual({ discussionId: payload.discussionId, seqNo: 0, role: 'opening', speakerAgentId: 'chat-m', roundNo: 0 });
  });

  it('会话详情：无互谈的会话 discussions=[]、普通回合 discussion=null', async () => {
    const p = await makePortal();
    const created = json(await post(p.handle.port, '/api/chat/messages', { text: '普通提问', conversationId: 'c1' }));
    const detail = json(await get(p.handle.port, '/api/chat/conversations/c1'));
    expect(detail.discussions).toEqual([]);
    expect((detail.turns as Record<string, unknown>[])[0].discussion).toBeNull();
    expect(created.ok).toBe(true);
  });

  it('参数不合法 → 400 invalid_discussion 且零任务', async () => {
    const p = await makePortal();
    const bad = await post(p.handle.port, startPath, startBody({ participants: ['chat-a'] }));
    expect(bad.status).toBe(400);
    expect(json(bad).code).toBe('invalid_discussion');
    expect(p.f.calls).toEqual([]);
  });

  it('L1 工具的参与者 → 400 invalid_discussion，detail.violations 列出违规工具；零任务', async () => {
    const p = await makePortal(makeDisc({ 'chat-a': [{ toolId: 'l1-op', riskLevel: 'L1' }] }));
    const res = await post(p.handle.port, startPath, startBody());
    expect(res.status).toBe(400);
    expect(json(res).code).toBe('invalid_discussion');
    expect(json(res).detail).toEqual({ violations: [{ agentId: 'chat-a', toolId: 'l1-op', reason: 'risk_level' }] });
    expect(p.f.calls).toEqual([]);
  });

  it('会话不存在 → 404 conversation_not_found；进行中再发起 → 409 discussion_running', async () => {
    const p = await makePortal();
    const missing = await post(p.handle.port, '/api/chat/conversations/nope/discussions', startBody());
    expect(missing.status).toBe(404);
    expect(json(missing).code).toBe('conversation_not_found');
    expect((await post(p.handle.port, startPath, startBody())).status).toBe(202);
    const again = await post(p.handle.port, startPath, startBody());
    expect(again.status).toBe(409);
    expect(json(again).code).toBe('discussion_running');
    expect(p.f.calls).toHaveLength(1);
  });
});

describe('WP8C-1 端点：停止 / 暂停 / 继续 / 插话', () => {
  it('未知互谈 → 404 discussion_not_found', async () => {
    const p = await makePortal();
    for (const action of ['stop', 'pause', 'resume', 'interjections']) {
      const res = await post(p.handle.port, actionPath('nope', action), action === 'interjections' ? { text: 'x' } : {});
      expect(res.status).toBe(404);
      expect(json(res).code).toBe('discussion_not_found');
    }
  });

  it('插话 → 202、pending 递增；暂停 → 202 running+pauseRequested，重复暂停幂等（不报 409）；当前发言结束后 paused；继续 → 202，重复继续幂等', async () => {
    const p = await makePortal();
    const id = await startDiscussion(p);
    const first = await post(p.handle.port, actionPath(id, 'interjections'), { text: '注意风险' });
    expect(first.status).toBe(202);
    expect(json(first)).toEqual({ ok: true, discussionId: id, pending: 1 });
    const second = await post(p.handle.port, actionPath(id, 'interjections'), { text: '补充一句' });
    expect(second.status).toBe(202);
    expect(json(second)).toEqual({ ok: true, discussionId: id, pending: 2 });
    expect((await get(p.handle.port, '/api/chat/conversations/c1')).body).toContain('"pendingInterjections":2');
    const blank = await post(p.handle.port, actionPath(id, 'interjections'), { text: '   ' });
    expect(blank.status).toBe(400);
    expect(json(blank).code).toBe('invalid_message');

    const paused = await post(p.handle.port, actionPath(id, 'pause'), {});
    expect(paused.status).toBe(202);
    expect(json(paused)).toEqual({ ok: true, discussionId: id, status: 'running', pauseRequested: true });
    const pausedAgain = await post(p.handle.port, actionPath(id, 'pause'), {});
    expect(pausedAgain.status).toBe(202);
    expect(json(pausedAgain)).toEqual({ ok: true, discussionId: id, status: 'running', pauseRequested: true });
    const opening = p.f.calls[0].taskId;
    await succeed(p.f, opening, '开场');
    exitChild(p.f, opening);
    const pausedDetail = json(await get(p.handle.port, '/api/chat/conversations/c1'));
    expect((pausedDetail.discussions as Record<string, unknown>[])[0]).toMatchObject({ status: 'paused', roundNo: 0 });
    const pausedWhilePaused = await post(p.handle.port, actionPath(id, 'pause'), {});
    expect(pausedWhilePaused.status).toBe(202);
    expect(json(pausedWhilePaused)).toEqual({ ok: true, discussionId: id, status: 'paused', pauseRequested: false });

    const resumed = await post(p.handle.port, actionPath(id, 'resume'), {});
    expect(resumed.status).toBe(202);
    expect(json(resumed)).toEqual({ ok: true, discussionId: id, status: 'running' });
    expect((await get(p.handle.port, '/api/chat/conversations/c1')).body).toContain('"status":"running"');
    const again = await post(p.handle.port, actionPath(id, 'resume'), {});
    expect(again.status).toBe(202);
    expect(json(again)).toEqual({ ok: true, discussionId: id, status: 'running' });
    // 继续后同事务推进：下一位已拉起，且两条插话进入其输入
    expect(p.f.calls).toHaveLength(2);
    const next = p.f.calls[1].taskId;
    // task_record.input 以 JSON 字符串落库（执行循环同为 JSON.parse 后使用）
    const input = JSON.parse(p.f.h.rt.tasks.getTask(next).input) as { message: string };
    expect(input.message).toContain('用户插话：注意风险\n用户插话：补充一句');
  });

  it('停止：非法 mode → 400 invalid_discussion；温和停止 → 202 且会话详情立即 ended/user_stopped；之后暂停 / 继续 / 插话 / 停止 → 409 discussion_not_running', async () => {
    const p = await makePortal();
    const id = await startDiscussion(p);
    const bad = await post(p.handle.port, actionPath(id, 'stop'), { mode: 'nuke' });
    expect(bad.status).toBe(400);
    expect(json(bad).code).toBe('invalid_discussion');
    const stopped = await post(p.handle.port, actionPath(id, 'stop'), {});
    expect(stopped.status).toBe(202);
    expect(json(stopped)).toEqual({ ok: true, discussionId: id, status: 'ended', endReason: 'user_stopped' });
    const detail = json(await get(p.handle.port, '/api/chat/conversations/c1'));
    expect((detail.discussions as Record<string, unknown>[])[0]).toMatchObject({ status: 'ended', endReason: 'user_stopped' });
    // 当前发言照常跑到终态，但不再推进（假执行进程不改任务状态 → 仍为 queued，未被取消）
    expect(p.f.h.rt.tasks.getTask(p.f.calls[0].taskId).status).toBe('queued');
    await succeed(p.f, p.f.calls[0].taskId, '开场');
    exitChild(p.f, p.f.calls[0].taskId);
    expect(p.f.calls).toHaveLength(1);
    for (const action of ['pause', 'resume', 'interjections', 'stop']) {
      const res = await post(p.handle.port, actionPath(id, action), action === 'interjections' ? { text: 'x' } : {});
      expect(res.status).toBe(409);
      expect(json(res).code).toBe('discussion_not_running');
    }
    expect((await get(p.handle.port, '/api/chat/conversations/c1')).body).toContain('"endReason":"user_stopped"');
  });

  it('插话正文校验先于互谈查找：互谈不存在 ∧ 正文空白 → 400 invalid_message（而非 404）', async () => {
    const p = await makePortal();
    const res = await post(p.handle.port, actionPath('nope', 'interjections'), { text: '   ' });
    expect(res.status).toBe(400);
    expect(json(res).code).toBe('invalid_message');
  });

  it('立即停止：mode=abort → 当前发言任务被取消（cancelReason=user）', async () => {
    const p = await makePortal();
    const id = await startDiscussion(p);
    const stopped = await post(p.handle.port, actionPath(id, 'stop'), { mode: 'abort' });
    expect(stopped.status).toBe(202);
    expect(p.f.h.rt.tasks.getTask(p.f.calls[0].taskId)).toMatchObject({ status: 'cancelled', cancelReason: 'user' });
  });

  it('请求体非对象 / 插话缺 text → 400 bad_request', async () => {
    const p = await makePortal();
    const id = await startDiscussion(p);
    const noText = await post(p.handle.port, actionPath(id, 'interjections'), {});
    expect(noText.status).toBe(400);
    expect(json(noText).code).toBe('bad_request');
    const startBad = await request(p.handle.port, 'POST', startPath, JSON_HEADERS, '[]');
    expect(startBad.status).toBe(400);
    expect(json(startBad).code).toBe('bad_request');
  });
});
