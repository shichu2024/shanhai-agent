import http from 'node:http';
import path from 'node:path';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { type Runtime, defaultDataDir } from '../runtime.js';
import type { RecoveryReport } from '../modules/stateManager.js';
import { ConfigError } from '../config.js';
import { resolvePortalToken, readPortalToken, bearerTokenOf, tokenMatches, hostAllowed } from './auth.js';
import { buildPortalUrl } from './browser.js';
import { handleApiGet, handleApiPost, sendJson, sendApiError, type ApiWriteContext, type ChatProviderInfo } from './api.js';
import { ResumeService } from './resume.js';
import type { ChatService } from './chatService.js';

// 第六阶段批次一（§4.1 / §5.1）+ 批次三（§4.3 写面）：node:http 门户服务器——启动、路由分发、静态文件、错误兜底。
// 进程模型（D-42，第八阶段 8-0 修订口径）：常驻单进程；boot 无条件 startup——任何启动都会把无活性 owner 的
// Running 任务终局化，心跳新鲜的存活任务（活进程执行中）由 recover 活性判据跳过、不误杀；
// 请求路径零 recover、零后台定时器。写面（批次 6-3）：POST 全部经既有 Manager（零旁路），
// resume 走 detached 子进程（D-46），崩溃恢复走既有 rt.startup()（P1-1 逃生侧）。

export interface PortalServerOptions {
  dataDir: string;
  repoRoot: string;
  /** 绑定地址（CLI 旗标 > config > 缺省 127.0.0.1，D-44） */
  host?: string;
  /** 端口（CLI 旗标 > config > env SHANHAI_PORTAL_PORT > 缺省 7780；0 = 测试临时端口） */
  port?: number;
  /** config portal.token 显式覆盖（解析序首位） */
  token?: string;
  /** 写操作 who 来源标记（config portal.operatorId；缺省 'portal'，§4.3） */
  operatorId?: string;
  /** resume 执行面（缺省按 dataDir/repoRoot 构造；测试可注入） */
  resume?: ResumeService;
  /** 第八阶段 8-1b：对话执行底座（cli.ts 注入门户进程内唯一实例——/api/chat 七端点与旧续跑入口收口共用） */
  chat?: ChatService;
  /** 缺省对话 Agent（显式注入；本批不读 chat.* 配置键，归 8-3） */
  chatDefaultAgentId?: string;
  /** Provider 描述 { name, demo }（显式注入；缺省 { name: 'unconfigured', demo: false } 见 api.ts） */
  chatProvider?: ChatProviderInfo;
}

export interface PortalHandle {
  server: http.Server;
  host: string;
  port: number;
  token: string;
  /** Token 为本次启动新生成（CLI 据此打印一次性提示） */
  tokenGenerated: boolean;
  /** 自动生成/读取的 Token 文件路径（显式 config/env 覆盖时为 null） */
  tokenFile: string | null;
  close(): Promise<void>;
}

export interface BootReport {
  /** boot 时刻的 Running 行数（含存活与无活性 owner） */
  runningCount: number;
  /** 其中由存活进程执行中（心跳新鲜）、已跳过恢复的任务数 */
  liveOwnerCount: number;
  report: RecoveryReport;
}

/**
 * 门户 boot（D-42 修订，§5.1 步骤 2；OQ-15 裁决 = 退役条件化启动）：无条件 rt.startup(who)——
 * 内含 builtin 登记 + recover 全段。恢复判定已下沉到 recover 的活性判据：心跳新鲜的 Running（活进程执行中）
 * 跳过并提示；无活性 owner 的 Running（心跳超时 / 8-0 前存量行）终局化为 CrashRecovery。
 * 原「Running>0 跳过 startup」已废止：它连内置工具登记一起跳过，死的 Running 永不恢复。
 * 纯调用编排，不改 stateManager 任何行为。rt.db 经既有非枚举暴露面取用，仅读（§6）。
 */
