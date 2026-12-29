import { useEffect, useRef, useState } from 'react';
import type { ActivitySnapshot, Identity } from '@braidwall/shared';
import { api, ApiError } from './api.ts';

export type ActivityConnection =
  | { status: 'loading' }
  | { status: 'disconnected' }
  | { status: 'ready'; snapshot: ActivitySnapshot; clockOffset: number };

export function useLiveActivity(identity: Identity, invalidate: () => void, enabled: boolean) {
  const [state, setState] = useState<ActivityConnection>({ status: 'loading' });
  const retryRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let stream: EventSource | null = null;
    let retryTimer: number | undefined;
    let staleTimer: number | undefined;
    let delay = 1000;
    let target = -1;
    let latestVersion = -1;
    let pulling = false;

    function close() {
      window.clearTimeout(retryTimer);
      window.clearInterval(staleTimer);
      stream?.close();
      stream = null;
      pulling = false;
    }

    function disconnect(reason?: unknown) {
      if (stopped) return;
      if (reason instanceof ApiError && (reason.status === 401 || reason.status === 403)) {
        close();
        stopped = true;
        invalidate();
        return;
      }
      close();
      setState({ status: 'disconnected' });
      retryTimer = window.setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30_000);
    }

    async function pull(force = false) {
      const source = stream;
      if (stopped || !source || pulling) return;
      pulling = true;
      try {
        const snapshot = await api<ActivitySnapshot>('/activity');
        if (stopped || source !== stream) return;
        pulling = false;
        if (!force && snapshot.version < target) {
          void pull(false);
          return;
        }
        latestVersion = Math.max(latestVersion, snapshot.version);
        target = Math.max(target, snapshot.version);
        setState({ status: 'ready', snapshot, clockOffset: snapshot.serverTime - Date.now() });
      } catch (reason) {
        if (source !== stream) return;
        pulling = false;
        disconnect(reason);
      }
    }

    function connect() {
      if (stopped) return;
      close();
      const source = new EventSource('/api/v1/activity/stream');
      stream = source;
      source.onopen = () => {
        if (source !== stream) return;
        delay = 1000;
        void pull(true);
        // Periodic refresh catches collector/instance staleness even when no new report arrives.
        window.clearInterval(staleTimer);
        staleTimer = window.setInterval(() => { void pull(true); }, 15_000);
      };
      source.onmessage = event => {
        if (source !== stream) return;
        try {
          const parsed = JSON.parse(event.data) as { activityVersion?: number };
          if (typeof parsed.activityVersion === 'number' && parsed.activityVersion > latestVersion) {
            target = Math.max(target, parsed.activityVersion);
            void pull(false);
          }
        } catch {
          // Ignore malformed keep-alive frames.
        }
      };
      source.addEventListener('revoked', () => {
        if (source === stream) {
          close();
          stopped = true;
          invalidate();
        }
      });
      source.onerror = () => {
        if (source === stream) disconnect();
      };
    }

    retryRef.current = () => {
      delay = 1000;
      setState({ status: 'loading' });
      connect();
    };
    connect();
    return () => {
      stopped = true;
      close();
    };
  }, [identity, invalidate, enabled]);

  return { state, retry: () => retryRef.current() };
}
