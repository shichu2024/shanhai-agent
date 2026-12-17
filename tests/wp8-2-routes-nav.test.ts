import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseHash, type PortalUiRoute } from '../src/portal/ui/routes.js';
import { PRIMARY_NAV, activeNavKey, beastHeaderOf } from '../src/portal/ui/nav.js';
import { renderContent } from '../src/portal/ui/pages.js';

// 第八阶段批次 8-2（设计 V0.3a §4.1.1；TASK-436）：路由 / 导航 / 首页切换——
//   默认落点 chat、#/chat 与 #/chat/:id（含畸形编码守卫）、既有 12 个 view 路由不变、
//   一级导航首位「麒麟·对话」（P8-D1）、两 view 高亮与页头神兽行、index.html 导航项与 nav.ts 一致、
//   not-found「返回首页」→ #/chat。TDD：本文件先于实现落库（红证据见归档）。

/** P8-D1：仅麒麟解除占位；朱雀 / 九尾狐 / 饕餮维持零出现 */
const REMAINING_PLACEHOLDER_BEASTS = /朱雀|九尾狐|饕餮/;

const LEGACY_VIEWS: ReadonlyArray<{ hash: string; route: PortalUiRoute }> = [
  { hash: '#/tasks', route: { view: 'tasks' } },
  { hash: '#/tasks/t-123', route: { view: 'task-detail', id: 't-123' } },
  { hash: '#/approvals', route: { view: 'approvals' } },
  { hash: '#/approvals/req-9', route: { view: 'approval-detail', id: 'req-9' } },
  { hash: '#/observe', route: { view: 'observe' } },
  { hash: '#/observe/capabilities', route: { view: 'observe-capabilities' } },
  { hash: '#/observe/evolution', route: { view: 'observe-evolution' } },
  { hash: '#/observe/evolution/c-1', route: { view: 'observe-evolution-detail', id: 'c-1' } },
  { hash: '#/observe/evidence', route: { view: 'observe-evidence' } },
  { hash: '#/agents', route: { view: 'agents' } },
  { hash: '#/agents/smoke-a', route: { view: 'agent-detail', id: 'smoke-a' } },
];

describe('8-2 路由（§4.1.1：默认落点 chat + 两个新 view + 既有路由不变）', () => {
  it('默认落点：空 hash 与 #/ → chat；#/tasks 仍为任务页', () => {
    expect(parseHash('').route).toEqual({ view: 'chat' });
    expect(parseHash('#/').route).toEqual({ view: 'chat' });
    expect(parseHash('#/?x=1').route).toEqual({ view: 'chat' });
    expect(parseHash('#/?x=1').query).toEqual({ x: '1' });
    expect(parseHash('#/tasks').route).toEqual({ view: 'tasks' });
  });

  it('#/chat 与 #/chat/:id 解码（含 id 解码与查询串）', () => {
    expect(parseHash('#/chat').route).toEqual({ view: 'chat' });
    expect(parseHash('#/chat/conv-1').route).toEqual({ view: 'chat-conversation', id: 'conv-1' });
    expect(parseHash('#/chat/a%2Fb').route).toEqual({ view: 'chat-conversation', id: 'a/b' });
    expect(parseHash('#/chat/conv-1?x=1').query).toEqual({ x: '1' });
  });

  it('#/chat/:id 畸形百分号编码 → not-found（复用详情路由守卫，不抛 URIError）', () => {
    const r: PortalUiRoute = parseHash('#/chat/%E0%A4%A').route;
    expect(r).toEqual({ view: 'not-found', hash: '#/chat/%E0%A4%A' });
  });

  it('既有 12 个 view 路由不变（11 条已知 hash + not-found）', () => {
    for (const { hash, route } of LEGACY_VIEWS) expect(parseHash(hash).route, hash).toEqual(route);
    expect(parseHash('#/nope/deep').route).toEqual({ view: 'not-found', hash: '#/nope/deep' });
    expect(parseHash('#/chat/conv-1/extra').route).toEqual({ view: 'not-found', hash: '#/chat/conv-1/extra' });
  });

  it('view 总数 = 12 既有 + 2 新增', () => {
    const views = new Set<string>([...LEGACY_VIEWS.map((v) => v.route.view), 'not-found', 'chat', 'chat-conversation']);
    expect(views.size).toBe(14);
  });
});

