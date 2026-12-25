// tests 类型检查门的读写层（TASK-489）。所有与外部打交道的操作集中在这里：启动 tsc、枚举测试文件、读源文本、读写基线文件。
// 判断都在 evaluate.ts / parseTscOutput.ts / suppressions.ts / baseline.ts 里，那些是纯函数，用例可以直接把构造好的数据交给它们。
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { glob } from 'tinyglobby';
import { configDefaults } from 'vitest/config';
import vitestConfig from '../../vitest.config.js';
import { parseBaseline, serializeBaseline, type Baseline, type ObservedCounts, type SuppressionCounts } from './baseline.js';
import { canUpdateBaseline, proposeBaselineUpdate, type BaselineUpdate, type GateVerdict, type TscRun, TSC_TIMEOUT_SIGNAL } from './evaluate.js';
import { countSuppressions, type SourceText } from './suppressions.js';

export const TSCONFIG_TESTS = 'tsconfig.tests.json';
/** tsc 的入口脚本：用 process.execPath 直接运行，不经 shell 和 npx（先例：tests/wp8-1a-no-recover.test.ts） */
export const TSC_SCRIPT = 'node_modules/typescript/bin/tsc';
export const BASELINE_FILE = 'tests/typecheckGate/baseline.json';
/**
 * 门做类型检查时传给 tsc 的参数，集中写在这里，门只从这里取（tests/typecheckGate/io.test.ts 断言了实际传给 tsc 的参数）。
 *   -p tsconfig.tests.json --pretty false   每条错误以一行「文件(行,列): error TS」开头，便于解析；
 *   --noEmit                               配置文件损坏时 tsc 可能丢掉配置里的 noEmit 而真的产出文件，门不能在仓库里留下产物；
 *   --noCheck false                        让命令行覆盖配置文件。配置里写了 noCheck 时 tsc 不做类型检查，退出码 0 且输出为空，
 *                                          门会把它当成「存量错误全部修掉」；带更新开关运行时，基线就会被写成 0。
 *                                          带上这一项之后，配置里的 noCheck 不再生效，门照常得到真实的条数。
 */
export const TYPECHECK_ARGS: readonly string[] = ['-p', TSCONFIG_TESTS, '--pretty', 'false', '--noEmit', '--noCheck', 'false'];
/** tsc 单次运行的上限。单独运行时实测约 1 到 3 秒，这里给全量测试与其他用例并行运行时留足余量 */
const TSC_TIMEOUT_MS = 45_000;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 结束自己启动的那个 tsc 启动进程及其后代进程。只按这个进程自己的 PID 结束，不按进程名 */
function terminateProcessTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    // Windows 上结束父进程不会连带结束子进程，要用 taskkill 按 PID 结束整棵进程树
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => undefined);
  } else {
    child.kill('SIGKILL');
  }
}

/**
 * 在仓库根目录下运行 tsc，带回原始结果；不抛错——启动失败、被信号终止、超过时限都如实记在结果里，由判断函数处理。
 * 传给 tsc 的参数由调用方给出：类型检查用 TYPECHECK_ARGS，取检查范围用 --listFilesOnly。
 *
 * 时限由这里自己计时，不用 execFile 的 timeout：TypeScript 7 的入口脚本是一个 Node 进程，它再启动真正的编译器；
 * Windows 上到点只结束入口进程的话，编译器会作为孤儿进程继续运行并占着输出管道，门就要等到编译器自己结束才有结果。
 * 所以到点后先按「被终止」给出结果，再结束整棵进程树。
 * timeoutMs 只在用例里调短，用来验证这条路径；平时用默认值。
 */
export function runTsc(root: string, args: readonly string[], timeoutMs: number = TSC_TIMEOUT_MS): Promise<TscRun> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(root, TSC_SCRIPT), ...args], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (result: TscRun): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error: NodeJS.ErrnoException) => settle({ spawnErrorCode: error.code ?? error.name, signal: null, exitCode: null, stdout, stderr }));
    child.on('close', (exitCode, signal) => settle({ spawnErrorCode: null, signal, exitCode, stdout, stderr }));
    timer = setTimeout(() => {
      settle({ spawnErrorCode: null, signal: TSC_TIMEOUT_SIGNAL, exitCode: null, stdout, stderr });
      terminateProcessTree(child);
    }, timeoutMs);
  });
}

function describeRun(run: TscRun): string {
  if (run.spawnErrorCode !== null) return `进程没有启动，错误码 ${run.spawnErrorCode}`;
  if (run.signal !== null) return `被信号 ${run.signal} 终止`;
  return `退出码 ${run.exitCode ?? '未知'}`;
}

/**
 * 绝对路径或相对仓库根的路径 → 相对仓库根的正斜杠路径。
 * 不在仓库内的文件返回 null；node_modules 里的依赖包文件也返回 null——它们不在 tsconfig.tests.json 的 include 覆盖范围内
 * （只是经 import 进入程序），不属于门的检查范围。
 */
function toRepoRelative(root: string, file: string): string | null {
  const absolute = path.isAbsolute(file) ? file : path.resolve(root, file);
  const relative = path.relative(root, absolute);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  const posix = relative.split(path.sep).join('/');
  return posix === 'node_modules' || posix.startsWith('node_modules/') ? null : posix;
}

