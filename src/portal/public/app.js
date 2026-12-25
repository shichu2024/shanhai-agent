"use strict";
(() => {
  // src/portal/ui/routes.ts
  function splitQuery(raw) {
    const q = raw.indexOf("?");
    if (q < 0) return { path: raw, query: "" };
    return { path: raw.slice(0, q), query: raw.slice(q + 1) };
  }
  function parseQuery(query) {
    const out = {};
    if (!query) return out;
    for (const [key, value] of new URLSearchParams(query)) out[key] = value;
    return out;
  }
  function detailRoute(view, raw, query, hash) {
    let id;
    try {
      id = decodeURIComponent(raw);
    } catch {
      id = null;
    }
    if (id === null) return { route: { view: "not-found", hash }, query };
    return { route: { view, id }, query };
  }
  function parseHash(hash) {
    const raw = hash.startsWith("#") ? hash.slice(1) : hash;
    const { path, query } = splitQuery(raw);
    const q = parseQuery(query);
    if (path === "" || path === "/") return { route: { view: "chat" }, query: q };
    if (path === "/tasks") return { route: { view: "tasks" }, query: q };
    if (path === "/chat") return { route: { view: "chat" }, query: q };
    const chat = /^\/chat\/([^/]+)$/.exec(path);
    if (chat) return detailRoute("chat-conversation", chat[1], q, hash);
    const task = /^\/tasks\/([^/]+)$/.exec(path);
    if (task) return detailRoute("task-detail", task[1], q, hash);
    if (path === "/approvals") return { route: { view: "approvals" }, query: q };
    const approval = /^\/approvals\/([^/]+)$/.exec(path);
    if (approval) return detailRoute("approval-detail", approval[1], q, hash);
    if (path === "/observe") return { route: { view: "observe" }, query: q };
    if (path === "/observe/capabilities") return { route: { view: "observe-capabilities" }, query: q };
    if (path === "/observe/evolution") return { route: { view: "observe-evolution" }, query: q };
    const evolution = /^\/observe\/evolution\/([^/]+)$/.exec(path);
    if (evolution) return detailRoute("observe-evolution-detail", evolution[1], q, hash);
    if (path === "/observe/evidence") return { route: { view: "observe-evidence" }, query: q };
    if (path === "/agents") return { route: { view: "agents" }, query: q };
    const agent = /^\/agents\/([^/]+)$/.exec(path);
    if (agent) return detailRoute("agent-detail", agent[1], q, hash);
    return { route: { view: "not-found", hash }, query: q };
  }
  function legacyRedirect(hash) {
    const raw = hash.startsWith("#") ? hash.slice(1) : hash;
    const { path, query } = splitQuery(raw);
    let target = null;
    if (path === "/capabilities") target = "/observe/capabilities";
    else if (path === "/evolution") target = "/observe/evolution";
    else if (path === "/evidence") target = "/observe/evidence";
    else {
      const evolution = /^\/evolution\/([^/]+)$/.exec(path);
      if (evolution) target = `/observe/evolution/${evolution[1]}`;
    }
    if (target === null) return null;
    return `#${target}${query ? `?${query}` : ""}`;
  }

  // src/portal/ui/nav.ts
  var OBSERVE_TABS = [
    { key: "overview", label: "总控", hash: "#/observe" },
    { key: "capabilities", label: "白泽·能力", hash: "#/observe/capabilities" },
    { key: "evolution", label: "女娲·演进", hash: "#/observe/evolution" },
    { key: "evidence", label: "夔牛·证据", hash: "#/observe/evidence" }
  ];
  function activeNavKey(view) {
    if (view === "chat" || view === "chat-conversation") return "chat";
    if (view === "tasks" || view === "task-detail") return "tasks";
    if (view === "approvals" || view === "approval-detail") return "approvals";
    if (view === "observe" || view === "observe-capabilities" || view === "observe-evolution" || view === "observe-evolution-detail" || view === "observe-evidence") return "observe";
    return null;
  }
  function activeObserveTabKey(view) {
    if (view === "observe") return "overview";
    if (view === "observe-capabilities") return "capabilities";
    if (view === "observe-evolution" || view === "observe-evolution-detail") return "evolution";
    if (view === "observe-evidence") return "evidence";
    return null;
  }
  var BEAST_HEADERS = {
    "chat": { beast: "麒麟", engineer: "对话", tagline: "门户交互层：选 Agent、发消息、审批与续跑", icon: "麒" },
    "chat-conversation": { beast: "麒麟", engineer: "对话", tagline: "门户交互层：选 Agent、发消息、审批与续跑", icon: "麒" },
    "tasks": { beast: "应龙", engineer: "任务工作台", tagline: "任务执行域：调度、运行与状态机", icon: "应" },
    "task-detail": { beast: "应龙", engineer: "任务工作台", tagline: "任务执行域：调度、运行与状态机", icon: "应" },
    "approvals": { beast: "玄武", engineer: "审批中心", tagline: "审批与发布守卫：风险分级与写前脱敏", icon: "玄" },
    "approval-detail": { beast: "玄武", engineer: "审批中心", tagline: "审批与发布守卫：风险分级与写前脱敏", icon: "玄" },
    "observe-capabilities": { beast: "白泽", engineer: "能力登记", tagline: "Capability Registry：能力画像与登记", icon: "白" },
    "observe-evolution": { beast: "女娲", engineer: "演进候选", tagline: "Evolution：演进候选清单（只读）", icon: "女" },
    "observe-evolution-detail": { beast: "女娲", engineer: "演进候选", tagline: "Evolution：演进候选清单（只读）", icon: "女" },
    "observe-evidence": { beast: "夔牛", engineer: "证据存证", tagline: "Evidence Store：证据存证与追溯", icon: "夔" }
  };
  function beastHeaderOf(view) {
    return BEAST_HEADERS[view] ?? null;
  }

  // src/portal/ui/token.ts
  var TOKEN_KEY = "shanhai-portal-token";
  function loadToken() {
    return sessionStorage.getItem(TOKEN_KEY) ?? "";
  }
  function saveToken(value) {
    sessionStorage.setItem(TOKEN_KEY, value);
  }
  function clearToken() {
    sessionStorage.removeItem(TOKEN_KEY);
  }
  function consumeTokenFragment() {
    const m = /^#token=(.+)$/.exec(location.hash);
    if (!m) return null;
    saveToken(m[1]);
    history.replaceState(null, "", location.pathname + location.search);
    return m[1];
  }

  // src/portal/ui/connection.ts
  var CONNECTION_LABELS = {
    connected: "已连接",
    reconnecting: "重连中",
    disconnected: "已断开"
  };
  function initialConnection() {
    return { phase: "connected", failStreak: 0, firstFailureAt: null };
  }
  function outcomeFor(status) {
    if (status === "network-error") return "fail";
    if (status >= 500) return "fail";
    if (status === 401 || status === 403) return "ignored";
    return "ok";
  }
  function nextConnection(prev, outcome, now) {
    if (outcome === "ignored") return prev;
    if (outcome === "ok") return initialConnection();
    const failStreak = prev.failStreak + 1;
    const firstFailureAt = prev.firstFailureAt ?? now;
    return { phase: failStreak >= 2 ? "reconnecting" : prev.phase, failStreak, firstFailureAt };
  }
  function evaluateConnection(state, now) {
    if (state.phase === "reconnecting" && state.firstFailureAt !== null && now - state.firstFailureAt >= 3e4) {
      return { ...state, phase: "disconnected" };
    }
    return state;
  }

  // src/portal/ui/poll.ts
  function createPoller(opts) {
    let handle = null;
    let running = false;
    let visible = true;
    function schedule() {
      handle = opts.timerHost.set(run, opts.intervalMs);
    }
    async function run() {
      handle = null;
      if (!running || !visible) return;
      try {
        await opts.fn();
      } catch {
      }
      if (running && visible) schedule();
    }
    return {
      start() {
        if (running) return;
        running = true;
        if (visible) schedule();
      },
      stop() {
        running = false;
        if (handle !== null) {
          opts.timerHost.clear(handle);
          handle = null;
        }
      },
      onVisibility(visibleNext) {
        visible = visibleNext;
        if (!running) return;
        if (!visibleNext) {
          if (handle !== null) {
            opts.timerHost.clear(handle);
            handle = null;
          }
          return;
        }
        void run();
      }
    };
  }

  // src/portal/ui/components.ts
  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => {
      switch (c) {
        case "&":
          return "&amp;";
        case "<":
          return "&lt;";
        case ">":
          return "&gt;";
        case '"':
          return "&quot;";
        default:
          return "&#39;";
      }
    });
  }
  var STATUS_LABELS = {
    created: "已创建",
    queued: "排队中",
    running: "运行中",
    paused: "已暂停",
    succeeded: "已完成",
    failed: "失败",
    cancelled: "已取消"
  };
  function statusBadgeHtml(status) {
    const label = STATUS_LABELS[status] ?? status;
    return `<span class="badge badge--status-${esc(status)}"><span class="badge__dot"></span>${esc(label)}</span>`;
  }
  function riskBadgeHtml(level) {
    const high = level === "L3" || level === "L4";
    return `<span class="badge badge--risk${high ? " badge--danger" : ""}">${esc(level)}</span>`;
  }
  function buttonHtml(label, kind = "secondary", extra = "") {
    return `<button type="button" class="btn btn--${kind}"${extra ? ` ${extra}` : ""}>${esc(label)}</button>`;
  }
  function emptyStateHtml(opts) {
    const action = opts.actionLabel ? `<button type="button" class="btn btn--primary"${opts.actionAttrs ? ` ${opts.actionAttrs}` : ""}>${esc(opts.actionLabel)}</button>` : "";
    const hint = opts.hint ? `<p class="empty-state__hint">${esc(opts.hint)}</p>` : "";
    return `<div class="empty-state"><div class="empty-state__icon" aria-hidden="true"></div><p class="empty-state__title">${esc(opts.title)}</p>${hint}${action}</div>`;
  }
  function loadingStateHtml() {
    return '<div class="loading-state" role="status">加载中……</div>';
  }
  function cardHtml(opts) {
    const actions = opts.actionsHtml ? `<div class="card__actions">${opts.actionsHtml}</div>` : "";
    return `<section class="card"><header class="card__header"><h3 class="card__title">${esc(opts.title)}</h3>${actions}</header><div class="card__body">${opts.body}</div></section>`;
  }
  function tableHtml(opts) {
    const head = opts.columns.map((c) => `<th scope="col">${esc(c)}</th>`).join("");
    return `<div class="table-wrap"><table class="table">${opts.caption ? `<caption>${esc(opts.caption)}</caption>` : ""}<thead><tr>${head}</tr></thead><tbody>${opts.rowsHtml}</tbody></table></div>`;
  }
  function toastHtml(message, type = "info") {
    return `<div class="toast toast--${type}" role="${type === "error" ? "alert" : "status"}">${esc(message)}</div>`;
  }
  function pageHeaderHtml(opts) {
    const beast = beastHeaderOf(opts.view);
    const beastRow = beast ? `<div class="beast-row"><span class="beast-row__icon" aria-hidden="true">${esc(beast.icon)}</span><span class="beast-row__name">${esc(beast.beast)}·${esc(beast.engineer)}</span><span class="beast-row__tagline">${esc(beast.tagline)}</span></div>` : "";
    const actions = opts.actionsHtml ? `<div class="page-header__actions">${opts.actionsHtml}</div>` : "";
    return `<header class="page-header">${beastRow}<h2 class="page-header__title">${esc(opts.title)}</h2>${actions}</header>`;
  }

  // src/portal/ui/format.ts
  function pad2(n) {
    return String(n).padStart(2, "0");
  }
  function formatTimestamp(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  function relativeTime(iso, now) {
    const t = new Date(iso).getTime();
    if (Number.isNaN(t)) return "—";
    const diff = Math.max(0, now - t);
    const seconds = Math.floor(diff / 1e3);
    if (seconds < 10) return "刚刚";
    if (seconds < 60) return `${seconds} 秒前`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
    return `${Math.floor(seconds / 86400)} 天前`;
  }
  function shortId(id) {
    return id.slice(0, 8);
  }
  function formatThousands(n) {
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  // src/portal/ui/pages.ts
  var PAGE_TITLES = {
    "tasks": "任务列表",
    "task-detail": "任务详情",
    "approvals": "待办审批",
    "approval-detail": "审批详情",
    "observe": "观测·总控",
    "observe-capabilities": "观测·白泽·能力",
    "observe-evolution": "观测·女娲·演进",
    "observe-evolution-detail": "观测·女娲·演进·详情",
    "observe-evidence": "观测·夔牛·证据",
    "agents": "Agent 目录",
    "agent-detail": "Agent 详情",
    // 第八阶段 8-2：对话入口两 view
    "chat": "麒麟·对话",
    "chat-conversation": "对话会话"
  };
  function detailTitle(view, id) {
    return `${PAGE_TITLES[view]}（${shortId(id)}）`;
  }
  function observeTabsHtml(view) {
    const active = activeObserveTabKey(view);
    const tabs = OBSERVE_TABS.map((t) => {
      const isActive = t.key === active;
      return `<a class="tab${isActive ? " active" : ""}" href="${t.hash}"${isActive ? ' aria-current="page"' : ""}>${esc(t.label)}</a>`;
    }).join("");
    return `<nav class="tabs" aria-label="观测二级导航">${tabs}</nav>`;
  }
  function loadingPage(view, opts) {
    const title = opts?.id ? detailTitle(view, opts.id) : PAGE_TITLES[view];
    return `${pageHeaderHtml({ view, title })}${loadingStateHtml()}`;
  }
  function renderContent(route, query) {
    switch (route.view) {
      case "tasks":
        return loadingPage("tasks");
      case "task-detail":
        return loadingPage("task-detail", { id: route.id });
      case "approvals":
        return loadingPage("approvals");
      case "approval-detail":
        return loadingPage("approval-detail", { id: route.id });
      case "observe":
        return `${observeTabsHtml("observe")}${loadingPage("observe")}`;
      case "observe-capabilities":
        return `${observeTabsHtml("observe-capabilities")}${loadingPage("observe-capabilities")}`;
      case "observe-evolution":
        return `${observeTabsHtml("observe-evolution")}${loadingPage("observe-evolution")}`;
      case "observe-evolution-detail":
        return `${observeTabsHtml("observe-evolution-detail")}${loadingPage("observe-evolution-detail", { id: route.id })}`;
      case "observe-evidence":
        return `${observeTabsHtml("observe-evidence")}${loadingPage("observe-evidence")}`;
      case "agents":
        return loadingPage("agents");
      case "agent-detail":
        return loadingPage("agent-detail", { id: route.id });
      case "chat":
        return loadingPage("chat");
      case "chat-conversation":
        return loadingPage("chat-conversation", { id: route.id });
      case "not-found":
        return `<div class="error-state" role="alert"><p class="error-state__message">未找到视图：${esc(route.hash)}</p><a class="btn btn--primary" href="#/chat">返回首页</a></div>`;
    }
  }

  // src/portal/ui/client.ts
  function asViolations(value) {
    if (!Array.isArray(value) || value.length === 0) return void 0;
    const rows = [];
    for (const item of value) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return void 0;
      const row = item;
      if (typeof row.agentId !== "string" || typeof row.toolId !== "string" || typeof row.reason !== "string") return void 0;
      rows.push({ agentId: row.agentId, toolId: row.toolId, reason: row.reason });
    }
    return rows;
  }
  function headers(deps, extra) {
    const h = { ...extra };
    const token = deps.token();
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }
  async function toResult(res) {
    if (!res.ok) {
      let body = {};
      try {
        body = await res.json();
      } catch {
      }
      const violations = asViolations((typeof body.detail === "object" && body.detail !== null && !Array.isArray(body.detail) ? body.detail : {}).violations);
      return {
        ok: false,
        kind: "http",
        status: res.status,
        code: typeof body.code === "string" ? body.code : "unknown",
        message: typeof body.message === "string" ? body.message : `HTTP ${res.status}`,
        ...violations === void 0 ? {} : { violations }
      };
    }
    try {
      return { ok: true, data: await res.json() };
    } catch {
      return { ok: false, kind: "network" };
    }
  }
  async function apiGet(path, deps) {
    try {
      const res = await deps.fetchImpl(path, { headers: headers(deps) });
      return await toResult(res);
    } catch {
      return { ok: false, kind: "network" };
    }
  }
  async function apiPost(path, body, deps) {
    try {
      const res = await deps.fetchImpl(path, {
        method: "POST",
        headers: headers(deps, { "Content-Type": "application/json" }),
        body: JSON.stringify(body)
      });
      return await toResult(res);
    } catch {
      return { ok: false, kind: "network" };
    }
  }
  async function apiOpenStream(path, deps, signal) {
    return deps.fetchImpl(path, { headers: headers(deps), signal });
  }

  // src/portal/ui/errors.ts
  var AUTH_EXPIRED_TEXT = "登录状态已失效——请从启动门户的终端重新打开（启动时会自动完成登录，无需手动操作）";
  var UI_ERROR_TEXT = {
    // server.ts 错误面
    unauthorized: AUTH_EXPIRED_TEXT,
    host_forbidden: "仅供本机访问",
    // TASK-402（R1）：请求体超过 1 MiB 上限（server.ts 直发 413，不经 errormap）
    payload_too_large: "提交的内容过大，请精简后重试",
    unsupported_media_type: "不应出现的 415（unsupported_media_type）——前端只用 GET/POST + JSON，出现即前端缺陷，已如实展示",
    method_not_allowed: "不应出现的 405（method_not_allowed）——前端只用 GET/POST，出现即前端缺陷，已如实展示",
    // api.ts 参数校验
    bad_request: "请求参数无效",
    invalid_task_id: "请求参数无效（taskId 白名单违规）",
    invalid_ref: "证据 ref 格式非法",
    invalid_bound: "趋势时间参数非法（invalid_bound）",
    invalid_bucket: "趋势 bucket 参数非法（invalid_bucket）",
    // TASK-402（R1）：/api/* 路径参数畸形编码（TASK-398 引入的结构化 400）
    invalid_path_encoding: "请求的地址格式有误，请从列表页重新进入",
    // errormap 结构化码
    not_found: "对象不存在（可能已终局），刷新查看",
    already_decided: "该审批已决议（approve/deny 竞态后到方），刷新查看",
    task_not_paused: "任务当前状态不可续跑（已续跑或已终局）",
    version_mismatch: "审批绑定版本与任务当前版本不一致，刷新核对",
    timeout_applied: "请求已被惰性超时终局（denied + 任务终局），刷新查看",
    cross_process_graceful_unsupported: "跨进程任务不支持优雅取消——请改用强制中止（force）",
    invalid_state: "任务当前状态不可取消（已终局或尚未进入队列），刷新查看",
    not_implemented: "该能力为预留位，暂未实现（not_implemented）",
    // 第八阶段 8-1b（设计 §4.4.3）：对话入口五码（文案按设计表逐字）+ 服务面 404 两码
    invalid_message: "这条消息无法发送：内容为空、过长，或当前对话助手无法处理",
    chat_not_configured: "对话助手尚未就绪——请按设置指引完成安装",
    turn_not_resumable: "该回合当前不可续跑（已续跑或已结束），刷新查看",
    approval_pending: "请先处理该回合的审批请求",
    portal_busy: "另一次对话仍在执行，稍后再续跑",
    conversation_not_found: "会话不存在（可能已被移除），请刷新后重新开始",
    turn_not_found: "该回合不存在，刷新查看",
    // 第八阶段 8B-2（设计 §12.5）：续跑目标判不出唯一（须显式 target，不猜）
    resume_target_ambiguous: "判不出唯一续跑目标",
    // 第八阶段 8C-1（设计 V0.4 §6.1）：Agent 互谈四码（呈现归 8C-2，此处只保证不落未知码兜底）
    invalid_discussion: "无法发起这次讨论：议题、参与者或轮数设置不合法，请调整后重试",
    discussion_running: "本会话已有一场讨论正在进行，请等它结束或先停止",
    discussion_not_found: "这场讨论不存在（可能已被移除），请刷新查看",
    discussion_not_running: "这场讨论当前不在进行中，请刷新查看",
    // errormap 无 code 通用错误兜底（500）
    internal_error: "服务内部错误，请稍后重试；若持续出现请查看门户启动日志"
  };
  var NETWORK_ERROR_TEXT = "连接断开，操作结果未知——刷新核对后重试";
  function explainFailure(failure) {
    if (failure.kind === "network") return NETWORK_ERROR_TEXT;
    const known = UI_ERROR_TEXT[failure.code];
    if (known) return known;
    return `${failure.code}：${failure.message}`;
  }

  // src/portal/ui/pageCtx.ts
  function ds(dataset, kebab) {
    const camel = kebab.replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
    return dataset[kebab] ?? dataset[camel] ?? "";
  }

  // src/portal/ui/taskFilters.ts
  var SERVER_STATUSES = ["queued", "running", "paused", "succeeded", "failed", "cancelled"];
  var SEVEN_STATUSES = ["created", ...SERVER_STATUSES];
  var CANCELLABLE_STATUSES = ["queued", "running", "paused"];
  var RANGE_OPTIONS = [
    { key: "today", label: "今天" },
    { key: "7d", label: "近 7 天" },
    { key: "30d", label: "近 30 天" },
    { key: "all", label: "全部" }
  ];
  var DEFAULT_RANGE = "7d";
  var RUNNING_STALE_MS = 10 * 6e4;
  function parseTaskFilters(query) {
    const status = query.status ?? "";
    const range = query.range ?? DEFAULT_RANGE;
    return {
      status: SEVEN_STATUSES.includes(status) ? status : null,
      agent: query.agent && query.agent.length > 0 ? query.agent : null,
      range: RANGE_OPTIONS.some((o) => o.key === range) ? range : DEFAULT_RANGE
    };
  }
  function taskFiltersQuery(f) {
    const parts = [];
    if (f.status !== null) parts.push(`status=${encodeURIComponent(f.status)}`);
    if (f.agent !== null) parts.push(`agent=${encodeURIComponent(f.agent)}`);
    if (f.range !== DEFAULT_RANGE) parts.push(`range=${f.range}`);
    return parts.join("&");
  }
  function rangeStartMs(range, now) {
    if (range === "all") return null;
    if (range === "today") {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    }
    return now - (range === "7d" ? 7 : 30) * 864e5;
  }
  function localTaskPass(row, filters, searchPrefix, now) {
    if (filters.status !== null && row.status !== filters.status) return false;
    const start = rangeStartMs(filters.range, now);
    if (start !== null) {
      const t = Date.parse(row.createdAt);
      if (!Number.isNaN(t) && t < start) return false;
    }
    if (searchPrefix && !row.taskId.startsWith(searchPrefix)) return false;
    return true;
  }
  function isRunningStale(row, now) {
    if (row.status !== "running" || row.endedAt !== null) return false;
    const t = Date.parse(row.createdAt);
    if (Number.isNaN(t)) return false;
    return now - t > RUNNING_STALE_MS;
  }
  function countByStatus(rows) {
    const counts = { created: 0, queued: 0, running: 0, paused: 0, succeeded: 0, failed: 0, cancelled: 0 };
    for (const r of rows) {
      if (SEVEN_STATUSES.includes(r.status)) counts[r.status] += 1;
    }
    return counts;
  }

  // src/portal/ui/tasksView.ts
  var SOURCE_LABELS = {
    chat: "对话",
    "chat-demo": "对话·演示",
    delegate: "委托",
    cli: "CLI"
  };
  function sourceLabel(source) {
    return SOURCE_LABELS[source ?? ""] ?? "—";
  }
  function feedbackHtml(feedback) {
    if (!feedback) return "";
    const resume = feedback.resume ? `<div class="feedback__resume"><p class="feedback__note">${esc(feedback.resume.note)}</p><pre class="code-block"><code>${esc(feedback.resume.cli)}</code></pre><button type="button" class="btn btn--ghost btn--sm" data-action="view-resume-log" data-task-id="${esc(feedback.resume.taskId)}" data-log-url="${esc(feedback.resume.logUrl)}">查看续跑日志</button><span class="hint mono">${esc(feedback.resume.logUrl)}</span><div class="resume-log"${feedback.resume.logText ? "" : " hidden"}>${feedback.resume.logText ? esc(feedback.resume.logText) : ""}</div></div>` : "";
    return `<div class="feedback feedback--${feedback.kind}" role="${feedback.kind === "error" ? "alert" : "status"}"><p class="feedback__text">${esc(feedback.text)}</p>${resume}</div>`;
  }
  function statCardsHtml(counts, total, activeStatus) {
    const cards = SEVEN_STATUSES.map((status) => {
      const isActive = activeStatus === status;
      const tip = status === "created" ? ' title="created 不支持服务端筛选（api.ts 白名单六枚举）——点击为前端本地过滤（仅当前页 20 行）"' : ` title="点击筛选 ${STATUS_LABELS[status]} 任务"`;
      return `<button type="button" class="stat-card${isActive ? " stat-card--active" : ""}${counts[status] === 0 ? " stat-card--zero" : ""}" data-action="stat" data-status="${status}"${tip}><span class="stat-card__value">${esc(counts[status])}</span><span class="stat-card__label">${esc(STATUS_LABELS[status])}</span></button>`;
    }).join("");
    const totalCard = `<div class="stat-card stat-card--total"><span class="stat-card__value">${esc(total)}</span><span class="stat-card__label">合计</span></div>`;
    return `<div class="stat-grid" aria-label="任务状态统计（基于最近 100 条聚合）">${cards}${totalCard}</div>`;
  }
  function filterBarHtml(filters, agentOptions, search) {
    const statusOptions = [
      '<option value="">全部状态</option>',
      ...SERVER_STATUSES.map((s) => `<option value="${s}"${filters.status === s ? " selected" : ""}>${esc(STATUS_LABELS[s])}</option>`),
      `<option value="created"${filters.status === "created" ? " selected" : ""}>${esc(STATUS_LABELS.created)}（本地过滤·仅当前页 20 行）</option>`
    ].join("");
    const agentOpts = [
      '<option value="">全部 Agent</option>',
      ...agentOptions.map((a) => `<option value="${esc(a)}"${filters.agent === a ? " selected" : ""}>${esc(a)}</option>`)
    ].join("");
    const rangeOpts = RANGE_OPTIONS.map((o) => `<option value="${o.key}"${filters.range === o.key ? " selected" : ""}>${esc(o.label)}</option>`).join("");
    return `<div class="filter-bar">
    <label class="filter">状态<select data-filter="status">${statusOptions}</select></label>
    <label class="filter">Agent<select data-filter="agent">${agentOpts}</select></label>
    <label class="filter">时间范围<select data-filter="range">${rangeOpts}</select></label>
    <input class="filter__search" data-filter="search" type="search" placeholder="按任务 ID 前缀搜索" value="${esc(search)}" />
    <span class="hint">时间范围为前端过滤（服务端无时间参数）</span>
  </div>`;
  }
  function rowActionsHtml(row, stale) {
    const detail = `<a class="btn btn--ghost btn--sm" href="#/tasks/${encodeURIComponent(row.taskId)}">详情</a>`;
    if (stale) {
      return `${detail}<button type="button" class="btn btn--danger btn--sm" data-action="crash-recovery">显式崩溃恢复</button>`;
    }
    const cancel = CANCELLABLE_STATUSES.includes(row.status) ? `<button type="button" class="btn btn--secondary btn--sm" data-action="cancel" data-task-id="${esc(row.taskId)}" data-task-status="${esc(row.status)}">取消</button>` : "";
    const resume = row.status === "paused" ? `<button type="button" class="btn btn--primary btn--sm" data-action="resume" data-task-id="${esc(row.taskId)}">续跑</button>` : "";
    return `${detail}${cancel}${resume}`;
  }
  function staleMarkHtml() {
    return '<span class="stale-mark" title="该任务运行时间异常，可能是孤儿运行" aria-label="运行时间异常警告">⚠</span>';
  }
  function tasksPageHtml(m) {
    const header = pageHeaderHtml({ view: "tasks", title: "任务列表" });
    const stats = statCardsHtml(m.stats, m.total, m.filters.status);
    const filters = filterBarHtml(m.filters, m.agentOptions, m.search);
    let body;
    if (m.rows.length === 0) {
      const hasFilter = m.filters.status !== null || m.filters.agent !== null || m.filters.range !== "all" || m.search.length > 0;
      body = cardHtml({
        title: "任务列表",
        body: emptyStateHtml({
          title: "当前筛选无任务",
          hint: hasFilter ? "调整或清除筛选条件后再试" : "尚无任务记录",
          actionLabel: hasFilter ? "清除筛选" : void 0,
          actionAttrs: hasFilter ? 'data-action="clear-filters"' : void 0
        })
      });
    } else {
      const rowsHtml = m.rows.map((row) => {
        const stale = m.runningStaleIds.includes(row.taskId);
        return `<tr>
        <td><a class="mono" href="#/tasks/${encodeURIComponent(row.taskId)}" title="${esc(row.taskId)}">${esc(shortId(row.taskId))}</a></td>
        <td>${esc(row.agentId)}</td>
        <td class="source">${esc(sourceLabel(m.sources?.[row.taskId]))}</td>
        <td>${statusBadgeHtml(row.status)}${stale ? staleMarkHtml() : ""}</td>
        <td>${esc(row.attemptCount)}</td>
        <td>${esc(row.modelCallCount)}</td>
        <td>${esc(formatThousands(row.tokensUsed))}</td>
        <td>${esc(formatTimestamp(row.createdAt))}</td>
        <td class="row-actions">${rowActionsHtml(row, stale)}</td>
      </tr>`;
      }).join("");
      body = cardHtml({
        title: `任务列表（第 ${m.page + 1} 页 / 共 ${m.total} 条）`,
        body: tableHtml({
          columns: ["任务", "Agent", "来源", "状态", "尝试", "模型调用", "Token", "创建时间", "操作"],
          rowsHtml
        }),
        actionsHtml: pagerHtml(m.page, m.pageCount)
      });
    }
    const notice = m.runningStaleIds.length > 0 ? `<p class="warning">检测到 ${esc(m.runningStaleIds.length)} 个滞留运行任务——若确认其执行进程已不存在，可执行显式崩溃恢复（全局操作，将把所有 Running 任务标记为 Failed(CrashRecovery)）。</p>` : "";
    return `${header}${feedbackHtml(m.feedback)}${stats}${filters}${notice}${body}`;
  }
  function pagerHtml(page, pageCount) {
    if (pageCount <= 1) return "";
    return `<div class="pager">
    <button type="button" class="btn btn--secondary btn--sm" data-action="page-prev"${page <= 0 ? " disabled" : ""}>上一页</button>
    <span class="pager__label">第 ${esc(page + 1)} / ${esc(pageCount)} 页</span>
    <button type="button" class="btn btn--secondary btn--sm" data-action="page-next"${page >= pageCount - 1 ? " disabled" : ""}>下一页</button>
  </div>`;
  }

  // src/portal/view/write.ts
  function cancelModeFor(taskStatus) {
    if (taskStatus === "running") {
      return {
        gracefulDisabled: true,
        defaultMode: "force",
        hint: "该任务运行于独立进程，仅支持强制中止（下一个原子调用边界生效，模型调用不打断；graceful 仅执行进程内可见）"
      };
    }
    return { gracefulDisabled: false, defaultMode: "graceful", hint: "queued/paused 立即取消（既有 CAS 语义）；paused 取消将连带 pending 审批作废" };
  }
  function confirmCrashRecoveryText(runningCount) {
    return `将把所有 Running 任务（当前 ${runningCount} 个）标记为 Failed(CrashRecovery)，并执行孤儿快照清理、pending 审批作废与 trace 索引对账。请先确认这些任务的执行进程确实已不存在——正在执行的任务会被误杀且不可恢复。确认继续？`;
  }
  function approveActionHint(decision, taskStatus) {
    if (decision === "pending" && taskStatus === "paused") {
      return { decidable: true, hint: "approve 只写决议（任务保持挂起）；deny 为任务级终局（cancelled/approval_denied）" };
    }
    if (decision === "approved" && taskStatus === "paused") {
      return { decidable: false, hint: "已批准，待续跑——点击「续跑」以独立进程执行（resumedBy=manual-resume）" };
    }
    if (decision === "pending") {
      return { decidable: false, hint: `任务状态 ${taskStatus} 非挂起——审批不可决议（可能已被惰性超时终局，刷新查看）` };
    }
    return { decidable: false, hint: "该请求已终局（只读）" };
  }
  function resumeNote(result) {
    if (!result.spawned) return "续跑子进程未启动";
    const name = result.logFile.split(/[\\/]/).pop() ?? result.logFile;
    return `已 spawn 续跑子进程（resumedBy=manual-resume；日志 ${name}）——状态以任务页为准，子进程 CAS 失败时日志留因`;
  }

  // src/portal/ui/writeFlow.ts
  function cancelOp(taskId, taskStatus) {
    const mode = cancelModeFor(taskStatus);
    return {
      kind: "cancel",
      path: `/api/tasks/${encodeURIComponent(taskId)}/cancel`,
      body: { mode: mode.defaultMode },
      confirmText: mode.hint
    };
  }
  function resumeOp(taskId) {
    return { kind: "resume", path: `/api/tasks/${encodeURIComponent(taskId)}/resume`, body: {} };
  }
  function crashRecoveryOp(runningCount) {
    return { kind: "crash-recovery", path: "/api/portal/crash-recovery", body: {}, confirmText: confirmCrashRecoveryText(runningCount) };
  }
  function approveOp(requestId) {
    return { kind: "approve", path: `/api/approvals/${encodeURIComponent(requestId)}/approve`, body: {} };
  }
  function denyOp(requestId) {
    return { kind: "deny", path: `/api/approvals/${encodeURIComponent(requestId)}/deny`, body: {} };
  }
  async function runWrite(op, deps) {
    if (op.confirmText !== void 0 && !deps.confirmBox(op.confirmText)) {
      return { ok: false, kind: "cancelled-by-user" };
    }
    let result;
    try {
      result = await deps.post(op.path, op.body ?? {});
    } catch {
      return { ok: false, kind: "network" };
    }
    if (result.ok) return { ok: true, kind: "success", data: result.data };
    if (result.kind === "network") return { ok: false, kind: "network" };
    return { ok: false, kind: "failure", status: result.status, code: result.code, message: result.message };
  }
  function createWriteGate() {
    let inFlight = false;
    return {
      acquire() {
        if (inFlight) return false;
        inFlight = true;
        return true;
      },
      release() {
        inFlight = false;
      }
    };
  }
  function resumeFeedback(result, taskId) {
    return {
      note: resumeNote(result),
      cli: `shanhai task run ${taskId} --resume --resumed-by manual-resume`,
      logUrl: `/api/tasks/${encodeURIComponent(taskId)}/resume-log`
    };
  }

  // src/portal/ui/tasksPage.ts
  var PAGE_SIZE = 20;
  var POLL_INTERVAL_MS = 5e3;
  var STATS_LIMIT = 100;
  function isListRow(row) {
    return typeof row === "object" && row !== null && typeof row.taskId === "string";
  }
  function asRows(data) {
    if (Array.isArray(data)) return data.filter(isListRow);
    if (typeof data !== "object" || data === null) return [];
    const tasks = data.tasks;
    return Array.isArray(tasks) ? tasks.filter(isListRow) : [];
  }
  function asRecord(data) {
    if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
    return data;
  }
  var RESUME_LOG_SHAPE_TEXT = "续跑日志读取失败：应答格式异常";
  var RESUME_NO_TASK_ID_TEXT = "续跑请求已受理，但应答未含任务 ID";
  function mountTasksPage(ctx, query) {
    let filters = parseTaskFilters(query);
    let search = "";
    let page = 0;
    let stats = countByStatus([]);
    let statsTotal = 0;
    let rows = [];
    let total = 0;
    let feedback = null;
    let sources = {};
    let authFailed = false;
    const gate = createWriteGate();
    const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
    function listUrl() {
      const params = [];
      if (filters.status !== null && SERVER_STATUSES.includes(filters.status)) params.push(`status=${filters.status}`);
      if (filters.agent !== null) params.push(`agentId=${encodeURIComponent(filters.agent)}`);
      params.push(`limit=${PAGE_SIZE}`, `offset=${page * PAGE_SIZE}`);
      return `/api/tasks?${params.join("&")}`;
    }
    function visibleRows(now) {
      return rows.filter((row) => localTaskPass(row, filters, search, now));
    }
    function render() {
      const now = ctx.now();
      const shown = visibleRows(now);
      const runningStaleIds = rows.filter((row) => isRunningStale(row, now)).map((row) => row.taskId);
      const agentOptions = [...new Set(rows.map((r) => r.agentId))].sort();
      ctx.view.innerHTML = tasksPageHtml({
        stats,
        total: total > 0 ? total : statsTotal,
        rows: shown,
        runningStaleIds,
        page,
        pageCount: Math.max(1, Math.ceil(total / PAGE_SIZE)),
        filters,
        agentOptions,
        search,
        feedback,
        sources,
        now
      });
    }
    function renderAuthFailed() {
      ctx.view.innerHTML = `<header class="page-header"><div class="beast-row"><span class="beast-row__icon" aria-hidden="true">应</span><span class="beast-row__name">应龙·任务工作台</span><span class="beast-row__tagline">任务执行域：调度、运行与状态机</span></div><h2 class="page-header__title">任务列表</h2></header>
      <div class="error-state" role="alert"><p class="error-state__message">${AUTH_EXPIRED_TEXT}</p></div>`;
    }
    async function refresh() {
      if (authFailed) return;
      const [statsRes, listRes] = await Promise.all([
        apiGet(`/api/tasks?limit=${STATS_LIMIT}`, deps),
        apiGet(listUrl(), deps)
      ]);
      if (statsRes.ok === false && statsRes.kind === "http" && statsRes.status === 401 || listRes.ok === false && listRes.kind === "http" && listRes.status === 401) {
        authFailed = true;
        poller.stop();
        renderAuthFailed();
        return;
      }
      if (statsRes.ok) {
        const statsRows = asRows(statsRes.data);
        stats = countByStatus(statsRows);
        statsTotal = statsRows.length;
      }
      if (listRes.ok) {
        const body = listRes.data;
        rows = asRows(body);
        const bodyTotal = body?.total;
        total = typeof bodyTotal === "number" ? bodyTotal : rows.length;
        sources = asRecord(asRecord(body)?.sources) ?? {};
      }
      if (!statsRes.ok && !listRes.ok) {
      }
      render();
    }
    const poller = createPoller({ intervalMs: POLL_INTERVAL_MS, fn: refresh, timerHost: ctx.timerHost });
    function navigate(next) {
      filters = { ...next };
      page = 0;
      const q = taskFiltersQuery(next);
      location.hash = `#/tasks${q ? `?${q}` : ""}`;
    }
    async function refreshResumeLog(taskId) {
      const res = await apiGet(`/api/tasks/${encodeURIComponent(taskId)}/resume-log`, deps);
      const log = asRecord(res.ok ? res.data : null);
      const text = log === null || typeof log.content !== "string" ? res.ok ? RESUME_LOG_SHAPE_TEXT : `续跑日志读取失败：${explainFailure(res)}` : `续跑日志（${String(log.logFile ?? "")}）：
${String(log.content).slice(0, 4e3)}${log.truncated ? "\n……（已截断）" : ""}`;
      if (feedback?.resume) {
        feedback = { ...feedback, resume: { ...feedback.resume, logText: text } };
        render();
      }
    }
    async function handleWrite(kind, dataset) {
      if (!gate.acquire()) return;
      try {
        let op;
        if (kind === "cancel") op = cancelOp(ds(dataset, "task-id"), ds(dataset, "task-status"));
        else if (kind === "resume") op = resumeOp(ds(dataset, "task-id"));
        else if (kind === "crash-recovery") {
          const rc = Number(ds(dataset, "running-count"));
          op = crashRecoveryOp(Number.isFinite(rc) && ds(dataset, "running-count") !== "" ? rc : stats.running);
        } else return;
        const outcome = await runWrite(op, { confirmBox: ctx.confirmBox, post: (path, body) => apiPost(path, body, deps) });
        if (outcome.kind === "cancelled-by-user") return;
        if (outcome.ok) {
          const data = asRecord(outcome.data) ?? {};
          if (kind === "resume" && typeof data.taskId === "string" && data.taskId.length > 0) {
            const rf = resumeFeedback({ taskId: data.taskId, spawned: data.spawned === true, logFile: String(data.logFile ?? "") }, data.taskId);
            feedback = { kind: "success", text: "续跑请求已受理", resume: { ...rf, taskId: data.taskId } };
          } else if (kind === "crash-recovery") {
            feedback = { kind: "success", text: "崩溃恢复已执行（Running→Failed(CrashRecovery)、孤儿快照清理、pending 审批作废、trace 对账）" };
          } else if (kind === "resume") {
            feedback = { kind: "success", text: RESUME_NO_TASK_ID_TEXT };
          } else {
            feedback = { kind: "success", text: `取消成功（mode=${data.mode ?? "—"}）` };
          }
        } else if (outcome.kind === "network") {
          feedback = { kind: "error", text: explainFailure({ ok: false, kind: "network" }) };
        } else {
          feedback = { kind: "error", text: `${explainFailure({ ok: false, kind: "http", status: outcome.status, code: outcome.code, message: outcome.message })}（${outcome.code}：${outcome.message}）` };
        }
        render();
        await refresh();
      } finally {
        gate.release();
      }
    }
    function onClick(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-action]");
      if (!hit) return;
      const action = hit.dataset.action;
      if (action === "stat") {
        const status = hit.dataset.status ?? "";
        navigate({ ...filters, status: filters.status === status ? null : status });
        return;
      }
      if (action === "clear-filters") {
        navigate({ status: null, agent: null, range: DEFAULT_RANGE });
        return;
      }
      if (action === "page-prev" && page > 0) {
        page -= 1;
        void refresh();
        return;
      }
      if (action === "page-next" && page < Math.ceil(total / PAGE_SIZE) - 1) {
        page += 1;
        void refresh();
        return;
      }
      if (action === "view-resume-log") {
        void refreshResumeLog(ds(hit.dataset, "task-id"));
        return;
      }
      if (action === "cancel" || action === "resume" || action === "crash-recovery") {
        void handleWrite(action, hit.dataset);
      }
    }
    function onChange(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-filter]");
      if (!hit) return;
      const key = hit.dataset.filter;
      const value = target?.value ?? "";
      if (key === "status") navigate({ ...filters, status: value.length > 0 ? value : null });
      else if (key === "agent") navigate({ ...filters, agent: value.length > 0 ? value : null });
      else if (key === "range") navigate({ ...filters, range: value || "7d" });
    }
    function onInput(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-filter]");
      if (!hit || hit.dataset.filter !== "search") return;
      search = target?.value ?? "";
      render();
    }
    function onVisibility(ev) {
      const t = ev?.target;
      const hidden = typeof t?.hidden === "boolean" ? t.hidden : ctx.doc.hidden;
      poller.onVisibility(!hidden);
    }
    ctx.view.addEventListener("click", onClick);
    ctx.view.addEventListener("change", onChange);
    ctx.view.addEventListener("input", onInput);
    ctx.doc.addEventListener("visibilitychange", onVisibility);
    void refresh();
    poller.start();
    return {
      destroy() {
        ctx.view.removeEventListener("click", onClick);
        ctx.view.removeEventListener("change", onChange);
        ctx.view.removeEventListener("input", onInput);
        ctx.doc.removeEventListener("visibilitychange", onVisibility);
        poller.stop();
      }
    };
  }

  // src/portal/ui/taskDetailView.ts
  function evidenceRowsOf(data) {
    if (typeof data !== "object" || data === null) return [];
    const chain = data;
    const rows = [];
    if (typeof chain.taskId === "string" && chain.taskId.length > 0) rows.push({ ref: `task:${chain.taskId}`, kind: "task" });
    const trace = typeof chain.trace === "object" && chain.trace !== null && Array.isArray(chain.trace.eventIds) ? chain.trace.eventIds : [];
    for (const e of trace) {
      if (typeof e === "string" && e.length > 0) rows.push({ ref: `trace_event:${e}`, kind: "trace_event" });
    }
    for (const f of Array.isArray(chain.failures) ? chain.failures : []) {
      if (typeof f === "object" && f !== null && typeof f.recordId === "string") {
        rows.push({ ref: `failure:${f.recordId}`, kind: "failure" });
      }
    }
    for (const m of Array.isArray(chain.memories) ? chain.memories : []) {
      if (typeof m === "object" && m !== null && typeof m.memoryId === "string") {
        rows.push({ ref: `memory:${m.memoryId}`, kind: "memory" });
      }
    }
    return rows;
  }
  var INPUT_COLLAPSE_LINES = 50;
  function collapseInput(input) {
    const lines = input.split("\n");
    if (lines.length <= INPUT_COLLAPSE_LINES) return { collapsed: false, head: input, full: input };
    return { collapsed: true, head: lines.slice(0, INPUT_COLLAPSE_LINES).join("\n"), full: input };
  }
  function headCardHtml(task) {
    const ended = task.endedAt ? esc(formatTimestamp(task.endedAt)) : "—";
    const cancel = task.status === "cancelled" && task.cancelReason ? `<div class="kv"><dt>取消原因</dt><dd>${esc(task.cancelReason)}</dd></div>` : "";
    return cardHtml({
      title: "任务信息",
      body: `<div class="detail-head">
      <div class="detail-head__id"><code class="mono">${esc(task.taskId)}</code><button type="button" class="btn btn--ghost btn--sm" data-action="copy-id" data-id="${esc(task.taskId)}">复制</button>${statusBadgeHtml(task.status)}</div>
      <dl class="kv-grid">
        <div class="kv"><dt>Agent</dt><dd>${esc(task.agentId)}</dd></div>
        <div class="kv"><dt>版本</dt><dd class="mono">${esc(task.agentVersionId)}</dd></div>
        <div class="kv"><dt>创建时间</dt><dd>${esc(formatTimestamp(task.createdAt))}</dd></div>
        <div class="kv"><dt>结束时间</dt><dd>${ended}</dd></div>
        <div class="kv"><dt>尝试次数</dt><dd>${esc(task.attemptCount)}</dd></div>
        <div class="kv"><dt>模型调用</dt><dd>${esc(task.modelCallCount)}</dd></div>
        <div class="kv"><dt>Token 用量</dt><dd>${esc(formatThousands(task.tokensUsed))}</dd></div>
        ${cancel}
      </dl>
    </div>`
    });
  }
  function timelineHtml(task) {
    const end = task.endedAt ? esc(formatTimestamp(task.endedAt)) : "进行中";
    return cardHtml({
      title: "时间线",
      body: `<ol class="timeline">
      <li class="timeline__item"><span class="timeline__dot" aria-hidden="true"></span><span class="timeline__label">创建</span><span class="timeline__time">${esc(formatTimestamp(task.createdAt))}</span></li>
      <li class="timeline__item"><span class="timeline__dot" aria-hidden="true"></span><span class="timeline__label">结束</span><span class="timeline__time">${end}</span></li>
    </ol>`
    });
  }
  function inputHtml(task) {
    let pretty = task.input;
    try {
      pretty = JSON.stringify(JSON.parse(task.input), null, 2);
    } catch {
    }
    const collapsed = collapseInput(pretty);
    const body = collapsed.collapsed ? `<pre class="code-block code-block--collapsed"><code>${esc(collapsed.head)}</code></pre><button type="button" class="btn btn--ghost btn--sm" data-action="expand-input">展开全部</button><pre class="code-block" hidden><code>${esc(collapsed.full)}</code></pre>` : `<pre class="code-block"><code>${esc(pretty)}</code></pre>`;
    return cardHtml({ title: "输入", body });
  }
  function eventsHtml(events, excluded) {
    if (events.length === 0) {
      return cardHtml({ title: "事件流", body: emptyStateHtml({ title: "暂无事件" }) });
    }
    const types = [...new Set(events.map((e) => e.eventType))];
    const checks = types.map((t) => `<label class="check"><input type="checkbox" data-event-type="${esc(t)}"${excluded.has(t) ? "" : " checked"} /> ${esc(t)}</label>`).join("");
    const rows = events.filter((e) => !excluded.has(e.eventType)).map((e) => `<tr>
    <td class="mono">${esc(shortId(e.eventId))}</td>
    <td>${esc(e.eventType)}</td>
    <td>${esc(formatTimestamp(e.timestamp))}</td>
    <td>${e.callKind ? `调用 ${esc(e.callNo ?? "—")} · ${esc(e.callKind)}` : "—"}</td>
    <td>${esc(e.attemptNo ?? "—")}</td>
  </tr>`).join("");
    return cardHtml({
      title: "事件流",
      body: `<div class="event-filter">${checks}</div>
      <div class="table-wrap"><table class="table"><thead><tr><th>事件</th><th>类型</th><th>时间</th><th>调用面</th><th>尝试</th></tr></thead><tbody>${rows}</tbody></table></div>`
    });
  }
  function evidenceHtml(evidence) {
    if (evidence.length === 0) {
      return cardHtml({ title: "证据", body: emptyStateHtml({ title: "本任务未登记证据引用" }) });
    }
    const rows = evidence.map((e) => `<tr>
    <td><a class="mono" href="#/observe/evidence?ref=${encodeURIComponent(e.ref)}">${esc(e.ref)}</a></td>
    <td>${esc(e.kind)}</td>
  </tr>`).join("");
    return cardHtml({ title: "证据", body: `<div class="table-wrap"><table class="table"><thead><tr><th>引用</th><th>类型</th></tr></thead><tbody>${rows}</tbody></table></div>` });
  }
  function relatedHtml(task, children) {
    const hasParent = task.parentTaskId !== null && task.parentTaskId.length > 0;
    if (!hasParent && children.length === 0) {
      return cardHtml({ title: "关联任务", body: emptyStateHtml({ title: "无关联任务" }) });
    }
    const parent = hasParent ? `<div class="kv"><dt>父任务</dt><dd><a class="mono" href="#/tasks/${encodeURIComponent(task.parentTaskId)}">${esc(shortId(task.parentTaskId))}</a></dd></div>` : "";
    const childRows = children.map((c) => `<tr>
    <td><a class="mono" href="#/tasks/${encodeURIComponent(c.taskId)}">${esc(shortId(c.taskId))}</a></td>
    <td>${statusBadgeHtml(c.status)}</td>
  </tr>`).join("");
    const childTable = children.length > 0 ? `<div class="table-wrap"><table class="table"><caption>子任务（${esc(children.length)}，基于最近 100 条前端聚合）</caption><thead><tr><th>任务</th><th>状态</th></tr></thead><tbody>${childRows}</tbody></table></div>` : "";
    return cardHtml({ title: "关联任务", body: `<dl class="kv-grid">${parent}</dl>${childTable}` });
  }
  function actionsHtml(task, stale, now) {
    const cancel = CANCELLABLE_STATUSES.includes(task.status) ? `<button type="button" class="btn btn--secondary" data-action="cancel" data-task-id="${esc(task.taskId)}" data-task-status="${esc(task.status)}">取消</button>` : "";
    const resume = task.status === "paused" ? `<button type="button" class="btn btn--primary" data-action="resume" data-task-id="${esc(task.taskId)}">续跑</button>` : "";
    const crash = stale || isRunningStale(task, now) ? `<button type="button" class="btn btn--danger" data-action="crash-recovery">显式崩溃恢复</button>` : "";
    const body = cancel || resume || crash ? `<div class="detail-actions">${cancel}${resume}${crash}</div>` : emptyStateHtml({ title: "当前状态无可用操作" });
    return cardHtml({ title: "操作", body });
  }
  function taskDetailHtml(m) {
    const title = `任务详情（${shortId(m.task.taskId)}）`;
    const header = pageHeaderHtml({ view: "task-detail", title });
    const stale = isRunningStale(m.task, m.now);
    const staleNotice = stale ? '<p class="warning">该任务运行时间异常，可能是孤儿运行——出口为显式崩溃恢复（全局操作），不提供取消以防误杀仍在执行的进程。</p>' : "";
    return `${header}${feedbackHtml(m.feedback)}${headCardHtml(m.task)}${timelineHtml(m.task)}${staleNotice}${inputHtml(m.task)}${eventsHtml(m.events, m.excludedEventTypes ?? /* @__PURE__ */ new Set())}${evidenceHtml(m.evidence)}${relatedHtml(m.task, m.children)}${actionsHtml(m.task, stale, m.now)}`;
  }

  // src/portal/ui/chatData.ts
  var CHAT_COPY = {
    /** 输入框占位（§4.1.2：与运行态文案统一，不得出现「正在输入 / 正在生成」类暗示） */
    composerPlaceholder: "回复在处理完成后一次显示",
    composerRunning: "回复在处理完成后一次显示",
    composerLabel: "消息",
    sendButton: "发送",
    newConversation: "新对话",
    refresh: "刷新",
    accepted: "已受理",
    turnStatusText: {
      queued: "已受理，排队等待执行",
      running: "回合执行中",
      paused: "回合已暂停"
    },
    /** 状态说明（§4.1.2）：Agent 由用户显式选择（路由目标集 = 已发布 Spec 静态白名单，N-P2-④）；provider 名随 bootstrap 显示 */
    agentExplicit: "Agent 由用户显式选择，不做自动分配；对话模型：",
    agentUnselected: "— 请选择 Agent —",
    demoBanner: "演示模式（模型为演示提供方，回复为样例）",
    setupGuide: "尚无可用的对话 Agent——请先注册并发布对话 Agent，再刷新本页",
    /** 首次使用指引分支（8-3，§4.5）：按 bootstrap.provider.demo 二选一，文案只提示、不自动注册 */
    setupGuideDemo: "演示模式：请先手动注册并发布 specs/chat-worker-demo.json 与 specs/chat-assistant-demo.json（本页不会自动注册），再刷新本页",
    setupGuideProduction: "生产模式：请先手动注册并发布 specs/chat-assistant.json（本页不会自动注册），再刷新本页",
    childTaskLink: "子任务详情",
    approvalsLink: "审批页",
    listTitle: "会话",
    listEmpty: "尚无会话——在右侧输入第一条消息开始",
    listTruncated: "仅显示最近 50 个会话",
    untitled: "（无标题）",
    historyExcluded: "上一轮仍在处理中：本条不含上一轮上下文（发送后排队，待上一轮结束执行）",
    scheduleButton: "调度排队回合",
    scheduled: "已触发调度（排队回合将由门户按序拉起）",
    disconnectedBanner: "回合显示运行中但执行进程已退出且超过 10 分钟无进展（失联）——请到任务详情页核对，确认后可执行显式崩溃恢复",
    zombieQueued: "该回合排队超过 10 分钟仍未执行，可取消后重发",
    cancelDone: "已取消",
    fallbackPolling: "推流已结束但回合未收尾，已回落为定时刷新状态（回合未结束）",
    previewUnavailable: "预览不可得",
    toolRequested: "已请求",
    toolOk: "成功",
    toolDenied: "被策略拒绝",
    toolFailed: "失败",
    markerPausedApproval: "已挂起：等待审批",
    markerPausedDelegation: "子任务等待处置（请先在子任务详情页 / 审批页完成处置，再回到本页续跑）",
    markerApproved: "审批已批准",
    markerDenied: "审批已驳回",
    markerSuperseded: "审批请求已作废",
    markerResumed: "已续跑",
    approvalPending: "等待审批——批准后回合保持暂停，需点「续跑」",
    /** 已批准说明文案由回合状态派生（返修 R1-P2-①）：仅 paused 且无本地在途态时才引导「续跑」 */
    approvalApproved: "审批已批准——可续跑",
    approvalApprovedResuming: "审批已批准——回合续跑中",
    approvalApprovedQueued: "审批已批准——续跑已排队",
    approvalApprovedDone: "审批已批准",
    approvalDenied: "审批已驳回——回合已取消",
    approved: "审批已批准，可续跑",
    denied: "审批已驳回",
    resumed: "已续跑（门户已拉起续跑子进程）",
    resumedQueued: "已续跑（排队中）",
    portalBusyHint: "（槽位被占用，可稍后重试）",
    sendNoConversationId: "消息已受理，但应答未含会话 ID——请刷新会话列表查看",
    sendFailed: "发送失败",
    failureModel: "模型调用失败",
    failureTool: "工具执行失败",
    failurePolicy: "被策略拦截（审批超时或权限限制）",
    failureRuntime: "执行进程意外退出，已被恢复机制标记为失败",
    failureOutput: "输出未通过约定校验",
    failureInput: "输入未通过约定校验",
    failureSpec: "规格装载失败",
    failureUnknown: "回合执行失败",
    /** 失败卡片的类别短语（8G D-1，TASK-483 返修 R1）：卡片专用，不预设具体原因、不含括号，不与上面的时间线类别文案共用——
     *  例如 Runtime 的时间线文案写「执行进程意外退出」，只对 CrashRecovery 一个子类成立，不能套在预算用尽、任务超时等失败上 */
    failureCardClass: {
      Model: "模型调用失败",
      Tool: "工具执行失败",
      Policy: "被策略拦截",
      Runtime: "运行失败",
      Output: "输出未通过约定校验",
      Input: "输入未通过约定校验",
      Spec: "规格装载失败"
    },
    /** 失败卡片类别短语后的具体说明（8G D-1，TASK-483）：键 = terminalFailureClass 的子类（src/types.ts FailureSubClass），只做去技术化对照。
     *  空串 = 类别短语本身已说明这件事，卡片不再附加括号（返修 R1：同一件事只写一次）；说明按「类别短语 + 一层括号」的读法措辞 */
    failureSub: {
      provider_error: "模型服务返回错误",
      provider_infra: "模型服务暂时不可用",
      call_timeout: "模型响应超时",
      unparseable_output: "模型返回的内容无法解析",
      schema_violation: "输出与约定格式不符",
      enum_violation: "输出与约定格式不符",
      format_violation: "输出与约定格式不符",
      truncation: "输出被截断",
      provider_rejected_schema: "模型服务不支持要求的输出格式",
      execution_failed: "",
      // 与类别短语「工具执行失败」是同一件事
      timeout: "超时",
      invalid_params: "工具参数不合法",
      PolicyBlocked: "权限或风险等级限制",
      ApprovalTimeout: "等待审批超时",
      BudgetExceeded: "调用次数或预算用尽",
      TaskTimeout: "任务超过时限",
      CrashRecovery: "执行进程意外退出",
      internal_error: "内部错误",
      ContractViolation: "",
      // 与类别短语「输出未通过约定校验」是同一件事
      contract_mismatch: "",
      // 与类别短语「输入未通过约定校验」是同一件事
      defensive_revalidation_failed: "规格复核未通过"
    },
    /** 互谈准入被拒清单（8G D-2，TASK-483）：前缀；其后为「参与者——工具、工具；参与者——工具」 */
    admissionRejected: "被拒绝的参与者与工具",
    admissionRejectedSeparator: "——",
    cancelUser: "用户取消",
    cancelApprovalDenied: "审批被驳回，回合已取消",
    cancelApprovalTimeout: "审批超时，回合已取消",
    cancelAbort: "被中止",
    cancelSuperseded: "被新的回合取代",
    cancelInternalCleanup: "回合未能启动，已被系统清理",
    streamErrorFallback: "推流错误",
    timelineTitle: "过程时间线",
    linksTitle: "链接",
    taskLink: "任务详情",
    evidenceLink: "证据链",
    logLabel: "续跑日志",
    modelEntry: "模型调用",
    tokenUsage: "token",
    cancelledPrefix: "已取消",
    pausedPrefix: "已暂停",
    decisionPrefix: "审批已决议",
    /** 会话参与者 + @ 点对点（8B-1a，§12.1 / §12.2 / §12.6） */
    participantsTitle: "对话参与者",
    participantRole: { primary: "主 Agent", member: "参与者" },
    participantUnselected: "— 选择对话 Agent —",
    addParticipant: "添加参与者",
    participantAdded: "已添加对话参与者",
    participantsNoCandidates: "没有其他可添加的对话 Agent",
    mentionHint: "想让指定的参与者回应，可在消息开头 @ 它，例如「@agent-id 你的问题」；不加 @ 时由主 Agent 回应",
    /** 委托子任务卡片（8B-1b，§12.4 / §12.6） */
    childrenTitle: "委托子任务",
    childReplyTitle: "子任务回答",
    childReplyTruncated: "子任务回答过长，已截断——完整内容见子任务详情",
    markerDelegated: "已委托子任务",
    markerDelegationCompleted: "子任务委托已结束",
    /** 对话内「先子后父」编排（8B-2，§12.5 / §12.7 ③④） */
    childApprovalPending: "子任务等待审批——批准后子任务保持暂停，可续跑子回合",
    childApprovalApproved: "子任务审批已批准——可续跑子回合",
    childResumeButton: "续跑子回合",
    childResuming: "子回合续跑中",
    childQueued: "子回合续跑已排队",
    childResumed: "子回合已续跑（门户已拉起续跑子进程）",
    childConfirmDeny: "驳回该子任务的审批请求？子任务将被取消，主回合可续跑",
    /** 根回合：仍有子回合未结束 → 先处置子任务，根不出「续跑」 */
    rootWaitingChildren: "子任务等待处置——请先在子任务卡片内批准 / 驳回或续跑子回合，全部结束后再续跑主回合",
    /** 根回合：子回合全部结束（终态）且根审批已批准 →「续跑主回合」 */
    rootAfterChildren: "子回合已结束，续跑主回合",
    /** 路由 Agent 的静态委托白名单说明（§12.3：来自已发布 Spec，添加参与者不扩大） */
    delegateTargetsLabel: "可委托给",
    delegateTargetsHint: "可委托范围来自 Agent 已发布规格里的静态白名单；添加对话参与者不会扩大它",
    /** Agent 互谈（8C-2，8C 设计 §4.5 / 附录 C）：卡片、发起表单、插话 / 停止 / 暂停 / 继续 */
    discussionTitle: "互谈",
    discussionStatusRunning: "进行中",
    discussionStatusPaused: "已暂停",
    discussionStatusEnded: "已结束",
    discussionEndRoundsExhausted: "轮次已用完",
    discussionEndUserStopped: "发起人已停止",
    discussionEndWallClockExceeded: "超出时间上限",
    discussionEndBudgetExhausted: "超出预算上限",
    discussionEndNoProgress: "本轮无人成功发言",
    discussionNextLabel: "下一位",
    discussionWaitingNext: "等待下一位发言",
    discussionInterjection: "用户插话",
    discussionPauseNote: "暂停在当前发言结束后生效；暂停期间不计时",
    discussionPausePending: "将在当前发言结束后暂停",
    discussionInterjectQueued: "将在下一位发言时带入",
    discussionPendingInterjections: "待带入的插话",
    discussionAdmission: "互谈参与者只可使用只读工具（风险等级 L0）；带逐次审批工具（L3）的 Agent 可以参加，审批仍逐次进行。发起时校验，出现带副作用工具的参与者会被拒绝。",
    discussionMaxTurnsLabel: "最多发言数",
    discussionNeedParticipants: "请至少选择 2 位参与者（最多 4 位）",
    discussionInvalidForm: "请填写议题并选择 2–4 位参与者",
    discussionInterjectNeedText: "请输入插话内容",
    discussionStartDone: "互谈已发起",
    discussionPauseDone: "已请求暂停",
    discussionResumeDone: "已继续互谈",
    discussionStopDone: "互谈已停止",
    discussionSummaryTitle: "回复（主持人总结）",
    discussionSummaryPending: "互谈结束后由主持人总结",
    discussionSummaryNone: "本次互谈没有主持人总结",
    discussionRoleOpening: "主持人开场",
    discussionRoleReply: "发言",
    discussionRoleSummary: "主持人总结",
    discussionProcess: "过程",
    discussionTaskLink: "发言任务",
    discussionTopicLabel: "议题",
    discussionTopicPlaceholder: "请参与者讨论的事项",
    discussionParticipantsLabel: "参与者",
    discussionRoundsLabel: "轮数",
    discussionStartButton: "发起互谈",
    discussionPauseButton: "暂停",
    discussionResumeButton: "继续",
    discussionStopButton: "停止",
    discussionStopConfirm: "停止这次互谈？当前发言结束后不再推进，也不会生成总结",
    discussionInterjectPlaceholder: "插话内容，将在下一位发言时带入",
    discussionInterjectButton: "插话",
    // 运行中回合进度行（8E / 8B-0 §5.3）：{elapsed} = 已运行时长；{time} = 最近事件时间
    turnElapsed: "已运行 {elapsed}",
    turnLastEvent: "最近事件 {time}",
    turnLastEventFallback: "尚无事件（显示回合创建时间）{time}"
  };
  function asRecord2(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  }
  function str(value) {
    return typeof value === "string" ? value : "";
  }
  function strOrNull(value) {
    return typeof value === "string" ? value : null;
  }
  function numOrNull(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  function parseBootstrap(data) {
    const row = asRecord2(data);
    const agents = Array.isArray(row?.agents) ? row.agents : [];
    return {
      defaultAgentId: strOrNull(row?.defaultAgentId),
      agents: agents.map(asRecord2).filter((a) => a !== null && typeof a.agentId === "string").map((a) => ({ agentId: str(a.agentId), versionId: str(a.versionId), version: numOrNull(a.version) ?? 0, name: str(a.name) || str(a.agentId), chatCompatible: a.chatCompatible === true, delegateTargets: Array.isArray(a.delegateTargets) ? a.delegateTargets.filter((t) => typeof t === "string") : [] })),
      providerName: str(asRecord2(row?.provider)?.name) || "unconfigured",
      demo: Boolean(asRecord2(row?.provider)?.demo),
      busy: Boolean(row?.busy),
      hasPendingQueue: Boolean(row?.hasPendingQueue)
    };
  }
  function asConversation(value) {
    const row = asRecord2(value);
    if (row === null || typeof row.conversationId !== "string" || typeof row.agentId !== "string") return null;
    return { conversationId: row.conversationId, agentId: row.agentId, title: strOrNull(row.title), createdAt: str(row.createdAt), lastTurnAt: strOrNull(row.lastTurnAt) };
  }
  function parseConversationList(data) {
    const row = asRecord2(data);
    const conversations = Array.isArray(row?.conversations) ? row.conversations.map(asConversation).filter((c) => c !== null) : [];
    return { conversations, total: numOrNull(row?.total) ?? conversations.length };
  }
  function asApproval(value) {
    const row = asRecord2(value);
    if (row === null || typeof row.requestId !== "string") return null;
    return { requestId: row.requestId, toolId: str(row.toolId), decision: str(row.decision), decidedAt: strOrNull(row.decidedAt), timeoutAt: strOrNull(row.timeoutAt), callRef: strOrNull(row.callRef) };
  }
  function asTurn(value) {
    const row = asRecord2(value);
    if (row === null || typeof row.turnId !== "string" || typeof row.taskId !== "string") return null;
    return {
      turnId: row.turnId,
      turnNo: numOrNull(row.turnNo) ?? 0,
      taskId: row.taskId,
      agentId: str(row.agentId),
      agentName: str(row.agentName) || str(row.agentId),
      userMessage: str(row.userMessage),
      taskStatus: str(row.taskStatus),
      createdAt: str(row.createdAt),
      startedAt: strOrNull(row.startedAt),
      terminalFailureClass: strOrNull(row.terminalFailureClass),
      cancelReason: strOrNull(row.cancelReason),
      approval: asApproval(row.approval),
      queued: row.queued === true,
      // 缺失 / 非布尔值一律按 false
      resuming: row.resuming === true,
      delegation: asDelegation(row.delegation)
    };
  }
  function asChild(value) {
    const row = asRecord2(value);
    if (row === null || typeof row.taskId !== "string") return null;
    const agentId = str(row.agentId);
    return {
      taskId: row.taskId,
      agentId,
      agentName: str(row.agentName) || agentId || row.taskId,
      status: str(row.status),
      terminalFailureClass: strOrNull(row.terminalFailureClass),
      cancelReason: strOrNull(row.cancelReason),
      reply: strOrNull(row.reply),
      replyTruncated: row.replyTruncated === true,
      approval: asApproval(row.approval),
      queued: row.queued === true,
      resuming: row.resuming === true
    };
  }
  function asDelegation(value) {
    const row = asRecord2(value);
    if (row === null || !Array.isArray(row.childTaskIds)) return null;
    const childTaskIds = row.childTaskIds.filter((id) => typeof id === "string");
    const children = Array.isArray(row.children) ? row.children.map(asChild).filter((c) => c !== null) : [];
    return { childTaskIds, children };
  }
  function asParticipant(value) {
    const row = asRecord2(value);
    if (row === null || typeof row.agentId !== "string") return null;
    return { agentId: row.agentId, role: row.role === "primary" ? "primary" : "member", name: str(row.name) || row.agentId };
  }
  function discussionRoleOf(value) {
    if (value === "opening") return "opening";
    if (value === "summary") return "summary";
    return "reply";
  }
  function discussionStatusOf(value) {
    if (value === "running") return "running";
    if (value === "paused") return "paused";
    return "ended";
  }
  function strArray(value) {
    return Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
  }
  function asSpeech(value) {
    const row = asRecord2(value);
    if (row === null || typeof row.speakerAgentId !== "string" || typeof row.taskId !== "string") return null;
    return {
      seqNo: numOrNull(row.seqNo) ?? 0,
      role: discussionRoleOf(row.role),
      speakerAgentId: row.speakerAgentId,
      roundNo: numOrNull(row.roundNo) ?? 0,
      turnId: str(row.turnId),
      taskId: row.taskId,
      taskStatus: str(row.taskStatus),
      interjections: strArray(row.interjections),
      reply: strOrNull(row.reply)
    };
  }
  function asDiscussion(value) {
    const row = asRecord2(value);
    if (row === null || typeof row.discussionId !== "string") return null;
    return {
      discussionId: row.discussionId,
      status: discussionStatusOf(row.status),
      roundNo: numOrNull(row.roundNo) ?? 0,
      maxRounds: numOrNull(row.maxRounds) ?? 0,
      moderatorAgentId: str(row.moderatorAgentId),
      participants: strArray(row.participants),
      endReason: strOrNull(row.endReason),
      summaryTurnId: strOrNull(row.summaryTurnId),
      pendingInterjections: numOrNull(row.pendingInterjections) ?? 0,
      topic: str(row.topic),
      maxTurns: numOrNull(row.maxTurns) ?? 0,
      currentTurnId: str(row.currentTurnId),
      pauseRequested: row.pauseRequested === true,
      pendingInterjectionTexts: strArray(row.pendingInterjectionTexts),
      speeches: Array.isArray(row.speeches) ? row.speeches.map(asSpeech).filter((s) => s !== null) : []
    };
  }
  function parseConversationDetail(data) {
    const row = asRecord2(data);
    const turns = Array.isArray(row?.turns) ? row.turns.map(asTurn).filter((t) => t !== null) : [];
    const participants = Array.isArray(row?.participants) ? row.participants.map(asParticipant).filter((p) => p !== null) : [];
    const discussions = Array.isArray(row?.discussions) ? row.discussions.map(asDiscussion).filter((d) => d !== null) : [];
    return { conversation: asConversation(row?.conversation), turns, participants, discussions };
  }
  function chatCandidates(agents) {
    return agents.filter((a) => a.chatCompatible);
  }
  function avatarTextOf(agentId) {
    return agentId.slice(0, 1);
  }

  // src/portal/ui/taskDetailPage.ts
  var POLL_INTERVAL_MS2 = 3e3;
  var CHILDREN_SCAN_LIMIT = 100;
  var TERMINAL_STATUSES = /* @__PURE__ */ new Set(["succeeded", "failed", "cancelled"]);
  function asRecord3(data) {
    if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
    return data;
  }
  var RESUME_LOG_SHAPE_TEXT2 = "续跑日志读取失败：应答格式异常";
  var RESUME_NO_TASK_ID_TEXT2 = "续跑请求已受理，但应答未含任务 ID";
  function resumeSuccessFeedback(data, taskId) {
    const logFile = String(data.logFile ?? "");
    const base = resumeFeedback({ taskId, spawned: data.spawned === true, logFile }, taskId);
    if (data.queued === true) return { kind: "success", text: CHAT_COPY.resumedQueued };
    if (data.spawned === true) return { kind: "success", text: "续跑请求已受理", resume: { ...base, taskId } };
    const name = logFile.slice(Math.max(logFile.lastIndexOf("/"), logFile.lastIndexOf("\\")) + 1);
    return { kind: "success", text: CHAT_COPY.resumed, resume: { ...base, note: `${CHAT_COPY.resumed}（日志 ${name}）`, taskId } };
  }
  var TASK_ROW_SHAPE = [
    ["taskId", (v) => typeof v === "string"],
    ["agentId", (v) => typeof v === "string"],
    ["agentVersionId", (v) => typeof v === "string"],
    ["input", (v) => typeof v === "string"],
    ["status", (v) => typeof v === "string"],
    ["createdAt", (v) => typeof v === "string"],
    ["attemptCount", (v) => typeof v === "number"],
    ["modelCallCount", (v) => typeof v === "number"],
    ["tokensUsed", (v) => typeof v === "number"],
    ["endedAt", (v) => v === null || typeof v === "string"],
    ["parentTaskId", (v) => v === null || typeof v === "string"]
  ];
  function asTaskDetailRow(data) {
    const row = asRecord3(data);
    if (row === null) return null;
    return TASK_ROW_SHAPE.every(([key, isValid]) => isValid(row[key])) ? row : null;
  }
  function isOptionalCount(v) {
    return v === null || v === void 0 || typeof v === "number";
  }
  function isEventRow(e) {
    const row = asRecord3(e);
    return row !== null && typeof row.eventId === "string" && typeof row.eventType === "string" && isOptionalCount(row.callNo) && isOptionalCount(row.attemptNo);
  }
  function asEventRows(data) {
    if (!Array.isArray(data)) return [];
    return data.filter(isEventRow);
  }
  function isTaskRef(row) {
    return typeof row === "object" && row !== null && typeof row.taskId === "string" && typeof row.status === "string";
  }
  function mountTaskDetailPage(ctx, taskId) {
    let task = null;
    let malformed = false;
    let events = [];
    let evidence = [];
    let children = [];
    let feedback = null;
    let authFailed = false;
    let excludedEventTypes = /* @__PURE__ */ new Set();
    let runningCount = 0;
    const gate = createWriteGate();
    const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
    function render() {
      if (malformed) {
        ctx.view.innerHTML = `<div class="error-state" role="alert"><p class="error-state__message">任务详情应答异常：${esc(taskId)}</p><a class="btn btn--secondary" href="#/tasks">返回任务列表</a></div>`;
        return;
      }
      if (!task) {
        ctx.view.innerHTML = '<div class="loading-state" role="status">加载中……</div>';
        return;
      }
      ctx.view.innerHTML = taskDetailHtml({ task, events, evidence, children, feedback, excludedEventTypes, now: ctx.now() });
    }
    async function refresh() {
      if (authFailed || task !== null && TERMINAL_STATUSES.has(task.status)) return;
      const base = `/api/tasks/${encodeURIComponent(taskId)}`;
      const [taskRes, eventsRes, evidenceRes, childrenRes] = await Promise.all([
        apiGet(base, deps),
        apiGet(`${base}/events`, deps),
        apiGet(`${base}/evidence`, deps),
        apiGet(`/api/tasks?limit=${CHILDREN_SCAN_LIMIT}`, deps)
      ]);
      if (!taskRes.ok && taskRes.kind === "http" && taskRes.status === 401) {
        authFailed = true;
        poller.stop();
        ctx.view.innerHTML = `<div class="error-state" role="alert"><p class="error-state__message">${AUTH_EXPIRED_TEXT}</p></div>`;
        return;
      }
      if (!taskRes.ok && taskRes.kind === "http" && taskRes.status === 404) {
        poller.stop();
        ctx.view.innerHTML = `<div class="error-state" role="alert"><span class="error-state__code">not_found</span><p class="error-state__message">任务不存在：${esc(taskId)}</p><a class="btn btn--secondary" href="#/tasks">返回任务列表</a></div>`;
        return;
      }
      if (taskRes.ok) {
        const next = asTaskDetailRow(taskRes.data);
        if (next !== null) {
          task = next;
          malformed = false;
        } else if (task === null) {
          malformed = true;
        }
      }
      if (eventsRes.ok) events = asEventRows(eventsRes.data);
      if (evidenceRes.ok) {
        evidence = evidenceRowsOf(evidenceRes.data);
      }
      if (childrenRes.ok) {
        const childrenBody = asRecord3(childrenRes.data);
        const tasks = childrenBody !== null && Array.isArray(childrenBody.tasks) ? childrenBody.tasks.filter(isTaskRef) : [];
        runningCount = tasks.filter((r) => r.status === "running").length;
        children = tasks.filter((r) => r.parentTaskId === taskId).map((r) => ({ taskId: String(r.taskId), status: String(r.status) }));
      }
      render();
      if (task !== null && TERMINAL_STATUSES.has(task.status)) poller.stop();
    }
    const poller = createPoller({ intervalMs: POLL_INTERVAL_MS2, fn: refresh, timerHost: ctx.timerHost });
    async function refreshResumeLog() {
      if (!feedback?.resume) return;
      const res = await apiGet(feedback.resume.logUrl, deps);
      const log = asRecord3(res.ok ? res.data : null);
      const text = log === null || typeof log.content !== "string" ? res.ok ? RESUME_LOG_SHAPE_TEXT2 : `续跑日志读取失败：${explainFailure(res)}` : String(log.content).slice(0, 4e3);
      feedback = { ...feedback, resume: { ...feedback.resume, logText: text } };
      render();
    }
    async function handleWrite(kind, dataset) {
      if (!gate.acquire()) return;
      try {
        let op;
        if (kind === "cancel") op = cancelOp(ds(dataset, "task-id") || taskId, ds(dataset, "task-status") || task?.status || "");
        else if (kind === "resume") op = resumeOp(ds(dataset, "task-id") || taskId);
        else if (kind === "crash-recovery") op = crashRecoveryOp(runningCount);
        else return;
        const outcome = await runWrite(op, { confirmBox: ctx.confirmBox, post: (path, body) => apiPost(path, body, deps) });
        if (outcome.kind === "cancelled-by-user") return;
        if (outcome.ok) {
          const data = asRecord3(outcome.data) ?? {};
          if (kind === "resume" && typeof data.taskId === "string" && data.taskId.length > 0) {
            feedback = resumeSuccessFeedback(data, data.taskId);
          } else if (kind === "crash-recovery") {
            feedback = { kind: "success", text: "崩溃恢复已执行（Running→Failed(CrashRecovery)、孤儿快照清理、pending 审批作废、trace 对账）" };
          } else if (kind === "resume") {
            feedback = { kind: "success", text: RESUME_NO_TASK_ID_TEXT2 };
          } else {
            feedback = { kind: "success", text: `取消成功（mode=${data.mode ?? "—"}）` };
          }
        } else if (outcome.kind === "network") {
          feedback = { kind: "error", text: explainFailure({ ok: false, kind: "network" }) };
        } else {
          feedback = { kind: "error", text: explainFailure({ ok: false, kind: "http", status: outcome.status, code: outcome.code, message: outcome.message }) };
        }
        render();
        await refresh();
      } finally {
        gate.release();
      }
    }
    function onClick(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-action]");
      if (!hit) return;
      const action = hit.dataset.action;
      if (action === "copy-id") {
        const id = hit.dataset.id ?? "";
        void navigator.clipboard?.writeText?.(id).catch(() => void 0);
        return;
      }
      if (action === "view-resume-log") {
        void refreshResumeLog();
        return;
      }
      if (action === "expand-input") {
        const hidden = ctx.view.querySelector(".code-block:not(.code-block--collapsed)");
        if (hidden) hidden.removeAttribute("hidden");
        const collapsed = ctx.view.querySelector(".code-block--collapsed");
        if (collapsed) collapsed.setAttribute("hidden", "");
        const btn = ev.target;
        if (typeof btn.setAttribute === "function") btn.setAttribute("hidden", "");
        return;
      }
      if (action === "cancel" || action === "resume" || action === "crash-recovery") {
        void handleWrite(action, hit.dataset);
      }
    }
    function onChange(ev) {
      const target = ev.target;
      const type = target?.dataset ? ds(target.dataset, "event-type") : "";
      if (!type) return;
      const next = new Set(excludedEventTypes);
      if (target?.checked === false) next.add(type);
      else next.delete(type);
      excludedEventTypes = next;
      render();
    }
    function onVisibility(ev) {
      const t = ev?.target;
      const hidden = typeof t?.hidden === "boolean" ? t.hidden : ctx.doc.hidden;
      poller.onVisibility(!hidden);
    }
    ctx.view.addEventListener("click", onClick);
    ctx.view.addEventListener("change", onChange);
    ctx.doc.addEventListener("visibilitychange", onVisibility);
    render();
    void refresh();
    poller.start();
    return {
      destroy() {
        ctx.view.removeEventListener("click", onClick);
        ctx.view.removeEventListener("change", onChange);
        ctx.doc.removeEventListener("visibilitychange", onVisibility);
        poller.stop();
      }
    };
  }

  // src/portal/ui/approvalsView.ts
  var APPROVAL_DECISION_LABELS = {
    pending: "待决议",
    approved: "已批准",
    denied: "已否决",
    superseded: "已作废"
  };
  var DECISION_KEYS = ["pending", "approved", "denied", "superseded"];
  function decisionBadgeHtml(decision) {
    const label = APPROVAL_DECISION_LABELS[decision] ?? decision;
    return `<span class="badge badge--decision-${esc(decision)}"><span class="badge__dot"></span>${esc(label)}</span>`;
  }
  function pendingViewRows(rows) {
    return rows.filter((r) => r.decision === "pending").sort((a, b) => Date.parse(a.requestedAt) - Date.parse(b.requestedAt));
  }
  function allViewRows(rows) {
    return [...rows];
  }
  var COUNTDOWN_CRITICAL_MS = 5 * 6e4;
  function countdownLabel(remainingMs) {
    if (remainingMs <= 0) return "已超时";
    if (remainingMs < 6e4) return "<1 分钟";
    return `${Math.ceil(remainingMs / 6e4)} 分钟内`;
  }
  function isCountdownCritical(remainingMs) {
    return remainingMs > 0 && remainingMs < COUNTDOWN_CRITICAL_MS;
  }
  function detailCountdownMs(timeoutAt, now) {
    const t = Date.parse(timeoutAt);
    if (Number.isNaN(t)) return 0;
    return Math.max(0, t - now);
  }
  function countdownHtml(row) {
    if (row.decision !== "pending") return '<span class="hint">—</span>';
    const cls = isCountdownCritical(row.timeoutRemainingMs) ? " countdown countdown--critical" : " countdown";
    return `<span class="${cls.trim()}">${esc(countdownLabel(row.timeoutRemainingMs))}</span>`;
  }
  function approvalsPageHtml(m) {
    const header = pageHeaderHtml({ view: "approvals", title: "待办审批" });
    const tabs = `<div class="filter-bar">
    <button type="button" class="btn ${m.mode === "pending" ? "btn--primary" : "btn--secondary"} btn--sm" data-action="view-pending">待办（pending=true）</button>
    <button type="button" class="btn ${m.mode === "all" ? "btn--primary" : "btn--secondary"} btn--sm" data-action="view-all">全部决议</button>
    ${m.mode === "all" ? `<label class="filter">决议<select data-filter="decision"><option value="">全部</option>${DECISION_KEYS.map((k) => `<option value="${k}"${m.decisionFilter === k ? " selected" : ""}>${esc(APPROVAL_DECISION_LABELS[k])}</option>`).join("")}</select></label>` : ""}
    <span class="hint">待办视图按等待最久置顶（超时风险优先，前端重排）</span>
  </div>`;
    let body;
    if (m.rows.length === 0) {
      body = cardHtml({ title: "审批列表", body: emptyStateHtml({ title: m.mode === "pending" ? "暂无待办审批" : "当前筛选无审批" }) });
    } else {
      const rowsHtml = m.rows.map((row) => `<tr>
      <td><a class="mono" href="#/approvals/${encodeURIComponent(row.requestId)}" title="${esc(row.requestId)}">${esc(shortId(row.requestId))}</a></td>
      <td><a class="mono" href="#/tasks/${encodeURIComponent(row.taskId)}" title="${esc(row.taskId)}">${esc(shortId(row.taskId))}</a>${statusBadgeHtml(row.taskStatus)}</td>
      <td class="mono">${esc(row.toolId)}</td>
      <td>${decisionBadgeHtml(row.decision)}</td>
      <td>${esc(formatTimestamp(row.requestedAt))}</td>
      <td>${countdownHtml(row)}</td>
    </tr>`).join("");
      body = cardHtml({
        title: `审批列表（第 ${m.page + 1} 页 / 共 ${m.pageCount} 页）`,
        body: tableHtml({
          columns: ["审批 ID", "任务", "工具", "决议", "请求时间", "超时倒计时"],
          rowsHtml
        }),
        actionsHtml: pagerHtml(m.page, m.pageCount)
      });
    }
    return `${header}${feedbackHtml(m.feedback)}${tabs}${body}`;
  }
  function decidedSectionHtml(req) {
    if (req.decision === "pending") return '<p class="hint">尚未决议</p>';
    return `<dl class="kv-grid">
    <div class="kv"><dt>决议</dt><dd>${decisionBadgeHtml(req.decision)}</dd></div>
    <div class="kv"><dt>决议时间</dt><dd>${esc(formatTimestamp(req.decidedAt))}</dd></div>
  </dl>`;
  }
  function approvalDetailHtml(m) {
    const { request: req } = m.detail;
    const header = pageHeaderHtml({ view: "approval-detail", title: `审批详情（${shortId(req.requestId)}）` });
    const hint = approveActionHint(req.decision, m.taskStatus ?? "unknown");
    const taskBadge = m.taskStatus ? statusBadgeHtml(m.taskStatus) : '<span class="hint">—</span>';
    const countdownMs = detailCountdownMs(req.timeoutAt, m.now);
    const countdown = req.decision === "pending" ? `<span class="${isCountdownCritical(countdownMs) ? "countdown countdown--critical" : "countdown"}">${esc(countdownLabel(countdownMs))}</span>` : '<span class="hint">—</span>';
    const head = cardHtml({
      title: "审批信息",
      body: `<dl class="kv-grid">
      <div class="kv"><dt>审批 ID</dt><dd class="mono">${esc(req.requestId)}</dd></div>
      <div class="kv"><dt>任务</dt><dd><a class="mono" href="#/tasks/${encodeURIComponent(req.taskId)}">${esc(shortId(req.taskId))}</a></dd></div>
      <div class="kv"><dt>任务状态</dt><dd>${taskBadge}</dd></div>
      <div class="kv"><dt>工具</dt><dd class="mono">${esc(req.toolId)}</dd></div>
      <div class="kv"><dt>风险档</dt><dd>${riskBadgeHtml(req.riskLevel)}</dd></div>
      <div class="kv"><dt>请求时间</dt><dd>${esc(formatTimestamp(req.requestedAt))}</dd></div>
      <div class="kv"><dt>超时倒计时</dt><dd>${countdown}</dd></div>
    </dl>
    <p class="hint hint--static">${esc(hint.hint)}</p>`
    });
    const digest = cardHtml({
      title: "参数摘要",
      body: `<dl class="kv-grid">
      <div class="kv"><dt>参数摘要（argsDigest）</dt><dd class="mono">${esc(m.detail.argsDigest ?? "—")}</dd></div>
      <div class="kv"><dt>快照保存时间</dt><dd>${esc(formatTimestamp(m.detail.snapshot?.savedAt))}</dd></div>
      <div class="kv"><dt>快照字节量</dt><dd>${m.detail.snapshot ? esc(formatThousands(m.detail.snapshot.contextBytes)) : "—"}</dd></div>
      <div class="kv"><dt>版本内容哈希</dt><dd class="mono">${esc(m.detail.binding?.contentHash ?? "—")}</dd></div>
    </dl>
    <p class="hint">明文入参不离开服务端（PauseContext 不出库），前端不展示、不缓存。</p>`
    });
    const decided = cardHtml({ title: "决议", body: decidedSectionHtml(req) });
    const cliGuide = req.decision === "approved" ? `<pre class="code-block"><code>shanhai task run ${esc(req.taskId)} --resume --resumed-by manual-resume</code></pre>` : "";
    const actions = hint.decidable ? `<div class="detail-actions">
        <button type="button" class="btn btn--primary" data-action="approve">批准（approve）</button>
        <button type="button" class="btn btn--danger" data-action="deny">否决（deny，任务终局）</button>
      </div>` : '<p class="hint">当前状态不可决议</p>';
    const actionsCard = cardHtml({ title: "决议操作", body: `${actions}${cliGuide}` });
    return `${header}${feedbackHtml(m.feedback)}${head}${digest}${decided}${actionsCard}`;
  }

  // src/portal/ui/approvalsPage.ts
  var PAGE_SIZE2 = 20;
  var POLL_INTERVAL_MS3 = 5e3;
  function asRows2(data) {
    const rows = Array.isArray(data) ? data : [];
    return rows.filter((r) => typeof r === "object" && r !== null && typeof r.requestId === "string");
  }
  function mountApprovalsPage(ctx, _query) {
    void _query;
    let mode = "pending";
    let decisionFilter = null;
    let page = 0;
    let allFetched = [];
    let feedback = null;
    let authFailed = false;
    const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
    function viewRows() {
      const source = mode === "pending" ? pendingViewRows(allFetched) : allViewRows(allFetched);
      return mode === "all" && decisionFilter !== null ? source.filter((r) => r.decision === decisionFilter) : source;
    }
    function render() {
      const rows = viewRows();
      const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE2));
      const clamped = Math.min(page, pageCount - 1);
      ctx.view.innerHTML = approvalsPageHtml({
        mode,
        rows: rows.slice(clamped * PAGE_SIZE2, clamped * PAGE_SIZE2 + PAGE_SIZE2),
        page: clamped,
        pageCount,
        decisionFilter,
        feedback,
        now: ctx.now()
      });
    }
    async function refresh() {
      if (authFailed) return;
      const res = await apiGet(mode === "pending" ? "/api/approvals?pending=true" : "/api/approvals", deps);
      if (!res.ok && res.kind === "http" && res.status === 401) {
        authFailed = true;
        poller.stop();
        ctx.view.innerHTML = `<div class="error-state" role="alert"><p class="error-state__message">${AUTH_EXPIRED_TEXT}</p></div>`;
        return;
      }
      if (res.ok) {
        allFetched = asRows2(res.data);
        render();
      }
    }
    const poller = createPoller({ intervalMs: POLL_INTERVAL_MS3, fn: refresh, timerHost: ctx.timerHost });
    function onClick(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-action]");
      if (!hit) return;
      const action = hit.dataset.action;
      if (action === "view-pending" && mode !== "pending") {
        mode = "pending";
        decisionFilter = null;
        page = 0;
        void refresh();
      } else if (action === "view-all" && mode !== "all") {
        mode = "all";
        page = 0;
        void refresh();
      } else if (action === "page-prev" && page > 0) {
        page -= 1;
        render();
      } else if (action === "page-next") {
        page += 1;
        render();
      }
    }
    function onChange(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-filter]");
      if (!hit || hit.dataset.filter !== "decision") return;
      decisionFilter = target?.value ? target.value : null;
      page = 0;
      render();
    }
    function onVisibility(ev) {
      const t = ev?.target;
      const hidden = typeof t?.hidden === "boolean" ? t.hidden : ctx.doc.hidden;
      poller.onVisibility(!hidden);
    }
    ctx.view.addEventListener("click", onClick);
    ctx.view.addEventListener("change", onChange);
    ctx.doc.addEventListener("visibilitychange", onVisibility);
    void refresh();
    poller.start();
    return {
      destroy() {
        ctx.view.removeEventListener("click", onClick);
        ctx.view.removeEventListener("change", onChange);
        ctx.doc.removeEventListener("visibilitychange", onVisibility);
        poller.stop();
      }
    };
  }

  // src/portal/ui/approvalDetailPage.ts
  function mountApprovalDetailPage(ctx, requestId) {
    let detail = null;
    let taskStatus = null;
    let feedback = null;
    let authFailed = false;
    const gate = createWriteGate();
    const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
    function render() {
      if (!detail) {
        ctx.view.innerHTML = '<div class="loading-state" role="status">加载中……</div>';
        return;
      }
      ctx.view.innerHTML = approvalDetailHtml({ detail, taskStatus, feedback, now: ctx.now() });
    }
    async function refresh() {
      if (authFailed) return;
      const res = await apiGet(`/api/approvals/${encodeURIComponent(requestId)}`, deps);
      if (!res.ok && res.kind === "http" && res.status === 401) {
        authFailed = true;
        ctx.view.innerHTML = `<div class="error-state" role="alert"><p class="error-state__message">${AUTH_EXPIRED_TEXT}</p></div>`;
        return;
      }
      if (!res.ok && res.kind === "http" && res.status === 404) {
        ctx.view.innerHTML = `<div class="error-state" role="alert"><span class="error-state__code">not_found</span><p class="error-state__message">审批请求不存在：${esc(requestId)}</p><a class="btn btn--secondary" href="#/approvals">返回审批列表</a></div>`;
        return;
      }
      if (res.ok) {
        detail = res.data;
        const taskId = detail.request.taskId;
        const taskRes = await apiGet(`/api/tasks/${encodeURIComponent(taskId)}`, deps);
        if (taskRes.ok) {
          const status = taskRes.data.status;
          taskStatus = typeof status === "string" ? status : null;
        }
        render();
      }
    }
    async function decide(action) {
      if (!gate.acquire()) return;
      try {
        const fresh = await apiGet(`/api/approvals/${encodeURIComponent(requestId)}`, deps);
        if (fresh.ok) {
          detail = fresh.data;
          if (detail.request.decision !== "pending") {
            feedback = { kind: "error", text: "该审批已被处理" };
            const taskId = detail.request.taskId;
            const taskRes = await apiGet(`/api/tasks/${encodeURIComponent(taskId)}`, deps);
            if (taskRes.ok) {
              const status = taskRes.data.status;
              taskStatus = typeof status === "string" ? status : null;
            }
            render();
            return;
          }
        }
        const op = action === "approve" ? approveOp(requestId) : denyOp(requestId);
        const outcome = await runWrite(op, { confirmBox: ctx.confirmBox, post: (path, body) => apiPost(path, body, deps) });
        if (outcome.ok) {
          feedback = { kind: "success", text: action === "approve" ? "已批准（approve 只写决议，任务保持挂起）" : "已否决（deny 为任务级终局：cancelled/approval_denied）" };
        } else if (outcome.kind === "network") {
          feedback = { kind: "error", text: explainFailure({ ok: false, kind: "network" }) };
        } else if (outcome.kind === "failure") {
          feedback = { kind: "error", text: `${explainFailure({ ok: false, kind: "http", status: outcome.status, code: outcome.code, message: outcome.message })}（${outcome.code}：${outcome.message}）` };
        }
        await refresh();
      } finally {
        gate.release();
      }
    }
    function onClick(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-action]");
      if (!hit) return;
      if (hit.dataset.action === "approve") void decide("approve");
      else if (hit.dataset.action === "deny") void decide("deny");
    }
    ctx.view.addEventListener("click", onClick);
    render();
    void refresh();
    return {
      destroy() {
        ctx.view.removeEventListener("click", onClick);
      }
    };
  }

  // src/portal/ui/cache.ts
  function createCache(opts) {
    const store = /* @__PURE__ */ new Map();
    return {
      get(key, fetcher) {
        const hit = store.get(key);
        if (hit) {
          if (hit.inflight) return hit.inflight;
          if (opts.now() - hit.at <= opts.ttlMs) return Promise.resolve(hit.value);
        }
        store.set(key, { value: void 0, at: 0, inflight: null });
        const entry = store.get(key);
        const p = (async () => {
          try {
            const value = await fetcher();
            store.set(key, { value, at: opts.now(), inflight: null });
            return value;
          } catch (err) {
            if (store.get(key) === entry) store.delete(key);
            throw err;
          }
        })();
        entry.inflight = p;
        return p;
      },
      invalidate(key) {
        const cur = store.get(key);
        if (cur && cur.inflight) return;
        store.delete(key);
      },
      clear() {
        store.clear();
      },
      size() {
        return store.size;
      }
    };
  }

  // src/portal/ui/observeCache.ts
  var OBSERVE_CACHE_TTL_MS = 5e3;
  function createObserveCache(now) {
    return createCache({ ttlMs: OBSERVE_CACHE_TTL_MS, now });
  }
  var sharedInstance = null;
  function sharedObserveCache() {
    if (!sharedInstance) sharedInstance = createObserveCache(() => Date.now());
    return sharedInstance;
  }

  // src/portal/ui/observeData.ts
  var CAPABILITY_STATUS_LABELS = {
    candidate: "待确认",
    active: "已生效",
    retired: "已退场"
  };
  var CAPABILITY_KIND_LABELS = {
    capability: "能力",
    limitation: "局限"
  };
  var CAPABILITY_ORIGIN_LABELS = {
    derived: "派生",
    manual: "人工"
  };
  var EVOLUTION_STATUSES = ["open", "confirmed", "dismissed"];
  var EVOLUTION_STATUS_LABELS = {
    open: "待决策",
    confirmed: "已确认",
    dismissed: "已驳回"
  };
  var EVOLUTION_TRIGGER_LABELS = {
    repeated_failure: "重复失败",
    capability_degradation: "能力退化"
  };
  function taskSuccessRate(counts) {
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const denominator = total - (counts.cancelled ?? 0);
    if (denominator <= 0) return null;
    return counts.succeeded / denominator;
  }
  function capabilityStatusCounts(rows) {
    const counts = { candidate: 0, active: 0, retired: 0 };
    for (const r of rows) {
      if (r.status === "candidate" || r.status === "active" || r.status === "retired") counts[r.status] += 1;
    }
    return counts;
  }
  function mergeTimeline(tasks, approvals, maxTasks = 10) {
    const topTasks = [...tasks].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, maxTasks).map((t) => ({ kind: "task", at: t.createdAt, taskId: t.taskId, status: t.status }));
    const topApprovals = [...approvals].sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt)).map((a) => ({ kind: "approval", at: a.requestedAt, requestId: a.requestId, toolId: a.toolId }));
    return [...topTasks, ...topApprovals].sort((a, b) => {
      const d = Date.parse(b.at) - Date.parse(a.at);
      if (d !== 0) return d;
      return 0;
    });
  }
  function oldestPendingRel(approvals, now) {
    if (approvals.length === 0) return "";
    let oldest = approvals[0].requestedAt;
    for (const a of approvals) {
      if (Date.parse(a.requestedAt) < Date.parse(oldest)) oldest = a.requestedAt;
    }
    return `最老待办 ${relativeTime(oldest, now)}`;
  }
  function collectAgentIds(tasks, capabilities) {
    return [.../* @__PURE__ */ new Set([...tasks.map((t) => t.agentId), ...capabilities.map((c) => c.agentId)])].sort();
  }
  function truncateText(text, max) {
    return text.length <= max ? text : `${text.slice(0, max)}…`;
  }
  function firstLine(text) {
    if (!text) return "";
    const i = text.indexOf("\n");
    return i < 0 ? text : text.slice(0, i);
  }
  function parseEvolutionEvidenceRefs(raw) {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((e) => typeof e === "object" && e !== null && typeof e.taskId === "string");
    } catch {
      return [];
    }
  }
  function taskEvidenceRef(taskId) {
    return `task:${taskId}`;
  }
  var EVIDENCE_PAYLOAD_COLLAPSE_CHARS = 2048;
  function digestHead(digest) {
    return digest.slice(0, 12);
  }
  function prettyJson(text) {
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      return text;
    }
  }

  // src/portal/ui/observeOverviewView.ts
  var QUICK_ENTRIES = [
    { label: "任务列表", hash: "#/tasks", hint: "应龙·任务工作台" },
    { label: "审批中心", hash: "#/approvals", hint: "玄武·审批与发布守卫" },
    { label: "Agent 目录", hash: "#/agents", hint: "Agent 目录与详情" },
    { label: "证据查询", hash: "#/observe/evidence", hint: "夔牛·按 ref 直查" }
  ];
  function taskStatsCardHtml(m) {
    const note = m.taskTotalAll > 100 ? '<p class="hint">基于最近 100 条（全量更多，客户端聚合口径）</p>' : "";
    const cards = SEVEN_STATUSES.map((s) => `<div class="stat-card${m.taskCounts[s] === 0 ? " stat-card--zero stat-card--muted" : ""}"><span class="stat-card__value">${esc(m.taskCounts[s])}</span><span class="stat-card__label">${esc(STATUS_LABELS[s])}</span></div>`).join("");
    const rate = m.successRate === null ? "—" : `${Math.round(m.successRate * 100)}%`;
    const total = `<div class="stat-card stat-card--total"><span class="stat-card__value">${esc(m.taskTotal)}</span><span class="stat-card__label">合计</span></div>
    <div class="stat-card stat-card--total"><span class="stat-card__value">${rate}</span><span class="stat-card__label">成功率</span></div>`;
    return cardHtml({
      title: "任务统计（最近 100 条客户端聚合，无统计端点）",
      body: `<div class="stat-grid">${cards}${total}</div>${note}`
    });
  }
  function approvalsCardHtml(m) {
    const oldest = m.oldestPending ? `<p class="hint">${esc(m.oldestPending)}</p>` : '<p class="hint">当前无待办审批</p>';
    return cardHtml({
      title: "待办审批",
      body: `<div class="stat-grid"><div class="stat-card stat-card--total"><span class="stat-card__value">${esc(m.pendingCount)}</span><span class="stat-card__label">待决议</span></div></div>${oldest}`
    });
  }
  function capabilityCardHtml(m) {
    const statuses = ["candidate", "active", "retired"];
    const cards = statuses.map((s) => `<div class="stat-card${m.capabilityCounts[s] === 0 ? " stat-card--muted" : ""}"><span class="stat-card__value">${esc(m.capabilityCounts[s])}</span><span class="stat-card__label">${esc(CAPABILITY_STATUS_LABELS[s])}</span></div>`).join("");
    return cardHtml({
      title: "能力登记",
      body: `<div class="stat-grid">${cards}</div>`
    });
  }
  function timelineHtml2(entries) {
    if (entries.length === 0) {
      return cardHtml({ title: "合并时间线（最新任务 + 待办审批）", body: emptyStateHtml({ title: "暂无动态" }) });
    }
    const rows = entries.map((e) => {
      if (e.kind === "task") {
        return `<li class="feed-item"><span class="feed-item__time">${esc(formatTimestamp(e.at))}</span><a class="mono" href="#/tasks/${encodeURIComponent(e.taskId)}" title="${esc(e.taskId)}">${esc(shortId(e.taskId))}</a>${statusBadgeHtml(e.status)}</li>`;
      }
      return `<li class="feed-item"><span class="feed-item__time">${esc(formatTimestamp(e.at))}</span><a class="mono" href="#/approvals/${encodeURIComponent(e.requestId)}" title="${esc(e.requestId)}">${esc(shortId(e.requestId))}</a><span class="hint">${esc(e.toolId)}</span>${decisionBadgeHtml("pending")}</li>`;
    }).join("");
    return cardHtml({
      title: "合并时间线（最新任务前 10 + 待办审批，时间倒序）",
      body: `<ul class="feed">${rows}</ul>`
    });
  }
  function quickEntriesHtml() {
    const items = QUICK_ENTRIES.map((q) => `<a class="entry-card" href="${q.hash}"><span class="entry-card__label">${esc(q.label)}</span><span class="entry-card__hint">${esc(q.hint)}</span></a>`).join("");
    return cardHtml({ title: "快速入口", body: `<div class="entry-grid">${items}</div>` });
  }
  function observeOverviewHtml(m) {
    const header = pageHeaderHtml({ view: "observe", title: "观测·总控" });
    return `${observeTabsHtml("observe")}${header}${taskStatsCardHtml(m)}${approvalsCardHtml(m)}${capabilityCardHtml(m)}${timelineHtml2(m.timeline)}${quickEntriesHtml()}`;
  }

  // src/portal/ui/observeOverviewPage.ts
  var POLL_INTERVAL_MS4 = 5e3;
  var STATS_LIMIT2 = 100;
  var TASKS_PATH = `/api/tasks?limit=${STATS_LIMIT2}`;
  var PENDING_PATH = "/api/approvals?pending=true";
  var CAPABILITIES_PATH = "/api/capabilities";
  function isRecord(v) {
    return typeof v === "object" && v !== null;
  }
  function taskRowsOf(data) {
    const body = isRecord(data) && Array.isArray(data.tasks) ? data.tasks : Array.isArray(data) ? data : [];
    return body.filter((r) => isRecord(r) && typeof r.taskId === "string");
  }
  function approvalRowsOf(data) {
    const rows = Array.isArray(data) ? data : [];
    return rows.filter((r) => isRecord(r) && typeof r.requestId === "string");
  }
  function capabilityRowsOf(data) {
    const rows = Array.isArray(data) ? data : [];
    return rows.filter((r) => isRecord(r) && typeof r.status === "string");
  }
  function mountObserveOverviewPage(ctx, opts = {}) {
    const cache = opts.cache ?? sharedObserveCache();
    const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
    let taskRows = [];
    let taskTotalAll = 0;
    let approvals = [];
    let capabilityRows = [];
    let authFailed = false;
    async function cachedGet(path) {
      try {
        return await cache.get(path, async () => {
          const r = await apiGet(path, deps);
          if (!r.ok) throw r;
          return r;
        });
      } catch (err) {
        return err;
      }
    }
    function render() {
      const counts = countByStatus(taskRows);
      ctx.view.innerHTML = observeOverviewHtml({
        taskCounts: counts,
        taskTotal: taskRows.length,
        taskTotalAll,
        successRate: taskSuccessRate(counts),
        pendingCount: approvals.length,
        oldestPending: oldestPendingRel(approvals, ctx.now()),
        capabilityCounts: capabilityStatusCounts(capabilityRows),
        timeline: mergeTimeline(taskRows, approvals),
        loading: false,
        now: ctx.now()
      });
    }
    function renderAuthFailed() {
      ctx.view.innerHTML = `<div class="error-state" role="alert"><p class="error-state__message">${AUTH_EXPIRED_TEXT}</p></div>`;
    }
    async function refresh() {
      if (authFailed) return;
      const [tasksRes, approvalsRes, capabilitiesRes] = await Promise.all([
        cachedGet(TASKS_PATH),
        cachedGet(PENDING_PATH),
        cachedGet(CAPABILITIES_PATH)
      ]);
      const failed = [tasksRes, approvalsRes, capabilitiesRes].filter((r) => !r.ok);
      if (failed.some((r) => r.kind === "http" && r.status === 401)) {
        authFailed = true;
        poller.stop();
        renderAuthFailed();
        return;
      }
      if (tasksRes.ok) {
        taskRows = taskRowsOf(tasksRes.data);
        const total = isRecord(tasksRes.data) ? tasksRes.data.total : void 0;
        taskTotalAll = typeof total === "number" ? total : taskRows.length;
      }
      if (approvalsRes.ok) approvals = approvalRowsOf(approvalsRes.data);
      if (capabilitiesRes.ok) capabilityRows = capabilityRowsOf(capabilitiesRes.data);
      render();
    }
    const poller = createPoller({ intervalMs: POLL_INTERVAL_MS4, fn: refresh, timerHost: ctx.timerHost });
    function onVisibility(ev) {
      const t = ev?.target;
      const hidden = typeof t?.hidden === "boolean" ? t.hidden : ctx.doc.hidden;
      poller.onVisibility(!hidden);
    }
    ctx.doc.addEventListener("visibilitychange", onVisibility);
    void refresh();
    poller.start();
    return {
      destroy() {
        ctx.doc.removeEventListener("visibilitychange", onVisibility);
        poller.stop();
      }
    };
  }

  // src/portal/ui/observeCapabilitiesView.ts
  var KIND_OPTIONS = ["capability", "limitation"];
  var STATUS_OPTIONS = ["candidate", "active", "retired"];
  function selectorHtml(m) {
    if (m.agents.length === 0) {
      return cardHtml({ title: "Agent 选择器（前端聚合，无 /api/agents 端点）", body: emptyStateHtml({ title: "暂无 Agent 数据" }) });
    }
    const agentOpts = [
      '<option value="">全部 Agent</option>',
      ...m.agents.map((a) => `<option value="${esc(a)}"${m.filters.agent === a ? " selected" : ""}>${esc(a)}</option>`)
    ].join("");
    const kindOpts = [
      '<option value="">全部类型</option>',
      ...KIND_OPTIONS.map((k) => `<option value="${k}"${m.filters.kind === k ? " selected" : ""}>${esc(CAPABILITY_KIND_LABELS[k])}</option>`)
    ].join("");
    const statusOpts = [
      '<option value="">全部状态</option>',
      ...STATUS_OPTIONS.map((s) => `<option value="${s}"${m.filters.status === s ? " selected" : ""}>${esc(CAPABILITY_STATUS_LABELS[s])}</option>`)
    ].join("");
    return cardHtml({
      title: "Agent 选择器（前端聚合，无 /api/agents 端点）",
      body: `<div class="filter-bar">
      <label class="filter">Agent<select data-filter="agent">${agentOpts}</select></label>
      <label class="filter">类型<select data-filter="kind">${kindOpts}</select></label>
      <label class="filter">状态<select data-filter="status">${statusOpts}</select></label>
      <span class="hint">仅含近期有任务或有能力登记的 Agent</span>
      ${buttonHtml("清除筛选", "ghost", 'data-action="clear-filters"')}
    </div>`
    });
  }
  function matrixHtml(m) {
    if (m.rows.length === 0) {
      return cardHtml({
        title: "能力矩阵（只读）",
        body: emptyStateHtml({ title: "当前筛选无匹配", hint: "调整筛选条件或清除筛选", actionLabel: "清除筛选", actionAttrs: 'data-action="clear-filters"' })
      });
    }
    const rows = m.rows.map((r) => {
      const evidence = r.evidencePending ? '<span class="badge badge--pending-evidence">待补证据</span>' : String(r.evidenceRefCount);
      const decided = `${r.decidedAt ? esc(formatTimestamp(r.decidedAt)) : "—"}${r.decidedBy ? `（${esc(r.decidedBy)}）` : ""}`;
      return `<tr>
      <td class="mono" title="${esc(r.capabilityId)}">${esc(shortId(r.capabilityId))}</td>
      <td>${esc(CAPABILITY_KIND_LABELS[r.kind] ?? r.kind)}</td>
      <td>${esc(CAPABILITY_ORIGIN_LABELS[r.origin] ?? r.origin)}</td>
      <td title="${esc(r.statement)}">${esc(truncateText(r.statement, 80))}</td>
      <td>${esc(CAPABILITY_STATUS_LABELS[r.status] ?? r.status)}</td>
      <td>${evidence}</td>
      <td>${esc(formatTimestamp(r.createdAt))}</td>
      <td>${decided}</td>
    </tr>`;
    }).join("");
    return tableHtml({
      caption: "能力矩阵（只读，capabilityListRow 实测投影）",
      columns: ["能力 ID", "类型", "来源", "陈述", "状态", "证据", "登记时间", "决议"],
      rowsHtml: rows
    });
  }
  function observeCapabilitiesHtml(m) {
    const header = pageHeaderHtml({ view: "observe-capabilities", title: "观测·白泽·能力" });
    return `${observeTabsHtml("observe-capabilities")}${header}${selectorHtml(m)}${matrixHtml(m)}`;
  }

  // src/portal/ui/observeCapabilitiesPage.ts
  var POLL_INTERVAL_MS5 = 1e4;
  var STATS_LIMIT3 = 100;
  var TASKS_PATH2 = `/api/tasks?limit=${STATS_LIMIT3}`;
  var CAPABILITIES_BASE = "/api/capabilities";
  var KINDS = /* @__PURE__ */ new Set(["capability", "limitation"]);
  var STATUSES = /* @__PURE__ */ new Set(["candidate", "active", "retired"]);
  function parseCapabilityFilters(query) {
    const agent = query.agent && query.agent.length > 0 ? query.agent : null;
    const kind = KINDS.has(query.kind ?? "") ? query.kind : null;
    const status = STATUSES.has(query.status ?? "") ? query.status : null;
    return { agent, kind, status };
  }
  function capabilityFiltersQuery(f) {
    const parts = [];
    if (f.agent !== null) parts.push(`agent=${encodeURIComponent(f.agent)}`);
    if (f.kind !== null) parts.push(`kind=${f.kind}`);
    if (f.status !== null) parts.push(`status=${f.status}`);
    return parts.join("&");
  }
  function isRecord2(v) {
    return typeof v === "object" && v !== null;
  }
  function taskAgentRowsOf(data) {
    const body = isRecord2(data) && Array.isArray(data.tasks) ? data.tasks : Array.isArray(data) ? data : [];
    return body.filter((r) => isRecord2(r) && typeof r.agentId === "string");
  }
  function capRowsOf(data) {
    const rows = Array.isArray(data) ? data : [];
    const mapped = [];
    for (const r of rows) {
      if (!isRecord2(r) || typeof r.capabilityId !== "string" || typeof r.status !== "string" || typeof r.agentId !== "string") continue;
      const refs = Array.isArray(r.evidenceRefs) ? r.evidenceRefs : [];
      mapped.push({
        capabilityId: r.capabilityId,
        agentId: r.agentId,
        kind: typeof r.kind === "string" ? r.kind : "",
        origin: typeof r.origin === "string" ? r.origin : "",
        statement: typeof r.statement === "string" ? r.statement : "",
        status: r.status,
        evidenceRefCount: refs.length,
        evidencePending: r.evidencePending === true || refs.length === 0,
        createdAt: typeof r.createdAt === "string" ? r.createdAt : "",
        decidedAt: typeof r.decidedAt === "string" ? r.decidedAt : null,
        decidedBy: typeof r.decidedBy === "string" ? r.decidedBy : null
      });
    }
    return mapped;
  }
  function mountObserveCapabilitiesPage(ctx, query) {
    let filters = parseCapabilityFilters(query);
    let agents = [];
    let rows = [];
    let authFailed = false;
    const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
    function matrixPath() {
      const q = capabilityFiltersQuery(filters);
      return q ? `${CAPABILITIES_BASE}?${q}` : null;
    }
    function render() {
      ctx.view.innerHTML = observeCapabilitiesHtml({ agents, filters, rows, now: ctx.now() });
    }
    function renderAuthFailed() {
      ctx.view.innerHTML = `<div class="error-state" role="alert"><p class="error-state__message">${AUTH_EXPIRED_TEXT}</p></div>`;
    }
    async function refresh() {
      if (authFailed) return;
      const [tasksRes, capsRes] = await Promise.all([
        apiGet(TASKS_PATH2, deps),
        apiGet(CAPABILITIES_BASE, deps)
        // 选择器源（全量）
      ]);
      if (tasksRes.ok === false && tasksRes.kind === "http" && tasksRes.status === 401 || capsRes.ok === false && capsRes.kind === "http" && capsRes.status === 401) {
        authFailed = true;
        poller.stop();
        renderAuthFailed();
        return;
      }
      if (tasksRes.ok && capsRes.ok) {
        agents = collectAgentIds(taskAgentRowsOf(tasksRes.data), capRowsOf(capsRes.data));
      }
      const path = matrixPath();
      if (path === null) {
        rows = capsRes.ok ? capRowsOf(capsRes.data) : rows;
        render();
        return;
      }
      const matrixRes = await apiGet(path, deps);
      if (matrixRes.ok === false && matrixRes.kind === "http" && matrixRes.status === 401) {
        authFailed = true;
        poller.stop();
        renderAuthFailed();
        return;
      }
      if (matrixRes.ok) rows = capRowsOf(matrixRes.data);
      render();
    }
    const poller = createPoller({ intervalMs: POLL_INTERVAL_MS5, fn: refresh, timerHost: ctx.timerHost });
    function navigate(next) {
      filters = { ...next };
      const q = capabilityFiltersQuery(next);
      location.hash = `#/observe/capabilities${q ? `?${q}` : ""}`;
    }
    function onClick(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-action]");
      if (!hit) return;
      if (hit.dataset.action === "clear-filters") navigate({ agent: null, kind: null, status: null });
    }
    function onChange(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-filter]");
      if (!hit) return;
      const key = hit.dataset.filter;
      const value = target?.value ?? "";
      const v = value.length > 0 ? value : null;
      if (key === "agent") navigate({ ...filters, agent: v });
      else if (key === "kind") navigate({ ...filters, kind: v });
      else if (key === "status") navigate({ ...filters, status: v });
    }
    function onVisibility(ev) {
      const t = ev?.target;
      const hidden = typeof t?.hidden === "boolean" ? t.hidden : ctx.doc.hidden;
      poller.onVisibility(!hidden);
    }
    ctx.view.addEventListener("click", onClick);
    ctx.view.addEventListener("change", onChange);
    ctx.doc.addEventListener("visibilitychange", onVisibility);
    void refresh();
    poller.start();
    return {
      destroy() {
        ctx.view.removeEventListener("click", onClick);
        ctx.view.removeEventListener("change", onChange);
        ctx.doc.removeEventListener("visibilitychange", onVisibility);
        poller.stop();
      }
    };
  }

  // src/portal/ui/observeEvolutionView.ts
  function evolutionGroups(rows) {
    return EVOLUTION_STATUSES.map((status) => ({
      status,
      rows: rows.filter((r) => r.status === status)
    }));
  }
  function evolutionStatusBadgeHtml(status) {
    return `<span class="badge badge--evolution-${esc(status)}"><span class="badge__dot"></span>${esc(EVOLUTION_STATUS_LABELS[status] ?? status)}</span>`;
  }
  function groupHtml(group) {
    if (group.rows.length === 0) {
      return cardHtml({ title: `${EVOLUTION_STATUS_LABELS[group.status]}（0）`, body: emptyStateHtml({ title: "本组暂无候选" }) });
    }
    const rows = group.rows.map((r) => {
      const summary = truncateText(firstLine(r.proposedChange), 80);
      return `<tr>
      <td class="mono"><a href="#/observe/evolution/${encodeURIComponent(r.candidateId)}" title="${esc(r.candidateId)}">${esc(shortId(r.candidateId))}</a></td>
      <td>${esc(r.agentId)}</td>
      <td>${esc(EVOLUTION_TRIGGER_LABELS[r.trigger] ?? r.trigger)}</td>
      <td title="${esc(firstLine(r.proposedChange))}">${esc(summary)}</td>
      <td>${r.decidedAt ? esc(formatTimestamp(r.decidedAt)) : "—"}</td>
    </tr>`;
    }).join("");
    return tableHtml({
      caption: `${EVOLUTION_STATUS_LABELS[group.status]}（${group.rows.length}）`,
      columns: ["候选 ID", "Agent", "触发", "变更摘要", "决议时间"],
      rowsHtml: rows
    });
  }
  function observeEvolutionHtml(rows) {
    const header = pageHeaderHtml({ view: "observe-evolution", title: "观测·女娲·演进" });
    if (rows.length === 0) {
      return `${observeTabsHtml("observe-evolution")}${header}${cardHtml({ title: "演进候选（只读）", body: emptyStateHtml({ title: "暂无演进候选", hint: "候选由 CLI 惰性聚合生成（门户读面零写入，D-48）" }) })}`;
    }
    const groups = evolutionGroups(rows).map(groupHtml).join("");
    return `${observeTabsHtml("observe-evolution")}${header}${groups}`;
  }
  function observeEvolutionDetailHtml(m) {
    const r = m.row;
    const title = `观测·女娲·演进·详情（${shortId(r.candidateId)}）`;
    const header = pageHeaderHtml({ view: "observe-evolution-detail", title });
    const zone1 = cardHtml({
      title: "状态",
      body: `<div class="detail-head"><code class="mono">${esc(r.candidateId)}</code>${evolutionStatusBadgeHtml(r.status)}</div>`
    });
    const zone2 = cardHtml({
      title: "触发与创建",
      body: `<dl class="kv-grid">
      <div class="kv"><dt>触发</dt><dd>${esc(EVOLUTION_TRIGGER_LABELS[r.trigger] ?? r.trigger)}</dd></div>
      <div class="kv"><dt>创建时间</dt><dd>${esc(formatTimestamp(r.createdAt))}</dd></div>
    </dl>`
    });
    const zone3 = cardHtml({
      title: "提议变更（全文）",
      body: `<pre class="code-block"><code>${esc(r.proposedChange ?? "")}</code></pre>`
    });
    const zone4 = m.evidenceRefs.length === 0 ? cardHtml({ title: "证据引用", body: emptyStateHtml({ title: "无证据引用" }) }) : cardHtml({
      title: "证据引用（点击跳夔牛·证据）",
      body: `<ul class="feed">${m.evidenceRefs.map((e) => `<li class="feed-item"><span class="feed-item__time">${esc(formatTimestamp(e.occurredAt))}</span><a class="mono" href="#/observe/evidence?ref=${encodeURIComponent(taskEvidenceRef(e.taskId))}" title="${esc(taskEvidenceRef(e.taskId))}">${esc(shortId(e.taskId))}</a><span class="hint">${esc(e.subClass)}</span></li>`).join("")}</ul>`
    });
    const zone5 = cardHtml({
      title: "决定信息",
      body: r.decidedAt ? `<dl class="kv-grid"><div class="kv"><dt>决议时间</dt><dd>${esc(formatTimestamp(r.decidedAt))}</dd></div><div class="kv"><dt>决议人</dt><dd>${esc(r.decidedBy ?? "—")}</dd></div></dl>` : '<p class="hint">尚未决策（confirm/dismiss 属后续批次，本页只读）</p>'
    });
    const back = '<p><a class="btn btn--secondary" href="#/observe/evolution">返回演进列表</a></p>';
    return `${observeTabsHtml("observe-evolution-detail")}${header}${zone1}${zone2}${zone3}${zone4}${zone5}${back}`;
  }

  // src/portal/ui/observeEvolutionPage.ts
  var POLL_INTERVAL_MS6 = 1e4;
  function isRecord3(v) {
    return typeof v === "object" && v !== null;
  }
  function rowsOf(data) {
    const rows = Array.isArray(data) ? data : [];
    return rows.filter((r) => isRecord3(r) && typeof r.candidateId === "string" && typeof r.status === "string");
  }
  function mountObserveEvolutionPage(ctx) {
    let rows = [];
    let authFailed = false;
    const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
    function render() {
      ctx.view.innerHTML = observeEvolutionHtml(rows);
    }
    function renderAuthFailed() {
      ctx.view.innerHTML = `<div class="error-state" role="alert"><p class="error-state__message">${AUTH_EXPIRED_TEXT}</p></div>`;
    }
    async function refresh() {
      if (authFailed) return;
      const res = await apiGet("/api/evolution", deps);
      if (!res.ok && res.kind === "http" && res.status === 401) {
        authFailed = true;
        poller.stop();
        renderAuthFailed();
        return;
      }
      if (res.ok) {
        rows = rowsOf(res.data);
        render();
      }
    }
    const poller = createPoller({ intervalMs: POLL_INTERVAL_MS6, fn: refresh, timerHost: ctx.timerHost });
    function onVisibility(ev) {
      const t = ev?.target;
      const hidden = typeof t?.hidden === "boolean" ? t.hidden : ctx.doc.hidden;
      poller.onVisibility(!hidden);
    }
    ctx.doc.addEventListener("visibilitychange", onVisibility);
    void refresh();
    poller.start();
    return {
      destroy() {
        ctx.doc.removeEventListener("visibilitychange", onVisibility);
        poller.stop();
      }
    };
  }

  // src/portal/ui/observeEvolutionDetailPage.ts
  function isRecord4(v) {
    return typeof v === "object" && v !== null;
  }
  function mountObserveEvolutionDetailPage(ctx, id) {
    const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
    let settled = false;
    function renderError(failure) {
      const code = failure.kind === "http" ? `<span class="error-state__code">${esc(failure.code)}</span>` : "";
      ctx.view.innerHTML = `<div class="error-state" role="alert">${code}<p class="error-state__message">${esc(explainFailure(failure))}</p></div><p><a class="btn btn--secondary" href="#/observe/evolution">返回演进列表</a></p>`;
    }
    void (async () => {
      const res = await apiGet(`/api/evolution/${encodeURIComponent(id)}`, deps);
      if (settled) return;
      if (!res.ok) {
        renderError(res);
        return;
      }
      const data = res.data;
      if (!isRecord4(data) || typeof data.candidateId !== "string") {
        renderError({ ok: false, kind: "http", status: 0, code: "unknown", message: "响应形状异常" });
        return;
      }
      const row = {
        candidateId: String(data.candidateId),
        agentId: typeof data.agentId === "string" ? data.agentId : "",
        trigger: typeof data.trigger === "string" ? data.trigger : "",
        status: typeof data.status === "string" ? data.status : "",
        proposedChange: typeof data.proposedChange === "string" ? data.proposedChange : null,
        createdAt: typeof data.createdAt === "string" ? data.createdAt : "",
        decidedAt: typeof data.decidedAt === "string" ? data.decidedAt : null,
        decidedBy: typeof data.decidedBy === "string" ? data.decidedBy : null
      };
      const evidenceRefs = parseEvolutionEvidenceRefs(typeof data.evidenceRefs === "string" ? data.evidenceRefs : null);
      ctx.view.innerHTML = observeEvolutionDetailHtml({ row, evidenceRefs });
    })();
    return {
      destroy() {
        settled = true;
      }
    };
  }

  // src/portal/ui/observeEvidenceView.ts
  function searchCardHtml(s) {
    const notice = s.emptyInput ? '<p class="input-error" role="alert">请输入证据引用（ref，格式 kind:id）</p>' : "";
    return cardHtml({
      title: "按引用查询（唯一数据源 GET /api/evidence/:ref，无证据列表端点）",
      body: `<form class="evidence-form" data-role="evidence-form">
      <input class="filter__search mono" type="search" placeholder="如 task:task-0a1b2c3d（kind:id）" value="${esc(s.inputValue)}" data-role="evidence-input" />
      ${buttonHtml("查询", "primary", 'data-action="evidence-search"')}
    </form>${notice}
    <p class="hint">入口：本页输入 / 任务详情证据区链接 / 演进详情证据链接（?ref= 直落支持）</p>`
    });
  }
  function resultHtml(s) {
    const r = s.result;
    const pretty = prettyJson(r.payload);
    const collapsed = pretty.length > EVIDENCE_PAYLOAD_COLLAPSE_CHARS && !s.payloadExpanded;
    const payloadBlock = collapsed ? `<pre class="code-block code-block--collapsed"><code>${esc(pretty.slice(0, EVIDENCE_PAYLOAD_COLLAPSE_CHARS))}…</code></pre><button type="button" class="btn btn--ghost btn--sm" data-action="expand-payload">展开全部</button>` : `<pre class="code-block"><code>${esc(pretty)}</code></pre>`;
    const copiedNote = s.copied ? '<span class="hint">已复制</span>' : s.copyFailed ? '<span class="hint hint--error">复制失败（浏览器剪贴板不可用或未授权）——请手动选中复制</span>' : "";
    return cardHtml({
      title: "证据详情",
      body: `<dl class="kv-grid">
      <div class="kv"><dt>引用</dt><dd><code class="mono">${esc(r.ref)}</code><button type="button" class="btn btn--ghost btn--sm" data-action="copy-ref" data-ref="${esc(r.ref)}">复制</button>${copiedNote}</dd></div>
      <div class="kv"><dt>类型</dt><dd>${esc(r.kind)}</dd></div>
      <div class="kv"><dt>状态</dt><dd>${esc(r.status)}</dd></div>
      <div class="kv"><dt>发生时间</dt><dd>${esc(formatTimestamp(r.occurredAt))}</dd></div>
      <div class="kv"><dt>摘要</dt><dd class="mono" title="${esc(r.digest)}">${esc(digestHead(r.digest))}</dd></div>
    </dl>
    <p class="hint">payload（JSON 美化${pretty.length > EVIDENCE_PAYLOAD_COLLAPSE_CHARS ? `，${esc(pretty.length)} 字符默认折叠` : ""}）</p>
    ${payloadBlock}`
    });
  }
  function observeEvidenceHtml(s) {
    const header = pageHeaderHtml({ view: "observe-evidence", title: "观测·夔牛·证据" });
    const toast = s.errorText ? toastHtml(`${s.errorText}${s.errorCode ? `（${s.errorCode}）` : ""}`, "error") : "";
    const errorBar = s.errorText ? `<div class="error-state" role="alert">${s.errorCode ? `<span class="error-state__code">${esc(s.errorCode)}</span>` : ""}<p class="error-state__message">${esc(s.errorText)}</p></div>` : "";
    const result = s.result ? resultHtml(s) : s.errorText ? "" : cardHtml({ title: "查询结果", body: emptyStateHtml({ title: "尚未查询", hint: "输入证据引用（ref）后回车或点击查询" }) });
    return `${observeTabsHtml("observe-evidence")}${header}${toast}${searchCardHtml(s)}${errorBar}${result}`;
  }

  // src/portal/ui/observeEvidencePage.ts
  function isRecord5(v) {
    return typeof v === "object" && v !== null;
  }
  function resultRowOf(data) {
    if (!isRecord5(data) || typeof data.ref !== "string" || typeof data.digest !== "string") return null;
    return {
      ref: data.ref,
      kind: typeof data.kind === "string" ? data.kind : "",
      status: typeof data.status === "string" ? data.status : "",
      occurredAt: typeof data.occurredAt === "string" ? data.occurredAt : "",
      digest: data.digest,
      payload: typeof data.payload === "string" ? data.payload : ""
    };
  }
  function mountObserveEvidencePage(ctx, query) {
    const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
    const state = {
      inputValue: query.ref ?? "",
      lastQuery: "",
      result: null,
      emptyInput: false,
      errorText: null,
      errorCode: null,
      copied: false,
      copyFailed: false,
      payloadExpanded: false,
      loading: false
    };
    function render() {
      ctx.view.innerHTML = observeEvidenceHtml(state);
    }
    async function lookup(rawRef) {
      const ref = rawRef.trim();
      state.inputValue = ref;
      state.copied = false;
      state.copyFailed = false;
      state.payloadExpanded = false;
      if (ref.length === 0) {
        state.emptyInput = true;
        state.errorText = null;
        state.errorCode = null;
        render();
        return;
      }
      state.emptyInput = false;
      state.lastQuery = ref;
      state.loading = true;
      render();
      const res = await apiGet(`/api/evidence/${encodeURIComponent(ref)}`, deps);
      state.loading = false;
      if (res.ok) {
        const row = resultRowOf(res.data);
        if (row) {
          state.result = row;
          state.errorText = null;
          state.errorCode = null;
        } else {
          state.result = null;
          state.errorText = "响应形状异常（缺 ref/digest 键）";
          state.errorCode = "unknown";
        }
      } else {
        const failure = res;
        state.result = null;
        state.errorText = explainFailure(failure);
        state.errorCode = failure.kind === "http" ? failure.code : null;
      }
      render();
    }
    function onSubmit(ev) {
      ev.preventDefault();
      const value = ev.target?.value;
      if (typeof value === "string" && value.length > 0) {
        state.inputValue = value;
        void lookup(value);
        return;
      }
      void lookup(state.inputValue);
    }
    function onInput(ev) {
      const value = ev.target?.value;
      if (typeof value === "string") state.inputValue = value;
    }
    function onClick(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-action]");
      if (!hit) return;
      const action = hit.dataset.action;
      if (action === "evidence-search") {
        void lookup(state.inputValue);
      } else if (action === "copy-ref") {
        const ref = hit.dataset.ref ?? "";
        state.copyFailed = false;
        state.copied = false;
        const nav = globalThis.navigator;
        const p = nav?.clipboard?.writeText?.(ref);
        if (p && typeof p.then === "function") {
          void p.then(() => {
            state.copied = true;
            render();
          }, () => {
            state.copyFailed = true;
            render();
          });
        } else {
          state.copyFailed = true;
          render();
        }
      } else if (action === "expand-payload") {
        state.payloadExpanded = true;
        render();
      }
    }
    ctx.view.addEventListener("submit", onSubmit);
    ctx.view.addEventListener("input", onInput);
    ctx.view.addEventListener("click", onClick);
    render();
    if (query.ref && query.ref.length > 0) void lookup(query.ref);
    return {
      destroy() {
        ctx.view.removeEventListener("submit", onSubmit);
        ctx.view.removeEventListener("input", onInput);
        ctx.view.removeEventListener("click", onClick);
      }
    };
  }

  // src/portal/ui/agentsData.ts
  function isRecord6(v) {
    return typeof v === "object" && v !== null;
  }
  function agentCatalogRows(tasks, capabilities) {
    const counts = /* @__PURE__ */ new Map();
    const rowOf = (agentId) => {
      let row = counts.get(agentId);
      if (!row) {
        row = { agentId, candidate: 0, active: 0, retired: 0 };
        counts.set(agentId, row);
      }
      return row;
    };
    for (const t of tasks) rowOf(t.agentId);
    for (const c of capabilities) {
      const row = rowOf(c.agentId);
      if (c.status === "candidate" || c.status === "active" || c.status === "retired") row[c.status] += 1;
    }
    return [...counts.values()].sort((a, b) => a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0);
  }
  function stringArrayOf(v) {
    return Array.isArray(v) ? v.filter((s) => typeof s === "string") : [];
  }
  function contractOf(v) {
    if (!isRecord6(v) || typeof v.digest !== "string" || typeof v.type !== "string") return null;
    return { digest: v.digest, type: v.type };
  }
  function jsonOrDash(v) {
    return v === null || v === void 0 ? "—" : prettyJson(JSON.stringify(v));
  }
  function cardUiOf(data) {
    if (!isRecord6(data)) return null;
    if (typeof data.agentId !== "string" || typeof data.versionId !== "string") return null;
    if (!Array.isArray(data.tools)) return null;
    const input = contractOf(data.inputContract);
    const output = contractOf(data.outputContract);
    if (input === null || output === null) return null;
    const mission = isRecord6(data.mission) ? stringArrayOf(data.mission.responsibilities) : [];
    const tools = data.tools.filter(
      (t) => isRecord6(t) && typeof t.toolId === "string" && typeof t.riskLevel === "string"
    );
    return {
      agentId: data.agentId,
      versionId: data.versionId,
      specVersion: typeof data.specVersion === "string" ? data.specVersion : "",
      contentHash: typeof data.contentHash === "string" ? data.contentHash : "",
      mission,
      nonGoals: stringArrayOf(data.nonGoals),
      tools,
      inputContract: input,
      outputContract: output,
      budgetsJson: jsonOrDash(data.budgets),
      approvalJson: jsonOrDash(data.approvalPolicy),
      evolutionJson: jsonOrDash(data.evolutionPolicy)
    };
  }
  function entryOf(v) {
    if (!isRecord6(v) || typeof v.capabilityId !== "string" || typeof v.kind !== "string") return null;
    if (typeof v.statement !== "string" || typeof v.origin !== "string") return null;
    return {
      capabilityId: v.capabilityId,
      kind: v.kind,
      statement: v.statement,
      origin: v.origin,
      evidenceCount: typeof v.evidenceCount === "number" ? v.evidenceCount : 0
    };
  }
  function insightUiOf(data) {
    if (!isRecord6(data) || !isRecord6(data.assertions) || !isRecord6(data.behavior)) return null;
    if (!isRecord6(data.declared) || typeof data.generatedAt !== "string") return null;
    const active = data.assertions.active;
    if (!isRecord6(active) || !isRecord6(active.counts) || !Array.isArray(active.entries)) return null;
    const open = data.assertions.openCandidates;
    if (!isRecord6(open) || typeof open.total !== "number" || typeof open.evidencePending !== "number") return null;
    return {
      generatedAt: data.generatedAt,
      versionId: typeof data.versionId === "string" ? data.versionId : "",
      declared: data.declared,
      activeCounts: {
        capability: typeof active.counts.capability === "number" ? active.counts.capability : 0,
        limitation: typeof active.counts.limitation === "number" ? active.counts.limitation : 0
      },
      activeEntries: active.entries.map(entryOf).filter((e) => e !== null),
      openCandidates: { total: open.total, evidencePending: open.evidencePending },
      emptyHint: typeof data.assertions.emptyHint === "string" ? data.assertions.emptyHint : null,
      behaviorSince: typeof data.behavior.since === "string" ? data.behavior.since : "",
      behaviorStatus: typeof data.behavior.status === "string" ? data.behavior.status : "",
      behaviorInsufficientNote: typeof data.behavior.insufficientNote === "string" ? data.behavior.insufficientNote : null
    };
  }
  function trendSummaryOf(trend) {
    const latest = trend.buckets.length > 0 ? trend.buckets[trend.buckets.length - 1] : null;
    const latestTasks = latest !== null && isRecord6(latest.tasks) ? latest.tasks : null;
    const rate = latestTasks !== null ? latestTasks.contractPassRate : void 0;
    return {
      agentId: trend.agentId,
      bucket: trend.bucket,
      bucketCount: trend.buckets.length,
      hasData: trend.buckets.length > 0,
      latestKey: latest !== null && typeof latest.key === "string" ? latest.key : null,
      latestRateLabel: latest === null ? "—" : typeof rate === "number" ? rate.toFixed(3) : "—（无分母不假装）"
    };
  }
  function trendBarsOf(buckets) {
    const rows = buckets.filter(isRecord6).map((b) => {
      const tasks = isRecord6(b.tasks) ? b.tasks : {};
      return {
        key: typeof b.key === "string" ? b.key : "",
        total: typeof tasks.total === "number" ? tasks.total : 0,
        succeeded: typeof tasks.succeeded === "number" ? tasks.succeeded : 0,
        excludedCancelled: typeof tasks.excludedCancelled === "number" ? tasks.excludedCancelled : 0,
        contractFailures: typeof tasks.contractFailures === "number" ? tasks.contractFailures : 0,
        rate: tasks.contractPassRate
      };
    });
    const max = rows.reduce((m, r) => Math.max(m, r.total), 0);
    return rows.map((r) => ({
      key: r.key,
      total: r.total,
      succeeded: r.succeeded,
      excludedCancelled: r.excludedCancelled,
      contractFailures: r.contractFailures,
      rateLabel: typeof r.rate === "number" ? r.rate.toFixed(3) : "—",
      heightPct: max > 0 ? Math.round(r.total / max * 100) : 0
    }));
  }
  function reportUiOf(data) {
    if (!isRecord6(data)) return null;
    const groups = Array.isArray(data.groups) ? data.groups : [];
    const promote = isRecord6(data.promoteCriteria) ? data.promoteCriteria : null;
    const side = isRecord6(data.sideColumns) ? data.sideColumns : {};
    const health = isRecord6(data.healthPanel) ? data.healthPanel : {};
    const labels = {
      "promote-recommended": "建议晋级",
      "insufficient-sample": "样本不足",
      "below-threshold": "低于阈值",
      "no-canary": "无灰度"
    };
    const status = promote !== null && typeof promote.status === "string" ? promote.status : "";
    return {
      agentId: typeof data.agentId === "string" ? data.agentId : "",
      groupCount: groups.length,
      promoteLabel: labels[status] ?? status,
      approvalTimeoutCount: typeof side.approvalTimeoutCount === "number" ? side.approvalTimeoutCount : 0,
      healthTriggered: health.triggered === true,
      healthNote: typeof health.note === "string" ? health.note : ""
    };
  }

  // src/portal/ui/agentsView.ts
  function agentCatalogHtml(m) {
    const header = pageHeaderHtml({ view: "agents", title: "Agent 目录" });
    if (m.rows.length === 0) {
      const body = cardHtml({
        title: "Agent 目录（前端聚合，无 /api/agents 端点）",
        body: emptyStateHtml({ title: "暂无 Agent 数据", hint: "近期有任务或有能力登记的 Agent 会出现在这里" })
      });
      return `${header}${body}`;
    }
    const rows = m.rows.map((r) => `<tr>
    <td class="mono" title="${esc(r.agentId)}">${esc(r.agentId)}</td>
    <td>待确认 ${esc(r.candidate)} / 已生效 ${esc(r.active)} / 已退场 ${esc(r.retired)}</td>
    <td><a class="mono" href="#/agents/${encodeURIComponent(r.agentId)}">详情</a></td>
  </tr>`).join("");
    const table = tableHtml({
      caption: "Agent 目录（tasks + capabilities 双源去重，前端聚合，无 /api/agents 端点）",
      columns: ["Agent", "能力登记", "操作"],
      rowsHtml: rows
    });
    return `${header}${table}`;
  }
  function zoneErrorHtml(zone, message) {
    return `<div class="error-state" role="alert"><p class="error-state__message">${zone}加载失败：${esc(message)}</p><button type="button" class="btn btn--secondary error-state__retry" data-action="retry">重试</button></div>`;
  }
  function cardZoneHtml(m) {
    if (m.card.error !== null) return cardHtml({ title: "能力卡（card）", body: zoneErrorHtml("能力卡", m.card.error) });
    const c = m.card.data;
    if (c === null) return cardHtml({ title: "能力卡（card）", body: '<div class="loading-state" role="status">加载中……</div>' });
    const mission = c.mission.length > 0 ? `<ul>${c.mission.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>` : '<p class="hint">—</p>';
    const nonGoals = c.nonGoals.length > 0 ? `<ul>${c.nonGoals.map((s) => `<li>${esc(s)}</li>`).join("")}</ul>` : '<p class="hint">—</p>';
    const tools = c.tools.length > 0 ? `<ul class="card-tools">${c.tools.map((t) => `<li><span class="mono">${esc(t.toolId)}</span>${riskBadgeHtml(t.riskLevel)}</li>`).join("")}</ul>` : '<p class="hint">—</p>';
    return cardHtml({
      title: `能力卡（card · ${esc(shortId(c.versionId))}）`,
      body: `<dl class="kv-detail">
      <dt>agentId</dt><dd class="mono">${esc(c.agentId)}</dd>
      <dt>versionId</dt><dd class="mono" title="${esc(c.versionId)}">${esc(c.versionId)}</dd>
      <dt>specVersion / contentHash</dt><dd><span class="mono">${esc(c.specVersion)}</span> / <span class="mono" title="${esc(c.contentHash)}">${esc(shortId(c.contentHash))}</span></dd>
      <dt>mission</dt><dd>${mission}</dd>
      <dt>nonGoals</dt><dd>${nonGoals}</dd>
      <dt>tools</dt><dd>${tools}</dd>
      <dt>inputContract</dt><dd><span class="mono" title="${esc(c.inputContract.digest)}">${esc(shortId(c.inputContract.digest))}</span>（${esc(c.inputContract.type)}）</dd>
      <dt>outputContract</dt><dd><span class="mono" title="${esc(c.outputContract.digest)}">${esc(shortId(c.outputContract.digest))}</span>（${esc(c.outputContract.type)}）</dd>
      <dt>budgets</dt><dd><pre class="code-block">${esc(c.budgetsJson)}</pre></dd>
      <dt>approvalPolicy</dt><dd><pre class="code-block">${esc(c.approvalJson)}</pre></dd>
      <dt>evolutionPolicy</dt><dd><pre class="code-block">${esc(c.evolutionJson)}</pre></dd>
    </dl>`
    });
  }
  function insightZoneHtml(m) {
    if (m.insight.error !== null) return cardHtml({ title: "认知洞察（insight）", body: zoneErrorHtml("认知洞察", m.insight.error) });
    const i = m.insight.data;
    if (i === null) return cardHtml({ title: "认知洞察（insight）", body: '<div class="loading-state" role="status">加载中……</div>' });
    const declaredTools = Array.isArray(i.declared.tools) ? i.declared.tools.filter((t) => typeof t === "object" && t !== null && typeof t.toolId === "string") : [];
    const declared = `<div class="insight-zone">
    <h4>声明面（Agent Card 冻结字段子集）</h4>
    <dl class="kv-detail">
      <dt>versionId</dt><dd class="mono">${esc(i.versionId)}</dd>
      <dt>mission</dt><dd>${esc(prettyOf(i.declared.mission))}</dd>
      <dt>nonGoals</dt><dd>${esc(prettyOf(i.declared.nonGoals))}</dd>
      <dt>tools</dt><dd>${declaredTools.length > 0 ? declaredTools.map((t) => `<span class="mono">${esc(t.toolId)}</span>${riskBadgeHtml(t.riskLevel)}`).join(" ") : "—"}</dd>
    </dl>
  </div>`;
    const entries = i.activeEntries.length > 0 ? `<ul class="assertion-list">${i.activeEntries.map((e) => `<li><span class="mono" title="${esc(e.capabilityId)}">${esc(shortId(e.capabilityId))}</span><span class="badge">${esc(CAPABILITY_KIND_LABELS[e.kind] ?? e.kind)}</span>${esc(e.statement)}<span class="hint">${esc(CAPABILITY_ORIGIN_LABELS[e.origin] ?? e.origin)} · 证据 ${esc(e.evidenceCount)}</span></li>`).join("")}</ul>` : "";
    const emptyHint = i.emptyHint !== null ? `<p class="hint hint--static">${esc(i.emptyHint)}</p>` : "";
    const assertions = `<div class="insight-zone">
    <h4>断言面（Registry 活跃断言）</h4>
    <p class="hint">活跃：capability ${esc(i.activeCounts.capability)} / limitation ${esc(i.activeCounts.limitation)}；待补证据候选 ${esc(i.openCandidates.evidencePending)}/${esc(i.openCandidates.total)}</p>
    ${emptyHint}${entries}
  </div>`;
    const behaviorNote = i.behaviorInsufficientNote !== null ? `<p class="hint hint--static">${esc(i.behaviorInsufficientNote)}</p>` : "";
    const behavior = `<div class="insight-zone">
    <h4>行为面（近 30 天趋势窗）</h4>
    <p class="hint">since ${esc(i.behaviorSince)} · status ${esc(i.behaviorStatus)}</p>
    ${behaviorNote}
  </div>`;
    return cardHtml({
      title: `认知洞察（insight · 生成于 ${esc(formatTimestamp(i.generatedAt))}）`,
      body: `${declared}${assertions}${behavior}`
    });
  }
  function prettyOf(v) {
    return typeof v === "string" ? v : JSON.stringify(v) ?? "—";
  }
  function trendZoneHtml(m) {
    const switcher = `<div class="filter-bar">
    <button type="button" class="btn${m.bucket === "day" ? " btn--primary" : " btn--secondary"}" data-action="bucket-day"${m.bucket === "day" ? ' aria-pressed="true"' : ""}>日桶</button>
    <button type="button" class="btn${m.bucket === "week" ? " btn--primary" : " btn--secondary"}" data-action="bucket-week"${m.bucket === "week" ? ' aria-pressed="true"' : ""}>周桶</button>
  </div>`;
    if (m.trend.error !== null) {
      return cardHtml({ title: "能力趋势（trend）", body: `${switcher}${zoneErrorHtml("能力趋势", m.trend.error)}` });
    }
    const t = m.trend.data;
    if (t === null) return cardHtml({ title: "能力趋势（trend）", body: `${switcher}<div class="loading-state" role="status">加载中……</div>` });
    const summary = `<p class="hint">bucket ${esc(t.summary.bucket)} · 共 ${esc(t.summary.bucketCount)} 桶 · 最新桶 ${esc(t.summary.latestKey ?? "—")} 通过率 ${esc(t.summary.latestRateLabel)}</p>`;
    const chart = t.summary.hasData ? `<div class="trend-bars">${t.bars.map((b) => `<div class="trend-bar-col"><div class="trend-bar" style="height:${esc(Math.max(b.heightPct, 2))}%" title="${esc(b.key)}：total ${esc(b.total)} / succeeded ${esc(b.succeeded)} / excludedCancelled ${esc(b.excludedCancelled)} / contractFailures ${esc(b.contractFailures)} / 通过率 ${esc(b.rateLabel)}"></div><span class="trend-bar__key">${esc(b.key)}</span><span class="trend-bar__rate">${esc(b.rateLabel)}</span></div>`).join("")}</div>` : '<p class="hint hint--static">—（无分母不假装）</p>';
    return cardHtml({
      title: "能力趋势（trend · tasks 五键：total/succeeded/excludedCancelled/contractFailures/contractPassRate）",
      body: `${switcher}${summary}${chart}<p class="hint">${esc(t.coverageNote)}</p>`
    });
  }
  function reportZoneHtml(m) {
    if (m.report.error !== null) return cardHtml({ title: "报告摘要（report）", body: zoneErrorHtml("报告摘要", m.report.error) });
    const r = m.report.data;
    if (r === null) return cardHtml({ title: "报告摘要（report）", body: '<div class="loading-state" role="status">加载中……</div>' });
    const timeoutBadge = r.approvalTimeoutCount > 0 ? `<span class="badge badge--warn">审批超时 ${esc(r.approvalTimeoutCount)}</span>` : '<span class="badge">审批超时 0</span>';
    const healthBar = r.healthTriggered ? `<div class="warning" role="alert">${esc(r.healthNote)}</div>` : "";
    return cardHtml({
      title: "报告摘要（reportSummary 五键）",
      body: `<dl class="kv-detail">
      <dt>agentId</dt><dd class="mono">${esc(r.agentId)}</dd>
      <dt>分组数（groupCount）</dt><dd>${esc(r.groupCount)}</dd>
      <dt>晋升建议（promoteLabel）</dt><dd>${esc(r.promoteLabel)}</dd>
      <dt>审批超时（approvalTimeoutCount）</dt><dd>${timeoutBadge}</dd>
      <dt>健康触发（healthTriggered）</dt><dd>${r.healthTriggered ? "是" : "否"}</dd>
    </dl>${healthBar}${r.healthTriggered ? "" : `<p class="hint">${esc(r.healthNote)}</p>`}`
    });
  }
  function agentDetailHtml(m) {
    const header = pageHeaderHtml({ view: "agent-detail", title: `Agent 详情（${shortId(m.agentId)}）` });
    const drillDown = cardHtml({
      title: "能力下钻",
      body: `<p><a class="btn btn--secondary" href="#/observe/capabilities?agent=${encodeURIComponent(m.agentId)}">查看该 Agent 的能力登记</a></p>`
    });
    return `${header}${cardZoneHtml(m)}${insightZoneHtml(m)}${trendZoneHtml(m)}${reportZoneHtml(m)}${drillDown}`;
  }
  function cardZone(data) {
    const ui = cardUiOf(data);
    return ui === null ? { data: null, error: "响应形状异常（Agent Card 键缺失）" } : { data: ui, error: null };
  }
  function insightZone(data) {
    const ui = insightUiOf(data);
    return ui === null ? { data: null, error: "响应形状异常（insight 三区键缺失）" } : { data: ui, error: null };
  }
  function reportZone(data) {
    const ui = reportUiOf(data);
    return ui === null ? { data: null, error: "响应形状异常（reportSummary 键缺失）" } : { data: ui, error: null };
  }

  // src/portal/ui/agentsPage.ts
  var POLL_INTERVAL_MS7 = 1e4;
  var STATS_LIMIT4 = 100;
  var TASKS_PATH3 = `/api/tasks?limit=${STATS_LIMIT4}`;
  var CAPABILITIES_BASE2 = "/api/capabilities";
  function isRecord7(v) {
    return typeof v === "object" && v !== null;
  }
  function isHttp401(r) {
    return isRecord7(r) && r.ok === false && r.kind === "http" && r.status === 401;
  }
  function mountAgentsPage(ctx) {
    let authFailed = false;
    const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
    function render(rows) {
      ctx.view.innerHTML = agentCatalogHtml({ rows, now: ctx.now() });
    }
    function renderAuthFailed() {
      ctx.view.innerHTML = `<div class="error-state" role="alert"><p class="error-state__message">${AUTH_EXPIRED_TEXT}</p></div>`;
    }
    function renderError(message) {
      ctx.view.innerHTML = `<div class="error-state" role="alert"><p class="error-state__message">目录加载失败：${esc(message)}</p><button type="button" class="btn btn--secondary error-state__retry" data-action="retry">重试</button></div>`;
    }
    async function refresh() {
      if (authFailed) return;
      const [tasksRes, capsRes] = await Promise.all([
        apiGet(TASKS_PATH3, deps),
        apiGet(CAPABILITIES_BASE2, deps)
      ]);
      if (isHttp401(tasksRes) || isHttp401(capsRes)) {
        authFailed = true;
        poller.stop();
        renderAuthFailed();
        return;
      }
      if (!tasksRes.ok && !capsRes.ok) {
        renderError(explainFailure(tasksRes));
        return;
      }
      const taskRows = (tasksRes.ok ? isRecord7(tasksRes.data) && Array.isArray(tasksRes.data.tasks) ? tasksRes.data.tasks : Array.isArray(tasksRes.data) ? tasksRes.data : [] : []).filter((r) => isRecord7(r) && typeof r.agentId === "string");
      const capRows = (capsRes.ok && Array.isArray(capsRes.data) ? capsRes.data : []).filter((r) => isRecord7(r) && typeof r.agentId === "string" && typeof r.status === "string");
      render(agentCatalogRows(taskRows, capRows));
    }
    const poller = createPoller({ intervalMs: POLL_INTERVAL_MS7, fn: refresh, timerHost: ctx.timerHost });
    function onClick(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-action]");
      if (!hit) return;
      if (hit.dataset.action === "retry") void refresh();
    }
    function onVisibility(ev) {
      const t = ev?.target;
      const hidden = typeof t?.hidden === "boolean" ? t.hidden : ctx.doc.hidden;
      poller.onVisibility(!hidden);
    }
    ctx.view.addEventListener("click", onClick);
    ctx.doc.addEventListener("visibilitychange", onVisibility);
    ctx.view.innerHTML = '<div class="loading-state" role="status">加载中……</div>';
    void refresh();
    poller.start();
    return {
      destroy() {
        ctx.view.removeEventListener("click", onClick);
        ctx.doc.removeEventListener("visibilitychange", onVisibility);
        poller.stop();
      }
    };
  }
  function mountAgentDetailPage(ctx, agentId, query) {
    const bucket = query.bucket === "week" ? "week" : "day";
    let authFailed = false;
    const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
    const base = `/api/agents/${encodeURIComponent(agentId)}`;
    const trendPath = bucket === "week" ? `${base}/trend?bucket=week` : `${base}/trend`;
    const model = {
      agentId,
      card: { data: null, error: null },
      insight: { data: null, error: null },
      trend: { data: null, error: null },
      report: { data: null, error: null },
      bucket,
      now: ctx.now()
    };
    function render() {
      ctx.view.innerHTML = agentDetailHtml(model);
    }
    function renderAuthFailed() {
      ctx.view.innerHTML = `<div class="error-state" role="alert"><p class="error-state__message">${AUTH_EXPIRED_TEXT}</p></div>`;
    }
    function failureText2(r) {
      return explainFailure(r);
    }
    async function refresh() {
      if (authFailed) return;
      const [cardRes, insightRes, trendRes, reportRes] = await Promise.all([
        apiGet(`${base}/card`, deps),
        apiGet(`${base}/insight`, deps),
        apiGet(trendPath, deps),
        apiGet(`${base}/report`, deps)
      ]);
      const results = [cardRes, insightRes, trendRes, reportRes];
      if (results.some(isHttp401)) {
        authFailed = true;
        poller.stop();
        renderAuthFailed();
        return;
      }
      if (cardRes.ok) model.card = cardZone(cardRes.data);
      else model.card = { data: null, error: failureText2(cardRes) };
      if (insightRes.ok) model.insight = insightZone(insightRes.data);
      else model.insight = { data: null, error: failureText2(insightRes) };
      if (trendRes.ok && isRecord7(trendRes.data) && Array.isArray(trendRes.data.buckets)) {
        const summary = trendSummaryOf({
          agentId,
          bucket: typeof trendRes.data.bucket === "string" ? trendRes.data.bucket : bucket,
          buckets: trendRes.data.buckets
        });
        const trend = {
          bars: trendBarsOf(trendRes.data.buckets),
          coverageNote: isRecord7(trendRes.data.coverage) && typeof trendRes.data.coverage.note === "string" ? trendRes.data.coverage.note : "",
          summary: {
            bucket: summary.bucket,
            bucketCount: summary.bucketCount,
            hasData: summary.hasData,
            latestKey: summary.latestKey,
            latestRateLabel: summary.latestRateLabel
          }
        };
        model.trend = { data: trend, error: null };
      } else if (!trendRes.ok) {
        model.trend = { data: null, error: failureText2(trendRes) };
      } else {
        model.trend = { data: null, error: "响应形状异常（trend buckets 键缺失）" };
      }
      if (reportRes.ok) model.report = reportZone(reportRes.data);
      else model.report = { data: null, error: failureText2(reportRes) };
      render();
    }
    const poller = createPoller({ intervalMs: POLL_INTERVAL_MS7, fn: refresh, timerHost: ctx.timerHost });
    function onClick(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-action]");
      if (!hit) return;
      const action = hit.dataset.action;
      if (action === "retry") {
        void refresh();
      } else if (action === "bucket-day") {
        location.hash = `#/agents/${encodeURIComponent(agentId)}`;
      } else if (action === "bucket-week") {
        location.hash = `#/agents/${encodeURIComponent(agentId)}?bucket=week`;
      }
    }
    function onVisibility(ev) {
      const t = ev?.target;
      const hidden = typeof t?.hidden === "boolean" ? t.hidden : ctx.doc.hidden;
      poller.onVisibility(!hidden);
    }
    ctx.view.addEventListener("click", onClick);
    ctx.doc.addEventListener("visibilitychange", onVisibility);
    render();
    void refresh();
    poller.start();
    return {
      destroy() {
        ctx.view.removeEventListener("click", onClick);
        ctx.doc.removeEventListener("visibilitychange", onVisibility);
        poller.stop();
      }
    };
  }

  // src/portal/ui/chatTurnRules.ts
  var TERMINAL_STATUSES2 = /* @__PURE__ */ new Set(["succeeded", "failed", "cancelled"]);
  function isInFlight(status) {
    return CANCELLABLE_STATUSES.includes(status);
  }
  var QUEUED_STALE_MS = RUNNING_STALE_MS;
  function isZombieQueued(turn, now) {
    if (turn.taskStatus !== "queued") return false;
    const t = Date.parse(turn.createdAt);
    return !Number.isNaN(t) && now - t > QUEUED_STALE_MS;
  }
  function isDisconnectedTurn(status, slotBusy, lastTraceAt, createdAt, now) {
    if (status !== "running" || slotBusy) return false;
    const t = Date.parse(lastTraceAt ?? createdAt);
    return !Number.isNaN(t) && now - t > RUNNING_STALE_MS;
  }
  function formatElapsed(ms) {
    const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1e3) : 0;
    if (total < 60) return `${total} 秒`;
    if (total < 3600) return `${Math.floor(total / 60)} 分 ${String(total % 60).padStart(2, "0")} 秒`;
    if (total < 86400) return `${Math.floor(total / 3600)} 小时 ${String(Math.floor(total % 3600 / 60)).padStart(2, "0")} 分`;
    return `${Math.floor(total / 86400)} 天 ${String(Math.floor(total % 86400 / 3600)).padStart(2, "0")} 小时`;
  }
  function runningProgressText(turn, lastTraceAt, now) {
    if (turn.taskStatus !== "running") return null;
    const started = Date.parse(turn.startedAt ?? "");
    const start = Number.isNaN(started) ? Date.parse(turn.createdAt) : started;
    if (Number.isNaN(start)) return null;
    const elapsed = `${CHAT_COPY.turnElapsed.replace("{elapsed}", formatElapsed(now - start))}`;
    if (lastTraceAt !== null) return `${elapsed} · ${CHAT_COPY.turnLastEvent.replace("{time}", formatTimestamp(lastTraceAt))}`;
    return `${elapsed} · ${CHAT_COPY.turnLastEventFallback.replace("{time}", formatTimestamp(turn.createdAt))}`;
  }
  function reconnectDelayMs(attempt) {
    return Math.min(15e3, 1e3 * 2 ** Math.min(Math.max(attempt, 0), 4));
  }
  function scheduleButtonVisible(slotBusy, turns) {
    if (!slotBusy) return false;
    const hasQueued = turns.some((t) => t.taskStatus === "queued" || t.queued);
    const hasRunning = turns.some((t) => t.taskStatus === "running");
    return hasQueued && !hasRunning;
  }

  // src/portal/ui/chatReplyText.ts
  function splitReplyBlocks(text) {
    if (text === "") return [];
    const blocks = [];
    let lang = null;
    let buf = [];
    for (const line of text.split("\n")) {
      if (line.startsWith("```")) {
        if (lang === null) {
          lang = line.slice(3).trim();
          buf = [];
        } else {
          blocks.push({ kind: "code", text: buf.join("\n"), lang });
          lang = null;
          buf = [];
        }
        continue;
      }
      buf.push(line);
      if (lang === null) {
        blocks.push({ kind: "text", text: buf.join("\n"), lang: "" });
        buf = [];
      }
    }
    if (lang !== null) blocks.push({ kind: "code", text: buf.join("\n"), lang });
    return blocks;
  }
  var FAILURE_TEXT_BY_CLASS = [
    ["Model", CHAT_COPY.failureModel],
    ["Tool", CHAT_COPY.failureTool],
    ["Policy", CHAT_COPY.failurePolicy],
    ["Runtime", CHAT_COPY.failureRuntime],
    ["Output", CHAT_COPY.failureOutput],
    ["Input", CHAT_COPY.failureInput],
    ["Spec", CHAT_COPY.failureSpec]
  ];
  var CANCEL_TEXT = {
    user: CHAT_COPY.cancelUser,
    approval_denied: CHAT_COPY.cancelApprovalDenied,
    approval_timeout: CHAT_COPY.cancelApprovalTimeout,
    abort: CHAT_COPY.cancelAbort,
    superseded: CHAT_COPY.cancelSuperseded,
    internal_cleanup: CHAT_COPY.cancelInternalCleanup
  };
  function failureText(terminalFailureClass, cancelReason) {
    if (cancelReason !== null) return CANCEL_TEXT[cancelReason] ?? `${CHAT_COPY.cancelledPrefix}（${cancelReason}）`;
    if (terminalFailureClass === null) return "";
    const cls = terminalFailureClass.split("(")[0];
    const hit = FAILURE_TEXT_BY_CLASS.find(([prefix]) => cls === prefix);
    return hit === void 0 ? CHAT_COPY.failureUnknown : hit[1];
  }
  function ownText(table, key) {
    return Object.hasOwn(table, key) ? table[key] : void 0;
  }
  function failureExplanation(terminalFailureClass, cancelReason) {
    if (cancelReason !== null) return failureText(terminalFailureClass, cancelReason);
    if (terminalFailureClass === null) return "";
    const base = ownText(CHAT_COPY.failureCardClass, terminalFailureClass.split("(")[0]);
    if (base === void 0) return CHAT_COPY.failureUnknown;
    const open = terminalFailureClass.indexOf("(");
    const close = terminalFailureClass.lastIndexOf(")");
    if (open < 0 || close <= open + 1) return base;
    const sub = ownText(CHAT_COPY.failureSub, terminalFailureClass.slice(open + 1, close));
    return sub === void 0 || sub === "" ? base : `${base}（${sub}）`;
  }

  // src/portal/ui/sseParser.ts
  var SSE_EVENT_TRACE = "trace";
  var SSE_EVENT_DONE = "done";
  var SSE_EVENT_ERROR = "error";
  function createSseParser() {
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let event = "message";
    let dataLines = [];
    let id = "";
    function dispatch() {
      const frame = { event, data: dataLines.join("\n"), id };
      event = "message";
      dataLines = [];
      id = "";
      return frame.data === "" ? null : frame;
    }
    function line(text) {
      if (text === "") return dispatch();
      if (text.startsWith(":")) return null;
      const colon = text.indexOf(":");
      const field = colon < 0 ? text : text.slice(0, colon);
      let value = colon < 0 ? "" : text.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") event = value;
      else if (field === "data") dataLines.push(value);
      else if (field === "id") id = value;
      return null;
    }
    return {
      push(chunk) {
        buffer += decoder.decode(chunk, { stream: true });
        const out = [];
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const raw = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          const frame = line(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
          if (frame !== null) out.push(frame);
          nl = buffer.indexOf("\n");
        }
        return out;
      },
      flush() {
        buffer += decoder.decode();
        const out = [];
        if (buffer !== "") {
          const last = buffer;
          buffer = "";
          line(last.endsWith("\r") ? last.slice(0, -1) : last);
        }
        const tail = dispatch();
        if (tail !== null) out.push(tail);
        return out;
      }
    };
  }

  // src/portal/childReply.ts
  var CHAT_CHILD_REPLY_MAX_CHARS = 4e3;
  function clipChildReply(text) {
    return text.length > CHAT_CHILD_REPLY_MAX_CHARS ? { reply: text.slice(0, CHAT_CHILD_REPLY_MAX_CHARS), replyTruncated: true } : { reply: text, replyTruncated: false };
  }

  // src/portal/ui/chatTimeline.ts
  function isEnvelope(value) {
    const row = asRecord2(value);
    return row !== null && typeof row.eventId === "string" && typeof row.eventType === "string";
  }
  function callNoOf(env) {
    return typeof env.callNo === "number" ? env.callNo : 0;
  }
  function upsertEntry(entries, key, make, merge) {
    const at = entries.findIndex((e) => e.key === key);
    if (at < 0) return [...entries, make()];
    return [...entries.slice(0, at), { ...entries[at], ...merge }, ...entries.slice(at + 1)];
  }
  function toolEntry(env, key, status, extra) {
    return { key, eventId: env.eventId, timestamp: env.timestamp, kind: "tool", callNo: callNoOf(env), toolId: str(env.toolId), riskLevel: null, status, latencyMs: null, detail: "", argsPreview: null, resultPreview: null, ...extra };
  }
  function failureDetail(env) {
    const retry = env.willRetry === true ? "（将重试）" : "";
    return `${str(env.subClass)}：${str(env.message)}${retry}`;
  }
  function outputText(output) {
    if (typeof output === "string") return output;
    const rec = asRecord2(output);
    if (rec === null) return "";
    return typeof rec.reply === "string" ? rec.reply : JSON.stringify(rec);
  }
  function usageOf(usage) {
    const rec = asRecord2(usage);
    const inputTokens = numOrNull(rec?.inputTokens);
    const outputTokens = numOrNull(rec?.outputTokens);
    return inputTokens === null || outputTokens === null ? null : { inputTokens, outputTokens };
  }
  function pauseText(env) {
    const reason = str(env.reason);
    if (reason === "high_risk_tool") return CHAT_COPY.markerPausedApproval;
    if (reason === "delegation_child_wait" && strOrNull(env.childTaskId) !== null) return CHAT_COPY.markerPausedDelegation;
    return `${CHAT_COPY.pausedPrefix}：${reason}`;
  }
  function decisionText(decision) {
    if (decision === "approved") return CHAT_COPY.markerApproved;
    if (decision === "denied") return CHAT_COPY.markerDenied;
    if (decision === "superseded") return CHAT_COPY.markerSuperseded;
    return `${CHAT_COPY.decisionPrefix}：${decision}`;
  }
  function marker(env, text, approval) {
    return { key: `marker:${env.eventId}`, eventId: env.eventId, timestamp: env.timestamp, kind: "marker", text, childTaskId: strOrNull(env.childTaskId), ...approval === void 0 ? {} : { approval } };
  }
  function reduceTimeline(entries, env) {
    const key = `${env.callKind === "model" ? "model" : "tool"}:${callNoOf(env)}`;
    switch (env.eventType) {
      case "tool_call_requested":
        return upsertEntry(entries, `tool:${callNoOf(env)}`, () => toolEntry(env, `tool:${callNoOf(env)}`, "requested", { argsPreview: strOrNull(env.argsPreview) }), { status: "requested", argsPreview: strOrNull(env.argsPreview) });
      case "tool_call_executed":
        return upsertEntry(entries, `tool:${callNoOf(env)}`, () => toolEntry(env, `tool:${callNoOf(env)}`, "ok", { riskLevel: strOrNull(env.riskLevel), latencyMs: numOrNull(env.latencyMs), resultPreview: strOrNull(env.resultPreview) }), { status: "ok", riskLevel: strOrNull(env.riskLevel), latencyMs: numOrNull(env.latencyMs), resultPreview: strOrNull(env.resultPreview) });
      case "policy_denied":
        return upsertEntry(entries, `tool:${callNoOf(env)}`, () => toolEntry(env, `tool:${callNoOf(env)}`, "denied", { detail: `${str(env.reasonCode)}：${str(env.message)}` }), { status: "denied", detail: `${str(env.reasonCode)}：${str(env.message)}` });
      case "attempt_failed":
        if (env.callKind === "model") {
          return upsertEntry(entries, key, () => ({ key, eventId: env.eventId, timestamp: env.timestamp, kind: "model", callNo: callNoOf(env), modelId: null, latencyMs: null, usage: null, status: "failed", detail: failureDetail(env) }), { status: "failed", detail: failureDetail(env) });
        }
        return upsertEntry(entries, key, () => toolEntry(env, key, "failed", { detail: failureDetail(env) }), { status: "failed", detail: failureDetail(env) });
      case "model_call_completed":
        return upsertEntry(entries, key, () => ({ key, eventId: env.eventId, timestamp: env.timestamp, kind: "model", callNo: callNoOf(env), modelId: strOrNull(env.modelId), latencyMs: numOrNull(env.latencyMs), usage: usageOf(env.usage), status: "ok", detail: "" }), { modelId: strOrNull(env.modelId), latencyMs: numOrNull(env.latencyMs), usage: usageOf(env.usage), status: "ok" });
      case "task_paused":
        return [...entries, marker(env, pauseText(env))];
      case "task_delegated":
        return [...entries, marker(env, CHAT_COPY.markerDelegated)];
      case "task_delegation_completed":
        return [...entries, marker(env, CHAT_COPY.markerDelegationCompleted)];
      case "approval_requested":
        return [...entries, { key: `approval:${env.eventId}`, eventId: env.eventId, timestamp: env.timestamp, kind: "approval", requestId: str(env.requestId), toolId: str(env.toolId), timeoutAt: strOrNull(env.timeoutAt), callRef: strOrNull(env.callRef) }];
      case "approval_decided":
        return [...entries, marker(env, decisionText(str(env.decision)), { requestId: strOrNull(env.requestId), decision: str(env.decision) })];
      case "task_resumed":
        return [...entries, marker(env, CHAT_COPY.markerResumed)];
      case "task_failed":
        return [...entries, marker(env, failureText(`${str(env.failureClass)}(${str(env.subClass)})`, null))];
      case "task_cancelled":
        return [...entries, marker(env, failureText(null, strOrNull(env.cancelReason)))];
      case "task_succeeded":
        return [...entries, { key: `reply:${env.eventId}`, eventId: env.eventId, timestamp: env.timestamp, kind: "reply", text: outputText(env.output) }];
      default:
        return entries;
    }
  }
  function statusOfEvent(eventType) {
    switch (eventType) {
      case "task_started":
        return "running";
      case "task_resumed":
        return "running";
      case "task_paused":
        return "paused";
      case "task_succeeded":
        return "succeeded";
      case "task_failed":
        return "failed";
      case "task_cancelled":
        return "cancelled";
      default:
        return null;
    }
  }
  function frameTarget(rootTaskId, envelope, knownChildIds2) {
    const taskId = envelope.taskId;
    return typeof taskId === "string" && taskId !== rootTaskId && knownChildIds2.has(taskId) ? "child" : "root";
  }
  function mergeChildView(base, live) {
    const withStatus = live.status === null ? base : { ...base, status: live.status };
    const withApproval = live.approval === null ? withStatus : { ...withStatus, approval: live.approval };
    if (live.reply === "") return withApproval;
    return { ...withApproval, ...clipChildReply(live.reply) };
  }
  function replyOf(entries) {
    const hit = [...entries].reverse().find((e) => e.kind === "reply");
    return hit === void 0 ? "" : hit.text;
  }
  function approvalOf(entries, fallback) {
    let approval = fallback;
    for (const e of entries) {
      if (e.kind === "approval") {
        approval = { requestId: e.requestId, toolId: e.toolId, decision: "pending", decidedAt: null, timeoutAt: e.timeoutAt, callRef: e.callRef };
      } else if (e.kind === "marker" && e.approval !== void 0) {
        const meta = e.approval;
        if (meta.requestId !== null && (approval === null || approval.requestId !== meta.requestId)) {
          approval = { requestId: meta.requestId, toolId: approval?.toolId ?? "", decision: meta.decision, decidedAt: e.timestamp, timeoutAt: approval?.timeoutAt ?? null, callRef: approval?.callRef ?? null };
        } else if (approval !== null) {
          approval = { ...approval, decision: meta.decision, decidedAt: e.timestamp };
        }
      }
    }
    if (approval !== null && fallback !== null && approval.requestId === fallback.requestId && approval.decision === "pending" && fallback.decision !== "pending") {
      approval = { ...approval, decision: fallback.decision, decidedAt: fallback.decidedAt };
    }
    return approval;
  }
  function decodeSseData(frame) {
    let parsed;
    try {
      parsed = JSON.parse(frame.data);
    } catch {
      return { kind: "ignored" };
    }
    const row = asRecord2(parsed);
    if (row === null) return { kind: "ignored" };
    if (frame.event === SSE_EVENT_TRACE) {
      return isEnvelope(row) ? { kind: "trace", envelope: row } : { kind: "ignored" };
    }
    if (frame.event === SSE_EVENT_DONE) return { kind: "done", taskStatus: str(row.taskStatus) };
    if (frame.event === SSE_EVENT_ERROR) return { kind: "error", message: str(row.message) || CHAT_COPY.streamErrorFallback };
    return { kind: "ignored" };
  }

  // src/portal/ui/chatView.ts
  function retryButtonHtml(retry) {
    return retry ? '<button type="button" class="btn btn--secondary error-state__retry" data-action="retry">重试</button>' : "";
  }
  function errorHtml(error) {
    return `<div class="error-state" role="alert"><p class="error-state__message">${esc(error.message)}</p>${retryButtonHtml(error.retry)}</div>`;
  }
  function loadingHtml() {
    return '<div class="loading-state" role="status">加载中……</div>';
  }
  function demoBannerHtml(demo) {
    return demo ? `<div class="chat-demo-banner" role="status">${esc(CHAT_COPY.demoBanner)}</div>` : "";
  }
  function conversationRowsHtml(conversations, now) {
    return conversations.map((c) => `<li class="chat-conv"><a class="chat-conv__link" href="#/chat/${encodeURIComponent(c.conversationId)}"><span class="chat-conv__title">${esc(c.title ?? c.conversationId)}</span><span class="chat-conv__meta">${esc(shortId(c.conversationId))} · ${esc(relativeTime(c.lastTurnAt ?? c.createdAt, now))}</span></a></li>`).join("");
  }
  function truncatedHintHtml(total, shown) {
    return total > shown ? `<p class="hint">${esc(CHAT_COPY.listTruncated)}</p>` : "";
  }
  function conversationListHtml(conversations, total, now) {
    const body = conversations.length === 0 ? emptyStateHtml({ title: CHAT_COPY.listEmpty }) : `<ul class="chat-conv-list">${conversationRowsHtml(conversations, now)}</ul>${truncatedHintHtml(total, conversations.length)}`;
    return cardHtml({ title: CHAT_COPY.listTitle, body });
  }
  function agentLabel(a) {
    return a.name === a.agentId ? `${a.agentId}（v${a.version}）` : `${a.name}（${a.agentId} · v${a.version}）`;
  }
  function agentOptionsHtml(agents, selectedAgentId) {
    const placeholder = `<option value="">${esc(CHAT_COPY.agentUnselected)}</option>`;
    const options = agents.map((a) => `<option value="${esc(a.agentId)}"${a.agentId === selectedAgentId ? " selected" : ""}>${esc(agentLabel(a))}</option>`);
    return [placeholder, ...options].join("");
  }
  function agentPickerHtml(bootstrap, selectedAgentId) {
    return `<label class="filter">Agent<select data-field="agent">${agentOptionsHtml(chatCandidates(bootstrap.agents), selectedAgentId)}</select></label>`;
  }
  function statusHtml(bootstrap) {
    const notes = `${bootstrap.busy ? " · 执行槽位占用中" : ""}${bootstrap.hasPendingQueue ? " · 有排队回合" : ""}`;
    return `<p class="chat-status">${esc(CHAT_COPY.agentExplicit)}<span class="mono">${esc(bootstrap.providerName)}</span>${esc(notes)}</p>`;
  }
  function draftHtml(draft) {
    return `<textarea id="chat-draft" class="chat-composer__input" data-field="draft" rows="3" placeholder="${esc(CHAT_COPY.composerPlaceholder)}">${esc(draft)}</textarea>`;
  }
  function sendButtonHtml() {
    return `<button type="submit" class="btn btn--primary" data-action="send">${esc(CHAT_COPY.sendButton)}</button>`;
  }
  function composerHtml(bootstrap, selectedAgentId, draft) {
    return `<form class="chat-composer" data-chat-form="send">
    ${agentPickerHtml(bootstrap, selectedAgentId)}
    <label class="visually-hidden" for="chat-draft">${esc(CHAT_COPY.composerLabel)}</label>
    ${draftHtml(draft)}
    <div class="chat-composer__actions">${sendButtonHtml()}</div>
    ${statusHtml(bootstrap)}
  </form>`;
  }
  function setupGuideHtml(bootstrap) {
    const branch = bootstrap.demo ? CHAT_COPY.setupGuideDemo : CHAT_COPY.setupGuideProduction;
    return cardHtml({ title: "开始对话", body: `<p class="chat-setup">${esc(CHAT_COPY.setupGuide)}</p><p class="chat-setup">${esc(branch)}</p>` });
  }
  function composerAreaHtml(bootstrap, m) {
    return chatCandidates(bootstrap.agents).length > 0 ? composerHtml(bootstrap, m.selectedAgentId, m.draft) : setupGuideHtml(bootstrap);
  }
  function sideHtml(m) {
    return `<aside class="chat-side">${conversationListHtml(m.conversations, m.total, m.now)}</aside>`;
  }
  function mainHtml(m) {
    return `<section class="chat-main">${feedbackHtml(m.feedback)}${m.error === null ? "" : errorHtml({ ...m.error, retry: true })}${m.bootstrap === null ? "" : composerAreaHtml(m.bootstrap, m)}</section>`;
  }
  function chatHeaderHtml() {
    return pageHeaderHtml({ view: "chat", title: "麒麟·对话" });
  }
  function chatPageHtml(m) {
    if (m.loading) return `${chatHeaderHtml()}${loadingHtml()}`;
    return `${chatHeaderHtml()}${m.bootstrap === null ? "" : demoBannerHtml(m.bootstrap.demo)}<div class="chat-layout">${sideHtml(m)}${mainHtml(m)}</div>`;
  }
  function replyBlockHtml(b) {
    return b.kind === "code" ? `<pre class="code-block chat-code"><code>${esc(b.text)}</code></pre>` : `<p class="chat-reply__text">${esc(b.text)}</p>`;
  }
  function replyHtml(text) {
    return splitReplyBlocks(text).map(replyBlockHtml).join("");
  }
  var TOOL_STATUS_TEXT = {
    requested: CHAT_COPY.toolRequested,
    ok: CHAT_COPY.toolOk,
    denied: CHAT_COPY.toolDenied,
    failed: CHAT_COPY.toolFailed
  };
  function previewValueHtml(value) {
    return value === null ? esc(CHAT_COPY.previewUnavailable) : `<code>${esc(value)}</code>`;
  }
  function previewHtml(label, value) {
    return `<div class="tool-card__preview"><dt>${esc(label)}</dt><dd>${previewValueHtml(value)}</dd></div>`;
  }
  function riskHtml(riskLevel) {
    return riskLevel === null ? "" : riskBadgeHtml(riskLevel);
  }
  function toolEntryHtml(e) {
    const latency = ` · ${e.latencyMs === null ? "—" : e.latencyMs} ms`;
    const detail = e.detail === "" ? "" : ` · ${e.detail}`;
    return `<li class="timeline__item"><details class="tool-card"><summary>工具 <span class="mono">${esc(e.toolId)}</span>${riskHtml(e.riskLevel)} ${esc(TOOL_STATUS_TEXT[e.status])}${esc(latency)}${esc(detail)}</summary><dl class="tool-card__body">${previewHtml("参数预览", e.argsPreview)}${previewHtml("结果预览", e.resultPreview)}</dl></details></li>`;
  }
  function modelFailureHtml(e) {
    return e.status === "failed" ? ` · <span class="text-danger">${esc(CHAT_COPY.toolFailed)}：${esc(e.detail)}</span>` : "";
  }
  function modelEntryHtml(e) {
    const usage = e.usage === null ? "—" : `${e.usage.inputTokens} / ${e.usage.outputTokens}`;
    const latency = e.latencyMs === null ? "—" : formatThousands(e.latencyMs);
    return `<li class="timeline__item model-entry"><span class="timeline__dot" aria-hidden="true"></span><span class="timeline__label">${esc(CHAT_COPY.modelEntry)} · <span class="mono">${esc(e.modelId ?? "—")}</span> · ${esc(latency)} ms · ${esc(CHAT_COPY.tokenUsage)} ${esc(usage)}${modelFailureHtml(e)}</span></li>`;
  }
  function childLinkHtml(childTaskId) {
    return childTaskId === null ? "" : ` <a class="mono" href="#/tasks/${encodeURIComponent(childTaskId)}">${esc(shortId(childTaskId))}</a> <a href="#/tasks/${encodeURIComponent(childTaskId)}">${esc(CHAT_COPY.childTaskLink)}</a> <a href="#/approvals">${esc(CHAT_COPY.approvalsLink)}</a>`;
  }
  function markerHtml(e) {
    return `<li class="timeline__item timeline__item--marker"><span class="timeline__dot" aria-hidden="true"></span><span class="timeline__label">${esc(e.text)}${childLinkHtml(e.childTaskId)}</span><span class="timeline__time">${esc(formatTimestamp(e.timestamp))}</span></li>`;
  }
  function toolCardHtml(e) {
    if (e.kind === "approval") return "";
    if (e.kind === "reply") return "";
    if (e.kind === "marker") return markerHtml(e);
    if (e.kind === "model") return modelEntryHtml(e);
    return toolEntryHtml(e);
  }
  function timelineItemsHtml(entries) {
    return entries.map(toolCardHtml).join("");
  }
  function timelineHtml3(entries) {
    const items = timelineItemsHtml(entries);
    if (items === "") return "";
    return `<div class="chat-turn__timeline"><h4 class="chat-turn__subtitle">${esc(CHAT_COPY.timelineTitle)}</h4><ol class="timeline">${timelineItemsHtml(entries)}</ol></div>`;
  }
  function approvalHeadHtml(approval) {
    return `<div class="chat-approval__head"><span class="chat-approval__title">审批请求</span><span class="mono">${esc(approval.requestId)}</span><span class="mono">${esc(approval.toolId)}</span></div>`;
  }
  function approvalActionsHtml(approval, resumable) {
    if (approval.decision === "pending") {
      return resumable ? `<div class="chat-approval__actions"><button type="button" class="btn btn--primary" data-action="approve" data-request-id="${esc(approval.requestId)}">批准</button><button type="button" class="btn btn--danger" data-action="deny" data-request-id="${esc(approval.requestId)}">驳回</button></div>` : "";
    }
    if (approval.decision === "approved") {
      return resumable ? `<div class="chat-approval__actions"><button type="button" class="btn btn--primary" data-action="resume" data-request-id="${esc(approval.requestId)}">续跑</button></div>` : "";
    }
    return "";
  }
  function approvalText(approval, turnStatus, resuming, queued = false) {
    if (approval.decision === "pending") return CHAT_COPY.approvalPending;
    if (approval.decision !== "approved") return CHAT_COPY.approvalDenied;
    if (TERMINAL_STATUSES2.has(turnStatus)) return CHAT_COPY.approvalApprovedDone;
    const inQueue = turnStatus === "queued" || resuming === "queued" || queued && turnStatus === "paused";
    if (turnStatus === "paused" && resuming === null && !inQueue) return CHAT_COPY.approvalApproved;
    return inQueue ? CHAT_COPY.approvalApprovedQueued : CHAT_COPY.approvalApprovedResuming;
  }
  function approvalCardHtml(approval, turnStatus, resuming = null, queued = false, orchestration = { childrenWaiting: false, afterChildren: false }) {
    if (approval.decision === "superseded") return "";
    const inQueue = queued && turnStatus === "paused";
    const resumable = turnStatus === "paused" && resuming === null && !inQueue;
    if (orchestration.childrenWaiting && !TERMINAL_STATUSES2.has(turnStatus)) {
      return `<div class="chat-approval chat-approval--${esc(approval.decision)}">${approvalHeadHtml(approval)}<p class="chat-approval__text">${esc(CHAT_COPY.rootWaitingChildren)}</p></div>`;
    }
    const text = orchestration.afterChildren && approval.decision === "approved" && resumable ? CHAT_COPY.rootAfterChildren : approvalText(approval, turnStatus, resuming, queued);
    return `<div class="chat-approval chat-approval--${esc(approval.decision)}">${approvalHeadHtml(approval)}<p class="chat-approval__text">${esc(text)}</p>${approvalActionsHtml(approval, resumable)}</div>`;
  }
  function logLineHtml(logFile) {
    return logFile === null ? "" : `<li>${esc(CHAT_COPY.logLabel)}：<span class="mono">${esc(logFile)}</span></li>`;
  }
  function linksHtml(turn, logFile) {
    const taskRef = `task:${turn.taskId}`;
    return `<div class="chat-turn__links"><h4 class="chat-turn__subtitle">${esc(CHAT_COPY.linksTitle)}</h4><ul class="chat-links"><li><a href="#/tasks/${encodeURIComponent(turn.taskId)}">${esc(CHAT_COPY.taskLink)} <span class="mono">${esc(shortId(turn.taskId))}</span></a></li><li><a href="#/observe/evidence?ref=${encodeURIComponent(taskRef)}">${esc(CHAT_COPY.evidenceLink)}</a></li>${logLineHtml(logFile)}</ul></div>`;
  }
  function agentSignatureHtml(agentId, name) {
    const label = name === "" ? agentId : name;
    return `<span class="chat-agent"><span class="chat-avatar" aria-hidden="true">${esc(avatarTextOf(agentId))}</span><span class="chat-agent-name">${esc(label)}</span></span>`;
  }
  function turnHeadHtml(turn) {
    const statusText = CHAT_COPY.turnStatusText[turn.taskStatus] ?? turn.taskStatus;
    return `<div class="chat-turn__head">${agentSignatureHtml(turn.agentId, turn.agentName)}<div class="chat-turn__meta"><span class="mono">#${esc(turn.turnNo)}</span>${statusBadgeHtml(turn.taskStatus)}<span class="timeline__time">${esc(formatTimestamp(turn.createdAt))}</span></div><span class="chat-turn__status">${esc(statusText)}</span></div>`;
  }
  function disconnectedBannerHtml(turn) {
    return `<p class="chat-banner chat-banner--danger" role="alert">${esc(CHAT_COPY.disconnectedBanner)}（<a href="#/tasks/${encodeURIComponent(turn.taskId)}">${esc(CHAT_COPY.taskLink)}</a>）</p>`;
  }
  function zombieBannerHtml(turn) {
    return `<p class="chat-banner chat-banner--warning" role="alert">${esc(CHAT_COPY.zombieQueued)} <button type="button" class="btn btn--secondary btn--sm" data-action="cancel-turn" data-task-id="${esc(turn.taskId)}" data-task-status="${esc(turn.taskStatus)}">取消</button></p>`;
  }
  function streamErrorBannerHtml(message) {
    return `<p class="chat-banner chat-banner--warning" role="alert">推流中断：${esc(message)}</p>`;
  }
  function fallbackHintHtml() {
    return `<p class="hint">${esc(CHAT_COPY.fallbackPolling)}</p>`;
  }
  function runningHintHtml() {
    return `<p class="hint chat-turn__running">${esc(CHAT_COPY.composerRunning)}</p>`;
  }
  function bannersHtml(v) {
    const { turn } = v;
    return `${v.disconnected ? disconnectedBannerHtml(turn) : ""}${v.zombie ? zombieBannerHtml(turn) : ""}${v.streamError === null ? "" : streamErrorBannerHtml(v.streamError)}${v.fallbackPolling ? fallbackHintHtml() : ""}${isInFlight(turn.taskStatus) ? runningHintHtml() : ""}${v.runningProgress == null ? "" : `<p class="hint chat-turn__progress" data-progress-turn="${esc(turn.turnId)}">${esc(v.runningProgress)}</p>`}`;
  }
  function decisionButtonsHtml(requestId, turnId, taskId) {
    return `<div class="chat-approval__actions"><button type="button" class="btn btn--primary" data-action="approve" data-request-id="${esc(requestId)}" data-turn-id="${esc(turnId)}" data-child-task-id="${esc(taskId)}">批准</button><button type="button" class="btn btn--danger" data-action="deny" data-request-id="${esc(requestId)}" data-turn-id="${esc(turnId)}" data-child-task-id="${esc(taskId)}">驳回</button></div>`;
  }
  function resumeChildButtonHtml(turnId, taskId) {
    return `<div class="chat-approval__actions"><button type="button" class="btn btn--primary" data-action="resume-child" data-turn-id="${esc(turnId)}" data-task-id="${esc(taskId)}" data-child-task-id="${esc(taskId)}">${esc(CHAT_COPY.childResumeButton)}</button></div>`;
  }
  function childApprovalHtml(child, turnId, resuming = null) {
    const approval = child.approval;
    if (approval === null || approval.decision === "superseded") return "";
    const paused = child.status === "paused";
    let text;
    if (approval.decision === "pending") text = CHAT_COPY.childApprovalPending;
    else if (approval.decision === "approved") {
      if (!paused) text = CHAT_COPY.approvalApprovedDone;
      else if (resuming !== null && resuming !== void 0) text = resuming === "queued" ? CHAT_COPY.childQueued : CHAT_COPY.childResuming;
      else if (child.resuming) text = CHAT_COPY.childResuming;
      else if (child.queued) text = CHAT_COPY.childQueued;
      else text = CHAT_COPY.childApprovalApproved;
    } else text = CHAT_COPY.approvalDenied;
    return `<div class="chat-approval chat-approval--${esc(approval.decision)}">${approvalHeadHtml(approval)}<p class="chat-approval__text">${esc(text)}</p>${approval.decision === "pending" && paused ? decisionButtonsHtml(approval.requestId, turnId, child.taskId) : approval.decision === "approved" && paused && resuming === null && !child.resuming && !child.queued ? resumeChildButtonHtml(turnId, child.taskId) : ""}</div>`;
  }
  function childTruncatedHintHtml(child) {
    return child.replyTruncated ? `<p class="hint">${esc(CHAT_COPY.childReplyTruncated)}</p>` : "";
  }
  function childReplyHtml(child, entries) {
    const reply = child.reply ?? replyOf(entries);
    if (reply === "") return "";
    return `<div class="chat-reply chat-reply--child"><h4 class="chat-turn__subtitle">${esc(CHAT_COPY.childReplyTitle)}</h4>${replyHtml(reply)}${childTruncatedHintHtml(child)}</div>`;
  }
  function childFailureHtml(child) {
    const failure = failureExplanation(child.terminalFailureClass, child.cancelReason);
    return failure === "" ? "" : `<p class="chat-turn__failure">${esc(failure)}</p>`;
  }
  function childItemsHtml(entries) {
    return timelineItemsHtml(entries);
  }
  function childTimelineHtml(entries) {
    return timelineItemsHtml(entries) === "" ? "" : `<div class="chat-child__timeline"><ol class="timeline">${childItemsHtml(entries)}</ol></div>`;
  }
  function childLinksHtml(child) {
    const taskHref = `#/tasks/${encodeURIComponent(child.taskId)}`;
    return `<ul class="chat-links chat-child__links"><li><a href="${esc(taskHref)}">${esc(CHAT_COPY.childTaskLink)} <span class="mono">${esc(shortId(child.taskId))}</span></a></li><li><a href="#/approvals">${esc(CHAT_COPY.approvalsLink)}</a></li></ul>`;
  }
  function childCardHtml(cv, turnId) {
    const { child } = cv;
    return `<section class="chat-child" data-child-task-id="${esc(child.taskId)}"><div class="chat-child__head">${agentSignatureHtml(child.agentId, child.agentName)}${child.status === "" ? "" : statusBadgeHtml(child.status)}</div>${childTimelineHtml(cv.entries)}${childReplyHtml(child, cv.entries)}${childFailureHtml(child)}${childApprovalHtml(child, turnId, cv.resuming)}${childLinksHtml(child)}</section>`;
  }
  function childCardsHtml(children, turnId) {
    return children.map((cv) => childCardHtml(cv, turnId)).join("");
  }
  function childrenHtml(children, turnId) {
    if (children.length === 0) return "";
    return `<div class="chat-children"><h4 class="chat-turn__subtitle">${esc(CHAT_COPY.childrenTitle)}</h4>${childCardsHtml(children, turnId)}</div>`;
  }
  function orchestrationOf(v) {
    const statuses = new Map((v.turn.delegation?.children ?? []).map((c) => [c.taskId, c.status]));
    for (const cv of v.children ?? []) statuses.set(cv.child.taskId, cv.child.status);
    if (statuses.size === 0) return { childrenWaiting: false, afterChildren: false };
    const waiting = [...statuses.values()].some((status) => !TERMINAL_STATUSES2.has(status));
    return { childrenWaiting: waiting, afterChildren: !waiting };
  }
  function finalReplyHtml(entries) {
    const reply = replyOf(entries);
    return reply === "" ? "" : `<div class="chat-reply chat-reply--final"><h4 class="chat-turn__subtitle">回复</h4>${replyHtml(reply)}</div>`;
  }
  function failureHtml(turn) {
    const failure = failureExplanation(turn.terminalFailureClass, turn.cancelReason);
    return failure === "" ? "" : `<p class="chat-turn__failure">${esc(failure)}</p>`;
  }
  function turnCardHtml(v, _opts) {
    const { turn } = v;
    const approval = v.approval ?? turn.approval;
    const resuming = v.resuming ?? (turn.resuming ? "pid" : null);
    return `<article class="chat-turn" data-turn-id="${esc(turn.turnId)}">${feedbackHtml(v.feedback)}${turnHeadHtml(turn)}${bannersHtml(v)}${approval === null ? "" : approvalCardHtml(approval, turn.taskStatus, resuming, turn.queued, orchestrationOf(v))}${timelineHtml3(v.entries)}${childrenHtml(v.children ?? [], turn.turnId)}${finalReplyHtml(v.entries)}${failureHtml(turn)}${linksHtml(turn, v.logFile)}</article>`;
  }
  function userMessageHtml(v) {
    return `<div class="chat-message chat-message--user"><p class="chat-message__text">${esc(v.turn.userMessage)}</p></div>`;
  }
  function messageStreamHtml(turns) {
    if (turns.length === 0) return emptyStateHtml({ title: CHAT_COPY.listEmpty });
    return turns.map((v) => `${userMessageHtml(v)}${turnCardHtml(v, { slotBusy: false })}`).join("");
  }
  function gateHtml(hasInFlight) {
    return hasInFlight ? `<p class="chat-gate" role="status">${esc(CHAT_COPY.historyExcluded)}</p>` : "";
  }
  function composerActionsHtml() {
    return `<div class="chat-composer__actions">${sendButtonHtml()}</div>`;
  }
  function conversationComposerHtml(draft, hasInFlight) {
    return `${gateHtml(hasInFlight)}<form class="chat-composer" data-chat-form="send"><label class="visually-hidden" for="chat-draft">${esc(CHAT_COPY.composerLabel)}</label>${draftHtml(draft)}${composerActionsHtml()}</form>`;
  }
  function headerActionsHtml() {
    return `<a class="btn btn--ghost btn--sm" href="#/chat">${esc(CHAT_COPY.newConversation)}</a><button type="button" class="btn btn--secondary btn--sm" data-action="refresh">${esc(CHAT_COPY.refresh)}</button>`;
  }
  function scheduleHtml(show) {
    return show ? `<div class="chat-actions"><button type="button" class="btn btn--secondary" data-action="schedule">${esc(CHAT_COPY.scheduleButton)}</button></div>` : "";
  }
  function conversationHeaderHtml(conversation) {
    const title = conversation === null ? "对话会话" : `${conversation.title ?? "对话会话"}（${shortId(conversation.conversationId)}）`;
    return pageHeaderHtml({ view: "chat-conversation", title, actionsHtml: headerActionsHtml() });
  }
  function delegateTargetHtml(target) {
    return `<span class="mono">${esc(target)}</span>`;
  }
  function delegateTargetsHtml(targets) {
    return targets.map(delegateTargetHtml).join("、");
  }
  function participantTargetsHtml(p, agents) {
    for (const a of agents) {
      if (a.agentId === p.agentId) return delegateTargetsSpanHtml(a.delegateTargets);
    }
    return "";
  }
  function delegateTargetsSpanHtml(targets) {
    return targets.length === 0 ? "" : `<span class="chat-participants__targets">${esc(CHAT_COPY.delegateTargetsLabel)}：${delegateTargetsHtml(targets)}</span>`;
  }
  function participantItemHtml(p, agents) {
    return `<li class="chat-participants__item">${agentSignatureHtml(p.agentId, p.name)}<span class="chat-participants__role">${esc(CHAT_COPY.participantRole[p.role])}</span>${participantTargetsHtml(p, agents)}</li>`;
  }
  function participantItemsHtml(participants, agents) {
    return participants.map((p) => participantItemHtml(p, agents)).join("");
  }
  function delegateTargetsHintHtml(show) {
    return show ? `<p class="hint chat-participants__hint">${esc(CHAT_COPY.delegateTargetsHint)}</p>` : "";
  }
  function addParticipantAreaHtml(m) {
    if (m.bootstrap === null) return "";
    if (m.addableAgents.length === 0) return `<p class="hint">${esc(CHAT_COPY.participantsNoCandidates)}</p>`;
    return `<form class="chat-participants__form" data-chat-form="add-participant"><label class="visually-hidden" for="chat-participant">${esc(CHAT_COPY.addParticipant)}</label><select id="chat-participant" data-field="participant"><option value="">${esc(CHAT_COPY.participantUnselected)}</option>${agentOptionsHtml(m.addableAgents, "")}</select><button type="submit" class="btn btn--secondary btn--sm" data-action="add-participant">${esc(CHAT_COPY.addParticipant)}</button></form>`;
  }
  function participantsHtml(m) {
    const agents = m.bootstrap?.agents ?? [];
    const hasTargets = m.participants.some((p) => participantTargetsHtml(p, agents) !== "");
    return `<section class="chat-participants" aria-label="${esc(CHAT_COPY.participantsTitle)}"><h3 class="chat-participants__title">${esc(CHAT_COPY.participantsTitle)}</h3><ul class="chat-participants__list">${participantItemsHtml(m.participants, agents)}</ul>${addParticipantAreaHtml(m)}<p class="hint chat-participants__hint">${esc(CHAT_COPY.mentionHint)}</p>${delegateTargetsHintHtml(hasTargets)}</section>`;
  }
  var DISCUSSION_STATUS_TEXT = {
    running: CHAT_COPY.discussionStatusRunning,
    paused: CHAT_COPY.discussionStatusPaused,
    ended: CHAT_COPY.discussionStatusEnded
  };
  var DISCUSSION_ROLE_TEXT = {
    opening: CHAT_COPY.discussionRoleOpening,
    reply: CHAT_COPY.discussionRoleReply,
    summary: CHAT_COPY.discussionRoleSummary
  };
  var DISCUSSION_END_TEXT = /* @__PURE__ */ new Map([
    ["rounds_exhausted", CHAT_COPY.discussionEndRoundsExhausted],
    ["user_stopped", CHAT_COPY.discussionEndUserStopped],
    ["wall_clock_exceeded", CHAT_COPY.discussionEndWallClockExceeded],
    ["budget_exhausted", CHAT_COPY.discussionEndBudgetExhausted],
    ["no_progress", CHAT_COPY.discussionEndNoProgress]
  ]);
  function discussionStatusText(status) {
    return DISCUSSION_STATUS_TEXT[status];
  }
  function discussionRoleText(role) {
    return DISCUSSION_ROLE_TEXT[role];
  }
  function discussionEndText(reason) {
    if (reason === null) return "";
    return DISCUSSION_END_TEXT.get(reason) ?? reason;
  }
  function discussionCurrentSpeech(d) {
    return d.speeches.find((s) => s.taskId === d.currentTurnId) ?? null;
  }
  function discussionRoundHtml(d, nameOf) {
    if (d.status === "ended") return esc(discussionEndText(d.endReason));
    const round = `第 ${Math.min(Math.max(d.roundNo, 1), d.maxRounds)} / ${d.maxRounds} 轮`;
    if (d.status !== "running") return round;
    const next = discussionCurrentSpeech(d)?.speakerAgentId ?? d.currentTurnId;
    return `${round} · ${CHAT_COPY.discussionNextLabel}：${esc(nameOf(next))}`;
  }
  function discussionSummaryHtml(d) {
    const summary = d.speeches.find((s) => s.role === "summary") ?? null;
    const body = summary !== null && summary.reply !== null ? replyHtml(summary.reply) : esc(d.status === "ended" ? CHAT_COPY.discussionSummaryNone : CHAT_COPY.discussionSummaryPending);
    return `<div class="chat-discussion__summary chat-reply chat-reply--final"><h4 class="chat-turn__subtitle">${esc(CHAT_COPY.discussionSummaryTitle)}</h4>${body}</div>`;
  }
  function discussionInterjectionItemsHtml(texts) {
    return texts.map((t) => `<li>${esc(CHAT_COPY.discussionInterjection)}：${esc(t)}</li>`).join("");
  }
  function discussionInterjectionsHtml(s) {
    if (s.interjections.length === 0) return "";
    return `<ul class="chat-discussion__interjections">${discussionInterjectionItemsHtml(s.interjections)}</ul>`;
  }
  function discussionSpeechesHtml(v) {
    return v.discussion.speeches.map((s) => discussionSpeechHtml(v, s)).join("");
  }
  function discussionRoundOptionsHtml(selected) {
    return [1, 2, 3, 4, 5].map((k) => `<option value="${esc(k)}"${k === selected ? " selected" : ""}>${esc(k)}</option>`).join("");
  }
  function discussionSpeechHtml(v, s) {
    const turn = v.turnOf(s.taskId);
    const status = turn?.turn.taskStatus ?? s.taskStatus;
    const process = turn !== null && turn.entries.length > 0 ? `<details class="chat-discussion__process"><summary>${esc(CHAT_COPY.discussionProcess)}</summary><ol class="timeline">${timelineItemsHtml(turn.entries)}</ol></details>` : "";
    const failure = turn === null ? "" : failureHtml(turn.turn);
    const reply = s.reply === null ? "" : replyHtml(s.reply);
    return `<article class="chat-discussion__speech" data-speech-task-id="${esc(s.taskId)}"><div class="chat-discussion__speech-head">${agentSignatureHtml(s.speakerAgentId, v.nameOf(s.speakerAgentId))}<span class="chat-discussion__role">${esc(discussionRoleText(s.role))}</span>${statusBadgeHtml(status)}</div>${discussionInterjectionsHtml(s)}${reply}${failure}${process}<a class="chat-discussion__task-link" href="#/tasks/${encodeURIComponent(s.taskId)}">${esc(CHAT_COPY.discussionTaskLink)} <span class="mono">${esc(shortId(s.taskId))}</span></a></article>`;
  }
  function discussionWaitingHtml(d) {
    if (d.status !== "running") return "";
    const current = discussionCurrentSpeech(d);
    if (current === null || !TERMINAL_STATUSES2.has(current.taskStatus)) return "";
    return `<p class="chat-discussion__waiting" role="status">${esc(CHAT_COPY.discussionWaitingNext)}</p>`;
  }
  function discussionPendingHtml(d) {
    if (d.pendingInterjectionTexts.length === 0) return "";
    return `<div class="chat-discussion__pending"><span>${esc(CHAT_COPY.discussionPendingInterjections)}</span><ul>${discussionInterjectionItemsHtml(d.pendingInterjectionTexts)}</ul></div>`;
  }
  function discussionControlsHtml(d) {
    if (d.status === "ended") return "";
    const id = ` data-discussion-id="${esc(d.discussionId)}"`;
    const button = (action, label, disabled) => `<button type="button" class="btn btn--secondary btn--sm" data-action="discussion-${action}"${id}${disabled ? " disabled" : ""}>${esc(label)}</button>`;
    const pause = button("pause", CHAT_COPY.discussionPauseButton, d.status !== "running" || d.pauseRequested);
    const resume = button("resume", CHAT_COPY.discussionResumeButton, d.status === "running" && !d.pauseRequested);
    const stop = button("stop", CHAT_COPY.discussionStopButton, false);
    return `<div class="chat-discussion__controls">${pause}${resume}${stop}</div>`;
  }
  function discussionInterjectHtml(d, text) {
    if (d.status === "ended") return "";
    return `<form class="chat-discussion__interject" data-chat-form="discussion-interject" data-discussion-id="${esc(d.discussionId)}"><textarea rows="2" aria-label="${esc(CHAT_COPY.discussionInterjectPlaceholder)}" placeholder="${esc(CHAT_COPY.discussionInterjectPlaceholder)}" data-field="discussion-text">${esc(text)}</textarea><button type="submit" class="btn btn--secondary btn--sm">${esc(CHAT_COPY.discussionInterjectButton)}</button></form>`;
  }
  function discussionCardHtml(v, text) {
    const { discussion: d } = v;
    const note = d.status === "running" && d.pauseRequested ? `<p class="hint chat-discussion__note">${esc(CHAT_COPY.discussionPausePending)}</p>` : d.status === "paused" ? `<p class="hint chat-discussion__note">${esc(CHAT_COPY.discussionPauseNote)}</p>` : "";
    return `<section class="chat-discussion" data-discussion-id="${esc(d.discussionId)}" aria-label="${esc(CHAT_COPY.discussionTitle)}"><div class="chat-discussion__head"><h3 class="chat-discussion__title">${esc(CHAT_COPY.discussionTitle)}：${esc(d.topic)}</h3><span class="chat-discussion__status">${esc(discussionStatusText(d.status))}</span><span class="chat-discussion__round">${discussionRoundHtml(d, v.nameOf)}</span></div>${note}${discussionSummaryHtml(d)}${discussionSpeechesHtml(v)}${discussionWaitingHtml(d)}${discussionPendingHtml(d)}${discussionControlsHtml(d)}${discussionInterjectHtml(d, text)}</section>`;
  }
  function discussionFormHtml(f, members) {
    const checkboxes = members.map((p) => {
      const checked = f.participants.includes(p.agentId);
      return `<label class="chat-discussion-form__participant"><input type="checkbox" data-field="discussion-participant" value="${esc(p.agentId)}"${checked ? " checked" : ""}>${agentSignatureHtml(p.agentId, p.name)}</label>`;
    }).join("");
    const count = f.participants.length;
    const countHint = count >= 2 && count <= 4 ? `<span class="chat-discussion-form__max">${esc(CHAT_COPY.discussionMaxTurnsLabel)}：${esc(count * f.maxRounds + 2)}</span>` : `<span class="chat-discussion-form__max hint">${esc(CHAT_COPY.discussionNeedParticipants)}</span>`;
    return `<form class="chat-discussion-form" data-chat-form="start-discussion"><p class="hint">${esc(CHAT_COPY.discussionAdmission)}</p><label class="chat-discussion-form__label">${esc(CHAT_COPY.discussionTopicLabel)}<textarea rows="2" data-field="discussion-topic" placeholder="${esc(CHAT_COPY.discussionTopicPlaceholder)}">${esc(f.topic)}</textarea></label><span class="chat-discussion-form__label">${esc(CHAT_COPY.discussionParticipantsLabel)}</span><div class="chat-discussion-form__participants">${checkboxes}</div><label class="chat-discussion-form__label">${esc(CHAT_COPY.discussionRoundsLabel)}<select data-field="discussion-rounds">${discussionRoundOptionsHtml(f.maxRounds)}</select></label>${countHint}<button type="submit" class="btn btn--primary btn--sm">${esc(CHAT_COPY.discussionStartButton)}</button></form>`;
  }
  function discussionSectionHtml(m) {
    const cards = (m.discussions ?? []).map((v) => discussionCardHtml(v, m.discussionText ?? "")).join("");
    if (m.discussionForm === void 0 || m.discussionForm === null) return cards;
    return `${cards}${discussionFormHtml(m.discussionForm, m.participants.filter((p) => p.role !== "primary"))}`;
  }
  function chatConversationPageHtml(m) {
    if (m.conversation === null) {
      return `${conversationHeaderHtml(null)}${m.error === null ? loadingHtml() : errorHtml(m.error)}`;
    }
    const hasInFlight = m.turns.some((v) => isInFlight(v.turn.taskStatus));
    return `${conversationHeaderHtml(m.conversation)}${demoBannerHtml(m.bootstrap !== null && m.bootstrap.demo)}${participantsHtml(m)}${feedbackHtml(m.feedback)}${m.error === null ? "" : errorHtml({ ...m.error, retry: true })}${scheduleHtml(m.showSchedule)}${discussionSectionHtml(m)}<div class="chat-stream">${messageStreamHtml(m.turns)}</div>${conversationComposerHtml(m.draft, hasInFlight)}`;
  }

  // src/portal/ui/chatPage.ts
  var POLL_INTERVAL_MS8 = 1e4;
  function isUnauthorized(...results) {
    return results.some((r) => !r.ok && r.kind === "http" && r.status === 401);
  }
  function mountChatPage(ctx) {
    let bootstrap = null;
    let conversations = [];
    let total = 0;
    let selectedAgentId = "";
    let draft = "";
    let feedback = null;
    let error = null;
    let authFailed = false;
    let loading = true;
    let destroyed = false;
    const gate = createWriteGate();
    const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
    function render() {
      if (authFailed) {
        ctx.view.innerHTML = `<header class="page-header"><div class="beast-row"><span class="beast-row__icon" aria-hidden="true">麒</span><span class="beast-row__name">麒麟·对话</span><span class="beast-row__tagline">门户交互层：选 Agent、发消息、审批与续跑</span></div><h2 class="page-header__title">麒麟·对话</h2></header>
      <div class="error-state" role="alert"><p class="error-state__message">${esc(AUTH_EXPIRED_TEXT)}</p></div>`;
        return;
      }
      ctx.view.innerHTML = chatPageHtml({ loading, bootstrap, conversations, total, selectedAgentId, draft, feedback, error, now: ctx.now() });
    }
    async function refresh() {
      if (authFailed) return;
      const [bootRes, listRes] = await Promise.all([
        apiGet("/api/chat/bootstrap", deps),
        apiGet("/api/chat/conversations", deps)
      ]);
      if (destroyed) return;
      if (isUnauthorized(bootRes, listRes)) {
        authFailed = true;
        poller.stop();
        render();
        return;
      }
      loading = false;
      if (bootRes.ok) {
        bootstrap = parseBootstrap(bootRes.data);
        const defaultId = bootstrap.defaultAgentId;
        if (selectedAgentId === "" && defaultId !== null && bootstrap.agents.some((a) => a.agentId === defaultId)) {
          selectedAgentId = defaultId;
        }
      }
      if (listRes.ok) {
        const list = parseConversationList(listRes.data);
        conversations = list.conversations;
        total = list.total;
      }
      if (!bootRes.ok && !listRes.ok) {
        error = { message: `对话入口加载失败：${explainFailure(bootRes)}`, retry: true };
      } else {
        error = null;
      }
      render();
    }
    const poller = createPoller({ intervalMs: POLL_INTERVAL_MS8, fn: refresh, timerHost: ctx.timerHost });
    async function send() {
      const text = draft.trim();
      if (text.length === 0 || bootstrap === null) return;
      if (!gate.acquire()) return;
      try {
        const agentId = selectedAgentId.length > 0 ? selectedAgentId : bootstrap.defaultAgentId ?? "";
        const res = await apiPost("/api/chat/messages", { text, ...agentId.length > 0 ? { agentId } : {} }, deps);
        if (destroyed) return;
        if (res.ok) {
          const conversationId = res.data?.conversationId;
          if (typeof conversationId !== "string" || conversationId.length === 0) {
            feedback = { kind: "error", text: CHAT_COPY.sendNoConversationId };
          } else {
            draft = "";
            feedback = null;
            location.hash = `#/chat/${encodeURIComponent(conversationId)}`;
            return;
          }
        } else {
          feedback = { kind: "error", text: `${CHAT_COPY.sendFailed}：${explainFailure(res)}` };
        }
        render();
        await refresh();
      } finally {
        gate.release();
      }
    }
    function onClick(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-action]");
      if (!hit) return;
      const action = hit.dataset.action;
      if (action === "retry") void refresh();
    }
    function onChange(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-field]");
      if (!hit || ds(hit.dataset, "field") !== "agent") return;
      selectedAgentId = target?.value ?? "";
      render();
    }
    function onInput(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-field]");
      if (!hit || ds(hit.dataset, "field") !== "draft") return;
      draft = target?.value ?? "";
    }
    function onSubmit(ev) {
      ev.preventDefault();
      void send();
    }
    function onVisibility(ev) {
      const t = ev?.target;
      const hidden = typeof t?.hidden === "boolean" ? t.hidden : ctx.doc.hidden;
      poller.onVisibility(!hidden);
    }
    ctx.view.addEventListener("click", onClick);
    ctx.view.addEventListener("change", onChange);
    ctx.view.addEventListener("input", onInput);
    ctx.view.addEventListener("submit", onSubmit);
    ctx.doc.addEventListener("visibilitychange", onVisibility);
    render();
    void refresh();
    poller.start();
    return {
      destroy() {
        destroyed = true;
        ctx.view.removeEventListener("click", onClick);
        ctx.view.removeEventListener("change", onChange);
        ctx.view.removeEventListener("input", onInput);
        ctx.view.removeEventListener("submit", onSubmit);
        ctx.doc.removeEventListener("visibilitychange", onVisibility);
        poller.stop();
      }
    };
  }

  // src/portal/ui/chatTurnState.ts
  function newState(turn) {
    return { turn, entries: [], seen: /* @__PURE__ */ new Set(), approval: turn.approval, streamError: null, fallback: false, feedback: null, resumeReceiptTarget: null, lastTraceAt: null, logFile: null, eventsLoaded: false, mode: "idle", reconnectAttempt: 0, timer: null, abort: null, doneTerminal: false, resuming: null, children: /* @__PURE__ */ new Map() };
  }
  function applyEnvelope(st, env) {
    if (st.seen.has(env.eventId)) return;
    st.seen.add(env.eventId);
    st.entries = reduceTimeline(st.entries, env);
    st.lastTraceAt = env.timestamp;
    st.approval = approvalOf(st.entries, st.turn.approval);
    const status = statusOfEvent(env.eventType);
    if (status !== null) {
      st.turn = { ...st.turn, taskStatus: status };
      st.doneTerminal = st.doneTerminal || TERMINAL_STATUSES2.has(status);
    }
  }
  function knownChildIds(st) {
    const ids = new Set(st.turn.delegation?.childTaskIds ?? []);
    for (const e of st.entries) {
      if (e.kind === "marker" && e.childTaskId !== null) ids.add(e.childTaskId);
    }
    for (const id of st.children.keys()) ids.add(id);
    return ids;
  }
  function childStateOf(st, taskId, agentId, nameOf) {
    const hit = st.children.get(taskId);
    if (hit !== void 0) return hit;
    const projected = st.turn.delegation?.children.find((c) => c.taskId === taskId);
    const created = { child: projected ?? { taskId, agentId, agentName: nameOf(agentId) || taskId, status: "", terminalFailureClass: null, cancelReason: null, reply: null, replyTruncated: false, approval: null, queued: false, resuming: false }, entries: [], seen: /* @__PURE__ */ new Set(), eventsLoaded: false, resuming: null };
    st.children.set(taskId, created);
    return created;
  }
  function applyChildEnvelope(st, env, nameOf) {
    const taskId = env.taskId;
    if (typeof taskId !== "string") return;
    const cs = childStateOf(st, taskId, typeof env.agentId === "string" ? env.agentId : "", nameOf);
    if (cs.seen.has(env.eventId)) return;
    cs.seen.add(env.eventId);
    cs.entries = reduceTimeline(cs.entries, env);
    const status = statusOfEvent(env.eventType);
    cs.child = mergeChildView(cs.child, { status, approval: approvalOf(cs.entries, cs.child.approval), reply: status === "succeeded" ? replyOf(cs.entries) : "" });
  }
  function syncChildren(st) {
    for (const projected of st.turn.delegation?.children ?? []) {
      const cs = st.children.get(projected.taskId);
      if (cs === void 0) {
        st.children.set(projected.taskId, { child: projected, entries: [], seen: /* @__PURE__ */ new Set(), eventsLoaded: false, resuming: null });
        continue;
      }
      const prior = cs.child;
      const streamStatus = prior.status !== "" && TERMINAL_STATUSES2.has(prior.status) && !TERMINAL_STATUSES2.has(projected.status) ? prior.status : null;
      cs.child = mergeChildView(projected, { status: streamStatus, approval: approvalOf(cs.entries, projected.approval), reply: prior.reply ?? "" });
      if (prior.replyTruncated) cs.child = { ...cs.child, replyTruncated: true };
      const settled = resumeSettled(cs.child.status, projected);
      const released = cs.resuming !== null && settled;
      if (released) cs.resuming = null;
      if (released && st.resumeReceiptTarget === projected.taskId) clearResumeReceipt(st);
    }
  }
  function resumeSettled(status, projected) {
    return status !== "paused" || !projected.resuming && !projected.queued;
  }
  function setTurnFeedback(st, fb, resumeTarget) {
    st.feedback = fb;
    st.resumeReceiptTarget = resumeTarget;
  }
  function clearResumeReceipt(st) {
    st.feedback = null;
    st.resumeReceiptTarget = null;
  }
  function markStale(st) {
    st.eventsLoaded = false;
    for (const cs of st.children.values()) cs.eventsLoaded = false;
  }

  // src/portal/ui/chatFeedback.ts
  function isUnauthorized2(...results) {
    return results.some((r) => !r.ok && r.kind === "http" && r.status === 401);
  }
  function outcomeFeedback(outcome, successText) {
    if (outcome.kind === "cancelled-by-user") return null;
    if (outcome.ok) return { kind: "success", text: successText };
    if (outcome.kind === "network") return { kind: "error", text: NETWORK_ERROR_TEXT };
    return { kind: "error", text: explainFailure({ ok: false, kind: "http", status: outcome.status, code: outcome.code, message: outcome.message }) };
  }
  function failureTextWithReason(failure, withReason) {
    const base = explainFailure(failure);
    const message = failure.kind === "http" ? failure.message : "";
    return withReason && message.length > 0 ? `${base}（${message}）` : base;
  }
  function admissionRejectionText(violations, nameOf) {
    if (violations.length === 0) return "";
    const groups = [];
    const indexOf = /* @__PURE__ */ new Map();
    for (const v of violations) {
      const i = indexOf.get(v.agentId);
      if (i === void 0) {
        indexOf.set(v.agentId, groups.length);
        groups.push({ agentId: v.agentId, tools: [v.toolId] });
      } else {
        groups[i].tools.push(v.toolId);
      }
    }
    return `${CHAT_COPY.admissionRejected}：${groups.map((g) => `${nameOf(g.agentId) || g.agentId}${CHAT_COPY.admissionRejectedSeparator}${g.tools.join("、")}`).join("；")}`;
  }
  function discussionStartFailureText(failure, nameOf) {
    if (failure.kind === "http") {
      const rejected = admissionRejectionText(failure.violations ?? [], nameOf);
      if (rejected !== "") return failure.message.trim() === "" ? rejected : `${failure.message}。${rejected}`;
    }
    return failureTextWithReason(failure, true);
  }

  // src/portal/ui/chatDiscussion.ts
  var DISCUSSION_MIN_PARTICIPANTS = 2;
  var DISCUSSION_MAX_PARTICIPANTS = 4;
  var DISCUSSION_DEFAULT_ROUNDS = 2;
  var DISCUSSION_MAX_ROUNDS = 5;
  function discussionFollowTurnId(discussions, turnIdOfTask) {
    const active = discussions.find((d) => d.status === "running") ?? null;
    if (active === null) return null;
    const speech = active.speeches.find((s) => s.taskId === active.currentTurnId) ?? null;
    return speech === null ? null : turnIdOfTask(speech.taskId);
  }
  function discussionStartError(topic, participants, maxRounds) {
    const unique = new Set(participants);
    const roundsOk = Number.isInteger(maxRounds) && maxRounds >= 1 && maxRounds <= DISCUSSION_MAX_ROUNDS;
    if (topic.trim().length === 0 || unique.size < DISCUSSION_MIN_PARTICIPANTS || unique.size > DISCUSSION_MAX_PARTICIPANTS || !roundsOk) return CHAT_COPY.discussionInvalidForm;
    return null;
  }
  function toggleDiscussionParticipant(selected, agentId, checked) {
    if (!checked) return selected.filter((id) => id !== agentId);
    if (selected.includes(agentId) || selected.length >= DISCUSSION_MAX_PARTICIPANTS) return selected;
    return [...selected, agentId];
  }

  // src/portal/ui/chatConversationPage.ts
  var POLL_INTERVAL_MS9 = 15e3;
  var FALLBACK_POLL_MS = 3e3;
  var ELAPSED_TICK_MS = 500;
  function asRecord4(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  }
  function isEnvelope2(value) {
    const row = asRecord4(value);
    return row !== null && typeof row.eventId === "string" && typeof row.eventType === "string" && typeof row.timestamp === "string";
  }
  function mountChatConversationPage(ctx, conversationId) {
    const base = `/api/chat/conversations/${encodeURIComponent(conversationId)}`;
    const deps = { fetchImpl: ctx.fetchImpl, token: loadToken };
    const gate = createWriteGate();
    let conversation = null;
    let bootstrap = null;
    const states = /* @__PURE__ */ new Map();
    let order = [];
    let draft = "";
    let participants = [];
    let participantDraft = "";
    let feedback = null;
    let error = null;
    let authFailed = false;
    let stopped = false;
    let discussions = [];
    let discussionTopic = "";
    let discussionMembers = [];
    let discussionMembersTouched = false;
    let discussionRounds = DISCUSSION_DEFAULT_ROUNDS;
    let discussionText = "";
    let followedTurnId = null;
    let tickTimer = null;
    function nameOf(agentId) {
      const hit = participants.find((p) => p.agentId === agentId);
      if (hit !== void 0) return hit.name;
      return bootstrap?.agents.find((a) => a.agentId === agentId)?.name ?? agentId;
    }
    function render() {
      if (authFailed) {
        ctx.view.innerHTML = `<header class="page-header"><div class="beast-row"><span class="beast-row__icon" aria-hidden="true">麒</span><span class="beast-row__name">麒麟·对话</span><span class="beast-row__tagline">门户交互层：选 Agent、发消息、审批与续跑</span></div><h2 class="page-header__title">对话会话</h2></header>
      <div class="error-state" role="alert"><p class="error-state__message">${esc(AUTH_EXPIRED_TEXT)}</p></div>`;
        syncTick(false);
        return;
      }
      const now = ctx.now();
      const slotBusy = bootstrap === null ? true : bootstrap.busy;
      const turns = order.map((id) => states.get(id)).filter((s) => s !== void 0).map((s) => ({
        turn: s.turn,
        entries: s.entries,
        approval: s.approval,
        streamError: s.streamError,
        fallbackPolling: s.fallback,
        feedback: s.feedback,
        lastTraceAt: s.lastTraceAt,
        logFile: s.logFile,
        resuming: s.resuming,
        runningProgress: runningProgressText(s.turn, s.lastTraceAt, now),
        disconnected: isDisconnectedTurn(s.turn.taskStatus, slotBusy, s.lastTraceAt, s.turn.createdAt, now),
        zombie: isZombieQueued(s.turn, now),
        children: [...s.children.values()].map((cs) => ({ child: cs.child, entries: cs.entries, resuming: cs.resuming }))
      }));
      const turnsForSchedule = turns.map((t) => t.turn);
      const joined = new Set(participants.map((p) => p.agentId));
      const addableAgents = bootstrap === null ? [] : chatCandidates(bootstrap.agents).filter((a) => !joined.has(a.agentId));
      const discussionViews = discussions.map((d) => ({ discussion: d, nameOf, turnOf: (taskId) => turns.find((t) => t.turn.taskId === taskId) ?? null }));
      const discussionActive = discussions.some((d) => d.status !== "ended");
      ctx.view.innerHTML = chatConversationPageHtml({
        conversation,
        turns,
        participants,
        addableAgents,
        bootstrap,
        draft,
        feedback,
        error,
        showSchedule: scheduleButtonVisible(slotBusy, turnsForSchedule),
        now,
        discussions: discussionViews,
        discussionForm: discussionActive ? null : { topic: discussionTopic, participants: discussionMembers, maxRounds: discussionRounds },
        discussionText
      });
      followDiscussion(turns);
      syncTick(anyRunning());
    }
    function anyRunning() {
      for (const s of states.values()) if (s.turn.taskStatus === "running") return true;
      return false;
    }
    function syncTick(running) {
      if (running && tickTimer === null) tickTimer = ctx.timerHost.set(() => {
        tickTimer = null;
        tickProgress();
      }, ELAPSED_TICK_MS);
      else if (!running && tickTimer !== null) {
        ctx.timerHost.clear(tickTimer);
        tickTimer = null;
      }
    }
    function tickProgress() {
      const now = ctx.now();
      const query = ctx.view.querySelectorAll;
      const nodes = typeof query === "function" ? query.call(ctx.view, "[data-progress-turn]") : [];
      for (const node of nodes) {
        const el = node;
        const st = states.get(el.dataset?.progressTurn ?? "");
        if (st === void 0) continue;
        const text = runningProgressText(st.turn, st.lastTraceAt, now);
        if (text !== null) el.textContent = text;
      }
      syncTick(anyRunning());
    }
    function followDiscussion(turns) {
      const turnId = discussionFollowTurnId(discussions, (taskId) => turns.find((t) => t.turn.taskId === taskId)?.turn.turnId ?? null);
      if (turnId === null || turnId === followedTurnId) return;
      followedTurnId = turnId;
      const query = ctx.view.querySelectorAll;
      const nodes = typeof query === "function" ? query.call(ctx.view, "[data-turn-id]") : [];
      for (const node of nodes) {
        const el = node;
        if (el.dataset?.turnId !== turnId) continue;
        el.scrollIntoView?.();
        break;
      }
    }
    function clearTimer(st) {
      if (st.timer !== null) {
        ctx.timerHost.clear(st.timer);
        st.timer = null;
      }
    }
    async function fetchEvents(taskId, apply) {
      const res = await apiGet(`/api/tasks/${encodeURIComponent(taskId)}/events`, deps);
      if (stopped || !res.ok || !Array.isArray(res.data)) return;
      for (const raw of res.data) apply(raw);
    }
    async function loadEvents(st) {
      st.eventsLoaded = true;
      syncChildren(st);
      const pending = [...st.children.values()].filter((cs) => !cs.eventsLoaded);
      for (const cs of pending) cs.eventsLoaded = true;
      await Promise.all([
        fetchEvents(st.turn.taskId, (raw) => {
          if (isEnvelope2(raw)) applyEnvelope(st, raw);
        }),
        ...pending.map((cs) => fetchEvents(cs.child.taskId, (raw) => {
          if (isEnvelope2(raw)) applyChildEnvelope(st, raw, nameOf);
        }))
      ]);
      if (!stopped) render();
    }
    async function finalize(st) {
      st.mode = "idle";
      st.fallback = false;
      st.streamError = null;
      await loadEvents(st);
      if (!stopped) await refresh();
    }
    function schedulePoll(st) {
      st.timer = ctx.timerHost.set(() => {
        st.timer = null;
        void pollTask(st);
      }, FALLBACK_POLL_MS);
    }
    async function pollTask(st) {
      const res = await apiGet(`/api/tasks/${encodeURIComponent(st.turn.taskId)}`, deps);
      const status = res.ok ? String(asRecord4(res.data)?.status ?? "") : "";
      if (stopped || st.mode !== "fallback") return;
      if (status === "paused" || TERMINAL_STATUSES2.has(status)) {
        st.turn = { ...st.turn, taskStatus: status };
        await finalize(st);
        return;
      }
      schedulePoll(st);
    }
    function startFallback(st) {
      st.mode = "fallback";
      st.fallback = true;
      clearTimer(st);
      render();
      schedulePoll(st);
    }
    function scheduleReconnect(st) {
      st.mode = "reconnect";
      const delay = reconnectDelayMs(st.reconnectAttempt);
      st.reconnectAttempt += 1;
      st.timer = ctx.timerHost.set(() => {
        st.timer = null;
        st.mode = "idle";
        void openStream(st);
      }, delay);
    }
    function onDone(st, taskStatus) {
      st.turn = { ...st.turn, taskStatus };
      st.doneTerminal = st.doneTerminal || TERMINAL_STATUSES2.has(taskStatus);
      if (taskStatus === "paused" || TERMINAL_STATUSES2.has(taskStatus)) {
        void finalize(st);
        return;
      }
      startFallback(st);
    }
    function applyFrame(st, frame) {
      const decoded = decodeSseData(frame);
      if (decoded.kind === "trace") {
        if (frameTarget(st.turn.taskId, decoded.envelope, knownChildIds(st)) === "child") applyChildEnvelope(st, decoded.envelope, nameOf);
        else applyEnvelope(st, decoded.envelope);
        render();
        return false;
      }
      if (decoded.kind === "error") {
        st.streamError = decoded.message;
        startFallback(st);
        return true;
      }
      if (decoded.kind === "done") {
        onDone(st, decoded.taskStatus);
        return true;
      }
      return false;
    }
    async function openStream(st) {
      st.mode = "stream";
      const abort = new AbortController();
      st.abort = abort;
      try {
        const res = await apiOpenStream(`${base}/turns/${encodeURIComponent(st.turn.turnId)}/stream`, deps, abort.signal);
        if (!res.ok || res.body === null) throw new Error(`HTTP ${res.status}`);
        const reader = res.body.getReader();
        abort.signal.addEventListener("abort", () => {
          void reader.cancel().catch(() => {
          });
        });
        const parser = createSseParser();
        for (; ; ) {
          const { value, done } = await reader.read();
          if (done) break;
          const frames = parser.push(value);
          if (frames.length > 0) st.reconnectAttempt = 0;
          for (const frame of frames) {
            if (applyFrame(st, frame)) return;
          }
        }
        for (const frame of parser.flush()) {
          if (applyFrame(st, frame)) return;
        }
      } catch {
      }
      if (stopped || st.mode !== "stream") return;
      scheduleReconnect(st);
    }
    function syncTurns() {
      for (const st of states.values()) {
        const status = st.turn.taskStatus;
        if (status === "running" || status === "queued") {
          if (st.mode === "idle") void openStream(st);
        } else if (st.mode === "reconnect" || st.mode === "fallback") {
          clearTimer(st);
          st.mode = "idle";
          st.fallback = false;
          st.streamError = null;
          markStale(st);
          void loadEvents(st);
        } else if (st.mode === "idle" && !st.eventsLoaded) {
          void loadEvents(st);
        }
      }
    }
    function syncPoller() {
      const active = [...states.values()].some((s) => isInFlight(s.turn.taskStatus));
      if (active) poller.start();
      else poller.stop();
    }
    function mergeTurns(turns) {
      const incoming = turns.map((t) => t.turnId);
      order = [...incoming, ...order.filter((id) => !incoming.includes(id) && states.has(id))];
      for (const turn of turns) {
        const prev = states.get(turn.turnId);
        if (prev === void 0) {
          const created = newState(turn);
          syncChildren(created);
          states.set(turn.turnId, created);
          continue;
        }
        const nextTurn = prev.doneTerminal && !TERMINAL_STATUSES2.has(turn.taskStatus) ? { ...turn, taskStatus: prev.turn.taskStatus } : turn;
        const stale = prev.mode === "idle" && prev.turn.taskStatus !== nextTurn.taskStatus;
        prev.turn = nextTurn;
        prev.approval = approvalOf(prev.entries, turn.approval);
        syncChildren(prev);
        if (stale) markStale(prev);
        const settled = resumeSettled(turn.taskStatus, turn);
        if (prev.resuming !== null && settled) prev.resuming = null;
        if (settled && prev.resumeReceiptTarget === prev.turn.taskId) clearResumeReceipt(prev);
      }
    }
    async function refresh(userInitiated = false) {
      if (authFailed || stopped) return;
      if (userInitiated) for (const st of states.values()) st.resuming = null;
      const [bootRes, detailRes] = await Promise.all([apiGet("/api/chat/bootstrap", deps), apiGet(base, deps)]);
      if (stopped) return;
      if (isUnauthorized2(bootRes, detailRes)) {
        authFailed = true;
        poller.stop();
        render();
        return;
      }
      if (bootRes.ok) bootstrap = parseBootstrap(bootRes.data);
      if (detailRes.ok) {
        const detail = parseConversationDetail(detailRes.data);
        conversation = detail.conversation;
        participants = detail.participants.length > 0 ? detail.participants : detail.conversation === null ? [] : [{ agentId: detail.conversation.agentId, role: "primary", name: nameOf(detail.conversation.agentId) }];
        discussions = detail.discussions;
        if (!discussionMembersTouched) discussionMembers = participants.filter((p) => p.role !== "primary").map((p) => p.agentId).slice(0, DISCUSSION_MAX_PARTICIPANTS);
        mergeTurns(detail.turns);
        error = null;
      } else if (detailRes.kind === "http" && detailRes.status === 404) {
        conversation = null;
        error = { message: explainFailure(detailRes), retry: false };
      } else if (conversation === null) {
        error = { message: `会话加载失败：${explainFailure(detailRes)}`, retry: true };
      }
      render();
      syncTurns();
      syncPoller();
    }
    const poller = createPoller({ intervalMs: POLL_INTERVAL_MS9, fn: refresh, timerHost: ctx.timerHost });
    async function write(op, onDone2) {
      if (!gate.acquire()) return;
      try {
        onDone2(await runWrite(op, { confirmBox: ctx.confirmBox, post: (path, body) => apiPost(path, body, deps) }));
        render();
        await refresh();
      } finally {
        gate.release();
      }
    }
    async function send() {
      const text = draft.trim();
      if (text.length === 0 || !gate.acquire()) return;
      try {
        const res = await apiPost("/api/chat/messages", { text, conversationId }, deps);
        if (res.ok) {
          const d = asRecord4(res.data);
          const turnId = typeof d?.turnId === "string" ? d.turnId : "";
          const taskId = typeof d?.taskId === "string" ? d.taskId : "";
          if (turnId.length > 0 && taskId.length > 0) {
            const agentId = typeof d?.agentId === "string" && d.agentId.length > 0 ? d.agentId : conversation.agentId;
            const turn = { turnId, turnNo: order.length + 1, taskId, agentId, agentName: nameOf(agentId), userMessage: text, taskStatus: typeof d?.taskStatus === "string" ? d.taskStatus : "queued", createdAt: new Date(ctx.now()).toISOString(), startedAt: null, terminalFailureClass: null, cancelReason: null, approval: null, queued: false, resuming: false, delegation: null };
            states.set(turnId, newState(turn));
            order = [...order, turnId];
            draft = "";
            feedback = { kind: "success", text: CHAT_COPY.accepted };
          } else {
            feedback = { kind: "error", text: CHAT_COPY.sendNoConversationId };
          }
        } else {
          feedback = { kind: "error", text: `${CHAT_COPY.sendFailed}：${failureTextWithReason(res, res.kind === "http" && res.code === "invalid_message")}` };
        }
        render();
        syncTurns();
        syncPoller();
        await refresh();
      } finally {
        gate.release();
      }
    }
    async function resume(st, opts = {}) {
      const cs = "target" in opts ? st.children.get(opts.childTaskId) : void 0;
      const inFlight = "target" in opts ? cs?.resuming ?? null : st.resuming;
      if (inFlight !== null || "target" in opts && cs === void 0 || !gate.acquire()) return;
      const isChild = "target" in opts;
      try {
        const body = isChild ? { target: "child" } : st.turn.delegation !== null ? { target: "root" } : {};
        const res = await apiPost(`${base}/turns/${encodeURIComponent(st.turn.turnId)}/resume`, body, deps);
        if (res.ok) {
          const d = asRecord4(res.data);
          const queued = d?.queued === true;
          const mode = queued ? "queued" : "pid";
          const fb = { kind: "success", text: isChild ? queued ? CHAT_COPY.childQueued : CHAT_COPY.childResumed : queued ? CHAT_COPY.resumedQueued : CHAT_COPY.resumed };
          const target = isChild && cs !== void 0 ? cs.child.taskId : st.turn.taskId;
          setTurnFeedback(st, fb, target);
          if (isChild && cs !== void 0) cs.resuming = mode;
          else {
            st.logFile = typeof d?.logFile === "string" ? d.logFile : null;
            st.resuming = mode;
          }
          if (feedback !== null && feedback.text === CHAT_COPY.approved) feedback = null;
        } else {
          const busy = res.kind === "http" && res.code === "portal_busy";
          const text = busy ? `${UI_ERROR_TEXT.portal_busy}${CHAT_COPY.portalBusyHint}` : failureTextWithReason(res, res.kind === "http" && res.code === "resume_target_ambiguous");
          setTurnFeedback(st, { kind: "error", text }, null);
        }
        render();
        await refresh();
      } finally {
        gate.release();
      }
    }
    async function addParticipant() {
      const agentId = participantDraft.trim();
      if (agentId.length === 0 || !gate.acquire()) return;
      try {
        const res = await apiPost(`${base}/participants`, { agentId }, deps);
        if (res.ok) {
          const d = asRecord4(res.data);
          const list = Array.isArray(d?.participants) ? parseConversationDetail({ participants: d.participants }).participants : [];
          if (list.length > 0) participants = list;
          participantDraft = "";
          feedback = { kind: "success", text: CHAT_COPY.participantAdded };
        } else {
          feedback = { kind: "error", text: failureTextWithReason(res, true) };
        }
        render();
        await refresh();
      } finally {
        gate.release();
      }
    }
    async function discussionAction(discussionId, action) {
      if (discussionId.length === 0 || !gate.acquire()) return;
      try {
        if (action === "stop" && !ctx.confirmBox(CHAT_COPY.discussionStopConfirm)) return;
        const res = await apiPost(`/api/chat/discussions/${encodeURIComponent(discussionId)}/${action}`, {}, deps);
        const doneText = action === "stop" ? CHAT_COPY.discussionStopDone : action === "pause" ? CHAT_COPY.discussionPauseDone : CHAT_COPY.discussionResumeDone;
        feedback = res.ok ? { kind: "success", text: doneText } : { kind: "error", text: failureTextWithReason(res, true) };
        render();
        await refresh();
      } finally {
        gate.release();
      }
    }
    async function interject(discussionId) {
      const text = discussionText.trim();
      if (discussionId.length === 0 || text.length === 0) {
        feedback = { kind: "error", text: CHAT_COPY.discussionInterjectNeedText };
        render();
        return;
      }
      if (!gate.acquire()) return;
      try {
        const res = await apiPost(`/api/chat/discussions/${encodeURIComponent(discussionId)}/interjections`, { text }, deps);
        if (res.ok) {
          discussionText = "";
          feedback = { kind: "success", text: CHAT_COPY.discussionInterjectQueued };
        } else {
          feedback = { kind: "error", text: failureTextWithReason(res, true) };
        }
        render();
        await refresh();
      } finally {
        gate.release();
      }
    }
    async function startDiscussion() {
      const members = discussionMembers;
      const invalid = discussionStartError(discussionTopic, members, discussionRounds);
      if (invalid !== null) {
        feedback = { kind: "error", text: invalid };
        render();
        return;
      }
      if (!gate.acquire()) return;
      try {
        const res = await apiPost(`${base}/discussions`, { topic: discussionTopic.trim(), participants: members, maxRounds: discussionRounds }, deps);
        if (res.ok) {
          discussionTopic = "";
          feedback = { kind: "success", text: CHAT_COPY.discussionStartDone };
        } else {
          feedback = { kind: "error", text: discussionStartFailureText(res, nameOf) };
        }
        render();
        await refresh();
      } finally {
        gate.release();
      }
    }
    async function schedule() {
      if (!gate.acquire()) return;
      try {
        const res = await apiPost(`${base}/schedule`, {}, deps);
        if (res.ok) {
          const d = asRecord4(res.data);
          const ids = d !== null && Array.isArray(d.scheduledTurnIds) ? d.scheduledTurnIds.length : 0;
          feedback = { kind: "success", text: `${CHAT_COPY.scheduled}（本次 ${ids} 个）` };
        } else {
          feedback = { kind: "error", text: explainFailure(res) };
        }
        render();
        await refresh();
      } finally {
        gate.release();
      }
    }
    function onClick(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-action]");
      if (!hit) return;
      const action = hit.dataset.action;
      if (action === "refresh" || action === "retry") {
        void refresh(true);
        return;
      }
      if (action === "schedule") {
        void schedule();
        return;
      }
      if (action === "approve" || action === "deny") {
        const requestId = ds(hit.dataset, "request-id");
        if (requestId.length === 0) return;
        void write(action === "approve" ? approveOp(requestId) : denyOp(requestId), (outcome) => {
          const turnId = ds(hit.dataset, "turn-id");
          const st = states.get(turnId);
          const fb = outcomeFeedback(outcome, action === "approve" ? CHAT_COPY.approved : CHAT_COPY.denied);
          if (st !== void 0 && fb !== null) setTurnFeedback(st, fb, null);
          else feedback = fb;
        });
        return;
      }
      if (action === "resume") {
        const requestId = ds(hit.dataset, "request-id");
        const st = [...states.values()].find((x) => x.approval !== null && x.approval.requestId === requestId);
        if (requestId.length === 0 || st === void 0) return;
        void resume(st);
        return;
      }
      if (action === "resume-child") {
        const st = states.get(ds(hit.dataset, "turn-id"));
        const childTaskId = ds(hit.dataset, "task-id");
        if (st === void 0 || childTaskId.length === 0 || !st.children.has(childTaskId)) return;
        void resume(st, { target: "child", childTaskId });
        return;
      }
      if (action === "discussion-pause" || action === "discussion-resume" || action === "discussion-stop") {
        void discussionAction(ds(hit.dataset, "discussion-id"), action === "discussion-pause" ? "pause" : action === "discussion-resume" ? "resume" : "stop");
        return;
      }
      if (action === "cancel-turn") {
        const taskId = ds(hit.dataset, "task-id");
        if (taskId.length === 0) return;
        void write(cancelOp(taskId, ds(hit.dataset, "task-status")), (outcome) => {
          feedback = outcome.ok ? { kind: "success", text: `取消成功（mode=${String(asRecord4(outcome.data)?.mode ?? "—")}）` } : outcomeFeedback(outcome, CHAT_COPY.cancelDone);
        });
      }
    }
    function onInput(ev) {
      const target = ev.target;
      const hit = target?.closest?.("[data-field]");
      if (!hit) return;
      const field = ds(hit.dataset, "field");
      if (field === "participant") {
        participantDraft = target?.value ?? "";
        return;
      }
      if (field === "draft") {
        draft = target?.value ?? "";
        return;
      }
      if (field === "discussion-topic") {
        discussionTopic = target?.value ?? "";
        return;
      }
      if (field === "discussion-text") {
        discussionText = target?.value ?? "";
        return;
      }
      if (field === "discussion-participant") {
        discussionMembers = [...toggleDiscussionParticipant(discussionMembers, target?.value ?? "", target?.checked === true)];
        discussionMembersTouched = true;
      } else if (field === "discussion-rounds") {
        discussionRounds = Number(target?.value);
      } else {
        return;
      }
      render();
    }
    function onSubmit(ev) {
      ev.preventDefault();
      const target = ev.target;
      const formDataset = target?.closest?.("[data-chat-form]")?.dataset ?? {};
      const form = ds(formDataset, "chatForm");
      if (form === "discussion-interject") {
        void interject(ds(formDataset, "discussion-id"));
        return;
      }
      if (form === "start-discussion") {
        void startDiscussion();
        return;
      }
      if (form === "add-participant") {
        void addParticipant();
        return;
      }
      void send();
    }
    function onVisibility(ev) {
      const t = ev?.target;
      const hidden = typeof t?.hidden === "boolean" ? t.hidden : ctx.doc.hidden;
      poller.onVisibility(!hidden);
    }
    ctx.view.addEventListener("click", onClick);
    ctx.view.addEventListener("input", onInput);
    ctx.view.addEventListener("submit", onSubmit);
    ctx.doc.addEventListener("visibilitychange", onVisibility);
    render();
    void refresh();
    return {
      destroy() {
        stopped = true;
        syncTick(false);
        ctx.view.removeEventListener("click", onClick);
        ctx.view.removeEventListener("input", onInput);
        ctx.view.removeEventListener("submit", onSubmit);
        ctx.doc.removeEventListener("visibilitychange", onVisibility);
        poller.stop();
        for (const st of states.values()) {
          clearTimer(st);
          st.abort?.abort();
        }
      }
    };
  }

  // src/portal/ui/main.ts
  var APP_VERSION = true ? "0.1.0" : "";
  var DEFAULT_TIMER_HOST = {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (handle) => clearTimeout(handle)
  };
  var PROBE_INTERVAL_MS = 1e4;
  function realDeps() {
    return {
      document: globalThis.document,
      window: globalThis,
      timerHost: DEFAULT_TIMER_HOST,
      fetchImpl: (input, init) => globalThis.fetch(input, init)
    };
  }
  function boot(opts = {}) {
    const doc = opts.document ?? globalThis.document;
    const win = opts.window ?? globalThis;
    const timerHost = opts.timerHost ?? DEFAULT_TIMER_HOST;
    const fetchImpl = opts.fetchImpl ?? realDeps().fetchImpl;
    const probeIntervalMs = opts.probeIntervalMs ?? PROBE_INTERVAL_MS;
    const view = doc.getElementById("view");
    const tokenStateEl = doc.getElementById("token-state");
    const connEl = doc.getElementById("connection-indicator");
    const versionEl = doc.getElementById("app-version");
    if (versionEl) versionEl.textContent = APP_VERSION;
    let conn = initialConnection();
    function refreshTokenState() {
      if (tokenStateEl) tokenStateEl.textContent = loadToken() ? "已设置" : "未设置";
    }
    function renderConnection() {
      if (!connEl) return;
      connEl.className = `conn conn--${conn.phase}`;
      connEl.textContent = CONNECTION_LABELS[conn.phase];
    }
    async function probe() {
      const token = loadToken();
      if (!token) {
        if (connEl) {
          connEl.className = "conn conn--unknown";
          connEl.textContent = "未登录（从启动门户的终端打开即可自动登录）";
        }
        return;
      }
      try {
        const res = await fetchImpl("/api/tasks?limit=1", { headers: { Authorization: `Bearer ${token}` } });
        conn = nextConnection(conn, outcomeFor(res.status), Date.now());
      } catch {
        conn = nextConnection(conn, "fail", Date.now());
      }
      conn = evaluateConnection(conn, Date.now());
      renderConnection();
    }
    const probePoller = createPoller({ intervalMs: probeIntervalMs, fn: probe, timerHost });
    let activePage = null;
    function mountPage(route, query) {
      if (!view) return;
      const ctx = {
        doc,
        view,
        fetchImpl,
        timerHost,
        confirmBox: opts.confirmBox ?? ((text) => win.confirm(text)),
        now: () => Date.now()
      };
      switch (route.view) {
        case "tasks":
          activePage = mountTasksPage(ctx, query);
          break;
        case "task-detail":
          activePage = mountTaskDetailPage(ctx, route.id);
          break;
        case "approvals":
          activePage = mountApprovalsPage(ctx, query);
          break;
        case "approval-detail":
          activePage = mountApprovalDetailPage(ctx, route.id);
          break;
        case "observe":
          activePage = mountObserveOverviewPage(ctx);
          break;
        case "observe-capabilities":
          activePage = mountObserveCapabilitiesPage(ctx, query);
          break;
        case "observe-evolution":
          activePage = mountObserveEvolutionPage(ctx);
          break;
        case "observe-evolution-detail":
          activePage = mountObserveEvolutionDetailPage(ctx, route.id);
          break;
        case "observe-evidence":
          activePage = mountObserveEvidencePage(ctx, query);
          break;
        case "agents":
          activePage = mountAgentsPage(ctx);
          break;
        case "agent-detail":
          activePage = mountAgentDetailPage(ctx, route.id, query);
          break;
        case "chat":
          activePage = mountChatPage(ctx);
          break;
        case "chat-conversation":
          activePage = mountChatConversationPage(ctx, route.id);
          break;
        default:
          activePage = null;
          break;
      }
    }
    function renderRoute() {
      const hash = location.hash;
      const redirect = legacyRedirect(hash);
      if (redirect) {
        location.replace(redirect);
        return;
      }
      if (!view) return;
      if (activePage) activePage.destroy();
      activePage = null;
      const { route, query } = parseHash(hash);
      view.innerHTML = renderContent(route, query);
      mountPage(route, query);
      const navKey = activeNavKey(route.view);
      for (const link of doc.querySelectorAll("[data-nav]")) {
        const el = link;
        el.className = el.dataset.nav === navKey ? "nav-link active" : "nav-link";
      }
    }
    const tokenForm = doc.getElementById("token-form");
    tokenForm?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const input = doc.getElementById("token-input");
      const value = input ? input.value.trim() : "";
      if (value) saveToken(value);
      else clearToken();
      refreshTokenState();
      renderRoute();
      void probe();
    });
    connEl?.addEventListener("click", () => {
      void probe();
    });
    doc.addEventListener("visibilitychange", () => {
      probePoller.onVisibility(!doc.hidden);
    });
    win.addEventListener("hashchange", renderRoute);
    refreshTokenState();
    consumeTokenFragment();
    refreshTokenState();
    const tokenInput = doc.getElementById("token-input");
    if (tokenInput && loadToken()) tokenInput.value = loadToken();
    if (connEl) connEl.textContent = "检测中";
    renderRoute();
    probePoller.start();
  }
  if (typeof document !== "undefined") boot(realDeps());
})();
