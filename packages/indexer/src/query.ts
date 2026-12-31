import type { CodeAnswer, CodeEdge, CodeExplore, CodeMap, CodeSymbol, MapInput } from '@braidwall/shared';
import type { GraphView } from './model.ts';
import { answer } from './query/answer.ts';
import { neighborhood, shortest, strength, type Page } from './query/graph.ts';
import { search } from './query/search.ts';

const filesByGraph = new WeakMap<GraphView, CodeSymbol[]>();

function byLocation(a: CodeSymbol, b: CodeSymbol) {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return a.line - b.line || a.id.localeCompare(b.id);
}

function files(graph: GraphView) {
  const cached = filesByGraph.get(graph);
  if (cached) return cached;
  const nodes: CodeSymbol[] = [];
  for (const node of graph.nodes.values()) if (node.kind === 'file') nodes.push(node);
  nodes.sort(byLocation);
  filesByGraph.set(graph, nodes);
  return nodes;
}

function pageOf(nodes: CodeSymbol[], offset: number, limit: number): Page {
  const end = offset + limit;
  const truncated = end < nodes.length;
  return { nodes: nodes.slice(offset, end), edges: [], truncated, ...(truncated && { nextOffset: end }) };
}

function modules(graph: GraphView, input: MapInput, offset: number, limit: number): Page {
  const prefix = input.path ? input.path + '/' : '';
  const groups = new Map<string, CodeSymbol>(), owner = new Map<string, CodeSymbol>();
  const query = input.query?.toLowerCase();
  for (const file of files(graph)) {
    if (!file.path.startsWith(prefix)) continue;
    const slash = file.path.indexOf('/', prefix.length);
    const path = slash < 0 ? file.path : file.path.slice(0, slash);
    if (query && !path.toLowerCase().includes(query)) continue;
    let group = groups.get(path);
    if (!group) {
      // A directory is synthetic. Direct files retain their actual id, even at the root.
      group = slash < 0 ? file : {
        id: `module:${path}`, kind: 'module', name: path.slice(prefix.length), path,
        line: 1, end: 1, evidence: 'name',
      };
      groups.set(path, group);
    }
    owner.set(file.path, group);
  }
  const page = pageOf([...groups.values()].sort(byLocation), offset, limit);
  if (!page.nodes.length || groups.size < 2) return page;
  // Emit each dependency on the page containing its later endpoint. Repeat
  // touched earlier nodes so this page is also meaningful on its own.
  const first = page.nodes[0].path, last = page.nodes.at(-1)!.path;
  const earlier = new Set<CodeSymbol>();
  const dependencies = new Map<string, CodeEdge>();
  for (const edge of graph.edges) {
    if (edge.kind === 'contains') continue;
    const from = graph.nodes.get(edge.source), to = graph.nodes.get(edge.target);
    if (!from || !to) continue;
    const source = owner.get(from.path), target = owner.get(to.path);
    if (!source || !target || source === target) continue;
    const later = source.path > target.path ? source.path : target.path;
    if (later < first || later > last) continue;
    const key = `${source.id}\0${target.id}`;
    const previous = dependencies.get(key);
    if (previous && strength[previous.evidence] >= strength[edge.evidence]) continue;
    if (!previous && dependencies.size >= limit * 4) {
      page.truncated = true;
      page.edgesTruncated = true;
      continue;
    }
    if (source.path < first) earlier.add(source);
    if (target.path < first) earlier.add(target);
    dependencies.set(key, { source: source.id, target: target.id, kind: edge.kind, evidence: edge.evidence });
  }
  for (const node of earlier) page.nodes.push(node);
  page.edges = [...dependencies.values()];
  return page;
}

export function codeMap(graph: GraphView, input: MapInput, allowSource: boolean): CodeMap {
  const { view, path, offset = 0, limit = 80 } = input;
  const query = input.query?.toLowerCase();
  const scope = { revision: graph.revision, indexedAt: graph.indexedAt, workspace: input.workspace };
  let page: Page, root: string | undefined;
  if (view === 'files') {
    const prefix = path ? path + '/' : '';
    const nodes = files(graph);
    const matches = !path && !query ? nodes : nodes.filter(node =>
      node.path.startsWith(prefix) && (!query || node.path.toLowerCase().includes(query)));
    page = pageOf(matches, offset, limit);
  } else if (view === 'modules') {
    page = modules(graph, input, offset, limit);
  } else if (view === 'symbols') {
    const matches: CodeSymbol[] = [];
    const specific = input.symbol && graph.nodes.get(input.symbol);
    const candidates = input.symbol ? (specific ? [specific] : []) : graph.nodes.values();
    for (const node of candidates) {
      if (node.kind === 'file' || (path && node.path !== path)) continue;
      if (query && node.id !== input.query && !node.name.toLowerCase().includes(query)) continue;
      matches.push(node);
    }
    if (query) {
      const rank = (node: CodeSymbol) => node.id === input.query || node.name.toLowerCase() === query ? 0
        : node.name.toLowerCase().startsWith(query) ? 1 : 2;
      matches.sort((a, b) => rank(a) - rank(b) || byLocation(a, b));
    } else matches.sort(byLocation);
    page = pageOf(matches, offset, limit);
  } else {
    const node = input.symbol && graph.nodes.get(input.symbol);
    if (!node) return { ...scope, nodes: [], edges: [], truncated: false };
    root = node.id;
    page = neighborhood(graph, [node], {
      direction: view === 'impact' ? 'incoming' : 'both',
      relation: view === 'calls' ? 'calls' : 'references',
      depth: input.depth ?? (view === 'impact' ? 2 : 1), precise: false,
    }, offset, limit);
  }
  if (!allowSource) {
    page.nodes = page.nodes.map(({ id, name, kind, path, line, end, evidence }) => ({ id, name, kind, path, line, end, evidence }));
  }
  return { ...scope, ...(root && { root }), ...page };
}

