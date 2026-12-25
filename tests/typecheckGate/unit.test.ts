// tests 类型检查门的细粒度用例（TASK-489）：解析 tsc 输出、基线数据、抑制指令计数、范围核对。
// 守卫用例与九个反例在 tests/typecheckGate.test.ts；这里只测纯函数，传入的都是构造好的数据，不启动 tsc。
// 注：本目录的源文本受门自己的抑制指令计数约束（检查范围内的文件逐个计数），
//     注释、字符串、用例名里都不要原样写出三种抑制指令；需要用到时在运行时拼出来（见下面的 directive）。
import { describe, expect, it } from 'vitest';
import { baselineErrorTotal, parseBaseline, serializeBaseline } from './baseline.js';
import { findScopeGaps } from './evaluate.js';
import { countByFile, parseTscOutput } from './parseTscOutput.js';
import { countDirectivesInText, countSuppressions } from './suppressions.js';

/** 运行时拼出抑制指令的字面量，源文本里不出现完整的指令 */
const directive = (name: string): string => ['@ts', name].join('-');

const errorLine = (file: string, line: number, code = 'TS2322'): string =>
  `${file}(${line},1): error ${code}: Type 'string' is not assignable to type 'number'.`;

describe('解析 tsc 输出', () => {
  it('每条错误以「文件(行,列): error TS」开头；缩进续行归入上一条错误，不单独计数', () => {
    const parsed = parseTscOutput(
      [errorLine('tests/a.test.ts', 1), "  Type 'string' is not assignable to type 'number'.", errorLine('tests/b.test.ts', 7, 'TS2741'), '', '    tests/b.test.ts(9,3): ', ''].join('\r\n'),
      '',
    );
    expect(parsed.nonEmptyLines).toHaveLength(4);
    expect(parsed.unclassified).toEqual([]);
    expect(parsed.diagnostics).toEqual([
      { file: 'tests/a.test.ts', line: 1, column: 1, code: 'TS2322', message: "Type 'string' is not assignable to type 'number'." },
      { file: 'tests/b.test.ts', line: 7, column: 1, code: 'TS2741', message: "Type 'string' is not assignable to type 'number'." },
    ]);
    expect(countByFile(parsed.diagnostics)).toEqual({ 'tests/a.test.ts': 1, 'tests/b.test.ts': 1 });
  });

  it('文件名本身带括号时，位置取最后一组「(行,列): error TS」', () => {
    const parsed = parseTscOutput('tests/a(1).test.ts(3,4): error TS2339: Property does not exist.\n', '');
    expect(parsed.diagnostics).toEqual([{ file: 'tests/a(1).test.ts', line: 3, column: 4, code: 'TS2339', message: 'Property does not exist.' }]);
  });

  it('路径里的反斜杠统一成正斜杠（基线按相对路径和正斜杠登记）', () => {
    const parsed = parseTscOutput('tests\\sub\\a.test.ts(1,2): error TS2322: msg.\n', '');
    expect(parsed.diagnostics[0]?.file).toBe('tests/sub/a.test.ts');
  });

  it('同一个文件的多条错误按文件合计', () => {
    const parsed = parseTscOutput([errorLine('tests/a.test.ts', 1), errorLine('tests/a.test.ts', 2), errorLine('src/b.ts', 3)].join('\n'), '');
    expect(countByFile(parsed.diagnostics)).toEqual({ 'tests/a.test.ts': 2, 'src/b.ts': 1 });
  });

  it.each([
    {
      name: '顶格、形状不符的行（配置文件不存在时的 TS5058）',
      stdout: "error TS5058: The specified path does not exist: 'D:/repo/tsconfig.tests.json'.\n",
      stderr: '',
      diagnostics: 0,
      unclassified: ["error TS5058: The specified path does not exist: 'D:/repo/tsconfig.tests.json'."],
    },
    {
      name: '错误行之后顶格的普通文字',
      stdout: `${errorLine('tests/a.test.ts', 1)}\nUnexpected output line\n`,
      stderr: '',
      diagnostics: 1,
      unclassified: ['Unexpected output line'],
    },
    {
      name: '缩进续行之前没有任何一条已解析的错误',
      stdout: '  orphan continuation\n',
      stderr: '',
      diagnostics: 0,
      unclassified: ['  orphan continuation'],
    },
    {
      name: '不是 error 级别的诊断（warning）',
      stdout: 'tests/a.test.ts(1,1): warning TS1234: msg.\n',
      stderr: '',
      diagnostics: 0,
      unclassified: ['tests/a.test.ts(1,1): warning TS1234: msg.'],
    },
    {
      name: '写在 stderr 里的内容',
      stdout: `${errorLine('tests/a.test.ts', 1)}\n`,
      stderr: 'node:internal/modules/run_main:1\n',
      diagnostics: 1,
      unclassified: ['node:internal/modules/run_main:1'],
    },
  ])('无法归类的非空行单独列出：$name', ({ stdout, stderr, diagnostics, unclassified }) => {
    const parsed = parseTscOutput(stdout, stderr);
    expect(parsed.diagnostics).toHaveLength(diagnostics);
    expect(parsed.unclassified).toEqual(unclassified);
  });

  it('无法归类的行原样保留（含缩进），便于在失败信息里指认', () => {
    const parsed = parseTscOutput(`${errorLine('tests/a.test.ts', 1)}\nerror TS5083: Cannot read file 'D:/repo/base.json'.\n`, '');
    expect(parsed.unclassified).toEqual(["error TS5083: Cannot read file 'D:/repo/base.json'."]);
  });

  it('stdout 与 stderr 都为空时没有任何非空行', () => {
    const parsed = parseTscOutput('', '');
    expect(parsed.nonEmptyLines).toEqual([]);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.unclassified).toEqual([]);
  });
});

