// 第八阶段批次 8C-1（设计 V0.4 §6.2 / §7.1；TASK-473）：互谈状态读写——状态迁移一律走条件 UPDATE（CAS），
// 以影响行数为判据；发言回合与任务推进的原子性由 discussionService.ts 的事务编排保证。

import type Database from 'better-sqlite3';
import type { SpeechRole } from './discussion.js';

export type DiscussionStatus = 'running' | 'paused' | 'ended';
export type DiscussionEndReason = 'rounds_exhausted' | 'user_stopped' | 'wall_clock_exceeded' | 'budget_exhausted' | 'no_progress';

export interface DiscussionTurnMeta {
  discussionId: string;
  seqNo: number;
  role: SpeechRole;
  speakerAgentId: string;
  roundNo: number;
}

/** discussion_turn 行（turnId 即 conversation_turn.turnId；taskId 为该回合的任务） */
export interface DiscussionTurnRow extends DiscussionTurnMeta {
  turnId: string;
  taskId: string;
}

export interface DiscussionRow {
  discussionId: string;
  conversationId: string;
  rootTurnId: string;
  participantsJson: string;
  moderatorAgentId: string;
  maxRounds: number;
  maxModelCalls: number | null;
  maxWallClockMs: number | null;
  status: DiscussionStatus;
  pausedAt: string | null;
  pausedDurationMs: number;
  currentTurnId: string;
  roundNo: number;
  summaryTurnId: string | null;
  endReason: DiscussionEndReason | null;
  pendingInterjectionsJson: string;
  pauseRequested: number;
  eventsJson: string;
  createdBy: string;
  createdAt: string;
  endedBy: string | null;
  endedAt: string | null;
}

/** 业务操作留痕（设计 OQ-29：不进审计事件） */
export interface DiscussionEvent {
  at: string;
  by: string;
  action: 'stop' | 'abort' | 'pause' | 'resume' | 'interject';
  note: string | null;
}

const ACTIVE = "status IN ('running', 'paused')";

export class DiscussionStore {
  constructor(private readonly db: Database.Database) {}

  insert(row: DiscussionRow): void {
    this.db.prepare(
      `INSERT INTO discussion (discussionId, conversationId, rootTurnId, participantsJson, moderatorAgentId, maxRounds, maxModelCalls, maxWallClockMs,
         status, pausedAt, pausedDurationMs, currentTurnId, roundNo, summaryTurnId, endReason, pendingInterjectionsJson, pauseRequested, eventsJson,
         createdBy, createdAt, endedBy, endedAt)
       VALUES (?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,NULL,?,0,?,?,?,NULL,NULL)`,
    ).run(
      row.discussionId,
      row.conversationId,
      row.rootTurnId,
      row.participantsJson,
      row.moderatorAgentId,
      row.maxRounds,
      row.maxModelCalls,
      row.maxWallClockMs,
      row.status,
      row.pausedDurationMs,
      row.currentTurnId,
      row.roundNo,
      row.summaryTurnId,
      row.pendingInterjectionsJson,
      row.eventsJson,
      row.createdBy,
      row.createdAt,
    );
  }

  get(discussionId: string): DiscussionRow | null {
    const row = this.db.prepare('SELECT * FROM discussion WHERE discussionId = ?').get(discussionId) as DiscussionRow | undefined;
    return row === undefined ? null : row;
  }

  /** 会话最近的未结束互谈（同一会话同时至多一个） */
  activeOf(conversationId: string): DiscussionRow | null {
    const row = this.db
      .prepare(`SELECT * FROM discussion WHERE conversationId = ? AND ${ACTIVE} ORDER BY createdAt DESC LIMIT 1`)
      .get(conversationId) as DiscussionRow | undefined;
    return row === undefined ? null : row;
  }

  active(): DiscussionRow[] {
    return this.db.prepare(`SELECT * FROM discussion WHERE ${ACTIVE}`).all() as DiscussionRow[];
  }

  listByConversation(conversationId: string): DiscussionRow[] {
    return this.db.prepare('SELECT * FROM discussion WHERE conversationId = ? ORDER BY createdAt').all(conversationId) as DiscussionRow[];
  }

  turnsOf(discussionId: string): DiscussionTurnRow[] {
    return this.db
      .prepare(
        `SELECT dt.*, ct.taskId FROM discussion_turn dt
         JOIN conversation_turn ct ON ct.turnId = dt.turnId
         WHERE dt.discussionId = ? ORDER BY dt.seqNo`,
      )
      .all(discussionId) as DiscussionTurnRow[];
  }

  turnOfTask(taskId: string): DiscussionTurnRow | null {
    const row = this.db
      .prepare(
        `SELECT dt.*, ct.taskId FROM discussion_turn dt
         JOIN conversation_turn ct ON ct.turnId = dt.turnId
         WHERE ct.taskId = ?`,
      )
      .get(taskId) as DiscussionTurnRow | undefined;
    return row === undefined ? null : row;
  }

