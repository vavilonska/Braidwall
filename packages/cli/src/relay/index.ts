import { hostname } from 'node:os';
import { basename } from 'node:path';
import type { ActivityReport } from '@braidwall/shared';
import type { Client } from '../client.ts';
import { createProjectResolver, parseMapFlag } from './projects.ts';
import { collectLocalActivity } from './sources.ts';
import { defaultRelaySpoolPath, readSpool, sanitizeText, writeSpool } from './spool.ts';

export interface RelayRunOptions {
  intervalSec?: number;
  once?: boolean;
  collectorId?: string;
  label?: string;
  maps?: string[];
  mappedOnly?: boolean;
  windowMin?: number;
  ompBridgeDb?: string;
  ompStatsDb?: string;
  codexStateDb?: string;
  agySpoolPath?: string;
}

function defaultCollectorId(): string {
  const slug = hostname().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'local';
  return `host:${slug}`.slice(0, 80);
}

export async function pushRelayOnce(client: Client, opts: RelayRunOptions = {}) {
  const authorizedProjects = client.identity.allProjects
    ? null
    : new Set(client.identity.projects ?? []);
  const includeUnmapped = !opts.mappedOnly && Boolean(client.identity.allProjects || client.identity.role === 'admin');
  const explicitMaps = (opts.maps ?? []).map(parseMapFlag);
  const resolveProject = createProjectResolver({
    serverUrl: client.serverUrl,
    authorizedProjects,
    explicitMaps,
  });

  const now = Date.now();
  const collected = collectLocalActivity({
    now,
    activeWindowMs: Math.max(5, opts.windowMin ?? 60) * 60 * 1000,
    ompBridgeDb: opts.ompBridgeDb,
    ompStatsDb: opts.ompStatsDb,
    codexStateDb: opts.codexStateDb,
    agySpoolPath: opts.agySpoolPath,
    resolveProject,
    includeUnmapped,
  });

  const collectorId = (opts.collectorId?.trim() || defaultCollectorId()).replace(/[^A-Za-z0-9:._-]+/g, '-');
  const label = sanitizeText(opts.label || hostname(), 'Local Collector', 80);
  const intervalSec = Math.max(2, Math.min(300, Math.floor(opts.intervalSec ?? 5)));

  const payload: ActivityReport = {
    collector: {
      collectorId,
      label,
      staleAfterSec: Math.max(30, intervalSec * 6),
      sources: collected.sources,
    },
    reportedAt: now,
    instances: collected.instances,
    replaceCollector: true,
  };

  const receipt = await client.request<{ version: number; accepted: number; ignored: number; serverTime: number }>(
    '/activity/report',
    'POST',
    payload,
  );
  return {
    collectorId,
    serverUrl: client.serverUrl,
    reported: collected.instances.length,
    sources: collected.sources,
    ...receipt,
  };
}

export async function runRelayDaemon(client: Client, opts: RelayRunOptions = {}) {
  if (opts.once) return await pushRelayOnce(client, opts);

  const intervalMs = Math.max(2, Math.min(300, Math.floor(opts.intervalSec ?? 5))) * 1000;
  let stopping = false;
  let wake: (() => void) | null = null;
  const onSignal = () => {
    stopping = true;
    wake?.();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    while (!stopping) {
      try {
        const result = await pushRelayOnce(client, opts);
        console.error(`[braidwall relay] v${result.version} reported=${result.reported} (${result.sources.map(s => `${s.client}:${s.ok ? 'ok' : 'off'}`).join(' ')})`);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error(`[braidwall relay] push failed: ${msg}`);
      }
      if (stopping) break;
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          wake = null;
          resolve();
        };
        // Keep the timer referenced so Node's top-level await stays alive between polls.
        const timer = setTimeout(done, intervalMs);
        wake = done;
      });
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  return { stopped: true };
}

interface AgyHookInput {
  conversationId?: string;
  workspacePaths?: string[];
  cwd?: string;
  modelName?: string;
  hookEventName?: string;
  toolCall?: { name?: string };
  toolResponse?: unknown;
}

