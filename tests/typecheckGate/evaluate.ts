// tests 类型检查门的判断（TASK-489）。纯函数：只对交给它的数据作判断，不启动进程、不读写文件（那些集中在 io.ts）。
//
// 通过条件（裁决 TASK-488 第二部分第 1 条）——下面五项同时成立才通过，任何一项不成立都判失败，并写明是哪一项、涉及哪些文件：
//   1. tsc 子进程正常启动并退出；
//   2. 退出码是 1，并且解析出的错误不少于 1 条；
//   3. 输出里的每一个非空行都属于某一条已解析的错误（起始行或它的缩进续行）；
//   4. 按文件计数不超过基线：总数不超过基线总数；基线里每个文件不超过它原来的条数；不在基线里的文件必须是 0 条；
//   5. 抑制指令不超过基线：三种指令在检查范围内的出现次数，逐文件不超过基线里的登记。
// 范围守卫是一项独立的检查，与上面五项是与的关系：Vitest 会执行的每一个测试文件都必须在 tsc 的检查范围内。
// 基线清零（错误总数为 0）以后自动改成严格模式：退出码是 0 且输出为空才通过；范围守卫与抑制指令的检查照常进行。
//
// 为什么第 2、3 项缺一不可：配置文件不存在时 tsc 只输出一行不带位置的「error TS5058」，退出码是 1；
// 只数带位置的错误行会得到 0 条，看起来就像「没有新增错误」。
import { baselineErrorTotal, baselineFromObserved, directiveLabel, DIRECTIVES, type Baseline, type ObservedCounts, type SuppressionCounts } from './baseline.js';
import { countByFile, parseTscOutput, type ParsedTscOutput } from './parseTscOutput.js';

