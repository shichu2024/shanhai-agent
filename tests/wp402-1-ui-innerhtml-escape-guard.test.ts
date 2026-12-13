import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// 每日优化第一百零五批（TASK-402）· 安全修复批 A 回归网补强——R2 innerHTML 转义静态守卫：
//   src/portal/ui 下最终写入 innerHTML 的 HTML 模板，其插值必须经 esc()（或编码函数 / 视图函数调用），
//   例外逐条登记于 EXEMPTIONS 并精确对账（缺失即红、陈旧即红、计数不符即红、理由结构不成立即红）；
//   innerHTML 赋值点右侧只能是模板字面量 / 字符串字面量 / 视图函数调用的整体（同一行续接与换行续接均判红）。
//   已知局限：非模板拼串构 HTML（如 cardHtml({ body: '<b>' + x })、['<td>', x, '</td>'].join('')）经视图函数入参
//   进入 sink 时词法层不可见；同一表达式直接赋给 innerHTML 会被拦。
//   既有 sink taskDetailView.ts 事件流 callNo / attemptNo 随本批闭合，不得登记为例外。
//   同批的行为面用例（两码文案 / 既有 sink 闭合 / 事件驱动路径）在 wp402-2-ui-sink-closure.test.ts，
//   码面派生比对守卫在 wp7-2-write-errors.test.ts。
// 节点环境无脚本执行能力，RAW=0 断言的是「innerHTML 中不存在原始标签」——脚本得以执行的前提。

// ======================================================================
// 词法扫描器（守卫自备）
// 本仓库 typescript 为 7.x（npm 包不含经典 JS 编译器 API）、esbuild 只做转译不出 AST，且本批不得新增依赖，
// 故守卫自备词法级扫描器。其判别力由「扫描器自测」逐项钉死：嵌套模板、转义插值、注释、插值内字符串、
// 正则字面量、标签模板、失步即抛（任何未闭合的字符串 / 模板 / 正则 / 注释一律红，不静默跳过）。
// ======================================================================

class ScanDesync extends Error {}

interface Interp {
  /** 插值表达式原文（嵌套模板保留原文） */
  expr: string;
  line: number;
  /** 所属模板 id */
  owner: number;
}

interface SinkSite {
  line: number;
  /** 赋值号右侧首个有效字符位置 */
  rhs: number;
  /** 右侧整体结束时标（模板 / 字符串字面量结束处或调用右括号之后）；无法识别整体时为 -1 */
  atomEnd: number;
  /** 右侧为调用时的被调名 */
  call: string | null;
}

interface Scan {
  interps: Interp[];
  /** 各模板的静态文本（下标 = 模板 id） */
  templateText: string[];
  /** 各模板的外层模板 id（经插值逐层上溯；顶层为 null） */
  templateParent: Array<number | null>;
  /** 标签模板所在行 */
  tagged: number[];
  sinks: SinkSite[];
}

const KEYWORDS_BEFORE_REGEX = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'case', 'do', 'else', 'yield', 'await', 'throw']);
/** 可接正则字面量的前一个有效字符（空串 = 文件起始） */
const REGEX_PREV = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '~', '^', '<', '>']);

function regexAllowed(prev: string, word: string): boolean {
  if (prev === 'w') return KEYWORDS_BEFORE_REGEX.has(word);
  return prev !== ')' && prev !== ']' && REGEX_PREV.has(prev);
}

function skipQuoted(source: string, i: number): number {
  const quote = source[i];
  let j = i + 1;
  while (j < source.length) {
    const c = source[j];
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === quote) return j + 1;
    if (c === '\n') break;
    j += 1;
  }
  throw new ScanDesync(`字符串字面量未闭合 @${i}`);
}

function skipLineComment(source: string, i: number): number {
  const nl = source.indexOf('\n', i);
  return nl === -1 ? source.length : nl;
}

function skipBlockComment(source: string, i: number): number {
  const end = source.indexOf('*/', i + 2);
  if (end === -1) throw new ScanDesync(`块注释未闭合 @${i}`);
  return end + 2;
}

function skipRegex(source: string, i: number): number {
  let j = i + 1;
  let inClass = false;
  while (j < source.length) {
    const c = source[j];
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === '\n') break;
    if (inClass) {
      if (c === ']') inClass = false;
    } else if (c === '[') {
      inClass = true;
    } else if (c === '/') {
      j += 1;
      while (j < source.length && /[a-z]/.test(source[j])) j += 1;
      return j;
    }
    j += 1;
  }
  throw new ScanDesync(`正则字面量未闭合 @${i}`);
}

/** 自配对符起始处跳到其配对符之后（词法规则同 scan：字符串 / 注释 / 正则 / 模板含嵌套插值） */
function afterPair(source: string, open: number, close: string): number {
  let i = open + 1;
  let depth = 1;
  let prev = '(';
  let word = '';
  while (i < source.length) {
    const c = source[i];
    if (c === '/' && source[i + 1] === '/') {
      i = skipLineComment(source, i);
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      i = skipBlockComment(source, i);
      continue;
    }
    if (c === "'" || c === '"') {
      i = skipQuoted(source, i);
      prev = ')';
      word = '';
      continue;
    }
    if (c === '`') {
      i = afterTemplate(source, i);
      prev = ')';
      word = '';
      continue;
    }
    if (c === '/' && regexAllowed(prev, word)) {
      i = skipRegex(source, i);
      prev = ')';
      word = '';
      continue;
    }
    if (c === '(') {
      i = afterPair(source, i, ')');
      prev = ')';
      word = '';
      continue;
    }
    if (c === '{') {
      i = afterPair(source, i, '}');
      prev = ')';
      word = '';
      continue;
    }
    if (c === '[') {
      i = afterPair(source, i, ']');
      prev = ')';
      word = '';
      continue;
    }
    if (c === close) {
      depth -= 1;
      if (depth === 0) return i + 1;
      prev = c;
      word = '';
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < source.length && /[A-Za-z0-9_$]/.test(source[j])) j += 1;
      word = source.slice(i, j);
      prev = 'w';
      i = j;
      continue;
    }
    if (!/\s/.test(c)) {
      prev = c;
      word = '';
    }
    i += 1;
  }
  throw new ScanDesync(`配对符未闭合 @${open}`);
}

