// 第八阶段批次 8C-1（设计 V0.4 §6 / §7；TASK-473）：互谈编排服务面。
// 发言回合创建与推进指针的原子性 = 同一事务内「建任务 + 落回合 + 清插话 + setCurrent（CAS）」，CAS 未命中即抛错整笔回滚；
// 进程内副作用（入队 / 调度）一律在事务提交之后进行。纯判定见 src/modules/discussion.ts，状态读写见 src/modules/discussionStore.ts。

import type Database from 'better-sqlite3';
import { uuid } from '../hash.js';
import { TERMINAL_STATUSES } from '../types.js';
import type { Runtime } from '../runtime.js';
import type { SpecRow } from '../modules/registry.js';
import { DiscussionStore, type DiscussionRow, type DiscussionTurnMeta, type DiscussionTurnRow } from '../modules/discussionStore.js';
import { ChatError, type ChatInput } from './chatService.js';
import {
  checkToolAdmission,
  defaultMaxModelCalls,
  DISCUSSION_DEFAULTS,
  DiscussionError,
  failureReasonOf,
  historyStatusLine,
  normalizeStartParams,
  nextAfterTurn,
  openingHistoryBlock,
  replyMessageOf,
  speechAt,
  summaryMessageOf,
  transcriptBlock,
  wallClockOf,
} from '../modules/discussion.js';

/** 编排所需的门户能力（由 ChatService 提供；全部同步） */
export interface DiscussionHost {
  readonly rt: Runtime;
  readonly by: string;
  now(): number;
  /** 建发言任务并落会话回合（不 入队 / 不调度——由调用方在事务提交后做） */
  createTurn(conversationId: string, turnNo: number, agentId: string, input: ChatInput, userMessage: string, discussion: DiscussionTurnMeta): { taskId: string; turnId: string };
  enqueue(ref: { taskId: string; turnId: string }): void;
  schedule(): void;
  /** 已成功任务的回复文本 */
  replyOf(taskId: string): string;
}

export type DiscussionOpErrorCode = 'discussion_not_found' | 'discussion_not_running' | 'discussion_running';

/** 互谈操作错误：code 走 errormap（404 / 409） */
export class DiscussionOpError extends Error {
  constructor(message: string, readonly code: DiscussionOpErrorCode) {
    super(message);
    this.name = 'DiscussionOpError';
  }
}

export interface DiscussionProjection {
  discussionId: string;
  status: DiscussionRow['status'];
  roundNo: number;
  maxRounds: number;
  moderatorAgentId: string;
  participants: string[];
  endReason: DiscussionRow['endReason'];
  summaryTurnId: string | null;
  pendingInterjections: number;
}

interface ModelPolicy {
  modelPolicy: { maxModelCalls: number };
}

export class DiscussionService {
  readonly store: DiscussionStore;

  constructor(
    private readonly host: DiscussionHost,
    private readonly db: Database.Database,
  ) {
    this.store = new DiscussionStore(db);
  }

