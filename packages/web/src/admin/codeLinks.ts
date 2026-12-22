import type { CodeLink, CodeRef } from '@braidwall/shared';

// Promotion moves the run's links when present, otherwise it leaves the node alone.
export function savedLinks(links: CodeLink[], runId?: string, nodeId?: string) {
  const run = runId ? links.find(link => link.target === 'run' && link.id === runId)?.refs : undefined;
  const node = nodeId ? links.find(link => link.target === 'node' && link.id === nodeId)?.refs : undefined;
  return { initial: run ?? node ?? [], replaced: run && node };
}

// Only an edited, successfully loaded fieldset supplies the repository ID.
// No rows with that ID means an explicit clear, not an omitted update.
export function codeFields(data: FormData) {
  const codeRepositoryId = String(data.get('codeRepositoryId') ?? '');
  if (!codeRepositoryId) return {};
  const revisions = data.getAll('codeRevision'), symbols = data.getAll('codeSymbol');
  const codeRefs = data.getAll('codePath').map((path, i): CodeRef => ({
    path: String(path), revision: String(revisions[i]), ...(symbols[i] && { symbol: String(symbols[i]) }),
  }));
  return { codeRepositoryId, codeRefs };
}
