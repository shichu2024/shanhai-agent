// 9-0 探针：经真实 Runtime（dist/）跑一轮「基线 Spec × 提案 Spec × 同一任务集」的端到端流程，
// 用合成 Provider（确定性、按任务哈希决定通过/失败）代替真实模型，回答三个工程问题：
//   R1 一轮实验在 Runtime 层每任务的开销（不含模型时延）与模型调用数——用于把样本量换算成时间上限；
//   R2 两臂的任务可以共用同一 dataDir 互不干扰（实验数据 = Trace 数据，零新表）；
//   R3 把 Trace 事件聚合成首过数后，三值裁决可由 lib/admission.mjs 的 decide() 直接给出。
//   R4 每臂用独立 agentId 登记时，任务行固化的 agentVersionId 是否逐任务等于该臂预期版本——只覆盖「每臂隔离 agentId」
//      这一条路径；「同一 agentId + 指针切换」本探针未覆盖。
// 运行（先 npm run build）：node docs/phase9/probes/9-0-runtime-probe.mjs [--n 60] [--pB 0.75] [--pP 0.85]
// 数据来源声明：模型为合成 Provider，通过率由参数指定；真实模型的单次调用时延与效应量未验证（见评估报告）。
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const arg = (k, d) => (args.includes(k) ? Number(args[args.indexOf(k) + 1]) : d);
const N = arg('--n', 60);
const P_B = arg('--pB', 0.75);
const P_P = arg('--pP', 0.85);

const repoRoot = process.cwd();
const { Runtime } = await import(pathToFileURL(path.join(repoRoot, 'dist', 'runtime.js')).href);
const { decide } = await import(new URL('./lib/admission.mjs', import.meta.url).href);

const dataDir = mkdtempSync(path.join(tmpdir(), 'wp9-0-rt-'));
const spec = JSON.parse(readFileSync(path.join(repoRoot, 'experiments', 'hypothesis4', 'specs', 's1-summary.json'), 'utf8'));

// 合成 Provider：按 (臂, 任务文本) 的哈希确定性决定本次是否返回合规输出；失败时三个 attempt 全部返回不合规 JSON
let arm = 'B';
const calls = { n: 0 };
function hash(s) {
  let h = 2166136261;
  for (const ch of s) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}
const provider = {
  name: 'synthetic',
  async chat(req) {
    calls.n += 1;
    const last = req.messages[req.messages.length - 1];
    const text = typeof last.text === 'string' ? last.text : JSON.stringify(last.content ?? last);
    const u = hash(`${arm}|${text}`);
    const ok = u < (arm === 'P' ? P_P : P_B);
    const body = ok
      ? { topic: '合成探针主题', sentiment: 'neutral', language: 'zh', keywordCount: 3, confidence: 0.9 }
      : { broken: true };
    return { kind: 'text', text: JSON.stringify(body), finishReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } };
  },
};

const rt = new Runtime({ dataDir, repoRoot, provider, whitelist: new Set(['synthetic']) });
const startup = rt.startup('experiment');
const deps = {
  getTool: (id) => {
    const t = rt.registry.getTool(id);
    return t ? { toolId: t.toolId, riskLevel: t.riskLevel, status: t.status, implVersion: t.implVersion, controlledFieldsSchema: t.controlledFieldsSchema } : null;
  },
  modelWhitelist: rt.gateway.modelWhitelist,
};

const tasks = Array.from({ length: N }, (_, i) => ({ id: `t${String(i + 1).padStart(3, '0')}`, text: `第 ${i + 1} 条用于 9-0 评估探针的合成文本：内容无实际含义，仅用于在真实 Runtime 上跑通一轮两臂对照。` }));

const result = {};
const specIds = {};
for (const a of ['B', 'P']) {
  arm = a;
  const s = structuredClone(spec);
  s.identity.agentId = `wp90-probe-${a.toLowerCase()}`;
  s.modelPolicy.allowedModels = ['synthetic'];
  const versionId = rt.registry.registerSpec(s, 'wp9-0-probe', deps);
  rt.registry.release(s.identity.agentId, versionId, 'wp9-0-probe');
  specIds[a] = versionId;
  const statuses = {};
  let firstPass = 0;
  let callsBefore = calls.n;
  let modelAttempts = 0;
  const wall = [];
  const versionSeen = {};
  let versionMismatch = 0;
  for (const t of tasks) {
    const started = Date.now();
    const taskId = rt.tasks.createTask(s.identity.agentId, { text: t.text }, 'wp9-0-probe');
    const row = await rt.tasks.runTask(taskId, 'prompt');
    wall.push(Date.now() - started);
    statuses[row.status] = (statuses[row.status] ?? 0) + 1;
    // R4 版本绑定：每臂用独立 agentId 登记，任务创建时按指针固化 agentVersionId（taskManager.ts:172-223）——逐任务核对
    versionSeen[row.agentVersionId ?? null] = (versionSeen[row.agentVersionId ?? null] ?? 0) + 1;
    if (row.agentVersionId !== versionId) versionMismatch += 1;
    const events = rt.trace.readEvents(taskId);
    const attemptFailures = events.filter((e) => e.eventType.includes('failed')).length;
    modelAttempts += events.filter((e) => e.eventType === 'model_call_completed').length;
    if (row.status === 'succeeded' && attemptFailures === 0) firstPass += 1;
  }
  wall.sort((x, y) => x - y);
  result[a] = {
    versionId,
    versionBinding: { agentId: s.identity.agentId, expectedVersionId: versionId, observed: versionSeen, mismatchedTasks: versionMismatch },
    statuses,
    firstPass,
    modelCallsTotal: calls.n - callsBefore,
    modelCallsPerTask: +((calls.n - callsBefore) / N).toFixed(2),
    modelAttemptEventsPerTask: +(modelAttempts / N).toFixed(2),
    wallMsPerTask: { p50: wall[Math.floor(N / 2)], p95: wall[Math.floor(N * 0.95)], max: wall[N - 1] },
  };
}

const obs = { sP: result.P.firstPass, nP: N, sB: result.B.firstPass, nB: N };
const decision = decide(obs, { deltaEq: 0.1 });
const admission = await import(new URL('./lib/admission.mjs', import.meta.url).href);
const draft = admission.draftDecide(obs);
const decisionK3 = decide(obs, { deltaEq: 0.1, z: admission.qnorm(1 - 0.05 / 6) });
// 标签样例（合成计数）：守卫未过、预算耗尽两个终结子标签
const labelChecks = {
  guard: decide({ sP: 360, nP: 400, sB: 320, nB: 400, contractB: 0.95, contractP: 0.85 }, { deltaEq: 0.1 }).verdict,
  budget_exhausted: decide({ ...obs, exhausted: true }, { deltaEq: 0.1 }).verdict,
};
rt.close();
rmSync(dataDir, { recursive: true, force: true });

console.log(
  JSON.stringify(
    {
      probe: '9-0-runtime-probe',
      model: 'synthetic（合成 Provider，非真实模型）',
      startup,
      nPerArm: N,
      configuredPassRate: { B: P_B, P: P_P },
      arms: result,
      decision_proposed: decision,
      decision_draft_rule: draft,
      decision_proposed_bonferroni3: decisionK3,
      label_checks: labelChecks,
      note: 'wall ms/task 不含任何模型时延（Provider 即时返回）= Runtime 自身开销下限；真实模型须另加单次调用时延（未验证）',
    },
    null,
    2,
  ),
);
