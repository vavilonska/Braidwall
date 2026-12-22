import type { CodeEdge } from '@braidwall/shared';
import type { Node } from '@google-cloud/spannercg/dist/types.js';
import { bindScipDoc, loadScipDocuments, parseSymbolName, validateScipInputs } from '@google-cloud/spannercg/dist/extraction/scip-adapter.js';
import { IndexError } from '../model.ts';
import type { Catalog } from './catalog.ts';

// Persist only compiler facts bound to retained graph ids, never an artifact
// path, external symbol, or unindexed document from the supplied corpus.
export interface Proof {
  covered: string[];
  definitions: string[];
  edges: CodeEdge[];
}

export function compileEvidence(graph: Catalog, paths: string[]): Proof {
  const canonical = (path: string) => path.replaceAll('\\', '/').replace(/^\.\//, '');
  const documents = loadScipDocuments(validateScipInputs(paths), p => graph.files.has(canonical(p)));
  if (!documents.length) throw new IndexError(422, 'SCIP has no documents for this revision');
  const definitions = new Map<string, Node | null>();
  const covered = new Set<string>();
  for (const doc of documents) {
    doc.relativePath = canonical(doc.relativePath);
    const file = graph.units.get(doc.relativePath)!;
    covered.add(doc.relativePath);
    // The upstream nearest-line matcher allows ±2 lines and breaks ties by
    // order. For compiler attribution require a unique exact definition site.
    const sites = new Map<string, Node | null>();
    for (const node of file.nodes) {
      if (node.kind === 'file' || node.kind === 'import') continue;
      const key = `${node.startLine}:${node.name}`;
      sites.set(key, sites.has(key) ? null : node);
    }
    for (const occ of doc.occurrences) {
      if (!(occ.roles & 1) || occ.line < 0) continue;
      const name = parseSymbolName(occ.symbol)?.name;
      if (!name) continue;
      const node = sites.get(`${occ.line + 1}:${name}`) ?? null;
      if (definitions.has(occ.symbol) && definitions.get(occ.symbol) !== node) definitions.set(occ.symbol, null);
      else definitions.set(occ.symbol, node);
    }
  }
  const edges: CodeEdge[] = [];
  const seen = new Set<string>();
  const context = {
    fileNodes: (p: string) => graph.units.get(p)?.nodes ?? null,
    nodeAtDef: (symbol: string) => definitions.get(symbol) ?? null,
    defsHas: (symbol: string) => definitions.has(symbol),
  };
  for (const doc of documents) {
    const file = graph.units.get(doc.relativePath)!;
    const calls = new Set<string>();
    const imports = new Map(file.imports.map(i => [i.localName, i.exportedName]));
    for (const r of file.refs) {
      if (r.referenceKind !== 'calls') continue;
      const callee = r.referenceName.split(/\.|::/).at(-1)!;
      calls.add(`${r.fromNodeId}:${r.line}:${imports.get(callee) ?? callee}`);
    }
    for (const event of bindScipDoc(doc, context).edgeEvents) {
      const { source, target, line } = event;
      // SCIP occurrences of callable symbols also include passing a callback
      // as a value. Without a syntactic call site report a reference instead.
      const kind = event.kind === 'calls' && !calls.has(`${source}:${line}:${event.refName}`) ? 'references' : event.kind;
      const key = `${source}:${target}:${kind}:${line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ source, target, kind, line, evidence: 'scip' });
    }
  }
  const ids = new Set<string>();
  for (const node of definitions.values()) if (node) ids.add(node.id);
  return { covered: [...covered], definitions: [...ids], edges };
}