function afterTemplate(source: string, start: number): number {
  let i = start + 1;
  while (i < source.length) {
    const c = source[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '`') return i + 1;
    if (c === '$' && source[i + 1] === '{') {
      i = afterPair(source, i + 1, '}');
      continue;
    }
    i += 1;
  }
  throw new ScanDesync(`模板字面量未闭合 @${start}`);
}

/** 表达式文本是否恰为 `name(...)` 一次调用（括号配对到表达式末尾；`name(a) + b` 不算） */
function isCallOf(expr: string, name: string): boolean {
  const body = expr.trim();
  if (!body.startsWith(`${name}(`)) return false;
  try {
    return afterPair(body, name.length, ')') === body.length;
  } catch {
    return false; // 括号不闭合：按不合规处理（多红方向）
  }
}

function calleeOf(expr: string): string | null {
  return /^([A-Za-z_$][A-Za-z0-9_$]*)\(/.exec(expr.trim())?.[1] ?? null;
}

function lineStartsOf(source: string): number[] {
  const starts = [0];
  for (let k = 0; k < source.length; k += 1) if (source.charCodeAt(k) === 10) starts.push(k + 1);
  return starts;
}

function scan(source: string): Scan {
  type Frame = { kind: 'tpl'; id: number; text: string; parent: number | null; sink: SinkSite | null } | { kind: 'expr'; depth: number; start: number; line: number; owner: number };
  const stack: Frame[] = [];
  const result: Scan = { interps: [], templateText: [], templateParent: [], tagged: [], sinks: [] };
  const lineStarts = lineStartsOf(source);
  const lineAt = (pos: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  let prev = '';
  let word = '';
  let wordStart = -1;
  let i = 0;
  const n = source.length;
  const sinkAt = (pos: number): SinkSite | undefined => result.sinks.find((s) => s.rhs === pos && s.atomEnd === -1 && s.call === null);

  while (i < n) {
    const frame = stack[stack.length - 1];
    const c = source[i];
    const next = i + 1 < n ? source[i + 1] : '';
    if (frame !== undefined && frame.kind === 'tpl') {
      if (c === '\\') {
        frame.text += ' ';
        i += 2;
        continue;
      }
      if (c === '`') {
        stack.pop();
        if (frame.sink !== null) frame.sink.atomEnd = i + 1;
        result.templateText[frame.id] = frame.text;
        prev = ')';
        word = '';
        i += 1;
        continue;
      }
      if (c === '$' && next === '{') {
        stack.push({ kind: 'expr', depth: 0, start: i + 2, line: lineAt(i + 2), owner: frame.id });
        prev = '(';
        word = '';
        i += 2;
        continue;
      }
      frame.text += c;
      i += 1;
      continue;
    }
    if (c === '/' && next === '/') {
      i = skipLineComment(source, i);
      continue;
    }
    if (c === '/' && next === '*') {
      i = skipBlockComment(source, i);
      continue;
    }
    if (c === "'" || c === '"') {
      const end = skipQuoted(source, i);
      const sink = sinkAt(i);
      if (sink !== undefined) sink.atomEnd = end;
      prev = ')';
      word = '';
      i = end;
      continue;
    }
    if (c === '`') {
      const tagged = (prev === 'w' && !KEYWORDS_BEFORE_REGEX.has(word)) || prev === ')' || prev === ']';
      const tpl: Frame = { kind: 'tpl', id: result.templateText.length, text: '', parent: frame === undefined ? null : frame.owner, sink: sinkAt(i) ?? null };
      if (tpl.sink !== null && tagged) tpl.sink = null; // 标签模板：不是普通模板字面量整体，按不可识别处理
      result.templateText.push('');
      result.templateParent.push(tpl.parent);
      if (tagged) result.tagged.push(lineAt(i));
      stack.push(tpl);
      prev = '';
      word = '';
      i += 1;
      continue;
    }
    if (c === '/') {
      if (regexAllowed(prev, word)) {
        i = skipRegex(source, i);
        prev = ')';
        word = '';
        continue;
      }
      prev = '/';
      word = '';
      i += 1;
      continue;
    }
    if (c === '{') {
      if (frame !== undefined) frame.depth += 1;
      prev = '{';
      word = '';
      i += 1;
      continue;
    }
    if (c === '}') {
      if (frame !== undefined) {
        if (frame.depth === 0) {
          result.interps.push({ expr: source.slice(frame.start, i), line: frame.line, owner: frame.owner });
          stack.pop();
          prev = ')';
          word = '';
          i += 1;
          continue;
        }
        frame.depth -= 1;
      }
      prev = '}';
      word = '';
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(source[j])) j += 1;
      word = source.slice(i, j);
      wordStart = i;
      prev = 'w';
      const sink = sinkAt(i);
      if (sink !== undefined) {
        // 右侧为调用：就地按配对括号定位调用整体结束处（不依赖全文件括号计数）
        sink.call = source[j] === '(' ? word : '';
        if (source[j] === '(') {
          try {
            sink.atomEnd = afterPair(source, j, ')');
          } catch {
            sink.atomEnd = -1; // 括号不闭合：按不可识别处理
          }
        }
      }
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$.]/.test(source[j])) j += 1;
      prev = ')';
      word = '';
      i = j;
      continue;
    }
    if (c === '=' && next !== '=' && prev === 'w' && word === 'innerHTML') {
      let k = wordStart - 1;
      while (k >= 0 && /\s/.test(source[k])) k -= 1;
      if (k >= 0 && source[k] === '.') {
        let r = i + 1;
        for (;;) {
          while (r < n && /[ \t]/.test(source[r])) r += 1;
          if (source[r] === '/' && source[r + 1] === '/') r = skipLineComment(source, r);
          else if (source[r] === '/' && source[r + 1] === '*') r = skipBlockComment(source, r);
          else break;
        }
        result.sinks.push({ line: lineAt(wordStart), rhs: r, atomEnd: -1, call: null });
      }
    }
    if (!/\s/.test(c)) {
      prev = c;
      // 复合赋值（innerHTML += …）的运算符不切断左侧标识符
      if (!/[+|&?]/.test(c)) word = '';
    }
    i += 1;
  }
  if (stack.length !== 0) throw new ScanDesync('模板字面量未闭合（文件末尾仍在模板 / 插值内）');
  return result;
}

