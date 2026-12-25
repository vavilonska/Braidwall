import { hash } from 'node:crypto';
import { posix } from 'node:path';
import type { ExtractionResult, Language, Node } from '@google-cloud/spannercg/dist/types.js';
import { detectLanguage, getParser, isGrammarLoaded, loadGrammarsForLanguages } from '@google-cloud/spannercg/dist/extraction/grammars.js';
import { extractFromSource, TreeSitterExtractor } from '@google-cloud/spannercg/dist/extraction/tree-sitter.js';
import { extractImportMappings, extractReExports } from '@google-cloud/spannercg/dist/resolution/import-resolver.js';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { IndexError, type Changes } from '../model.ts';
import type { Catalog, Delta, JsExport, JsTarget, PythonTarget, Unit } from './catalog.ts';

export function isJsLanguage(language: Language): boolean {
  return language === 'typescript' || language === 'tsx' || language === 'javascript' || language === 'jsx';
}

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

interface JsBinding {
  target?: JsTarget;
  type?: string;
  typeOnly?: boolean;
  annotated?: boolean;
}

interface JsFieldBinding {
  type?: string;
  annotated?: boolean;
}

interface JsScope {
  owner: Node;
  parent?: JsScope;
  isFunction?: boolean;
  classOwner?: Node;
  fields?: Map<string, JsFieldBinding | null>;
  thisBinding: JsBinding | null;
  names: Map<string, JsBinding | null>;
}

interface JsSite {
  scope: JsScope;
  parts?: string[];
  castType?: string;
  castMember?: string;
  kind: 'calls' | 'instantiates' | 'function_ref';
  referenceName: string;
  line: number;
  column: number;
}

const JS_SKIP_TYPES = new Set([
  'type_annotation', 'type_arguments', 'type_parameters', 'implements_clause',
  'ambient_declaration', 'import_type', 'property_signature', 'method_signature',
  'call_signature', 'construct_signature', 'index_signature',
  'string', 'template_chars', 'regex', 'comment', 'number', 'true', 'false', 'null', 'undefined',
]);

function hasAnonToken(node: SyntaxNode, token: string): boolean {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child && !child.isNamed && child.text === token) return true;
  }
  return false;
}

function unquoteJsString(node: SyntaxNode | null): string | undefined {
  if (!node) return undefined;
  if (node.type === 'string') {
    const frag = node.namedChildren.find(c => c?.type === 'string_fragment');
    if (frag) return frag.text;
    const raw = node.text;
    return raw.length >= 2 ? raw.slice(1, -1) : undefined;
  }
  return node.text;
}

function unwrapJsExpr(node: SyntaxNode | null): SyntaxNode | null {
  while (node && (node.type === 'parenthesized_expression' || node.type === 'non_null_expression')) {
    node = node.firstNamedChild;
  }
  return node;
}

function extractJsTypeName(node: SyntaxNode | null): string | undefined {
  let cur: SyntaxNode | null = node;
  while (cur) {
    if (cur.type === 'type_annotation' || cur.type === 'parenthesized_type') {
      cur = cur.firstNamedChild;
      continue;
    }
    if (cur.type === 'type_identifier' || cur.type === 'identifier') return cur.text;
    if (cur.type === 'nested_type_identifier') {
      const parts: string[] = [];
      let nested: SyntaxNode | null = cur;
      while (nested?.type === 'nested_type_identifier') {
        const name = nested.childForFieldName('name');
        if (!name || (name.type !== 'type_identifier' && name.type !== 'identifier')) return undefined;
        parts.push(name.text);
        nested = nested.childForFieldName('module');
      }
      if (!nested || (nested.type !== 'type_identifier' && nested.type !== 'identifier')) return undefined;
      parts.push(nested.text);
      return parts.reverse().join('.');
    }
    if (cur.type === 'union_type') {
      const branches: SyntaxNode[] = [];
      const stack: SyntaxNode[] = [cur];
      while (stack.length) {
        const n = stack.pop()!;
        if (n.type === 'union_type') {
          const children = n.namedChildren;
          for (let i = children.length - 1; i >= 0; i--) if (children[i]) stack.push(children[i]!);
          continue;
        }
        if (n.type === 'null' || n.type === 'undefined') continue;
        if ((n.type === 'predefined_type' || n.type === 'literal_type') &&
            (n.text === 'undefined' || n.text === 'null' || n.text === 'void')) continue;
        branches.push(n);
        if (branches.length > 1) return undefined;
      }
      if (branches.length !== 1) return undefined;
      cur = branches[0];
      continue;
    }
    return undefined;
  }
  return undefined;
}

function extractJsChain(expr: SyntaxNode | null): { parts: string[]; leaf: SyntaxNode } | undefined {
  const unwrapped = unwrapJsExpr(expr);
  if (!unwrapped) return undefined;
  if (unwrapped.type === 'identifier' || unwrapped.type === 'shorthand_property_identifier') {
    return { parts: [unwrapped.text], leaf: unwrapped };
  }
  if (unwrapped.type !== 'member_expression') return undefined;
  const leaf = unwrapped.childForFieldName('property');
  if (!leaf || (leaf.type !== 'property_identifier' && leaf.type !== 'private_property_identifier')) return undefined;
  const parts: string[] = [leaf.text];
  let cur: SyntaxNode | null = unwrapJsExpr(unwrapped.childForFieldName('object'));
  while (cur?.type === 'member_expression') {
    const prop = cur.childForFieldName('property');
    if (!prop || (prop.type !== 'property_identifier' && prop.type !== 'private_property_identifier')) return undefined;
    parts.push(prop.text);
    cur = unwrapJsExpr(cur.childForFieldName('object'));
  }
  if (!cur || (cur.type !== 'identifier' && cur.type !== 'this')) return undefined;
  parts.push(cur.type === 'this' ? 'this' : cur.text);
  return { parts: parts.reverse(), leaf };
}

