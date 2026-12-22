import type { CodeAccess, CodeLink, CodeMap, CodePermission, CodeStatus, MapInput, NowItem } from '@braidwall/shared';

export const evidenceNames = { scip:'SCIP 精确', ast:'AST 推断', name:'名称匹配' };
export const viewNames = { modules:'模块', calls:'调用链', impact:'影响范围' };
export type GraphView = keyof typeof viewNames;

export function indexedAtFor(status: Pick<CodeStatus, 'revision' | 'versions' | 'indexedAt'>, revision: string) {
  return status.versions.find(version => version.revision === revision)?.indexedAt ??
    (status.revision === revision ? status.indexedAt : undefined);
}

// Neighbour pages repeat the root and can repeat intermediate vertices. Several
// distinct call sites may share endpoints; only deduplicate identical evidence.
export function appendPage(previous: CodeMap, page: CodeMap): CodeMap | undefined {
  // A later SCIP import can change the ordering and evidence at the same SHA.
  if (previous.revision !== page.revision || previous.indexedAt !== page.indexedAt ||
      previous.workspace !== page.workspace) return;
  const nodes = new Map(previous.nodes.map(node => [node.id, node]));
  for (const node of page.nodes) nodes.set(node.id, node);
  const edges = new Map<string, CodeMap['edges'][number]>();
  for (const batch of [previous.edges, page.edges]) {
    for (const edge of batch) {
      const { source, target, kind, evidence, line } = edge;
      edges.set(JSON.stringify([source, target, kind, evidence, line]), edge);
    }
  }
  const edgesTruncated = !!(previous.edgesTruncated || page.edgesTruncated);
  return { ...page, nodes:[...nodes.values()], edges:[...edges.values()],
    edgesTruncated, truncated:page.truncated || edgesTruncated };
}

export function giteaSource(status: Pick<CodeStatus, 'provider' | 'webUrl'>, revision: string, path: string, line?: number) {
  if (status.provider !== 'gitea' || !status.webUrl || !URL.canParse(status.webUrl)) return;
  const repo = new URL(status.webUrl);
  if (!['https:', 'http:'].includes(repo.protocol) || repo.username || repo.password || repo.search || repo.hash) return;
  const segments = path.split('/');
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) || segments.some(s => !s || s === '.' || s === '..')) return;
  repo.pathname = `${repo.pathname.replace(/\/+$/, '')}/src/commit/${revision}/${segments.map(encodeURIComponent).join('/')}`;
  if (line && line > 0) repo.hash = `L${line}`;
  return repo.href;
}

export interface Scope { directory?: string; file?: string; symbol?: string }

// Unlike history, a live badge needs an explicit reference to the displayed
// tip. Module pages show direct children, so each reference has one bucket.
export function activeAreas(runs: NowItem[], links: CodeLink[] | undefined, latest: string | undefined,
  { revision, view, path }: Pick<MapInput, 'revision' | 'view' | 'path'>) {
  const areas = new Map<string, Set<NowItem>>();
  if (!runs.length || !links?.length || !revision || revision !== latest) return areas;
  const current = new Map(runs.map(run => [run.runId, run]));
  const prefix = path ? path + '/' : '';
  for (const link of links) {
    if (link.target !== 'run') continue;
    const run = current.get(link.id);
    if (!run) continue;
    for (const ref of link.refs) {
      if (ref.revision !== revision) continue;
      let key = ref.symbol;
      if (view === 'modules') {
        if (!ref.path.startsWith(prefix)) continue;
        const split = ref.path.indexOf('/', prefix.length);
        key = split < 0 ? ref.path : ref.path.slice(0, split);
      }
      // A file-level reference must not mark every function in that file.
      if (!key) continue;
      let group = areas.get(key);
      if (!group) areas.set(key, group = new Set());
      group.add(run);
    }
  }
  return areas;
}

// A revision belongs to the reference, not the current selection: a function
// can have a history across many commits. Never match its sibling by file alone.
export function relatedCode(links: CodeLink[], { directory, file, symbol }: Scope) {
  const runs = new Map<string, Set<string>>(), nodes = new Map<string, Set<string>>();
  for (const link of links) {
    const group = link.target === 'run' ? runs : nodes;
    for (const ref of link.refs) {
      if (symbol && ref.symbol) {
        if (ref.symbol !== symbol) continue;
      } else if (file ? ref.path !== file : directory && !ref.path.startsWith(directory + '/')) continue;
      let revisions = group.get(link.id);
      if (!revisions) group.set(link.id, revisions = new Set());
      revisions.add(ref.revision);
    }
  }
  return { runs, nodes };
}

export type Grants = CodeAccess['grants'];

export function changeGrant(grants: Grants, actorId: string, permission: CodePermission, enabled: boolean): Grants {
  const permissions = new Set(grants.find(row => row.actorId === actorId)?.permissions);
  if (enabled) {
    permissions.add('code.read');
    permissions.add(permission);
  } else if (permission === 'code.read') permissions.clear();
  else permissions.delete(permission);
  const next = grants.filter(row => row.actorId !== actorId);
  if (permissions.size) next.push({ actorId, permissions:[...permissions] });
  return next;
}
