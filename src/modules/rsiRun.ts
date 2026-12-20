import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Runtime } from '../runtime.js';
import type { ExperimentInput, ExperimentResult, ExperimentHost } from './experimentRunner.js';
import { runExperiment } from './experimentRunner.js';
import type { ExperimentRunKind } from './experimentRun.js';
import { readCalibration, readHoldout, latestHoldout } from './holdout.js';
import { getProposal } from './proposal.js';
import {
  buildEvidencePackFor,
  baseSpecOf,
  dbOf,
  mergedSpecOf,
  propose,
  recordExperimentResult,
  reviewProposal,
  RsiError,
  targetVersion,
  validateProposal,
} from './rsi.js';
import { writeEvidencePack } from './evidencePack.js';

// 第九阶段批次 9-2b（设计 V0.3 §13.5；TASK-462）：rsi run 三个入口——准入实验 / 空对照 / 编排别名。
// 三者共用一次执行：开隔离 Runtime → runExperiment（前置拒绝在落实验行之前抛出）→ 写报告。
// 隔离 Runtime 与控制 Runtime 须出自同一份配置（同一模型白名单、同一工具面）：留出集任务只在隔离库里执行，
// 隔离库的数据目录不得落在证据目录之内（运行器断言）。

export const DEFAULT_ADMISSION_N = 400;
export const DEFAULT_NULL_CONTROL_N = 60;
export const RSI_REPORT_DIR = 'experiments/reports';
/** 空对照的实验行所记的「代」：校准集不是留出集代，仅用于把空对照的行与准入实验的 K 计数分开 */
const CALIBRATION_GENERATION_ID = 'calibration';
/** 两臂各自的并发任务数（固定值；操作者不调） */
const CONCURRENCY = 4;

export interface IsolatedRuntime {
  rt: Runtime;
  close(): void;
}

export interface RunContext {
  by: string;
  repoRoot: string;
  /** 每次执行开一个本轮专用的隔离 Runtime（用完即关） */
  openIsolated: () => IsolatedRuntime;
  budget?: { maxModelCalls: number };
  maxWallClockMs?: number;
  now?: () => number;
}

export interface RsiRunOutcome {
  runId: string;
  reportPath: string;
  status: 'judged' | 'failed';
  verdict: string | null;
  failureReason: string | null;
  /** 已裁决后的收尾失败（提案行回写或报告落盘）；实验行与裁决不受影响，无收尾失败时为 null */
  afterJudgeFailure: string | null;
  /** 已裁决时的完整结果（含实验行种类）；失败时为 null */
  result: (ExperimentResult & { kind: ExperimentRunKind }) | null;
}

export interface ProposalRunInput extends RunContext {
  proposalId: string;
  /** 每臂任务数；缺省 = min(400, 代大小)。显式给出且超过代大小 → invalid_input（不落实验行） */
  n?: number;
  /** 留出集代；缺省 = 最新已封存的正式代 */
  holdoutGenerationId?: string;
}

export interface NullControlInput extends RunContext {
  agentId: string;
  /** 每臂任务数；缺省 = min(60, 校准集大小) */
  n?: number;
  /** 被评版本；缺省 = 当前指针版本 */
  version?: string;
}

export type RsiChainStep = 'evidence' | 'propose' | 'validate' | 'review' | 'experiment';

export interface RsiChainInput extends RunContext {
  /** 提案 Agent */
  agentId: string;
  /** 被评 Agent */
  target: string;
  reviewer: string;
  from: string;
  to: string;
  holdoutGenerationId?: string;
  n?: number;
}

export interface RsiChainResult {
  /** 停在哪一步（走完时为 experiment） */
  step: RsiChainStep;
  stopped: boolean;
  /** 停下的原因；走完时为 null */
  reason: string | null;
  evidencePath: string | null;
  proposalId: string | null;
  run: RsiRunOutcome | null;
}

/** 带原因码的错误按「码：消息」给出，操作者据此区分前置拒绝的类别 */
function reasonOf(e: unknown): string {
  const code = (e as { code?: unknown }).code;
  const message = (e as Error).message;
  return typeof code === 'string' ? `${code}：${message}` : message;
}

async function attempt<T>(fn: () => Promise<T> | T): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, reason: reasonOf(e) };
  }
}

function limitsOf(ctx: RunContext): Pick<ExperimentInput, 'budget' | 'maxWallClockMs'> {
  return {
    ...(ctx.budget === undefined ? {} : { budget: ctx.budget }),
    ...(ctx.maxWallClockMs === undefined ? {} : { maxWallClockMs: ctx.maxWallClockMs }),
  };
}

