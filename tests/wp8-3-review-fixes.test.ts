import { describe, it, expect, afterEach, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  CHAT_STREAM_READ_MAX_BYTES,
  openChatStream,
  readTraceTail,
  type ChatStreamIo,
} from '../src/portal/chatStream.js';
import { PREVIEW_MAX_CHARS } from '../src/modules/toolExecutor.js';
import { ToolExecutor } from '../src/modules/toolExecutor.js';
import { sseIoOf } from '../src/portal/api.js';
import http from 'node:http';
import type { TraceEventType } from '../src/types.js';
import { makeHarness, makeTempDir, registerAndRelease, sampleSpec } from './helpers.js';

// 第八阶段 8-3 返修（TASK-438 复核 P1 / P2）：
//   ① 慢消费者：write() 持续返回 false（永不 drain）时——背压期间不写心跳、单拍尾读有上限、
//      超过背压上限强制关闭并清定时器（连接内存有界，§4.4.4）。
//   ② 预览落盘上限：先截断后脱敏会让短命中项膨胀（[REDACTED:<ruleId>] 比原文长），
//      落盘的 argsPreview / resultPreview 仍须 ≤ PREVIEW_MAX_CHARS。

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil(probe: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await sleep(5);
  }
}

interface IoState { ended: number; aborted: number; budget: number }

/** 假 I/O：budget 耗尽后 write 恒返回 false，直到 drain */
function makeIo(initialBudget = Infinity): { io: ChatStreamIo; frames: string[]; state: IoState; drain: () => void; disconnect: () => void } {
  const frames: string[] = [];
  const state: IoState = { ended: 0, aborted: 0, budget: initialBudget };
  let onDrain: (() => void) | null = null;
  let onClose: (() => void) | null = null;
  const io: ChatStreamIo = {
    write: (frame) => {
      frames.push(frame);
      state.budget -= 1;
      return state.budget > 0;
    },
    onDrain: (fn) => { onDrain = fn; },
    onClose: (fn) => { onClose = fn; },
    end: () => { state.ended += 1; },
    abort: () => { state.aborted += 1; },
  };
  return { io, frames, state, drain: () => { state.budget = Infinity; onDrain?.(); }, disconnect: () => onClose?.() };
}

let seq = 0;
function line(eventType: TraceEventType, pad = 0): string {
  seq += 1;
  return `${JSON.stringify({
    eventId: `e-${seq}`, timestamp: '2026-12-17T00:00:00.000000000Z', traceId: 't-1', taskId: 't-1',
    agentId: 'a', agentVersionId: 'v', specContentHash: 'h', eventType, callNo: 0, callKind: null, attemptNo: 0, pad: 'x'.repeat(pad),
  })}\n`;
}

