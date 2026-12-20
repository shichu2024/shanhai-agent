import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { Runtime } from '../runtime.js';
import { loadRuntimeConfig, buildProviderFromConfig, modelWhitelistOf } from '../config.js';
import { generateReport } from './report.js';
import { runExperimentArm, runtimeDb } from '../modules/experimentArm.js';

// 假设 #4 验证实验（11 号 §2.2，定稿 §7）：3 类 Spec × 10 任务，策略 A/B 对照，
// 首次通过率主指标；实验数据走 TraceRecorder 标准通道（「实验数据 = Trace 数据」）。
// 制品冻结：specs/ 与 tasks/ 已提交 Git，启动哈希记录于报告首部；启动后不得修改。

const REPO_ROOT = process.cwd();
const SPEC_IDS = ['s1-summary', 's2-extraction', 's3-decision-report'] as const;
const STRATEGIES = ['A', 'B'] as const;

function usage(): never {
  console.log('用法：node dist/experiment/run.js [--concurrency 3]');
  process.exit(1);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const concurrency = Number(args[args.indexOf('--concurrency') + 1] ?? 3) || 3;

  const config = loadRuntimeConfig();
  const model = [...modelWhitelistOf(config)][0];
  const runStamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dataDir = path.join(REPO_ROOT, 'experiment-runs', `hyp4-${runStamp}`);
  mkdirSync(dataDir, { recursive: true });

  const rt = new Runtime({
    dataDir,
    repoRoot: REPO_ROOT,
    provider: buildProviderFromConfig(config),
    whitelist: modelWhitelistOf(config),
  });
  const startup = rt.startup('experiment');
  console.log(`[experiment] 模型=${model} 数据目录=${dataDir} 恢复=${JSON.stringify(startup)}`);

  interface Job {
    specId: string; strategy: (typeof STRATEGIES)[number]; task: { id: string } & Record<string, unknown>;
    taskId: string | null; error: string | null;
  }
  // 假设 #4 = 通用臂执行入口（runExperimentArm）的 6 个实例：3 类 Spec × 策略 A/B。
  // 每臂自行钉模型（__EXPERIMENT_MODEL__ 占位替换为配置模型——T3：模型不在制品中）、登记并发布版本、
  // 并发执行，并逐任务断言 task_record.agentVersionId 等于本臂发布的版本；单任务执行错误记入结果后继续。
  // 臂之间顺序执行（每臂内部并发 concurrency），日志按臂完成逐任务输出。
  const db = runtimeDb(rt);
  const readJson = (dir: 'specs' | 'tasks', name: string): unknown =>
    JSON.parse(readFileSync(path.join(REPO_ROOT, 'experiments', 'hypothesis4', dir, `${name}.json`), 'utf8'));
  const artifacts = SPEC_IDS.map((specId) => ({
    specId,
    spec: readJson('specs', specId),
    tasks: readJson('tasks', specId.split('-')[0]) as { id: string }[],
  }));
  const total = artifacts.reduce((sum, a) => sum + a.tasks.length, 0) * STRATEGIES.length;
  const jobs: Job[] = [];
  let completed = 0;
  for (const { specId, spec, tasks } of artifacts) {
    for (const strategy of STRATEGIES) {
      const arm = await runExperimentArm({
        rt,
        agentId: `hyp4-${specId}`,
        spec,
        model,
        tasks: tasks.map(({ id, ...input }) => ({ id, input })),
        concurrency,
        who: 'experiment',
        strategy: strategy === 'A' ? 'native' : 'prompt',
        recordErrors: true,
      });
      for (const r of arm.results) {
        const task = tasks.find((t) => t.id === r.id) as Job['task'];
        jobs.push({ specId, strategy, task, taskId: r.taskId, error: r.error });
        completed += 1;
        if (r.error !== null) {
          console.error(`[experiment FAIL ${completed}/${total}] ${specId}/${strategy}/${r.id}: ${r.error}`);
          continue;
        }
        const row = db.prepare('SELECT status, terminalFailureClass FROM task_record WHERE taskId = ?').get(r.taskId) as { status: string; terminalFailureClass: string | null };
        console.log(`[experiment ${completed}/${total}] ${specId}/${strategy}/${r.id} → ${row.status}${row.terminalFailureClass ? `(${row.terminalFailureClass})` : ''}`);
      }
    }
  }

  const gitHash = getGitHead();
  const report = generateReport({
    rt,
    specIds: [...SPEC_IDS],
    specLabels: Object.fromEntries(SPEC_IDS.map((s) => [s, s])),
    strategies: [...STRATEGIES],
    model,
    gitHash,
    jobs,
  });
  const reportPath = path.join(REPO_ROOT, 'experiments', 'reports', `hypothesis4-${runStamp}.md`);
  mkdirSync(path.dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, report, 'utf8');
  console.log(`[experiment] 报告已写入：${reportPath}`);
  rt.close();
}

function getGitHead(): string {
  try {
    return execSync('git rev-parse HEAD', { cwd: REPO_ROOT }).toString().trim();
  } catch {
    return '(git 不可用)';
  }
}

if (!existsSync(path.join(REPO_ROOT, 'experiments', 'hypothesis4'))) usage();
main().catch((err) => {
  console.error(`[experiment] 致命错误：${(err as Error).stack ?? err}`);
  process.exit(1);
});
