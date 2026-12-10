import { describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runReleaseScanCli, DEFAULT_SCAN_CONFIG } from '../src/scripts/releaseScan.js';
import { makeTempDir } from './helpers.js';

// TASK-399 安全修复批 B · F-07：本地配置静默削弱发布门（P2）。
// 缺陷：config.local.json 的 scan 段整体覆盖默认——secretPatterns: [] 即「零命中：通过」exit 0；
// 豁免 reason: "" 可用；exemptions 替换默认清单；输出无告警。
// 修复口径（设计已定：本地 scan 段只增不减）：
//   secretPatterns / weightExtensions / weightMagics：本地条目与默认追加合并（按值去重），本地无法删减默认项；
//   sniffSafetensors：本地置 false 不生效 + stderr 告警；
//   exemptions：追加合并；reason 去空白后为空的条目丢弃 + stderr 告警；
//   本地 scan 段存在 → 输出显式一行「本地 scan 追加：密钥规则 +N / 豁免 +M」；
//   默认清单非空为内置不变量；配置损坏仍退默认（既有行为）。
// 不采：「清单为空即 exit 2」（使合法的「仅追加豁免」失效）、「禁用本地 scan 段」（破坏既有配置契约）。

/** 合成密钥样例（拆分构造——源码零完整模式命中，T3 惯例） */
function fakeSk(): string {
  return ['sk-proj-', 'aaaa', 'bbbbbbbbbbbbbbbbbbbbbb'].join('');
}

const N = DEFAULT_SCAN_CONFIG.secretPatterns.length; // 默认清单条数（非空不变量）
const APPEND_LINE = '本地 scan 追加：';

interface Scenario {
  cwd: string;
  root: string;
  run: () => { code: number; out: string; err: string; lines: string[] };
}

/** cwd = 含 config.local.json 的目录；扫描根 = 其下 root/（与配置文件分离，配置不进扫描面） */
function scenario(config: string | Record<string, unknown> | null, files: Record<string, string | Buffer> = { 'leak.txt': `k=${fakeSk()}\n` }): Scenario {
  const cwd = makeTempDir('f07-cli');
  if (config !== null) writeFileSync(path.join(cwd, 'config.local.json'), typeof config === 'string' ? config : JSON.stringify(config));
  const root = path.join(cwd, 'root');
  mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return {
    cwd,
    root,
    run: () => {
      const lines: string[] = [];
      const errLines: string[] = [];
      const code = runReleaseScanCli([root], { cwd, stdout: (l) => lines.push(l), stderr: (l) => errLines.push(l) });
      return { code, out: lines.join('\n'), err: errLines.join('\n'), lines };
    },
  };
}

describe('F-07 矩阵 ①：secretPatterns: [] 不得清空默认清单', () => {
  it('空密钥清单 + 扫描根含合成密钥 → 默认清单照扫、命中 exit 1（修前「清单 0 … 零命中」exit 0）', () => {
    const s = scenario({ scan: { secretPatterns: [] } });
    const r = s.run();
    expect(r.code).toBe(1);
    expect(r.lines[0]).toContain(`清单 ${N} 密钥正则`); // 默认清单非空不变量
    expect(r.out).toContain('- [secret] leak.txt');
    // 返修 R2：本地段无实际影响（追加数全零、无条目被丢弃 / 忽略、无未识别字段）→ 不输出追加行、不告警
    expect(appendLines(r)).toEqual([]);
    expect(r.err).toBe('');
  });
});

/** 返修 R2：与「本地 scan 追加」相关的全部输出行（计数行 + 逐条列出的追加豁免 / 追加密钥规则） */
function appendLines(r: { lines: string[] }): string[] {
  return r.lines.filter((l) => l.includes(APPEND_LINE));
}

