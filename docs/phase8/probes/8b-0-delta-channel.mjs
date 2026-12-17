#!/usr/bin/env node
// 第八阶段 8B-0（TASK-441）探针 ③：「子进程 → 门户」增量通道的尾读成本与边界（合成输入，只读 src）。
//
// 性质：合成输入——在系统临时目录生成 / 追加增量和 Trace 文件，用公开构建产物 dist/portal/chatStream.js 的
// readTraceTail（门户 SSE 推流的尾读实现，src/portal/chatStream.ts:69）按 300ms 节拍读取并计时；
// 前端侧用 esbuild（与 npm run build:portal 同一构建器）在内存中打包 src/portal/ui/chatView.ts，
// 只调用其纯函数 replyHtml / chatConversationPageHtml 量「整页重渲染」的字符串生成成本（不含浏览器 DOM 解析）。
// 本脚本不访问端点、不改 src、不写仓库目录（临时目录用完即删）。
//
// 前置：先执行 npm run build（生成本地 dist/；dist 不入库）。
// 用法：node docs/phase8/probes/8b-0-delta-channel.mjs [--json] [--quick]
// 退出码：0 = 全部断言通过；1 = 存在失败断言；2 = 前置缺失（dist 未构建）。

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');
const distModule = resolve(repoRoot, 'dist', 'portal', 'chatStream.js');

let stream;
try {
  stream = await import(pathToFileURL(distModule).href);
} catch {
  process.stdout.write('前置缺失：未找到 dist/portal/chatStream.js——请先执行 npm run build（dist 不入库）。\n');
  process.exit(2);
}
const { readTraceTail, CHAT_STREAM_TICK_MS, CHAT_STREAM_READ_MAX_BYTES, CHAT_FRAME_MAX_BYTES, CHAT_STREAM_LINE_MAX_BYTES } = stream;

const quick = process.argv.includes('--quick');
const now = () => performance.now();
const round = (n, d = 2) => Number(n.toFixed(d));
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

const dir = mkdtempSync(join(tmpdir(), 'shanhai-8b0-delta-'));
const deltaFile = join(dir, 'task.deltas.jsonl');
const traceFile = join(dir, 'trace.jsonl');
const deltaLine = (seq, text) => `${JSON.stringify({ seq, text })}\n`;
const traceLine = (n) => `${JSON.stringify({ eventId: `e${n}`, eventType: 'tool_requested', timestamp: new Date().toISOString(), taskId: 't', callNo: n })}\n`;

const checks = [];
const check = (id, ok, detail) => checks.push({ id, ok: Boolean(ok), detail });
/** 校验一串增量行的 seq 连续且不重复 */
function seqOk(lines, from = 0) {
  let expected = from;
  for (const l of lines) {
    const o = JSON.parse(l);
    if (o.seq !== expected) return { ok: false, at: expected, got: o.seq };
    expected += 1;
  }
  return { ok: true, count: expected - from };
}

const out = { synthetic: true, tickMs: CHAT_STREAM_TICK_MS, readMaxBytes: CHAT_STREAM_READ_MAX_BYTES, frameMaxBytes: CHAT_FRAME_MAX_BYTES, lineMaxBytes: CHAT_STREAM_LINE_MAX_BYTES, sections: {} };

