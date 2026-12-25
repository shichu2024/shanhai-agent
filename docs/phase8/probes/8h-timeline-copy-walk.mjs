#!/usr/bin/env node
// TASK-484（8H）浏览器走查：对话时间线的失败文案（Edge 无头 + CDP），dist / tsx 双形态。
// 用法：node 8h-timeline-copy-walk.mjs <repoRoot> <dist|tsx> <outDir>
//   dist 形态：<repoRoot> 下 node dist/cli.js …（前置 npm run build 与 npm run build:portal）
//   tsx  形态：<repoRoot> 下 npx tsx src/cli.ts …（直接跑源码）
// 退出码：0 = 全部检查通过；1 = 存在未通过检查（走查发现）；2 = 前置缺失或流程中断。
// 场景（演示模式；夹具 walk-failing-demo 的输出缺少必填字段，每次都以 Model(schema_violation) 失败）：
//   H-1 时间线的失败标记与卡片的失败说明是同一句话：类别短语 + 括号内的具体说明，不再是只给类别的旧文案；
//   H-2 失败的调用条目以白话说明开头，其后保留服务端消息与重试提示，条目里不出现子类名；
//   H-5 失败回合卡片右上角的状态说明为「回合失败」（8I，TASK-487）；
//   截图：失败标记、失败的调用条目各一张单行截图（wp484-att-8h-failure-marker.png、wp484-att-8h-failed-call-entry.png），
//         另附整张回合卡片（wp484-att-8h-failed-turn.png）。
// 只回收本脚本拉起的门户进程树与 CDP 端口占用者；临时目录用完即删。不改 src / specs / tests。
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [REPO, FORM, OUT_DIR] = process.argv.slice(2);
const checks = [];
const log = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
function check(name, ok, evidence) {
  checks.push({ name, ok });
  log({ check: name, ok, ...(evidence === undefined ? {} : { evidence }) });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(desc, fn, timeoutMs, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`等待超时：${desc}（${timeoutMs}ms）`);
    await sleep(intervalMs);
  }
}
async function freePort() {
  return new Promise((resolveP) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolveP(p)); });
  });
}
const BY = 'walk-t484';
const SPEC = join(REPO, 'docs', 'phase8', 'probes', 'specs', 'walk-failing-demo.json');
/** 期望文案（与界面文案表逐字一致；走查脚本不 import 源码，dist / tsx 两种形态共用） */
const MARKER = '模型调用失败（输出与约定格式不符）';
const CALL_LEAD = '输出与约定格式不符：';
const RETRY = '（将重试）';
const TURN_STATUS_FAILED = '回合失败';

mkdirSync(OUT_DIR, { recursive: true });
const TOKEN = randomBytes(24).toString('hex');
const dataDir = mkdtempSync(join(tmpdir(), 'shanhai-w8h-data-'));
const profile = mkdtempSync(join(tmpdir(), 'shanhai-w8h-edge-'));
const edgeTmp = join(profile, 'tmp');
const PORT = await freePort();
const CDP_PORT = await freePort();
const ENV = { ...process.env, SHANHAI_CONFIG: join(dataDir, 'config.json'), SHANHAI_DATA_DIR: dataDir, SHANHAI_PORTAL_TOKEN: TOKEN };
delete ENV.SHANHAI_PORTAL_PORT;
const cliArgs = (args) => (FORM === 'tsx' ? ['tsx', 'src/cli.ts', ...args] : [join(REPO, 'dist', 'cli.js'), ...args]);
const SHELL = FORM === 'tsx';
function runCli(args) {
  return SHELL
    ? spawnSync('npx', cliArgs(args), { cwd: REPO, env: ENV, encoding: 'utf8', timeout: 180000, shell: true })
    : spawnSync(process.execPath, cliArgs(args), { cwd: REPO, env: ENV, encoding: 'utf8', timeout: 180000 });
}
let portal = null;
let ws = null;
let fatal = null;
const startPortal = () => {
  portal = SHELL
    ? spawn('npx', cliArgs(['portal', '--port', String(PORT), '--dataDir', dataDir, '--no-open']), { cwd: REPO, env: ENV, stdio: 'ignore', shell: true })
    : spawn(process.execPath, cliArgs(['portal', '--port', String(PORT), '--dataDir', dataDir, '--no-open']), { cwd: REPO, env: ENV, stdio: 'ignore' });
};
/** 只回收本脚本拉起的门户：按监听端口定位进程树；tsx 形态 portal.pid 是 npx 外壳，另行回收 */
function stopPortal() {
  const owners = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(`127.0.0.1:${PORT} `) && l.includes('LISTENING'));
  for (const pid of new Set(owners.map((l) => l.trim().split(/\s+/).pop()))) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  if (portal !== null && portal.pid !== undefined && portal.exitCode === null) spawnSync('taskkill', ['/pid', String(portal.pid), '/T', '/F'], { stdio: 'ignore' });
  portal = null;
}

