#!/usr/bin/env node
// TASK-483（8G）浏览器走查：对话界面改进 D-1 / D-2 / D-5（Edge 无头 + CDP），dist / tsx 双形态。
// 用法：node 8g-ui-polish-walk.mjs <repoRoot> <dist|tsx> <outDir>
//   dist 形态：<repoRoot> 下 node dist/cli.js …（前置 npm run build）
//   tsx  形态：<repoRoot> 下 npx tsx src/cli.ts …（直接跑源码）
// 退出码：0 = 全部检查通过；1 = 存在未通过检查（走查发现）；2 = 前置缺失或流程中断。
// 场景：
//   D-1 失败发言卡片显示失败类别与具体说明（类别 + 括号内白话说明，不露出内部标识）；
//   D-2 发起互谈被准入拒绝时，反馈条 = 服务端给出的原因 + 句号 + 被拒的参与者与工具（完整文案逐字比对）；
//   D-5 图标：页面引用 /favicon.svg，请求返回 200 + image/svg+xml。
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
const BY = 'walk-t483';
const SPECS = [
  ...['chat-moderator-demo', 'chat-panelist-demo'].map((s) => join(REPO, 'specs', `${s}.json`)),
  ...['walk-failing-demo', 'walk-writer-demo'].map((s) => join(REPO, 'docs', 'phase8', 'probes', 'specs', `${s}.json`)),
];

mkdirSync(OUT_DIR, { recursive: true });
const TOKEN = randomBytes(24).toString('hex');
const dataDir = mkdtempSync(join(tmpdir(), 'shanhai-w8g-data-'));
const profile = mkdtempSync(join(tmpdir(), 'shanhai-w8g-edge-'));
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
const portFree = () => new Promise((resolveP) => {
  const srv = net.createServer();
  srv.once('error', () => resolveP(false));
  srv.listen(PORT, '127.0.0.1', () => srv.close(() => resolveP(true)));
});

/** 注入页面：确认框一律确认（走查脚本不处理交互式确认框） */
function pageHook() {
  window.confirm = () => true;
}

