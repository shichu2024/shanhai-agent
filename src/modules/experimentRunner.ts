import type Database from 'better-sqlite3';
import path from 'node:path';
import type { BudgetLedger } from './modelGateway.js';
import { BudgetExceededError } from './modelGateway.js';
import { modelCallBudget } from './admission.js';
import { ensureReleasedArmVersion, ExperimentRunnerError, pinArmSpec, runExperimentArm, runtimeDb, validationDepsOf } from './experimentArm.js';
import {
  EXPERIMENT_RUN_KINDS,
  ExperimentRunError,
  failExperimentRun,
  finalizeInterruptedRuns,
  judgeExperimentRun,
  startExperimentRun,
  startRunHeartbeat,
  type ExperimentRunKind,
} from './experimentRun.js';
import { contentHash, sha256HexOfObj } from '../hash.js';
import type { Runtime } from '../runtime.js';
import { checkIndependence, type IndependenceResult } from './independence.js';

export { ExperimentRunnerError, type ExperimentRunnerErrorCode } from './experimentArm.js';

// 第九阶段批次 9-1b（设计 V0.3 §13.4 闸 2；TASK-460）：通用对照实验运行器——准入实验与空对照共用的编排入口。
// 一次 runExperiment = experiment_run 的一行：校验入参 → dryRunSpec 两臂 → 准入脚本 → 冻结制品哈希 → 登记两臂版本 →
// 把同代遗留的 running 行按 interrupted 收尾 → startExperimentRun 占名额 → 逐臂执行（每任务断言版本绑定）→ judgeExperimentRun。
// 开跑（startExperimentRun 成功）之后的任何异常都经 failExperimentRun 收尾后才抛出；开跑之前的异常不落行。
// 预算闸门致某一臂一个任务都没发射：不是异常——实验行照常裁决收尾（judged + inconclusive:budget_exhausted，名额照占），
// 计数记真实值（可为 0），零样本臂的契约率 / 平均调用数与整行区间算不出，记 null。
// 墙钟上限（9-2b，TASK-462）：maxWallClockMs 给出时每次发射新任务前检查，超限即停止发射，未发射任务与预算耗尽同路收尾。
// 宿主约定：rt 是本轮专用的隔离 Runtime（留出集任务只在它的 dataDir 内执行），controlDb 是写 experiment_run 的控制库；
// 隔离 Runtime 的 dataDir 不得落在证据目录之内（留出集任务不得进入证据面）。

const AGENT_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
/** 本进程内执行中的 runId（开跑后登记、收尾后注销）：中断收尾不得误伤它们 */
const LIVE_RUNS = new Set<string>();

export interface ExperimentHost {
  /** 本轮专用的隔离 Runtime（留出集任务在其中执行） */
  rt: Runtime;
  /** 写 experiment_run 的控制库句柄 */
  controlDb: Database.Database;
  /** 证据面所在的 dataDir；隔离 Runtime 的 dataDir 不得等于或位于其下 */
  evidenceDataDir: string;
  /** 运行器心跳周期（测试注入；缺省 = RUN_HEARTBEAT_MS，调用方不传） */
  heartbeatMs?: number;
  /** 时钟（测试注入；缺省 Date.now，调用方不传）：墙钟上限与 durationMs 都按它计时 */
  now?: () => number;
  /** 实验行开跑即回调 runId（调用方据此在失败时也能定位到该行） */
  onStarted?: (runId: string) => void;
}

export interface ExperimentParty {
  agentId: string;
  spec: unknown;
}

export interface ExperimentTask {
  taskId: string;
  input: unknown;
}

export interface ExperimentInput {
  /** 被评 Agent 的 agentId；两臂各用隔离 agentId（<agentId>--baseline / <agentId>--candidate-<hash8>，由运行器指派） */
  agentId: string;
  baseline: { spec: unknown };
  proposed: { spec: unknown };
  /** 提案者 / 评审者；准入实验必填，空对照不传 */
  proposer?: ExperimentParty;
  reviewer?: ExperimentParty;
  /** 留出集（空对照为校准集）；每臂取前 nPerArm 个任务 */
  taskSet: ExperimentTask[];
  holdoutGenerationId: string;
  nPerArm: number;
  model: string;
  concurrency: number;
  /** 本代累计检验次数上限（缺省 DEFAULT_K_MAX；空对照不适用） */
  kMax?: number;
  /** 缺省推断：两臂 Spec 相同且无提案者 / 评审者 → null_control，否则 admission */
  kind?: ExperimentRunKind;
  /** 模型调用预算（两臂合计）；缺省 = nPerArm ×（基线 maxModelCalls + 提案 maxModelCalls） */
  budget?: { maxModelCalls: number };
  /** 墙钟上限（毫秒，自开跑计时；9-2b）：每次发射新任务前检查，超限即停止发射；缺省不限 */
  maxWallClockMs?: number;
  who?: string;
}