describe('基线数据', () => {
  it('解析合法的基线：条数与抑制指令逐文件登记，不登记 0 条', () => {
    const text = JSON.stringify({ version: 1, errors: { 'tests/b.test.ts': 2, 'tests/a.test.ts': 3 }, suppressions: { 'tests/r.test.ts': { tsExpectError: 1 } } });
    const baseline = parseBaseline(text);
    expect(baselineErrorTotal(baseline)).toBe(5);
    expect(baseline.suppressions).toEqual({ 'tests/r.test.ts': { tsExpectError: 1 } });
  });

  it('序列化时文件名排序、末尾带换行；重新解析得到同一份基线', () => {
    const baseline = parseBaseline(JSON.stringify({ version: 1, errors: { 'tests/b.test.ts': 2, 'tests/a.test.ts': 3 }, suppressions: {} }));
    const text = serializeBaseline(baseline);
    expect(text).toBe(['{', '  "version": 1,', '  "errors": {', '    "tests/a.test.ts": 3,', '    "tests/b.test.ts": 2', '  },', '  "suppressions": {}', '}', ''].join('\n'));
    expect(serializeBaseline(parseBaseline(text))).toBe(text);
    expect(text.includes('\r')).toBe(false);
  });

  it('序列化时抑制指令也按文件名排序；同一个文件里三种指令按固定顺序输出', () => {
    const baseline = parseBaseline(JSON.stringify({ version: 1, errors: {}, suppressions: { 'tests/z.test.ts': { tsNocheck: 1 }, 'tests/a.test.ts': { tsExpectError: 2, tsIgnore: 1 } } }));
    expect(serializeBaseline(baseline)).toBe(
      ['{', '  "version": 1,', '  "errors": {},', '  "suppressions": {', '    "tests/a.test.ts": {', '      "tsIgnore": 1,', '      "tsExpectError": 2', '    },', '    "tests/z.test.ts": {', '      "tsNocheck": 1', '    }', '  }', '}', ''].join('\n'),
    );
  });

  it.each([
    { name: '版本号不是 1', data: { version: 2, errors: {}, suppressions: {} } },
    { name: '登记了 0 条的文件', data: { version: 1, errors: { 'tests/a.test.ts': 0 }, suppressions: {} } },
    { name: '条数是负数', data: { version: 1, errors: { 'tests/a.test.ts': -1 }, suppressions: {} } },
    { name: '条数不是整数', data: { version: 1, errors: { 'tests/a.test.ts': 1.5 }, suppressions: {} } },
    { name: '条数是字符串', data: { version: 1, errors: { 'tests/a.test.ts': '3' }, suppressions: {} } },
    { name: '文件路径是反斜杠', data: { version: 1, errors: { 'tests\\a.test.ts': 1 }, suppressions: {} } },
    { name: '文件路径带向上跳转', data: { version: 1, errors: { '../outside/a.test.ts': 1 }, suppressions: {} } },
    { name: '文件路径是以斜杠开头的绝对路径', data: { version: 1, errors: { '/repo/tests/a.test.ts': 1 }, suppressions: {} } },
    { name: '文件路径是带盘符的绝对路径', data: { version: 1, errors: { 'D:/repo/tests/a.test.ts': 1 }, suppressions: {} } },
    { name: '文件路径带 ./ 前缀', data: { version: 1, errors: { './tests/a.test.ts': 1 }, suppressions: {} } },
    { name: '文件路径是空串', data: { version: 1, errors: { '': 1 }, suppressions: {} } },
    { name: '抑制指令登记是空的', data: { version: 1, errors: {}, suppressions: { 'tests/a.test.ts': {} } } },
    { name: '抑制指令登记了 0 处', data: { version: 1, errors: {}, suppressions: { 'tests/a.test.ts': { tsIgnore: 0 } } } },
    { name: '抑制指令的名字不认识', data: { version: 1, errors: {}, suppressions: { 'tests/a.test.ts': { tsFoo: 1 } } } },
    { name: '抑制指令的文件路径不合法', data: { version: 1, errors: {}, suppressions: { 'tests\\a.test.ts': { tsIgnore: 1 } } } },
    { name: '多出不认识的顶层字段', data: { version: 1, errors: {}, suppressions: {}, note: 'x' } },
    { name: '缺少 suppressions 部分', data: { version: 1, errors: {} } },
    { name: 'errors 不是对象', data: { version: 1, errors: [], suppressions: {} } },
  ])('不合法的基线拒绝解析：$name', ({ data }) => {
    expect(() => parseBaseline(JSON.stringify(data))).toThrow();
  });

  it('不是 JSON 的文本拒绝解析', () => {
    expect(() => parseBaseline('{ this is not json')).toThrow();
  });

  it('拒绝时的报错指明是哪一项不合法', () => {
    let message = '';
    try {
      parseBaseline(JSON.stringify({ version: 1, errors: { 'tests/a.test.ts': 0 }, suppressions: {} }));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('tests/a.test.ts');
  });
});

describe('抑制指令计数', () => {
  it('三种指令都按出现次数计，行注释与块注释里的写法同样计入', () => {
    const text = [
      `// ${directive('nocheck')}`,
      `/* ${directive('ignore')} */`,
      `  // ${directive('expect-error')} 故意喂非法输入`,
      `const note = '${directive('ignore')}';`,
    ].join('\n');
    expect(countDirectivesInText(text)).toEqual({ tsNocheck: 1, tsIgnore: 2, tsExpectError: 1 });
  });

  it('指令后面紧跟别的文字同样计入（TypeScript 7.0.2 实测：这样的写法同样抑制下一行的错误）', () => {
    expect(countDirectivesInText(`// ${directive('ignore')}X\n// ${directive('ignore')}-next-line\n// ${directive('nocheck')}: 理由\n`)).toEqual({ tsIgnore: 2, tsNocheck: 1 });
  });

  it('大小写变体同样计入（比 TypeScript 的识别规则略宽，宁可多计）', () => {
    expect(countDirectivesInText(`// ${directive('IGNORE')} and /* ${directive('Expect-Error')} */\n`)).toEqual({ tsIgnore: 1, tsExpectError: 1 });
  });

  it('只写到前缀、或者指令不在注释开头的文字不计入', () => {
    expect(countDirectivesInText('// 说明文字 @ts- 前缀\n// ts-ignore 不是指令\n')).toEqual({});
  });

  it('没有指令的文本不产生任何登记', () => {
    expect(countDirectivesInText('const a: number = 1;\n// 普通注释\n')).toEqual({});
  });

  it('逐文件计数：只登记出现了指令的文件，路径保持原样', () => {
    const counts = countSuppressions([
      { file: 'src/a.ts', text: 'export const a = 1;\n' },
      { file: 'tests/r.test.ts', text: `// ${directive('expect-error')}\n// ${directive('expect-error')}\n` },
      { file: 'tests/s.test.ts', text: `// ${directive('nocheck')}\n` },
    ]);
    expect(counts).toEqual({ 'tests/r.test.ts': { tsExpectError: 2 }, 'tests/s.test.ts': { tsNocheck: 1 } });
  });

  it('同一个文件登记两次时次数相加', () => {
    expect(countSuppressions([{ file: 'tests/a.test.ts', text: `// ${directive('ignore')}\n` }, { file: 'tests/a.test.ts', text: `/* ${directive('ignore')} */\n` }])).toEqual({
      'tests/a.test.ts': { tsIgnore: 2 },
    });
  });
});

describe('范围核对', () => {
  it('不在 tsc 检查范围内的测试文件逐个列出；已在范围内的不列', () => {
    const gaps = findScopeGaps(['tests/a.test.ts', 'tests/x.test.mjs', 'walkthrough/e.test.js'], ['tests/a.test.ts', 'src/index.ts']);
    expect(gaps).toEqual(['tests/x.test.mjs', 'walkthrough/e.test.js']);
  });

  it('全部在范围内时没有缺口', () => {
    expect(findScopeGaps(['tests/a.test.ts'], ['tests/a.test.ts'])).toEqual([]);
  });

  it('检查范围为空时，每个测试文件都是缺口（include 被删空的情形）', () => {
    expect(findScopeGaps(['tests/a.test.ts', 'tests/b.test.ts'], [])).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
  });
});
