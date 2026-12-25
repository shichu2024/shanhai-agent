#!/usr/bin/env node
// TASK-477（8D）浏览器走查：互谈未走查场景 + 8A/8B/8C 整页连续走查（Edge 无头 + CDP），dist / tsx 双形态。
// 用法：node 8d-chat-walk.mjs <repoRoot> <dist|tsx> <outDir>
//   dist 形态：<repoRoot> 下 node dist/cli.js …（前置 npm run build）
//   tsx  形态：<repoRoot> 下 npx tsx src/cli.ts …（直接跑源码）
// 退出码：0 = 全部检查通过；1 = 存在未通过检查（走查发现）；2 = 前置缺失或流程中断。
// A 组（互谈未走查场景，附录 C 编号）：
//   ⑩ 单条发言失败后继续推进 / 轮末全败 → 本轮无人成功发言；⑮ 暂停在当前发言结束后生效 → 继续；
//   ⑨ 立即停止（abort 经接口触发、界面观察；graceful 走界面「停止」按钮）；⑯ 互谈结束后新开一轮对话，注入的历史块状态说明；
//   ⑪ 当前发言停在 L3 审批时门户重启 → 续接；⑬ 参与者带副作用工具 → 准入被拒。
// B 组：整页连续走查（选 Agent → 发消息 → 委托子卡片 → 审批 → 续跑 → 互谈 → 插话 → 暂停 → 继续 → 结束 → 再发一轮）。
// 8I（TASK-487）：会话一首条回合成功收尾后，回合卡片右上角的状态说明为「回合已完成」（断言，计入通过条件）。
// 构造说明：演示提供方即时返回，「发言进行中」用真实的 L3 审批等待构造——页面内 fetch 钩子在发起互谈的应答回来后
//   立即提交一条含「确认」的插话，第一位参与者（声明 work-confirm）即进入「等待审批」，直到脚本批准并续跑；
//   该插话经正式接口提交，审批为运行时真实状态，不改 src / specs / tests。夹具 Spec 在 docs/phase8/probes/specs/。
// 只回收本脚本拉起的门户进程树与 CDP 端口占用者；临时目录用完即删。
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
const BY = 'walk-t477';
const SPECS = [
  ...['chat-moderator-demo', 'chat-panelist-demo', 'chat-worker-demo', 'chat-assistant-demo'].map((s) => join(REPO, 'specs', `${s}.json`)),
  ...['walk-failing-demo', 'walk-failing2-demo', 'walk-writer-demo'].map((s) => join(REPO, 'docs', 'phase8', 'probes', 'specs', `${s}.json`)),
];
const HOLD_TEXT = '请确认后再发言';
/** 期望文案（与界面文案表逐字一致；走查脚本不 import 源码，dist / tsx 两种形态共用） */
const TURN_STATUS_DONE = '回合已完成';

mkdirSync(OUT_DIR, { recursive: true });
const TOKEN = randomBytes(24).toString('hex');
const dataDir = mkdtempSync(join(tmpdir(), 'shanhai-w8d-data-'));
const profile = mkdtempSync(join(tmpdir(), 'shanhai-w8d-edge-'));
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