function kindOf(controlDb: ReturnType<typeof dbOf>, runId: string): ExperimentRunKind {
  return (controlDb.prepare('SELECT kind FROM experiment_run WHERE runId = ?').get(runId) as { kind: ExperimentRunKind }).kind;
}

function reportOf(repoRoot: string, outcome: Omit<RsiRunOutcome, 'reportPath' | 'afterJudgeFailure'>, heading: string[], kind: string): string {
  const dir = path.join(repoRoot, RSI_REPORT_DIR);
  mkdirSync(dir, { recursive: true });
  const reportPath = path.join(dir, `rsi-${outcome.runId}.md`);
  const lines = [
    '# RSI 对照实验报告',
    ...heading.map((h) => `- ${h}`),
    `- 实验行：${outcome.runId}（${outcome.status}，种类 ${kind}）`,
    ...(outcome.status === 'judged' && outcome.result !== null
      ? [
          `- 两臂样本：基线 ${outcome.result.nB}（通过 ${outcome.result.sB}，契约率 ${outcome.result.contractB}），提案 ${outcome.result.nP}（通过 ${outcome.result.sP}，契约率 ${outcome.result.contractP}）`,
          `- 差值 ${outcome.result.sP - outcome.result.sB}；95% 区间 [${outcome.result.lo}, ${outcome.result.hi}]；模型调用 ${outcome.result.modelCalls}；耗时 ${outcome.result.durationMs} ms${outcome.result.exhausted ? '；预算或墙钟耗尽，有任务未发射' : ''}`,
          `- 裁决 ${outcome.verdict}`,
          `- 留出集哈希 ${outcome.result.holdoutSha256}`,
          `- 制品哈希：基线臂 ${outcome.result.arms.baseline.specSha256}，提案臂 ${outcome.result.arms.proposed.specSha256}`,
          `- 守卫指标：基线臂契约率 ${outcome.result.contractB}，提案臂契约率 ${outcome.result.contractP}；基线臂平均模型调用 ${outcome.result.meanCallsB}，提案臂平均模型调用 ${outcome.result.meanCallsP}；是否耗尽 ${outcome.result.exhausted}`,
          `- 名额序号 ${outcome.result.kUsed ?? '不占（空对照）'}`,
        ]
      : [`- 失败原因：${String(outcome.failureReason)}`]),
    '',
  ];
  writeFileSync(reportPath, lines.join('\n'), 'utf8');
  return reportPath;
}

/**
 * 一次执行：前置拒绝原样抛出（未落实验行）；开跑后的失败按 failed 收尾并同样写报告。
 * 已裁决之后的两步收尾（提案行回写、报告落盘）各自单独兜住：失败只记入 afterJudgeFailure，
 * 返回的 status 与 verdict 保持已裁决的事实。
 */
async function execute(
  rt: Runtime,
  ctx: RunContext,
  input: Omit<ExperimentInput, 'model' | 'concurrency'>,
  heading: string[],
  onJudged: (runId: string) => void,
): Promise<RsiRunOutcome> {
  const iso = ctx.openIsolated();
  let runId: string | null = null;
  const controlDb = dbOf(rt);
  try {
    // 模型取隔离 Runtime 白名单的首个：两臂与提案者 / 评审者制品哈希都按它钉
    const model = [...iso.rt.gateway.modelWhitelist][0] as string;
    const host: ExperimentHost = { rt: iso.rt, controlDb, evidenceDataDir: path.dirname(rt.tracesDir), now: ctx.now, onStarted: (id) => { runId = id; } };
    const result = await runExperiment(host, { ...input, ...limitsOf(ctx), model, concurrency: CONCURRENCY, who: ctx.by });
    const kind = kindOf(controlDb, result.runId);
    const outcome = { runId: result.runId, status: 'judged' as const, verdict: result.verdict, failureReason: null };
    // 已裁决后的两步收尾互不阻断：哪一步失败就记下哪一步的原因
    const afterJudgeFailures: string[] = [];
    try {
      onJudged(result.runId);
    } catch (e) {
      afterJudgeFailures.push(`提案回写失败：${reasonOf(e)}`);
    }
    // 报告落盘失败时 reportPath 仍指向约定位置，操作者据此定位
    let reportPath = path.join(ctx.repoRoot, RSI_REPORT_DIR, `rsi-${result.runId}.md`);
    const judged = { ...outcome, result: { ...result, kind } };
    try {
      reportPath = reportOf(ctx.repoRoot, judged, heading, kind);
    } catch (e) {
      afterJudgeFailures.push(`报告落盘失败：${(e as Error).message}`);
    }
    const afterJudgeFailure = afterJudgeFailures.length === 0 ? null : afterJudgeFailures.join('；');
    return { ...judged, afterJudgeFailure, reportPath };
  } catch (e) {
    // 开跑前被拒：没有实验行，也就没有报告——把原因码原样交给调用方
    if (runId === null) throw e;
    // 开跑后失败：运行器已把行按 failed 收尾并以 ExperimentRunnerError 抛出（消息即行内的失败原因）
    const failedRunId = runId;
    const outcome = { runId: failedRunId, status: 'failed' as const, verdict: null, failureReason: (e as Error).message, afterJudgeFailure: null, result: null };
    return { ...outcome, reportPath: reportOf(ctx.repoRoot, outcome, heading, kindOf(controlDb, failedRunId)) };
  } finally {
    iso.close();
  }
}

