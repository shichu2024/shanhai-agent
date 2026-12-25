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
// 每日优化后续批（TASK-417）· 守卫加固第二期：
//   N1 数值插值不再登记 NUM 例外——sink 本体一律 esc()（数值产物逐字不变），例外表 NUM 清零、claimHolds 不留 NUM 分支；
//   N2 LOCAL 的机器核验加固：声明处初始化式须含模板 / esc( / Html( / 引号字面量，且同文件内不得存在同名形参（遮蔽）；
//   N3 LIT / WRAPPED 两类由机器可证，折进通过判定——不再是例外；例外表降为须人工核对的清单（CONST / KEY / LOCAL / CONTAINER / PARAM）；
//   N5 换行续接字符集补 ^ < > 与 in / instanceof。
//   返修（决策官裁决）：P2-① 主路径的视图函数插值与条件式路径同口径——须「恰为一次调用」（isCallOf）；
//   P2-② approvalsView.ts 最后一处「仅因数值格式化调用通过」的条件式已在 sink 本体加 esc()，钉死清单清空。
//   已知局限（延后项，表头注明）：P3-④ splitTernary 不跳过正则字面量，`c ? /a:b/.test(s) : esc(x)` 误红（多红方向，现行树无实例）；
//   LOCAL 绑定口径维持「插值行之前最近在前的同名声明」，`for (const NAME of` 头部绑定不在核验内（后续批）；LOCAL 判据证明力止于形态、本批不收紧。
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
 * TASK-417 N5 补 ^ < >（位运算 / 比较运算符起首）与 in / instanceof（整词匹配；结果为布尔 / 数值，拼不出可注入 HTML，但属续接）。
 */
const CONTINUATION_OPS = new Set(['+', '-', '*', '/', '%', '.', '?', ':', '&', '|', ',', '(', '[', '=', '`', '^', '<', '>']);
const CONTINUATION_KEYWORDS = /^(?:in|instanceof)\b/;

/** 自 pos 起首的续接记号（续接运算符单字符，或 in / instanceof 关键字）；非续接返回 null */
function continuationToken(source: string, pos: number): string | null {
  const c = charAt(source, pos);
  if (CONTINUATION_OPS.has(c)) return c;
  return CONTINUATION_KEYWORDS.exec(source.slice(pos, pos + 12))?.[0] ?? null; // 「instanceof」10 字符 + 整词边界
}

// ======================================================================
// 守卫判定
// ======================================================================

/** 视图函数命名约定：`*Html(...)` / `renderContent(...)` 返回视图层 HTML 片段——其内部插值同样受本守卫约束 */
const VIEW_FUNCTION = /^(?:[A-Za-z_$][A-Za-z0-9_$]*Html|renderContent)$/;
/** HTML 片段入参的编码函数（URL 段 / 属性值语境） */
const ENCODERS = ['encodeURIComponent'];
/** HTML 模板的判据：静态文本含标记起始（标签 / 闭合标签 / 注释 / 声明） */
const TAG_START = /<[A-Za-z/!]/;

// ---------- 条件式（三元式）的机器可证形态（TASK-417 N3：折进通过判定）----------