/** 自 pos 起跳过行内空白与注释后的首个字符位置（-1 = 文件末尾）；换行符本身停在原处 */
function nextSignificantPos(source: string, pos: number): number {
  let i = pos;
  for (;;) {
    while (i < source.length && /[ \t]/.test(source[i])) i += 1;
    if (source[i] === '/' && source[i + 1] === '/') i = skipLineComment(source, i);
    else if (source[i] === '/' && source[i + 1] === '*') i = skipBlockComment(source, i);
    else break;
  }
  return i >= source.length ? -1 : i;
}

const charAt = (source: string, pos: number): string => (pos === -1 ? '' : source[pos]);

/** 起点为换行时跨过其后全部换行（含行间空白与注释），返回下一行首个有效字符的位置；起点非换行则原样返回 */
function afterLineBreaks(source: string, pos: number): number {
  let i = pos;
  while (i !== -1 && (source[i] === '\n' || source[i] === '\r')) i = nextSignificantPos(source, i + 1);
  return i;
}

/**
 * 下一行以此起首时表达式跨行续接（ASI 不断句）。换行本身不是语句边界——
 * 返修 P1-1：此前把换行一律当作语句结束，`renderContent(route, query)\n  .replace(...)` 与 `\n  + hostile` 均被放行。
 */
const CONTINUATION = new Set(['+', '-', '*', '/', '%', '.', '?', ':', '&', '|', ',', '(', '[', '=', '`']);

// ======================================================================
// 守卫判定
// ======================================================================

/** 视图函数命名约定：`*Html(...)` / `renderContent(...)` 返回视图层 HTML 片段——其内部插值同样受本守卫约束 */
const VIEW_FUNCTION = /^(?:[A-Za-z_$][A-Za-z0-9_$]*Html|renderContent)$/;
/** HTML 片段入参的编码函数（URL 段 / 属性值语境） */
const ENCODERS = ['encodeURIComponent'];
/** HTML 模板的判据：静态文本含标记起始（标签 / 闭合标签 / 注释 / 声明） */
const TAG_START = /<[A-Za-z/!]/;

type Audit = { violations: string[]; inScope: number; escaped: number; sinks: number; templates: number };

function audit(relFile: string, source: string): Audit {
  const found: Scan = scan(source);
  const isHtml: boolean[] = found.templateText.map(() => false);
  // 模板是否 HTML 片段：自身静态文本含标记，或嵌套于 HTML 模板的插值内（数据流上溯）
  const resolve = (id: number): boolean => {
    if (isHtml[id]) return true;
    const own = TAG_START.test(found.templateText[id]);
    if (own) {
      isHtml[id] = true;
      return true;
    }
    const parent = found.templateParent[id];
    if (parent === null) return false;
    const inherited = resolve(parent);
    if (inherited) isHtml[id] = true;
    return inherited;
  };
  for (let id = 0; id < found.templateText.length; id += 1) resolve(id);

  const violations: string[] = [];
  const at = (line: number): string => `${relFile}:${line}`;
  let inScope = 0;
  let escaped = 0;
  for (const it of found.interps) {
    if (!isHtml[it.owner]) continue;
    inScope += 1;
    const expr = it.expr.trim();
    if (isCallOf(expr, 'esc') || ENCODERS.some((fn) => isCallOf(expr, fn)) || (calleeOf(expr) !== null && VIEW_FUNCTION.test(calleeOf(expr) ?? ''))) {
      escaped += 1;
      continue;
    }
    violations.push(`${at(it.line)} 插值 \${${expr.replace(/\s+/g, ' ')}} 未经 esc()`);
  }
  for (const line of found.tagged) violations.push(`${at(line)} 标签模板（无既定用途；出现即须经评审改写为普通模板 + esc()）`);
  for (const s of found.sinks) {
    if (s.atomEnd === -1 || s.call === '' || (s.call !== null && !VIEW_FUNCTION.test(s.call))) {
      violations.push(`${at(s.line)} innerHTML 赋值右侧不是模板字面量 / 字符串字面量 / 视图函数调用`);
      continue;
    }
    const tailPos = nextSignificantPos(source, s.atomEnd);
    const tail = charAt(source, tailPos);
    if (tail === '\n' || tail === '\r') {
      // 换行后看下一行首个有效字符：属续接运算符 / 反引号起首即表达式跨行继续
      const next = charAt(source, afterLineBreaks(source, tailPos));
      if (CONTINUATION.has(next)) {
        violations.push(`${at(s.line)} innerHTML 赋值右侧换行后继续拼接（下一行以 "${next}" 起首）`);
      }
    } else if (!(tail === '' || ';,)'.includes(tail))) {
      violations.push(`${at(s.line)} innerHTML 赋值右侧在整体之后继续拼接（"${tail}"）`);
    }
  }
  return { violations, inScope, escaped, sinks: found.sinks.length, templates: found.templateText.length };
}

const UI_ROOT = path.resolve(__dirname, '..', 'src', 'portal', 'ui');

function listUiFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir).sort()) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) listUiFiles(full, out);
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

// ---------- 扫描器自测 ----------

function interpsOf(source: string): string[] {
  return scan(source).interps.map((it) => norm(it.expr));
}

