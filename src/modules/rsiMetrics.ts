// 第九阶段批次 9-4（设计 V0.3 §13.8；TASK-464）：RSI 指标面板——只读聚合，全部来自既有表与审计事件。
//   - 提案：按状态计数；通过率 = submitted / drafted，与有效提案数（非 invalid）、refuted 率（refuted / 有效提案数）并列；
//   - 实验：与提案行 experimentRunId 对得上的已裁决准入实验，列出 uplift（p_P − p_B）、Newcombe 区间与裁决标签；
//   - 回滚率 = version_rollback / version_promoted 审计事件计数；
//   - 每轮证据量：每条有提案文档的提案一行（失败组数 = 证据包 failureClassHistogram 的组数，样本 N = denominator）；
//   - 闸 1 拒绝率 = 因闸 1 进入 invalid 的提案 / 进入过闸 1 的提案；评审拒绝率 = 评审结果为 rejected 的提案 / 得出过评审结果的提案
//     （两者都按提案行的 steps 迁移历史判定，评审后撤回的提案仍计入）。
// 不新增表与事件类型；某来源在当前筛选下无行时记入 emptySources，比率分母为 0 时记 null。
import { readFileSync } from 'node:fs';
import type Database from 'better-sqlite3';
import type { Runtime } from '../runtime.js';
import { PROPOSAL_STATUSES, type ProposalStatus } from './proposalContract.js';
import { listProposals, type ProposalStep } from './proposal.js';
import type { EvidencePack } from './evidencePack.js';

export interface UpliftRow {
  runId: string;
  proposalId: string;
  agentId: string | null;
  sB: number;
  nB: number;
  sP: number;
  nP: number;
  uplift: number;
  lo: number | null;
  hi: number | null;
  verdict: string;
}

export interface EvidenceRoundRow {
  proposalId: string;
  failureGroups: number | null;
  samples: number | null;
}

export interface RsiMetrics {
  agentId: string | null;
  proposals: { byStatus: Record<ProposalStatus, number>; total: number };
  passRate: { submitted: number; drafted: number; rate: number | null; validProposals: number; refuted: number; refutedRate: number | null };
  experiments: { uplift: UpliftRow[] };
  rollbackRate: { rollbacks: number; promotions: number; rate: number | null };
  evidencePerRound: EvidenceRoundRow[];
  gate1: { entered: number; rejected: number; rejectedRate: number | null };
  review: { reviewed: number; rejected: number; rejectedRate: number | null };
  /** 当前筛选下没有任何行的来源表（审计事件只看 version_promoted / version_rollback） */
  emptySources: string[];
  note: string;
}

const SOURCE_TABLES = ['improvement_proposal', 'experiment_run', 'audit_events'] as const;
type SourceTable = (typeof SOURCE_TABLES)[number];

/** 进入过评审的结果：评审是 validated 之后迁入 approved / rejected 的那一步；之后撤回的提案仍计入 */
type ReviewOutcome = 'approved' | 'rejected';

