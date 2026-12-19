import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import type { TraceEnvelope } from '../modules/traceRecorder.js';
import { TERMINAL_STATUSES, type TaskStatus } from '../types.js';

// 第八阶段批次 8-1b（设计 V0.3 §4.4.4；TASK-428）：回合 Trace 的 SSE 推流——I/O 注入，可脱 HTTP 单测（HTTP 适配见 api.ts）。
// 重连 = 自第一条起全量重放（不实现 Last-Event-ID，前端按 eventId 去重）；每 300ms 自上次偏移增量尾读 Trace JSONL
// （只接受 \n 结尾完整行；文件不存在 / 被截断按既有口径处理，不用 readEvents 整读）。
// done 条件（N-P3-②）——每 tick 顺序固定「尾读 → 入发送队列 → 查状态」，全部成立才发 done（排队列末尾）并关闭：
//   ① 状态 ∈ {paused, 三终态}；② 已读到最后一条标记事件（task_succeeded / task_failed / task_cancelled / task_paused）
//   且其晚于最后一条 task_resumed（续跑后的全量重放里旧 task_paused 不得误判为再次挂起）；③ 发送队列全部帧 write 完成（含 drain）；
//   ④（8B-1b 返修）已登记的子任务 Trace 全部读到文件末尾且无未写完的行——子文件每拍最多读一个窗口，积压未读完时不得发 done。
// 定时器边界（P3-9）：300ms / 15s / 10min 均为连接级，随连接建立与关闭清理、unref；不写库、不做恢复扫描、不触发调度。

export const CHAT_STREAM_TICK_MS = 300;
export const CHAT_STREAM_HEARTBEAT_MS = 15_000;
export const CHAT_STREAM_IDLE_MS = 600_000;
/** 单帧上限（字节）：超限的信封截断并标 truncated: true */
export const CHAT_FRAME_MAX_BYTES = 64 * 1024;
/** 单拍尾读上限（字节）：超出部分留待下一拍；单行超过上限时只推进该行（整行读出或按单行上限跳过，见 CHAT_STREAM_LINE_MAX_BYTES） */
export const CHAT_STREAM_READ_MAX_BYTES = 256 * 1024;
/** 单行上限（字节，不含行尾 \n）：超过单拍上限的行分块定位首个 \n 后整行读出，但至多到此上限；
 *  超过上限的行整行跳过（内容按块读取即弃、不缓冲、不入发送队列；留痕走日志，不新增事件类型；
 *  若该行含标记事件则本连接不发 done，最终走静默 done——与坏行口径一致） */
export const CHAT_STREAM_LINE_MAX_BYTES = 1024 * 1024;
/** 背压上限（毫秒）：write() 返回 false 后持续超过该时长仍未 drain → 视为慢消费者，丢弃待写帧并强制关闭
 *  （客户端重连 = 自第一条起全量重放）。连接内存因此有界：单拍尾读 ≤ CHAT_STREAM_READ_MAX_BYTES（遇超长行时该拍只含该行，至多 CHAT_STREAM_LINE_MAX_BYTES）、
 *  发送队列 ≤ 单拍行数、背压期间不写心跳 */
export const CHAT_STREAM_BACKPRESSURE_MAX_MS = 30_000;
/** 多 Trace 尾读聚合（8B-1b §12.4）：单连接最多同时尾读的子任务 Trace 数（运行时委托深度上限 1，留余量防异常 Trace 撑大集合） */
export const CHAT_STREAM_CHILD_MAX = 8;
const CHILD_TASK_ID: RegExp = /^[A-Za-z0-9_-]{1,64}$/; // 子任务 ID 只用于拼 Trace 文件名：拒绝路径字符与超长值

/** SSE 响应头（纵深响应头仍由 server.ts 单点先置；本表只含推流专属四项） */
export const CHAT_STREAM_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Accel-Buffering': 'no',
  'X-Content-Type-Options': 'nosniff',
};

