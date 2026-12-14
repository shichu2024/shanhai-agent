import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import type Database from 'better-sqlite3';
import { Runtime } from '../src/runtime.js';
import { MockProvider, type MockScript } from '../src/providers/mock.js';
import { assertNoUnknownCommandFlags, CLI_COMMAND_FLAGS } from '../src/cliFlags.js';
import { ResumeService, buildResumeSpawnArgs, buildRunSpawnArgs, spawnChildEnv } from '../src/portal/resume.js';
import { LIVENESS_STALE_MS } from '../src/modules/stateManager.js';
import {
  makeHarness, makeTempDir, registerAndRelease, sampleSpec, validInput, validOutput, waitForProcessExit,
} from './helpers.js';

// 第八阶段批次 8-1a（设计 V0.3 §4.3.4 步骤 3 / §5.4 / A-3 / A-18；TASK-424）：
//   ① --no-recover 与 startup 拆分（§4.3.4 步骤 3）：task run 专用旗标——内置工具登记照做、跳过 state.recover()；
//   ② spawnRun 泛化 + spawn 环境剔除门户 Token（A-18）：run / resume 两形态参数序、env 钉 SHANHAI_DATA_DIR；
//   ③ tsx / dist 两形态真实 detached 子进程实测（A-3）：run 与 resume 各至少一例。
// 语义：回合 / resume 子进程启动不再执行恢复扫描——8-0 心跳判据已让存活任务不被误杀，--no-recover 保留为纵深
// （心跳定时器自身失效时的第二道保险，D-46 口径 = 执行语义同构，恢复豁免为允许差异）。

const validJson = JSON.stringify(validOutput());

function dbOf(rt: Runtime): Database.Database {
  return (rt as unknown as { db: Database.Database }).db;
}

function setStatus(rt: Runtime, taskId: string, status: string): void {
  dbOf(rt).prepare('UPDATE task_record SET status = ? WHERE taskId = ?').run(status, taskId);
}

/** 崩溃遗留形态：任务 Running、owner 进程已退出（心跳停在阈值之外） */
function seedDeadRunning(rt: Runtime, agentId: string): string {
  const taskId = rt.tasks.createTask(agentId, validInput, 't');
  setStatus(rt, taskId, 'running');
  dbOf(rt).prepare('UPDATE task_record SET ownerPid = ?, ownerHeartbeatAt = ? WHERE taskId = ?')
    .run(999_999, Date.now() - LIVENESS_STALE_MS - 1, taskId);
  return taskId;
}

function crashMarked(rt: Runtime, taskId: string): boolean {
  return rt.trace.readEvents(taskId).some((e) => e.eventType === 'crash_recovery_marked');
}

function exitedPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid!;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(probe: () => boolean, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await sleep(20);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// ---------- ① --no-recover 与 startup 拆分 ----------

describe('WP8-1A ① startup(who, { recover: false })：内置工具登记照做、不调用 recover', () => {
  const PROBE = { toolId: 'wp81a-probe', name: 'wp81a-probe', kind: 'builtin' as const, riskLevel: 'L0' as const, implVersion: '0.1.0', paramSchema: '{}', controlledFieldsSchema: null, status: 'active' as const };

  function bareRuntime(dataDir: string): Runtime {
    const rt = Runtime.withProvider(new MockProvider([]), ['mock-model'], dataDir, process.cwd());
    // 不经 startup 登记的测试工具 + 只引用它的 Spec（证明 --no-recover 下 builtin 工具仍由 startup 登记进来）
    rt.registry.registerTool(PROBE, 'test');
    registerAndRelease(rt, sampleSpec({ agentId: 'nr-a', tools: [{ toolId: 'wp81a-probe', riskLevel: 'L0' }] }));
    return rt;
  }

  it('task run 带旗标的等价调用：recover 未被调用、另一进程留下的死 Running 行不被终局化、返回空报告、builtin 工具已登记、stderr 提示一行', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    let rt: Runtime | undefined;
    const dataDir = makeTempDir('nr', () => rt?.close());
    rt = bareRuntime(dataDir);
    const taskId = seedDeadRunning(rt, 'nr-a', 'zombie');
    const recoverSpy = vi.spyOn(rt.state, 'recover');
    expect(rt.registry.getTool('docs-list')).toBeNull(); // 尚未 startup：builtin 工具未登记

    const report = rt.startup('cli', { recover: false }); // = `task run <id> --no-recover` 的启动路径

    expect(recoverSpy).not.toHaveBeenCalled();
    expect(report).toEqual({ reconciledTasks: [], crashMarkedTasks: [], staleQueuedTasks: [], stalePausedTasks: [], liveOwnerTasks: [] });
    expect(rt.registry.getTool('docs-list')).not.toBeNull(); // 内置工具登记照做
    expect(rt.tasks.getTask(taskId).status).toBe('running'); // 另一进程留下的 Running 行不被终局化
    expect(crashMarked(rt, taskId)).toBe(false);
    const lines = err.mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes('--no-recover'))).toEqual(['[startup] --no-recover：跳过崩溃恢复扫描（who=cli）']);
  });

  it('不带旗标（缺省）与 recover: true：现行为不变——死 Running 行被终局化为 CrashRecovery', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let rt: Runtime | undefined;
    const dataDir = makeTempDir('nr-def', () => rt?.close());
    rt = bareRuntime(dataDir);
    const zombieDefault = seedDeadRunning(rt, 'nr-a');

    const byDefault = rt.startup('cli'); // 不带旗标的任意命令启动

    expect(byDefault.crashMarkedTasks).toEqual([zombieDefault]);
    expect(crashMarked(rt, zombieDefault)).toBe(true);
    expect(rt.tasks.getTask(zombieDefault).terminalFailureClass).toBe('Runtime(CrashRecovery)');

    const zombieTrue = seedDeadRunning(rt, 'nr-a');
    expect(rt.startup('cli', { recover: true }).crashMarkedTasks).toEqual([zombieTrue]); // 显式 true 走同一恢复段
    expect(crashMarked(rt, zombieTrue)).toBe(true);
  });
});

describe('WP8-1A ① CLI 旗标登记与 fail-fast（cliFlags.ts）', () => {
  it('--no-recover 登记为 task run 的布尔旗标；task run 带该旗标通过守卫', () => {
    expect(CLI_COMMAND_FLAGS['task run'].boolFlags).toContain('--no-recover');
    expect(() => assertNoUnknownCommandFlags('task', 'run', ['t-1', '--no-recover'])).not.toThrow();
    expect(() => assertNoUnknownCommandFlags('task', 'run', ['t-1', '--resume', '--no-recover', '--by', 'ops'])).not.toThrow();
  });

  it('其它命令带该旗标 → 未知旗标 fail-fast（错误含旗标名）', () => {
    for (const [cmd, sub] of [['task', 'cancel'], ['task', 'create'], ['agent', 'list'], ['approval', 'approve'], ['memory', 'list']] as const) {
      expect(() => assertNoUnknownCommandFlags(cmd, sub, ['t-1', '--no-recover']), `${cmd} ${sub}`).toThrow(/未知旗标：--no-recover/);
    }
    expect(() => assertNoUnknownCommandFlags('task', 'run', ['t-1', '--no-recove'])).toThrow(/未知旗标：--no-recove/); // 手误形态照旧 fail-fast
  });
});

describe('WP8-1A ① cli.ts 接线源契约（cli.ts 不在覆盖率口径内，沿 TASK-127 源契约先例）', () => {
  const src = readFileSync(path.resolve(__dirname, '..', 'src', 'cli.ts'), 'utf8');

  it('usage() 命令表同步 task run 的 --no-recover', () => {
    expect(src).toMatch(/shanhai task run <taskId> \[--strategy native\|prompt\] \[--resume\] \[--resumed-by approve-spawn\|manual-resume\] \[--no-recover\]/);
    expect(src).toMatch(/--no-recover[^\n]*跳过/);
  });

  it('旗标判定 = cmd === task && sub === run && rest.includes(--no-recover)，先于 startup 且传 { recover: false }', () => {
    const judge = src.indexOf("cmd === 'task' && sub === 'run' && rest.includes('--no-recover')");
    const guard = src.indexOf('assertNoUnknownCommandFlags(cmd, sub, rest)');
    const pass = src.indexOf("{ recover: false }");
    const startup = src.indexOf(".startup('cli'");
    expect(judge).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(-1);
    expect(startup).toBeGreaterThan(judge); // 判定先于 startup 调用（startup 调用表达式以 .startup('cli' 起、含 { recover: false } 实参）
    expect(pass).toBeGreaterThan(startup);
    expect(startup).toBeGreaterThan(guard); // 守卫先行：其它命令带该旗标零副作用退出
  });
});

