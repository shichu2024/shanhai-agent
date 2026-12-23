import type Database from 'better-sqlite3';
import { uuid } from '../hash.js';
import { nowNs } from './traceRecorder.js';
import { redactValue, type RedactionPolicy } from './redaction.js';
import type { TaskStatus } from '../types.js';
import type { DiscussionTurnMeta, DiscussionTurnRow } from './discussionStore.js';

// 第八阶段批次 8-1a（设计 V0.3 §4.2.2–§4.2.3；TASK-424）：会话模型——「一轮对话 = 一个任务」的门户自有索引层。
// 预算 / 审批 / Trace / 恢复的最小单位仍是 task_record 一行；本模块只做会话与回合的索引：
//   - 不设回合状态列、不存回复文本：回合状态 JOIN task_record 派生（turnsByStatus），回复取任务 Trace 的 task_succeeded.output；
//   - 新增表不是审计对象（同 pause_snapshot 口径），不新增 TraceEventType / AuditEventType；
//   - userMessage 落库前过 redaction 管道（与 taskManager.createTask 的入库前脱敏同一实例）；
//   - 键关系均为逻辑外键（turn → task_record），本库无 SQL FOREIGN KEY。

export interface ConversationRow {
  conversationId: string;
  /** 8A：会话 Agent（会话级绑定——首条消息的 agentId）；8B 起为主 Agent（§12.2） */
  agentId: string;
  title: string | null;
  createdAt: string;
  /** 最近一个回合的落库时刻（无回合 = NULL）——会话列表「最近活跃在前」的排序键 */
  lastTurnAt: string | null;
}

export interface ConversationTurnRow {
  turnId: string;
  conversationId: string;
  turnNo: number;
  /** 本回合绑定的任务（一轮对话 = 一个任务） */
  taskId: string;
  /** 已过 redaction 管道 */
  userMessage: string;
  /** 本回合最近一次 spawn（运行或续跑）的子进程 pid——重启对账的落盘证据（§5.7）；NULL = 无在途执行进程 */
  executorPid: number | null;
  /** 该次 spawn 的时刻（RFC3339） */
  executorStartedAt: string | null;
  createdAt: string;
}

/** 回合 + 派生的任务状态（JOIN task_record）——boot 对账与历史块取数用；agentId = 回合任务的 Agent（8B-1a：@ 回合即被点 Agent） */
export interface TurnWithStatus extends ConversationTurnRow {
  status: TaskStatus;
  ownerHeartbeatAt: number | null;
  agentId: string;
}

/** 会话参与者角色：primary = 会话主 Agent（conversation.agentId）；member = 后续加入的对话 Agent */
export type ParticipantRole = 'primary' | 'member';

/** 8B-1a（设计 V0.3a §12.2）：会话参与者行 */
export interface ParticipantRow {
  conversationId: string;
  agentId: string;
  role: ParticipantRole;
  /** 加入时刻（RFC3339） */
  joinedAt: string;
}

export type ConversationErrorCode = 'conversation_not_found' | 'turn_not_contiguous';

/** 结构化错误（8-1b 映射 HTTP 400 / 404） */
export class ConversationError extends Error {
  constructor(message: string, readonly code: ConversationErrorCode) {
    super(message);
    this.name = 'ConversationError';
  }
}

export interface ConversationDeps {
  db: Database.Database;
  /** 同一 redactionPolicy（与 TaskManager / TraceRecorder 共用实例——前置不可削依赖） */
  redaction: RedactionPolicy;
}

export class ConversationManager {
  constructor(private readonly deps: ConversationDeps) {}

  createConversation(agentId: string, opts: { conversationId?: string; title?: string } = {}): ConversationRow {
    const row: ConversationRow = {
      conversationId: opts.conversationId ?? uuid(),
      agentId,
      title: opts.title ?? null,
      createdAt: nowNs(),
      lastTurnAt: null,
    };
    const { db } = this.deps;
    // 8B-1a：会话行与主 Agent 参与者行同事务落库（不留无主 Agent 的会话）
    db.transaction(() => {
      db
        .prepare('INSERT INTO conversation (conversationId, agentId, title, createdAt, lastTurnAt) VALUES (?,?,?,?,?)')
        .run(row.conversationId, row.agentId, row.title, row.createdAt, null);
      db
        .prepare("INSERT INTO conversation_participant (conversationId, agentId, role, joinedAt) VALUES (?,?,'primary',?)")
        .run(row.conversationId, row.agentId, row.createdAt);
    })();
    return row;
  }

  getConversation(conversationId: string): ConversationRow | null {
    return (this.deps.db.prepare('SELECT * FROM conversation WHERE conversationId = ?').get(conversationId) as ConversationRow | undefined) ?? null;
  }