export interface ExperimentArmOutcome {
  agentId: string;
  agentVersionId: string;
  specSha256: string;
  taskIds: string[];
}

export interface ExperimentResult {
  runId: string;
  kUsed: number | null;
  status: 'judged';
  verdict: string;
  /** 任一臂零样本（预算闸门致其一个任务都没发射）时为 null */
  lo: number | null;
  hi: number | null;
  z: number;
  sB: number;
  nB: number;
  sP: number;
  nP: number;
  /** 零样本臂算不出，记 null（不填 0 或 NaN） */
  contractB: number | null;
  contractP: number | null;
  meanCallsB: number | null;
  meanCallsP: number | null;
  exhausted: boolean;
  durationMs: number;
  modelCalls: number;
  holdoutSha256: string;
  arms: { baseline: ExperimentArmOutcome; proposed: ExperimentArmOutcome };
}

interface ArmPlan {
  /** 登记视图：模型已钉为本次实验模型、identity.agentId 换成本臂的隔离 agentId */
  armSpec: Record<string, unknown>;
  /** 模型已钉为本次实验模型的制品视图；哈希对象（隔离 agentId 不属于制品） */
  pinned: Record<string, unknown>;
  /** 调用方给的原始 Spec（臂执行入口自行钉模型与隔离 agentId） */
  spec: unknown;
  specSha256: string;
  agentId: string;
  maxModelCalls: number;
}

interface ExperimentPlan {
  kind: ExperimentRunKind;
  baseline: ArmPlan;
  proposed: ArmPlan;
  tasks: ExperimentTask[];
  holdoutSha256: string;
  maxModelCalls: number;
  independence: IndependenceResult | undefined;
}

function invalid(message: string): never {
  throw new ExperimentRunnerError(message, 'invalid_input');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown, name: string): number {
  if (!Number.isInteger(value) || (value as number) < 1) invalid(`${name} 须为正整数，收到 ${String(value)}`);
  return value as number;
}

function assertIsolated(host: ExperimentHost): void {
  const isolated = path.resolve(path.dirname(host.rt.tracesDir));
  const evidence = path.resolve(host.evidenceDataDir);
  const rel = path.relative(evidence, isolated);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    invalid(`隔离 Runtime 的数据目录（${isolated}）落在证据目录（${evidence}）内：留出集任务不得进入证据面`);
  }
}

/** 臂计划：钉模型 → dryRunSpec（与注册同源的校验）→ 冻结制品哈希 */
function planArm(side: 'baseline' | 'proposed', spec: unknown, agentId: string, model: string, rt: Runtime): ArmPlan {
  if (!isRecord(spec)) invalid(`${side} 臂 Spec 须为 JSON 对象`);
  const { pinned, armSpec } = pinArmSpec(spec, agentId, model);
  const dry = rt.registry.dryRunSpec(pinned, validationDepsOf(rt));
  if (!dry.ok) throw new ExperimentRunnerError(`${side} 臂 Spec 未通过注册校验：${JSON.stringify(dry.issues)}`, 'spec_rejected');
  // modelPolicy.maxModelCalls 的取值（整数、≥1）已由注册校验保证
  const cap = (pinned.modelPolicy as { maxModelCalls: number }).maxModelCalls;
  return { spec, armSpec, pinned, specSha256: contentHash(pinned), agentId, maxModelCalls: cap };
}

/** 准入脚本：被评者分别以基线制品与提案制品受检（两次都不违反才算通过）；告警去重 */
function independenceOf(input: ExperimentInput, plan: Pick<ExperimentPlan, 'baseline' | 'proposed'>, rt: Runtime): IndependenceResult {
  const deps = { getTool: (toolId: string) => rt.registry.getTool(toolId) };
  const run = (subject: ArmPlan) =>
    checkIndependence(
      {
        proposer: input.proposer!,
        reviewer: input.reviewer!,
        subject: { agentId: input.agentId, spec: subject.pinned },
      },
      deps,
    );
  const results = [run(plan.baseline), run(plan.proposed)];
  return {
    ok: results.every((r) => r.ok),
    issues: results.flatMap((r) => r.issues),
    warnings: [...new Set(results.flatMap((r) => r.warnings))],
  };
}