// ---------- ② spawn 参数序与环境 ----------

describe('WP8-1A ② buildResumeSpawnArgs 恒追加 --no-recover / buildRunSpawnArgs run 形态参数序', () => {
  it('resume 形态：参数序 = [...execArgv, cliEntry, task run --resume <id> --resumed-by <by> --by <by> --no-recover]', () => {
    const args = buildResumeSpawnArgs('t-1', 'approve-spawn', 'ops', { cliEntry: 'D:/repo/dist/cli.js', execArgv: ['--import', 'loader.mjs'] });
    expect(args).toEqual(['--import', 'loader.mjs', 'D:/repo/dist/cli.js', 'task', 'run', '--resume', 't-1', '--resumed-by', 'approve-spawn', '--by', 'ops', '--no-recover']);
  });

  it('run 形态：参数序 = [...execArgv, cliEntry, task run <id> --strategy native --by <by> --no-recover]', () => {
    expect(buildRunSpawnArgs('t-9', 'portal', { cliEntry: 'cli.js', execArgv: [] })).toEqual(['cli.js', 'task', 'run', 't-9', '--strategy', 'native', '--by', 'portal', '--no-recover']);
    expect(buildRunSpawnArgs('t-9', 'portal', { cliEntry: 'cli.js', execArgv: ['--require', 'preflight.cjs'] }))
      .toEqual(['--require', 'preflight.cjs', 'cli.js', 'task', 'run', 't-9', '--strategy', 'native', '--by', 'portal', '--no-recover']);
    // cliEntry 缺省 = defaultCliEntry()
    expect(buildRunSpawnArgs('t-9', 'portal', { execArgv: [] })[0]).toBe(path.resolve(process.argv[1] ?? 'dist/cli.js'));
  });
});

describe('WP8-1A ② spawnChildEnv：剔除门户 Token（大小写不敏感）、钉 SHANHAI_DATA_DIR、其余键保留、入参不被修改', () => {
  it('Token 及其大小写变体被剔除；其它键原样保留；入参对象不变', () => {
    const base = {
      PATH: '/bin', SHANHAI_PORTAL_TOKEN: 'tok-upper', shanhai_portal_token: 'tok-lower', ShAnhai_Portal_Token: 'tok-mixed',
      WP81A_KEEP: 'keep-me', SHANHAI_DATA_DIR: '/old/dir',
    };
    const snapshot = { ...base };
    const env = spawnChildEnv(base, '/pinned/dir');
    expect(env).toEqual({ PATH: '/bin', WP81A_KEEP: 'keep-me', SHANHAI_DATA_DIR: '/pinned/dir' }); // 钉死覆盖继承值
    expect(base).toEqual(snapshot); // 入参对象未被修改
  });

  it('环境中无 Token：仅钉 SHANHAI_DATA_DIR', () => {
    expect(spawnChildEnv({ A: '1' }, '/d')).toEqual({ A: '1', SHANHAI_DATA_DIR: '/d' });
  });
});