describe('TASK-402 R2 扫描器自测（守卫判别力的前提）', () => {
  it.each([
    ['嵌套模板：叶子与容器分别成条（内层先闭合先成条）', 'const a = `x${c ? `<b>${y}</b>` : ""}z`;', ['y', 'c ? `<b>${y}</b>` : ""']],
    ['复合赋值同样是赋值点', 'a.innerHTML += `<p>${x}</p>`;', ['x']],
    ['转义插值不计', 'const a = `x\\${y}z`;', []],
    ['无插值模板不计', "const a = `<p>静态</p>`;", []],
    ['注释内不计', '// `${a}`\n/* `${b}` */\nconst a = 1;', []],
    ['字符串内不计', "const s = '${a}'; const t = \"${b}\";", []],
    ['插值内字符串含 ${ 不误切', "const a = `x${f('${y}')}z`;", ["f('${y}')"]],
    ["正则字面量含引号与 ${ 不误判为字符串", "const r = /'\\$\\{/.test(s); const a = `<i>${x}</i>`;", ['x']],
    ['除法不被误判为正则', 'const q = a / b; const a = `<i>${x}</i>`;', ['x']],
    ['标签模板的插值照常成条', 'const a = esc`<i>${x}</i>`;', ['x']],
    ['多行插值原文保留', 'const a = `x${\n  c\n}y`;', ['c']],
  ])('%s', (_name, source, expected) => {
    expect(interpsOf(source)).toEqual(expected);
  });

  it.each([
    ['未闭合模板', 'const a = `x${y'],
    ['未闭合字符串', "const a = 'x"],
    ['未闭合块注释', '/* x'],
    ['未闭合正则', 'const r = /x;'],
  ])('失步即抛（%s）——不静默跳过后续代码', (_name, source) => {
    expect(() => scan(source)).toThrow(ScanDesync);
  });

  it('innerHTML 赋值点定位：成员赋值（含换行右侧）；读取与比较不计', () => {
    const s = scan("a.innerHTML = `<p>${x}</p>`;\nconst b = o.innerHTML;\nif (p.innerHTML == 'q') {}");
    expect(s.sinks.map((k) => k.line)).toEqual([1]);
  });
});

// ---------- 守卫判定自测（合成源码，逐类证红 / 证绿） ----------

describe('TASK-402 R2 守卫判定自测（合成源码）', () => {
  const violationsOf = (source: string): string[] => audit('synthetic.ts', source).violations;

  it.each([
    ['HTML 模板直出变量', 'const a = `<p>${msg}</p>`;', 1],
    ['视图函数内部同样受检', 'function xHtml(m: { s: string }) { return `<td>${m.s}</td>`; }', 1],
    ['容器内的无标记模板上溯到外层 HTML 模板', 'const a = `<td>${c ? `调用 ${no}` : "—"}</td>`;', 2],
    ['esc() 结果再拼接不算转义', 'const a = `<p>${esc(x) + y}</p>`;', 1],
    ['innerHTML 赋值右侧为变量', 'o.innerHTML = html;', 1],
    ['innerHTML 赋值右侧为非视图函数调用', 'o.innerHTML = danger(x);', 1],
    ['innerHTML 赋值右侧在整体之后继续拼接', 'o.innerHTML = `<p>${esc(x)}</p>` + y;', 1],
    ['视图函数调用之后继续拼接（调用整体不覆盖其后的运算）', "o.innerHTML = renderContent(route, query) + '';", 1],
    ['视图函数调用之后以模板续接', 'o.innerHTML = cardHtml({ body: esc(x) }) + `<p>${esc(y)}</p>`;', 1],
    // 换行续接（返修 P1-1）：ASI 不在「换行 + 续接运算符」处断句——换行不是语句边界
    ['视图函数调用之后换行续接成员访问（下一行以 . 起首）', 'o.innerHTML = renderContent(route, query)\n  .replace(/<body/, "<body data-pwn=\\"" + h + "\\"/");', 1],
    ['视图函数调用之后换行续接加法（下一行以 + 起首）', 'o.innerHTML = renderContent(route, query)\n  + hostile;', 1],
    ['模板字面量之后换行续接（中间隔注释行仍续接）', 'o.innerHTML = `<p>${esc(x)}</p>`\n  // 说明\n  + hostile;', 1],
    ['换行续接标签模板（下一行以反引号起首；标签模板另计一条）', 'o.innerHTML = renderContent(route, query)\n  `<p>${esc(x)}</p>`;', 2],
    ['innerHTML 赋值右侧为三元式', 'o.innerHTML = c ? `<p>${esc(x)}</p>` : "";', 1],
    ['标签模板（插值 / 标签 / 赋值点各计一条）', 'o.innerHTML = esc`<p>${x}</p>`;', 3],
  ])('红 · %s', (_name, source, count) => {
    expect(violationsOf(source)).toHaveLength(count);
  });

  it.each([
    ['esc() 包裹', 'o.innerHTML = `<p>${esc(x)}</p>`;'],
    ['encodeURIComponent（URL 段）', 'const a = `<a href="#/x/${encodeURIComponent(id)}">${esc(n)}</a>`;'],
    ['视图函数调用', 'o.innerHTML = cardHtml({ body: `<p>${esc(x)}</p>` });'],
    ['renderContent 调用', 'view.innerHTML = renderContent(route, query);'],
    ['renderContent 调用后接分号与换行（CRLF）', 'view.innerHTML = renderContent(route, query);\r\n  mountPage(route, query);'],
    ['视图函数调用（实参含嵌套括号 / 字符串 / 模板 / 注释）', 'o.innerHTML = cardHtml({ body: f("a)b") + `x${g("<")}`, /* ) */ id: 1 });'],
    ['换行后是下一条语句（下一行不以续接运算符起首）', 'view.innerHTML = renderContent(route, query)\n  mountPage(route, query);'],
    ['CRLF 换行后是下一条语句', 'view.innerHTML = `<p>${esc(x)}</p>`;\r\n  mountPage(route, query);'],
    ['换行后是闭合括号（sink 作为实参的末项）', 'wrap(\n  o.innerHTML = `<p>${esc(x)}</p>`\n);'],
    ['纯字符串字面量', "o.innerHTML = '<p>加载中</p>';"],
    ['非 HTML 模板（请求路径 / 文案）不在词法可识别范围', 'const p = `/api/tasks/${id}/events`; const m = `任务不存在：${id}`;'],
  ])('绿 · %s', (_name, source) => {
    expect(violationsOf(source)).toEqual([]);
  });

  it('三元式两支为字符串字面量但未经 esc()：按规则仍计为违规（须登记例外）——判定口径不以「看似安全」放行', () => {
    expect(violationsOf('const a = `<span class="x${on ? " y" : ""}">${esc(t)}</span>`;')).toHaveLength(1);
  });
});

