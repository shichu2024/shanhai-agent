import { describe, it, expect } from 'vitest';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDatabase } from '../src/db.js';
import { ConversationError, ConversationManager } from '../src/modules/conversation.js';
import type DatabaseT from 'better-sqlite3';
import type { Runtime } from '../src/runtime.js';
import { makeHarness, makeTempDir, registerAndRelease, sampleSpec, validInput, validOutput, fakeSecret } from './helpers.js';

// 第八阶段批次 8-1a（设计 V0.3 §4.2.2–§4.2.3；TASK-424）：会话表（conversation / conversation_turn）与 ConversationManager。
// 设计要点：不设回合状态列、不存回复文本（状态 JOIN task_record 派生，回复取任务 Trace）；新增表不是审计对象；
// userMessage 落库前过 redaction 管道（同 taskManager.createTask 的入库前脱敏）。

function dbOf(rt: Runtime): DatabaseT.Database {
  return (rt as unknown as { db: DatabaseT.Database }).db;
}

interface ColDef { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }

function cols(db: DatabaseT.Database, table: string): unknown[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as ColDef[]).map((c) => [c.name, c.type, c.notnull, c.pk]);
}

describe('WP8-1A 会话表契约（src/db.ts migrate 末尾；CREATE TABLE IF NOT EXISTS，零回填）', () => {
  it('conversation / conversation_turn 列与列型（新库）', () => {
    const h = makeHarness();
    // 主键为 rowid 表的 TEXT PRIMARY KEY：notnull 位为 0、pk = 1（与 task_record.taskId 等既有表同形态）
    expect(cols(dbOf(h.rt), 'conversation')).toEqual([
      ['conversationId', 'TEXT', 0, 1],
      ['agentId', 'TEXT', 1, 0],
      ['title', 'TEXT', 0, 0],
      ['createdAt', 'TEXT', 1, 0],
      ['lastTurnAt', 'TEXT', 0, 0],
    ]);
    expect(cols(dbOf(h.rt), 'conversation_turn')).toEqual([
      ['turnId', 'TEXT', 0, 1],
      ['conversationId', 'TEXT', 1, 0],
      ['turnNo', 'INTEGER', 1, 0],
      ['taskId', 'TEXT', 1, 0],
      ['userMessage', 'TEXT', 1, 0],
      ['executorPid', 'INTEGER', 0, 0],
      ['executorStartedAt', 'TEXT', 0, 0],
      ['createdAt', 'TEXT', 1, 0],
    ]);
  });

  it('两索引 idx_turn_conversation(conversationId, turnNo) / idx_turn_task(taskId) + UNIQUE(conversationId, turnNo) 约束', () => {
    const h = makeHarness();
    const db = dbOf(h.rt);
    const indexes = (db.prepare("SELECT name, `unique` FROM pragma_index_list('conversation_turn')").all() as { name: string; unique: number }[]);
    expect(indexes.map((i) => i.name).sort()).toEqual([
      'idx_turn_conversation', 'idx_turn_task',
      'sqlite_autoindex_conversation_turn_1', 'sqlite_autoindex_conversation_turn_2', // 主键 turnId + UNIQUE (conversationId, turnNo)
    ]);
    const colsOf = (name: string) => (db.prepare(`SELECT name FROM pragma_index_info('${name}')`).all() as { name: string }[]).map((c) => c.name);
    expect(colsOf('idx_turn_conversation')).toEqual(['conversationId', 'turnNo']);
    expect(colsOf('idx_turn_task')).toEqual(['taskId']);
    // 自动索引编号次序随 SQLite 版本（UNIQUE 约束先于主键建索引），按列集比较
    const uniqueOnTurnNo = indexes.filter((i) => i.unique === 1).map((i) => colsOf(i.name)).sort((a, b) => a.length - b.length);
    expect(uniqueOnTurnNo).toEqual([['turnId'], ['conversationId', 'turnNo']]); // UNIQUE (conversationId, turnNo) 库层兜底
  });

  it('幂等：同一库重复迁移不报错且表定义不变；存量库（无两表）打开即补建', () => {
    let handle: ReturnType<typeof openDatabase> | undefined;
    const dataDir = makeTempDir('conv-mig', () => handle?.db.close());
    handle = openDatabase(dataDir);
    // 构造 8-1a 之前的库形态：现行迁移建库后摘掉两表（其余结构 = 存量库原貌）
    handle.db.exec('DROP TABLE conversation_turn; DROP TABLE conversation;');
    handle.db.close();

    handle = openDatabase(dataDir); // 存量库原地升级：IF NOT EXISTS 补建
    const tables = (handle.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'conversation%'").all() as { name: string }[]).map((t) => t.name).sort();
    expect(tables).toEqual(['conversation', 'conversation_turn']);
    const ddl = (handle.db.prepare("SELECT name, sql FROM sqlite_master WHERE name IN ('conversation','conversation_turn','idx_turn_conversation','idx_turn_task') ORDER BY name").all() as { sql: string }[]).map((r) => r.sql);
    handle.db.close();

    handle = openDatabase(dataDir); // 再迁移一次：幂等
    const ddlAgain = (handle.db.prepare("SELECT name, sql FROM sqlite_master WHERE name IN ('conversation','conversation_turn','idx_turn_conversation','idx_turn_task') ORDER BY name").all() as { sql: string }[]).map((r) => r.sql);
    expect(ddlAgain).toEqual(ddl);
  });
});

describe('WP8-1A ConversationManager（组合根暴露 rt.conversations）', () => {
  function seedAgent(h: ReturnType<typeof makeHarness>, agentId = 'conv-a'): void {
    registerAndRelease(h.rt, sampleSpec({ agentId }));
  }

  function newTask(h: ReturnType<typeof makeHarness>, agentId = 'conv-a'): string {
    return h.rt.tasks.createTask(agentId, validInput, 't');
  }

  it('rt.conversations 为 ConversationManager 实例；建会话（缺省 uuid / 显式 id 与标题）、getConversation、listConversations 排序', () => {
    const h = makeHarness();
    expect(h.rt.conversations).toBeInstanceOf(ConversationManager);
    seedAgent(h);
    const a = h.rt.conversations.createConversation('conv-a', { conversationId: 'c-a', title: '标题A' });
    expect(a).toEqual({ conversationId: 'c-a', agentId: 'conv-a', title: '标题A', createdAt: expect.any(String), lastTurnAt: null });
    expect(Number.isNaN(Date.parse(a.createdAt))).toBe(false);
    const b = h.rt.conversations.createConversation('conv-a');
    expect(b.conversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(b).toMatchObject({ title: null, lastTurnAt: null });
    expect(h.rt.conversations.getConversation('c-a')).toEqual(a);
    expect(h.rt.conversations.getConversation('nope')).toBeNull();
    // 最近活跃在前：无回合的会话按 createdAt 倒序
    expect(h.rt.conversations.listConversations().map((c) => c.conversationId)).toEqual([b.conversationId, 'c-a']);
    h.rt.conversations.appendTurn('c-a', 1, newTask(h), '你好');
    expect(h.rt.conversations.listConversations().map((c) => c.conversationId)).toEqual(['c-a', b.conversationId]); // 有回合的会话 lastTurnAt 最新
    expect(h.rt.conversations.getConversation('c-a')!.lastTurnAt).not.toBeNull();
  });

  it('appendTurn：落行（turnId / turnNo / taskId / userMessage / executor 空）、lastTurnAt = 回合 createdAt；turnsOf 按 turnNo 升序', () => {
    const h = makeHarness();
    seedAgent(h);
    const cm = h.rt.conversations;
    cm.createConversation('conv-a', { conversationId: 'c-1' });
    const t1 = cm.appendTurn('c-1', 1, newTask(h), '第一句');
    expect(t1).toEqual({
      turnId: expect.any(String), conversationId: 'c-1', turnNo: 1, taskId: expect.any(String),
      userMessage: '第一句', executorPid: null, executorStartedAt: null, createdAt: expect.any(String),
    });
    const t2 = cm.appendTurn('c-1', 2, newTask(h), '第二句');
    expect(cm.getConversation('c-1')!.lastTurnAt).toBe(t2.createdAt);
    expect(cm.turnsOf('c-1').map((t) => t.turnNo)).toEqual([1, 2]);
    expect(cm.turnsOf('nope')).toEqual([]);
    expect(cm.turnOfTask(t1.taskId)).toEqual(t1);
    expect(cm.turnOfTask('no-such-task')).toBeNull();
  });

  it('appendTurn 同事务校验 turnNo 连续：跳号 / 重复号 → 拒绝且不落行；未知会话 → 拒绝；UNIQUE 约束兜底', () => {
    const h = makeHarness();
    seedAgent(h);
    const cm = h.rt.conversations;
    cm.createConversation('conv-a', { conversationId: 'c-2' });
    const codeOf = (fn: () => unknown): string => {
      try { fn(); } catch (err) { expect(err).toBeInstanceOf(ConversationError); return (err as ConversationError).code; }
      throw new Error('未抛出 ConversationError');
    };
    expect(codeOf(() => cm.appendTurn('c-2', 2, newTask(h), '跳号'))).toBe('turn_not_contiguous');
    cm.appendTurn('c-2', 1, newTask(h), '一');
    expect(() => cm.appendTurn('c-2', 1, newTask(h), '重复')).toThrow(/turnNo/);
    expect(codeOf(() => cm.appendTurn('c-2', 3, newTask(h), '跳号'))).toBe('turn_not_contiguous');
    expect(cm.turnsOf('c-2').map((t) => t.userMessage)).toEqual(['一']); // 失败的追加零写入
    expect(codeOf(() => cm.appendTurn('no-such', 1, newTask(h), 'x'))).toBe('conversation_not_found');
    // 库层兜底：绕过 Manager 直插同 (conversationId, turnNo) → UNIQUE 拒绝
    expect(() => dbOf(h.rt).prepare("INSERT INTO conversation_turn (turnId, conversationId, turnNo, taskId, userMessage, createdAt) VALUES ('x', 'c-2', 1, 't', 'm', '2026-01-01T00:00:00.000000000Z')").run()).toThrow(/UNIQUE/);
  });

  it('setExecutor(turnId, pid, startedAt) / clearExecutor(turnId)：登记与清空最近一次 spawn 的 pid', () => {
    const h = makeHarness();
    seedAgent(h);
    const cm = h.rt.conversations;
    cm.createConversation('conv-a', { conversationId: 'c-3' });
    const turn = cm.appendTurn('c-3', 1, newTask(h), '一');
    cm.setExecutor(turn.turnId, 4242, '2026-12-14T00:00:00.000000000Z');
    expect(cm.turnsOf('c-3')[0]).toMatchObject({ executorPid: 4242, executorStartedAt: '2026-12-14T00:00:00.000000000Z' });
    cm.clearExecutor(turn.turnId);
    expect(cm.turnsOf('c-3')[0]).toMatchObject({ executorPid: null, executorStartedAt: '2026-12-14T00:00:00.000000000Z' }); // 仅清 pid（启动时点留作历史）
    cm.setExecutor('no-such-turn', 1, null); // 未知回合：无行可改，不抛
    cm.clearExecutor('no-such-turn');
  });

  it('deleteConversation：仅删除尚无回合的会话（true）；有回合的会话不删（false，行保留）；不存在 → false', () => {
    const h = makeHarness();
    seedAgent(h);
    const cm = h.rt.conversations;
    cm.createConversation('conv-a', { conversationId: 'c-del-empty' });
    cm.createConversation('conv-a', { conversationId: 'c-del-turns' });
    const taskId = newTask(h);
    cm.appendTurn('c-del-turns', 1, taskId, 'm');
    expect(cm.deleteConversation('c-del-empty')).toBe(true);
    expect(cm.getConversation('c-del-empty')).toBeNull();
    expect(cm.deleteConversation('c-del-turns')).toBe(false); // 回合是历史，不随会话删除
    expect(cm.getConversation('c-del-turns')).not.toBeNull();
    expect(cm.turnsOf('c-del-turns')).toHaveLength(1);
    expect(cm.deleteConversation('no-such')).toBe(false);
  });

  it('turnsByStatus(...)：JOIN task_record 派生回合状态（全库按 createdAt / 单会话按 turnNo），携带 ownerHeartbeatAt', async () => {
    const h = makeHarness([{ kind: 'text', text: JSON.stringify(validOutput()) }]);
    seedAgent(h);
    const cm = h.rt.conversations;
    cm.createConversation('conv-a', { conversationId: 'c-a' });
    cm.createConversation('conv-a', { conversationId: 'c-b' });
    const ok = cm.appendTurn('c-a', 1, newTask(h), '成功回合');
    const running = cm.appendTurn('c-a', 2, newTask(h), '运行回合');
    const queued = cm.appendTurn('c-b', 1, newTask(h), '排队回合');
    expect((await h.rt.tasks.runTask(ok.taskId)).status).toBe('succeeded');
    dbOf(h.rt).prepare("UPDATE task_record SET status = 'running', ownerHeartbeatAt = 123 WHERE taskId = ?").run(running.taskId);

    expect(cm.turnsByStatus(['succeeded']).map((t) => [t.conversationId, t.turnNo, t.status])).toEqual([['c-a', 1, 'succeeded']]);
    const runningRows = cm.turnsByStatus(['running'], 'c-a');
    expect(runningRows).toHaveLength(1);
    expect(runningRows[0]).toMatchObject({ turnId: running.turnId, status: 'running', ownerHeartbeatAt: 123 });
    expect(cm.turnsByStatus(['queued', 'running']).map((t) => t.turnNo)).toEqual([2, 1]); // 全库口径：按回合落库先后
    expect(cm.turnsByStatus(['queued', 'running'], 'c-b').map((t) => t.turnId)).toEqual([queued.turnId]);
    expect(cm.turnsByStatus(['cancelled'])).toEqual([]);
    expect(cm.turnsByStatus(['queued'], 'nope')).toEqual([]);
  });

  it('userMessage 落库前过 redaction 管道：含密钥消息行内零命中 + [REDACTED:*]（与 task_record.input 同实例）', () => {
    const h = makeHarness();
    seedAgent(h);
    const cm = h.rt.conversations;
    cm.createConversation('conv-a', { conversationId: 'c-secret' });
    const secret = fakeSecret();
    const taskId = h.rt.tasks.createTask('conv-a', { topic: `含密钥 ${secret}` }, 't');
    const turn = cm.appendTurn('c-secret', 1, taskId, `消息含密钥 ${secret} 与邮箱 a@b.cn`);
    const row = dbOf(h.rt).prepare('SELECT userMessage FROM conversation_turn WHERE turnId = ?').get(turn.turnId) as { userMessage: string };
    expect(row.userMessage).not.toContain(secret);
    expect(row.userMessage).toContain('[REDACTED:');
    expect(row.userMessage).toContain('[REDACTED:email]');
    expect(turn.userMessage).toBe(row.userMessage);
  });
});

describe('wp8-1a 会话表独立打开（不经 Runtime）', () => {
  it('openDatabase 即建两表（迁移末尾、与 Runtime 无关）', () => {
    let handle: ReturnType<typeof openDatabase> | undefined;
    const dataDir = makeTempDir('conv-raw', () => handle?.db.close());
    handle = openDatabase(dataDir);
    const db = new Database(path.join(dataDir, 'shanhai.db'), { readonly: true });
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name LIKE 'idx_turn%' OR name IN ('conversation','conversation_turn')").all() as { name: string }[]).map((r) => r.name).sort();
    db.close();
    expect(names).toEqual(['conversation', 'conversation_turn', 'idx_turn_conversation', 'idx_turn_task']);
  });
});
