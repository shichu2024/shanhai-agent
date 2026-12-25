import { describe, it, expect, vi } from 'vitest';
import { appendFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TraceEnvelope } from '../src/modules/traceRecorder.js';
import type { TraceEventType } from '../src/types.js';
import {
  CHAT_STREAM_CHILD_MAX,
  CHAT_STREAM_READ_MAX_BYTES,
  openChatStream,
  type ChatStreamDeps,
  type ChatStreamIo,
} from '../src/portal/chatStream.js';
import { makeTempDir } from './helpers.js';

// 第八阶段批次 8B-1b（设计 V0.3 §12.4；TASK-454）：多 Trace 尾读聚合。
//   每拍先读根任务 Trace；读到 task_delegated（载荷 childTaskId）即把该子任务的 Trace 文件加入尾读集合，
//   之后每拍各按自身偏移增量读；帧沿用既有 trace 帧（信封自带 taskId，不新增帧 / 事件类型）；
//   done 以根任务的状态与标记事件为准，且须全部子任务 Trace 读到文件末尾；重连 = 根自 0 重放时子集合一并清空并随重放重建。

let seq = 0;
function ev(taskId: string, eventType: TraceEventType, extra: Record<string, unknown> = {}): TraceEnvelope {
  seq += 1;
  return {
    eventId: `e-${seq}`, timestamp: '2026-12-19T00:00:00.000000000Z', traceId: taskId, taskId,
    agentId: taskId === 'root-1' ? 'main' : 'worker', agentVersionId: 'v', specContentHash: 'h', eventType, callNo: 0, callKind: null, attemptNo: 0, ...extra,
  };
}
const line = (e: TraceEnvelope) => `${JSON.stringify(e)}\n`;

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

function makeIo() {
  const frames: string[] = [];
  const state = { ended: 0 };
  const io: ChatStreamIo = {
    write: (frame) => { frames.push(frame); return true; },
    onDrain: () => undefined,
    onClose: () => undefined,
    end: () => { state.ended += 1; },
    abort: () => { state.ended += 1; },
  };
  return { io, frames, state };
}

/** trace 帧 → `${taskId}:${eventType}`；done 帧保持原名 */
const shape = (frames: string[]) => frames
  .filter((f) => !f.startsWith(': ping'))
  .map((f) => {
    const [eventLine, dataLine] = f.split('\n');
    const data = JSON.parse(dataLine.replace(/^data: /, '')) as { taskId?: string; eventType?: string };
    return eventLine.replace(/^event: /, '') === 'trace' ? `${data.taskId}:${data.eventType}` : 'done';
  });

function fixture() {
  const dir = makeTempDir('8b1b');
  const root = path.join(dir, 'root-1.jsonl');
  const fileOf = (childTaskId: string) => path.join(dir, `${childTaskId}.jsonl`);
  const open = (status: ChatStreamDeps['readStatus']) => {
    const made = makeIo();
    openChatStream({ taskId: 'root-1', turnId: 'turn-1', traceFile: root, readStatus: status, childTraceFile: fileOf, tickMs: 5 }, made.io);
    return made;
  };
  return { root, fileOf, open };
}

