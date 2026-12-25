import { describe, it, expect, afterEach, vi } from 'vitest';
import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TraceEnvelope } from '../src/modules/traceRecorder.js';
import type { TaskStatus, TraceEventType } from '../src/types.js';
import {
  CHAT_FRAME_MAX_BYTES,
  CHAT_STREAM_HEADERS,
  CHAT_STREAM_HEARTBEAT_MS,
  CHAT_STREAM_IDLE_MS,
  CHAT_STREAM_TICK_MS,
  openChatStream,
  readTraceTail,
  traceFrameOf,
  type ChatStreamDeps,
  type ChatStreamIo,
  type TraceTail,
} from '../src/portal/chatStream.js';
import { makeTempDir } from './helpers.js';

// 第八阶段批次 8-1b（设计 V0.3 §4.4.4；TASK-428）：SSE 推流算法——I/O 注入、脱 HTTP 单测。
//   尾读只接受 \n 结尾完整行、按偏移增量读；重连 = 自第一条起全量重放（不实现 Last-Event-ID）；
//   done 三条件（N-P3-②）顺序固定「尾读 → 入发送队列 → 查状态」：①状态 ∈ {paused, 三终态}
//   ∧ ②已读到最后一条标记事件且其晚于最后一条 task_resumed ∧ ③发送队列全部帧 write 完成（含 drain）；
//   背压 write()===false → 暂停尾读至 drain；单帧 64 KiB 截断；心跳 15s；客户端断开清理；10 分钟静默 done。

