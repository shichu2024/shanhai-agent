import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ToolExecutor, PREVIEW_MAX_CHARS, type ToolExecutorOptions } from '../src/modules/toolExecutor.js';
import type { TraceRecorder } from '../src/modules/traceRecorder.js';
import { defaultRedactionPolicy, redactEventPayload } from '../src/modules/redaction.js';
import { makeHarness, registerAndRelease, sampleSpec, validInput, validOutput, fakeSecret } from './helpers.js';
import { toolCardHtml } from '../src/portal/ui/chatView.js';
import { reduceTimeline } from '../src/portal/ui/chatTimeline.js';
import { CHAT_COPY } from '../src/portal/ui/chatData.js';

// 第八阶段批次 8-3（设计 V0.3a §4.9 / §4.5；TASK-438）：Trace 预览字段——
//   tool_call_requested 增 argsPreview、tool_call_executed 增 resultPreview（含委托路径）：
//   值 = JSON.stringify 截断至 2048 字符 + previewTruncated: boolean；一律过 redactEventPayload；不新增事件类型。
//   UI（8-2 已实现）：有值折叠展示（esc），无值「预览不可得」。

interface Captured { eventType: string; payload: Record<string, unknown> }

function fakeTrace(): { trace: TraceRecorder; events: Captured[] } {
  const events: Captured[] = [];
  const trace = {
    recordCallEvent(_base: unknown, eventType: string, _kind: unknown, _callNo: number, _attempt: number, payload: Record<string, unknown>) {
      events.push({ eventType, payload });
      return { eventId: 'e1' };
    },
  } as unknown as TraceRecorder;
  return { trace, events };
}

function executor(over: Partial<ToolExecutorOptions> = {}): { ex: ToolExecutor; events: Captured[] } {
  const { trace, events } = fakeTrace();
  const ex = new ToolExecutor({
    base: { taskId: 't', agentId: 'a', agentVersionId: 'v', specContentHash: 'h' },
    trace,
    getTool: (id) => ({ riskLevel: id === 'task-delegate' ? 'L3' : 'L0', status: 'active', implVersion: '1' }),
    impls: new Map(),
    declared: [{ toolId: 'docs-list', riskLevel: 'L0' }, { toolId: 'task-delegate', riskLevel: 'L3' }],
    maxConsecutiveDenials: 3,
    maxAttempts: 1,
    toolTimeoutMs: 1000,
    getDenialCount: () => 0,
    setDenialCount: () => {},
    approvalMode: 'onHighRisk',
    ...over,
  });
  return { ex, events };
}

