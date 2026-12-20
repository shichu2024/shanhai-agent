import type Database from 'better-sqlite3';
import { uuid } from '../hash.js';
import { DEFAULT_K_MAX, admissionSlot, decideAdmission, type AdmissionInput, type AdmissionResult } from './admission.js';
import type { IndependenceResult } from './independence.js';

// 第九阶段批次 9-1a（设计 V0.3 §13.3–§13.4；TASK-459）：experiment_run 一行的状态迁移与两个落库入口。
// 本批不写运行器：开跑（带 K 计数闸门）与收尾（裁决 / 失败）之外的编排（隔离 dataDir、制品哈希冻结、
// 逐任务 agentVersionId 断言）归 9-1b。
//   - experiment_run 表是每个留出集代 K 计数的唯一权威来源：开跑时在写事务内按代数出已占用的名额，
//     每次成功开跑占一个名额（失败的实验也占——开跑即看过留出集），库层 UNIQUE(holdoutGenerationId, kUsed) 兜底并发；
//   - judge 不接收区间与标签，而是接收完整准入输入，按该行开跑时记下的 kMax 重算后落库，仅凭落库行可重算裁决；
//   - 收尾是带 status = 'running' 条件的单条 UPDATE，两个终态不能互相覆盖；verdict 六标签只在 judged 时写入，库层 CHECK 兜底。
// 9-1b（TASK-460）增补：
//   - kind 区分准入实验（admission）与空对照（null_control）：K 计数闸门与同代序号唯一约束只约束准入实验，
//     空对照只走校准集、不占名额（kMax / kUsed 记 NULL）；
//   - 独立性准入脚本的结果随开跑写入行内（independenceOk / independenceDetail）；
//   - 开跑前由 finalizeInterruptedRuns 把同代遗留的 running 行按 failed（interrupted）收尾——中断的实验名额不退回；
//     R1：遗留 = 心跳陈旧或没有活性标记的行（ownerPid / ownerHeartbeatAt），运行期心跳见 startRunHeartbeat。

export const EXPERIMENT_RUN_KINDS = ['admission', 'null_control'] as const;

export type ExperimentRunKind = (typeof EXPERIMENT_RUN_KINDS)[number];

export const EXPERIMENT_RUN_STATUSES = ['running', 'judged', 'failed'] as const;

export type ExperimentRunStatus = (typeof EXPERIMENT_RUN_STATUSES)[number];

/** 运行器心跳周期与陈旧阈值（同 8-0 的任务级活性标记） */
export const RUN_HEARTBEAT_MS = 10_000;
export const RUN_STALE_MS = 60_000;

export type ExperimentRunErrorCode =
  | 'invalid_status'
  | 'invalid_transition'
  | 'not_found'
  | 'k_exhausted'
  | 'k_max_mismatch'
  | 'invalid_input';

export class ExperimentRunError extends Error {
  constructor(message: string, readonly code: ExperimentRunErrorCode) {
    super(message);
    this.name = 'ExperimentRunError';
  }
}

const NEXT_STATUSES: Record<ExperimentRunStatus, readonly ExperimentRunStatus[]> = {
  running: ['judged', 'failed'],
  judged: [],
  failed: [],
};

function isStatus(value: string): value is ExperimentRunStatus {
  return (EXPERIMENT_RUN_STATUSES as readonly string[]).includes(value);
}

/** 状态迁移规则（纯函数）：仅 running → judged | running → failed；judged / failed 为终态 */
export function transitionExperimentRun(from: string, to: string): ExperimentRunStatus {
  if (!isStatus(from) || !isStatus(to)) throw new ExperimentRunError(`未知实验状态：${from} → ${to}`, 'invalid_status');
  if (!NEXT_STATUSES[from].includes(to)) throw new ExperimentRunError(`非法状态迁移：${from} → ${to}`, 'invalid_transition');
  return to;
}

export interface ExperimentRunStart {
  baselineAgentVersionId: string;
  proposedAgentVersionId: string;
  holdoutGenerationId: string;
  /**
   * 本代累计检验次数上限（实验开始前固定；缺省 DEFAULT_K_MAX）。
   * 同一代的 kMax 由首次开跑固定，后续开跑传入不同的 kMax 会被拒绝（k_max_mismatch）。
   */
  kMax?: number;
  /** 实验种类，缺省 admission；空对照不占 K（kMax 入参对其无意义） */
  kind?: ExperimentRunKind;
  /** 独立性准入脚本的结果（空对照豁免，不传） */
  independence?: IndependenceResult;
  modelName: string;
  baselineSpecSha256: string;
  proposedSpecSha256: string;
  holdoutSha256: string;
}

/** 裁决收尾的入参：完整准入输入（kMax 取自该行开跑时的记录）+ 耗时与调用数 */
export type ExperimentRunJudgement = Omit<AdmissionInput, 'kMax'> & {
  durationMs: number;
  modelCalls: number;
};