const QUOTED_LITERAL = /^(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")$/;
/** 分支恰为一次调用的被调名：结果为已转义文本（esc）或视图层 HTML 片段（*Html / renderContent） */
const SAFE_CALLEE = /^(?:esc|[A-Za-z_$][\w$]*Html|renderContent)$/;
/**
 * 数值格式化调用：按 N3 裁定口径属 WRAPPED 形态（「数值格式化调用」），但它对非数值是 String() 原样透传、不是转义——
 * 与 N1「sink 不依赖来源自律」不一致。现行树仅 1 处（approvalsView.ts），由静态守卫逐条钉死、不得新增；其 sink 本体转义待裁决。
 */
const NUMBER_FORMAT_CALLEE = /^formatThousands$/;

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

/** 分支恰为一次转义 / 视图函数调用（括号配对到分支末尾；`esc(x) + y` 不算）；`allowNumberFormat` 时另接受数值格式化调用 */
function isSafeCallBranch(branch: string, allowNumberFormat = true): boolean {
  const callee = calleeOf(branch);
  return callee !== null && (SAFE_CALLEE.test(callee) || (allowNumberFormat && NUMBER_FORMAT_CALLEE.test(callee))) && isCallOf(branch, callee);
}

/** 分支恰为一个模板字面量整体（其内叶子插值由扫描器另行逐个受检；`` `t` + y `` 不算） */
function isTemplateBranch(branch: string): boolean {
  const body = branch.trim();
  if (!body.startsWith('`')) return false;
  try {
    return afterTemplate(body, 0) === body.length;
  } catch {
    return false; // 模板未闭合：按不合规处理（多红方向）
  }
}

/** 各支均为字符串字面量（或递归满足同一条件式的条件式）的条件式 */
function isLiteralConditional(expr: string): boolean {
  const parts = splitTernary(expr);
  if (parts === null) return false;
  return parts.slice(1).every((branch) => QUOTED_LITERAL.test(branch) || isLiteralConditional(branch));
}

/** 各支为字符串 / 模板字面量、esc() / 视图函数 / 数值格式化调用（或递归满足同一条件的条件式）的条件式 */
function isWrappedConditional(expr: string, allowNumberFormat = true): boolean {
  const parts = splitTernary(expr);
  if (parts === null) return false;
  return parts.slice(1).every((branch) => QUOTED_LITERAL.test(branch) || isTemplateBranch(branch) || isSafeCallBranch(branch, allowNumberFormat) || isWrappedConditional(branch, allowNumberFormat));
}

type Audit = {
  violations: string[];
  inScope: number;
  escaped: number;
  /** 以机器可证的条件式形态折进通过判定的插值数 */
  conditional: number;
  /** 上述之中仅因数值格式化调用分支而通过的插值（`文件|归一表达式`）——逐条钉死，不得新增 */
  numberFormatOnly: string[];
  sinks: number;
  templates: number;
};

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
  const numberFormatOnly: string[] = [];
  const at = (line: number): string => `${relFile}:${line}`;
  let inScope = 0;
  let escaped = 0;
  let conditional = 0;
  for (const it of found.interps) {
    if (!isHtml[it.owner]) continue;
    inScope += 1;
    const expr = it.expr.trim();
    const callee = calleeOf(expr);
    // 视图函数与 esc / 编码函数同口径：须恰为一次调用（返修 P2-①——此前主路径只看被调名，`${xHtml(a) + b}` 放行）
    if (isCallOf(expr, 'esc') || ENCODERS.some((fn) => isCallOf(expr, fn)) || (callee !== null && VIEW_FUNCTION.test(callee) && isCallOf(expr, callee))) {
      escaped += 1;
      continue;
    }
    // TASK-417 N3：两支均为字面量 / 各支已转义的条件式由机器可证，折进通过判定（此前登记为 LIT / WRAPPED 例外）
    if (isLiteralConditional(expr) || isWrappedConditional(expr)) {
      conditional += 1;
      if (!isLiteralConditional(expr) && !isWrappedConditional(expr, false)) numberFormatOnly.push(`${relFile}|${expr.replace(/\s+/g, ' ')}`);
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
      // 换行后看下一行首个有效字符：属续接记号起首即表达式跨行继续
      const token = continuationToken(source, afterLineBreaks(source, tailPos));
      if (token !== null) {
        violations.push(`${at(s.line)} innerHTML 赋值右侧换行后继续拼接（下一行以 "${token}" 起首）`);
      }
    } else if (!(tail === '' || ';,)'.includes(tail))) {
      violations.push(`${at(s.line)} innerHTML 赋值右侧在整体之后继续拼接（"${tail}"）`);
    }
  }
  return { violations, inScope, escaped, conditional, numberFormatOnly, sinks: found.sinks.length, templates: found.templateText.length };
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
    ['容器内的无标记模板上溯到外层 HTML 模板', 'const a = `<td>${`调用 ${no}`}</td>`;', 2],
    ['条件式的模板分支内裸变量仍红（外层条件式本身折进通过判定）', 'const a = `<td>${c ? `调用 ${no}` : "—"}</td>`;', 1],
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
    // 续接字符集补全（TASK-417 N5）：^ < > 与 in / instanceof 起首的跨行续接此前不判红
    ['换行续接异或（下一行以 ^ 起首）', 'o.innerHTML = renderContent(route, query)\n  ^ hostile;', 1],
    ['换行续接小于（下一行以 < 起首）', 'o.innerHTML = renderContent(route, query)\n  < hostile;', 1],
    ['换行续接大于（下一行以 > 起首）', 'o.innerHTML = renderContent(route, query)\n  > hostile;', 1],
    ['换行续接 in（下一行以 in 起首）', 'o.innerHTML = renderContent(route, query)\n  in hostile;', 1],
    ['换行续接 instanceof（下一行以 instanceof 起首）', 'o.innerHTML = renderContent(route, query)\n  instanceof hostile;', 1],
    ['换行续接 in（中间隔注释行仍续接）', 'o.innerHTML = `<p>${esc(x)}</p>`\n  // 说明\n  in hostile;', 1],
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
    // in / instanceof 按整词匹配：以之为前缀的标识符不是续接（TASK-417 N5）
    ['下一行以 instanceof 起首的标识符（非关键字）不计续接', 'view.innerHTML = renderContent(route, query)\n  instanceofLabel.mount();'],
    ['下一行以 in 起首的标识符（非关键字）不计续接', 'view.innerHTML = renderContent(route, query)\n  innerWidth = 1;'],
  ])('绿 · %s', (_name, source) => {
    expect(violationsOf(source)).toEqual([]);
  });

  // 条件式折进通过判定（TASK-417 N3）：LIT / WRAPPED 两类由机器可证，不再是「例外」
  it('两支均为字符串字面量的条件式：折进通过判定（原 LIT 例外）', () => {
    expect(violationsOf('const a = `<span class="x${on ? " y" : ""}">${esc(t)}</span>`;')).toEqual([]);
    expect(violationsOf('const a = `<td>${excluded.has(t) ? "" : " checked"}</td>`;')).toEqual([]);
    expect(violationsOf('const a = `<td>${c ? "a" : d ? "b" : "c"}</td>`;')).toEqual([]); // 嵌套条件式各支仍须为字面量
  });

  it('各支为 esc() / 视图函数 / 数值格式化调用或模板字面量的条件式：折进通过判定（原 WRAPPED 例外）', () => {
    expect(violationsOf('const a = `<td>${r.decidedAt ? esc(formatTimestamp(r.decidedAt)) : "—"}</td>`;')).toEqual([]);
    expect(violationsOf('const a = `<td>${stale ? staleMarkHtml() : ""}</td>`;')).toEqual([]);
    expect(violationsOf('const a = `<td>${c ? formatThousands(n) : ""}</td>`;')).toEqual([]);
    expect(violationsOf('const a = `<td>${e.callKind ? `调用 ${esc(e.callNo ?? "—")}` : "—"}</td>`;')).toEqual([]); // 模板分支内的叶子插值仍逐个受检
  });

  it('条件式折进通过判定不以「看似安全」放行：存在裸变量 / 非转义调用分支照常计违规', () => {
    expect(violationsOf('const a = `<td>${c ? esc(x) : y}</td>`;')).toHaveLength(1);
    expect(violationsOf('const a = `<td>${c ? "a" : danger(x)}</td>`;')).toHaveLength(1);
    expect(violationsOf('const a = `<td>${c ? `<b>${x}</b>` : ""}</td>`;')).toHaveLength(1); // 模板分支内的裸变量
    expect(violationsOf('const a = `<td>${c ? esc(x) + y : ""}</td>`;')).toHaveLength(1); // 分支不是「恰为一次 esc() 调用」
    expect(violationsOf('const a = `<td>${c ? `<b>${esc(x)}</b>` + y : ""}</td>`;')).toHaveLength(1); // 分支不是「恰为一个模板整体」
    expect(violationsOf('const a = `<td>${c ? `<b>${esc(x)}</b>` : "" + y}</td>`;')).toHaveLength(1); // 同上，在另一支
    expect(violationsOf('const a = `<td>${c ? esc(x) : y ? esc(z) : w}</td>`;')).toHaveLength(1); // 嵌套条件式的叶子分支
  });

  // 主路径与条件式路径口径对称（TASK-417 返修 P2-①）：视图函数分支须「恰为一次调用」，此前主路径只看被调名
  it('主路径的视图函数插值须恰为一次调用：调用后再拼接 / 取成员不算已转义', () => {
    expect(violationsOf('const a = `<td>${staleMarkHtml() + x}</td>`;')).toHaveLength(1); // 调用后拼接
    expect(violationsOf('const a = `<td>${cardHtml(a).length}</td>`;')).toHaveLength(1); // 调用后取成员
    expect(violationsOf('const a = `<td>${staleMarkHtml()}</td>`;')).toHaveLength(0); // 对照：恰为一次调用照常通过
    expect(violationsOf('const a = `<td>${c ? staleMarkHtml() + x : ""}</td>`;')).toHaveLength(1); // 对照：同一形态在条件式路径已判红
  });

  it('非条件式的裸表达式不因「含字面量」放行', () => {
    expect(violationsOf('const a = `<td>${"a" + x}</td>`;')).toHaveLength(1);
    expect(violationsOf('const a = `<td>${x ? "a" : "b"}</td>`;')).toHaveLength(0); // 对照：纯字面量条件式放行
  });

  it('仅因数值格式化调用分支而通过的条件式被单独点名——formatThousands 对非数值原样透传，不算「已转义」', () => {
    const numberOnlyOf = (source: string): string[] => audit('synthetic.ts', source).numberFormatOnly;
    expect(numberOnlyOf('const a = `<dd>${c ? formatThousands(n) : "—"}</dd>`;')).toEqual(['synthetic.ts|c ? formatThousands(n) : "—"']);
    expect(numberOnlyOf('const a = `<dd>${c ? esc(formatThousands(n)) : "—"}</dd>`;')).toEqual([]); // 经 esc() 的是真转义
    expect(numberOnlyOf('const a = `<dd>${c ? someHtml(n) : "—"}</dd>`;')).toEqual([]);
    expect(numberOnlyOf('const a = `<dd>${c ? "a" : "b"}</dd>`;')).toEqual([]);
    expect(violationsOf('const a = `<dd>${c ? formatThousands(n) + "" : "—"}</dd>`;')).toHaveLength(1); // 仍须恰为一次调用
  });
});

