#!/usr/bin/env node
// 第八阶段 8B-0（TASK-441）探针 ①：glm-4.6 端点流式实测（首 token 延迟、流式 vs 整体耗时、A-7 / A-10 复核）。
//
// 性质：真实端点探针——只调用 Anthropic 兼容 /v1/messages 公开 HTTP 接口，请求形态与 src/providers/anthropic.ts
// （buildBody / 请求头）保持一致；不访问任何内部模块、不改 src。
//
// 密钥与端点：密钥只从环境变量 SHANHAI_ANTHROPIC_AUTH_TOKEN 读取（同 config.example.json 的 authTokenEnv），
// 本脚本永不打印、永不落盘密钥；端点与模型默认取自 config.example.json（providers.anthropic），
// 可用 SHANHAI_PROBE_BASE_URL / SHANHAI_PROBE_MODEL 覆盖。密钥缺失 → 不发起任何网络请求，
// 输出 UNVERIFIED 并以退出码 3 结束（如实记为「未验证」，不以假端点代替）。
//
// 用法：SHANHAI_ANTHROPIC_AUTH_TOKEN=… node docs/phase8/probes/8b-0-endpoint-stream.mjs [--json]
//       可选：SHANHAI_PROBE_RUNS=<每用例重复次数，默认 3>  SHANHAI_PROBE_TIMEOUT_MS=<单请求超时，默认 120000>
//       node docs/phase8/probes/8b-0-endpoint-stream.mjs --self-test [--json]
//         自检：用本机 mock SSE 服务校验本脚本的判定逻辑（不需要密钥、不访问外网）。它只证明「判定逻辑正确」，
//         不代表端点的任何事实（输出 synthetic: true）。mock 用例见 runSelfTest()。
// 退出码：0 = 全部用例执行完毕（含「端点拒绝 / 不符合预期」这类结论性结果）；1 = 存在异常中止的用例；3 = 未验证（密钥缺失）。
//       自检模式：0 = 自检全部通过；1 = 存在失败项或异常。
//
// 判定口径：
//   A-7 成立 = 响应恰好一个内容块、类型为 tool_use、name 为 emit_output，且文本块字数 textChars === 0；
//   任一条件不满足即「不成立」，并注明是哪一条。
//   首增量（firstDeltaMs）= 第一个非 thinking 的 content_block_delta 到达时刻；本次响应没有这样的增量时保持 null，
//   聚合时只对有值的样本取中位数，同时输出有效样本数；中位数为 null 时比值输出 null 并注明「不可测」，不以 0 参与计算。

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');

const TOKEN_ENV = 'SHANHAI_ANTHROPIC_AUTH_TOKEN';
const SELF_TEST = process.argv.includes('--self-test');
const MOCK_TOKEN = 'mock-self-test-token'; // 仅自检模式使用的占位值，不是任何真实凭据
const token = SELF_TEST ? MOCK_TOKEN : (process.env[TOKEN_ENV] ?? '');

// 端点 / 模型：默认取 config.example.json（与运行时配置模板同源）；自检模式改指向本机 mock 服务
const example = JSON.parse(readFileSync(resolve(repoRoot, 'config.example.json'), 'utf8'));
let baseUrl = (process.env.SHANHAI_PROBE_BASE_URL ?? example.providers.anthropic.baseUrl).replace(/\/+$/, '');
const model = process.env.SHANHAI_PROBE_MODEL ?? example.providers.anthropic.models[0];
const runs = Math.max(1, Number.parseInt(process.env.SHANHAI_PROBE_RUNS ?? '3', 10) || 3);
const timeoutMs = Math.max(1000, Number.parseInt(process.env.SHANHAI_PROBE_TIMEOUT_MS ?? '120000', 10) || 120000);

