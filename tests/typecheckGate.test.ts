// tests 类型检查门（TASK-489）。把 tsconfig.tests.json 的类型检查接进 npm test：
// 存量类型错误（TASK-488 摸清的 311 条、85 个文件）按文件计数登记在 tests/typecheckGate/baseline.json，只允许缩小。
//
// 本文件两部分：
//   ① 守卫用例：真的运行门（启动 tsc，约 1 到 3 秒）。门的通过条件五项同时成立——
//      tsc 正常启动并退出；退出码是 1 且解析出的错误不少于 1 条；输出里每个非空行都属于某一条已解析的错误；
//      按文件计数不超过基线；抑制指令不超过基线。范围守卫（Vitest 执行的测试文件全部在 tsc 的检查范围内）另行检查，与五项是与的关系。
//      基线清零以后门自动改成严格模式：退出码 0 且输出为空才通过。
//   ② 九个反例与两组方向用例：把构造好的数据直接交给判断函数（evaluateGate），不启动 tsc；
//      每个反例一条独立用例，同时断言「门失败」和「失败信息指向预期的原因」。
//
// 单独运行这道门：npx vitest run tests/typecheckGate.test.ts --coverage.enabled=false
//   只跑这一个文件时覆盖率必然达不到阈值，所以关掉覆盖率，退出码才只反映门的结果。
// 更新基线（修掉一批错误之后）。只允许缩小：条数增加、新增文件、抑制指令增加都会被拒绝；
// tsc 的运行结果不可信、输入读取失败、范围守卫有缺口时也不更新。被拒绝时不写文件，用例失败并写明原因：
//   SHANHAI_TESTS_TYPECHECK_UPDATE_BASELINE=1 npx vitest run tests/typecheckGate.test.ts --coverage.enabled=false
//   更新之后把 tests/typecheckGate/baseline.json 一起提交。存量错误全部修掉的那一批也用这条命令把基线更新为 0
//   （用例会先更新基线，再重新运行一次门，确认它按严格模式通过）。
// 注：本文件在 tsc 的检查范围内，源文本里不要原样写出三种抑制指令（门会按出现次数计入本文件）；需要时用 directive() 在运行时拼出来。
import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeTempDir } from './helpers.js';
import type { Baseline, Directive, ObservedCounts, SuppressionCounts } from './typecheckGate/baseline.js';
import { baselineErrorTotal, parseBaseline, serializeBaseline } from './typecheckGate/baseline.js';
import { canUpdateBaseline, evaluateGate, isZeroingUpdate, proposeBaselineUpdate, type BaselineUpdate, type FailureKind, type GateInput, type GateVerdict, type TscRun, TSC_TIMEOUT_SIGNAL } from './typecheckGate/evaluate.js';
import { updateBaselineFile } from './typecheckGate/io.js';
import { runGate } from './typecheckGate/runGate.js';

const REPO_ROOT = path.resolve(__dirname, '..');
const BASELINE_FILE = 'tests/typecheckGate/baseline.json';
/** 带上这个环境变量再运行守卫用例，才会把基线更新为当前实测（只允许缩小） */
const UPDATE_BASELINE_ENV = 'SHANHAI_TESTS_TYPECHECK_UPDATE_BASELINE';

/** 运行时拼出抑制指令的字面量，源文本里不出现完整的指令 */
const directive = (name: string): string => ['@ts', name].join('-');

const A = 'tests/a.test.ts';
const B = 'tests/b.test.ts';

const errorLine = (file: string, line: number): string => `${file}(${line},1): error TS2322: Type 'string' is not assignable to type 'number'.`;

/** 一份可以通过门的 tsc 运行结果：a 3 条（第 2 条带一行续行），b 2 条 */
const passingOutput: string = [errorLine(A, 1), errorLine(A, 2), "  Type 'string' is not assignable to type 'number'.", errorLine(A, 9), errorLine(B, 1), errorLine(B, 2)].join('\n') + '\n';

