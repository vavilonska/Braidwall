import { hash } from 'node:crypto';
import { posix } from 'node:path';
import type { ExtractionResult, Language, Node } from '@google-cloud/spannercg/dist/types.js';
import { detectLanguage, getParser, isGrammarLoaded, loadGrammarsForLanguages } from '@google-cloud/spannercg/dist/extraction/grammars.js';
import { extractFromSource, TreeSitterExtractor } from '@google-cloud/spannercg/dist/extraction/tree-sitter.js';
import { extractImportMappings, extractReExports } from '@google-cloud/spannercg/dist/resolution/import-resolver.js';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { IndexError, type Changes } from '../model.ts';
import type { Catalog, Delta, PythonTarget, Unit } from './catalog.ts';

const extraExtensions: Record<string, Language> = {
  '.pyi': 'python', '.c++': 'cpp', '.h++': 'cpp', '.hh': 'cpp',
  '.mtsx': 'tsx', '.ctsx': 'tsx', '.mjsx': 'jsx', '.cjsx': 'jsx',
};
const components: Partial<Record<Language, true>> = { vue: true, svelte: true, astro: true };
const custom: Partial<Record<Language, true>> = { ...components, cfml: true, cfscript: true, liquid: true, razor: true, xml: true };

// web-tree-sitter shares a WASM runtime between repositories. The SDK loads
// sequentially within a call; do so across concurrent calls as well.
let loading = Promise.resolve();
export async function prepare(languages: Set<Language>) {
  if (!languages.size) return;
  if ([...languages].some(l => components[l])) {
    languages.add('typescript');
    languages.add('javascript');
  }
  if (languages.has('cfml')) { languages.add('cfscript'); languages.add('cfquery'); }
  const missing = [...languages].filter(l => !isGrammarLoaded(l));
  if (!missing.length) return;
  const next = loading.then(() => loadGrammarsForLanguages(missing));
  loading = next.catch(() => {}); // don't poison the queue for unrelated languages
  await next;
  if (!missing.every(isGrammarLoaded)) throw new IndexError(503, 'Code parser unavailable');
}

function parse(path: string, text: string, language: Language): ExtractionResult {
  // Use the in-memory extractor, not CodeGraph.open/init: no project discovery,
  // repository config, workers, native add-on probing or remote storage.
  const result = custom[language] ? extractFromSource(path, text, language)
    : new TreeSitterExtractor(path, text, language).extract();
  if (result.errors.some(e => e.severity === 'error')) throw new IndexError(422, 'Code extraction failed');
  // Some component extractors emit a file per embedded script, or none at all.
  if (result.nodes[0]?.kind !== 'file' || components[language]) {
    const id = `file:${path}`;
    const file: Node = {
      id, kind: 'file', name: posix.basename(path), filePath: path, qualifiedName: path,
      language, startLine: 1, endLine: 1 + (text.match(/\n/g)?.length ?? 0),
      startColumn: 0, endColumn: 0, updatedAt: Date.now(),
    };
    result.nodes = [file, ...result.nodes.filter(n => n.kind !== 'file')];
    result.edges = result.edges.filter(e => e.target !== id);
    const contained = new Set(result.edges.filter(e => e.kind === 'contains').map(e => e.target));
    for (const n of result.nodes) {
      if (n !== file && !contained.has(n.id)) result.edges.push({ source: id, target: n.id, kind: 'contains' });
    }
  }
  return result;
}

function identity(n: Node) {
  const name = n.qualifiedName.startsWith(`${n.filePath}::`) ? n.qualifiedName.slice(n.filePath.length + 2) : n.qualifiedName;
  return `${n.language}\0${n.kind}\0${name}`;
}