describe('F-07 矩阵 ②：本地追加规则生效（只增不减）', () => {
  const internal = { scan: { secretPatterns: [{ name: '内部令牌', pattern: 'INTERNAL-[0-9]{4}' }] } };

  it('本地新增密钥规则 → 合并后清单 N+1，命中本地形态 exit 1', () => {
    const s = scenario(internal, { 'internal.txt': 'INTERNAL-1234\n' });
    const r = s.run();
    expect(r.code).toBe(1);
    expect(r.lines[0]).toContain(`清单 ${N + 1} 密钥正则`);
    expect(r.out).toContain('- [secret] internal.txt: 内部令牌：');
    expect(r.lines[1]).toContain(`${APPEND_LINE}密钥规则 +1 / 豁免 +0`);
    expect(r.out).toContain(`${APPEND_LINE}密钥规则：内部令牌`); // 返修 R2：逐条列出被追加的规则名称（可审计）
  });

  it('对照：同文件在无本地规则下零命中（默认清单不认识内部形态）', () => {
    const s = scenario(null, { 'internal.txt': 'INTERNAL-1234\n' });
    const r = s.run();
    expect(r.code).toBe(0);
    expect(r.lines.some((l) => l.includes(APPEND_LINE))).toBe(false); // 无本地段 → 无追加计数行
  });

  it('与默认重复的规则（同 pattern 异名）按值去重：不重复计入、清单仍为 N', () => {
    const dup = DEFAULT_SCAN_CONFIG.secretPatterns[0].pattern;
    const s = scenario({ scan: { secretPatterns: [{ name: '重复条目', pattern: dup }] } });
    const r = s.run();
    expect(r.lines[0]).toContain(`清单 ${N} 密钥正则`);
    expect(appendLines(r)).toEqual([]); // 去重属静默（无实际影响）→ 无追加行
    expect(r.out).toContain('- [secret] leak.txt: OpenAI sk- 密钥：'); // 默认规则照常命中一次
  });

  it('形状非法的密钥规则条目丢弃 + stderr 告警（默认清单不受影响）', () => {
    const s = scenario(
      { scan: { secretPatterns: [{ name: '缺 pattern' }, { pattern: 'X-' }, null, { name: 'pattern 非字符串', pattern: 5 }, 'text-entry'] } },
      { 'leak.txt': `k=${fakeSk()}\n` },
    );
    const r = s.run();
    expect(r.code).toBe(1); // 默认清单照扫
    expect(r.lines[0]).toContain(`清单 ${N} 密钥正则`);
    expect(r.lines[1]).toContain(`${APPEND_LINE}密钥规则 +0 / 豁免 +0`);
    expect(r.err).toContain('形状非法');
  });
});