const MARKER_EVENTS: ReadonlySet<string> = new Set(['task_succeeded', 'task_failed', 'task_cancelled', 'task_paused']);
const DONE_STATUSES: ReadonlySet<string> = new Set(['paused', ...TERMINAL_STATUSES]);
const PING = ': ping\n\n';
const TRACE_ENVELOPE_KEYS: readonly string[] = [
  'eventId', 'timestamp', 'traceId', 'taskId', 'agentId', 'agentVersionId', 'specContentHash', 'eventType', 'callNo', 'callKind', 'attemptNo',
];

/** 尾读结果：自 offset 起的完整行（不含行尾 \n，空行跳过）与新的字节偏移（最后一条完整行之后）；
 *  replayed = 文件被截断、本次自 0 重读（推流据此复位标记判定） */
export interface TraceTail {
  lines: string[];
  offset: number;
  replayed?: boolean;
}

/** 自 from 起按块（chunkBytes）向前定位首个 \n，返回其后的绝对偏移；至文件末尾仍无 \n → null。块内容读取即弃，不缓冲 */
function locateLineEnd(fd: number, from: number, size: number, chunkBytes: number): number | null {
  const chunk = Buffer.allocUnsafe(chunkBytes);
  for (let pos = from; pos < size; pos += chunkBytes) {
    const n: number = readSync(fd, chunk, 0, Math.min(chunkBytes, size - pos), pos);
    const i = chunk.subarray(0, n).indexOf(0x0a);
    if (i >= 0) return pos + i + 1;
  }
  return null;
}

/**
 * Trace JSONL 增量尾读：只接受 \n 结尾的完整行，偏移按字节计（多字节 UTF-8 只在行边界解码）。
 * 文件不存在 / 不可打开 → null（既有口径：视为尚无事件，下一拍再读）；文件被截断（大小小于已读偏移）→ 自 0 重读（全量重放）。
 * 单拍读取范围：常规 ≤ maxBytes；窗口内无换行（单行超过单拍上限）时只推进该行——分块定位其首个 \n，
 * 行长 ≤ CHAT_STREAM_LINE_MAX_BYTES 则整行读出（本拍仅返回该行，后续行留待下一拍），否则跳过整行。
 */
export function readTraceTail(file: string, offset: number, maxBytes: number = CHAT_STREAM_READ_MAX_BYTES): TraceTail | null {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    const replayed = size < offset; // 被截断：自 0 重读（全量重放）
    const start = replayed ? 0 : offset;
    const lines: string[] = [];
    let next = start;
    const avail = size - start;
    let len = Math.min(avail, maxBytes); // 单拍上限：余下部分留待下一拍
    if (len > 0) {
      let buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, start);
      let cut = buf.lastIndexOf(0x0a); // 最后一个 \n：其后为未写完的行，留待下一拍
      if (cut < 0 && len < avail) {
        // 窗口内没有完整行 = 单行超过单拍上限：分块定位该行首个 \n，只推进该行（不带回后续行，也不读到文件末）
        const lineEnd = locateLineEnd(fd, start + len, size, maxBytes);
        if (lineEnd === null) {
          len = 0; // 行尚未写完：偏移不变，留待下一拍
        } else if (lineEnd - start - 1 > CHAT_STREAM_LINE_MAX_BYTES) {
          console.warn(`[chat-stream] Trace 单行超过 ${CHAT_STREAM_LINE_MAX_BYTES} 字节，已跳过整行（不关流）`);
          return replayed ? { lines, offset: lineEnd, replayed: true } : { lines, offset: lineEnd };
        } else {
          len = lineEnd - start;
          buf = Buffer.alloc(len);
          readSync(fd, buf, 0, len, start);
          cut = len - 1;
        }
      }
      if (cut >= 0) {
        lines.push(...buf.subarray(0, cut + 1).toString('utf8').split('\n').filter((l) => l.length > 0));
        next = start + cut + 1;
      }
    }
    return replayed ? { lines, offset: next, replayed: true } : { lines, offset: next };
  } finally {
    closeSync(fd);
  }
}