// SDK ids include the declaration line. Substitute ids once, before either
// local or cross-file edges are bound. Overloads only follow a unique signature;
// a path change only follows a unique old AND new declaration in the repository.
function identify(base: Catalog | undefined, parsed: Map<string, ExtractionResult>, edits: Delta<Unit>) {
  const before = new Map<string, Node | null>();
  const after = new Map<string, Node | null>();
  const anchors = (n: Node) => {
    const key = identity(n);
    const local = `${key}\0${n.filePath}`;
    return [`${local}\0${n.signature ?? ''}`, local, key];
  };
  function remember(table: Map<string, Node | null>, n: Node) {
    for (const key of anchors(n)) table.set(key, table.has(key) ? null : n);
  }
  if (base?.byId.size) {
    const scanned = new Set<string>();
    for (const { nodes } of parsed.values()) {
      for (const n of nodes) {
        if (n.kind === 'file') continue;
        remember(after, n);
        if (scanned.has(n.name)) continue;
        scanned.add(n.name);
        for (const other of base.byName.get(n.name) ?? []) remember(before, other);
      }
    }
  }
  const taken = new Set<string>();
  return (n: Node) => {
    const key = n.kind === 'file' ? 'file' : identity(n);
    let id: string | undefined;
    if (n.kind === 'file') {
      id = base?.units.get(n.filePath)?.nodes[0].id;
    } else if (before.size) {
      for (const anchor of anchors(n)) {
        const old = before.get(anchor);
        if (old && after.get(anchor) === n && edits.has(old.filePath)) {
          id = old.id;
          break;
        }
      }
    }
    // An old path can be reused while the original declaration is still alive
    // elsewhere. Never steal its id, even when the new file looks identical.
    for (let occurrence = 0; !id || taken.has(id); occurrence++) {
      const candidate = `${n.kind}:${hash('sha256', `${n.filePath}\0${key}\0${occurrence}`).slice(0, 32)}`;
      const owner = base?.byId.get(candidate);
      id = !owner || owner.filePath === n.filePath && identity(owner) === key ? candidate : undefined;
    }
    taken.add(id);
    return id;
  };
}

function bindLocal(file: Unit, result: ExtractionResult, assign: (node: Node) => string) {
  // The SDK can give same-named methods on a single line the very same id.
  // Preserve both nodes and disambiguate sites by scope/span, never first hit.
  const raw = Map.groupBy(result.nodes, n => n.id);
  for (const n of result.nodes) n.id = assign(n);
  file.nodes = result.nodes;
  for (const e of result.edges) {
    const parents = raw.get(e.source);
    let targets = raw.get(e.target);
    if (parents?.length !== 1 || !targets) continue;
    const source = parents[0];
    if (targets.length > 1 && e.kind === 'contains') {
      targets = targets.filter(n => n.qualifiedName === `${source.qualifiedName}::${n.name}`);
    }
    if (targets.length !== 1) continue;
    file.local.push({
      source: source.id, target: targets[0].id, kind: e.kind,
      evidence: e.provenance === 'heuristic' ? 'name' : e.provenance === 'scip' ? 'scip' : 'ast',
      ...(e.line && { line: e.line }),
    });
  }
  for (const ref of result.unresolvedReferences) {
    let nodes = raw.get(ref.fromNodeId);
    if (!nodes) continue;
    if (nodes.length > 1) nodes = nodes.filter(n =>
      (n.startLine < ref.line || n.startLine === ref.line && n.startColumn <= ref.column) &&
      (n.endLine > ref.line || n.endLine === ref.line && n.endColumn > ref.column));
    if (nodes.length !== 1) continue;
    ref.fromNodeId = nodes[0].id;
    file.refs.push(ref);
  }
}

interface PythonScope {
  owner: Node;
  parent?: PythonScope;
  end: number;
  // A string is an annotated/constructed receiver type; null shadows outer names.
  names: Map<string, PythonTarget | string | null>;
}

function pythonIdentifier(expr: SyntaxNode | null) {
  let root = expr;
  while (root?.type === 'attribute') root = root.childForFieldName('object');
  if (expr && root?.type === 'identifier') return expr.text.replace(/\s+/g, '');
}

