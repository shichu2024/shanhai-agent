import type { Stats } from 'node:fs';
import { lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * 测试临时目录收口（TASK-351）。
 *
 * 背景：各测试用 mkdtempSync(path.join(tmpdir(), '前缀-')) 建独立 dataDir/repoRoot，
 * 跑完不删，%TEMP% 五天累积 10 万+ 目录（约 40 GB）。
 *
 * 机制：每次 vitest 运行先在本机 Temp 下建一个本次运行专属根目录，并把本进程的
 * TEMP/TMP 指过去——worker 与测试派生的子进程均继承环境变量，所有 os.tmpdir() 调用
 * 都落在该根下；运行结束后整根删除（含 v8 覆盖率原始文件的临时目录）。
 *
 * 兜底：运行被强杀（Ctrl+C / 平台超时）时 teardown 不会执行，根目录名带 pid，
 * 下次运行启动时清理 pid 已不存在的陈旧根。
 */

const ROOT_PREFIX = 'shanhai-vitest-';

let runRoot: string | undefined;

function sweepStaleRoots(base: string): number {
  let swept = 0;
  for (const name of readdirSync(base)) {
    if (!name.startsWith(ROOT_PREFIX)) continue;
    const full = path.join(base, name);
    let st: Stats | undefined;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    // 符号链接/junction 一律不碰（防根目录名被指向别处后递归误删）
    if (!st.isDirectory() || st.isSymbolicLink() || isProcessAlive(parsePid(name))) continue;
    try {
      rmSync(full, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      swept += 1;
    } catch {
      // 占用中的陈旧根留待下次运行再清
    }
  }
  return swept;
}

function parsePid(name: string): number {
  return Number(name.slice(ROOT_PREFIX.length).split('-')[0]);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true; // 名字不合规按"在用"处理，宁可不删
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// 注意：vitest v5 规定「导出 default 时只取 default、忽略 teardown」，故这里用具名导出。
export function setup(): void {
  const base = tmpdir();
  sweepStaleRoots(base);
  runRoot = mkdtempSync(path.join(base, `${ROOT_PREFIX}${process.pid}-`));
  process.env.TEMP = runRoot;
  process.env.TMP = runRoot;
}

export function teardown(): void {
  if (!runRoot) return;
  try {
    rmSync(runRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    console.warn(`[globalSetup] 本次运行的临时根未能删除，将由下次运行兜底清理：${runRoot}`);
  }
}