/** 准入实验：只有 approved 的提案可开跑；已裁决 → 结论回写提案行（experimented），失败 → 提案仍是 approved */
export async function runProposalExperiment(rt: Runtime, input: ProposalRunInput): Promise<RsiRunOutcome> {
  const row = getProposal(dbOf(rt), input.proposalId);
  if (row.status !== 'approved') {
    throw new RsiError('invalid_transition', `提案 ${input.proposalId} 状态为 ${row.status}，只有 approved 可开跑`);
  }
  const generationId = input.holdoutGenerationId ?? latestHoldout(input.repoRoot);
  if (generationId === null) throw new RsiError('not_found', '没有已封存的正式留出集：先 rsi holdout seal，或用 --holdout 指定代');
  const tasks = readHoldout(input.repoRoot, generationId).tasks;
  // 基线臂 = 提案行登记的目标版本快照；提案臂 = 与 --from-proposal 同一个合并函数（制品哈希因此同源）
  const baseSpec = baseSpecOf(rt, row.targetAgentId, row.targetVersionId);
  const party = (agentId: string) => ({ agentId, spec: baseSpecOf(rt, agentId, targetVersion(rt, agentId).versionId) });
  return execute(
    rt,
    input,
    {
      agentId: row.targetAgentId,
      baseline: { spec: baseSpec },
      proposed: { spec: mergedSpecOf(row, baseSpec) },
      proposer: party(row.proposerAgentId),
      reviewer: party(row.reviewerAgentId),
      taskSet: tasks,
      holdoutGenerationId: generationId,
      nPerArm: input.n ?? Math.min(DEFAULT_ADMISSION_N, tasks.length),
      kind: 'admission',
    },
    [`提案 ${input.proposalId}（被评 ${row.targetAgentId}@${row.targetVersionId}）`, `留出集 ${generationId}`, `实验种类 admission`],
    (runId) => { recordExperimentResult(rt, { proposalId: input.proposalId, runId, by: input.by }); },
  );
}

/** 空对照：校准集、两臂同一 Spec、不占 K 名额、不回写任何提案 */
export async function runNullControl(rt: Runtime, input: NullControlInput): Promise<RsiRunOutcome> {
  const spec = baseSpecOf(rt, input.agentId, targetVersion(rt, input.agentId, input.version).versionId);
  const { tasks, warnings } = readCalibration(input.repoRoot);
  return execute(
    rt,
    input,
    {
      agentId: input.agentId,
      baseline: { spec },
      proposed: { spec },
      taskSet: tasks,
      holdoutGenerationId: CALIBRATION_GENERATION_ID,
      nPerArm: input.n ?? Math.min(DEFAULT_NULL_CONTROL_N, tasks.length),
      kind: 'null_control',
    },
    [`空对照（被评 ${input.agentId}）`, `校准集 ${tasks.length} 题${warnings.length === 0 ? '' : `；${warnings.join('；')}`}`, `实验种类 null_control`],
    () => {},
  );
}

/** 一条编排链的各步产出：证据包路径与已登记的提案号（提案尚未登记时为 null） */
interface ChainProgress {
  evidencePath: string | null;
  proposalId: string | null;
}

/**
 * 编排别名：证据 → 提案 → 闸 1 → 评审 → 准入实验，前台依次执行；哪一步不前进就停在哪一步并带回原因。
 * 本函数不吞失败：每一步的异常都转成该步的 stopped 结果，实验步的失败报告照常落盘。
 */