try {
  if (!REPO || !['dist', 'tsx'].includes(FORM) || !OUT_DIR) throw new Error('用法：8g-ui-polish-walk.mjs <repoRoot> <dist|tsx> <outDir>');
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ providers: { demo: { models: ['demo-chat'] } } }));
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
  async function shot(name) {
    const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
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
  const CARD_OF = (id) => `document.querySelector('.chat-discussion[data-discussion-id="${id}"]')`;
  const LAST_CARD = `[...document.querySelectorAll('.chat-discussion')].pop()`;
  /** 页面上所有横幅式提示（断线 / 推流中断 / 失联 / 排队超时）：样式类｜文案 */
  const BANNER = `[...document.querySelectorAll('p.chat-banner[role="alert"]')].map((n) => n.className.replace('chat-banner ', '') + '｜' + n.textContent).join(' / ')`;
  const cardExpr = (card) => `(() => { const c = ${card}; return c === undefined || c === null ? null : {
    id: c.dataset.discussionId, title: c.querySelector('.chat-discussion__title')?.textContent ?? '', status: c.querySelector('.chat-discussion__status')?.textContent ?? '',
    round: c.querySelector('.chat-discussion__round')?.textContent ?? '', note: c.querySelector('.chat-discussion__note')?.textContent ?? '',
    speeches: [...c.querySelectorAll('.chat-discussion__speech')].map((s) => ({ name: s.querySelector('.chat-agent-name')?.textContent ?? '', role: s.querySelector('.chat-discussion__role')?.textContent ?? '',
      badge: s.querySelector('[class*="badge--status-"]')?.className ?? '', failure: s.querySelector('.chat-turn__failure')?.textContent ?? '', interjections: [...s.querySelectorAll('.chat-discussion__interjections li')].map((n) => n.textContent),
      reply: [...s.querySelectorAll(':scope > .chat-reply__text, :scope > .chat-code')].map((n) => n.textContent).join(' ').replace(/\\s+/g, ' ').slice(0, 120),
      process: s.querySelectorAll('details.chat-discussion__process').length, link: s.querySelector('.chat-discussion__task-link')?.getAttribute('href') ?? '' })),
    summary: c.querySelector('.chat-discussion__summary')?.textContent?.replace(/\\s+/g, ' ').slice(0, 160) ?? '', pending: [...c.querySelectorAll('.chat-discussion__pending li')].map((n) => n.textContent),
    buttons: [...c.querySelectorAll('.chat-discussion__controls button')].map((b) => ({ action: b.dataset.action, disabled: b.disabled })), hasInterjectForm: c.querySelector('form[data-chat-form="discussion-interject"]') !== null,
  }; })()`;
  const cardState = () => evalJs(cardExpr(LAST_CARD));
  const cardStateOf = (id) => evalJs(cardExpr(CARD_OF(id)));
  const lastTurn = () => `[...document.querySelectorAll('.chat-turn')].pop()`;
  const turnSettled = () => evalJs(`${lastTurn()}?.querySelector('.chat-turn__head [class*="badge--status-"]')?.className.includes('succeeded') === true && document.querySelector('.chat-turn [data-action]') === null`);
  const turnCount = () => evalJs(`document.querySelectorAll('.chat-turn').length`);
  const conversationId = () => evalJs(`location.hash.split('/').pop()`);
  const discussionOf = async (topicPrefix) => {
    const detail = await api(`/api/chat/conversations/${encodeURIComponent(await conversationId())}`);
    return (detail?.discussions ?? []).find((d) => typeof d.topic === 'string' && d.topic.startsWith(topicPrefix)) ?? null;
  };
  const taskOf = (taskId) => api(`/api/tasks/${encodeURIComponent(taskId)}`);
  const openChatHome = async (agentId) => {
    await send('Page.navigate', { url: `${BASE}/#/chat` });
    await waitFor('对话首页渲染', () => evalJs(`document.querySelector('textarea[data-field="draft"]') !== null`), 30000);
    const picked = await evalJs(`(() => { const s = document.querySelector('select[data-field="agent"]'); s.value = ${JSON.stringify(agentId)}; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`);
    if (picked !== agentId) throw new Error(`对话首页未选中指定 Agent（实际 ${String(picked)}）`);
    await sleep(400);
  };
  const sendText = (text) => evalJs(`(() => { const t = document.querySelector('textarea[data-field="draft"]'); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('form[data-chat-form="send"]').requestSubmit(); return true; })()`);
  const setField = (field, value) => evalJs(`(() => { const el = document.querySelector('[data-field="${field}"]'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return el.value; })()`);
  /** 写操作受理后的读刷新期间写闸门仍占用（在途期间忽略点击）：点击后等待条件成立，未成立则再点，最多 3 次 */
  /** selector 为 CSS 选择串，或 { expr } = 返回可点击元素的 JS 表达式（卡片定位用 CARD_OF / LAST_CARD） */
  async function clickUntil(selector, cond, desc, waitMs = 4000) {
    const target = typeof selector === 'string' ? `document.querySelector(${JSON.stringify(selector)})` : `(${selector.expr})`;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await evalJs(`${target}?.click(); true`);
      const ok = await waitFor(desc, cond, waitMs, 150).then(() => true).catch(() => false);
      if (ok) return attempt;
    }
    throw new Error(`点击未生效：${desc}`);
  }
  const addParticipant = async (agentId) => {
    const before = await evalJs(`document.querySelectorAll('.chat-participants__item').length`);
    await setField('participant', agentId);
    await evalJs(`document.querySelector('form[data-chat-form="add-participant"]').requestSubmit(); true`);
    await waitFor(`参与者条出现 ${agentId}`, () => evalJs(`document.querySelectorAll('.chat-participants__item').length >= ${before + 1}`), 30000);
  };
  /** 勾选发起表单里的指定参与者（其余取消）。每勾一项页面会立即重画表单，其余控件随之失效，故逐项重新定位 */
  const setMembers = async (ids) => {
    const all = await evalJs(`[...document.querySelectorAll('input[data-field="discussion-participant"]')].map((i) => i.value)`);
    for (const id of all) {
      const r = await evalJs(`(() => { const el = document.querySelector('input[data-field="discussion-participant"][value=${JSON.stringify(id)}]'); if (el === null) return 'missing'; const next = ${ids.includes(id)}; if (el.checked !== next) { el.checked = next; el.dispatchEvent(new Event('input', { bubbles: true })); } return el.value + ':' + el.checked; })()`);
      if (r === 'missing') throw new Error(`发起表单缺少参与者选项 ${id}`);
      await sleep(150);
    }
    const picked = await evalJs(`[...document.querySelectorAll('input[data-field="discussion-participant"]:checked')].map((i) => i.value)`);
    if (picked.length !== ids.length || ids.some((id) => !picked.includes(id))) throw new Error(`参与者勾选结果不符：期望 ${ids.join(',')}，实际 ${picked.join(',')}`);
    return picked;
  };
  const waitStartForm = () => waitFor('发起表单出现', () => evalJs(`document.querySelector('form[data-chat-form="start-discussion"]') !== null`), 30000);
  const fillStartForm = async (topic, rounds) => {
    await waitStartForm();
    await setField('discussion-topic', topic);
    await setField('discussion-rounds', String(rounds));
  };
  /** 发起互谈并等到卡片出现、表单消失 */
  const startDiscussion = async (topic, rounds) => {
    await fillStartForm(topic, rounds);
    await evalJs(`document.querySelector('form[data-chat-form="start-discussion"]').requestSubmit(); true`);
    await waitFor('互谈卡片出现', async () => (await cardState()) !== null && (await evalJs(`document.querySelector('form[data-chat-form="start-discussion"]') === null`)), 30000);
  };
  const waitEnded = async (reason) => waitFor(`互谈结束（${reason ?? '任意原因'}）`, async () => { const st = await cardState(); return st !== null && st.status === '已结束' && (reason === undefined || st.round === reason) ? st : null; }, 180000, 200);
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

  // ================= 会话（主持人为主 Agent） =================
  await openChatHome('chat-moderator-demo');
  await sendText('走查起点：列出文档');
  await waitFor('首条回合完成', turnSettled, 120000);
  for (const id of ['walk-failing-demo', 'chat-panelist-demo', 'walk-writer-demo']) await addParticipant(id);
  await waitStartForm();

  await section('D-1', async () => {
    await setMembers(['walk-failing-demo', 'chat-panelist-demo']);
    await startDiscussion('G1 失败发言卡片', 1);
    const st = await waitEnded('轮次已用完');
    await sleep(1200);
    const settled = await cardState();
    const d = await discussionOf('G1 失败发言卡片');
    const failedIdx = settled.speeches.findIndex((s) => s.badge.includes('badge--status-failed'));
    const failedSpeech = settled.speeches[failedIdx] ?? { badge: '', failure: '' };
    const failedTask = failedIdx >= 0 && d ? await taskOf(d.speeches[failedIdx].taskId) : null;
    const failureClass = failedTask?.task?.terminalFailureClass ?? failedTask?.terminalFailureClass ?? null;
    // 次序：开场 → 参与者一（输出缺字段，失败）→ 参与者二（成功）→ 主持人总结。
    // 夹具缺 extra 字段，实际失败类别以任务记录为准（本机实测 Model(schema_violation)），走查只断言卡片文案形态，
    // 不钉死类别：类别文案 + 中文括号内的具体说明，且不露出内部标识（类别名、括号写法、子类名）。
    const text = failedSpeech.failure;
    check('D-1 发言失败：卡片显示「失败」与失败原因，原因为「类别（具体说明）」形式——含中文括号说明，且不露出内部失败标识',
      failedIdx >= 0 && typeof failureClass === 'string' && failureClass.includes('(') && text.length > 0 && text.includes('（') && text.endsWith('）')
      && !/[A-Za-z_]+\(|_[a-z]+\b/.test(text) && settled.status === '已结束' && settled.round === '轮次已用完',
      { failureText: text, failureClass, status: settled.status, round: settled.round, speeches: settled.speeches.map((s) => ({ name: s.name, badge: s.badge, failure: s.failure })) });
    await evalJs(`${CARD_OF(d?.discussionId ?? '')}?.scrollIntoView(); true`);
    await shot('wp483-att-8g-failed-card');
  });

  await section('D-2', async () => {
    await setMembers(['walk-writer-demo', 'chat-panelist-demo']);
    await fillStartForm('G2 准入被拒', 1);
    await evalJs(`document.querySelector('form[data-chat-form="start-discussion"]').requestSubmit(); true`);
    const text = await waitFor('准入被拒反馈条出现', () => evalJs(`document.querySelector('.feedback.feedback--error .feedback__text')?.textContent ?? ''`).then((t) => (t.length > 0 ? t : null)), 30000, 150);
    // 期望的完整文案（TASK-483 返修 R1）：服务端对「参与者带未准入工具」给出的固定原因 + 句号 + 被拒清单；
    // 清单里的参与者显示为界面名称（specs 夹具 walk-writer-demo 的 name），工具为它声明的 note-append。
    const expected = '互谈参与者存在未准入的工具（首版仅只读）。被拒绝的参与者与工具：走查·带副作用工具参与者——note-append';
    check('D-2 参与者带副作用工具：发起被拒，反馈条完整文案 = 服务端给出的原因 + 句号 + 被拒的参与者与工具（逐字比对）',
      text === expected
      // 被拒后不新增互谈卡片（页面上仍只有 D-1 的那一张）
      && (await evalJs(`document.querySelectorAll('.chat-discussion').length`)) === 1,
      { feedbackText: text, expected });
    await shot('wp483-att-8g-admission-rejected');
    // 发起表单仍在（被拒后可调整参与者重试）
    await waitStartForm();
  });

  await section('D-5', async () => {
    const icon = await evalJs(`(async () => { const r = await fetch('/favicon.svg'); return { status: r.status, type: r.headers.get('content-type'), body: (await r.text()).slice(0, 200) }; })()`);
    const link = await evalJs(`document.querySelector('link[rel="icon"]')?.getAttribute('href') ?? ''`);
    check('D-5 页面引用仓库内图标 /favicon.svg，请求返回 200 + image/svg+xml',
      link === '/favicon.svg' && icon.status === 200 && icon.type === 'image/svg+xml' && icon.body.startsWith('<svg'),
      { link, status: icon.status, type: icon.type });
    await shot('wp483-att-8g-page-icon');
  });

  // ---------- 全程：控制台 / 页面错误条 ----------
  const networkErrors = consoleErrors.filter((e) => e.startsWith('log.network'));
  const jsErrors = consoleErrors.filter((e) => !e.startsWith('log.network'));
  const errorStates = await evalJs(`[...document.querySelectorAll('.error-state__message')].map((n) => n.textContent)`);
  check('Z-1 走查结束时页面没有整页错误条（error-state）', errorStates.length === 0, { errorStates });
  check('Z-2 走查全程浏览器控制台零 JS 错误 / 未捕获异常（网络层条目单列；门户重启期间的断线属预期）', jsErrors.length === 0, { jsErrors: jsErrors.length, network: networkErrors.length, jsSample: jsErrors.slice(0, 8), networkSample: networkErrors.slice(0, 8) });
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
