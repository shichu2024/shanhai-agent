import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// 临时目录直建棘轮（TASK-350 测试稳定性专项第二期建立；TASK-356 第三期由「调用形态匹配」扩面为「token 级 + 白名单」）。
// 全部测试临时目录经 tests/helpers.ts 的 makeTempDir 统一创建并自清理（唯一目录 + 用例/suite 结束即删）；
// 本测试静态读取 tests/**/*.ts 源文本守卫，任何新增直建（零清理）即红。替代方案 ESLint 规则需引入新依赖，不采。
// 第二期只匹配「同步直建调用」一种形态，别名导入 / 异步直建 / 解构别名 / 「系统临时目录函数 + 递归建目录」
// 四种形态实测漏网（最后一种根本不经直建 API）。
// 第三期口径（两条，均对白名单外文件执法）：
//   (a) 直建 token：前缀命中即红——一次覆盖同步 / 异步 / 别名导入 / 解构别名 / fs 前缀 / 一次性变体；
//   (b) 系统临时目录函数 token：命中即红——不经直建 API 的 mkdir 直建必经此函数取根目录；同样 token 级
//       （TASK-356 反方 P2-1：按调用形态匹配则 `import { … as sysTmp }` 别名导入即漏网），import 行一并计入。
// 注：源文本匹配含注释——注释里也不要写出上述 token 与调用形态，统一写「直建」「系统临时目录函数」。

