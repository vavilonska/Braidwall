import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ActivityAction, ActivityEvent, ActivityInstanceInput, ActivityPhase, ActivitySource, ActivitySpend,
} from '@braidwall/shared';
import type { ProjectResolution } from './projects.ts';
import { defaultRelaySpoolPath, readSpool, sanitizeText } from './spool.ts';

export interface CollectOptions {
  now?: number;
  activeWindowMs?: number;
  ompBridgeDb?: string;
  ompStatsDb?: string;
  codexStateDb?: string;
  agySpoolPath?: string;
  resolveProject: (cwd: string | null | undefined) => ProjectResolution;
  includeUnmapped: boolean;
}

export interface CollectResult {
  sources: ActivitySource[];
  instances: ActivityInstanceInput[];
}

function safeId(prefix: string, raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9:._-]+/g, '_').replace(/^[^A-Za-z0-9]+/, '');
  const full = `${prefix}:${clean || 'unknown'}`;
  return full.slice(0, 160);
}

function openReadOnly(path: string): DatabaseSync | null {
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=500;');
    return db;
  } catch {
    db.close();
    return null;
  }
}

interface OmpRollup {
  sessionFile: string;
  startedAt: number;
  endedAt: number;
  totalTokens: number;
  costTotal: number;
  unpriced: number;
  models: string;
}

function readOmpRollups(statsPath: string, cutoffMs: number): {
  bySessionId: Map<string, OmpRollup>;
  subagentsByParent: Map<string, { name: string; rollup: OmpRollup }[]>;
  ok: boolean;
} {
  const bySessionId = new Map<string, OmpRollup>();
  const subagentsByParent = new Map<string, { name: string; rollup: OmpRollup }[]>();
  const db = openReadOnly(statsPath);
  if (!db) return { bySessionId, subagentsByParent, ok: false };
  try {
    const rows = db.prepare(
      'SELECT session_file, started_at, ended_at, total_tokens, cost_total, unpriced, models FROM session_rollup WHERE ended_at >= ? ORDER BY ended_at DESC LIMIT 400',
    ).all(cutoffMs);
    for (const row of rows) {
      const file = String(row.session_file);
      const rollup: OmpRollup = {
        sessionFile: file,
        startedAt: Math.floor(Number(row.started_at)),
        endedAt: Math.floor(Number(row.ended_at)),
        totalTokens: Math.max(0, Math.floor(Number(row.total_tokens) || 0)),
        costTotal: Math.max(0, Number(row.cost_total) || 0),
        unpriced: Math.max(0, Math.floor(Number(row.unpriced) || 0)),
        models: String(row.models ?? ''),
      };
      // Match subagent path: ..._<uuid>/<SubagentName>.jsonl
      const subMatch = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[\\/]([^\\/]+)\.jsonl$/i.exec(file);
      if (subMatch) {
        const parentId = subMatch[1]!;
        const subName = subMatch[2]!;
        const list = subagentsByParent.get(parentId);
        if (list) list.push({ name: subName, rollup });
        else subagentsByParent.set(parentId, [{ name: subName, rollup }]);
        continue;
      }
      // Match root session path: ..._<uuid>.jsonl
      const rootMatch = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(file);
      if (rootMatch) {
        bySessionId.set(rootMatch[1]!, rollup);
      }
    }
    return { bySessionId, subagentsByParent, ok: true };
  } catch {
    return { bySessionId, subagentsByParent, ok: false };
  } finally {
    db.close();
  }
}

function ompSpend(rollup: OmpRollup | undefined): ActivitySpend {
  if (!rollup) return { kind: 'subscription', value: 0, note: '暂未匹配到 OMP 账单统计' };
  if (rollup.costTotal > 0) {
    return {
      kind: 'actual',
      value: Math.round(rollup.costTotal * 10_000) / 10_000,
      note: `OMP 实付 · 仅本实例（${rollup.totalTokens.toLocaleString('en-US')} Token${rollup.unpriced ? `，含 ${rollup.unpriced} 次未计价` : ''}）`,
    };
  }
  if (rollup.totalTokens > 0) {
    return { kind: 'tokens', value: rollup.totalTokens, note: 'OMP 仅记录 Token 用量，未提供单价' };
  }
  return { kind: 'subscription', value: 0, note: 'OMP 会话，尚无费用记录' };
}

