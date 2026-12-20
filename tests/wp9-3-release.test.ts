import { beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type DatabaseType from 'better-sqlite3';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { Runtime } from '../src/runtime.js';
import { contentHash, uuid } from '../src/hash.js';
import { buildAgentReport } from '../src/modules/report.js';
import { pinArmSpec } from '../src/modules/experimentArm.js';
import { judgeExperimentRun, startExperimentRun } from '../src/modules/experimentRun.js';
import { getProposal } from '../src/modules/proposal.js';
import { PROPOSAL_INPUT_CONTRACT, PROPOSAL_OUTPUT_CONTRACT, REVIEW_INPUT_CONTRACT, REVIEW_OUTPUT_CONTRACT } from '../src/modules/proposalContract.js';
import { writeEvidencePack } from '../src/modules/evidencePack.js';
import { baseSpecOf, buildEvidencePackFor, mergedSpecOf, propose, recordExperimentResult, registerFromProposal, reviewProposal, validateProposal } from '../src/modules/rsi.js';
import { retryWriteback } from '../src/modules/rsiRun.js';
import { assertNoUnknownCommandFlags, CLI_COMMAND_FLAGS } from '../src/cliFlags.js';
import { DemoChatProvider } from '../src/providers/demoChat.js';
import { makeHarness, makeTempDir, registerAndRelease, sampleSpec, validInput, validOutput, validationDepsOf, type Harness } from './helpers.js';

// 第九阶段批次 9-3（设计 V0.3 §13.7–§13.8；TASK-463）：发布闭环——
//   - canary 自动标记：agent report 补只读结论（转正判据是否满足 / 不满足时的回滚建议），不自动 promote 或 rollback；
//   - 审计事件 version_released / version_promoted / version_rollback 载荷带 proposalId（版本来源为提案时带出，其它来源 null）；
//   - 已裁决实验回写失败的单独重试：只重试提案行回写，不重跑实验、不占名额。
// 人工发布门不变：release / canary / promote / rollback 仍只由操作者经 CLI 触发。

type Db = DatabaseType.Database;
const CHECKLIST = ['tools', 'budgets', 'mission', 'approvalPolicy', 'contracts'].map((item) => ({ item, verdict: true }));
const WINDOW = { from: '2000-01-01T00:00:00.000Z', to: '2999-01-01T00:00:00.000Z' };
const RELEASE_EVENTS = ['version_released', 'version_promoted', 'version_rollback'];
const PATCH = { identity: { description: '改进后的描述' } };
const JUDGED = { sB: 320, nB: 400, sP: 360, nP: 400, contractB: 1, contractP: 1, meanCallsB: 2, meanCallsP: 2, durationMs: 1, modelCalls: 1600 };

function dbOf(rt: Runtime): Db {
  return (rt as unknown as { db: Db }).db;
}

function releaseEvents(db: Db): { eventType: string; agentVersionId: string; payload: Record<string, unknown> }[] {
  const rows = db
    .prepare(`SELECT eventType, agentVersionId, payload FROM audit_events WHERE eventType IN (${RELEASE_EVENTS.map(() => '?').join(',')}) ORDER BY rowid`)
    .all(...RELEASE_EVENTS) as { eventType: string; agentVersionId: string; payload: string }[];
  return rows.map((r) => ({ eventType: r.eventType, agentVersionId: r.agentVersionId, payload: JSON.parse(r.payload) as Record<string, unknown> }));
}

// ---------- 第 1 项：canary 自动标记 ----------

const validJson = JSON.stringify(validOutput());

/** 灰度基座：v1 Released（current）+ v2 Released --no-pointer，再设 v2 为灰度版本 */
function canaryHarness(agentId: string): { h: Harness; v1: string; v2: string } {
  const h = makeHarness([], process.cwd(), { dispatchRoll: () => 0 });
  const v1 = h.rt.registry.registerSpec(sampleSpec({ agentId }), 'a', validationDepsOf(h.rt));
  h.rt.registry.release(agentId, v1, 'a');
  const v2 = h.rt.registry.registerSpec(sampleSpec({ agentId, modelPolicy: { maxModelCalls: 11, maxTokens: 100000 } }), 'a', validationDepsOf(h.rt));
  h.rt.registry.release(agentId, v2, 'a', { noPointer: true });
  return { h, v1, v2 };
}

async function runTasks(h: Harness, agentId: string, outputs: string[]): Promise<void> {
  for (const text of outputs) {
    h.provider.script.push({ kind: 'text', text });
    await h.rt.tasks.runTask(h.rt.tasks.createTask(agentId, validInput, 't'));
  }
}

/** 样本已足却跌破阈值的灰度基座：v1 = stable（current），v2 = 灰度，灰度侧 20 条契约失败任务 */
async function belowThresholdHarness(agentId: string): Promise<{ h: Harness; v1: string; v2: string }> {
  const rig = canaryHarness(agentId);
  await runTasks(rig.h, agentId, [validJson]);
  rig.h.rt.registry.canarySet(agentId, rig.v2, 100, 'op');
  const failing = JSON.stringify({ broken: true });
  // 契约失败的任务每条消费 3 次模型应答（重试到上限；同 governance.test 的 below-threshold 夹具）
  for (let i = 0; i < 20; i++) {
    rig.h.provider.script.push({ kind: 'text', text: failing }, { kind: 'text', text: failing }, { kind: 'text', text: failing });
    await rig.h.rt.tasks.runTask(rig.h.rt.tasks.createTask(agentId, validInput, 't'));
  }
  return rig;
}

describe('WP9-3 canary 自动标记（agent report 只读结论）', () => {
  it('转正判据满足 → promoteMet=true、不建议回滚；报告不自动转正', async () => {
    const { h, v1, v2 } = canaryHarness('mk-a');
    await runTasks(h, 'mk-a', [validJson]);
    h.rt.registry.canarySet('mk-a', v2, 100, 'op');
    await runTasks(h, 'mk-a', Array.from({ length: 25 }, () => validJson));

    const report = buildAgentReport(dbOf(h.rt), 'mk-a');
    expect(report.promoteCriteria.status).toBe('promote-recommended');
    expect(report.canaryMark).toMatchObject({ promoteMet: true, rollbackRecommended: false });
    expect(report.canaryMark.advice).toContain('shanhai agent promote mk-a');
    // 只给结论：当前指针未动，也没有 version_promoted / version_rollback 事件
    expect(h.rt.registry.getPointer('mk-a')).toBe(v1);
    expect(releaseEvents(dbOf(h.rt)).map((e) => e.eventType)).toEqual(['version_released', 'version_released']);
  });

  it('样本已足却跌破阈值 → promoteMet=false、rollbackRecommended=true，建议先撤灰度', async () => {
    const { h, v1 } = await belowThresholdHarness('mk-b');

    const report = buildAgentReport(dbOf(h.rt), 'mk-b');
    expect(report.promoteCriteria.status).toBe('below-threshold');
    expect(report.canaryMark).toMatchObject({ promoteMet: false, rollbackRecommended: true });
    expect(report.canaryMark.advice).toContain('shanhai agent canary clear mk-b');
    // R1 裁决口径：撤灰度即止损；回滚命令只在还需要把 current 切到另一个 Released 版本时才出现
    expect(report.canaryMark.advice).toContain('仅当');
    expect(report.canaryMark.advice).toContain('shanhai agent rollback mk-b');
    expect(report.canaryMark.advice).not.toContain('再由操作者回滚');
    // 只给建议：灰度指针与当前指针都未动
    expect(h.rt.registry.getPointer('mk-b')).toBe(v1);
    expect(releaseEvents(dbOf(h.rt)).map((e) => e.eventType)).toEqual(['version_released', 'version_released']);
  });

  it('R1 执行型回归：按 below-threshold 建议撤灰度后流量回到 stable，对 stable 回滚被拒（建议不再含这一步）', async () => {
    const { h, v1 } = await belowThresholdHarness('mk-e');
    const report = buildAgentReport(dbOf(h.rt), 'mk-e');
    expect(report.promoteCriteria.status).toBe('below-threshold');
    expect(report.canaryMark).toMatchObject({ promoteMet: false, rollbackRecommended: true });
    expect(report.canaryMark.advice).toContain('shanhai agent canary clear mk-e');
    expect(report.canaryMark.advice).toContain('仅当');
    expect(report.canaryMark.advice).not.toContain('再由操作者回滚');

    // 按建议执行：canary clear —— current 从未离开 stable，撤灰度即止损完成
    h.rt.registry.canaryClear('mk-e', 'op');
    expect(h.rt.registry.getPointer('mk-e')).toBe(v1);
    expect(h.rt.registry.getCanary('mk-e')).toEqual({ canaryVersionId: null, canaryWeight: 0 });
    // 此时对 stable（= current）执行 rollback 被指针守卫拒绝——建议里不再包含这一步
    expect(() => h.rt.registry.rollback('mk-e', v1, 'op')).toThrow(/rollback 目标即当前指针目标/);
    expect(h.rt.registry.getPointer('mk-e')).toBe(v1);
    // 撤灰度后没有灰度进行中，报告不再给出建议；全程未产生发布 / 转正 / 回滚事件
    expect(buildAgentReport(dbOf(h.rt), 'mk-e').canaryMark).toEqual({ promoteMet: false, rollbackRecommended: false, advice: null });
    expect(releaseEvents(dbOf(h.rt)).map((e) => e.eventType)).toEqual(['version_released', 'version_released']);
  });

  it('样本不足 → 既不建议转正也不建议回滚（系统不假装给了答案）', async () => {
    const { h, v2 } = canaryHarness('mk-c');
    h.rt.registry.canarySet('mk-c', v2, 100, 'op');
    await runTasks(h, 'mk-c', [JSON.stringify({ broken: true }), JSON.stringify({ broken: true }), JSON.stringify({ broken: true })]);

    const report = buildAgentReport(dbOf(h.rt), 'mk-c');
    expect(report.promoteCriteria.status).toBe('insufficient-sample');
    expect(report.canaryMark).toMatchObject({ promoteMet: false, rollbackRecommended: false });
    expect(report.canaryMark.advice).toContain('样本不足');
  });

  it('无灰度进行中 → 两项均为 false，建议为空', () => {
    const h = makeHarness();
    registerAndRelease(h.rt, sampleSpec({ agentId: 'mk-d' }));
    const report = buildAgentReport(dbOf(h.rt), 'mk-d');
    expect(report.promoteCriteria.status).toBe('no-canary');
    expect(report.canaryMark).toEqual({ promoteMet: false, rollbackRecommended: false, advice: null });
  });
});

// ---------- 提案链夹具（第 2、3 项与 CLI 子进程共用） ----------

interface RsiRig {
  rt: Runtime;
  db: Db;
  repo: string;
  model: string;
  targetVersionId: string;
  /** 模型脚本提供方用：把下一步应答排进队列；演示提供方不需要 */
  push(text: string): void;
}

function mockRig(): RsiRig {
  const h = makeHarness();
  const targetVersionId = registerAndRelease(h.rt, sampleSpec({ agentId: 'subject-agent' }));
  registerAndRelease(h.rt, sampleSpec({ agentId: 'proposer-agent', inputContract: PROPOSAL_INPUT_CONTRACT, outputContract: PROPOSAL_OUTPUT_CONTRACT }));
  registerAndRelease(h.rt, sampleSpec({ agentId: 'reviewer-agent', inputContract: REVIEW_INPUT_CONTRACT, outputContract: REVIEW_OUTPUT_CONTRACT }));
  return { rt: h.rt, db: dbOf(h.rt), repo: path.join(h.dataDir, 'repo'), model: 'mock-model', targetVersionId, push: (text) => h.provider.script.push({ kind: 'text', text }) };
}

function demoRig(): RsiRig {
  const dataDir = makeTempDir('wp93-cli-data');
  const repoRoot = makeTempDir('wp93-cli-repo');
  const rt = Runtime.withProvider(new DemoChatProvider(), ['demo-chat'], dataDir, repoRoot);
  rt.startup('test');
  const policy = { allowedModels: ['demo-chat'] };
  const targetVersionId = registerAndRelease(rt, sampleSpec({ agentId: 'subject-agent', modelPolicy: policy }));
  registerAndRelease(rt, sampleSpec({ agentId: 'proposer-agent', modelPolicy: policy, inputContract: PROPOSAL_INPUT_CONTRACT, outputContract: PROPOSAL_OUTPUT_CONTRACT }));
  registerAndRelease(rt, sampleSpec({ agentId: 'reviewer-agent', modelPolicy: policy, inputContract: REVIEW_INPUT_CONTRACT, outputContract: REVIEW_OUTPUT_CONTRACT }));
  return { rt, db: dbOf(rt), repo: repoRoot, model: 'demo-chat', targetVersionId, push: () => {} };
}

/** 提案走到 approved：取证 → 提案 → 闸 1 → 评审 approve */
async function approvedProposal(rig: RsiRig): Promise<string> {
  rig.push(validJson);
  await rig.rt.tasks.runTask(rig.rt.tasks.createTask('subject-agent', validInput, 'test'));
  const evidence = writeEvidencePack(buildEvidencePackFor(rig.rt, { agentId: 'subject-agent', versionId: rig.targetVersionId, window: WINDOW }), rig.repo);
  rig.push(JSON.stringify({
    targetAgentId: 'subject-agent', targetVersionId: rig.targetVersionId, baseSpecHash: contentHash(sampleSpec({ agentId: 'subject-agent' })),
    patch: PATCH, rationale: '证据显示描述含糊', expectedEffect: '成功率提升', evidenceRefs: ['aggregates.successRate'],
  }));
  const { proposalId } = await propose(rig.rt, { agent: 'proposer-agent', target: 'subject-agent', reviewer: 'reviewer-agent', evidence, by: 'test' });
  await validateProposal(rig.rt, { proposalId, by: 'test' });
  rig.push(JSON.stringify({ proposalId, verdict: 'approve', findings: [] }));
  await reviewProposal(rig.rt, { proposalId, by: 'test' });
  return proposalId;
}

/** 一条已裁决 upheld 的准入实验行，制品哈希与本提案的合并结果绑定 */
function judgedAdmissionRun(rig: RsiRig, proposalId: string): string {
  const merged = mergedSpecOf(getProposal(rig.db, proposalId), baseSpecOf(rig.rt, 'subject-agent', rig.targetVersionId));
  const { runId } = startExperimentRun(rig.db, {
    baselineAgentVersionId: rig.targetVersionId, proposedAgentVersionId: 'vp', holdoutGenerationId: uuid(), kMax: 3,
    modelName: rig.model, baselineSpecSha256: 'a'.repeat(64), proposedSpecSha256: contentHash(pinArmSpec(merged, 'subject-agent', rig.model).pinned), holdoutSha256: 'c'.repeat(64),
  });
  judgeExperimentRun(rig.db, runId, JUDGED);
  return runId;
}

/** 回写并注册出提案来源版本，再把提案链的评审过掉（--eval-id 即上面那条实验） */
function registeredProposalVersion(rig: RsiRig, proposalId: string, runId: string): string {
  recordExperimentResult(rig.rt, { proposalId, runId, by: 'test' });
  const { versionId } = registerFromProposal(rig.rt, { proposalId, by: 'alice' });
  rig.rt.registry.review('subject-agent', versionId, 'rev', CHECKLIST, runId);
  return versionId;
}

// ---------- 第 2 项：审计事件带 proposalId ----------

describe('WP9-3 审计事件带 proposalId', () => {
  it('提案来源版本：version_released / version_promoted / version_rollback 载荷带出 proposalId', async () => {
    const rig = mockRig();
    const proposalId = await approvedProposal(rig);
    const versionId = registeredProposalVersion(rig, proposalId, judgedAdmissionRun(rig, proposalId));
    rig.rt.registry.release('subject-agent', versionId, 'op', { noPointer: true });
    rig.rt.registry.canarySet('subject-agent', versionId, 50, 'op');
    rig.rt.registry.promote('subject-agent', 'op');
    rig.rt.registry.rollback('subject-agent', rig.targetVersionId, 'op');
    rig.rt.registry.rollback('subject-agent', versionId, 'op');

    const events = releaseEvents(rig.db).filter((e) => e.agentVersionId === versionId);
    expect(events.map((e) => e.eventType)).toEqual(['version_released', 'version_promoted', 'version_rollback']);
    for (const e of events) expect(e.payload.proposalId).toBe(proposalId);
    // 既有载荷字段不变
    expect(events[0].payload).toMatchObject({ agentId: 'subject-agent', versionId, noPointer: true });
    expect(events[1].payload).toMatchObject({ agentId: 'subject-agent', versionId });
    expect(events[2].payload).toMatchObject({ agentId: 'subject-agent', versionId, operator: 'op' });
  });

  it('非提案来源版本：三类事件载荷 proposalId 记 null（不缺省、不串号）', async () => {
    const rig = mockRig();
    const proposalId = await approvedProposal(rig);
    const versionId = registeredProposalVersion(rig, proposalId, judgedAdmissionRun(rig, proposalId));
    rig.rt.registry.release('subject-agent', versionId, 'op', { noPointer: true });
    rig.rt.registry.canarySet('subject-agent', versionId, 50, 'op');
    rig.rt.registry.promote('subject-agent', 'op');
    rig.rt.registry.rollback('subject-agent', rig.targetVersionId, 'op');

    const plain = releaseEvents(rig.db).filter((e) => e.agentVersionId === rig.targetVersionId);
    // v1 的 version_released（注册发布）与退回 v1 的 version_rollback
    expect(plain.map((e) => e.eventType)).toEqual(['version_released', 'version_rollback']);
    for (const e of plain) expect(e.payload.proposalId).toBeNull();
  });
});

// ---------- 第 3 项：回写重试 ----------

describe('WP9-3 回写重试 retryWriteback（不重跑实验、不占名额）', () => {
  it('触发器拦住回写 → 失败带回原因、提案保持 approved；解除后重试 → experimented，实验行数不变', async () => {
    const rig = mockRig();
    const proposalId = await approvedProposal(rig);
    const runId = judgedAdmissionRun(rig, proposalId);
    const runsBefore = (rig.db.prepare('SELECT COUNT(*) AS c FROM experiment_run').get() as { c: number }).c;

    // 故障注入：提案表拒写 experimented（模拟 rsi run 已裁决后回写失败）
    rig.db.exec("CREATE TRIGGER t_block_writeback BEFORE UPDATE OF status ON improvement_proposal WHEN NEW.status = 'experimented' BEGIN SELECT RAISE(ABORT, '回写被拒：提案表只读'); END");
    const failed = retryWriteback(rig.rt, { proposalId, runId, by: 'ops' });
    expect(failed).toMatchObject({ ok: false, proposalId, runId, proposalStatus: 'approved', alreadyWritten: false });
    expect(failed.afterJudgeFailure).toContain('回写被拒：提案表只读');
    expect(getProposal(rig.db, proposalId).status).toBe('approved');

    rig.db.exec('DROP TRIGGER t_block_writeback');
    const done = retryWriteback(rig.rt, { proposalId, runId, by: 'ops' });
    expect(done).toMatchObject({ ok: true, proposalId, runId, proposalStatus: 'experimented', afterJudgeFailure: null, alreadyWritten: false });
    expect(getProposal(rig.db, proposalId)).toMatchObject({ status: 'experimented', experimentRunId: runId, experimentVerdict: 'upheld' });
    expect((rig.db.prepare('SELECT COUNT(*) AS c FROM experiment_run').get() as { c: number }).c).toBe(runsBefore);

    // 已回写 → 幂等：不报错、不重复迁移
    expect(retryWriteback(rig.rt, { proposalId, runId, by: 'ops' })).toMatchObject({ ok: true, proposalStatus: 'experimented', afterJudgeFailure: null, alreadyWritten: true });
    expect(getProposal(rig.db, proposalId).steps.filter((s) => s.step === 'experimented')).toHaveLength(1);
  });

  it('前置拒绝原样抛出：提案不存在 → not_found；实验与本提案不绑定 → invalid_experiment', async () => {
    const rig = mockRig();
    await expect(async () => retryWriteback(rig.rt, { proposalId: 'nope', runId: 'r', by: 'ops' })).rejects.toMatchObject({ code: 'not_found' });
    const proposalId = await approvedProposal(rig);
    const { runId } = startExperimentRun(rig.db, {
      baselineAgentVersionId: rig.targetVersionId, proposedAgentVersionId: 'vp', holdoutGenerationId: uuid(), kMax: 3,
      modelName: rig.model, baselineSpecSha256: 'a'.repeat(64), proposedSpecSha256: 'f'.repeat(64), holdoutSha256: 'c'.repeat(64),
    });
    judgeExperimentRun(rig.db, runId, JUDGED);
    await expect(async () => retryWriteback(rig.rt, { proposalId, runId, by: 'ops' })).rejects.toMatchObject({ code: 'invalid_experiment' });
    expect(getProposal(rig.db, proposalId).status).toBe('approved');
  });
});

// ---------- CLI 接线与真实子进程出口 ----------

describe('WP9-3 CLI 接线（rsi writeback）', () => {
  const cliSrc = readFileSync(path.resolve(__dirname, '..', 'src', 'cli.ts'), 'utf8');

  it('旗标白名单登记；未知旗标 fail-fast', () => {
    expect(CLI_COMMAND_FLAGS['rsi writeback']).toEqual({ valueFlags: ['--run'], boolFlags: [] });
    expect(() => assertNoUnknownCommandFlags('rsi', 'writeback', ['p-1', '--run', 'r-1', '--by', 'ops'])).not.toThrow();
    expect(() => assertNoUnknownCommandFlags('rsi', 'writeback', ['p-1', '--run', 'r-1', '--retry'])).toThrow(/--retry/);
  });

  it('usage 列出 rsi writeback；cli.ts 调 retryWriteback', () => {
    expect(cliSrc).toContain('shanhai rsi writeback <proposalId> --run <runId> [--by <who>]');
    expect(cliSrc).toMatch(/sub === 'writeback'[\s\S]*retryWriteback\(/);
  });
});

interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

let cliBundle = '';
beforeAll(async () => {
  cliBundle = path.join(makeTempDir('wp93-cli-bundle'), 'cli.cjs');
  // 把真实 CLI 入口打包为单文件 CJS（先例：tests/wp9-2b-cli.test.ts）
  await build({ entryPoints: [path.resolve('src/cli.ts')], outfile: cliBundle, bundle: true, platform: 'node', format: 'cjs', target: 'node22', packages: 'external', logLevel: 'silent' });
}, 60_000);

describe('WP9-3 rsi writeback 的真实子进程出口', () => {
  it('回写仍被拦 → ok=false、退出码 1、带回原因；解除后 → ok=true、退出码 0；再跑一次幂等', async () => {
    const rig = demoRig();
    const proposalId = await approvedProposal(rig);
    const runId = judgedAdmissionRun(rig, proposalId);
    const dbPath = rig.db.name; // 关库前取库文件路径
    rig.rt.close();
    const trigger = "CREATE TRIGGER t_block_writeback BEFORE UPDATE OF status ON improvement_proposal WHEN NEW.status = 'experimented' BEGIN SELECT RAISE(ABORT, '回写被拒：提案表只读'); END";
    const control = new Database(dbPath);
    control.exec(trigger);
    const configFile = path.join(path.dirname(dbPath), 'config.json');
    writeFileSync(configFile, JSON.stringify({ providers: { demo: { models: ['demo-chat'] } } }));
    const run = (args: string[]): CliRun => {
      const env = { ...process.env, NODE_PATH: path.resolve('node_modules'), SHANHAI_DATA_DIR: path.dirname(dbPath), SHANHAI_CONFIG: configFile };
      const r = spawnSync(process.execPath, [cliBundle, ...args], { cwd: rig.repo, env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
      return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    };
    const statusOf = (): string => (control.prepare('SELECT status FROM improvement_proposal WHERE proposalId = ?').get(proposalId) as { status: string }).status;

    const blocked = run(['rsi', 'writeback', proposalId, '--run', runId, '--by', 'ops']);
    const out1 = JSON.parse(blocked.stdout) as { ok: boolean; afterJudgeFailure: string | null; proposalStatus: string };
    expect(blocked.code, JSON.stringify({ out: out1, err: blocked.stderr })).toBe(1);
    expect(out1).toMatchObject({ ok: false, proposalStatus: 'approved' });
    expect(out1.afterJudgeFailure).toContain('回写被拒：提案表只读');
    expect(statusOf()).toBe('approved');

    control.exec('DROP TRIGGER t_block_writeback');
    const recovered = run(['rsi', 'writeback', proposalId, '--run', runId, '--by', 'ops']);
    const out2 = JSON.parse(recovered.stdout) as { ok: boolean; afterJudgeFailure: string | null; proposalStatus: string };
    expect(recovered.code, JSON.stringify({ out: out2, err: recovered.stderr })).toBe(0);
    expect(out2).toMatchObject({ ok: true, proposalStatus: 'experimented', afterJudgeFailure: null });
    expect(statusOf()).toBe('experimented');

    const again = run(['rsi', 'writeback', proposalId, '--run', runId, '--by', 'ops']);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({ ok: true, proposalStatus: 'experimented', alreadyWritten: true });
    control.close();
  }, 120_000);
});
