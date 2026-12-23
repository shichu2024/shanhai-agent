#!/usr/bin/env node
// TASK-475（8C-2）浏览器走查：Agent 互谈在真实门户 UI 上的呈现（Edge 无头 + CDP），dist / tsx 双形态。
// 用法：node 8c-2-discussion-walk.mjs <repoRoot> <dist|tsx> <outDir>
//   dist 形态：<repoRoot> 下 node dist/cli.js …（前置 npm run build）
//   tsx  形态：<repoRoot> 下 npx tsx src/cli.ts …（直接跑源码）
// 退出码：0 = 全部检查通过；1 = 存在未通过检查；2 = 前置缺失或流程中断。
// 流程 D（互谈）：对话首页选主持人 → 发消息建会话 → 添加两名参与者 → 发起表单（只读准入说明 / 最多发言数）→ 发起 →
//                插话「请先确认再发言」→ 下一位（声明 work-confirm 的参与者）触发审批 → 暂停请求 / 撤回 → 批准 → 续跑 →
//                主持人总结 → 4 条署名发言；再发起一次并立即停止 → 结束原因「发起人已停止」（endReason = user_stopped）。
// 流程 C（对照）：8B 委托演示（先子后父）在同一页面照常走通 = 无互谈边界标记的输入仍走旧规则。
// 另核：流跟随滚动到当前发言回合、全程浏览器控制台零 JS 错误。
// 说明：演示提供方即时返回，插话须在下一位发言派发前提交才随其输入带入；脚本在第二条发言条目出现后立即提交，
//       未赶上（互谈直接走完）则如实记录并重新发起，最多 4 次。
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
const MAX_ATTEMPTS = 4;

mkdirSync(OUT_DIR, { recursive: true });
const TOKEN = randomBytes(24).toString('hex');
const dataDir = mkdtempSync(join(tmpdir(), 'shanhai-w8c2-data-'));
const profile = mkdtempSync(join(tmpdir(), 'shanhai-w8c2-edge-'));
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

