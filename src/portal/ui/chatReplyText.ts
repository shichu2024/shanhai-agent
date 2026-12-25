// 第八阶段批次 8-2（设计 V0.3a §4.5；TASK-436；TASK-480 自 chatData.ts 拆出）：回复文本纯函数——
//   回复围栏切分、失败 / 取消说明去技术化。

import { CHAT_COPY } from './chatData.js';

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

const FAILURE_TEXT_BY_CLASS: ReadonlyArray<[string, string]> = [
  ['Model', CHAT_COPY.failureModel],
  ['Tool', CHAT_COPY.failureTool],
  ['Policy', CHAT_COPY.failurePolicy],
  ['Runtime', CHAT_COPY.failureRuntime],
  ['Output', CHAT_COPY.failureOutput],
  ['Input', CHAT_COPY.failureInput],
  ['Spec', CHAT_COPY.failureSpec],
];

const CANCEL_TEXT: Readonly<Record<string, string>> = {
  user: CHAT_COPY.cancelUser,
  approval_denied: CHAT_COPY.cancelApprovalDenied,
  approval_timeout: CHAT_COPY.cancelApprovalTimeout,
  abort: CHAT_COPY.cancelAbort,
  superseded: CHAT_COPY.cancelSuperseded,
  internal_cleanup: CHAT_COPY.cancelInternalCleanup,
};

/** 失败说明（§4.5）：按 terminalFailureClass 去技术化；取消原因优先（已取消回合不谈失败类别）；无失败 → 空串 */
export function failureText(terminalFailureClass: string | null, cancelReason: string | null): string {
  if (cancelReason !== null) return CANCEL_TEXT[cancelReason] ??`${CHAT_COPY.cancelledPrefix}（${cancelReason}）`;
  if (terminalFailureClass === null) return '';
  const cls = terminalFailureClass.split('(')[0] as string; // split 至少返回一段
  const hit = FAILURE_TEXT_BY_CLASS.find(([prefix]) => cls === prefix);
  return hit === undefined ? CHAT_COPY.failureUnknown : hit[1];
}

/** 自有属性查表（8G D-1，TASK-483）：键取自服务端字符串，不沿原型链取值——「constructor」「toString」这类键不得命中 */
function ownText(table: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * 失败卡片说明（8G D-1，TASK-483；返修 R1）：卡片专用的类别短语（CHAT_COPY.failureCardClass）+ 至多一层括号内的具体说明
 * （子类去技术化对照；说明与类别短语是同一件事时不再附加）。类别短语不预设具体原因，也不复用时间线的类别文案。
 * 子类未登记 / 无子类 / 类别写法畸形 → 只给类别短语（不虚构说明、不露出原始标识）；未知类别 → 「回合执行失败」；
 * 取消原因优先于失败类别、没有失败为空串，这两点与 failureText 相同。时间线标记仍用 failureText（只给原类别文案），口径不变。
 */
export function failureExplanation(terminalFailureClass: string | null, cancelReason: string | null): string {
  if (cancelReason !== null) return failureText(terminalFailureClass, cancelReason);
  if (terminalFailureClass === null) return '';
  const base = ownText(CHAT_COPY.failureCardClass, terminalFailureClass.split('(')[0] as string); // split 至少返回一段
  if (base === undefined) return CHAT_COPY.failureUnknown;
  const open = terminalFailureClass.indexOf('(');
  const close = terminalFailureClass.lastIndexOf(')');
  if (open < 0 || close <= open + 1) return base;
  const sub = ownText(CHAT_COPY.failureSub, terminalFailureClass.slice(open + 1, close));
  return sub === undefined || sub === '' ? base : `${base}（${sub}）`;
}
