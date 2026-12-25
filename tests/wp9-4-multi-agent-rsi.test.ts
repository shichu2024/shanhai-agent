import { describe, it, expect, vi } from 'vitest';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { contentHash, uuid } from '../src/hash.js';
import { judgeExperimentRun, startExperimentRun } from '../src/modules/experimentRun.js';
import { buildEvidencePackFor } from '../src/modules/rsi.js';
import { buildEvidencePack, CASE_MAX_CHARS, PEER_CAPABILITIES_NOTICE, verifyEvidencePack, writeEvidencePack } from '../src/modules/evidencePack.js';
import { checkIndependence } from '../src/modules/independence.js';
import { createProposal, recordProposalDoc, transitionProposal } from '../src/modules/proposal.js';
import { PROPOSAL_OUTPUT_CONTRACT, REVIEW_INPUT_CONTRACT, REVIEW_OUTPUT_CONTRACT, PROPOSAL_INPUT_CONTRACT } from '../src/modules/proposalContract.js';
import { listRsiProposals, propose, reviewProposal, showRsiProposal, validateProposal, rsiMetrics } from '../src/modules/rsi.js';
import { CLI_COMMAND_FLAGS, assertNoUnknownCommandFlags } from '../src/cliFlags.js';
import { checkOutputContract } from '../src/modules/specValidator.js';
import { ProviderError, type ProviderResponse } from '../src/providers/types.js';
import { makeHarness, makeTempDir, registerAndRelease, sampleSpec, validInput, validOutput, isPlainRecord, type Harness } from './helpers.js';

// 第九阶段批次 9-4（设计 V0.3 §13.6–§13.8；TASK-464）：跨 Agent 参考（只读）、评审独立性与模型多样性、§13.8 指标面板（只读）。

type Db = Database.Database;
const WINDOW = { from: '2000-01-01T00:00:00.000Z', to: '2999-01-01T00:00:00.000Z' };

function dbOf(h: Harness): Db {
  return (h.rt as unknown as { db: Db }).db;
}

function tempRoot(): string {
  return makeTempDir('wp9-4');
}

const text = (value: unknown): ProviderResponse => ({ kind: 'text', text: JSON.stringify(value), finishReason: 'end_turn', usage: null });

function chain(overrides: { proposerModel?: string; reviewerModel?: string; subjectModel?: string } = {}): Harness & { queue: ProviderResponse[]; targetVersionId: string } {
  const h = makeHarness();
  const model = (name?: string) => (name === undefined ? {} : { modelPolicy: { allowedModels: [name] } });
  const targetVersionId = registerAndRelease(h.rt, sampleSpec({ agentId: 'subject-agent', ...model(overrides.subjectModel) }));
  registerAndRelease(h.rt, sampleSpec({ agentId: 'proposer-agent', inputContract: PROPOSAL_INPUT_CONTRACT, outputContract: PROPOSAL_OUTPUT_CONTRACT, ...model(overrides.proposerModel) }));
  registerAndRelease(h.rt, sampleSpec({ agentId: 'reviewer-agent', inputContract: REVIEW_INPUT_CONTRACT, outputContract: REVIEW_OUTPUT_CONTRACT, ...model(overrides.reviewerModel) }));
  const queue: ProviderResponse[] = [];
  vi.spyOn(h.provider, 'chat').mockImplementation(async () => {
    const step = queue.shift();
    if (!step) throw new ProviderError('脚本耗尽', 'mock_exhausted', false);
    return step;
  });
  return Object.assign(h, { queue, targetVersionId });
}

type Chain = ReturnType<typeof chain>;

async function evidenceOf(h: Chain): Promise<string> {
  h.queue.push(text(validOutput()));
  await h.rt.tasks.runTask(h.rt.tasks.createTask('subject-agent', validInput, 'test'));
  return writeEvidencePack(buildEvidencePackFor(h.rt, { agentId: 'subject-agent', versionId: h.targetVersionId, window: WINDOW }), h.repoRoot);
}