function encodeOmpCwd(cwd: string): string {
  return '--' + cwd.replace(/^[/\\]+|[/\\]+$/g, '').replace(/[:\\/]/g, '-') + '--';
}

function readLiveOmpJsonlUsage(projectCwd: string, sessionId: string): OmpRollup | undefined {
  const dir = join(homedir(), '.omp', 'agent', 'sessions', encodeOmpCwd(projectCwd));
  if (!existsSync(dir)) return undefined;
  try {
    const targetSuffix = `_${sessionId}.jsonl`;
    const match = readdirSync(dir).find(name => name.endsWith(targetSuffix));
    if (!match) return undefined;
    const full = join(dir, match);
    const st = statSync(full);
    if (!st.isFile() || st.size > 32 * 1024 * 1024) return undefined;
    let costTotal = 0;
    let totalTokens = 0;
    let unpriced = 0;
    let startedAt = Math.floor(st.birthtimeMs || st.mtimeMs);
    const endedAt = Math.floor(st.mtimeMs);
    for (const line of readFileSync(full, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as {
          timestamp?: number | string;
          message?: { usage?: { totalTokens?: number; cost?: { total?: number } } };
          usage?: { totalTokens?: number; cost?: { total?: number } };
        };
        const ts = typeof obj.timestamp === 'number' ? obj.timestamp : typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
        if (Number.isFinite(ts) && ts > 0 && ts < startedAt) startedAt = Math.floor(ts);
        const u = obj.message?.usage ?? obj.usage;
        if (u) {
          const tok = Number(u.totalTokens || 0);
          const usd = Number(u.cost?.total || 0);
          if (Number.isFinite(tok) && tok > 0) totalTokens += Math.floor(tok);
          if (Number.isFinite(usd) && usd > 0) costTotal += usd;
          else if (tok > 0) unpriced++;
        }
      } catch {
        // Skip partial trailing JSONL line during concurrent write.
      }
    }
    return { sessionFile: full, startedAt, endedAt, totalTokens, costTotal, unpriced, models: '' };
  } catch {
    return undefined;
  }
}

function mapOmpPhase(
  hostStatus: string,
  hasOpenApproval: boolean,
  activeTaskId: string | null,
  hasFinalEvent: boolean,
  staleHeartbeat: boolean,
): ActivityPhase {
  if (hostStatus === 'stopped') return 'done';
  if (hostStatus === 'disconnected') return (!activeTaskId || hasFinalEvent) ? 'done' : 'lost';
  if (staleHeartbeat) return 'lost';
  if (hasOpenApproval) return 'approval';
  switch (hostStatus) {
    case 'running':
    case 'starting':
      return 'running';
    case 'waiting_user':
    case 'waiting_agy':
      return 'waiting_user';
    case 'waiting_async':
      return 'async';
    case 'idle':
      return activeTaskId ? 'upstream' : 'done';
    case 'unknown':
    default:
      return 'lost';
  }
}

const ompEventLabel: Record<string, string> = {
  handshake: 'OMP 桥接握手完成',
  status_change: '运行状态变更',
  progress: '阶段进度回报',
  question: '提出待确认问题',
  blocked: '任务阻塞',
  final: '任务交付完成',
  approval_requested: '申请操作审批',
  approval_resolved: '审批已处理',
  user_takeover: '用户接管终端',
  error: '执行异常',
};

