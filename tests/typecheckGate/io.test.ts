// tests 类型检查门读写层的用例（TASK-489）：启动 tsc 的时限处理、读取 test.include、按它枚举测试文件。
// 这里会启动子进程、读写临时目录（经 tests/helpers.ts 的 makeTempDir 创建并自动清理），其余判断函数的用例在 unit.test.ts。
import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { configDefaults } from 'vitest/config';
import { makeTempDir, waitForProcessExit } from '../helpers.js';
import { TSC_TIMEOUT_SIGNAL } from './evaluate.js';
import { listTestFiles, readVitestPatterns, runTsc } from './io.js';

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
