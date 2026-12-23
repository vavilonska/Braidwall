import type { CodeExplore, CodeSymbol } from '@braidwall/shared';
import type { GraphView } from '../model.ts';
import type { Traversal } from './graph.ts';

const maxRoots = 8;
const filler = new Set(('an and are at between by can class code definition defined does do file files find for from function how in is it '
  + 'me method of on or please show signature symbol symbols that the this to what when where which who why with explain describe '
  + 'call calls called caller callers callee callees calling chain path shortest flow upstream downstream references reference refs uses used using '
  + 'import imports depends dependencies impact affected affects change changing rename precise exact verify all '
  + 'incoming outgoing referenced invoke invokes invoked invoking use usage usages').split(' '));
const position = /:L?(-?\d+)(?::\d+)?$/i;

// Compact queries specify endpoints before lookup. A missing name must not
// become prose just because the other endpoint resolved.
function endpoint(graph: GraphView, word: string) {
  if (position.test(word) || /^`[^`]+`$|^"[^"]+"$/.test(word)) return true;
  // A bare filename can qualify a symbol; a position always stands on its own.
  if (word.includes('.') && graph.byName.get(word)?.some(({ id }) => graph.nodes.get(id)?.kind === 'file')) return false;
  return /^[\p{L}_$][\p{L}\p{M}\p{N}_$]*(?:(?:\.|::?)[\p{L}\p{M}\p{N}_$]+)*$/u.test(word)
    && !/\p{Script=Han}/u.test(word) && !filler.has(word.toLowerCase());
}

interface Mention {
  value: string;
  key: string;
  line?: number;
  exactPath?: boolean;
  score: number;
  hits: CodeSymbol[];
}

function mentions(graph: GraphView, query: string): { words: Mention[]; required: number } {
  if (graph.files.has(query)) {
    return { words: [{ value: query, key: query.toLowerCase(), score: 0, hits: [] }], required: 1 };
  }
  const declaration = /^(?:(?:export|async|function|def|fn|public|static)\s+)*([\p{L}_$][\p{L}\p{N}_$.]*)\s*\([^()]*\)(?:\s*:[^;]+)?;?$/u.exec(query);
  const filename = /^[^\s`"#?？<>→←]+\.[\p{L}\p{N}]+(?::L?\d+(?::\d+)?)?$/u.test(query);
  const path = query.split(/\s*(?:->|=>|→|<-|←)\s*/);
  const parts = path.length === 1 && !declaration && !filename && /\s/.test(query)
    ? query.match(/`[^`]+`|"[^"]+"|\S+/gu) : null;
  const direct = path.length > 1 && path.every(part => !/\s/.test(part)) ? path
    : parts && parts.length > 1 && parts.every(word => endpoint(graph, word)) ? parts : undefined;
  const words = direct ?? (filename ? [query] : (declaration?.[1] ?? query).replace(/->|=>|<-/g, ' ').replace(/([\p{Script=Han}]+)/gu, ' $1 ')
    .replace(/如何|为什么|哪里|在哪|怎样|怎么|哪些|什么|哪个|函数|方法|符号|文件|定位|查找|签名|注释|代码|定义|入口|调用[者方链]?|引用|使用|修改|变更|影响|依赖|最短|路径|上游|下游|精确|确认|重命名|所有|请问|流程|逻辑|实现|[的谁了从到和被是]/g, ' ')
    .match(/`[^`]+`|"[^"]+"|[\p{L}\p{M}\p{N}_$@.:/-]+/gu) ?? []);
  const results = new Map<string, Mention>();
  for (const word of words) {
    const raw = word.replace(/^[`"]|[`"]$|[.:]+$/g, '').replace(/^\.\//, '');
    if (!raw || results.has(raw) || (!direct && words.length > 1 && word === raw && filler.has(raw.toLowerCase()))) continue;
    const at = position.exec(raw);
    const value = at ? raw.slice(0, at.index) : raw;
    results.set(raw, { value, key: value.toLowerCase(), line: at ? Number(at[1]) : undefined,
      exactPath: !!at && graph.files.has(value), score: 0, hits: [] });
  }
  return { words: [...results.values()], required: direct?.length ?? path.length };
}

interface Matches {
  roots: CodeSymbol[];
  endpoints: number;
  ambiguous: boolean;
  truncated: boolean;
}

// Lexical fallback must respect the same source visibility as the result.
function ranked(graph: GraphView, terms: Mention[], allowSource: boolean): CodeSymbol[] {
  const best: { node: CodeSymbol; score: number }[] = [];
  for (const node of graph.nodes.values()) {
    const name = node.name.toLowerCase();
    const path = node.path.toLowerCase();
    let metadata: string | undefined, score = 0;
    for (const { key } of terms) {
      if (key.length < 2) continue;
      if (name.includes(key)) score += name.startsWith(key) ? 6 : 5;
      else if (path.includes(key)) score += node.kind === 'file' ? 4 : 2;
      else if (allowSource && (node.signature || node.doc)) {
        metadata ??= `${node.signature ?? ''} ${node.doc ?? ''}`.toLowerCase();
        if (metadata.includes(key)) score += 3;
      }
    }
    if (!score || (best.length > maxRoots && best[maxRoots].score >= score)) continue;
    const index = best.findIndex(other => other.score < score);
    best.splice(index < 0 ? best.length : index, 0, { node, score });
    if (best.length > maxRoots + 1) best.pop();
  }
  return best.map(entry => entry.node);
}

function* named(graph: GraphView, terms: Mention[]) {
  // Use the catalog's existing buckets. Read through the view so same-revision
  // compiler enrichment and workspace replacements remain visible.
  for (const term of terms) {
    for (const { id } of graph.byName.get(term.value)!) yield graph.nodes.get(id)!;
  }
}

function locate(graph: GraphView, input: CodeExplore, words: Mention[], allowSource: boolean, pair: boolean, precise: boolean): Matches {
  const roots: CodeSymbol[] = [];
  const pinned = graph.nodes.get(input.symbol ?? input.query);
  if ((pinned && !pair) || (input.symbol && !pinned)) {
    if (pinned) roots.push(pinned);
    return { roots, endpoints: roots.length, ambiguous: false, truncated: false };
  }
  if (!words.length) return { roots, endpoints: roots.length, ambiguous: false, truncated: false };
  const terms = words.slice(0, 16);
  let truncated = words.length > terms.length;
  // Plain exact names outrank suffix and case-folded matches. File positions,
  // qualified names and free text still need the wider search.
  const exact = terms.every(term => term.line === undefined && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(term.value) && graph.byName.has(term.value));
  for (const node of exact ? named(graph, terms) : graph.nodes.values()) {
    const name = node.name.toLowerCase(), path = node.path.toLowerCase();
    for (const term of terms) {
      let score = 0;
      if (term.line === undefined && node.id === term.value) score = 100;
      else if (term.exactPath ? node.path === term.value : path === term.key || path.endsWith('/' + term.key)) {
        if (term.line !== undefined && (term.line < node.line || term.line > node.end)) continue;
        if (node.kind === 'file') score = path === term.key ? 60 : 50;
        else if (term.line !== undefined) score = 65 + 1 / (node.end - node.line + 1);
      } else if (term.line === undefined && node.kind !== 'file') {
        if (name === term.key) score = node.name === term.value ? 40 : 35;
        else if (name.endsWith('.' + term.key) || term.key.endsWith('.' + name) || term.key.endsWith('::' + name)) score = 30;
      }
      // A case-folded or suffix-only guess isn't a verified identifier.
      if (!score || (precise && score < 40)) continue;
      if (input.query.includes(node.path)) score += 5;
      if (score < term.score) continue;
      if (score > term.score) {
        term.hits.length = 0;
        term.score = score;
      }
      if (term.hits.length <= maxRoots) term.hits.push(node);
    }
  }
  let groups = terms.filter(term => term.hits.length);
  if (pinned) {
    // A pin disambiguates a requested endpoint; it doesn't add a waypoint
    // or move the destination to the front of a directed query.
    const selected = groups.find(term => term.hits.includes(pinned));
    if (!selected) return { roots: [pinned], endpoints: 0, ambiguous: true, truncated };
    selected.hits = [pinned];
  }
  for (const group of groups) {
    if (group.line && group.hits[0].kind === 'file') {
      group.hits = group.hits.map(node => ({ ...node, line: group.line! }));
    }
  }
  // In "method in src/a.ts" the file qualifies the symbol; in "a.ts -> b.ts" it is an endpoint.
  if (!pair && groups.some(term => term.hits[0].kind !== 'file')) {
    const files = groups.filter(term => term.hits[0].kind === 'file');
    groups = groups.filter(term => term.hits[0].kind !== 'file');
    if (files.length) {
      const scope = new Set(files.flatMap(term => term.hits.map(node => node.path)));
      for (const group of groups) group.hits = group.hits.filter(node => scope.has(node.path));
      groups = groups.filter(term => term.hits.length);
      if (!groups.length) return { roots, endpoints: roots.length, ambiguous: false, truncated };
    }
  }
  // Reserve room for every endpoint before filling in same-name alternatives.
  function include(node: CodeSymbol) {
    if (!roots.some(other => other.id === node.id)) roots.push(node);
  }
  for (const term of groups) include(term.hits[0]);
  const endpoints = roots.length;
  // A missing identifier isn't a request for other names sharing its prefix.
  const descriptive = terms.length > 1 || /[\/\p{Script=Han}]/u.test(terms[0].key);
  if (!endpoints && descriptive && !pair && !precise && terms[0].line === undefined) roots.push(...ranked(graph, terms, allowSource));
  for (const group of groups) {
    for (let i = 1; i < group.hits.length; i++) include(group.hits[i]);
  }
  if (roots.length > maxRoots) {
    truncated = true;
    roots.length = maxRoots;
  }
  return { roots, endpoints: Math.min(endpoints, roots.length), ambiguous: roots.length > endpoints, truncated };
}

export function search(graph: GraphView, input: CodeExplore, allowSource: boolean) {
  const q = input.query.toLowerCase();
  const impact = /影响|波及|变更|重命名|\b(impact|affect\w*|breaks?|rename)\b/.test(q);
  const calls = /调用|被调|\b(call(s|ed|ing|ers?|ees?)?|invok\w*)\b/.test(q);
  const imports = /导入|\bimports?\b/.test(q);
  const refs = /引用|使用|依赖|上游|下游|\b(refs?|references?|us(es?|ed|ing)|depend\w*|upstream|downstream)\b/.test(q);
  const incoming = /上游|调用[方者]|谁.{0,12}(调用|引用|依赖|使用)|哪些.{0,8}(调用|引用|依赖)|被.{0,12}(调用|引用|依赖)|\b(callers?|upstream|incoming|references to|called by|used by|referenced by|(who|what|which)( \w+)? (calls|call|uses|references|imports|depends))\b/.test(q);
  const outgoing = /下游|被调[方者]|\b(callees?|downstream|outgoing|depends on|(who|what|which) does .+ (call|use|import))\b/.test(q)
    || (!incoming && /(调用|依赖|引用)(了|谁|哪些|什么)/.test(q));
  const forward = /->|=>|→|从.+到|到.+(链|路径)|\b(from|path|chain) .+ to\b|^(?!how )\S+ to \S+$/.test(q);
  const backward = /<-|←/.test(q);
  const { words, required } = mentions(graph, input.query);
  const pair = required > 1 || forward || backward || /\bbetween\b|之间/.test(q);
  const precise = /精确|准确|确认|重命名|所有引用|\b(precise|exact|verify|scip|rename|all references)\b/.test(q);
  const found = locate(graph, input, words, allowSource, pair, input.mode ? input.mode === 'precise' : precise);
  const chain = pair || found.endpoints > 1;
  const literal = !input.symbol && found.endpoints === 1 && (found.roots[0].name.toLowerCase() === q
    || found.roots[0].path.toLowerCase() === q || found.roots[0].id === input.query);
  const relationQuery = !literal && (chain || impact || calls || imports || refs || incoming || outgoing || /路径|链路|\b(flow|chain|path)\b/.test(q));
  const behavior = /如何|怎么|为什么|流程|逻辑|实现|\b(how|why|explain)\b/.test(q);
  const mode: NonNullable<CodeExplore['mode']> = input.mode ?? (!literal && precise ? 'precise' : relationQuery || (!literal && behavior) ? 'explore' : 'quick');
  const expand = mode === 'explore' || (mode === 'precise' && relationQuery);
  const traversal: Traversal = {
    direction: chain ? (forward ? 'outgoing' : backward ? 'incoming' : 'both')
      : impact || (incoming && !outgoing) ? 'incoming' : outgoing && !incoming ? 'outgoing' : 'both',
    relation: impact ? 'references' : calls ? 'calls' : imports ? 'imports' : 'references',
    depth: input.depth ?? (chain ? 4 : 2), precise: mode === 'precise',
  };
  if (chain && (found.endpoints < Math.max(2, required) || found.truncated)) found.ambiguous = true;
  return { ...found, mode, chain, expand, impact, traversal };
}
