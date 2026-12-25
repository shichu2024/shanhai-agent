import { describe, it, expect, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Runtime } from '../src/runtime.js';
import type { ProviderResponse } from '../src/providers/types.js';
import { startExperimentRun } from '../src/modules/experimentRun.js';
import { writeEvidencePack } from '../src/modules/evidencePack.js';
import { buildEvidencePackFor, propose, registerFromProposal, reviewProposal, validateProposal } from '../src/modules/rsi.js';
import { DEFAULT_ADMISSION_N, DEFAULT_NULL_CONTROL_N, RSI_REPORT_DIR, runNullControl, runProposalExperiment, runRsiChain, type IsolatedRuntime } from '../src/modules/rsiRun.js';
import { PROPOSAL_INPUT_CONTRACT, PROPOSAL_OUTPUT_CONTRACT, REVIEW_INPUT_CONTRACT, REVIEW_OUTPUT_CONTRACT } from '../src/modules/proposalContract.js';
import { sealHoldout } from '../src/modules/holdout.js';
import { contentHash } from '../src/hash.js';
import { pinArmSpec } from '../src/modules/experimentArm.js';
import { showRsiProposal } from '../src/modules/rsi.js';
import { getProposal } from '../src/modules/proposal.js';
import { makeHarness, makeTempDir, registerAndRelease, sampleSpec, validInput, validOutput, type Harness } from './helpers.js';

// 第九阶段批次 9-2b（设计 V0.3 §13.5；TASK-462）：rsi run 三个入口。
//   - rsi run --proposal：只有 approved 的提案可开跑；独立性 / K 名额 / 双臂 dryRunSpec / --n 超代大小一律在落实验行之前拒绝，
//     提案行不动；已裁决 → 报告 + 结论回写（experimented）；实验行 failed → 提案仍是 approved；
//   - 基线臂 = 提案行登记的目标版本快照，提案臂 = 与 --from-proposal 同一个合并函数，制品哈希因此与 recordExperimentResult 同源；
//   - rsi run --null-control：校准集、两臂同一 Spec、kind = null_control、不占 K、不回写；
//   - rsi run --agent（编排别名）：证据 → 提案 → 闸 1 → 评审 → 实验，不前进即停并报告停在哪一步。

/** 值是普通对象（非 null、非数组）时按 Record<string, unknown> 使用；sampleSpec() 的返回类型里各字段都是 unknown */
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const WINDOW = { from: '2000-01-01T00:00:00.000Z', to: '2999-01-01T00:00:00.000Z' };
const text = (value: unknown): ProviderResponse => ({ kind: 'text', text: JSON.stringify(value), finishReason: 'end_turn', usage: null });
const DELEGATING = [{ toolId: 'task-delegate', riskLevel: 'L3', controlledFields: { targetWhitelist: ['x-agent'] } }];

interface Rig {
  h: Harness;
  repoRoot: string;
  db: ReturnType<typeof getDb>;
  /** 本用例开过的隔离 Runtime（均已随实验收尾关闭） */
  isolated: Runtime[];
}

function getDb(h: Harness) {
  return (h.rt as unknown as { db: import('better-sqlite3').Database }).db;
}

function makeRig(): Rig {
  const repoRoot = makeTempDir('rsi-repo');
  const h = makeHarness(undefined, repoRoot);
  registerAndRelease(h.rt, sampleSpec({ agentId: 'subject-agent' }));
  registerAndRelease(h.rt, sampleSpec({ agentId: 'proposer-agent', inputContract: PROPOSAL_INPUT_CONTRACT, outputContract: PROPOSAL_OUTPUT_CONTRACT }));
  registerAndRelease(h.rt, sampleSpec({ agentId: 'reviewer-agent', inputContract: REVIEW_INPUT_CONTRACT, outputContract: REVIEW_OUTPUT_CONTRACT }));
  const tasks = [0, 1, 2, 3].map((i) => ({ taskId: `hold-${i}`, input: { topic: `留出题 ${i}` } }));
  const from = path.join(repoRoot, 'tasks.json');
  writeFileSync(from, JSON.stringify(tasks));
  sealHoldout(repoRoot, { from, by: 'test', generation: 'gen-1' });
  mkdirSync(path.join(repoRoot, 'experiments/rsi/calibration'), { recursive: true });
  writeFileSync(path.join(repoRoot, 'experiments/rsi/calibration/tasks.json'), JSON.stringify(tasks.map((t) => ({ taskId: `cal-${t.taskId}`, input: t.input }))));
  return { h, repoRoot, db: getDb(h), isolated: [] };
}