// ---------- 例外表 ----------
// 例外 = HTML 模板内未经 esc() / 编码函数 / 视图函数调用的插值，逐条登记（文件 + 归一表达式 + 出现次数 + 理由），
// 与扫描结果精确对账：新增未登记插值即红；已登记而不再出现（陈旧条目）即红；出现次数变化即红。
// 本表不是「已转义」的替代。TASK-417 起本表只收词法层无法证明安全的形态，由评审核对来源：
//   CONST / KEY 两类依据定义处的字面量来源，完全由评审核对；
//   CONTAINER / LOCAL / PARAM 三类由 claimHolds() 先做结构核验（形态不符即红），来源仍由评审核对。
//   LOCAL 的机器核验只证「绑定声明的初始化式含模板 / esc( / Html( / 引号字面量」四类记号之一——
//   `const code = `${raw}``（非 HTML 模板的裸插值）与 `const code = '<b>' + raw` 同样满足，证明力止于形态，不等于已转义。
// 数值（原 NUM）一律在 sink 本体经 esc()，不再登记；两支为字面量 / 已转义的条件式（原 LIT / WRAPPED）
// 由机器可证，已折进通过判定（见 isLiteralConditional / isWrappedConditional），不再是例外。
// 表达式以 `~` 起首 = 前缀匹配（长表达式只锚定开头），否则精确匹配。

