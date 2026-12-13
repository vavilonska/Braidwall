import { useEffect, useRef, useState } from 'react';
import type { Board, Identity, Project } from '@braidwall/shared';
import { api, ApiError } from './api.ts';

interface Snapshot {
  projects: Project[];
  selected: string | undefined;
  board: Board | null;
  clockOffset: number;
}

type Connection = Snapshot | 'connecting' | 'disconnected';
type Refresh = (projectId?: string) => void;

export function useLiveBoard(identity: Identity, invalidate: () => void) {
  const [connection, setConnection] = useState<Connection>('connecting');
  const controls = useRef<{ refresh: Refresh; retry: () => void } | null>(null);
  useEffect(() => {
    let stopped = false;
    let sequence = 0;
    let selected: string | undefined;
    let projects: Project[] = [];
    let board: Board | null = null;
    let clockOffset = 0;
    let stream: EventSource | null = null;
    let checkTimer: number | undefined;
    let retryTimer: number | undefined;
    let delay = 1000;
    let target = 0;
    let verifying = false;
    let pulling = false;

    function publish() {
      setConnection({ projects, selected, board, clockOffset });
    }

    function close() {
      ++sequence;
      window.clearTimeout(checkTimer);
      window.clearTimeout(retryTimer);
      stream?.close();
      stream = null;
      pulling = false;
      board = null;
      projects = [];
    }

    function revoke() {
      close();
      stopped = true;
      invalidate();
    }

    // EventSource does not expose HTTP status. Clear the wall on any loss,
    // then verify the same session before opening another authenticated stream.
    function disconnect(reason?: unknown) {
      if (reason instanceof ApiError && (reason.status === 401 || reason.status === 403)) {
        revoke();
        return;
      }
      close();
      verifying = true;
      setConnection('disconnected');
      retryTimer = window.setTimeout(retry, delay);
      delay = Math.min(delay * 2, 30_000);
    }

    async function retry(reason?: 'archived') {
      if (stopped) return;
      close();
      verifying = true;
      // Drop the old board and tabs before awaiting a new, session-scoped list.
      if (reason === 'archived') publish();
      const request = sequence;
      try {
        const current = await api<Identity | null>('/whoami?optional=1');
        if (request !== sequence) return;
        if (!current || current.role !== identity.role || current.csrf !== identity.csrf) return revoke();
        verifying = false;
        refresh();
      } catch (reason) {
        if (request === sequence) disconnect(reason);
      }
    }

    // One outstanding read per stream. A burst of version notifications only
    // needs one more read if the in-flight result predates the newest commit.
    async function pull() {
      const source = stream;
      if (!source || pulling || !selected) return;
      pulling = true;
      try {
        const next = await api<Board>(`/projects/${selected}/board`);
        if (source !== stream) return;
        pulling = false;
        if (next.project.archived) return retry('archived');
        if (next.project.boardVersion < target) return void pull();
        if (board && next.project.boardVersion <= board.project.boardVersion) return;
        board = next;
        target = board.project.boardVersion;
        clockOffset = next.serverTime - Date.now();
        projects = projects.map(project => project.id === selected ? next.project : project);
        publish();
      } catch (reason) {
        if (source !== stream) return;
        pulling = false;
        if (reason instanceof ApiError && reason.status === 404) void retry('archived');
        else disconnect(reason);
      }
    }

    function select(project?: Project) {
      stream?.close();
      stream = null;
      board = null;
      pulling = false;
      target = project ? Math.max(project.boardVersion, selected === project.id ? target : 0) : 0;
      selected = project?.id;
      publish();
      if (!project) return;
      const source = new EventSource(`/api/v1/stream?projectId=${encodeURIComponent(project.id)}`);
      stream = source;
      source.onopen = () => {
        if (source !== stream) return;
        delay = 1000;
        void pull();
      };
      source.onmessage = event => {
        if (source !== stream) return;
        const { projectId, boardVersion } = JSON.parse(event.data) as { projectId: string; boardVersion: number };
        if (projectId !== selected || boardVersion <= target) return;
        target = boardVersion;
        void pull();
      };
      source.addEventListener('revoked', () => { if (source === stream) revoke(); });
      source.addEventListener('archived', () => { if (source === stream) void retry('archived'); });
      source.onerror = () => { if (source === stream) disconnect(); };
    }

    async function refresh(projectId?: string) {
      if (stopped || verifying) return;
      const request = ++sequence;
      window.clearTimeout(checkTimer);
      try {
        const list = await api<Project[]>('/projects');
        if (request !== sequence) return;
        const choice = list.find(p => !p.archived && p.id === (projectId ?? selected)) ?? list.find(p => !p.archived);
        projects = list;
        if (choice && stream && choice.id === selected) {
          target = Math.max(target, choice.boardVersion);
          if (board && choice.boardVersion < board.project.boardVersion) projects[list.indexOf(choice)] = board.project;
          publish();
          if (target > (board?.project.boardVersion ?? 0)) void pull();
        } else select(choice);
        // With no stream to signal revocation, verify the session before
        // looking for newly available projects (including in open mode).
        checkTimer = window.setTimeout(choice ? refresh : retry, 60_000);
      } catch (reason) {
        if (request === sequence) disconnect(reason);
      }
    }

    controls.current = { refresh, retry };
    void refresh();
    return () => {
      stopped = true;
      controls.current = null;
      close();
    };
  }, [identity, invalidate]);
  return { connection, controls };
}
