// 第八阶段批次 8-2（设计 V0.3a §4.4.1 / §4.4.4 / §4.4.5 / §4.1.2；TASK-436；TASK-480 自 chatData.ts 拆出）：回合判定纯函数——
//   终态集、在途 / 僵尸排队 / 失联判定、重连退避、运行中进度行文案、「调度排队回合」按钮触发条件。
// 纪律：ui 树不得 import src/modules（tsconfig.portal-ui rootDir 约束）——状态以本地形状承载。

import { CANCELLABLE_STATUSES, RUNNING_STALE_MS } from './taskFilters.js';
import { CHAT_COPY, type ChatTurn } from './chatData.js';
import { formatTimestamp } from './format.js';

// ---------- 终态集（同口径复刻锚点：src/types.ts TERMINAL_STATUSES；ui 树不越 rootDir，与 taskDetailPage.ts 同款） ----------

export const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['succeeded', 'failed', 'cancelled']);

/** 在途回合（historyBlock 受理时刻快照口径）：= 可取消集 {queued, running, paused}（taskFilters 单声明源） */
export function isInFlight(status: string): boolean {
  return (CANCELLABLE_STATUSES as readonly string[]).includes(status);
}

/** 僵尸排队阈值：queued 超过 10 分钟且无子进程（与 RUNNING_STALE_MS 同值同口径） */
export const QUEUED_STALE_MS = RUNNING_STALE_MS;
// ---------- 回合判定 ----------

/** 僵尸排队（§4.4.5）：queued 超过 10 分钟（无子进程由服务面保证——UI 以槽位 / 时间近似，提示 + 可取消） */
export function isZombieQueued(turn: Pick<ChatTurn, 'taskStatus' | 'createdAt'>, now: number): boolean {
  if (turn.taskStatus !== 'queued') return false;
  const t = Date.parse(turn.createdAt);
  return !Number.isNaN(t) && now - t > QUEUED_STALE_MS;
}

/**
 * 失联横幅（§4.4.5 判定 = 子进程已 exit ∧ 任务仍 running ∧ Trace 超过 RUNNING_STALE_MS）的 UI 侧接入：
 * 回合投影不暴露子进程句柄，以「槽位空闲（bootstrap.busy === false）」近似「子进程已退出」——门户 spawn 的回合运行期间恒占槽位；
 * Trace 新鲜度以流内最近事件时刻近似，无事件时回落回合落库时刻。
 */
export function isDisconnectedTurn(status: string, slotBusy: boolean, lastTraceAt: string | null, createdAt: string, now: number): boolean {
  if (status !== 'running' || slotBusy) return false;
  const t = Date.parse(lastTraceAt ?? createdAt);
  return !Number.isNaN(t) && now - t > RUNNING_STALE_MS;
}

/** 断流重连退避：1s · 2s · 4s · 8s · 15s 封顶 */
/** 已运行时长文案：秒 → 分秒 → 小时分 → 天小时；负数与非法值按 0 */
export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  if (total < 60) return `${total} 秒`;
  if (total < 3600) return `${Math.floor(total / 60)} 分 ${String(total % 60).padStart(2, '0')} 秒`;
  if (total < 86_400) return `${Math.floor(total / 3600)} 小时 ${String(Math.floor((total % 3600) / 60)).padStart(2, '0')} 分`;
  return `${Math.floor(total / 86_400)} 天 ${String(Math.floor((total % 86_400) / 3600)).padStart(2, '0')} 小时`;
}

/** 运行中回合的进度行文案（8E / 8B-0 §5.3）：已运行时长（自 startedAt，缺失时回落回合创建时刻）+ 最近事件时间（lastTraceAt，
 *  尚无事件时回落回合创建时刻并明示）。非 running 回合返回 null（排队 / 挂起 / 终态不显示）。 */
export function runningProgressText(turn: Pick<ChatTurn, 'taskStatus' | 'startedAt' | 'createdAt'>, lastTraceAt: string | null, now: number): string | null {
  if (turn.taskStatus !== 'running') return null;
  const started = Date.parse(turn.startedAt ?? '');
  const start = Number.isNaN(started) ? Date.parse(turn.createdAt) : started;
  if (Number.isNaN(start)) return null;
  const elapsed = `${CHAT_COPY.turnElapsed.replace('{elapsed}', formatElapsed(now - start))}`;
  if (lastTraceAt !== null) return `${elapsed} · ${CHAT_COPY.turnLastEvent.replace('{time}', formatTimestamp(lastTraceAt))}`;
  return `${elapsed} · ${CHAT_COPY.turnLastEventFallback.replace('{time}', formatTimestamp(turn.createdAt))}`;
}

export function reconnectDelayMs(attempt: number): number {
  return Math.min(15_000, 1000 * 2 ** Math.min(Math.max(attempt, 0), 4));
}

/**
 * 「调度排队回合」按钮触发条件（N-P2-③ 手动兜底；§4.1.2）：
 *   存在排队回合 ∧ 槽位显示占用 ∧ 被占用回合已非运行中。
 * 执行官择一（跨会话占用）：bootstrap 不暴露被占用回合，故「被占用回合已非运行中」取
 *   **本会话无运行中回合**（占用者在别的会话、或本会话占用者已停）——两种情形下按钮均可安全点击：
 *   schedule 为幂等写路径且尊重槽位（dispatch 在槽位占用时不 spawn），不会重复拉起。
 *   本会话有运行中回合 → 占用者即它、运行正常 → 不渲染。
 * 排队回合 = taskStatus 为 queued，或投影 queued=true 的回合（经旧接口 / 他页排队续跑的回合任务行保持 paused，TASK-448 O-1）。
 */
export function scheduleButtonVisible(slotBusy: boolean, turns: ReadonlyArray<Pick<ChatTurn, 'taskStatus' | 'queued'>>): boolean {
  if (!slotBusy) return false;
  const hasQueued = turns.some((t) => t.taskStatus === 'queued' || t.queued);
  const hasRunning = turns.some((t) => t.taskStatus === 'running');
  return hasQueued && !hasRunning;
}