const REASON = {
  /** 模块级字符串常量 / 调用方字面量实参 */
  CONST: '模块级字符串常量或调用方字面量实参（字面量文本）',
  /** 封闭字面量集合的键 */
  KEY: '封闭字面量集合的键（模块内常量数组元素，或类型为字面量联合的参数）',
  /** 同文件内以受检片段初始化的局部变量 */
  LOCAL: '局部片段变量（同文件内 const / let 初始化，初始化式须含模板 / esc( / Html( / 引号字面量，且无同名形参；初始化式内部是否另有裸插值 / 拼接词法层不可判，来源由评审核对）',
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
  // ---- agentsView.ts（数值插值 16 处已随 TASK-417 在 sink 本体经 esc()）----
  ...one('agentsView.ts', 'CONST', 'zone'), // zoneErrorHtml 的分区名，调用方一律传字面量
  ...one('agentsView.ts', 'CONTAINER', '~c.mission.map(', '~c.nonGoals.map(', '~c.tools.map(', "~declaredTools.length > 0 ? declaredTools.map(", '~i.activeEntries.map(', '~t.bars.map('),
  ...one('agentsView.ts', 'LOCAL', 'mission', 'nonGoals', 'tools', 'emptyHint', 'entries', 'behaviorNote', 'summary', 'chart', 'timeoutBadge', 'healthBar'),
  many('agentsView.ts', 'LOCAL', 2, 'switcher'),
  // ---- approvalsView.ts ----
  ...one('approvalsView.ts', 'KEY', 'k'), // DECISION_KEYS 模块常量数组的元素
  ...one('approvalsView.ts', 'CONTAINER', '~DECISION_KEYS.map('),
  ...one('approvalsView.ts', 'LOCAL', 'cls.trim()', 'taskBadge', 'countdown'),
  // ---- components.ts：组件入参与内部片段（属性串容器 `extra ? ` ${extra}` : ''` 为机器可证条件式，已折进通过判定）----
  ...one('components.ts', 'KEY', 'kind', 'type'), // 字面量联合类型参数（按钮 / 提示种类）
  ...one('components.ts', 'PARAM', 'extra', 'opts.actionAttrs', 'opts.body', 'opts.rowsHtml', 'opts.bodyHtml'),
  many('components.ts', 'PARAM', 2, 'opts.actionsHtml'),
  ...one('components.ts', 'LOCAL', 'hint', 'action', 'code', 'retry', 'items', 'head', 'beastRow'),
  many('components.ts', 'LOCAL', 2, 'actions'),
  // ---- observeCapabilitiesView.ts ----
  ...one('observeCapabilitiesView.ts', 'KEY', 'k', 's'), // KIND_OPTIONS / STATUS_OPTIONS 模块常量数组的元素
  ...one('observeCapabilitiesView.ts', 'LOCAL', 'agentOpts', 'kindOpts', 'statusOpts', 'evidence', 'decided'),
  // ---- observeEvidenceView.ts ----
  ...one('observeEvidenceView.ts', 'LOCAL', 'notice', 'copiedNote', 'payloadBlock'),
  // ---- observeEvolutionView.ts ----
  ...one('observeEvolutionView.ts', 'CONTAINER', '~m.evidenceRefs.map('),
  // ---- observeOverviewView.ts ----
  ...one('observeOverviewView.ts', 'CONST', 'q.hash'), // QUICK_ENTRIES 模块常量数组的元素
  ...one('observeOverviewView.ts', 'LOCAL', 'rate', 'note', 'total', 'oldest', 'rows', 'items'),
  many('observeOverviewView.ts', 'LOCAL', 2, 'cards'),
  // ---- pages.ts ----
  ...one('pages.ts', 'CONST', 't.hash'), // OBSERVE_TABS 模块常量数组的元素
  ...one('pages.ts', 'LOCAL', 'tabs'),
  // ---- taskDetailView.ts（事件流 callNo / attemptNo 不在此表——已随 TASK-402 闭合；数值插值 4 处已随 TASK-417 在 sink 本体经 esc()）----
  ...one('taskDetailView.ts', 'LOCAL', 'ended', 'end', 'checks', 'childRows', 'parent', 'childTable', 'resume', 'crash'),
  many('taskDetailView.ts', 'LOCAL', 2, 'cancel'),
  many('taskDetailView.ts', 'LOCAL', 2, 'rows'),
  // ---- tasksView.ts ----
  ...one('tasksView.ts', 'KEY', 'feedback.kind', 'status', 's', 'o.key'), // SEVEN_STATUSES / SERVER_STATUSES / RANGE_OPTIONS 常量数组元素；feedback.kind 为字面量联合
  ...one('tasksView.ts', 'LOCAL', 'resume', 'tip', 'cards', 'totalCard', 'statusOptions', 'agentOpts', 'rangeOpts', 'detail'),
  // ---- chatView.ts（8C-2 互谈，TASK-475）----
  ...one('chatView.ts', 'LOCAL', 'body', 'reply', 'failure', 'process', 'note', 'checkboxes', 'countHint', 'id', 'pause', 'resume', 'stop'), // 片段变量：初始化式为 replyHtml / failureHtml / esc( / 受检模板；id = esc(discussionId)
  ...one('chatView.ts', 'PARAM', 'action'), // discussionControlsHtml 内 button(action, label, disabled) 的入参；调用方一律传字面量
];

// ---------- LOCAL 核验的词法工具（TASK-417 N2）----------

/**
 * 词法级「抹白」：注释 / 字符串内容 / 正则 / 模板静态文本置为空格（换行保留），引号与反引号保留，
 * 模板插值 `${` … `}` 原样保留——抹白后的文本上，括号配对 / 语句边界 / 形参位置可直接按字符判读。
 */