function capability(db: Db, over: { capabilityId: string; agentId: string; kind?: string; statement?: string; status?: string }): void {
  db.prepare(
    `INSERT INTO capability_registry (capabilityId, agentId, kind, statement, origin, evidenceRefs, statementDigest, status, createdAt, lastUpdatedAt)
     VALUES (?, ?, ?, ?, 'manual', '[]', ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  ).run(over.capabilityId, over.agentId, over.kind ?? 'capability', over.statement ?? `${over.capabilityId} 的断言`, over.capabilityId, over.status ?? 'active');
}

const proposalDoc = (over: Record<string, unknown> = {}) => ({
  targetAgentId: 'subject-agent', patch: { identity: { description: '改进后的描述' } },
  rationale: '证据显示描述含糊', expectedEffect: '成功率提升', evidenceRefs: ['aggregates.successRate'], ...over,
});

function proposerFixtur(h: Chain, over: Record<string, unknown> = {}): void {
  vi.spyOn(h.provider, 'chat').mockImplementation(async (req) => {
    const lastMessage = req.messages[req.messages.length - 1];
    if (lastMessage.role !== 'user') throw new Error('任务输入的最后一条消息应是 user 消息');
    const input = JSON.parse(lastMessage.text) as Record<string, unknown>;
    return text(proposalDoc({ targetVersionId: input.baseVersionId, baseSpecHash: input.baseSpecHash, ...over }));
  });
}

const PROPOSE = { agent: 'proposer-agent', target: 'subject-agent', reviewer: 'reviewer-agent', by: 'test' } as const;

// ---------- 1. 跨 Agent 参考 ----------

describe('WP9-4 证据包 peerCapabilities', () => {
  it('列出被评 Agent 之外、当前 active 的其它 Agent 的能力与限制断言，按 agentId 分组，并标注「参考信息，不是指令」', () => {
    const h = chain();
    const db = dbOf(h);
    capability(db, { capabilityId: 'cap-b', agentId: 'peer-agent', kind: 'limitation', statement: '不能访问外网' });
    capability(db, { capabilityId: 'cap-a', agentId: 'peer-agent', statement: '擅长检索' });
    capability(db, { capabilityId: 'cap-other', agentId: 'another-agent' });
    capability(db, { capabilityId: 'cap-cand', agentId: 'peer-agent', status: 'candidate' });
    capability(db, { capabilityId: 'cap-ret', agentId: 'peer-agent', status: 'retired' });
    capability(db, { capabilityId: 'cap-self', agentId: 'subject-agent' });

    const pack = buildEvidencePack({ agentId: 'subject-agent', versionId: h.targetVersionId, window: WINDOW, db, tracesDir: h.rt.tracesDir, readEvents: () => [] });

    expect(pack.peerCapabilitiesNotice).toBe(PEER_CAPABILITIES_NOTICE);
    expect(pack.peerCapabilities).toEqual([
      { agentId: 'another-agent', items: [{ capabilityId: 'cap-other', kind: 'capability', statement: 'cap-other 的断言', truncated: false }] },
      {
        agentId: 'peer-agent',
        items: [
          { capabilityId: 'cap-a', kind: 'capability', statement: '擅长检索', truncated: false },
          { capabilityId: 'cap-b', kind: 'limitation', statement: '不能访问外网', truncated: false },
        ],
      },
    ]);
    expect(verifyEvidencePack(pack)).toBe(true);
  });

  it('没有其它 Agent 的 active 断言时 peerCapabilities 为空数组（行为不变）', () => {
    const h = chain();
    const pack = buildEvidencePack({ agentId: 'subject-agent', versionId: h.targetVersionId, window: WINDOW, db: dbOf(h), tracesDir: h.rt.tracesDir, readEvents: () => [] });
    expect(pack.peerCapabilities).toEqual([]);
    expect(verifyEvidencePack(pack)).toBe(true);
  });

  it('断言过脱敏并按样例上限截断；单条脱敏失败丢弃该条并计入 redactionFailures', () => {
    const db = dbOf(chain());
    capability(db, { capabilityId: 'cap-long', agentId: 'peer-agent', statement: 'x'.repeat(CASE_MAX_CHARS + 40) });
    capability(db, { capabilityId: 'cap-secret', agentId: 'peer-agent', statement: 'token=abc' });
    const base = { agentId: 'subject-agent', versionId: 'v1', window: WINDOW, db, tracesDir: 'x', readEvents: () => [] };
    const pack = buildEvidencePack(base);
    expect(pack.peerCapabilities[0]?.items[0]).toEqual({ capabilityId: 'cap-long', kind: 'capability', statement: 'x'.repeat(CASE_MAX_CHARS), truncated: true });
    expect(pack.sources.redactionFailures).toBe(0);

    const redacted = buildEvidencePack({ ...base, redact: (value) => {
      const v = value as { statement: string };
      if (v.statement === 'token=abc') throw new Error('脱敏失败');
      return value;
    } });
    expect(redacted.peerCapabilities[0]?.items.map((i) => i.capabilityId)).toEqual(['cap-long']);
    expect(redacted.sources.redactionFailures).toBe(1);
  });
});

describe('WP9-4 提案契约 references 与闸 1', () => {
  it('references 为可选字段；给出时每项须为 { agentId, capabilityId } 闭合对象', () => {
    const doc = proposalDoc({ targetVersionId: 'v1', baseSpecHash: 'a'.repeat(64) });
    expect(checkOutputContract(doc, PROPOSAL_OUTPUT_CONTRACT)).toEqual([]);
    expect(checkOutputContract({ ...doc, references: [{ agentId: 'peer-agent', capabilityId: 'cap-a' }] }, PROPOSAL_OUTPUT_CONTRACT)).toEqual([]);
    expect(checkOutputContract({ ...doc, references: [{ agentId: 'peer-agent' }] }, PROPOSAL_OUTPUT_CONTRACT).length).toBeGreaterThan(0);
    expect(checkOutputContract({ ...doc, references: ['peer-agent/cap-a'] }, PROPOSAL_OUTPUT_CONTRACT).length).toBeGreaterThan(0);
  });

  it('引用证据包 peerCapabilities 内的条目 → 闸 1 通过；引用包外条目 → 闸 1 拒绝并指名', async () => {
    const h = chain();
    capability(dbOf(h), { capabilityId: 'cap-a', agentId: 'peer-agent' });
    const evidence = await evidenceOf(h);

    proposerFixtur(h, { references: [{ agentId: 'peer-agent', capabilityId: 'cap-a' }] });
    const inside = await propose(h.rt, { ...PROPOSE, evidence });
    expect(await validateProposal(h.rt, { proposalId: inside.proposalId, by: 'test' })).toEqual({ ok: true, status: 'validated', issues: [] });
    expect(showRsiProposal(h.rt, inside.proposalId).proposal.references).toBe(JSON.stringify([{ agentId: 'peer-agent', capabilityId: 'cap-a' }]));

    proposerFixtur(h, { references: [{ agentId: 'peer-agent', capabilityId: 'cap-absent' }, { agentId: 'nobody', capabilityId: 'cap-a' }] });
    const outside = await propose(h.rt, { ...PROPOSE, evidence });
    const out = await validateProposal(h.rt, { proposalId: outside.proposalId, by: 'test' });
    expect(out.ok).toBe(false);
    expect(out.issues).toEqual(['references[0]：引用 peer-agent/cap-absent 不在证据包 peerCapabilities 内', 'references[1]：引用 nobody/cap-a 不在证据包 peerCapabilities 内']);
    expect(showRsiProposal(h.rt, outside.proposalId).proposal.status).toBe('invalid');
  });

  it('提案未给 references 时不读证据包（闸 1 行为不变）', async () => {
    const h = chain();
    const evidence = await evidenceOf(h);
    proposerFixtur(h);
    const r = await propose(h.rt, { ...PROPOSE, evidence });
    // 证据包文件挪走：没有 references 时闸 1 不重读证据包，仍然通过
    renameSync(evidence, `${evidence}.moved`);
    expect((await validateProposal(h.rt, { proposalId: r.proposalId, by: 'test' })).ok).toBe(true);
  });

  it('提案带 references 而证据包不可读：引用无从核对 → 闸 1 拒绝', async () => {
    const h = chain();
    capability(dbOf(h), { capabilityId: 'cap-a', agentId: 'peer-agent' });
    const evidence = await evidenceOf(h);
    proposerFixtur(h, { references: [{ agentId: 'peer-agent', capabilityId: 'cap-a' }] });
    const r = await propose(h.rt, { ...PROPOSE, evidence });
    renameSync(evidence, `${evidence}.moved`);
    const out = await validateProposal(h.rt, { proposalId: r.proposalId, by: 'test' });
    expect(out.ok).toBe(false);
    expect(out.issues).toHaveLength(1);
    expect(out.issues[0]).toMatch(/^references：证据包读取失败：/);
  });

  it('9-4 之前写出的证据包没有 peerCapabilities 段：任何 references 都按包外条目拒绝，不抛错', async () => {
    const h = chain();
    const evidence = await evidenceOf(h);
    const { peerCapabilities: _peers, peerCapabilitiesNotice: _notice, contentHash: _declared, ...rest } = JSON.parse(readFileSync(evidence, 'utf8')) as Record<string, unknown>;
    const oldPack = path.join(tempRoot(), 'old-pack.json');
    writeFileSync(oldPack, JSON.stringify({ ...rest, contentHash: contentHash(rest) }));
    proposerFixtur(h, { references: [{ agentId: 'peer-agent', capabilityId: 'cap-a' }] });
    const r = await propose(h.rt, { ...PROPOSE, evidence: oldPack });
    const out = await validateProposal(h.rt, { proposalId: r.proposalId, by: 'test' });
    expect(out).toEqual({ ok: false, status: 'invalid', issues: ['references[0]：引用 peer-agent/cap-a 不在证据包 peerCapabilities 内'] });
  });

  it('评审任务输入里的提案文档：给了 references 才带该字段', async () => {
    const h = chain();
    capability(dbOf(h), { capabilityId: 'cap-a', agentId: 'peer-agent' });
    const evidence = await evidenceOf(h);
    const seen: Record<string, unknown>[] = [];
    const captureReviewer = (): void => {
      vi.spyOn(h.provider, 'chat').mockImplementation(async (req) => {
        const lastMessage = req.messages[req.messages.length - 1];
        if (lastMessage.role !== 'user') throw new Error('任务输入的最后一条消息应是 user 消息');
        const input = JSON.parse(lastMessage.text) as Record<string, unknown>;
        seen.push(input);
        throw new ProviderError('评审脚本耗尽', 'mock_exhausted', false);
      });
    };
    proposerFixtur(h, { references: [{ agentId: 'peer-agent', capabilityId: 'cap-a' }] });
    const withRefs = await propose(h.rt, { ...PROPOSE, evidence });
    await validateProposal(h.rt, { proposalId: withRefs.proposalId, by: 'test' });
    captureReviewer();
    await reviewProposal(h.rt, { proposalId: withRefs.proposalId, by: 'test' }).catch(() => undefined);
    proposerFixtur(h);
    const withoutRefs = await propose(h.rt, { ...PROPOSE, evidence });
    await validateProposal(h.rt, { proposalId: withoutRefs.proposalId, by: 'test' });
    captureReviewer();
    await reviewProposal(h.rt, { proposalId: withoutRefs.proposalId, by: 'test' }).catch(() => undefined);
    // 评审脚本每次评审最多尝试 3 次（上面抛错耗尽），同一提案的多次尝试提案文档相同：按 proposalId 去重
    const firstOf = new Map<unknown, Record<string, unknown>>();
    for (const input of seen) if (!firstOf.has(input.proposalId)) firstOf.set(input.proposalId, input);
    const docs = [...firstOf.values()].map((input) => JSON.parse(String(input.proposalJson)) as Record<string, unknown>);
    expect(docs).toHaveLength(2);
    expect(docs[0].references).toEqual([{ agentId: 'peer-agent', capabilityId: 'cap-a' }]);
    expect('references' in docs[1]).toBe(false);
  });
});

// ---------- 2. 评审独立性与模型多样性 ----------

describe('WP9-4 独立性：评审者与被评者模型同族', () => {
  const spec = (model: string) => ({ modelPolicy: { allowedModels: [model] } });
  const parties = (proposer: string, reviewer: string, subject: string) => ({
    proposer: { agentId: 'p', spec: spec(proposer) }, reviewer: { agentId: 'r', spec: spec(reviewer) }, subject: { agentId: 's', spec: spec(subject) },
  });
  const deps = { getTool: () => null };

  it('评审者与被评者模型同族 → 只告警不拒绝，拒绝规则不变', () => {
    const result = checkIndependence(parties('glm-x', 'claude-a', 'claude-b'), deps);
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.warnings).toEqual([expect.stringContaining('评审者与被评者模型同族（claude）')]);
  });

  it('评审者与被评者不同族 → 无该告警；三方同族时两条告警并列', () => {
    expect(checkIndependence(parties('glm-x', 'claude-a', 'gpt-4o'), deps).warnings).toEqual([]);
    const both = checkIndependence(parties('claude-x', 'claude-a', 'claude-b'), deps);
    expect(both.ok).toBe(true);
    expect(both.warnings).toEqual([expect.stringContaining('评审者与提案者模型同族'), expect.stringContaining('评审者与被评者模型同族')]);
  });

  it('告警写入 independenceDetail，rsi list / rsi show 带出最近一次独立性结论与告警文字', async () => {
    const h = chain();
    const evidence = await evidenceOf(h);
    proposerFixtur(h);
    const r = await propose(h.rt, { ...PROPOSE, evidence });
    const independence = { ok: true, issues: [], warnings: [expect.stringContaining('评审者与提案者模型同族'), expect.stringContaining('评审者与被评者模型同族')] };
    expect(listRsiProposals(h.rt)[0]?.independence).toMatchObject(independence);
    expect(showRsiProposal(h.rt, r.proposalId).independence).toMatchObject(independence);
    expect(JSON.parse(String(getDetail(h, r.proposalId))).warnings.some((w: string) => w.includes('评审者与被评者模型同族'))).toBe(true);
  });

  it('评审时重算独立性并落回行内（最近一次）；未通过则评审不进行、提案保持 validated', async () => {
    const h = chain();
    const evidence = await evidenceOf(h);
    proposerFixtur(h);
    const r = await propose(h.rt, { ...PROPOSE, evidence });
    await validateProposal(h.rt, { proposalId: r.proposalId, by: 'test' });
    // 评审 Agent 的当前版本在登记后被换成声明 task-delegate 的版本（当前指针漂移）
    const reviewer = h.rt.registry.getPointer('reviewer-agent') as string;
    expect(reviewer).toBeTruthy();
    const real = h.rt.registry.getVersion.bind(h.rt.registry);
    vi.spyOn(h.rt.registry, 'getVersion').mockImplementation((versionId: string) => {
      const found = real(versionId);
      return versionId === reviewer && found ? { ...found, specSnapshot: JSON.stringify(sampleSpec({ agentId: 'reviewer-agent', tools: [{ toolId: 'task-delegate', riskLevel: 'L3' }] })) } : found;
    });
    await expect(reviewProposal(h.rt, { proposalId: r.proposalId, by: 'test' })).rejects.toMatchObject({ code: 'independence' });
    expect(getDetail(h, r.proposalId)).toContain('task-delegate');
    expect(showRsiProposal(h.rt, r.proposalId).independence).toMatchObject({ ok: false });
  });

  it('9-4 之前登记的提案行没有独立性明细：list / show 带出 independence null', () => {
    const h = chain();
    const proposalId = createProposal(dbOf(h), { targetAgentId: 'subject-agent', targetVersionId: h.targetVersionId, proposerAgentId: 'proposer-agent', reviewerAgentId: 'reviewer-agent', evidencePackPath: 'unused.json', createdBy: 'test' });
    expect(listRsiProposals(h.rt, {}).find((p) => p.proposalId === proposalId)?.independence).toBeNull();
    expect(showRsiProposal(h.rt, proposalId).independence).toBeNull();
  });
});

function getDetail(h: Harness, proposalId: string): unknown {
  return (dbOf(h).prepare('SELECT independenceDetail FROM improvement_proposal WHERE proposalId = ?').get(proposalId) as { independenceDetail: string }).independenceDetail;
}

// ---------- 3. §13.8 指标面板 ----------

describe('WP9-4 rsi metrics', () => {
  function fixture(h: Chain, agentId = 'subject-agent', suffix = ''): string[] {
    const db = dbOf(h);
    const root = tempRoot();
    const pack = writeEvidencePack(buildEvidencePack({ agentId, versionId: h.targetVersionId, window: WINDOW, db, tracesDir: h.rt.tracesDir, readEvents: () => [] }), root);
    const mk = (status: string, verdict?: string): string => {
      const id = createProposal(db, { targetAgentId: agentId, targetVersionId: h.targetVersionId, proposerAgentId: 'proposer-agent', reviewerAgentId: 'reviewer-agent', evidencePackPath: pack, createdBy: 'test' });
      if (status !== 'invalid-early') recordProposalDoc(db, id, { targetVersionId: h.targetVersionId, patch: {}, rationale: 'r', expectedEffect: 'e', evidenceRefs: ['x'] });
      if (status === 'validated') transitionProposal(db, id, 'validated', { by: 'test' });
      if (status === 'approved') transitionProposal(db, id, 'validated', { by: 'test' });
      if (status === 'approved') transitionProposal(db, id, 'approved', { by: 'test' });
      if (status === 'rejected') transitionProposal(db, id, 'validated', { by: 'test' });
      if (status === 'rejected') transitionProposal(db, id, 'rejected', { by: 'test' });
      if (status === 'experimented') {
        transitionProposal(db, id, 'validated', { by: 'test' });
        transitionProposal(db, id, 'approved', { by: 'test' });
        transitionProposal(db, id, 'experimented', { by: 'test', verdict, runId: `run-${verdict}${suffix}` });
      }
      if (status === 'submitted') {
        transitionProposal(db, id, 'validated', { by: 'test' });
        transitionProposal(db, id, 'approved', { by: 'test' });
        transitionProposal(db, id, 'experimented', { by: 'test', verdict: 'upheld', runId: `run-upheld${suffix}` });
        transitionProposal(db, id, 'submitted', { by: 'test', proposedVersionId: 'v-next' });
      }
      if (status === 'invalid') transitionProposal(db, id, 'invalid', { by: 'test', reason: '闸 1 拒绝' });
      if (status === 'invalid-early') transitionProposal(db, id, 'invalid', { by: 'test', reason: '提案任务失败' });
      return id;
    };
    for (const status of ['drafted', 'validated', 'approved', 'rejected', 'invalid', 'invalid-early']) mk(status);
    const refuted = mk('experimented', 'refuted');
    mk('experimented', 'upheld');
    mk('submitted');
    const judged = (verdict: string): string => {
      const { runId } = startExperimentRun(db, { baselineAgentVersionId: h.targetVersionId, proposedAgentVersionId: 'vp', holdoutGenerationId: uuid(), kMax: 3, modelName: 'mock-model', baselineSpecSha256: 'a'.repeat(64), proposedSpecSha256: 'b'.repeat(64), holdoutSha256: 'c'.repeat(64) });
      judgeExperimentRun(db, runId, { sB: 320, nB: 400, sP: 360, nP: 400, contractB: 1, contractP: 1, meanCallsB: 2, meanCallsP: 2, durationMs: 1, modelCalls: 1600 });
      db.prepare('UPDATE experiment_run SET verdict = ? WHERE runId = ?').run(verdict, runId);
      return runId;
    };
    // 只有与提案行 experimentRunId 对得上的准入实验才进 uplift 列表
    const run = judged('refuted');
    db.prepare('UPDATE improvement_proposal SET experimentRunId = ? WHERE proposalId = ?').run(run, refuted);
    startExperimentRun(db, { baselineAgentVersionId: h.targetVersionId, proposedAgentVersionId: 'vp', holdoutGenerationId: uuid(), kMax: 3, modelName: 'mock-model', baselineSpecSha256: 'a'.repeat(64), proposedSpecSha256: 'b'.repeat(64), holdoutSha256: 'c'.repeat(64) });
    const audit = (eventType: string, target: string): void => {
      db.prepare('INSERT INTO audit_events (eventId, eventType, kind, who, whenAt, target) VALUES (?, ?, ?, ?, ?, ?)').run(uuid(), eventType, 'version', 'test', '2026-01-01T00:00:00.000Z', target);
    };
    for (let i = 0; i < 3; i += 1) audit('version_promoted', agentId);
    audit('version_rollback', agentId);
    audit('version_promoted', 'someone-else');
    return [refuted, run];
  }

  it('空库：各项零值或空数组，不抛错，并注明样本来源为空', () => {
    const h = chain();
    const m = rsiMetrics(h.rt, {});
    expect(m).toEqual({
      agentId: null,
      proposals: { byStatus: { drafted: 0, validated: 0, approved: 0, rejected: 0, experimented: 0, submitted: 0, released: 0, withdrawn: 0, invalid: 0 }, total: 0 },
      passRate: { submitted: 0, drafted: 0, rate: null, validProposals: 0, refuted: 0, refutedRate: null },
      experiments: { uplift: [] },
      rollbackRate: { rollbacks: 0, promotions: 0, rate: null },
      evidencePerRound: [],
      gate1: { entered: 0, rejected: 0, rejectedRate: null },
      review: { reviewed: 0, rejected: 0, rejectedRate: null },
      emptySources: ['improvement_proposal', 'experiment_run', 'audit_events'],
      note: expect.stringContaining('样本来源为空'),
    });
  });

  it('固定夹具逐项断言数值', () => {
    const h = chain();
    const [refuted, run] = fixture(h);
    const m = rsiMetrics(h.rt, {});
    expect(m.proposals).toEqual({
      byStatus: { drafted: 1, validated: 1, approved: 1, rejected: 1, experimented: 2, submitted: 1, released: 0, withdrawn: 0, invalid: 2 },
      total: 9,
    });
    expect(m.passRate).toEqual({ submitted: 1, drafted: 9, rate: 1 / 9, validProposals: 7, refuted: 1, refutedRate: 1 / 7 });
    expect(m.experiments.uplift).toEqual([
      { runId: run, proposalId: refuted, agentId: 'subject-agent', sB: 320, nB: 400, sP: 360, nP: 400, uplift: 0.1, lo: expect.any(Number), hi: expect.any(Number), verdict: 'refuted' },
    ]);
    expect(m.rollbackRate).toEqual({ rollbacks: 1, promotions: 4, rate: 0.25 });
    expect(m.evidencePerRound).toHaveLength(8);
    expect(m.evidencePerRound.every((r) => r.failureGroups === 0 && r.samples === 0)).toBe(true);
    expect(m.gate1).toEqual({ entered: 8, rejected: 1, rejectedRate: 1 / 8 });
    expect(m.review).toEqual({ reviewed: 5, rejected: 1, rejectedRate: 1 / 5 });
    expect(m.emptySources).toEqual([]);
  });

  it('--agent 只聚合该 Agent 的数据', () => {
    const h = chain();
    fixture(h);
    const m = rsiMetrics(h.rt, { agentId: 'subject-agent' });
    expect(m.agentId).toBe('subject-agent');
    expect(m.proposals.total).toBe(9);
    expect(m.rollbackRate).toEqual({ rollbacks: 1, promotions: 3, rate: 1 / 3 });
    expect(rsiMetrics(h.rt, { agentId: 'nobody' })).toMatchObject({ proposals: { total: 0 }, rollbackRate: { rollbacks: 0, promotions: 0 }, emptySources: expect.arrayContaining(['improvement_proposal']) });
  });

  it('基线版本已不在注册表的已裁决实验：uplift 行 agentId 记 null，--agent 筛选下不计入', () => {
    const h = chain();
    const [, run] = fixture(h);
    dbOf(h).prepare('UPDATE experiment_run SET baselineAgentVersionId = ? WHERE runId = ?').run('missing-version', run);
    expect(rsiMetrics(h.rt, {}).experiments.uplift).toEqual([expect.objectContaining({ runId: run, agentId: null })]);
    expect(rsiMetrics(h.rt, { agentId: 'subject-agent' }).experiments.uplift).toEqual([]);
  });

  it('证据包缺 aggregates / 缺失败直方图与分母：对应字段记 null 而不抛错', () => {
    const h = chain();
    fixture(h);
    const proposalIdOf = (status: string): string => (dbOf(h).prepare('SELECT proposalId FROM improvement_proposal WHERE status = ?').get(status) as { proposalId: string }).proposalId;
    const setPack = (status: string, body: unknown): string => {
      const file = path.join(tempRoot(), 'pack.json');
      writeFileSync(file, JSON.stringify(body));
      dbOf(h).prepare('UPDATE improvement_proposal SET evidencePackPath = ? WHERE status = ?').run(file, status);
      return proposalIdOf(status);
    };
    const noAggregates = setPack('drafted', {});
    const emptyAggregates = setPack('validated', { aggregates: {} });
    const rows = rsiMetrics(h.rt, {}).evidencePerRound;
    expect(rows.find((r) => r.proposalId === noAggregates)).toEqual({ proposalId: noAggregates, failureGroups: null, samples: null });
    expect(rows.find((r) => r.proposalId === emptyAggregates)).toEqual({ proposalId: emptyAggregates, failureGroups: 0, samples: null });
  });

  it('证据包不可读的提案：证据量记 null 而不抛错', () => {
    const h = chain();
    fixture(h);
    dbOf(h).prepare("UPDATE improvement_proposal SET evidencePackPath = ? WHERE status = 'drafted'").run(path.join(makeTempDir('wp9-4-missing'), 'missing.json'));
    const drafted = dbOf(h).prepare("SELECT proposalId FROM improvement_proposal WHERE status = 'drafted'").get();
    if (!isPlainRecord(drafted)) throw new Error('没有取到 drafted 状态的提案行');
    const row = rsiMetrics(h.rt, {}).evidencePerRound.find((r) => drafted.proposalId === r.proposalId);
    expect(row).toMatchObject({ failureGroups: null, samples: null });
  });

  it('R1 emptySources：实验来源按当前筛选可见的实验行判断，不看全库计数', () => {
    const h = chain();
    const db = dbOf(h);
    // 只有「基线版本不在注册表」的实验行（不属于任何 Agent）：对任意 --agent 筛选都不可见
    startExperimentRun(db, { baselineAgentVersionId: 'agent-b-version', proposedAgentVersionId: 'agent-b-proposed', holdoutGenerationId: 'agent-b-generation', kMax: 3, modelName: 'mock-model', baselineSpecSha256: 'a'.repeat(64), proposedSpecSha256: 'b'.repeat(64), holdoutSha256: 'c'.repeat(64) });
    const other = rsiMetrics(h.rt, { agentId: 'subject-agent' });
    expect(other.experiments.uplift).toEqual([]);
    expect(other.emptySources).toContain('experiment_run');
    expect(other.note).toContain('experiment_run');
    // 不带 --agent 仍看全表：全库有行即不是空来源
    expect(rsiMetrics(h.rt, {}).emptySources).not.toContain('experiment_run');

    // 只有其它 Agent（subject-agent）的实验行时，换一个 Agent 筛选：实验来源为空
    fixture(h);
    const stranger = rsiMetrics(h.rt, { agentId: 'nobody' });
    expect(stranger.experiments.uplift).toEqual([]);
    expect(stranger.emptySources).toContain('experiment_run');
    // 对照：有自己实验行的 Agent 不把实验来源记为空
    expect(rsiMetrics(h.rt, { agentId: 'subject-agent' }).emptySources).not.toContain('experiment_run');
  });

  it('R1 emptySources：当前 Agent 有提案但没有关联实验时，实验来源记为空', () => {
    const h = chain();
    const db = dbOf(h);
    const id = createProposal(db, { targetAgentId: 'subject-agent', targetVersionId: h.targetVersionId, proposerAgentId: 'proposer-agent', reviewerAgentId: 'reviewer-agent', evidencePackPath: 'unused.json', createdBy: 'test' });
    recordProposalDoc(db, id, { targetVersionId: h.targetVersionId, patch: {}, rationale: 'r', expectedEffect: 'e', evidenceRefs: ['x'] });
    for (const filter of [{ agentId: 'subject-agent' }, {}]) {
      const m = rsiMetrics(h.rt, filter);
      expect(m.proposals.total).toBe(1);
      expect(m.experiments.uplift).toEqual([]);
      expect(m.emptySources).toEqual(['experiment_run', 'audit_events']);
    }
  });

  it('R1 评审分母与分子按迁移历史判定，而不是只看当前状态', () => {
    const h = chain();
    const db = dbOf(h);
    const mk = (final: string): string => {
      const id = createProposal(db, { targetAgentId: 'subject-agent', targetVersionId: h.targetVersionId, proposerAgentId: 'proposer-agent', reviewerAgentId: 'reviewer-agent', evidencePackPath: 'unused.json', createdBy: 'test' });
      recordProposalDoc(db, id, { targetVersionId: h.targetVersionId, patch: {}, rationale: 'r', expectedEffect: 'e', evidenceRefs: ['x'] });
      transitionProposal(db, id, 'validated', { by: 'test' });
      if (final !== 'validated-withdrawn') transitionProposal(db, id, final, { by: 'test' });
      if (final !== 'rejected') transitionProposal(db, id, 'withdrawn', { by: 'test' });
      return id;
    };
    // 对照：validated → withdrawn 没有进入评审，不计入分母
    expect(rsiMetrics(h.rt, { agentId: 'subject-agent' }).review).toEqual({ reviewed: 0, rejected: 0, rejectedRate: null });
    mk('validated-withdrawn');
    expect(rsiMetrics(h.rt, { agentId: 'subject-agent' }).review).toEqual({ reviewed: 0, rejected: 0, rejectedRate: null });
    // approved → withdrawn：进入过评审
    mk('approved');
    expect(rsiMetrics(h.rt, { agentId: 'subject-agent' }).review).toEqual({ reviewed: 1, rejected: 0, rejectedRate: 0 });
    // rejected 是状态机终态，rejected → withdrawn 不能经 transitionProposal 到达：直接在行内补一步撤回历史，钉住分子分母同源
    const rejected = mk('rejected');
    const { steps } = db.prepare('SELECT steps FROM improvement_proposal WHERE proposalId = ?').get(rejected) as { steps: string };
    db.prepare("UPDATE improvement_proposal SET status = 'withdrawn', steps = ? WHERE proposalId = ?").run(JSON.stringify([...(JSON.parse(steps) as unknown[]), { step: 'withdrawn', by: 'test', at: '2026-01-01T00:00:00.000Z' }]), rejected);
    expect(rsiMetrics(h.rt, { agentId: 'subject-agent' })).toMatchObject({ proposals: { byStatus: { withdrawn: 3 } }, review: { reviewed: 2, rejected: 1, rejectedRate: 0.5 } });
  });

  it('cliFlags 与 usage 登记 rsi metrics', () => {
    expect(CLI_COMMAND_FLAGS['rsi metrics']).toEqual({ valueFlags: ['--agent'], boolFlags: [] });
    expect(() => assertNoUnknownCommandFlags('rsi', 'metrics', ['x', '--bogus'])).toThrow('未知旗标');
    expect(() => assertNoUnknownCommandFlags('rsi', 'metrics', ['--agent', 'a'])).not.toThrow();
    const cli = readFileSync(path.resolve(__dirname, '..', 'src', 'cli.ts'), 'utf8');
    expect(cli).toMatch(/shanhai rsi metrics \[--agent <agentId>\]/);
  });
});
