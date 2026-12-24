#!/usr/bin/env node
// TASK-479（8E）浏览器走查：运行中回合卡片的「已运行时长 / 最近事件时间」进度行（Edge 无头 + CDP），dist / tsx 双形态。
// 用法：node 8e-elapsed-walk.mjs <repoRoot> <dist|tsx> <outDir>
//   dist 形态：<repoRoot> 下 node dist/cli.js …（前置 npm run build）
//   tsx  形态：<repoRoot> 下 npx tsx src/cli.ts …（直接跑源码）
// 退出码：0 = 全部检查通过；1 = 存在未通过检查；2 = 前置缺失或流程中断。
// 构造说明：演示提供方即时返回，dist 形态下一轮对话从「排队中」到「已完成」不足 1 秒，浏览器里截不到运行中卡片；
//   L3 审批（含 task-delegate 委托）会把任务置为 paused 而不是 running，也构造不出运行中回合。
//   因此本脚本在自身进程内起一个只听回环地址的「延迟应答桩」（Anthropic 兼容 /v1/messages，每次应答前等待
//   STUB_DELAY_MS），经 providers.anthropic 配置接入：回合由真实任务子进程执行，running 状态、startedAt、
//   事件时间与收尾都是运行时真实落库，页面经真实的 SSE / 轮询读取——不直接改数据库。
//   互谈发言由独立的互谈卡片渲染（不是回合卡片），不在本脚本范围内。
// 只回收本脚本拉起的门户进程树与 CDP 端口占用者；临时目录用完即删。
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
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
const BY = 'walk-t479';
const SPECS = ['chat-assistant-demo'].map((s) => join(REPO, 'specs', `${s}.json`));
const STUB_DELAY_MS = 8000;
const STUB_TOKEN = 'walk-t479-local-stub';
const STUB_TOKEN_ENV = 'SHANHAI_W8E_STUB_TOKEN';
/** 进度行文案：已运行 <时长> · 最近事件 <YYYY-MM-DD HH:mm:ss>（尚无事件时中段为回合创建时间说明） */
const PROGRESS = `[...document.querySelectorAll('.chat-turn__progress')].map((n) => n.textContent)`;
const PROGRESS_RE = /^已运行 .+ · (最近事件 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}|尚无事件（显示回合创建时间）\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})$/;
const secondsOf = (text) => {
  const m = /^已运行 (?:(\d+) 天 (?:(\d+) 小时 )?)?(?:(\d+) 小时 )?(?:(\d+) 分 )?(\d+) 秒/.exec(text ?? '');
  return m === null ? NaN : Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 3600 + Number(m[4] ?? 0) * 60 + Number(m[5]);
};

mkdirSync(OUT_DIR, { recursive: true });
const TOKEN = randomBytes(24).toString('hex');
const dataDir = mkdtempSync(join(tmpdir(), 'shanhai-w8e-data-'));
const profile = mkdtempSync(join(tmpdir(), 'shanhai-w8e-edge-'));
const edgeTmp = join(profile, 'tmp');
const PORT = await freePort();
const CDP_PORT = await freePort();
const ENV = { ...process.env, SHANHAI_CONFIG: join(dataDir, 'config.json'), SHANHAI_DATA_DIR: dataDir, SHANHAI_PORTAL_TOKEN: TOKEN, [STUB_TOKEN_ENV]: STUB_TOKEN };
delete ENV.SHANHAI_PORTAL_PORT;
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete ENV[k];
const STUB_PORT = await freePort();
/** 延迟应答桩收到的请求记录（authOk = 请求头带的是配置注入的令牌；forced = 运行时强制调用的输出工具名） */
const stubRequests = [];
const stub = createServer((req, res) => {
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    const body = JSON.parse(raw);
    const forced = typeof body.tool_choice?.name === 'string' ? body.tool_choice.name : null;
    stubRequests.push({ model: body.model, forced, authOk: req.headers['x-api-key'] === STUB_TOKEN });
    const reply = { reply: '这是本地延迟应答桩的回复：模型调用等待了若干秒后才返回，用来观察运行中的回合卡片。' };
    const content = forced === null ? [{ type: 'text', text: JSON.stringify(reply) }] : [{ type: 'tool_use', id: 'toolu_walk_8e', name: forced, input: reply }];
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_walk_8e', type: 'message', role: 'assistant', model: body.model, content, stop_reason: forced === null ? 'end_turn' : 'tool_use', stop_sequence: null, usage: { input_tokens: 12, output_tokens: 12 } }));
    }, STUB_DELAY_MS);
  });
});
await new Promise((resolveP) => stub.listen(STUB_PORT, '127.0.0.1', resolveP));
const cliArgs = (args) => (FORM === 'tsx' ? ['tsx', 'src/cli.ts', ...args] : [join(REPO, 'dist', 'cli.js'), ...args]);
const SHELL = FORM === 'tsx';
function runCli(args) {
  return SHELL
    ? spawnSync('npx', cliArgs(args), { cwd: REPO, env: ENV, encoding: 'utf8', timeout: 180000, shell: true })
    : spawnSync(process.execPath, cliArgs(args), { cwd: REPO, env: ENV, encoding: 'utf8', timeout: 180000 });
}
let portal = null;
let ws = null;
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