/** Trace 行解析：非合法 JSON 对象（解析失败 / null / 数组 / 标量）→ null，调用方按坏行跳过（R1 P2-①：不关流、不新增事件类型） */
function parseTraceLine(line: string): TraceEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed as TraceEnvelope;
}

/** trace 帧编码：信封原样 JSON；超 64 KiB 时信封键原样保留、载荷截断为 payloadPreview 字符串并标 truncated: true */
export function traceFrameOf(envelope: TraceEnvelope): string {
  const data = JSON.stringify(envelope);
  if (Buffer.byteLength(data) <= CHAT_FRAME_MAX_BYTES) return `event: trace\ndata: ${data}\n\n`;
  const head: Record<string, unknown> = {};
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(envelope)) {
    if (TRACE_ENVELOPE_KEYS.includes(key)) head[key] = value;
    else payload[key] = value;
  }
  const prefix = `event: trace\ndata: ${JSON.stringify(head).slice(0, -1)},"truncated":true,"payloadPreview":`;
  // 字符串经 JSON 转义最坏 6 字节/字符（控制字符 \u00XX）：预算按 1/6 取字符数即保证整帧 ≤ 上限
  const room = CHAT_FRAME_MAX_BYTES - Buffer.byteLength(`${prefix}""\n\n`);
  return `${prefix}${JSON.stringify(JSON.stringify(payload).slice(0, Math.floor(room / 6)))}}\n\n`;
}

/** 推流 I/O（生产 = http.ServerResponse 适配，见 api.ts；测试注入） */
export interface ChatStreamIo {
  /** 写一帧；返回 false = 内核缓冲区高水位（背压），暂停至 onDrain */
  write(frame: string): boolean;
  onDrain(fn: () => void): void;
  /** 客户端断开 / 响应关闭 */
  onClose(fn: () => void): void;
  end(): void;
  /** 慢消费者强制关闭：丢弃未写出的缓冲并销毁连接（不经 end 等待写出） */
  abort(): void;
}

export interface ChatStreamDeps {
  taskId: string;
  turnId: string;
  traceFile: string;
  /** 当前任务状态（每拍一次只读查询） */
  readStatus: () => TaskStatus;
  /** 尾读实现（缺省 readTraceTail；测试注入） */
  readTail?: (file: string, offset: number) => TraceTail | null;
  /** 时钟（epoch 毫秒；缺省 Date.now） */
  now?: () => number;
  tickMs?: number;
  heartbeatMs?: number;
  idleMs?: number;
  /** 背压上限（毫秒；缺省 CHAT_STREAM_BACKPRESSURE_MAX_MS） */
  backpressureMs?: number;
  /** 子任务 Trace 文件定位（多 Trace 尾读聚合，8B-1b）：读到根 Trace 的 task_delegated 后按 childTaskId 取文件加入尾读集合；
   *  缺省 = 不聚合（只推根任务帧，与 8-1b 行为一致） */
  childTraceFile?: (childTaskId: string) => string;
}

/** 根 Trace 的 task_delegated 事件 → 可加入尾读集合的子任务 ID；载荷缺失 / 非法 → null（跳过，不关流） */
export function delegatedChildIdOf(envelope: TraceEnvelope): string | null {
  if (envelope.eventType !== 'task_delegated') return null;
  const raw = (envelope as Record<string, unknown>).childTaskId;
  return typeof raw === 'string' && CHILD_TASK_ID.test(raw) ? raw : null;
}

interface ChildTail {
  file: string;
  offset: number;
}

/** Trace 文件当前大小（字节）。与尾读共用 tick 级兜底：读与取大小之间文件消失属竞态，由 pump 外层的 event: error 收尾（不单独吞掉） */
function traceSizeOf(file: string): number {
  return statSync(file).size;
}

/**
 * 打开一条回合推流：首字节即刻写出（: ping），之后按 tick 尾读 → 入发送队列 → 查状态；心跳写注释行；
 * done / error 后关闭。客户端断开只清定时器、注销，任务不受影响。无事件静默 ≥ idleMs → 发 done（当前 taskStatus）并关闭。
 */
