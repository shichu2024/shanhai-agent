import type Database from 'better-sqlite3';
import { uuid } from '../hash.js';
import { ADMISSION_VERDICTS, DEFAULT_K_MAX, admissionSlot, type AdmissionVerdict } from './admission.js';

// 第九阶段批次 9-1a（设计 V0.3 §13.3–§13.4；TASK-459）：experiment_run 一行的状态迁移与两个落库入口。
// 本批不写运行器：开跑（带 K 计数闸门）与收尾（裁决 / 失败）之外的编排（隔离 dataDir、制品哈希冻结、
// 逐任务 agentVersionId 断言）归 9-1b。verdict 六标签只在 judged 时写入，库层 CHECK 兜底。
// 失败的实验是否计入本代 K 由调用方决定——start 的 kUsed 是调用方给出的「开跑前已累计次数」。

export const EXPERIMENT_RUN_STATUSES = ['running', 'judged', 'failed'] as const;

export type ExperimentRunStatus = (typeof EXPERIMENT_RUN_STATUSES)[number];

export type ExperimentRunErrorCode = 'invalid_status' | 'invalid_transition' | 'not_found' | 'k_exhausted' | 'invalid_verdict';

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
  /** 本代累计检验次数上限（实验开始前固定；缺省 DEFAULT_K_MAX） */
  kMax?: number;
  /** 开跑前本代已累计的检验次数；kUsed ≥ kMax 时拒绝开跑 */
  kUsed?: number;
  modelName: string;
  baselineSpecSha256: string;
  proposedSpecSha256: string;
  holdoutSha256: string;
}

export interface ExperimentRunJudgement {
  sB: number;
  nB: number;
  sP: number;
  nP: number;
  lo: number;
  hi: number;
  z: number;
  verdict: AdmissionVerdict;
  durationMs: number;
  modelCalls: number;
}

export interface ExperimentRunFailure {
  failureReason: string;
  durationMs: number;
  modelCalls: number;
}

/** 开跑：过 K 计数闸门后写入一行 running；行内 kUsed 记为含本次的累计次数 */
export function startExperimentRun(db: Database.Database, input: ExperimentRunStart): { runId: string; kUsed: number } {
  const kUsedBefore = input.kUsed ?? 0;
  const slot = admissionSlot({ kUsed: kUsedBefore, kMax: input.kMax });
  if (!slot.ok) throw new ExperimentRunError('本留出集代的检验次数已达上限（kUsed ≥ kMax）', 'k_exhausted');
  const runId = uuid();
  const kUsed = kUsedBefore + 1;
  db.prepare(
    `INSERT INTO experiment_run (runId, status, baselineAgentVersionId, proposedAgentVersionId, holdoutGenerationId,
       kMax, kUsed, modelName, baselineSpecSha256, proposedSpecSha256, holdoutSha256, createdAt)
     VALUES (?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    runId,
    input.baselineAgentVersionId,
    input.proposedAgentVersionId,
    input.holdoutGenerationId,
    input.kMax ?? DEFAULT_K_MAX,
    kUsed,
    input.modelName,
    input.baselineSpecSha256,
    input.proposedSpecSha256,
    input.holdoutSha256,
    new Date().toISOString(),
  );
  return { runId, kUsed };
}

function finish(db: Database.Database, runId: string, status: ExperimentRunStatus, assignment: string, values: unknown[]): void {
  const row = db.prepare('SELECT status FROM experiment_run WHERE runId = ?').get(runId) as { status: string } | undefined;
  if (!row) throw new ExperimentRunError(`实验记录不存在：${runId}`, 'not_found');
  transitionExperimentRun(row.status, status);
  db.prepare(`UPDATE experiment_run SET status = ?, endedAt = ?, ${assignment} WHERE runId = ?`).run(status, new Date().toISOString(), ...values, runId);
}

/** 裁决收尾：running → judged，写入计数、区间、z 与六标签之一 */
export function judgeExperimentRun(db: Database.Database, runId: string, judgement: ExperimentRunJudgement): void {
  if (!(ADMISSION_VERDICTS as readonly string[]).includes(judgement.verdict)) {
    throw new ExperimentRunError(`未知准入裁决标签：${judgement.verdict}`, 'invalid_verdict');
  }
  finish(db, runId, 'judged', 'sB = ?, nB = ?, sP = ?, nP = ?, lo = ?, hi = ?, z = ?, verdict = ?, durationMs = ?, modelCalls = ?', [
    judgement.sB, judgement.nB, judgement.sP, judgement.nP,
    judgement.lo, judgement.hi, judgement.z, judgement.verdict,
    judgement.durationMs, judgement.modelCalls,
  ]);
}

/** 失败收尾：running → failed，不写 verdict */
export function failExperimentRun(db: Database.Database, runId: string, failure: ExperimentRunFailure): void {
  finish(db, runId, 'failed', 'failureReason = ?, durationMs = ?, modelCalls = ?', [failure.failureReason, failure.durationMs, failure.modelCalls]);
}
