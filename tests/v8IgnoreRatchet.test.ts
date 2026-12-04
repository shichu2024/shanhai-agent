import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// `v8 ignore` 注解面守卫（TASK-364 每日优化第九十批，branches 全局门 91.5 配套）。
// 注解会把分支移出分母（modules/taskManager.ts:464/475 已实证），门一生效，扩注解是让指标转绿的最省力路径。
// 本测试以文本读取 src/**/*.ts 源文本守卫（勿用 grep：src/modules/capabilityRegistry.ts:374 模板串内含裸 NUL 字节，
// grep 把该文件当二进制）：
//   (a) 命中行数精确等于 PINNED_TOTAL（多红少红）；行数下降时随批下调常量；
//       提高常量即视为新增注解，须在 PR 内逐条说明理由；
//   (b) 每处命中须为 `v8 ignore next` 形态——出现 start / stop（两行即可遮蔽整段）或任何其它形态即红；
//   (c) 非空转：扫描面非空，且 modules/taskManager.ts 命中恰 14。

const SRC_ROOT = path.resolve(__dirname, '..', 'src'); // <仓库根>/src
/** src 内含注解的行数钉死值（基线 340df82 亲核 24 行，全部为 next 形态） */
const PINNED_TOTAL = 24;
/** 持有注解最多的文件（非空转锚；14 = 块注释 13 + 行尾 1） */
const PINNED_BY_FILE: Readonly<Record<string, number>> = { 'modules/taskManager.ts': 14 };
/** 注解 token 及其形态关键字（next / start / stop / 其它一律捕获） */
const ANNOTATION = /\bv8 ignore\s+([A-Za-z]+)/g;

interface Hit {
  file: string;
  line: number;
  text: string;
  form: string;
}

function listTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) listTsFiles(full, out);
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

const toRel = (file: string): string => path.relative(SRC_ROOT, file).split(path.sep).join('/');

function scan(): { scanned: number; hits: Hit[] } {
  const files = listTsFiles(SRC_ROOT);
  const hits: Hit[] = [];
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((text, index) => {
      if (!text.includes('v8 ignore')) return;
      for (const match of text.matchAll(ANNOTATION)) hits.push({ file: toRel(file), line: index + 1, text: text.trim(), form: match[1] });
    });
  }
  return { scanned: files.length, hits };
}

describe('TASK-364 v8 ignore 注解面守卫（行数 + 形态）', () => {
  it('(a) src 内含注解的行数恰等于钉死值（多红少红；提高常量须在 PR 内逐条说明理由）', () => {
    const { hits } = scan();
    const lines = new Set(hits.map((h) => `${h.file}:${h.line}`));
    const detail = hits.map((h) => `${h.file}:${h.line}  ${h.text}`).join('\n');
    expect(lines.size, `注解行数 ${lines.size} ≠ ${PINNED_TOTAL}\n${detail}`).toBe(PINNED_TOTAL);
  });

  it('(b) 每处注解须为 `v8 ignore next` 形态——start / stop / 其它形态即红', () => {
    const { hits } = scan();
    const bad = hits.filter((h) => h.form !== 'next').map((h) => `${h.file}:${h.line}  ${h.text}`);
    expect(bad, `非 next 形态注解：\n${bad.join('\n')}`).toEqual([]);
    // 每行恰一处注解（同行多处会被 (a) 按行数漏计）
    const perLine = new Map<string, number>();
    for (const h of hits) perLine.set(`${h.file}:${h.line}`, (perLine.get(`${h.file}:${h.line}`) ?? 0) + 1);
    expect(perLine.size, '注解处数应与行数一致（每行恰一处）').toBe(hits.length);
  });

  it('非空转自检：扫描面非空；modules/taskManager.ts 命中恰 14', () => {
    const { scanned, hits } = scan();
    expect(scanned).toBeGreaterThan(0);
    for (const [name, pinned] of Object.entries(PINNED_BY_FILE)) {
      const n = hits.filter((h) => h.file === name).length;
      expect(n, `${name} 注解行数`).toBe(pinned);
    }
    expect(Object.values(PINNED_BY_FILE).reduce((s, n) => s + n, 0)).toBeLessThan(PINNED_TOTAL);
  });
});