export function bootPortal(rt: Runtime, who = 'portal'): BootReport {
  const db = (rt as unknown as { db: import('better-sqlite3').Database }).db;
  const runningCount = (
    db.prepare(`SELECT COUNT(*) AS c FROM task_record WHERE status = 'running'`).get() as { c: number }
  ).c;
  const report = rt.startup(who);
  const liveOwnerCount = report.liveOwnerTasks.length;
  if (liveOwnerCount > 0) {
    console.warn(`[portal] ${liveOwnerCount} 个任务由存活进程执行中，已跳过恢复（D-42 修订口径：仅终局化无活性 owner 的 Running）。`);
  }
  return { runningCount, liveOwnerCount, report };
}

/**
 * 环境变量端口解析（P3-②，批次一验收随批修复）：SHANHAI_PORTAL_PORT 非数字/非整数/越界
 * fail-fast（ConfigError 拒启动）——对齐 D-49 对 config.port 的严格口径（NaN/非整数/越界不静默回退缺省）。
 * 未设置或空串视为未设置（走 config/缺省 7780）。
 */
export function envPortalPort(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.SHANHAI_PORTAL_PORT;
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new ConfigError(`SHANHAI_PORTAL_PORT 必须为 1-65535 的整数（收到：${raw}）`);
  }
  return n;
}

/** CLI 旗标解析：shanhai portal [--port N] [--host H] [--dataDir <dir>] [--no-open] [--print-url]；非法值 fail-fast
 * （TASK-96：--no-open=首启不拉浏览器；TASK-109：--dataDir=数据目录旗标——修复此前被静默忽略；
 * TASK-113：--print-url=按需打印带 Token 的访问 URL 后退出，布尔旗标） */
export interface PortalArgs {
  port?: number;
  host?: string;
  dataDir?: string;
  open?: boolean;
  /** TASK-113：--print-url=打印带 Token 的门户访问 URL 后直接退出（不启动服务/不写状态/不拉浏览器） */
  printUrl?: boolean;
}

/** TASK-116：portal 支持的旗标全集（未知旗标 fail-fast 错误清单用） */
const PORTAL_VALUE_FLAGS = ['--port', '--host', '--dataDir'] as const;
const PORTAL_BOOL_FLAGS = ['--no-open', '--print-url'] as const;

/**
 * 未知旗标 / 多余位置参数守卫（TASK-116，合并 TASK-110 P3-1 / TASK-113 P3-1）：
 * 备案缺陷——原实现仅识别五个已知旗标、其余 token 静默忽略，`shanhai portal --print-ur`（手误）
 * 会真启动常驻服务挂住终端。契约：以 `--` 开头且不属于已知集合 → fail-fast（含旗标名+支持清单）；
 * 非旗标 token（值旗标的取值除外）= 多余位置参数 → fail-fast（portal 无位置参数面）。
 * 值旗标取值仍由既有 requireFlagValue 守卫拦截（缺值/空串/吞旗标形态），本守卫不重复其职责——
 * 值位置上的 token（即使以 -- 开头，如 `--port --bogus`）留给取值守卫按「取值不能以 -- 开头」报错。
 */
function assertNoUnknownPortalTokens(args: string[]): void {
  const supported = [...PORTAL_VALUE_FLAGS, ...PORTAL_BOOL_FLAGS].join(' ');
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith('--')) {
      const known =
        (PORTAL_VALUE_FLAGS as readonly string[]).includes(token) ||
        (PORTAL_BOOL_FLAGS as readonly string[]).includes(token);
      if (!known) {
        throw new Error(`未知旗标：${token}（shanhai portal 支持的旗标：${supported}）`);
      }
      // 值旗标：下一 token 是取值（缺值/吞旗标形态由 requireFlagValue 拦截），跳过
      if ((PORTAL_VALUE_FLAGS as readonly string[]).includes(token)) i++;
    } else {
      throw new Error(`多余的位置参数：${token}（shanhai portal 不接受位置参数；支持的旗标：${supported}）`);
    }
  }
}

