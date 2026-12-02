import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// 直建棘轮（TASK-350 测试稳定性专项第二期）：tests/** 内直接调用 mkdtempSync 仅允许出现在 helpers.ts。
// 全部测试临时目录经 tests/helpers.ts 的 makeTempDir 统一创建并自清理（唯一目录 + 用例/suite 结束即删）；
// 本测试静态读取 tests/**/*.ts 源文本守卫，任何新增直建（零清理）即红。替代方案 ESLint 规则需引入新依赖，不采。
// 注：源文本匹配含注释——注释里也不要写出该调用的完整形态，统一写「直建 mkdtempSync」。

const TESTS_ROOT = __dirname; // tests/
const DIRECT_CALL = /\bmkdtempSync\s*\(/;

function listTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules') continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) listTsFiles(full, out);
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('TASK-350 临时目录直建棘轮', () => {
  it('tests/**/*.ts 中直接调用 mkdtempSync 仅出现在 helpers.ts（临时目录一律经 makeTempDir 统一自清理）', () => {
    const offenders = listTsFiles(TESTS_ROOT)
      .filter((file) => path.basename(file) !== 'helpers.ts')
      .filter((file) => DIRECT_CALL.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(TESTS_ROOT, file).split(path.sep).join('/'));
    expect(offenders).toEqual([]);
  });

  it('非空转自检：扫描面非空且含迁移文件；helpers.ts 自身持有唯一的 mkdtempSync 直建调用', () => {
    const files = listTsFiles(TESTS_ROOT);
    const rel = files.map((file) => path.relative(TESTS_ROOT, file).split(path.sep).join('/'));
    expect(rel.length).toBeGreaterThan(90);
    expect(rel).toContain('approvalFlow.test.ts');
    expect(rel).toContain('wp6b-batch1-portal.test.ts');
    const helpers = readFileSync(path.join(TESTS_ROOT, 'helpers.ts'), 'utf8');
    expect(helpers.match(new RegExp(DIRECT_CALL.source, 'g'))).toHaveLength(1);
    expect(helpers).toContain('export function makeTempDir(');
  });
});