if (!SELF_TEST && token.trim() === '') {
  process.stdout.write(
    `UNVERIFIED: 环境变量 ${TOKEN_ENV} 未设置——探针①未发起任何网络请求。\n` +
      '  §3（首 token 延迟 / 流式 vs 整体耗时 / 流式事件形态）、A-7（tool_choice 强制工具）、A-10（模型中间文本）在本机均未验证。\n' +
      '  复核方式：设置密钥后重跑本脚本（密钥只经环境变量注入，脚本不打印、不落盘）。\n',
  );
  process.exit(3);
}

// ---------- 工具 ----------

/** 输出前把密钥原文替换掉——任何路径（错误消息、响应片段）都不得带出密钥 */
const redact = (s) => (token.length >= 8 ? String(s).split(token).join('[REDACTED]') : String(s));
const now = () => performance.now();

function sseParser(onEvent) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let event = 'message';
      const data = [];
      for (const line of raw.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trim());
      }
      if (data.length > 0) {
        try {
          onEvent(event, JSON.parse(data.join('\n')));
        } catch {
          onEvent(event, null);
        }
      }
    }
  };
}

function headers(extra) {
  return {
    'content-type': 'application/json',
    'x-api-key': token,
    authorization: `Bearer ${token}`,
    'anthropic-version': '2023-06-01',
    ...extra,
  };
}

