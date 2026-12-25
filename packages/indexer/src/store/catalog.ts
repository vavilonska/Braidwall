import type { CodeEdge, CodeSymbol } from '@braidwall/shared';
import type { Language, Node, UnresolvedReference } from '@google-cloud/spannercg/dist/types.js';
import type { ImportMapping, ReExport } from '@google-cloud/spannercg/dist/resolution/types.js';

// A lexically bound Python name. `from . import util as u; u.run` retains
// source ".", imported "util", member "run", not just the alias or leaf.
export interface PythonTarget {
  source?: string;
  imported?: string;
  member: string;
  method?: boolean;
}

// A lexically bound JS/TS name. Supports current-file declarations, `this`,
// explicit ESM imports (named, default, namespace `*`) and confirmed receiver types.
export interface JsTarget {
  source?: string;
  imported?: string;
  member: string;
  method?: boolean;
  fromType?: boolean;
}

// Explicit JS/TS export bindings (value, type-only, default, named re-export,
// or `export * as ns from '...'`) distinguishing runtime visibility from types.
export interface JsExport {
  exportedName: string;
  localName: string;
  source?: string;
  namespace?: boolean;
  typeOnly?: boolean;
}

// The only persisted graph data is the per-file extraction, including unresolved
// sites. Resolution is derived: an unchanged caller may acquire or lose targets.
export interface Unit {
  hash: string;
  language: Language;
  nodes: Node[];
  local: CodeEdge[];
  refs: (UnresolvedReference & { python?: PythonTarget; js?: JsTarget })[];
  imports: ImportMapping[];
  reexports: ReExport[];
  exports?: JsExport[];
}

export interface Catalog {
  units: ReadonlyMap<string, Unit>;
  files: ReadonlyMap<string, string>;
  byId: ReadonlyMap<string, Node>;
  byName: ReadonlyMap<string, Node[]>;
  symbols: ReadonlyMap<string, CodeSymbol>;
}

export type Delta<T> = Map<string, T | null>;

// A workspace retains only changed keys and tombstones. Published generations
// are periodically flattened so long-running mirrors don't retain old history.
class Layer<T> implements ReadonlyMap<string, T> {
  private readonly base: ReadonlyMap<string, T>;
  private readonly edits: Delta<T>;
  readonly depth: number;
  readonly size: number;

  constructor(base: ReadonlyMap<string, T>, edits: Delta<T>) {
    this.base = base;
    this.edits = edits;
    this.depth = base instanceof Layer ? base.depth + 1 : 1;
    this.size = base.size;
    for (const [k, v] of edits) this.size += Number(v !== null) - Number(base.has(k));
  }

  get(key: string) {
    const value = this.edits.get(key);
    return value === undefined ? this.base.get(key) : value ?? undefined;
  }

  has(key: string) { return this.get(key) !== undefined; }

  *entries(): MapIterator<[string, T]> {
    for (const entry of this.base) if (!this.edits.has(entry[0])) yield entry;
    for (const [k, v] of this.edits) if (v !== null) yield [k, v];
  }

  [Symbol.iterator]() { return this.entries(); }
  *keys(): MapIterator<string> { for (const [key] of this) yield key; }
  *values(): MapIterator<T> { for (const [, value] of this) yield value; }
  forEach(fn: (value: T, key: string, map: ReadonlyMap<string, T>) => void, thisArg?: unknown) {
    for (const [k, v] of this) fn.call(thisArg, v, k, this);
  }
}

export function layer<T>(base: ReadonlyMap<string, T> | undefined, edits: Delta<T>, workspace: boolean): ReadonlyMap<string, T> {
  if (!base?.size) {
    for (const [k, v] of edits) if (v === null) edits.delete(k);
    return edits as Map<string, T>;
  }
  if (!edits.size) return base;
  const merged = new Layer(base, edits);
  return workspace || merged.depth < 8 ? merged : new Map(merged);
}

export function catalog(base: Catalog | undefined, edits: Delta<Unit>, workspace: boolean): Catalog {
  if (base && !edits.size) return base;
  const files: Delta<string> = new Map();
  const nodes: Delta<Node> = new Map();
  const names: Delta<Node[]> = new Map();
  const symbols: Delta<CodeSymbol> = new Map();
  // Remove before adding: a move can reuse an id in a different file, in
  // either input order. No previous bucket is ever mutated.
  for (const path of edits.keys()) {
    for (const n of base?.units.get(path)?.nodes ?? []) {
      nodes.set(n.id, null);
      symbols.set(n.id, null);
      names.set(n.name, null);
    }
  }
  for (const [path, file] of edits) {
    files.set(path, file?.hash ?? null);
    if (!file) continue;
    for (const n of file.nodes) {
      nodes.set(n.id, n);
      let bucket = names.get(n.name);
      if (!bucket) names.set(n.name, bucket = []);
      bucket.push(n);
      symbols.set(n.id, {
        id: n.id, name: n.name, kind: n.kind, path, line: n.startLine, end: n.endLine, evidence: 'ast',
        ...(n.signature && { signature: n.signature }), ...(n.docstring && { doc: n.docstring }),
      });
    }
  }
  if (base) {
    for (const [name, bucket] of names) {
      const previous = base.byName.get(name);
      if (!previous) continue;
      const kept = previous.filter(n => !edits.has(n.filePath));
      if (kept.length) names.set(name, bucket ? kept.concat(bucket) : kept);
    }
  }
  return {
    units: layer(base?.units, edits, workspace), files: layer(base?.files, files, workspace),
    byId: layer(base?.byId, nodes, workspace), byName: layer(base?.byName, names, workspace),
    symbols: layer(base?.symbols, symbols, workspace),
  };
}
