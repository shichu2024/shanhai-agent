import { describe, it, expect, afterEach, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  CHAT_STREAM_LINE_MAX_BYTES,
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
//   ①'超长行（复核 R2）：窗口内无换行 = 单行超过单拍上限——分块定位首个换行、只推进该行（不带回后续行）；
//      单行 ≤ CHAT_STREAM_LINE_MAX_BYTES 整行返回，超限行跳过（内容按块读即弃、不关流）。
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

/** 帧的种类：心跳注释行记作 ping，done 帧记作 done，其余帧一律记作 trace */
function frameKinds(frames: string[]): string[] {
  return frames.map((f) => (f.startsWith(': ping') ? 'ping' : f.startsWith('event: done') ? 'done' : 'trace'));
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

  it('单行超过单拍上限：该行整行读出且只推进该行（后续行留待下一拍）', () => {
    const file = tempFile('long-line.jsonl', `${'x'.repeat(40)}\ny\n`);
    expect(readTraceTail(file, 0, 8)).toEqual({ lines: ['x'.repeat(40)], offset: 41 });
    expect(readTraceTail(file, 41, 8)).toEqual({ lines: ['y'], offset: 43 });
    expect(readTraceTail(file, 43, 8)).toEqual({ lines: [], offset: 43 });
  });

  it('复核 R2 反例：首行 262145 字节 + 5000 条小行——首拍只返回该行，后续行按单拍上限逐拍推进', () => {
    const big = 'x'.repeat(262145);
    const small = `${JSON.stringify({ eventId: 'e', eventType: 'model_call_started', pad: 'y'.repeat(40) })}\n`;
    const file = tempFile('probe.jsonl', `${big}\n${small.repeat(5000)}`);
    const total = big.length + 1 + small.length * 5000;
    const first = readTraceTail(file, 0)!;
    expect(first.lines).toEqual([big]); // 只带回超长行本身，后续 5000 行不一并带回
    expect(first.offset).toBe(262146);
    const offsets = [first.offset];
    let rest = 0;
    let tail = readTraceTail(file, first.offset);
    while (tail !== null && tail.lines.length > 0) {
      rest += tail.lines.length;
      offsets.push(tail.offset);
      expect(tail.offset - offsets[offsets.length - 2]).toBeLessThanOrEqual(CHAT_STREAM_READ_MAX_BYTES); // 单拍读取范围 ≤ 256 KiB
      tail = readTraceTail(file, tail.offset);
    }
    expect(rest).toBe(5000);
    expect(offsets.length).toBeGreaterThan(2); // 分多拍读完，不是一拍到文件末
    expect(offsets[offsets.length - 1]).toBe(total);
  });

  it('单行上限 CHAT_STREAM_LINE_MAX_BYTES = 1 MiB；恰为上限的行整行返回', () => {
    expect(CHAT_STREAM_LINE_MAX_BYTES).toBe(1024 * 1024);
    const edge = `${'z'.repeat(CHAT_STREAM_LINE_MAX_BYTES)}\n{"a":1}\n`;
    const file = tempFile('edge-line.jsonl', edge);
    const first = readTraceTail(file, 0)!;
    expect(first.lines).toHaveLength(1);
    expect(first.lines[0].length).toBe(CHAT_STREAM_LINE_MAX_BYTES);
    expect(first.offset).toBe(CHAT_STREAM_LINE_MAX_BYTES + 1);
    expect(readTraceTail(file, first.offset)).toEqual({ lines: ['{"a":1}'], offset: edge.length });
  });

  it('超过单行上限：跳过整行（内容不返回、存留警告）、偏移推进到下一行；不关流', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const over = `${'w'.repeat(CHAT_STREAM_LINE_MAX_BYTES + 1)}\n{"eventId":"e2","eventType":"task_succeeded"}\n`;
    const file = tempFile('over-line.jsonl', over);
    const first = readTraceTail(file, 0)!;
    expect(first.lines).toEqual([]);
    expect(first.offset).toBe(CHAT_STREAM_LINE_MAX_BYTES + 2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('单行超过');
    expect(readTraceTail(file, first.offset)).toEqual({ lines: ['{"eventId":"e2","eventType":"task_succeeded"}'], offset: over.length });
    // 文件被截断后重放中遇超限行：replayed 照常回报
    expect(readTraceTail(file, over.length + 10)).toEqual({ lines: [], offset: CHAT_STREAM_LINE_MAX_BYTES + 2, replayed: true });
  });

  it('超长行尚未写完（超过单拍上限且至文件末无换行）：不返回、偏移不变；写完后下一拍整行读出', () => {
    const file = tempFile('partial-line.jsonl', 'x'.repeat(CHAT_STREAM_READ_MAX_BYTES + 100));
    expect(readTraceTail(file, 0)).toEqual({ lines: [], offset: 0 });
    writeFileSync(file, `${'x'.repeat(CHAT_STREAM_READ_MAX_BYTES + 100)}\n{"a":1}\n`);
    expect(readTraceTail(file, 0)).toEqual({ lines: ['x'.repeat(CHAT_STREAM_READ_MAX_BYTES + 100)], offset: CHAT_STREAM_READ_MAX_BYTES + 101 });
    expect(readTraceTail(file, CHAT_STREAM_READ_MAX_BYTES + 101)).toEqual({ lines: ['{"a":1}'], offset: CHAT_STREAM_READ_MAX_BYTES + 109 });
  });
});