describe('F-07 矩阵 ③：豁免追加合并；空 reason 丢弃', () => {
  it.each([
    ['空串', ''],
    ['纯空白', '   \t'],
  ])('reason 为%s 的豁免条目丢弃 + stderr 告警 → 文件照常命中 exit 1（修前可用）', (_why, reason) => {
    const s = scenario({ scan: { exemptions: [{ path: 'leak.txt', reason }] } });
    const r = s.run();
    expect(r.code).toBe(1);
    expect(r.out).toContain('- [secret] leak.txt');
    expect(r.err).toContain('reason');
    expect(r.lines[1]).toContain(`${APPEND_LINE}密钥规则 +0 / 豁免 +0`);
  });

  it('带理由的本地豁免追加生效（合法的「仅追加豁免」形态不失效）→ exit 0 + 豁免 +1', () => {
    const s = scenario({ scan: { exemptions: [{ path: 'leak.txt', reason: '夹具自检' }] } }, { 'leak.txt': `k=${fakeSk()}\n`, 'keep.txt': `k=${fakeSk()}\n` });
    const r = s.run();
    expect(r.code).toBe(1); // 仅 leak.txt 被豁免；keep.txt 照常命中
    expect(r.out).not.toContain('- [secret] leak.txt');
    expect(r.out).toContain('- [secret] keep.txt');
    expect(r.lines[0]).toContain(`豁免 ${DEFAULT_SCAN_CONFIG.exemptions.length + 1} 项`);
    expect(r.lines[1]).toContain(`${APPEND_LINE}密钥规则 +0 / 豁免 +1`);
    expect(r.out).toContain(`${APPEND_LINE}豁免：leak.txt（reason：夹具自检）`); // 返修 R2：逐条列出被追加的豁免路径与 reason
  });

  it('返修 R2：多条豁免被追加 → 逐条输出路径与 reason（本地豁免对发布门的影响必须逐条可审计）', () => {
    const s = scenario(
      { scan: { exemptions: [{ path: 'docs', reason: '.' }, { path: 'x', reason: '内部生成物' }, { path: 'y', reason: '' }] } },
      { 'leak.txt': `k=${fakeSk()}\n` },
    );
    const r = s.run();
    expect(r.lines[1]).toContain(`${APPEND_LINE}密钥规则 +0 / 豁免 +2`);
    expect(r.lines.filter((l) => l.includes(`${APPEND_LINE}豁免：`))).toEqual([
      `T3 发布安全扫描：${APPEND_LINE}豁免：docs（reason：.）`,
      `T3 发布安全扫描：${APPEND_LINE}豁免：x（reason：内部生成物）`,
    ]);
    expect(r.lines.some((l) => l.includes(`${APPEND_LINE}豁免：y`))).toBe(false); // 空 reason 被丢弃，不在追加清单
  });

  it('与默认豁免同路径的条目去重：不重复计入（默认夹具豁免仍在，N 项不变）', () => {
    const dupPath = path.join('tests', 'fixtures', 'positive-controls');
    const s = scenario({ scan: { exemptions: [{ path: dupPath, reason: '重复默认豁免' }] } });
    const r = s.run();
    expect(r.lines[0]).toContain(`豁免 ${DEFAULT_SCAN_CONFIG.exemptions.length} 项`);
    expect(appendLines(r)).toEqual([]); // 与默认同路径：去重静默
    expect(r.err).toBe('');
  });

  it('形状非法的豁免条目（空 path / 缺 path / 缺 reason / 非对象 / 裸字符串）丢弃 + stderr 告警', () => {
    const s = scenario({ scan: { exemptions: [{ path: '', reason: 'x' }, { reason: 'x' }, { path: 'leak.txt' }, null, 'leak.txt'] } });
    const r = s.run();
    expect(r.code).toBe(1);
    expect(r.out).toContain('- [secret] leak.txt');
    expect(r.err).toContain('形状非法');
    expect(r.err).toContain('reason 去空白后为空'); // 缺 reason 与空 reason 同款丢弃（无理由的豁免不允许）
    expect(r.lines[1]).toContain(`${APPEND_LINE}密钥规则 +0 / 豁免 +0`);
  });
});

describe('F-07 矩阵 ④：sniffSafetensors 本地置 false 被忽略', () => {
  const stFile = (() => {
    const header = Buffer.from('{"format":"pt"}', 'utf8');
    const lenBuf = Buffer.alloc(8);
    lenBuf.writeBigUInt64LE(BigInt(header.length));
    return Buffer.concat([lenBuf, header, Buffer.alloc(16)]);
  })();

  it('本地 sniffSafetensors: false → 嗅探保持 on + stderr 告警；safetensors 结构文件照常命中', () => {
    const s = scenario({ scan: { sniffSafetensors: false } }, { 'model.dat': stFile });
    const r = s.run();
    expect(r.lines[0]).toContain('safetensors 嗅探 on'); // 修前 off
    expect(r.err).toContain('sniffSafetensors=false 不生效');
    expect(r.code).toBe(1);
    expect(r.out).toContain('- [model_weight] model.dat: safetensors 结构嗅探命中');
    expect(r.lines[1]).toContain(`${APPEND_LINE}密钥规则 +0 / 豁免 +0`);
  });
});