function pythonName(scope: PythonScope | undefined, name: string, typeOnly = false): PythonTarget | undefined {
  const local = scope;
  for (; scope; scope = scope.parent) {
    // A method's bare identifiers do not close over the class namespace.
    if (scope !== local && scope.owner.kind === 'class') continue;
    // An unaliased `import pkg.mod` binds the whole prefix of pkg.mod.run.
    for (let key = name; key; key = key.slice(0, Math.max(0, key.lastIndexOf('.')))) {
      const binding = scope.names.get(key);
      if (binding === undefined) continue;
      if (binding === null) return;
      const suffix = name.slice(key.length + 1).replaceAll('.', '::');
      if (typeof binding === 'string' && (typeOnly || !suffix)) return;
      const base = typeof binding === 'string' ? pythonName(scope, binding, true) : binding;
      if (!base || !suffix) return base;
      const member = base.member ? `${base.member}::${suffix}` : suffix;
      return { ...base, member, method: typeof binding === 'string' || member.includes('::') };
    }
  }
}

// The SDK drops self/complex receivers, doesn't walk Python initializers for
// calls and only captures self attributes as callbacks. Its tree is private
// and released on extract. Recover these sites once per changed Python file,
// reusing declaration ids and keeping syntactic calls for SCIP even if unbound.
export function extractPython(file: Unit, text: string): void {
  const tree = getParser('python')?.parse(text);
  if (!tree) throw new IndexError(422, 'Code extraction failed');
  try {
    file.imports = [];
    file.refs = file.refs.filter(r => r.referenceKind !== 'calls' && r.referenceKind !== 'function_ref' && r.referenceKind !== 'imports');
    const declarations = new Map<string, Node>();
    for (const n of file.nodes) declarations.set(`${n.startLine}:${n.startColumn}:${n.name}`, n);
    const declaration = (node: SyntaxNode, name: string) =>
      declarations.get(`${node.startPosition.row + 1}:${node.startPosition.column}:${name}`);
    let scope: PythonScope = { owner: file.nodes[0], names: new Map(), end: text.length };
    const sites: { scope: PythonScope; name: string; call: boolean; line: number; column: number }[] = [];
    const bind = (name: string, target: PythonTarget | string | null) =>
      scope.names.set(name, scope.names.has(name) ? null : target);
    const capture = (expr: SyntaxNode | null, call = false) => {
      while (expr?.type === 'parenthesized_expression') expr = expr.firstNamedChild;
      if (expr?.type !== 'identifier' && expr?.type !== 'attribute') return;
      const leaf = expr.childForFieldName('attribute') ?? expr;
      const name = pythonIdentifier(expr);
      const line = leaf.startPosition.row + 1, column = leaf.startPosition.column;
      if (name) sites.push({ scope, name, call, line, column });
      // A computed receiver is not a dotted name. Keep only the syntactic
      // call token for SCIP, never the source of the whole expression.
      else if (call) file.refs.push({ fromNodeId: scope.owner.id, referenceKind: 'calls', referenceName: leaf.text, line, column });
    };
    const nodes = tree.rootNode.descendantsOfType([
      'function_definition', 'class_definition', 'lambda', 'import_statement', 'import_from_statement',
      'assignment', 'for_statement', 'for_in_clause', 'as_pattern', 'named_expression',
      'call', 'argument_list', 'pair', 'keyword_argument', 'list', 'tuple', 'set', 'return_statement',
    ]);
    for (const node of nodes) {
      if (!node) continue;
      while (scope.parent && node.startIndex >= scope.end) scope = scope.parent;
      const kind = node.type;
      if (kind === 'function_definition' || kind === 'class_definition' || kind === 'lambda') {
        const name = node.childForFieldName('name')?.text;
        const owner = name && declaration(node, name);
        if (name && owner) bind(name, { member: owner.qualifiedName });
        const parent = scope;
        scope = { owner: owner || parent.owner, end: node.endIndex, parent, names: new Map() };
        const params = node.childForFieldName('parameters');
        for (const param of params?.namedChildren ?? []) {
          if (!param) continue;
          const id = param.type === 'identifier' ? param : param.childForFieldName('name') ?? param.firstNamedChild;
          if (id?.type !== 'identifier') continue;
          const self = owner && owner.kind === 'method' && !owner.isStatic && param.id === params?.firstNamedChild?.id &&
            (id.text === 'self' || id.text === 'cls');
          bind(id.text, self ? { member: parent.owner.qualifiedName, method: true } : param.childForFieldName('type')?.text ?? null);
        }
      } else if (kind === 'import_statement' || kind === 'import_from_statement') {
        const from = node.childForFieldName('module_name')?.text;
        const emit = (source: string, at: SyntaxNode, imported?: string) => {
          const owner = declaration(node, source) ?? scope.owner;
          file.refs.push({ fromNodeId: owner.id, referenceKind: 'imports', referenceName: imported ?? source,
            line: at.startPosition.row + 1, column: at.startPosition.column, python: { source, imported, member: '' } });
        };
        if (from) emit(from, node);
        for (const item of node.childrenForFieldName('name')) {
          if (!item) continue;
          const original = (item.childForFieldName('name') ?? item).text;
          const localName = item.childForFieldName('alias')?.text ?? original;
          const source = from ?? original;
          const imported = from ? original : undefined;
          bind(localName, { source, imported, member: '' });
          file.imports.push({ source, localName, exportedName: imported ?? '*', isDefault: false, isNamespace: !from });
          emit(source, item, imported);
        }
      } else if (kind === 'assignment') {
        const left = node.childForFieldName('left');
        const right = node.childForFieldName('right');
        if (left?.type === 'identifier') {
          const type = right?.type === 'call' ? pythonIdentifier(right.childForFieldName('function')) : node.childForFieldName('type')?.text;
          bind(left.text, type ?? null);
          const owner = declaration(node, left.text);
          if (owner) scope = { owner, end: node.endIndex, parent: scope, names: new Map() };
        }
        capture(right);
      } else if (kind === 'call') capture(node.childForFieldName('function'), true);
      else if (kind === 'pair' || kind === 'keyword_argument') capture(node.childForFieldName('value'));
      else if (kind === 'for_statement' || kind === 'for_in_clause' || kind === 'as_pattern' || kind === 'named_expression') {
        const target = node.childForFieldName('left') ?? node.childForFieldName('alias') ?? node.childForFieldName('name');
        if (target) bind(target.text, null);
      } else {
        for (const child of node.namedChildren) capture(child);
      }
    }
    // Resolve after collecting declarations: a function can call a later def,
    // and a parameter or local assignment can hide a module-level import.
    for (const { scope, name, call, line, column } of sites) {
      const python = pythonName(scope, name);
      if (python || call) file.refs.push({ fromNodeId: scope.owner.id, referenceName: name,
        referenceKind: call ? 'calls' : 'function_ref', line, column, python });
    }
  } finally {
    tree.delete();
  }
}