function collectOmp(opts: CollectOptions, dispatchLinks: Record<string, { agyConversationId: string }>): {
  instances: ActivityInstanceInput[];
  source: ActivitySource;
} {
  const now = opts.now ?? Date.now();
  const windowMs = opts.activeWindowMs ?? 6 * 60 * 60 * 1000;
  const cutoff = now - windowMs;
  const bridgePath = opts.ompBridgeDb ?? join(homedir(), '.omp', 'agy-bridge', 'state.sqlite');
  const statsPath = opts.ompStatsDb ?? join(homedir(), '.omp', 'stats.db');

  const rollups = readOmpRollups(statsPath, cutoff);
  const bridgeDb = openReadOnly(bridgePath);
  if (!bridgeDb) {
    return {
      instances: [],
      source: { client: 'OMP', ok: rollups.ok, detail: rollups.ok ? '未检测到 Tern 桥接库' : '未检测到本地 OMP 数据库' },
    };
  }

  const instances: ActivityInstanceInput[] = [];
  let activeCount = 0;
  try {
    const columns = new Set(
      bridgeDb.prepare('PRAGMA table_info(bindings)').all().map(r => String(r.name)),
    );
    const parentCol = columns.has('parent_agy_conversation_id') ? 'parent_agy_conversation_id' : 'NULL AS parent_agy_conversation_id';
    const rows = bridgeDb.prepare(`
      SELECT binding_id, tern_session, tern_block_id, project_cwd, omp_session_id, host_status,
             active_task_id, last_heartbeat_at, created_at, updated_at, session_title, ${parentCol}
      FROM bindings
      ORDER BY updated_at DESC
      LIMIT 80
    `).all();

    const openQuestions = bridgeDb.prepare(
      "SELECT question_id, binding_id, summary, created_at FROM questions WHERE status='open'",
    ).all();
    const questionsByBinding = new Map<string, ActivityAction[]>();
    for (const q of openQuestions) {
      const bid = String(q.binding_id);
      const at = Date.parse(String(q.created_at)) || now;
      const item: ActivityAction = {
        id: safeId('q', String(q.question_id)),
        kind: 'question',
        title: sanitizeText(q.summary, '待答复问题', 220),
        at,
      };
      const list = questionsByBinding.get(bid);
      if (list) list.push(item);
      else questionsByBinding.set(bid, [item]);
    }

    const eventsStmt = bridgeDb.prepare(
      'SELECT seq, type, created_at FROM events WHERE binding_id=? ORDER BY seq DESC LIMIT 12',
    );

    for (const row of rows) {
      const bindingId = String(row.binding_id);
      const hostStatus = String(row.host_status);
      const updatedMs = Date.parse(String(row.updated_at)) || now;
      const heartbeatMs = row.last_heartbeat_at ? Date.parse(String(row.last_heartbeat_at)) : updatedMs;
      const createdMs = Date.parse(String(row.created_at)) || updatedMs;
      const lastActivityMs = Math.max(updatedMs, Number.isFinite(heartbeatMs) ? heartbeatMs : updatedMs);
      const staleHeartbeat = now - lastActivityMs > 60_000;
      const isTerminal = hostStatus === 'stopped' || hostStatus === 'disconnected'
        || (hostStatus === 'idle' && !row.active_task_id) || staleHeartbeat;
      if (isTerminal && lastActivityMs < cutoff) continue;

      const resolved = opts.resolveProject(String(row.project_cwd));
      if (resolved.projectId === null && !opts.includeUnmapped) continue;

      const ompSessionId = row.omp_session_id ? String(row.omp_session_id) : null;
      const rollup = ompSessionId
        ? (rollups.bySessionId.get(ompSessionId) ?? readLiveOmpJsonlUsage(String(row.project_cwd), ompSessionId))
        : undefined;
      const rawEvents = eventsStmt.all(bindingId);
      const latestApprovalReq = rawEvents.find(e => String(e.type) === 'approval_requested');
      const latestApprovalRes = rawEvents.find(e => String(e.type) === 'approval_resolved');
      const hasOpenApproval = Boolean(
        latestApprovalReq && (!latestApprovalRes || Number(latestApprovalReq.seq) > Number(latestApprovalRes.seq)),
      );
      const hasFinalEvent = rawEvents.some(e => String(e.type) === 'final');

      const phase = mapOmpPhase(
        hostStatus,
        hasOpenApproval,
        row.active_task_id ? String(row.active_task_id) : null,
        hasFinalEvent,
        staleHeartbeat,
      );
      if (phase === 'running' || phase === 'waiting_user' || phase === 'approval' || phase === 'async') activeCount++;

      const events: ActivityEvent[] = rawEvents.reverse().map(e => ({
        id: `ev:${e.seq}`,
        at: Date.parse(String(e.created_at)) || updatedMs,
        label: ompEventLabel[String(e.type)] ?? String(e.type),
      }));

      const actions: ActivityAction[] = [...(questionsByBinding.get(bindingId) ?? [])];
      if (hasOpenApproval && latestApprovalReq) {
        actions.push({
          id: `apr:${latestApprovalReq.seq}`,
          kind: 'approval',
          title: 'OMP 等待操作审批',
          at: Date.parse(String(latestApprovalReq.created_at)) || updatedMs,
        });
      }

      const parentConvId = row.parent_agy_conversation_id
        ? String(row.parent_agy_conversation_id)
        : dispatchLinks[bindingId]?.agyConversationId ?? null;

      const instanceId = safeId('omp', ompSessionId ?? bindingId);
      const startedAt = Math.min(createdMs, rollup?.startedAt ?? createdMs);
      const lastSeenAt = Math.max(startedAt, Number.isFinite(heartbeatMs) ? heartbeatMs : updatedMs);
      const endedAt = phase === 'done' ? lastSeenAt : null;
      const segmentEnd = (phase === 'done' || phase === 'lost') ? lastSeenAt : null;
      const ternSession = row.tern_session ? String(row.tern_session) : '';
      const hostLabel = row.tern_block_id
        ? (ternSession && !/^\d+$/.test(ternSession) ? `Tern · ${ternSession}` : 'Tern')
        : 'OMP';

      instances.push({
        instanceId,
        client: 'OMP',
        title: sanitizeText(row.session_title || row.active_task_id, 'OMP 托管会话', 160),
        host: sanitizeText(hostLabel, 'Tern', 60),
        mode: '冲刺',
        projectId: resolved.projectId,
        workspaceLabel: sanitizeText(resolved.workspaceLabel, 'local', 100),
        parentId: parentConvId ? safeId('agy', parentConvId) : null,
        unlinked: !parentConvId,
        nodeIds: [],
        phase,
        startedAt,
        lastSeenAt,
        endedAt,
        spend: ompSpend(rollup),
        segments: [{ from: startedAt, to: segmentEnd, phase }],
        events,
        actions: phase === 'done' ? [] : actions,
        staleAfterSec: 45,
      });

      // Attach OMP spawned subagents discovered from stats.db JSONL paths under this session.
      if (ompSessionId) {
        const subs = rollups.subagentsByParent.get(ompSessionId) ?? [];
        for (const sub of subs.slice(0, 12)) {
          const subActive = now - sub.rollup.endedAt <= 45_000 && phase !== 'done';
          const subPhase: ActivityPhase = subActive ? 'running' : 'done';
          const subStart = sub.rollup.startedAt;
          const subEnd = Math.max(subStart, sub.rollup.endedAt);
          instances.push({
            instanceId: safeId('omp-sub', `${ompSessionId}:${sub.name}`),
            client: 'OMP',
            title: sanitizeText(sub.name, 'OMP 子代理', 160),
            host: 'OMP Subagent',
            mode: '冲刺',
            projectId: resolved.projectId,
            workspaceLabel: sanitizeText(resolved.workspaceLabel, 'local', 100),
            parentId: instanceId,
            unlinked: false,
            nodeIds: [],
            phase: subPhase,
            startedAt: subStart,
            lastSeenAt: subEnd,
            endedAt: subPhase === 'done' ? subEnd : null,
            spend: ompSpend(sub.rollup),
            segments: [{ from: subStart, to: subPhase === 'done' ? subEnd : null, phase: subPhase }],
            events: [{ at: subStart, label: '子代理启动' }],
            actions: [],
            staleAfterSec: 60,
          });
        }
      }
    }
    return {
      instances,
      source: { client: 'OMP', ok: true, detail: `${activeCount} 活跃 / ${instances.length} 实例` },
    };
  } catch {
    return {
      instances: [],
      source: { client: 'OMP', ok: false, detail: '读取 OMP 状态库失败' },
    };
  } finally {
    bridgeDb.close();
  }
}

