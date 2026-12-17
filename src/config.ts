import { existsSync, readFileSync } from 'node:fs';
import { AnthropicProvider } from './providers/anthropic.js';
import { DemoChatProvider } from './providers/demoChat.js';
import type { ModelProvider } from './providers/types.js';
import { defaultRedactionPolicy, type RedactionPolicy, type RedactionRule } from './modules/redaction.js';
import { escapeControlChars } from './scripts/releaseScan.js';

// T3 发布安全（A5 §4）：仓库只留 config.example 模板；密钥一律环境变量注入；
// ModelGateway 无配置即拒绝启动（fail-fast，不降级运行）。
// v1.1（A6 §8，D-11）：redactionPolicy 为运行时配置（平台层，不进 Spec）；缺省 = 默认规则集。
// 第八阶段 8-3（设计 V0.3a §4.3.2；TASK-438）：providers.demo（零密钥演示提供方）与 providers.anthropic 互斥；
// chat.*（默认对话 Agent / 历史轮数）为门户对话入口的可选配置。

export interface RuntimeConfig {
  provider: {
    /** anthropic = 生产提供方（baseUrl / authToken 必填）；demo = 演示提供方（8-3，baseUrl / authToken 为空串） */
    name: 'anthropic' | 'demo';
    baseUrl: string;
    authToken: string;
    models: string[]; // 运行时模型白名单（注册准入 ⊆ 校验依据）
  };
  redaction: RedactionPolicy; // 管道不可削（空规则集仍过管道）；配置文件的 rules 只增不减（TASK-405），程序化注入面的规则集内容可裁
  /** 第八阶段 8-3（§4.3.2）：门户对话入口配置——agentId 缺省 null（由门户 bootstrap 回落 / 用户显式选择）；historyTurns 缺省 3、上限 10 */
  chat: { agentId: string | null; historyTurns: number };
  /** 批次三（§4.5-4，D-25）：演进治理运行时配置（平台层，不进 Spec） */
  evolution?: { dismissCooldownDays?: number }; // dismiss 冷却窗天数；缺省 7
  /** 第四阶段批次一（§4.2）：MCP server 配置段（平台层；首期 stdio，http/sse 字段位预留） */
  mcpServers?: Record<string, import('./mcp/client.js').McpServerConfig>;
  /** 第四阶段批次二（§4.3-4 / F-10-④）：MCP 结果超长截断上限（字符；缺省 20000） */
  mcp?: { resultMaxChars?: number };
  /** 第六阶段批次一（§4.1 / D-49）：山海门户可选节——缺省禁用（不启动、不影响任何既有行为）；非法值 fail-fast */
  portal?: { host?: string; port?: number; operatorId?: string; token?: string };
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * 配置解析：config 文件承载非秘密部分（baseUrl、白名单），密钥仅从环境变量读取。
 * 查找次序：SHANHAI_CONFIG 环境变量指定的路径 → ./config.local.json（唯一回退；D-26：config.json 回退从未生效，退化三元已删）。
 */
export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const configPath = env.SHANHAI_CONFIG ?? 'config.local.json';
  if (!existsSync(configPath)) {
    throw new ConfigError(
      `未找到配置文件（${configPath}）。T3 发布安全规则：无配置即拒绝启动——请复制 config.example.json 为 config.local.json 并通过环境变量注入密钥。`,
    );
  }
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as {
    providers?: Record<string, { baseUrl?: string; authTokenEnv?: string; models?: string[] }>;
    redaction?: { rules?: unknown }; // rules 形状由 mergeLocalRedactionRules 判定；scope 为已删除装饰字段：该字段被忽略（§4.7-1，条目本身仍被接受）
    evolution?: { dismissCooldownDays?: number };
    mcpServers?: Record<string, { transport?: string; command?: string; args?: string[]; envRefs?: Record<string, string> }>;
    mcp?: { resultMaxChars?: number };
    portal?: { host?: string; port?: number; operatorId?: string; token?: string };
    chat?: { agentId?: unknown; historyTurns?: unknown };
  };
  const anthropic = raw.providers?.anthropic;
  const demo = raw.providers?.demo;
  if (anthropic !== undefined && demo !== undefined) {
    throw new ConfigError('配置非法：providers.anthropic 与 providers.demo 不得同时配置（演示提供方与生产提供方互斥，不自动回落）——fail-fast 拒绝启动（8-3）');
  }
  if (demo !== undefined) {
    if (!Array.isArray(demo.models) || demo.models.length === 0) {
      throw new ConfigError('配置不完整：providers.demo.models 白名单为空或非数组（A5 §4-2 fail-fast）');
    }
    const chat = parseChatSection(raw.chat);
    return {
      provider: { name: 'demo', baseUrl: '', authToken: '', models: demo.models },
      redaction: mergeLocalRedactionRules(raw.redaction?.rules),
      evolution: parseEvolution(raw.evolution),
      mcpServers: parseMcpServers(raw.mcpServers),
      mcp: parseMcpSection(raw.mcp),
      portal: parsePortalSection(raw.portal),
      chat,
    };
  }
  if (!anthropic?.baseUrl) {
    throw new ConfigError('配置不完整：providers.anthropic.baseUrl 缺失（ModelGateway 无配置即拒绝启动，A5 §4-2）');
  }
  assertProviderBaseUrl(anthropic.baseUrl);
  const token = anthropic.authTokenEnv ? env[anthropic.authTokenEnv] : undefined;
  if (!token) {
    throw new ConfigError(
      `配置不完整：环境变量 ${anthropic.authTokenEnv ?? '(authTokenEnv 未配置)'} 缺失（T3：密钥仅环境变量注入，仓库/发布物只留占位）`,
    );
  }
  if (!anthropic.models || anthropic.models.length === 0) {
    throw new ConfigError('配置不完整：providers.anthropic.models 白名单为空（A5 §4-2 fail-fast）');
  }
  const redaction = mergeLocalRedactionRules(raw.redaction?.rules);
  return {
    provider: { name: 'anthropic', baseUrl: anthropic.baseUrl, authToken: token, models: anthropic.models },
    redaction,
    evolution: parseEvolution(raw.evolution),
    mcpServers: parseMcpServers(raw.mcpServers),
    mcp: parseMcpSection(raw.mcp),
    portal: parsePortalSection(raw.portal),
    chat: parseChatSection(raw.chat),
  };
}

