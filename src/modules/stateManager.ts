import type Database from 'better-sqlite3';
import { existsSync, readFileSync } from 'node:fs';
import { TraceRecorder, nowNs } from './traceRecorder.js';
import { FailureRecorder } from './recorders.js';

// A3 §6 崩溃恢复 + A6 §6.1 双写一致性与索引恢复程序。
// 次序约束（冻结）：索引对账先于崩溃标记——对账只读 TaskRecord/文件；先对账保证 CrashRecovery 的 Trace 追加在完整索引之上。
// 第八阶段 8-0（设计 V0.3 §4.3.4a）：活性判定先于上述两段——心跳新鲜的 Running 遗留对账与崩溃标记均跳过。
// 终审 R1：显式崩溃恢复（操作者确认进程已不存在）经 recover({ force: true }) 覆写活性判据——
// 自动路径在 owner 进程死后 60s 内不恢复（死区，已裁取舍），由该逃生侧兜底。

export interface RecoveryReport {
  reconciledTasks: string[]; // 触发了索引重建的 taskId
  crashMarkedTasks: string[]; // 迁移为 Failed:Runtime(CrashRecovery) 的 taskId
  staleQueuedTasks: string[]; // v1.1 只读警示：Queued 超宽限窗未被任何进程执行（不改状态，A3 §6）
  stalePausedTasks: string[]; // v1.1 只读警示：Paused 且审批已超时未被惰性判定（提示跑 approval list，A3 §6）
  liveOwnerTasks: string[]; // 8-0：心跳新鲜的 Running 遗留——跳过对账与崩溃标记
}

/** recover 选项（8-0 终审 R1）。force：跳过活性判定，全部 Running 走现行标记路径——
 *  仅用于门户显式崩溃恢复（POST /api/portal/crash-recovery = 操作者确认进程已不存在）；
 *  缺省 false，CLI startup 与门户 boot 的自动路径不变。索引对账段不受本选项影响。 */
export interface RecoverOptions {
  force?: boolean;
  /** 8-1a（设计 V0.3 §4.3.4 步骤 3）：为 false 时 Runtime.startup 跳过 recover 全段，返回空报告——仅 `task run --no-recover`
   *  （回合 / 续跑子进程）使用；缺省 true = 现行为。与 force 正交：force 只来自门户显式崩溃恢复端点（8-0 R1），
   *  recover 只来自该旗标；现行无二者同时为真的调用点，不为其组合设防御分支。 */
  recover?: boolean;
}

/** stale Queued 宽限窗（天级量级配置项，A3 §6；默认 7 天，WP-B 定） */
const STALE_QUEUED_GRACE_MS = 7 * 24 * 3600 * 1000;

// 第八阶段批次 8-0（设计 V0.3 §4.3.4a）：任务级活性标记——执行进程心跳周期与恢复扫描判死阈值。
export const OWNER_HEARTBEAT_MS = 10_000;
/** 判死阈值 = 6 个心跳周期（容忍不超过约 1 分钟的休眠，A-16）；心跳时点距今不足该值视为存活。
 *  owner 进程已退出时，60s 内的启动不恢复（死区，上限 60s）；60s 后的下一次启动恢复，或立即用门户显式崩溃恢复。 */
export const LIVENESS_STALE_MS = 60_000;

/** 活性判据（唯一依据 = 心跳新鲜度；ownerHeartbeatAt 为 epoch 毫秒 INTEGER，SQL 内整数比较）：
 *  ownerHeartbeatAt 非空且距今不足 LIVENESS_STALE_MS。绑定参数 = (now, LIVENESS_STALE_MS)。
 *  ownerHeartbeatAt IS NULL（8-0 之前的存量行 / 非执行进程写入）→ 非存活 → 走现行标记路径。 */
const LIVE_OWNER_WHERE = `status = 'running' AND ownerHeartbeatAt IS NOT NULL AND ? - ownerHeartbeatAt < ?`;

/** 活 owner 跳过日志。ownerPid 仅作辅助证据，不参与判定（pid 复用会让「进程存在」误判为存活）：
 *  可探测 → 措辞肯定；不可探测 → 中性措辞并指出死区内的即时出口，不误导排障。 */
function liveOwnerNotice(taskId: string, pid: number | null): string {
  if (pid === null) return `[recover] Running 遗留 ${taskId} 心跳新鲜（ownerPid=NULL），按心跳判活，跳过对账与崩溃标记`;
  let probe: string;
  let probeable = true;
  try {
    process.kill(pid, 0); // signal 0 仅探测存在性
    probe = `pid=${pid} 可探测`;
  } catch (err) {
    probeable = false;
    probe = `pid=${pid} 不可探测（${String((err as NodeJS.ErrnoException).code)}）`;
  }
  return probeable
    ? `[recover] Running 遗留 ${taskId} 心跳新鲜（存活进程执行中，${probe}），跳过对账与崩溃标记`
    : `[recover] Running 遗留 ${taskId} 心跳新鲜但 ${probe}——自动路径按心跳判活，跳过对账与崩溃标记；` +
      `若该进程已退出，60s 后的下一次启动恢复，或立即用门户显式崩溃恢复`;
}

