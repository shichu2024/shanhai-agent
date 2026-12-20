// 9-3 回写重试演示的备种脚本（设计 V0.3 §13.5；TASK-463）：
//   在给定数据目录里造出「提案 approved + 一条已裁决 upheld 的准入实验行」，再给 improvement_proposal 装一个
//   只拦「状态改为 experimented」的触发器，模拟提案行回写被拦。之后由操作者用真实 CLI 跑
//   `shanhai rsi writeback <proposalId> --run <runId>`：触发器在位 → 退出码 1；`unblock` 解除后 → 退出码 0。
//   演示提供方（demo-chat）的提案补丁只改描述、两臂行为相同，裁决不可能 upheld，所以本演示用测试脚本化
//   的 MockProvider 直接备种，不跑真实模型。
// 运行（先 npm run build）：
//   node docs/phase9/probes/9-3-writeback-retry-demo.mjs seed    <dataDir>
//   node docs/phase9/probes/9-3-writeback-retry-demo.mjs unblock <dataDir>
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

const [mode, dataDirArg] = process.argv.slice(2);
if ((mode !== 'seed' && mode !== 'unblock') || dataDirArg === undefined) {
  console.error('用法：node docs/phase9/probes/9-3-writeback-retry-demo.mjs seed|unblock <dataDir>');
  process.exit(2);
}
const repoRoot = process.cwd();
const dataDir = path.resolve(dataDirArg);
const dbPath = path.join(dataDir, 'shanhai.db');
const dist = (file) => import(pathToFileURL(path.join(repoRoot, 'dist', file)).href);
const TRIGGER = "CREATE TRIGGER t_block_writeback BEFORE UPDATE OF status ON improvement_proposal WHEN NEW.status = 'experimented' BEGIN SELECT RAISE(ABORT, '回写被拒：提案表只读'); END";

