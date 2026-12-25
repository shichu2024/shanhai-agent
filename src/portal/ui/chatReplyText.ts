// 第八阶段批次 8-2（设计 V0.3a §4.5；TASK-436；TASK-480 自 chatData.ts 拆出）：回复文本纯函数——
//   回复围栏切分、失败 / 取消说明去技术化。
//   第八阶段 8H（TASK-484）：时间线的失败标记与卡片共用 failureExplanation；只给类别的旧查表与旧文案已删除。

import { CHAT_COPY } from './chatData.js';
import { ownValue } from './lookup.js';

// ---------- 文本 ----------

export interface ReplyBlock {
  kind: 'text' | 'code';
  text: string;
  lang: string;
}

/** 回复切分（§4.5）：纯文本 + 围栏代码块（按 ``` 行切块；围栏行可带语言标注；未闭合围栏按代码块收尾） */
export function splitReplyBlocks(text: string): ReplyBlock[] {
  if (text === '') return [];
  const blocks: ReplyBlock[] = [];
  let lang: string | null = null;
  let buf: string[] = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) {
      if (lang === null) {
        lang = line.slice(3).trim();
        buf = [];
      } else {
        blocks.push({ kind: 'code', text: buf.join('\n'), lang });
        lang = null;
        buf = [];
      }
      continue;
    }
    buf.push(line);
    if (lang === null) {
      blocks.push({ kind: 'text', text: buf.join('\n'), lang: '' });
      buf = [];
    }
  }
  if (lang !== null) blocks.push({ kind: 'code', text: buf.join('\n'), lang });
  return blocks;
}

// ---------- 失败 / 取消说明 ----------

const CANCEL_TEXT: Readonly<Record<string, string>> = {
  user: CHAT_COPY.cancelUser,
  approval_denied: CHAT_COPY.cancelApprovalDenied,
  approval_timeout: CHAT_COPY.cancelApprovalTimeout,
  abort: CHAT_COPY.cancelAbort,
  superseded: CHAT_COPY.cancelSuperseded,
  internal_cleanup: CHAT_COPY.cancelInternalCleanup,
};

/** 取消说明（§4.5）：按取消原因去技术化；未登记的原因 → 「已取消（原因）」。时间线的取消标记与已取消回合 / 子任务的卡片共用 */
export function cancelText(cancelReason: string): string {
  return ownValue(CANCEL_TEXT, cancelReason) ?? `${CHAT_COPY.cancelledPrefix}（${cancelReason}）`;
}

/**
 * 失败说明（8G D-1，TASK-483；返修 R1）：类别短语（CHAT_COPY.failureCardClass）+ 至多一层括号内的具体说明
 * （子类去技术化对照；说明与类别短语是同一件事时不再附加）。类别短语不预设具体原因。
 * 子类未登记 / 无子类 / 类别写法畸形 → 只给类别短语（不虚构说明、不露出原始标识）；未知类别 → 「回合执行失败」；
 * 取消原因优先于失败类别、没有失败为空串。回合卡片、发言卡片与时间线的失败标记共用这一份说明（时间线标记自 8H / TASK-484 起）。
 */
export function failureExplanation(terminalFailureClass: string | null, cancelReason: string | null): string {
  if (cancelReason !== null) return cancelText(cancelReason);
  if (terminalFailureClass === null) return '';
  const base = ownValue(CHAT_COPY.failureCardClass, terminalFailureClass.split('(')[0] as string); // split 至少返回一段
  if (base === undefined) return CHAT_COPY.failureUnknown;
  const open = terminalFailureClass.indexOf('(');
  const close = terminalFailureClass.lastIndexOf(')');
  if (open < 0 || close <= open + 1) return base;
  const sub = ownValue(CHAT_COPY.failureSub, terminalFailureClass.slice(open + 1, close));
  return sub === undefined || sub === '' ? base : `${base}（${sub}）`;
}