const TESTS_ROOT = __dirname; // tests/
const DIRECT_TOKEN = /\bmkdtemp/; // (a) 直建 token（前缀匹配：同步 / 异步 / 一次性变体一并命中）
const OS_TMPDIR_TOKEN = /\btmpdir\b/; // (b) 系统临时目录函数 token（含 import / 别名导入 / 注释）
const SYNC_DIRECT_CALL = /\bmkdtempSync\s*\(/; // 同步直建调用形态（白名单逐文件「恰 1 处」自检，TASK-351 口径沿用）

interface PinnedHits {
  directToken: number;
  /** 系统临时目录函数 token 处数（合并树实测；含 import 行与注释，口径与 (b) 一致） */
  osTmpdirToken: number;
  /** 同步直建调用形态处数：直建入口文件恰 1，只读文件 0 */
  syncDirectCall: number;
}

/**
 * 白名单（显式常量，键 = tests/ 相对路径；值 = 各命中数钉死值——多红少红；不收空转条目）。
 * 封闭清单：新增条目须在此写明理由，豁免面不得静默扩大（TASK-351 口径沿用）。
 */
const WHITELIST: Readonly<Record<string, PinnedHits>> = {
  // 唯一直建入口：makeTempDir 内 1 处同步直建调用（另 3 处 token 在注释）；系统临时目录函数 3 处 = import + 注释 + 调用
  'helpers.ts': { directToken: 4, osTmpdirToken: 3, syncDirectCall: 1 },
  // 只读两处：系统临时目录函数拼出的「不存在路径」用于扫描空目录 / 缺失配置（不建目录，不迁移）；3 处 = import + 调用 2
  'wp276-coverage-hardening.test.ts': { directToken: 0, osTmpdirToken: 3, syncDirectCall: 0 },
  // TASK-351：建的是本次 vitest 运行专属根（globalSetup 在测试上下文之外运行，无法经 makeTempDir 注册清理），
  // 由同文件 teardown 整根删除；直建 token 3 处 = 导入 / 注释 / 调用；系统临时目录函数 4 处 = import + 调用 + 注释 2
  'globalSetup.ts': { directToken: 3, osTmpdirToken: 4, syncDirectCall: 1 },
  // TASK-351：契约锚本身——锚定的就是「直建目录落在专属根内」，目录随整根删除；
  // 直建 token 3 处 = 导入 / 用例名 / 调用；系统临时目录函数 9 处 = import + 注释 1 + 用例名 1 + 断言与构造 6
  'tmpHygiene.test.ts': { directToken: 3, osTmpdirToken: 9, syncDirectCall: 1 },
  // 本文件（tempDirRatchet.test.ts）不列入：注释与用例名不写 token / 调用形态，两正则字面量的 \b 均紧贴 token
  // （源文本中 b 与 m / t 之间无词界）故不自命中，实测两 token 均 0——列入即空转条目；自身同样受 (a)/(b) 执法，
  // 且下方用例把自身命中钉死为 0（在注释 / 用例名里写出 token 即红）。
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

const toRel = (file: string): string => path.relative(TESTS_ROOT, file).split(path.sep).join('/');

function countHits(text: string, pattern: RegExp): number {
  return text.match(new RegExp(pattern.source, 'g'))?.length ?? 0;
}

/** 白名单外文件中命中 pattern 的 tests/ 相对路径 */
function scanOutsideWhitelist(pattern: RegExp): string[] {
  return listTsFiles(TESTS_ROOT)
    .filter((file) => !(toRel(file) in WHITELIST))
    .filter((file) => pattern.test(readFileSync(file, 'utf8')))
    .map(toRel);
}

describe('TASK-350 / TASK-356 临时目录直建棘轮（token 级 + 白名单）', () => {
  it('(a) 白名单外文件不得出现直建 token（同步 / 异步 / 别名导入 / 解构别名 / fs 前缀一并拦截）', () => {
    expect(scanOutsideWhitelist(DIRECT_TOKEN)).toEqual([]);
  });

  it('(b) 白名单外文件不得出现系统临时目录函数 token（含 import / 别名导入；mkdir 直建路径必经）', () => {
    expect(scanOutsideWhitelist(OS_TMPDIR_TOKEN)).toEqual([]);
  });

  it('白名单逐文件钉死：存在、在扫描面内、三种命中数恰等于登记值（多红少红），且登记值非全零（无空转条目）', () => {
    const rel = listTsFiles(TESTS_ROOT).map(toRel);
    expect(Object.keys(WHITELIST).length).toBeGreaterThan(0);
    for (const [name, pinned] of Object.entries(WHITELIST)) {
      expect(rel).toContain(name);
      const text = readFileSync(path.join(TESTS_ROOT, name), 'utf8');
      expect(countHits(text, DIRECT_TOKEN), name).toBe(pinned.directToken);
      expect(countHits(text, OS_TMPDIR_TOKEN), name).toBe(pinned.osTmpdirToken);
      expect(countHits(text, SYNC_DIRECT_CALL), name).toBe(pinned.syncDirectCall);
      expect(pinned.directToken + pinned.osTmpdirToken).toBeGreaterThan(0);
    }
    // 守卫自身不在白名单内且两 token 命中为 0（注释 / 用例名写出 token 即红——与对其他文件的口径一致）
    const self = toRel(__filename);
    expect(self).toBe('tempDirRatchet.test.ts');
    expect(self in WHITELIST).toBe(false);
    const selfText = readFileSync(__filename, 'utf8');
    expect(countHits(selfText, DIRECT_TOKEN)).toBe(0);
    expect(countHits(selfText, OS_TMPDIR_TOKEN)).toBe(0);
  });

  it('非空转自检：扫描面非空且含迁移文件；白名单外两 token 合计命中为 0；helpers.ts 持有唯一的同步直建调用形态', () => {
    const rel = listTsFiles(TESTS_ROOT).map(toRel);
    expect(rel.length).toBeGreaterThan(90);
    expect(rel).toContain('approvalFlow.test.ts');
    expect(rel).toContain('wp6b-batch1-portal.test.ts');
    expect(rel).toContain('wp151-5-resume-race-branches.test.ts');
    expect(rel).toContain('wp163-1-resume-branches.test.ts');
    expect(rel).toContain('globalSetup.ts');
    expect(rel).toContain('tmpHygiene.test.ts');
    const outside = rel.filter((name) => !(name in WHITELIST));
    expect(outside.length).toBeGreaterThan(90);
    const total = outside.reduce(
      (sum, name) => {
        const text = readFileSync(path.join(TESTS_ROOT, name), 'utf8');
        return sum + countHits(text, DIRECT_TOKEN) + countHits(text, OS_TMPDIR_TOKEN);
      },
      0,
    );
    expect(total).toBe(0);
    const helpers = readFileSync(path.join(TESTS_ROOT, 'helpers.ts'), 'utf8');
    expect(helpers.match(new RegExp(SYNC_DIRECT_CALL.source, 'g'))).toHaveLength(1);
    expect(helpers).toContain('export function makeTempDir(');
  });
});