  /** 已用模型调用数：互谈全部发言任务（含未成功的调用尝试）的 modelCallCount 之和；发言回合经 conversation_turn 关联到任务 */
  modelCallsUsed(discussionId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(r.modelCallCount), 0) AS n FROM discussion_turn dt
         JOIN conversation_turn ct ON ct.turnId = dt.turnId
         JOIN task_record r ON r.taskId = ct.taskId
         WHERE dt.discussionId = ?`,
      )
      .get(discussionId) as { n: number };
    return row.n;
  }

  /** 当前发言指针 CAS：running ∧ currentTurnId 为 fromTurnId 时才迁移 */
  setCurrent(discussionId: string, fromTurnId: string, toTurnId: string, roundNo: number): number {
    return this.db
      .prepare('UPDATE discussion SET currentTurnId = ?, roundNo = ? WHERE discussionId = ? AND status = ? AND currentTurnId IS ?')
      .run(toTurnId, roundNo, discussionId, 'running', fromTurnId)
      .changes;
  }

  /** 结束互谈；summaryTurnId 为 null 时保留既有值 */
  end(discussionId: string, endReason: DiscussionEndReason, endedBy: string, endedAt: string, summaryTurnId: string | null): number {
    return this.db
      .prepare(
        `UPDATE discussion SET status = 'ended', endReason = ?, endedBy = ?, endedAt = ?, pauseRequested = 0,
           summaryTurnId = COALESCE(?, summaryTurnId)
         WHERE discussionId = ? AND ${ACTIVE}`,
      )
      .run(endReason, endedBy, endedAt, summaryTurnId, discussionId)
      .changes;
  }

  /** 撤回尚未生效的暂停请求；仅对 running ∧ pauseRequested=1 的行生效 */
  withdrawPause(discussionId: string): number {
    return this.db
      .prepare("UPDATE discussion SET pauseRequested = 0 WHERE discussionId = ? AND status = 'running' AND pauseRequested = 1")
      .run(discussionId).changes;
  }

  /** 待送达的插话（按先后） */
  interjectionsOf(discussionId: string): string[] {
    const row = this.db.prepare('SELECT pendingInterjectionsJson FROM discussion WHERE discussionId = ?').get(discussionId) as {
      pendingInterjectionsJson: string;
    };
    return JSON.parse(row.pendingInterjectionsJson) as string[];
  }

  /** 议题 = 根回合（开场）的用户消息原文 */
  topicOf(discussionId: string): string {
    const row = this.db
      .prepare(
        `SELECT ct.userMessage AS topic FROM discussion d JOIN conversation_turn ct ON ct.turnId = d.rootTurnId WHERE d.discussionId = ?`,
      )
      .get(discussionId) as { topic: string };
    return row.topic;
  }

  /** 暂停请求：仅对 running ∧ 尚未请求暂停的行生效（重复请求不重复写） */
  requestPause(discussionId: string): number {
    return this.db
      .prepare("UPDATE discussion SET pauseRequested = 1 WHERE discussionId = ? AND status = 'running' AND pauseRequested = 0")
      .run(discussionId).changes;
  }

  /** 暂停生效：当前发言终态处理完毕且不再推进 */
  takePause(discussionId: string, nowIso: string): number {
    return this.db
      .prepare("UPDATE discussion SET status = 'paused', pausedAt = ?, pauseRequested = 0 WHERE discussionId = ? AND status = 'running' AND pauseRequested = 1")
      .run(nowIso, discussionId).changes;
  }

  /** 继续：同事务累计暂停时长、清 pausedAt、置 running */
  resume(discussionId: string, nowMs: number): number {
    return this.db.transaction((): number => {
      // 调用方已确认 status='paused'；paused 行的 pausedAt 由 takePause 写入，必非空
      const row = this.db.prepare('SELECT pausedAt FROM discussion WHERE discussionId = ?').get(discussionId) as {
        pausedAt: string;
      };
      const delta = Math.max(0, nowMs - Date.parse(row.pausedAt));
      return this.db
        .prepare(
          "UPDATE discussion SET status = 'running', pausedAt = NULL, pauseRequested = 0, pausedDurationMs = pausedDurationMs + ? WHERE discussionId = ? AND status = 'paused' AND pausedAt = ?",
        )
        .run(delta, discussionId, row.pausedAt).changes;
    })();
  }

  /** 追加一条待送达插话（以旧值比对为 CAS；调用方已保证互谈在进行中） */
  addInterjection(discussionId: string, text: string): number {
    const row = this.db.prepare('SELECT pendingInterjectionsJson FROM discussion WHERE discussionId = ?').get(discussionId) as {
      pendingInterjectionsJson: string;
    };
    const pending = JSON.parse(row.pendingInterjectionsJson) as string[];
    return this.db
      .prepare('UPDATE discussion SET pendingInterjectionsJson = ? WHERE discussionId = ? AND pendingInterjectionsJson = ?')
      .run(JSON.stringify([...pending, text]), discussionId, row.pendingInterjectionsJson).changes;
  }

  clearInterjections(discussionId: string): void {
    this.db.prepare("UPDATE discussion SET pendingInterjectionsJson = '[]' WHERE discussionId = ?").run(discussionId);
  }

  appendEvent(discussionId: string, event: DiscussionEvent): void {
    const row = this.db.prepare('SELECT eventsJson FROM discussion WHERE discussionId = ?').get(discussionId) as { eventsJson: string };
    const events = JSON.parse(row.eventsJson) as DiscussionEvent[];
    this.db.prepare('UPDATE discussion SET eventsJson = ? WHERE discussionId = ?').run(JSON.stringify([...events, event]), discussionId);
  }
}