const tscRun = (exitCode: number | null, stdout: string, extra: Partial<TscRun> = {}): TscRun => ({ spawnErrorCode: null, signal: null, exitCode, stdout, stderr: '', ...extra });

const baselineOf = (errors: Record<string, number>, suppressions: Record<string, SuppressionCounts> = {}): Baseline =>
  parseBaseline(JSON.stringify({ version: 1, errors, suppressions }));

/** 一份可以通过门的完整输入：tsc 结果、基线、测试文件清单、检查范围、抑制指令计数全部彼此一致 */
function passingInput(): GateInput {
  return {
    tsc: tscRun(1, passingOutput),
    baseline: baselineOf({ [A]: 3, [B]: 2 }),
    testFiles: [A, B],
    checkedFiles: [A, B, 'src/index.ts'],
    suppressions: {},
    inputErrors: [],
  };
}

interface CounterExample {
  name: string;
  make: (base: GateInput) => GateInput;
  /** 失败信息里必须出现的原因种类；除此之外用例还断言门失败 */
  kinds: FailureKind[];
  /** 失败信息里必须出现的文字 */
  mentions: string[];
}

const counterExamples: CounterExample[] = [
  {
    // 实测输出（TASK-489 探测）：配置文件不存在时 tsc 只输出这一行，退出码 1
    name: '反例 1：配置文件不存在——tsc 只输出一行不带位置的 TS5058',
    make: (base) => ({ ...base, tsc: tscRun(1, "error TS5058: The specified path does not exist: 'D:/repo/tsconfig.tests.json'.\n") }),
    kinds: ['no-errors-parsed', 'unclassified-lines'],
    mentions: ['TS5058'],
  },
  {
    // 实测输出：JSON 语法损坏时退出码是 1，两条带位置的错误落在配置文件上，由「不在基线里的文件必须是 0 条」拦下
    name: '反例 2：配置文件的 JSON 语法损坏——两条带位置的错误落在 tsconfig.tests.json 上',
    make: (base) => ({
      ...base,
      tsc: tscRun(1, "tsconfig.tests.json(4,20): error TS1136: Property assignment expected.\ntsconfig.tests.json(5,1): error TS1005: '}' expected.\n"),
    }),
    kinds: ['file-not-in-baseline'],
    mentions: ['tsconfig.tests.json'],
  },
  {
    // 实测输出：extends 指向不存在的文件时，第一行是不带位置的 TS5083，后面照常报出测试文件的错误
    name: '反例 2：配置文件损坏——一行不带位置的 TS5083，后面照常报出测试文件的错误',
    make: (base) => ({ ...base, tsc: tscRun(1, "error TS5083: Cannot read file 'D:/repo/tsconfig.missing-base.json'.\n" + passingOutput) }),
    kinds: ['unclassified-lines'],
    mentions: ['TS5083'],
  },
  {
    // 裁决里描述的形态：TS5083、TS18003 和一条带位置的 TS1005，退出码 2
    name: '反例 2：配置文件损坏——退出码 2，TS5083、TS18003 和一条带位置的 TS1005',
    make: (base) => ({
      ...base,
      tsc: tscRun(2, [
        "error TS5083: Cannot read file 'D:/repo/tsconfig.tests.json'.",
        "error TS18003: No inputs were found in config file 'D:/repo/tsconfig.tests.json'. Specified 'include' paths were '[\"**/*\"]' and 'exclude' paths were '[]'.",
        "tsconfig.tests.json(1,1): error TS1005: '{' expected.",
        '',
      ].join('\n')),
    }),
    kinds: ['exit-code'],
    mentions: ['退出码'],
  },
  {
    name: '反例 3：tsc 启动失败（找不到可执行文件）',
    make: (base) => ({ ...base, tsc: tscRun(null, '', { spawnErrorCode: 'ENOENT' }) }),
    kinds: ['tsc-not-started'],
    mentions: ['ENOENT'],
  },
  {
    name: '反例 3：tsc 退出码是 2，不是预期的 1',
    make: (base) => ({ ...base, tsc: tscRun(2, passingOutput) }),
    kinds: ['exit-code'],
    mentions: ['退出码'],
  },
  {
    name: '反例 3：基线还没有清零，tsc 退出码却是 0',
    make: (base) => ({ ...base, tsc: tscRun(0, '') }),
    kinds: ['exit-code'],
    mentions: ['退出码'],
  },
  {
    name: '反例 3：tsc 被信号终止，没有正常退出',
    make: (base) => ({ ...base, tsc: tscRun(null, '', { signal: 'SIGTERM' }) }),
    kinds: ['tsc-abnormal-exit'],
    mentions: ['SIGTERM'],
  },
  {
    name: '反例 3：tsc 超过时限被门终止',
    make: (base) => ({ ...base, tsc: tscRun(null, passingOutput, { signal: TSC_TIMEOUT_SIGNAL }) }),
    kinds: ['tsc-abnormal-exit'],
    mentions: ['时限'],
  },
  {
    // tsc 的入口进程崩溃时，退出码是 1，stderr 里是堆栈，一条类型错误也没有——失败信息应当指向进程，而不是配置文件
    name: '反例 3：tsc 进程自己崩溃（退出码 1，stderr 是堆栈，没有解析出任何一条错误）',
    make: (base) => ({ ...base, tsc: tscRun(1, '', { stderr: "Error: spawnSync tsgo.exe UNKNOWN\n    at Object.<anonymous> (tsc.js:19:8)\n" }) }),
    kinds: ['no-errors-parsed', 'unclassified-lines'],
    mentions: ['stderr', 'tsc.js:19:8', '不是 tsconfig.tests.json 的问题'],
  },
  {
    name: '反例 4：输出里有无法归类的行',
    make: (base) => ({ ...base, tsc: tscRun(1, passingOutput + 'Unexpected output line\n') }),
    kinds: ['unclassified-lines'],
    mentions: ['Unexpected output line'],
  },
  {
    name: '反例 5：新增一处普通的类型错误',
    make: (base) => ({ ...base, tsc: tscRun(1, passingOutput + errorLine(A, 20)) }),
    kinds: ['file-exceeded', 'total-exceeded'],
    mentions: [A, '基线 3', '实际 4'],
  },
  {
    name: '反例 6：跨文件的抵消——一个文件减一条，另一个文件加一条，总数不变',
    make: (base) => ({ ...base, tsc: tscRun(1, [errorLine(A, 1), errorLine(A, 2), errorLine(B, 1), errorLine(B, 2), errorLine(B, 3)].join('\n') + '\n') }),
    kinds: ['file-exceeded'],
    mentions: [B],
  },
  {
    name: '反例 7：Vitest 会执行、tsc 没有检查到的测试文件——非 .ts 的测试文件',
    make: (base) => ({ ...base, testFiles: [A, B, 'tests/legacy.test.mjs'] }),
    kinds: ['scope-gap'],
    mentions: ['tests/legacy.test.mjs'],
  },
  {
    name: '反例 7：Vitest 会执行、tsc 没有检查到的测试文件——目录外的测试文件',
    make: (base) => ({ ...base, testFiles: [A, B, 'walkthrough/extra.test.js'] }),
    kinds: ['scope-gap'],
    mentions: ['walkthrough/extra.test.js'],
  },
  {
    name: '反例 8：从 tsconfig.tests.json 的 include 里删掉 tests 一项',
    make: (base) => ({ ...base, checkedFiles: ['src/index.ts'] }),
    kinds: ['scope-gap'],
    mentions: [A, B],
  },
  {
    name: `反例 9：新增一处 ${directive('nocheck')}`,
    make: (base) => ({ ...base, suppressions: { [A]: { tsNocheck: 1 } } }),
    kinds: ['suppression-exceeded'],
    mentions: [A, directive('nocheck')],
  },
];