/** 整体（非流式）请求：返回耗时与解析后的响应 */
async function callIntegral(body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = now();
  try {
    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      redirect: 'manual',
      headers: headers(),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: redact(text.slice(0, 300)), totalMs: now() - t0 };
    }
    const data = await res.json();
    return { ok: true, status: res.status, data, totalMs: now() - t0 };
  } catch (err) {
    return { ok: false, status: 0, error: redact(err instanceof Error ? `${err.name}: ${err.message}` : String(err)), totalMs: now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

/** 流式请求：逐 SSE 事件计时 */
async function callStream(body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = now();
  const m = { headersMs: null, firstByteMs: null, firstEventMs: null, firstContentMs: null, firstDeltaMs: null, firstJsonDeltaMs: null, lastEventMs: null, totalMs: null };
  const events = []; // 事件类型序列（去重相邻）
  const blocks = []; // content_block_start 的块类型序列
  const deltas = { input_json: 0, text: 0, inputJsonChars: 0, textChars: 0 };
  let partial = '';
  let text = '';
  let stopReason = null;
  let usage = null;
  let messageStop = false;
  const push = sseParser((event, data) => {
    if (m.firstEventMs === null) m.firstEventMs = now() - t0;
    m.lastEventMs = now() - t0;
    if (events[events.length - 1] !== event) events.push(event);
    if (event === 'content_block_start') {
      blocks.push(data?.content_block?.type ?? '?');
      if (m.firstContentMs === null) m.firstContentMs = now() - t0;
    } else if (event === 'content_block_delta') {
      const t = data?.delta?.type ?? '?';
      if (t === 'input_json_delta') {
        deltas.input_json += 1;
        deltas.inputJsonChars += data.delta.partial_json?.length ?? 0;
        partial += data.delta.partial_json ?? '';
        if (m.firstJsonDeltaMs === null) m.firstJsonDeltaMs = now() - t0;
      } else if (t === 'text_delta') {
        deltas.text += 1;
        deltas.textChars += data.delta.text?.length ?? 0;
        text += data.delta.text ?? '';
      } else if (t === 'thinking_delta') {
        deltas.thinking = (deltas.thinking ?? 0) + 1;
      }
      if (t !== 'thinking_delta' && m.firstDeltaMs === null) m.firstDeltaMs = now() - t0;
    } else if (event === 'message_delta') {
      stopReason = data?.delta?.stop_reason ?? stopReason;
      if (data?.usage) usage = { ...usage, ...data.usage };
    } else if (event === 'message_start') {
      if (data?.message?.usage) usage = { ...data.message.usage };
      if (data?.message?.stop_reason) stopReason = data.message.stop_reason;
    } else if (event === 'message_stop') {
      messageStop = true;
    } else if (event === 'error') {
      events.push(`error:${redact(data?.error?.message ?? JSON.stringify(data))}`);
    }
  });
  let res = null;
  try {
    res = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      redirect: 'manual',
      headers: headers({ accept: 'text/event-stream' }),
      body: JSON.stringify({ ...body, stream: true }),
      signal: controller.signal,
    });
    m.headersMs = now() - t0;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: redact(text.slice(0, 300)), ...m, totalMs: now() - t0 };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (m.firstByteMs === null) m.firstByteMs = now() - t0;
      push(decoder.decode(value, { stream: true }));
    }
    m.totalMs = now() - t0;
    return { ok: true, status: res.status, ...m, events, blocks, deltas, partial, text, stopReason, usage, messageStop };
  } catch (err) {
    return { ok: false, status: res?.status ?? 0, error: redact(err instanceof Error ? `${err.name}: ${err.message}` : String(err)), ...m, events, blocks, deltas, totalMs: now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

/** 与 chat-assistant.json outputContract 同形的生产契约（直接读 spec，避免手抄漂移） */
const contract = JSON.parse(readFileSync(resolve(repoRoot, 'specs', 'chat-assistant.json'), 'utf8')).outputContract;
const OUTPUT_TOOL = 'emit_output';
const emitTool = { name: OUTPUT_TOOL, description: '提交符合输出契约的最终输出（唯一提交出口）', input_schema: contract };
const docsTool = {
  name: 'docs_list',
  description: '列出仓库文档目录（只读）',
  input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: [] },
};

const userMsg = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
const SYSTEM_OUTPUT = '你是文档问答助手。必须调用 emit_output 提交最终回复，reply 字段为给用户的回答正文。';
const PROMPT_SHORT = '用一句话（约 50 字）说明：什么是「输出契约」？';
const PROMPT_LONG = '用约 600 字分三段介绍：一个 Agent 运行时由哪些部分组成，各自负责什么。';

function baseBody(messages, extra = {}) {
  return { model, max_tokens: 4096, temperature: 0, system: SYSTEM_OUTPUT, messages, ...extra };
}

/** 流式 / 整体共用的基础请求体：只带 emit_output，强制 tool_choice（与执行循环 native 策略同形） */
const forcedBody = (prompt) =>
  baseBody([userMsg(prompt)], { tools: [emitTool], tool_choice: { type: 'tool', name: OUTPUT_TOOL } });

const round = (n) => (n === null || n === undefined ? null : Number(n.toFixed(1)));
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

function judgePartial(partial) {
  let parsed = null;
  try {
    parsed = JSON.parse(partial);
  } catch {
    return { json: false };
  }
  const replyOk = parsed && typeof parsed === 'object' && typeof parsed.reply === 'string' && parsed.reply.length >= 1 && parsed.reply.length <= 8000;
  const keysOk = parsed && Object.keys(parsed).every((k) => k === 'reply');
  return { json: true, contract: Boolean(replyOk && keysOk), replyChars: parsed?.reply?.length ?? 0 };
}

// ---------- 用例 ----------

const results = [];
let aborted = 0;

async function timingCase(tag, prompt) {
  const integral = [];
  const stream = [];
  for (let i = 0; i < runs; i += 1) {
    const a = await callIntegral(forcedBody(prompt));
    if (!a.ok) {
      integral.push({ ok: false, status: a.status, error: a.error });
      aborted += 1;
      continue;
    }
    const toolUse = a.data.content?.find((b) => b.type === 'tool_use');
    const textBlocks = (a.data.content ?? []).filter((b) => b.type === 'text');
    integral.push({
      ok: true,
      totalMs: round(a.totalMs),
      stopReason: a.data.stop_reason,
      outputTokens: a.data.usage?.output_tokens ?? null,
      toolUse: toolUse ? { name: toolUse.name, replyChars: toolUse.input?.reply?.length ?? null } : null,
      textBlocks: textBlocks.length,
      textChars: textBlocks.reduce((n, b) => n + (b.text?.length ?? 0), 0),
      error: a.error,
    });
    const s = await callStream(forcedBody(prompt));
    if (!s.ok) {
      stream.push({ ok: false, status: s.status, error: s.error });
      aborted += 1;
      continue;
    }
    stream.push({
      ok: true,
      headersMs: round(s.headersMs),
      firstByteMs: round(s.firstByteMs),
      firstEventMs: round(s.firstEventMs),
      firstContentMs: round(s.firstContentMs),
      firstDeltaMs: round(s.firstDeltaMs),
      firstJsonDeltaMs: round(s.firstJsonDeltaMs),
      lastEventMs: round(s.lastEventMs),
      totalMs: round(s.totalMs),
      blocks: s.blocks,
      deltas: s.deltas,
      stopReason: s.stopReason,
      messageStop: s.messageStop,
      outputTokens: s.usage?.output_tokens ?? null,
      judge: judgePartial(s.partial),
      events: s.events,
    });
  }
  const iOk = integral.filter((x) => x.ok);
  const sOk = stream.filter((x) => x.ok);
  // 只对「有值」的样本取中位数：缺失的计时保持缺席，不折算成 0
  const valid = (xs, pick) => xs.map(pick).filter((v) => typeof v === 'number');
  const med = (xs, pick) => (valid(xs, pick).length ? round(median(valid(xs, pick))) : null);
  results.push({
    case: tag,
    runs,
    integral: {
      n: iOk.length,
      totalMsMedian: iOk.length ? round(median(iOk.map((x) => x.totalMs))) : null,
      totalMsAll: iOk.map((x) => x.totalMs),
      outputTokensMedian: iOk.length ? median(iOk.map((x) => x.outputTokens ?? 0)) : null,
      toolUseEvery: iOk.length === integral.length && iOk.every((x) => x.toolUse?.name === OUTPUT_TOOL),
      textBlocksTotal: iOk.reduce((n, x) => n + x.textBlocks, 0),
    },
    stream: {
      n: sOk.length,
      firstDeltaMsAll: sOk.map((x) => x.firstDeltaMs),
      firstDeltaMsValid: valid(sOk, (x) => x.firstDeltaMs).length,
      firstDeltaMsMedian: med(sOk, (x) => x.firstDeltaMs),
      firstJsonDeltaMsMedian: med(sOk, (x) => x.firstJsonDeltaMs),
      headersMsMedian: med(sOk, (x) => x.headersMs),
      firstContentMsMedian: med(sOk, (x) => x.firstContentMs),
      totalMsMedian: med(sOk, (x) => x.totalMs),
      totalMsAll: sOk.map((x) => x.totalMs),
      outputTokensMedian: med(sOk, (x) => x.outputTokens),
      jsonDeltasMedian: med(sOk, (x) => x.deltas.input_json),
      jsonDeltaCharsMedian: med(sOk, (x) => x.deltas.inputJsonChars),
      messageStopEvery: sOk.length === stream.length && sOk.every((x) => x.messageStop),
      contractEvery: sOk.length === stream.length && sOk.every((x) => x.judge.contract),
      blocksFirst: sOk[0]?.blocks ?? null,
      eventsFirst: sOk[0]?.events ?? null,
      textDeltasTotal: sOk.reduce((n, x) => n + x.deltas.text, 0),
      errors: stream.filter((x) => !x.ok).map((x) => ({ status: x.status, error: x.error })),
    },
    errors: integral.filter((x) => !x.ok).map((x) => ({ status: x.status, error: x.error })),
  });
}

async function a7ForcedTool() {
  // A-7：tool_choice 强制 → 响应必须且只需 emit_output 的 tool_use（无需要展示的 text）
  const r = await callIntegral(forcedBody(PROMPT_SHORT));
  const out = { case: 'A-7 tool_choice 强制 emit_output（非流式）', ok: r.ok, status: r.status };
  if (!r.ok) {
    out.error = r.error;
    out.verdict = r.status === 400 && /schema|tool|input_schema|json/i.test(r.error) ? '端点拒绝（schemaRejected 形态）' : '请求失败';
    aborted += 1;
    return out;
  }
  const blocks = r.data.content ?? [];
  out.blocks = blocks.map((b) => b.type);
  out.toolNames = blocks.filter((b) => b.type === 'tool_use').map((b) => b.name);
  out.textChars = blocks.filter((b) => b.type === 'text').reduce((n, b) => n + (b.text?.length ?? 0), 0);
  // A-7 成立须同时满足：恰好一个内容块 + 类型为 tool_use + name 为 emit_output + 文本字数为 0
  const failed = [
    blocks.length === 1 ? null : `内容块数=${blocks.length}`,
    blocks[0]?.type === 'tool_use' ? null : `首块类型=${blocks[0]?.type ?? '无'}`,
    out.toolNames.length === 1 && out.toolNames[0] === OUTPUT_TOOL ? null : `tool_use 名称=${out.toolNames.join(',') || '无'}`,
    out.textChars === 0 ? null : `文本字数=${out.textChars}`,
  ].filter((x) => x !== null);
  out.checks = { blockCount: blocks.length === 1, singleToolUse: out.toolNames.length === 1 && out.toolNames[0] === OUTPUT_TOOL, noText: out.textChars === 0 };
  out.verdict = failed.length === 0 ? '成立：响应仅含一个 emit_output tool_use 块，文本字数 0' : `不成立：${failed.join('；')}`;
  return out;
}

async function a7PromptStrategy() {
  // 仅当 A-7 不成立时才有参考价值：不强制 tool_choice，只靠 system 提示约束 → 合规率
  const body = baseBody([userMsg(PROMPT_SHORT)], { tools: [emitTool, docsTool] });
  const trials = [];
  for (let i = 0; i < runs; i += 1) {
    const r = await callIntegral(body);
    if (!r.ok) {
      trials.push({ ok: false, status: r.status, error: r.error });
      aborted += 1;
      continue;
    }
    const blocks = r.data.content ?? [];
    const tools = blocks.filter((b) => b.type === 'tool_use').map((b) => b.name);
    const hasText = blocks.some((b) => b.type === 'text' && (b.text ?? '').trim() !== '');
    trials.push({ ok: true, toolNames: tools, hasText, emitOnly: tools.length === 1 && tools[0] === OUTPUT_TOOL && !hasText });
  }
  const okTrials = trials.filter((t) => t.ok);
  return {
    case: 'A-7 备选：提示词策略（不强制 tool_choice）',
    runs,
    n: okTrials.length,
    emitOnlyRate: okTrials.length ? Number((okTrials.filter((t) => t.emitOnly).length / okTrials.length).toFixed(3)) : null,
    toolNames: okTrials.map((t) => t.toolNames),
    errors: trials.filter((t) => !t.ok),
  };
}

async function a10Narration() {
  // A-10：不强制工具 + 邀请「先说明再调用」——模型是否在同一条响应里产出 tool_use 之前的 text（中间叙述）
  const body = baseBody([userMsg('先说明你准备怎么做，再列出文档，最后用 emit_output 给出回复。')], { tools: [emitTool, docsTool] });
  const r = await callIntegral(body);
  const out = { case: 'A-10 中间文本（非流式，不强制工具）', ok: r.ok, status: r.status };
  if (!r.ok) {
    out.error = r.error;
    aborted += 1;
    return out;
  }
  const blocks = r.data.content ?? [];
  const firstTool = blocks.findIndex((b) => b.type === 'tool_use');
  out.blocks = blocks.map((b) => b.type);
  out.textBeforeToolChars = blocks.slice(0, firstTool === -1 ? blocks.length : firstTool).reduce((n, b) => n + (b.type === 'text' ? b.text?.length ?? 0 : 0), 0);
  out.textTotalChars = blocks.reduce((n, b) => n + (b.type === 'text' ? b.text?.length ?? 0 : 0), 0);
  const s = await callStream(baseBody([userMsg('先说明你准备怎么做，再列出文档，最后用 emit_output 给出回复。')], { tools: [emitTool, docsTool] }));
  if (s.ok) {
    out.streamBlocks = s.blocks;
    out.streamTextDeltaChars = s.deltas.textChars;
    out.streamFirstTextBeforeTool = s.blocks[0] === 'text';
  } else {
    out.streamError = { status: s.status, error: s.error };
    aborted += 1;
  }
  return out;
}

// 流式整体耗时 / 整体请求耗时（同提示、同参数，逐次中位数之比）。
// 首增量中位数为 null（没有任何一次流式响应产生有效增量）时比值保持 null 并注明「不可测」，不折算成 0。
function attachRatios(list) {
  for (const r of list) {
    if (!r.integral || !r.stream || r.stream.n === 0 || r.integral.n === 0) continue;
    const measurable = r.stream.firstDeltaMsMedian !== null;
    r.streamVsIntegral = {
      totalMsRatio: Number((r.stream.totalMsMedian / r.integral.totalMsMedian).toFixed(3)),
      timeToFirstDeltaVsIntegral: measurable ? Number((r.stream.firstDeltaMsMedian / r.integral.totalMsMedian).toFixed(3)) : null,
      timeToFirstDeltaNote: measurable
        ? `首增量中位数 / 整体耗时中位数（有效样本 ${r.stream.firstDeltaMsValid}/${r.stream.n}）`
        : `不可测：${r.stream.n} 次流式响应均无有效增量（无 input_json_delta / text_delta）`,
    };
  }
}

async function runEndpoint() {
  const t0 = now();
  const a7 = await a7ForcedTool();
  results.push(a7);
  if (!a7.verdict?.startsWith('成立')) results.push(await a7PromptStrategy());
  results.push(await a10Narration());
  await timingCase('计时 · 短回复（约 50 字）', PROMPT_SHORT);
  await timingCase('计时 · 长回复（约 600 字）', PROMPT_LONG);
  const wallMs = round(now() - t0);
  attachRatios(results);

  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ synthetic: false, endpoint: baseUrl, model, runs, timeoutMs, wallMs, aborted, results }, null, 2)}\n`);
  } else {
    process.stdout.write(`8B-0 探针①（真实端点）· ${baseUrl} · ${model} · 每用例 ${runs} 次 · 总耗时 ${wallMs}ms · 异常中止 ${aborted}\n`);
    for (const r of results) {
      if (r.integral) {
        const fd = r.stream.firstDeltaMsMedian === null ? `不可测（有效样本 ${r.stream.firstDeltaMsValid}/${r.stream.n}）` : `${r.stream.firstDeltaMsMedian}ms`;
        process.stdout.write(
          `${r.case}：整体中位 ${r.integral.totalMsMedian}ms（n=${r.integral.n}，输出 ${r.integral.outputTokensMedian} token）· ` +
            `流式 首 delta 中位 ${fd} / 总 ${r.stream.totalMsMedian}ms（n=${r.stream.n}）· ` +
            `流式/整体=${r.streamVsIntegral?.totalMsRatio} · 首delta/整体=${r.streamVsIntegral?.timeToFirstDeltaVsIntegral ?? '不可测'} · ` +
            `JSON 增量 ${r.stream.jsonDeltasMedian} 片 · 契约通过=${r.stream.contractEvery} · message_stop=${r.stream.messageStopEvery}\n`,
        );
      } else {
        process.stdout.write(`${r.case}：${r.verdict ?? r.emitOnlyRate ?? ''}${r.ok === false ? `  ← ${r.error}` : ''}\n`);
      }
    }
  }
  process.exitCode = aborted === 0 ? 0 : 1;
}

// ---------- 自检（mock SSE，不需要密钥、不访问外网） ----------
// 目的：证明判定逻辑在「形态不符合预期」的响应上不会给出假阳性 / 假零值。mock 响应是手写的，不代表端点行为。

const MOCK_TOOL_USE = { type: 'tool_use', id: 'toolu_mock', name: OUTPUT_TOOL, input: { reply: '输出契约是对智能体最终输出结构的约束。' } };
const MOCK_MESSAGE = (content) => ({
  id: 'msg_mock',
  type: 'message',
  role: 'assistant',
  model,
  content,
  stop_reason: 'tool_use',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 12 },
});
const MOCK_PIECES = ['{"reply":"输出契约是对', '智能体最终输出结构', '的约束。"}'];
const MOCK_START = ['message_start', { type: 'message_start', message: { ...MOCK_MESSAGE([]), stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }];
const MOCK_END = [
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 12 } }],
  ['message_stop', { type: 'message_stop' }],
];
const MOCK_SSE = {
  normal: [
    MOCK_START,
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { ...MOCK_TOOL_USE, input: {} } }],
    ...MOCK_PIECES.map((partial_json) => ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } }]),
    ...MOCK_END,
  ],
  // 200、事件齐全，但没有任何 content_block_delta（端点没有把工具参数以 input_json_delta 送出）
  noJsonDelta: [MOCK_START, ['content_block_start', { type: 'content_block_start', index: 0, content_block: { ...MOCK_TOOL_USE } }], ...MOCK_END],
};

/** 场景名 → 非流式响应 content / 流式响应形态。streamAsJson = 端点忽略 stream:true，直接回 200 JSON。 */
const MOCKS = {
  'text+tool': { content: [{ type: 'text', text: '我先说明一下思路。' }, MOCK_TOOL_USE] },
  'tool-only': { content: [MOCK_TOOL_USE] },
  'no-json-delta': { content: [MOCK_TOOL_USE], frames: 'noJsonDelta' },
  'non-sse-200': { content: [MOCK_TOOL_USE], streamAsJson: true },
  normal: { content: [MOCK_TOOL_USE], frames: 'normal' },
};

function startMockServer() {
  let scenario = 'normal';
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      let isStream = false;
      try {
        isStream = JSON.parse(body).stream === true;
      } catch {
        isStream = false;
      }
      const mock = MOCKS[scenario];
      if (isStream && !mock.streamAsJson) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(MOCK_SSE[mock.frames].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(MOCK_MESSAGE(mock.content)));
      }
    });
  });
  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      resolveListen({
        server,
        url: `http://127.0.0.1:${server.address().port}`,
        setScenario: (name) => {
          scenario = name;
        },
      });
    });
  });
}