// ---------- 例外表 ----------
// 例外 = HTML 模板内未经 esc() / 编码函数 / 视图函数调用的插值，逐条登记（文件 + 归一表达式 + 出现次数 + 理由），
// 与扫描结果精确对账：新增未登记插值即红；已登记而不再出现（陈旧条目）即红；出现次数变化即红。
// 本表不是「已转义」的替代：LIT / WRAPPED / CONTAINER / LOCAL / NUM 五类理由由 claimHolds() 机器核验其结构；
// CONST / KEY / PARAM 三类依据定义处的字面量来源，词法层无法证明，由评审逐条核对。
// 表达式以 `~` 起首 = 前缀匹配（长表达式只锚定开头），否则精确匹配。

const REASON = {
  /** 模块级字符串常量 / 调用方字面量实参 */
  CONST: '模块级字符串常量或调用方字面量实参（字面量文本）',
  /** 数值或数值派生字符串 */
  NUM: '数值（计数 / 长度 / 算术结果；不含字符串数据）',
  /** 封闭字面量集合的键 */
  KEY: '封闭字面量集合的键（模块内常量数组元素，或类型为字面量联合的参数）',
  /** 两支均为字符串字面量的条件式 */
  LIT: '条件式，各支均为字符串字面量',
  /** 各支为转义 / 视图函数调用或字符串字面量的条件式 */
  WRAPPED: '条件式，各支为 esc() / 视图函数 / 数值格式化调用或字符串 / 模板字面量',
  /** 同文件内以受检片段初始化的局部变量 */
  LOCAL: '局部片段变量（同文件内 const / let 初始化，初始化式为受检模板 / 视图函数调用）',
  /** map(...).join(...) 拼装容器 */
  CONTAINER: '拼装容器（map(...).join(...)）——内层模板插值逐个受检',
  /** 组件的 HTML 片段 / 属性串入参 */
  PARAM: '组件 HTML 片段 / 属性串入参（调用方模板受检）',
} as const;

type Reason = keyof typeof REASON;
/** [文件, 归一表达式（`~` 起首 = 前缀匹配）, 出现次数, 理由] */
type Exemption = readonly [file: string, expr: string, count: number, reason: Reason];

const one = (file: string, reason: Reason, ...exprs: string[]): Exemption[] => exprs.map((expr) => [file, expr, 1, reason]);
const many = (file: string, reason: Reason, count: number, expr: string): Exemption => [file, expr, count, reason];

