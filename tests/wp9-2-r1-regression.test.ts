import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { build } from 'esbuild';
import type Database from 'better-sqlite3';
import { DemoChatProvider } from '../src/providers/demoChat.js';
import { Runtime } from '../src/runtime.js';
import { contentHash, uuid } from '../src/hash.js';
import { pinArmSpec } from '../src/modules/experimentArm.js';
import { judgeExperimentRun, startExperimentRun } from '../src/modules/experimentRun.js';
import { buildEvidencePack, latencyPercentilesMs, resolveEvidencePackFile, writeEvidencePack, type EvidencePack } from '../src/modules/evidencePack.js';
import { getProposal } from '../src/modules/proposal.js';
import {
  PROPOSAL_INPUT_CONTRACT,
  PROPOSAL_OUTPUT_CONTRACT,
  REVIEW_INPUT_CONTRACT,
  REVIEW_OUTPUT_CONTRACT,
  applyMergePatch,
  patchViolations,
} from '../src/modules/proposalContract.js';
import {
  buildEvidencePackFor,
  propose,
  recordExperimentResult,
  registerFromProposal,
  reviewProposal,
  validateProposal,
} from '../src/modules/rsi.js';
import { checkOutputContract } from '../src/modules/specValidator.js';
import { ProviderError, type ProviderResponse } from '../src/providers/types.js';
import {
  makeHarness, makeTempDir, registerAndRelease, sampleSpec, validInput, validOutput, validationDepsOf, waitForProcessExit, type Harness,
} from './helpers.js';

// R2 P3-① 用：可干预的 readFileSync（默认原样透传），用来数某文件被读了几次、或让第 N 次读取返回不同内容
const fsHook = vi.hoisted(() => ({ swap: null as ((file: string) => string | undefined) | null }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const read = actual.readFileSync as unknown as (file: unknown, encoding: string) => unknown;
  return {
    ...actual,
    readFileSync: (file: unknown, encoding: string) => {
      const key = String(file);
      return fsHook.swap?.(key) ?? read(file, encoding);
    },
  };
});

// 第九阶段批次 9-2 R1 返修（TASK-461 裁决）：反方的对抗探针改写为正式回归用例——
//   评审绑定证据包（P1-①）、路径逃逸（P1-②）、注册中断可恢复（P1-③）、独立性读目标版本快照（P1-④）、
//   空对照不可回写（P2-①）、证据包三项字段（P2-②）、modelPolicy 七字段（P2-③）。
// R2 返修：证据窗口日历有效性（P2-①）、评审任务输入与校验同一次读取（P3-①）。

type Db = Database.Database;
const WINDOW = { from: '2000-01-01T00:00:00.000Z', to: '2999-01-01T00:00:00.000Z' };
const PROPOSE = { agent: 'proposer-agent', target: 'subject-agent', reviewer: 'reviewer-agent', by: 'test' } as const;
const text = (value: unknown): ProviderResponse => ({ kind: 'text', text: JSON.stringify(value), finishReason: 'end_turn', usage: null });

function dbOf(h: Harness): Db {
  return (h.rt as unknown as { db: Db }).db;
}

/** 调用抛错时返回其 code（不抛则返回 null） */
async function codeOf(call: () => unknown | Promise<unknown>): Promise<unknown> {
  try {
    await call();
    return null;
  } catch (e) {
    return (e as { code?: unknown }).code;
  }
}

function queueOn(h: Harness): ProviderResponse[] {
  const queue: ProviderResponse[] = [];
  vi.spyOn(h.provider, 'chat').mockImplementation(async () => {
    const step = queue.shift();
    if (!step) throw new ProviderError('脚本耗尽', 'mock_exhausted', false);
    return step;
  });
  return queue;
}

/** 违反独立性的 Spec：声明 task-delegate（RSI 参与方不得再委托） */
function delegatingSpec(agentId: string, contracts: { inputContract?: Record<string, unknown>; outputContract?: Record<string, unknown> } = {}): Record<string, unknown> {
  return sampleSpec({
    agentId,
    tools: [{ toolId: 'task-delegate', riskLevel: 'L3', controlledFields: { targetWhitelist: ['subject-agent'] } }],
    extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } },
    ...contracts,
  });
}