function blanked(source: string): string {
  const out = source.split('');
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < out.length; k += 1) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  };
  type Frame = { kind: 'tpl' } | { kind: 'expr'; depth: number };
  const stack: Frame[] = [];
  let prev = '';
  let word = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const frame = stack[stack.length - 1];
    const c = source[i];
    const next = i + 1 < n ? source[i + 1] : '';
    if (frame !== undefined && frame.kind === 'tpl') {
      if (c === '\\') {
        blank(i, i + 2);
        i += 2;
        continue;
      }
      if (c === '`') {
        stack.pop();
        prev = ')';
        word = '';
        i += 1;
        continue;
      }
      if (c === '$' && next === '{') {
        stack.push({ kind: 'expr', depth: 0 });
        prev = '(';
        word = '';
        i += 2;
        continue;
      }
      if (c !== '\n' && c !== '\r') out[i] = ' ';
      i += 1;
      continue;
    }
    if (c === '/' && next === '/') {
      const end = skipLineComment(source, i);
      blank(i, end);
      i = end;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = skipBlockComment(source, i);
      blank(i, end);
      i = end;
      continue;
    }
    if (c === "'" || c === '"') {
      const end = skipQuoted(source, i);
      blank(i + 1, end - 1);
      prev = ')';
      word = '';
      i = end;
      continue;
    }
    if (c === '`') {
      stack.push({ kind: 'tpl' });
      prev = '';
      word = '';
      i += 1;
      continue;
    }
    if (c === '/' && regexAllowed(prev, word)) {
      const end = skipRegex(source, i);
      blank(i, end);
      prev = ')';
      word = '';
      i = end;
      continue;
    }
    if (frame !== undefined) {
      if (c === '{') frame.depth += 1;
      else if (c === '}') {
        if (frame.depth === 0) {
          stack.pop();
          prev = ')';
          word = '';
          i += 1;
          continue;
        }
        frame.depth -= 1;
      }
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(source[j])) j += 1;
      word = source.slice(i, j);
      prev = 'w';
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
    if (!/\s/.test(c)) {
      prev = c;
      if (!/[+|&?]/.test(c)) word = '';
    }
    i += 1;
  }
  return out.join('');
}

/** 行号查表（自 lineStartsOf 的换行起点二分） */
function lineNumberAt(starts: number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** 同文件内全部 `const / let NAME = <初始化式>`（可带类型标注）：声明行 + 初始化式（取到深度 0 的 `;` / `,`——多声明符各自独立；无则到文件末尾） */
function initializersOf(source: string, name: string): Array<{ line: number; init: string }> {
  const text = blanked(source);
  const lineStarts = lineStartsOf(text);
  const out: Array<{ line: number; init: string }> = [];
  for (const m of text.matchAll(new RegExp(`\\b(?:const|let)\\s+${name}\\b\\s*(?::[^=;]*)?=`, 'g'))) {
    const from = m.index + m[0].length;
    let i = from;
    let depth = 0;
    let end = text.length;
    while (i < text.length) {
      const c = text[i];
      if (c === '(' || c === '[' || c === '{') depth += 1;
      else if (c === ')' || c === ']' || c === '}') {
        if (depth === 0) {
          end = i;
          break;
        }
        depth -= 1;
      } else if ((c === ';' || c === ',') && depth === 0) {
        end = i;
        break;
      }
      i += 1;
    }
    out.push({ line: lineNumberAt(lineStarts, m.index), init: text.slice(from, end).trim() });
  }
  return out;
}

/** 不构成形参列表的括号头部（控制流条件） */
const CONTROL_HEADS = new Set(['if', 'for', 'while', 'switch', 'with']);

/** 形参列表文本 → 形参名（深度 0 逗号切分；解构形参按其中出现的全部标识符计入——只多不少） */
function collectParameterNames(list: string, names: Set<string>): void {
  const segments: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i += 1) {
    const c = list[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (c === ',' && depth === 0) {
      segments.push(list.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(list.slice(start));
  for (const raw of segments) {
    const seg = raw.trim();
    if (seg === '') continue;
    if (seg.startsWith('{') || seg.startsWith('[')) {
      for (const m of seg.matchAll(/[A-Za-z_$][\w$]*/g)) names.add(m[0]);
      continue;
    }
    const m = /^(?:\.\.\.)?(?:readonly\s+)?([A-Za-z_$][\w$]*)/.exec(seg);
    if (m !== null) names.add(m[1]);
  }
}

/** 括号 `(` 之前的一个标识符（跳过泛型实参列表 `<…>`）；无则空串。`function` 关键字本身作头部（无名函数的形参列表同样计入） */
function headWordBefore(text: string, open: number): string {
  let k = open - 1;
  while (k >= 0 && /\s/.test(text[k])) k -= 1;
  if (k < 0) return '';
  if (text[k] === '>') {
    // 泛型列表：向前找配对的 `<`
    let depth = 0;
    for (; k >= 0; k -= 1) {
      if (text[k] === '>') depth += 1;
      else if (text[k] === '<') {
        depth -= 1;
        if (depth === 0) {
          k -= 1;
          break;
        }
      }
    }
    while (k >= 0 && /\s/.test(text[k])) k -= 1;
  }
  let end = k + 1;
  while (k >= 0 && /[A-Za-z0-9_$]/.test(text[k])) k -= 1;
  return text.slice(k + 1, end);
}

/**
 * `)` 后的 `:` 是否为返回类型标注：其后深度 0 处先遇到 `{`（函数体）或 `=>`（带标注的箭头）才是；
 * 三元式 `c ? f(a) : x` 的 `:` 之后先遇到其它记号——不是形参列表。
 */
function returnTypeAnnotated(text: string, colon: number): boolean {
  let depth = 0;
  for (let i = colon + 1; i < text.length; i += 1) {
    const c = text[i];
    if (c === '{') {
      if (depth === 0) return true;
      depth += 1;
    } else if (c === '(' || c === '[') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return false;
      depth -= 1;
    } else if (depth === 0 && (c === ';' || c === ',' || c === '?')) return false;
    else if (c === '=' && text[i + 1] === '>') return true;
  }
  return false;
}

/**
 * 全文件形参名（函数 / 方法 / 箭头 / catch；含模板插值内的箭头）。
 * 形参列表的判据：配对括号后接 `=>`（箭头），或括号前为非控制流标识符且其后接 `{` / 返回类型标注（函数 / 方法体）。
 * 对象字面量键（`code:`）与调用实参（`f(code)`）不满足判据——不误判为形参。
 * 已知局限：for-of / for 头部的 const / let 绑定不是形参，不在本核验内。
 */
function parameterNames(source: string): Set<string> {
  const text = blanked(source);
  const names = new Set<string>();
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j])) j += 1;
      i = j; // 标识符整体跨过（括号头部由 headWordBefore 回溯判读）
      continue;
    }
    if (c === '(') {
      const head = headWordBefore(text, i);
      let close = -1;
      try {
        close = afterPair(text, i, ')');
      } catch {
        close = -1; // 括号不闭合：扫描器本体已另行抛错，此处跳过
      }
      if (close !== -1) {
        const after = nextSignificantPos(text, close);
        const arrow = text.slice(after, after + 2) === '=>';
        const body = after !== -1 && (text[after] === '{' || (text[after] === ':' && returnTypeAnnotated(text, after)));
        if (arrow || (head !== '' && !CONTROL_HEADS.has(head) && body)) {
          collectParameterNames(text.slice(i + 1, close - 1), names);
        }
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  for (const m of text.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=>/g)) names.add(m[1]); // 单参无括号箭头
  return names;
}

