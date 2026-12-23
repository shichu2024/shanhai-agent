import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { ADMISSION_VERDICTS } from './modules/admission.js';
import { EXPERIMENT_RUN_KINDS, EXPERIMENT_RUN_STATUSES } from './modules/experimentRun.js';
import { PROPOSAL_STATUSES } from './modules/proposalContract.js';

// SQLite 结构化存储（定稿 §4.2）：WAL 单写者；AgentVersion 不可变（触发器双保险，A1 §5）
export interface DbHandles {
  db: Database.Database;
  dataDir: string;
  tracesDir: string;
}

export function openDatabase(dataDir: string): DbHandles {
  mkdirSync(dataDir, { recursive: true });
  const tracesDir = path.join(dataDir, 'traces');
  mkdirSync(tracesDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'shanhai.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL'); // 「先持久化后继续」的崩溃一致性（A3 §8-2）
  migrate(db);
  return { db, dataDir, tracesDir };
}

function migrate(db: Database.Database): void {
  db.exec(`
  CREATE TABLE IF NOT EXISTS agent (
    agentId            TEXT PRIMARY KEY,
    currentVersionId   TEXT,
    updatedAt          TEXT NOT NULL,
    canaryVersionId    TEXT,
    canaryWeight       INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS agent_version (
    versionId          TEXT PRIMARY KEY,
    agentId            TEXT NOT NULL,
    version            INTEGER NOT NULL,
    specSnapshot       TEXT NOT NULL,
    contentHash        TEXT NOT NULL,
    status             TEXT NOT NULL CHECK (status IN ('draft','reviewed','released','deprecated')),
    registeredAt       TEXT NOT NULL,
    registeredBy       TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_version_agent ON agent_version(agentId, registeredAt);
  `);

  // v1.1 迁移（A5 D-10）：存量 agent_version 的 CHECK 不含 'reviewed' → 原地重建（单事务 + 临时表兜底清理，无数据回填）
  const tableSql = (
    db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='agent_version'`).get() as { sql: string } | undefined
  )?.sql ?? '';
  if (tableSql !== '' && !tableSql.includes("'reviewed'")) {
    const rebuild = db.transaction(() => {
      db.exec(`
      DROP TABLE IF EXISTS agent_version_v11; -- 上次迁移中途崩溃的残留兜底
      CREATE TABLE agent_version_v11 (
        versionId          TEXT PRIMARY KEY,
        agentId            TEXT NOT NULL,
        version            INTEGER NOT NULL,
        specSnapshot       TEXT NOT NULL,
        contentHash        TEXT NOT NULL,
        status             TEXT NOT NULL CHECK (status IN ('draft','reviewed','released','deprecated')),
        registeredAt       TEXT NOT NULL,
        registeredBy       TEXT NOT NULL
      );
      INSERT INTO agent_version_v11 SELECT * FROM agent_version;
      DROP TABLE agent_version;
      ALTER TABLE agent_version_v11 RENAME TO agent_version;
      CREATE INDEX IF NOT EXISTS idx_agent_version_agent ON agent_version(agentId, registeredAt);
      `);
    });
    rebuild();
  }

  db.exec(`
  -- A1 §5 不可变双保险：除 status（A5 状态机唯一合法写入口）外拒绝 UPDATE；禁止 DELETE
  CREATE TRIGGER IF NOT EXISTS trg_agent_version_no_update
  BEFORE UPDATE OF versionId, agentId, version, specSnapshot, contentHash, registeredAt, registeredBy
  ON agent_version BEGIN
    SELECT RAISE(ABORT, 'AgentVersion is immutable (A1 §5)');
  END;
  CREATE TRIGGER IF NOT EXISTS trg_agent_version_no_delete
  BEFORE DELETE ON agent_version BEGIN
    SELECT RAISE(ABORT, 'AgentVersion is immutable (A1 §5)');
  END;

  CREATE TABLE IF NOT EXISTS tool_registry (
    toolId                   TEXT PRIMARY KEY,
    name                     TEXT NOT NULL,
    kind                     TEXT NOT NULL CHECK (kind IN ('builtin','external')),
    riskLevel                TEXT NOT NULL CHECK (riskLevel IN ('L0','L1','L2','L3','L4')),
    implVersion              TEXT NOT NULL,
    paramSchema              TEXT NOT NULL,
    controlledFieldsSchema   TEXT,
    status                   TEXT NOT NULL CHECK (status IN ('active','retired')),
    registeredAt             TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS task_record (
    taskId                  TEXT PRIMARY KEY,
    agentId                 TEXT NOT NULL,
    agentVersionId          TEXT NOT NULL,
    specContentHash         TEXT NOT NULL,
    input                   TEXT NOT NULL,
    status                  TEXT NOT NULL CHECK (status IN ('created','queued','running','paused','succeeded','failed','cancelled')),
    attemptCount            INTEGER NOT NULL DEFAULT 0,
    modelCallCount          INTEGER NOT NULL DEFAULT 0,
    tokensUsed              INTEGER NOT NULL DEFAULT 0,
    consecutiveDenialCount  INTEGER NOT NULL DEFAULT 0,
    createdAt               TEXT NOT NULL,
    startedAt               TEXT,
    endedAt                 TEXT,
    traceFile               TEXT NOT NULL,
    terminalFailureClass    TEXT,
    evaluationId            TEXT,
    evolutionCandidateId    TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_task_status ON task_record(status);
  CREATE INDEX IF NOT EXISTS idx_task_version ON task_record(agentVersionId);
  `);

  // v1.1 增列（A3 §4 + §2）：全部 ADD COLUMN 原地支持，无数据回填——新列默认值即第一阶段语义
  addColumn(db, 'task_record', 'abortRequested', `INTEGER NOT NULL DEFAULT 0`); // 跨进程 abort 持久化标志
  addColumn(db, 'task_record', 'pausedDurationMs', `INTEGER NOT NULL DEFAULT 0`); // Paused 累计（任务级超时挂起期间暂停计时）
  addColumn(db, 'task_record', 'cancelReason', `TEXT`); // v1.1 封闭枚举（user/approval_denied/approval_timeout/abort/superseded；8-1a 增 internal_cleanup）
  addColumn(db, 'task_record', 'assignmentSource', `TEXT`); // v1.1（A5 §4a）：stable/canary/explicit 灰度分派留痕
  addColumn(db, 'agent', 'canaryVersionId', `TEXT`); // v1.1（A5 §3a，D-12）：灰度指针（只能指向 Released 且 ≠ current）
  addColumn(db, 'agent', 'canaryWeight', `INTEGER NOT NULL DEFAULT 0`); // v1.1：0-100；0 = 无灰度（缺省 = 第一阶段行为）

  db.exec(`
  -- A3 §5 v1.1：ApprovalRequest（D-4 8 字段 + timeoutAt/callRef；decision 含 superseded）
  CREATE TABLE IF NOT EXISTS approval_request (
    requestId          TEXT PRIMARY KEY,
    taskId             TEXT NOT NULL,
    agentVersionId     TEXT NOT NULL,
    toolId             TEXT NOT NULL,
    riskLevel          TEXT NOT NULL,
    requestedAt        TEXT NOT NULL,
    decision           TEXT NOT NULL CHECK (decision IN ('pending','approved','denied','superseded')),
    decidedAt          TEXT,
    timeoutAt          TEXT NOT NULL,
    callRef            TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_approval_version ON approval_request(agentVersionId); -- T2′ 表级索引
  CREATE INDEX IF NOT EXISTS idx_approval_task ON approval_request(taskId);

  -- 设计 §4.4-2 v1.1（D-13）：MemoryRecord——作用域 = agentId 级（跨版本共享）；
  -- 内容列不可变（仅状态/计数列可更新）；contentDigest 去重键（原文口径，脱敏管道前计算）
  CREATE TABLE IF NOT EXISTS memory_record (
    memoryId                          TEXT PRIMARY KEY,
    agentId                           TEXT NOT NULL,
    agentVersionId                    TEXT NOT NULL, -- 写入时绑定版本（仅溯源锚点，不限定注入作用域）
    taskId                            TEXT NOT NULL, -- 证据回链（必填——无证据不记忆）
    kind                              TEXT NOT NULL CHECK (kind IN ('episodic')),
    content                           TEXT NOT NULL, -- 已过 redactionPolicy 管道（前置不可削依赖）
    contentDigest                     TEXT NOT NULL, -- SHA-256 去重键（脱敏前按原文计算——跨任务对账/去重稳定）
    evidenceCount                     INTEGER NOT NULL DEFAULT 0,
    evidenceCountAtLastTransition     INTEGER NOT NULL DEFAULT 0, -- R-2：状态迁移基线快照（与状态变更同事务）
    contradictionCount                INTEGER NOT NULL DEFAULT 0,
    status                            TEXT NOT NULL CHECK (status IN ('candidate','active','degraded','retired')),
    createdAt                         TEXT NOT NULL,
    lastUpdatedAt                     TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_memory_agent ON memory_record(agentId, status);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_dedup ON memory_record(agentId, contentDigest);

  -- 设计 §4.5 v1.1（D-14）：EvolutionCandidate——人工确认制，系统永不自动注册/发布
  CREATE TABLE IF NOT EXISTS evolution_candidate (
    candidateId         TEXT PRIMARY KEY,
    agentId             TEXT NOT NULL, -- 聚合键 = agentId（跨版本——失败模式是 Agent 级资产）
    trigger             TEXT NOT NULL CHECK (trigger IN ('repeated_failure','capability_degradation')),
    evidenceRefs        TEXT NOT NULL, -- JSON [{taskId, agentVersionId, subClass, occurredAt}]
    status              TEXT NOT NULL CHECK (status IN ('open','confirmed','dismissed')),
    proposedChange      TEXT,
    createdAt           TEXT NOT NULL,
    decidedAt           TEXT,
    decidedBy           TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_evolution_agent ON evolution_candidate(agentId, status);

  -- A3 §5a v1.1：PauseSnapshot（审批挂起点专用最小检查点；非审计对象，离开 Paused 即删）
  CREATE TABLE IF NOT EXISTS pause_snapshot (
    taskId             TEXT PRIMARY KEY,
    contextJson        TEXT NOT NULL,
    callCounters       TEXT NOT NULL,
    nextCallRef        TEXT NOT NULL,
    savedAt            TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS failure_record (
    recordId                TEXT PRIMARY KEY,
    taskId                  TEXT NOT NULL,
    agentId                 TEXT NOT NULL,
    agentVersionId          TEXT NOT NULL,
    attemptNo               INTEGER NOT NULL,
    failureClass            TEXT NOT NULL,
    subClass                TEXT NOT NULL,
    reasonCode              TEXT,
    message                 TEXT NOT NULL,
    expectedVsActual        TEXT NOT NULL,
    countedInContractRate   INTEGER NOT NULL CHECK (countedInContractRate IN (0,1)),
    occurredAt              TEXT NOT NULL,
    traceRef                TEXT,
    evaluationId            TEXT,
    evolutionCandidateId    TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_failure_task ON failure_record(taskId);
  CREATE INDEX IF NOT EXISTS idx_failure_version ON failure_record(agentVersionId);

  -- 审计流（A6 §4–§5）：追加 only；P3-5 终审裁决：通用 payload JSON 列承载差异化载荷
  CREATE TABLE IF NOT EXISTS audit_events (
    eventId          TEXT PRIMARY KEY,
    eventType        TEXT NOT NULL,
    kind             TEXT,
    who              TEXT NOT NULL,
    whenAt           TEXT NOT NULL,
    target           TEXT,
    inputHash        TEXT,
    rejectReason     TEXT,
    agentVersionId   TEXT,
    payload          TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_audit_version ON audit_events(agentVersionId, kind);

  -- A6 §6 支撑索引：JSONL 主存储 + SQLite 索引（T1/T2 库内单查询）
  CREATE TABLE IF NOT EXISTS trace_index (
    eventId          TEXT PRIMARY KEY,
    taskId           TEXT NOT NULL,
    agentVersionId   TEXT NOT NULL,
    eventType        TEXT NOT NULL,
    timestamp        TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_trace_task ON trace_index(taskId);
  CREATE INDEX IF NOT EXISTS idx_trace_query ON trace_index(agentVersionId, eventType);
  `);

  // 批次三（§4.4-3 / §4.5-4，D-22/D-25）：evolution_candidate 增列——ALTER TABLE 原地支持，零数据回填
  addColumn(db, 'evolution_candidate', 'derivedVersionIds', `TEXT NOT NULL DEFAULT '[]'`); // 候选↔版本关联（--from-candidate 显式回填）
  addColumn(db, 'evolution_candidate', 'dismissedAt', `TEXT`); // dismiss 冷却窗起算点（NULL = 未驳回）

  // 第四阶段批次一（§4.1）：tool_registry 元数据增列 ×3——ADD COLUMN 原地支持，零数据回填
  addColumn(db, 'tool_registry', 'source', `TEXT`); // builtin / mcp:<serverName>（来源可追溯）
  addColumn(db, 'tool_registry', 'registeredBy', `TEXT`); // 登记人（external 评级断言的留痕落点——P3-3 辅助留痕，非强证据）
  addColumn(db, 'tool_registry', 'description', `TEXT`); // 人类可读描述（discovery 时从 MCP server 取得）

  // 第五阶段批次二（§4.2，D-37/D-38）：capability_registry 唯一新表——零 ADD COLUMN、零回填。
  // 部分唯一索引（V0.2 P1-2）：retired 行不阻挡人工重加同义断言（retired = 本条断言已退场，
  // 同义新断言按新行登记）；「derived 不复活 retired 行」由重算逻辑的跨全状态同义查询保证，
  // 索引本身只拦非 retired 新 INSERT，不承担该语义（批次一验收沉淀：勿把两层混为一谈）。
  db.exec(`
  CREATE TABLE IF NOT EXISTS capability_registry (
    capabilityId     TEXT PRIMARY KEY,
    agentId          TEXT NOT NULL,
    kind             TEXT NOT NULL CHECK (kind IN ('capability','limitation')),
    statement        TEXT NOT NULL,
    origin           TEXT NOT NULL CHECK (origin IN ('derived','manual')),
    evidenceRefs     TEXT NOT NULL,
    statementDigest  TEXT NOT NULL,
    status           TEXT NOT NULL CHECK (status IN ('candidate','active','retired')),
    createdAt        TEXT NOT NULL,
    lastUpdatedAt    TEXT NOT NULL,
    decidedAt        TEXT,
    decidedBy        TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_capability_agent ON capability_registry(agentId, status);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_capability_dedup
    ON capability_registry(agentId, kind, statementDigest) WHERE status != 'retired';
  `);

  // 第四阶段批次三（§4.4）：task_record 委托治理增列 ×2——ADD COLUMN 原地支持，零数据回填。
  // A3 注记（规格-实现漂移登记）：parentTaskId 在 A3 §4 早有规格行，但 db.ts 迁移从未落地——
  // 属规格-实现存量漂移（WP-4A 审查 P2-1 确认），本批落地补迁移并在 docs/phase4/03 注记登记；
  // delegationDepth 为本批新列（0=根任务，默认值即既有语义）。
  addColumn(db, 'task_record', 'parentTaskId', `TEXT`); // 委托树父指针（跨 Agent 审计 = 单查询沿树回放）
  addColumn(db, 'task_record', 'delegationDepth', `INTEGER NOT NULL DEFAULT 0`); // 委托深度（0=根；默认上限 1）

  // 第八阶段批次 8-0（设计 V0.3 §4.3.4a）：任务级活性标记增列 ×2——ADD COLUMN 原地支持，零数据回填。
  // ownerPid：执行进程 pid（仅辅助证据写日志，不参与活性判定——pid 复用会误判）；
  // ownerHeartbeatAt：执行进程最近一次心跳时点（epoch 毫秒 INTEGER，JS number 精确；终审 R1：阈值 60s / 周期 10s 下毫秒足够）；
  // NULL = 8-0 之前的存量行 / 非执行进程写入的 Running 行——恢复扫描按现行路径终局化。
  addColumn(db, 'task_record', 'ownerPid', `INTEGER`);
  addColumn(db, 'task_record', 'ownerHeartbeatAt', `INTEGER`);

  // 第八阶段批次 8-1a（设计 V0.3 §4.2.2）：门户自有会话索引层——两表两索引，零回填、不是审计对象。
  // 不设回合状态列、不存回复文本：回合状态 JOIN task_record 派生，回复取任务 Trace 的 task_succeeded.output。
  // executorPid / executorStartedAt：本回合最近一次 spawn（运行或续跑）的子进程 pid 与时刻——重启对账的落盘证据（§5.7）。
  // 键关系均为逻辑外键（turn → task_record），本库无 SQL FOREIGN KEY。
  db.exec(`
  CREATE TABLE IF NOT EXISTS conversation (
    conversationId  TEXT PRIMARY KEY,
    agentId         TEXT NOT NULL,
    title           TEXT,
    createdAt       TEXT NOT NULL,
    lastTurnAt      TEXT
  );
  CREATE TABLE IF NOT EXISTS conversation_turn (
    turnId            TEXT PRIMARY KEY,
    conversationId    TEXT NOT NULL,
    turnNo            INTEGER NOT NULL,
    taskId            TEXT NOT NULL,
    userMessage       TEXT NOT NULL,
    executorPid       INTEGER,
    executorStartedAt TEXT,
    createdAt         TEXT NOT NULL,
    UNIQUE (conversationId, turnNo)
  );
  CREATE INDEX IF NOT EXISTS idx_turn_conversation ON conversation_turn(conversationId, turnNo);
  CREATE INDEX IF NOT EXISTS idx_turn_task ON conversation_turn(taskId);
  `);

  // 第八阶段批次 8B-1a（设计 V0.3a §12.2；TASK-452）：会话参与者——主键 (conversationId, agentId)，role ∈ primary | member（库层 CHECK）。
  // conversation.agentId 即主 Agent；存量会话（8A 建立、无参与者行）由下方幂等回填补主 Agent 行（joinedAt = 会话 createdAt，
  // INSERT OR IGNORE 可重放、不改写已有行）。本表同样不是审计对象；读取侧另有读时合成兜底（conversation.ts participantsOf）。
  db.exec(`
  CREATE TABLE IF NOT EXISTS conversation_participant (
    conversationId TEXT NOT NULL,
    agentId         TEXT NOT NULL,
    role            TEXT NOT NULL CHECK (role IN ('primary', 'member')),
    joinedAt        TEXT NOT NULL,
    PRIMARY KEY (conversationId, agentId)
  );
  `);

  // 第八阶段批次 8C-1（设计 V0.4 §6.2；TASK-473）：Agent 互谈——discussion（一次互谈一行，状态机 running → paused ⇄ running → ended）
  // 与 discussion_turn（互谈发言位：一个发言 = 该会话的一个普通回合，seqNo 自 0 起按固定轮转递增）。两表均为门户编排索引，
  // 不是审计对象（OQ-29：互谈不进审计事件）；键关系为逻辑外键。pauseRequested：请求暂停但尚未生效的标志（设计正文有此语义、
  // DDL 未列，8C-1 补列并在交付中列出）。currentTurnId 非空：互谈行与其开场回合任务同事务落库（设计 DDL 为可空，8C-1 收紧并在交付中列出）。
  // eventsJson = 业务操作留痕（发起 / 暂停 / 继续 / 插话 / 停止），不是强审计。
  db.exec(`
  CREATE TABLE IF NOT EXISTS discussion (
    discussionId             TEXT PRIMARY KEY,
    conversationId           TEXT NOT NULL,
    rootTurnId               TEXT NOT NULL,
    participantsJson         TEXT NOT NULL,
    moderatorAgentId         TEXT NOT NULL,
    maxRounds                INTEGER NOT NULL CHECK (maxRounds BETWEEN 1 AND 5),
    maxModelCalls            INTEGER,
    maxWallClockMs           INTEGER,
    status                   TEXT NOT NULL CHECK (status IN ('running', 'paused', 'ended')),
    pausedAt                 TEXT,
    pausedDurationMs         INTEGER NOT NULL DEFAULT 0,
    currentTurnId            TEXT NOT NULL,
    roundNo                  INTEGER NOT NULL DEFAULT 0,
    summaryTurnId            TEXT,
    endReason                TEXT CHECK (endReason IS NULL OR endReason IN ('rounds_exhausted', 'user_stopped', 'wall_clock_exceeded', 'budget_exhausted', 'no_progress')),
    pendingInterjectionsJson TEXT NOT NULL DEFAULT '[]',
    pauseRequested           INTEGER NOT NULL DEFAULT 0,
    eventsJson               TEXT NOT NULL DEFAULT '[]',
    createdBy                TEXT NOT NULL,
    createdAt                TEXT NOT NULL,
    endedBy                  TEXT,
    endedAt                  TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_discussion_conversation ON discussion(conversationId, createdAt);
  CREATE TABLE IF NOT EXISTS discussion_turn (
    turnId         TEXT PRIMARY KEY,
    discussionId   TEXT NOT NULL,
    seqNo          INTEGER NOT NULL,
    role           TEXT NOT NULL CHECK (role IN ('opening', 'reply', 'summary')),
    speakerAgentId TEXT NOT NULL,
    roundNo        INTEGER NOT NULL,
    UNIQUE (discussionId, seqNo)
  );
  `);
  // 第九阶段批次 9-1a（设计 V0.3 §13.3–§13.4；TASK-459）：experiment_run——一次对照实验一行。
  // status: running → judged | failed；verdict 六标签只在 judged 时写入（库层 CHECK：judged ⇔ 有 verdict，judged 必须带区间与守卫输入）。
  // 制品 sha256（基线 Spec / 提案 Spec / 留出集）由开跑方给出；哈希冻结与逐任务版本断言见 9-1b 运行器（experimentRunner.ts）。
  // 本表是每个留出集代 K 计数的唯一权威来源：同代序号 kUsed 唯一，每次成功开跑占一个名额（失败的实验也占）。
  // 9-1b（TASK-460）：kind 区分准入实验与空对照——空对照不占名额（kMax / kUsed 为 NULL，唯一约束对其不生效）；
  // independenceOk / independenceDetail 记独立性准入脚本的结果。表未发布，9-1a 形态的存量开发库原地重建。
  // 9-1b R2（TASK-460）：judged 行的区间与守卫字段只在裁决不是 budget_exhausted 时才要求非空——预算闸门致某臂零发射时
  // 该臂的契约率 / 平均调用数与整行区间算不出，记 NULL。存量库的建表语句里没有 R2 标记片段的，同样走一次原地重建。
  db.exec(experimentRunDdl('experiment_run'));
  const runColumns = db.prepare('PRAGMA table_info(experiment_run)').all() as { name: string }[];
  // 上一步的 CREATE TABLE IF NOT EXISTS 之后表必存在
  const runSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'experiment_run'").get() as { sql: string }).sql;
  if (runColumns.length > 0 && (!runColumns.some((c) => c.name === 'kind') || !runSql.includes(RELAXED_JUDGED_CHECK_MARKER))) {
    const rebuildExperimentRun = db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS experiment_run_9_1b');
      db.exec(experimentRunDdl('experiment_run_9_1b'));
      // 旧表已有的活性标记列先补到临时表，重建时随行带过去（R1 形态的库不是靠这一步补列）
      for (const column of ['ownerPid', 'ownerHeartbeatAt']) {
        if (runColumns.some((c) => c.name === column)) addColumn(db, 'experiment_run_9_1b', column, `INTEGER`);
      }
      const tempColumns = (db.prepare('PRAGMA table_info(experiment_run_9_1b)').all() as { name: string }[]).map((c) => c.name);
      const copied = tempColumns.filter((name) => runColumns.some((c) => c.name === name)).map((name) => `"${name}"`).join(', ');
      db.exec(`INSERT INTO experiment_run_9_1b (${copied}) SELECT ${copied} FROM experiment_run`);
      db.exec('DROP TABLE experiment_run');
      db.exec(experimentRunDdl('experiment_run'));
      // 新建表语句里没有活性标记列：旧表已有的，先补回来再搬行（下方的幂等补列对已重建的库为空操作）
      for (const column of ['ownerPid', 'ownerHeartbeatAt']) {
        if (runColumns.some((c) => c.name === column)) addColumn(db, 'experiment_run', column, `INTEGER`);
      }
      db.exec(`INSERT INTO experiment_run (${copied}) SELECT ${copied} FROM experiment_run_9_1b`);
      db.exec('DROP TABLE experiment_run_9_1b');
    });
    // 不用 ALTER TABLE … RENAME：RENAME 会把 sqlite_master 里的建表语句改写成带引号的表名
    rebuildExperimentRun();
  }
  // 9-1b R1（TASK-460）：experiment_run 活性标记，语义同 8-0 的 task_record——ownerPid 仅辅助证据（pid 复用会误判，不参与判定）；
  // ownerHeartbeatAt = 运行器进程最近一次心跳时点（epoch 毫秒）；NULL = 活性标记之前的存量 running 行，中断收尾按遗留处理。
  // 两列可空、原地补列，行与索引不动。
  addColumn(db, 'experiment_run', 'ownerPid', `INTEGER`);
  addColumn(db, 'experiment_run', 'ownerHeartbeatAt', `INTEGER`);

  // 第九阶段批次 9-1b（设计 V0.3 §13.4 闸 3；TASK-460）：agent_version 增列 source——版本来源标记，
  // 'proposal' = 由改进提案生成（须附 --eval-id 才能通过检视门）。本批只读不写（写入归 9-2 的 --from-proposal），NULL = 人工登记。
  addColumn(db, 'agent_version', 'source', `TEXT`);

  // 第九阶段批次 9-2（设计 V0.3 §13.3；9-0 报告 §5.2；TASK-461）：improvement_proposal——一条改进提案一行，状态机每一步落一行内。
  // status / experimentVerdict 的取值集由 TS 常量生成（与 proposalContract.ts / admission.ts 同源，库层 CHECK）；
  // experimented ⇔ 有裁决标签；终态 invalid / rejected 及 experimented + 非 upheld 标签由 isProposalTerminal 判定，不另设列。
  // patch 是 JSON Merge Patch（RFC 7396）原文；rationale / expectedEffect 仅供人读，任何机械步骤都不读取。
  // 表是新表（CREATE IF NOT EXISTS），存量库再次打开即原地补表、零回填。
  db.exec(`
  CREATE TABLE IF NOT EXISTS improvement_proposal (
    proposalId         TEXT PRIMARY KEY,
    status             TEXT NOT NULL CHECK (status IN (${sqlList(PROPOSAL_STATUSES)})),
    experimentVerdict  TEXT CHECK (experimentVerdict IS NULL OR experimentVerdict IN (${sqlList(ADMISSION_VERDICTS)})),
    experimentRunId    TEXT,
    targetAgentId      TEXT NOT NULL,
    targetVersionId    TEXT NOT NULL,
    baseSpecHash       TEXT,
    patch              TEXT,
    rationale          TEXT,
    expectedEffect     TEXT,
    evidenceRefs       TEXT,
    evidencePackPath   TEXT NOT NULL,
    evidencePackHash   TEXT,
    proposerAgentId    TEXT NOT NULL,
    reviewerAgentId    TEXT NOT NULL,
    proposerTaskId     TEXT,
    reviewerTaskId     TEXT,
    independenceOk     INTEGER NOT NULL DEFAULT 0 CHECK (independenceOk IN (0, 1)),
    independenceDetail TEXT,
    reviewFindings     TEXT,
    steps              TEXT NOT NULL,
    decidedBy          TEXT NOT NULL,
    decidedAt          TEXT NOT NULL,
    invalidReason      TEXT,
    proposedVersionId  TEXT,
    createdBy          TEXT NOT NULL,
    createdAt          TEXT NOT NULL,
    CHECK ((status = 'experimented') = (experimentVerdict IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS idx_improvement_proposal_target ON improvement_proposal(targetAgentId, status);
  `);
  // 9-2 R1（TASK-461 裁决 P1-①）：评审绑定证据包——登记时冻结证据包 contentHash。存量库原地补列，零回填
  addColumn(db, 'improvement_proposal', 'evidencePackHash', 'TEXT');
  // 9-4（TASK-464）：提案可选的跨 Agent 参考 [{ agentId, capabilityId }]（JSON 文本；未给为 NULL）。存量库原地补列，零回填
  // references 是 SQLite 关键字，addColumn 内对列名加引号
  addColumn(db, 'improvement_proposal', 'references', 'TEXT');

  db.prepare(
    `INSERT OR IGNORE INTO conversation_participant (conversationId, agentId, role, joinedAt)
     SELECT conversationId, agentId, 'primary', createdAt FROM conversation`,
  ).run();
}

/** SQL 字面量列表：'a', 'b' —— CHECK 约束的取值集由 TS 常量生成，避免两处手写漂移 */
function sqlList(values: readonly string[]): string {
  return values.map((v) => `'${v}'`).join(', ');
}

/**
 * experiment_run 建表语句里「judged 行的区间与守卫字段可为空」这一放宽的标记片段。
 * 存量库的 sqlite_master.sql 不含它即说明还是 R1 口径（judged 一律要求非空），打开时原地重建。
 */
const RELAXED_JUDGED_CHECK_MARKER = "verdict = 'inconclusive:budget_exhausted' OR (";

/** experiment_run 的建表语句（表名由调用方给出——存量库原地重建时先建临时表再换回原名，不经 RENAME） */
function experimentRunDdl(name: string): string {
  return `
  CREATE TABLE IF NOT EXISTS ${name} (
    runId                   TEXT PRIMARY KEY,
    status                  TEXT NOT NULL CHECK (status IN (${sqlList(EXPERIMENT_RUN_STATUSES)})),
    kind                    TEXT NOT NULL DEFAULT 'admission' CHECK (kind IN (${sqlList(EXPERIMENT_RUN_KINDS)})),
    baselineAgentVersionId  TEXT NOT NULL,
    proposedAgentVersionId  TEXT NOT NULL,
    holdoutGenerationId     TEXT NOT NULL,
    kMax                    INTEGER CHECK (kMax IS NULL OR kMax >= 1),
    kUsed                   INTEGER CHECK (kUsed IS NULL OR (kUsed >= 1 AND kUsed <= kMax)),
    sB                      INTEGER,
    nB                      INTEGER,
    sP                      INTEGER,
    nP                      INTEGER,
    lo                      REAL,
    hi                      REAL,
    z                       REAL,
    verdict                 TEXT CHECK (verdict IS NULL OR verdict IN (${sqlList(ADMISSION_VERDICTS)})),
    contractB               REAL,
    contractP               REAL,
    meanCallsB              REAL,
    meanCallsP              REAL,
    maxMeanCalls            REAL,
    exhausted               INTEGER NOT NULL DEFAULT 0 CHECK (exhausted IN (0, 1)),
    baselineSpecSha256      TEXT NOT NULL,
    proposedSpecSha256      TEXT NOT NULL,
    holdoutSha256           TEXT NOT NULL,
    modelName               TEXT NOT NULL,
    durationMs              INTEGER,
    modelCalls              INTEGER,
    failureReason           TEXT,
    independenceOk          INTEGER NOT NULL DEFAULT 1 CHECK (independenceOk IN (0, 1)),
    independenceDetail      TEXT,
    createdAt               TEXT NOT NULL,
    endedAt                 TEXT,
    UNIQUE (holdoutGenerationId, kUsed),
    CHECK (kind != 'admission' OR (kMax IS NOT NULL AND kUsed IS NOT NULL)),
    CHECK (kind != 'null_control' OR (kMax IS NULL AND kUsed IS NULL)),
    CHECK ((status = 'judged') = (verdict IS NOT NULL)),
    CHECK (status != 'judged' OR (sB IS NOT NULL AND nB IS NOT NULL AND sP IS NOT NULL AND nP IS NOT NULL AND z IS NOT NULL)),
    CHECK (status != 'judged' OR ${RELAXED_JUDGED_CHECK_MARKER}lo IS NOT NULL AND hi IS NOT NULL
                                AND contractB IS NOT NULL AND contractP IS NOT NULL
                                AND meanCallsB IS NOT NULL AND meanCallsP IS NOT NULL)),
    CHECK (status != 'judged' OR verdict != 'inconclusive:budget_exhausted' OR
           ((nB = 0) = (contractB IS NULL) AND (nB = 0) = (meanCallsB IS NULL)
            AND (nP = 0) = (contractP IS NULL) AND (nP = 0) = (meanCallsP IS NULL)
            AND ((nB = 0 OR nP = 0) OR (lo IS NOT NULL AND hi IS NOT NULL))
            AND ((nB > 0 AND nP > 0) OR (lo IS NULL AND hi IS NULL))))
  );
  CREATE INDEX IF NOT EXISTS idx_experiment_run_generation ON ${name}(holdoutGenerationId, status);`;
}

/** 幂等 ADD COLUMN（存量库原地升级，零回填） */
function addColumn(db: Database.Database, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.prepare(`ALTER TABLE ${table} ADD COLUMN "${column}" ${ddl}`).run();
  }
}
