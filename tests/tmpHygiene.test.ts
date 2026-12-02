import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 测试临时目录收口契约（TASK-351）：tests/globalSetup.ts 把本次 vitest 运行的 TEMP/TMP
 * 重定向到专属根 shanhai-vitest-<pid>-xxxxxx，测试里所有 os.tmpdir() 调用（含派生子进程）
 * 都应落在该根下。本文件锚定该机制——globalSetup 被移除或重定向失效时此处先红。
 */
describe('测试临时目录收口契约（TASK-351）', () => {
  it('os.tmpdir() 位于本次运行专属根，且 TEMP/TMP 同指该根', () => {
    expect(path.basename(tmpdir())).toMatch(/^shanhai-vitest-\d+-[A-Za-z0-9]{6}$/);
    expect(process.env.TEMP).toBe(tmpdir());
    expect(process.env.TMP).toBe(tmpdir());
  });

  it('mkdtempSync(tmpdir()) 新建目录落在专属根内', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wp351-contract-'));
    expect(path.dirname(dir)).toBe(tmpdir());
    expect(realpathSync(dir).startsWith(realpathSync(tmpdir()))).toBe(true);
  });
});