/** 理由的结构核验：返回不符的说明（空串 = 成立）。`lines` = 该例外对应的插值所在行（LOCAL 按其绑定声明核验） */
function claimHolds(reason: Reason, expr: string, source: string, lines: ReadonlyArray<number> = []): string {
  switch (reason) {
    case 'CONTAINER':
      return /\.join\(/.test(expr) && expr.includes('`') ? '' : 'CONTAINER 例外不是 map(...).join(...) 拼装容器';
    case 'LOCAL': {
      // TASK-417 N2：不只核「存在同名声明」——插值所绑定的声明，其初始化式须含模板 / esc( / Html( / 引号字面量，
      // 且同文件内不得存在同名形参（遮蔽时该插值取到的可能是形参而非受检初始化；对象字面量键 code: 不是形参，不误判）。
      // 绑定近似：词法层无作用域，取插值行之前最近的一处同名声明（同文件内别处的同名局部——如 taskDetailView.ts
      // evidenceRowsOf 的 `const rows: EvidenceRefRow[] = []`——不是该插值的来源）；未给行号时核全部声明（从严）。
      const name = expr.split('.')[0] ?? '';
      const notLocal = 'LOCAL 例外不是同文件内 const / let 初始化的局部变量';
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) return notLocal;
      const decls = initializersOf(source, name);
      if (decls.length === 0) return notLocal;
      const bound = lines.length === 0
        ? decls
        : lines.map((line) => decls.filter((d) => d.line <= line).at(-1)).filter((d): d is { line: number; init: string } => d !== undefined);
      if (bound.length === 0) return notLocal;
      const bare = bound.filter((d) => !/[`'"]|esc\(|Html\(/.test(d.init)).length;
      if (bare > 0) return `LOCAL 例外「${name}」有 ${bare} 处声明的初始化式不含模板 / esc( / Html( / 引号字面量`;
      if (parameterNames(source).has(name)) return `LOCAL 例外「${name}」在同文件内存在同名形参（遮蔽：该插值可能取到的是形参而非受检初始化）`;
      return '';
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

// ---------- LOCAL 理由核验自测（TASK-417 N2，合成源码）----------

describe('TASK-417 N2 扫描器自测：词法抹白（LOCAL 核验的前提）', () => {
  it.each([
    ['字符串内容抹白、引号保留', "const a = 'x ${y}';", "const a = '      ';"],
    ['行注释 / 块注释抹白、换行保留', 'const a = 1; // `${b}`\n/* ` */', `const a = 1; ${' '.repeat(9)}\n${' '.repeat(7)}`],
    ['模板静态文本抹白、插值表达式保留', 'const a = `<p>${esc(x)}</p>`;', 'const a = `   ${esc(x)}    `;'],
    ['正则字面量整体抹白', 'const r = /`/; const a = `${x}`;', 'const r =    ; const a = `${x}`;'],
    ['嵌套模板：各层静态文本抹白、各层插值保留', 'const a = `<p>${c ? `<b>${esc(y)}</b>` : ""}</p>`;', 'const a = `   ${c ? `   ${esc(y)}    ` : ""}    `;'],
  ])('%s', (_name, source, expected) => {
    expect(blanked(source)).toBe(expected);
  });
});

describe('TASK-417 N2 LOCAL 理由核验（合成源码）：声明处初始化式 + 同名形参遮蔽', () => {
  const holds = (expr: string, source: string): string => claimHolds('LOCAL', expr, source);
  const SINK = 'o.innerHTML = `<p>${code}</p>`;';

  it.each([
    ['code', '初始化式为受检模板（含反引号与 esc()）', `const code = x ? \`<span>\${esc(y)}</span>\` : '';\n${SINK}`],
    ['head', '初始化式为视图函数调用（Html(）', `const head = cardHtml({ title: t });\no.innerHTML = \`<tr>\${head}</tr>\`;`],
    ['crash', '初始化式跨行（三元式分支在后续行）', `const crash = stale || isRunningStale(task, now)\n  ? \`<button type="button">\${esc(label)}</button>\`\n  : '';\n${SINK.replace('code', 'crash')}`],
    ['code', '对象字面量键 code: 不是形参（observeEvolutionDetailPage.ts 形态）', `renderError({ ok: false, code: 'unknown' });\nconst code = failure.kind === 'http' ? \`<span>\${esc(failure.code)}</span>\` : '';\n${SINK}`],
    ['code', '作为调用实参出现不是形参', `const code = \`<b>\${esc(x)}</b>\`;\nrender(code, 1);\n${SINK}`],
    ['code', '作为成员访问出现（o.code / failure.code）不是形参', `const code = \`<b>\${esc(x)}</b>\`;\nconst z = o.code;\n${SINK}`],
    ['code', '初始化式为引号字面量（字符串片段）', `const code = '<b>x</b>';\n${SINK}`],
    ['code', '初始化式含类型标注（TS）', `const code: string = x ? \`<b>\${esc(y)}</b>\` : '';\n${SINK}`],
    ['code', '泛型函数的形参名不与局部变量同名时不受牵连', `function f<T>(item: T): string { return String(item); }\nconst code = \`<b>\${esc(x)}</b>\`;\n${SINK}`],
  ])('成立 · %s（%s）', (name, _name, source) => {
    expect(holds(name, source)).toBe('');
  });

  it.each([
    ['初始化式不含模板 / esc( / Html( / 引号字面量（纯布尔 / 算术）', 'crash', `const crash = stale || isRunningStale(task, now);\no.innerHTML = \`<p>\${crash ? "a" : "b"}</p>\`;`],
    ['同名函数形参（function 声明）', 'code', `function render(code: string) { ${SINK} }\nconst code = \`<b>\${esc(x)}</b>\`;`],
    ['同名方法形参', 'code', `const v = { render(code: string) { ${SINK} } };\nconst code = \`<b>\${esc(x)}</b>\`;`],
    ['同名泛型函数形参（形参括号前为泛型实参列表 >）', 'code', `function render<T>(code: T): string { ${SINK} }\nconst code = \`<b>\${esc(x)}</b>\`;`],
    ['同名箭头函数形参（括号形态）', 'code', `const rows = items.map((code) => \`<td>\${code}</td>\`).join('');\nconst code = \`<b>\${esc(x)}</b>\`;`],
    ['同名箭头函数形参（单参无括号形态）', 'code', `const rows = items.map(code => \`<td>\${code}</td>\`).join('');\nconst code = \`<b>\${esc(x)}</b>\`;`],
    ['同名解构形参', 'code', `const f = ({ code }) => \`<td>\${code}</td>\`;\nconst code = \`<b>\${esc(x)}</b>\`;`],
    ['同名 catch 形参', 'code', `try { f(); } catch (code) { ${SINK} }\nconst code = \`<b>\${esc(x)}</b>\`;`],
    ['同名形参出现在模板插值内的箭头函数里', 'code', `const rows = \`<tr>\${items.map((code) => \`<td>\${code}</td>\`).join('')}</tr>\`;\nconst code = \`<b>\${esc(x)}</b>\`;`],
    ['无 const / let 声明', 'code', `${SINK}`],
    ['多声明之一初始化式裸（另一处合规亦不放行）', 'code', `const code = \`<b>\${esc(x)}</b>\`;\nfunction g() { const code = f(); ${SINK} }`],
    ['多声明符语句：首个声明符裸、同语句后一声明符含引号字面量（初始化式到深度 0 逗号为止）', 'code', `const code = hostileValue, other = '<b>';\n${SINK}`],
    ['多声明符语句：含引号字面量的声明符在前、裸的在后', 'code', `const other = '<b>', code = hostileValue;\n${SINK}`],
  ])('不成立 · %s', (_name, name, source) => {
    expect(holds(name, source)).not.toBe('');
  });

  it('不成立的说明指明原因', () => {
    expect(claimHolds('LOCAL', 'crash', "const crash = a || b; o.innerHTML = `<p>${crash}</p>`;")).toBe('LOCAL 例外「crash」有 1 处声明的初始化式不含模板 / esc( / Html( / 引号字面量');
    expect(claimHolds('LOCAL', 'code', "function f(code: string) { g(code); }\nconst code = '<b>';\no.innerHTML = `<p>${code}</p>`;")).toBe('LOCAL 例外「code」在同文件内存在同名形参（遮蔽：该插值可能取到的是形参而非受检初始化）');
    expect(claimHolds('LOCAL', 'code', 'o.innerHTML = `<p>${code}</p>`;')).toBe('LOCAL 例外不是同文件内 const / let 初始化的局部变量');
    expect(claimHolds('LOCAL', 'a-b', 'const a = 1; o.innerHTML = `<p>${a-b}</p>`;')).toBe('LOCAL 例外不是同文件内 const / let 初始化的局部变量');
  });

  it('绑定近似：取插值行之前最近的同名声明——同文件内别处的同名局部不是来源（taskDetailView.ts rows 形态）', () => {
    const src = [
      'function a() {',
      "  const rows: R[] = [];",
      '  return rows;',
      '}',
      'function b() {',
      "  const rows = items.map((i) => `<tr>${esc(i)}</tr>`).join('');",
      '  o.innerHTML = `<table>${rows}</table>`;',
      '}',
    ].join('\n');
    expect(claimHolds('LOCAL', 'rows', src, [7])).toBe(''); // 第 7 行绑定第 6 行的受检模板
    expect(claimHolds('LOCAL', 'rows', src, [3])).toBe('LOCAL 例外「rows」有 1 处声明的初始化式不含模板 / esc( / Html( / 引号字面量'); // 第 3 行绑定第 2 行的空数组
    expect(claimHolds('LOCAL', 'rows', src)).toBe('LOCAL 例外「rows」有 1 处声明的初始化式不含模板 / esc( / Html( / 引号字面量'); // 未给行号：核全部声明（从严）
    expect(claimHolds('LOCAL', 'rows', src, [1])).toBe('LOCAL 例外不是同文件内 const / let 初始化的局部变量'); // 插值之前无声明
    // 同名形参的核验与绑定近似无关：任一处同名形参即红
    expect(claimHolds('LOCAL', 'rows', `${src}\nfunction c(rows: string) { g(rows); }`, [7])).toBe('LOCAL 例外「rows」在同文件内存在同名形参（遮蔽：该插值可能取到的是形参而非受检初始化）');
  });

  it('形参判据：控制流条件 / 三元式冒号 / 调用实参 / 返回类型标注的区分', () => {
    expect([...parameterNames('if (code) {} else {}\nfor (let i = 0; i < code; i += 1) {}\nwhile (code) {}\nswitch (code) {}')]).toEqual([]);
    expect([...parameterNames('const end = c ? esc(formatTimestamp(task.end)) : "进行中";\nconst z = f(code, 1);\nconst k = { code: 1, render(code2) { return code2; } };')]).toEqual(['code2']);
    expect([...parameterNames('function render<T>(code: T): { ok: boolean } { return { ok: true }; }')]).toEqual(['code']);
    expect([...parameterNames('const f = async (code: string): Promise<string> => code;')]).toEqual(['code']);
    // 已知局限：for-of / for 头部的 const 绑定不是形参，不在本核验内
    expect([...parameterNames('for (const code of xs) { g(code); }')]).toEqual([]);
  });
});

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
    // 理由的结构核验按实测完整表达式进行（`~` 前缀条目不以截断文本核验）；LOCAL 另按插值行绑定声明
    ...EXEMPTIONS.flatMap((entry) =>
      [...unescaped.values()]
        .filter((u) => matches(entry, u))
        .map((u) => claimHolds(entry[3], u.expr, sources.find((s) => s.rel === entry[0])?.text ?? '', u.lines))
        .filter((problem) => problem !== '')
        .map((problem) => `${entry[0]} 例外「${entry[1]}」理由不成立：${problem}`)),
  ];

  it('扫描面非空转：全部 ui 源文件入扫，innerHTML 赋值点与受检插值规模不塌缩', () => {
    // TASK-417 实测：受检插值 398 = 经 esc() / 编码 / 视图函数 259 + 机器可证条件式 41 + 例外表 98；例外表 91 条 / 19 文件
    expect(files.length).toBeGreaterThan(30);
    expect(audits.reduce((sum, a) => sum + a.sinks, 0)).toBeGreaterThan(25);
    expect(audits.reduce((sum, a) => sum + a.inScope, 0)).toBeGreaterThan(350);
    expect(audits.reduce((sum, a) => sum + a.escaped, 0)).toBeGreaterThan(230);
    expect(audits.reduce((sum, a) => sum + a.conditional, 0)).toBeGreaterThan(35);
    expect(unescaped.size).toBeGreaterThan(80);
    expect(EXEMPTIONS.reduce((sum, entry) => sum + entry[2], 0)).toBeGreaterThan(90);
    expect(audits.find((a) => a.rel === 'taskDetailPage.ts')?.sinks).toBe(5);
  });

  it('既有 sink 不得登记为例外：事件流 callNo / attemptNo 的叶子插值均在视图本体经 esc()', () => {
    // 抹去 esc(...) 调用后仍出现这两列 = 存在未经转义的直出
    const bare = (expr: string): boolean => /e\.(?:callNo|attemptNo)\b/.test(withoutEscCalls(expr));
    const offenders = [...unescaped.values()].filter((u) => u.file === 'taskDetailView.ts' && bare(u.expr));
    expect(offenders.map((u) => `\${${u.expr}}`)).toEqual([]);
    const registered = EXEMPTIONS.filter((entry) => entry[0] === 'taskDetailView.ts' && !entry[1].startsWith('~') && bare(entry[1]));
    expect(registered.map((entry) => entry[1])).toEqual([]);
  });

  it('折进通过判定里仅因数值格式化调用（formatThousands）而通过的条件式：清单为空，不得新增（返修 P2-②：最后一处已在 sink 本体加 esc()）', () => {
    expect(audits.flatMap((a) => a.numberFormatOnly)).toEqual([]);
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
