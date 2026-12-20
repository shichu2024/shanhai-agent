import { describe, it, expect, vi } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../src/hash.js';
import { makeTempDir } from './helpers.js';
import {
  CALIBRATION_FILE,
  CALIBRATION_MIN_SIZE,
  FORMAL_GENERATION_SIZE,
  HOLDOUT_DIR,
  HoldoutError,
  latestHoldout,
  readCalibration,
  readHoldout,
  sealHoldout,
} from '../src/modules/holdout.js';

// 第九阶段批次 9-2b（设计 V0.3 §13.5；9-0 报告 §2.1；TASK-462）：留出集封存与校准集。
//   - 代目录独占创建：已存在的代不得覆盖或追加；
//   - 封存前校验任务数 > 0、taskId 唯一、每个任务有 input；正式代 < 400 只告警（写进 manifest）；
//   - 读取时核对任务文件 sha256：封存后被改动的代拒绝（留出集一旦被看过就不该再变）。

const io = vi.hoisted(() => ({ failManifest: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (io.failManifest && String(args[0]).endsWith('manifest.json')) throw new Error('disk full');
      return actual.writeFileSync(...args);
    },
  };
});

const tasksOf = (n: number, offset = 0) =>
  Array.from({ length: n }, (_, i) => ({ taskId: `t-${offset + i + 1}`, input: { topic: `题目 ${offset + i + 1}` } }));

function sourceFile(root: string, value: unknown): string {
  const file = path.join(root, 'source-tasks.json');
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

const genDir = (root: string, id: string) => path.join(root, HOLDOUT_DIR, id);
const codeOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return e instanceof HoldoutError ? e.code : `not-holdout-error:${String(e)}`;
  }
  return 'no-error';
};