describe('WP8-1A ② ResumeService.spawnRun（真实 detached 子进程；夹具子进程回显 argv / cwd / env）', () => {
  /** 回显探针子进程：打印 argv / cwd / 关键环境键后退出（经用例临时目录落盘，不入库为夹具文件） */
  function writeProbe(dataDir: string): string {
    const file = path.join(dataDir, 'wp81a-probe-child.mjs');
    writeFileSync(file, [
      "console.log('argv=' + JSON.stringify(process.argv.slice(2)));",
      "console.log('cwd=' + process.cwd());",
      "console.log('dataDir=' + String(process.env.SHANHAI_DATA_DIR));",
      "console.log('tokenKeys=' + JSON.stringify(Object.keys(process.env).filter((k) => k.toUpperCase() === 'SHANHAI_PORTAL_TOKEN')));",
      "console.log('keep=' + String(process.env.WP81A_KEEP));",
    ].join('\n'));
    return file;
  }

  function makeSvc(dataDir: string, cliEntry: string, execArgv: string[] = []): { svc: ResumeService; pids: number[] } {
    const pids: number[] = [];
    const svc = new ResumeService({ dataDir, repoRoot: process.cwd(), cliEntry, execArgv });
    return { svc, pids };
  }

  async function runAndRead(svc: ResumeService, pids: number[], taskId: string, opts: { resume: boolean; resumedBy?: 'approve-spawn' | 'manual-resume' }): Promise<string> {
    const result = svc.spawnRun(taskId, 'portal', opts);
    pids.push(result.pid);
    expect(result.child.pid).toBe(result.pid); // 返回子进程句柄（调用方挂 exit / error）
    await new Promise<void>((r) => result.child.on('exit', () => r()));
    return readFileSync(result.logFile, 'utf8');
  }

  it('run 形态：argv = task run <id> --strategy native --by <by> --no-recover；cwd = repoRoot；SHANHAI_DATA_DIR 钉死；门户 Token 及其大小写变体不继承；其余键保留', async () => {
    const pids: number[] = [];
    const dataDir = makeTempDir('run', () => Promise.all(pids.map((pid) => waitForProcessExit(pid))));
    const { svc } = makeSvc(dataDir, writeProbe(dataDir));
    vi.stubEnv('SHANHAI_PORTAL_TOKEN', 'wp81a-portal-token'); // 门户进程环境携 Token（A-18 形态）
    vi.stubEnv('WP81A_KEEP', 'kept');

    const out = await runAndRead(svc, pids, 't-run1', { resume: false });

    expect(out).toContain("argv=[\"task\",\"run\",\"t-run1\",\"--strategy\",\"native\",\"--by\",\"portal\",\"--no-recover\"]");
    expect(out).toContain(`cwd=${process.cwd()}`);
    expect(out).toContain(`dataDir=${dataDir}`);
    expect(out).toContain('tokenKeys=[]'); // Token 未进入子进程环境
    expect(out).toContain('keep=kept');
  });

  it('resume 形态：argv = task run --resume <id> --resumed-by <resumedBy> --by <by> --no-recover（缺省 manual-resume）', async () => {
    const pids: number[] = [];
    const dataDir = makeTempDir('res', () => Promise.all(pids.map((pid) => waitForProcessExit(pid))));
    const { svc } = makeSvc(dataDir, writeProbe(dataDir));
    expect(await runAndRead(svc, pids, 't-res1', { resume: true })).toContain("argv=[\"task\",\"run\",\"--resume\",\"t-res1\",\"--resumed-by\",\"manual-resume\",\"--by\",\"portal\",\"--no-recover\"]");
    expect(await runAndRead(svc, pids, 't-res2', { resume: true, resumedBy: 'approve-spawn' })).toContain("argv=[\"task\",\"run\",\"--resume\",\"t-res2\",\"--resumed-by\",\"approve-spawn\",\"--by\",\"portal\",\"--no-recover\"]");
  });

  it('既有调用方行为不变：spawnResume 仍返回 { pid, logFile }（无 child 键）、经同一 spawnRun 路径且恒带 --no-recover', async () => {
    const pids: number[] = [];
    const dataDir = makeTempDir('legacy', () => Promise.all(pids.map((pid) => waitForProcessExit(pid))));
    const { svc } = makeSvc(dataDir, path.resolve('tests/fixtures/resumeChild.mjs'));
    const result = svc.spawnResume('t-legacy', 'portal');
    pids.push(result.pid);
    expect(Object.keys(result).sort()).toEqual(['logFile', 'pid']);
    await waitForProcessExit(result.pid, 10_000);
    expect(svc.readLog('t-legacy')!.content).toContain('"--no-recover"');
    expect(svc.statusOf('t-legacy')!.pid).toBe(result.pid);
    expect(() => svc.spawnRun('../evil', 'portal', { resume: false })).toThrow(/非法字符/); // taskId 白名单守卫沿用
  });

  it('spawn 失败（可执行不存在）：pid 回退 -1，子进程句柄上可观测 error 事件（供 ChatService 内部清理），宿主不崩', async () => {
    const dataDir = makeTempDir('enoent');
    const svc = new ResumeService({ dataDir, repoRoot: process.cwd(), cliEntry: 'cli.js', execPath: path.join(dataDir, 'no-such-executable.exe'), execArgv: [] });
    const result = svc.spawnRun('t-enoent', 'portal', { resume: false });
    expect(result.pid).toBe(-1);
    const err: unknown = await new Promise((r) => result.child.on('error', r));
    expect((err as NodeJS.ErrnoException).code).toBe('ENOENT');
  });
});