describe('F-07 矩阵 ⑤：weightExtensions / weightMagics 追加合并（本地无法清空默认）', () => {
  it('空权重清单 + 假值 → 默认 10 扩展名 / 2 魔数照常生效', () => {
    const s = scenario(
      { scan: { weightExtensions: [], weightMagics: [] } },
      { 'model.gguf': 'whatever', 'renamed.dat': Buffer.from([0x47, 0x47, 0x55, 0x46, 0x03, 0x00]) },
    );
    const r = s.run();
    expect(r.lines[0]).toContain(`${DEFAULT_SCAN_CONFIG.weightExtensions.length} 扩展名 / ${DEFAULT_SCAN_CONFIG.weightMagics.length} 魔数`);
    expect(r.out).toContain('- [model_weight] model.gguf: 模型权重文件扩展名 .gguf');
    expect(r.out).toContain('- [model_weight] renamed.dat: 模型权重文件魔数匹配');
  });

  it('本地追加扩展名 / 魔数生效 + 计数行追加段；重复与非法条目丢弃（含永不命中的 >4 字节魔数、无前导点扩展名补点）', () => {
    const s = scenario(
      {
        scan: {
          weightExtensions: ['.foo', '.GGUF', 5, 'foo2'],
          weightMagics: [[0x50, 0x4b], [0x50, 0x4b], 'GGUF', [0x47, 'x'], [], [1, 2, 3, 4, 5]],
        },
      },
      { 'w.foo': 'text', 'x.foo2': 'text', 'm.xyz': Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'clean.txt': 'plain' },
    );
    const r = s.run();
    expect(r.code).toBe(1);
    expect(r.lines[0]).toContain(`${DEFAULT_SCAN_CONFIG.weightExtensions.length + 2} 扩展名 / ${DEFAULT_SCAN_CONFIG.weightMagics.length + 1} 魔数`);
    expect(r.out).toContain('- [model_weight] w.foo: 模型权重文件扩展名 .foo');
    expect(r.out).toContain('- [model_weight] x.foo2: 模型权重文件扩展名 .foo2'); // 无前导点条目补点后生效
    expect(r.out).toContain('- [model_weight] m.xyz: 模型权重文件魔数匹配');
    expect(r.lines[1]).toContain(`${APPEND_LINE}密钥规则 +0 / 豁免 +0 / 扩展名 +2 / 魔数 +1`);
    expect(r.err).toContain('不是字符串');
    expect(r.err).toContain('0-255 整数');
  });

  it('返修 R2：本地 weightMagics 条目须为 0-255 整数——非整数 / 越界 / 负数条目丢弃并告警（不留永不命中的死条目）', () => {
    const s = scenario(
      { scan: { weightMagics: [[1.5], [300], [-1], [256], [0x50, 0x4b, 0x03, 0x04, 0x05]] } },
      { 'model.gguf': 'whatever', 'clean.txt': 'plain' },
    );
    const r = s.run();
    expect(r.code).toBe(1); // 权重扩展名族命中（与本地魔数条目无关）
    expect(r.lines[0]).toContain(`${DEFAULT_SCAN_CONFIG.weightMagics.length} 魔数`); // 本地条目全部丢弃，默认魔数清单不变
    expect(r.err.match(/不是长度 1-4 的 0-255 整数数组/g)).toHaveLength(5);
    expect(r.lines[1]).toContain(`${APPEND_LINE}密钥规则 +0 / 豁免 +0`); // 有条目被丢弃 → 追加行照出
  });

  it('仅追加魔数 → 计数行只带魔数段', () => {
    const s = scenario(
      { scan: { weightMagics: [[0x50, 0x4b]] } },
      { 'm.xyz': Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'clean.txt': 'plain' },
    );
    const r = s.run();
    expect(r.code).toBe(1);
    expect(r.lines[1]).toContain(`${APPEND_LINE}密钥规则 +0 / 豁免 +0 / 扩展名 +0 / 魔数 +1`);
  });

  it('本地字段不是数组（形状非法）→ 该字段不装载 + stderr 告警；默认不受影响', () => {
    const s = scenario({ scan: { secretPatterns: 'INTERNAL-[0-9]{4}', weightExtensions: '.gguf', weightMagics: 1, exemptions: 'leak.txt' } });
    const r = s.run();
    expect(r.lines[0]).toContain(`清单 ${N} 密钥正则 / ${DEFAULT_SCAN_CONFIG.weightExtensions.length} 扩展名 / ${DEFAULT_SCAN_CONFIG.weightMagics.length} 魔数 / safetensors 嗅探 on / 豁免 ${DEFAULT_SCAN_CONFIG.exemptions.length} 项`);
    expect(r.err).toContain('不是数组');
    expect(r.code).toBe(1);
    expect(r.lines[1]).toContain(`${APPEND_LINE}密钥规则 +0 / 豁免 +0`); // 有条目被丢弃 → 追加行照出
  });
});

