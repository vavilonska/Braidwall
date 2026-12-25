import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { CodeEdge, CodeSymbol, CodeVersion } from '@braidwall/shared';
import type { Language } from '@google-cloud/spannercg/dist/types.js';
import { IndexError, type Changes, type GraphView } from './model.ts';
import { catalog, layer, type Delta, type Unit } from './store/catalog.ts';
import { extract, extractJs, extractPython, prepare } from './store/extract.ts';
import { resolveGraph, type Snapshot } from './store/resolve.ts';
import { compileEvidence, type Proof } from './store/scip.ts';

interface Revision extends CodeVersion { seq: number; proof: string | null }
const visible = 'since <= ? AND (until IS NULL OR until > ?)';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const schemaVersion = 2;

/** One database per configured repository. A file occupies one interval, not
 * one row per revision. Only the affected intervals change at publication. */
export class GraphStore {
  private readonly db: DatabaseSync;
  private readonly content: StatementSync;
  private readonly snapshots = new WeakMap<GraphView, Snapshot>();
  private head?: GraphView;
  private historical?: GraphView;
  private generation = 0;
  private version = schemaVersion;

  constructor(root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(root, 'graph.sqlite'));
    try {
      this.db.exec(`
        PRAGMA busy_timeout=1500;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS revisions (
          seq INTEGER PRIMARY KEY, revision TEXT NOT NULL UNIQUE, indexedAt INTEGER NOT NULL, proof TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS files (
          path TEXT NOT NULL, since INTEGER NOT NULL, until INTEGER,
          analysis TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY(path, since)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS active ON files(path) WHERE until IS NULL;
        CREATE INDEX IF NOT EXISTS retired ON files(until) WHERE until IS NOT NULL;
      `);
      this.content = this.db.prepare(`SELECT body FROM files WHERE ${visible} AND path = ?`);
      const latest = this.db.prepare('SELECT * FROM revisions ORDER BY seq DESC LIMIT 1').get();
      if (latest) {
        this.version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
        this.generation = Number(latest.seq);
        this.head = this.load(latest as unknown as Revision);
      } else {
        this.db.exec(`PRAGMA user_version=${schemaVersion}`);
        this.version = schemaVersion;
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  current(): GraphView | undefined { return this.head; }

  get needsUpgrade() { return this.version < schemaVersion; }

  // Older indexes cached Python (v0) or JS/TS (v0/v1) references without lexical
  // receiver/import bindings. Repair each retained file interval once, keeping
  // all symbol identities, source snapshots and compiler proofs intact.
  async upgrade() {
    if (this.version >= schemaVersion) return;
    const languages: Language[] = this.version === 0
      ? ['python', 'typescript', 'tsx', 'javascript', 'jsx']
      : ['typescript', 'tsx', 'javascript', 'jsx'];
    const placeholders = languages.map(() => '?').join(',');
    const preRows = this.db.prepare(
      `SELECT rowid, json_extract(analysis, '$.language') AS language FROM files WHERE json_extract(analysis, '$.language') IN (${placeholders})`
    ).all(...languages) as { rowid: number | bigint; language: Language }[];
    if (preRows.length) await prepare(new Set(preRows.map(row => row.language)));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const dbVersion = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
      const latest = this.db.prepare('SELECT * FROM revisions ORDER BY seq DESC LIMIT 1').get();
      if (dbVersion >= schemaVersion) {
        this.db.exec('COMMIT');
        this.version = dbVersion;
        if (latest) {
          this.generation = Number(latest.seq);
          this.head = this.load(latest as unknown as Revision);
          this.historical = undefined;
        }
        return;
      }
      if (latest?.seq !== this.generation) throw new IndexError(409, 'Code index changed during upgrade');
      const liveLangs: Language[] = dbVersion === 0
        ? ['python', 'typescript', 'tsx', 'javascript', 'jsx']
        : ['typescript', 'tsx', 'javascript', 'jsx'];
      const livePlaceholders = liveLangs.map(() => '?').join(',');
      const rows = this.db.prepare(
        `SELECT rowid, json_extract(analysis, '$.language') AS language FROM files WHERE json_extract(analysis, '$.language') IN (${livePlaceholders})`
      ).all(...liveLangs) as { rowid: number | bigint; language: Language }[];
      let head = this.head;
      if (rows.length) {
        const read = this.db.prepare('SELECT analysis, body FROM files WHERE rowid=?');
        const save = this.db.prepare('UPDATE files SET analysis=? WHERE rowid=?');
        for (const { rowid } of rows) {
          const row = read.get(rowid)!;
          const unit: Unit = JSON.parse(String(row.analysis));
          const text = utf8.decode(row.body as Uint8Array);
          if (unit.language === 'python') extractPython(unit, text);
          else extractJs(unit, text);
          save.run(JSON.stringify(unit), rowid);
        }
        // A paged map must not splice two editions of the same revision.
        this.db.exec('UPDATE revisions SET indexedAt=indexedAt+1');
        head = this.load({ ...latest, indexedAt: Number(latest.indexedAt) + 1 } as unknown as Revision);
      }
      this.db.exec(`PRAGMA user_version=${schemaVersion}; COMMIT`);
      this.head = head;
      this.historical = undefined;
      this.version = schemaVersion;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  versions(): CodeVersion[] {
    return this.db.prepare('SELECT revision, indexedAt FROM revisions ORDER BY seq DESC LIMIT 10').all()
      .map(row => ({ revision: String(row.revision), indexedAt: Number(row.indexedAt) }));
  }

  at(revision: string): GraphView | undefined {
    if (revision === this.head?.revision) return this.head;
    if (revision === this.historical?.revision) return this.historical;
    const row = this.db.prepare('SELECT * FROM revisions WHERE revision = ?').get(revision);
    if (!row) return;
    this.historical = this.load(row as unknown as Revision);
    return this.historical;
  }

  private sourceAt(seq: number) {
    return (path: string) => {
      const row = this.content.get(seq, seq, path);
      return row ? utf8.decode(row.body as Uint8Array) : undefined;
    };
  }

  private load(row: Revision): GraphView {
    const edits: Delta<Unit> = new Map();
    for (const saved of this.db.prepare(`SELECT path, analysis FROM files WHERE ${visible} ORDER BY path`).iterate(row.seq, row.seq)) {
      const unit: Unit = JSON.parse(String(saved.analysis));
      if (unit.nodes[0]?.kind !== 'file' || unit.nodes[0].filePath !== saved.path) {
        throw new IndexError(503, 'Invalid code index');
      }
      edits.set(String(saved.path), unit);
    }
    const source = this.sourceAt(row.seq);
    const graph = resolveGraph(catalog(undefined, edits, false), undefined, edits, source, false);
    return this.view(row, graph, source, row.proof ? JSON.parse(row.proof) : undefined);
  }

  private view(version: CodeVersion, graph: Snapshot, source: GraphView['source'], proof?: Proof): GraphView {
    const definitions: Delta<CodeSymbol> = new Map();
    if (proof) {
      for (const id of proof.definitions) {
        const node = graph.symbols.get(id);
        if (!node) throw new IndexError(503, 'Invalid compiler evidence');
        definitions.set(id, { ...node, evidence: 'scip' });
      }
    }
    // Flatten only on demand. This array contains references to shared per-file
    // edges; it never clones node/edge records or sources for another workspace.
    let edges: CodeEdge[] | undefined;
    const view: GraphView = {
      revision: version.revision, indexedAt: version.indexedAt, files: graph.files,
      nodes: layer(graph.symbols, definitions, true), byName: graph.byName,
      fileNodes: path => graph.units.get(path)?.nodes ?? [],
      source: path => graph.files.has(path) ? source(path) : undefined,
      get edges() {
        if (edges) return edges;
        const result: CodeEdge[] = [];
        const covered = proof && new Set(proof.covered);
        for (const [path, file] of graph.units) {
          for (const edge of file.local) result.push(edge);
          for (const edge of graph.links.get(path)!.edges) {
            if (!covered?.has(path) || edge.kind === 'imports' && edge.evidence === 'ast') result.push(edge);
          }
        }
        if (proof) for (const edge of proof.edges) result.push(edge);
        return edges = result;
      },
    };
    this.snapshots.set(view, graph);
    return view;
  }

  async overlay(base: GraphView, changes: Changes): Promise<GraphView> {
    const prior = this.snapshots.get(base);
    if (!prior) throw new IndexError(409, 'Unknown workspace base');
    const { edits, texts } = await extract(prior, changes);
    if (!edits.size) return base;
    const source = (path: string) => texts.get(path) ?? base.source(path);
    const graph = resolveGraph(catalog(prior, edits, true), prior, edits, source, true);
    // A workspace is not the compiler's input, even when the base SHA matches.
    // Use its syntactic resolution, including previously SCIP-covered callers.
    return this.view(base, graph, source);
  }

  async index(revision: string, changes: Changes, scip?: string[]): Promise<GraphView> {
    const previous = this.head;
    const prior = previous && this.snapshots.get(previous);
    const { edits, texts } = await extract(prior, changes);
    if (previous !== this.head) throw new IndexError(409, 'Code index changed during extraction');
    if (previous?.revision === revision) {
      if (edits.size) throw new IndexError(409, 'Revision contents cannot change');
      if (!scip?.length) return previous;
    }
    const staged = (path: string) => texts.get(path) ?? previous?.source(path);
    const graph = resolveGraph(catalog(prior, edits, false), prior, edits, staged, false);
    let proof: Proof | undefined;
    if (scip?.length) {
      try { proof = compileEvidence(graph, scip); }
      catch { throw new IndexError(422, 'Unable to bind SCIP artifact'); }
    }
    // Late compiler evidence republishes the same revision. Its timestamp
    // also identifies the edition used to assemble consecutive map pages.
    const version = { revision, indexedAt: Math.max(Date.now(), (previous?.indexedAt ?? 0) + 1) };
    const seq = this.generation + 1;
    const view = this.view(version, graph, this.sourceAt(seq), proof);
    // No await inside the transaction. Neither readers nor the in-memory head
    // observe partially rewritten rows if parsing, binding or a write fails.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM revisions').get()!.seq !== this.generation) {
        throw new IndexError(409, 'Code index changed during extraction');
      }
      const retire = this.db.prepare('UPDATE files SET until = ? WHERE path = ? AND until IS NULL');
      const insert = this.db.prepare('INSERT INTO files(path, since, analysis, body) VALUES (?, ?, ?, ?)');
      for (const [path, unit] of edits) {
        if (previous?.files.has(path)) retire.run(seq, path);
        if (unit) insert.run(path, seq, JSON.stringify(unit), Buffer.from(texts.get(path)!));
      }
      this.db.prepare('DELETE FROM revisions WHERE revision = ?').run(revision);
      this.db.prepare('INSERT INTO revisions(seq,revision,indexedAt,proof) VALUES (?,?,?,?)')
        .run(seq, revision, version.indexedAt, proof ? JSON.stringify(proof) : null);
      this.db.exec(`
        DELETE FROM revisions WHERE seq NOT IN (SELECT seq FROM revisions ORDER BY seq DESC LIMIT 10);
        DELETE FROM files WHERE until IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM revisions WHERE seq >= files.since AND seq < files.until
        );
        COMMIT;
      `);
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
    this.generation = seq;
    this.head = view;
    this.historical = undefined;
    return view;
  }

  close(): void { if (this.db.isOpen) this.db.close(); }
}