describe('8-2 导航（首位「麒麟·对话」+ 两 view 高亮 + 页头神兽行）', () => {
  it('一级导航四项：麒麟·对话居首，其余三项不变', () => {
    expect(PRIMARY_NAV.map((n) => n.label)).toEqual(['麒麟·对话', '应龙·任务', '玄武·审批', '观测']);
    expect(PRIMARY_NAV.map((n) => n.hash)).toEqual(['#/chat', '#/tasks', '#/approvals', '#/observe']);
    expect(PRIMARY_NAV.map((n) => n.key)).toEqual(['chat', 'tasks', 'approvals', 'observe']);
  });

  it('activeNavKey：chat / chat-conversation → chat；未知名不高亮', () => {
    expect(activeNavKey('chat')).toBe('chat');
    expect(activeNavKey('chat-conversation')).toBe('chat');
    expect(activeNavKey('tasks')).toBe('tasks');
    expect(activeNavKey('not-found')).toBeNull();
  });

  it('神兽行：两对话 view 为麒麟；tagline 不承诺未落地能力，无「自动路由」表述', () => {
    for (const view of ['chat', 'chat-conversation'] as const) {
      const h = beastHeaderOf(view);
      expect(h?.beast).toBe('麒麟');
      expect(h?.icon).toBe('麒');
      expect(h?.engineer).toBe('对话');
      expect(h?.tagline.length).toBeGreaterThan(0);
      expect(h?.tagline).not.toMatch(/自动路由|自动分派|正在输入|正在生成/);
    }
    expect(beastHeaderOf('observe')).toBeNull();
  });

  it('导航与神兽行：朱雀 / 九尾狐 / 饕餮零出现（P8-D1 仅解除麒麟）', () => {
    const all = [...PRIMARY_NAV].map((n) => `${n.label}${n.hash}`).join('/');
    for (const view of ['chat', 'chat-conversation'] as const) {
      const h = beastHeaderOf(view)!;
      expect(REMAINING_PLACEHOLDER_BEASTS.test(`${h.beast}${h.engineer}${h.tagline}`)).toBe(false);
    }
    expect(REMAINING_PLACEHOLDER_BEASTS.test(all)).toBe(false);
  });

  it('index.html 导航项与 nav.ts 一致（首位麒麟·对话；href / data-nav 逐项对齐）', () => {
    const html = readFileSync(path.resolve(process.cwd(), 'src', 'portal', 'public', 'index.html'), 'utf8');
    const items = [...html.matchAll(/<a href="(#[^"]+)" data-nav="([^"]+)" class="nav-link">([^<]+)<\/a>/g)].map((m) => ({ hash: m[1], key: m[2], label: m[3] }));
    expect(items).toEqual(PRIMARY_NAV.map((n) => ({ hash: n.hash, key: n.key, label: n.label })));
  });
});

describe('8-2 页面壳（两新 view 加载态壳 + not-found 返回首页 → #/chat）', () => {
  it('#/chat 与 #/chat/:id 渲染麒麟页头 + 加载态壳（数据由控制器挂载）', () => {
    for (const hash of ['#/chat', '#/chat/conv-1']) {
      const html = renderContent(parseHash(hash).route, {});
      expect(html).toContain('麒麟');
      expect(html).toContain('加载中');
      expect(html).not.toContain('建设中');
      expect(REMAINING_PLACEHOLDER_BEASTS.test(html)).toBe(false);
    }
  });

  it('not-found「返回首页」指向 #/chat', () => {
    const html = renderContent({ view: 'not-found', hash: '#/nope' }, {});
    expect(html).toContain('href="#/chat"');
    expect(html).not.toContain('href="#/tasks"');
  });
});
