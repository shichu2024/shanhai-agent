// 抑制指令计数（TASK-489）。纯函数：只看源文本，不读文件。
//
// 三种抑制指令会把类型错误从 tsc 的输出里拿掉，是让基线转绿的另一条路，所以它们同样只减不增。
// 计数口径是源文本匹配：注释、字符串、用例名里写出的指令字面量同样计入（保守方向，多红不少红），
// 与 tests/tempDirRatchet.test.ts 的口径一致——不想被计数，就不要在源文本里原样写出指令。
// 扫描范围是 tsc 检查范围内的全部文件（tests、src、scripts、vitest.config.ts），由 io.ts 取得清单后交给这里。
import { DIRECTIVES, type Directive, type SuppressionCounts } from './baseline.js';

const KIND_TO_DIRECTIVE: Record<string, Directive> = { nocheck: 'tsNocheck', ignore: 'tsIgnore', 'expect-error': 'tsExpectError' };
/**
 * 指令字面量 = 前缀 + 三种后半段之一，按前缀匹配，后面跟别的文字也算。
 * 依据 TypeScript 7.0.2 的实测：注释正文以指令开头就生效，后半段后面直接跟别的文字（ignoreX、ignore-next-line、ignore: 理由）
 * 同样抑制了下一行的错误；行注释、块注释、JSDoc 式块注释都算，指令与错误之间隔一行普通行注释也仍然生效。
 * 这里不区分大小写，比 TypeScript 的识别规则（区分大小写）略宽：宁可多计，不漏计。
 * 本文件的注释与正则字面量都只写到前缀，不会命中计数（前缀后面紧跟的是左括号或空格）。
 */
const DIRECTIVE_TOKEN = /@ts-(nocheck|ignore|expect-error)/gi;

export interface SourceText {
  file: string;
  text: string;
}

/** 一段源文本里三种指令各出现多少处；没有出现的指令不登记 */
export function countDirectivesInText(text: string): SuppressionCounts {
  const counts: SuppressionCounts = {};
  for (const match of text.matchAll(DIRECTIVE_TOKEN)) {
    const directive = KIND_TO_DIRECTIVE[match[1].toLowerCase()];
    if (directive === undefined) continue;
    counts[directive] = (counts[directive] ?? 0) + 1;
  }
  return counts;
}

/** 逐文件计数：只登记出现了指令的文件，返回新对象，不改动入参 */
export function countSuppressions(sources: readonly SourceText[]): Record<string, SuppressionCounts> {
  const counts: Record<string, SuppressionCounts> = {};
  for (const source of sources) {
    const found = countDirectivesInText(source.text);
    const entry: SuppressionCounts = { ...counts[source.file] };
    for (const directive of DIRECTIVES) {
      const total = (entry[directive] ?? 0) + (found[directive] ?? 0);
      if (total > 0) entry[directive] = total;
    }
    if (Object.keys(entry).length > 0) counts[source.file] = entry;
  }
  return counts;
}