export function parsePortalArgs(args: string[]): PortalArgs {
  assertNoUnknownPortalTokens(args);
  const out: PortalArgs = {};
  const portIdx = args.indexOf('--port');
  if (portIdx >= 0) {
    const raw = requireFlagValue(args, '--port', portIdx);
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`--port 必须为 1-65535 的整数（收到：${raw}）`);
    out.port = n;
  }
  const hostIdx = args.indexOf('--host');
  if (hostIdx >= 0) {
    out.host = requireFlagValue(args, '--host', hostIdx);
  }
  const dataDirIdx = args.indexOf('--dataDir');
  if (dataDirIdx >= 0) {
    out.dataDir = requireFlagValue(args, '--dataDir', dataDirIdx);
  }
  if (args.includes('--no-open')) out.open = false;
  if (args.includes('--print-url')) out.printUrl = true;
  return out;
}

/**
 * --print-url 构造项（TASK-113）：host/port/token 的配置面入参（cli.ts 从 config.portal 传入）。
 * env 注入仅限端口与 Token（与 startPortalServer 实际消费的环境变量一致）。
 */
export interface PrintablePortalUrlOptions {
  dataDir: string;
  configHost?: string;
  configPort?: number;
  configToken?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * TASK-113（--print-url）：按需构造带 Token 的门户访问 URL——只读路径，打印后由 CLI 直接退出。
 * host/port 口径与 startPortalServer 一致（旗标 > config > env 端口 SHANHAI_PORTAL_PORT > 缺省 127.0.0.1:7780）；
 * Token 经 readPortalToken 只读解析（config > env > token 文件，绝不生成、零副作用）；
 * 无 Token（从未首启）时抛错并指引先完成 `shanhai portal` 首启。URL 构造复用 buildPortalUrl（Token 置 fragment）。
 */
export function printablePortalUrl(flags: PortalArgs, opts: PrintablePortalUrlOptions): string {
  const host = flags.host ?? opts.configHost ?? '127.0.0.1';
  const port = flags.port ?? opts.configPort ?? envPortalPort(opts.env) ?? 7780;
  const resolved = readPortalToken(opts.dataDir, opts.configToken, opts.env?.SHANHAI_PORTAL_TOKEN);
  if (resolved === null) {
    throw new Error(
      '[portal] --print-url 未找到门户 Token（只读取既有 Token，不生成新 Token）——请先运行 `shanhai portal` 完成首次启动',
    );
  }
  return buildPortalUrl(host, port, resolved.token);
}

/**
 * 值旗标取值守卫（TASK-110，P3-1）：缺值/空串沿用「不能为空」fail-fast；
 * 取值以 `--` 开头（下一旗标被吞形态，如 `--dataDir --no-open`）显式拒绝——不静默吞旗标为值。
 */
function requireFlagValue(args: string[], flag: string, idx: number): string {
  const raw = args[idx + 1];
  if (raw === undefined || raw.length === 0) throw new Error(`${flag} 不能为空`);
  if (raw.startsWith('--')) throw new Error(`${flag} 取值不能以 -- 开头（收到：${raw}；若为旗标误连请补上取值）`);
  return raw;
}

/**
 * 门户数据目录解析（TASK-109）：--dataDir 旗标 > SHANHAI_DATA_DIR 环境变量 > 缺省 <repo>/data。
 * 显式旗标优先于环境变量（用户当面输入压倒环境缺省，与 --port/--host 对 config/env 的优先序一致）；
 * 旗标与 env 同时给出时不静默忽略任一方——旗标胜出（契约测试钉死，见 tests/wp109-1-dataDir.test.ts）。
 */
export function resolvePortalDataDir(
  flagDataDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  repoRoot: string,
): string {
  if (flagDataDir !== undefined && flagDataDir.length > 0) return flagDataDir;
  const envDir = env.SHANHAI_DATA_DIR;
  // 空串视为未设置（与 envPortalPort 对 SHANHAI_PORTAL_PORT 的口径一致）
  return envDir !== undefined && envDir.length > 0 ? envDir : defaultDataDir(repoRoot);
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** 静态资产根（P2-1：运行期自 repoRoot 解析，不做构建期复制） */
function publicDirOf(repoRoot: string): string {
  return path.resolve(repoRoot, 'src', 'portal', 'public');
}

/** 静态文件服务：路径归一化防穿越 + 扩展名 Content-Type + nosniff（D-44-5）；未命中 404 */
function serveStatic(repoRoot: string, pathname: string, res: http.ServerResponse): void {
  const publicDir = publicDirOf(repoRoot);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendJson(res, 404, { ok: false, code: 'not_found', message: '路径无法解析' });
    return;
  }
  const segments = decoded.split('/').filter((s) => s.length > 0);
  if (segments.some((s) => s === '..' || s === '.' || s.includes('\\') || s.includes('\0'))) {
    sendJson(res, 404, { ok: false, code: 'not_found', message: '资源不存在' });
    return;
  }
  const relative = segments.length === 0 ? 'index.html' : segments.join('/');
  const resolved = path.resolve(publicDir, relative);
  if (!resolved.startsWith(publicDir + path.sep)) {
    sendJson(res, 404, { ok: false, code: 'not_found', message: '资源不存在' });
    return;
  }
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    sendJson(res, 404, { ok: false, code: 'not_found', message: '资源不存在' });
    return;
  }
  const body = readFileSync(resolved);
  res.writeHead(200, {
    'Content-Type': MIME_BY_EXT[path.extname(resolved)] ?? 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
  });
  res.end(body);
}