/** 同步准备阶段：全部校验通过才返回计划；任何一项不通过都在落库之前抛出 */
function prepareExperiment(host: ExperimentHost, input: ExperimentInput): ExperimentPlan {
  if (!isRecord(input) || !isRecord(input.baseline) || !isRecord(input.proposed)) invalid('baseline / proposed 须为对象');
  if (typeof input.agentId !== 'string' || !AGENT_ID_PATTERN.test(input.agentId)) invalid(`agentId 须匹配 ^[a-z][a-z0-9-]{1,63}$，收到 ${String(input.agentId)}`);
  if (!Array.isArray(input.taskSet) || input.taskSet.length === 0) invalid('taskSet 不得为空');
  const taskIds: string[] = [];
  for (const t of input.taskSet as unknown[]) {
    if (!isRecord(t) || typeof t.taskId !== 'string' || t.taskId === '') invalid('taskSet 的 taskId 须为非空字符串');
    if (taskIds.includes(t.taskId)) invalid(`taskSet 的 taskId 重复：${String(t.taskId)}`);
    taskIds.push(t.taskId);
  }
  const nPerArm = positiveInteger(input.nPerArm, 'nPerArm');
  if (nPerArm > taskIds.length) invalid(`nPerArm（${nPerArm}）不得超过 taskSet 的任务数（${taskIds.length}）`);
  if (typeof input.model !== 'string' || !host.rt.gateway.modelWhitelist.has(input.model)) invalid(`模型 ${String(input.model)} 不在白名单内`);
  positiveInteger(input.concurrency, 'concurrency');
  if (typeof input.holdoutGenerationId !== 'string' || input.holdoutGenerationId === '') invalid('holdoutGenerationId 不得为空');
  if (input.kind !== undefined && !(EXPERIMENT_RUN_KINDS as readonly unknown[]).includes(input.kind)) {
    invalid(`未知实验种类：${String(input.kind)}`);
  }
  if (input.budget !== undefined && (!isRecord(input.budget) || !Number.isInteger(input.budget.maxModelCalls) || (input.budget.maxModelCalls as number) < 0)) {
    invalid('budget.maxModelCalls 须为非负整数');
  }
  if (input.maxWallClockMs !== undefined) positiveInteger(input.maxWallClockMs, 'maxWallClockMs');
  for (const role of ['proposer', 'reviewer'] as const) {
    const party = input[role];
    if (party !== undefined && (!isRecord(party) || typeof party.agentId !== 'string' || party.agentId === '')) {
      invalid(`${role} 须为 { agentId, spec } 且 agentId 非空`);
    }
  }
  assertIsolated(host);

  const { rt } = host;
  const baseline = planArm('baseline', input.baseline.spec, `${input.agentId}--baseline`, input.model, rt);
  const candidateHash = contentHash(pinArmSpec(input.proposed.spec as Record<string, unknown>, `${input.agentId}--candidate`, input.model).pinned);
  const proposed = planArm('proposed', input.proposed.spec, `${input.agentId}--candidate-${candidateHash.slice(0, 8)}`, input.model, rt);

  const hasPanel = input.proposer !== undefined && input.reviewer !== undefined;
  const kind: ExperimentRunKind = input.kind ?? (baseline.specSha256 === proposed.specSha256 && !hasPanel ? 'null_control' : 'admission');
  if (kind === 'admission' && !hasPanel) invalid('准入实验须提供提案者（proposer）与评审者（reviewer）');
  if (kind === 'null_control' && baseline.specSha256 !== proposed.specSha256) invalid('空对照的两臂须为同一 Spec');

  const independence = kind === 'admission' ? independenceOf(input, { baseline, proposed }, rt) : undefined;
  if (independence && !independence.ok) {
    throw new ExperimentRunnerError(`RSI 独立性准入脚本未通过：${JSON.stringify(independence.issues)}`, 'independence');
  }

  const maxModelCalls = input.budget?.maxModelCalls ?? modelCallBudget(nPerArm, baseline.maxModelCalls, proposed.maxModelCalls);
  return {
    kind,
    baseline,
    proposed,
    tasks: input.taskSet.slice(0, nPerArm),
    holdoutSha256: sha256HexOfObj(input.taskSet.slice(0, nPerArm)),
    maxModelCalls,
    independence,
  };
}

function isDbLocked(e: unknown): boolean {
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' && (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED');
}