export async function runRsiChain(rt: Runtime, input: RsiChainInput): Promise<RsiChainResult> {
  const stop = (step: RsiChainStep, reason: string, progress: ChainProgress): RsiChainResult => ({
    step,
    stopped: true,
    reason,
    evidencePath: progress.evidencePath,
    proposalId: progress.proposalId,
    run: null,
  });
  const evidence = await attempt(() =>
    writeEvidencePack(
      buildEvidencePackFor(rt, { agentId: input.target, window: { from: input.from, to: input.to }, repoRoot: input.repoRoot, holdoutGenerationId: input.holdoutGenerationId }),
      input.repoRoot,
    ),
  );
  if (!evidence.ok) return stop('evidence', evidence.reason, { evidencePath: null, proposalId: null });
  const evidencePath = evidence.value;
  const drafted = await attempt(() => propose(rt, { agent: input.agentId, target: input.target, reviewer: input.reviewer, evidence: evidencePath, by: input.by }));
  if (!drafted.ok) return stop('propose', drafted.reason, { evidencePath, proposalId: null });
  const { proposalId } = drafted.value;
  const progress = { evidencePath, proposalId };
  if (drafted.value.status !== 'drafted') {
    // 未生成也带回提案号：操作者用 rsi show 能读到该提案与未通过原因
    return stop('propose', `提案未生成：${String(getProposal(dbOf(rt), proposalId).invalidReason)}`, progress);
  }
  const gate = await attempt(() => validateProposal(rt, { proposalId, by: input.by }));
  if (!gate.ok) return stop('validate', gate.reason, progress);
  if (!gate.value.ok) return stop('validate', `提案未通过闸 1：${gate.value.issues.join('；')}`, progress);
  const reviewed = await attempt(() => reviewProposal(rt, { proposalId, by: input.by }));
  if (!reviewed.ok) return stop('review', reviewed.reason, progress);
  if (reviewed.value.status !== 'approved') {
    const findings = JSON.parse(String(reviewed.value.reviewFindings)) as { note: string }[];
    return stop('review', `评审驳回：${findings.map((f) => f.note).join('；')}`, progress);
  }
  const run = await attempt(() => runProposalExperiment(rt, { ...input, proposalId }));
  if (!run.ok) return stop('experiment', run.reason, progress);
  // 实验行 failed 或已裁决但收尾失败（回写 / 报告）：报告照常带回，编排停在这一步
  const stopped = run.value.status === 'failed'
    ? `实验 ${run.value.runId} 失败：${String(run.value.failureReason)}`
    : run.value.afterJudgeFailure;
  if (stopped !== null) return { ...stop('experiment', stopped, progress), run: run.value };
  return { step: 'experiment', stopped: false, reason: null, ...progress, run: run.value };
}

// ---------- 已裁决实验回写失败的单独重试（9-3，§13.5；TASK-463） ----------

export interface WritebackRetryInput {
  proposalId: string;
  runId: string;
  by: string;
}

export interface WritebackRetryOutcome {
  /** 回写已落库（本次写入或此前已写入） */
  ok: boolean;
  proposalId: string;
  runId: string;
  proposalStatus: string;
  /** 回写仍失败时的原因（与 RsiRunOutcome.afterJudgeFailure 同口径）；成功为 null */
  afterJudgeFailure: string | null;
  /** 提案行此前已由同一实验回写——本次未重复迁移 */
  alreadyWritten: boolean;
}

/** 只重试提案行回写：不重跑实验、不占新名额；前置拒绝（提案不存在 / 实验未绑定 / 状态不符）原样抛出 */
export function retryWriteback(rt: Runtime, input: WritebackRetryInput): WritebackRetryOutcome {
  const row = getProposal(dbOf(rt), input.proposalId);
  const done = (alreadyWritten: boolean): WritebackRetryOutcome => ({
    ok: true, proposalId: input.proposalId, runId: input.runId, proposalStatus: row.status, afterJudgeFailure: null, alreadyWritten,
  });
  if (row.status === 'experimented' && row.experimentRunId === input.runId) return done(true);
  try {
    const written = recordExperimentResult(rt, input);
    return { ...done(false), proposalStatus: written.status };
  } catch (e) {
    if (e instanceof RsiError) throw e; // 前置拒绝：不是回写故障
    return {
      ok: false, proposalId: input.proposalId, runId: input.runId,
      proposalStatus: getProposal(dbOf(rt), input.proposalId).status,
      afterJudgeFailure: `提案回写失败：${reasonOf(e)}`, alreadyWritten: false,
    };
  }
}
