import { resolve } from 'node:path';
import type { CodeEdge } from '@braidwall/shared';
import type { Node } from '@google-cloud/spannercg/dist/types.js';
import type { ImportMapping, ResolutionContext, UnresolvedRef } from '@google-cloud/spannercg/dist/resolution/types.js';
import { resolveImportPath, resolveJvmImport, resolveViaImport } from '@google-cloud/spannercg/dist/resolution/import-resolver.js';
import { matchFunctionRef, matchMethodCall, sameLanguageFamily } from '@google-cloud/spannercg/dist/resolution/name-matcher.js';
import { layer, type Catalog, type Delta, type PythonTarget, type Unit } from './catalog.ts';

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

  // TypeScript commonly emits a .js specifier for a checked-in .ts file.
  // Probe both through the virtual file set, including missing candidates.
  const module = (specifier: string) => {
    let target = resolveImportPath(specifier, path, file.language, context);
    let source = specifier;
    if (!target && specifier.startsWith('.') && /\.[cm]?jsx?$/.test(specifier)) {
      const ts = specifier.replace(/j(sx?)$/, 't$1');
      target = resolveImportPath(ts, path, file.language, context);
      if (target) source = ts;
    }
    if (!target && file.language === 'python' && !specifier.startsWith('.')) {
      const dotted = specifier.replaceAll('.', '/');
      target = resolveImportPath(dotted, path, file.language, context);
      if (target) source = dotted;
    }
    return { target, source };
  };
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
    if (target && file.language !== 'python' && !modules.has(mapping.source)) {
      add({ source: file.nodes[0].id, target: graph.units.get(target)!.nodes[0].id, kind: 'imports', evidence: 'name' });
    }
  }
  for (const exp of file.reexports) {
    const { target, source } = module(exp.source);
    if (target) add({ source: file.nodes[0].id, target: graph.units.get(target)!.nodes[0].id, kind: 'imports', evidence: 'ast' });
    if (exp.kind === 'named') imports.push({ localName: exp.originalName, exportedName: exp.originalName,
      isDefault: exp.originalName === 'default', isNamespace: false, source });
  }
  const bindings = new Map(imports.map(imp => [imp.localName, imp]));

  function pythonTarget({ source, imported, member, method }: PythonTarget) {
    let target = source ? module(source).target : path;
    // The module lookup already records positive and negative path reads.
    // Never use an unrelated file's sole matching leaf as receiver evidence.
    function declared(qualified: string) {
      if (!target) return;
      if (!qualified) return read(target)?.nodes[0];
      const leaf = qualified.slice(qualified.lastIndexOf(':') + 1);
      let found: Node | undefined;
      for (const n of graph.byName.get(leaf) ?? []) {
        if (n.filePath !== target || n.qualifiedName !== qualified || n.kind === 'import' || n.kind === 'file') continue;
        if (found) return null;
        found = n;
      }
      return found;
    }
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