const inputFailures: CounterExample[] = [
  {
    name: '输入读取失败时判失败：基线文件无法解析',
    make: (base) => ({ ...base, baseline: null, inputErrors: [`基线文件 ${BASELINE_FILE} 无法解析：Expected number, received string`] }),
    kinds: ['input-invalid'],
    mentions: [BASELINE_FILE],
  },
  {
    name: '输入读取失败时判失败：vitest.config.ts 里读不到 test.include',
    make: (base) => ({ ...base, testFiles: [], inputErrors: ['vitest.config.ts 的 test.include 缺失或不是字符串数组，无法枚举 Vitest 执行的测试文件'] }),
    kinds: ['input-invalid'],
    mentions: ['test.include'],
  },
  {
    name: '输入读取失败时判失败：拿不到 tsc 的检查范围',
    make: (base) => ({ ...base, checkedFiles: [], inputErrors: ['tsc --listFilesOnly 退出码 2，无法取得检查范围'] }),
    kinds: ['input-invalid'],
    mentions: ['listFilesOnly'],
  },
];

describe('TASK-489 tests 类型检查门：守卫用例（真的运行门）', () => {
  it(
    '存量类型错误没有越过基线：五项通过条件成立，Vitest 执行的测试文件全部在 tsc 的检查范围内',
    { timeout: 60_000 },
    async () => {
      const update = process.env[UPDATE_BASELINE_ENV] === '1';
      const run = await runGate({ root: REPO_ROOT, updateBaseline: update });

      if (update && isZeroingUpdate(run.verdict, run.baselineUpdate)) {
        // 存量错误已经全部修掉的情形：带开关的这一次运行把基线更新为 0。门在更新之前判失败是预期的
        // （基线里还有条数时要求退出码是 1），所以这里改为重新运行一次，确认门按严格模式通过。
        const again = await runGate({ root: REPO_ROOT });
        expect(again.verdict.strict, again.verdict.report).toBe(true);
        expect(again.verdict.ok, again.verdict.report).toBe(true);
        expect(again.baselineUpdate).toBeNull();
        return;
      }

      // 先断言门的结果：门没有通过时，失败信息里逐项写明是哪一项不成立、涉及哪些文件
      expect(run.verdict.ok, run.verdict.report).toBe(true);
      // 枚举不是空转：本文件自己就是 Vitest 执行的测试文件，必须在枚举结果里，也必须在 tsc 的检查范围内
      expect(run.facts.testFiles).toContain('tests/typecheckGate.test.ts');
      expect(run.facts.checkedFiles).toContain('tests/typecheckGate.test.ts');
      expect(run.facts.testFiles.length).toBeGreaterThan(200);
      // 基线还没有清零时，tsc 必须报出错误（否则第 2 项不成立）；清零以后必须是 0 条
      if (run.verdict.strict) expect(run.verdict.observed.errors).toBe(0);
      else expect(run.verdict.observed.errors).toBeGreaterThan(0);
      expect(run.verdict.observed.errors).toBeLessThanOrEqual(run.verdict.baseline?.errors ?? 0);
      if (update) {
        expect(run.baselineUpdate?.ok, '带开关运行时基线更新应当成功').toBe(true);
      } else {
        expect(run.baselineUpdate).toBeNull();
      }
    },
  );
});