/** 按迁移历史判定评审结果（不看当前状态：approved / rejected 之后仍可撤回）；未进入评审返回 null */
function reviewOutcomeOf(p: { steps: ProposalStep[] }): ReviewOutcome | null {
  const reached = p.steps.map((s) => s.step);
  if (reached.includes('rejected')) return 'rejected';
  if (reached.includes('approved')) return 'approved';
  return null;
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function byStatusOf(): Record<ProposalStatus, number> {
  return Object.fromEntries(PROPOSAL_STATUSES.map((s) => [s, 0])) as Record<ProposalStatus, number>;
}

interface RunRow {
  runId: string;
  baselineAgentVersionId: string;
  sB: number | null;
  nB: number | null;
  sP: number | null;
  nP: number | null;
  lo: number | null;
  hi: number | null;
  /** 库层 CHECK：judged ⇔ verdict 非空 */
  verdict: string;
}

/** 与提案行对得上的已裁决准入实验 → uplift 列表；零样本臂（预算耗尽）不出 uplift 行 */
function upliftRows(db: Database.Database, rows: { proposalId: string; experimentRunId: string | null }[], agentIdOf: (versionId: string) => string | null, agentId: string | undefined): UpliftRow[] {
  const out: UpliftRow[] = [];
  const stmt = db.prepare("SELECT runId, baselineAgentVersionId, sB, nB, sP, nP, lo, hi, verdict FROM experiment_run WHERE runId = ? AND status = 'judged' AND kind = 'admission'");
  for (const row of rows) {
    if (row.experimentRunId === null) continue;
    const run = stmt.get(row.experimentRunId) as RunRow | undefined;
    if (!run || run.sB === null || run.sP === null || run.nB === null || run.nP === null || run.nB === 0 || run.nP === 0) continue;
    const owner = agentIdOf(run.baselineAgentVersionId);
    // --agent 筛选按基线版本的归属 Agent 判定；基线版本已不在注册表（owner 为 null）的实验在筛选下不计入
    if (agentId !== undefined && owner !== agentId) continue;
    const { sB, sP, nB, nP } = run;
    out.push({
      runId: run.runId,
      proposalId: row.proposalId,
      agentId: owner,
      sB,
      nB,
      sP,
      nP,
      uplift: (sP * nB - sB * nP) / (nB * nP),
      lo: run.lo,
      hi: run.hi,
      verdict: run.verdict,
    });
  }
  return out;
}

function evidenceRows(rows: { proposalId: string; evidencePackPath: string }[]): EvidenceRoundRow[] {
  return rows.map((row) => {
    try {
      const pack = JSON.parse(readFileSync(row.evidencePackPath, 'utf8')) as Partial<EvidencePack>;
      const aggregates = pack.aggregates;
      return {
        proposalId: row.proposalId,
        failureGroups: aggregates ? Object.keys(aggregates.failureClassHistogram ?? {}).length : null,
        samples: aggregates?.denominator ?? null,
      };
    } catch {
      return { proposalId: row.proposalId, failureGroups: null, samples: null };
    }
  });
}

export function rsiMetrics(rt: Runtime, filter: { agentId?: string } = {}): RsiMetrics {
  const db = (rt as unknown as { db: Database.Database }).db;
  const agentId = filter.agentId === undefined || filter.agentId === '' ? undefined : filter.agentId;
  const proposals = listProposals(db, agentId === undefined ? {} : { targetAgentId: agentId });

  const byStatus = byStatusOf();
  for (const p of proposals) byStatus[p.status] += 1;
  const total = proposals.length;
  const invalid = byStatus.invalid;
  const validProposals = total - invalid;
  const refuted = proposals.filter((p) => p.status === 'experimented' && p.experimentVerdict === 'refuted').length;

  const hasDoc = (p: { patch: string | null }): boolean => p.patch !== null;
  const gate1Entered = proposals.filter(hasDoc).length;
  const gate1Rejected = proposals.filter((p) => p.status === 'invalid' && hasDoc(p)).length;
  const outcomes = proposals.map(reviewOutcomeOf);
  const reviewed = outcomes.filter((o) => o !== null).length;
  const reviewRejected = outcomes.filter((o) => o === 'rejected').length;

  const auditCount = (eventType: string): number => (db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE eventType = ? AND (? IS NULL OR target = ?)').get(eventType, agentId ?? null, agentId ?? null) as { n: number }).n;
  const rollbacks = auditCount('version_rollback');
  const promotions = auditCount('version_promoted');

  const agentIdOf = (versionId: string): string | null => rt.registry.getVersion(versionId)?.agentId ?? null;

  const emptySources: SourceTable[] = [];
  if (total === 0) emptySources.push('improvement_proposal');
  // 实验来源按当前筛选可见的实验行判断，归属判据与 upliftRows 一致（实验基线版本的归属 Agent）；不带 --agent 时看全表
  const runVersions = db.prepare('SELECT DISTINCT baselineAgentVersionId FROM experiment_run').all() as { baselineAgentVersionId: string }[];
  const visibleRuns = agentId === undefined ? runVersions.length : runVersions.filter((r) => agentIdOf(r.baselineAgentVersionId) === agentId).length;
  if (visibleRuns === 0) emptySources.push('experiment_run');
  // 发布 / 回滚审计事件是回滚率的唯一来源：两类都没有即记该来源为空
  if (rollbacks + promotions === 0) emptySources.push('audit_events');

  return {
    agentId: agentId ?? null,
    proposals: { byStatus, total },
    passRate: {
      submitted: byStatus.submitted,
      drafted: total,
      rate: ratio(byStatus.submitted, total),
      validProposals,
      refuted,
      refutedRate: ratio(refuted, validProposals),
    },
    experiments: { uplift: upliftRows(db, proposals, agentIdOf, agentId) },
    rollbackRate: { rollbacks, promotions, rate: ratio(rollbacks, promotions) },
    evidencePerRound: evidenceRows(proposals.filter(hasDoc)),
    gate1: { entered: gate1Entered, rejected: gate1Rejected, rejectedRate: ratio(gate1Rejected, gate1Entered) },
    review: { reviewed, rejected: reviewRejected, rejectedRate: ratio(reviewRejected, reviewed) },
    emptySources,
    note: emptySources.length === 0 ? '' : `样本来源为空：${emptySources.join('、')}（当前筛选下无数据，相关指标为零值或 null）`,
  };
}