  /** 会话列表：最近活跃在前（lastTurnAt，无回合按 createdAt；同刻按落库先后）。
   *  8-1b：可选 { limit, offset } 分页（两者皆缺省 = 全量，行为不变）；limit 单独给出时 offset=0，offset 单独给出时不限条数。 */
  listConversations(opts: { limit?: number; offset?: number } = {}): ConversationRow[] {
    const order = 'SELECT * FROM conversation ORDER BY COALESCE(lastTurnAt, createdAt) DESC, rowid DESC';
    const hasLimit = opts.limit !== undefined;
    const hasOffset = opts.offset !== undefined;
    if (!hasLimit && !hasOffset) return this.deps.db.prepare(order).all() as ConversationRow[];
    return this.deps.db
      .prepare(`${order} LIMIT ? OFFSET ?`)
      .all(hasLimit ? opts.limit : -1, hasOffset ? opts.offset : 0) as ConversationRow[];
  }

  /** 会话总数（8-1b：会话列表分页的 total，不受 limit / offset 影响） */
  countConversations(): number {
    return (this.deps.db.prepare('SELECT COUNT(*) AS c FROM conversation').get() as { c: number }).c;
  }

  /** 删除尚无回合的会话（8-1b，TASK-424 反方 P3-⑥）：有回合不删、返回 false；会话不存在亦返回 false。 */
  deleteConversation(conversationId: string): boolean {
    const { db } = this.deps;
    return db.transaction((): boolean => {
      const hasTurn = db.prepare('SELECT 1 FROM conversation_turn WHERE conversationId = ? LIMIT 1').get(conversationId);
      if (hasTurn) return false;
      const deleted = db.prepare('DELETE FROM conversation WHERE conversationId = ?').run(conversationId).changes > 0;
      if (deleted) db.prepare('DELETE FROM conversation_participant WHERE conversationId = ?').run(conversationId); // 8B-1a：随空会话一并清
      return deleted;
    })();
  }

  /**
   * 会话参与者（8B-1a，§12.2）：主 Agent 在前，成员按加入先后。
   * 读时合成兜底：会话存在但参与者行缺失（迁移回填之前的读取 / 行被外部清除）→ 以会话行 agentId 合成 primary，零写入；会话不存在 → 空数组。
   */
  participantsOf(conversationId: string): ParticipantRow[] {
    const { db } = this.deps;
    const rows = db
      .prepare(
        `SELECT conversationId, agentId, role, joinedAt FROM conversation_participant
         WHERE conversationId = ? ORDER BY CASE role WHEN 'primary' THEN 0 ELSE 1 END, joinedAt, rowid`,
      )
      .all(conversationId) as ParticipantRow[];
    if (rows.length > 0) return rows;
    const conv = this.getConversation(conversationId);
    if (conv === null) return rows;
    return [{ conversationId, agentId: conv.agentId, role: 'primary', joinedAt: conv.createdAt }];
  }

  /** 加入参与者（幂等：已存在 → 返回既有行，角色与加入时刻不变）；会话不存在 → ConversationError(conversation_not_found)，不落行。
   *  只写索引层；对话形态与已发布校验在 API 层（api.ts），同一实现 chatCompat.isChatCompatible。 */
  addParticipant(conversationId: string, agentId: string): ParticipantRow {
    const { db } = this.deps;
    return db.transaction((): ParticipantRow => {
      const conv = db.prepare('SELECT createdAt FROM conversation WHERE conversationId = ?').get(conversationId) as { createdAt: string } | undefined;
      if (!conv) throw new ConversationError(`会话不存在：${conversationId}`, 'conversation_not_found');
      const existing = db
        .prepare('SELECT conversationId, agentId, role, joinedAt FROM conversation_participant WHERE conversationId = ? AND agentId = ?')
        .get(conversationId, agentId) as ParticipantRow | undefined;
      if (existing) return existing;
      const row: ParticipantRow = { conversationId, agentId, role: 'member', joinedAt: nowNs() };
      db.prepare("INSERT INTO conversation_participant (conversationId, agentId, role, joinedAt) VALUES (?,?, 'member', ?)").run(conversationId, agentId, row.joinedAt);
      return row;
    })();
  }