/**
 * 纵深响应头（TASK-398 / F-12）：服务端单点设置——静态资产、API 成功与全部错误响应（含 handleRequest 兜底
 * sendApiError）一致携带。CSP 是纵深不是替代：F-01 的主修复是页面控制器转义；`script-src` 仅 'self' 且不得放宽
 * （index.html 无内联脚本，唯一脚本为外链 /app.js）；`style-src` 保留 'unsafe-inline' 仅因 index.html 既有内联
 * style 属性与视图层趋势图高度 style 属性；`frame-ancestors 'none'` + X-Frame-Options DENY 防点击劫持；
 * Referrer-Policy no-referrer：门户不外发 Referer。
 */
const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";
const DEPTH_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

/** 启动门户服务器（auth/静态/路由全链装配；port=0 时由内核分配临时端口，句柄回传实际端口） */
export async function startPortalServer(rt: Runtime, opts: PortalServerOptions): Promise<PortalHandle> {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? envPortalPort() ?? 7780;
  const resolvedToken = resolvePortalToken(opts.dataDir, opts.token, process.env.SHANHAI_PORTAL_TOKEN);
  const writeCtx: ApiWriteContext = {
    ...(opts.operatorId !== undefined ? { operatorId: opts.operatorId } : {}),
    resume: opts.resume ?? new ResumeService({ dataDir: opts.dataDir, repoRoot: opts.repoRoot }),
    ...(opts.chat !== undefined ? { chat: opts.chat } : {}),
    ...(opts.chatDefaultAgentId !== undefined ? { chatDefaultAgentId: opts.chatDefaultAgentId } : {}),
    ...(opts.chatProvider !== undefined ? { chatProvider: opts.chatProvider } : {}),
  };

  const server = http.createServer((req, res) => {
    // 纵深响应头单点（TASK-398）：先于 Host 校验 / 认证 / 路由，覆盖全部响应
    for (const [name, value] of Object.entries(DEPTH_HEADERS)) res.setHeader(name, value);
    void handleRequest(rt, opts.repoRoot, host, resolvedToken.token, writeCtx, req, res).catch((err) => {
      if (!res.headersSent) sendApiError(res, err); // 错误兜底：Manager 结构化错误 → errormap → HTTP
      else res.end();
    });
  });

  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolvePromise());
  });
  const actualPort = (server.address() as { port: number }).port;

  return {
    server,
    host,
    port: actualPort,
    token: resolvedToken.token,
    tokenGenerated: resolvedToken.generated,
    tokenFile: resolvedToken.tokenFile,
    // 8-1b（§4.4.5）：server.close() 之后 closeAllConnections()——SSE 长连接与 keep-alive 空闲连接随关停断开，
    // close 回调不再等待它们（Node ≥18.2；engines.node >=22）；回合子进程 detached，继续执行
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections();
      }),
  };
}

