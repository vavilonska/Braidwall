import { useEffect, useReducer, useRef, useState } from 'react';
import type { CodeMap, MapInput } from '@braidwall/shared';
import { api, ApiError, readAdmin } from '../api.ts';
import { appendPage } from './model.ts';

// Never render upstream error text: Git errors can contain a private URL or
// credentials. Session expiry is handled centrally by the authenticated client.
export function failureText(status: number) {
  switch (status) {
    case 404: return '没有找到这个版本或目标，请检查索引。';
    case 409: return '仓库或版本已变更，请重新读取。';
    case 429: return '请求过于频繁，请稍后重试。';
    case 503: return '索引服务暂不可用，请检查服务和连接配置。';
    case 0: return '连接失败或超时，请检查网络。';
    default: return `请求失败（${status}）。`;
  }
}

type ReadState<T> = { key: string; value?: T; pending: boolean; error?: number };
export type ReadResult<T> = Omit<ReadState<T>, 'key'> & { reload: () => void; invalidate: () => void };
export type MapPage = Omit<ReadState<CodeMap>, 'key'> & { more: () => void };

export function useAdminRead<T>(path?: string, version?: number): ReadResult<T> {
  // Polling keeps the current view. A changed binding must drop it immediately,
  // even when the project, board version and revision have not changed.
  const [generation, invalidate] = useReducer(n => n + 1, 0);
  const key = path ? `${path}/${version ?? ''}/${generation}` : '';
  const [state, setState] = useState<ReadState<T>>({ key, pending:!!path });
  const [attempt, reload] = useReducer(n => n + 1, 0);
  useEffect(() => {
    if (!path) {
      setState(old => old.key ? { key, pending:false } : old);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    setState(old => ({ key, pending:true, value:old.key === key ? old.value : undefined }));
    readAdmin<T>(path, signal).then(value => {
      if (!signal.aborted) setState({ key, pending:false, value });
    }, reason => {
      if (!signal.aborted) setState({ key, pending:false, error:reason instanceof ApiError ? reason.status : 0 });
    });
    return () => controller.abort();
  }, [path, key, attempt]);
  return { ...(state.key === key ? state : { pending:!!path }), reload, invalidate };
}

interface Page extends ReadState<CodeMap> { offset: number }

export function useMap(base: string, input: MapInput, indexedAt: number | undefined) {
  // This is a local invalidation key, not a parameter accepted by /map.
  const key = JSON.stringify([base, input, indexedAt]);
  const [page, update] = useState<Page>({ key, pending:true, offset:0 });
  if (key !== page.key) update({ key, pending:true, offset:0 });
  const { offset } = page;
  useEffect(() => {
    if (!page.pending) return;
    const controller = new AbortController();
    const { signal } = controller;
    readAdmin<CodeMap>(base + '/map', signal, { ...input, offset }).then(value => {
      if (signal.aborted) return;
      update(current => {
        // The immutable request state also distinguishes retries and A → B → A.
        if (current !== page) return current;
        if (value.revision !== input.revision) return { key, offset, pending:false, error:409 };
        const merged = page.value ? appendPage(page.value, value) : value;
        // Offsets are snapshot-relative. If the server advanced mid-read,
        // discard both the old accumulation and the new page at its old offset.
        if (!merged) return { key, offset:0, pending:true };
        return { key, offset, pending:false, value:merged };
      });
    }, reason => {
      if (!signal.aborted) update(current => current !== page ? current
        : { ...page, pending:false, error:reason instanceof ApiError ? reason.status : 0 });
    });
    return () => controller.abort();
  }, [page]);
  function more() {
    if (page.pending) return;
    if (page.error !== undefined) {
      update({ ...page, pending:true, error:undefined });
    } else if (page.value?.nextOffset !== undefined) {
      update({ ...page, pending:true, offset:page.value.nextOffset });
    }
  }
  return { ...page, more };
}

export function useCodeSync(base: string, setQueued: (queued: boolean) => void) {
  const active = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<number>();
  useEffect(() => () => active.current?.abort(), [base]);
  async function send() {
    if (active.current) return;
    const controller = active.current = new AbortController();
    setPending(true);
    setError(undefined);
    try {
      const result = await api<{ queued: true }>(base + '/sync', 'POST', { action:'refresh' }, controller.signal);
      if (!controller.signal.aborted) setQueued(result.queued);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof ApiError ? reason.status : 0);
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }
  return { pending, error, send };
}