/** 全链夹具：被评 Agent（subject-agent，已发布 v1）+ 提案 Agent + 评审 Agent */
function chain(): Harness & { queue: ProviderResponse[]; targetVersionId: string } {
  const h = makeHarness();
  const targetVersionId = registerAndRelease(h.rt, sampleSpec({ agentId: 'subject-agent' }));
  registerAndRelease(h.rt, sampleSpec({ agentId: 'proposer-agent', inputContract: PROPOSAL_INPUT_CONTRACT, outputContract: PROPOSAL_OUTPUT_CONTRACT }));
  registerAndRelease(h.rt, sampleSpec({ agentId: 'reviewer-agent', inputContract: REVIEW_INPUT_CONTRACT, outputContract: REVIEW_OUTPUT_CONTRACT }));
  return Object.assign(h, { queue: queueOn(h), targetVersionId });
}

type Chain = ReturnType<typeof chain>;

/** 跑一条真实的被评 Agent 任务后，为指定版本写证据包 */
async function evidenceOf(h: Chain, root: string, versionId = h.targetVersionId): Promise<string> {
  h.queue.push(text(validOutput()));
  await h.rt.tasks.runTask(h.rt.tasks.createTask('subject-agent', validInput, 'test'));
  return writeEvidencePack(buildEvidencePackFor(h.rt, { agentId: 'subject-agent', versionId, window: WINDOW }), root);
}

const proposalDoc = (over: Record<string, unknown> = {}) => ({
  targetAgentId: 'subject-agent', patch: { identity: { description: '改进后的描述' } },
  rationale: '证据显示描述含糊', expectedEffect: '成功率提升', evidenceRefs: ['aggregates.successRate'], ...over,
});

const mergedSpec = (): Record<string, unknown> => applyMergePatch(sampleSpec({ agentId: 'subject-agent' }), proposalDoc().patch);

function proposerFixture(h: Chain, over: Record<string, unknown> = {}): void {
  vi.spyOn(h.provider, 'chat').mockImplementation(async (req) => {
    const lastMessage = req.messages[req.messages.length - 1];
    if (lastMessage.role !== 'user') throw new Error('任务输入的最后一条消息应是 user 消息');
    const input = JSON.parse(lastMessage.text) as Record<string, unknown>;
    return text(proposalDoc({ targetVersionId: input.baseVersionId, baseSpecHash: input.baseSpecHash, ...over }));
  });
}

function reviewerFixture(h: Chain): void {
  vi.spyOn(h.provider, 'chat').mockImplementation(async (req) => {
    const lastMessage = req.messages[req.messages.length - 1];
    if (lastMessage.role !== 'user') throw new Error('任务输入的最后一条消息应是 user 消息');
    const input = JSON.parse(lastMessage.text) as Record<string, unknown>;
    return text({ proposalId: input.proposalId, verdict: 'approve', findings: [] });
  });
}

async function proposeOk(h: Chain, evidence: string, over: { evidenceOver?: Record<string, unknown>; version?: string } = {}): Promise<string> {
  proposerFixture(h, over.evidenceOver);
  return (await propose(h.rt, { ...PROPOSE, evidence, version: over.version })).proposalId;
}

/** 走到 approved：propose → 闸 1 → 评审 approve */
async function approved(h: Chain, evidence: string): Promise<string> {
  const proposalId = await proposeOk(h, evidence);
  await validateProposal(h.rt, { proposalId, by: 'test' });
  reviewerFixture(h);
  await reviewProposal(h.rt, { proposalId, by: 'test' });
  return proposalId;
}

/** 走到 experimented + upheld（已回写实验结论，可注册） */
async function upheld(h: Chain, evidence: string): Promise<string> {
  const proposalId = await approved(h, evidence);
  recordExperimentResult(h.rt, { proposalId, runId: judgedRun(h, mergedSpec()), by: 'test' });
  return proposalId;
}

/** 已裁决实验行（缺省 upheld / 准入实验）；kind 给定时改实验种类（空对照不占 K） */
function judgedRun(h: Chain, spec: Record<string, unknown>, kind: 'admission' | 'null_control' = 'admission'): string {
  const db = dbOf(h);
  const { runId } = startExperimentRun(db, {
    baselineAgentVersionId: h.targetVersionId, proposedAgentVersionId: 'vp', holdoutGenerationId: uuid(), kMax: 3, kind,
    modelName: 'mock-model', baselineSpecSha256: 'a'.repeat(64), proposedSpecSha256: contentHash(pinArmSpec(spec, 'subject-agent', 'mock-model').pinned), holdoutSha256: 'c'.repeat(64),
  });
  judgeExperimentRun(db, runId, { sB: 320, nB: 400, sP: 360, nP: 400, contractB: 1, contractP: 1, meanCallsB: 2, meanCallsP: 2, durationMs: 1, modelCalls: 1600 });
  return runId;
}