// ---------- ③ 两形态真实 detached 子进程实测（A-3） ----------

interface RealCase {
  rt: Runtime;
  dataDir: string;
  children: ChildProcess[];
  pending: http.ServerResponse[];
}

/** 开发态（.ts 入口）装载旗标：tsx 形态同构——argv[1] 为 .ts 脚本，须复现装载器方可执行（此处用 Node 原生 TS 装载 + .js→.ts 解析钩子） */
const TS_HOOK = [
  "import { register } from 'node:module';",
  "register('data:text/javascript,' + encodeURIComponent(\"export async function resolve(s, c, next) { try { return await next(s, c); } catch (e) { if (e && e.code === 'ERR_MODULE_NOT_FOUND' && s.endsWith('.js')) { return next(s.slice(0, -3) + '.ts', c); } throw e; } }\"), import.meta.url);",
].join('\n');

interface SpawnForm { label: string; prepare: (dataDir: string) => { cliEntry: string; execArgv: string[] } }

const FORMS: SpawnForm[] = [
  { label: 'dist', prepare: () => ({ cliEntry: path.resolve('dist/cli.js'), execArgv: [] }) },
  {
    label: 'tsx-同构（.ts 入口 + 装载旗标）',
    prepare: (dataDir) => {
      const hook = path.join(dataDir, 'wp81a-ts-hook.mjs');
      writeFileSync(hook, TS_HOOK);
      // Windows 绝对路径的 --import 须 file:// URL
      return { cliEntry: path.resolve('src/cli.ts'), execArgv: ['--experimental-transform-types', '--import', pathToFileURL(hook).href] };
    },
  },
];

async function setupReal(label: string, script: MockScript): Promise<RealCase> {
  const pending: http.ServerResponse[] = [];
  const children: ChildProcess[] = [];
  const fake = http.createServer((_req, res) => { pending.push(res); }); // 模型调用挂起直到测试放行
  let rt: Runtime | undefined;
  const dataDir = makeTempDir(label, async () => {
    for (const c of children) c.kill();
    await Promise.all(children.filter((c) => c.pid !== undefined).map((c) => waitForProcessExit(c.pid!)));
    fake.closeAllConnections();
    await new Promise<void>((r) => fake.close(() => r()));
    rt?.close();
  });
  rt = Runtime.withProvider(new MockProvider(script), ['mock-model'], dataDir, process.cwd());
  rt.startup('test');
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  const port = (fake.address() as { port: number }).port;
  // 子进程运行时配置：Anthropic 兼容端点指向本进程的假端点（回环 http，F-08 放行）
  writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    providers: { anthropic: { baseUrl: `http://127.0.0.1:${port}`, authTokenEnv: 'WP81A_TOKEN', models: ['mock-model'] } },
  }));
  return { rt, dataDir, children, pending };
}

/** 经 ResumeService.spawnRun 拉起真实 CLI detached 子进程，放行假端点直至子进程退出；返回退出码与日志 */
async function spawnReal(c: RealCase, svc: ResumeService, taskId: string, resume: boolean): Promise<{ code: number | null; log: string }> {
  vi.stubEnv('SHANHAI_CONFIG', path.join(c.dataDir, 'config.json'));
  vi.stubEnv('WP81A_TOKEN', 'wp81a-dummy-token');
  const result = svc.spawnRun(taskId, 'wp81a', resume ? { resume: true, resumedBy: 'manual-resume' } : { resume: false });
  vi.unstubAllEnvs(); // env 在 spawn 时刻已复制
  c.children.push(result.child);
  const exited = new Promise<number | null>((r) => result.child.on('exit', (code) => r(code)));
  const watchdog = setTimeout(() => result.child.kill(), 45_000); // 卡死兜底：超时杀子进程（exit 事件随之落定，断言面给出非 0 码）
  const pump = setInterval(() => {
    for (const res of c.pending.splice(0)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: validJson }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    }
  }, 20);
  try {
    const code = await exited;
    return { code, log: readFileSync(result.logFile, 'utf8') };
  } finally {
    clearInterval(pump);
    clearTimeout(watchdog);
    for (const res of c.pending.splice(0)) res.destroy();
  }
}

