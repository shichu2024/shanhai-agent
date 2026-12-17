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
// 退出码：0 = 全部用例执行完毕（含「端点拒绝 / 不符合预期」这类结论性结果）；1 = 存在异常中止的用例；3 = 未验证（密钥缺失）。

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');

const TOKEN_ENV = 'SHANHAI_ANTHROPIC_AUTH_TOKEN';
const token = process.env[TOKEN_ENV] ?? '';

// 端点 / 模型：默认取 config.example.json（与运行时配置模板同源）
const example = JSON.parse(readFileSync(resolve(repoRoot, 'config.example.json'), 'utf8'));
const baseUrl = (process.env.SHANHAI_PROBE_BASE_URL ?? example.providers.anthropic.baseUrl).replace(/\/+$/, '');
const model = process.env.SHANHAI_PROBE_MODEL ?? example.providers.anthropic.models[0];
const runs = Math.max(1, Number.parseInt(process.env.SHANHAI_PROBE_RUNS ?? '3', 10) || 3);
const timeoutMs = Math.max(1000, Number.parseInt(process.env.SHANHAI_PROBE_TIMEOUT_MS ?? '120000', 10) || 120000);

if (token.trim() === '') {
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
  const m = { headersMs: null, firstByteMs: null, firstEventMs: null, firstContentMs: null, firstDeltaMs: null, lastEventMs: null, totalMs: null };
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
      firstDeltaMsMedian: sOk.length ? round(median(sOk.map((x) => x.firstDeltaMs ?? 0))) : null,
      headersMsMedian: sOk.length ? round(median(sOk.map((x) => x.headersMs ?? 0))) : null,
      firstContentMsMedian: sOk.length ? round(median(sOk.map((x) => x.firstContentMs ?? 0))) : null,
      totalMsMedian: sOk.length ? round(median(sOk.map((x) => x.totalMs ?? 0))) : null,
      totalMsAll: sOk.map((x) => x.totalMs),
      outputTokensMedian: sOk.length ? median(sOk.map((x) => x.outputTokens ?? 0)) : null,
      jsonDeltasMedian: sOk.length ? median(sOk.map((x) => x.deltas.input_json)) : null,
      jsonDeltaCharsMedian: sOk.length ? median(sOk.map((x) => x.deltas.inputJsonChars)) : null,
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
  out.verdict = out.toolNames.length === 1 && out.toolNames[0] === OUTPUT_TOOL ? '成立：唯一内容块为 emit_output tool_use' : '不成立';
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

const t0 = now();
const a7 = await a7ForcedTool();
results.push(a7);
if (!a7.verdict?.startsWith('成立')) results.push(await a7PromptStrategy());
results.push(await a10Narration());
await timingCase('计时 · 短回复（约 50 字）', PROMPT_SHORT);
await timingCase('计时 · 长回复（约 600 字）', PROMPT_LONG);
const wallMs = round(now() - t0);

// 流式整体耗时 / 整体请求耗时（同提示、同参数，逐次中位数之比）
for (const r of results) {
  if (r.integral && r.stream && r.stream.n > 0 && r.integral.n > 0) {
    r.streamVsIntegral = {
      totalMsRatio: Number((r.stream.totalMsMedian / r.integral.totalMsMedian).toFixed(3)),
      timeToFirstDeltaVsIntegral: Number((r.stream.firstDeltaMsMedian / r.integral.totalMsMedian).toFixed(3)),
    };
  }
}

if (process.argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify({ synthetic: false, endpoint: baseUrl, model, runs, timeoutMs, wallMs, aborted, results }, null, 2)}\n`);
} else {
  process.stdout.write(`8B-0 探针①（真实端点）· ${baseUrl} · ${model} · 每用例 ${runs} 次 · 总耗时 ${wallMs}ms · 异常中止 ${aborted}\n`);
  for (const r of results) {
    if (r.integral) {
      process.stdout.write(
        `${r.case}：整体中位 ${r.integral.totalMsMedian}ms（n=${r.integral.n}，输出 ${r.integral.outputTokensMedian} token）· ` +
          `流式 首 delta 中位 ${r.stream.firstDeltaMsMedian}ms / 总 ${r.stream.totalMsMedian}ms（n=${r.stream.n}）· ` +
          `流式/整体=${r.streamVsIntegral?.totalMsRatio} · 首delta/整体=${r.streamVsIntegral?.timeToFirstDeltaVsIntegral} · ` +
          `JSON 增量 ${r.stream.jsonDeltasMedian} 片 · 契约通过=${r.stream.contractEvery} · message_stop=${r.stream.messageStopEvery}\n`,
      );
    } else {
      process.stdout.write(`${r.case}：${r.verdict ?? r.emitOnlyRate ?? ''}${r.ok === false ? `  ← ${r.error}` : ''}\n`);
    }
  }
}
process.exitCode = aborted === 0 ? 0 : 1;
