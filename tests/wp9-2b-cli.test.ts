import { describe, it, expect, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { DemoChatProvider } from '../src/providers/demoChat.js';
import { Runtime } from '../src/runtime.js';
import { assertNoUnknownCommandFlags, CLI_COMMAND_FLAGS } from '../src/cliFlags.js';
import { makeTempDir, registerAndRelease, sampleSpec } from './helpers.js';

// 第九阶段批次 9-2b（设计 V0.3 §13.5；TASK-462）：rsi holdout / rsi run 的 CLI 接线源契约。
//   - 旗标白名单登记（未知旗标 fail-fast，先于 Runtime 构造）；
//   - usage() 列出命令；cli.ts 调用对应模块入口；
//   - R1（TASK-462）：rsi run 的退出码与 ok 字段——真实 CLI 子进程（打包 src/cli.ts，经真实 argv 解析）。

const src = readFileSync(path.resolve(__dirname, '..', 'src', 'cli.ts'), 'utf8');

describe('WP9-2b CLI 旗标登记', () => {
  it('rsi holdout / rsi run 登记白名单', () => {
    expect(CLI_COMMAND_FLAGS['rsi holdout']).toEqual({ valueFlags: ['--from', '--generation'], boolFlags: ['--demo'] });
    expect(CLI_COMMAND_FLAGS['rsi run']).toEqual({
      valueFlags: ['--proposal', '--agent', '--target', '--reviewer', '--from', '--to', '--holdout', '--n', '--budget', '--max-wall-clock', '--version'],
      boolFlags: ['--null-control'],
    });
  });

  it('未知旗标 fail-fast，错误含旗标名', () => {
    expect(() => assertNoUnknownCommandFlags('rsi', 'holdout', ['seal', '--from', 'f.json', '--gen'])).toThrow(/--gen/);
    expect(() => assertNoUnknownCommandFlags('rsi', 'run', ['--proposal', 'p-1', '--n', '10', '--wal'])).toThrow(/--wal/);
  });

  it('已知旗标全组合放行', () => {
    expect(() => assertNoUnknownCommandFlags('rsi', 'holdout', ['seal', '--from', 'f.json', '--generation', 'g', '--demo', '--by', 'ops'])).not.toThrow();
    expect(() => assertNoUnknownCommandFlags('rsi', 'run', ['--proposal', 'p-1', '--n', '10', '--holdout', 'g', '--budget', '5', '--max-wall-clock', '1000', '--by', 'ops'])).not.toThrow();
    expect(() => assertNoUnknownCommandFlags('rsi', 'run', ['--null-control', '--agent', 'a-1', '--n', '5', '--version', 'v-1'])).not.toThrow();
    expect(() => assertNoUnknownCommandFlags('rsi', 'run', ['--agent', 'a-1', '--target', 't-1', '--reviewer', 'r-1', '--from', 'x', '--to', 'y'])).not.toThrow();
  });
});

describe('WP9-2b CLI usage 与入口源契约', () => {
  it('usage 列出 rsi holdout seal 与 rsi run', () => {
    expect(src).toContain('shanhai rsi holdout seal --from <tasksFile> --by <who> [--generation <id>] [--demo]');
    expect(src).toContain('shanhai rsi run --proposal <proposalId> [--n <N>] [--holdout <generationId>] [--budget <maxModelCalls>] [--max-wall-clock <ms>] [--by <who>]');
    expect(src).toContain('shanhai rsi run --null-control --agent <agentId> [--n <N>] [--version <versionId>] [--budget <maxModelCalls>] [--by <who>]');
    expect(src).toContain('shanhai rsi run --agent <agentId> --target <agentId> --reviewer <agentId> --from <RFC3339> --to <RFC3339> [--holdout <generationId>] [--n <N>] [--budget <maxModelCalls>] [--max-wall-clock <ms>] [--by <who>]');
  });

  it('cli.ts 接线：holdout seal 调 sealHoldout，run 调 rsiRun 三个入口', () => {
    expect(src).toMatch(/sub === 'holdout'[\s\S]*sealHoldout\(repoRoot,/);
    expect(src).toMatch(/runProposalExperiment\(/);
    expect(src).toMatch(/runNullControl\(/);
    expect(src).toMatch(/runRsiChain\(/);
  });

  it('rsi evidence 透传 --holdout 与 repoRoot', () => {
    expect(CLI_COMMAND_FLAGS['rsi evidence'].valueFlags).toContain('--holdout');
    expect(src).toMatch(/buildEvidencePackFor\(rt, \{[\s\S]*?holdoutGenerationId:[\s\S]*?repoRoot,/);
  });
});

// ---------- R1 P1-④（TASK-462）：空对照失败的真实子进程出口 ----------

interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 一次真实 CLI 调用所需的落点：数据目录（控制库）与作为 repoRoot 的工作目录（校准集、报告都相对它） */
interface CliFixture {
  dataDir: string;
  repoRoot: string;
  run(args: string[]): CliRun;
  /** 控制库里的实验行 */
  experimentRows(): { runId: string; status: string; verdict: string | null; kind: string }[];
}

let cliBundle = '';

beforeAll(async () => {
  cliBundle = path.join(makeTempDir('rsi-cli-bundle'), 'cli.cjs');
  // 把真实 CLI 入口打包为单文件 CJS（先例：tests/wp8-3-cli-wiring.test.ts bundleCli）
  await build({ entryPoints: [path.resolve('src/cli.ts')], outfile: cliBundle, bundle: true, platform: 'node', format: 'cjs', target: 'node22', packages: 'external', logLevel: 'silent' });
}, 60_000);

function fixture(calibration: unknown[]): CliFixture {
  const dataDir = makeTempDir('rsi-cli-data');
  const repoRoot = makeTempDir('rsi-cli-repo');
  // 预置：被评 Agent 已注册并发布（控制库）；提供方为演示提供方
  const rt = Runtime.withProvider(new DemoChatProvider(), ['demo-chat'], dataDir, repoRoot);
  rt.startup('test');
  registerAndRelease(rt, sampleSpec({ agentId: 'subject-agent', modelPolicy: { allowedModels: ['demo-chat'] } }));
  rt.close();
  mkdirSync(path.join(repoRoot, 'experiments/rsi/calibration'), { recursive: true });
  writeFileSync(path.join(repoRoot, 'experiments/rsi/calibration/tasks.json'), JSON.stringify(calibration));
  const configFile = path.join(dataDir, 'config.json');
  writeFileSync(configFile, JSON.stringify({ providers: { demo: { models: ['demo-chat'] } } }));
  const env = { ...process.env, NODE_PATH: path.resolve('node_modules'), SHANHAI_DATA_DIR: dataDir, SHANHAI_CONFIG: configFile };
  return {
    dataDir,
    repoRoot,
    run: (args: string[]) => {
      const r = spawnSync(process.execPath, [cliBundle, ...args], { cwd: repoRoot, env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
      return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    },
    experimentRows: () => {
      const db = new Database(path.join(dataDir, 'shanhai.db'), { readonly: true });
      try {
        return db.prepare('SELECT runId, status, verdict, kind FROM experiment_run ORDER BY runId').all() as { runId: string; status: string; verdict: string | null; kind: string }[];
      } finally {
        db.close();
      }
    },
  };
}

describe('WP9-2b R1 rsi run 的真实子进程出口（退出码与 ok 字段）', () => {
  it('空对照实验行 failed → ok=false、退出码 1；库里的 failed 行与报告路径一并带回', () => {
    // 缺 topic 的校准题：实验行落库后，隔离运行时在创建任务时被输入契约拒绝
    const f = fixture([{ taskId: 'cal-0', input: {} }]);
    const r = f.run(['rsi', 'run', '--null-control', '--agent', 'subject-agent', '--n', '1', '--by', 'test']);
    const out = JSON.parse(r.stdout) as { ok: boolean; status: string; runId: string; reportPath: string; failureReason: string | null };
    expect(r.code, JSON.stringify({ out, err: r.stderr })).toBe(1);
    expect(out.ok).toBe(false);
    expect(out.status).toBe('failed');
    expect(out.failureReason).toEqual(expect.any(String));
    expect(f.experimentRows()).toEqual([expect.objectContaining({ runId: out.runId, status: 'failed', kind: 'null_control' })]);
    expect(out.reportPath).toBe(path.join(f.repoRoot, 'experiments', 'reports', `rsi-${out.runId}.md`));
    expect(existsSync(out.reportPath)).toBe(true);
  }, 90_000);

  it('空对照已裁决 → ok=true、退出码 0', () => {
    const f = fixture([{ taskId: 'cal-0', input: { topic: '冒烟题' } }]);
    const r = f.run(['rsi', 'run', '--null-control', '--agent', 'subject-agent', '--n', '1', '--by', 'test']);
    const out = JSON.parse(r.stdout) as { ok: boolean; status: string };
    expect(r.code, JSON.stringify({ out, err: r.stderr })).toBe(0);
    expect(out).toMatchObject({ ok: true, status: 'judged' });
  }, 90_000);
});
