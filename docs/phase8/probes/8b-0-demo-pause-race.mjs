#!/usr/bin/env node
// 第八阶段 8B-0（TASK-441）探针 ④：回合到达 paused 前后审批行的可见性时序（TASK-438 遗留项 O-2）与
// 旧接口排队续跑后的回合投影（O-1）——演示提供方（demo-chat）经公开 HTTP / SSE 接口实测。
//
// 性质：本机集成探针——在系统临时目录起一套独立数据目录，注册发布 specs/chat-assistant-demo.json 与
// specs/chat-worker-demo.json，启动真实门户进程（node dist/cli.js portal），只经 /api/chat/*、/api/approvals、
// /api/tasks/* 公开端点操作。不访问外部端点、不改 src、不写仓库目录（临时目录用完即删）。
// 注意：演示提供方回复为样例，本探针只回答「时序」问题，不构成真实模型（L-4）证据。
//
// 前置：先执行 npm run build（生成本地 dist/；dist 不入库）。
// 用法：node docs/phase8/probes/8b-0-demo-pause-race.mjs [--rounds 12] [--json]
// 退出码：0 = 全部轮次完成；1 = 存在未到达 paused / 审批行始终不可见等异常轮次；2 = 前置缺失或门户未能启动。

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');
const distCli = resolve(repoRoot, 'dist', 'cli.js');

const argv = process.argv.slice(2);
const rounds = Math.max(1, Number(argv[argv.indexOf('--rounds') + 1] ?? 12) || 12);
const round = (n, d = 1) => Number(n.toFixed(d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let portal = null;
const portalOut = [];
const dataDir = mkdtempSync(join(tmpdir(), 'shanhai-8b0-pause-'));
const token = randomBytes(24).toString('hex'); // 仅本次运行的本机门户令牌（随机、临时、不落盘到仓库）
const ENV = { ...process.env, SHANHAI_CONFIG: join(dataDir, 'config.json'), SHANHAI_DATA_DIR: dataDir, SHANHAI_PORTAL_TOKEN: token };
delete ENV.SHANHAI_PORTAL_PORT;
let PORT = 0;

function fail2(msg) {
  process.stdout.write(`${msg}\n`);
  process.exit(2);
}

function api(method, path, body) {
  return new Promise((resolveP, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: PORT, method, path, agent: false, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolveP({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(body === undefined ? '' : JSON.stringify(body));
  });
}
const json = async (method, path, body) => {
  const r = await api(method, path, body);
  let parsed = null;
  try {
    parsed = JSON.parse(r.body);
  } catch {
    parsed = null;
  }
  return { status: r.status, body: parsed, raw: r.body };
};

/** 订阅回合 SSE；返回句柄：frames（已收帧）、waitDone()、close() */
function openStream(conversationId, turnId) {
  const frames = [];
  let buffer = '';
  let doneResolve;
  const doneP = new Promise((r) => { doneResolve = r; });
  const startedAt = performance.now();
  const req = http.request(
    { host: '127.0.0.1', port: PORT, method: 'GET', path: `/api/chat/conversations/${encodeURIComponent(conversationId)}/turns/${encodeURIComponent(turnId)}/stream`, agent: false, headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' } },
    (res) => {
      res.on('data', (c) => {
        buffer += c.toString('utf8');
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let event = 'message';
          let data = '';
          for (const line of raw.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (event === 'message' && data === '') continue; // 注释心跳
          let payload = null;
          try {
            payload = JSON.parse(data);
          } catch {
            payload = data;
          }
          frames.push({ event, payload, atMs: round(performance.now() - startedAt) });
          if (event === 'done' || event === 'error') doneResolve(frames[frames.length - 1]);
        }
      });
    },
  );
  req.on('error', () => {});
  req.end();
  return { frames, waitDone: () => doneP, close: () => req.destroy() };
}

function runCli(args) {
  const res = spawnSync(process.execPath, [distCli, ...args], { cwd: repoRoot, env: ENV, encoding: 'utf8', timeout: 120000 });
  return { code: res.status, out: res.stdout ?? '', err: res.stderr ?? '' };
}

async function freePort() {
  return new Promise((resolveP, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolveP(p));
    });
  });
}

async function waitFor(desc, fn, timeoutMs, intervalMs = 100) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (performance.now() > deadline) throw new Error(`等待超时：${desc}（${timeoutMs}ms）`);
    await sleep(intervalMs);
  }
}