function extractJsNewType(expr: SyntaxNode | null): string | undefined {
  const unwrapped = unwrapJsExpr(expr);
  if (unwrapped?.type !== 'new_expression') return undefined;
  const chain = extractJsChain(unwrapped.childForFieldName('constructor'));
  if (!chain || chain.parts[0] === 'this') return undefined;
  return chain.parts.join('.');
}

function attachJsMember(base: JsTarget, prop: string, method: boolean): JsTarget {
  if (base.source && base.imported === '*') {
    return { source: base.source, imported: prop, member: '' };
  }
  const member = base.member ? `${base.member}::${prop}` : prop;
  return { ...base, member, method };
}

function jsName(scope: JsScope | undefined, parts: string[], typeOnly = false): JsTarget | undefined {
  if (!scope || !parts.length) return undefined;
  const head = parts[0];
  if (head === 'this') {
    const tb = scope.thisBinding;
    if (!tb?.target || parts.length < 2 || parts.length > 3) return undefined;
    if (parts.length === 2) {
      return { ...tb.target, member: `${tb.target.member}::${parts[1]}`, method: true };
    }
    let cls: JsScope | undefined = scope;
    while (cls && !cls.classOwner) cls = cls.parent;
    const fieldType = cls?.fields?.get(parts[1])?.type;
    if (!fieldType) return undefined;
    const base = jsName(cls, fieldType.split('.'), true);
    return base ? { ...attachJsMember(base, parts[2], true), fromType: true } : undefined;
  }
  let owner: JsScope | undefined = scope;
  while (owner && !owner.names.has(head)) owner = owner.parent;
  if (!owner) return undefined;
  const binding = owner.names.get(head);
  if (!binding) return undefined;
  if (binding.typeOnly && !typeOnly) return undefined;

  if (parts.length === 1) return binding.target;

  if (binding.target?.source && binding.target.imported === '*') {
    if (parts.length === 2) return { source: binding.target.source, imported: parts[1], member: '' };
    if (parts.length === 3) return { source: binding.target.source, imported: parts[1], member: parts[2], method: true };
    return undefined;
  }

  if (binding.type && !typeOnly && parts.length === 2) {
    const typeScope = binding.type === head ? owner.parent : owner;
    const base = jsName(typeScope, binding.type.split('.'), true);
    return base ? { ...attachJsMember(base, parts[1], true), fromType: true } : undefined;
  }

  if (binding.target) {
    if (parts.length === 2) {
      if (binding.target.source) return { ...binding.target, member: parts[1] };
      return { member: `${binding.target.member}::${parts[1]}`, method: true };
    }
    if (parts.length === 3 && binding.target.source) {
      return { ...binding.target, member: `${parts[1]}::${parts[2]}`, method: true };
    }
  }
  return undefined;
}