/** 提供方按任务输入分流：提案文档 → 评审文档 → 实验臂（提案臂恒过契约；基线臂是否违约由 baselineFail 按题号决定；lastTaskIndex = 每臂最后一题的题号） */
function route(rig: Rig, over: { review?: Record<string, unknown>; patch?: Record<string, unknown>; baselineFail?: (index: number) => boolean; lastTaskIndex?: number } = {}): void {
  const baselineFail = over.baselineFail ?? (() => true);
  // 两臂依次整臂执行：基线臂的最后一题（题号 last）发射后，再来的请求都属提案臂
  const last = over.lastTaskIndex ?? 3;
  const phase = { proposed: false };
  vi.spyOn(rig.h.provider, 'chat').mockImplementation(async (req) => {
    const inputMessage = req.messages[req.messages.length - 1];
    if (inputMessage.role !== 'user') throw new Error('任务输入的最后一条消息应是 user 消息');
    const lastMessage = inputMessage.text;
    const input = JSON.parse(lastMessage) as Record<string, unknown>;
    if (input.evidencePath !== undefined) {
      return text({ targetAgentId: 'subject-agent', patch: { identity: { description: '改进后的描述' }, ...over.patch }, rationale: '证据显示描述含糊', expectedEffect: '成功率提升', evidenceRefs: ['aggregates.successRate'], targetVersionId: input.baseVersionId, baseSpecHash: input.baseSpecHash });
    }
    if (input.proposalJson !== undefined) return text({ proposalId: input.proposalId, verdict: 'approve', findings: [], ...over.review });
    const index = Number(/留出题 (\d+)/.exec(lastMessage)?.[1] ?? -1);
    if (!phase.proposed) {
      if (index === last) phase.proposed = true;
      return text(baselineFail(index) ? { summary: '', filesCovered: 3, verdict: 'ok' } : validOutput());
    }
    return text(validOutput());
  });
}

async function approvedProposal(rig: Rig, over: Parameters<typeof route>[1] = {}): Promise<string> {
  route(rig, over);
  await rig.h.rt.tasks.runTask(rig.h.rt.tasks.createTask('subject-agent', validInput, 'test'));
  const evidence = writeEvidencePack(buildEvidencePackFor(rig.h.rt, { agentId: 'subject-agent', window: WINDOW, repoRoot: rig.repoRoot }), rig.repoRoot);
  const p = await propose(rig.h.rt, { agent: 'proposer-agent', target: 'subject-agent', reviewer: 'reviewer-agent', evidence, by: 'test' });
  expect(p.status).toBe('drafted');
  expect((await validateProposal(rig.h.rt, { proposalId: p.proposalId, by: 'test' })).ok).toBe(true);
  await reviewProposal(rig.h.rt, { proposalId: p.proposalId, by: 'test' });
  return p.proposalId;
}

function contextOf(rig: Rig, over: { budget?: { maxModelCalls: number }; maxWallClockMs?: number; now?: () => number } = {}) {
  return {
    by: 'test',
    repoRoot: rig.repoRoot,
    openIsolated: (): IsolatedRuntime => {
      const rt = Runtime.withProvider(rig.h.provider, ['mock-model'], makeTempDir('rsi-iso'), rig.repoRoot);
      rt.startup('test');
      rig.isolated.push(rt);
      return { rt, close: () => rt.close() };
    },
    ...over,
  };
}

const rowsOf = (rig: Rig) => rig.db.prepare('SELECT runId, status, verdict, kind, kUsed, proposedSpecSha256 FROM experiment_run').all() as { runId: string; status: string; verdict: string | null; kind: string; kUsed: number | null; proposedSpecSha256: string }[];
const proposalOf = (rig: Rig, proposalId: string) => getProposal(rig.db, proposalId);

/** 每臂 200 题的代（gen-200）；基线臂 95% 过契约、提案臂全过 → 差值的 95% 区间下界 > 0，裁决才是 upheld（4 题的 gen-1 必然 underpowered） */
const BIG = 'gen-200';
const BIG_N = 200;
const MOSTLY_PASSING = { baselineFail: (index: number) => index % 20 === 0, lastTaskIndex: BIG_N - 1 };

function sealBig(rig: Rig): void {
  const from = path.join(rig.repoRoot, 'tasks-big.json');
  writeFileSync(from, JSON.stringify(Array.from({ length: BIG_N }, (_, i) => ({ taskId: `big-${i}`, input: { topic: `留出题 ${i}` } }))));
  sealHoldout(rig.repoRoot, { from, by: 'test', generation: BIG });
}