/** 一次 tsc 运行的原始结果。spawnErrorCode、signal、exitCode 三者里只有一个带值 */
export interface TscRun {
  /** 进程没有启动时的错误码（例如 ENOENT）；正常启动为 null */
  spawnErrorCode: string | null;
  /** 被信号终止时的信号名；超过时限被门终止时是 TSC_TIMEOUT_SIGNAL；正常退出为 null */
  signal: string | null;
  /** 退出码；没有正常退出（没有启动或被信号终止）为 null */
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** TscRun.signal 的一个取值：tsc 超过时限，被门终止（不是操作系统的信号名） */
export const TSC_TIMEOUT_SIGNAL = 'TIMEOUT';

/** 判断所需的全部输入。反例用例直接构造这份输入，只需要改动其中一处 */
export interface GateInput {
  tsc: TscRun;
  /** 基线文件无法解析时为 null，同时在 inputErrors 里说明原因 */
  baseline: Baseline | null;
  /** Vitest 将执行的测试文件（相对仓库根，正斜杠），按 vitest.config.ts 的 test.include 枚举 */
  testFiles: readonly string[];
  /** tsc 检查范围内的仓库内文件（相对仓库根，正斜杠） */
  checkedFiles: readonly string[];
  /** 检查范围内各文件的抑制指令计数 */
  suppressions: Readonly<Record<string, SuppressionCounts>>;
  /** 输入读取失败的原因（基线文件损坏、读不到 test.include、拿不到 tsc 的文件清单等）；有任何一条即判失败 */
  inputErrors: readonly string[];
}

/** 失败原因的种类：tsc-* 与 exit-code 等对应五项通过条件，scope-gap 是范围守卫，input-invalid 是输入读取失败 */
export type FailureKind =
  | 'tsc-not-started'
  | 'tsc-abnormal-exit'
  | 'exit-code'
  | 'no-errors-parsed'
  | 'output-not-empty'
  | 'unclassified-lines'
  | 'total-exceeded'
  | 'file-exceeded'
  | 'file-not-in-baseline'
  | 'suppression-exceeded'
  | 'scope-gap'
  | 'input-invalid';

export interface GateFailure {
  kind: FailureKind;
  message: string;
}

export interface GateCounts {
  errors: number;
  files: number;
  suppressions: number;
}

export interface GateVerdict {
  ok: boolean;
  /** 基线的错误总数为 0：严格模式 */
  strict: boolean;
  observed: GateCounts;
  baseline: GateCounts | null;
  /** Vitest 将执行的测试文件数与 tsc 检查范围内的仓库内文件数 */
  scope: { testFiles: number; checkedFiles: number };
  failures: GateFailure[];
  /** tsc 的运行结果是否可信，见 isTrustedRun；不可信的运行不能用来更新基线 */
  trusted: boolean;
  /** 给人看的结论：通过时是一行摘要，失败时逐项列出原因 */
  report: string;
}

/** 失败信息里最多逐行列出多少行，超出的只报行数 */
const LIST_LIMIT = 30;

function listLines(lines: readonly string[]): string {
  const shown = lines.slice(0, LIST_LIMIT).map((line) => `    ${line}`);
  const rest = lines.length - shown.length;
  return rest > 0 ? [...shown, `    ……另有 ${rest} 行`].join('\n') : shown.join('\n');
}

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

/** 范围守卫：列出会被 Vitest 执行、却不在 tsc 检查范围内的测试文件（保持传入顺序） */
export function findScopeGaps(testFiles: readonly string[], checkedFiles: readonly string[]): string[] {
  const checked = new Set(checkedFiles);
  return testFiles.filter((file) => !checked.has(file));
}

function countSuppressionEntry(entry: SuppressionCounts | undefined): number {
  return sum(DIRECTIVES.map((directive) => entry?.[directive] ?? 0));
}

function countObservation(errors: Readonly<Record<string, number>>, suppressions: Readonly<Record<string, SuppressionCounts>>): GateCounts {
  return {
    errors: sum(Object.values(errors)),
    files: Object.keys(errors).length,
    suppressions: sum(Object.values(suppressions).map(countSuppressionEntry)),
  };
}

const sortedKeys = (record: Readonly<Record<string, unknown>>): string[] => Object.keys(record).sort();

/** 第 4、5 项：按文件计数与抑制指令都不超过基线。门的判断与更新基线共用这一段 */
export function compareWithBaseline(baseline: Baseline, observed: ObservedCounts): GateFailure[] {
  const failures: GateFailure[] = [];
  const actualTotal = sum(Object.values(observed.errors));
  const baselineTotal = baselineErrorTotal(baseline);
  if (actualTotal > baselineTotal) {
    failures.push({ kind: 'total-exceeded', message: `【第 4 项】错误总数超过基线：基线 ${baselineTotal} 条，实际 ${actualTotal} 条。` });
  }
  const exceeded: string[] = [];
  const notInBaseline: string[] = [];
  for (const file of sortedKeys(observed.errors)) {
    const actual = observed.errors[file] ?? 0;
    const allowed = baseline.errors[file];
    if (allowed === undefined) notInBaseline.push(`${file}：${actual} 条`);
    else if (actual > allowed) exceeded.push(`${file}：基线 ${allowed}，实际 ${actual}`);
  }
  if (exceeded.length > 0) {
    failures.push({ kind: 'file-exceeded', message: `【第 4 项】下列文件的错误条数超过基线：\n${listLines(exceeded)}` });
  }
  if (notInBaseline.length > 0) {
    failures.push({ kind: 'file-not-in-baseline', message: `【第 4 项】下列文件不在基线里，却有类型错误：\n${listLines(notInBaseline)}` });
  }

  const suppressionsOver: string[] = [];
  for (const file of sortedKeys(observed.suppressions)) {
    for (const directive of DIRECTIVES) {
      const actual = observed.suppressions[file]?.[directive] ?? 0;
      const allowed = baseline.suppressions[file]?.[directive] ?? 0;
      if (actual > allowed) suppressionsOver.push(`${file}：${directiveLabel(directive)} 基线 ${allowed} 处，实际 ${actual} 处`);
    }
  }
  if (suppressionsOver.length > 0) {
    failures.push({ kind: 'suppression-exceeded', message: `【第 5 项】下列文件的抑制指令超过基线登记：\n${listLines(suppressionsOver)}` });
  }
  return failures;
}

function scopeFailure(gaps: readonly string[]): GateFailure {
  return {
    kind: 'scope-gap',
    message: `【范围守卫】下列测试文件会被 Vitest 执行，但不在 tsc 的检查范围内（${gaps.length} 个）。把它们放进 tsconfig.tests.json 的 include，或者不要让 vitest.config.ts 的 test.include 匹配到它们：\n${listLines(gaps)}`,
  };
}

/**
 * tsc 的运行结果是否可信：进程正常启动并退出，并且退出码与输出互相吻合——
 * 退出码是 1 时解析出不少于 1 条错误、且没有无法归类的行；退出码是 0 时输出为空。
 * 不可信的运行，实测结果不能用来更新基线：配置文件不存在时解析出 0 条错误，不能据此把基线清空。
 * 前提：「退出码 0 且输出为空」只有在类型检查确实开着时，才代表「没有类型错误」。
 * 配置里写了 noCheck 时 tsc 同样是退出码 0、输出为空，这里无从分辨；由 io.ts 的 TYPECHECK_ARGS 固定带「--noCheck false」来保证。
 */
function isTrustedRun(tsc: TscRun, parsed: ParsedTscOutput): boolean {
  if (tsc.spawnErrorCode !== null || tsc.signal !== null || tsc.exitCode === null) return false;
  if (tsc.exitCode === 0) return parsed.nonEmptyLines.length === 0;
  return tsc.exitCode === 1 && parsed.diagnostics.length > 0 && parsed.unclassified.length === 0;
}

/** 第 1、2 项，以及依赖 tsc 输出的第 3、4 项 */
function evaluateTsc(
  tsc: TscRun,
  strict: boolean,
  baseline: Baseline,
  suppressions: Readonly<Record<string, SuppressionCounts>>,
  parsed: ParsedTscOutput,
): { failures: GateFailure[]; errors: Record<string, number> } {
  const errors = countByFile(parsed.diagnostics);
  const failures: GateFailure[] = [];
  if (tsc.spawnErrorCode !== null) {
    failures.push({
      kind: 'tsc-not-started',
      message: `【第 1 项】tsc 子进程没有启动（错误码 ${tsc.spawnErrorCode}）。常见原因是依赖没有安装：先在本仓库执行 npm install。`,
    });
  } else if (tsc.signal !== null || tsc.exitCode === null) {
    const how = tsc.signal === TSC_TIMEOUT_SIGNAL ? '超过时限仍然没有结束，已被终止（多半是机器负载过高，单独重跑这道门确认）' : `没有正常退出${tsc.signal === null ? '' : `：被信号 ${tsc.signal} 终止`}`;
    failures.push({ kind: 'tsc-abnormal-exit', message: `【第 1 项】tsc 子进程${how}。` });
  } else if (strict) {
    if (tsc.exitCode !== 0) {
      failures.push({ kind: 'exit-code', message: `【第 2 项】基线已经清零，tsc 的退出码应当是 0，实际是 ${tsc.exitCode}。` });
    }
    if (parsed.nonEmptyLines.length > 0) {
      failures.push({ kind: 'output-not-empty', message: `【第 2 项】基线已经清零，tsc 的输出应当为空，实际有 ${parsed.nonEmptyLines.length} 个非空行：\n${listLines(parsed.nonEmptyLines)}` });
    }
    failures.push(...compareWithBaseline(baseline, { errors, suppressions }));
  } else {
    if (tsc.exitCode !== 1) {
      const hint = tsc.exitCode === 0 ? '若存量错误已经全部修掉，请把基线更新为 0（更新办法见 tests/typecheckGate.test.ts 文件头）。' : '输出里没有可解析的错误时，多半是 tsconfig.tests.json 出了问题。';
      failures.push({
        kind: 'exit-code',
        message: `【第 2 项】基线里还有 ${baselineErrorTotal(baseline)} 条错误，tsc 的退出码应当是 1，实际是 ${tsc.exitCode}。${hint}\n${listLines(parsed.nonEmptyLines) || '    （输出为空）'}`,
      });
    }
    if (tsc.exitCode === 1 && parsed.diagnostics.length === 0) {
      // stderr 里有内容，说明出问题的是 tsc 进程本身（启动失败、被终止），不是配置文件
      const hint = tsc.stderr.trim() === '' ? '多半是 tsconfig.tests.json 不存在或已损坏' : '输出里有来自 stderr 的内容，多半是 tsc 进程本身出了问题（启动失败、被终止），不是 tsconfig.tests.json 的问题';
      failures.push({ kind: 'no-errors-parsed', message: `【第 2 项】tsc 的退出码是 1，但输出里没有解析出任何一条错误（${hint}）：\n${listLines(parsed.nonEmptyLines)}` });
    }
    if (parsed.unclassified.length > 0) {
      failures.push({ kind: 'unclassified-lines', message: `【第 3 项】输出里有 ${parsed.unclassified.length} 行无法归入任何一条错误：\n${listLines(parsed.unclassified)}` });
    }
    if (tsc.exitCode === 1) failures.push(...compareWithBaseline(baseline, { errors, suppressions }));
  }
  return { failures, errors };
}

/** 判断一次 tsc 运行是否通过门 */
export function evaluateGate(input: GateInput): GateVerdict {
  const failures: GateFailure[] = input.inputErrors.map((message): GateFailure => ({ kind: 'input-invalid', message: `【输入】${message}` }));
  const gaps = findScopeGaps(input.testFiles, input.checkedFiles);
  if (gaps.length > 0) failures.push(scopeFailure(gaps));

  const parsed = parseTscOutput(input.tsc.stdout, input.tsc.stderr);
  const baseline = input.baseline;
  const strict = baseline === null ? false : baselineErrorTotal(baseline) === 0;
  let observed: GateCounts = { errors: 0, files: 0, suppressions: countObservation({}, input.suppressions).suppressions };
  let baselineCounts: GateCounts | null = null;
  if (baseline !== null) {
    baselineCounts = countObservation(baseline.errors, baseline.suppressions);
    const evaluated = evaluateTsc(input.tsc, strict, baseline, input.suppressions, parsed);
    failures.push(...evaluated.failures);
    observed = countObservation(evaluated.errors, input.suppressions);
  }

  const scope = { testFiles: input.testFiles.length, checkedFiles: input.checkedFiles.length };
  const ok = failures.length === 0;
  const report = ok ? passingReport(strict, observed, baselineCounts, scope) : `门未通过，${failures.length} 项不成立：\n${failures.map((f) => f.message).join('\n')}`;
  return { ok, strict, observed, baseline: baselineCounts, scope, failures, trusted: isTrustedRun(input.tsc, parsed), report };
}

function passingReport(strict: boolean, observed: GateCounts, baseline: GateCounts | null, scope: { testFiles: number; checkedFiles: number }): string {
  const errorsPart = strict ? '基线已清零，tsc 退出码 0 且输出为空' : `tsc 报出 ${observed.errors} 条类型错误（${observed.files} 个文件），不超过基线的 ${baseline?.errors ?? 0} 条（${baseline?.files ?? 0} 个文件）`;
  return `通过：${errorsPart}；抑制指令 ${observed.suppressions} 处，不超过基线登记的 ${baseline?.suppressions ?? 0} 处；Vitest 执行的 ${scope.testFiles} 个测试文件全部在 tsc 的检查范围内（检查范围内共 ${scope.checkedFiles} 个仓库内文件）。`;
}

/**
 * 能否按这次运行的结果更新基线：tsc 的运行结果必须可信，输入读取没有失败，范围守卫没有缺口。
 * 通过这一条之后还要过 proposeBaselineUpdate 的「只允许缩小」，两关都过才会写文件（见 io.ts 的 updateBaselineFile）。
 * 存量错误全部修掉、基线还没有更新为 0 的时候，门会因为没有满足「退出码是 1」而判失败，但运行结果仍然可信，可以据此更新。
 */
export function canUpdateBaseline(verdict: GateVerdict): boolean {
  return verdict.trusted && !verdict.failures.some((failure) => failure.kind === 'scope-gap' || failure.kind === 'input-invalid');
}

/**
 * 带更新开关的一次运行是不是「存量错误全部修掉、基线被更新为 0」：
 * 门只因为没有满足「退出码是 1」而判失败，并且基线确实更新成功了。这时守卫用例要重新运行一次门，确认它按严格模式通过。
 */
export function isZeroingUpdate(verdict: GateVerdict, update: BaselineUpdate | null): boolean {
  return update?.ok === true && !verdict.ok && verdict.failures.every((failure) => failure.kind === 'exit-code');
}

export type BaselineUpdate = { ok: true; changed: boolean; next: Baseline } | { ok: false; failures: GateFailure[] };

/**
 * 按实测结果提出新的基线，只允许缩小：任何文件的条数不得增加，不得新增文件，抑制指令不得增加。
 * 与门共用同一段比较，所以会被门拦下的情形（第 4、5 项不成立）在这里一律拒绝，不给出新基线。
 */
export function proposeBaselineUpdate(baseline: Baseline, observed: ObservedCounts): BaselineUpdate {
  const failures = compareWithBaseline(baseline, observed);
  if (failures.length > 0) return { ok: false, failures };
  const next = baselineFromObserved(observed);
  return { ok: true, changed: JSON.stringify(next) !== JSON.stringify(baselineFromObserved(baseline)), next };
}