describe('WP8-1A ③ 两形态真实 detached 子进程实测（A-3）：run / resume × { dist, .ts 入口 + 装载旗标 }', () => {
  beforeAll(() => {
    // dist 形态：先构建（等价 npm run build；产物 dist/ 已入 .gitignore）
    execFileSync(process.execPath, [path.resolve('node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], { stdio: 'pipe', timeout: 120_000 });
  }, 120_000);

  for (const form of FORMS) {
    const makeSvc = (c: RealCase) => {
      const { cliEntry, execArgv } = form.prepare(c.dataDir);
      return new ResumeService({ dataDir: c.dataDir, repoRoot: process.cwd(), cliEntry, execArgv });
    };

    it(`[${form.label}] run：真实 CLI 子进程执行 Queued 任务 → exit 0 / succeeded；--no-recover 生效（另一进程的死 Running 行不被终局化，随后非豁免启动才终局化）`, { timeout: 90_000 }, async () => {
      const c = await setupReal('real-run', []);
      registerAndRelease(c.rt, sampleSpec({ agentId: 'real-run-a' }));
      const taskId = c.rt.tasks.createTask('real-run-a', validInput, 't');
      const zombie = seedDeadRunning(c.rt, 'real-run-a');

      const { code, log } = await spawnReal(c, makeSvc(c), taskId, false);

      expect(code).toBe(0);
      expect(c.rt.tasks.getTask(taskId).status).toBe('succeeded');
      expect(log).toContain('[startup] --no-recover：跳过崩溃恢复扫描（who=cli）');
      expect(log).not.toContain('[recover]');
      expect(log).toContain('"status": "succeeded"');
      expect(c.rt.tasks.getTask(zombie).status).toBe('running'); // 豁免：回合子进程的启动不恢复他人的死 Running 行
      expect(crashMarked(c.rt, zombie)).toBe(false);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(c.rt.startup('cli').crashMarkedTasks).toEqual([zombie]); // 对照：非豁免启动照常终局化
    });

    it(`[${form.label}] resume：真实 CLI 子进程续跑已批准的 Paused 任务 → exit 0 / succeeded`, { timeout: 90_000 }, async () => {
      // 审批挂起须经子进程也能执行的工具：l3-op 为进程内假实现（子进程无此 impl），改用内置 L3 委托原语（父挂起 → 批准 → 子进程续跑：委托子任务 → 父终态）
      const c = await setupReal('real-resume', [{ kind: 'tool_use', calls: [{ id: 'd1', toolId: 'task-delegate', args: { agentId: 'real-child', input: validInput } }] }]);
      registerAndRelease(c.rt, sampleSpec({ agentId: 'real-child' }));
      registerAndRelease(c.rt, sampleSpec({
        agentId: 'real-resume-a',
        tools: [{ toolId: 'task-delegate', riskLevel: 'L3', controlledFields: { targetWhitelist: ['real-child'] } }],
        extraTop: { approvalPolicy: { mode: 'onHighRisk', timeoutMs: 86400000 } },
      }));
      const taskId = c.rt.tasks.createTask('real-resume-a', validInput, 't');
      expect((await c.rt.tasks.runTask(taskId)).status === 'paused').toBe(true); // 留下 PauseSnapshot
      c.rt.approvals.approve(c.rt.approvals.pendingForTask(taskId)!.requestId, 'human');

      const { code, log } = await spawnReal(c, makeSvc(c), taskId, true);

      expect(code).toBe(0);
      expect(c.rt.tasks.getTask(taskId).status).toBe('succeeded');
      expect(log).toContain('[startup] --no-recover：跳过崩溃恢复扫描（who=cli）');
      expect(c.rt.trace.readEvents(taskId).map((e) => e.eventType)).toContain('task_resumed');
    });
  }
});