const REVIEW_CHECKLIST = ['tools', 'budgets', 'mission', 'approvalPolicy', 'contracts'].map((item) => ({ item, verdict: true }));

describe('WP9-2b rsi run --proposal', () => {
  it('已裁决：报告落盘、结论回写提案（experimented）、K 记 1', async () => {
    const rig = makeRig();
    sealBig(rig);
    const proposalId = await approvedProposal(rig, MOSTLY_PASSING);
    const r = await runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId, holdoutGenerationId: BIG });
    expect(r.status).toBe('judged');
    expect(r.result).toMatchObject({ nB: BIG_N, nP: BIG_N, sB: BIG_N - BIG_N / 20, sP: BIG_N, contractB: 0.95, contractP: 1, exhausted: false });
    expect(r.verdict).toBe('upheld');
    expect(r.reportPath).toBe(path.join(rig.repoRoot, RSI_REPORT_DIR, `rsi-${r.runId}.md`));
    expect(existsSync(r.reportPath)).toBe(true);
    expect(readFileSync(r.reportPath, 'utf8')).toContain(proposalId);
    expect(proposalOf(rig, proposalId)).toMatchObject({ status: 'experimented', experimentVerdict: 'upheld', experimentRunId: r.runId });
    expect(rowsOf(rig)).toEqual([expect.objectContaining({ runId: r.runId, status: 'judged', kind: 'admission', kUsed: 1 })]);
  }, 30_000);

  // ---------- R1 返修（TASK-462）----------

  it('R1 P1-① 已裁决报告逐字段写明裁决、留出集哈希、两臂 Spec 哈希、守卫指标与名额序号', async () => {
    const rig = makeRig();
    sealBig(rig);
    const proposalId = await approvedProposal(rig, MOSTLY_PASSING);
    const r = await runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId, holdoutGenerationId: BIG });
    const report = readFileSync(r.reportPath, 'utf8');
    expect(report).toContain('裁决 upheld');
    expect(report).toContain(`留出集哈希 ${r.result!.holdoutSha256}`);
    expect(report).toContain(`基线臂 ${r.result!.arms.baseline.specSha256}`);
    expect(report).toContain(`提案臂 ${r.result!.arms.proposed.specSha256}`);
    expect(report).toContain(`基线臂契约率 ${r.result!.contractB}，提案臂契约率 ${r.result!.contractP}`);
    expect(report).toContain(`基线臂平均模型调用 ${String(r.result!.meanCallsB)}，提案臂平均模型调用 ${String(r.result!.meanCallsP)}`);
    expect(report).toContain('是否耗尽 false');
    expect(report).toContain('名额序号 1');
    // 报告里的哈希与库里的实验行是同一组值
    const row = rig.db.prepare('SELECT baselineSpecSha256, proposedSpecSha256, holdoutSha256 FROM experiment_run WHERE runId = ?').get(r.runId) as Record<string, string>;
    expect(row).toEqual({ baselineSpecSha256: r.result!.arms.baseline.specSha256, proposedSpecSha256: r.result!.arms.proposed.specSha256, holdoutSha256: r.result!.holdoutSha256 });
  }, 30_000);

  it('R1 P1-① 空对照报告同样写全，名额序号标明不占 K', async () => {
    const rig = makeRig();
    const r = await runNullControl(rig.h.rt, { ...contextOf(rig), agentId: 'subject-agent', n: 4 });
    const report = readFileSync(r.reportPath, 'utf8');
    expect(report).toContain(`裁决 ${String(r.verdict)}`);
    expect(report).toContain(`留出集哈希 ${r.result!.holdoutSha256}`);
    expect(report).toContain('名额序号 不占（空对照）');
  });

  it('R1 P1-② 已裁决后提案回写失败 → 结果仍是 judged 并保留裁决，回写失败单独呈现，已裁决报告照常落盘', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    rig.db.exec("CREATE TRIGGER t_block_writeback BEFORE UPDATE OF status ON improvement_proposal WHEN NEW.status = 'experimented' BEGIN SELECT RAISE(ABORT, '回写被拒：提案表只读'); END");
    const r = await runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId });
    expect(r.status).toBe('judged');
    expect(r.verdict).not.toBe(null);
    expect(r.afterJudgeFailure).toEqual(expect.stringContaining('回写被拒：提案表只读'));
    expect(r.failureReason).toBe(null);
    expect(rowsOf(rig)).toEqual([expect.objectContaining({ runId: r.runId, status: 'judged', verdict: r.verdict })]);
    expect(readFileSync(r.reportPath, 'utf8')).toContain(`裁决 ${String(r.verdict)}`);
    expect(proposalOf(rig, proposalId).status).toBe('approved');
  });

  it('R1 P1-② 已裁决后报告落盘失败 → 结果仍是 judged，失败原因单独呈现并指明是报告', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    writeFileSync(path.join(rig.repoRoot, RSI_REPORT_DIR), '占位文件：报告目录被占');
    const r = await runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId });
    expect(r.status).toBe('judged');
    expect(r.afterJudgeFailure).toEqual(expect.stringContaining('报告'));
    expect(existsSync(r.reportPath)).toBe(false);
    expect(proposalOf(rig, proposalId).status).toBe('experimented');
  });

  it('R1 P1-② 无收尾失败时该字段为 null', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    const r = await runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId });
    expect(r.afterJudgeFailure).toBe(null);
  });

  it('制品哈希与 --from-proposal 同源：实验行 proposedSpecSha256 = 合并结果钉模型后的哈希；upheld 可注册，评审 --eval-id 所需齐备', async () => {
    const rig = makeRig();
    sealBig(rig);
    const proposalId = await approvedProposal(rig, MOSTLY_PASSING);
    const r = await runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId, holdoutGenerationId: BIG });
    const base = sampleSpec({ agentId: 'subject-agent' });
    // identity 的静态类型是 unknown：先确认是普通对象，再在它的基础上改 description
    const baseIdentity = isPlainRecord(base.identity) ? base.identity : {};
    const merged = { ...base, identity: { ...baseIdentity, description: '改进后的描述' } } as Record<string, unknown>;
    expect(rowsOf(rig)[0]).toMatchObject({ proposedSpecSha256: contentHash(pinArmSpec(merged, 'subject-agent', 'mock-model').pinned) });
    const registered = registerFromProposal(rig.h.rt, { proposalId, by: 'test' });
    expect(rig.h.rt.registry.listVersions('subject-agent').map((v) => v.versionId)).toContain(registered.versionId);
    expect(rig.h.rt.registry.getVersion(registered.versionId)).toMatchObject({ source: 'proposal', status: 'draft' });
    // 验收：--from-proposal 注册出的版本，拿本次实验行号即可通过 agent review --eval-id
    const reviewed = rig.h.rt.registry.review('subject-agent', registered.versionId, 'test', REVIEW_CHECKLIST, r.runId);
    expect(reviewed).toHaveProperty('diffAgainst');
    const reviewedVersion = rig.h.rt.registry.getVersion(registered.versionId);
    if (reviewedVersion === null) throw new Error('没有取到按提案注册出的版本');
    expect(reviewedVersion.status).toBe('reviewed');
  }, 30_000);

  it('缺省 --n = min(400, 代大小)：不加预算、不传 --n 时每臂取近代大小', async () => {
    expect(DEFAULT_ADMISSION_N).toBe(400);
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    const r = await runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId });
    expect(r.result).toMatchObject({ nB: 4, nP: 4, exhausted: false });
    expect(rowsOf(rig)).toHaveLength(1);
  });

  it('预算 1：基线臂发射 1 个任务后闸门关闭，行按预算耗尽裁决、计数记真实值', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    const r = await runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId, budget: { maxModelCalls: 1 } });
    expect(r.result).toMatchObject({ nB: 1, exhausted: true, verdict: 'inconclusive:budget_exhausted' });
    expect(proposalOf(rig, proposalId).experimentVerdict).toBe('inconclusive:budget_exhausted');
  });

  it('提案不存在的 id → 拒绝；显式 --n 超过代大小 → invalid_input，均不落实验行，提案仍是 approved', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    await expect(runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId: 'nope' })).rejects.toThrow();
    await expect(runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId, n: 5 })).rejects.toMatchObject({ name: 'ExperimentRunnerError', code: 'invalid_input' });
    expect(rowsOf(rig)).toEqual([]);
    expect(proposalOf(rig, proposalId).status).toBe('approved');
  });

  it('显式 --n 小于代大小：每臂只取前 n 个任务', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    const r = await runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId, n: 2 });
    expect(r.result).toMatchObject({ nB: 2, nP: 2, exhausted: false });
    expect(r.result!.arms.baseline.taskIds).toHaveLength(2);
    expect(r.result!.arms.proposed.taskIds).toHaveLength(2);
  });

  it('非 approved 的提案 → invalid_transition，不落实验行', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    rig.db.prepare("UPDATE improvement_proposal SET status = 'rejected' WHERE proposalId = ?").run(proposalId);
    await expect(runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId, n: 4 })).rejects.toMatchObject({ name: 'RsiError', code: 'invalid_transition' });
    expect(rowsOf(rig)).toEqual([]);
  });

  it('approved 之后提案者换了带 task-delegate 的新版本 → independence，不落实验行，提案仍是 approved', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    registerAndRelease(rig.h.rt, sampleSpec({ agentId: 'proposer-agent', inputContract: PROPOSAL_INPUT_CONTRACT, outputContract: PROPOSAL_OUTPUT_CONTRACT, tools: DELEGATING, extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } } }));
    await expect(runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId, n: 4 })).rejects.toMatchObject({ name: 'ExperimentRunnerError', code: 'independence' });
    expect(rowsOf(rig)).toEqual([]);
    expect(proposalOf(rig, proposalId).status).toBe('approved');
  });

  it('同代 K 名额已满 → k_exhausted，不落实验行', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    for (let i = 0; i < 3; i += 1) {
      startExperimentRun(rig.db, { baselineAgentVersionId: 'vb', proposedAgentVersionId: 'vp', holdoutGenerationId: 'gen-1', kMax: 3, modelName: 'mock-model', baselineSpecSha256: 'a'.repeat(64), proposedSpecSha256: 'b'.repeat(64), holdoutSha256: 'c'.repeat(64) });
    }
    await expect(runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId, n: 4 })).rejects.toMatchObject({ name: 'ExperimentRunnerError', code: 'k_exhausted' });
    expect(rowsOf(rig)).toHaveLength(3);
  });

  it('approved 之后环境漂移致提案臂 Spec 不再通过注册校验 → spec_rejected，不落实验行', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    rig.db.prepare('UPDATE improvement_proposal SET patch = ? WHERE proposalId = ?').run(JSON.stringify({ modelPolicy: { maxModelCalls: 0 } }), proposalId);
    await expect(runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId, n: 4 })).rejects.toMatchObject({ name: 'ExperimentRunnerError', code: 'spec_rejected' });
    expect(rowsOf(rig)).toEqual([]);
  });

  it('没有已封存的正式代且未指定 --holdout → not_found；显式 --holdout 可指定代', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    markDemo(rig);
    await expect(runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId, n: 4 })).rejects.toMatchObject({ name: 'RsiError', code: 'not_found' });
    const r = await runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId, n: 2, holdoutGenerationId: 'gen-1' });
    expect(r.status).toBe('judged');
    expect(r.result).toMatchObject({ nB: 2, nP: 2 });
  });

  it('实验行 failed：写失败报告并返回 failureReason，提案仍是 approved，不回写', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    const ctx = contextOf(rig);
    const open = ctx.openIsolated;
    let shown: IsolatedRuntime | null = null;
    const r = await runProposalExperiment(rig.h.rt, {
      ...ctx,
      openIsolated: () => {
        shown = open();
        vi.spyOn(shown.rt.tasks, 'createTask').mockImplementation(() => { throw new Error('任务写入失败：磁盘满'); });
        return shown;
      },
      proposalId,
      n: 4,
    });
    expect(r).toMatchObject({ status: 'failed', failureReason: expect.stringContaining('磁盘满'), verdict: null, result: null });
    expect(existsSync(r.reportPath)).toBe(true);
    expect(readFileSync(r.reportPath, 'utf8')).toContain('磁盘满');
    expect(rowsOf(rig)).toEqual([expect.objectContaining({ runId: r.runId, status: 'failed' })]);
    expect(proposalOf(rig, proposalId)).toMatchObject({ status: 'approved', experimentRunId: null });
  });

  it('墙钟上限：开跑后越限即停止发射，行按 budget_exhausted 收尾并照常回写', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    let now = 0;
    const tick = () => { now += 1000; return now; };
    const r = await runProposalExperiment(rig.h.rt, { ...contextOf(rig), proposalId, n: 4, maxWallClockMs: 1500, now: tick });
    expect(r.verdict).toBe('inconclusive:budget_exhausted');
    expect(r.result).toMatchObject({ exhausted: true });
    expect(proposalOf(rig, proposalId).experimentVerdict).toBe('inconclusive:budget_exhausted');
  });
});