describe('WP9-2b 留出集封存', () => {
  it('封存写入 tasks.json 与 manifest.json（代号、任务数、任务文件 sha256、封存时间、封存人）', () => {
    const root = makeTempDir();
    const out = sealHoldout(root, { from: sourceFile(root, tasksOf(FORMAL_GENERATION_SIZE)), by: 'alice', generation: 'gen-a' });
    const tasksText = readFileSync(path.join(genDir(root, 'gen-a'), 'tasks.json'), 'utf8');
    expect(JSON.parse(tasksText)).toEqual(tasksOf(FORMAL_GENERATION_SIZE));
    expect(JSON.parse(readFileSync(path.join(genDir(root, 'gen-a'), 'manifest.json'), 'utf8'))).toEqual({
      generationId: 'gen-a',
      taskCount: FORMAL_GENERATION_SIZE,
      tasksSha256: sha256Hex(tasksText),
      sealedAt: out.manifest.sealedAt,
      sealedBy: 'alice',
      demo: false,
      warnings: [],
    });
    expect(Number.isNaN(Date.parse(out.manifest.sealedAt))).toBe(false);
    expect(out.tasks).toHaveLength(FORMAL_GENERATION_SIZE);
  });

  it('未给代号时自动生成单段代号；显式代号原样使用', () => {
    const root = makeTempDir();
    const auto = sealHoldout(root, { from: sourceFile(root, tasksOf(3)), by: 'alice', demo: true });
    expect(auto.manifest.generationId).toMatch(/^gen-[0-9a-z]+-[0-9a-f]{8}$/);
    expect(existsSync(path.join(root, HOLDOUT_DIR, auto.manifest.generationId, 'manifest.json'))).toBe(true);
    expect(sealHoldout(root, { from: sourceFile(root, tasksOf(3)), by: 'alice', generation: 'explicit', demo: true }).manifest.generationId).toBe('explicit');
  });

  it('已存在的代不得覆盖或追加：拒绝并说明，原任务文件逐字节不变', () => {
    const root = makeTempDir();
    const from = sourceFile(root, tasksOf(3));
    sealHoldout(root, { from, by: 'alice', generation: 'gen-a', demo: true });
    const before = readFileSync(path.join(genDir(root, 'gen-a'), 'tasks.json'), 'utf8');
    const second = sourceFile(root, tasksOf(5));
    const err = (() => { try { sealHoldout(root, { from: second, by: 'mallory', generation: 'gen-a' }); return null; } catch (e) { return e; } })();
    expect(err).toBeInstanceOf(HoldoutError);
    expect((err as HoldoutError).code).toBe('exists');
    expect((err as Error).message).toContain('gen-a');
    expect(readFileSync(path.join(genDir(root, 'gen-a'), 'tasks.json'), 'utf8')).toBe(before);
    expect(JSON.parse(readFileSync(path.join(genDir(root, 'gen-a'), 'manifest.json'), 'utf8'))).toMatchObject({ taskCount: 3, sealedBy: 'alice' });
  });

  it('封存前校验：任务数 > 0、taskId 唯一、每个任务有 input、文件须为可读 JSON', () => {
    const root = makeTempDir();
    expect(codeOf(() => sealHoldout(root, { from: sourceFile(root, []), by: 'a' }))).toBe('invalid_tasks');
    expect(codeOf(() => sealHoldout(root, { from: sourceFile(root, { tasks: tasksOf(2) }), by: 'a' }))).toBe('invalid_tasks');
    expect(codeOf(() => sealHoldout(root, { from: sourceFile(root, [...tasksOf(1), ...tasksOf(1)]), by: 'a' }))).toBe('invalid_tasks');
    expect(codeOf(() => sealHoldout(root, { from: sourceFile(root, [{ taskId: 't-1' }]), by: 'a' }))).toBe('invalid_tasks');
    expect(codeOf(() => sealHoldout(root, { from: sourceFile(root, [{ taskId: 't-1', input: {} }, null]), by: 'a' }))).toBe('invalid_tasks');
    expect(codeOf(() => sealHoldout(root, { from: sourceFile(root, [['t-1']]), by: 'a' }))).toBe('invalid_tasks');
    expect(codeOf(() => sealHoldout(root, { from: sourceFile(root, [{ taskId: '', input: {} }]), by: 'a' }))).toBe('invalid_tasks');
    expect(codeOf(() => sealHoldout(root, { from: sourceFile(root, 'not json'), by: 'a' }))).toBe('invalid_file');
    expect(codeOf(() => sealHoldout(root, { from: path.join(root, 'missing.json'), by: 'a' }))).toBe('invalid_file');
    expect(existsSync(path.join(root, HOLDOUT_DIR))).toBe(false);
  });

  it('正式代任务数 < 400：告警写进 manifest，不拒绝；演示代不告警', () => {
    const root = makeTempDir();
    const formal = sealHoldout(root, { from: sourceFile(root, tasksOf(120)), by: 'a', generation: 'formal' });
    expect(formal.manifest.warnings).toHaveLength(1);
    expect(formal.manifest.warnings[0]).toContain('120');
    expect(formal.manifest.demo).toBe(false);
    const demo = sealHoldout(root, { from: sourceFile(root, tasksOf(30)), by: 'a', generation: 'demo', demo: true });
    expect(demo.manifest).toMatchObject({ demo: true, warnings: [] });
  });

  it('代号须为单段（不含路径片段），否则拒绝且不建任何目录', () => {
    const root = makeTempDir();
    for (const bad of ['../escape', 'a/b', '.', '..', 'a b']) {
      expect(codeOf(() => sealHoldout(root, { from: sourceFile(root, tasksOf(1)), by: 'a', generation: bad }))).toBe('invalid_generation');
    }
    expect(existsSync(path.join(root, HOLDOUT_DIR))).toBe(false);
  });

  it('写入中途失败：整代目录撤回，不留半成品', () => {
    const root = makeTempDir();
    io.failManifest = true;
    try {
      expect(codeOf(() => sealHoldout(root, { from: sourceFile(root, tasksOf(1)), by: 'a', generation: 'half' }))).toMatch(/^not-holdout-error:.*disk full/);
    } finally {
      io.failManifest = false;
    }
    expect(existsSync(genDir(root, 'half'))).toBe(false);
  });
});