describe('WP9-2 R1 P1-① 评审绑定证据包', () => {
  let h: Chain;
  let evidencePath: string;
  let proposalId: string;
  beforeEach(async () => {
    h = chain();
    evidencePath = await evidenceOf(h, path.join(h.dataDir, 'repo'));
    proposalId = await proposeOk(h, evidencePath);
    await validateProposal(h.rt, { proposalId, by: 'test' });
  });

  it('证据包内容被改而 contentHash 未更新 → evidence，行保持 validated', async () => {
    const pack = JSON.parse(readFileSync(evidencePath, 'utf8')) as EvidencePack;
    writeFileSync(evidencePath, JSON.stringify({ ...pack, aggregates: { ...pack.aggregates, tasks: 99 } }));
    reviewerFixture(h);
    await expect(reviewProposal(h.rt, { proposalId, by: 'test' })).rejects.toMatchObject({ code: 'evidence' });
    expect(getProposal(dbOf(h), proposalId).status).toBe('validated');
  });

  it('换成另一份哈希自洽的证据包（别的 Agent / 版本）→ evidence，行保持 validated', async () => {
    const other = writeEvidencePack(buildEvidencePackFor(h.rt, { agentId: 'proposer-agent', window: WINDOW }), path.join(h.dataDir, 'other'));
    writeFileSync(evidencePath, readFileSync(other, 'utf8'));
    reviewerFixture(h);
    await expect(reviewProposal(h.rt, { proposalId, by: 'test' })).rejects.toMatchObject({ code: 'evidence' });
    expect(getProposal(dbOf(h), proposalId).status).toBe('validated');
  });

  it('对照：证据包原样 → 评审照常 approve，评审任务拿到的是经哈希校验的证据包', async () => {
    reviewerFixture(h);
    const row = await reviewProposal(h.rt, { proposalId, by: 'test' });
    expect(row.status).toBe('approved');
    expect(row.evidencePackHash).toBe((JSON.parse(readFileSync(evidencePath, 'utf8')) as EvidencePack).contentHash);
    const input = JSON.parse(String(h.rt.tasks.getTask(row.reviewerTaskId as string)!.input)) as Record<string, unknown>;
    expect((JSON.parse(input.evidenceJson as string) as EvidencePack).contentHash).toBe(row.evidencePackHash);
  });
});

describe('WP9-2 R1 P1-② 证据包路径逃逸', () => {
  const ROOT = path.join('repo-root');

  it('构造入口：window.from / to 不是 RFC3339 → invalid_window，不写文件', () => {
    const h = chain();
    for (const window of [{ from: '../../x', to: WINDOW.to }, { from: WINDOW.from, to: 'yesterday' }, { from: '2026-13-45T00:00:00Z', to: WINDOW.to }]) {
      expect(() => buildEvidencePackFor(h.rt, { agentId: 'subject-agent', window })).toThrow(expect.objectContaining({ code: 'invalid_window' }));
    }
    expect(buildEvidencePackFor(h.rt, { agentId: 'subject-agent', window: { from: '2026-01-02T03:04:05Z', to: '2026-01-02T03:04:05.123+08:00' } }).window).toEqual({ from: '2026-01-02T03:04:05Z', to: '2026-01-02T03:04:05.123+08:00' });
  });

  it.each([
    ['agentId', { agentId: '..' }],
    ['versionId（反斜杠）', { versionId: '..\\..\\evil' }],
    ['window.from（正斜杠）', { window: { from: '../../evil', to: WINDOW.to } }],
  ])('写出入口：%s 含路径片段 → path_escape，证据根目录外零文件', (_label, over) => {
    const h = chain();
    const root = path.join(h.dataDir, 'repo');
    mkdirSync(root, { recursive: true });
    const pack = buildEvidencePackFor(h.rt, { agentId: 'subject-agent', window: WINDOW });
    expect(() => writeEvidencePack({ ...pack, ...over } as EvidencePack, root)).toThrow(expect.objectContaining({ code: 'path_escape' }));
    expect(readdirSync(root)).toEqual([]);
  });

  it('构造入口：agentId / versionId 含路径片段 → path_escape', () => {
    const h = chain();
    expect(() => buildEvidencePackFor(h.rt, { agentId: '..', versionId: h.targetVersionId, window: WINDOW })).toThrow(expect.objectContaining({ code: 'path_escape' }));
    expect(() => buildEvidencePackFor(h.rt, { agentId: 'subject-agent', versionId: 'a/b', window: WINDOW })).toThrow(expect.objectContaining({ code: 'path_escape' }));
  });

  it('围栏双保险：path.resolve 的结果越出证据根目录（上级目录 / 绝对路径）→ path_escape；根目录内原样返回', () => {
    const h = chain();
    const root = path.join(h.dataDir, 'repo');
    const inside = 'subject-agent/v1-2000-01-01T00-00-00.000Z.json';
    expect(resolveEvidencePackFile(root, inside)).toBe(path.join(root, 'experiments', 'rsi', 'evidence', inside));
    for (const fileName of ['../escape.json', path.resolve('escape.json')]) {
      expect(() => resolveEvidencePackFile(root, fileName)).toThrow(expect.objectContaining({ code: 'path_escape' }));
    }
  });

  it('对照：正常 agentId / versionId / 时间戳 → 写在 experiments/rsi/evidence/<agentId>/ 下', () => {
    const h = chain();
    const root = path.join(h.dataDir, 'repo');
    const file = writeEvidencePack(buildEvidencePackFor(h.rt, { agentId: 'subject-agent', window: WINDOW }), root);
    expect(file.startsWith(path.join(root, 'experiments', 'rsi', 'evidence', 'subject-agent') + path.sep)).toBe(true);
    expect(existsSync(file)).toBe(true);
  });
});

