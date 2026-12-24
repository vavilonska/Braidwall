import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import type { CodeAnswer, CodeEdge, CodeExplore, CodeSymbol } from '@braidwall/shared';
import type { GraphView } from '../model.ts';
import type { search } from './search.ts';

interface Findings {
  intent: ReturnType<typeof search>['intent'];
  mode: NonNullable<CodeExplore['mode']>;
  coverage: string;
  roots: CodeSymbol[];
  edges: CodeEdge[];
  outcome: CodeAnswer['outcome'];
  truncated: boolean;
}

// Repository tokenizer sentinels are text, not control tokens.
const plainText = { disallowedSpecial: new Set<string>() };
const notice = '\n…已截断';
const noticeCost = countTokens(notice, plainText);

function defaultBudget({ roots, outcome, mode, intent }: Findings, source: boolean, lines: number) {
  if (!roots.length) return 128;
  if (outcome === 'miss') return 384;
  if (!source && mode === 'quick' && roots.length === 1) return 256;
  if (!source && (mode === 'quick' || intent === 'topic')) return 512;
  if (source && lines > 8) return 2048;
  if (source || intent === 'chain' || mode === 'precise') return 1200;
  return 800;
}

interface Excerpt {
  path: string; start: number; last: number; sites: number[]; refs: number[];
  clipped?: boolean;
  rows: { line: number; text: string; distance: number }[];
}

function planWindows(selected: CodeSymbol[], edges: CodeEdge[], lines: number, numbers: Map<string, number>) {
  const windows: Excerpt[] = [], anchors: CodeEdge[] = [];
  for (const node of selected) {
    const ref = numbers.get(node.id);
    if (!ref) continue;
    const edge = node.kind === 'file' ? undefined : edges.find(e => e.source === node.id && e.line !== undefined
      && e.line >= node.line && e.line <= node.end);
    const site = edge?.line ?? node.line;
    if (edge && site !== node.line) anchors.push(edge);
    const start = Math.max(node.line, Math.min(site - Math.floor((lines - 1) / 2), node.end - lines + 1));
    const last = Math.min(node.end, start + lines - 1);
    const previous = windows[0];
    if (previous?.path === node.path && start <= previous.last && last >= previous.start) {
      previous.start = Math.min(previous.start, start);
      previous.last = Math.max(previous.last, last);
      previous.refs.push(ref);
      previous.sites.push(site);
    } else windows.push({ path: node.path, start, last, refs: [ref], sites: [site], rows: [] });
  }
  return { windows, anchors };
}

// Site and definition alternatives are bounded windows on the same files. Fill
// both in one forward scan; no source or line table survives the request.
function readWindows(graph: GraphView, windows: Excerpt[]) {
  for (const [path, spans] of Map.groupBy(windows, window => window.path)) {
    const last = Math.max(...spans.map(window => window.last));
    const text = graph.source(path);
    if (!text) continue;
    let start = 0;
    for (let line = 1; line <= last && start < text.length; line++) {
      const next = text.indexOf('\n', start);
      let row: string | undefined;
      for (const window of spans) {
        if (line < window.start || line > window.last) continue;
        let end = next < 0 ? text.length : next;
        if (text[end - 1] === '\r') end--;
        const cut = end - start > 240;
        window.clipped ||= cut;
        row ??= `${line} | ${text.slice(start, cut ? start + 240 : end).replace(/[\uD800-\uDBFF]$/, '')}${cut ? '…' : ''}`;
        const distance = Math.min(...window.sites.map(site => Math.abs(site - line)));
        window.rows.push({ line, text: row, distance });
      }
      if (next < 0) break;
      start = next + 1;
    }
  }
}