function collectCodex(opts: CollectOptions): {
  instances: ActivityInstanceInput[];
  source: ActivitySource;
} {
  const now = opts.now ?? Date.now();
  const windowMs = opts.activeWindowMs ?? 6 * 60 * 60 * 1000;
  const cutoffSec = Math.floor((now - windowMs) / 1000);
  const statePath = opts.codexStateDb ?? join(homedir(), '.codex', 'state_5.sqlite');

  const db = openReadOnly(statePath);
  if (!db) {
    return {
      instances: [],
      source: { client: 'Codex', ok: false, detail: '未检测到本地 Codex 数据库' },
    };
  }

  try {
    const threads = db.prepare(`
      SELECT id, created_at, updated_at, source, cwd, title, tokens_used
      FROM threads
      WHERE archived = 0 AND updated_at >= ?
      ORDER BY updated_at DESC
      LIMIT 80
    `).all(cutoffSec);

    const edges = db.prepare('SELECT parent_thread_id, child_thread_id, status FROM thread_spawn_edges').all();
    const parentByChild = new Map<string, string>();
    for (const edge of edges) {
      parentByChild.set(String(edge.child_thread_id), String(edge.parent_thread_id));
    }

    const instances: ActivityInstanceInput[] = [];
    let recentCount = 0;
    for (const row of threads) {
      const threadId = String(row.id);
      const resolved = opts.resolveProject(String(row.cwd));
      if (resolved.projectId === null && !opts.includeUnmapped) continue;

      const createdMs = Number(row.created_at) * 1000;
      const updatedMs = Math.max(createdMs, Number(row.updated_at) * 1000);
      const ageMs = now - updatedMs;

      // Codex threads.updated_at alone does not prove continuous execution beyond a tight window.
      let phase: ActivityPhase;
      let endedAt: number | null = null;
      let eventLabel = '最近观测到线程更新';
      if (ageMs <= 45_000) {
        phase = 'running';
        recentCount++;
        eventLabel = '线程活跃更新中';
      } else if (ageMs <= 15 * 60 * 1000) {
        phase = 'observed';
        recentCount++;
        eventLabel = '仅观测到近期更新，持续运行待确认';
      } else {
        phase = 'done';
        endedAt = updatedMs;
        eventLabel = '近期已完成或进入空闲';
      }

      const tokensUsed = Math.max(0, Math.floor(Number(row.tokens_used) || 0));
      const spend: ActivitySpend = tokensUsed > 0
        ? { kind: 'tokens', value: tokensUsed, note: 'Codex 仅上报本实例 Token 用量，未提供单价' }
        : { kind: 'subscription', value: 0, note: 'Codex 会话，未上报费用' };

      const parentThread = parentByChild.get(threadId) ?? null;
      const src = String(row.source || 'cli');
      const host = src === 'vscode' ? 'Codex VSCode' : `Codex ${src.toUpperCase()}`;

      instances.push({
        instanceId: safeId('codex', threadId),
        client: 'Codex',
        title: sanitizeText(row.title, 'Codex 线程', 160),
        host: sanitizeText(host, 'Codex', 60),
        mode: '常规',
        projectId: resolved.projectId,
        workspaceLabel: sanitizeText(resolved.workspaceLabel, 'local', 100),
        parentId: parentThread ? safeId('codex', parentThread) : null,
        unlinked: false,
        nodeIds: [],
        phase,
        startedAt: phase === 'observed' && createdMs === updatedMs ? null : createdMs,
        lastSeenAt: updatedMs,
        endedAt,
        spend,
        segments: phase === 'observed' ? [] : [{ from: createdMs, to: endedAt, phase }],
        events: [{ at: updatedMs, label: eventLabel }],
        actions: [],
        staleAfterSec: 90,
      });
    }

    return {
      instances,
      source: { client: 'Codex', ok: true, detail: `${recentCount} 近期 / ${instances.length} 线程` },
    };
  } catch {
    return {
      instances: [],
      source: { client: 'Codex', ok: false, detail: '读取 Codex 状态库失败' },
    };
  } finally {
    db.close();
  }
}