/** 把真实 CLI 入口打包为临时目录内的单文件 CJS（先例：tests/wp8-3-cli-wiring.test.ts bundleCli） */
async function bundleCli(outFile: string): Promise<void> {
  await build({ entryPoints: [path.resolve('src/cli.ts')], outfile: outFile, bundle: true, platform: 'node', format: 'cjs', target: 'node22', packages: 'external', logLevel: 'silent' });
}

describe('WP9-2 R1 P1-② CLI 进程级', () => {
  it('rsi evidence：--from 非 RFC3339 / agentId、--version 含路径片段 → 非零退出且工作目录零文件；正常参数照常写出', async () => {
    let child: ChildProcess | undefined;
    const dir = makeTempDir('cli', async () => {
      child?.kill();
      if (child?.pid) await waitForProcessExit(child.pid);
    });
    const dataDir = path.join(dir, 'data');
    const work = path.join(dir, 'work');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(work, { recursive: true });
    // 预置：被评 Agent 已注册并发布
    const rt = Runtime.withProvider(new DemoChatProvider(), ['demo-chat', 'mock-model'], dataDir, process.cwd());
    rt.startup('test');
    const versionId = rt.registry.registerSpec(sampleSpec({ agentId: 'subject-agent' }), 'test', validationDepsOf(rt));
    rt.registry.release('subject-agent', versionId, 'test');
    rt.close();
    const configFile = path.join(dir, 'config.json');
    writeFileSync(configFile, JSON.stringify({ providers: { demo: { models: ['demo-chat', 'mock-model'] } } }));
    const cliBundle = path.join(dir, 'cli-bundle', 'cli.cjs');
    mkdirSync(path.dirname(cliBundle), { recursive: true });
    await bundleCli(cliBundle);

    const runCli = (args: string[]): Promise<{ code: number | null; out: string; err: string }> => new Promise((resolve) => {
      const spawned = spawn(process.execPath, [cliBundle, ...args], { cwd: work, env: { ...process.env, NODE_PATH: path.resolve('node_modules'), SHANHAI_DATA_DIR: dataDir, SHANHAI_CONFIG: configFile } });
      child = spawned;
      if (spawned.stdout === null || spawned.stderr === null) throw new Error('spawn 没有建立 stdout / stderr 管道');
      let out = '';
      let err = '';
      spawned.stdout.on('data', (d: Buffer) => { out += d.toString(); });
      spawned.stderr.on('data', (d: Buffer) => { err += d.toString(); });
      spawned.on('exit', (code) => resolve({ code, out, err }));
    });
    // encoding: 'utf8' 与 readdirSync 的默认编码相同，写出来是为了选中返回 string[] 的重载
    const filesOf = (): string[] => readdirSync(work, { recursive: true, encoding: 'utf8' }).sort();

    const escapes = [
      ['rsi', 'evidence', 'subject-agent', '--from', '../../x', '--to', WINDOW.to],
      ['rsi', 'evidence', '..', '--version', versionId, '--from', WINDOW.from, '--to', WINDOW.to],
      ['rsi', 'evidence', 'subject-agent', '--version', '..\\..\\evil', '--from', WINDOW.from, '--to', WINDOW.to],
    ];
    for (const args of escapes) {
      const res = await runCli(args);
      expect(res.code, JSON.stringify(args)).not.toBe(0);
      expect(filesOf(), JSON.stringify(args)).toEqual([]);
    }

    const ok = await runCli(['rsi', 'evidence', 'subject-agent', '--from', WINDOW.from, '--to', WINDOW.to]);
    expect(ok.code, ok.err).toBe(0);
    expect((JSON.parse(ok.out) as { ok: boolean }).ok).toBe(true);
    expect(existsSync(path.join(work, 'experiments', 'rsi', 'evidence', 'subject-agent', `${versionId}-2000-01-01T00-00-00.000Z.json`))).toBe(true);
  }, 60_000);
});