function tempFile(name: string, content: string): string {
  const file = path.join(makeTempDir('wp8-3-review'), name);
  writeFileSync(file, content);
  return file;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('8-3 返修 ①：尾读单拍上限', () => {
  it('CHAT_STREAM_READ_MAX_BYTES = 256 KiB', () => {
    expect(CHAT_STREAM_READ_MAX_BYTES).toBe(256 * 1024);
  });

  it('单拍只读到上限内的完整行；余下部分下一拍继续（偏移逐拍前进）', () => {
    const file = tempFile('bounded.jsonl', 'a\nbb\nccc\ndddd\n');
    expect(readTraceTail(file, 0, 5)).toEqual({ lines: ['a', 'bb'], offset: 5 });
    expect(readTraceTail(file, 5, 5)).toEqual({ lines: ['ccc'], offset: 9 });
    expect(readTraceTail(file, 9, 5)).toEqual({ lines: ['dddd'], offset: 14 });
    expect(readTraceTail(file, 14, 5)).toEqual({ lines: [], offset: 14 });
  });

  it('单行超过上限：该行整行读出（一行必须整体成帧），不被卡死', () => {
    const file = tempFile('long-line.jsonl', `${'x'.repeat(40)}\ny\n`);
    expect(readTraceTail(file, 0, 8)).toEqual({ lines: ['x'.repeat(40), 'y'], offset: 43 }); // 超限行整行读出，其后同拍可读的完整行一并带回
    expect(readTraceTail(file, 43, 8)).toEqual({ lines: [], offset: 43 });
  });
});

describe('8-3 返修 ①：心跳背压与 HTTP 适配', () => {
  it('心跳 write() 返回 false 同样进入背压：暂停尾读至 drain', async () => {
    const file = tempFile('beat.jsonl', line('task_started'));
    const io = makeIo(2); // ping 写出；首个心跳（5ms）先于首拍尾读（30ms）write 返回 false
    const reads: number[] = [];
    openChatStream({
      taskId: 't-1', turnId: 'turn-1', traceFile: file, readStatus: () => 'running', tickMs: 30, heartbeatMs: 5,
      readTail: (f, offset) => { reads.push(offset); return readTraceTail(f, offset); },
    }, io.io);
    await waitUntil(() => io.frames.length === 2, '心跳写出');
    await sleep(40);
    expect(reads).toHaveLength(0); // 心跳背压期间不尾读
    io.drain();
    await waitUntil(() => reads.length > 0, 'drain 后恢复尾读');
  });

  it('HTTP 适配：abort = 销毁响应（丢弃未写出缓冲），end = 正常收尾', () => {
    const res = { write: vi.fn(() => true), on: vi.fn(), end: vi.fn(), destroy: vi.fn() };
    const io = sseIoOf(res as unknown as http.ServerResponse);
    const frame = ': ping\n\n';
    io.write(frame);
    expect(res.write).toHaveBeenCalledWith(frame);
    io.end();
    expect(res.end).toHaveBeenCalledTimes(1);
    io.abort();
    expect(res.destroy).toHaveBeenCalledTimes(1);
    expect(res.end).toHaveBeenCalledTimes(1); // abort 不走 end：不等缓冲写出
  });
});

describe('8-3 返修 ①：慢消费者（永不 drain）', () => {
  it('背压期间不写心跳；尾读停止；超过背压上限 → 强制关闭、清定时器', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    // 20 行 × ~300 字节：首拍可全部读出；io 预算 2 = ping + 首帧写出，第二帧起 write 恒 false 且永不 drain
    const file = tempFile('slow.jsonl', Array.from({ length: 20 }, (_, i) => line(i === 19 ? 'task_succeeded' : 'model_call_started', 280)).join(''));
    const io = makeIo(2);
    const reads: number[] = [];
    openChatStream({
      taskId: 't-1', turnId: 'turn-1', traceFile: file, readStatus: () => 'running', tickMs: 5, heartbeatMs: 5, idleMs: 20, backpressureMs: 40,
      readTail: (f, offset) => { reads.push(offset); return readTraceTail(f, offset); },
    }, io.io);
    await waitUntil(() => io.state.aborted === 1, '背压超时强制关闭', 2000);
    // 写入有界：ping + 首帧，之后既无尾读帧也无心跳
    expect(io.frames).toHaveLength(2);
    expect(io.frames[0]).toBe(': ping\n\n');
    expect(io.frames[1].startsWith('event: trace')).toBe(true);
    expect(reads).toHaveLength(1);
    expect(io.state.ended).toBe(0);
    const settled = io.frames.length;
    const cleared = clearSpy.mock.calls.length;
    await sleep(60); // 超过 idleMs 与多个心跳周期：不再有任何写入与尾读
    expect(io.frames).toHaveLength(settled);
    expect(reads).toHaveLength(1);
    expect(clearSpy.mock.calls.length).toBe(cleared);
    expect(io.state.aborted).toBe(1);
  });

  it('背压在时限内解除 → 不强制关闭，余帧与 done 正常写出', async () => {
    const file = tempFile('recover.jsonl', `${line('task_started')}${line('task_succeeded')}`);
    const io = makeIo(3); // ping、首帧写出，第二帧 write 返回 false
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: file, readStatus: () => 'succeeded', tickMs: 5, heartbeatMs: 5, backpressureMs: 200 }, io.io);
    await waitUntil(() => io.frames.length === 3, '首帧写出');
    await sleep(30);
    expect(io.state.aborted).toBe(0);
    io.drain();
    await waitUntil(() => io.state.ended === 1, 'drain 后 done 关闭');
    expect(io.frames.map((f) => (f.startsWith(': ping') ? 'ping' : f.startsWith('event: done') ? 'done' : 'trace'))).toEqual(['ping', 'trace', 'trace', 'done']);
    expect(io.state.aborted).toBe(0);
  });
});