export class StateManager {
  constructor(
    private readonly db: Database.Database,
    private readonly trace: TraceRecorder,
    private readonly failures: FailureRecorder,
    /** 8-0 测试缝：owner 时钟注入，epoch 毫秒（缺省 = Date.now；生产构造不传） */
    private readonly clock: () => number = Date.now,
  ) {}

  /** 进程重启钩子：⓪ 活性判定（8-0）→ ① 逐 task 索引对账（O(1) 水位比对）→ ② Running 遗留 → Failed:Runtime(CrashRecovery)。幂等。
   * A3 §6（F-1 修订）：崩溃标记扫描范围仅 Running（有执行副作用的中间态）；Queued/Paused 不迁移。
   * v1.1（终审 R-4）：CrashRecovery 终局顺带删该 taskId 的 PauseSnapshot（孤儿快照兜底——任务从未进入 Paused）。
   * 8-0（D-42 修订口径）：任何启动都会把无活性 owner 的 Running 任务终局化；心跳新鲜的存活任务跳过并计入 liveOwnerTasks。
   * opts.force（终审 R1）：跳过 ⓪ 段与 ② 段复核，全部 Running 终局化——仅显式崩溃恢复使用。 */
  recover(opts: RecoverOptions = {}): RecoveryReport {
    const report: RecoveryReport = { reconciledTasks: [], crashMarkedTasks: [], staleQueuedTasks: [], stalePausedTasks: [], liveOwnerTasks: [] };

    // ⓪ 活性判定（8-0；force 时跳过——live 为空集）
    const live = new Set<string>();
    if (!opts.force) {
      const scan = this.db.prepare(`SELECT taskId, ownerPid FROM task_record WHERE ${LIVE_OWNER_WHERE}`);
      for (const t of scan.all(this.clock(), LIVENESS_STALE_MS) as { taskId: string; ownerPid: number | null }[]) {
        live.add(t.taskId);
        report.liveOwnerTasks.push(t.taskId);
        console.warn(liveOwnerNotice(t.taskId, t.ownerPid));
      }
    }

    // ① 对账：以 JSONL 文件为唯一真源，水位 = (行数, 末位 eventId)
    const tasks = this.db
      .prepare(`SELECT taskId, agentId, agentVersionId, specContentHash, traceFile FROM task_record`)
      .all() as { taskId: string; agentId: string; agentVersionId: string; specContentHash: string; traceFile: string }[];

    for (const t of tasks) {
      // 裁决 N-P3-①：活 owner 任务跳过对账——活进程追加 Trace 时存在「文件先于索引」的瞬时不一致，重放会删掉活任务的索引
      if (live.has(t.taskId)) continue;
      const file = this.trace.traceFile(t.taskId);
      let fileCount = 0;
      let lastFileEventId: string | null = null;
      if (existsSync(file)) {
        const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim().length > 0);
        fileCount = lines.length;
        if (fileCount > 0) lastFileEventId = (JSON.parse(lines[fileCount - 1]) as { eventId: string }).eventId;
      }
      const idx = this.db
        .prepare(`SELECT COUNT(*) AS c, (SELECT eventId FROM trace_index WHERE taskId = ? ORDER BY timestamp DESC, rowid DESC LIMIT 1) AS lastId FROM trace_index WHERE taskId = ?`)
        .get(t.taskId, t.taskId) as { c: number; lastId: string | null };
      if (idx.c !== fileCount || idx.lastId !== lastFileEventId) {
        // 不一致 → 删除该 task 全部索引行，从 JSONL 全量重放重建（幂等）
        this.db.prepare('DELETE FROM trace_index WHERE taskId = ?').run(t.taskId);
        if (fileCount > 0) {
          const insert = this.db.prepare(
            'INSERT INTO trace_index (eventId, taskId, agentVersionId, eventType, timestamp) VALUES (?,?,?,?,?)',
          );
          const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim().length > 0);
          for (const line of lines) {
            const ev = JSON.parse(line) as { eventId: string; agentVersionId: string; eventType: string; timestamp: string };
            insert.run(ev.eventId, t.taskId, ev.agentVersionId, ev.eventType, ev.timestamp);
          }
        }
        report.reconciledTasks.push(t.taskId);
      }
    }

    // ② 崩溃标记：仅 Running 遗留 → Failed:Runtime(CrashRecovery)（A3 §6 F-1 修订：Queued 为持久化待执行、
    //    无执行副作用，不迁移——保持可被后续 task run 进程取出执行）；二次重启不再改写（幂等）
    const recheck = this.db.prepare(`SELECT COUNT(*) AS c FROM task_record WHERE taskId = ? AND ${LIVE_OWNER_WHERE}`);
    const leftovers = this.db
      .prepare(`SELECT taskId, agentId, agentVersionId, specContentHash, status FROM task_record WHERE status = 'running'`)
      .all() as { taskId: string; agentId: string; agentVersionId: string; specContentHash: string; status: string }[];
    for (const t of leftovers) {
      // 8-0：⓪ 段判活的行直接跳过，不复核——窗口 = ① 段对账时长（实测 0.5–1.7s / 千任务），
      // 方向安全：期间 owner 若崩溃，本行留到下一次启动（或显式恢复）终局化，不会误杀存活任务。
      if (live.has(t.taskId)) continue;
      // 窗口收口：⓪ 分类距此刻已隔整个 ① 段对账——逐行标记前按当前时钟复核心跳，
      // 期间恢复心跳的 owner 不终局化（残余窗口 = 复核到落库之间的数条语句）。
      // 复核存活的行不回头补做 ① 段豁免（对账已过；只读重建，无状态破坏）。force 时同样跳过复核。
      if (!opts.force && (recheck.get(t.taskId, this.clock(), LIVENESS_STALE_MS) as { c: number }).c === 1) {
        report.liveOwnerTasks.push(t.taskId);
        continue;
      }
      const base = { taskId: t.taskId, agentId: t.agentId, agentVersionId: t.agentVersionId, specContentHash: t.specContentHash };
      const marked = this.trace.recordTaskEvent(base, 'crash_recovery_marked', {
        detectedBy: 'startup_scan', lastKnownStatus: t.status,
      });
      const recordId = this.failures.record({
        taskId: t.taskId, agentId: t.agentId, agentVersionId: t.agentVersionId,
        attemptNo: 0, failureClass: 'Runtime', subClass: 'CrashRecovery',
        message: `重启发现 Running 遗留（lastKnownStatus=${t.status}），不做断点续跑（A3 §6，Queued 不迁移）`,
        expectedVsActual: { expected: '终态或无记录', actual: t.status }, traceRef: marked.eventId,
      });
      this.db
        // §4.7-4（批次四）：终局顺带清 abortRequested 残留——跨进程中止意图不外溢到终态行（无害残留清理 + 断言钉死）
        .prepare(`UPDATE task_record SET status='failed', endedAt=?, terminalFailureClass='Runtime(CrashRecovery)', abortRequested=0 WHERE taskId=?`)
        .run(nowNs(), t.taskId);
      this.trace.recordTaskEvent(base, 'task_failed', {
        failureClass: 'Runtime', subClass: 'CrashRecovery', failureRecordId: recordId,
      });
      // R-4：孤儿 PauseSnapshot 兜底清理——kill 落在 snapshot 写后、Paused 迁移前 → 任务从未进入 Paused；
      // 同窗口内已写入的 pending ApprovalRequest 一并作废（superseded）——否则 approve/deny 永远 task_not_paused、list 永远挂脏行
      this.db.prepare('DELETE FROM pause_snapshot WHERE taskId = ?').run(t.taskId);
      this.db
        .prepare(`UPDATE approval_request SET decision='superseded', decidedAt=? WHERE taskId = ? AND decision='pending'`)
        .run(nowNs(), t.taskId);
      report.crashMarkedTasks.push(t.taskId);
    }

    // v1.1 只读警示（A3 §6）：不改状态、不写 FailureRecord、不写 Trace——可见性交还操作者
    // P3-②（批次二反方遗留）：比较锚点统一用 nowNs()（与 createdAt/timeoutAt 同为 RFC3339 亚秒精度）——
    // toISOString() 固定 3 位毫秒，与 6+ 位小数做字符串比较存在亚秒级漏判（同毫秒内 '.500Z' > '.499999Z' 假不成立）
    report.staleQueuedTasks = (
      this.db
        .prepare(`SELECT taskId FROM task_record WHERE status = 'queued' AND createdAt < ?`)
        .all(new Date(Date.now() - STALE_QUEUED_GRACE_MS - 1).toISOString().replace(/\.\d{3}Z$/, '.999999999Z')) as { taskId: string }[]
    ).map((r) => r.taskId);
    report.stalePausedTasks = (
      this.db
        .prepare(
          `SELECT t.taskId FROM task_record t JOIN approval_request a ON a.taskId = t.taskId
           WHERE t.status = 'paused' AND a.decision = 'pending' AND a.timeoutAt < ?`,
        )
        .all(nowNs()) as { taskId: string }[]
    ).map((r) => r.taskId);
    return report;
  }

  // ---------- 先持久化后继续的 TaskRecord 状态写入（A3 不变式②） ----------
  // expectFrom（可选）：比较并交换（CAS）——UPDATE 带 AND status=expectFrom，changes=0 即竞争失败（先落库者生效，库层强制）。

  transition(taskId: string, status: string, extra: Partial<Record<string, unknown>> = {}, expectFrom?: string): boolean {
    const sets = ['status = ?'];
    const values: unknown[] = [status];
    for (const [k, v] of Object.entries(extra)) {
      sets.push(`${k} = ?`);
      values.push(v);
    }
    let where = 'taskId = ?';
    values.push(taskId);
    if (expectFrom !== undefined) {
      where += ' AND status = ?';
      values.push(expectFrom);
    }
    const result = this.db.prepare(`UPDATE task_record SET ${sets.join(', ')} WHERE ${where}`).run(...values);
    return result.changes === 1;
  }
}