  /** 发起互谈（§6.1）：校验 → 同事务落开场回合任务 + 互谈行 → 入队调度 */
  start(conversationId: string, body: unknown): { discussionId: string; turnId: string; taskId: string } {
    const { rt } = this.host;
    const params = normalizeStartParams(body);
    const conv = rt.conversations.getConversation(conversationId);
    if (conv === null) throw new ChatError(`会话不存在：${conversationId}`, 'conversation_not_found');
    const running = this.store.activeOf(conversationId);
    if (running !== null) throw new DiscussionOpError(`会话已有进行中的互谈：${running.discussionId}`, 'discussion_running');

    const moderator = params.moderatorAgentId ?? conv.agentId;
    const agents = [moderator, ...params.participants];
    const specs = agents.map((agentId) => this.activeSpecOf(agentId));
    const members = new Set(rt.conversations.participantsOf(conversationId).map((p) => p.agentId));
    const issues: string[] = [];
    if (params.participants.includes(moderator)) issues.push('moderator：不得与参与者重复');
    agents.forEach((agentId, i) => {
      const spec = specs[i];
      if (!members.has(agentId)) issues.push(`${agentId}：不是本会话参与者`);
      if (spec === null || spec.status !== 'released' || rt.registry.agentProfile(agentId)?.chatCompatible !== true) {
        issues.push(`${agentId}：不是已发布且可对话的 Agent`);
      }
    });
    if (issues.length > 0) throw new DiscussionError(`互谈发起参数不合法：${issues.join('；')}`, { issues });

    const violations = checkToolAdmission(
      agents.map((agentId, i) => ({
        agentId,
        tools: (JSON.parse(specs[i]!.specSnapshot) as { toolPolicy: { tools: { toolId: string }[] } }).toolPolicy.tools.map((t) => {
          const row = rt.registry.getTool(t.toolId)!;
          return { toolId: t.toolId, riskLevel: row.riskLevel, kind: row.kind };
        }),
      })),
    );
    if (!violations.ok) throw new DiscussionError('互谈参与者存在未准入的工具（首版仅只读）', { violations: violations.violations });

    const limits = specs.map((spec) => (JSON.parse(spec!.specSnapshot) as ModelPolicy).modelPolicy.maxModelCalls);
    const discussionId = uuid();
    const createdAt = this.iso();
    const ref = this.db.transaction((): { taskId: string; turnId: string } => {
      const created = this.host.createTurn(
        conversationId,
        rt.conversations.turnsOf(conversationId).length + 1,
        moderator,
        { conversationId, turnNo: rt.conversations.turnsOf(conversationId).length + 1, message: params.topic, historyBlock: openingHistoryBlock(params.topic, moderator) },
        params.topic,
        { discussionId, seqNo: 0, role: 'opening', speakerAgentId: moderator, roundNo: 0 },
      );
      this.store.insert({
        discussionId,
        conversationId,
        rootTurnId: created.turnId,
        participantsJson: JSON.stringify(params.participants),
        moderatorAgentId: moderator,
        maxRounds: params.maxRounds,
        maxModelCalls: params.maxModelCalls ?? defaultMaxModelCalls(limits.slice(1), limits[0]!, params.maxRounds),
        maxWallClockMs: params.maxWallClockMs,
        status: 'running',
        pausedAt: null,
        pausedDurationMs: 0,
        currentTurnId: created.taskId,
        roundNo: 0,
        summaryTurnId: null,
        endReason: null,
        pendingInterjectionsJson: '[]',
        pauseRequested: 0,
        eventsJson: '[]',
        createdBy: this.host.by,
        createdAt,
        endedBy: null,
        endedAt: null,
      });
      return created;
    })();
    this.host.enqueue({ taskId: ref.taskId, turnId: ref.turnId });
    this.host.schedule();
    return { discussionId, turnId: ref.turnId, taskId: ref.taskId };
  }

