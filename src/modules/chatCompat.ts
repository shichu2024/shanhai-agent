// 第八阶段批次 8B-1a（设计 V0.3a §12.1 / §12.3；TASK-452）：对话形态判定 + @ 前缀解析——门户服务面的单一实现（纯函数、零依赖）。
//   chatCompatible：输入契约必填 message（string）∧ 输出契约必填 reply（string）——会话 Agent 候选、参与者端点、@ 校验共用同一判定，
//   不在各处各写一份。@ 解析：仅消息开头的 `@agent-id`（小写字母开头，字母 / 数字 / 连字符，2–64 字符，后面不能再接 ID 字符或其它单词字符）；
//   空正文由受理侧判无效（本函数只负责切分）。
//   结束判据不用 `\b`：连字符与空白都是非单词字符，二者之间没有词边界，合法的尾连字符 ID（如 `agent-`，specValidator 的 agentId 规则允许）
//   会被回退解析成 `agent`，任务建给错误的 Agent（TASK-452 反方 P1-①）。否定前瞻保证 ID 尽量长地整体命中。
//   前瞻在裁决口径 `(?![a-z0-9-])` 之上另排除 `_` 与大写字母：否则 `@chat_b 你好` 会被切成 `@chat` + `_b 你好`，
//   把含非法字符的 ID 误路由给另一个 Agent；排除后这类输入整体不算 @（与修订前一致）。

/** @ 解析正则源文本（测试钉死口径：^@([a-z][a-z0-9-]{1,63})(?![A-Za-z0-9_-])） */
export const MENTION_SOURCE = '^@([a-z][a-z0-9-]{1,63})(?![A-Za-z0-9_-])';

const MENTION_PATTERN = new RegExp(MENTION_SOURCE);

function requiredStringField(contract: unknown, field: string): boolean {
  if (contract === null || typeof contract !== 'object' || Array.isArray(contract)) return false;
  const c = contract as { type?: unknown; properties?: unknown; required?: unknown };
  if (c.type !== 'object') return false;
  const properties = c.properties;
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) return false;
  const fieldDef = (properties as Record<string, unknown>)[field];
  if (fieldDef === null || typeof fieldDef !== 'object' || Array.isArray(fieldDef)) return false;
  if ((fieldDef as { type?: unknown }).type !== 'string') return false;
  return Array.isArray(c.required) && c.required.includes(field);
}

/** 对话形态：输入契约必填 message(string) ∧ 输出契约必填 reply(string) */
export function isChatCompatible(inputContract: unknown, outputContract: unknown): boolean {
  return requiredStringField(inputContract, 'message') && requiredStringField(outputContract, 'reply');
}

export interface MentionParse {
  /** 被点 Agent（消息开头无合法 @ 前缀 = null） */
  agentId: string | null;
  /** 去掉 @ 前缀后的正文（前缀后的空白一并去掉；无前缀 = 原文） */
  body: string;
}

/** 解析消息开头的 @ 前缀 */
export function parseMention(message: string): MentionParse {
  const match = MENTION_PATTERN.exec(message);
  if (match === null) return { agentId: null, body: message };
  return { agentId: match[1], body: message.slice(match[0].length).replace(/^\s+/, '') };
}