function killPortal() {
  if (!portal || portal.pid === undefined || portal.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(portal.pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try {
      portal.kill('SIGTERM');
    } catch {
      /* 已退出 */
    }
  }
}

const summary = { provider: 'demo-chat（演示提供方，非真实模型）', rounds, pausedReached: 0, harnessErrors: [], o2: { sseDoneFrames: 0, approvalRequestedBeforeDone: 0, doneWithoutApprovalRequested: 0, afterDonePendingHit: 0, afterDonePendingMiss: 0, afterDoneAllHit: 0, afterDoneAllMiss: 0, afterDoneDetailApprovalHit: 0, afterDoneDetailApprovalMiss: 0, afterDoneEventsHit: 0, afterDoneEventsMiss: 0, onPausedPollHit: 0, onPausedPollMiss: 0, missDelaysMs: [] }, o1: null, perRound: [] };
const problems = [];
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

try {
  if (!distCli) fail2('前置缺失');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ providers: { demo: { models: ['demo-chat'] } } }));

  // ---------- 1. 注册发布两个演示 Agent ----------
  for (const spec of ['chat-worker-demo', 'chat-assistant-demo']) {
    const reg = runCli(['agent', 'register', resolve(repoRoot, 'specs', `${spec}.json`), '--by', 'probe-8b0']);
    const versionId = JSON.parse(reg.out || '{}')?.versionId;
    if (reg.code !== 0 || !versionId) fail2(`agent register ${spec} 失败：exit=${reg.code} ${reg.err.slice(0, 200)}`);
    const rel = runCli(['agent', 'release', spec, versionId, '--by', 'probe-8b0']);
    if (rel.code !== 0) fail2(`agent release ${spec} 失败：exit=${rel.code} ${rel.err.slice(0, 200)}`);
  }

  // ---------- 2. 启动门户（真实常驻进程；只回收本探针拉起的子进程）----------
  PORT = await freePort();
  portal = spawn(process.execPath, [distCli, 'portal', '--port', String(PORT), '--dataDir', dataDir, '--no-open'], { cwd: repoRoot, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  portal.stdout.on('data', (c) => portalOut.push(String(c)));
  portal.stderr.on('data', (c) => portalOut.push(String(c)));
  let ready = false;
  const readyDeadline = performance.now() + 60000;
  while (!ready && performance.now() < readyDeadline) {
    const boot = await json('GET', '/api/chat/bootstrap').catch(() => null);
    if (boot?.status === 200 && boot.body?.provider?.demo === true) ready = true;
    else await sleep(250);
  }
  if (!ready) fail2(`门户未就绪：${portalOut.join('').slice(-400)}`);

  const hasRow = (list, taskId) => Array.isArray(list) && list.some((r) => r.taskId === taskId);

  // ---------- 3. O-2：N 轮「委托 → L3 挂起」，在 paused 可见的各个时刻查审批行 ----------
  for (let i = 0; i < rounds; i += 1) {
    const rec = { round: i + 1 };
    try {
      const t0 = performance.now();
      const post = await json('POST', '/api/chat/messages', { text: `请委托 chat-worker-demo 处理：列出文档（第 ${i + 1} 轮）`, agentId: 'chat-assistant-demo' });
      if (post.status !== 202) throw new Error(`POST /api/chat/messages → ${post.status} ${post.raw.slice(0, 200)}`);
      const { conversationId, turnId, taskId } = post.body;
      rec.taskId = taskId;
      const stream = openStream(conversationId, turnId);

      // 3a. 轮询任务状态：首次观察到 paused 的那一刻立即查审批列表（pending=true）
      const polling = (async () => {
        for (;;) {
          const t = await json('GET', `/api/tasks/${taskId}`);
          if (t.body?.status === 'paused') {
            const at = performance.now();
            const pending = await json('GET', '/api/approvals?pending=true');
            rec.onPaused = { atMs: round(at - t0), pendingHit: hasRow(pending.body, taskId), pendingStatus: pending.status };
            return;
          }
          if (TERMINAL.has(t.body?.status)) {
            rec.onPaused = { terminalInstead: t.body?.status };
            return;
          }
          await sleep(15);
        }
      })();

      // 3b. SSE：等 done 帧，核对 approval_requested 是否先于 done 到达本连接；done 后立即再查一次
      const doneFrame = await Promise.race([stream.waitDone(), sleep(60000).then(() => null)]);
      if (doneFrame === null) throw new Error('SSE 60s 内未收到 done');
      stream.close();
      const types = stream.frames.filter((f) => f.event === 'trace').map((f) => f.payload?.eventType);
      rec.sse = { doneAtMs: doneFrame.atMs, doneStatus: doneFrame.payload?.taskStatus, traceEvents: types.length, approvalRequestedBeforeDone: types.includes('approval_requested'), taskPausedBeforeDone: types.includes('task_paused') };
      const after = async () => {
        const pending = await json('GET', '/api/approvals?pending=true');
        const all = await json('GET', '/api/approvals');
        const detail = await json('GET', `/api/chat/conversations/${encodeURIComponent(conversationId)}`);
        const events = await json('GET', `/api/tasks/${taskId}/events`);
        const turn = detail.body?.turns?.find((x) => x.turnId === turnId);
        return {
          pendingHit: hasRow(pending.body, taskId),
          allHit: hasRow(all.body, taskId),
          detailApprovalHit: Boolean(turn?.approval),
          detailTaskStatus: turn?.taskStatus,
          eventsHit: Array.isArray(events.body) && events.body.some((e) => e.eventType === 'approval_requested'),
        };
      };
      if (doneFrame.payload?.taskStatus === 'paused') {
        rec.afterDone = await after();
        // 若有未命中：轮询到可见为止，记录延迟
        if (Object.values(rec.afterDone).some((v) => v === false)) {
          const missAt = performance.now();
          rec.untilVisibleMs = round(await waitFor('审批行可见', async () => {
            const a = await after();
            return Object.values(a).every((v) => v !== false) ? performance.now() - missAt : null;
          }, 5000, 20).catch(() => -1));
        }
      }
      await polling;
      rec.paused = true;
      summary.pausedReached += 1;
      if (rec.onPaused?.terminalInstead || !rec.paused) problems.push(`第 ${i + 1} 轮未到达 paused：${JSON.stringify(rec.onPaused)}`);
      summary.o2.sseDoneFrames += 1;
      if (rec.sse.approvalRequestedBeforeDone) summary.o2.approvalRequestedBeforeDone += 1;
      else summary.o2.doneWithoutApprovalRequested += 1;
      if (rec.afterDone) {
        summary.o2.afterDonePendingHit += rec.afterDone.pendingHit ? 1 : 0;
        summary.o2.afterDonePendingMiss += rec.afterDone.pendingHit ? 0 : 1;
        summary.o2.afterDoneAllHit += rec.afterDone.allHit ? 1 : 0;
        summary.o2.afterDoneAllMiss += rec.afterDone.allHit ? 0 : 1;
        summary.o2.afterDoneDetailApprovalHit += rec.afterDone.detailApprovalHit ? 1 : 0;
        summary.o2.afterDoneDetailApprovalMiss += rec.afterDone.detailApprovalHit ? 0 : 1;
        summary.o2.afterDoneEventsHit += rec.afterDone.eventsHit ? 1 : 0;
        summary.o2.afterDoneEventsMiss += rec.afterDone.eventsHit ? 0 : 1;
        if (rec.untilVisibleMs !== undefined) summary.o2.missDelaysMs.push(rec.untilVisibleMs);
      }
      if (rec.onPaused?.pendingHit === true) summary.o2.onPausedPollHit += 1;
      else if (rec.onPaused?.pendingHit === false) summary.o2.onPausedPollMiss += 1;
      rec.totalMs = round(performance.now() - t0);
    } catch (err) {
      rec.error = err instanceof Error ? err.message : String(err);
      summary.harnessErrors.push(`第 ${i + 1} 轮：${rec.error}`);
      problems.push(rec.error);
    }
    summary.perRound.push(rec);
  }

  // ---------- 4. O-1：旧接口排队续跑（queued:true）后，回合投影仍为「paused + 已批准」 ----------
  {
    const pausedTurn = summary.perRound.find((r) => r.paused && r.taskId && r.afterDone?.pendingHit);
    if (pausedTurn) {
      const approvals = await json('GET', '/api/approvals?pending=true');
      const row = approvals.body.find((r) => r.taskId === pausedTurn.taskId);
      const approve = await json('POST', `/api/approvals/${row.requestId}/approve`, {});
      const t0 = performance.now();
      const other = await json('POST', '/api/chat/messages', { text: '你好，请简单介绍你自己。', agentId: 'chat-assistant-demo' }); // 占用执行槽位
      const resume = await json('POST', `/api/tasks/${pausedTurn.taskId}/resume`, {});
      const conv = await json('GET', `/api/chat/conversations?limit=50`);
      let detailTurn = null;
      for (const c of conv.body?.conversations ?? []) {
        const d = await json('GET', `/api/chat/conversations/${encodeURIComponent(c.conversationId)}`);
        const t = d.body?.turns?.find((x) => x.taskId === pausedTurn.taskId);
        if (t) { detailTurn = t; break; }
      }
      const boot = await json('GET', '/api/chat/bootstrap');
      const task = await json('GET', `/api/tasks/${pausedTurn.taskId}`);
      summary.o1 = {
        approveStatus: approve.status,
        resumeStatus: resume.status,
        resumeBody: resume.body ? { ok: resume.body.ok, queued: resume.body.queued, pid: resume.body.pid ?? null } : resume.raw.slice(0, 200),
        turnProjectionRightAfter: detailTurn ? { taskStatus: detailTurn.taskStatus, approvalDecision: detailTurn.approval?.decision ?? null } : null,
        taskStatusRightAfter: task.body?.status,
        bootstrapRightAfter: { busy: boot.body?.busy, hasPendingQueue: boot.body?.hasPendingQueue },
        elapsedMs: round(performance.now() - t0),
      };
      // 等排队续跑真正派发并结束（槽位释放后），避免遗留子进程
      await waitFor('排队续跑派发', async () => (await json('GET', `/api/tasks/${pausedTurn.taskId}`)).body?.status !== 'paused', 60000, 200).catch(() => {});
      summary.o1.taskStatusAfterDispatch = (await json('GET', `/api/tasks/${pausedTurn.taskId}`)).body?.status;
      summary.o1.otherTurnFinalStatus = (await json('GET', `/api/tasks/${other.body?.taskId}`)).body?.status;
    } else {
      summary.o1 = { skipped: '没有可用于 O-1 的已挂起回合' };
    }
  }
} catch (err) {
  problems.push(`探针异常：${err instanceof Error ? err.message : String(err)}`);
} finally {
  killPortal();
}

const failed = problems.length;
if (argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify({ synthetic: false, provider: 'demo', ...summary, problems, node: process.version, platform: process.platform }, null, 2)}\n`);
} else {
  const o = summary.o2;
  process.stdout.write(`8B-0 探针④（演示提供方 · 本机门户）· ${rounds} 轮 · 到达 paused ${summary.pausedReached} · 异常 ${failed}\n`);
  for (const r of summary.perRound) {
    process.stdout.write(`  第 ${r.round} 轮：${r.error ?? `paused@${r.onPaused?.atMs}ms · SSE done@${r.sse?.doneAtMs}ms（${r.sse?.doneStatus}）· approval_requested 先于 done=${r.sse?.approvalRequestedBeforeDone} · done 后立即查：pending=${r.afterDone?.pendingHit} 全量=${r.afterDone?.allHit} 会话详情=${r.afterDone?.detailApprovalHit} 事件链=${r.afterDone?.eventsHit}${r.untilVisibleMs !== undefined ? ` · 轮询至可见 ${r.untilVisibleMs}ms` : ''} · 轮询见 paused 时查 pending=${r.onPaused?.pendingHit}`}\n`);
  }
  process.stdout.write(`\nO-2 汇总：approval_requested 先于 done ${o.approvalRequestedBeforeDone}/${o.sseDoneFrames} · done 后立即查未命中：pending ${o.afterDonePendingMiss} / 全量 ${o.afterDoneAllMiss} / 会话详情审批字段 ${o.afterDoneDetailApprovalMiss} / 事件链 ${o.afterDoneEventsMiss} · 轮询见 paused 时查未命中 ${o.onPausedPollMiss}${o.missDelaysMs.length ? ` · 未命中后到可见耗时 ${JSON.stringify(o.missDelaysMs)}ms` : ''}\n`);
  process.stdout.write(`O-1：${JSON.stringify(summary.o1)}\n`);
  for (const p of problems) process.stdout.write(`FAIL  ${p}\n`);
}
process.exitCode = failed === 0 ? 0 : 1;