  /**
   * 追加回合（同事务）：校验 turnNo 连续（= 既有最大轮次 + 1，首轮回合 = 1；库层 UNIQUE (conversationId, turnNo) 兜底）
   * → 落行（userMessage 过脱敏管道）→ 刷新会话 lastTurnAt。任一步失败整笔回滚（不留半行）。
   */
  appendTurn(conversationId: string, turnNo: number, taskId: string, userMessage: string, discussion?: DiscussionTurnMeta): ConversationTurnRow {
    const { db, redaction } = this.deps;
    return db.transaction((): ConversationTurnRow => {
      const conv = db.prepare('SELECT conversationId FROM conversation WHERE conversationId = ?').get(conversationId) as { conversationId: string } | undefined;
      if (!conv) throw new ConversationError(`会话不存在：${conversationId}`, 'conversation_not_found');
      const max = (db.prepare('SELECT MAX(turnNo) AS m FROM conversation_turn WHERE conversationId = ?').get(conversationId) as { m: number | null }).m;
      if (turnNo !== (max ?? 0) + 1) {
        throw new ConversationError(`回合序号不连续：会话 ${conversationId} 期望第 ${(max ?? 0) + 1} 轮，收到 turnNo=${turnNo}`, 'turn_not_contiguous');
      }
      const createdAt = nowNs();
      const turnId = uuid();
      const redacted = redactValue(userMessage, redaction) as string; // 入库前脱敏（同 createTask 的 input 口径）
      db.prepare(
        `INSERT INTO conversation_turn (turnId, conversationId, turnNo, taskId, userMessage, executorPid, executorStartedAt, createdAt)
         VALUES (?,?,?,?,?,NULL,NULL,?)`,
      ).run(turnId, conversationId, turnNo, taskId, redacted, createdAt);
      // 8C-1：互谈发言回合——同事务落 discussion_turn（发言位由编排方给定；turnId 即 conversation_turn.turnId）
      if (discussion !== undefined) {
        db.prepare('INSERT INTO discussion_turn (turnId, discussionId, seqNo, role, speakerAgentId, roundNo) VALUES (?,?,?,?,?,?)').run(
          turnId,
          discussion.discussionId,
          discussion.seqNo,
          discussion.role,
          discussion.speakerAgentId,
          discussion.roundNo,
        );
      }
      db.prepare('UPDATE conversation SET lastTurnAt = ? WHERE conversationId = ?').run(createdAt, conversationId);
      return { turnId, conversationId, turnNo, taskId, userMessage: redacted, executorPid: null, executorStartedAt: null, createdAt };
    })();
  }

  /** 会话全部回合（按 turnNo 升序） */
  turnsOf(conversationId: string): ConversationTurnRow[] {
    return this.deps.db.prepare('SELECT * FROM conversation_turn WHERE conversationId = ? ORDER BY turnNo').all(conversationId) as ConversationTurnRow[];
  }

  /** 按任务反查回合（idx_turn_task）；非回合任务（CLI / 委托）→ null */
  turnOfTask(taskId: string): ConversationTurnRow | null {
    return (this.deps.db.prepare('SELECT * FROM conversation_turn WHERE taskId = ?').get(taskId) as ConversationTurnRow | undefined) ?? null;
  }

  /**
   * 批量只读反查（第八阶段 8-2，设计 V0.3a §4.8）：给定任务 id 集合中属于对话回合的那部分（idx_turn_task）。
   * 任务列表「来源」列的判定输入（计算在 API 层；TaskRow 与 /api/tasks/:id 返回体不变）。空入参 → 空集（不发 SQL）。
   */
  taskIdsOf(taskIds: readonly string[]): Set<string> {
    const unique = [...new Set(taskIds)];
    if (unique.length === 0) return new Set();
    const rows = this.deps.db
      .prepare(`SELECT taskId FROM conversation_turn WHERE taskId IN (${unique.map(() => '?').join(', ')})`)
      .all(...unique) as Array<{ taskId: string }>;
    return new Set(rows.map((r) => r.taskId));
  }

  /** 门户在每次 spawn（运行或续跑）时写入：本回合最近一次执行进程 pid 与时刻 */
  setExecutor(turnId: string, pid: number, startedAt: string): void {
    this.deps.db.prepare('UPDATE conversation_turn SET executorPid = ?, executorStartedAt = ? WHERE turnId = ?').run(pid, startedAt, turnId);
  }

  /** 清执行进程 pid（重新入队 / 对账判定无在途执行进程时）；startedAt 留作历史 */
  clearExecutor(turnId: string): void {
    this.deps.db.prepare('UPDATE conversation_turn SET executorPid = NULL WHERE turnId = ?').run(turnId);
  }

  /**
   * 按任务状态取回合（JOIN task_record，只读）：
   *   - 全库口径（conversationId 缺省）：按回合落库先后（createdAt, rowid）——boot 对账的入队次序；
   *   - 单会话口径：按 turnNo 升序——历史块取「最近 K 个已成功回合」。
   */
  turnsByStatus(statuses: readonly TaskStatus[], conversationId?: string): TurnWithStatus[] {
    const placeholders = statuses.map(() => '?').join(', ');
    const base = `SELECT t.*, r.status, r.ownerHeartbeatAt, r.agentId FROM conversation_turn t JOIN task_record r ON r.taskId = t.taskId WHERE r.status IN (${placeholders})`;
    if (conversationId === undefined) {
      return this.deps.db.prepare(`${base} ORDER BY t.createdAt, t.rowid`).all(...statuses) as TurnWithStatus[];
    }
    return this.deps.db.prepare(`${base} AND t.conversationId = ? ORDER BY t.turnNo`).all(...statuses, conversationId) as TurnWithStatus[];
  }

  /** 8C-1：会话内的互谈发言回合（按 seqNo 升序）——会话详情投影与历史块过滤用 */
  discussionTurnsOf(conversationId: string): DiscussionTurnRow[] {
    return this.deps.db
      .prepare(
        `SELECT dt.*, ct.taskId FROM discussion_turn dt
         JOIN conversation_turn ct ON ct.turnId = dt.turnId
         WHERE ct.conversationId = ? ORDER BY dt.seqNo`,
      )
      .all(conversationId) as DiscussionTurnRow[];
  }
}