async function runSelfTest() {
  const mock = await startMockServer();
  baseUrl = mock.url;
  const checks = [];
  const check = (name, pass, detail) => checks.push({ name, pass: Boolean(pass), detail });

  const noDeltaChecks = (tag, r) => {
    attachRatios(results);
    check(`${tag}：首增量中位数为 null（有效样本 0/${r.stream.n}）`, r.stream.firstDeltaMsMedian === null && r.stream.firstDeltaMsValid === 0 && r.stream.firstJsonDeltaMsMedian === null, {
      firstDeltaMsMedian: r.stream.firstDeltaMsMedian,
      firstJsonDeltaMsMedian: r.stream.firstJsonDeltaMsMedian,
      firstDeltaMsValid: r.stream.firstDeltaMsValid,
      n: r.stream.n,
    });
    check(`${tag}：首 delta / 整体 比值为 null（不可测）`, r.streamVsIntegral?.timeToFirstDeltaVsIntegral === null && /不可测/.test(r.streamVsIntegral?.timeToFirstDeltaNote ?? ''), r.streamVsIntegral ?? null);
    check(`${tag}：整体耗时之比仍为数值`, typeof r.streamVsIntegral?.totalMsRatio === 'number', r.streamVsIntegral?.totalMsRatio ?? null);
  };

  try {
    // M1：text + 单一 emit_output —— 旧逻辑只数 tool_use，会误判「成立」
    mock.setScenario('text+tool');
    const m1 = await a7ForcedTool();
    check(
      'M1 text + 单一 emit_output：A-7 判「不成立」',
      m1.ok && m1.verdict?.startsWith('不成立') && m1.checks?.blockCount === false && m1.checks?.singleToolUse === true && m1.checks?.noText === false,
      { blocks: m1.blocks, toolNames: m1.toolNames, textChars: m1.textChars, verdict: m1.verdict },
    );
    // 注：A-7 不成立时 runEndpoint() 会转入提示词策略分支（见 runEndpoint 内的判断）。
    // 自检不驱动该分支，因此不设「会进入备选分支」的独立通过项——它与上一项断言同条件，会重复计数。

    // M2a：200 且 SSE 事件齐全，但无 input_json_delta（也无 text_delta）
    mock.setScenario('no-json-delta');
    results.length = 0;
    await timingCase('M2a', PROMPT_SHORT);
    const m2a = results[0];
    noDeltaChecks('M2a 200 但无 input_json_delta', m2a);
    check('M2a：流式响应本身被判定为正常结束', m2a.stream.n === runs && m2a.stream.messageStopEvery === true, { n: m2a.stream.n, messageStopEvery: m2a.stream.messageStopEvery, events: m2a.stream.eventsFirst });

    // M2b：端点忽略 stream:true，200 返回普通 JSON
    mock.setScenario('non-sse-200');
    results.length = 0;
    await timingCase('M2b', PROMPT_SHORT);
    noDeltaChecks('M2b 200 但非 SSE JSON', results[0]);

    // M3：正常形态 —— 判定逻辑的正向对照
    mock.setScenario('normal');
    const m3 = await a7ForcedTool();
    check('M3 仅单一 emit_output：A-7 判「成立」', m3.ok && m3.verdict?.startsWith('成立') && m3.checks?.blockCount === true && m3.checks?.noText === true, { blocks: m3.blocks, verdict: m3.verdict });
    results.length = 0;
    await timingCase('M3', PROMPT_SHORT);
    attachRatios(results);
    const m3t = results[0];
    check(
      'M3：首增量与比值均为数值，拼接结果通过契约',
      typeof m3t.stream.firstDeltaMsMedian === 'number' && m3t.stream.firstDeltaMsValid === runs && typeof m3t.streamVsIntegral?.timeToFirstDeltaVsIntegral === 'number' && m3t.stream.contractEvery === true,
      { firstDeltaMsMedian: m3t.stream.firstDeltaMsMedian, ratio: m3t.streamVsIntegral, contractEvery: m3t.stream.contractEvery },
    );
    check('自检全程无异常中止', aborted === 0, { aborted });
  } finally {
    mock.server.close();
  }

  const failed = checks.filter((c) => !c.pass).length;
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ synthetic: true, mock: true, runs, failed, checks }, null, 2)}\n`);
  } else {
    process.stdout.write(`8B-0 探针① 自检（本机 mock SSE，不代表端点行为）· 每计时用例 ${runs} 次\n`);
    for (const c of checks) process.stdout.write(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}\n`);
    process.stdout.write(`合计 ${checks.length} 项，失败 ${failed}\n`);
  }
  process.exitCode = failed === 0 ? 0 : 1;
}

if (SELF_TEST) await runSelfTest();
else await runEndpoint();