/** 把 gen-1 的 manifest 改标为演示代（manifest 不参与封存哈希）：此后它不再作缺省留出集 */
function markDemo(rig: Rig): void {
  const manifest = path.join(rig.repoRoot, 'experiments/rsi/holdout/gen-1/manifest.json');
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), demo: true }));
}

describe('WP9-2b rsi run --null-control', () => {
  it('校准集、两臂同一 Spec、kind = null_control、不占 K、不回写任何提案', async () => {
    const rig = makeRig();
    const proposalId = await approvedProposal(rig);
    const before = proposalOf(rig, proposalId).status;
    const r = await runNullControl(rig.h.rt, { ...contextOf(rig), agentId: 'subject-agent', n: 4 });
    expect(r.status).toBe('judged');
    expect(r.result).toMatchObject({ kind: 'null_control', kUsed: null, nB: 4, nP: 4 });
    expect(r.result!.arms.baseline.specSha256).toBe(r.result!.arms.proposed.specSha256);
    expect(rowsOf(rig)).toEqual([expect.objectContaining({ kind: 'null_control', kUsed: null })]);
    expect(proposalOf(rig, proposalId).status).toBe(before);
    expect(existsSync(r.reportPath)).toBe(true);
  });

  it('缺省 --n = min(60, 校准集大小)', async () => {
    const rig = makeRig();
    expect(DEFAULT_NULL_CONTROL_N).toBe(60);
    const r = await runNullControl(rig.h.rt, { ...contextOf(rig), agentId: 'subject-agent' });
    expect(r.result).toMatchObject({ nB: 4, nP: 4 });
  });

  it('显式 --n 超过校准集大小 → invalid_input；校准集不少于 30 题时报告不记规模告警', async () => {
    const rig = makeRig();
    await expect(runNullControl(rig.h.rt, { ...contextOf(rig), agentId: 'subject-agent', n: 5 })).rejects.toMatchObject({ name: 'ExperimentRunnerError', code: 'invalid_input' });
    expect(rowsOf(rig)).toEqual([]);
    writeFileSync(
      path.join(rig.repoRoot, 'experiments/rsi/calibration/tasks.json'),
      JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ taskId: `cal-big-${i}`, input: { topic: `校准 ${i}` } }))),
    );
    const r = await runNullControl(rig.h.rt, { ...contextOf(rig), agentId: 'subject-agent', n: 1 });
    expect(r.status).toBe('judged');
    const report = readFileSync(r.reportPath, 'utf8');
    expect(report).toContain('校准集 30 题\n');
    expect(report).not.toContain('少于');
  });

  it('没有校准集 → HoldoutError not_found，不落实验行', async () => {
    const rig = makeRig();
    rmSync(path.join(rig.repoRoot, 'experiments/rsi/calibration/tasks.json'));
    await expect(runNullControl(rig.h.rt, { ...contextOf(rig), agentId: 'subject-agent' })).rejects.toMatchObject({ name: 'HoldoutError', code: 'not_found' });
    expect(rowsOf(rig)).toEqual([]);
  });
});