interface ConversationMeta {
  title?: string;
  parentId?: string | null;
  runState?: string;
}

async function queryAgyConversationMeta(conversationId: string): Promise<ConversationMeta | null> {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return null;
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({ conversationId }),
      signal: AbortSignal.timeout(350),
    });
    if (!res.ok) return null;
    const data = await res.json() as {
      conversation?: {
        metadata?: { parentConversationId?: string };
        annotations?: { title?: string };
        state?: { summary?: string; runState?: string };
      };
    };
    const conv = data.conversation;
    if (!conv) return null;
    return {
      title: conv.annotations?.title || conv.state?.summary || undefined,
      parentId: conv.metadata?.parentConversationId || null,
      runState: conv.state?.runState,
    };
  } catch {
    return null;
  }
}

function extractBindingId(response: unknown): string | null {
  if (!response) return null;
  const text = typeof response === 'string' ? response : JSON.stringify(response);
  const match = /"binding_id"\s*:\s*"([^"]+)"/.exec(text);
  return match?.[1] ?? null;
}

export async function processAgyHookEvent(
  rawJson: string,
  spoolPath = defaultRelaySpoolPath(),
  now = Date.now(),
): Promise<void> {
  let payload: AgyHookInput;
  try {
    payload = JSON.parse(rawJson) as AgyHookInput;
  } catch {
    return;
  }
  const conversationId = payload.conversationId?.trim();
  if (!conversationId) return;

  const cwd = payload.cwd?.trim() || payload.workspacePaths?.[0]?.trim() || '';
  const eventName = payload.hookEventName || 'PreInvocation';
  const meta = await queryAgyConversationMeta(conversationId);
  const spool = readSpool(spoolPath);

  const prev = spool.conversations[conversationId];
  const labelMap: Record<string, string> = {
    SessionStart: 'AGY 会话启动',
    PreInvocation: '模型推理中',
    PostInvocation: '回合执行完成',
    PreToolUse: '执行工具调用',
    PostToolUse: '工具调用完成',
    Stop: '会话暂停或完成',
  };
  const isStop = eventName === 'Stop' || meta?.runState === 'RUN_STATE_IDLE';
  const phase = isStop ? 'done' : 'running';
  const title = sanitizeText(
    meta?.title || prev?.title || (cwd ? `${basename(cwd)} · AGY 会话` : 'Antigravity 会话'),
    'Antigravity 会话',
    160,
  );
  const parentId = meta?.parentId
    ?? prev?.parentId
    ?? (process.env.ANTIGRAVITY_ROOT_CONVERSATION_ID && process.env.ANTIGRAVITY_ROOT_CONVERSATION_ID !== conversationId
      ? process.env.ANTIGRAVITY_ROOT_CONVERSATION_ID
      : null);

  const events = [...(prev?.events ?? [])];
  const nextLabel = labelMap[eventName] ?? eventName;
  if (!events.length || events.at(-1)!.label !== nextLabel || now - events.at(-1)!.at > 15_000) {
    events.push({ at: now, label: nextLabel });
  }

  spool.conversations[conversationId] = {
    id: conversationId,
    parentId,
    title,
    cwd: cwd || prev?.cwd || '',
    model: sanitizeText(payload.modelName || prev?.model, 'auto', 64),
    phase,
    startedAt: prev?.startedAt ?? now,
    lastSeenAt: now,
    endedAt: phase === 'done' ? now : null,
    events: events.slice(-16),
  };

  // Capture AGY -> OMP binding link deterministically on PostToolUse of session_open.
  const toolName = payload.toolCall?.name ?? '';
  if (eventName === 'PostToolUse' && /session_open/i.test(toolName)) {
    const bindingId = extractBindingId(payload.toolResponse);
    if (bindingId) {
      spool.dispatchLinks[bindingId] = {
        bindingId,
        agyConversationId: conversationId,
        linkedAt: now,
      };
    }
  }

  writeSpool(spool, spoolPath, now);
}