describe('WP9-2b 留出集读取', () => {
  it('readHoldout 返回 manifest 与任务；不存在的代 → not_found', () => {
    const root = makeTempDir();
    sealHoldout(root, { from: sourceFile(root, tasksOf(3)), by: 'a', generation: 'g1', demo: true });
    const out = readHoldout(root, 'g1');
    expect(out.manifest.generationId).toBe('g1');
    expect(out.tasks).toEqual(tasksOf(3));
    expect(codeOf(() => readHoldout(root, 'nope'))).toBe('not_found');
  });

  it('封存后改动 tasks.json（或 manifest 与任务文件对不上）→ tampered，拒绝使用', () => {
    const root = makeTempDir();
    sealHoldout(root, { from: sourceFile(root, tasksOf(3)), by: 'a', generation: 'g1', demo: true });
    const tasksFile = path.join(genDir(root, 'g1'), 'tasks.json');
    const original = readFileSync(tasksFile, 'utf8');
    writeFileSync(tasksFile, JSON.stringify(tasksOf(5)));
    expect(codeOf(() => readHoldout(root, 'g1'))).toBe('tampered');
    writeFileSync(tasksFile, original);
    writeFileSync(path.join(genDir(root, 'g1'), 'manifest.json'), JSON.stringify({ ...readHoldout(root, 'g1').manifest, tasksSha256: '0'.repeat(64) }));
    expect(codeOf(() => readHoldout(root, 'g1'))).toBe('tampered');
  });

  it('代目录缺 tasks.json → tampered；代号含路径片段 → invalid_generation', () => {
    const root = makeTempDir();
    mkdirSync(genDir(root, 'empty'), { recursive: true });
    writeFileSync(path.join(genDir(root, 'empty'), 'manifest.json'), JSON.stringify({ generationId: 'empty', taskCount: 1, tasksSha256: 'x', sealedAt: '2026-01-01T00:00:00.000Z', sealedBy: 'a', demo: false, warnings: [] }));
    expect(codeOf(() => readHoldout(root, 'empty'))).toBe('tampered');
    expect(codeOf(() => readHoldout(root, '../x'))).toBe('invalid_generation');
  });

  it('latestHoldout：无正式代 → null；多个正式代取封存时间最新；演示代与无 manifest 的目录不作缺省', () => {
    const root = makeTempDir();
    expect(latestHoldout(root)).toBeNull();
    sealHoldout(root, { from: sourceFile(root, tasksOf(1)), by: 'a', generation: 'demo-x', demo: true });
    mkdirSync(genDir(root, 'leftover'), { recursive: true });
    expect(latestHoldout(root)).toBeNull();
    const old = sealHoldout(root, { from: sourceFile(root, tasksOf(1)), by: 'a', generation: 'gen-old' });
    const newer = sealHoldout(root, { from: sourceFile(root, tasksOf(2)), by: 'a', generation: 'gen-newer' });
    const order = old.manifest.sealedAt.localeCompare(newer.manifest.sealedAt) <= 0 ? 'gen-newer' : 'gen-old';
    expect(latestHoldout(root)).toBe(order);
  });
});

describe('WP9-2b 校准集与仓库内演示数据', () => {
  it('readCalibration：任务数 < 30 时告警；文件不存在 → not_found', () => {
    const root = makeTempDir();
    mkdirSync(path.join(root, path.dirname(CALIBRATION_FILE)), { recursive: true });
    expect(codeOf(() => readCalibration(root))).toBe('not_found');
    const file = path.join(root, CALIBRATION_FILE);
    writeFileSync(file, JSON.stringify(tasksOf(CALIBRATION_MIN_SIZE - 1)));
    expect(readCalibration(root).warnings).toHaveLength(1);
    writeFileSync(file, JSON.stringify(tasksOf(CALIBRATION_MIN_SIZE)));
    expect(readCalibration(root)).toEqual({ tasks: tasksOf(CALIBRATION_MIN_SIZE), warnings: [] });
  });

  it('仓库自带演示校准集（≥ 30 题）与演示留出集代（manifest 标注 demo，可 < 400）', () => {
    const root = path.resolve(__dirname, '..');
    const calibration = readCalibration(root);
    expect(calibration.tasks.length).toBeGreaterThanOrEqual(CALIBRATION_MIN_SIZE);
    expect(calibration.warnings).toEqual([]);
    const ids = readdirSync(path.join(root, HOLDOUT_DIR)).filter((id) => id !== '.gitkeep');
    expect(ids).toEqual(['demo-gen']);
    const demo = readHoldout(root, 'demo-gen');
    expect(demo.manifest.demo).toBe(true);
    expect(demo.manifest.taskCount).toBe(demo.tasks.length);
    expect(demo.manifest.taskCount).toBeGreaterThan(0);
    expect(demo.manifest.taskCount).toBeLessThan(FORMAL_GENERATION_SIZE);
    expect(demo.manifest.warnings).toEqual([]);
    expect(latestHoldout(root)).toBeNull();
  });
});