describe('8-3 Trace 预览字段（§4.9）：argsPreview / resultPreview', () => {
  it('tool_call_requested 带 argsPreview（JSON.stringify）与 previewTruncated=false；digest 字段保留', async () => {
    const { ex, events } = executor({ impls: new Map([['docs-list', () => ({ files: ['a'] })]]) });
    await ex.execute(1, 'docs-list', { subdir: 'spec' });
    const req = events.find((e) => e.eventType === 'tool_call_requested')!;
    expect(req.payload).toMatchObject({ toolId: 'docs-list', argsPreview: '{"subdir":"spec"}', previewTruncated: false });
    expect(typeof req.payload.argsDigest).toBe('string');
  });

  it('tool_call_executed 带 resultPreview（JSON.stringify）与 previewTruncated=false', async () => {
    const { ex, events } = executor({ impls: new Map([['docs-list', () => ({ files: ['a', 'b'] })]]) });
    await ex.execute(1, 'docs-list', {});
    const done = events.find((e) => e.eventType === 'tool_call_executed')!;
    expect(done.payload).toMatchObject({ toolId: 'docs-list', resultPreview: '{"files":["a","b"]}', previewTruncated: false });
    expect(typeof done.payload.resultDigest).toBe('string');
  });

  it('超长值截断至 2048 字符 + previewTruncated=true（args 与 result 各自独立）', async () => {
    const long = 'x'.repeat(PREVIEW_MAX_CHARS + 500);
    expect(PREVIEW_MAX_CHARS).toBe(2048);
    const { ex, events } = executor({ impls: new Map([['docs-list', () => ({ blob: long })]]) });
    await ex.execute(1, 'docs-list', { blob: long });
    const req = events.find((e) => e.eventType === 'tool_call_requested')!;
    expect((req.payload.argsPreview as string).length).toBe(PREVIEW_MAX_CHARS);
    expect(req.payload.previewTruncated).toBe(true);
    const done = events.find((e) => e.eventType === 'tool_call_executed')!;
    expect((done.payload.resultPreview as string).length).toBe(PREVIEW_MAX_CHARS);
    expect(done.payload.previewTruncated).toBe(true);
  });

  it('委托路径：task-delegate 执行完成同样带 resultPreview', async () => {
    const { ex, events } = executor({
      delegation: {
        primitive: { govern: () => null, execute: async () => ({ taskId: 'child-1', status: 'succeeded' }) },
        task: { parentTaskId: 't', delegationDepth: 0, isParentCancelRequested: () => false },
      },
    });
    const res = await ex.execute(1, 'task-delegate', { agentId: 'w', input: {} }, '1');
    expect(res.outcome).toBe('ok');
    const done = events.find((e) => e.eventType === 'tool_call_executed')!;
    expect(done.payload).toMatchObject({ delegation: true, resultPreview: '{"taskId":"child-1","status":"succeeded"}', previewTruncated: false });
  });

  it('预览过脱敏管道：含密钥样例的 args / result 经 redactEventPayload 后以 [REDACTED] 呈现，摘要可审计', async () => {
    const secret = fakeSecret();
    const { ex, events } = executor({ impls: new Map([['docs-list', () => ({ token: secret })]]) });
    await ex.execute(1, 'docs-list', { note: secret });
    const policy = defaultRedactionPolicy();
    const req = redactEventPayload(events.find((e) => e.eventType === 'tool_call_requested')!.payload, policy);
    const done = redactEventPayload(events.find((e) => e.eventType === 'tool_call_executed')!.payload, policy);
    expect(JSON.stringify(req.payload)).not.toContain(secret);
    expect(JSON.stringify(done.payload)).not.toContain(secret);
    expect(String(req.payload.argsPreview)).toContain('[REDACTED:');
    expect(req.redacted.length).toBeGreaterThan(0);
    expect(done.redacted.length).toBeGreaterThan(0);
  });

  it('真实运行时：docs-list 调用的 Trace 事件含预览字段；无新增事件类型', async () => {
    const h = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'docs-list', args: { subdir: 'spec' } }] },
      { kind: 'text', text: JSON.stringify(validOutput()) },
    ]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'pv' }));
    const taskId = h.rt.tasks.createTask('pv', validInput, 'test');
    expect((await h.rt.tasks.runTask(taskId)).status).toBe('succeeded');
    const events = h.rt.trace.readEvents(taskId);
    expect(events.find((e) => e.eventType === 'tool_call_requested')).toMatchObject({ toolId: 'docs-list', argsPreview: '{"subdir":"spec"}', previewTruncated: false });
    expect(events.find((e) => e.eventType === 'tool_call_executed')).toMatchObject({ toolId: 'docs-list', previewTruncated: false });
    expect(String(events.find((e) => e.eventType === 'tool_call_executed')!.resultPreview)).toContain('entries'); // docs-list 结果形状
    expect(events.map((e) => e.eventType)).toEqual(expect.arrayContaining(['tool_call_requested', 'tool_call_executed']));
  });

  it('UI：预览有值折叠展示（esc），无值「预览不可得」；A6 事件模型已登记两字段', () => {
    const html = toolCardHtml({ key: 'k', eventId: 'e', timestamp: 't', kind: 'tool', callNo: 1, toolId: 'docs-list', riskLevel: 'L0', status: 'ok', latencyMs: 1, detail: '', argsPreview: '{"subdir":"<b>"}', resultPreview: null });
    expect(html).toContain('{&quot;subdir&quot;:&quot;&lt;b&gt;&quot;}');
    expect(html).not.toContain('<b>');
    expect(html.split(CHAT_COPY.previewUnavailable).length - 1).toBe(1);
    expect(html).toMatch(/<details class="tool-card">/);
    const a6 = readFileSync(path.resolve('docs/spec/A6-事件模型.md'), 'utf8');
    for (const line of a6.split('\n').filter((l) => l.startsWith('| tool_call_requested ') || l.startsWith('| tool_call_executed '))) {
      expect(line).toContain('previewTruncated');
    }
    expect(a6).toContain('argsPreview');
    expect(a6).toContain('resultPreview');
    // reduceTimeline 读到字段即进入工具条目（8-2 既有）
    const entries = reduceTimeline([], { eventId: 's', eventType: 'tool_call_executed', timestamp: 't', callNo: 1, callKind: 'tool', toolId: 'docs-list', latencyMs: 1, riskLevel: 'L0', resultPreview: '{"ok":true}', previewTruncated: false });
    expect(entries[0]).toMatchObject({ kind: 'tool', resultPreview: '{"ok":true}' });
  });
});