const EXEMPTIONS: ReadonlyArray<Exemption> = [
  // ---- 页面控制器：认证失效提示（errors.ts 模块常量 AUTH_EXPIRED_TEXT，字面量文本）----
  many('agentsPage.ts', 'CONST', 2, 'AUTH_EXPIRED_TEXT'),
  ...one('approvalDetailPage.ts', 'CONST', 'AUTH_EXPIRED_TEXT'),
  ...one('approvalsPage.ts', 'CONST', 'AUTH_EXPIRED_TEXT'),
  ...one('observeCapabilitiesPage.ts', 'CONST', 'AUTH_EXPIRED_TEXT'),
  ...one('observeEvolutionPage.ts', 'CONST', 'AUTH_EXPIRED_TEXT'),
  ...one('observeOverviewPage.ts', 'CONST', 'AUTH_EXPIRED_TEXT'),
  ...one('taskDetailPage.ts', 'CONST', 'AUTH_EXPIRED_TEXT'),
  ...one('tasksPage.ts', 'CONST', 'AUTH_EXPIRED_TEXT'),
  // ---- observeEvolutionDetailPage.ts：code = 认证 / 应答码的已转义 <span> 或空串 ----
  ...one('observeEvolutionDetailPage.ts', 'LOCAL', 'code'),
  // ---- agentsView.ts ----
  ...one('agentsView.ts', 'CONST', 'zone'), // zoneErrorHtml 的分区名，调用方一律传字面量
  ...one('agentsView.ts', 'NUM', 'r.candidate', 'r.active', 'r.retired', 'e.evidenceCount', 'i.activeCounts.capability', 'i.activeCounts.limitation', 'i.openCandidates.evidencePending', 'i.openCandidates.total', 't.summary.bucketCount', 'Math.max(b.heightPct, 2)', 'b.total', 'b.succeeded', 'b.excludedCancelled', 'b.contractFailures', 'r.approvalTimeoutCount', 'r.groupCount'),
  // 注：b.rateLabel 的类型是 string（agentsData.ts 由 toFixed(3) 派生）——返修 P2-1 ① 后 title 属性处经 esc()，不再登记为 NUM。
  ...one('agentsView.ts', 'LIT', "m.bucket === 'day' ? ' btn--primary' : ' btn--secondary'", `m.bucket === 'day' ? ' aria-pressed="true"' : ''`, "m.bucket === 'week' ? ' btn--primary' : ' btn--secondary'", `m.bucket === 'week' ? ' aria-pressed="true"' : ''`, "r.healthTriggered ? '是' : '否'"),
  ...one('agentsView.ts', 'WRAPPED', "r.healthTriggered ? '' : `<p class=\"hint\">${esc(r.healthNote)}</p>`"),
  ...one('agentsView.ts', 'CONTAINER', '~c.mission.map(', '~c.nonGoals.map(', '~c.tools.map(', "~declaredTools.length > 0 ? declaredTools.map(", '~i.activeEntries.map(', '~t.bars.map('),
  ...one('agentsView.ts', 'LOCAL', 'mission', 'nonGoals', 'tools', 'emptyHint', 'entries', 'behaviorNote', 'summary', 'chart', 'timeoutBadge', 'healthBar'),
  many('agentsView.ts', 'LOCAL', 2, 'switcher'),
  // ---- approvalsView.ts ----
  ...one('approvalsView.ts', 'KEY', 'k'), // DECISION_KEYS 模块常量数组的元素
  ...one('approvalsView.ts', 'LIT', "m.mode === 'pending' ? 'btn--primary' : 'btn--secondary'", "m.mode === 'all' ? 'btn--primary' : 'btn--secondary'", "m.decisionFilter === k ? ' selected' : ''", "isCountdownCritical(countdownMs) ? 'countdown countdown--critical' : 'countdown'"),
  ...one('approvalsView.ts', 'WRAPPED', "m.detail.snapshot ? formatThousands(m.detail.snapshot.contextBytes) : '—'"),
  ...one('approvalsView.ts', 'CONTAINER', '~DECISION_KEYS.map(', "~m.mode === 'all' ? `<label"),
  ...one('approvalsView.ts', 'LOCAL', 'cls.trim()', 'taskBadge', 'countdown'),
  // ---- components.ts：组件入参与内部片段 ----
  ...one('components.ts', 'KEY', 'kind', 'type'), // 字面量联合类型参数（按钮 / 提示种类）
  ...one('components.ts', 'LIT', "high ? ' badge--danger' : ''", "type === 'error' ? 'alert' : 'status'"),
  ...one('components.ts', 'WRAPPED', "opts.caption ? `<caption>${esc(opts.caption)}</caption>` : ''"),
  ...one('components.ts', 'PARAM', 'extra', "extra ? ` ${extra}` : ''", 'opts.actionAttrs', "opts.actionAttrs ? ` ${opts.actionAttrs}` : ''", 'opts.body', 'opts.rowsHtml', 'opts.bodyHtml'),
  many('components.ts', 'PARAM', 2, 'opts.actionsHtml'),
  ...one('components.ts', 'LOCAL', 'hint', 'action', 'code', 'retry', 'items', 'head', 'beastRow'),
  many('components.ts', 'LOCAL', 2, 'actions'),
  // ---- observeCapabilitiesView.ts ----
  ...one('observeCapabilitiesView.ts', 'KEY', 'k', 's'), // KIND_OPTIONS / STATUS_OPTIONS 模块常量数组的元素
  ...one('observeCapabilitiesView.ts', 'LIT', "m.filters.agent === a ? ' selected' : ''", "m.filters.kind === k ? ' selected' : ''", "m.filters.status === s ? ' selected' : ''"),
  ...one('observeCapabilitiesView.ts', 'LOCAL', 'agentOpts', 'kindOpts', 'statusOpts', 'evidence', 'decided'),
  // ---- observeEvidenceView.ts ----
  ...one('observeEvidenceView.ts', 'NUM', 'pretty.length'),
  ...one('observeEvidenceView.ts', 'LOCAL', 'notice', 'copiedNote', 'payloadBlock'),
  // ---- observeEvolutionView.ts ----
  ...one('observeEvidenceView.ts', 'WRAPPED', '~pretty.length > EVIDENCE_PAYLOAD_COLLAPSE_CHARS ?', '~s.errorCode ? `<span'),
  // ---- observeEvolutionView.ts ----
  ...one('observeEvolutionView.ts', 'WRAPPED', "r.decidedAt ? esc(formatTimestamp(r.decidedAt)) : '—'"),
  ...one('observeEvolutionView.ts', 'CONTAINER', '~m.evidenceRefs.map('),
  // ---- observeOverviewView.ts ----
  ...one('observeOverviewView.ts', 'CONST', 'q.hash'), // QUICK_ENTRIES 模块常量数组的元素
  ...one('observeOverviewView.ts', 'NUM', 'm.taskCounts[s]', 'm.taskTotal', 'm.pendingCount', 'm.capabilityCounts[s]'),
  ...one('observeOverviewView.ts', 'LIT', "m.taskCounts[s] === 0 ? ' stat-card--zero stat-card--muted' : ''", "m.capabilityCounts[s] === 0 ? ' stat-card--muted' : ''"),
  ...one('observeOverviewView.ts', 'LOCAL', 'rate', 'note', 'total', 'oldest', 'rows', 'items'),
  many('observeOverviewView.ts', 'LOCAL', 2, 'cards'),
  // ---- pages.ts ----
  ...one('pages.ts', 'CONST', 't.hash'), // OBSERVE_TABS 模块常量数组的元素
  ...one('pages.ts', 'LIT', "isActive ? ' active' : ''", "isActive ? ' aria-current=\"page\"' : ''"),
  ...one('pages.ts', 'LOCAL', 'tabs'),
  // ---- taskDetailView.ts（事件流 callNo / attemptNo 不在此表——已随 TASK-402 闭合）----
  ...one('taskDetailView.ts', 'WRAPPED', "e.callKind ? `调用 ${esc(e.callNo ?? '—')} · ${esc(e.callKind)}` : '—'"), // 分支为模板字面量 / 字面量；两列叶子插值均经 esc()
  ...one('taskDetailView.ts', 'NUM', 'task.attemptCount', 'task.modelCallCount', 'formatThousands(task.tokensUsed)', 'children.length'),
  ...one('taskDetailView.ts', 'LIT', "excluded.has(t) ? '' : ' checked'"),
  ...one('taskDetailView.ts', 'LOCAL', 'ended', 'end', 'checks', 'childRows', 'parent', 'childTable', 'resume', 'crash'),
  many('taskDetailView.ts', 'LOCAL', 2, 'cancel'),
  many('taskDetailView.ts', 'LOCAL', 2, 'rows'),
  // ---- tasksView.ts ----
  ...one('tasksView.ts', 'KEY', 'feedback.kind', 'status', 's', 'o.key'), // SEVEN_STATUSES / SERVER_STATUSES / RANGE_OPTIONS 常量数组元素；feedback.kind 为字面量联合
  ...one('tasksView.ts', 'NUM', 'counts[status]', 'total', 'row.attemptCount', 'row.modelCallCount', 'formatThousands(row.tokensUsed)', 'm.runningStaleIds.length', 'page + 1', 'pageCount'),
  ...one('tasksView.ts', 'LIT', "feedback.resume.logText ? '' : ' hidden'", "feedback.kind === 'error' ? 'alert' : 'status'", "isActive ? ' stat-card--active' : ''", "counts[status] === 0 ? ' stat-card--zero' : ''", "filters.status === s ? ' selected' : ''", "filters.status === 'created' ? ' selected' : ''", "filters.agent === a ? ' selected' : ''", "filters.range === o.key ? ' selected' : ''", "page <= 0 ? ' disabled' : ''", "page >= pageCount - 1 ? ' disabled' : ''"),
  ...one('tasksView.ts', 'WRAPPED', "feedback.resume.logText ? esc(feedback.resume.logText) : ''", "stale ? staleMarkHtml() : ''"),
  ...one('tasksView.ts', 'LOCAL', 'resume', 'tip', 'cards', 'totalCard', 'statusOptions', 'agentOpts', 'rangeOpts', 'detail'),
];