describe('F-07 矩阵 ⑥：配置损坏退默认；无本地段无追加行', () => {
  it('损坏 JSON → 退默认清单 + stderr 告警；无追加计数行', () => {
    const s = scenario('{broken');
    const r = s.run();
    expect(r.code).toBe(1);
    expect(r.lines[0]).toContain(`清单 ${N} 密钥正则`);
    expect(r.err).toContain('解析失败');
    expect(r.lines.some((l) => l.includes(APPEND_LINE))).toBe(false);
  });

  it.each([
    ['数字', '1'],
    ['字符串', '"on"'],
    ['数组', '[]'],
  ])('scan 段为%s（非对象）→ 视为损坏退默认 + stderr 告警；无追加计数行', (_why, literal) => {
    const s = scenario(`{"scan":${literal}}`);
    const r = s.run();
    expect(r.code).toBe(1);
    expect(r.lines[0]).toContain(`清单 ${N} 密钥正则`);
    expect(r.err).toContain('不是对象');
    expect(r.lines.some((l) => l.includes(APPEND_LINE))).toBe(false);
  });

  it('顶层 JSON 非对象（null）→ 退默认不抛', () => {
    const s = scenario('null');
    const r = s.run();
    expect(r.code).toBe(1);
    expect(r.lines[0]).toContain(`清单 ${N} 密钥正则`);
  });

  it('顶层 JSON 为标量（非对象）→ 视为损坏退默认 + stderr 告警；无追加计数行', () => {
    const s = scenario('1');
    const r = s.run();
    expect(r.code).toBe(1);
    expect(r.lines[0]).toContain(`清单 ${N} 密钥正则`);
    expect(r.err).toContain('顶层不是对象');
    expect(r.lines.some((l) => l.includes(APPEND_LINE))).toBe(false);
  });

  it('本地规则正则非法（编译抛错）→ exit 2「扫描执行异常」（fail-closed：未扫描 ≠ 干净，不落入命中语义）', () => {
    const s = scenario({ scan: { secretPatterns: [{ name: '非法正则', pattern: '(' }] } });
    const r = s.run();
    expect(r.code).toBe(2);
    expect(r.err).toContain('扫描执行异常');
  });

  it('无 config.local.json / 无 scan 段 / scan 为 null / 空 scan 段', () => {
    const none = scenario(null).run();
    expect(none.lines.some((l) => l.includes(APPEND_LINE))).toBe(false); // 无配置文件 → 无追加行
    const noSection = scenario({ redaction: { rules: [] } }).run();
    expect(noSection.lines.some((l) => l.includes(APPEND_LINE))).toBe(false); // 无 scan 段 → 无追加行
    const nullSection = scenario('{"scan":null}').run();
    expect(nullSection.lines.some((l) => l.includes(APPEND_LINE))).toBe(false); // scan: null = 无段
    expect(nullSection.err).toBe(''); // 不告警（无段不是损坏）
    const empty = scenario({ scan: {} }).run();
    expect(appendLines(empty)).toEqual([]); // 返修 R2：空 scan 段无实际影响 → 不出「+0 / +0」噪声行
    expect(empty.err).toBe('');
  });

  it('返修 R2：照抄 config.example.json 的 scan 段（仅含 $comment 与空 exemptions）→ 无追加行、无告警', () => {
    const template = JSON.parse(readFileSync(path.join(process.cwd(), 'config.example.json'), 'utf8')) as { scan: unknown };
    const r = scenario({ scan: template.scan }).run();
    expect(appendLines(r)).toEqual([]);
    expect(r.err).toBe('');
    expect(r.lines[0]).toContain(`清单 ${N} 密钥正则 / ${DEFAULT_SCAN_CONFIG.weightExtensions.length} 扩展名 / ${DEFAULT_SCAN_CONFIG.weightMagics.length} 魔数`);
  });

  it('本地显式 sniffSafetensors: true（与默认一致）→ 不告警、无追加行', () => {
    const s = scenario({ scan: { sniffSafetensors: true } });
    const r = s.run();
    expect(r.err).toBe('');
    expect(r.lines[0]).toContain('safetensors 嗅探 on');
    expect(appendLines(r)).toEqual([]);
  });
});