describe('8-3 返修 ②：预览脱敏后的落盘上限', () => {
  // 短邮箱（6 字符）命中 email 规则后被替换为 15 字符的 [REDACTED:email]
  const expanded = 'a@b.io '.repeat(400).slice(0, PREVIEW_MAX_CHARS);

  it('真实 TraceRecorder：脱敏后膨胀的预览落盘仍 ≤ 2048 字符，previewTruncated=true，原文零出现', () => {
    const h = makeHarness([]);
    h.rt.trace.recordCallEvent({ taskId: 't-pv', agentId: 'a', agentVersionId: 'v', specContentHash: 'h' }, 'tool_call_executed', 'tool', 1, 1, {
      toolId: 'docs-list', resultPreview: expanded, previewTruncated: false,
    });
    const evt = h.rt.trace.readEvents('t-pv')[0];
    expect(String(evt.resultPreview).length).toBeLessThanOrEqual(PREVIEW_MAX_CHARS);
    expect(evt.previewTruncated).toBe(true);
    expect(String(evt.resultPreview)).not.toContain('a@b.io');
    expect(String(evt.resultPreview)).toContain('[REDACTED:email]');
    expect((evt.redacted as unknown[]).length).toBeGreaterThan(0);
  });

  it('真实 TraceRecorder：未超限的预览原样保留（不被二次截断改动）', () => {
    const h = makeHarness([]);
    h.rt.trace.recordCallEvent({ taskId: 't-pv2', agentId: 'a', agentVersionId: 'v', specContentHash: 'h' }, 'tool_call_requested', 'tool', 1, 1, {
      toolId: 'docs-list', argsPreview: '{"subdir":"spec"}', previewTruncated: false,
    });
    expect(h.rt.trace.readEvents('t-pv2')[0]).toMatchObject({ argsPreview: '{"subdir":"spec"}', previewTruncated: false });
  });

  it('端到端：工具结果含大量短邮箱 → 落盘 resultPreview ≤ 2048 且无原文；摘要按原文计算', async () => {
    const h = makeHarness([
      { kind: 'tool_use', calls: [{ id: 'c1', toolId: 'docs-list', args: { subdir: 'spec' } }] },
      { kind: 'text', text: JSON.stringify({ status: 'succeeded', output: { reply: 'done' } }) },
    ]);
    registerAndRelease(h.rt, sampleSpec({ agentId: 'pv-e2e' }));
    const impl = vi.fn(() => ({ blob: 'a@b.io '.repeat(600) }));
    const exec = new ToolExecutor({
      base: { taskId: 't-e2e', agentId: 'pv-e2e', agentVersionId: 'v', specContentHash: 'h' },
      trace: h.rt.trace,
      getTool: () => ({ riskLevel: 'L0', status: 'active', implVersion: '1' }),
      impls: new Map([['docs-list', impl]]),
      declared: [{ toolId: 'docs-list', riskLevel: 'L0' }],
      maxConsecutiveDenials: 3,
      maxAttempts: 1,
      toolTimeoutMs: 1000,
      getDenialCount: () => 0,
      setDenialCount: () => {},
      approvalMode: 'onHighRisk',
    });
    const res = await exec.execute(1, 'docs-list', { subdir: 'spec' });
    expect(res.outcome).toBe('ok');
    const done = h.rt.trace.readEvents('t-e2e').find((e) => e.eventType === 'tool_call_executed')!;
    expect(String(done.resultPreview).length).toBeLessThanOrEqual(PREVIEW_MAX_CHARS);
    expect(done.previewTruncated).toBe(true);
    expect(String(done.resultPreview)).not.toContain('a@b.io');
    // 落盘路径（TraceRecorder.append → JSONL）已被真实执行：读回的即落盘值
  });
});