let seq = 0;
function ev(eventType: TraceEventType, extra: Record<string, unknown> = {}): TraceEnvelope {
  seq += 1;
  return {
    eventId: `e-${seq}`, timestamp: '2026-12-16T00:00:00.000000000Z', traceId: 't-1', taskId: 't-1',
    agentId: 'a', agentVersionId: 'v', specContentHash: 'h', eventType, callNo: 0, callKind: null, attemptNo: 0, ...extra,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(probe: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await sleep(5);
  }
}

/** 假 I/O：记录帧；budget 耗尽时 write 返回 false（模拟内核缓冲区高水位），drain 后恢复 */
function makeIo(initialBudget = Infinity) {
  const frames: string[] = [];
  const state = { ended: 0, budget: initialBudget };
  let onDrain: (() => void) | null = null;
  let onClose: (() => void) | null = null;
  const io: ChatStreamIo = {
    write: (frame) => {
      frames.push(frame);
      state.budget -= 1;
      return state.budget > 0;
    },
    onDrain: (fn) => {
      onDrain = fn;
    },
    onClose: (fn) => {
      onClose = fn;
    },
    end: () => {
      state.ended += 1;
    },
    abort: () => {
      state.ended += 1; // 慢消费者强制关闭：与 end 同样计入关闭次数
    },
  };
  return {
    io,
    frames,
    state,
    drain: () => {
      state.budget = Infinity;
      onDrain?.();
    },
    disconnect: () => onClose?.(),
  };
}

/** 可按段追加的假 Trace 文件：每段记录起始偏移，readTail(offset) 只返回自该偏移起的那一段（模拟真实增量尾读） */
function fileTail() {
  const segments: { from: number; tail: TraceTail }[] = [];
  const offsets: number[] = [];
  const state = { missing: false };
  return {
    offsets,
    state,
    append(lines: string[], replayed = false): void {
      const from = segments.length === 0 ? 0 : segments[segments.length - 1].tail.offset;
      segments.push({ from, tail: { lines, offset: from + 1, ...(replayed ? { replayed: true } : {}) } });
      state.missing = false;
    },
    readTail: (_file: string, offset: number): TraceTail | null => {
      offsets.push(offset);
      if (state.missing) return null;
      const hit = segments.find((s) => s.from === offset);
      return hit ? hit.tail : { lines: [], offset };
    },
  };
}

const line = (e: TraceEnvelope) => JSON.stringify(e);

function parse(frame: string): { event: string; data: Record<string, unknown> } {
  const [eventLine, dataLine] = frame.split('\n');
  return { event: eventLine.replace(/^event: /, ''), data: JSON.parse(dataLine.replace(/^data: /, '')) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------- 常量与帧编码 ----------

describe('WP8-1B SSE 常量与响应头（§4.4.4 步骤 1 / 5 / 8）', () => {
  it('尾读 300ms / 心跳 15s / 静默 10min / 单帧 64 KiB；响应头四项', () => {
    expect(CHAT_STREAM_TICK_MS).toBe(300);
    expect(CHAT_STREAM_HEARTBEAT_MS).toBe(15_000);
    expect(CHAT_STREAM_IDLE_MS).toBe(600_000);
    expect(CHAT_FRAME_MAX_BYTES).toBe(64 * 1024);
    expect(CHAT_STREAM_HEADERS).toEqual({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  it('trace 帧 = event: trace + TraceEnvelope 原样 JSON', () => {
    const e = ev('task_started', { bindingSnapshot: { modelId: 'm' } });
    const frame = traceFrameOf(e);
    expect(frame.startsWith('event: trace\ndata: ')).toBe(true);
    expect(frame.endsWith('\n\n')).toBe(true);
    expect(JSON.parse(frame.slice('event: trace\ndata: '.length))).toEqual(e);
  });

  it('单帧超 64 KiB：信封键保留、载荷截断为 payloadPreview 字符串并标 truncated: true，整帧 ≤ 上限', () => {
    const e = ev('task_succeeded', { outputDigest: 'd', output: 'x'.repeat(80_000) });
    const frame = traceFrameOf(e);
    expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(CHAT_FRAME_MAX_BYTES);
    const data = JSON.parse(frame.slice('event: trace\ndata: '.length)) as Record<string, unknown>;
    expect(data.truncated).toBe(true);
    expect(data.eventId).toBe(e.eventId);
    expect(data.eventType).toBe('task_succeeded');
    expect(data.output).toBeUndefined(); // 原载荷整体不入帧
    const preview = data.payloadPreview as string;
    expect(preview.length).toBeGreaterThan(0);
    expect(preview.length).toBeLessThan(80_000);
    expect(preview.startsWith('{"outputDigest"')).toBe(true);
  });
});

// ---------- 尾读（真实文件；只接受完整行、按偏移增量） ----------

describe('WP8-1B readTraceTail：偏移增量读、只接受 \\n 结尾完整行', () => {
  it('文件不存在 → null；未完整行不产出、偏移不动；补齐后产出；空行跳过', () => {
    const dir = makeTempDir('tail');
    const file = path.join(dir, 't-1.jsonl');
    expect(readTraceTail(file, 0)).toBeNull();

    writeFileSync(file, 'a\nbb');
    expect(readTraceTail(file, 0)).toEqual({ lines: ['a'], offset: 2 });
    expect(readTraceTail(file, 2)).toEqual({ lines: [], offset: 2 }); // 'bb' 未以 \n 结尾

    appendFileSync(file, 'b\n\n');
    expect(readTraceTail(file, 2)).toEqual({ lines: ['bbb'], offset: 7 });
    expect(readTraceTail(file, 7)).toEqual({ lines: [], offset: 7 });
  });

  it('多字节 UTF-8：偏移按字节计，完整行解码正确；截断的多字节尾不产出', () => {
    const dir = makeTempDir('tail-utf8');
    const file = path.join(dir, 't-2.jsonl');
    writeFileSync(file, '事件①\n');
    const first = readTraceTail(file, 0)!;
    expect(first.lines).toEqual(['事件①']);
    expect(first.offset).toBe(Buffer.byteLength('事件①\n'));
    appendFileSync(file, '事');
    expect(readTraceTail(file, first.offset)).toEqual({ lines: [], offset: first.offset });
    appendFileSync(file, '件②\n');
    expect(readTraceTail(file, first.offset)).toEqual({ lines: ['事件②'], offset: first.offset + Buffer.byteLength('事件②\n') });
  });

  it('文件被截断（小于已读偏移）→ 自 0 全量重放', () => {
    const dir = makeTempDir('tail-trunc');
    const file = path.join(dir, 't-3.jsonl');
    writeFileSync(file, 'a\nb\n');
    expect(readTraceTail(file, 100)).toEqual({ lines: ['a', 'b'], offset: 4, replayed: true }); // replayed = 自 0 重放（R1 P3-⑥：推流据此复位 markerSeen）
  });
});

// ---------- 推流算法（I/O 注入） ----------

describe('WP8-1B openChatStream：全量重放 + done 三条件', () => {
  it('重连 = 自第一条起全量重放：既有 Trace 全部帧按序发出，标记事件已读 ∧ 状态终态 → done 排队尾并关闭', async () => {
    const io = makeIo();
    const tail = fileTail();
    tail.append([line(ev('task_created')), line(ev('task_succeeded'))]);
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => 'succeeded', readTail: tail.readTail, tickMs: 5 }, io.io);
    await waitUntil(() => io.state.ended === 1, '终态 done');
    expect(io.frames.map((f) => (f.startsWith(': ping') ? 'ping' : parse(f).event))).toEqual(['ping', 'trace', 'trace', 'done']);
    expect(parse(io.frames[3]).data).toEqual({ turnId: 'turn-1', taskId: 't-1', taskStatus: 'succeeded' });
    expect(tail.offsets).toEqual([0]); // 首拍即尾读 → 入队 → 终态 + 标记 → done，关闭后不再读
  });

  it('竞态 (a)：状态已 Paused 但标记事件尚未写入 → 不发 done；读到 task_paused 后才发（挂起帧先于 done）', async () => {
    const io = makeIo();
    const tail = fileTail();
    tail.append([line(ev('task_started'))]);
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => 'paused', readTail: tail.readTail, tickMs: 5 }, io.io);
    await sleep(40);
    expect(io.frames.some((f) => f.startsWith('event: done'))).toBe(false);
    expect(io.state.ended).toBe(0);

    tail.append([line(ev('approval_requested', { requestId: 'r-1' })), line(ev('task_paused'))]);
    await waitUntil(() => io.state.ended === 1, '读到 task_paused 后 done');
    const events = io.frames.map((f) => (f.startsWith(': ping') ? 'ping' : String(parse(f).data.eventType ?? parse(f).event)));
    expect(events).toEqual(['ping', 'task_started', 'approval_requested', 'task_paused', 'done']); // 挂起帧先于 done
    expect(events[events.length - 1]).toBe('done');
    expect(parse(io.frames[io.frames.length - 1]).data.taskStatus).toBe('paused');
  });

  it('竞态 (b)：续跑后旧 task_paused 不触发 done（task_paused → task_resumed → 运行中）；即便状态再次 Paused 也不发，直至新标记晚于 task_resumed', async () => {
    const io = makeIo();
    const status: { value: TaskStatus } = { value: 'running' };
    const tail = fileTail();
    tail.append([line(ev('task_paused')), line(ev('task_resumed', { requestId: 'r-1' }))]);
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => status.value, readTail: tail.readTail, tickMs: 5 }, io.io);
    await sleep(40);
    expect(io.frames.some((f) => f.startsWith('event: done'))).toBe(false);

    status.value = 'paused'; // 第二次挂起：状态先于标记事件可见
    await sleep(40);
    expect(io.frames.some((f) => f.startsWith('event: done'))).toBe(false);

    tail.append([line(ev('task_paused'))]); // 新标记晚于最后一条 task_resumed
    await waitUntil(() => io.state.ended === 1, '新 task_paused 后 done');
    expect(io.frames[io.frames.length - 2]).toContain('"eventType":"task_paused"');
    expect(parse(io.frames[io.frames.length - 1]).data.taskStatus).toBe('paused');
  });

  it('标记已读但状态仍 Running（非 {paused, 终态}）→ 不发 done；状态转终态后发', async () => {
    const io = makeIo();
    const status: { value: TaskStatus } = { value: 'running' };
    const tail = fileTail();
    tail.append([line(ev('task_failed', { failureClass: 'X' }))]);
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => status.value, readTail: tail.readTail, tickMs: 5 }, io.io);
    await sleep(40);
    expect(io.frames.some((f) => f.startsWith('event: done'))).toBe(false);
    status.value = 'failed';
    await waitUntil(() => io.state.ended === 1, '终态后 done');
    expect(parse(io.frames[io.frames.length - 1]).data.taskStatus).toBe('failed');
  });

  it('文件尚不存在（尾读 null）→ 不发帧；文件出现后照常推流', async () => {
    const io = makeIo();
    const tail = fileTail();
    tail.state.missing = true;
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => 'succeeded', readTail: tail.readTail, tickMs: 5 }, io.io);
    await sleep(40);
    expect(io.frames).toEqual([': ping\n\n']);
    tail.append([line(ev('task_succeeded'))]);
    await waitUntil(() => io.state.ended === 1, '文件出现后 done');
    expect(io.frames).toHaveLength(3);
  });
});

