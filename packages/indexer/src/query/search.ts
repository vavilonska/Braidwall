import { isCodeFile, type CodeExplore, type CodeSymbol } from '@braidwall/shared';
import type { GraphView } from '../model.ts';
import { strength, type Traversal } from './graph.ts';

const maxRoots = 8, maxTerms = 16;
const filler = new Set(('an and are at between by can class code definition defined does do file files find for from function how in is it '
  + 'me method of on or please show signature symbol symbols that the this to what when where which who why with explain describe '
  + 'call calls called caller callers callee callees calling chain path shortest flow upstream downstream references reference refs uses used using '
  + 'import imports depends dependencies impact affected affects change changing rename precise exact verify all scip '
  + 'incoming outgoing referenced invoke invokes invoked invoking use usage usages').split(' '));
const position = /:L?(-?\d+)(?::\d+)?$/i;
const identifier = /^[\p{L}_$][\p{L}\p{M}\p{N}_$]*(?:(?:\.|::?)[\p{L}\p{M}\p{N}_$]+)*$/u;
const quoted = /^(?:`[^`]+`|"[^"]+"|'[^']+')$/;
const han = /\p{Script=Han}/u;
// Keep arrows separate even without spaces. Token offsets are UTF-16 offsets,
// so masking a reference never changes the boundaries used to slice its text.
const lexeme = /`[^`]+`|"[^"]+"|'[^']+'|(?:[\p{L}\p{M}\p{N}_$@.:/]|(?<!<)-(?!>))+/gu;
const address = /[./:][\p{L}\p{M}\p{N}_$@/-]/u;
const arrow = /->|=>|→|<-|←/g;
const declaration = /^(?:(?:export|async|function|def|fn|public|static)\s+)*([\p{L}_$][\p{L}\p{N}_$.]*)\s*\([^()]*\)(?:\s*:[^;]+)?;?$/u;
const stop = /如何|为什么|哪里|在哪|怎样|怎么|哪些|什么|哪个|函数|方法|符号|文件|定位|查找|签名|注释|代码|定义|入口|调用[者方链]?|被调[方者]|导入|引用|使用|修改|变更|影响|依赖|最短|路径|链路|之间|上游|下游|精确|准确|确认|重命名|所有|请问|流程|逻辑|实现|[的谁了从到和被是]/g;

interface Term { value: string; line?: number; file?: string }
// Each slot is required, even if empty, unresolved or identical to an earlier one.
// More than one term in a slot is a request to narrow, never extra waypoints.
interface Mentions { slots: Term[][]; literal: boolean; direction?: Traversal['direction']; conflict?: boolean }

