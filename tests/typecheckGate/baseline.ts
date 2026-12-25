// tests 类型检查门的基线数据（TASK-489）。数据在 baseline.json，本文件只放校验、序列化与合计，不做任何读写。
//
// 基线记录两部分：
//   - errors：每个文件的类型错误条数（只登记不为 0 的文件）。合计就是存量错误总数，基线取自 main `3240b07`：85 个文件、311 条。
//   - suppressions：抑制指令的登记，逐文件记录三种指令各出现多少处（只登记不为 0 的）。
// 基线只允许缩小：任何文件的条数不得增加，不得新增文件，抑制指令不得增加（判断在 evaluate.ts 的 compareWithBaseline，
// 更新入口是 io.ts 的 updateBaselineFile）。
//
// 写法约定：检查范围内的源文本按出现次数统计三种抑制指令，所以本目录的源文件里不写完整的指令字面量，
// 需要显示时用 directiveLabel 在运行时拼出来（同 src/scripts/releaseScan.ts 里 PGP 规则的写法）。
import { z } from 'zod';

/** 三种抑制指令的键名；完整的指令字面量见 directiveLabel */
export const DIRECTIVES = ['tsNocheck', 'tsIgnore', 'tsExpectError'] as const;
export type Directive = (typeof DIRECTIVES)[number];

/** 一个文件里各抑制指令的出现次数（只保留不为 0 的键） */
export type SuppressionCounts = Partial<Record<Directive, number>>;

/** 一次 tsc 运行的实测结果：按文件合计的错误条数与抑制指令次数 */
export interface ObservedCounts {
  errors: Readonly<Record<string, number>>;
  suppressions: Readonly<Record<string, SuppressionCounts>>;
}

const positiveCount = z.number().int().positive();

/** 基线里的文件路径：相对仓库根、正斜杠，不带 ./ 前缀，不向上跳转，不是绝对路径 */
function isRelativePosixPath(value: string): boolean {
  if (value === '' || value.includes('\\') || value.includes('//') || value.endsWith('/')) return false;
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false;
  return value.split('/').every((segment) => segment !== '.' && segment !== '..');
}

const pathKey = z.string().refine(isRelativePosixPath, {
  message: '文件路径应当是相对仓库根的正斜杠路径（不带 ./ 前缀，不向上跳转，不是绝对路径）',
});

const suppressionEntry = z
  .object({ tsNocheck: positiveCount, tsIgnore: positiveCount, tsExpectError: positiveCount })
  .partial()
  .refine((entry) => Object.keys(entry).length > 0, { message: '抑制指令的登记不能是空的，也不登记 0 处' });

const BaselineSchema = z.strictObject({
  version: z.literal(1),
  errors: z.record(pathKey, positiveCount),
  suppressions: z.record(pathKey, suppressionEntry),
});

export type Baseline = z.infer<typeof BaselineSchema>;

/** 把一份 JSON 文本解析成基线；任何一处不合法都抛错，错误信息里带出问题的路径或字段 */
export function parseBaseline(text: string): Baseline {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`基线不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = BaselineSchema.safeParse(data);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.map(String).join('.') || '(顶层)'}：${issue.message}`).join('；');
    throw new Error(`基线数据不合法：${details}`);
  }
  return parsed.data;
}

/** 键按文件名排序后的新对象，不改动入参（基线文件的键顺序固定，diff 里只看得到真正的增减；比较用码位顺序，与区域设置无关） */
function sortedRecord<T>(record: Readonly<Record<string, T>>): Record<string, T> {
  const sorted: Record<string, T> = {};
  const keys = Object.keys(record).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  for (const key of keys) sorted[key] = record[key];
  return sorted;
}

/** 抑制指令的登记按固定顺序输出三种指令，只写不为 0 的 */
function normalizeEntry(entry: SuppressionCounts): SuppressionCounts {
  const normalized: SuppressionCounts = {};
  for (const directive of DIRECTIVES) {
    const count = entry[directive] ?? 0;
    if (count > 0) normalized[directive] = count;
  }
  return normalized;
}

/** 由实测结果生成基线：0 条的文件与 0 处的指令不登记 */
export function baselineFromObserved(observed: ObservedCounts): Baseline {
  const errors: Record<string, number> = {};
  for (const [file, count] of Object.entries(sortedRecord(observed.errors))) {
    if (count > 0) errors[file] = count;
  }
  const suppressions: Record<string, SuppressionCounts> = {};
  for (const [file, entry] of Object.entries(sortedRecord(observed.suppressions))) {
    const normalized = normalizeEntry(entry);
    if (Object.keys(normalized).length > 0) suppressions[file] = normalized;
  }
  return { version: 1, errors, suppressions };
}

/** 序列化成基线文件的内容：两格缩进、键按文件名排序、LF 行尾、末尾带换行；键的顺序与登记口径同 baselineFromObserved */
export function serializeBaseline(baseline: Baseline): string {
  return `${JSON.stringify(baselineFromObserved(baseline), null, 2)}\n`;
}

export function baselineErrorTotal(baseline: Baseline): number {
  return Object.values(baseline.errors).reduce((sum, count) => sum + count, 0);
}

/** 抑制指令的字面量，例如显示成注释里的写法；只在运行时拼出 */
export function directiveLabel(directive: Directive): string {
  const suffixes: Record<Directive, string> = { tsNocheck: 'nocheck', tsIgnore: 'ignore', tsExpectError: 'expect-error' };
  return `@ts-${suffixes[directive]}`;
}