describe('WP9-2 R1 P1-③ 注册中断可恢复', () => {
  let h: Chain;
  let evidencePath: string;
  beforeEach(async () => {
    h = chain();
    evidencePath = await evidenceOf(h, path.join(h.dataDir, 'repo'));
  });

  it('登记版本后、迁移 submitted 前中断 → 行内已记版本号；同一条命令重跑成功，版本恰一个', async () => {
    const proposalId = await upheld(h, evidencePath);
    vi.spyOn(h.rt.registry, 'buildReviewDiff').mockImplementationOnce(() => {
      throw new Error('登记后中断');
    });
    expect(() => registerFromProposal(h.rt, { proposalId, by: 'alice' })).toThrow('登记后中断');
    expect(getProposal(dbOf(h), proposalId).status).toBe('experimented');

    const out = registerFromProposal(h.rt, { proposalId, by: 'alice' });
    expect(h.rt.registry.listVersions('subject-agent')).toHaveLength(2);
    expect(out.versionId).toBe(getProposal(dbOf(h), proposalId).proposedVersionId);
    expect(getProposal(dbOf(h), proposalId).status).toBe('submitted');
    expect(out.diff.items.length).toBeGreaterThan(0);
  });

  it('重复调用不重复登记 → invalid_transition，版本数不变', async () => {
    const proposalId = await upheld(h, evidencePath);
    registerFromProposal(h.rt, { proposalId, by: 'alice' });
    expect(() => registerFromProposal(h.rt, { proposalId, by: 'alice' })).toThrow(expect.objectContaining({ code: 'invalid_transition' }));
    expect(h.rt.registry.listVersions('subject-agent')).toHaveLength(2);
  });

  it('行内版本号指向非同源版本（人工登记 / 不存在 / 内容不同的提案版本）→ proposal_mismatch，不登记新版本', async () => {
    const proposalId = await upheld(h, evidencePath);
    const deps = validationDepsOf(h.rt);
    const manual = h.rt.registry.registerSpec(mergedSpec(), 'test', deps);
    const otherSpec = applyMergePatch(sampleSpec({ agentId: 'subject-agent' }), { identity: { description: '另一个提案' } });
    const otherProposal = h.rt.registry.registerSpec(otherSpec, 'test', deps, { source: 'proposal' });
    for (const versionId of [manual, 'missing-version', otherProposal]) {
      dbOf(h).prepare('UPDATE improvement_proposal SET proposedVersionId = ? WHERE proposalId = ?').run(versionId, proposalId);
      expect(await codeOf(() => registerFromProposal(h.rt, { proposalId, by: 'alice' }))).toBe('proposal_mismatch');
    }
    expect(h.rt.registry.listVersions('subject-agent')).toHaveLength(3);
    expect(getProposal(dbOf(h), proposalId).status).toBe('experimented');
  });

  it('行内版本号指向同源同内容的提案版本 → 收养并继续到 submitted（不重复登记）', async () => {
    const proposalId = await upheld(h, evidencePath);
    const same = h.rt.registry.registerSpec(mergedSpec(), 'alice', validationDepsOf(h.rt), { source: 'proposal' });
    dbOf(h).prepare('UPDATE improvement_proposal SET proposedVersionId = ? WHERE proposalId = ?').run(same, proposalId);
    const out = registerFromProposal(h.rt, { proposalId, by: 'alice' });
    expect(out.versionId).toBe(same);
    expect(h.rt.registry.listVersions('subject-agent')).toHaveLength(2);
    expect(getProposal(dbOf(h), proposalId).status).toBe('submitted');
  });

  it('注册入口再断言 baseSpecHash：行内基线哈希被改 → proposal_mismatch，不登记版本', async () => {
    const proposalId = await upheld(h, evidencePath);
    dbOf(h).prepare("UPDATE improvement_proposal SET baseSpecHash = ? WHERE proposalId = ?").run('f'.repeat(64), proposalId);
    expect(await codeOf(() => registerFromProposal(h.rt, { proposalId, by: 'alice' }))).toBe('proposal_mismatch');
    expect(h.rt.registry.listVersions('subject-agent')).toHaveLength(1);
  });
});