/** 第八阶段 8-3（§4.3.2）：chat 节解析——agentId 非空字符串（缺省 null）；historyTurns 为 1-10 的整数（缺省 3），非法值 fail-fast */
function parseEvolution(section: { dismissCooldownDays?: number } | undefined): { dismissCooldownDays?: number } | undefined {
  return section?.dismissCooldownDays !== undefined && Number.isFinite(section.dismissCooldownDays) && section.dismissCooldownDays >= 0
    ? { dismissCooldownDays: section.dismissCooldownDays }
    : undefined;
}

export const CHAT_HISTORY_TURNS_DEFAULT = 3;
export const CHAT_HISTORY_TURNS_MAX = 10;

function parseChatSection(section: { agentId?: unknown; historyTurns?: unknown } | undefined): { agentId: string | null; historyTurns: number } {
  const raw = section ?? {};
  if (raw.agentId !== undefined && (typeof raw.agentId !== 'string' || raw.agentId.length === 0)) {
    throw new ConfigError(`配置非法：chat.agentId 必须为非空字符串（收到类型：${typeof raw.agentId}）——fail-fast 拒绝启动（8-3）`);
  }
  const turns = raw.historyTurns ?? CHAT_HISTORY_TURNS_DEFAULT;
  if (typeof turns !== 'number' || !Number.isInteger(turns) || turns < 1 || turns > CHAT_HISTORY_TURNS_MAX) {
    throw new ConfigError(`配置非法：chat.historyTurns 必须为 1-${CHAT_HISTORY_TURNS_MAX} 的整数（收到：${typeof turns === 'number' ? String(turns) : typeof turns}）——fail-fast 拒绝启动（8-3）`);
  }
  return { agentId: raw.agentId === undefined ? null : raw.agentId, historyTurns: turns };
}