describe('WP8-1B openChatStream：背压 / 心跳 / 断开 / 静默 / 错误', () => {
  it('竞态 (c)：write() 返回 false → 暂停写入且不发 done；drain 后余帧写出、done 排队列末尾', async () => {
    const io = makeIo(2); // ping 写出后预算耗尽：下一帧 write 返回 false
    const tail = fileTail();
    tail.append([line(ev('task_started')), line(ev('task_succeeded'))]);
    const status = { value: 'succeeded' as const };
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => status.value, readTail: tail.readTail, tickMs: 5 }, io.io);
    await sleep(40);
    expect(io.frames).toHaveLength(2); // ping + 首帧；第二帧留在发送队列
    expect(io.frames.some((f) => f.startsWith('event: done'))).toBe(false);
    expect(io.state.ended).toBe(0);

    io.drain();
    await waitUntil(() => io.state.ended === 1, 'drain 后 done');
    expect(io.frames.map((f) => (f.startsWith(': ping') ? 'ping' : parse(f).event))).toEqual(['ping', 'trace', 'trace', 'done']);
  });

  it('背压期间暂停尾读：drain 前尾读不再被调用', async () => {
    const io = makeIo(1); // ping 即返回 false
    const tail = fileTail();
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => 'running', readTail: tail.readTail, tickMs: 5 }, io.io);
    await sleep(40);
    expect(tail.offsets).toHaveLength(0);
    io.drain();
    await waitUntil(() => tail.offsets.length > 0, 'drain 后恢复尾读');
  });

  it('done 帧自身 write 返回 false → 待 drain 后才关闭（不丢 done）', async () => {
    const io = makeIo(3); // ping、trace 为 true，done 为 false
    const tail = fileTail();
    tail.append([line(ev('task_succeeded'))]);
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => 'succeeded', readTail: tail.readTail, tickMs: 5 }, io.io);
    await waitUntil(() => io.frames.length === 3, 'done 帧已写出');
    expect(io.state.ended).toBe(0);
    io.drain();
    await waitUntil(() => io.state.ended === 1, 'drain 后关闭');
  });

  it('心跳：每 heartbeatMs 写注释行 : ping；客户端断开 → 清定时器、不再写帧、不调用 end', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    const io = makeIo();
    const tail = fileTail();
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => 'running', readTail: tail.readTail, tickMs: 5, heartbeatMs: 12 }, io.io);
    await waitUntil(() => io.frames.length >= 3, '心跳注释行');
    expect(io.frames.every((f) => f === ': ping\n\n')).toBe(true);
    io.disconnect();
    const settled = io.frames.length;
    const cleared = clearSpy.mock.calls.length;
    await sleep(50);
    expect(io.frames).toHaveLength(settled);
    expect(clearSpy.mock.calls.length).toBe(cleared);
    expect(io.state.ended).toBe(0);
  });

  it('无事件静默 ≥ idleMs → 发 done（taskStatus 为当前值）并关闭', async () => {
    const io = makeIo();
    const tail = fileTail();
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => 'running', readTail: tail.readTail, tickMs: 5, idleMs: 40 }, io.io);
    await waitUntil(() => io.state.ended === 1, '静默 done');
    expect(io.frames[io.frames.length - 1].startsWith('event: done')).toBe(true);
    expect(parse(io.frames[io.frames.length - 1]).data.taskStatus).toBe('running');
  });

  it('有事件则不静默：持续有新帧时不触发静默 done（idleMs 内有事件）', async () => {
    const io = makeIo();
    let n = 0;
    const tail: TraceTail = { lines: [], offset: 0 };
    openChatStream({
      taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => 'running', tickMs: 5, idleMs: 60,
      readTail: () => {
        n += 1;
        return n % 3 === 0 ? { lines: [JSON.stringify(ev('model_call_completed'))], offset: n } : tail;
      },
    }, io.io);
    await sleep(150);
    expect(io.state.ended).toBe(0);
    io.disconnect();
  });

  it('尾读抛错 → 发 event: error（code internal_error）并关闭', async () => {
    const io = makeIo();
    openChatStream({
      taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => 'running', tickMs: 5,
      readTail: () => { throw new Error('EACCES: open trace'); },
    }, io.io);
    await waitUntil(() => io.state.ended === 1, '错误后关闭');
    const last = parse(io.frames[io.frames.length - 1]);
    expect(last.event).toBe('error');
    expect(last.data.code).toBe('internal_error');
    expect(last.data.message).toContain('EACCES');
  });

  it('R1 P2-① 坏行不关流：非法 JSON 行与非法对象行（null / 数组 / 标量）按坏行跳过、偏移前进、留痕；其后的好帧按序到达、无 error 帧', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = makeIo();
    const tail = fileTail();
    tail.append(['{not json', 'null', '[1,2]', '"scalar"', line(ev('task_started')), line(ev('model_call_completed'))]);
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => 'running', readTail: tail.readTail, tickMs: 5 }, io.io);
    await waitUntil(() => io.frames.length >= 3, '坏行之后的 good 帧到达');
    expect(io.frames.map((f) => (f.startsWith(': ping') ? 'ping' : String(parse(f).data.eventType ?? parse(f).event)))).toEqual(['ping', 'task_started', 'model_call_completed']);
    expect(io.frames.some((f) => f.startsWith('event: error'))).toBe(false);
    expect(io.state.ended).toBe(0); // 不关流
    expect(warn.mock.calls).toHaveLength(4); // 每条坏行留痕一次（既有日志，不新增事件类型）
    await waitUntil(() => tail.offsets.length >= 3, '多拍尾读');
    expect(tail.offsets[0]).toBe(0); // 首拍自 0 读
    expect(tail.offsets.slice(1).every((o) => o === 1)).toBe(true); // 偏移越过坏行前进（夹具段偏移 = from + 1），其后不再重读坏行
    io.disconnect();
  });

  it('R1 P2-① 坏行吞掉标记事件：标记未读 → 不发 done；最终走静默 done（降级而非失效）', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const io = makeIo();
    const tail = fileTail();
    tail.append(['{"eventType":"task_succeeded",']); // 半行拼接了标记行（整行不可解析）
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => 'succeeded', readTail: tail.readTail, tickMs: 5, idleMs: 60 }, io.io);
    await sleep(30);
    expect(io.frames.some((f) => f.startsWith('event: done'))).toBe(false); // 标记事件未被读到
    await waitUntil(() => io.state.ended === 1, '静默 done');
    expect(parse(io.frames[io.frames.length - 1])).toMatchObject({ event: 'done', data: { taskStatus: 'succeeded' } });
    expect(io.frames.some((f) => f.startsWith('event: error'))).toBe(false);
  });

  it('R1 P1-① readStatus 抛错（如 SQLITE_BUSY）→ 发 event: error 并关闭、无未捕获异常、不逐拍重复抛；另一条并发连接继续推流', async () => {
    let uncaught = 0;
    const onUncaught = (): void => {
      uncaught += 1;
    };
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUncaught);
    try {
      const healthy = makeIo();
      const healthyTail = fileTail();
      healthyTail.append([line(ev('task_started'))]);
      openChatStream({ taskId: 't-2', turnId: 'turn-2', traceFile: 'y.jsonl', readStatus: () => 'running', readTail: healthyTail.readTail, tickMs: 5 }, healthy.io);
      const broken = makeIo();
      const tail = fileTail();
      openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => { throw new Error('SQLITE_BUSY: database is locked'); }, readTail: tail.readTail, tickMs: 5, heartbeatMs: 10 }, broken.io);
      await waitUntil(() => broken.state.ended === 1, '读错后关闭');
      expect(parse(broken.frames[broken.frames.length - 1])).toMatchObject({ event: 'error', data: { code: 'internal_error' } });
      const reads = tail.offsets.length;
      await sleep(40);
      expect(tail.offsets).toHaveLength(reads); // 定时器已清：不再逐拍重复抛
      expect(uncaught).toBe(0);
      healthyTail.append([line(ev('model_call_completed'))]);
      await waitUntil(() => healthy.frames.length >= 3, '并发连接不受影响');
      expect(healthy.state.ended).toBe(0);
      healthy.disconnect();
    } finally {
      process.removeListener('uncaughtException', onUncaught);
      process.removeListener('unhandledRejection', onUncaught);
    }
  });

  it('R1 P3-⑥ 尾读判定被截断（自 0 重放）→ markerSeen 复位：重放内容尚无标记时不误发 done，新标记到达后才发', async () => {
    const io = makeIo();
    const tail = fileTail();
    tail.append([line(ev('task_succeeded'))]); // 截断前：标记已读
    const status: { value: TaskStatus } = { value: 'running' };
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => status.value, readTail: tail.readTail, tickMs: 5, idleMs: 10_000 }, io.io);
    await waitUntil(() => io.frames.length === 2, '截断前的标记帧');

    tail.append([line(ev('task_started'))], true); // 文件被截断：自 0 重放，新内容尚无标记
    status.value = 'succeeded'; // 状态终态 ∧ 标记未读 → 不发 done
    await waitUntil(() => io.frames.length === 3, '重放帧到达');
    await sleep(40);
    expect(io.frames.some((f) => f.startsWith('event: done'))).toBe(false);
    expect(io.state.ended).toBe(0);

    tail.append([line(ev('task_succeeded'))]); // 新标记晚于重放起点
    await waitUntil(() => io.state.ended === 1, '新标记后 done');
    expect(parse(io.frames[io.frames.length - 1]).data.taskStatus).toBe('succeeded');
  });

  it('关闭后（done 已发）定时器全部清除：不再有心跳与尾读', async () => {
    const io = makeIo();
    const tail = fileTail();
    tail.append([line(ev('task_succeeded'))]);
    openChatStream({ taskId: 't-1', turnId: 'turn-1', traceFile: 'x.jsonl', readStatus: () => 'succeeded', readTail: tail.readTail, tickMs: 5, heartbeatMs: 10 }, io.io);
    await waitUntil(() => io.state.ended === 1, 'done 关闭');
    const settled = io.frames.length;
    const reads = tail.offsets.length;
    await sleep(50);
    expect(io.frames).toHaveLength(settled);
    expect(tail.offsets).toHaveLength(reads);
  });

  it('缺省参数：尾读 = 真实文件读取（readTraceTail），时钟 = Date.now', async () => {
    const dir = makeTempDir('default');
    const file = path.join(dir, 't-9.jsonl');
    writeFileSync(file, `${JSON.stringify(ev('task_succeeded'))}\n`);
    const io = makeIo();
    openChatStream({ taskId: 't-9', turnId: 'turn-9', traceFile: file, readStatus: () => 'succeeded', tickMs: 5 }, io.io);
    await waitUntil(() => io.state.ended === 1, '真实尾读 done');
    expect(io.frames[1]).toContain('"taskId":"t-1"'); // 信封原样
    expect(parse(io.frames[2]).data).toEqual({ turnId: 'turn-9', taskId: 't-9', taskStatus: 'succeeded' });
  });
});
