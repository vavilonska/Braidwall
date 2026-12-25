import { dirname, relative, resolve } from 'node:path';
import type { CodeEdge } from '@braidwall/shared';
import type { Language, Node } from '@google-cloud/spannercg/dist/types.js';
import type { ImportMapping, ResolutionContext, UnresolvedRef } from '@google-cloud/spannercg/dist/resolution/types.js';
import { resolveImportPath, resolveJvmImport, resolveViaImport } from '@google-cloud/spannercg/dist/resolution/import-resolver.js';
import { matchFunctionRef, matchMethodCall, sameLanguageFamily } from '@google-cloud/spannercg/dist/resolution/name-matcher.js';
import { layer, type Catalog, type Delta, type JsTarget, type PythonTarget, type Unit } from './catalog.ts';
import { isJsLanguage } from './extract.ts';

interface Links {
  edges: CodeEdge[];
  reads: Set<string>;
}
export interface Snapshot extends Catalog {
  links: ReadonlyMap<string, Links>;
}

// The SDK uses a root for lexical path arithmetic only. No filesystem-backed
// resolver, config loader or framework auto-detection is installed.
const virtualRoot = resolve('/__index__');

function link(graph: Catalog, path: string, file: Unit, source: (path: string) => string | undefined): Links {
  const reads = new Set<string>();
  const edges: CodeEdge[] = [];
  if (!file.refs.length && !file.reexports.length && !file.imports.length) return { edges, reads };
  const read = (p: string) => {
    reads.add(`p:${p}`);
    return graph.units.get(p);
  };
  const named = (name: string) => {
    reads.add(`n:${name}`);
    return graph.byName.get(name) ?? [];
  };
  const texts = new Map<string, string | null>();
  // Per-caller context is intentional: the SDK memoizes resolution on the
  // context. Even negative reads (missing module, symbol, re-export) need to
  // invalidate THIS caller if a later patch supplies the requested key.
  const context: ResolutionContext = {
    getProjectRoot: () => virtualRoot,
    getNodesInFile: p => read(p)?.nodes ?? [],
    getNodesByName: named,
    getNodesByQualifiedName: q => named(q.slice(q.lastIndexOf(':') + 1)).filter(n => n.qualifiedName === q),
    getNodeById: id => {
      const n = graph.byId.get(id);
      if (n) reads.add(`p:${n.filePath}`);
      return n ?? null;
    },
    getNodesByKind: kind => {
      reads.add('*');
      return [...graph.byId.values()].filter(n => n.kind === kind);
    },
    getNodesByLowerName: lower => {
      reads.add('*');
      return [...graph.byId.values()].filter(n => n.name.toLowerCase() === lower);
    },
    getAllFiles: () => { reads.add('*'); return [...graph.files.keys()]; },
    readFile: p => {
      if (!read(p)) return null;
      if (!texts.has(p)) texts.set(p, source(p) ?? null);
      return texts.get(p)!;
    },
    fileExists: p => !!read(p),
    getImportMappings: p => p === path ? imports : read(p)?.imports ?? [],
    getReExports: p => read(p)?.reexports ?? [],
  };

  // TypeScript Bundler/NodeNext resolution maps .js/.jsx/.mjs/.cjs specifiers to
  // .ts/.tsx/.d.ts/.mts/.cts sources BEFORE falling back to JS. Probing in strict
  // precedence order records negative reads for every higher-priority candidate so
  // adding x.ts later reliably invalidates callers previously bound to x.js.
  const jsExtensions = ['.ts', '.tsx', '.d.ts', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
    '/index.ts', '/index.tsx', '/index.d.ts', '/index.js', '/index.jsx'];
  const probeRelativeJs = (specifier: string, fromPath: string): string | null => {
    const base = resolve(dirname(resolve(virtualRoot, fromPath)), specifier);
    const rel = relative(virtualRoot, base).replaceAll('\\', '/');
    if (rel.startsWith('..') || rel.startsWith('/')) return null;
    const prefix = rel ? rel : '';
    const raw: string[] = [];
    if (/\.js$/i.test(rel)) {
      const stem = rel.slice(0, -3);
      raw.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.d.ts`, rel, `${stem}.jsx`);
    } else if (/\.jsx$/i.test(rel)) {
      const stem = rel.slice(0, -4);
      raw.push(`${stem}.tsx`, `${stem}.ts`, `${stem}.d.ts`, rel, `${stem}.js`);
    } else if (/\.mjs$/i.test(rel)) {
      const stem = rel.slice(0, -4);
      raw.push(`${stem}.mts`, `${stem}.mtsx`, `${stem}.d.mts`, rel);
    } else if (/\.cjs$/i.test(rel)) {
      const stem = rel.slice(0, -4);
      raw.push(`${stem}.cts`, `${stem}.ctsx`, `${stem}.d.cts`, rel);
    } else {
      if (prefix) raw.push(prefix);
      for (const ext of jsExtensions) {
        if (!prefix && ext.startsWith('/')) raw.push(ext.slice(1));
        else if (prefix) raw.push(prefix + ext);
      }
    }
    const tried = new Set<string>();
    for (const candidate of raw) {
      if (tried.has(candidate)) continue;
      tried.add(candidate);
      if (read(candidate)) return candidate;
    }
    return null;
  };

  const module = (specifier: string, fromPath = path, fromLang: Language = file.language) => {
    if (isJsLanguage(fromLang) && specifier.startsWith('.')) {
      const target = probeRelativeJs(specifier, fromPath);
      return { target, source: target && /\.[cm]?jsx?$/i.test(specifier) ? specifier.replace(/j(sx?)$/i, 't$1') : specifier };
    }
    let target = resolveImportPath(specifier, fromPath, fromLang, context);
    let source = specifier;
    if (!target && specifier.startsWith('.') && /\.[cm]?jsx?$/.test(specifier)) {
      const ts = specifier.replace(/j(sx?)$/, 't$1');
      target = resolveImportPath(ts, fromPath, fromLang, context);
      if (target) source = ts;
    }
    if (!target && fromLang === 'python' && !specifier.startsWith('.')) {
      const dotted = specifier.replaceAll('.', '/');
      target = resolveImportPath(dotted, fromPath, fromLang, context);
      if (target) source = dotted;
    }
    return { target, source };
  };
  const isJs = isJsLanguage(file.language);
  // Only units upgraded/extracted by v2 carry explicit `exports`; unmigrated v1
  // units keep legacy resolution so read-only opens or failed upgrades never drop edges.
  const isLexicalJs = isJs && file.exports !== undefined;
  const imports: ImportMapping[] = [];
  const modules = new Set<string>();
  for (const node of file.nodes) if (node.kind === 'import') modules.add(node.name);
  const seen = new Set<string>();
  const add = (edge: CodeEdge) => {
    const key = `${edge.source}:${edge.kind}:${edge.target}:${edge.line ?? ''}`;
    if (!seen.has(key)) edges.push(edge);
    seen.add(key);
  };
  for (const mapping of file.imports) {
    const { target, source } = module(mapping.source);
    imports.push(source === mapping.source ? mapping : { ...mapping, source });
    if (target && file.language !== 'python' && !isLexicalJs && !modules.has(mapping.source)) {
      add({ source: file.nodes[0].id, target: graph.units.get(target)!.nodes[0].id, kind: 'imports', evidence: 'name' });
    }
  }
  for (const exp of file.reexports) {
    const { target, source } = module(exp.source);
    if (target && !isLexicalJs) add({ source: file.nodes[0].id, target: graph.units.get(target)!.nodes[0].id, kind: 'imports', evidence: 'ast' });
    if (exp.kind === 'named') imports.push({ localName: exp.originalName, exportedName: exp.originalName,
      isDefault: exp.originalName === 'default', isNamespace: false, source });
  }
  const bindings = new Map(imports.map(imp => [imp.localName, imp]));

  function declaredIn(targetPath: string, qualified: string): Node | null | undefined {
    if (!qualified) return read(targetPath)?.nodes[0];
    const leaf = qualified.slice(qualified.lastIndexOf(':') + 1);
    let found: Node | undefined;
    for (const n of graph.byName.get(leaf) ?? []) {
      if (n.filePath !== targetPath || n.qualifiedName !== qualified || n.kind === 'import' || n.kind === 'file') continue;
      if (found) return null;
      found = n;
    }
    return found;
  }

  function pythonTarget({ source, imported, member, method }: PythonTarget) {
    let target = source ? module(source).target : path;
    // The module lookup already records positive and negative path reads.
    // Never use an unrelated file's sole matching leaf as receiver evidence.
    const declared = (qualified: string) => target ? declaredIn(target, qualified) : undefined;
    if (source && imported) {
      const symbol = declared(imported);
      if (symbol !== undefined) {
        if (!member) return symbol;
        return symbol?.kind === 'class' ? declared(`${imported}::${member}`) : undefined;
      }
      // `from . import sub as s` names a submodule by its original name.
      target = module(source + (source.endsWith('.') ? '' : '.') + imported).target;
    }
    const hit = declared(member);
    return method && hit?.kind !== 'method' ? undefined : hit;
  }

  const MAX_REEXPORT_DEPTH = 8;
  const MAX_REEXPORT_STEPS = 128;
  const MEMBER_CONTAINERS = new Set(['class', 'interface', 'enum', 'namespace']);
  const TYPE_ONLY_KINDS = new Set(['interface', 'type', 'type_alias']);

  type ExportOutcome = Node | null | 'ambiguous';
  interface ExportWalkState {
    steps: number;
    truncated: boolean;
    cycleHits: number;
    memo: Map<string, ExportOutcome>;
    active: Set<string>;
  }

  function resolveJsMember(sym: Node, member: string, method?: boolean, allowType = false): Node | undefined {
    if (!allowType && TYPE_ONLY_KINDS.has(sym.kind)) return undefined;
    if (!member) return method && sym.kind !== 'method' ? undefined : sym;
    if (!MEMBER_CONTAINERS.has(sym.kind)) return undefined;
    const hit = declaredIn(sym.filePath, `${sym.qualifiedName}::${member}`);
    if (!hit) return undefined;
    return method && hit.kind !== 'method' ? undefined : hit;
  }

  function resolveJsExport(
    filePath: string, exportName: string, member: string, method: boolean | undefined,
    allowType: boolean, state: ExportWalkState, depth: number,
  ): ExportOutcome {
    const memoKey = `${filePath}\0${exportName}\0${member}\0${method ? 1 : 0}\0${allowType ? 1 : 0}`;
    const cached = state.memo.get(memoKey);
    if (cached !== undefined) return cached;
    const visitKey = `${filePath}\0${exportName}`;
    if (state.active.has(visitKey)) {
      state.cycleHits++;
      return null;
    }
    if (depth > MAX_REEXPORT_DEPTH || state.steps >= MAX_REEXPORT_STEPS) {
      state.truncated = true;
      return null;
    }
    state.steps++;
    state.active.add(visitKey);
    const truncatedBefore = state.truncated;
    const cyclesBefore = state.cycleHits;
    let outcome: ExportOutcome = null;
    try {
      const unit = read(filePath);
      if (!unit) return null;

      if (unit.exports !== undefined) {
        // v2 JS/TS files enumerate every explicit local, default, named re-export,
        // and namespace re-export. Matching any explicit export entry (even if type-only
        // or missing its target) strictly blocks falling through to `export *`.
        const explicit = unit.exports.filter(exp => exp.exportedName === exportName);
        if (explicit.length) {
          let matched: Node | null = null;
          for (const exp of explicit) {
            if (exp.typeOnly && !allowType) continue;
            let hit: ExportOutcome = null;
            if (exp.source) {
              const next = module(exp.source, filePath, unit.language).target;
              if (!next) continue;
              if (exp.namespace) {
                if (!member) hit = read(next)?.nodes[0] ?? null;
                else {
                  const sep = member.indexOf('::');
                  const head = sep < 0 ? member : member.slice(0, sep);
                  const rest = sep < 0 ? '' : member.slice(sep + 2);
                  hit = resolveJsExport(next, head, rest, rest ? method : undefined, allowType, state, depth + 1);
                }
              } else {
                hit = resolveJsExport(next, exp.localName, member, method, allowType, state, depth + 1);
              }
            } else {
              const sym = declaredIn(filePath, exp.localName);
              hit = sym ? resolveJsMember(sym, member, method, allowType) ?? null : null;
            }
            if (hit === 'ambiguous') return outcome = 'ambiguous';
            if (hit) {
              if (matched && matched.id !== hit.id) return outcome = 'ambiguous';
              matched = hit;
            }
          }
          return outcome = matched;
        }
      } else {
        // Non-JS target (e.g., SFC component) or unmigrated v1 unit without `exports`.
        if (exportName === 'default') {
          const direct = unit.nodes.find(n => n.kind === 'component') ??
            unit.nodes.find(n => n.isExported && (n.kind === 'function' || n.kind === 'class'));
          if (direct) return outcome = resolveJsMember(direct, member, method, allowType) ?? null;
        } else {
          const leaf = exportName.slice(exportName.lastIndexOf(':') + 1);
          let found: Node | undefined;
          let ambiguous = false;
          for (const n of graph.byName.get(leaf) ?? []) {
            if (n.filePath !== filePath || n.qualifiedName !== exportName || !n.isExported ||
                n.kind === 'import' || n.kind === 'file') continue;
            if (found) { ambiguous = true; break; }
            found = n;
          }
          if (ambiguous) return outcome = 'ambiguous';
          if (found) return outcome = resolveJsMember(found, member, method, allowType) ?? null;
        }
        let hasNamed = false;
        let matched: Node | null = null;
        for (const rex of unit.reexports) {
          if (rex.kind !== 'named' || rex.exportedName !== exportName) continue;
          hasNamed = true;
          const next = module(rex.source, filePath, unit.language).target;
          if (!next) continue;
          const hit = resolveJsExport(next, rex.originalName, member, method, allowType, state, depth + 1);
          if (hit === 'ambiguous') return outcome = 'ambiguous';
          if (hit) {
            if (matched && matched.id !== hit.id) return outcome = 'ambiguous';
            matched = hit;
          }
        }
        if (hasNamed) return outcome = matched;
      }

      // Wildcard re-exports (`export * from './other.js'`). Per ESM, `export *` never forwards `default`.
      if (exportName !== 'default') {
        let matched: Node | null = null;
        for (const rex of unit.reexports) {
          if (rex.kind !== 'wildcard') continue;
          const next = module(rex.source, filePath, unit.language).target;
          if (!next) continue;
          const hit = resolveJsExport(next, exportName, member, method, allowType, state, depth + 1);
          if (hit === 'ambiguous') return outcome = 'ambiguous';
          if (hit) {
            if (matched && matched.id !== hit.id) return outcome = 'ambiguous';
            matched = hit;
          }
        }
        return outcome = matched;
      }
      return outcome = null;
    } finally {
      state.active.delete(visitKey);
      // Cache only complete, non-truncated, cycle-free subtree results.
      if (state.truncated === truncatedBefore && state.cycleHits === cyclesBefore) {
        state.memo.set(memoKey, outcome);
      }
    }
  }

  function jsTarget({ source, imported, member, method, fromType }: JsTarget, allowType = Boolean(fromType)): Node | undefined {
    if (!source) {
      const hit = declaredIn(path, member);
      if (!hit) return undefined;
      if (!allowType && TYPE_ONLY_KINDS.has(hit.kind)) return undefined;
      return method && hit.kind !== 'method' ? undefined : hit;
    }
    const entry = module(source, path, file.language).target;
    if (!entry) return undefined;
    if (!imported && !member) return read(entry)?.nodes[0];
    const state: ExportWalkState = { steps: 0, truncated: false, cycleHits: 0, memo: new Map(), active: new Set() };
    let res: ExportOutcome;
    if (!imported || imported === '*') {
      if (!member) return read(entry)?.nodes[0];
      const sep = member.indexOf('::');
      const head = sep < 0 ? member : member.slice(0, sep);
      const rest = sep < 0 ? '' : member.slice(sep + 2);
      res = resolveJsExport(entry, head, rest, rest ? method : undefined, allowType, state, 0);
    } else {
      res = resolveJsExport(entry, imported, member, method, allowType, state, 0);
    }
    // Never return a partial hit when wildcard/barrel exploration hit the work budget.
    if (state.truncated || res === 'ambiguous' || !res) return undefined;
    return res;
  }

  function lookup(ref: UnresolvedRef): Node | undefined {
    const name = ref.referenceName;
    const binding = bindings.get(name) ?? bindings.get(name.split('.', 1)[0]);
    if (binding || ref.referenceKind === 'imports' || name.includes('::')) {
      const hit = resolveJvmImport(ref, context) ?? resolveViaImport(ref, context);
      if (hit) {
        const target = context.getNodeById!(hit.targetNodeId);
        if (target && target.kind !== 'import') return target;
      }
      // Python has no explicit export modifier. A from-import names the
      // top-level declaration in that module even when isExported is unset.
      if (binding && file.language === 'python') {
        const { target } = module(binding.source);
        const exported = binding.isNamespace ? name.slice(binding.localName.length + 1) : binding.exportedName;
        const matches = target && read(target)?.nodes.filter(n => n.qualifiedName === exported && n.kind !== 'import');
        if (matches && matches.length === 1) return matches[0];
      }
      // Never repair a broken/removed explicit import by connecting a different
      // same-named file or a project function shadowing a third-party package.
      if (binding || ref.referenceKind === 'imports') return undefined;
    }
    if (ref.referenceKind === 'function_ref') {
      const hit = matchFunctionRef(ref, context);
      return hit ? graph.byId.get(hit.targetNodeId) : undefined;
    }
    if (file.language === 'python' && name.includes('.')) return undefined;
    if (name.includes('.') || name.includes('::')) {
      const hit = matchMethodCall(ref, context);
      if (hit) return graph.byId.get(hit.targetNodeId);
    }
    const qualified = name.replaceAll('.', '::');
    const leaf = qualified.split('::').at(-1)!;
    const candidates = named(leaf).filter(n => n.kind !== 'import' && n.kind !== 'file' && n.kind !== 'export' &&
      sameLanguageFamily(n.language, file.language) &&
      (qualified === leaf || n.qualifiedName === qualified || n.qualifiedName.endsWith(`::${qualified}`)));
    if (candidates.length === 1) return candidates[0];
    const local = candidates.filter(n => n.filePath === path);
    return local.length === 1 ? local[0] : undefined;
  }

  for (const site of file.refs) {
    if (file.language === 'python' && (site.referenceKind === 'calls' || site.referenceKind === 'function_ref' ||
        site.referenceKind === 'imports')) {
      const target = site.python && pythonTarget(site.python);
      if (!target) continue;
      let source = site.fromNodeId;
      if (site.referenceKind === 'imports') {
        if (graph.byId.get(source)?.kind === 'import') {
          if (target.kind === 'file') add({ source, target: target.id, kind: 'imports', line: site.line, evidence: 'ast' });
          source = file.nodes[0].id;
        }
      } else if (target.kind !== 'function' && target.kind !== 'method' && target.kind !== 'class') continue;
      const kind = site.referenceKind === 'function_ref' ? 'references'
        : site.referenceKind === 'calls' && target.kind === 'class' ? 'instantiates' : site.referenceKind;
      add({ source, target: target.id, kind, line: site.line, evidence: 'ast' });
      continue;
    }
    if (isLexicalJs && (site.referenceKind === 'calls' || site.referenceKind === 'instantiates' ||
        site.referenceKind === 'function_ref' || site.referenceKind === 'imports')) {
      const allowType = site.referenceKind === 'imports' || Boolean(site.js?.fromType);
      const target = site.js && jsTarget(site.js, allowType);
      if (!target) continue;
      let source = site.fromNodeId;
      if (site.referenceKind === 'imports') {
        if (graph.byId.get(source)?.kind === 'import') {
          if (target.kind === 'file') add({ source, target: target.id, kind: 'imports', line: site.line, evidence: 'ast' });
          source = file.nodes[0].id;
        }
      } else if (site.referenceKind === 'instantiates') {
        if (target.kind !== 'class' && target.kind !== 'function') continue;
      } else if (site.referenceKind === 'function_ref') {
        if (target.kind !== 'function' && target.kind !== 'method' && target.kind !== 'class' && target.kind !== 'component') continue;
      } else {
        if (target.kind !== 'function' && target.kind !== 'method' && target.kind !== 'class' &&
            target.kind !== 'component' && target.kind !== 'constant' && target.kind !== 'variable') continue;
      }
      const kind = site.referenceKind === 'function_ref' ? 'references'
        : site.referenceKind === 'calls' && target.kind === 'class' ? 'instantiates' : site.referenceKind;
      add({ source, target: target.id, kind, line: site.line, evidence: 'ast' });
      continue;
    }
    const ref: UnresolvedRef = { ...site, filePath: path, language: file.language };
    if (site.referenceKind === 'imports' && (site.referenceName.startsWith('.') || modules.has(site.referenceName))) {
      const { target } = module(site.referenceName);
      if (target) {
        add({ source: file.nodes[0].id, target: graph.units.get(target)!.nodes[0].id,
          kind: 'imports', line: site.line, evidence: 'ast' });
        continue;
      }
    }
    const target = lookup(ref);
    if (!target) continue;
    let kind = site.referenceKind === 'function_ref' ? 'references' : site.referenceKind;
    if (kind === 'calls' && (target.kind === 'class' || target.kind === 'struct')) kind = 'instantiates';
    if (kind === 'extends' && (target.kind === 'interface' || target.kind === 'protocol') &&
        graph.byId.get(site.fromNodeId)?.kind !== 'interface') kind = 'implements';
    // Even an exact-name match of a syntactic call is not a compiler binding.
    add({ source: site.fromNodeId, target: target.id, kind, line: site.line, evidence: 'name' });
  }
  return { edges, reads };
}

export function resolveGraph(graph: Catalog, base: Snapshot | undefined, edits: Delta<Unit>,
  source: (path: string) => string | undefined, workspace: boolean): Snapshot {
  if (base && !edits.size) return base;
  const links: Delta<Links> = new Map();
  const changed = new Set(['*']);
  for (const [path, file] of edits) {
    if (base) {
      changed.add(`p:${path}`);
      for (const n of base.units.get(path)?.nodes ?? []) changed.add(`n:${n.name}`);
      for (const n of file?.nodes ?? []) changed.add(`n:${n.name}`);
    }
    links.set(path, file ? link(graph, path, file, source) : null);
  }
  if (base) {
    for (const [path, { reads }] of base.links) {
      if (edits.has(path)) continue;
      const small = reads.size < changed.size ? reads : changed;
      const large = small === reads ? changed : reads;
      for (const key of small) {
        if (large.has(key)) {
          links.set(path, link(graph, path, graph.units.get(path)!, source));
          break;
        }
      }
    }
  }
  return { ...graph, links: layer(base?.links, links, workspace) };
}