/** TASK-405（T3 终审延后主项）：配置文件的 redaction.rules 只增不减——与默认规则集追加合并（按 ruleId 去重）。
 *  修前：raw.redaction.rules 存在即整体替换默认规则集——照抄配置模板（仅 email 一条）的运行时只剩 email 规则，
 *  默认密钥族（当时的全部密钥规则）在 Trace / 库 / 记忆内不脱敏（F-07「本地配置静默削弱」的运行时同型，与「脱敏管道不可削」冲突）。
 *  契约：
 *  - 结果 = 默认规则集 + 本地新增条目（默认在前）；本地无法删减默认密钥族；
 *  - 本地条目与默认集 ruleId 相同 → 丢弃并 stderr 告警（默认优先：防借同 ID 换 pattern 削弱；要收紧请用新 ruleId 追加）；
 *  - ruleId 在本地条目之间重复 → 保留首个并 stderr 告警；
 *  - rules: [] → 仅默认规则集，stderr 告警一次（空规则集不再生效）；
 *  - 有追加时 stderr 输出一行「本地 redaction 追加 N 条」及各 ruleId；零追加且无丢弃时不输出（同 F-07「只在产生实际影响时输出」）；
 *  - rules 省略或为 null → 视同省略，默认规则集、零输出；rules 不是数组 → ConfigError 拒绝启动（fail-fast，不降级运行——返修 R1）；
 *  - 条目形状非法（缺 ruleId / pattern、非对象）静默过滤、非法正则运行期跳过——既有处理不动（fail-fast 另案评估）。
 *  作用域仅配置文件路径：程序化注入 RuntimeOptions.redaction 与各模块构造函数缺省规则集不变（测试 / 嵌入方的代码级注入）。 */
function isRedactionRuleEntry(value: unknown): value is { ruleId: string; pattern: string } {
  if (value === null || typeof value !== 'object') return false;
  const { ruleId, pattern } = value as { ruleId?: unknown; pattern?: unknown };
  return typeof ruleId === 'string' && typeof pattern === 'string';
}

function mergeLocalRedactionRules(local: unknown): RedactionPolicy {
  const defaults = defaultRedactionPolicy();
  if (local === undefined || local === null) return defaults;
  const warn = (line: string): void => console.error(line);
  if (!Array.isArray(local)) {
    // 返修 R1（决策官裁决）：畸形节 fail-fast，不降级运行——与同文件 providers / portal / mcpServers 先例同构
    //（告警降级会丢掉操作者想追加的那一族，属相对修前 TypeError 拒绝启动的放宽）
    throw new ConfigError(
      `配置非法：redaction.rules 必须为数组（收到类型：${typeof local}）——fail-fast 拒绝启动；省略 rules 或置 null 即默认规则集`,
    );
  }
  if (local.length === 0) warn('配置告警：redaction.rules 为空数组——空规则集不再生效（脱敏规则只增不减，按默认规则集运行）');
  const defaultIds = new Set(defaults.rules.map((r) => r.ruleId));
  const appended: RedactionRule[] = [];
  const appendedIds = new Set<string>();
  for (const entry of local as unknown[]) {
    if (!isRedactionRuleEntry(entry)) continue;
    if (defaultIds.has(entry.ruleId)) {
      warn(`配置告警：本地 redaction.rules 中 ruleId「${escapeControlChars(entry.ruleId)}」与默认规则集同名——该本地条目不生效（默认优先，防借同 ID 换 pattern 削弱脱敏；要收紧请用新 ruleId 追加）`);
      continue;
    }
    if (appendedIds.has(entry.ruleId)) {
      warn(`配置告警：本地 redaction.rules 中 ruleId「${escapeControlChars(entry.ruleId)}」重复——保留首个条目，后续同 ID 条目不生效`);
      continue;
    }
    appendedIds.add(entry.ruleId);
    appended.push({ ruleId: entry.ruleId, pattern: entry.pattern });
  }
  if (appended.length > 0) {
    warn(`配置：本地 redaction 追加 ${appended.length} 条：${appended.map((a) => escapeControlChars(a.ruleId)).join('、')}`);
  }
  return appended.length > 0 ? { rules: [...defaults.rules, ...appended] } : defaults;
}

/** 第六阶段批次一（§4.1 / D-49）：portal 节解析——可选节缺省禁用；非法值 fail-fast（对齐 parseMcpSection 先例）；
 *  零迁移（纯运行时配置，无数据面变更）。 */
function parsePortalSection(
  section: { host?: string; port?: number; operatorId?: string; token?: string } | undefined,
): { host?: string; port?: number; operatorId?: string; token?: string } | undefined {
  if (!section || Object.keys(section).length === 0) return undefined;
  if (section.port !== undefined) {
    const v = section.port;
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < 1 || v > 65535) {
      throw new ConfigError(
        `配置非法：portal.port 必须为 1-65535 的整数（收到：${typeof v === 'number' ? String(v) : typeof v}）——fail-fast 拒绝启动（D-49）`,
      );
    }
  }
  for (const key of ['host', 'operatorId', 'token'] as const) {
    const v = section[key];
    if (v === undefined) continue;
    if (typeof v !== 'string' || v.length === 0) {
      throw new ConfigError(`配置非法：portal.${key} 必须为非空字符串（收到类型：${typeof v}）——fail-fast 拒绝启动（D-49）`);
    }
  }
  return {
    ...(section.host !== undefined ? { host: section.host } : {}),
    ...(section.port !== undefined ? { port: section.port } : {}),
    ...(section.operatorId !== undefined ? { operatorId: section.operatorId } : {}),
    ...(section.token !== undefined ? { token: section.token } : {}),
  };
}

