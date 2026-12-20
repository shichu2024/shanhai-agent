// 第九阶段批次 9-2（9-0 报告 §5.2；设计 V0.3 §13.3；TASK-461）：improvement_proposal 行的读写与状态迁移。
//   - 状态机本体（合法迁移、终态判定）在 proposalContract.ts；本模块只负责把一步迁移落到一行（条件 UPDATE + steps 追加）；
//   - 每一步登记 decidedBy / decidedAt；experimented 时同时写裁决标签与实验 runId，submitted 时写新版本 id；
//   - 非法迁移、状态已被他方改动（CAS 失败）一律抛错，不改行。
import type Database from 'better-sqlite3';
import { uuid } from '../hash.js';
import { ProposalError, isProposalTerminal, nextProposalStatus, type ProposalStatus } from './proposalContract.js';

export { ProposalError, isProposalTerminal };

export interface ProposalStep {
  step: ProposalStatus;
  by: string;
  at: string;
  verdict?: string | null;
  reason?: string;
}

export interface ProposalRow {
  proposalId: string;
  status: ProposalStatus;
  experimentVerdict: string | null;
  experimentRunId: string | null;
  targetAgentId: string;
  targetVersionId: string;
  baseSpecHash: string | null;
  patch: string | null;
  rationale: string | null;
  expectedEffect: string | null;
  evidenceRefs: string | null;
  evidencePackPath: string;
  /** 提案登记时冻结的证据包 contentHash；评审必须重读证据包并与此比对 */
  evidencePackHash: string | null;
  /** 9-4：可选的跨 Agent 参考 [{ agentId, capabilityId }]（JSON 文本；未给为 null） */
  references: string | null;
  proposerAgentId: string;
  reviewerAgentId: string;
  proposerTaskId: string | null;
  reviewerTaskId: string | null;
  independenceOk: number;
  independenceDetail: string | null;
  reviewFindings: string | null;
  steps: ProposalStep[];
  decidedBy: string;
  decidedAt: string;
  invalidReason: string | null;
  proposedVersionId: string | null;
  createdBy: string;
  createdAt: string;
}

interface RawRow extends Omit<ProposalRow, 'steps'> {
  steps: string;
}

export interface CreateProposalInput {
  targetAgentId: string;
  targetVersionId: string;
  proposerAgentId: string;
  reviewerAgentId: string;
  evidencePackPath: string;
  /** 登记时冻结的证据包 contentHash（调用方已校验过证据包自洽） */
  evidencePackHash?: string;
  createdBy: string;
  at?: string;
  independence?: { ok: boolean; issues: unknown[]; warnings: string[] };
}

function nowIso(at?: string): string {
  return at ?? new Date().toISOString();
}

function toRow(raw: RawRow): ProposalRow {
  return { ...raw, steps: JSON.parse(raw.steps) as ProposalStep[] };
}

