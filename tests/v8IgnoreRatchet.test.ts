import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// 忽略提示面守卫（TASK-364 每日优化第九十批，branches 全局门 91.5 配套；同批返修由 v8 一族扩为工具链认可的全部四族）。
// 忽略提示会把分支移出分母（modules/taskManager.ts:464/475 已实证），门一生效，扩提示是让指标转绿的最省力路径。
// 提示面 = `v8 ignore` / `istanbul ignore` / `c8 ignore` / `node:coverage ignore` 四族，族名单取自工具链自身的提示解析
// （ast-v8-to-istanbul `ignore-hints`：istanbul | [cv]8 | node:coverage；同处认 if / else / next / file 与 start / stop）。
// 四族在本工具链（vitest 5.1.2 + @vitest/coverage-v8 5.1.2）均实测生效（next 与 start / stop 两种形态都移出语句），
// 见 TASK-364 返修交付——守卫一律覆盖，生效与否只作记录。
// 本测试以文本读取 src/**/*.ts 源文本守卫（勿用 grep：src/modules/capabilityRegistry.ts:374 模板串内含裸 NUL 字节，
// grep 把该文件当二进制）：
//   (a) 命中行数精确等于 PINNED_TOTAL（多红少红）；行数下降时随批下调常量；
//       提高常量即视为新增提示，须在 PR 内逐条说明理由；
//   (b) 每处命中的形态词须恰为 next——start / stop（两行即可遮蔽整段）/ if / else / file / 其它形态词 / 空形态一律红；
//   (c) 归一化交叉核对：每个文件全文转小写、空白折叠为单空格后，四族提示出现次数须等于该文件逐行正则命中数——
//       提示词与形态词分属两行（跨行写法，工具链同样执行）不进逐行正则，由本条兜住；误报方向：注释 / 字符串里写出
//       提示字样、族名与 ignore 之间无空白（工具链不认）同样计入，均为「多红」的保守方向，处理方式 = 不这样写；
//   (d) 非空转：扫描面非空，且 modules/taskManager.ts 命中恰 14。
// 注：源文本匹配含注释与字符串——src 内注释 / 字符串里也不要写出四族提示字样。

const SRC_ROOT = path.resolve(__dirname, '..', 'src'); // <仓库根>/src
/** src 内含忽略提示的行数钉死值（基线 340df82 亲核：四族合计 24 行，全部为 v8 ignore next 形态） */
const PINNED_TOTAL = 24;
/** 持有提示最多的文件（非空转锚；14 = 块注释 13 + 行尾 1） */
const PINNED_BY_FILE: Readonly<Record<string, number>> = { 'modules/taskManager.ts': 14 };
/** 逐行匹配：提示族 + ignore + 形态词（next / start / stop / 其它 / 空一律捕获；三者须在同一行） */
const ANNOTATION = /\b(?:v8|istanbul|c8|node:coverage)\s+ignore\s+([A-Za-z]*)/gi;
/** 归一化匹配：族名与 ignore 之间允许零空白；ignore 后不得紧跟字母（排除 ignored 等普通词） */
const ANNOTATION_NORMALIZED = /\b(?:v8|istanbul|c8|node:coverage)\s*ignore(?![a-z])/g;

interface Hit {
  file: string;
  line: number;
  text: string;
  form: string;
}

interface FileScan {
  file: string;
  hits: Hit[];
  normalizedCount: number;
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

function countHits(text: string, pattern: RegExp): number {
  return text.match(new RegExp(pattern.source, pattern.flags))?.length ?? 0;
}

function scan(): FileScan[] {
  return listTsFiles(SRC_ROOT).map((file) => {
    const text = readFileSync(file, 'utf8');
    const hits: Hit[] = [];
    text.split('\n').forEach((lineText, index) => {
      for (const match of lineText.matchAll(ANNOTATION)) {
        hits.push({ file: toRel(file), line: index + 1, text: lineText.trim(), form: match[1] });
      }
    });
    const normalized = text.toLowerCase().replace(/\s+/g, ' ');
    return { file: toRel(file), hits, normalizedCount: countHits(normalized, ANNOTATION_NORMALIZED) };
  });
}

describe('TASK-364 忽略提示面守卫（四族 · 行数 + 形态 + 跨行交叉核对）', () => {
  it('(a) src 内含忽略提示的行数恰等于钉死值（多红少红；提高常量须在 PR 内逐条说明理由）', () => {
    const hits = scan().flatMap((f) => f.hits);
    const lines = new Set(hits.map((h) => `${h.file}:${h.line}`));
    const detail = hits.map((h) => `${h.file}:${h.line}  ${h.text}`).join('\n');
    expect(lines.size, `注解行数 ${lines.size} ≠ ${PINNED_TOTAL}\n${detail}`).toBe(PINNED_TOTAL);
  });

  it('(b) 每处忽略提示的形态词须恰为 next——start / stop / 其它形态词 / 空形态即红', () => {
    const hits = scan().flatMap((f) => f.hits);
    const bad = hits.filter((h) => h.form !== 'next').map((h) => `${h.file}:${h.line}  ${h.text}`);
    expect(bad, `非 next 形态提示：\n${bad.join('\n')}`).toEqual([]);
    // 每行恰一处提示（同行多处会被 (a) 按行数漏计）
    const perLine = new Map<string, number>();
    for (const h of hits) {
      const key = `${h.file}:${h.line}`;
      perLine.set(key, (perLine.get(key) ?? 0) + 1);
    }
    expect(perLine.size, '提示处数应与行数一致（每行恰一处）').toBe(hits.length);
  });

  it('(c) 归一化交叉核对：每文件四族提示出现次数 = 逐行正则命中数（跨行写法只进归一化计数，不等即红）', () => {
    const files = scan();
    const bad = files
      .filter((f) => f.normalizedCount !== f.hits.length)
      .map((f) => `${f.file}  逐行正则 ${f.hits.length} ≠ 归一化 ${f.normalizedCount}`);
    expect(bad, `忽略提示逐行命中与归一化计数不一致（疑跨行 / 无空白写法）：\n${bad.join('\n')}`).toEqual([]);
    // 非空转：归一化计数合计须等于钉死值（两套口径同时非零且同量）
    const normalizedTotal = files.reduce((sum, f) => sum + f.normalizedCount, 0);
    expect(normalizedTotal, `归一化计数合计 ${normalizedTotal} ≠ ${PINNED_TOTAL}`).toBe(PINNED_TOTAL);
  });

  it('(d) 非空转自检：扫描面非空；modules/taskManager.ts 命中恰 14', () => {
    const files = scan();
    expect(files.length).toBeGreaterThan(0);
    for (const [name, pinned] of Object.entries(PINNED_BY_FILE)) {
      const n = files.filter((f) => f.file === name).flatMap((f) => f.hits).length;
      expect(n, `${name} 提示行数`).toBe(pinned);
    }
    expect(Object.values(PINNED_BY_FILE).reduce((s, n) => s + n, 0)).toBeLessThan(PINNED_TOTAL);
  });
});