export async function extract(base: Catalog | undefined, changes: Changes) {
  const edits: Delta<Unit> = new Map();
  const texts = new Map<string, string>();
  const languages = new Set<Language>();
  for (const [path, text] of changes) {
    if (text === null) {
      if (base?.files.has(path)) edits.set(path, null);
      continue;
    }
    const digest = hash('sha256', text);
    if (base?.files.get(path) === digest) continue;
    const language = detectLanguage(path, text, extraExtensions);
    texts.set(path, text);
    languages.add(language);
    edits.set(path, { language, hash: digest, nodes: [], local: [], refs: [], imports: [], reexports: [] });
  }
  await prepare(languages);
  const parsed = new Map<string, ExtractionResult>();
  for (const [path, text] of texts) {
    const unit = edits.get(path)!;
    const result = parse(path, text, unit.language);
    parsed.set(path, result);
    if (unit.language !== 'python') unit.imports = extractImportMappings(path, text, unit.language);
    unit.reexports = extractReExports(text, unit.language);
  }
  const assign = identify(base, parsed, edits);
  for (const [path, result] of parsed) {
    const file = edits.get(path)!;
    bindLocal(file, result, assign);
    if (file.language === 'python') extractPython(file, texts.get(path)!);
  }
  return { edits, texts };
}