const CHAIN = { agentId: 'proposer-agent', target: 'subject-agent', reviewer: 'reviewer-agent', from: WINDOW.from, to: WINDOW.to };

/** 编排别名的前置：被评 Agent 跑过一条任务，证据包才有样本 */
async function seeded(rig: Rig, over: Parameters<typeof route>[1] = {}): Promise<void> {
  route(rig, over);
  await rig.h.rt.tasks.runTask(rig.h.rt.tasks.createTask('subject-agent', validInput, 'test'));
}

describe('WP9-2b rsi run --agent（编排别名）', () => {
  it('全链走通：证据 → 提案 → 闸 1 → 评审 → 实验，提案行落裁决', async () => {
    const rig = makeRig();
    sealBig(rig);
    await seeded(rig, MOSTLY_PASSING);
    const r = await runRsiChain(rig.h.rt, { ...contextOf(rig), ...CHAIN, holdoutGenerationId: BIG });
    expect(r).toMatchObject({ step: 'experiment', stopped: false, reason: null, run: { status: 'judged', verdict: 'upheld' } });
    expect(existsSync(r.evidencePath!)).toBe(true);
    expect(proposalOf(rig, r.proposalId!)).toMatchObject({ status: 'experimented', experimentVerdict: 'upheld' });
  }, 30_000);

  it('证据步失败（窗口非法）→ 停在 evidence，不建提案、不落实验行', async () => {
    const rig = makeRig();
    await seeded(rig);
    const r = await runRsiChain(rig.h.rt, { ...contextOf(rig), ...CHAIN, from: '昨天', n: 4 });
    expect(r).toMatchObject({ step: 'evidence', stopped: true, evidencePath: null, proposalId: null, run: null });
    expect(r.reason).toBeTruthy();
    expect(rig.db.prepare('SELECT COUNT(*) AS c FROM improvement_proposal').get()).toEqual({ c: 0 });
    expect(rowsOf(rig)).toEqual([]);
  });

  it('提案不前进（提案任务输出不合提案契约）→ 停在 propose', async () => {
    const rig = makeRig();
    await seeded(rig);
    vi.spyOn(rig.h.provider, 'chat').mockImplementation(async (req) => {
      const lastMessage = req.messages[req.messages.length - 1];
      if (lastMessage.role !== 'user') throw new Error('任务输入的最后一条消息应是 user 消息');
      const input = JSON.parse(lastMessage.text) as Record<string, unknown>;
      return text(input.evidencePath === undefined ? validOutput() : { targetAgentId: 'subject-agent' });
    });
    const r = await runRsiChain(rig.h.rt, { ...contextOf(rig), ...CHAIN, n: 4 });
    expect(r).toMatchObject({ step: 'propose', stopped: true, proposalId: expect.any(String), run: null });
    expect(r.reason).toContain('提案未生成');
    expect(existsSync(r.evidencePath!)).toBe(true);
    // R1 P2-①：invalid 的提案已落库，返回的提案号须能经 rsi show 读到该提案与未通过原因
    const shown = showRsiProposal(rig.h.rt, r.proposalId!);
    expect(shown.proposal).toMatchObject({ proposalId: r.proposalId, status: 'invalid' });
    expect(String(shown.proposal.invalidReason)).not.toBe('');
  });

  it('R1 P1-③ 闸 1 内部抛异常（校验器故障）→ 停在 validate 并带回异常原因，不逃出编排链，不落实验行', async () => {
    const rig = makeRig();
    await seeded(rig);
    vi.spyOn(rig.h.rt.registry, 'dryRunSpec').mockImplementation(() => { throw new Error('injected validator failure'); });
    const r = await runRsiChain(rig.h.rt, { ...contextOf(rig), ...CHAIN, n: 4 });
    expect(r).toMatchObject({ step: 'validate', stopped: true, proposalId: expect.any(String), run: null });
    expect(r.reason).toContain('injected validator failure');
    expect(rowsOf(rig)).toEqual([]);
  });

  it('R1 P1-② 实验已裁决但提案回写失败 → 编排停在 experiment 并带回该原因，run 仍是 judged', async () => {
    const rig = makeRig();
    await seeded(rig);
    rig.db.exec("CREATE TRIGGER t_block_writeback BEFORE UPDATE OF status ON improvement_proposal WHEN NEW.status = 'experimented' BEGIN SELECT RAISE(ABORT, '回写被拒：提案表只读'); END");
    const r = await runRsiChain(rig.h.rt, { ...contextOf(rig), ...CHAIN, n: 4 });
    expect(r).toMatchObject({ step: 'experiment', stopped: true, reason: expect.stringContaining('回写被拒：提案表只读'), run: { status: 'judged', verdict: expect.any(String) } });
    expect(r.run!.afterJudgeFailure).toEqual(expect.stringContaining('回写被拒：提案表只读'));
    expect(existsSync(r.run!.reportPath)).toBe(true);
    expect(proposalOf(rig, r.proposalId!).status).toBe('approved');
  });

  it('闸 1 不通过（合并后的 Spec 未过注册校验）→ 停在 validate', async () => {
    const rig = makeRig();
    await seeded(rig, { patch: { modelPolicy: { allowedModels: ['not-in-whitelist'] } } });
    const r = await runRsiChain(rig.h.rt, { ...contextOf(rig), ...CHAIN, n: 4 });
    expect(r).toMatchObject({ step: 'validate', stopped: true, proposalId: expect.any(String), run: null, reason: expect.any(String) });
    expect(r.reason).toContain('modelPolicy.allowedModels');
    expect(rowsOf(rig)).toEqual([]);
  });

  it('评审驳回 → 停在 review，提案行 rejected', async () => {
    const rig = makeRig();
    await seeded(rig);
    route(rig, { review: { verdict: 'reject', findings: [{ item: 'evidenceSupport', severity: 'blocker', note: '证据不足' }] } });
    const r = await runRsiChain(rig.h.rt, { ...contextOf(rig), ...CHAIN, n: 4 });
    expect(r).toMatchObject({ step: 'review', stopped: true, run: null });
    expect(r.reason).toContain('证据不足');
    expect(proposalOf(rig, r.proposalId!).status).toBe('rejected');
    expect(rowsOf(rig)).toEqual([]);
  });

  it('某步抛出无原因码的普通错误（控制库只读）→ 停在该步并原样带回消息', async () => {
    const rig = makeRig();
    await seeded(rig);
    vi.spyOn(rig.h.rt.tasks, 'createTask').mockImplementation(() => { throw new Error('控制库只读'); });
    const r = await runRsiChain(rig.h.rt, { ...contextOf(rig), ...CHAIN, n: 4 });
    expect(r).toMatchObject({ step: 'propose', stopped: true, reason: '控制库只读', proposalId: null, run: null });
    expect(existsSync(r.evidencePath!)).toBe(true);
    expect(rowsOf(rig)).toEqual([]);
  });

  it('评审任务输出不合评审契约 → 停在 review 并带回原因码，不落实验行', async () => {
    const rig = makeRig();
    vi.spyOn(rig.h.provider, 'chat').mockImplementation(async (req) => {
      const lastMessage = req.messages[req.messages.length - 1];
      if (lastMessage.role !== 'user') throw new Error('任务输入的最后一条消息应是 user 消息');
      const input = JSON.parse(lastMessage.text) as Record<string, unknown>;
      if (input.evidencePath !== undefined) {
        return text({ targetAgentId: 'subject-agent', patch: { identity: { description: '改进后的描述' } }, rationale: '证据显示描述含糊', expectedEffect: '成功率提升', evidenceRefs: ['aggregates.successRate'], targetVersionId: input.baseVersionId, baseSpecHash: input.baseSpecHash });
      }
      if (input.proposalJson !== undefined) return text({ proposalId: input.proposalId, verdict: 'approve', findings: [{ item: 'bogus', severity: 'info', note: 'x' }] });
      return text(validOutput());
    });
    await rig.h.rt.tasks.runTask(rig.h.rt.tasks.createTask('subject-agent', validInput, 'test'));
    const r = await runRsiChain(rig.h.rt, { ...contextOf(rig), ...CHAIN, n: 4 });
    expect(r).toMatchObject({ step: 'review', stopped: true, run: null, proposalId: expect.any(String) });
    expect(r.reason).toContain('review_task_failed');
    expect(rowsOf(rig)).toEqual([]);
  });

  it('实验行 failed（隔离库任务写入失败）→ 停在 experiment，带回已落盘的失败报告，提案仍是 approved', async () => {
    const rig = makeRig();
    await seeded(rig);
    const ctx = contextOf(rig);
    const open = ctx.openIsolated;
    const r = await runRsiChain(rig.h.rt, {
      ...ctx,
      ...CHAIN,
      n: 4,
      openIsolated: () => {
        const iso = open();
        vi.spyOn(iso.rt.tasks, 'createTask').mockImplementation(() => { throw new Error('任务写入失败：磁盘满'); });
        return iso;
      },
    });
    expect(r).toMatchObject({ step: 'experiment', stopped: true, run: { status: 'failed' }, proposalId: expect.any(String) });
    expect(r.reason).toContain('磁盘满');
    expect(existsSync(r.run!.reportPath)).toBe(true);
    expect(proposalOf(rig, r.proposalId!)).toMatchObject({ status: 'approved', experimentRunId: null });
  });

  it('实验开跑前被拒（K 名额已满）→ 停在 experiment 并带原因码，提案行保持 approved', async () => {
    const rig = makeRig();
    await seeded(rig);
    for (let i = 0; i < 3; i += 1) {
      startExperimentRun(rig.db, { baselineAgentVersionId: 'vb', proposedAgentVersionId: 'vp', holdoutGenerationId: 'gen-1', kMax: 3, modelName: 'mock-model', baselineSpecSha256: 'a'.repeat(64), proposedSpecSha256: 'b'.repeat(64), holdoutSha256: 'c'.repeat(64) });
    }
    const r = await runRsiChain(rig.h.rt, { ...contextOf(rig), ...CHAIN, n: 4 });
    expect(r).toMatchObject({ step: 'experiment', stopped: true, run: null, proposalId: expect.any(String) });
    expect(r.reason).toContain('k_exhausted');
    expect(proposalOf(rig, r.proposalId!).status).toBe('approved');
  });
});