/** 开跑前（未落行）的错误归一：K 闸门原样抛出；其余库层拒绝归 invalid_input；库锁归 infrastructure */
function beforeStart(e: unknown): ExperimentRunnerError {
  // 开跑前不会产生 ExperimentRunnerError：本阶段只有库层（ExperimentRunError）与库锁两类
  if (e instanceof ExperimentRunError) {
    return new ExperimentRunnerError(e.message, e.code === 'k_exhausted' ? 'k_exhausted' : 'invalid_input', e);
  }
  if (isDbLocked(e)) return new ExperimentRunnerError(`控制库被锁，无法开跑：${(e as Error).message}`, 'infrastructure', e);
  throw e;
}

/** 开跑后的错误：先按 failed 收尾（保留原始错误类别），库锁归 infrastructure，其余归 failed */
async function afterStart(ctl: Database.Database, runId: string, progress: { durationMs: number; modelCalls: number }, e: unknown): Promise<never> {
  const reason = e instanceof Error ? e.message : String(e);
  try {
    failExperimentRun(ctl, runId, { failureReason: reason, durationMs: progress.durationMs, modelCalls: progress.modelCalls });
  } catch (finishError) {
    if (isDbLocked(finishError)) throw new ExperimentRunnerError(`控制库被锁，实验收尾未写入：${(finishError as Error).message}`, 'infrastructure', finishError);
    throw finishError;
  }
  if (e instanceof ExperimentRunnerError) throw e;
  if (isDbLocked(e)) throw new ExperimentRunnerError(`控制库被锁：${reason}`, 'infrastructure', e);
  throw new ExperimentRunnerError(reason, 'failed', e);
}

interface ArmMetrics {
  succeeded: number;
  contractFailures: number;
  modelCalls: number;
}