export interface ExperimentRunFailure {
  failureReason: string;
  durationMs: number;
  modelCalls: number;
}

interface GenerationUsage {
  kMax: number | null;
  lastK: number | null;
}

// 空对照行的 kMax / kUsed 为 NULL：MAX(kUsed) 忽略 NULL，计数只看准入实验
const GENERATION_USAGE_SQL =
  "SELECT kMax, MAX(kUsed) AS lastK FROM experiment_run WHERE holdoutGenerationId = ? AND kind = 'admission'";

function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: unknown }).code === 'SQLITE_CONSTRAINT_UNIQUE';
}

/**
 * 开跑：在写事务内按 holdoutGenerationId 数出本代已占用的名额，过 K 计数闸门后写入一行 running（带本进程活性标记）；
 * 行内 kUsed 记为含本次的累计次数。写事务以 IMMEDIATE 开始，两个连接并发开跑时后者等前者提交后再计数。
 */
export function startExperimentRun(db: Database.Database, input: ExperimentRunStart): { runId: string; kUsed: number | null } {
  const kind = input.kind ?? 'admission';
  if (!(EXPERIMENT_RUN_KINDS as readonly string[]).includes(kind)) {
    throw new ExperimentRunError(`未知实验种类：${String(input.kind)}`, 'invalid_input');
  }
  const nullControl = kind === 'null_control';
  const begin = db.transaction((start: ExperimentRunStart) => {
    const usage = db.prepare(GENERATION_USAGE_SQL).get(start.holdoutGenerationId) as GenerationUsage | undefined;
    const seenKMax = usage?.kMax ?? null;
    const lastK = usage?.lastK ?? null;
    if (!nullControl && seenKMax !== null && start.kMax !== undefined && start.kMax !== seenKMax) {
      throw new ExperimentRunError(`本留出集代的 kMax 已由首次开跑固定为 ${seenKMax}，收到 ${start.kMax}`, 'k_max_mismatch');
    }
    const kMax = nullControl ? null : (seenKMax ?? (start.kMax ?? DEFAULT_K_MAX));
    if (!nullControl && !admissionSlot({ kUsed: lastK ?? 0, kMax: kMax as number }).ok) {
      throw new ExperimentRunError(`本留出集代的检验次数已达上限（kUsed ≥ kMax = ${kMax}）`, 'k_exhausted');
    }
    const runId = uuid();
    // 空对照不占名额：kUsed 记 NULL（SQLite 唯一约束视 NULL 互不相等，多次空对照不冲突）
    const kUsed = nullControl ? null : (lastK ?? 0) + 1;
    try {
      db.prepare(
        `INSERT INTO experiment_run (runId, status, kind, baselineAgentVersionId, proposedAgentVersionId, holdoutGenerationId,
           kMax, kUsed, modelName, baselineSpecSha256, proposedSpecSha256, holdoutSha256,
           independenceOk, independenceDetail, createdAt, ownerPid, ownerHeartbeatAt)
         VALUES (?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        runId,
        kind,
        start.baselineAgentVersionId,
        start.proposedAgentVersionId,
        start.holdoutGenerationId,
        kMax,
        kUsed,
        start.modelName,
        start.baselineSpecSha256,
        start.proposedSpecSha256,
        start.holdoutSha256,
        start.independence?.ok === false ? 0 : 1,
        start.independence ? JSON.stringify(start.independence) : null,
        new Date().toISOString(),
        process.pid,
        Date.now(),
      );
    } catch (e) {
      // 计数读到陈旧值时（写锁未生效的写入方），同代序号的唯一约束是最后防线
      if (isUniqueViolation(e)) throw new ExperimentRunError(`本留出集代的检验次数已达上限（kUsed ≥ kMax = ${kMax}）`, 'k_exhausted');
      throw e;
    }
    return { runId, kUsed: kUsed as number | null };
  });
  return begin.immediate(input);
}

/**
 * 中断收尾：把同一留出集代遗留的 running 行（上次运行器进程中断留下）按 failed（interrupted）收尾，返回收尾行数。
 * 中断的实验已看过留出集，名额不退回——本代 K 计数不变。
 * 遗留 = 心跳陈旧（ownerHeartbeatAt 停在 RUN_STALE_MS 之前）或没有活性标记（NULL：标记之前的存量行）；
 * 心跳新鲜的行属于仍在运行的进程，不得收尾。live：调用方进程内仍在执行的 runId，作为辅助豁免
 * （同进程并发开跑时互不误伤；其它进程的运行中实验以心跳为准，即便被误判，其收尾也会因状态已非 running 被拒而不出裁决）。
 */
export function finalizeInterruptedRuns(db: Database.Database, holdoutGenerationId: string, live: ReadonlySet<string>): number {
  const stale = (db
    .prepare(
      `SELECT runId FROM experiment_run
        WHERE holdoutGenerationId = ? AND status = 'running'
          AND (ownerHeartbeatAt IS NULL OR ownerHeartbeatAt <= ?)`,
    )
    .all(holdoutGenerationId, Date.now() - RUN_STALE_MS) as { runId: string }[]).filter(({ runId }) => !live.has(runId));
  for (const { runId } of stale) failExperimentRun(db, runId, { failureReason: 'interrupted', durationMs: 0, modelCalls: 0 });
  return stale.length;
}

/**
 * 运行期心跳：每 intervalMs 把行的 ownerHeartbeatAt 刷到当前时刻（带 status = 'running' 条件，收尾后的行不再刷新）。
 * 写入失败（如控制库被瞬时锁住）只告警、不中断实验——下一拍重试；连接已关闭则停止。定时器 unref，不拖住进程退出。
 */
export function startRunHeartbeat(db: Database.Database, runId: string, intervalMs: number = RUN_HEARTBEAT_MS): { stop(): void } {
  const timer = setInterval(() => {
    try {
      db.prepare("UPDATE experiment_run SET ownerHeartbeatAt = ? WHERE runId = ? AND status = 'running'").run(Date.now(), runId);
    } catch (err) {
      console.warn(`[heartbeat] 实验 ${runId} 心跳写入失败：${(err as Error).message}`);
      if (!db.open) clearInterval(timer);
    }
  }, intervalMs);
  timer.unref();
  return {
    stop: () => {
      clearInterval(timer);
    },
  };
}

function assertNonNegativeFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) throw new ExperimentRunError(`${name} 须为非负有限数，收到 ${value}`, 'invalid_input');
}

/** 条件 UPDATE 未命中时，按行当前状态给出 not_found / invalid_transition */
function rejectFinish(db: Database.Database, runId: string, to: ExperimentRunStatus): never {
  const row = db.prepare('SELECT status FROM experiment_run WHERE runId = ?').get(runId) as { status: string } | undefined;
  if (!row) throw new ExperimentRunError(`实验记录不存在：${runId}`, 'not_found');
  throw new ExperimentRunError(`非法状态迁移：${row.status} → ${to}`, 'invalid_transition');
}

/**
 * 裁决收尾：running → judged。用该行开跑时记下的 kMax 对完整准入输入重算，落库区间、z、verdict 与守卫输入；
 * 返回重算结果。调用方没有机会写入与计数不符的区间或标签。
 * 某臂零样本且 exhausted 时准入函数给出空区间（lo / hi 为 null），零样本臂的守卫输入须为 null，原样落库。
 */
export function judgeExperimentRun(db: Database.Database, runId: string, judgement: ExperimentRunJudgement): AdmissionResult {
  assertNonNegativeFinite(judgement.durationMs, 'durationMs');
  assertNonNegativeFinite(judgement.modelCalls, 'modelCalls');
  // 行不存在或为空对照（kMax 记 NULL）时按缺省 K 计算 z；行不存在时随后的条件 UPDATE 必不命中，由 rejectFinish 报 not_found
  const run = db.prepare('SELECT kMax FROM experiment_run WHERE runId = ?').get(runId) as { kMax: number | null } | undefined;
  const { verdict, lo, hi, z } = decideAdmission({ ...judgement, kMax: run?.kMax ?? undefined });
  const changes = db.prepare(
    `UPDATE experiment_run SET status = 'judged', endedAt = ?,
       sB = ?, nB = ?, sP = ?, nP = ?, lo = ?, hi = ?, z = ?, verdict = ?,
       contractB = ?, contractP = ?, meanCallsB = ?, meanCallsP = ?, maxMeanCalls = ?, exhausted = ?,
       durationMs = ?, modelCalls = ?
     WHERE runId = ? AND status = 'running'`,
  ).run(
    new Date().toISOString(),
    judgement.sB, judgement.nB, judgement.sP, judgement.nP, lo, hi, z, verdict,
    judgement.contractB, judgement.contractP, judgement.meanCallsB, judgement.meanCallsP, judgement.maxMeanCalls ?? null, judgement.exhausted ? 1 : 0,
    judgement.durationMs, judgement.modelCalls,
    runId,
  ).changes;
  if (changes === 0) rejectFinish(db, runId, 'judged');
  return { verdict, lo, hi, z };
}

/** 失败收尾：running → failed，不写 verdict */
export function failExperimentRun(db: Database.Database, runId: string, failure: ExperimentRunFailure): void {
  assertNonNegativeFinite(failure.durationMs, 'durationMs');
  assertNonNegativeFinite(failure.modelCalls, 'modelCalls');
  const changes = db.prepare(
    `UPDATE experiment_run SET status = 'failed', endedAt = ?, failureReason = ?, durationMs = ?, modelCalls = ?
     WHERE runId = ? AND status = 'running'`,
  ).run(new Date().toISOString(), failure.failureReason, failure.durationMs, failure.modelCalls, runId).changes;
  if (changes === 0) rejectFinish(db, runId, 'failed');
}