export function openChatStream(deps: ChatStreamDeps, io: ChatStreamIo): void {
  const readTail = deps.readTail ?? readTraceTail;
  const now = deps.now ?? Date.now;
  const idleMs = deps.idleMs ?? CHAT_STREAM_IDLE_MS;
  const backpressureMs = deps.backpressureMs ?? CHAT_STREAM_BACKPRESSURE_MAX_MS;
  const pending: string[] = [];
  let offset = 0;
  const children = new Map<string, ChildTail>(); // 子任务尾读集合：按 task_delegated 出现顺序，各自偏移增量读
  let flushing = false; // write() 返回 false：暂停尾读与写入至 drain
  let stuckSince = 0; // 本轮背压起始时刻（每次 write() 返回 false 时重置）
  let doneReady = false; // done 帧已入队，待队列清空后关闭
  let markerSeen = false; // 已读到标记事件且其晚于最后一条 task_resumed
  let lastEventAt = now();
  let tickTimer: NodeJS.Timeout | undefined;
  let beatTimer: NodeJS.Timeout | undefined;

  const clearTimers = (): void => {
    clearInterval(tickTimer);
    clearInterval(beatTimer);
  };
  const close = (): void => {
    clearTimers();
    io.end();
  };
  const flush = (): void => {
    while (pending.length > 0 && !flushing) {
      const frame = pending.shift() as string;
      if (!io.write(frame)) {
        flushing = true;
        stuckSince = now();
      }
    }
  };
  const finish = (status: TaskStatus): void => {
    pending.push(`event: done\ndata: ${JSON.stringify({ turnId: deps.turnId, taskId: deps.taskId, taskStatus: status })}\n\n`);
    doneReady = true;
    flush();
    if (!flushing) close();
  };
  const fail = (code: string, message: string): void => {
    pending.length = 0;
    clearTimers(); // 先清定时器再写：读错 / 内部错误后不再有下一拍（避免逐拍重复抛）
    io.write(`event: error\ndata: ${JSON.stringify({ code, message })}\n\n`);
    io.end();
  };
  const tick = (): void => {
    // tick 主体整体兜底（R1 P1-①）：任何异常（尾读 I/O 错、readStatus 抛错如 SQLITE_BUSY、帧编码失败）都不得逃出
    // setInterval 回调——逃出 = 门户进程 uncaughtException，击穿全部在线连接；一律以 event: error 收尾本连接。
    try {
      pump();
    } catch (err) {
      fail('internal_error', (err as Error).message);
    }
  };
  const pump = (): void => {
    if (flushing) {
      // 背压：暂停尾读至 drain；持续超过背压上限仍未 drain = 慢消费者，强制关闭（不得因提前返回而永不收尾）
      if (now() - stuckSince >= backpressureMs) {
        pending.length = 0;
        clearTimers();
        io.abort();
      }
      return;
    }
    // ① 尾读 → ② 入发送队列（单拍读取量有上限，故发送队列随之有界）
    let childrenAtEnd = children.size === 0; // 全部子任务 Trace 已读到文件末尾且无残行（done 第四条件，见文件头）；根文件打不开的拍不读子任务 → 保持 false
    const tail = readTail(deps.traceFile, offset, CHAT_STREAM_READ_MAX_BYTES);
    if (tail !== null) {
      if (tail.replayed) {
        markerSeen = false; // 自 0 重放：截断前的标记判定作废，按重放内容重新判定（R1 P3-⑥）
        children.clear(); // 重连 = 全量重放：子集合随根重放重建，子 Trace 一并自 0 重读
      }
      offset = tail.offset;
      for (const line of tail.lines) {
        const envelope = parseTraceLine(line);
        if (envelope === null) {
          // 坏行（半行拼接 / 非对象 JSON）：跳过并继续推流，偏移照常前进——重连是自 0 全量重放，断流即永久失效；
          // 留痕走既有日志，不新增事件类型。坏行若吞掉标记事件，则本连接不发 done，最终走静默 done（降级而非失效）。
          console.warn(`[chat-stream] 回合 ${deps.taskId} Trace 坏行已跳过（不关流）：${line.slice(0, 200)}`);
          continue;
        }
        if (envelope.eventType === 'task_resumed') markerSeen = false;
        else if (MARKER_EVENTS.has(envelope.eventType)) markerSeen = true;
        else if (deps.childTraceFile !== undefined) {
          // 多 Trace 尾读聚合（8B-1b）：读到委托声明即把子任务 Trace 加入尾读集合（自 0 读：子的 task_created 早于本事件落盘）。
          // 同一子任务重复声明不重置偏移；集合满后不再加入。子任务帧沿用 trace 帧（信封自带 taskId），不新增帧 / 事件类型。
          const childId = delegatedChildIdOf(envelope);
          if (childId !== null && !children.has(childId) && children.size < CHAT_STREAM_CHILD_MAX) {
            children.set(childId, { file: deps.childTraceFile(childId), offset: 0 });
          }
        }
        pending.push(traceFrameOf(envelope));
        lastEventAt = now();
      }
      childrenAtEnd = true; // 下方逐个核对尾读集合里的每个子任务
      for (const child of children.values()) {
        // 子任务 Trace 各按自身偏移增量读，每拍都读（条件只是根 Trace 文件可打开，与根本拍是否有新行无关）。
        // 单拍读取量有上限：子文件积压超过一个读取窗口时要分多拍读完，故「已入队」不等于「已读完」——
        // 本拍读到空且偏移等于文件大小（末尾没有未写完的行）才算该子任务已读到末尾，全部如此时 childrenAtEnd 才成立。
        // 子任务终态后其 Trace 不再增长，自然静默。坏行与根同口径跳过；子文件不存在 / 被截断 → 下一拍再读 / 自 0 重读。
        const childTail = readTail(child.file, child.offset, CHAT_STREAM_READ_MAX_BYTES);
        if (childTail === null || childTail.lines.length > 0 || traceSizeOf(child.file) !== childTail.offset) childrenAtEnd = false;
        if (childTail === null) continue;
        child.offset = childTail.offset;
        for (const line of childTail.lines) {
          const envelope = parseTraceLine(line);
          if (envelope === null) {
            console.warn(`[chat-stream] 回合 ${deps.taskId} 子任务 Trace 坏行已跳过（不关流）：${line.slice(0, 200)}`);
            continue;
          }
          pending.push(traceFrameOf(envelope));
          lastEventAt = now();
        }
      }
    }
    flush();
    // ③ 查状态：done 四条件（①状态 ②标记事件晚于最后一条 task_resumed ③队列清空且无背压 ④全部子任务 Trace 已读到末尾）
    const status = deps.readStatus();
    if (markerSeen && DONE_STATUSES.has(status) && pending.length === 0 && !flushing && childrenAtEnd) {
      finish(status);
      return;
    }
    // 无事件静默：以当前状态收尾，前端回落轮询。子 Trace 读不到末尾（文件缺失 / 末行始终未写完）而根已收尾时也走这里。
    if (now() - lastEventAt >= idleMs) finish(status);
  };

  io.onDrain(() => {
    flushing = false;
    flush();
    if (doneReady && pending.length === 0 && !flushing) close();
  });
  io.onClose(() => {
    // 客户端断开：清定时器、注销（任务不受影响；不调用 end）
    clearTimers();
  });
  if (!io.write(PING)) {
    flushing = true; // 首字节 ≤1s
    stuckSince = now();
  }
  tickTimer = setInterval(tick, deps.tickMs ?? CHAT_STREAM_TICK_MS);
  tickTimer.unref();
  // 背压期间不写心跳：write() 返回 false 只表示数据已进入缓冲，慢消费者持续不 drain 时心跳会无限累积
  beatTimer = setInterval(() => {
    if (!flushing && !io.write(PING)) {
      flushing = true;
      stuckSince = now();
    }
  }, deps.heartbeatMs ?? CHAT_STREAM_HEARTBEAT_MS);
  beatTimer.unref();
}