/** tsc 检查范围内的仓库内文件。清单直接取自 tsc（--listFilesOnly），不另写一套 include 的匹配规则 */
export type CheckedFiles = { files: string[] } | { error: string };

export async function listCheckedFiles(root: string): Promise<CheckedFiles> {
  const run = await runTsc(root, ['-p', TSCONFIG_TESTS, '--listFilesOnly']);
  if (run.spawnErrorCode !== null || run.signal !== null || run.exitCode !== 0) {
    return { error: `tsc --listFilesOnly 没有正常结束（${describeRun(run)}），无法取得检查范围。${run.stderr.trim() ? `\n${run.stderr.trim()}` : ''}` };
  }
  const files = run.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => toRepoRelative(root, line))
    .filter((file): file is string => file !== null);
  if (files.length === 0) return { error: 'tsc --listFilesOnly 没有列出任何仓库内的文件，无法确认检查范围。' };
  return { files };
}

/** vitest.config.ts 里 test.include / test.exclude 的匹配规则 */
export type VitestPatterns = { include: readonly string[]; exclude: readonly string[] } | { error: string };

/** 读 vitest.config.ts 的 test.include（门里不另抄一份）；没有写 test.exclude 时与 Vitest 一样取它的默认排除项 */
export function readVitestPatterns(): VitestPatterns {
  const test = vitestConfig.test;
  const include = test?.include;
  if (!Array.isArray(include) || include.length === 0 || !include.every((pattern) => typeof pattern === 'string' && pattern !== '')) {
    return { error: 'vitest.config.ts 的 test.include 缺失或不是非空的字符串数组，无法枚举 Vitest 执行的测试文件。' };
  }
  return { include, exclude: test?.exclude ?? configDefaults.exclude };
}

/**
 * 按 test.include / test.exclude 枚举 Vitest 将执行的测试文件，相对仓库根、正斜杠、已排序。
 * 匹配引擎与参数同 Vitest 自己枚举测试文件时一致（vitest 5.1.2 的 globProjectFiles：
 * tinyglobby，dot: true，ignore 取 exclude，expandDirectories: false），所以门枚举到的就是 Vitest 会执行的。
 */
export async function listTestFiles(root: string, patterns: { include: readonly string[]; exclude: readonly string[] }): Promise<string[]> {
  const matched = await glob([...patterns.include], { dot: true, cwd: root, ignore: [...patterns.exclude], expandDirectories: false });
  return matched.map((file) => file.split(path.sep).join('/')).sort();
}

/** 读取一批文件的源文本；任何一个读不到都算失败（失败关闭，不带着残缺的清单去数抑制指令） */
export function readSources(root: string, files: readonly string[]): { sources: SourceText[] } | { error: string } {
  const sources: SourceText[] = [];
  for (const file of files) {
    try {
      sources.push({ file, text: readFileSync(path.join(root, file), 'utf8') });
    } catch (error) {
      return { error: `读取检查范围内的文件失败，无法统计抑制指令：${file}（${describeError(error)}）` };
    }
  }
  return { sources };
}

export function countSuppressionsInScope(root: string, checkedFiles: readonly string[]): { suppressions: Record<string, SuppressionCounts> } | { error: string } {
  const sources = readSources(root, checkedFiles);
  return 'error' in sources ? sources : { suppressions: countSuppressions(sources.sources) };
}

/** 读取并解析基线文件；读不到或不合法都作为输入错误返回，不抛错 */
export function readBaselineFile(root: string): { baseline: Baseline } | { error: string } {
  const baselinePath = path.join(root, BASELINE_FILE);
  let text: string;
  try {
    text = readFileSync(baselinePath, 'utf8');
  } catch (error) {
    return { error: `读不到基线文件 ${BASELINE_FILE}：${describeError(error)}` };
  }
  try {
    return { baseline: parseBaseline(text) };
  } catch (error) {
    return { error: `基线文件 ${BASELINE_FILE} 无法解析：${describeError(error)}` };
  }
}

/**
 * 按一次门运行的结果更新基线文件，只允许缩小，并且不写文件就拒绝的情形有三种：
 * 门没有给出可信的运行结果（tsc 没有正常退出、退出码与输出对不上、有无法归类的行）；输入读取失败或范围守卫有缺口；
 * 条数增加、新增文件、抑制指令增加（proposeBaselineUpdate 的「只允许缩小」）。
 * 清零批次修掉一批错误之后运行；调用入口见 tests/typecheckGate.test.ts 文件头。
 */
export function updateBaselineFile(baselinePath: string, observed: ObservedCounts, gate: GateVerdict): BaselineUpdate {
  if (!canUpdateBaseline(gate)) {
    return { ok: false, failures: gate.failures.map((failure) => ({ ...failure, message: `门没有通过，不更新基线：${failure.message}` })) };
  }
  let baseline: Baseline;
  try {
    baseline = parseBaseline(readFileSync(baselinePath, 'utf8'));
  } catch (error) {
    return { ok: false, failures: [{ kind: 'input-invalid', message: `基线文件无法读取或解析，不更新：${describeError(error)}` }] };
  }
  const proposal = proposeBaselineUpdate(baseline, observed);
  if (!proposal.ok) return { ok: false, failures: proposal.failures.map((failure) => ({ ...failure, message: `更新基线被拒绝：${failure.message}` })) };
  if (proposal.changed) writeFileSync(baselinePath, serializeBaseline(proposal.next), 'utf8');
  return proposal;
}