describe('TASK-489 tests 类型检查门：九个反例逐个让门失败（构造数据）', () => {
  it.each(counterExamples)('$name', (example) => {
    const verdict = evaluateGate(example.make(passingInput()));
    expect(verdict.ok, `门应当失败，实际通过：${example.name}`).toBe(false);
    expect(verdict.failures.map((f) => f.kind), verdict.report).toEqual(expect.arrayContaining(example.kinds));
    for (const text of example.mentions) {
      expect(verdict.report, `失败信息应当提到「${text}」`).toContain(text);
    }
  });

  it('构造数据的基准：不做任何改动时门通过（上面每个反例都是在这份输入上只改一处）', () => {
    const verdict = evaluateGate(passingInput());
    expect(verdict.ok, verdict.report).toBe(true);
    expect(verdict.failures).toEqual([]);
    expect(verdict.strict).toBe(false);
    expect(verdict.observed).toEqual({ errors: 5, files: 2, suppressions: 0 });
  });
});

describe('TASK-489 tests 类型检查门：输入读取失败时失败关闭（构造数据）', () => {
  it.each(inputFailures)('$name', (example) => {
    const verdict = evaluateGate(example.make(passingInput()));
    expect(verdict.ok, `门应当失败，实际通过：${example.name}`).toBe(false);
    expect(verdict.failures.map((f) => f.kind), verdict.report).toEqual(expect.arrayContaining(example.kinds));
    for (const text of example.mentions) {
      expect(verdict.report, `失败信息应当提到「${text}」`).toContain(text);
    }
  });
});