function pageHook() {
  window.confirm = () => true;
}

try {
  if (!REPO || !['dist', 'tsx'].includes(FORM) || !OUT_DIR) throw new Error('用法：8h-timeline-copy-walk.mjs <repoRoot> <dist|tsx> <outDir>');
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ providers: { demo: { models: ['demo-chat'] } } }));
  const agentId = 'walk-failing-demo';
  const reg = runCli(['agent', 'register', SPEC, '--by', BY]);
  const versionId = JSON.parse(reg.stdout || '{}')?.versionId;
  if (reg.status !== 0 || !versionId) throw new Error(`agent register ${agentId} 失败：${reg.stderr.slice(0, 300)}`);
  const rel = runCli(['agent', 'release', agentId, versionId, '--by', BY]);
  if (rel.status !== 0) throw new Error(`agent release ${agentId} 失败：${rel.stderr.slice(0, 300)}`);
  startPortal();

  const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
  if (!EDGE) throw new Error('未找到 Edge');
  // Edge 子进程的 TEMP/TMP 指向 profile 子目录（无头启动副产物不落在 %TEMP% 根）
  mkdirSync(edgeTmp, { recursive: true });
  spawn(EDGE, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1280,1000', 'about:blank'], { stdio: 'ignore', env: { ...process.env, TEMP: edgeTmp, TMP: edgeTmp } });
  let msgId = 0;
  const pending = new Map();
  const consoleErrors = [];
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++msgId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evalJs(expression) {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`evaluate 失败：${JSON.stringify(r.exceptionDetails).slice(0, 300)}\n@${expression.slice(0, 200)}`);
    return r.result.value;
  }
  /** 截取页面上一个元素所在的横条（整行宽度，留边距）；元素先滚动到视口中间 */
  async function shotRow(name, selector) {
    await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el !== null) el.scrollIntoView({ block: 'center' }); return true; })()`);
    await sleep(400);
    const rect = await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el === null) return null; const r = el.getBoundingClientRect(); return { x: Math.max(0, r.left - 16), y: Math.max(0, r.top - 10 + window.scrollY), width: r.width + 32, height: r.height + 20 }; })()`);
    if (rect === null) throw new Error(`截图目标不存在：${selector}`);
    const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { ...rect, scale: 2 } });
    writeFileSync(join(OUT_DIR, `${name}.png`), Buffer.from(r.data, 'base64'));
  }
  const BASE = `http://127.0.0.1:${PORT}`;
  const api = async (path) => {
    const r = await fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    return r.json();
  };
  await waitFor('门户就绪', async () => (await fetch(`${BASE}/api/health`).catch(() => null)) !== null, 180000, 250);
  const target = await waitFor('CDP target', async () => (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).find((t) => t.type === 'page'));
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
      return;
    }
    if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'assert')) consoleErrors.push(`console.${m.params.type}: ${m.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 200)}`);
    else if (m.method === 'Runtime.exceptionThrown') consoleErrors.push(`exception: ${(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text ?? '').slice(0, 200)}`);
    else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') consoleErrors.push(`log.${m.params.entry.source}: ${String(m.params.entry.text ?? '').slice(0, 200)} ${m.params.entry.url ?? ''}`);
  });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageHook.toString()})()` });
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });

  // ---------- 页面读取与操作 ----------
  const LAST_TURN = `[...document.querySelectorAll('.chat-turn')].pop()`;
  /** 最近一张回合卡片在时间线上的呈现：失败说明、标记、模型条目、工具卡片，以及整张卡片的文字 */
  const turnState = () => evalJs(`(() => { const t = ${LAST_TURN}; if (t === undefined || t === null) return null; return {
    badge: t.querySelector('.chat-turn__head [class*="badge--status-"]')?.className ?? '',
    cardFailure: t.querySelector('.chat-turn__failure')?.textContent ?? null,
    markers: [...t.querySelectorAll('.timeline__item--marker .timeline__label')].map((n) => n.textContent),
    callEntries: [...t.querySelectorAll('.model-entry .timeline__label')].map((n) => n.textContent),
    toolCards: [...t.querySelectorAll('details.tool-card > summary')].map((n) => n.textContent),
    text: t.textContent,
  }; })()`);
  const turnFailed = () => evalJs(`${LAST_TURN}?.querySelector('.chat-turn__head [class*="badge--status-failed"]') !== null && ${LAST_TURN}?.querySelector('.chat-turn__failure') !== null`);
  const conversationId = () => evalJs(`location.hash.split('/').pop()`);
  const openChatHome = async (id) => {
    await send('Page.navigate', { url: `${BASE}/#/chat` });
    await waitFor('对话首页渲染', () => evalJs(`document.querySelector('textarea[data-field="draft"]') !== null`), 30000);
    const picked = await evalJs(`(() => { const s = document.querySelector('select[data-field="agent"]'); s.value = ${JSON.stringify(id)}; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`);
    if (picked !== id) throw new Error(`对话首页未选中指定 Agent（期望 ${id}，实际 ${String(picked)}）`);
    await sleep(400);
  };
  const sendText = (text) => evalJs(`(() => { const t = document.querySelector('textarea[data-field="draft"]'); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('form[data-chat-form="send"]').requestSubmit(); return true; })()`);
  /** 流式期间页面重绘很快：记录内容区每次变化后模型条目出现过的不同文案（用于观察「（将重试）」这类中间状态） */
  const watchEntries = () => evalJs(`(() => { window.__w8h = []; const seen = new Set(); const record = () => { for (const n of document.querySelectorAll('.model-entry .timeline__label')) { const t = n.textContent; if (!seen.has(t)) { seen.add(t); window.__w8h.push(t); } } };
    new MutationObserver(record).observe(document.getElementById('view'), { subtree: true, childList: true, characterData: true }); record(); return true; })()`);
  const seenEntries = () => evalJs('window.__w8h ?? []');
  async function section(name, fn) {
    try {
      await fn();
    } catch (err) {
      check(`${name}（流程中断，按未通过记录）`, false, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ---------- 入口：Token 送达 ----------
  await send('Page.navigate', { url: `${BASE}/#token=${TOKEN}` });
  await waitFor('Token fragment 消费', () => evalJs(`sessionStorage.getItem('shanhai-portal-token') === ${JSON.stringify(TOKEN)} && location.hash === ''`), 30000);

  // ================= 一次失败的回合 =================
  await openChatHome('walk-failing-demo');
  await watchEntries();
  await sendText('走查：这次回复会因输出缺少字段而失败');

  let state = null;
  let failureClass = null;
  let attempts = [];
  await section('H', async () => {
    await waitFor('回合失败并显示失败说明', turnFailed, 180000);
    await sleep(1200); // 时间线条目读回后页面重绘稳定
    state = await turnState();
    const detail = await api(`/api/chat/conversations/${encodeURIComponent(await conversationId())}`);
    const taskId = (detail?.turns ?? []).slice(-1)[0]?.taskId;
    const task = typeof taskId === 'string' ? await api(`/api/tasks/${encodeURIComponent(taskId)}`) : null;
    failureClass = task?.task?.terminalFailureClass ?? task?.terminalFailureClass ?? null;
    const events = typeof taskId === 'string' ? await api(`/api/tasks/${encodeURIComponent(taskId)}/events`) : [];
    attempts = (Array.isArray(events) ? events : []).filter((e) => e?.eventType === 'attempt_failed' && e.callKind === 'model');
  });

  // 8I（TASK-487）：失败回合卡片右上角的状态说明应是中文；文案表补登记终态之前这里显示的是英文状态名
  await section('H-5', async () => {
    const statusText = await evalJs(`${LAST_TURN}?.querySelector('.chat-turn__status')?.textContent ?? null`);
    check('H-5 回合卡片右上角的状态说明为「回合失败」，与「失败」徽章同为中文，不是英文状态名', statusText === TURN_STATUS_FAILED, { statusText });
  });

  await section('H-1', async () => {
    check('H-1 失败标记：时间线上的失败标记与卡片的失败说明逐字相同，为「类别（具体说明）」，不含内部标识',
      state !== null && state.badge.includes('badge--status-failed') && state.cardFailure === MARKER && state.markers.length === 1 && state.markers[0] === MARKER
      && failureClass === 'Model(schema_violation)',
      { marker: state?.markers ?? null, cardFailure: state?.cardFailure ?? null, failureClass, badge: state?.badge ?? '' });
    await shotRow('wp484-att-8h-failure-marker', '.chat-turn .timeline__item--marker');
  });

  await section('H-2', async () => {
    // 时间线按调用归并：同一次调用（callNo）的多次尝试合成一条，说明取最后一次尝试
    const callNos = [...new Set(attempts.map((e) => e.callNo))];
    const lastAttempt = (callNo) => attempts.filter((e) => e.callNo === callNo).slice(-1)[0];
    const expectedEntries = callNos.map((c) => `失败：${CALL_LEAD}${lastAttempt(c).message}${lastAttempt(c).willRetry === true ? RETRY : ''}`);
    const entries = state?.callEntries ?? [];
    check('H-2 失败的调用条目：每个条目以白话说明开头，其后是服务端消息与重试提示；条目数与 Trace 里失败的模型调用数（按 callNo 计）一致',
      attempts.length > 0 && entries.length === expectedEntries.length && entries.every((text, i) => text.endsWith(expectedEntries[i])),
      { callEntries: entries, expectedEntries, attempts: attempts.map((e) => ({ callNo: e.callNo, attemptNo: e.attemptNo, subClass: e.subClass, willRetry: e.willRetry })) });
    const seen = await seenEntries();
    check('H-3 重试提示：任务终局失败，条目显示的是最后一次尝试，不带「（将重试）」；此前各次尝试在 Trace 里标记为会重试',
      attempts.length > 1 && entries.length === expectedEntries.length && entries.every((text) => !text.endsWith(RETRY))
      && attempts.slice(0, -1).every((e) => e.willRetry === true) && attempts.slice(-1)[0].willRetry === false,
      { retryFlags: attempts.map((e) => e.willRetry), seenDuringStream: seen });
    await shotRow('wp484-att-8h-failed-call-entry', '.chat-turn .model-entry');
  });

  await section('H-4', async () => {
    check('H-4 回合卡片内不出现子类名与类别写法，也不出现只给类别的旧文案',
      state !== null && !/[A-Za-z]+_[A-Za-z_]+|[A-Za-z]+\([A-Za-z_]+\)/.test(state.text) && !state.text.includes('已被恢复机制标记为失败'),
      { toolCards: state?.toolCards ?? [] });
    // 整张回合卡片（标记与失败条目同框），作为两张单行截图的上下文
    await shotRow('wp484-att-8h-failed-turn', '.chat-turn');
  });

  // ---------- 全程：控制台 / 页面错误条 ----------
  const networkErrors = consoleErrors.filter((e) => e.startsWith('log.network'));
  const jsErrors = consoleErrors.filter((e) => !e.startsWith('log.network'));
  const errorStates = await evalJs(`[...document.querySelectorAll('.error-state__message')].map((n) => n.textContent)`);
  check('Z-1 走查结束时页面没有整页错误条（error-state）', errorStates.length === 0, { errorStates });
  check('Z-2 走查全程浏览器控制台零 JS 错误 / 未捕获异常（网络层条目单列）', jsErrors.length === 0, { jsErrors: jsErrors.length, network: networkErrors.length, jsSample: jsErrors.slice(0, 8), networkSample: networkErrors.slice(0, 8) });
} catch (err) {
  fatal = err instanceof Error ? err.message : String(err);
  log({ fatal });
} finally {
  try { ws?.close(); } catch { /* 已关闭 */ }
  // 只回收 CDP 端口占用者（不按映像名杀 msedge）
  const owners = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(`127.0.0.1:${CDP_PORT} `) && l.includes('LISTENING'));
  for (const pid of new Set(owners.map((l) => l.trim().split(/\s+/).pop()))) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  stopPortal();
  await sleep(800);
  for (const dir of [dataDir, profile]) {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try { rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(500); if (attempt === 11) log({ cleanup: '临时目录未能删除（句柄占用）', dir }); }
    }
  }
}
const failed = checks.filter((c) => !c.ok);
log({ summary: { form: FORM, total: checks.length, passed: checks.length - failed.length, failed: failed.map((c) => c.name) } });
process.exit(fatal !== null ? 2 : failed.length > 0 ? 1 : 0);