try {
  // ---------- A1 令牌速率增长：每 20ms 一片（≈50 片/秒），读者按 300ms 节拍双文件尾读 ----------
  {
    const total = quick ? 50 : 200; // 片数
    const wroteAt = new Map();
    let seq = 0;
    const text = '山海司文档问答';
    const writeTick = setInterval(() => {
      if (seq >= total) return;
      appendFileSync(deltaFile, deltaLine(seq, text.slice(seq % 4, (seq % 4) + 4)));
      appendFileSync(traceFile, seq % 10 === 0 ? traceLine(seq) : '');
      wroteAt.set(seq, now());
      seq += 1;
    }, 20);
    const ticks = [];
    let offset = 0;
    let traceOffset = 0;
    let done = false;
    const reader = setInterval(() => {
      const t0 = now();
      const d = readTraceTail(deltaFile, offset);
      const tr = readTraceTail(traceFile, traceOffset);
      const dt = now() - t0;
      if (d) {
        offset = d.offset;
        const lag = d.lines.map((l) => now() - wroteAt.get(JSON.parse(l).seq));
        ticks.push({ readMs: dt, deltaLines: d.lines.length, lagMsMax: lag.length ? round(Math.max(...lag)) : null, lagMsMedian: lag.length ? round(median(lag)) : null, traceLines: tr ? tr.lines.length : 0 });
      } else {
        ticks.push({ readMs: dt, deltaLines: 0, lagMsMax: null, lagMsMedian: null, traceLines: tr ? tr.lines.length : 0 });
      }
      if (seq >= total && ticks.reduce((n, t) => n + t.deltaLines, 0) >= total) done = true;
    }, CHAT_STREAM_TICK_MS);
    const deadline = now() + 15000;
    while (!done && now() < deadline) await new Promise((r) => setTimeout(r, 50));
    clearInterval(writeTick);
    clearInterval(reader);
    const all = readTraceTail(deltaFile, 0).lines;
    const s = seqOk(all);
    check('A1 增量 seq 连续无丢失无重复', s.ok && s.count === total, `读到 ${s.count ?? '?'} / 写入 ${total}`);
    const withData = ticks.filter((t) => t.deltaLines > 0);
    out.sections.A1 = {
      note: '令牌速率 ≈50 片/秒、每拍双文件尾读（增量 + Trace）；节拍 300ms 决定了展示粒度——前端每秒至多约 3 帧增量',
      written: total,
      ticks: ticks.length,
      ticksWithData: withData.length,
      readMsMedian: withData.length ? round(median(withData.map((t) => t.readMs))) : null,
      readMsMax: withData.length ? round(Math.max(...withData.map((t) => t.readMs))) : null,
      deltaLinesPerTickMedian: withData.length ? median(withData.map((t) => t.deltaLines)) : null,
      lagMsMedian: withData.length ? round(median(withData.map((t) => t.lagMsMedian))) : null,
      lagMsMax: withData.length ? round(Math.max(...withData.map((t) => t.lagMsMax))) : null,
    };
  }

  // ---------- A2 突发：8000 字回复一次性落盘（4 字/片 → 2000 行）----------
  {
    rmSync(deltaFile, { force: true });
    const reply = '山海司文档问答。'.repeat(1000); // 8000 字（契约上限）
    const lines = [];
    for (let i = 0; i < reply.length; i += 4) lines.push(deltaLine(i / 4, reply.slice(i, i + 4)));
    writeFileSync(deltaFile, lines.join(''));
    const t0 = now();
    const d = readTraceTail(deltaFile, 0);
    const readMs = now() - t0;
    const s = seqOk(d.lines);
    check('A2 突发 2000 行单拍读完', s.ok && s.count === 2000, `单拍读到 ${s.count ?? '?'} 行，耗时 ${round(readMs)}ms`);
    const t1 = now();
    const joined = d.lines.map((l) => JSON.parse(l).text).join('');
    const parseMs = now() - t1;
    check('A2 拼接结果与原文一致', joined === reply, `${joined.length} / ${reply.length} 字`);
    // 帧编码：每片一帧 vs 每拍合并一帧
    const perLineFrames = d.lines.map((l) => `event: delta\ndata: ${l.trim()}\n\n`);
    const perLineBytes = perLineFrames.reduce((n, f) => n + Buffer.byteLength(f), 0);
    const coalesced = `event: delta\ndata: ${JSON.stringify({ seqFrom: 0, seqTo: 1999, text: reply })}\n\n`;
    out.sections.A2 = {
      note: '单拍尾读 + 逐行 JSON 解析 + 拼接耗时；帧编码比较「每片一帧」与「每拍合并一帧」',
      readMs: round(readMs),
      parseMs: round(parseMs),
      fileBytes: Buffer.byteLength(lines.join('')),
      perLineFrameCount: perLineFrames.length,
      perLineBytesTotal: perLineBytes,
      coalescedFrameCount: Math.ceil(Buffer.byteLength(coalesced) / CHAT_FRAME_MAX_BYTES),
      coalescedFrameBytes: Buffer.byteLength(coalesced),
    };
  }

  // ---------- A3 单行超限：300KiB（介于读取上限与单行上限）/ 1.2MiB（超单行上限 → 跳过）----------
  {
    const big = 'a'.repeat(300 * 1024);
    writeFileSync(deltaFile, `${deltaLine(0, 'x')}${JSON.stringify({ seq: 1, text: big })}\n${deltaLine(2, 'y')}\n`);
    let offset = 0;
    const t0 = now();
    const first = readTraceTail(deltaFile, offset);
    const firstMs = now() - t0;
    offset = first.offset;
    const second = readTraceTail(deltaFile, offset);
    const s1 = seqOk(first.lines);
    const s2 = seqOk(second.lines, first.lines.length);
    check('A3 300KiB 单行：整行读出、后续行留待下一拍', s1.ok && second.lines.length === 1 && s2.ok, `首拍 ${first.lines.length} 行 ${round(firstMs)}ms；次拍 ${second.lines.length} 行`);
    const warns = [];
    const origWarn = console.warn;
    console.warn = (m) => warns.push(String(m));
    try {
      writeFileSync(deltaFile, `${JSON.stringify({ seq: 0, text: 'b'.repeat(1200 * 1024) })}\n${deltaLine(1, 'after')}\n`);
      const skip1 = readTraceTail(deltaFile, 0);
      const skip2 = readTraceTail(deltaFile, skip1.offset);
      check('A3 1.2MiB 单行：跳过整行不关流', skip1.lines.length === 0 && skip2.lines.length === 1, `跳过后下一拍到 ${skip2.lines.length} 行；告警 ${warns.length} 条`);
    } finally {
      console.warn = origWarn;
    }
    out.sections.A3 = { note: '增量行必须远小于 Trace 单行上限（1MiB）——按片写入天然满足；整段回复写一行则逼近帧上限 64KiB', firstTickMs: round(firstMs) };
  }

  // ---------- A4 文件缺失 / 截断 ----------
  {
    rmSync(deltaFile, { force: true });
    const missing = readTraceTail(deltaFile, 0);
    check('A4 文件不存在 → null（视为尚无增量）', missing === null, `返回 ${missing}`);
    writeFileSync(deltaFile, deltaLine(0, 'a').repeat(3));
    const before = readTraceTail(deltaFile, 0);
    writeFileSync(deltaFile, deltaLine(0, 'z')); // 子进程重启：文件被重写得更短
    const after = readTraceTail(deltaFile, before.offset);
    check('A4 文件截断 → replayed=true 自 0 重读', after.replayed === true && after.lines.length === 1, `replayed=${after.replayed}，行 ${after.lines.length}`);
    out.sections.A4 = { note: '重连客户端的全量重放同样覆盖增量——前端须按 seq（或 seqFrom）去重后追加，否则文本重复' };
  }

  // ---------- A5 积压：5MB 增量文件（每行约 40 字节）的有界排出 ----------
  {
    const line = deltaLine(0, 'abcdefghijklmnopqrst') + '';
    const perLine = Buffer.byteLength(line);
    const count = Math.ceil((5 * 1024 * 1024) / perLine);
    const chunk = [];
    for (let i = 0; i < count; i += 1) chunk.push(deltaLine(i, 'abcdefghijklmnopqrst'));
    writeFileSync(deltaFile, chunk.join(''));
    let offset = 0;
    let ticks = 0;
    let lines = 0;
    const t0 = now();
    let lastMs = 0;
    for (;;) {
      const t1 = now();
      const d = readTraceTail(deltaFile, offset);
      lastMs = now() - t1;
      if (d === null || (d.lines.length === 0 && d.offset === offset)) break;
      offset = d.offset;
      lines += d.lines.length;
      ticks += 1;
      if (ticks > 1000) break;
    }
    // 校验改为按默认单拍上限逐拍读完整文件（不得放大 maxBytes：readTraceTail 以 spread 一次压入整拍行，
    // 单拍行数过大（>约 12 万行）会栈溢出——生产默认上限 256KiB 下常规行长达不到该量级，见报告「范围外观察」）
    let verifyOffset = 0;
    let verified = 0;
    let seqOkAll = { ok: true };
    for (;;) {
      const d = readTraceTail(deltaFile, verifyOffset);
      if (d === null || d.lines.length === 0) break;
      const r = seqOk(d.lines, verified);
      if (!r.ok) { seqOkAll = r; break; }
      verified += d.lines.length;
      verifyOffset = d.offset;
    }
    check('A5 积压按单拍上限分拍排空、seq 连续', lines === count && seqOkAll.ok && verified === count && ticks >= Math.ceil((count * perLine) / CHAT_STREAM_READ_MAX_BYTES) && ticks <= 2 * Math.ceil((count * perLine) / CHAT_STREAM_READ_MAX_BYTES), `${lines} / ${count} 行，${ticks} 拍（下界 ${Math.ceil((count * perLine) / CHAT_STREAM_READ_MAX_BYTES)} 拍；每拍在最后一个完整行处截断，余数留待下一拍），末拍 ${round(lastMs)}ms`);
    // 附带观察：把单拍上限放大到足以容纳 >12 万行时，spread 压栈溢出（RangeError）
    let spreadOverflow = false;
    try {
      readTraceTail(deltaFile, 0, 8 * 1024 * 1024);
    } catch (err) {
      spreadOverflow = err instanceof RangeError;
    }
    out.sections.A5 = { note: '单拍读取 ≤256KiB：积压越大排空越慢，但每拍耗时与连接内存有界', fileBytes: count * perLine, lines: count, ticks, lastTickReadMs: round(lastMs), linesPerTick: Math.ceil(count / ticks), spreadOverflowWhenUncapped: spreadOverflow };
  }

  // ---------- B 前端字符串生成成本（整页重渲染的字符串部分；不含 DOM 解析）----------
  {
    const { build } = await import('esbuild');
    const built = await build({
      entryPoints: [resolve(repoRoot, 'src', 'portal', 'ui', 'chatView.ts')],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      target: 'es2020',
      logLevel: 'silent',
    });
    const code = built.outputFiles[0].text;
    const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
    const timeIt = (fn, n) => {
      fn();
      const t0 = now();
      for (let i = 0; i < n; i += 1) fn();
      return round(((now() - t0) / n) * 1000, 1); // µs / 次
    };
    const replyUs = {};
    for (const chars of [500, 2000, 8000]) {
      const text = '山海司文档问答。'.repeat(Math.ceil(chars / 8)).slice(0, chars);
      replyUs[`${chars}字`] = timeIt(() => mod.replyHtml(text), 2000);
    }
    const pageUs = {};
    const htmlBytes = {};
    for (const turns of [1, 10, 20]) {
      const model = {
        conversation: { conversationId: 'c', agentId: 'chat-a', title: null, createdAt: new Date().toISOString(), lastTurnAt: null },
        turns: Array.from({ length: turns }, (_, i) => ({
          turn: { turnId: `t${i}`, turnNo: i + 1, taskId: `k${i}`, agentId: 'chat-a', userMessage: '问题', taskStatus: 'succeeded', createdAt: new Date().toISOString(), terminalFailureClass: null, cancelReason: null, approval: null },
          entries: [{ key: 'r', eventId: `e${i}`, timestamp: new Date().toISOString(), kind: 'reply', text: '山海司文档问答。'.repeat(250) }],
          approval: null, streamError: null, fallbackPolling: false, feedback: null, lastTraceAt: null, logFile: null, resuming: null, disconnected: false, zombie: false,
        })),
        bootstrap: { defaultAgentId: 'chat-a', agents: [{ agentId: 'chat-a', versionId: 'v', version: 1 }], providerName: 'demo', demo: true, busy: false, hasPendingQueue: false },
        draft: '',
        feedback: null,
        error: null,
        showSchedule: false,
        now: Date.now(),
      };
      htmlBytes[`${turns}轮`] = Buffer.byteLength(mod.chatConversationPageHtml(model));
      pageUs[`${turns}轮×2000字`] = timeIt(() => mod.chatConversationPageHtml(model), 200);
    }
    check('B 前端纯函数可调用（replyHtml 输出含转义后的正文）', mod.replyHtml('<b>&').includes('&lt;b&gt;&amp;'), 'esc() 生效');
    out.sections.B = { note: '仅字符串生成（esbuild 内存打包 src/portal/ui/chatView.ts）；浏览器 innerHTML 解析 / 重排未测', replyHtmlUs: replyUs, pageHtmlUs: pageUs, pageHtmlBytes: htmlBytes };
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const failed = checks.filter((c) => !c.ok).length;
out.checks = checks;
out.failed = failed;
if (process.argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
} else {
  process.stdout.write(`8B-0 探针③（合成输入）· 断言 ${checks.length} · 失败 ${failed}\n`);
  for (const c of checks) process.stdout.write(`${c.ok ? 'PASS' : 'FAIL'}  ${c.id}  ${c.detail}\n`);
  const a = out.sections.A1;
  process.stdout.write(`\nA1 令牌速率：${a.written} 片 / ${a.ticks} 拍（有数据 ${a.ticksWithData} 拍）· 每拍尾读中位 ${a.readMsMedian}ms（最大 ${a.readMsMax}ms）· 每拍增量行中位 ${a.deltaLinesPerTickMedian} · 写入→读出滞后中位 ${a.lagMsMedian}ms（最大 ${a.lagMsMax}ms）\n`);
  const b = out.sections.A2;
  process.stdout.write(`A2 突发：2000 行单拍读 ${b.readMs}ms + 解析拼接 ${b.parseMs}ms · 每片一帧 = ${b.perLineFrameCount} 帧 / ${b.perLineBytesTotal} 字节；合并一帧 = ${b.coalescedFrameBytes} 字节（需按 ${out.frameMaxBytes} 字节上限切 ${b.coalescedFrameCount} 帧）\n`);
  const e = out.sections.A5;
  process.stdout.write(`A5 积压：${(e.fileBytes / 1048576).toFixed(1)}MB / ${e.lines} 行 → ${e.ticks} 拍排空（≈ ${(e.ticks * out.tickMs / 1000).toFixed(1)}s）\n`);
  const fe = out.sections.B;
  process.stdout.write(`B 前端字符串生成：replyHtml ${JSON.stringify(fe.replyHtmlUs)} µs/次 · 会话页 ${JSON.stringify(fe.pageHtmlUs)} µs/次 · 页面体积 ${JSON.stringify(fe.pageHtmlBytes)} 字节\n`);
}
process.exitCode = failed === 0 ? 0 : 1;