describe('TASK-489 tests 类型检查门：方向相反的用例', () => {
  it('各文件的条数都减少时，门通过（其中一个文件减到 0）', () => {
    const verdict = evaluateGate({ ...passingInput(), tsc: tscRun(1, [errorLine(A, 1), errorLine(A, 9)].join('\n') + '\n') });
    expect(verdict.ok, verdict.report).toBe(true);
    expect(verdict.observed).toEqual({ errors: 2, files: 1, suppressions: 0 });
  });

  it('抑制指令减少时，门通过', () => {
    const base = passingInput();
    const verdict = evaluateGate({ ...base, baseline: baselineOf({ [A]: 3, [B]: 2 }, { 'tests/r.test.ts': { tsExpectError: 1 } }) });
    expect(verdict.ok, verdict.report).toBe(true);
  });

  const strictInput = (tsc: TscRun, extra: Partial<GateInput> = {}): GateInput => ({
    ...passingInput(),
    baseline: baselineOf({}, { 'tests/r.test.ts': { tsExpectError: 1 } }),
    suppressions: { 'tests/r.test.ts': { tsExpectError: 1 } },
    tsc,
    ...extra,
  });

  it('基线全为 0（严格模式）：退出码 0 且输出为空才通过', () => {
    const verdict = evaluateGate(strictInput(tscRun(0, '')));
    expect(verdict.strict).toBe(true);
    expect(verdict.ok, verdict.report).toBe(true);
  });

  it('基线全为 0（严格模式）：仍有错误则失败', () => {
    const verdict = evaluateGate(strictInput(tscRun(1, errorLine(A, 1) + '\n')));
    expect(verdict.ok, verdict.report).toBe(false);
    expect(verdict.failures.map((f) => f.kind), verdict.report).toEqual(expect.arrayContaining(['exit-code', 'output-not-empty']));
    expect(verdict.report).toContain(A);
  });

  it('基线全为 0（严格模式）：退出码 0 但输出不为空，同样失败', () => {
    const verdict = evaluateGate(strictInput(tscRun(0, 'error TS5058: The specified path does not exist.\n')));
    expect(verdict.ok, verdict.report).toBe(false);
    expect(verdict.failures.map((f) => f.kind), verdict.report).toEqual(['output-not-empty']);
  });

  it('基线全为 0（严格模式）：范围守卫仍然生效', () => {
    const verdict = evaluateGate(strictInput(tscRun(0, ''), { testFiles: [A, 'tests/x.test.mjs'] }));
    expect(verdict.ok, verdict.report).toBe(false);
    expect(verdict.failures.map((f) => f.kind)).toEqual(['scope-gap']);
    expect(verdict.report).toContain('tests/x.test.mjs');
  });

  it('基线全为 0（严格模式）：抑制指令仍然只减不增', () => {
    const verdict = evaluateGate(strictInput(tscRun(0, ''), { suppressions: { 'tests/r.test.ts': { tsExpectError: 2 } } }));
    expect(verdict.ok, verdict.report).toBe(false);
    expect(verdict.failures.map((f) => f.kind)).toEqual(['suppression-exceeded']);
  });
});

