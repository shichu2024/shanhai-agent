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
