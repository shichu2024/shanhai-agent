import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync, unlinkSync, fstatSync } from 'node:fs';
import path from 'node:path';

// 第六阶段批次三（§4.3 / D-46 / P2-2 / P2-3 / P3-3）：resume 执行面——detached 子进程 spawn + 日志落盘 + 存活查询。
// 语义 ≡ CLI `task run --resume <id> --resumed-by manual-resume --no-recover`：门户不执行任务主体，
// 只以同一命令行 spawn 独立 CLI 进程（入口 = path.resolve(process.argv[1])，复用 cli.ts approve-spawn 先例，
// 开发态/安装态同构）；Windows 平台事实：node 直启（process.execPath），不可 spawn .cmd。
// 第八阶段批次 8-1a（设计 V0.3 §4.3.4 步骤 2–3 / A-18；TASK-424）：spawnResume 泛化为 spawnRun(taskId, by, { resume })——
// run 形态供 ChatService 拉起对话回合；两形态恒带 `--no-recover`（D-46 口径 = 执行语义同构，恢复豁免为允许差异）；
// spawn 环境剔除门户 Token（大小写不敏感，沿 mcp/client.ts MCP_ENV_DENY_KEYS 口径）。
// 门户进程内唯一运行时登记 = 日志文件索引（内存 map + 文件系统真源，§6 状态）。

/** 结构化错误（taskId 白名单违规等 → errormap 400） */
export class ResumeError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'ResumeError';
  }
}

/** taskId 白名单（P2-3）：防路径注入——首字符字母数字，限定 [A-Za-z0-9._-]，长度 ≤128 */
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isTaskIdSafe(taskId: string): boolean {
  return TASK_ID_RE.test(taskId);
}

function requireSafeTaskId(taskId: string): string {
  if (!isTaskIdSafe(taskId)) {
    throw new ResumeError(`taskId 含非法字符（白名单 [A-Za-z0-9._-]，收到：${taskId}）`, 'invalid_task_id');
  }
  return taskId;
}

/** CLI 入口解析（P2-2）：path.resolve(process.argv[1])——ts 直跑/dist 安装两形态同构 */
export function defaultCliEntry(): string {
  return path.resolve(process.argv[1] ?? 'dist/cli.js');
}

/** 8-1a：回合 / 续跑子进程恒带的启动旗标——只做内置工具登记、跳过崩溃恢复扫描（§4.3.4 步骤 3） */
const NO_RECOVER_FLAG = '--no-recover';

/**
 * 子进程 spawn 参数单一出口：[...execArgv, cliEntry, 'task','run', ...tail, '--no-recover']。
 * execArgv 缺省空数组（dist 形态行为不变）；开发态（tsx 直跑）传 process.execArgv 复现装载旗标。
 */
function buildSpawnArgs(opts: { cliEntry?: string; execArgv?: string[] }, tail: string[]): string[] {
  return [...(opts.execArgv ?? []), opts.cliEntry ?? defaultCliEntry(), 'task', 'run', ...tail, NO_RECOVER_FLAG];
}

/**
 * resume 子进程 spawn 参数单一构造（批次 6-4 P3-① 收口：CLI `approval approve` 前台
 * spawn 与门户 ResumeService detached spawn 复用同一构造——execArgv 透传先例固化）。
 * 参数序 = [...execArgv, cliEntry, 'task','run','--resume',taskId,'--resumed-by',resumedBy,'--by',by,'--no-recover']
 * （8-1a 决策官明裁：恒追加 --no-recover；受益路径 = 审批页「续跑」/ CLI `approval approve` / 门户 resume 端点）。
 */
export function buildResumeSpawnArgs(
  taskId: string,
  resumedBy: string,
  by: string,
  opts: { cliEntry?: string; execArgv?: string[] } = {},
): string[] {
  return buildSpawnArgs(opts, ['--resume', taskId, '--resumed-by', resumedBy, '--by', by]);
}

/**
 * 8-1a run 形态（对话回合首次执行）参数构造：
 * 参数序 = [...execArgv, cliEntry, 'task','run',taskId,'--strategy','native','--by',by,'--no-recover']。
 */
export function buildRunSpawnArgs(taskId: string, by: string, opts: { cliEntry?: string; execArgv?: string[] } = {}): string[] {
  return buildSpawnArgs(opts, [taskId, '--strategy', 'native', '--by', by]);
}

/** 8-1a（A-18）：子进程环境永不继承的键——门户 Token 是操作者会话凭据，回合 / 续跑子进程不得持有。
 *  各层自持清单（mcp/client.ts 的 MCP_ENV_DENY_KEYS 为其私有先例，不跨层复用私有函数）。 */
const SPAWN_ENV_DENY_KEYS: readonly string[] = ['SHANHAI_PORTAL_TOKEN'];

/**
 * 子进程环境（8-1a）：整体展开父环境后钉 SHANHAI_DATA_DIR（子 CLI 打开同一库），
 * 再剔除 SPAWN_ENV_DENY_KEYS（键比较大小写不敏感）；其余键原样保留，入参对象不被修改。
 */