function term(graph: GraphView, word: string): Term {
  const value = (quoted.test(word) ? word.slice(1, -1) : word).replace(/^\.\//, '');
  const at = !graph.nodes.has(value) && position.exec(value);
  return at ? { value: value.slice(0, at.index), line: Number(at[1]) } : { value };
}

function fileTerm(graph: GraphView, { value, line }: Term) {
  if (line !== undefined || graph.nodes.has(value)) return false;
  return graph.files.has(value) || value.includes('/') || isCodeFile(value)
    || (value.includes('.') && graph.byName.get(value)?.some(({ id }) => graph.nodes.get(id)?.kind === 'file'));
}

function qualify(graph: GraphView, terms: Term[], prose = false) {
  // Adjacent bare positions remain endpoints. In prose a position can instead
  // constrain a named definition, e.g. "where is f in main.ts:12?".
  if (terms.length === 2 && (prose || terms.every(t => t.line === undefined))) {
    const [left, right] = terms;
    const a = left.line !== undefined || fileTerm(graph, left);
    const b = right.line !== undefined || fileTerm(graph, right);
    if (a && !b) return [{ ...right, file: left.value, line: left.line }];
    if (b && !a) return [{ ...left, file: right.value, line: right.line }];
  }
  return terms;
}

function mentions(graph: GraphView, query: string, syntax: string, question: boolean): Mentions {
  function literal(text: string) {
    const value = declaration.exec(text)?.[1] ?? text;
    const direct = term(graph, value);
    if (graph.nodes.has(value) || graph.files.has(value)) return { value };
    if (quoted.test(value) || graph.byName.has(value) || graph.files.has(direct.value) || value !== text) return direct;
    if (!/[\s?？<>→←]/.test(value) && (direct.line !== undefined || value.includes('/') || identifier.test(value) && !han.test(value))) return direct;
  }
  const direct = literal(query);
  if (direct) return { literal: true, slots: [[direct]] };

  function prose(text: string) {
    const terms: Term[] = [];
    for (const [token] of text.matchAll(lexeme)) {
      const word = token.replace(/[.:]+$/, '');
      if (quoted.test(word) || address.test(word) || graph.nodes.has(word)) {
        terms.push(term(graph, word));
        continue;
      }
      for (const raw of word.replace(/([\p{Script=Han}]+)/gu, ' $1 ').replace(stop, ' ').split(/\s+/)) {
        const value = raw.replace(/[.:]+$/, '');
        if (!value || filler.has(value.toLowerCase()) || (question && /^(work|works|feature|behavior)$/i.test(value))) continue;
        terms.push(term(graph, value));
      }
    }
    return qualify(graph, terms, true);
  }
  function slot(part: string) {
    const focus = literal(part.trim());
    return focus ? [focus] : prose(part);
  }
  // Match only grammatical delimiters. Recover the unmodified terms at the
  // matched offsets, including empty slots between adjacent delimiters.
  function split(delimiter: RegExp, start = 0, end = query.length) {
    const parts: string[] = [];
    let cursor = start;
    for (const match of syntax.slice(start, end).matchAll(delimiter)) {
      const at = start + match.index;
      parts.push(query.slice(cursor, at));
      cursor = at + match[0].length;
    }
    parts.push(query.slice(cursor, end));
    return parts;
  }
  if (syntax.search(arrow) !== -1) {
    const back = /<-|←/.test(syntax);
    return { slots: split(arrow).map(slot), literal: false, direction: back ? 'incoming' : 'outgoing',
      conflict: back && /->|=>|→/.test(syntax) };
  }
  const between = /\bbetween\b\s*/i.exec(syntax);
  const until = syntax.indexOf('之间');
  if (between || until !== -1) {
    const parts = split(/(?<!\S)and(?!\S)|[,，、和与]/gi, between ? between.index + between[0].length : 0,
      between ? query.length : until);
    return { slots: parts.length > 1 ? parts.map(slot) : prose(parts[0]).map(t => [t]), literal: false, direction: 'both' };
  }
  if (/从.*到|到.*(?:链|路径)|\b(?:from|path|chain)\s+.+\s+to\b|^(?!how )\S+ to \S+$/i.test(syntax)) {
    const prefix = /^.*?从|^.*?\bfrom\s+/i.exec(syntax);
    const parts = split(/到|(?<!\S)to(?!\S)/gi, prefix?.[0].length);
    return { slots: parts.map(slot), literal: false, direction: 'outgoing' };
  }
  const words = query.match(/`[^`]+`|"[^"]+"|'[^']+'|\S+/gu) ?? [];
  const compact = words.map(word => term(graph, word));
  if (words.length > 1 && words.every((word, i) => quoted.test(word) || compact[i].line !== undefined
    || fileTerm(graph, compact[i]) || (identifier.test(word) && !han.test(word) && !filler.has(word.toLowerCase())))) {
    const endpoints = qualify(graph, compact);
    return endpoints.length === 1 ? { literal: true, slots: [endpoints] }
      : { literal: false, direction: 'both', slots: endpoints.map(t => [t]) };
  }
  return { literal: false, slots: [prose(query)] };
}

function order(a: CodeSymbol, b: CodeSymbol) {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return a.line - b.line || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
}

interface Matches { roots: CodeSymbol[]; truncated: boolean; ambiguous: boolean; issue?: number }
interface Target extends Term { key: string; score: number; hits: CodeSymbol[]; pin?: CodeSymbol }

function locate(graph: GraphView, slots: Term[][], precise: boolean, symbol?: string): Matches {
  const targets: Target[] = [], scan: Target[] = [];
  const groups = slots.slice(0, maxTerms).map(terms => {
    const group: Target[] = [];
    for (const term of terms) {
      if (targets.length === maxTerms) break;
      const target: Target = { ...term, key: term.value.toLowerCase(), score: 0, hits: [] };
      group.push(target);
      targets.push(target);
    }
    return group;
  });
  let truncated = slots.length > maxTerms || groups.some((group, i) => group.length !== slots[i].length);
  // Keep one overflow probe. A pin must compete with *all* matching definitions,
  // including those beyond this small, deterministic display window.
  function accept(target: Target, node: CodeSymbol, score: number) {
    if (!score || score < target.score || (precise && score < 40)) return;
    const hits = target.hits;
    if (score > target.score) {
      hits.length = 0;
      target.score = score;
      target.pin = undefined;
    }
    if (symbol === node.id) target.pin = node;
    let index = hits.length;
    while (index && order(hits[index - 1], node) > 0) index--;
    if (index <= maxRoots) hits.splice(index, 0, node);
    if (hits.length > maxRoots + 1) hits.pop();
  }
  function matchName(target: Target, node: CodeSymbol, name: string) {
    if (node.kind === 'file') return;
    if (name === target.key) accept(target, node, node.name === target.value ? 40 : 35);
    else if (name.endsWith('.' + target.key) || target.key.endsWith('.' + name) || target.key.endsWith('::' + name)) accept(target, node, 30);
  }
  function matchFile(target: Target, path: string) {
    const bucket = graph.fileNodes(path);
    if (target.file) {
      const idMatch = graph.nodes.has(target.value);
      for (const { id } of bucket) {
        const node = graph.nodes.get(id)!;
        if (target.line !== undefined && (node.line > target.line || node.end < target.line)) continue;
        if (idMatch) {
          if (node.id === target.value) accept(target, node, 100);
        } else matchName(target, node, node.name.toLowerCase());
      }
      return;
    }
    // Select the innermost definition independently per file. A shorter definition
    // in another directory cannot disambiguate a basename.
    const line = target.line;
    let span = Infinity;
    if (line !== undefined) for (const { id } of bucket) {
      const node = graph.nodes.get(id)!;
      if (node.kind !== 'file' && node.line <= line && line <= node.end) span = Math.min(span, node.end - node.line);
    }
    for (const { id } of bucket) {
      const node = graph.nodes.get(id)!;
      if (line !== undefined && (node.line > line || node.end < line)) continue;
      if (span === Infinity ? node.kind !== 'file' : node.kind === 'file' || node.end - node.line !== span) continue;
      const selected = line !== undefined && node.kind === 'file'
        ? { id, path, line, name: node.name, kind: node.kind, end: node.end, evidence: node.evidence } : node;
      accept(target, selected, path === target.value ? 65 : path.toLowerCase() === target.key ? 60 : 50);
    }
  }
  for (const target of targets) {
    const direct = target.line === undefined && !target.file && graph.nodes.get(target.value);
    const path = target.file ?? target.value;
    if (direct) accept(target, direct, 100);
    else if (graph.files.has(path)) matchFile(target, path);
    else if (target.file || target.line !== undefined || fileTerm(graph, target)) {
      const key = path.toLowerCase();
      for (const candidate of graph.files.keys()) {
        const folded = candidate.toLowerCase();
        if (folded === key || folded.endsWith('/' + key)) matchFile(target, candidate);
      }
    } else {
      const bucket = graph.byName.get(target.value);
      if (bucket) for (const { id } of bucket) accept(target, graph.nodes.get(id)!, 40);
      else if (!precise) scan.push(target);
    }
  }
  if (scan.length) for (const node of graph.nodes.values()) {
    const name = node.name.toLowerCase();
    for (const target of scan) matchName(target, node, name);
  }
  const narrowed = symbol && targets.find(target => target.pin);
  if (narrowed) narrowed.hits = [narrowed.pin!];
  let issue: number | undefined;
  const roots: CodeSymbol[] = [];
  function include(node: CodeSymbol) {
    if (roots.some(other => other.id === node.id)) return;
    if (roots.length < maxRoots) roots.push(node);
    else truncated = true;
  }
  for (const [i, group] of groups.entries()) {
    const first = group.find(t => t.hits.length)?.hits[0];
    if (!first || group.length !== 1 || group[0].hits.length !== 1 || roots.some(node => node.id === first.id)
      || i >= maxRoots) issue ??= i + 1;
    if (first) include(first);
  }
  if (symbol && !narrowed) issue ??= 1;
  for (const target of targets) for (const node of target.hits) include(node);
  return { roots, truncated, issue, ambiguous: issue !== undefined || truncated };
}

function pieces(value: string) {
  return value.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length >= 2);
}

interface Entry {
  node: CodeSymbol; coverage: number; preferred: number; score: number; kind: number;
  direct: boolean; tied: boolean;
}
function rank(a: Entry, b: Entry) {
  return b.coverage - a.coverage || b.preferred - a.preferred || b.score - a.score;
}
function compare(a: Entry, b: Entry) {
  return rank(a, b) || b.kind - a.kind || strength[b.node.evidence] - strength[a.node.evidence] || order(a.node, b.node);
}

function ranked(graph: GraphView, terms: Term[], query: string, allowSource: boolean): Matches {
  const words = new Map<string, string[]>();
  for (const { value } of terms) {
    const key = value.toLowerCase();
    if (key.length < 2 || words.has(key)) continue;
    words.set(key, [...new Set([key, ...pieces(value)])]);
    if (words.size > maxTerms) break;
  }
  const parts = [...words.values()].slice(0, maxTerms), best: Entry[] = [];
  const tests = /测试|\b(?:tests?|spec)\b/i.test(query);
  if (parts.length) for (const path of graph.files.keys()) {
    const lower = path.toLowerCase();
    const preferred = Number(tests === /(?:^|\/)(?:tests?\/|__tests__\/|test_[^/]*$)|\.(?:test|spec)\.[^/]+$/.test(lower));
    const pathHits = parts.map(variants => variants.some(key => lower.includes(key)));
    let winner: Entry | undefined;
    for (const { id } of graph.fileNodes(path)) {
      const node = graph.nodes.get(id)!;
      const name = node.name.toLowerCase();
      let tokens: string[] | undefined, metadata: string | undefined;
      let coverage = 0, score = 0, direct = false, specific = false;
      for (let i = 0; i < parts.length; i++) {
        let points = pathHits[i] ? 4 : 0;
        for (const key of parts[i]) {
          if (name === key) { points = 8; break; }
          if (name.includes(key)) {
            const boundary = name.startsWith(key) || (tokens ??= pieces(node.name)).includes(key);
            points = Math.max(points, boundary ? 6 : 5);
          } else if (!points && allowSource) {
            metadata ??= `${node.signature ?? ''} ${node.doc ?? ''}`.toLowerCase();
            if (metadata.includes(key)) points = 3;
          }
        }
        if (points) {
          score += points;
          coverage++;
          direct ||= points >= 4;
          specific ||= points !== 4;
        }
      }
      if (!coverage || (!specific && node.kind !== 'file')) continue;
      const kind = /^(function|method|class)$/.test(node.kind) ? 2 : Number(node.kind === 'file');
      const entry: Entry = { node, coverage, preferred, score, kind, direct, tied: false };
      if (winner && !rank(entry, winner)) winner.tied = entry.tied = true;
      if (!winner || compare(entry, winner) < 0) winner = entry;
    }
    if (!winner) continue;
    let i = best.length;
    while (i && compare(winner, best[i - 1]) < 0) i--;
    if (i < 4) best.splice(i, 0, winner);
    if (best.length > 4) best.pop();
  }
  const first = best[0];
  const unique = first && !first.tied && (!best[1] || rank(first, best[1]) !== 0);
  const confident = unique && ((first.coverage >= 2 && first.direct)
    || (words.size === 1 && first.node.name.toLowerCase() === parts[0][0]));
  return { roots: best.slice(0, 3).map(entry => entry.node), ambiguous: !confident,
    truncated: best.length > 3 || words.size > maxTerms };
}

export function search(graph: GraphView, input: CodeExplore, allowSource: boolean) {
  // Use the same literal boundaries for direction, relation and proof strength.
  const syntax = input.query.replace(lexeme, word =>
    quoted.test(word) || address.test(word) || graph.nodes.has(word) ? '_'.repeat(word.length) : word);
  const lower = syntax.toLowerCase();
  const behavior = /如何|怎么|为什么|流程|逻辑|实现|\b(how|why|explain|describe)\b/.test(lower);
  const form = mentions(graph, input.query, syntax, behavior || /[?？]|\b(what|when|where|which|who|does|can)\b/.test(lower));
  const q = form.literal && !(input.symbol && filler.has(lower) && !graph.byName.has(input.query)) ? '' : lower;
  const impact = /影响|波及|变更|重命名|\b(impact|affect\w*|breaks?|rename)\b/.test(q);
  const calls = /调用|被调|\b(call(s|ed|ing|ers?|ees?)?|invok\w*)\b/.test(q);
  const imports = /导入|\bimports?\b/.test(q);
  const refs = /引用|使用|依赖|上游|下游|\b(refs?|references?|us(es?|ed|ing)|depend\w*|upstream|downstream)\b/.test(q);
  const incoming = /上游|调用[方者]|谁.{0,12}(调用|引用|依赖|使用|导入)|哪些.{0,8}(调用|引用|依赖|导入)|被.{0,12}(调用|引用|依赖)|\b(callers?|upstream|incoming|references to|called by|used by|referenced by|(who|what|which)( \w+)? (calls|call|uses|references|imports|depends))\b/.test(q);
  const outgoing = /下游|被调[方者]|\b(callees?|downstream|outgoing|depends on|(who|what|which) does .+ (call|use|import))\b/.test(q)
    || (!incoming && /(调用|依赖|引用|导入)(了|谁|哪些|什么)/.test(q));
  const relation = impact || calls || imports || refs || incoming || outgoing;
  const precise = /精确|准确|确认|重命名|所有引用|\b(precise|exact|verify|scip|rename|all references)\b/.test(q);
  const terms = form.slots[0] ?? [];
  const chain = !!form.direction;
  const topic = !form.literal && !input.symbol && !relation && !terms.some(t => t.line !== undefined)
    && (terms.length > 1 || terms.length === 1 && !terms[0].file && !fileTerm(graph, terms[0])
      && !graph.nodes.has(terms[0].value) && !graph.byName.has(terms[0].value) && (han.test(terms[0].value) || behavior));
  const mode: NonNullable<CodeExplore['mode']> = input.mode ?? (precise ? 'precise'
    : chain || relation || (!form.literal && behavior) ? 'explore' : 'quick');
  let intent: 'location' | 'topic' | 'neighbors' | 'chain' = chain ? 'chain' : relation ? 'neighbors' : topic ? 'topic' : 'location';
  let found: Matches;
  if (input.symbol && !chain) {
    const pinned = graph.nodes.get(input.symbol);
    found = { roots: pinned ? [pinned] : [], ambiguous: false, truncated: false };
  } else if (intent === 'topic') {
    found = mode === 'precise' ? { roots: [], ambiguous: false, truncated: false } : ranked(graph, terms, input.query, allowSource);
  } else found = locate(graph, form.slots, mode === 'precise', input.symbol);
  if (chain && (form.conflict || form.slots.length < 2)) {
    found.ambiguous = true;
    found.issue ??= 2;
  }
  if (mode === 'explore' && intent === 'location' && !found.ambiguous && found.roots.length === 1) intent = 'neighbors';
  const traversal: Traversal = {
    direction: form.direction ?? (impact || (incoming && !outgoing) ? 'incoming' : outgoing && !incoming ? 'outgoing' : 'both'),
    relation: impact ? 'references' : calls ? 'calls' : imports ? 'imports' : 'references',
    depth: input.depth ?? (chain ? 4 : 2), precise: mode === 'precise',
  };
  const expand = mode !== 'quick' && (intent === 'chain' || intent === 'neighbors');
  return { ...found, mode, intent, expand, impact, traversal };
}
