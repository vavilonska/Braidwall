import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { ActivityEvent, ActivityPhase } from '@braidwall/shared';
import { containsCredential } from '../client.ts';
import { writeAtomic } from '../config-store.ts';

export interface AgySpoolConversation {
  id: string;
  parentId: string | null;
  title: string;
  cwd: string;
  model: string;
  phase: ActivityPhase;
  startedAt: number;
  lastSeenAt: number;
  endedAt: number | null;
  events: ActivityEvent[];
}

export interface AgyDispatchLink {
  bindingId: string;
  agyConversationId: string;
  linkedAt: number;
}

export interface AgySpoolData {
  version: 1;
  conversations: Record<string, AgySpoolConversation>;
  dispatchLinks: Record<string, AgyDispatchLink>;
}

const MAX_CONVERSATIONS = 64;
const MAX_LINKS = 128;
const SPOOL_TTL_MS = 24 * 60 * 60 * 1000;

export function sanitizeText(value: unknown, fallback: string, maxLen: number): string {
  const raw = typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').trim() : '';
  if (!raw) return fallback;
  const cleaned = containsCredential(raw) ? '[已脱敏]' : raw;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen - 1) + '…' : cleaned;
}

export function defaultRelaySpoolPath(): string {
  const windows = process.platform === 'win32';
  const base = windows
    ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    : process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const root = isAbsolute(base) ? resolve(base) : join(homedir(), '.braidwall');
  return join(root, 'braidwall', 'relay', 'agy-spool.json');
}

export function emptySpool(): AgySpoolData {
  return { version: 1, conversations: {}, dispatchLinks: {} };
}

export function readSpool(path = defaultRelaySpoolPath()): AgySpoolData {
  if (!existsSync(path)) return emptySpool();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<AgySpoolData>;
    if (parsed && parsed.version === 1 && typeof parsed.conversations === 'object' && typeof parsed.dispatchLinks === 'object') {
      return {
        version: 1,
        conversations: { ...(parsed.conversations ?? {}) },
        dispatchLinks: { ...(parsed.dispatchLinks ?? {}) },
      };
    }
  } catch {
    // Corrupted spool fails open to empty state.
  }
  return emptySpool();
}

export function writeSpool(data: AgySpoolData, path = defaultRelaySpoolPath(), now = Date.now()): void {
  const cutoff = now - SPOOL_TTL_MS;
  const conversations = Object.values(data.conversations)
    .filter(c => c.lastSeenAt >= cutoff)
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    .slice(0, MAX_CONVERSATIONS);
  const links = Object.values(data.dispatchLinks)
    .filter(l => l.linkedAt >= cutoff)
    .sort((a, b) => b.linkedAt - a.linkedAt)
    .slice(0, MAX_LINKS);

  const pruned: AgySpoolData = {
    version: 1,
    conversations: Object.fromEntries(conversations.map(c => [c.id, c])),
    dispatchLinks: Object.fromEntries(links.map(l => [l.bindingId, l])),
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeAtomic(path, JSON.stringify(pruned, null, 2) + '\n');
}