export function spawnChildEnv(base: NodeJS.ProcessEnv, dataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, SHANHAI_DATA_DIR: dataDir };
  for (const key of Object.keys(env)) {
    if (SPAWN_ENV_DENY_KEYS.includes(key.toUpperCase())) delete env[key];
  }
  return env;
}

/** P3-1（批次 6-4 收口）：resume 日志保留天数——超龄惰性清理（spawn 触发；取舍见 cleanupOldLogs） */
export const RESUME_LOG_MAX_AGE_DAYS = 7;

/** P3-1（批次 6-4 收口）：readLog 读取上限（字节）——超限只读末尾并标注（预算保护，防超大日志拖垮门户） */
export const RESUME_LOG_MAX_READ_BYTES = 256 * 1024;

/**
 * P3-1 超龄日志惰性清理：仅在 spawn 写路径触发（每次 spawn 扫描 logs 目录，
 * unlink mtime 早于 7 天前的 resume-*.log）。取舍成文：不在 readLog 读路径清理
 * （读路径零副作用），不设后台定时器（D-42 零后台定时器纪律）——门户长期无 resume
 * 操作时旧日志留存，由下一次 spawn 一并回收。删除失败跳过（不阻塞 resume 主流程）。
 */
function cleanupOldLogs(dir: string, now = Date.now()): void {
  if (!existsSync(dir)) return;
  const cutoff = now - RESUME_LOG_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  for (const f of readdirSync(dir)) {
    if (!/^resume-.+\.log$/.test(f)) continue;
    const resolved = path.resolve(dir, f);
    try {
      if (statSync(resolved).mtimeMs < cutoff) unlinkSync(resolved);
    } catch {
      continue; // 竞态/权限等：跳过该候选（清理是尽力而为，不阻塞 resume）
    }
  }
}

export interface ResumeSpawnResult {
  pid: number;
  logFile: string;
}

/** 8-1a：spawnRun 的完整结果——另带子进程句柄（调用方挂 exit / error 做槽位收尾与内部清理） */
export interface SpawnedRun extends ResumeSpawnResult {
  child: ChildProcess;
}

/** 8-1a：spawn 形态——resume: false = 首次执行；resume: true = 续跑（resumedBy 缺省 manual-resume） */
export interface SpawnRunOptions {
  resume: boolean;
  resumedBy?: 'approve-spawn' | 'manual-resume';
}

interface ResumeRecord {
  pid: number;
  logFile: string;
  startedAt: string;
}

export interface ResumeServiceOptions {
  dataDir: string;
  repoRoot: string;
  /** CLI 入口（缺省 defaultCliEntry()；测试可注入夹具脚本） */
  cliEntry?: string;
  /** 可执行（缺省 process.execPath——node 直启，Windows 不经 .cmd） */
  execPath?: string;
  /** Node 装载旗标（缺省 process.execArgv；测试可注入）——开发态（tsx 直跑）复现本进程装载器，dist 态为空数组 */
  execArgv?: string[];
}

/**
 * P3-1：带上限的尾部读取——文件 ≤ 上限全文返回（truncated=false）；超限只读末尾
 * RESUME_LOG_MAX_READ_BYTES 字节（尾部=最新输出），内容前置标注行（truncated=true）。
 * 经 openSync/readSync 按偏移读，不整读超大文件。
 */
function readLogTail(file: string): { content: string; truncated: boolean } {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size <= RESUME_LOG_MAX_READ_BYTES) {
      const buf = Buffer.alloc(size);
      readSync(fd, buf, 0, size, 0);
      return { content: buf.toString('utf8'), truncated: false };
    }
    const buf = Buffer.alloc(RESUME_LOG_MAX_READ_BYTES);
    readSync(fd, buf, 0, RESUME_LOG_MAX_READ_BYTES, size - RESUME_LOG_MAX_READ_BYTES);
    const note =
      `[... 日志超过读取上限 ${RESUME_LOG_MAX_READ_BYTES} 字节（全文 ${size} 字节），` +
      `已截断仅保留末尾 ${RESUME_LOG_MAX_READ_BYTES} 字节；截断为字节级，首字符可能为替换符 ...]\n`;
    return { content: note + buf.toString('utf8'), truncated: true };
  } finally {
    closeSync(fd);
  }
}

export class ResumeService {
  private readonly entries = new Map<string, ResumeRecord>();

  constructor(private readonly opts: ResumeServiceOptions) {}

  /** 日志目录：data/portal/logs（与门户 Token 同级；不落业务数据，§3-5） */
  logsDir(): string {
    return path.join(this.opts.dataDir, 'portal', 'logs');
  }

  /**
   * detached spawn 续跑子进程（HTTP 不阻塞，§4.3）——既有调用方行为不变：
   * 返回 { pid, logFile }；内部经 spawnRun({ resume: true, resumedBy: 'manual-resume' })。
   */
  spawnResume(taskId: string, by: string): ResumeSpawnResult {
    const { pid, logFile } = this.spawnRun(taskId, by, { resume: true, resumedBy: 'manual-resume' });
    return { pid, logFile };
  }