describe('WP9-2 R1 P1-④ 独立性读目标版本快照', () => {
  it('旧目标版本违反独立性、当前版本干净 → 指名旧版本的提案被拒', async () => {
    const h = makeHarness();
    const old = registerAndRelease(h.rt, delegatingSpec('subject-agent'));
    registerAndRelease(h.rt, sampleSpec({ agentId: 'proposer-agent', inputContract: PROPOSAL_INPUT_CONTRACT, outputContract: PROPOSAL_OUTPUT_CONTRACT }));
    registerAndRelease(h.rt, sampleSpec({ agentId: 'reviewer-agent', inputContract: REVIEW_INPUT_CONTRACT, outputContract: REVIEW_OUTPUT_CONTRACT }));
    const evidencePath = await evidenceOf(Object.assign(h, { queue: queueOn(h), targetVersionId: old }), path.join(h.dataDir, 'repo'), old);
    const current = registerAndRelease(h.rt, sampleSpec({ agentId: 'subject-agent' }));
    expect(h.rt.registry.getPointer('subject-agent')).toBe(current);
    await expect(propose(h.rt, { ...PROPOSE, version: old, evidence: evidencePath })).rejects.toMatchObject({ code: 'independence', issues: [{ code: 'task_delegate' }] });
  });

  it('提案后当前指针换成一个违反独立性的新版本 → 评审仍按行内目标版本判定，照常 approved', async () => {
    const h = chain();
    const evidencePath = await evidenceOf(h, path.join(h.dataDir, 'repo'));
    const proposalId = await proposeOk(h, evidencePath);
    registerAndRelease(h.rt, delegatingSpec('subject-agent'));
    await validateProposal(h.rt, { proposalId, by: 'test' });
    reviewerFixture(h);
    expect((await reviewProposal(h.rt, { proposalId, by: 'test' })).status).toBe('approved');
  });

  it('propose 先解析目标版本再判独立性：版本不存在 + 三方同号 → not_found', async () => {
    const h = chain();
    const evidencePath = await evidenceOf(h, path.join(h.dataDir, 'repo'));
    expect(await codeOf(() => propose(h.rt, { ...PROPOSE, reviewer: 'subject-agent', version: 'no-such-version', evidence: evidencePath }))).toBe('not_found');
  });
});

describe('WP9-2 R1 P2-① 空对照不可回写', () => {
  it('judged + upheld 的空对照实验 → invalid_experiment，提案保持 approved', async () => {
    const h = chain();
    const proposalId = await approved(h, await evidenceOf(h, path.join(h.dataDir, 'repo')));
    const runId = judgedRun(h, mergedSpec(), 'null_control');
    expect(dbOf(h).prepare('SELECT kind, status, verdict FROM experiment_run WHERE runId = ?').get(runId)).toEqual({ kind: 'null_control', status: 'judged', verdict: 'upheld' });
    expect(() => recordExperimentResult(h.rt, { proposalId, runId, by: 'test' })).toThrow(expect.objectContaining({ code: 'invalid_experiment' }));
    expect(getProposal(dbOf(h), proposalId).status).toBe('approved');
  });
});