/** 注入页面：确认框一律确认；禁用自动滚动（截图取整页）；统计在途的 500ms 定时器 */
function pageHook() {
  window.confirm = () => true;
  Element.prototype.scrollIntoView = function () {};
  window.__t500 = { active: 0, set: 0 };
  const origSet = window.setTimeout.bind(window);
  const origClear = window.clearTimeout.bind(window);
  const tickIds = new Set();
  window.setTimeout = (fn, ms, ...rest) => {
    const id = origSet(fn, ms, ...rest);
    if (ms === 500) { tickIds.add(id); window.__t500.active = tickIds.size; window.__t500.set += 1; origSet(() => { tickIds.delete(id); window.__t500.active = tickIds.size; }, ms); }
    return id;
  };
  window.clearTimeout = (id) => { tickIds.delete(id); window.__t500.active = tickIds.size; origClear(id); };
}

try {
  if (!REPO || !['dist', 'tsx'].includes(FORM) || !OUT_DIR) throw new Error('用法：8e-elapsed-walk.mjs <repoRoot> <dist|tsx> <outDir>');
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ providers: { anthropic: { baseUrl: `http://127.0.0.1:${STUB_PORT}`, authTokenEnv: STUB_TOKEN_ENV, models: ['demo-chat'] } } }));
  for (const spec of SPECS) {
    const agentId = spec.replace(/\\/g, '/').split('/').pop().replace(/\.json$/, '');
    const reg = runCli(['agent', 'register', spec, '--by', BY]);
    const versionId = JSON.parse(reg.stdout || '{}')?.versionId;
    if (reg.status !== 0 || !versionId) throw new Error(`agent register ${agentId} 失败：${reg.stderr.slice(0, 300)}`);
    const rel = runCli(['agent', 'release', agentId, versionId, '--by', BY]);
    if (rel.status !== 0) throw new Error(`agent release ${agentId} 失败：${rel.stderr.slice(0, 300)}`);
  }
  startPortal();

  const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
  if (!EDGE) throw new Error('未找到 Edge');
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
  async function shot(name) {
    const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    writeFileSync(join(OUT_DIR, `${name}.png`), Buffer.from(r.data, 'base64'));
  }
  const BASE = `http://127.0.0.1:${PORT}`;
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
  const lastTurn = () => `[...document.querySelectorAll('.chat-turn')].pop()`;
  const turnSettled = () => evalJs(`${lastTurn()}?.querySelector('.chat-turn__head [class*="badge--status-"]')?.className.includes('succeeded') === true && document.querySelector('.chat-turn [data-action]') === null`);
  const progressLines = () => evalJs(PROGRESS);
  const tickState = () => evalJs('window.__t500');
  const openChatHome = async (agentId) => {
    await send('Page.navigate', { url: `${BASE}/#/chat` });
    await waitFor('对话首页渲染', () => evalJs(`document.querySelector('textarea[data-field="draft"]') !== null`), 30000);
    const picked = await evalJs(`(() => { const s = document.querySelector('select[data-field="agent"]'); s.value = ${JSON.stringify(agentId)}; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`);
    if (picked !== agentId) throw new Error(`对话首页未选中指定 Agent（实际 ${String(picked)}）`);
    await sleep(400);
  };
  const sendText = (text) => evalJs(`(() => { const t = document.querySelector('textarea[data-field="draft"]'); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('form[data-chat-form="send"]').requestSubmit(); return true; })()`);
  // ---------- 入口：Token 送达 ----------
  await send('Page.navigate', { url: `${BASE}/#token=${TOKEN}` });
  await waitFor('Token fragment 消费', () => evalJs(`sessionStorage.getItem('shanhai-portal-token') === ${JSON.stringify(TOKEN)} && location.hash === ''`), 30000);

  // ① 已结束的回合不显示进度行
  await openChatHome('chat-assistant-demo');
  await sendText('你好，请介绍一下你能做什么');
  await waitFor('首条回合完成', turnSettled, 120000);
  await sleep(1200);
  const settledLines = await progressLines();
  const tickIdle = await tickState();
  check('已结束的回合卡片不显示进度行，且页面无在途的 500ms 刷新定时器',
    settledLines.length === 0 && tickIdle !== null && tickIdle !== undefined && tickIdle.active === 0, { progressLines: settledLines, tick: tickIdle });

  // ② 运行中回合显示进度行，且随时间刷新（模型调用由延迟应答桩拖住，回合在此期间保持 running）
  await sendText('你好，请介绍一下你能做什么');
  await waitFor('第二张回合卡片出现', () => evalJs(`document.querySelectorAll('.chat-turn').length === 2`), 60000, 30);
  const firstLine = await waitFor('运行中回合出现进度行', async () => (await progressLines()).find((t) => PROGRESS_RE.test(t)), 60000, 100);
  await sleep(1500);
  const runningLines = await progressLines();
  const secondLine = runningLines[0] ?? '';
  const runningCards = await evalJs(`[...document.querySelectorAll('.chat-turn')].filter((n) => n.querySelector('.chat-turn__head [class*="badge--status-"]')?.className.includes('running') === true).length`);
  const tickRunning = await tickState();
  check('运行中回合卡片恰有一条进度行，运行中卡片恰有一张', runningLines.length === 1 && runningCards === 1, { progressLines: runningLines, runningCards });
  check('进度行文案符合约定（已运行 … · 最近事件 … 或 尚无事件说明）', PROGRESS_RE.test(secondLine),
    { text: secondLine, form: secondLine.includes('尚无事件') ? '回合创建时间' : '最近事件' });
  check('已运行时长随时间刷新', PROGRESS_RE.test(firstLine) && secondsOf(secondLine) > secondsOf(firstLine), { first: firstLine, second: secondLine });
  check('运行期间页面有在途的 500ms 刷新定时器', tickRunning !== null && tickRunning !== undefined && tickRunning.active === 1 && tickRunning.set >= 2, { tick: tickRunning });
  check('回合由延迟应答桩经生产提供方适配器驱动（请求头携带配置注入的令牌）', stubRequests.length >= 1 && stubRequests.every((r) => r.authOk), { requests: stubRequests });
  await shot(`8e-running-turn-card-${FORM}`);

  // ③ 回合结束后进度行消失、定时器清理
  await waitFor('回合收尾', turnSettled, 120000);
  await sleep(1500);
  const afterLines = await progressLines();
  const tickAfter = await tickState();
  check('回合结束后进度行消失，500ms 刷新定时器已清理', afterLines.length === 0 && tickAfter !== null && tickAfter !== undefined && tickAfter.active === 0, { progressLines: afterLines, tick: tickAfter });
  await shot(`8e-turn-settled-${FORM}`);

  // ④ 离开会话页后不残留
  await sendText('你好，请介绍一下你能做什么');
  await waitFor('再次出现运行中回合', async () => (await progressLines()).length === 1, 60000, 100);
  await sleep(800);
  const beforeLeave = await tickState();
  await send('Page.navigate', { url: `${BASE}/#/tasks` });
  await waitFor('任务列表页渲染', () => evalJs(`location.hash === '#/tasks' && document.querySelector('.chat-turn') === null`), 30000);
  await sleep(1500);
  const leftLines = await progressLines();
  const tickLeft = await tickState();
  check('离开会话页后不残留进度行，500ms 刷新定时器已清理', leftLines.length === 0 && beforeLeave !== null && beforeLeave !== undefined && beforeLeave.active >= 1 && tickLeft !== null && tickLeft !== undefined && tickLeft.active === 0,
    { progressLines: leftLines, beforeLeave, afterLeave: tickLeft });

  check('控制台无脚本错误 / 异常', consoleErrors.filter((e) => !e.startsWith('log.')).length === 0, { consoleErrors });
} catch (err) {
  check('走查流程完成', false, { error: err instanceof Error ? err.message : String(err) });
} finally {
  try { ws?.close(); } catch { /* 已关闭 */ }
  stub.closeAllConnections();
  await new Promise((resolveP) => stub.close(resolveP));
  // 只回收 CDP 端口占用者（不按映像名杀 msedge）
  const owners = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(`127.0.0.1:${CDP_PORT} `) && l.includes('LISTENING'));
  for (const pid of new Set(owners.map((l) => l.trim().split(/\s+/).pop()))) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  stopPortal();
  await sleep(800);
  for (const dir of [dataDir, profile]) rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 });
}
const failed = checks.filter((c) => !c.ok);
log({ form: FORM, total: checks.length, passed: checks.length - failed.length, failed: failed.map((c) => c.name) });
process.exit(failed.length === 0 && checks.length >= 7 ? 0 : 1);