/** 已发射任务的统计（隔离库只读）：通过数、计入契约率的失败任务数、模型调用数；零发射的臂各项为 0 */
function metricsOf(db: Database.Database, taskIds: string[]): ArmMetrics {
  if (taskIds.length === 0) return { succeeded: 0, contractFailures: 0, modelCalls: 0 };
  const marks = taskIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT t.status AS status, t.modelCallCount AS modelCallCount,
         EXISTS (SELECT 1 FROM failure_record f WHERE f.taskId = t.taskId AND f.countedInContractRate = 1) AS contractFailure
       FROM task_record t WHERE t.taskId IN (${marks}) AND t.status != 'cancelled'`,
    )
    .all(...taskIds) as { status: string; modelCallCount: number; contractFailure: number }[];
  const issued = (db.prepare(`SELECT COALESCE(SUM(modelCallCount), 0) AS c FROM task_record WHERE taskId IN (${marks})`).get(...taskIds) as { c: number }).c;
  return {
    succeeded: rows.filter((r) => r.status === 'succeeded').length,
    contractFailures: rows.filter((r) => r.contractFailure === 1).length,
    modelCalls: issued,
  };
}

/**
 * 跑一次对照实验并收尾。返回已裁决的结果；失败以 ExperimentRunnerError 抛出（code 见 ExperimentRunnerErrorCode）。
 */
export async function runExperiment(host: ExperimentHost, input: ExperimentInput): Promise<ExperimentResult> {
  const plan = prepareExperiment(host, input);
  const { rt, controlDb: ctl } = host;
  const isolatedDb = runtimeDb(rt);
  const now = host.now ?? Date.now;
  const startedAt = now();
  let runId: string | null = null;
  let heartbeat: { stop(): void } | null = null;
  let launched: string[] = [];
  try {
    const who = input.who ?? 'experiment';
    const baselineVersionId = ensureReleasedArmVersion(rt, plan.baseline.armSpec, who);
    const proposedVersionId = ensureReleasedArmVersion(rt, plan.proposed.armSpec, who);
    // 上次运行器进程中断留下的 running 行：名额不退回（本进程仍在执行的不算遗留）
    finalizeInterruptedRuns(ctl, input.holdoutGenerationId, LIVE_RUNS);
    ({ runId } = startExperimentRun(ctl, {
      baselineAgentVersionId: baselineVersionId,
      proposedAgentVersionId: proposedVersionId,
      holdoutGenerationId: input.holdoutGenerationId,
      ...(plan.kind === 'admission' ? { kMax: input.kMax, independence: plan.independence } : {}),
      kind: plan.kind,
      modelName: input.model,
      baselineSpecSha256: plan.baseline.specSha256,
      proposedSpecSha256: plan.proposed.specSha256,
      holdoutSha256: plan.holdoutSha256,
    }));
    LIVE_RUNS.add(runId);
    host.onStarted?.(runId);
    // 运行期心跳：其它进程据此区分「仍在跑」与「遗留」；收尾（裁决 / 失败）后停止
    heartbeat = startRunHeartbeat(ctl, runId, host.heartbeatMs);

    // 两臂共享一份调用额度：每次模型调用前在进程内同步预约，预约不足即不发起（调用级硬闸门）
    const quota = { reserved: 0, denied: false };
    const reserveModelCall = (ledger: BudgetLedger): void => {
      if (quota.reserved >= plan.maxModelCalls) {
        quota.denied = true;
        throw new BudgetExceededError(`实验调用预算（${plan.maxModelCalls}，两臂合计）已用尽：本次调用不发起`, ledger.breakdown(), null);
      }
      quota.reserved += 1;
    };

    const arms = {} as { baseline: ExperimentArmOutcome; proposed: ExperimentArmOutcome };
    const metrics = {} as { baseline: ArmMetrics; proposed: ArmMetrics };
    for (const side of ['baseline', 'proposed'] as const) {
      const arm = plan[side];
      // 发射闸门与调用闸门同源：已预约额度（含已消耗）达到预算，或墙钟已超限，即不再发射任务
      // （墙钟超限留下的未发射任务与预算耗尽同路收尾：不是异常，行按 inconclusive:budget_exhausted 裁决）
      const wallClockExceeded = (): boolean => input.maxWallClockMs !== undefined && now() - startedAt > input.maxWallClockMs;
      const canLaunch = (): boolean => !wallClockExceeded() && quota.reserved < plan.maxModelCalls;
      const result = await runExperimentArm({
        rt, agentId: arm.agentId, spec: arm.spec, model: input.model, tasks: plan.tasks.map((t) => ({ id: t.taskId, input: t.input })), concurrency: input.concurrency,
        who, strategy: 'native', recordErrors: false, canLaunch, reserveModelCall,
        onLaunched: (taskId) => { launched = [...launched, taskId]; },
      });
      // 零发射的归因是结构性的：只有发射闸门让任务停在 taskId = null 且不抛错，才能走到这里（裁决收尾）；
      // 任务创建失败等其它原因由 runExperimentArm 抛出，经下方 catch 按 failed 收尾。
      const taskIds = result.results.flatMap((r) => (r.taskId === null ? [] : [r.taskId]));
      arms[side] = { agentId: arm.agentId, agentVersionId: result.agentVersionId, specSha256: result.specSha256, taskIds };
      metrics[side] = metricsOf(isolatedDb, taskIds);
    }

    const size = (side: 'baseline' | 'proposed'): number => arms[side].taskIds.length;
    // 零样本臂的契约率与平均调用数算不出：记 null，不填 0
    const contract = (side: 'baseline' | 'proposed'): number | null => (size(side) === 0 ? null : 1 - metrics[side].contractFailures / size(side));
    const meanCalls = (side: 'baseline' | 'proposed'): number | null => (size(side) === 0 ? null : metrics[side].modelCalls / size(side));
    // 预算耗尽：有调用被闸门拒绝，或有任务因闸门未能发射
    const exhausted = quota.denied || size('baseline') < plan.tasks.length || size('proposed') < plan.tasks.length;
    const totals = {
      sB: metrics.baseline.succeeded,
      nB: size('baseline'),
      sP: metrics.proposed.succeeded,
      nP: size('proposed'),
      contractB: contract('baseline'),
      contractP: contract('proposed'),
      meanCallsB: meanCalls('baseline'),
      meanCallsP: meanCalls('proposed'),
      exhausted,
      modelCalls: metrics.baseline.modelCalls + metrics.proposed.modelCalls,
    };
    const judged = judgeExperimentRun(ctl, runId, { ...totals, durationMs: now() - startedAt });
    return {
      runId,
      kUsed: (ctl.prepare('SELECT kUsed FROM experiment_run WHERE runId = ?').get(runId) as { kUsed: number | null }).kUsed,
      status: 'judged',
      ...judged,
      ...totals,
      durationMs: now() - startedAt,
      holdoutSha256: plan.holdoutSha256,
      arms,
    };
  } catch (e) {
    if (runId === null) throw beforeStart(e);
    const modelCalls = metricsOf(isolatedDb, launched).modelCalls;
    return afterStart(ctl, runId, { durationMs: now() - startedAt, modelCalls }, e);
  } finally {
    heartbeat?.stop();
    if (runId !== null) LIVE_RUNS.delete(runId);
  }
}
