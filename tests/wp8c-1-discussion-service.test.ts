import { describe, it, expect } from 'vitest';
import { makeDisc, startBody, startOpening, succeed } from './wp8c-1-fixture.js';

// 第八阶段批次 8C-1（§6.1 / §6.6；TASK-473）：互谈相关端点、错误码与会话详情投影。

const err = (e: unknown): { code: string; detail?: { violations?: unknown[] } } => e as { code: string; detail?: { violations?: unknown[] } };

describe('WP8C-1 互谈编排：参数校验、只读准入与状态门（服务面；端点形态见 endpoints）', () => {
  it('start 返回 {discussionId, turnId, taskId}', async () => {
    const f = makeDisc();
    const started = startOpening(f);
    expect(Object.keys(started).sort()).toEqual(['discussionId', 'taskId', 'turnId']);
    await succeed(f, started.taskId, '开场');
  });

  it('stop 非法 mode → invalid_discussion', () => {
    const f = makeDisc();
    const started = startOpening(f);
    expect(() => f.chat.discussions.stop(started.discussionId, { mode: 'nuke' as 'abort' })).toThrowError(expect.objectContaining({ code: 'invalid_discussion' }));
  });
});