/** 批次四（P3-2 随批携带）：mcp.resultMaxChars 非法值（≤0 / 非数字）fail-fast 结构化报错——
 *  与 D-29 envRefs 解析 fail-fast 语义对齐（原批次二为静默回退缺省，行为变更属预期演进） */
function parseMcpSection(section: { resultMaxChars?: number } | undefined): { resultMaxChars?: number } | undefined {
  if (!section || section.resultMaxChars === undefined) return undefined;
  const v = section.resultMaxChars;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
    throw new ConfigError(
      `配置非法：mcp.resultMaxChars 必须为正数字（收到：${typeof v === 'number' ? String(v) : typeof v}）——fail-fast 拒绝启动，不静默回退缺省（P3-2，与 D-29 envRefs 解析语义对齐）`,
    );
  }
  return { resultMaxChars: Math.floor(v) };
}

/** 第四阶段批次一（§4.2）：mcpServers 段解析——transport 限 stdio（http/sse 字段位预留本期拒绝） */
function parseMcpServers(
  section: Record<string, { transport?: string; command?: string; args?: string[]; envRefs?: Record<string, string> }> | undefined,
): Record<string, import('./mcp/client.js').McpServerConfig> | undefined {
  if (!section || Object.keys(section).length === 0) return undefined;
  const result: Record<string, import('./mcp/client.js').McpServerConfig> = {};
  for (const [name, cfg] of Object.entries(section)) {
    if (name.startsWith('$')) continue; // 模板注释键（config.example.json 惯例）
    const transport = cfg.transport ?? 'stdio';
    if (transport !== 'stdio') {
      throw new ConfigError(`mcpServers.${name}.transport=${transport} 本期仅支持 stdio（http/sse 为字段位预留，§4.2）`);
    }
    result[name] = { transport: 'stdio', command: cfg.command, args: cfg.args, envRefs: cfg.envRefs };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** 回环主机名：localhost / 127.0.0.0/8（URL 解析对整数 / 十六进制 / 缩写形态已归一为点分十进制）/ [::1] */
const LOOPBACK_IPV4 = /^127(?:\.\d{1,3}){3}$/;

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || LOOPBACK_IPV4.test(hostname);
}

/** TASK-400 F-08：Provider 端点协议闸——非 https: 的 baseUrl 在配置加载时 fail-fast（文案面向用户）。
 *  明文 http 会让凭据头（x-api-key / authorization）与对话内容在链路上明文传输；
 *  仅回环主机名的 http:// 端点放行（本地推理端点与既有测试夹具的合法形态）。 */
function assertProviderBaseUrl(baseUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ConfigError(
      '配置非法：providers.anthropic.baseUrl 不是合法 URL（须形如 https://<主机>[/<路径>]）——fail-fast 拒绝启动（F-08）',
    );
  }
  if (parsed.protocol === 'https:') return;
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) return;
  throw new ConfigError(
    `配置非法：providers.anthropic.baseUrl 须为 https:// 端点（收到 ${parsed.protocol}//${parsed.host || '（无主机）'}）`
      + '——明文 http 会使凭据头与对话内容明文传输；仅回环主机名（localhost / 127.0.0.0/8 / [::1]）的 http:// 端点放行（本地推理端点）。'
      + 'fail-fast 拒绝启动（F-08）',
  );
}

export function buildProviderFromConfig(config: RuntimeConfig): ModelProvider {
  // 8-3：demo = 演示提供方（无端点 / 无密钥）；其余一律生产提供方——演示配置永不回落到生产提供方，反之亦然
  return config.provider.name === 'demo'
    ? new DemoChatProvider()
    : new AnthropicProvider({ baseUrl: config.provider.baseUrl, authToken: config.provider.authToken });
}

/** 8-3：门户 bootstrap.provider 的来源——name 随配置，demo 仅在 providers.demo 配置下为 true */
export function chatProviderOf(config: RuntimeConfig): { name: string; demo: boolean } {
  return { name: config.provider.name, demo: config.provider.name === 'demo' };
}

export function modelWhitelistOf(config: RuntimeConfig): ReadonlySet<string> {
  return new Set(config.provider.models);
}