/** 注入页面：确认框一律确认；scrollIntoView 改为记录目标回合；fetch 钩子在「发起互谈」应答后立即提交一条插话（见文件头构造说明） */
function pageHook() {
  window.confirm = () => true;
  window.__scrolls = [];
  Element.prototype.scrollIntoView = function () { window.__scrolls.push(this.dataset ? this.dataset.turnId ?? null : null); };
  const orig = window.fetch.bind(window);
  window.__hold = { armed: false, text: '', log: [] };
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = String((init && init.method) || (typeof input !== 'string' && input && input.method) || (init && init.body !== undefined ? 'POST' : 'GET')).toUpperCase();
    const res = await orig(input, init);
    if (window.__hold.armed && res.ok && method === 'POST' && /\/api\/chat\/conversations\/[^/]+\/discussions$/.test(url)) {
      window.__hold.armed = false;
      try {
        const body = await res.clone().json();
        const r = await orig(`${location.origin}/api/chat/discussions/${encodeURIComponent(body.discussionId)}/interjections`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionStorage.getItem('shanhai-portal-token')}` },
          body: JSON.stringify({ text: window.__hold.text }),
        });
        window.__hold.log.push({ step: 'interject', status: r.status, body: (await r.text()).slice(0, 200) });
      } catch (err) {
        window.__hold.log.push({ step: 'interject', error: String(err) });
      }
    }
    return res;
  };
}

try {
  if (!REPO || !['dist', 'tsx'].includes(FORM) || !OUT_DIR) throw new Error('用法：8d-chat-walk.mjs <repoRoot> <dist|tsx> <outDir>');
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
  /** 带插话钩子发起：第一位参与者（声明 work-confirm）随即进入「等待审批」并停住 */
  const startHeld = async (topic, rounds) => {
    await fillStartForm(topic, rounds);
    await evalJs(`(() => { window.__hold.text = ${JSON.stringify(HOLD_TEXT)}; window.__hold.armed = true; document.querySelector('form[data-chat-form="start-discussion"]').requestSubmit(); return true; })()`);
    await waitFor('互谈卡片出现', async () => (await cardState()) !== null && (await evalJs(`document.querySelector('form[data-chat-form="start-discussion"]') === null`)), 30000);
    return waitFor('当前发言回合出现审批卡片', async () => {
      const st = await cardState();
      const has = await evalJs(`document.querySelector('.chat-turn [data-action="approve"]:not([data-child-task-id])') !== null`);
      return has && st.speeches.length >= 2 ? st : null;
    }, 60000, 100);
  };
  const approveAndResume = async () => {
    await clickUntil('.chat-turn [data-action="approve"]:not([data-child-task-id])', () => evalJs(`document.querySelector('.chat-turn [data-action="resume"]:not([data-child-task-id])') !== null`), '回合出「续跑」', 15000);
    await evalJs(`document.querySelector('.chat-turn [data-action="resume"]:not([data-child-task-id])').click(); true`);
  };
  const waitEnded = async (reason) => waitFor(`互谈结束（${reason ?? '任意原因'}）`, async () => { const st = await cardState(); return st !== null && st.status === '已结束' && (reason === undefined || st.round === reason) ? st : null; }, 90000, 200);
  const stopViaApi = (mode) => evalJs(`(async () => { const id = ${LAST_CARD}.dataset.discussionId; const r = await fetch('/api/chat/discussions/' + encodeURIComponent(id) + '/stop', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sessionStorage.getItem('shanhai-portal-token') }, body: JSON.stringify({ mode: ${JSON.stringify(mode)} }) }); return { status: r.status, body: (await r.text()).slice(0, 200) }; })()`);
  const interjectViaUi = async (text) => {
    await setField('discussion-text', text);
    await evalJs(`document.querySelector('form[data-chat-form="discussion-interject"]').requestSubmit(); true`);
    return waitFor('待带入的插话列表', async () => ((await cardState())?.pending ?? []).some((t) => t.includes(text)), 15000, 100);
  };
  /** ⑯ 互谈结束后新开一轮对话：取该回合任务输入里的历史块，逐条对照互谈卡片的状态说明 */
  const historyBlockCheck = async (label, shotName) => {
    const before = await turnCount();
    await sendText('列出文档');
    await waitFor('新一轮对话回合完成', async () => (await turnCount()) > before && (await turnSettled()) === true, 120000, 200);
    await sleep(1200);
    const taskId = await evalJs(`${lastTurn()}?.querySelector('.chat-turn__links a[href^="#/tasks/"]')?.getAttribute('href')?.split('/').pop() ?? null`);
    if (taskId === null) throw new Error('未找到新一轮对话的任务链接');
    const task = await taskOf(taskId);
    const input = task && typeof task.input === 'string' ? task.input : null;
    if (input === null) {
      check(`${label} 新一轮对话任务输入可读取（任务 ${taskId.slice(0, 8)}）`, false, { keys: task === null ? null : Object.keys(task) });
      return;
    }
    const historyBlock = JSON.parse(input).historyBlock;
    const lines = String(historyBlock).split('\n');
    const topics = lines.filter((l) => l.startsWith('【议题】'));
    const statusLines = lines.filter((l) => l.startsWith('（互谈'));
    const cards = await evalJs(`[...document.querySelectorAll('.chat-discussion')].map((c) => ({ id: c.dataset.discussionId, title: c.querySelector('.chat-discussion__title')?.textContent ?? '', status: c.querySelector('.chat-discussion__status')?.textContent ?? '',
      round: c.querySelector('.chat-discussion__round')?.textContent ?? '', summaryNone: (c.querySelector('.chat-discussion__summary')?.textContent ?? '').includes('没有主持人总结') }))`);
    // 历史块里的结束原因是内部代码，界面上是中文文案：按 CHAT_COPY 的对应关系换算后再比对
    const REASON_UI = { rounds_exhausted: '轮次已用完', no_progress: '本轮无人成功发言', user_stopped: '发起人已停止' };
    const rows = cards.map((c, i) => {
      const line = statusLines[i] ?? '';
      const topicIn = topics[i] !== undefined && c.title.includes(topics[i].slice('【议题】'.length));
      const reasonCode = Object.keys(REASON_UI).find((code) => line.includes(`：${code}`)) ?? '';
      const reasonUi = Object.keys(REASON_UI).find((code) => REASON_UI[code] === c.round) ?? '';
      const matches = c.status === '已结束'
        ? line.startsWith('（互谈已结束：') && reasonCode !== '' && reasonUi === reasonCode && line.includes('未生成总结') === c.summaryNone
        : c.status === '已暂停' ? line.startsWith('（互谈已暂停') : line.startsWith('（互谈进行中');
      return { card: i + 1, status: c.status, round: c.round, summaryNone: c.summaryNone, topicIn, historyLine: line, reasonCode, matches };
    });
    check(`${label} 互谈结束后新开一轮对话：注入的历史块逐条带有互谈状态说明，与界面上各互谈卡片的状态 / 结束原因 / 是否有总结一致（共 ${cards.length} 次）`,
      cards.length > 0 && topics.length === cards.length && rows.every((r) => r.topicIn && r.matches), { taskId, begin: lines[0], rows });
    await send('Page.navigate', { url: `${BASE}/#/tasks/${encodeURIComponent(taskId)}` });
    await waitFor('任务详情页渲染', () => evalJs(`document.querySelector('main pre.code-block') !== null`), 30000);
    // 「展开全部」只在输入被折叠时才有
    await evalJs(`document.querySelector('[data-action="expand-input"]')?.click(); true`);
    await sleep(500);
    const shown = await evalJs(`document.querySelector('main pre.code-block')?.textContent?.includes('DISCUSSION-TRANSCRIPT-BEGIN') ?? false`);
    log({ observe: `${label} 任务详情页输入区是否展开显示到互谈转写`, shown });
    await shot(shotName);
  };
  /** 单个场景独立收尾：中断只记一条未通过检查，不拖垮其余场景 */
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

  // ================= 会话一（主持人为主 Agent）：A-⑩ / ⑩b / ⑮ / ⑨ / ⑯ =================
  await openChatHome('chat-moderator-demo');
  await sendText('走查起点：列出文档');
  await waitFor('首条回合完成', turnSettled, 120000);
  // 8I（TASK-487）：成功收尾的回合卡片右上角的状态说明应是中文；文案表补登记终态之前这里显示的是英文状态名
  await section('8I-①', async () => {
    const statusText = await evalJs(`${lastTurn()}?.querySelector('.chat-turn__status')?.textContent ?? null`);
    check('8I-① 首条回合成功收尾：回合卡片右上角的状态说明为「回合已完成」，不是英文状态名', statusText === TURN_STATUS_DONE, { statusText });
  });
  for (const id of ['chat-worker-demo', 'chat-panelist-demo', 'walk-failing-demo', 'walk-failing2-demo']) await addParticipant(id);
  await waitStartForm();
  const memberOptions = await evalJs(`[...document.querySelectorAll('input[data-field="discussion-participant"]')].map((i) => i.value)`);

  await section('A-⑩', async () => {
    await setMembers(['walk-failing-demo', 'chat-panelist-demo']);
    await startDiscussion('A10 单条发言失败', 1);
    const st = await waitEnded('轮次已用完');
    await sleep(1200);
    const settled = await cardState();
    const d = await discussionOf('A10 单条发言失败');
    const failedIdx = settled.speeches.findIndex((s) => s.badge.includes('badge--status-failed'));
    const failedSpeech = settled.speeches[failedIdx] ?? { badge: '', failure: '' };
    // 次序：开场 → 参与者一（成功）→ 参与者二（契约不符，失败）→ 主持人总结
    const summaryTask = await taskOf(d.speeches[3].taskId);
    const summaryInput = typeof summaryTask?.input === 'string' ? summaryTask.input : '';
    check('A-⑩ 一位参与者发言失败：失败条目显示「失败」与失败原因，互谈不中断，下一位照常发言；轮次用完后主持人总结并生成，互谈「已结束 · 轮次已用完」；总结任务的输入转写以「（未能发言：…）」标注该条',
      memberOptions.length === 4 && settled.status === '已结束' && settled.round === '轮次已用完' && settled.speeches.length === 4
      && failedIdx === 2 && failedSpeech.failure.length > 0 && settled.speeches[3].badge.includes('badge--status-succeeded')
      && d.speeches[2].taskStatus === 'failed' && summaryInput.includes('（未能发言：') && settled.summary.includes('共识'),
      { memberOptions, status: settled.status, round: settled.round, speeches: settled.speeches.map((s) => ({ name: s.name, badge: s.badge, failure: s.failure })), apiStatuses: d.speeches.map((s) => s.taskStatus), summaryMarked: summaryInput.includes('（未能发言：'), summary: settled.summary });
    await shot('A10-speech-failed-then-continue');
  });

  await section('A-⑩b', async () => {
    await setMembers(['walk-failing-demo', 'walk-failing2-demo']);
    await startDiscussion('A10b 本轮无人成功发言', 1);
    const st = await waitEnded('本轮无人成功发言');
    await sleep(1200);
    const d = await discussionOf('A10b 本轮无人成功发言');
    check('A-⑩b 本轮全部参与者发言失败：轮末判定「本轮无人成功发言」，不生成总结，互谈「已结束」；界面结束原因与接口 endReason = no_progress 一致',
      st.speeches.length === 3 && st.speeches.slice(1).every((s) => s.badge.includes('badge--status-failed')) && d?.endReason === 'no_progress' && st.summary.includes('没有主持人总结') && st.buttons.length === 0,
      { round: st.round, speeches: st.speeches.map((s) => ({ name: s.name, badge: s.badge, failure: s.failure })), endReason: d?.endReason, summary: st.summary });
    await shot('A10b-round-no-progress');
  });

  await section('A-⑮', async () => {
    await setMembers(['chat-worker-demo', 'chat-panelist-demo']);
    const held = await startHeld('A15 暂停生效后继续', 1);
    await clickUntil({ expr: `${LAST_CARD}?.querySelector('[data-action="discussion-pause"]')` }, async () => (await cardState())?.note.includes('将在当前发言结束后暂停'), '暂停请求提示出现');    const requested = await cardState();
    await shot('A15a-pause-requested-speech-in-progress');
    await approveAndResume();
    const paused = await waitFor('互谈变为已暂停', async () => { const st = await cardState(); return st.status === '已暂停' ? st : null; }, 90000, 200);
    await sleep(800);
    const pausedState = await cardState();
    await shot('A15b-paused-after-speech-settled');
    await clickUntil({ expr: `${LAST_CARD}?.querySelector('[data-action="discussion-resume"]')` }, async () => (await cardState())?.status === '进行中', '继续后互谈恢复进行');
    const ended = await waitEnded('轮次已用完');
    await sleep(1200);
    const d = await discussionOf('A15 暂停生效后继续');
    check('A-⑮ 当前发言进行中点「暂停」：提示「将在当前发言结束后暂停」且互谈仍「进行中」；该发言完成（批准并续跑）后互谈「已暂停」，说明「暂停在当前发言结束后生效；暂停期间不计时」，此时只有开场与该条发言；点「继续」后互谈恢复并走到总结结束',
      requested.status === '进行中' && requested.note.includes('将在当前发言结束后暂停') && paused.speeches.length === 2 && pausedState.note.includes('暂停在当前发言结束后生效')
      && pausedState.buttons.some((b) => b.action === 'discussion-resume' && b.disabled === false)
      && ended.status === '已结束' && ended.round === '轮次已用完' && ended.speeches.length === 4 && d.speeches.every((s) => s.taskStatus === 'succeeded') && held.speeches[1].interjections.some((t) => t.includes(HOLD_TEXT)),
      { requested: { status: requested.status, note: requested.note, buttons: requested.buttons }, paused: { status: pausedState.status, round: pausedState.round, note: pausedState.note, buttons: pausedState.buttons, speeches: pausedState.speeches.length }, ended: { round: ended.round, speeches: ended.speeches.length } });
    await shot('A15c-resumed-and-ended');
  });

  await section('A-⑨a', async () => {
    await setMembers(['chat-worker-demo', 'chat-panelist-demo']);
    const held = await startHeld('A9a 发言进行中立即停止（abort）', 2);
    await shot('A9a-speech-in-progress-awaiting-approval');
    const speechTaskId = held.speeches[1].link.split('/').pop();
    const res = await stopViaApi('abort');
    const ended = await waitEnded('发起人已停止');
    await sleep(1500);
    const d = await discussionOf('A9a 发言进行中立即停止（abort）');
    const task = await taskOf(speechTaskId);
    const approvalStill = await evalJs(`document.querySelector('.chat-turn [data-action="approve"]:not([data-child-task-id])') !== null`);
    await shot('A9b-after-abort-stop');
    check('A-⑨a 当前发言仍在进行时立即停止（接口 stop mode=abort，界面观察）：互谈立即「已结束 · 发起人已停止」；该条发言被取消（界面徽标为已取消，接口任务 cancelled 且 cancelReason = user）；接口 endReason = user_stopped',
      res.status === 202 && ended.status === '已结束' && ended.round === '发起人已停止' && ended.speeches[1].badge.includes('badge--status-cancelled') && task?.status === 'cancelled' && task?.cancelReason === 'user' && d?.endReason === 'user_stopped',
      { stop: res, round: ended.round, speechBadge: ended.speeches[1].badge, task: { status: task?.status, cancelReason: task?.cancelReason }, endReason: d?.endReason, approvalCardStillShown: approvalStill, buttons: ended.buttons });
    log({ observe: 'A-⑨a 停止后消息流里该发言回合是否仍显示审批卡片（界面残留）', approvalCardStillShown: approvalStill });
  });

  await section('A-⑨b', async () => {
    await setMembers(['chat-worker-demo', 'chat-panelist-demo']);
    const held = await startHeld('A9b 发言进行中停止（界面按钮）', 1);
    await clickUntil({ expr: `${LAST_CARD}?.querySelector('[data-action="discussion-stop"]')` }, async () => (await cardState())?.status === '已结束', '互谈变为已结束');
    await sleep(1200);
    const justStopped = await cardState();
    await shot('A9c-stopped-by-ui-speech-still-pending');
    await approveAndResume();
    const settled = await waitFor('被停止互谈的当前发言收尾', async () => { const st = await cardStateOf(justStopped.id); return st !== null && st.speeches[1].badge.includes('badge--status-succeeded') ? st : null; }, 90000, 200);
    await sleep(1200);
    const d = await discussionOf('A9b 发言进行中停止（界面按钮）');
    check('A-⑨b 当前发言仍在进行时点界面「停止」：互谈立即「已结束 · 发起人已停止」（确认框文案说明当前发言结束后不再推进、不生成总结）；该发言随后仍可批准并续跑完成，完成后不再推进、无总结，发言数不变',
      justStopped.status === '已结束' && justStopped.round === '发起人已停止' && settled.speeches.length === 2 && settled.summary.includes('没有主持人总结') && d?.endReason === 'user_stopped' && d.speeches.length === 2,
      { justStopped: { status: justStopped.status, round: justStopped.round, speechBadge: justStopped.speeches[1].badge, buttons: justStopped.buttons.length, hasInterjectForm: justStopped.hasInterjectForm }, afterResume: { speeches: settled.speeches.length, badge: settled.speeches[1].badge, summary: settled.summary }, endReason: d?.endReason });
    await shot('A9d-stopped-speech-settled-no-advance');
  });

  await section('A-⑯', async () => historyBlockCheck('A-⑯', 'A16-history-block-status-lines'));

  // ================= 会话二：A-⑪ 门户重启后的互谈续接 =================
  await section('A-⑪', async () => {
    await openChatHome('chat-moderator-demo');
    await sendText('重启续接走查起点');
    await waitFor('首条回合完成', turnSettled, 120000);
    for (const id of ['chat-worker-demo', 'chat-panelist-demo']) await addParticipant(id);
    const held = await startHeld('A11 重启续接', 1);
    const discussionId = held.id;
    const savedHash = await evalJs('location.hash');
    await shot('A11a-before-restart-speech-awaiting-approval');
    stopPortal();
    await waitFor('门户端口释放', portFree, 30000, 300);
    // 发言停在审批时没有打开的推流连接（页面在回合进入 paused 时已收尾），内容区不会出现断线横幅；门户停止约 20 秒时头部连接状态
    // 显示的是「重连中」，页面并非没有察觉（TASK-485 依据截图 A11b 订正：初版注释写「门户重启期间页面不会出现断线提示」有误）；
    // 这里固定观察 20 秒，把「内容区有无横幅式提示」如实记为观察项，不作为通过条件
    await sleep(20000);
    const banner = await evalJs(BANNER);
    log({ observe: 'A-⑪ 门户停止期间页面的横幅式提示（空 = 内容区没有横幅式提示；头部连接状态见截图 A11b）', bannerDown: banner });
    await shot('A11b-portal-down-page');
    startPortal();
    await waitFor('门户重启就绪', async () => (await fetch(`${BASE}/api/health`).catch(() => null)) !== null, 180000, 250);
    await sleep(15000);
    const bannerAfter = await evalJs(BANNER);
    await send('Page.navigate', { url: `${BASE}/${savedHash}` });
    await waitFor('重载后互谈卡片出现', () => evalJs(`${CARD_OF(discussionId)} !== null`), 30000);
    await waitFor('重载后审批卡片出现', () => evalJs(`document.querySelector('.chat-turn [data-action="approve"]:not([data-child-task-id])') !== null`), 30000);
    const before = await cardStateOf(discussionId);
    await shot('A11c-after-restart-approval-card');
    await approveAndResume();
    const ended = await waitFor('重启后互谈结束', async () => { const st = await cardStateOf(discussionId); return st !== null && st.status === '已结束' ? st : null; }, 90000, 200);
    await sleep(1500);
    const d = await api(`/api/chat/conversations/${encodeURIComponent(await conversationId())}`);
    const disc = (d?.discussions ?? []).find((x) => x.discussionId === discussionId);
    const taskIds = (disc?.speeches ?? []).map((s) => s.taskId);
    check('A-⑪ 当前发言停在审批时门户重启：重启后回到会话，互谈卡片与审批卡片仍在（未重复创建发言）；批准并续跑后互谈续接到总结结束，共 4 条发言、任务标识互不重复',
      before.speeches.length === 2 && ended.status === '已结束' && ended.round === '轮次已用完' && taskIds.length === 4 && new Set(taskIds).size === 4 && disc.speeches.every((s) => s.taskStatus === 'succeeded'),
      { bannerDown: banner, bannerClearedWithoutReload: bannerAfter === '', bannerAfter, beforeRestart: held.speeches.length, afterRestart: before.speeches.length, speechTaskIds: taskIds, round: ended.round });
    log({ observe: 'A-⑪ 门户恢复后未重载页面的断线提示是否自行消失', clearedWithoutReload: bannerAfter === '', bannerAfter });
    await shot('A11d-restarted-discussion-ended');
  });

  // ================= 会话三：A-⑬ 互谈准入被拒 =================
  await section('A-⑬', async () => {
    await openChatHome('chat-assistant-demo');
    await sendText('你好');
    await waitFor('首条回合完成', turnSettled, 120000);
    for (const id of ['walk-writer-demo', 'chat-panelist-demo', 'chat-worker-demo']) await addParticipant(id);
    const turnsBefore = (await api(`/api/chat/conversations/${encodeURIComponent(await conversationId())}`))?.turns?.length ?? -1;
    await setMembers(['walk-writer-demo', 'chat-panelist-demo']);
    await fillStartForm('A13 带副作用工具的参与者', 1);
    await evalJs(`document.querySelector('form[data-chat-form="start-discussion"]').requestSubmit(); true`);
    const feedback = await waitFor('表单错误反馈出现', () => evalJs(`document.querySelector('.feedback.feedback--error .feedback__text')?.textContent ?? ''`), 30000, 150);
    await sleep(800);
    const formKept = await evalJs(`document.querySelector('form[data-chat-form="start-discussion"]') !== null`);
    const turnsAfter = (await api(`/api/chat/conversations/${encodeURIComponent(await conversationId())}`))?.turns?.length ?? -2;
    const discussionsAfter = (await api(`/api/chat/conversations/${encodeURIComponent(await conversationId())}`))?.discussions?.length ?? -1;
    const raw = await fetch(`${BASE}/api/chat/conversations/${encodeURIComponent(await conversationId())}/discussions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ topic: 'A13 接口对照', participants: ['walk-writer-demo', 'chat-panelist-demo'], maxRounds: 1 }) });
    const rawBody = await raw.json().catch(() => null);
    await shot('A13-admission-rejected-form-error');
    // 反馈文案口径随 8G D-2 返修（TASK-483 R1）更新：错误体带被拒清单时 = 服务端给出的原因 + 句号 + 清单，不再附码面通用文案
    check('A-⑬ 参与者声明副作用工具（note-append，L1）：发起被拒，发起表单下方出现错误反馈「互谈参与者存在未准入的工具（首版仅只读）。被拒绝的参与者与工具：…」（服务端原因 + 被拒清单）；表单保留可修改，会话内没有互谈卡片，也没有新建任何任务',
      raw.status === 400 && rawBody?.code === 'invalid_discussion' && feedback === '互谈参与者存在未准入的工具（首版仅只读）。被拒绝的参与者与工具：走查·带副作用工具参与者——note-append' && formKept && turnsAfter === turnsBefore && discussionsAfter === 0 && (await evalJs(`document.querySelectorAll('.chat-discussion').length`)) === 0,
      { feedback, formKept, turnsBefore, turnsAfter, discussionsAfter, api: { status: raw.status, body: rawBody } });
    // 对照：去掉带副作用工具的参与者、只勾选只读参与者即可发起（证明被拒原因只来自副作用工具）；
    // 发起表单要求 2–4 位参与者，所以对照勾选两位只读参与者
    await setMembers(['chat-panelist-demo', 'chat-worker-demo']);
    await fillStartForm('A13 对照：仅只读参与者', 1);
    await evalJs(`document.querySelector('form[data-chat-form="start-discussion"]').requestSubmit(); true`);
    const control = await waitFor('对照互谈卡片出现', async () => ((await evalJs(`document.querySelectorAll('.chat-discussion').length`)) === 1 ? 'card' : null), 30000).catch(async (e) => {
      const text = await evalJs(`document.querySelector('.feedback .feedback__text')?.textContent ?? ''`);
      throw new Error(`${e.message}；页面反馈：${text}`);
    });
    await waitEnded('轮次已用完');
    check('A-⑬ 对照：同一会话去掉带副作用工具的参与者、只勾选两位只读参与者后可以正常发起并走完', control === 'card', { endReason: (await discussionOf('A13 对照'))?.endReason });
  });

  // ================= 会话四：B 组整页连续走查 =================
  await section('B 组', async () => {
    await openChatHome('chat-assistant-demo');
    await shot('B01-chat-home-agent-selected');
    await sendText('你好，请介绍一下你能做什么');
    await waitFor('B02 回合完成', turnSettled, 120000);
    const b02 = await evalJs(`({ turns: document.querySelectorAll('.chat-turn').length, reply: ${lastTurn()}?.querySelector('.chat-reply--final')?.textContent?.replace(/\\s+/g, ' ').slice(0, 80) ?? '' })`);
    await shot('B02-first-reply');
    check('B-1 对话首页选择 Agent 并发送消息：出现回合卡片与回答', b02.turns === 1 && b02.reply.includes('演示回复'), b02);
    await sendText('请委托子任务：帮我列出文档');
    await waitFor('B03 根回合审批卡片', () => evalJs(`document.querySelector('.chat-turn [data-action="approve"]:not([data-child-task-id])') !== null`), 120000);
    await shot('B03-root-approval-inline');
    await clickUntil('.chat-turn [data-action="approve"]:not([data-child-task-id])', () => evalJs(`document.querySelector('.chat-turn [data-action="resume"]:not([data-child-task-id])') !== null`), '根回合出「续跑」');
    await shot('B03b-root-approved-resume-button');
    await clickUntil('.chat-turn [data-action="resume"]:not([data-child-task-id])', () => evalJs(`document.querySelector('[data-action="approve"][data-child-task-id]') !== null`), '子卡片出「批准 / 驳回」', 90000);
    await shot('B04-child-card-approval');
    await clickUntil('.chat-turn [data-action="approve"][data-child-task-id]', () => evalJs(`document.querySelector('.chat-turn [data-action="resume-child"]') !== null`), '子卡片出「续跑子回合」', 15000);
    await clickUntil('[data-action="resume-child"]', () => evalJs(`document.querySelector('.chat-turn [data-action="resume"]:not([data-child-task-id])') !== null && document.querySelector('[data-action="resume-child"]') === null`), '根回合出「续跑主回合」', 90000);
    await clickUntil('.chat-turn [data-action="resume"]:not([data-child-task-id])', async () => (await turnSettled()) === true, '根回合收尾', 90000);
    await sleep(1200);
    const b05 = await evalJs(`({ childCards: document.querySelectorAll('.chat-child').length, childBadge: document.querySelector('.chat-child [class*="badge--status-"]')?.className ?? '', root: ${lastTurn()}?.querySelector('.chat-turn__head [class*="badge--status-"]')?.className ?? '' })`);
    await shot('B05-delegation-settled-child-card');
    check('B-2 消息触发委托：审批在回合卡片内联显示 → 批准 → 续跑 → 子卡片审批 → 续跑子回合 → 续跑主回合 → 根回合完成，子卡片显示为成功', b05.childCards === 1 && b05.childBadge.includes('badge--status-succeeded') && b05.root.includes('badge--status-succeeded'), b05);
    for (const id of ['chat-worker-demo', 'chat-panelist-demo']) await addParticipant(id);
    await waitStartForm();
    await shot('B06-discussion-start-form');
    const held = await startHeld('B 组连续走查互谈', 2);
    const discussionId = held.id;
    await interjectViaUi('请补充一点依据');
    await shot('B07-interjection-pending-speech-in-progress');
    await clickUntil({ expr: `${CARD_OF(discussionId)}?.querySelector('[data-action="discussion-pause"]')` }, async () => (await cardStateOf(discussionId))?.note.includes('将在当前发言结束后暂停'), '暂停请求提示出现');
    await approveAndResume();
    await waitFor('互谈变为已暂停', async () => (await cardStateOf(discussionId))?.status === '已暂停', 90000, 200);
    await sleep(800);
    const b08 = await cardStateOf(discussionId);
    await shot('B08-discussion-paused');
    check('B-3 发起互谈后插话：插话进入「待带入的插话」列表；点「暂停」并在当前发言结束后互谈「已暂停」', held.speeches[1].interjections.some((t) => t.includes(HOLD_TEXT)) && b08.status === '已暂停' && b08.speeches.length === 2, { pending: held.pending, paused: { status: b08.status, note: b08.note, speeches: b08.speeches.length } });
    await clickUntil({ expr: `${CARD_OF(discussionId)}?.querySelector('[data-action="discussion-resume"]')` }, async () => (await cardStateOf(discussionId))?.status === '进行中', '继续后互谈恢复进行');
    const ended = await waitFor('B 组互谈结束', async () => { const st = await cardStateOf(discussionId); return st !== null && st.status === '已结束' ? st : null; }, 120000, 200).catch(async (err) => {
      // 超时不是结论：把当时的卡片状态记下来并截图，便于区分「tsx 形态下发言慢」与「互谈停住」
      log({ observe: 'B-4 等待互谈结束超时时的卡片状态', state: await cardStateOf(discussionId) });
      await shot('B09-stalled-waiting-for-end');
      throw err;
    });
    await sleep(1500);
    const carried = ended.speeches[2]?.interjections ?? [];
    await shot('B09-discussion-ended');
    check('B-4 点「继续」后互谈恢复：待带入的插话随下一位发言带入并显示在该条发言内；两轮用完生成总结，互谈「已结束 · 轮次已用完」，共 6 条发言且全部成功',
      ended.status === '已结束' && ended.round === '轮次已用完' && ended.speeches.length === 6 && ended.speeches.every((s) => s.badge.includes('badge--status-succeeded')) && carried.some((t) => t.includes('请补充一点依据')) && ended.summary.includes('共识') && ended.buttons.length === 0 && !ended.hasInterjectForm,
      { status: ended.status, round: ended.round, speeches: ended.speeches.length, carried, summary: ended.summary });
    await historyBlockCheck('B-5', 'B10-history-block-after-discussion');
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