describe('WP9-2 R1 P2-② 证据包三项字段', () => {
  it('时延分位数（最近秩法）：已知数值', () => {
    expect(latencyPercentilesMs([10, 20, 30, 40, 50, 60, 70, 80, 90, 100])).toEqual({ p50: 50, p95: 100, p99: 100 });
    expect(latencyPercentilesMs([4, 1, 3, 2])).toEqual({ p50: 2, p95: 4, p99: 4 });
    expect(latencyPercentilesMs([7])).toEqual({ p50: 7, p95: 7, p99: 7 });
    expect(latencyPercentilesMs([])).toBeNull();
  });

  it('每任务事件数 + 工具使用直方图 + 时延分位数；无起止时间的任务不进时延样本', () => {
    const h = chain();
    const db = dbOf(h);
    const iso = (ms: number): string => new Date(ms).toISOString().replace(/(\.\d{3})Z$/, '$1000000Z');
    const insert = (taskId: string, startedAt: number | null, endedAt: number | null): void => {
      db.prepare(
        `INSERT INTO task_record (taskId, agentId, agentVersionId, specContentHash, input, status, createdAt, traceFile, startedAt, endedAt, modelCallCount, attemptCount)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(taskId, 'subject-agent', h.targetVersionId, 'h'.repeat(64), '{}', 'succeeded', '2026-01-02T00:00:00.000000Z', path.join(h.rt.tracesDir, `${taskId}.jsonl`),
        startedAt === null ? null : iso(startedAt), endedAt === null ? null : iso(endedAt), 1, 1);
    };
    insert('t1', 0, 1000);
    insert('t2', 0, 3000);
    insert('t3', 0, 2000);
    insert('t4', null, null);
    const event = (taskId: string, eventType: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ taskId, eventType, ...extra });
    const events: Record<string, Record<string, unknown>[]> = {
      t1: [event('t1', 'tool_call_executed', { toolId: 'a' }), event('t1', 'tool_call_executed', { toolId: 'a' }), event('t1', 'task_succeeded')],
      t2: [event('t2', 'tool_call_executed', { toolId: 'b' }), event('t2', 'tool_call_executed'), event('t2', 'task_succeeded')],
      t3: [event('t3', 'task_succeeded')],
      t4: [event('t4', 'task_succeeded')],
    };
    const pack = buildEvidencePack({
      agentId: 'subject-agent', versionId: h.targetVersionId, window: WINDOW, db, tracesDir: h.rt.tracesDir, readEvents: (taskId) => events[taskId] ?? [],
    });
    expect(pack.sources.tasks.map((t) => [t.taskId, t.eventCount])).toEqual([['t1', 3], ['t2', 3], ['t3', 1], ['t4', 1]]);
    expect(pack.aggregates.toolUsageHistogram).toEqual({ a: 2, b: 1 });
    expect(pack.aggregates.latencyPercentilesMs).toEqual({ p50: 2000, p95: 3000, p99: 3000 });
    expect(pack.aggregates.latencyMs).toBe(2000);
  });

  it('没有任何带起止时间的任务 → 分位数为 null；真实任务的 eventCount 等于其 Trace 事件数', async () => {
    const h = chain();
    const empty = buildEvidencePackFor(h.rt, { agentId: 'subject-agent', window: WINDOW });
    expect(empty.aggregates.latencyPercentilesMs).toBeNull();
    expect(empty.aggregates.toolUsageHistogram).toEqual({});
    h.queue.push(text(validOutput()));
    const taskId = h.rt.tasks.createTask('subject-agent', validInput, 'test');
    await h.rt.tasks.runTask(taskId);
    const pack = buildEvidencePackFor(h.rt, { agentId: 'subject-agent', window: WINDOW });
    expect(pack.sources.tasks[0]).toMatchObject({ taskId, eventCount: h.rt.trace.readEvents(taskId).length });
  });
});

describe('WP9-2 R1 P2-③ modelPolicy 七字段', () => {
  const MODEL_POLICY_FIELDS = ['allowedModels', 'callTimeoutMs', 'fallbackModel', 'maxAttempts', 'maxModelCalls', 'maxTokens', 'taskTimeoutMs'];
  const policyOf = (schema: Record<string, unknown>): Record<string, unknown> =>
    ((schema.properties as Record<string, unknown>).patch as { properties: { modelPolicy: { properties: Record<string, unknown> } } }).properties.modelPolicy.properties;

  it('输出契约的 modelPolicy 字段集 = 补丁白名单（七字段）；样例 Spec 与契约同一字段集', () => {
    expect(Object.keys(policyOf(PROPOSAL_OUTPUT_CONTRACT)).sort()).toEqual(MODEL_POLICY_FIELDS);
    const sample = JSON.parse(readFileSync(path.resolve('specs', 'rsi-proposer-demo.json'), 'utf8')) as { outputContract: Record<string, unknown> };
    expect(Object.keys(policyOf(sample.outputContract)).sort()).toEqual(MODEL_POLICY_FIELDS);
    expect(patchViolations({ modelPolicy: Object.fromEntries(MODEL_POLICY_FIELDS.map((f) => [f, 1])) })).toEqual([]);
  });

  it.each([
    ['maxAttempts 整数', { maxAttempts: 3 }, true],
    ['callTimeoutMs / taskTimeoutMs 整数', { callTimeoutMs: 1000, taskTimeoutMs: 2000 }, true],
    ['fallbackModel 字符串', { fallbackModel: 'mock-model' }, true],
    ['fallbackModel 非字符串', { fallbackModel: 5 }, false],
    ['maxAttempts 非整数', { maxAttempts: '3' }, false],
    ['maxModelCalls 非整数', { maxModelCalls: 1.5 }, false],
  ])('提案文档 modelPolicy.%s → 契约%s', (_label, modelPolicy, ok) => {
    const doc = proposalDoc({ targetVersionId: 'v', baseSpecHash: 'b'.repeat(64), patch: { modelPolicy } });
    expect(checkOutputContract(doc, PROPOSAL_OUTPUT_CONTRACT)).toHaveLength(ok ? 0 : 1);
  });
});

describe('WP9-2 R2 P2-① 证据窗口须为真实存在的时刻', () => {
  // 前四个能通过 Date.parse（JavaScript 会把它们规范化成下月 1 日），其余本就被 Date.parse 判 NaN
  const INVALID = [
    '2026-02-29T00:00:00Z',
    '2024-02-30T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '1900-02-29T00:00:00Z',
    '2026-00-10T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-01-00T00:00:00Z',
    '2026-01-02T24:00:00Z',
    '2026-01-02T00:60:00Z',
    '2026-01-02T00:00:60Z',
    '2026-01-02T00:00:00+24:00',
    '2026-01-02T00:00:00+08:60',
  ];
  const VALID = ['2024-02-29T00:00:00Z', '2000-02-29T00:00:00Z', '2026-01-02T03:04:05.123+08:00'];

  it.each(INVALID)('构造入口拒绝 %s（from 与 to 均适用）', (moment) => {
    const h = chain();
    expect(() => buildEvidencePackFor(h.rt, { agentId: 'subject-agent', window: { from: moment, to: WINDOW.to } })).toThrow(
      expect.objectContaining({ code: 'invalid_window' }),
    );
    expect(() => buildEvidencePackFor(h.rt, { agentId: 'subject-agent', window: { from: WINDOW.from, to: moment } })).toThrow(
      expect.objectContaining({ code: 'invalid_window' }),
    );
  });

  it.each(VALID)('合法时刻 %s 照常通过', (moment) => {
    const h = chain();
    expect(buildEvidencePackFor(h.rt, { agentId: 'subject-agent', window: { from: moment, to: moment } }).window).toEqual({ from: moment, to: moment });
  });

  it('写出入口：进文件名的 window.from 不是真实时刻 → path_escape，不写文件', () => {
    const h = chain();
    const pack = buildEvidencePackFor(h.rt, { agentId: 'subject-agent', window: WINDOW });
    const root = path.join(h.dataDir, 'escape-root');
    expect(() => writeEvidencePack({ ...pack, window: { from: '2026-02-29T00:00:00Z', to: pack.window.to } }, root)).toThrow(
      expect.objectContaining({ code: 'path_escape' }),
    );
    expect(existsSync(root)).toBe(false);
  });
});

describe('WP9-2 R2 P3-① 评审任务输入与校验来自同一次读取', () => {
  let h: Chain;
  let evidencePath: string;
  let proposalId: string;
  beforeEach(async () => {
    h = chain();
    evidencePath = await evidenceOf(h, path.join(h.dataDir, 'repo'));
    proposalId = await proposeOk(h, evidencePath);
    await validateProposal(h.rt, { proposalId, by: 'test' });
  });
  afterEach(() => {
    fsHook.swap = null;
  });

  /** 对证据文件的读取计数；给出 tampered 时第 2 次读取改返回它（模拟两次读取之间文件被替换） */
  function arm(tampered: string | null): () => number {
    let reads = 0;
    fsHook.swap = (file) => {
      if (path.resolve(file) !== path.resolve(evidencePath)) return undefined;
      reads += 1;
      return reads === 2 && tampered !== null ? tampered : undefined;
    };
    return () => reads;
  }

  const evidenceJsonOf = (reviewerTaskId: string): unknown =>
    (JSON.parse(String(h.rt.tasks.getTask(reviewerTaskId)!.input)) as { evidenceJson: unknown }).evidenceJson;

  it('一次评审对该证据文件只读取一次，任务输入即这次读取的原文', async () => {
    const reads = arm(null);
    reviewerFixture(h);
    const row = await reviewProposal(h.rt, { proposalId, by: 'test' });
    expect(reads()).toBe(1);
    expect(evidenceJsonOf(row.reviewerTaskId as string)).toBe(readFileSync(evidencePath, 'utf8'));
  });

  it('第二次读取即使返回不同内容，也不影响评审任务输入', async () => {
    const original = readFileSync(evidencePath, 'utf8');
    arm(`${original}\n\n`);
    reviewerFixture(h);
    const row = await reviewProposal(h.rt, { proposalId, by: 'test' });
    expect(evidenceJsonOf(row.reviewerTaskId as string)).toBe(original);
  });
});

describe('WP9-2 R2 P3-① 同类：propose 的任务输入与冻结哈希同源', () => {
  afterEach(() => {
    fsHook.swap = null;
  });

  it('一次 propose 对证据文件只读取一次', async () => {
    const h = chain();
    const file = await evidenceOf(h, path.join(h.dataDir, 'repo'));
    let reads = 0;
    fsHook.swap = (pathname) => {
      if (path.resolve(pathname) === path.resolve(file)) reads += 1;
      return undefined;
    };
    await proposeOk(h, file);
    expect(reads).toBe(1);
  });
});