export function createProposal(db: Database.Database, input: CreateProposalInput): string {
  const proposalId = uuid();
  const createdAt = nowIso(input.at);
  db.prepare(
    `INSERT INTO improvement_proposal
       (proposalId, status, targetAgentId, targetVersionId, evidencePackPath, evidencePackHash, proposerAgentId, reviewerAgentId,
        independenceOk, independenceDetail, steps, decidedBy, decidedAt, createdBy, createdAt)
     VALUES (?, 'drafted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    proposalId, input.targetAgentId, input.targetVersionId, input.evidencePackPath, input.evidencePackHash ?? null, input.proposerAgentId, input.reviewerAgentId,
    input.independence ? (input.independence.ok ? 1 : 0) : 0,
    input.independence ? JSON.stringify(input.independence) : null,
    JSON.stringify([{ step: 'drafted', by: input.createdBy, at: createdAt }]),
    input.createdBy, createdAt, input.createdBy, createdAt,
  );
  return proposalId;
}

export function getProposal(db: Database.Database, proposalId: string): ProposalRow {
  const raw = db.prepare('SELECT * FROM improvement_proposal WHERE proposalId = ?').get(proposalId) as RawRow | undefined;
  if (!raw) throw new ProposalError('not_found', `提案不存在：${proposalId}`);
  return toRow(raw);
}

export function listProposals(db: Database.Database, filter: { status?: string; targetAgentId?: string } = {}): ProposalRow[] {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.status !== undefined) {
    where.push('status = ?');
    args.push(filter.status);
  }
  if (filter.targetAgentId !== undefined) {
    where.push('targetAgentId = ?');
    args.push(filter.targetAgentId);
  }
  const sql = `SELECT * FROM improvement_proposal ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY createdAt, rowid`;
  return (db.prepare(sql).all(...args) as RawRow[]).map(toRow);
}

/** 提案文档（提案 Agent 任务的输出）落到行：patch 原文 + 人读字段 + 目标绑定字段 */
export function recordProposalDoc(db: Database.Database, proposalId: string, doc: Record<string, unknown>): void {
  db.prepare(
    `UPDATE improvement_proposal
       SET targetVersionId = ?, baseSpecHash = ?, patch = ?, rationale = ?, expectedEffect = ?, evidenceRefs = ?, "references" = ?
     WHERE proposalId = ?`,
  ).run(
    doc.targetVersionId ?? null,
    doc.baseSpecHash ?? null,
    doc.patch === undefined ? null : JSON.stringify(doc.patch),
    typeof doc.rationale === 'string' ? doc.rationale : null,
    typeof doc.expectedEffect === 'string' ? doc.expectedEffect : null,
    Array.isArray(doc.evidenceRefs) ? JSON.stringify(doc.evidenceRefs) : null,
    Array.isArray(doc.references) ? JSON.stringify(doc.references) : null,
    proposalId,
  );
}

export interface TransitionInput {
  by: string;
  reason?: string;
  /** 调用方读到的状态：与他方已改动的实际状态不符即拒（并发收尾只有一方成功） */
  from?: string;
  /** approved → experimented 必带的六标签之一 */
  verdict?: string;
  runId?: string;
  /** experimented → submitted：新登记的版本 id */
  proposedVersionId?: string;
  at?: string;
}

/**
 * 一步迁移。先按当前行校验迁移合法性，再以条件 UPDATE（WHERE status = 旧状态）落库；
 * 影响行数为 0 说明状态在读写之间被他方改动 → invalid_transition，行不动。
 */
export function transitionProposal(db: Database.Database, proposalId: string, to: string, input: TransitionInput): ProposalRow {
  return db.transaction((): ProposalRow => {
    const row = getProposal(db, proposalId);
    if (input.from !== undefined && row.status !== input.from) {
      throw new ProposalError('invalid_transition', `非法迁移：提案 ${proposalId} 期望状态 ${input.from}，实际为 ${row.status}`);
    }
    const verdict = input.verdict ?? row.experimentVerdict;
    const target = nextProposalStatus(row.status, to, verdict);
    // 进 experimented 的裁决标签合法性已由状态机裁决（approved 必带六标签之一；experimented 沿用行内 upheld）
    if (target === 'experimented' && input.runId === undefined) {
      throw new ProposalError('invalid_transition', `非法迁移：${row.status} → experimented 必须给出实验 runId`);
    }
    if (target === 'submitted' && input.proposedVersionId === undefined) {
      throw new ProposalError('invalid_transition', `非法迁移：${row.status} → submitted 必须给出登记后的版本 id`);
    }
    const at = nowIso(input.at);
    const step: ProposalStep = { step: target, by: input.by, at };
    if (target === 'experimented') step.verdict = verdict;
    if (input.reason !== undefined) step.reason = input.reason;
    const result = db
      .prepare(
        `UPDATE improvement_proposal
           SET status = ?,
               experimentVerdict = CASE WHEN ? = 'experimented' THEN ? WHEN ? = 'experimented' THEN experimentVerdict ELSE NULL END,
               experimentRunId   = CASE WHEN ? = 'experimented' THEN ? WHEN ? = 'experimented' THEN experimentRunId ELSE NULL END,
               proposedVersionId = COALESCE(?, proposedVersionId),
               invalidReason    = CASE WHEN ? = 'invalid' THEN ? ELSE invalidReason END,
               steps = ?,
               decidedBy = ?,
               decidedAt = ?
         WHERE proposalId = ? AND status = ?`,
      )
      .run(
        target,
        target, verdict, target,
        target, input.runId ?? null, target,
        input.proposedVersionId ?? null,
        target, input.reason ?? null,
        JSON.stringify([...row.steps, step]),
        input.by, at,
        proposalId, row.status,
      );
    if (result.changes === 0) {
      throw new ProposalError('invalid_transition', `非法迁移：提案 ${proposalId} 的状态已被他方改动（读到 ${row.status}）`);
    }
    return getProposal(db, proposalId);
  }).immediate();
}