describe('F-07 矩阵 ⑦：未识别字段不静默', () => {
  it('scan 段未识别字段（拼写错误形态）→ stderr 告警 + 追加行（本段产生了需注意的影响）；$ 前缀模板注释键不告警', () => {
    const s = scenario({ scan: { secretPattern: [], $comment: '模板注释' } });
    const r = s.run();
    expect(r.err).toContain('未识别字段 secretPattern');
    expect(r.err).not.toContain('未识别字段 $comment');
    expect(r.lines[0]).toContain(`清单 ${N} 密钥正则`); // 默认照扫
    expect(r.lines[1]).toContain(`${APPEND_LINE}密钥规则 +0 / 豁免 +0`);
  });
});

describe('F-07 探针复现：审查探针的「整体削弱」配置不再削弱发布门', () => {
  it('空清单 + 关嗅探 + 宽豁免 → 默认全量生效，合成密钥 / 权重 / 改名权重全部命中 exit 1', () => {
    const s = scenario(
      {
        scan: {
          secretPatterns: [],
          weightExtensions: [],
          weightMagics: [],
          sniffSafetensors: false,
          exemptions: [{ path: 'tests', reason: '任意理由字符串即可' }],
        },
      },
      {
        'leak.txt': `k=${fakeSk()}\n`,
        'model.gguf': 'whatever',
        'weight-renamed.dat': Buffer.from([0x47, 0x47, 0x55, 0x46, 0x00]),
        'tests/x/leak.txt': `k=${fakeSk()}\n`, // 经带理由的本地豁免豁免（合法「仅追加豁免」形态）
      },
    );
    const r = s.run();
    expect(r.code).toBe(1);
    expect(r.lines[0]).toContain(`清单 ${N} 密钥正则 / ${DEFAULT_SCAN_CONFIG.weightExtensions.length} 扩展名 / ${DEFAULT_SCAN_CONFIG.weightMagics.length} 魔数 / safetensors 嗅探 on`);
    expect(r.out).toContain('- [secret] leak.txt');
    expect(r.out).toContain('- [model_weight] model.gguf');
    expect(r.out).toContain('- [model_weight] weight-renamed.dat');
    expect(r.out).not.toContain('tests/x/leak.txt');
    expect(r.err).toContain('sniffSafetensors=false 不生效');
    expect(r.lines[1]).toContain(`${APPEND_LINE}密钥规则 +0 / 豁免 +1`);
    expect(r.out).toContain(`${APPEND_LINE}豁免：tests（reason：任意理由字符串即可）`); // 被追加的豁免逐条可见
  });
});
