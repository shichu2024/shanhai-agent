import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// 直建棘轮（TASK-350 测试稳定性专项第二期）：tests/** 内直接调用 mkdtempSync 仅允许出现在下方豁免清单内。
// 测试用临时目录一律经 tests/helpers.ts 的 makeTempDir 统一创建并自清理（用例/suite 结束即删）；
// 本测试静态读取 tests/**/*.ts 源文本守卫，任何新增直建（零清理）即红。替代方案 ESLint 规则需引入新依赖，不采。
// 注：源文本匹配含注释——注释里也不要写出该调用的完整形态，统一写「直建 mkdtempSync」。
//
// 豁免清单（封闭；文件名 → 允许的直建调用处数，防豁免面静默扩大）：
//   helpers.ts          —— makeTempDir 本体，全部测试临时目录的唯一入口（1 处）。
//   globalSetup.ts      —— TASK-351：建的是本次 vitest 运行专属根，运行在测试上下文之外、
//                          无法经 makeTempDir 注册清理；由同文件 teardown 整根删除（1 处）。
//   tmpHygiene.test.ts  —— TASK-351：契约锚本身，锚定的就是「直建目录落在专属根内」（1 处）。

const TESTS_ROOT = __dirname; // tests/
const DIRECT_CALL = /\bmkdtempSync\s*\(/;
const EXEMPT_DIRECT_CALLS: Record<string, number> = {
  'helpers.ts': 1,
  'globalSetup.ts': 1,
  'tmpHygiene.test.ts': 1,
};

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
  it('tests/**/*.ts 中直接调用 mkdtempSync 仅出现在豁免清单（helpers.ts / globalSetup.ts / tmpHygiene.test.ts；其余一律经 makeTempDir 统一自清理）', () => {
    const offenders = listTsFiles(TESTS_ROOT)
      .filter((file) => !(path.basename(file) in EXEMPT_DIRECT_CALLS))
      .filter((file) => DIRECT_CALL.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(TESTS_ROOT, file).split(path.sep).join('/'));
    expect(offenders).toEqual([]);
  });

  it('豁免面不静默扩大：清单内每个文件持有恰为其登记处数的直建调用，且清单外无文件直建', () => {
    const exempt = listTsFiles(TESTS_ROOT).filter((file) => path.basename(file) in EXEMPT_DIRECT_CALLS);
    expect(new Set(exempt.map((file) => path.basename(file)))).toEqual(new Set(Object.keys(EXEMPT_DIRECT_CALLS)));
    for (const file of exempt) {
      const count = readFileSync(file, 'utf8').match(new RegExp(DIRECT_CALL.source, 'g'))?.length ?? 0;
      expect(count, path.basename(file)).toBe(EXEMPT_DIRECT_CALLS[path.basename(file)]);
    }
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