/** 理由的结构核验：返回不符的说明（空串 = 成立） */
function claimHolds(reason: Reason, expr: string, source: string): string {
  switch (reason) {
    case 'NUM':
      return /['"`]/.test(expr) ? 'NUM 例外含字符串 / 模板字面量' : '';
    case 'LIT':
      return isLiteralConditional(expr) ? '' : 'LIT 例外不是「各支均为字符串字面量」的条件式';
    case 'WRAPPED':
      return isWrappedConditional(expr) ? '' : 'WRAPPED 例外存在裸变量 / 非转义调用的分支';
    case 'CONTAINER':
      return /\.join\(/.test(expr) && expr.includes('`') ? '' : 'CONTAINER 例外不是 map(...).join(...) 拼装容器';
    case 'LOCAL': {
      // 同名形参遮蔽属词法层不可判定（如 observeEvolutionDetailPage.ts 的对象字面量键 code:），
      // 故只核验「同文件内存在 const / let 同名初始化」，遮蔽与否由评审核对。
      const name = expr.split('.')[0] ?? '';
      const declared = new RegExp(`\\b(?:const|let)\\s+${name}\\s*=`).test(source);
      return declared && /^[A-Za-z_$][\w$]*$/.test(name) ? '' : 'LOCAL 例外不是同文件内 const / let 初始化的局部变量';
    }
    case 'PARAM': {
      const parts = splitTernary(expr);
      const access = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(expr);
      const attributeContainer = parts !== null && parts[1].startsWith('`'); // 属性串容器：` ${入参}` 或 ''
      return access || attributeContainer ? '' : 'PARAM 例外不是组件入参访问';
    }
    default:
      return ''; // CONST / KEY：依据定义处的字面量来源，由评审核对
  }
}

/** 顶层三元式拆支（嵌套模板 / 字符串 / 括号内的 `?` `:` 不计）；非三元式返回 null */
function splitTernary(expr: string): [string, string, string] | null {
  let depth = 0;
  let i = 0;
  let hook = -1;
  while (i < expr.length) {
    const c = expr[i];
    if (c === "'" || c === '"') {
      i = skipQuoted(expr, i);
      continue;
    }
    if (c === '`') {
      i = afterTemplate(expr, i);
      continue;
    }
    if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) depth -= 1;
    else if (depth === 0 && c === '?' && expr[i + 1] !== '.' && expr[i + 1] !== '?' && expr[i - 1] !== '?') {
      hook = i;
      break;
    }
    i += 1;
  }
  if (hook === -1) return null;
  depth = 0;
  for (let j = hook + 1; j < expr.length; j += 1) {
    const c = expr[j];
    if (c === "'" || c === '"') {
      j = skipQuoted(expr, j) - 1;
      continue;
    }
    if (c === '`') {
      j = afterTemplate(expr, j) - 1;
      continue;
    }
    if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) depth -= 1;
    else if (depth === 0 && c === ':') return [expr.slice(0, hook).trim(), expr.slice(hook + 1, j).trim(), expr.slice(j + 1).trim()];
  }
  return null;
}