export function answer(graph: GraphView, input: CodeExplore, allowSource: boolean, result: Findings): CodeAnswer {
  const { mode, coverage, roots, edges, intent } = result;
  let { outcome, truncated } = result;
  const source = allowSource && input.source === true;
  const lines = input.sourceLines ?? 3;
  const budget = input.budget ?? defaultBudget(result, source, lines);
  const blocks = [`${mode} · 覆盖 ${graph.files.size} 文件 · ${coverage}`];
  const numbers = new Map<string, number>();
  let remaining = budget - noticeCost - countTokens(blocks[0], plainText);

  function append(block: string) {
    const cost = countTokens('\n' + block, plainText);
    if (cost > remaining) {
      truncated = true;
      return false;
    }
    blocks.push(block);
    remaining -= cost;
    return true;
  }

  // A chain, or one neighbor and its previously unseen locations, is atomic.
  // Never publish a number for a block that did not fit.
  function evidence(anchors: CodeSymbol[], relations: CodeEdge[]) {
    const pending = new Map<string, number>();
    const rows: string[] = [];
    const locations: { index: number; node: CodeSymbol; handle: boolean }[] = [];
    function locate(node: CodeSymbol, focus = false) {
      const known = numbers.get(node.id) ?? pending.get(node.id);
      if (known) return known;
      const ref = numbers.size + pending.size + 1;
      pending.set(node.id, ref);
      const handle = mode === 'precise' || focus && (intent !== 'topic' || ref === 1
        || roots.some(other => other.id !== node.id && other.name === node.name));
      locations.push({ index: rows.length, node, handle });
      rows.push(`#${ref} ${node.name.replace(/\s+/g, ' ')} ${node.path}:${node.line} ${node.kind} [${node.evidence}]${handle ? ` symbol=${node.id}` : ''}`);
      return ref;
    }
    for (const node of anchors) locate(node, true);
    for (const edge of relations) {
      const from = locate(graph.nodes.get(edge.source)!), to = locate(graph.nodes.get(edge.target)!);
      const site = edge.line ? `:L${edge.line}` : '';
      rows.push(`#${from}${site} → #${to} ${edge.kind} [${edge.evidence}]`);
    }
    if (!append(rows.join('\n'))) {
      for (const { index, node, handle } of locations) {
        const ref = `#${pending.get(node.id)}`;
        rows[index] = `${ref} ${node.path}:${node.line} [${node.evidence}]${handle ? ` symbol=${node.id}` : ''}`;
      }
      if (!append(rows.join('\n'))) {
        for (const { index, node, handle } of locations) {
          const id = `#${pending.get(node.id)} [${node.evidence}] symbol=${node.id}`;
          if (handle || countTokens(id, plainText) < countTokens(rows[index], plainText)) rows[index] = id;
        }
        if (!append(rows.join('\n'))) return false;
      }
    }
    for (const [id, ref] of pending) numbers.set(id, ref);
    return true;
  }

  const primary = intent === 'chain' ? edges : edges.slice(0, 1);
  const complete = !roots.length || evidence(roots, primary);
  if (!complete) {
    if (primary.length || intent === 'chain' && outcome === 'hit') {
      if (outcome === 'hit') outcome = 'unconfirmed';
      blocks[0] = `${mode} · 关系证据未完整显示，请缩小范围`;
      remaining = budget - noticeCost - countTokens(blocks[0], plainText);
    }
    for (const root of roots) evidence([root], []);
    if (!numbers.has(roots[0].id) && outcome === 'hit') {
      outcome = 'unconfirmed';
      blocks[0] = `${mode} · 焦点超出预算，请缩小范围`;
    }
  }
  const required = blocks.length;
  const definitions = new Set<string>();
  let supporting: CodeEdge[] = [];
  function showSource(windows: Excerpt[]) {
    truncated ||= windows.some(window => window.clipped);
    // Reserve core lines across both windows before filling outward. Display the
    // selected rows in source order, not in the order in which they won budget.
    const sections = windows.map(window => ({ window, heading: window.refs.map(n => `#${n}`).join('、') + ' 源码片段',
      kept: [] as Excerpt['rows'] }));
    const choices = sections.flatMap(section => section.window.rows.map(row => ({ section, row })));
    choices.sort((a, b) => a.row.distance - b.row.distance);
    for (const { section, row } of choices) {
      const heading = section.kept.length ? '' : '\n' + section.heading;
      const cost = countTokens(heading + '\n' + row.text, plainText);
      if (cost > remaining) { truncated = true; continue; }
      remaining -= cost;
      section.kept.push(row);
    }
    for (const { window, heading, kept } of sections) {
      if (!window.rows.length) append(heading + '不可用，请按行号在本地查看。');
      if (!kept.length) continue;
      kept.sort((a, b) => a.line - b.line);
      blocks.push(heading + '\n' + kept.map(row => row.text).join('\n'));
      for (const node of roots) {
        if (node.path === window.path && kept.some(row => row.line === node.line)) definitions.add(node.id);
      }
    }
  }
  if (source && numbers.size && (mode !== 'precise' || outcome === 'hit') && (intent !== 'topic' || outcome === 'hit')
    && !(intent === 'neighbors' && outcome === 'unconfirmed' && roots.length > 1)) {
    const first = roots[0];
    let selected: CodeSymbol[];
    if (intent === 'topic') selected = [first];
    else if (mode === 'quick' || intent === 'location') selected = roots.slice(0, 2);
    else if (intent === 'chain') selected = [first, roots.at(-1)!];
    else {
      selected = [first];
      if (complete && edges.length) {
        const edge = edges[0], other = edge.source === first.id ? edge.target : edge.source;
        if (other !== first.id) selected.push(graph.nodes.get(other)!);
      }
    }
    const { windows, anchors } = planWindows(selected, complete ? edges : [], lines, numbers);
    if (intent === 'neighbors') supporting = anchors.filter(edge => edge !== primary[0]);
    if (!supporting.length) {
      readWindows(graph, windows);
      showSource(windows);
    } else {
      // A bidirectional query may show an incoming edge first. A later outgoing
      // site is usable only if its proof fits *after* the requested excerpt.
      const fallback = planWindows(selected, primary, lines, numbers).windows;
      readWindows(graph, windows.concat(fallback));
      const available = remaining;
      showSource(windows);
      if (evidence([], supporting)) {
        const section = blocks.splice(required);
        blocks.push(section.join('\n')); // roll back the site and proof together
      } else {
        blocks.length = required;
        remaining = available;
        definitions.clear();
        showSource(fallback);
      }
    }
  }
  if (complete && intent === 'neighbors') {
    for (let i = 1; i < edges.length; i++) {
      const edge = edges[i];
      if (supporting.includes(edge)) continue;
      if (!numbers.has(edge.source) && !numbers.has(edge.target)) { truncated = true; continue; }
      evidence([], [edge]);
    }
  }
  if (allowSource) for (const node of roots) {
    const ref = numbers.get(node.id);
    if (!ref) continue;
    function detail(label: string, value: string, limit: number) {
      const cut = value.length > limit;
      truncated ||= cut;
      const text = value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').replace(/\s+/g, ' ').trim();
      append(`#${ref} ${label} ${text}${cut ? '…' : ''}`);
    }
    if (node.signature && !definitions.has(node.id)) detail('签名', node.signature, 320);
    if (node.doc) detail('注释', node.doc, 240);
  }

  // BPE boundaries can move at a newline. Roll back whole records, including
  // all dependent records before their locations, then count the exact output.
  for (;;) {
    const text = blocks.join('\n') + (truncated ? notice : '');
    const tokens = countTokens(text, plainText);
    if (tokens <= budget) return { revision: graph.revision, workspace: input.workspace, text, tokens, outcome, truncated };
    truncated = true;
    if (blocks.length > required) blocks.pop();
    else {
      if (outcome === 'hit') outcome = 'unconfirmed';
      blocks.splice(0, blocks.length, `${mode} · 证据超出预算`);
    }
  }
}