export function explore(graph: GraphView, input: CodeExplore, allowSource: boolean): CodeAnswer {
  if (input.revision && input.revision !== graph.revision) {
    return answer(graph, input, false, {
      mode: input.mode ?? 'quick', intent: 'location', roots: [], edges: [], outcome: 'unconfirmed', truncated: false,
      coverage: '版本不符，未确认。请切换索引版本或用本地 LSP 核对。',
    });
  }
  const plan = search(graph, input, allowSource);
  const { mode, intent, roots, traversal } = plan;
  let coverage = '定位', truncated = plan.truncated;
  let edges: CodeEdge[] = [];
  let outcome: CodeAnswer['outcome'] = 'hit';
  const unresolved = intent === 'chain' && plan.ambiguous;
  if (plan.fileMiss) {
    const reason = plan.fileMiss === 'absent' ? '所选版本未覆盖此路径，请直接在本地按路径查找，无需重试同一路径'
      : plan.fileMiss === 'constraint' ? '路径已收录，但符号或行号不匹配，请在本地核对该文件'
      : '未命中：限定名可改用裸符号或本地 LSP 核对；若指文件，同名路径不在所选版本，请直接在本地按路径查找';
    coverage = (unresolved ? `第 ${plan.issue} 个端点：` : '') + reason;
    outcome = mode === 'precise' && !unresolved ? 'unconfirmed' : 'miss';
  } else if (unresolved) {
    coverage = `第 ${plan.issue ?? 1} 个端点缺失、重复或有歧义，请用 symbol 或 path:line 限定`;
    outcome = 'miss';
  } else if (!roots.length) {
    coverage = '未命中，请用本地 LSP 核对符号或相对路径';
    outcome = 'miss';
  } else if (intent === 'topic') {
    coverage = plan.ambiguous ? '主题定位 · 候选入口，请用 symbol 或 path:line 缩小范围' : '主题定位';
    if (plan.ambiguous) outcome = 'unconfirmed';
    else if (plan.call) {
      coverage += plan.sources ? ' · 标识符命中调用点，不代表已确认行为' : ' · 相关调用示例';
      edges = [plan.call];
    }
  } else if (plan.ambiguous) {
    coverage = '候选位置，请用 symbol 或 path:line 消歧';
    outcome = 'unconfirmed';
  } else if (plan.expand) {
    const relation = traversal.relation === 'calls' ? '调用' : traversal.relation === 'imports' ? '导入' : '引用';
    if (intent === 'chain') {
      for (let i = 1; i < roots.length; i++) {
        const path = shortest(graph, roots[i - 1], roots[i], traversal);
        if (!path) {
          edges = []; // A successful prefix is not proof of the requested chain.
          coverage = `第 ${i} 至 ${i + 1} 个端点未找到链路（≤${traversal.depth} 跳）`;
          if (mode !== 'precise') coverage += '，请在本地核对此段';
          outcome = 'miss';
          break;
        }
        edges.push(...path);
      }
      if (outcome === 'hit') {
        const candidate = edges.some(edge => edge.evidence === 'name');
        coverage = `${candidate ? '候选' : '最短'}${relation}链（每段 ≤${traversal.depth} 跳）`;
        if (candidate) {
          outcome = 'unconfirmed';
          coverage += '；含仅按名称推断的关系，未确认，请用本地 LSP 核对。';
        }
      }
    } else {
      const direction = { incoming: '上游', outgoing: '下游', both: '上下游' }[traversal.direction];
      coverage = `${plan.impact ? '逆向影响' : direction + relation} ≤${traversal.depth} 跳`;
      const page = neighborhood(graph, roots, traversal, 0, 24);
      edges = page.edges;
      truncated ||= page.truncated;
      if (!edges.length) {
        coverage += '，索引内无匹配关系，请用本地 LSP 核对';
        outcome = 'miss';
      } else if (edges.some(edge => edge.evidence === 'name')) coverage += '；name 仅按名称推断。';
    }
  }
  if (mode === 'precise' && !unresolved && !plan.fileMiss) {
    // A definition alone cannot prove a reference. Traversal already filtered non-SCIP edges.
    const evidence = plan.expand ? edges.length > 0 : roots.every(node => node.evidence === 'scip');
    if (outcome !== 'hit' || !evidence) {
      outcome = 'unconfirmed';
      const reason = intent === 'chain' ? coverage + '；' : plan.ambiguous && roots.length ? '候选位置；' : '';
      coverage = `${reason}缺少匹配版本的充分 SCIP 证据，未确认，请用本地 LSP 核对。`;
    } else coverage += plan.expand ? '；仅列 SCIP 已确认关系，不保证穷尽。' : '；SCIP 已确认定义。';
  }
  return answer(graph, input, allowSource && !unresolved, { mode, intent, roots, coverage, edges, outcome, truncated, sources: plan.sources });
}