// Recover lexical scopes, explicit ESM imports/re-exports, confirmed receiver
// types, and function-object value sites for TS/TSX/JS/JSX once per changed file,
// preserving existing declaration IDs and bare syntactic call sites for SCIP.
export function extractJs(file: Unit, text: string): void {
  const tree = getParser(file.language)?.parse(text);
  if (!tree) throw new IndexError(422, 'Code extraction failed');
  try {
    file.imports = [];
    file.reexports = [];
    const exports: JsExport[] = [];
    file.exports = exports;
    file.refs = file.refs.filter(r =>
      r.referenceKind !== 'calls' && r.referenceKind !== 'instantiates' &&
      r.referenceKind !== 'function_ref' && r.referenceKind !== 'imports');

    const fileNode = file.nodes[0];
    const declMap = new Map<string, Node>();
    const importMap = new Map<string, Node>();
    for (const n of file.nodes) {
      const key = `${n.startLine}:${n.startColumn}:${n.name}`;
      if (n.kind === 'import') importMap.set(key, n);
      else if (n.kind !== 'file' && !declMap.has(key)) declMap.set(key, n);
    }
    const declaration = (node: SyntaxNode, name: string) =>
      declMap.get(`${node.startPosition.row + 1}:${node.startPosition.column}:${name}`);
    const importDecl = (node: SyntaxNode, source: string) =>
      importMap.get(`${node.startPosition.row + 1}:${node.startPosition.column}:${source}`);

    const rootScope: JsScope = { owner: fileNode, isFunction: true, thisBinding: null, names: new Map() };
    const sites: JsSite[] = [];
    const shadowedTypesByOwner = new Map<string, Set<string>>();
    const pendingExports: { exportedName: string; localName: string; typeOnly?: boolean }[] = [];
    const pendingDowngrades: { scope: JsScope; name: string; rightType?: string }[] = [];
    const pendingFieldDowngrades: { scope: JsScope; prop: string; rightType?: string }[] = [];
    const seenExports = new Set<string>();
    const addExport = (exp: JsExport) => {
      const key = `${exp.exportedName}\0${exp.localName}\0${exp.source ?? ''}\0${exp.namespace ? 1 : 0}\0${exp.typeOnly ? 1 : 0}`;
      if (!seenExports.has(key)) {
        seenExports.add(key);
        exports.push(exp);
      }
    };

    const work: { node: SyntaxNode; scope: JsScope }[] = [];
    const pushNode = (node: SyntaxNode | null, scope: JsScope) => {
      if (node) work.push({ node, scope });
    };
    const pushChildren = (nodes: (SyntaxNode | null)[], scope: JsScope) => {
      for (let i = nodes.length - 1; i >= 0; i--) {
        const c = nodes[i];
        if (c) work.push({ node: c, scope });
      }
    };

    const bind = (scope: JsScope, name: string, binding: JsBinding | null) => {
      if (!name) return;
      scope.names.set(name, scope.names.has(name) ? null : binding);
    };

    const bindTypeParams = (node: SyntaxNode, scope: JsScope) => {
      const tp = node.childForFieldName('type_parameters') ??
        node.namedChildren.find(c => c?.type === 'type_parameters');
      if (!tp) return;
      let shadowed = shadowedTypesByOwner.get(scope.owner.id);
      for (const param of tp.namedChildren) {
        if (!param || param.type !== 'type_parameter') continue;
        const nameNode = param.childForFieldName('name') ??
          param.namedChildren.find(c => c?.type === 'type_identifier' || c?.type === 'identifier');
        if (nameNode) {
          scope.names.set(nameNode.text, null);
          if (!shadowed) shadowedTypesByOwner.set(scope.owner.id, shadowed = new Set());
          shadowed.add(nameNode.text);
        }
      }
    };

    const varScope = (scope: JsScope): JsScope => {
      let cur = scope;
      while (cur.parent && !cur.isFunction) cur = cur.parent;
      return cur;
    };

    const queueDowngrade = (scope: JsScope, name: string, right: SyntaxNode | null) => {
      pendingDowngrades.push({ scope, name, rightType: extractJsNewType(right) });
    };

    const queueFieldDowngrade = (scope: JsScope, prop: string, right: SyntaxNode | null) => {
      if (!scope.thisBinding?.target) return;
      pendingFieldDowngrades.push({ scope, prop, rightType: extractJsNewType(right) });
    };

    const applyDowngrade = (scope: JsScope, name: string, rightType?: string) => {
      let cur: JsScope | undefined = scope;
      while (cur && !cur.names.has(name)) cur = cur.parent;
      if (!cur) return;
      const existing = cur.names.get(name);
      if (!existing || existing.annotated) return;
      if (existing.type && rightType && existing.type === rightType) return;
      cur.names.set(name, null);
    };

    const applyFieldDowngrade = (scope: JsScope, prop: string, rightType?: string) => {
      if (!scope.thisBinding?.target) return;
      let cls: JsScope | undefined = scope;
      while (cls && !cls.classOwner) cls = cls.parent;
      const existing = cls?.fields?.get(prop);
      if (!existing || existing.annotated) return;
      if (existing.type && rightType && existing.type === rightType) return;
      cls!.fields!.set(prop, null);
    };

    const downgradePattern = (pattern: SyntaxNode | null, scope: JsScope): void => {
      if (!pattern) return;
      const q: SyntaxNode[] = [pattern];
      while (q.length) {
        const p = q.pop()!;
        switch (p.type) {
          case 'identifier':
          case 'shorthand_property_identifier_pattern':
            queueDowngrade(scope, p.text, null);
            break;
          case 'rest_pattern':
          case 'object_pattern':
          case 'array_pattern':
            for (const child of p.namedChildren) if (child) q.push(child);
            break;
          case 'assignment_pattern':
          case 'object_assignment_pattern': {
            const left = p.childForFieldName('left');
            if (left) q.push(left);
            break;
          }
          case 'pair_pattern': {
            const val = p.childForFieldName('value');
            if (val) q.push(val);
            break;
          }
        }
      }
    };

    const collectPatternNames = (pattern: SyntaxNode | null): string[] => {
      const names: string[] = [];
      if (!pattern) return names;
      const q: SyntaxNode[] = [pattern];
      while (q.length) {
        const p = q.pop()!;
        switch (p.type) {
          case 'identifier':
          case 'shorthand_property_identifier_pattern':
            names.push(p.text);
            break;
          case 'rest_pattern':
          case 'object_pattern':
          case 'array_pattern':
            for (const child of p.namedChildren) if (child) q.push(child);
            break;
          case 'assignment_pattern':
          case 'object_assignment_pattern': {
            const left = p.childForFieldName('left');
            if (left) q.push(left);
            break;
          }
          case 'pair_pattern': {
            const val = p.childForFieldName('value');
            if (val) q.push(val);
            break;
          }
        }
      }
      return names;
    };

    const recordValue = (expr: SyntaxNode | null, scope: JsScope): void => {
      if (!expr) return;
      const q: SyntaxNode[] = [expr];
      while (q.length) {
        let cur: SyntaxNode | null = q.pop()!;
        while (cur) {
          if (cur.type === 'parenthesized_expression' || cur.type === 'non_null_expression' ||
              cur.type === 'as_expression' || cur.type === 'satisfies_expression') {
            cur = cur.firstNamedChild;
            continue;
          }
          if (cur.type === 'type_assertion') {
            cur = cur.namedChild(1);
            continue;
          }
          break;
        }
        if (!cur) continue;
        if (cur.type === 'ternary_expression') {
          const alt = cur.childForFieldName('alternative');
          const cons = cur.childForFieldName('consequence');
          if (alt) q.push(alt);
          if (cons) q.push(cons);
          continue;
        }
        if (cur.type === 'binary_expression') {
          const op = cur.childForFieldName('operator')?.text;
          if (op === '||' || op === '??' || op === '&&') {
            const right = cur.childForFieldName('right');
            const left = cur.childForFieldName('left');
            if (right) q.push(right);
            if (left) q.push(left);
          }
          continue;
        }
        const chain = extractJsChain(cur);
        if (!chain) continue;
        sites.push({
          scope,
          parts: chain.parts,
          kind: 'function_ref',
          referenceName: chain.parts.join('.'),
          line: chain.leaf.startPosition.row + 1,
          column: chain.leaf.startPosition.column,
        });
      }
    };

    const bindPattern = (pattern: SyntaxNode | null, scope: JsScope): void => {
      if (!pattern) return;
      const q: SyntaxNode[] = [pattern];
      while (q.length) {
        const p = q.pop()!;
        switch (p.type) {
          case 'identifier':
          case 'shorthand_property_identifier_pattern':
            bind(scope, p.text, null);
            break;
          case 'rest_pattern':
          case 'object_pattern':
          case 'array_pattern': {
            const children = p.namedChildren;
            for (let i = children.length - 1; i >= 0; i--) if (children[i]) q.push(children[i]!);
            break;
          }
          case 'assignment_pattern':
          case 'object_assignment_pattern': {
            const left = p.childForFieldName('left');
            const right = p.childForFieldName('right');
            if (left) q.push(left);
            if (right) {
              recordValue(right, scope);
              pushNode(right, scope);
            }
            break;
          }
          case 'pair_pattern': {
            const key = p.childForFieldName('key');
            if (key?.type === 'computed_property_name') pushNode(key, scope);
            const val = p.childForFieldName('value');
            if (val) q.push(val);
            break;
          }
        }
      }
    };

    const bindParams = (params: SyntaxNode | null, fnScope: JsScope) => {
      if (!params) return;
      if (params.type === 'identifier') {
        bind(fnScope, params.text, null);
        return;
      }
      for (const param of params.namedChildren) {
        if (!param) continue;
        if (param.type === 'required_parameter' || param.type === 'optional_parameter') {
          const pattern = param.childForFieldName('pattern');
          const typeNode = param.childForFieldName('type');
          const valueNode = param.childForFieldName('value');
          if (pattern?.type === 'identifier') {
            if (typeNode) {
              const t = extractJsTypeName(typeNode);
              bind(fnScope, pattern.text, t ? { type: t, annotated: true } : null);
            } else {
              const t = extractJsNewType(valueNode);
              bind(fnScope, pattern.text, t ? { type: t } : null);
            }
          } else {
            bindPattern(pattern, fnScope);
          }
          if (valueNode) {
            recordValue(valueNode, fnScope);
            pushNode(valueNode, fnScope);
          }
        } else {
          bindPattern(param, fnScope);
        }
      }
    };

    const scheduleFunction = (node: SyntaxNode, scope: JsScope, explicitOwner?: Node, keepThis = false) => {
      const isArrow = node.type === 'arrow_function';
      const fnName = node.childForFieldName('name')?.text;
      const owner = explicitOwner ?? (fnName ? declaration(node, fnName) : undefined);
      const fnScope: JsScope = {
        owner: owner ?? scope.owner,
        parent: scope,
        isFunction: true,
        thisBinding: (isArrow || keepThis) ? scope.thisBinding : null,
        names: new Map(),
      };
      bindTypeParams(node, fnScope);
      if (fnName && (node.type === 'function_expression' || node.type === 'generator_function')) {
        bind(fnScope, fnName, owner ? { target: { member: owner.qualifiedName } } : null);
      }
      const body = node.childForFieldName('body');
      if (body) {
        if (body.type !== 'statement_block') recordValue(body, fnScope);
        pushNode(body, fnScope);
      }
      bindParams(node.childForFieldName('parameters') ?? node.childForFieldName('parameter'), fnScope);
    };

    const scheduleClass = (node: SyntaxNode, scope: JsScope) => {
      const nameNode = node.childForFieldName('name');
      const clsName = nameNode?.text;
      const owner = clsName ? declaration(node, clsName) : undefined;
      if (clsName && node.type !== 'class') {
        bind(scope, clsName, owner ? { target: { member: owner.qualifiedName } } : null);
      }
      const fields = new Map<string, JsFieldBinding | null>();
      const classScope: JsScope = {
        owner: owner ?? scope.owner,
        parent: scope,
        classOwner: owner,
        fields,
        thisBinding: owner ? { target: { member: owner.qualifiedName, method: true } } : null,
        names: new Map(),
      };
      bindTypeParams(node, classScope);
      if (clsName && node.type === 'class') {
        bind(classScope, clsName, owner ? { target: { member: owner.qualifiedName } } : null);
      }
      const body = node.childForFieldName('body');
      const recordField = (name: string, typeNode: SyntaxNode | null, valueNode: SyntaxNode | null) => {
        if (fields.has(name)) { fields.set(name, null); return; }
        if (typeNode) {
          const t = extractJsTypeName(typeNode);
          fields.set(name, t ? { type: t, annotated: true } : null);
        } else {
          const t = extractJsNewType(valueNode);
          fields.set(name, t ? { type: t } : null);
        }
      };
      if (body) {
        for (const member of body.namedChildren) {
          if (!member) continue;
          if (member.type === 'public_field_definition' || member.type === 'field_definition') {
            const prop = member.childForFieldName('name') ?? member.childForFieldName('property');
            if (!prop || (prop.type !== 'property_identifier' && prop.type !== 'private_property_identifier')) continue;
            recordField(prop.text, member.childForFieldName('type'), member.childForFieldName('value'));
          } else if (member.type === 'method_definition' && member.childForFieldName('name')?.text === 'constructor') {
            const params = member.childForFieldName('parameters');
            for (const param of params?.namedChildren ?? []) {
              if (!param || (param.type !== 'required_parameter' && param.type !== 'optional_parameter')) continue;
              const isProp = param.namedChildren.some(c => c?.type === 'accessibility_modifier') || hasAnonToken(param, 'readonly');
              if (!isProp) continue;
              const pattern = param.childForFieldName('pattern');
              if (pattern?.type !== 'identifier') continue;
              recordField(pattern.text, param.childForFieldName('type'), param.childForFieldName('value'));
            }
          }
        }
        const members = body.namedChildren;
        for (let i = members.length - 1; i >= 0; i--) {
          const member = members[i];
          if (!member) continue;
          if (member.type === 'method_definition') {
            const mName = member.childForFieldName('name')?.text;
            const mOwner = mName ? declaration(member, mName) : undefined;
            scheduleFunction(member, classScope, mOwner, true);
          } else if (member.type === 'public_field_definition' || member.type === 'field_definition') {
            const prop = member.childForFieldName('name') ?? member.childForFieldName('property');
            const fOwner = prop ? declaration(member, prop.text) : undefined;
            const valueNode = member.childForFieldName('value');
            if (!valueNode) continue;
            if (valueNode.type === 'arrow_function' || valueNode.type === 'function_expression' || valueNode.type === 'generator_function') {
              scheduleFunction(valueNode, classScope, fOwner);
            } else {
              const initScope: JsScope = {
                owner: fOwner ?? classScope.owner,
                parent: classScope,
                thisBinding: classScope.thisBinding,
                names: new Map(),
              };
              recordValue(valueNode, initScope);
              pushNode(valueNode, initScope);
            }
          } else {
            pushNode(member, classScope);
          }
        }
      }
      for (const child of node.namedChildren) {
        if (child?.type === 'class_heritage') {
          for (const h of child.namedChildren) {
            if (h?.type === 'extends_clause') pushNode(h, scope);
          }
        }
      }
    };

    const visitImport = (node: SyntaxNode, scope: JsScope) => {
      const source = unquoteJsString(node.childForFieldName('source'));
      if (!source) return;
      const stmtTypeOnly = hasAnonToken(node, 'type');
      const owner = importDecl(node, source) ?? fileNode;
      file.refs.push({
        fromNodeId: owner.id, referenceKind: 'imports', referenceName: source,
        line: node.startPosition.row + 1, column: node.startPosition.column,
        js: { source, member: '' },
      });
      const clause = node.namedChildren.find(c => c?.type === 'import_clause');
      if (!clause) return;
      for (const child of clause.namedChildren) {
        if (!child) continue;
        if (child.type === 'identifier') {
          const localName = child.text;
          bind(scope, localName, { target: { source, imported: 'default', member: '' }, typeOnly: stmtTypeOnly });
          file.imports.push({ source, localName, exportedName: 'default', isDefault: true, isNamespace: false });
          file.refs.push({
            fromNodeId: owner.id, referenceKind: 'imports', referenceName: localName,
            line: child.startPosition.row + 1, column: child.startPosition.column,
            js: { source, imported: 'default', member: '', ...(stmtTypeOnly && { fromType: true }) },
          });
        } else if (child.type === 'namespace_import') {
          const id = child.namedChildren.find(c => c?.type === 'identifier');
          if (!id) continue;
          const localName = id.text;
          bind(scope, localName, { target: { source, imported: '*', member: '' }, typeOnly: stmtTypeOnly });
          file.imports.push({ source, localName, exportedName: '*', isDefault: false, isNamespace: true });
        } else if (child.type === 'named_imports') {
          for (const spec of child.namedChildren) {
            if (spec?.type !== 'import_specifier') continue;
            const origNode = spec.childForFieldName('name');
            const aliasNode = spec.childForFieldName('alias');
            const origName = unquoteJsString(origNode);
            if (!origNode || !origName) continue;
            const localName = aliasNode?.text ?? origName;
            const specTypeOnly = stmtTypeOnly || hasAnonToken(spec, 'type');
            bind(scope, localName, { target: { source, imported: origName, member: '' }, typeOnly: specTypeOnly });
            file.imports.push({ source, localName, exportedName: origName, isDefault: origName === 'default', isNamespace: false });
            const at = aliasNode ?? origNode;
            file.refs.push({
              fromNodeId: owner.id, referenceKind: 'imports', referenceName: localName,
              line: at.startPosition.row + 1, column: at.startPosition.column,
              js: { source, imported: origName, member: '', ...(specTypeOnly && { fromType: true }) },
            });
          }
        }
      }
    };

    const visitExport = (node: SyntaxNode, scope: JsScope) => {
      const isDefault = hasAnonToken(node, 'default');
      const isTypeExport = hasAnonToken(node, 'type');
      const source = unquoteJsString(node.childForFieldName('source'));
      if (source) {
        file.refs.push({
          fromNodeId: fileNode.id, referenceKind: 'imports', referenceName: source,
          line: node.startPosition.row + 1, column: node.startPosition.column,
          js: { source, member: '' },
        });
        const clause = node.namedChildren.find(c => c?.type === 'export_clause');
        const nsExport = node.namedChildren.find(c => c?.type === 'namespace_export');
        if (clause) {
          for (const spec of clause.namedChildren) {
            if (spec?.type !== 'export_specifier') continue;
            const origNode = spec.childForFieldName('name');
            const aliasNode = spec.childForFieldName('alias');
            const origName = unquoteJsString(origNode);
            if (!origNode || !origName) continue;
            const expName = unquoteJsString(aliasNode) ?? origName;
            const specTypeOnly = isTypeExport || hasAnonToken(spec, 'type');
            addExport({
              exportedName: expName,
              localName: origName,
              source,
              ...(specTypeOnly && { typeOnly: true }),
            });
            if (!specTypeOnly) {
              file.reexports.push({ kind: 'named', exportedName: expName, originalName: origName, source });
            }
            file.refs.push({
              fromNodeId: fileNode.id, referenceKind: 'imports', referenceName: origName,
              line: origNode.startPosition.row + 1, column: origNode.startPosition.column,
              js: { source, imported: origName, member: '', ...(specTypeOnly && { fromType: true }) },
            });
          }
        } else if (nsExport) {
          const id = nsExport.namedChildren.find(c => c?.type === 'identifier');
          if (id) {
            addExport({
              exportedName: id.text, localName: '*', source, namespace: true,
              ...(isTypeExport && { typeOnly: true }),
            });
          }
        } else if (!isTypeExport) {
          file.reexports.push({ kind: 'wildcard', source });
        }
        return;
      }

      const decl = node.childForFieldName('declaration');
      if (decl) {
        pushNode(decl, scope);
        if (isDefault) {
          const name = decl.childForFieldName('name')?.text;
          if (name) addExport({ exportedName: 'default', localName: name, ...(isTypeExport && { typeOnly: true }) });
        } else if (decl.type === 'lexical_declaration' || decl.type === 'variable_declaration') {
          for (const item of decl.namedChildren) {
            if (item?.type !== 'variable_declarator') continue;
            for (const name of collectPatternNames(item.childForFieldName('name'))) {
              addExport({ exportedName: name, localName: name, ...(isTypeExport && { typeOnly: true }) });
            }
          }
        } else if (decl.type === 'interface_declaration' || decl.type === 'type_alias_declaration') {
          const name = decl.childForFieldName('name')?.text;
          if (name) addExport({ exportedName: name, localName: name, typeOnly: true });
        } else {
          const name = decl.childForFieldName('name')?.text;
          if (name) addExport({ exportedName: name, localName: name, ...(isTypeExport && { typeOnly: true }) });
        }
        return;
      }

      const value = node.childForFieldName('value');
      if (value) {
        if (!isTypeExport) {
          recordValue(value, scope);
          if (isDefault) {
            const unwrapped = unwrapJsExpr(value);
            if (unwrapped?.type === 'identifier') {
              pendingExports.push({ exportedName: 'default', localName: unwrapped.text });
            } else if ((unwrapped?.type === 'function_declaration' || unwrapped?.type === 'class_declaration' ||
                unwrapped?.type === 'function_expression' || unwrapped?.type === 'class') &&
                unwrapped.childForFieldName('name')) {
              addExport({ exportedName: 'default', localName: unwrapped.childForFieldName('name')!.text });
            }
          }
        }
        pushNode(value, scope);
        return;
      }

      const clause = node.namedChildren.find(c => c?.type === 'export_clause');
      if (clause) {
        for (const spec of clause.namedChildren) {
          if (spec?.type !== 'export_specifier') continue;
          const origNode = spec.childForFieldName('name');
          const aliasNode = spec.childForFieldName('alias');
          const origName = origNode?.text;
          if (!origNode || !origName) continue;
          const expName = unquoteJsString(aliasNode) ?? origName;
          const specTypeOnly = isTypeExport || hasAnonToken(spec, 'type');
          pendingExports.push({ exportedName: expName, localName: origName, typeOnly: specTypeOnly });
          if (!specTypeOnly) recordValue(origNode, scope);
        }
      }
    };

    const scheduleCall = (node: SyntaxNode, scope: JsScope) => {
      const args = node.childForFieldName('arguments');
      if (args) {
        if (args.type === 'arguments') {
          const list = args.namedChildren;
          for (let i = list.length - 1; i >= 0; i--) {
            const arg = list[i];
            if (!arg) continue;
            if (arg.type !== 'spread_element') recordValue(arg, scope);
            pushNode(arg, scope);
          }
        } else {
          pushNode(args, scope);
        }
      }

      const callee = node.childForFieldName('function');
      const unwrapped = unwrapJsExpr(callee);
      const chain = extractJsChain(unwrapped);
      if (chain) {
        sites.push({
          scope,
          parts: chain.parts,
          kind: 'calls',
          referenceName: chain.parts.join('.'),
          line: chain.leaf.startPosition.row + 1,
          column: chain.leaf.startPosition.column,
        });
      } else if (unwrapped?.type === 'member_expression') {
        const obj = unwrapJsExpr(unwrapped.childForFieldName('object'));
        const prop = unwrapped.childForFieldName('property');
        if (obj) pushNode(obj, scope);
        if (prop && (prop.type === 'property_identifier' || prop.type === 'private_property_identifier')) {
          const castType = obj?.type === 'as_expression'
            ? extractJsTypeName(obj.childForFieldName('type') ?? obj.namedChild(1))
            : extractJsNewType(obj);
          if (castType) {
            sites.push({
              scope,
              castType,
              castMember: prop.text,
              kind: 'calls',
              referenceName: `${castType}.${prop.text}`,
              line: prop.startPosition.row + 1,
              column: prop.startPosition.column,
            });
          } else {
            // Keep bare syntactic call token for SCIP matching without js binding.
            file.refs.push({
              fromNodeId: scope.owner.id, referenceKind: 'calls', referenceName: prop.text,
              line: prop.startPosition.row + 1, column: prop.startPosition.column,
            });
          }
        }
      } else if (unwrapped) {
        pushNode(unwrapped, scope);
      }
    };

    const scheduleNew = (node: SyntaxNode, scope: JsScope) => {
      const args = node.childForFieldName('arguments');
      if (args) {
        const list = args.namedChildren;
        for (let i = list.length - 1; i >= 0; i--) {
          const arg = list[i];
          if (!arg) continue;
          if (arg.type !== 'spread_element') recordValue(arg, scope);
          pushNode(arg, scope);
        }
      }
      const ctor = node.childForFieldName('constructor');
      const chain = extractJsChain(ctor);
      if (chain) {
        sites.push({
          scope,
          parts: chain.parts,
          kind: 'instantiates',
          referenceName: chain.parts.join('.'),
          line: chain.leaf.startPosition.row + 1,
          column: chain.leaf.startPosition.column,
        });
      } else if (ctor) {
        pushNode(ctor, scope);
      }
    };

    pushNode(tree.rootNode, rootScope);
    while (work.length) {
      const { node, scope } = work.pop()!;
      const kind = node.type;
      if (JS_SKIP_TYPES.has(kind)) continue;

      switch (kind) {
        case 'import_statement':
          visitImport(node, scope);
          break;
        case 'export_statement':
          visitExport(node, scope);
          break;
        case 'function_declaration':
        case 'generator_function_declaration': {
          const fnName = node.childForFieldName('name')?.text;
          const owner = fnName ? declaration(node, fnName) : undefined;
          if (fnName) bind(scope, fnName, owner ? { target: { member: owner.qualifiedName } } : null);
          scheduleFunction(node, scope, owner);
          break;
        }
        case 'arrow_function':
        case 'function_expression':
        case 'generator_function':
          scheduleFunction(node, scope);
          break;
        case 'class_declaration':
        case 'abstract_class_declaration':
        case 'class':
          scheduleClass(node, scope);
          break;
        case 'interface_declaration':
        case 'type_alias_declaration': {
          const name = node.childForFieldName('name')?.text;
          const owner = name ? declaration(node, name) : undefined;
          if (name) bind(scope, name, owner ? { target: { member: owner.qualifiedName }, typeOnly: true } : null);
          break;
        }
        case 'enum_declaration': {
          const name = node.childForFieldName('name')?.text;
          const owner = name ? declaration(node, name) : undefined;
          if (name) bind(scope, name, owner ? { target: { member: owner.qualifiedName } } : null);
          break;
        }
        case 'lexical_declaration':
        case 'variable_declaration': {
          const targetScope = kind === 'variable_declaration' ? varScope(scope) : scope;
          const decls = node.namedChildren;
          for (let i = decls.length - 1; i >= 0; i--) {
            const decl = decls[i];
            if (decl?.type !== 'variable_declarator') continue;
            const nameNode = decl.childForFieldName('name');
            const typeNode = decl.childForFieldName('type');
            const valueNode = decl.childForFieldName('value');
            if (!nameNode) continue;
            if (nameNode.type === 'identifier') {
              const varName = nameNode.text;
              if (valueNode && (valueNode.type === 'arrow_function' || valueNode.type === 'function_expression' || valueNode.type === 'generator_function')) {
                const fnOwner = declaration(valueNode, varName);
                bind(targetScope, varName, fnOwner ? { target: { member: fnOwner.qualifiedName } } : null);
                scheduleFunction(valueNode, scope, fnOwner);
              } else {
                const owner = declaration(decl, varName);
                const target = owner ? { member: owner.qualifiedName } : undefined;
                if (typeNode) {
                  const t = extractJsTypeName(typeNode);
                  bind(targetScope, varName, t ? { ...(target && { target }), type: t, annotated: true } : (target ? { target } : null));
                } else {
                  const t = extractJsNewType(valueNode);
                  bind(targetScope, varName, t ? { ...(target && { target }), type: t } : (target ? { target } : null));
                }
                if (valueNode) {
                  const initScope = owner ? { owner, parent: scope, thisBinding: scope.thisBinding, names: new Map() } : scope;
                  recordValue(valueNode, initScope);
                  pushNode(valueNode, initScope);
                }
              }
            } else {
              if (valueNode) pushNode(valueNode, scope);
              bindPattern(nameNode, targetScope);
            }
          }
          break;
        }
        case 'statement_block': {
          const blockScope: JsScope = { owner: scope.owner, parent: scope, thisBinding: scope.thisBinding, names: new Map() };
          pushChildren(node.namedChildren, blockScope);
          break;
        }
        case 'switch_body': {
          // Per JS/TS spec, all `case`/`default` clauses share one switch-block lexical scope.
          const switchScope: JsScope = { owner: scope.owner, parent: scope, thisBinding: scope.thisBinding, names: new Map() };
          pushChildren(node.namedChildren, switchScope);
          break;
        }
        case 'switch_case':
        case 'switch_default':
          pushChildren(node.namedChildren, scope);
          break;
        case 'for_statement': {
          const loopScope: JsScope = { owner: scope.owner, parent: scope, thisBinding: scope.thisBinding, names: new Map() };
          pushChildren(node.namedChildren, loopScope);
          break;
        }
        case 'for_in_statement': {
          const loopScope: JsScope = { owner: scope.owner, parent: scope, thisBinding: scope.thisBinding, names: new Map() };
          const left = node.childForFieldName('left');
          const right = node.childForFieldName('right');
          const body = node.childForFieldName('body');
          pushNode(body, loopScope);
          if (left) {
            if (hasAnonToken(node, 'const') || hasAnonToken(node, 'let')) bindPattern(left, loopScope);
            else if (hasAnonToken(node, 'var')) bindPattern(left, varScope(scope));
            else if (left.type === 'identifier' || left.type === 'object_pattern' || left.type === 'array_pattern') {
              downgradePattern(left, scope);
            } else pushNode(left, loopScope);
          }
          pushNode(right, scope);
          break;
        }
        case 'catch_clause': {
          const catchScope: JsScope = { owner: scope.owner, parent: scope, thisBinding: scope.thisBinding, names: new Map() };
          pushNode(node.childForFieldName('body'), catchScope);
          bindPattern(node.childForFieldName('parameter'), catchScope);
          break;
        }
        case 'call_expression':
          scheduleCall(node, scope);
          break;
        case 'new_expression':
          scheduleNew(node, scope);
          break;
        case 'update_expression': {
          const arg = node.childForFieldName('argument');
          if (arg?.type === 'identifier') queueDowngrade(scope, arg.text, null);
          else if (arg) pushNode(arg, scope);
          break;
        }
        case 'assignment_expression':
        case 'augmented_assignment_expression': {
          const left = node.childForFieldName('left');
          const right = node.childForFieldName('right');
          const assignRight = kind === 'assignment_expression' ? right : null;
          if (right) {
            if (kind === 'assignment_expression') recordValue(right, scope);
            pushNode(right, scope);
          }
          if (left?.type === 'identifier') {
            queueDowngrade(scope, left.text, assignRight);
          } else if (left?.type === 'object_pattern' || left?.type === 'array_pattern') {
            downgradePattern(left, scope);
          } else if (left?.type === 'member_expression' && unwrapJsExpr(left.childForFieldName('object'))?.type === 'this') {
            const prop = left.childForFieldName('property');
            if (prop) queueFieldDowngrade(scope, prop.text, assignRight);
          } else if (left) {
            pushNode(left, scope);
          }
          break;
        }
        case 'pair': {
          const key = node.childForFieldName('key');
          const value = node.childForFieldName('value');
          if (value) {
            if (value.type === 'arrow_function' || value.type === 'function_expression' || value.type === 'generator_function') {
              const keyName = unquoteJsString(key);
              const fnOwner = keyName ? declaration(value, keyName) : undefined;
              scheduleFunction(value, scope, fnOwner);
            } else {
              recordValue(value, scope);
              pushNode(value, scope);
            }
          }
          if (key?.type === 'computed_property_name') pushNode(key, scope);
          break;
        }
        case 'shorthand_property_identifier':
          recordValue(node, scope);
          break;
        case 'method_definition': {
          // Object-literal method (class methods are handled in scheduleClass).
          const mName = node.childForFieldName('name')?.text;
          const mOwner = mName ? declaration(node, mName) : undefined;
          scheduleFunction(node, scope, mOwner, false);
          break;
        }
        case 'array': {
          const children = node.namedChildren;
          for (let i = children.length - 1; i >= 0; i--) {
            const child = children[i];
            if (!child) continue;
            if (child.type !== 'spread_element') recordValue(child, scope);
            pushNode(child, scope);
          }
          break;
        }
        case 'return_statement': {
          const children = node.namedChildren;
          for (let i = children.length - 1; i >= 0; i--) {
            const child = children[i];
            if (!child) continue;
            recordValue(child, scope);
            pushNode(child, scope);
          }
          break;
        }
        case 'as_expression':
        case 'satisfies_expression':
          pushNode(node.firstNamedChild, scope);
          break;
        case 'type_assertion':
          pushNode(node.namedChild(1), scope);
          break;
        case 'jsx_closing_element':
          break;
        case 'jsx_opening_element':
        case 'jsx_self_closing_element': {
          const tag = node.childForFieldName('name');
          if (tag && (tag.type === 'member_expression' || (tag.type === 'identifier' && /^[A-Z]/.test(tag.text)))) {
            recordValue(tag, scope);
          }
          const children = node.namedChildren;
          for (let i = children.length - 1; i >= 0; i--) {
            const child = children[i];
            if (!child || child.id === tag?.id || child.type === 'type_arguments') continue;
            pushNode(child, scope);
          }
          break;
        }
        case 'jsx_attribute': {
          const children = node.namedChildren;
          for (let i = children.length - 1; i >= 0; i--) {
            const child = children[i];
            if (child?.type === 'jsx_expression') pushNode(child, scope);
          }
          break;
        }
        case 'jsx_expression': {
          const children = node.namedChildren;
          for (let i = children.length - 1; i >= 0; i--) {
            const child = children[i];
            if (!child) continue;
            if (child.type !== 'spread_element') recordValue(child, scope);
            pushNode(child, scope);
          }
          break;
        }
        default:
          pushChildren(node.namedChildren, scope);
      }
    }

    // Apply all deferred writes/reassignments AFTER every lexical declaration is
    // registered so hoisted/closure writes reliably invalidate outer receiver types.
    for (const item of pendingDowngrades) applyDowngrade(item.scope, item.name, item.rightType);
    for (const item of pendingFieldDowngrades) applyFieldDowngrade(item.scope, item.prop, item.rightType);

    // Finalize local export aliases (`export { run as start }`, `export default run`,
    // `export type { cmd }`) once all module-level imports and declarations are collected.
    for (const { exportedName, localName, typeOnly: itemTypeOnly } of pendingExports) {
      const binding = rootScope.names.get(localName);
      const isTypeOnly = Boolean(itemTypeOnly || binding?.typeOnly);
      if (binding?.target?.source) {
        if (binding.target.imported === '*') {
          addExport({
            exportedName, localName: '*', source: binding.target.source, namespace: true,
            ...(isTypeOnly && { typeOnly: true }),
          });
        } else if (binding.target.imported) {
          addExport({
            exportedName, localName: binding.target.imported, source: binding.target.source,
            ...(isTypeOnly && { typeOnly: true }),
          });
        }
      } else {
        addExport({
          exportedName, localName: binding?.target?.member ?? localName,
          ...(isTypeOnly && { typeOnly: true }),
        });
      }
    }

    // Drop spannercg type-annotation refs whose head name is shadowed by an owner's own type parameter.
    if (shadowedTypesByOwner.size) {
      file.refs = file.refs.filter(r => {
        if (r.referenceKind !== 'references') return true;
        const shadowed = shadowedTypesByOwner.get(r.fromNodeId);
        return !shadowed?.has(r.referenceName.split('.', 1)[0]);
      });
    }

    // Resolve all collected call, instantiation and value sites once all scopes,
    // declarations, and reassignment downgrades are complete, in source order.
    sites.sort((a, b) => (a.line - b.line) || (a.column - b.column));
    for (const site of sites) {
      let js: JsTarget | undefined;
      if (site.castType && site.castMember) {
        const base = jsName(site.scope, site.castType.split('.'), true);
        if (base) js = { ...attachJsMember(base, site.castMember, true), fromType: true };
      } else if (site.parts) {
        js = jsName(site.scope, site.parts);
      }
      if (js || site.kind === 'calls') {
        file.refs.push({
          fromNodeId: site.scope.owner.id,
          referenceName: site.referenceName,
          referenceKind: site.kind,
          line: site.line,
          column: site.column,
          ...(js && { js }),
        });
      }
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
    if (unit.language !== 'python' && !isJsLanguage(unit.language)) {
      unit.imports = extractImportMappings(path, text, unit.language);
      unit.reexports = extractReExports(text, unit.language);
    }
  }
  const assign = identify(base, parsed, edits);
  for (const [path, result] of parsed) {
    const file = edits.get(path)!;
    bindLocal(file, result, assign);
    if (file.language === 'python') extractPython(file, texts.get(path)!);
    else if (isJsLanguage(file.language)) extractJs(file, texts.get(path)!);
  }
  return { edits, texts };
}