  /** 发言终态钩子（§6.3 / 表 7.1a）：推进失败只告警、状态不变，之后的 settle 可补推进 */
  settle(taskId: string): void {
    try {
      this.advance(taskId);
    } catch (err) {
      console.warn(`[portal] 互谈推进失败（任务 ${taskId}）：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 停止（§7.2）：缺省温和——当前发言跑完再结束；abort 另取消当前发言任务 */
  stop(discussionId: string, opts: { mode?: unknown } = {}): { ok: true; discussionId: string; status: 'ended'; endReason: 'user_stopped' } {
    const mode = opts.mode ?? 'graceful';
    if (mode !== 'graceful' && mode !== 'abort') throw new DiscussionError('停止方式不合法', { issues: ['mode：须为 graceful 或 abort'] });
    const d = this.requireActive(discussionId);
    const live = !TERMINAL_STATUSES.has(this.host.rt.tasks.getTask(d.currentTurnId).status);
    if (d.status === 'paused' || !live) this.store.end(discussionId, 'user_stopped', this.host.by, this.iso(), null);
    else this.store.requestStop(discussionId);
    this.store.appendEvent(discussionId, { at: this.iso(), by: this.host.by, action: mode === 'abort' ? 'abort' : 'stop', note: null });
    if (mode === 'abort' && live) this.host.rt.tasks.cancel(d.currentTurnId, this.host.by, { force: true, reason: 'user' });
    return { ok: true, discussionId, status: 'ended', endReason: 'user_stopped' };
  }

  /** 暂停请求（§7.3）：当前发言终态处理完毕后生效，期间不计时 */
  pause(discussionId: string): { ok: true; discussionId: string; status: 'running'; pauseRequested: true } {
    this.requireActive(discussionId);
    if (this.store.requestPause(discussionId) !== 1) throw new DiscussionOpError('互谈已请求暂停', 'discussion_not_running');
    this.store.appendEvent(discussionId, { at: this.iso(), by: this.host.by, action: 'pause', note: null });
    return { ok: true, discussionId, status: 'running', pauseRequested: true };
  }

  /** 继续：同事务累计暂停时长，随后立即做一次推进检查 */
  resume(discussionId: string): { ok: true; discussionId: string; status: 'running' } {
    this.requireActive(discussionId);
    if (this.store.resume(discussionId, this.host.now()) !== 1) throw new DiscussionOpError('互谈不在暂停状态', 'discussion_not_running');
    this.store.appendEvent(discussionId, { at: this.iso(), by: this.host.by, action: 'resume', note: null });
    this.settle(this.store.get(discussionId)!.currentTurnId);
    return { ok: true, discussionId, status: 'running' };
  }

  /** 插话（§6.5）：排队到下一位发言者的输入，用后清空 */
  interject(discussionId: string, text: string): { ok: true; discussionId: string; pending: number } {
    if (text.trim() === '' || text.length > DISCUSSION_DEFAULTS.topicMaxChars) {
      throw new ChatError(`插话须为 1–${DISCUSSION_DEFAULTS.topicMaxChars} 字`, 'invalid_message');
    }
    this.requireActive(discussionId);
    this.store.addInterjection(discussionId, text);
    this.store.appendEvent(discussionId, { at: this.iso(), by: this.host.by, action: 'interject', note: text });
    return { ok: true, discussionId, pending: this.store.interjectionsOf(discussionId).length };
  }

  /** 重启对账（§6.4 / §7.1）：进行中的互谈逐个做一次推进检查，幂等 */
  reconcileDiscussions(): void {
    for (const d of this.store.active()) this.settle(d.currentTurnId);
  }

  /** 会话详情投影 */
  discussionsOf(conversationId: string): DiscussionProjection[] {
    return this.store.listByConversation(conversationId).map((d) => {
      const requested = d.endReason !== null && d.status !== 'ended';
      return {
        discussionId: d.discussionId,
        status: requested ? 'ended' : d.status,
        roundNo: d.roundNo,
        maxRounds: d.maxRounds,
        moderatorAgentId: d.moderatorAgentId,
        participants: JSON.parse(d.participantsJson) as string[],
        endReason: d.endReason,
        summaryTurnId: d.summaryTurnId,
        pendingInterjections: this.store.interjectionsOf(d.discussionId).length,
      };
    });
  }

  /** §7.4 历史块：议题始终进入，仅成功的主持人总结进入，按互谈状态写状态行 */
  historyBlock(conversationId: string): string {
    return this.store
      .listByConversation(conversationId)
      .map((d) => {
        const text = d.summaryTurnId === null ? null : this.host.replyOf(d.summaryTurnId);
        const hasSummary = text !== null && this.host.rt.tasks.getTask(d.summaryTurnId!).status === 'succeeded';
        const status = d.status === 'ended' || d.endReason !== null ? 'ended' : d.status;
        return transcriptBlock(
          this.store.topicOf(d.discussionId),
          hasSummary ? [{ roundNo: d.maxRounds, speakerAgentId: '助手（主持人）', text: text as string }] : [],
          historyStatusLine(status, d.endReason, hasSummary),
        );
      })
      .join('\n');
  }

  private activeSpecOf(agentId: string): SpecRow | null {
    const registry = this.host.rt.registry;
    const versionId = registry.getPointer(agentId);
    return versionId === null ? null : registry.getVersion(versionId);
  }

  private iso(): string {
    return new Date(this.host.now()).toISOString();
  }

  private requireActive(discussionId: string): DiscussionRow {
    const d = this.store.get(discussionId);
    if (d === null) throw new DiscussionOpError(`互谈不存在：${discussionId}`, 'discussion_not_found');
    if (d.status === 'ended' || d.endReason !== null) throw new DiscussionOpError('互谈已结束或正在停止', 'discussion_not_running');
    return d;
  }

  private advance(taskId: string): void {
    const { rt } = this.host;
    const turn = this.store.turnOfTask(taskId);
    if (turn === null) return;
    // 发言回合与互谈行同事务落库：有发言回合必有互谈行
    const d = this.store.get(turn.discussionId) as DiscussionRow;
    if (d.status === 'ended') return;
    if (d.endReason !== null) {
      this.store.end(d.discussionId, 'user_stopped', this.host.by, this.iso(), null);
      return;
    }
    if (d.currentTurnId !== taskId) return;
    const task = rt.tasks.getTask(taskId);
    if (!TERMINAL_STATUSES.has(task.status)) return;
    if (d.status === 'paused') return;
    if (d.pauseRequested === 1) {
      this.store.takePause(d.discussionId, this.iso());
      return;
    }
    this.createNext(d, turn, task.status === 'succeeded');
  }

  private createNext(d: DiscussionRow, turn: DiscussionTurnRow, succeeded: boolean): void {
    const { rt } = this.host;
    const participants = JSON.parse(d.participantsJson) as string[];
    const turns = this.store.turnsOf(d.discussionId);
    const succeededInRound = turns.some((t) => t.role === 'reply' && t.roundNo === turn.roundNo && rt.tasks.getTask(t.taskId).status === 'succeeded');
    // 总结之后无发言位（总结位本身由 nextAfterTurn 直接判结束），故钳在总结位
    const next = speechAt(Math.min(turn.seqNo + 1, participants.length * d.maxRounds + 1), participants, d.moderatorAgentId, d.maxRounds)!;
    const verdict = nextAfterTurn({
      succeeded,
      succeededInRound,
      wallClockMs: wallClockOf(this.host.now(), Date.parse(d.createdAt), d.pausedDurationMs, null),
      maxWallClockMs: d.maxWallClockMs,
      modelCallsUsed: this.store.modelCallsUsed(d.discussionId),
      maxModelCalls: d.maxModelCalls,
      nextSpeakerLimit: this.limitOf(next.speakerAgentId),
      participants,
      slot: turn,
      next,
    });
    if (verdict.kind === 'end') {
      this.store.end(d.discussionId, verdict.endReason, this.host.by, this.iso(), verdict.summaryTurnId === 'current' ? turn.taskId : null);
      return;
    }

    const interjections = this.store.interjectionsOf(d.discussionId);
    const message = next.role === 'summary' ? summaryMessageOf(interjections) : replyMessageOf(next.speakerAgentId, next.roundNo, d.maxRounds, interjections);
    const entries = turns.map((t) => {
      const task = rt.tasks.getTask(t.taskId);
      const text = task.status === 'succeeded' ? this.host.replyOf(t.taskId) : `${t.role === 'opening' ? '（主持人未能开场' : '（未能发言'}：${failureReasonOf(task)}）`;
      return { roundNo: t.roundNo, speakerAgentId: t.speakerAgentId, text };
    });
    const turnNo = rt.conversations.turnsOf(d.conversationId).length + 1;
    const input: ChatInput = { conversationId: d.conversationId, turnNo, message, historyBlock: transcriptBlock(this.store.topicOf(d.discussionId), entries, '') };
    const ref = this.db.transaction((): { taskId: string; turnId: string } => {
      const created = this.host.createTurn(d.conversationId, turnNo, next.speakerAgentId, input, message, {
        discussionId: d.discussionId,
        seqNo: next.seqNo,
        role: next.role,
        speakerAgentId: next.speakerAgentId,
        roundNo: next.roundNo,
      });
      this.store.clearInterjections(d.discussionId);
      if (this.store.setCurrent(d.discussionId, turn.taskId, created.taskId, next.role === 'reply' ? next.roundNo : d.roundNo) !== 1) {
        throw new Error(`互谈推进 CAS 未命中：${d.discussionId}`);
      }
      return created;
    })();
    this.host.enqueue({ taskId: ref.taskId, turnId: ref.turnId });
    this.host.schedule();
  }

  private limitOf(agentId: string): number {
    const snapshot = this.activeSpecOf(agentId)!.specSnapshot;
    return (JSON.parse(snapshot) as ModelPolicy).modelPolicy.maxModelCalls;
  }
}