  /**
   * 8-1a：detached spawn 泛化入口——run（对话回合首次执行）/ resume（续跑）两形态同一机制：
   * stdio 重定向到 resume-<taskId>-<hrtime>.log；env 钉 SHANHAI_DATA_DIR 且不继承门户 Token（spawnChildEnv）；
   * cwd=repoRoot（子 CLI 的 repoRoot 语义与门户进程一致）。unref——子进程生命周期独立于门户。
   * 入口 = path.resolve(process.argv[1])（D-46/P2-2）；spawn 透传本进程 execArgv——
   * dist 形态为空数组（行为不变）；开发态（tsx 直跑）argv[1] 为 .ts 脚本，须复现本进程装载旗标方可执行
   * （Windows 假设 8 实测结论，node 直启不经 .cmd；零新依赖——旗标来自当前进程自身）。
   * 返回子进程句柄：调用方（ChatService）据 exit / error 收尾；本类自留的 error 监听维持「spawn 失败不抛、日志留空可查」。
   */
  spawnRun(taskId: string, by: string, runOpts: SpawnRunOptions): SpawnedRun {
    requireSafeTaskId(taskId);
    const dir = this.logsDir();
    mkdirSync(dir, { recursive: true });
    cleanupOldLogs(dir); // P3-1：写路径惰性清理（7 天保留；读路径零副作用）
    const logFile = path.join(dir, `resume-${taskId}-${process.hrtime.bigint().toString()}.log`);
    const fd = openSync(logFile, 'a');
    const spawnOpts = { cliEntry: this.opts.cliEntry, execArgv: this.opts.execArgv ?? process.execArgv };
    const args = runOpts.resume
      ? buildResumeSpawnArgs(taskId, runOpts.resumedBy ?? 'manual-resume', by, spawnOpts)
      : buildRunSpawnArgs(taskId, by, spawnOpts);
    let child: ChildProcess;
    try {
      child = spawn(this.opts.execPath ?? process.execPath, args, {
        detached: true,
        stdio: ['ignore', fd, fd],
        cwd: this.opts.repoRoot,
        env: spawnChildEnv(process.env, this.opts.dataDir),
        windowsHide: true,
      });
    } finally {
      closeSync(fd); // 子进程已复制句柄，父进程侧即关
    }
    const record: ResumeRecord = { pid: child.pid ?? -1, logFile, startedAt: new Date().toISOString() };
    this.entries.set(taskId, record); // 同任务多次 resume：最新一次胜出（A-36 重复 resume 语义）
    child.on('error', () => {
      /* spawn 失败：日志文件留空可查；任务状态以库为准（§5.2 失败路径）——调用方经返回句柄另挂 error 做内部清理 */
    });
    return { pid: record.pid, logFile, child };
  }

  /**
   * 最近一次 resume 日志：文件系统为真源，按 mtime 取最新 resume-<taskId>-<ns>.log（P2-3/P3-3——
   * 门户重启后内存 map 为空同样可查，即回落路径与常态同一条代码）；文件名形态精确匹配（尾段纯数字 ns），
   * taskId 相邻前缀任务不串档（t-m 不匹配 resume-t-m-2-9.log）。
   * P3-1（批次 6-4 收口）：读取上限 RESUME_LOG_MAX_READ_BYTES 字节——超限只读末尾（尾部是最新输出），
   * 内容前置标注行并置 truncated=true；截断为字节级，头字节若切在多字节 UTF-8 序列中间会出现替换符（口径成文）。
   * 读路径零副作用（不触发清理）。
   */
  readLog(taskId: string): { logFile: string; content: string; truncated: boolean } | null {
    requireSafeTaskId(taskId);
    const dir = this.logsDir();
    const nameRe = new RegExp(`^resume-${taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d+\\.log$`);
    if (!existsSync(dir)) return null;
    let best: string | null = null;
    let bestMtime = -Infinity;
    for (const f of readdirSync(dir)) {
      if (!nameRe.test(f)) continue;
      const resolved = path.resolve(dir, f);
      if (!resolved.startsWith(dir + path.sep)) continue; // 目录前缀断言（防御性归一化校验）
      try {
        const mtimeMs = statSync(resolved).mtimeMs;
        if (mtimeMs > bestMtime) {
          bestMtime = mtimeMs;
          best = resolved;
        }
      } catch {
        continue; // 竞态删除等：跳过该候选
      }
    }
    if (best === null) return null;
    return { logFile: best, ...readLogTail(best) };
  }

  /** 存活查询（前端「已续跑」状态展示）：登记 pid + 日志位置；未登记 → null */
  statusOf(taskId: string): ResumeRecord | null {
    if (!isTaskIdSafe(taskId)) return null;
    return this.entries.get(taskId) ?? null;
  }
}
