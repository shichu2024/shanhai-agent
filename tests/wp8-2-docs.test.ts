import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// 第八阶段批次 8-2（设计 V0.3a §4.1.1 P8-D1 / §4.8；TASK-436）：文档回写守卫——
//   phase7 §15.1 第三层与 §15.3 追加指向 P8-D1 的修订注记（不删原文）；
//   README 增「优化循环说明」段（谁在何时按什么规则立批 + 数据在哪看）；README 保持 LF 行尾（TASK-428 P3-①）。

const read = (rel: string): string => readFileSync(path.resolve(process.cwd(), rel), 'utf8');

describe('8-2 P8-D1 回写 phase7（§15.1 第三层 / §15.3 追加注记，不删原文）', () => {
  const doc = read('docs/phase7/01-山海门户界面重设计-V0.3.md');
  const lines = doc.split('\n');

  it('§15.1 第三层原文保留，其后紧随指向 P8-D1 的修订注记（解除仅对麒麟的占位约束，映射为「麒麟·对话」；其余三神兽维持零出现）', () => {
    const at = lines.findIndex((l) => l.startsWith('**第三层｜占位（本期零出现）**'));
    expect(at).toBeGreaterThan(0);
    expect(lines[at]).toContain('麒麟（门户/交互层，尚未实现）');
    const note = lines.slice(at + 1, at + 6).join('\n');
    expect(note).toContain('P8-D1');
    expect(note).toContain('麒麟·对话');
    expect(note).toMatch(/朱雀[\s\S]*九尾狐[\s\S]*饕餮/);
    expect(note).toContain('维持零出现');
    expect(note).toContain('docs/phase8/01-山海门户对话入口设计-V0.3.md');
  });

  it('§15.3 原文保留并追加 P8-D1 注记；§12-8 原文保留', () => {
    const at = lines.findIndex((l) => l.startsWith('### 15.3 边界声明'));
    expect(at).toBeGreaterThan(0);
    const section = lines.slice(at, at + 12).join('\n');
    expect(section).toContain('占位神兽零出现为硬约束（§12-8），任何批次 PR 出现占位神兽相关文案/路由即不通过。'); // 原文保留
    expect(section).toContain('P8-D1');
    expect(section).toContain('仅对麒麟');
    expect(doc).toContain('8. 占位神兽（麒麟/朱雀/九尾狐/饕餮）在功能承诺中零出现（见 §15.3）。');
  });
});

describe('8-2 README「优化循环说明」段（§4.8）', () => {
  const readme = read('README.md');

  it('说明段存在并覆盖：立批规则（每日巡检 + 三角色对抗设计 + 反方复核 + 终审合入）与数据位置（任务页来源列 + Multica）', () => {
    const at = readme.indexOf('## 优化循环说明');
    expect(at).toBeGreaterThan(0);
    const section = readme.slice(at, readme.indexOf('\n## ', at + 1) > 0 ? readme.indexOf('\n## ', at + 1) : undefined);
    for (const keyword of ['每日巡检', '三角色', '方案设计师', '反方审查官', '综合决策官', '开发执行官', '终审', '来源列', 'Multica', '对话', '委托', 'CLI']) {
      expect(section, keyword).toContain(keyword);
    }
  });

  it('页面清单与对话入口已更新（麒麟·对话为默认首页）', () => {
    expect(readme).toContain('麒麟·对话');
    expect(readme).toContain('#/chat');
    expect(readme).toContain('来源');
  });

  it('行尾保持 LF（TASK-428 P3-①）', () => {
    expect(readme.includes('\r')).toBe(false);
  });
});
