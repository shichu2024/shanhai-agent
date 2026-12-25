// tests 类型检查门读写层的用例（TASK-489）：启动 tsc 的时限处理、读取 test.include、按它枚举测试文件、反例 10（配置启用 noCheck）。
// 这里会启动子进程、读写临时目录（经 tests/helpers.ts 的 makeTempDir 创建并自动清理），其余判断函数的用例在 unit.test.ts。
import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { configDefaults } from 'vitest/config';
import { makeTempDir, waitForProcessExit } from '../helpers.js';
import { TSC_TIMEOUT_SIGNAL } from './evaluate.js';
import { listTestFiles, readVitestPatterns, runTsc } from './io.js';
import { runGate } from './runGate.js';

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0); // 信号 0 只探测进程是否存在，不发送任何信号
    return true;
  } catch {
    return false;
  }
};

/** 轮询等待文件出现（子进程写入需要一点时间） */
async function waitForFile(file: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`等待文件超时：${file}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** 占位的 tsc 脚本：像 TypeScript 7 的入口脚本一样，启动一个继承输出管道的子进程，然后自己也不退出。两个进程的 PID 写到上一级的 pids.txt */
const FAKE_TSC = [
  "const { spawn } = require('node:child_process');",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1000000)'], { stdio: 'inherit' });",
  "fs.writeFileSync(path.join(__dirname, '..', 'pids.txt'), process.pid + ' ' + child.pid + '\\n');",
  'setInterval(() => {}, 1000);',
  '',
].join('\n');

describe('TASK-489 tests 类型检查门的读写层', () => {
  it('读取 vitest.config.ts 的 test.include：有显式声明，取值与 Vitest 的默认规则相同；test.exclude 没有声明时取 Vitest 的默认排除项', () => {
    const patterns = readVitestPatterns();
    expect('include' in patterns).toBe(true);
    if (!('include' in patterns)) return;
    expect(patterns.include).toEqual(['**/*.{test,spec}.?(c|m)[jt]s?(x)']);
    expect(patterns.exclude).toEqual(configDefaults.exclude);
  });

  it('按 test.include / test.exclude 枚举测试文件：与 Vitest 的匹配规则一致，node_modules 下的不算', async () => {
    const root = makeTempDir('typecheck-glob');
    for (const file of ['tests/a.test.ts', 'tests/nested/b.spec.js', 'src/c.test.mjs', 'x.ts', 'node_modules/dep/d.test.js', '.hidden/e.test.ts']) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), '', 'utf8');
    }
    const patterns = readVitestPatterns();
    if (!('include' in patterns)) throw new Error('vitest.config.ts 的 test.include 应当可以读取');
    expect(await listTestFiles(root, patterns)).toEqual(['.hidden/e.test.ts', 'src/c.test.mjs', 'tests/a.test.ts', 'tests/nested/b.spec.js']);
  });

  it('tsc 超过时限：到点就给出「被终止」的结果，并结束整棵进程树', { timeout: 30_000 }, async () => {
    const fakeRoot = makeTempDir('typecheck-timeout');
    const binDir = path.join(fakeRoot, 'node_modules', 'typescript', 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(path.join(binDir, 'tsc'), FAKE_TSC, 'utf8');

    const startedAt = Date.now();
    const run = await runTsc(fakeRoot, [], 800);
    expect(run).toMatchObject({ spawnErrorCode: null, signal: TSC_TIMEOUT_SIGNAL, exitCode: null });
    expect(Date.now() - startedAt).toBeLessThan(15_000);

    const pidsFile = path.join(fakeRoot, 'node_modules', 'typescript', 'pids.txt');
    await waitForFile(pidsFile, 10_000);
    const pids = readFileSync(pidsFile, 'utf8').trim().split(' ').map(Number);
    const [launcherPid, compilerPid] = pids;
    expect(launcherPid).toBeGreaterThan(0);
    expect(compilerPid).toBeGreaterThan(0);
    await waitForProcessExit(launcherPid, 10_000);
    await waitForProcessExit(compilerPid, 10_000);
    expect(isAlive(launcherPid), '入口进程应当已经结束').toBe(false);
    expect(isAlive(compilerPid), '入口进程启动的子进程应当已经结束（不能成为孤儿进程）').toBe(false);
  });
});

/**
 * 占位的 tsc 脚本（反例 10）：把每次收到的参数追加到上一级的 argv.log，并按 TypeScript 7.0.2 的实测行为给出固定的结果——
 * 配置里写了 noCheck 时不做类型检查（退出码 0、输出为空），除非命令行用「--noCheck false」把它关掉；
 * 否则原样打印上一级的 report.txt，以退出码 1 结束。带 --listFilesOnly 时列出仓库内 node_modules 以外的全部文件。
 * 真实的 tsc 在这种配置下的表现由端到端验证核对（归档目录 rework/nocheck-after），这里验证的是门传给 tsc 的参数。
 */
const FAKE_TSC_NO_CHECK = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const args = process.argv.slice(2);",
  "const here = path.join(__dirname, '..');",
  "fs.appendFileSync(path.join(here, 'argv.log'), JSON.stringify(args) + '\\n');",
  "if (args.includes('--listFilesOnly')) {",
  "  const root = process.cwd();",
  "  for (const entry of fs.readdirSync(root, { recursive: true })) {",
  "    if (entry.startsWith('node_modules') || fs.statSync(path.join(root, entry)).isDirectory()) continue;",
  "    process.stdout.write(path.join(root, entry) + '\\n');",
  "  }",
  "  process.exit(0);",
  "}",
  "const config = JSON.parse(fs.readFileSync('tsconfig.tests.json', 'utf8'));",
  "const at = args.indexOf('--noCheck');",
  "const noCheckOff = at >= 0 && args[at + 1] === 'false';",
  "if (config.compilerOptions.noCheck === true && !noCheckOff) process.exit(0);",
  "process.stdout.write(fs.readFileSync(path.join(here, 'report.txt'), 'utf8'));",
  'process.exit(1);',
  '',
].join('\n');

/** 搭一个最小的仓库：一个测试文件，基线登记它有 1 条错误；占位的 tsc 报出的也正是这 1 条 */
function makeNoCheckRoot(noCheck: boolean): string {
  const root = makeTempDir('typecheck-nocheck');
  const typescriptDir = path.join(root, 'node_modules', 'typescript');
  mkdirSync(path.join(typescriptDir, 'bin'), { recursive: true });
  mkdirSync(path.join(root, 'tests', 'typecheckGate'), { recursive: true });
  writeFileSync(path.join(typescriptDir, 'bin', 'tsc'), FAKE_TSC_NO_CHECK, 'utf8');
  writeFileSync(path.join(typescriptDir, 'report.txt'), "tests/a.test.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.\n", 'utf8');
  writeFileSync(path.join(root, 'tests', 'a.test.ts'), 'export const a = 1;\n', 'utf8');
  writeFileSync(path.join(root, 'tsconfig.tests.json'), JSON.stringify({ compilerOptions: noCheck ? { noCheck: true } : {} }), 'utf8');
  writeFileSync(path.join(root, 'tests', 'typecheckGate', 'baseline.json'), `${JSON.stringify({ version: 1, errors: { 'tests/a.test.ts': 1 }, suppressions: {} }, null, 2)}\n`, 'utf8');
  return root;
}

/** 从 argv.log 里取出类型检查那次调用的参数（不带 --listFilesOnly 的那一次） */
function typecheckArgs(root: string): string[] {
  const log = readFileSync(path.join(root, 'node_modules', 'typescript', 'argv.log'), 'utf8');
  const calls: string[][] = log.trim().split('\n').map((line) => JSON.parse(line));
  return calls.find((args) => !args.includes('--listFilesOnly')) ?? [];
}

describe('TASK-489 反例 10：配置启用 noCheck', () => {
  it('类型检查那次调用传给 tsc 的参数里带有「--noCheck false」，让命令行覆盖配置文件', { timeout: 30_000 }, async () => {
    const root = makeNoCheckRoot(false);
    const run = await runGate({ root });
    expect(run.verdict.ok, run.verdict.report).toBe(true);
    const args = typecheckArgs(root);
    expect(args).toContain('--noEmit');
    expect(args[args.indexOf('--noCheck') + 1]).toBe('false');
  });

  it('配置启用 noCheck 时，带更新开关运行不会把基线写成 0：基线文件逐字节不变，门实测到的条数不变', { timeout: 30_000 }, async () => {
    const root = makeNoCheckRoot(true);
    const baselineFile = path.join(root, 'tests', 'typecheckGate', 'baseline.json');
    const before = readFileSync(baselineFile, 'utf8');
    const run = await runGate({ root, updateBaseline: true });
    expect(readFileSync(baselineFile, 'utf8')).toBe(before);
    expect(run.verdict.ok, run.verdict.report).toBe(true);
    expect(run.verdict.observed.errors).toBe(1);
    expect(run.baselineUpdate?.ok).toBe(true);
    if (run.baselineUpdate?.ok !== true) return;
    expect(run.baselineUpdate.changed).toBe(false);
  });
});