try {
  if (!REPO || !['dist', 'tsx'].includes(FORM) || !OUT_DIR) throw new Error('用法：8c-2-discussion-walk.mjs <repoRoot> <dist|tsx> <outDir>');
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ providers: { demo: { models: ['demo-chat'] } } }));
  for (const spec of ['chat-moderator-demo', 'chat-panelist-demo', 'chat-worker-demo', 'chat-assistant-demo']) {
    const reg = runCli(['agent', 'register', join(REPO, 'specs', `${spec}.json`), '--by', 'walk-t475']);
    const versionId = JSON.parse(reg.stdout || '{}')?.versionId;
    if (reg.status !== 0 || !versionId) throw new Error(`agent register ${spec} 失败：${reg.stderr.slice(0, 300)}`);
    const rel = runCli(['agent', 'release', spec, versionId, '--by', 'walk-t475']);
    if (rel.status !== 0) throw new Error(`agent release ${spec} 失败：${rel.stderr.slice(0, 300)}`);
  }
  portal = SHELL
    ? spawn('npx', cliArgs(['portal', '--port', String(PORT), '--dataDir', dataDir, '--no-open']), { cwd: REPO, env: ENV, stdio: 'ignore', shell: true })
    : spawn(process.execPath, cliArgs(['portal', '--port', String(PORT), '--dataDir', dataDir, '--no-open']), { cwd: REPO, env: ENV, stdio: 'ignore' });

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
  // 停止互谈走确认框：无头环境一律确认；流跟随调用 scrollIntoView，这里改为记录目标回合（页面高度不足以真实滚动）
  await send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.confirm = () => true; window.__scrolls = []; Element.prototype.scrollIntoView = function () { window.__scrolls.push(this.dataset ? this.dataset.turnId ?? null : null); };' });
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });

  const CARD = `[...document.querySelectorAll('.chat-discussion')].pop()`;
  const cardState = () => evalJs(`(() => { const c = ${CARD}; return c === undefined ? null : {
    status: c.querySelector('.chat-discussion__status')?.textContent ?? '', round: c.querySelector('.chat-discussion__round')?.textContent ?? '', note: c.querySelector('.chat-discussion__note')?.textContent ?? '',
    speeches: [...c.querySelectorAll('.chat-discussion__speech')].map((s) => ({ name: s.querySelector('.chat-agent-name')?.textContent ?? '', role: s.querySelector('.chat-discussion__role')?.textContent ?? '',
      badge: s.querySelector('[class*="badge--status-"]')?.className ?? '', interjections: [...s.querySelectorAll('.chat-discussion__interjections li')].map((n) => n.textContent), reply: [...s.querySelectorAll(':scope > .chat-reply__text, :scope > .chat-code')].map((n) => n.textContent).join(' ').replace(/\\s+/g, ' ').slice(0, 120),
      process: s.querySelectorAll('details.chat-discussion__process').length, link: s.querySelector('.chat-discussion__task-link')?.getAttribute('href') ?? '' })),
    summary: [...c.querySelectorAll('.chat-discussion__summary .chat-reply__text')].map((n) => n.textContent).join(' ').replace(/\\s+/g, ' ').slice(0, 120), pending: [...c.querySelectorAll('.chat-discussion__pending li')].map((n) => n.textContent),
    buttons: [...c.querySelectorAll('.chat-discussion__controls button')].map((b) => ({ action: b.dataset.action, disabled: b.disabled })), hasInterjectForm: c.querySelector('form[data-chat-form="discussion-interject"]') !== null,
  }; })()`);
  const lastTurn = () => `[...document.querySelectorAll('.chat-turn')].pop()`;
  const turnSettled = () => evalJs(`${lastTurn()}?.querySelector('.chat-turn__head [class*="badge--status-"]')?.className.includes('succeeded') === true && document.querySelector('.chat-turn [data-action]') === null`);
  const openChatHome = async (agentId) => {
    await send('Page.navigate', { url: `${BASE}/#/chat` });
    await waitFor('对话首页渲染', () => evalJs(`document.querySelector('textarea[data-field="draft"]') !== null`), 30000);
    await evalJs(`(() => { const s = document.querySelector('select[data-field="agent"]'); s.value = ${JSON.stringify(agentId)}; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`);
    await sleep(400);
  };
  const sendText = (text) => evalJs(`(() => { const t = document.querySelector('textarea[data-field="draft"]'); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('form[data-chat-form="send"]').requestSubmit(); return true; })()`);
  const setField = (field, value) => evalJs(`(() => { const el = document.querySelector('[data-field="${field}"]'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return el.value; })()`);
  /** 写操作受理后的读刷新期间写闸门仍占用（在途期间忽略点击）：点击后等待条件成立，未成立则再点，最多 3 次 */
  async function clickUntil(selector, cond, desc, waitMs = 4000) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await evalJs(`document.querySelector(${JSON.stringify(selector)})?.click(); true`);
      const ok = await waitFor(desc, cond, waitMs, 150).then(() => true).catch(() => false);
      if (ok) return attempt;
    }
    throw new Error(`点击未生效：${desc}`);
  }
  /** 发起互谈：填议题与轮数（参与者沿用表单默认勾选）并提交，等到卡片出现 */
  const startDiscussion = async (topic, rounds) => {
    await waitFor('发起表单出现', () => evalJs(`document.querySelector('form[data-chat-form="start-discussion"]') !== null`), 30000);
    await setField('discussion-topic', topic);
    await setField('discussion-rounds', String(rounds));
    await evalJs(`document.querySelector('form[data-chat-form="start-discussion"]').requestSubmit(); true`);
    await waitFor('互谈卡片出现', async () => (await cardState()) !== null && (await evalJs(`document.querySelector('form[data-chat-form="start-discussion"]') === null`)), 30000);
  };

  // ---- 1. Token 送达 → 对话首页 → 以主持人为主 Agent 发消息建会话 → 添加两名参与者 ----
  await send('Page.navigate', { url: `${BASE}/#token=${TOKEN}` });
  await waitFor('Token fragment 消费', () => evalJs(`sessionStorage.getItem('shanhai-portal-token') === ${JSON.stringify(TOKEN)} && location.hash === ''`), 30000);
  await openChatHome('chat-moderator-demo');
  await sendText('列出文档并讨论第八阶段还缺什么');
  await waitFor('首条回合完成', turnSettled, 120000);
  const addParticipant = async (agentId) => {
    const before = await evalJs(`document.querySelectorAll('.chat-participants__item').length`);
    await setField('participant', agentId);
    await evalJs(`document.querySelector('form[data-chat-form="add-participant"]').requestSubmit(); true`);
    await waitFor(`参与者条出现 ${agentId}`, () => evalJs(`document.querySelectorAll('.chat-participants__item').length >= ${before + 1}`), 30000);
  };
  await addParticipant('chat-panelist-demo');
  await addParticipant('chat-worker-demo');
  await sleep(800);
  const s1 = await evalJs(`({ items: [...document.querySelectorAll('.chat-participants__item')].map((li) => li.textContent.replace(/\\s+/g, ' ').trim()), form: document.querySelector('form[data-chat-form="start-discussion"]') !== null,
    admission: document.querySelector('.chat-discussion-form > .hint')?.textContent ?? '', checked: [...document.querySelectorAll('input[data-field="discussion-participant"]')].filter((i) => i.checked).map((i) => i.value),
    max: document.querySelector('.chat-discussion-form__max')?.textContent ?? '' })`);
  check('D1 主持人为主 Agent 的会话：添加两名参与者后出现发起表单，表单明示只读准入（L0 只读工具 / L3 仍逐次审批 / 发起时校验）；参与者默认全选；默认 2 轮时最多发言数 = 2 × 2 + 2 = 6',
    s1.items.length === 3 && s1.form && ['只读工具', 'L0', '逐次审批', '发起时校验'].every((k) => s1.admission.includes(k))
    && JSON.stringify(s1.checked) === JSON.stringify(['chat-panelist-demo', 'chat-worker-demo']) && s1.max.includes('最多发言数') && s1.max.includes('6'), s1);
  await shot('01-conversation-start-form');

  // ---- 2. 发起 → 插话 → 下一位触发审批（演示提供方即时返回，未赶上则重新发起） ----
  const INTERJECTION = '请先确认再发言';
  let approvalTurnId = null;
  let pendingSeen = false;
  let attempts = 0;
  for (; attempts < MAX_ATTEMPTS; attempts += 1) {
    await startDiscussion(`列出文档并讨论第八阶段还缺什么（第 ${attempts + 1} 次发起）`, 1);
    // 第二条发言条目（第一位参与者）出现 = 其输入已定，此刻提交的插话将带给下一位
    await waitFor('第二条发言条目出现', async () => ((await cardState())?.speeches.length ?? 0) >= 2, 60000, 60);
    await setField('discussion-text', INTERJECTION);
    await evalJs(`document.querySelector('form[data-chat-form="discussion-interject"]').requestSubmit(); true`);
    pendingSeen = (await waitFor('待带入的插话列表', async () => ((await cardState())?.pending ?? []).some((t) => t.includes(INTERJECTION)), 1500, 50).then(() => true).catch(() => false)) || pendingSeen;
    const outcome = await waitFor('插话落到下一位发言（触发审批）或互谈已走完', async () => {
      const st = await cardState();
      if (st.status === '已结束') return 'ended';
      return st.speeches.some((s) => s.interjections.some((t) => t.includes(INTERJECTION))) ? 'attached' : null;
    }, 60000, 100).catch(() => 'timeout');
    if (outcome === 'attached') break;
    log({ interjectRetry: { attempt: attempts + 1, outcome } });
    await waitFor('互谈卡片停止变化（已结束）', async () => (await cardState())?.status === '已结束', 60000);
  }
  // 下一位发言先入会话队列（上一条发言的执行进程收尾后才派发），真正跑到 work-confirm 才进入「等待审批」
  await waitFor('下一位发言回合出现审批卡片', () => evalJs(`document.querySelector('.chat-turn [data-action="approve"]:not([data-child-task-id])') !== null`), 60000, 100);
  const s2 = await (async () => ({ st: await cardState(), turn: await evalJs(`(() => { const t = [...document.querySelectorAll('.chat-turn')].find((n) => n.querySelector('[data-action="approve"]:not([data-child-task-id])') !== null); return t === undefined ? null : { turnId: t.dataset.turnId, text: t.querySelector('.chat-approval__text')?.textContent ?? '' }; })()`) }))();
  approvalTurnId = s2.turn?.turnId ?? null;
  if (approvalTurnId === null) {
    const cid = await evalJs(`location.hash.split('/').pop()`);
    const d = await api(`/api/chat/conversations/${encodeURIComponent(cid)}`);
    log({ debugTurns: await evalJs(`[...document.querySelectorAll('.chat-turn')].map((t) => ({ id: t.dataset.turnId, cls: t.className, card: t.querySelector('.chat-approval')?.textContent ?? null, actions: [...t.querySelectorAll('[data-action]')].map((b) => b.dataset.action) }))`), debugApi: (d?.turns ?? []).map((t) => ({ id: t.turnId, status: t.taskStatus, approval: t.approval, discussion: t.discussion === undefined ? 'undef' : t.discussion })) });
  }
  check('D2 发起后：互谈卡片为「进行中」，头部为「第 1 / 1 轮 · 下一位：<署名>」；插话提交后出现「待带入的插话」列表，并随下一位发言的输入带入（发言条目内显示「用户插话：…」）；该参与者声明 work-confirm，其回合出现审批卡片',
    attempts < MAX_ATTEMPTS && s2.st.status === '进行中' && s2.st.round.includes('第 1 / 1 轮') && s2.st.round.includes('下一位：') && pendingSeen
    && s2.st.speeches.some((s) => s.interjections.some((t) => t.includes(INTERJECTION))) && approvalTurnId !== null && s2.turn.text.length > 0,
    { attempts: attempts + 1, pendingSeen, round: s2.st.round, speeches: s2.st.speeches.map((s) => `${s.name}·${s.role}`), approval: s2.turn });
  await shot('02-discussion-interjection-approval');

  // ---- 3. 暂停请求 / 撤回（当前发言等待审批期间，互谈仍在进行） ----
  await clickUntil('[data-action="discussion-pause"]', async () => (await cardState())?.note.includes('将在当前发言结束后暂停'), '暂停请求提示出现');
  const s3 = await cardState();
  check('D3 点「暂停」后：说明「将在当前发言结束后暂停」；「暂停」不可再点、「继续」可用、「停止」可用；互谈状态仍为「进行中」',
    s3.status === '进行中' && JSON.stringify(s3.buttons) === JSON.stringify([{ action: 'discussion-pause', disabled: true }, { action: 'discussion-resume', disabled: false }, { action: 'discussion-stop', disabled: false }]), s3);
  await shot('03-discussion-pause-requested');
  await clickUntil('[data-action="discussion-resume"]', async () => { const st = await cardState(); return st.note === '' && st.buttons[0].disabled === false; }, '暂停请求撤回');
  const s4 = await cardState();
  check('D4 暂停尚未生效时点「继续」= 撤回暂停请求：提示消失；「暂停」恢复可用、「继续」不可用（进行中且未请求暂停时「继续」无意义）',
    s4.note === '' && JSON.stringify(s4.buttons) === JSON.stringify([{ action: 'discussion-pause', disabled: false }, { action: 'discussion-resume', disabled: true }, { action: 'discussion-stop', disabled: false }]), s4.buttons);

  // ---- 4. 批准 → 续跑 → 主持人总结 → 互谈结束 ----
  await clickUntil('[data-action="approve"]:not([data-child-task-id])', () => evalJs(`document.querySelector('[data-action="resume"]') !== null`), '回合出「续跑」', 15000);
  // 续跑要拉起子进程跑完当前发言，再依次派发主持人总结发言（各自独立进程），给足时间
  await clickUntil('[data-action="resume"]', async () => (await cardState())?.status === '已结束', '互谈结束', 60000);
  await sleep(1500); // 收尾后补读事件、重绘
  const s5 = await cardState();
  check('D5 批准并续跑后当前发言完成，轮次用完进入总结，互谈为「已结束」（头部显示结束原因「轮次已用完」）；共 4 条署名发言，顺序与角色为 主持人开场 / 参与者发言 / 工作参与者发言（含用户插话）/ 主持人总结；回答位固定显示主持人总结；每条发言带发言任务链接；已结束不出控件与插话框',
    s5.status === '已结束' && s5.round === '轮次已用完' && s5.speeches.length === 4
    && s5.speeches[0].name.includes('互谈主持人') && s5.speeches[0].role === '主持人开场'
    && s5.speeches[1].name.includes('互谈参与者') && s5.speeches[1].role === '发言'
    && s5.speeches[2].name.includes('对话工作 Agent') && s5.speeches[2].role === '发言' && s5.speeches[2].reply.includes('已按用户插话完成确认')
    && s5.speeches[3].name.includes('互谈主持人') && s5.speeches[3].role === '主持人总结'
    && s5.speeches.every((s) => s.badge.includes('badge--status-succeeded') && /^#\/tasks\/.+/.test(s.link))
    && s5.summary.includes('共识') && s5.buttons.length === 0 && !s5.hasInterjectForm,
    { status: s5.status, round: s5.round, speeches: s5.speeches, summary: s5.summary });
  const s6 = await evalJs(`({ scrolls: window.__scrolls, process: [...document.querySelectorAll('.chat-discussion__process summary')].map((n) => n.textContent), inStream: [...document.querySelectorAll('.chat-turn')].map((t) => t.dataset.turnId), form: document.querySelector('form[data-chat-form="start-discussion"]') !== null })`);
  check('D6 流跟随：互谈进行期间页面随当前发言切换滚动到对应回合（至少滚到等待审批的那条发言回合，同一回合不重复滚动）；发言回合仍按原样出现在消息流中；互谈结束后发起表单重新出现',
    approvalTurnId !== null && s6.scrolls.includes(approvalTurnId) && s6.scrolls.every((id, i) => i === 0 || id !== s6.scrolls[i - 1]) && s6.inStream.includes(approvalTurnId) && s6.form, s6);
  await shot('04-discussion-ended-summary');

  // ---- 5. 再发起一次并立即停止 ----
  let stopRound = '';
  let stopAttempts = 0;
  for (; stopAttempts < MAX_ATTEMPTS && stopRound !== '发起人已停止'; stopAttempts += 1) {
    await startDiscussion(`立即停止的互谈（第 ${stopAttempts + 1} 次发起）`, 1);
    await evalJs(`${CARD}.querySelector('[data-action="discussion-stop"]').click(); true`);
    await waitFor('互谈变为已结束', async () => ['已结束'].includes((await cardState())?.status), 30000);
    await sleep(800);
    stopRound = (await cardState())?.round ?? '';
    if (stopRound !== '发起人已停止') log({ stopRetry: { attempt: stopAttempts, round: stopRound } });
  }
  const conversationId = await evalJs(`location.hash.split('/').pop()`);
  const detail = await api(`/api/chat/conversations/${encodeURIComponent(conversationId)}`);
  const stopped = (detail?.discussions ?? []).find((d) => typeof d.topic === 'string' && d.topic.startsWith('立即停止的互谈'));
  const s7 = await cardState();
  check('D7 再发起并立即点「停止」（确认框确认）：互谈立即为「已结束」，头部显示结束原因「发起人已停止」；接口投影 endReason = user_stopped；已结束不出控件与插话框',
    stopRound === '发起人已停止' && stopped?.endReason === 'user_stopped' && stopped?.status === 'ended' && s7.buttons.length === 0 && !s7.hasInterjectForm, { round: stopRound, api: stopped === undefined ? null : { status: stopped.status, endReason: stopped.endReason, speeches: stopped.speeches?.length }, attempts: stopAttempts });
  await shot('05-discussion-stopped');

  // ---- 6. 对照：8B 委托演示（无互谈边界标记 → 旧规则）在同一页面照常走通 ----
  await openChatHome('chat-assistant-demo');
  await sendText('请委托 chat-worker-demo 处理：列出文档（走查对照路径）');
  await waitFor('根回合审批卡片（task-delegate）', () => evalJs(`document.querySelector('[data-action="approve"]:not([data-child-task-id])') !== null`), 120000);
  await clickUntil('[data-action="approve"]:not([data-child-task-id])', () => evalJs(`document.querySelector('[data-action="resume"]') !== null`), '根回合出「续跑」');
  await clickUntil('[data-action="resume"]', () => evalJs(`document.querySelector('[data-action="approve"][data-child-task-id]') !== null`), '子卡片出「批准 / 驳回」', 60000);
  await clickUntil('[data-action="approve"][data-child-task-id]', () => evalJs(`document.querySelector('[data-action="resume-child"]') !== null`), '子卡片出「续跑子回合」', 15000);
  await clickUntil('[data-action="resume-child"]', () => evalJs(`document.querySelector('[data-action="resume"]') !== null && document.querySelector('[data-action="resume-child"]') === null`), '根回合出「续跑主回合」', 60000);
  await clickUntil('[data-action="resume"]', async () => (await turnSettled()) === true, '根回合收尾', 60000);
  await sleep(1200);
  const s8 = await evalJs(`({ discussions: document.querySelectorAll('.chat-discussion').length, childCards: document.querySelectorAll('.chat-child').length, childBadge: document.querySelector('.chat-child [class*="badge--status-"]')?.className ?? '', rootReply: document.querySelector('.chat-turn .chat-reply--final')?.textContent?.replace(/\\s+/g, ' ').slice(0, 160) ?? '' })`);
  check('C1 对照：路由 Agent 的委托演示照常走通（根审批 → 子卡片 work-confirm 审批 → 续跑子回合 → 续跑主回合 → 根回合给出回答），会话内不出现互谈卡片',
    s8.discussions === 0 && s8.childCards === 1 && s8.childBadge.includes('badge--status-succeeded') && s8.rootReply.length > 0, s8);
  await shot('06-control-delegation');

  const networkErrors = consoleErrors.filter((e) => e.startsWith('log.network'));
  const jsErrors = consoleErrors.filter((e) => !e.startsWith('log.network'));
  check('D8 走查全程浏览器控制台零 JS 错误 / 未捕获异常（网络层条目单列）', jsErrors.length === 0, { jsErrors: jsErrors.length, network: networkErrors.length, networkSample: networkErrors.slice(0, 5) });
} catch (err) {
  fatal = err instanceof Error ? err.message : String(err);
  log({ fatal });
} finally {
  try { ws?.close(); } catch { /* 已关闭 */ }
  // 只回收 CDP 端口占用者（不按映像名杀 msedge）
  const owners = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(`127.0.0.1:${CDP_PORT} `) && l.includes('LISTENING'));
  for (const pid of new Set(owners.map((l) => l.trim().split(/\s+/).pop()))) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  if (portal !== null && portal.pid !== undefined && portal.exitCode === null) spawnSync('taskkill', ['/pid', String(portal.pid), '/T', '/F'], { stdio: 'ignore' });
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