describe('WP8B-1B 多 Trace 尾读聚合（§12.4）', () => {
  it('常量：子任务尾读集合上限', () => {
    expect(CHAT_STREAM_CHILD_MAX).toBe(8);
  });

  it('无委托的回合：childTraceFile 不被调用、行为与既有推流一致（根帧 + done）', async () => {
    const f = fixture();
    writeFileSync(f.root, line(ev('root-1', 'task_created')) + line(ev('root-1', 'task_succeeded')));
    let asked = 0;
    const made = makeIo();
    openChatStream({
      taskId: 'root-1', turnId: 'turn-1', traceFile: f.root, readStatus: () => 'succeeded', tickMs: 5,
      childTraceFile: () => { asked += 1; return 'never'; },
    }, made.io);
    await waitUntil(() => made.state.ended === 1, 'done');
    expect(asked).toBe(0);
    expect(shape(made.frames)).toEqual(['root-1:task_created', 'root-1:task_succeeded', 'done']);
  });

  it('读到 task_delegated → 子 Trace 自 0 入集合；此后根与子各按自身偏移增量读，帧带各自 taskId（先根后子）', async () => {
    const f = fixture();
    writeFileSync(f.root, line(ev('root-1', 'task_created')));
    writeFileSync(f.fileOf('child-1'), line(ev('child-1', 'task_created')) + line(ev('child-1', 'task_started')));
    const made = f.open(() => 'running');
    const seen = () => shape(made.frames);
    await waitUntil(() => seen().length >= 1, '根首帧');
    expect(seen()).toEqual(['root-1:task_created']); // 尚未声明委托：子 Trace 即使已存在也不读

    appendFileSync(f.root, line(ev('root-1', 'task_delegated', { childTaskId: 'child-1', agentId: 'worker', delegationDepth: 1 })));
    await waitUntil(() => seen().length >= 4, '子 Trace 自 0 全量读出');
    expect(seen()).toEqual(['root-1:task_created', 'root-1:task_delegated', 'child-1:task_created', 'child-1:task_started']);

    appendFileSync(f.fileOf('child-1'), line(ev('child-1', 'task_succeeded')));
    appendFileSync(f.root, line(ev('root-1', 'task_delegation_completed', { childTaskId: 'child-1', status: 'succeeded' })));
    await waitUntil(() => seen().length >= 6, '增量');
    expect(seen().slice(4)).toEqual(['root-1:task_delegation_completed', 'child-1:task_succeeded']); // 子 Trace 不重读、不漏读
    made.io.onClose(() => undefined);
    expect(made.state.ended).toBe(0);
  });

  it('多个子任务：按 task_delegated 出现顺序加入，各自独立偏移', async () => {
    const f = fixture();
    writeFileSync(f.root, line(ev('root-1', 'task_delegated', { childTaskId: 'c-a' })) + line(ev('root-1', 'task_delegated', { childTaskId: 'c-b' })));
    writeFileSync(f.fileOf('c-a'), line(ev('c-a', 'task_created')));
    writeFileSync(f.fileOf('c-b'), line(ev('c-b', 'task_created')));
    const made = f.open(() => 'running');
    const seen = () => shape(made.frames);
    await waitUntil(() => seen().length >= 4, '两个子任务首帧');
    appendFileSync(f.fileOf('c-b'), line(ev('c-b', 'task_succeeded')));
    appendFileSync(f.fileOf('c-a'), line(ev('c-a', 'task_succeeded')));
    await waitUntil(() => seen().length >= 6, '两个子任务增量');
    expect(seen()).toEqual(['root-1:task_delegated', 'root-1:task_delegated', 'c-a:task_created', 'c-b:task_created', 'c-a:task_succeeded', 'c-b:task_succeeded']);
  });

  it('子 Trace 文件尚不存在 → 该拍跳过、不关流；出现后自 0 读出', async () => {
    const f = fixture();
    writeFileSync(f.root, line(ev('root-1', 'task_delegated', { childTaskId: 'late' })));
    const made = f.open(() => 'running');
    const seen = () => shape(made.frames);
    await waitUntil(() => seen().length >= 1, '根帧');
    await sleep(40);
    expect(seen()).toEqual(['root-1:task_delegated']);
    writeFileSync(f.fileOf('late'), line(ev('late', 'task_created')));
    await waitUntil(() => seen().length >= 2, '子 Trace 出现');
    expect(seen().slice(1)).toEqual(['late:task_created']);
    expect(made.state.ended).toBe(0);
  });

  it('task_delegated 载荷不可用（缺 childTaskId / 非字符串 / 含路径字符 / 超长）→ 不入集合，childTraceFile 不被调用', async () => {
    const f = fixture();
    writeFileSync(f.root, [
      line(ev('root-1', 'task_delegated', { note: '无 childTaskId' })),
      line(ev('root-1', 'task_delegated', { childTaskId: 42 })),
      line(ev('root-1', 'task_delegated', { childTaskId: '../escape' })),
      line(ev('root-1', 'task_delegated', { childTaskId: 'a/b' })),
      line(ev('root-1', 'task_delegated', { childTaskId: 'x'.repeat(200) })),
      line(ev('root-1', 'task_delegated', { childTaskId: 'bad\nline' })),
    ].join(''));
    const asked: string[] = [];
    const made = makeIo();
    openChatStream({ taskId: 'root-1', turnId: 'turn-1', traceFile: f.root, readStatus: () => 'running', childTraceFile: (id) => { asked.push(id); return f.fileOf(id); }, tickMs: 5 }, made.io);
    const seen = () => shape(made.frames);
    await waitUntil(() => seen().length >= 6, '六个根帧');
    await sleep(40);
    expect(asked).toEqual([]);
    expect(seen().filter((s) => s !== 'root-1:task_delegated')).toEqual([]);
  });

  it('同一子任务重复声明 / 超过集合上限：已入集合的不重置偏移，超出上限的不加入', async () => {
    const f = fixture();
    writeFileSync(f.root, line(ev('root-1', 'task_delegated', { childTaskId: 'dup' })));
    writeFileSync(f.fileOf('dup'), line(ev('dup', 'task_created')));
    const made = f.open(() => 'running');
    const seen = () => shape(made.frames);
    await waitUntil(() => seen().length >= 2, 'dup 首帧');
    appendFileSync(f.fileOf('dup'), line(ev('dup', 'task_succeeded')));
    appendFileSync(f.root, line(ev('root-1', 'task_delegated', { childTaskId: 'dup' })));
    await waitUntil(() => seen().length >= 4, '重复声明后增量');
    expect(seen().slice(1)).toEqual(['dup:task_created', 'root-1:task_delegated', 'dup:task_succeeded']); // dup 不自 0 重读

    const g = fixture();
    const ids = Array.from({ length: CHAT_STREAM_CHILD_MAX + 2 }, (_, i) => `c-${i}`);
    writeFileSync(g.root, ids.map((id) => line(ev('root-1', 'task_delegated', { childTaskId: id }))).join(''));
    for (const id of ids) writeFileSync(g.fileOf(id), line(ev(id, 'task_created')));
    const other = g.open(() => 'running');
    await waitUntil(() => shape(other.frames).length >= 2 + CHAT_STREAM_CHILD_MAX, '上限个子任务');
    await sleep(40);
    const childFrames = shape(other.frames).filter((s) => !s.startsWith('root-1:'));
    expect(childFrames).toHaveLength(CHAT_STREAM_CHILD_MAX);
    expect(childFrames.every((s, i) => s === `c-${i}:task_created`)).toBe(true);
  });

  it('子 Trace 坏行跳过不关流；子 Trace 文件被截断 → 自 0 重读（不影响根的 done 判定）', async () => {
    const f = fixture();
    writeFileSync(f.root, line(ev('root-1', 'task_delegated', { childTaskId: 'kid' })));
    writeFileSync(f.fileOf('kid'), '{not json\n' + line(ev('kid', 'task_created')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); // 坏行在首拍即被读取：先装探针再开流
    const made = f.open(() => 'running');
    const seen = () => shape(made.frames);
    await waitUntil(() => seen().length >= 2, '坏行后仍读到合法行');
    await sleep(40);
    expect(seen()).toEqual(['root-1:task_delegated', 'kid:task_created']);
    expect(made.state.ended).toBe(0);

    writeFileSync(f.fileOf('kid'), line(ev('kid', 'task_created'))); // 重写后比已读偏移短 → replayed，自 0 重读
    await waitUntil(() => seen().filter((s) => s === 'kid:task_created').length >= 2, '截断后自 0 重读');
    expect(seen().slice(1)).toEqual(['kid:task_created', 'kid:task_created']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    expect(made.state.ended).toBe(0);
  });

  it('done 只看根任务：子任务先结束 → 之后不再有子的帧；根标记事件 ∧ 根终态 → 子帧全部先于 done 发出，done 后无帧', async () => {
    const f = fixture();
    writeFileSync(f.root, line(ev('root-1', 'task_delegated', { childTaskId: 'kid' })));
    writeFileSync(f.fileOf('kid'), line(ev('kid', 'task_succeeded')));
    let status: ChatStreamDeps['readStatus'] = () => 'running';
    const made = f.open(() => status());
    const seen = () => shape(made.frames);
    await waitUntil(() => seen().length >= 2, '子任务结束');
    await sleep(60);
    expect(seen()).toEqual(['root-1:task_delegated', 'kid:task_succeeded']); // 子任务结束后静默，根仍在运行不发 done
    expect(made.state.ended).toBe(0);

    appendFileSync(f.root, line(ev('root-1', 'task_succeeded')));
    await waitUntil(() => seen().length >= 3, '根标记事件帧');
    expect(made.state.ended).toBe(0); // 标记事件已读但根仍 running：不发 done
    status = () => 'succeeded';
    await waitUntil(() => made.state.ended === 1, '根 done');
    const atDone = made.frames.length;
    await sleep(60);
    expect(made.frames.length).toBe(atDone); // done 后无帧
    expect(seen().slice(-1)).toEqual(['done']);
  });

  it('重连 = 根 Trace 自 0 重放时子集合一并清空，随重放重建并自 0 重读子 Trace', async () => {
    const f = fixture();
    writeFileSync(f.root, line(ev('root-1', 'task_delegated', { childTaskId: 'kid', padding: 'x'.repeat(400) }))); // 首版更长
    writeFileSync(f.fileOf('kid'), line(ev('kid', 'task_created')));
    const made = f.open(() => 'running');
    const seen = () => shape(made.frames);
    await waitUntil(() => seen().length >= 2, '首读');
    appendFileSync(f.fileOf('kid'), line(ev('kid', 'task_succeeded')));
    await waitUntil(() => seen().length >= 3, '子增量');

    const replayRoot = line(ev('root-1', 'task_delegated', { childTaskId: 'kid' }));
    writeFileSync(f.root, replayRoot); // 整体重写且长度小于已读偏移 → replayed
    await waitUntil(() => seen().filter((s) => s === 'kid:task_created').length >= 2, '子 Trace 随重放自 0 重读');
    expect(seen().slice(3)).toEqual(['root-1:task_delegated', 'kid:task_created', 'kid:task_succeeded']);
  });

  // ---- 返修（终审裁决 P1-① 及补充项）：子任务 Trace 的读取与 done 判定 ----

  it('根 Trace 无新内容的各拍，子任务 Trace 的新事件仍逐拍推出（子尾读不依赖根尾读有新内容）', async () => {
    const f = fixture();
    writeFileSync(f.root, line(ev('root-1', 'task_delegated', { childTaskId: 'child-1' })));
    writeFileSync(f.fileOf('child-1'), line(ev('child-1', 'task_created')));
    const made = f.open(() => 'running');
    const seen = () => shape(made.frames);
    await waitUntil(() => seen().length >= 2, '首拍');
    await sleep(40);
    expect(seen()).toEqual(['root-1:task_delegated', 'child-1:task_created']); // 根等待子任务期间：根文件不增长

    appendFileSync(f.fileOf('child-1'), line(ev('child-1', 'task_started'))); // 只有子文件增长
    await waitUntil(() => seen().length >= 3, '子任务新事件推出');
    expect(seen().slice(2)).toEqual(['child-1:task_started']);
    expect(made.state.ended).toBe(0);
  });

  it('子 Trace 超过两个单拍读取窗口且根已终态：全部子帧先于 done 发出，done 是最后一帧', async () => {
    const f = fixture();
    writeFileSync(f.root, line(ev('root-1', 'task_delegated', { childTaskId: 'child-1' })) + line(ev('root-1', 'task_succeeded')));
    const total = 30;
    writeFileSync(f.fileOf('child-1'), Array.from({ length: total }, (_, i) => line(ev('child-1', 'tool_call_executed', { callNo: i + 1, callKind: 'tool', toolId: 'docs-read', padding: 'x'.repeat(20_000) }))).join(''));
    expect(statSync(f.fileOf('child-1')).size).toBeGreaterThan(2 * CHAT_STREAM_READ_MAX_BYTES);
    const made = f.open(() => 'succeeded');
    await waitUntil(() => made.state.ended === 1, 'done');
    const got = shape(made.frames);
    expect(got.filter((s) => s.startsWith('child-1:'))).toHaveLength(total); // 反例：单拍上限截断后只剩 12 条
    expect(got.slice(-1)).toEqual(['done']);
    expect(got.indexOf('done')).toBe(got.length - 1);
  });

  it('子 Trace 末尾有未写完的行：根已终态也不发 done；该行写完后子帧先于 done 发出', async () => {
    const f = fixture();
    const whole = line(ev('child-1', 'task_succeeded'));
    writeFileSync(f.root, line(ev('root-1', 'task_delegated', { childTaskId: 'child-1' })) + line(ev('root-1', 'task_succeeded')));
    writeFileSync(f.fileOf('child-1'), line(ev('child-1', 'task_created')) + whole.slice(0, -2)); // 缺末尾 "}\n"
    const made = f.open(() => 'succeeded');
    const seen = () => shape(made.frames);
    await waitUntil(() => seen().length >= 3, '根帧与子首帧');
    await sleep(60);
    expect(made.state.ended).toBe(0); // 残行未读完：不发 done
    expect(seen()).toEqual(['root-1:task_delegated', 'root-1:task_succeeded', 'child-1:task_created']);

    appendFileSync(f.fileOf('child-1'), whole.slice(-2));
    await waitUntil(() => made.state.ended === 1, 'done');
    expect(seen().slice(-2)).toEqual(['child-1:task_succeeded', 'done']);
  });

  it('根已终态而子 Trace 文件始终不存在：不发 done，按无事件静默以当前状态收尾（降级为前端回落轮询）', async () => {
    const f = fixture();
    writeFileSync(f.root, line(ev('root-1', 'task_delegated', { childTaskId: 'ghost' })) + line(ev('root-1', 'task_succeeded')));
    const made = makeIo();
    openChatStream({ taskId: 'root-1', turnId: 'turn-1', traceFile: f.root, readStatus: () => 'succeeded', childTraceFile: f.fileOf, tickMs: 5, idleMs: 80 }, made.io);
    const seen = () => shape(made.frames);
    await waitUntil(() => seen().length >= 2, '根帧');
    await sleep(30);
    expect(made.state.ended).toBe(0); // 根帧刚发出时：子 Trace 未读到末尾，不发 done
    await waitUntil(() => made.state.ended === 1, '静默 done');
    expect(seen().slice(-1)).toEqual(['done']);
    const last = made.frames[made.frames.length - 1];
    expect(JSON.parse(last.split('\n')[1].replace(/^data: /, ''))).toEqual({ turnId: 'turn-1', taskId: 'root-1', taskStatus: 'succeeded' });
  });
});