function collectAgy(opts: CollectOptions): {
  instances: ActivityInstanceInput[];
  dispatchLinks: Record<string, { agyConversationId: string }>;
  source: ActivitySource;
} {
  const now = opts.now ?? Date.now();
  const windowMs = opts.activeWindowMs ?? 6 * 60 * 60 * 1000;
  const cutoff = now - windowMs;
  const spoolPath = opts.agySpoolPath ?? defaultRelaySpoolPath();
  const spool = readSpool(spoolPath);

  const instances: ActivityInstanceInput[] = [];
  let runningCount = 0;
  for (const conv of Object.values(spool.conversations)) {
    if (conv.lastSeenAt < cutoff) continue;
    const resolved = opts.resolveProject(conv.cwd);
    if (resolved.projectId === null && !opts.includeUnmapped) continue;

    const stale = (conv.phase === 'running' || conv.phase === 'waiting_user') && (now - conv.lastSeenAt > 180_000);
    const phase: ActivityPhase = stale ? 'done' : conv.phase;
    const endedAt = phase === 'done' ? (conv.endedAt ?? conv.lastSeenAt) : null;
    if (phase === 'running' || phase === 'waiting_user') runningCount++;

    instances.push({
      instanceId: safeId('agy', conv.id),
      client: 'AGY',
      title: sanitizeText(conv.title, 'Antigravity 会话', 160),
      host: 'Antigravity',
      mode: '常规',
      projectId: resolved.projectId,
      workspaceLabel: sanitizeText(resolved.workspaceLabel || basename(conv.cwd || ''), 'local', 100),
      parentId: conv.parentId ? safeId('agy', conv.parentId) : null,
      unlinked: false,
      nodeIds: [],
      phase,
      startedAt: conv.startedAt,
      lastSeenAt: conv.lastSeenAt,
      endedAt,
      spend: { kind: 'subscription', value: 0, note: '订阅额度内，未拆分单次费用' },
      segments: [{ from: conv.startedAt, to: endedAt, phase }],
      events: conv.events.slice(-12),
      actions: [],
      staleAfterSec: 180,
    });
  }

  return {
    instances,
    dispatchLinks: spool.dispatchLinks,
    source: {
      client: 'AGY',
      ok: existsSync(spoolPath),
      detail: existsSync(spoolPath) ? `${runningCount} 活跃 / ${instances.length} 会话` : '尚未收到 AGY Hook 事件',
    },
  };
}

export function collectLocalActivity(opts: CollectOptions): CollectResult {
  const agy = collectAgy(opts);
  const omp = collectOmp(opts, agy.dispatchLinks);
  const codex = collectCodex(opts);

  const byId = new Map<string, ActivityInstanceInput>();
  for (const list of [agy.instances, omp.instances, codex.instances]) {
    for (const item of list) byId.set(item.instanceId, item);
  }
  const instances = [...byId.values()].slice(0, 256);
  return {
    sources: [agy.source, omp.source, codex.source],
    instances,
  };
}