const QUOTED_LITERAL = /^(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")$/;
const SAFE_CALL = /^(?:esc|[A-Za-z_$][\w$]*Html|renderContent|formatThousands)\(/;

/** 抹去表达式中的 esc(...) 调用（配对括号整体替换为空串字面量） */
function withoutEscCalls(expr: string): string {
  let out = expr;
  for (;;) {
    const at = out.indexOf('esc(');
    if (at === -1) return out;
    let end: number;
    try {
      end = afterPair(out, at + 3, ')');
    } catch {
      return out; // 括号不闭合：原样保留，按「未经转义」处理
    }
    out = `${out.slice(0, at)}''${out.slice(end)}`;
  }
}

function isLiteralConditional(expr: string): boolean {
  const parts = splitTernary(expr);
  if (parts === null) return false;
  return parts.slice(1).every((branch) => QUOTED_LITERAL.test(branch) || isLiteralConditional(branch));
}

function isWrappedConditional(expr: string): boolean {
  const parts = splitTernary(expr);
  if (parts === null) return false;
  return parts.slice(1).every((branch) => QUOTED_LITERAL.test(branch) || branch.startsWith('`') || SAFE_CALL.test(branch) || isWrappedConditional(branch));
}

// ---------- 静态守卫本体 ----------

describe('TASK-402 R2 静态守卫：src/portal/ui 写入 innerHTML 的模板插值必须转义', () => {
  const files = listUiFiles(UI_ROOT);
  const sources = files.map((f) => ({ rel: path.relative(UI_ROOT, f).split(path.sep).join('/'), text: readFileSync(f, 'utf8') }));
  const audits = sources.map((s) => ({ rel: s.rel, ...audit(s.rel, s.text) }));
  const allViolations = audits.flatMap((a) => a.violations);

  // 未转义插值按（文件, 归一表达式）聚合；行号仅用于报告
  const unescaped = new Map<string, { file: string; expr: string; lines: number[] }>();
  for (const v of allViolations) {
    const m = /^(.+?):(\d+) 插值 \$\{(.*)\} 未经 esc\(\)$/.exec(v);
    if (m === null) continue;
    const key = `${m[1]}|${m[3]}`;
    const hit = unescaped.get(key) ?? { file: m[1], expr: m[3], lines: [] };
    hit.lines.push(Number(m[2]));
    unescaped.set(key, hit);
  }
  const matches = (entry: Exemption, u: { file: string; expr: string }): boolean =>
    entry[0] === u.file && (entry[1].startsWith('~') ? u.expr.startsWith(entry[1].slice(1)) : u.expr === entry[1]);
  const countOf = (entry: Exemption): number => [...unescaped.values()].filter((u) => matches(entry, u)).reduce((sum, u) => sum + u.lines.length, 0);

  const report = [
    ...allViolations.filter((v) => !/ 插值 \$\{.*\} 未经 esc\(\)$/.test(v)),
    ...[...unescaped.values()]
      .filter((u) => !EXEMPTIONS.some((entry) => matches(entry, u)))
      .map((u) => `${u.file}:${u.lines.join(',')} 插值 \${${u.expr}} 未经 esc() 且未登记例外`),
    ...EXEMPTIONS.filter((entry) => countOf(entry) !== entry[2]).map((entry) => `${entry[0]} 例外「${entry[1]}」登记 ${entry[2]} 处，实测 ${countOf(entry)} 处`),
    // 理由的结构核验按实测完整表达式进行（`~` 前缀条目不以截断文本核验）
    ...EXEMPTIONS.flatMap((entry) =>
      [...unescaped.values()]
        .filter((u) => matches(entry, u))
        .map((u) => claimHolds(entry[3], u.expr, sources.find((s) => s.rel === entry[0])?.text ?? ''))
        .filter((problem) => problem !== '')
        .map((problem) => `${entry[0]} 例外「${entry[1]}」理由不成立：${problem}`)),
  ];

  it('扫描面非空转：全部 ui 源文件入扫，innerHTML 赋值点与受检插值规模不塌缩', () => {
    expect(files.length).toBeGreaterThan(30);
    expect(audits.reduce((sum, a) => sum + a.sinks, 0)).toBeGreaterThan(25);
    expect(audits.reduce((sum, a) => sum + a.inScope, 0)).toBeGreaterThan(350);
    expect(audits.reduce((sum, a) => sum + a.escaped, 0)).toBeGreaterThan(200);
    expect(unescaped.size).toBeGreaterThan(150);
    expect(EXEMPTIONS.reduce((sum, entry) => sum + entry[2], 0)).toBeGreaterThan(160);
    expect(audits.find((a) => a.rel === 'taskDetailPage.ts')?.sinks).toBe(5);
  });

  it('既有 sink 不得登记为例外：事件流 callNo / attemptNo 的叶子插值均在视图本体经 esc()', () => {
    // 抹去 esc(...) 调用后仍出现这两列 = 存在未经转义的直出
    const bare = (expr: string): string => /e\.(?:callNo|attemptNo)\b/.test(withoutEscCalls(expr));
    const offenders = [...unescaped.values()].filter((u) => u.file === 'taskDetailView.ts' && bare(u.expr));
    expect(offenders.map((u) => `\${${u.expr}}`)).toEqual([]);
    const registered = EXEMPTIONS.filter((entry) => entry[0] === 'taskDetailView.ts' && !entry[1].startsWith('~') && bare(entry[1]));
    expect(registered.map((entry) => entry[1])).toEqual([]);
  });

  it('例外表自洽：无重复条目', () => {
    const keys = EXEMPTIONS.map((entry) => `${entry[0]}|${entry[1]}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('innerHTML 赋值点右侧只能是模板字面量 / 字符串字面量 / 视图函数调用的整体；HTML 模板插值未经 esc() 须登记例外，且例外表与实测精确对账、理由成立', () => {
    expect(report).toEqual([]);
  });

  it('esc 绑定完整性：esc 仅定义于 components.ts，使用处一律自 ./components.js 导入，ui 内无遮蔽声明 / 改写', () => {
    const problems: string[] = [];
    for (const s of sources) {
      if (/\b(?:function|const|let|var|class)\s+esc\b/.test(s.text) || /\besc\s*=[^=]/.test(s.text)) {
        if (s.rel !== 'components.ts') problems.push(`${s.rel} 声明或改写 esc`);
      }
      if (s.rel !== 'components.ts' && /\besc\s*\(/.test(s.text)) {
        const imported = /import\s*\{[^}]*\besc\b[^}]*\}\s*from\s*'\.\/components\.js'/.test(s.text);
        if (!imported) problems.push(`${s.rel} 使用 esc( 但未自 ./components.js 导入`);
      }
    }
    expect(sources.some((s) => s.rel === 'components.ts' && /export function esc\(/.test(s.text))).toBe(true);
    expect(problems).toEqual([]);
  });

  it('其它 HTML 注入面零出现（不因守卫只盯 innerHTML 而旁路）', () => {
    const bypass = /\binsertAdjacentHTML\b|\bouterHTML\b|\bdocument\s*\.\s*write\b|\bsrcdoc\b|\bcreateContextualFragment\b|\bDOMParser\b|\beval\s*\(|\bnew\s+Function\b/;
    const hits = sources.filter((s) => bypass.test(s.text)).map((s) => s.rel);
    expect(hits).toEqual([]);
  });
});