describe("8-3 返修 ①'：大文件下推流的单拍队列有界", () => {
  it('首行超长 + 5000 条小行：每拍入队帧数有界（首拍 1 帧，其后每拍 ≤ 单拍上限字节内的行数），全部帧最终写完', async () => {
    const big = line('task_started', CHAT_STREAM_READ_MAX_BYTES); // 首行 > 256 KiB（≤ 1 MiB）
    const small = line('model_call_started', 200);
    const last = line('task_succeeded');
    const file = tempFile('big.jsonl', `${big}${small.repeat(3000)}${last}`);
    const io = makeIo();
    const framesAtRead: number[] = [];
    let reads = 0;
    openChatStream({
      taskId: 't-1', turnId: 'turn-1', traceFile: file, readStatus: () => 'succeeded', tickMs: 15,
      readTail: (f, offset) => { framesAtRead.push(io.frames.length); reads += 1; return readTraceTail(f, offset); },
    }, io.io);
    await waitUntil(() => io.state.ended === 1, 'done 关闭', 5000);
    framesAtRead.push(io.frames.length); // 末拍（读到标记行后关闭）之后不再有读：补上收尾快照
    const perTick = framesAtRead.slice(1).map((n, i) => n - framesAtRead[i]); // 相邻两次读之间的写出帧数 = 上一拍入队帧数
    expect(perTick[0]).toBe(1); // 首拍：仅超长行 1 帧
    const smallPerTick = CHAT_STREAM_READ_MAX_BYTES / small.length;
    for (const n of perTick.slice(1)) expect(n).toBeLessThanOrEqual(smallPerTick + 1);
    expect(io.frames.filter((f) => f.startsWith('event: trace'))).toHaveLength(3002);
    expect(reads).toBeGreaterThan(3);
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
    // 背压期间不写心跳：此刻的帧恰好是首帧 ping 与两个 trace 帧。尾读定时器比心跳定时器先登记，首个心跳不会早于首拍尾读，
    // 所以这一段的帧序列与定时器的先后顺序无关
    expect(frameKinds(io.frames)).toEqual(['ping', 'trace', 'trace']);
    io.drain();
    await waitUntil(() => io.state.ended === 1, 'drain 后 done 关闭');
    // drain 之后、写出 done 之前，心跳定时器可能先于尾读定时器触发并写出一个心跳注释行；先后顺序不固定，机器负载高时更容易出现。
    // 心跳注释行不改变 trace 帧与 done 的内容和顺序，所以两个 trace 帧之后、done 之前的心跳不计（TASK-492）；
    // 首帧与两个 trace 帧不得缺少或换位，done 是最后一帧
    expect(frameKinds(io.frames).join(',')).toMatch(/^ping,trace,trace,(ping,)*done$/);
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