describe('TASK-489 tests 类型检查门：更新基线只允许缩小', () => {
  /** 现行基线：a 3 条、b 2 条，另登记 1 处抑制指令。用到时才构造，不在收集阶段求值 */
  const currentBaseline = (): Baseline => baselineOf({ [A]: 3, [B]: 2 }, { 'tests/r.test.ts': { tsExpectError: 1 } });
  const keptSuppressions = (): Record<string, SuppressionCounts> => ({ 'tests/r.test.ts': { tsExpectError: 1 } });
  /** 以现行基线判断一次 tsc 运行，得到门的结果（更新入口要同时拿到门的结果和实测数据） */
  const gateFor = (tsc: TscRun): GateVerdict => evaluateGate({ ...passingInput(), baseline: currentBaseline(), tsc });
  const nineErrorsInA = (): string => Array.from({ length: 9 }, (_, index) => errorLine(A, index + 1)).join('\n') + '\n';

  it('条数减少时更新成功：按实测写入，减到 0 的文件从基线里移除', () => {
    const update = proposeBaselineUpdate(currentBaseline(), { errors: { [A]: 2 }, suppressions: keptSuppressions() });
    expect(update.ok).toBe(true);
    if (!update.ok) return;
    expect(update.changed).toBe(true);
    expect(update.next.errors).toEqual({ [A]: 2 });
    expect(update.next.suppressions).toEqual({ 'tests/r.test.ts': { tsExpectError: 1 } });
  });

  it('实测与基线完全一致时更新成功，结果不变', () => {
    const current = currentBaseline();
    const update = proposeBaselineUpdate(current, { errors: { [A]: 3, [B]: 2 }, suppressions: keptSuppressions() });
    expect(update.ok).toBe(true);
    if (!update.ok) return;
    expect(update.changed).toBe(false);
    expect(serializeBaseline(update.next)).toBe(serializeBaseline(current));
  });

  it('抑制指令减少时更新成功', () => {
    const update = proposeBaselineUpdate(currentBaseline(), { errors: { [A]: 3, [B]: 2 }, suppressions: {} });
    expect(update.ok).toBe(true);
    if (!update.ok) return;
    expect(update.next.suppressions).toEqual({});
  });

  const updateRejections: { name: string; observed: ObservedCounts; kinds: FailureKind[]; mentions: string[] }[] = [
    {
      name: '条数增加时拒绝',
      observed: { errors: { [A]: 4, [B]: 1 }, suppressions: { 'tests/r.test.ts': { tsExpectError: 1 } } },
      kinds: ['file-exceeded'],
      mentions: [A],
    },
    {
      name: '新增文件时拒绝（总数不变也不行）',
      observed: { errors: { [A]: 2, 'tests/new.test.ts': 1 }, suppressions: { 'tests/r.test.ts': { tsExpectError: 1 } } },
      kinds: ['file-not-in-baseline'],
      mentions: ['tests/new.test.ts'],
    },
    {
      name: '抑制指令增加时拒绝',
      observed: { errors: { [A]: 3, [B]: 2 }, suppressions: { 'tests/r.test.ts': { tsExpectError: 2 } } },
      kinds: ['suppression-exceeded'],
      mentions: ['tests/r.test.ts'],
    },
    {
      name: '新增另一种抑制指令时拒绝',
      observed: { errors: { [A]: 3, [B]: 2 }, suppressions: { 'tests/r.test.ts': { tsExpectError: 1 }, [B]: { tsIgnore: 1 } } },
      kinds: ['suppression-exceeded'],
      mentions: [B],
    },
  ];

  it.each(updateRejections)('$name', ({ observed, kinds, mentions }) => {
    const update = proposeBaselineUpdate(currentBaseline(), observed);
    expect(update.ok, `更新应当被拒绝：${JSON.stringify(observed)}`).toBe(false);
    if (update.ok) return;
    expect(update.failures.map((f) => f.kind)).toEqual(expect.arrayContaining(kinds));
    const report = update.failures.map((f) => f.message).join('\n');
    for (const text of mentions) expect(report).toContain(text);
  });

  it('存量错误全部修掉以后：基线更新之前门判失败，更新之后按严格模式通过', () => {
    const cleanRun = tscRun(0, '');
    const before = gateFor(cleanRun);
    expect(before.ok, before.report).toBe(false);
    expect(before.failures.map((f) => f.kind)).toEqual(['exit-code']);
    expect(before.trusted).toBe(true);
    expect(canUpdateBaseline(before)).toBe(true);
    const update = proposeBaselineUpdate(currentBaseline(), { errors: {}, suppressions: {} });
    expect(update.ok).toBe(true);
    if (!update.ok) return;
    expect(update.next.errors).toEqual({});
    const after = evaluateGate({ ...passingInput(), baseline: update.next, tsc: cleanRun });
    expect(after.strict).toBe(true);
    expect(after.ok, after.report).toBe(true);
  });

  it('守卫用例只在「基线被更新为 0」时才重新运行一次门；普通的缩小、更新被拒绝、没有请求更新时都不重新运行', () => {
    const zeroed: BaselineUpdate = { ok: true, changed: true, next: baselineOf({}) };
    // 基线被更新为 0：门只因为退出码不是 1 而判失败
    expect(isZeroingUpdate(gateFor(tscRun(0, '')), zeroed)).toBe(true);
    // 普通的缩小（311 条里修掉一条的那种情形）：门通过，基线照常更新
    const shrunk: BaselineUpdate = { ok: true, changed: true, next: baselineOf({ [A]: 2 }) };
    expect(isZeroingUpdate(gateFor(tscRun(1, [errorLine(A, 1), errorLine(A, 2), errorLine(A, 9)].join('\n') + '\n')), shrunk)).toBe(false);
    // 更新被拒绝：保持失败
    const refused: BaselineUpdate = { ok: false, failures: [{ kind: 'input-invalid', message: '门没有通过，不更新基线' }] };
    expect(isZeroingUpdate(gateFor(tscRun(1, "error TS5058: The specified path does not exist.\n")), refused)).toBe(false);
    // 没有请求更新
    expect(isZeroingUpdate(gateFor(tscRun(0, '')), null)).toBe(false);
  });

  const untrustedRuns: { name: string; tsc: TscRun }[] = [
    { name: '配置文件不存在（解析出 0 条错误，不能据此把基线清空）', tsc: tscRun(1, "error TS5058: The specified path does not exist: 'D:/repo/tsconfig.tests.json'.\n") },
    { name: '输出里有无法归类的行', tsc: tscRun(1, passingOutput + 'Unexpected output line\n') },
    { name: '退出码是 2', tsc: tscRun(2, passingOutput) },
    { name: '退出码是 0 但输出不为空', tsc: tscRun(0, passingOutput) },
    { name: '进程没有启动', tsc: tscRun(null, '', { spawnErrorCode: 'ENOENT' }) },
    { name: '被信号终止', tsc: tscRun(null, '', { signal: 'SIGTERM' }) },
    { name: '超过时限被终止', tsc: tscRun(null, passingOutput, { signal: TSC_TIMEOUT_SIGNAL }) },
    { name: '进程自己崩溃（退出码 1，stderr 是堆栈）', tsc: tscRun(1, '', { stderr: 'Error: spawnSync tsgo.exe UNKNOWN\n' }) },
  ];

  it.each(untrustedRuns)('运行结果不可信时不能更新基线：$name', ({ tsc }) => {
    const verdict = gateFor(tsc);
    expect(verdict.ok, verdict.report).toBe(false);
    expect(verdict.trusted).toBe(false);
    expect(canUpdateBaseline(verdict)).toBe(false);
  });

  it.each([...inputFailures, ...counterExamples.filter((example) => example.kinds.includes('scope-gap'))])('门因为输入读取失败或范围守卫不通过而失败时不能更新基线：$name', (example) => {
    expect(canUpdateBaseline(evaluateGate(example.make(passingInput())))).toBe(false);
  });

  it('运行结果可信、门通过时可以更新基线', () => {
    const verdict = gateFor(tscRun(1, passingOutput));
    expect(verdict.trusted).toBe(true);
    expect(canUpdateBaseline(verdict)).toBe(true);
  });

  it('更新成功时写入的文件可以重新读出，内容与序列化结果逐字节一致', () => {
    const file = path.join(makeTempDir('typecheck-baseline'), 'baseline.json');
    writeFileSync(file, serializeBaseline(currentBaseline()), 'utf8');
    const outcome = updateBaselineFile(file, { errors: { [A]: 1 }, suppressions: {} }, gateFor(tscRun(1, `${errorLine(A, 1)}\n`)));
    expect(outcome.ok).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(serializeBaseline(baselineOf({ [A]: 1 })));
  });

  it('不满足「只允许缩小」时不写文件（内容逐字节不变）', () => {
    const file = path.join(makeTempDir('typecheck-baseline'), 'baseline.json');
    const before = serializeBaseline(currentBaseline());
    writeFileSync(file, before, 'utf8');
    const outcome = updateBaselineFile(file, { errors: { [A]: 9 }, suppressions: {} }, gateFor(tscRun(1, nineErrorsInA())));
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? '' : outcome.failures.map((f) => f.message).join('\n')).toContain('更新基线被拒绝');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('运行结果不可信时不写文件，哪怕实测条数看起来减少了', () => {
    const file = path.join(makeTempDir('typecheck-baseline'), 'baseline.json');
    const before = serializeBaseline(currentBaseline());
    writeFileSync(file, before, 'utf8');
    const outcome = updateBaselineFile(file, { errors: {}, suppressions: {} }, gateFor(tscRun(1, "error TS5058: The specified path does not exist.\n")));
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? '' : outcome.failures.map((f) => f.message).join('\n')).toContain('不更新基线');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('基线文件本身不合法时拒绝更新，不写文件', () => {
    const file = path.join(makeTempDir('typecheck-baseline'), 'baseline.json');
    writeFileSync(file, '{ not json', 'utf8');
    const outcome = updateBaselineFile(file, { errors: {}, suppressions: {} }, gateFor(tscRun(1, passingOutput)));
    expect(outcome.ok).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('{ not json');
  });

  it('仓库里的基线不超过接线时的规模：错误不超过 311 条、85 个文件，登记的全是 tests 目录下的文件；整文件抑制的两种指令是 0 处，逐条登记的那种不超过 1 处', () => {
    // 上限锚：基线只能往下走，清零批次更新基线之后这里不需要改。要提高这里的数字，必须在 PR 里单独说明理由。
    const baseline = parseBaseline(readFileSync(path.join(REPO_ROOT, BASELINE_FILE), 'utf8'));
    const files = Object.keys(baseline.errors);
    expect(baselineErrorTotal(baseline)).toBeLessThanOrEqual(311);
    expect(files.length).toBeLessThanOrEqual(85);
    expect([...files, ...Object.keys(baseline.suppressions)].filter((file) => !file.startsWith('tests/'))).toEqual([]);
    const registered = (directive: Directive): number => Object.values(baseline.suppressions).reduce((total, entry) => total + (entry[directive] ?? 0), 0);
    expect(registered('tsNocheck')).toBe(0);
    expect(registered('tsIgnore')).toBe(0);
    expect(registered('tsExpectError')).toBeLessThanOrEqual(1);
  });
});
