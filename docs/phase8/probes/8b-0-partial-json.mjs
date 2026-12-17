#!/usr/bin/env node
// 第八阶段 8B-0（TASK-441）探针 ②：emit_output 的 reply 字段「部分 JSON 增量抽取」可行性与边界。
//
// 性质：合成输入（synthetic）——本脚本不访问任何端点，输入是按 Anthropic 流式协议形态
// （tool_use 块的 input_json_delta.partial_json 片段）手工切分的 JSON 文本。它只回答
// 「执行循环层做部分 JSON 解析是否可行、边界在哪、单位成本多少」，不构成端点支持流式的证据。
//
// 被测对象：本文件内的参考实现 createReplyExtractor（增量单遍扫描器）。src/ 未改动——
// 现有执行循环在完整响应后才解析（executor.ts:236-246 accept / anthropic.ts:92-95）。
//
// 用法：node docs/phase8/probes/8b-0-partial-json.mjs [--json]
// 退出码：0 = 全部断言通过；1 = 存在失败断言。

import { performance } from 'node:perf_hooks';

const TARGET = 'reply';

/** 增量抽取器：喂入 emit_output 入参 JSON 的文本片段，随时可取「目前已可确定的 reply 字符串前缀」。 */
export function createReplyExtractor() {
  let out = '';
  let tail = ''; // 尚未解码完整的转义尾部（如 '\' 或 '\u00'）——补齐前不输出，避免露出半截转义
  let depth = 0;
  let inString = false;
  let escaped = false;
  let expectKey = false; // depth===1 的对象里，下一条字符串是键（true）还是值（false）
  let keyRaw = ''; // 正在读取的 depth===1 键的原文
  let lastKey = null; // 刚闭合的 depth===1 键
  let afterKey = false; // 键已闭合，等待 ':'
  let phase = 'start'; // start | scanning | capturing | done | invalid
  let duplicate = false;
  let nonString = false; // reply 键存在但值不是字符串

  const invalid = () => { phase = 'invalid'; };

  function captureChar(ch) {
    if (escaped) {
      if (ch === 'u') { escaped = false; tail += '\\u'; return; }
      const map = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
      if (!(ch in map)) { invalid(); return; }
      out += map[ch];
      escaped = false;
      return;
    }
    if (tail.startsWith('\\u')) {
      tail += ch;
      if (tail.length < 6) return;
      out += String.fromCharCode(Number.parseInt(tail.slice(2), 16));
      tail = '';
      return;
    }
    if (ch === '\\') { escaped = true; return; }
    if (ch === '"') { phase = 'scanning'; completed = true; return; } // reply 闭合：回到扫描态，继续探测重复键
    out += ch;
  }

  function push(chunk) {
    if (phase === 'done' || phase === 'invalid') return;
    for (const ch of chunk) {
      if (phase === 'capturing') { captureChar(ch); continue; }      if (phase === 'start') {
        if (/\s/.test(ch)) continue;
        if (ch === '{') { depth = 1; expectKey = true; phase = 'scanning'; continue; }
        invalid(); return;
      }
      if (inString) {
        if (escaped) { escaped = false; if (expectKey && depth === 1) keyRaw += '\\' + ch; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === '"') {
          inString = false;
          if (depth === 1 && expectKey) { lastKey = keyRaw; keyRaw = ''; afterKey = true; }
          continue;
        }
        if (depth === 1 && expectKey) keyRaw += ch;
        continue;
      }
      if (afterKey && ch === ':') {
        afterKey = false;
        // 冒号后首个非空白字符若是引号 → 进入捕获；否则 reply 不是字符串
        if (lastKey === TARGET) pendingReply = true;
        continue;
      }
      if (pendingReply && !/\s/.test(ch)) {
        pendingReply = false;
        // 首个 reply → 进入捕获；再次出现 → 只标记 duplicate（已展示文本不回退、不改写），该值按普通字符串吞掉
        if (ch === '"') {
          if (sawReply) { duplicate = true; inString = true; expectKey = false; continue; }
          sawReply = true; phase = 'capturing'; continue;
        }
        nonString = true;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{' || ch === '[') { depth += 1; if (depth === 2) { expectKey = false; } continue; }
      if (ch === '}' || ch === ']') { depth -= 1; if (depth === 0) { phase = 'done'; return; } continue; }
      if (ch === ',' && depth === 1) { expectKey = true; lastKey = null; continue; }
    }
  }
  let pendingReply = false;
  let sawReply = false;
  let completed = false; // reply 已完整闭合（此后 text() 不再变化）

  return {
    push,
    text: () => out,
    phase: () => phase,
    flags: () => ({ duplicate, nonString }),
  };
}

// ---------- 用例 ----------

const REPLY_8000 = '山海司文档问答。'.repeat(1000); // 契约 maxLength = 8000（specs/chat-assistant.json）

const CASES = [
  { id: 'C1 基本中文（逐字符）', full: JSON.stringify({ reply: '你好，世界！这是一条回复。' }), chunks: [1, 3, 7], expect: 'ok' },
  { id: 'C2 转义全集', full: '{"reply":"a\\"b\\\\c\\/d\\b\\f\\n\\r\\t\\u00e9中\\ud83d\\ude00"}', chunks: [1, 2, 5], expect: 'ok' },
  { id: 'C3 键序：reply 在后（嵌套同名键不得泄漏）', full: '{"other":{"reply":"nested-noise"},"reply":"real"}', chunks: [1, 4], expect: 'ok', neverShow: 'nested-noise' },
  { id: 'C4 reply 在前、后有其它字段', full: '{"reply":"first","extra":{"a":[1,2,{"b":"}]"}]}}', chunks: [1, 6], expect: 'ok' },
  { id: 'C5 reply 非字符串', full: '{"reply":{"text":"not-a-string"}}', chunks: [1], expect: 'nonString' },
  { id: 'C6 重复键（JSON.parse 取后者；流式先展示前者）', full: '{"reply":"shown-first","reply":"shown-last"}', chunks: [1], expect: 'duplicate' },
  { id: 'C7 键名经转义书写（repl\\u0079）——参考实现不识别', full: '{"repl\\u0079":"escaped-key"}', chunks: [1], expect: 'miss' },
  { id: 'C8 顶层非对象', full: '["reply"]', chunks: [1], expect: 'invalid' },
  { id: 'C9 尾部半截转义（流中断）', full: '{"reply":"abc\\u00', chunks: [2], expect: 'partial', shown: 'abc' },
  { id: 'C10 值内含冒号与花括号', full: JSON.stringify({ reply: 'a:{b} "q" \\ ,x' }), chunks: [1, 3], expect: 'ok' },
  { id: 'C11 契约上限 8000 字多字节', full: JSON.stringify({ reply: REPLY_8000 }), chunks: [4, 16], expect: 'ok' },
  { id: 'C12 契约失败：additionalProperties=false 但多出字段', full: '{"reply":"已展示给用户的文本","unexpected":1}', chunks: [2], expect: 'ok' },
  { id: 'C13 契约失败：reply 超 maxLength', full: JSON.stringify({ reply: REPLY_8000 + 'x' }), chunks: [64], expect: 'ok' },
];

function splitBy(text, size) {
  const parts = [];
  for (let i = 0; i < text.length; i += size) parts.push(text.slice(i, i + size));
  return parts;
}

// 字节级切分（多字节 UTF-8 跨块）：与前端 sseParser 同款 TextDecoder stream 模式
function splitBytes(text, size) {
  const bytes = new TextEncoder().encode(text);
  const parts = [];
  for (let i = 0; i < bytes.length; i += size) parts.push(bytes.subarray(i, i + size));
  return parts;
}

let failed = 0;
const rows = [];

function run(id, parts, decode) {
  const ex = createReplyExtractor();
  const decoder = new TextDecoder('utf-8');
  const seen = [];
  for (const part of parts) {
    ex.push(decode ? decoder.decode(part, { stream: true }) : part);
    seen.push(ex.text());
  }
  return { ex, seen };
}

for (const c of CASES) {
  for (const size of c.chunks) {
    for (const decode of [false, true]) {
      const label = `${c.id} · 片段=${size}${decode ? '（字节切分+流式解码）' : ''}`;
      const parts = decode ? splitBytes(c.full, size) : splitBy(c.full, size);
      const started = performance.now();
      const { ex, seen } = run(c.id, parts, decode);
      const elapsed = performance.now() - started;
      const problems = [];
      // 单调前缀：任一时刻已展示文本都是后续文本的前缀（绝不回退 / 抖动）
      for (let i = 1; i < seen.length; i += 1) {
        if (!seen[i].startsWith(seen[i - 1])) { problems.push('非单调前缀'); break; }
      }
      for (const s of seen) if (s.includes('\ufffd')) { problems.push('出现替换符 U+FFFD'); break; }
      if (c.neverShow !== undefined && seen.some((s) => s.includes(c.neverShow))) problems.push('嵌套同名键泄漏');
      let finalReply = null;
      try { finalReply = JSON.parse(c.full)[TARGET] ?? null; } catch { finalReply = undefined; }
      const last = ex.text();
      switch (c.expect) {
        case 'ok': if (last !== finalReply) problems.push(`终值不一致（抽取 ${last.length} 字 / 真值 ${String(finalReply).length} 字）`); break;
        case 'nonString': if (!ex.flags().nonString || last !== '') problems.push('未识别非字符串值'); break;
        case 'duplicate': if (!ex.flags().duplicate || last !== 'shown-first') problems.push('未标记重复键'); break;
        case 'miss': if (last !== '') problems.push('转义键不应被识别'); break;
        case 'invalid': if (ex.phase() !== 'invalid') problems.push('未判定非法'); break;
        case 'partial': if (last !== c.shown) problems.push('半截转义处理不当'); break;
      }
      if (problems.length > 0) failed += 1;
      rows.push({ label, phase: ex.phase(), shownChars: last.length, pushes: parts.length, elapsedMs: Number(elapsed.toFixed(2)), problems });
    }
  }
}

// 单位成本：8000 字回复、约 4 字/片（≈ token 粒度）的逐片推送耗时
const costParts = splitBy(JSON.stringify({ reply: REPLY_8000 }), 4);
{
  const ex = createReplyExtractor();
  const started = performance.now();
  for (const p of costParts) ex.push(p);
  const elapsed = performance.now() - started;
  rows.push({ label: '单位成本 · 8000 字 / 4 字每片', phase: ex.phase(), shownChars: ex.text().length, pushes: costParts.length, elapsedMs: Number(elapsed.toFixed(2)), perPushUs: Number(((elapsed * 1000) / costParts.length).toFixed(2)), problems: [] });
}

// 「先展示后否定」暴露面：契约失败在完整响应后才可判定，此间已展示的字符数
const exposure = [];
for (const c of CASES.filter((x) => x.id.startsWith('C12') || x.id.startsWith('C13'))) {
  const parts = splitBy(c.full, 4);
  const { ex } = run(c.id, parts, false);
  exposure.push({ case: c.id, shownCharsWhenStreamEnds: ex.text().length, note: c.id.startsWith('C13') ? '超限在超过 8000 字的那一刻即可本地判定（可提前停显）' : '多出字段只在 reply 闭合后出现「, "unexpected"」时才可判定' });
}

const json = process.argv.includes('--json');
if (json) {
  process.stdout.write(`${JSON.stringify({ synthetic: true, runs: rows.length, failed, rows, exposure }, null, 2)}\n`);
} else {
  process.stdout.write(`8B-0 探针②（合成输入）· ${rows.length} 次运行 · 失败 ${failed}\n`);
  for (const r of rows) {
    process.stdout.write(`${r.problems.length === 0 ? 'PASS' : 'FAIL'}  ${r.label}  phase=${r.phase} 已展示=${r.shownChars} 推送=${r.pushes}${r.perPushUs === undefined ? '' : ` 每片=${r.perPushUs}µs`} 耗时=${r.elapsedMs}ms${r.problems.length === 0 ? '' : `  ← ${r.problems.join('；')}`}\n`);
  }
  process.stdout.write('\n先展示后否定暴露面：\n');
  for (const e of exposure) process.stdout.write(`  ${e.case}：流结束前已展示 ${e.shownCharsWhenStreamEnds} 字（${e.note}）\n`);
}
process.exitCode = failed === 0 ? 0 : 1;