if (mode === 'unblock') {
  const db = new Database(dbPath);
  db.exec('DROP TRIGGER IF EXISTS t_block_writeback');
  const row = db.prepare('SELECT proposalId, status, experimentRunId FROM improvement_proposal ORDER BY rowid DESC LIMIT 1').get();
  db.close();
  console.log(JSON.stringify({ trigger: 'dropped', proposal: row }, null, 2));
} else {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ providers: { demo: { models: ['demo-chat'] } } }));
  const { Runtime } = await dist('runtime.js');
  const { MockProvider } = await dist('providers/mock.js');
  const { contentHash, uuid } = await dist('hash.js');
  const { PROPOSAL_INPUT_CONTRACT, PROPOSAL_OUTPUT_CONTRACT, REVIEW_INPUT_CONTRACT, REVIEW_OUTPUT_CONTRACT } = await dist('modules/proposalContract.js');
  const { writeEvidencePack } = await dist('modules/evidencePack.js');
  const { baseSpecOf, buildEvidencePackFor, mergedSpecOf, propose, reviewProposal, validateProposal } = await dist('modules/rsi.js');
  const { getProposal } = await dist('modules/proposal.js');
  const { judgeExperimentRun, startExperimentRun } = await dist('modules/experimentRun.js');
  const { pinArmSpec } = await dist('modules/experimentArm.js');

  const provider = new MockProvider([]);
  const rt = Runtime.withProvider(provider, ['mock-model'], dataDir, path.join(dataDir, 'repo'));
  rt.startup('demo');
  const db = rt.db;
  const deps = {
    getTool: (id) => {
      const t = rt.registry.getTool(id);
      return t ? { toolId: t.toolId, riskLevel: t.riskLevel, status: t.status, implVersion: t.implVersion, controlledFieldsSchema: t.controlledFieldsSchema } : null;
    },
    modelWhitelist: rt.gateway.modelWhitelist,
  };
  const spec = (agentId, contracts) => ({
    specVersion: '1',
    identity: { agentId, name: agentId, description: '回写重试演示用 Agent', author: 'WP-9' },
    mission: { responsibilities: ['演示'], nonResponsibilities: ['修改任何文件内容'] },
    inputContract: contracts?.input ?? { type: 'object', properties: { topic: { type: 'string', minLength: 1, maxLength: 200 } }, required: ['topic'], additionalProperties: false },
    outputContract: contracts?.output ?? {
      type: 'object',
      properties: { summary: { type: 'string', minLength: 1, maxLength: 500 }, filesCovered: { type: 'integer', minimum: 0, maximum: 1000 }, verdict: { type: 'string', enum: ['ok', 'needs-review'] } },
      required: ['summary', 'filesCovered', 'verdict'],
      additionalProperties: false,
    },
    modelPolicy: { allowedModels: ['mock-model'], maxModelCalls: 10, maxTokens: 100000 },
    toolPolicy: { tools: [{ toolId: 'docs-list', riskLevel: 'L0' }] },
  });
  const register = (s) => {
    const versionId = rt.registry.registerSpec(s, 'demo', deps);
    rt.registry.release(s.identity.agentId, versionId, 'demo');
    return versionId;
  };
  const baseSpec = spec('subject-agent');
  const targetVersionId = register(baseSpec);
  register(spec('proposer-agent', { input: PROPOSAL_INPUT_CONTRACT, output: PROPOSAL_OUTPUT_CONTRACT }));
  register(spec('reviewer-agent', { input: REVIEW_INPUT_CONTRACT, output: REVIEW_OUTPUT_CONTRACT }));
  const say = (text) => provider.script.push({ kind: 'text', text });

  // 取证：被评 Agent 跑一条任务
  say(JSON.stringify({ summary: '覆盖 3 份规格文档。', filesCovered: 3, verdict: 'ok' }));
  await rt.tasks.runTask(rt.tasks.createTask('subject-agent', { topic: '演示' }, 'demo'));
  const evidence = writeEvidencePack(
    buildEvidencePackFor(rt, { agentId: 'subject-agent', versionId: targetVersionId, window: { from: '2000-01-01T00:00:00.000Z', to: '2999-12-31T00:00:00.000Z' } }),
    path.join(dataDir, 'repo'),
  );
  // 提案 → 闸 1 → 评审 approve（MockProvider 按脚本逐次出队）
  say(JSON.stringify({
    targetAgentId: 'subject-agent', targetVersionId, baseSpecHash: contentHash(baseSpec),
    patch: { identity: { description: '改进后的描述' } }, rationale: '证据显示描述含糊', expectedEffect: '成功率提升', evidenceRefs: ['aggregates.successRate'],
  }));
  const { proposalId } = await propose(rt, { agent: 'proposer-agent', target: 'subject-agent', reviewer: 'reviewer-agent', evidence, by: 'demo' });
  await validateProposal(rt, { proposalId, by: 'demo' });
  say(JSON.stringify({ proposalId, verdict: 'approve', findings: [] }));
  await reviewProposal(rt, { proposalId, by: 'demo' });
  const row = getProposal(db, proposalId);
  // 一条已裁决 upheld 的准入实验行（数字直接落行，不跑两臂任务）
  const merged = mergedSpecOf(row, baseSpecOf(rt, 'subject-agent', targetVersionId));
  const { runId } = startExperimentRun(db, {
    baselineAgentVersionId: targetVersionId, proposedAgentVersionId: 'vp', holdoutGenerationId: uuid(), kMax: 3,
    modelName: 'mock-model', baselineSpecSha256: 'a'.repeat(64), proposedSpecSha256: contentHash(pinArmSpec(merged, 'subject-agent', 'mock-model').pinned), holdoutSha256: 'c'.repeat(64),
  });
  judgeExperimentRun(db, runId, { sB: 320, nB: 400, sP: 360, nP: 400, contractB: 1, contractP: 1, meanCallsB: 2, meanCallsP: 2, durationMs: 1, modelCalls: 1600 });
  db.exec(TRIGGER);
  console.log(JSON.stringify({ proposalId, runId, proposalStatus: row.status, trigger: 't_block_writeback' }, null, 2));
  rt.close();
}