export async function stopPortalServer(handle: PortalHandle): Promise<void> {
  await handle.close();
}

async function handleRequest(
  rt: Runtime,
  repoRoot: string,
  host: string,
  token: string,
  writeCtx: ApiWriteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const port = (req.socket.address() as { port: number }).port;
  const url = new URL(req.url ?? '/', `http://${host}:${port}`);
  const pathname = url.pathname;

  // ① Host 头校验（DNS rebinding 防护，D-44-4）——先于认证与路由
  if (!hostAllowed(req.headers.host, host)) {
    sendJson(res, 403, { ok: false, code: 'host_forbidden', message: `Host 头不被允许：${req.headers.host ?? '(缺失)'}` });
    return;
  }

  if (pathname === '/api' || pathname.startsWith('/api/')) {
    // ② 认证：所有 /api/* 要求 Bearer Token（静态资产豁免——不含数据面，D-44-2）。
    // TASK-128：message 面向最终用户（前端未知码兜底会直显），不得出现 Bearer/Authorization 等
    // 技术概念——机器语义由 code 承载（unauthorized），协议细节留在注释与文档。
    if (!tokenMatches(token, bearerTokenOf(req))) {
      sendJson(res, 401, { ok: false, code: 'unauthorized', message: '访问凭证缺失或已失效' });
      return;
    }
    // ③ POST 强制 application/json（跨站简单请求协议层拒绝，P1-2-②）——先于路由；写面路由（批次 6-3）
    if (req.method === 'POST') {
      const contentType = req.headers['content-type'] ?? '';
      if (!/^application\/json\b/i.test(contentType)) {
        sendJson(res, 415, { ok: false, code: 'unsupported_media_type', message: `POST 仅接受 application/json（收到：${contentType || '(无 Content-Type)'}）` });
        return;
      }
      const raw = await readBody(req);
      if (raw === null) {
        sendJson(res, 413, { ok: false, code: 'payload_too_large', message: '请求体超过 1 MiB 上限' });
        return;
      }
      let body: Record<string, unknown> = {};
      if (raw.length > 0) {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('非对象');
          body = parsed as Record<string, unknown>;
        } catch {
          sendJson(res, 400, { ok: false, code: 'bad_request', message: '请求体不是合法的 JSON 对象' });
          return;
        }
      }
      if (handleApiPost(rt, pathname, body, res, writeCtx)) return;
      sendJson(res, 404, { ok: false, code: 'not_found', message: `未知 API 路由：${req.method} ${pathname}` });
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (handleApiGet(rt, pathname, url.searchParams, res, writeCtx)) return;
      sendJson(res, 404, { ok: false, code: 'not_found', message: `未知 API 路由：${req.method} ${pathname}` });
      return;
    }
    sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: `不支持的方法：${req.method}` });
    return;
  }

  // ④ 静态面（Token 豁免——静态资产不含数据面）
  if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(repoRoot, pathname, res);
    return;
  }
  sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: `不支持的方法：${req.method}` });
}

/** 请求体读取（上限 1 MiB；超限丢弃并返回 null → 413） */
function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c: Buffer) => {
      total += c.length;
      if (total > 1024 * 1024) {
        req.removeAllListeners('data');
        resolve(null);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}
