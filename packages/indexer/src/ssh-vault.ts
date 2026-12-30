import { hash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  matchSshDefault, parseGitRemote, sshState, type SshAction, type SshMapping,
  type SshMaterial, type SshResult, type SshState,
} from '@braidwall/shared';
import { discoverHostKeys, generateDeployKey, testGitRepository } from './git/ssh.ts';
import { IndexError, type GitSource } from './model.ts';

const records = sshState.omit({ kind: true, origins: true });
type Records = Omit<SshState, 'kind' | 'origins'>;
type Host = Records['hosts'][number];
type Target = Pick<SshMapping, 'projectId' | 'remote'>;
type Active = () => Iterable<Target & { branch: string }>;
type Failure = Extract<SshResult, { kind: 'failure' }>;
const failure = (reason: Failure['reason']): Failure => ({ kind: 'failure', reason });
const changed = () => new IndexError(409, 'SSH settings changed');
const same = (a: Target, b: Target) => a.projectId === b.projectId && a.remote === b.remote;

function activeTarget(active: Active, target: Target) {
  for (const item of active()) if (same(item, target)) return item;
}

async function probe(source: GitSource, signal: AbortSignal, branch?: string) {
  const result = await testGitRepository(source, signal, branch);
  if (result && (branch === undefined || result.requestedFound)) return result.listing;
}

/** Only public metadata goes in SQLite. Immutable material files are prepared
 * before the single metadata commit. After a crash, the committed registry is
 * the authority for which generated files are still live. */
export class SshVault {
  private readonly db: DatabaseSync;
  private readonly dir: string;
  private readonly origins: () => string[];
  private readonly external: (target: Target) => boolean;
  private data: Records;
  private pending?: Promise<SshResult>;

  constructor(root: string, db: DatabaseSync, origins: () => string[], external: (target: Target) => boolean) {
    this.db = db;
    this.origins = origins;
    this.external = external;
    this.dir = resolve(root, 'ssh');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.dir).isDirectory()) throw new Error('Invalid SSH storage directory');
    chmodSync(this.dir, 0o700);
    db.exec('CREATE TABLE IF NOT EXISTS ssh (id INTEGER PRIMARY KEY CHECK (id=1), value TEXT NOT NULL) STRICT');
    const row = db.prepare('SELECT value FROM ssh WHERE id=1').get();
    this.data = row ? records.parse(JSON.parse(String(row.value))) : { version: 1, keys: [], hosts: [], mappings: [], defaults: [] };
    this.checkOrigins(origins());
    const keep = new Set(this.data.hosts.map(host => this.hostFile(host)));
    for (const key of this.data.keys) {
      keep.add(this.keyFile(key.active));
      if (key.pending) keep.add(this.keyFile(key.pending));
    }
    for (const entry of readdirSync(this.dir)) {
      if (!/^(?:[a-f0-9]{64}\.(?:key|hosts)|new-[a-f0-9-]{36}(?:\.pub)?)$/.test(entry)) continue;
      const file = join(this.dir, entry);
      if (!keep.has(file)) rmSync(file);
    }
  }

  get state(): SshState {
    return { ...this.data, kind: 'state', origins: this.origins().filter(origin => origin.startsWith('ssh://')) };
  }

  get busy(): boolean { return this.pending !== undefined; }

  get version() { return this.data.version; }

  checkOrigins(next: string[]) {
    if (this.data.hosts.some(host => !next.includes(host.origin)) ||
        (this.busy && this.origins().some(origin => !next.includes(origin)))) throw changed();
  }

  private keyFile(key: SshMaterial) { return join(this.dir, hash('sha256', key.publicKey) + '.key'); }
  private hostFile(host: Host) { return join(this.dir, hash('sha256', `${host.origin}\0${host.fingerprint}`) + '.hosts'); }

  private transport(remote: string, material: SshMaterial): GitSource | undefined {
    const { origin } = parseGitRemote(remote)!;
    const host = this.data.hosts.find(item => item.origin === origin);
    if (!host || !this.origins().includes(origin)) return;
    return { remote, branch: 'main', sshKeyFile: this.keyFile(material), knownHostsFile: this.hostFile(host) };
  }

  private mapping(target: Target) {
    return this.data.mappings.find(item => same(item, target)) ?? matchSshDefault(this.data.defaults, target.remote);
  }

  credentials(target: Target) {
    // BindingStore has already selected external credentials. Resolve once, before looking up any material.
    const mapping = this.mapping(target);
    if (!mapping) return;
    const key = this.data.keys.find(item => item.id === mapping.keyId);
    if (key) return this.transport(target.remote, key.active);
  }

  private save(changes: Partial<Records>) {
    const next = records.parse({ ...this.data, ...changes, version: this.data.version + 1 });
    this.db.prepare('INSERT OR REPLACE INTO ssh(id,value) VALUES(1,?)').run(JSON.stringify(next));
    this.data = next;
    return this.state;
  }

  // Do not queue a write behind a slow network operation: the caller may have
  // timed out by then. Reads, normal indexing and board operations stay live.
  async run(input: SshAction, active: Active): Promise<SshResult> {
    if (this.busy || input.expectedVersion !== this.data.version) throw changed();
    this.pending = this.apply(input, active);
    try { return await this.pending; }
    finally { this.pending = undefined; }
  }

  async idle() {
    if (this.pending) await Promise.allSettled([this.pending]);
  }

  private async generate(apply: (material: SshMaterial) => SshState) {
    const temporary = join(this.dir, 'new-' + randomUUID());
    const material = await generateDeployKey(temporary);
    const file = this.keyFile(material);
    renameSync(temporary, file);
    try { return apply(material); }
    catch (error) { rmSync(file, { force: true }); throw error; }
  }

  private changeDefault(input: Extract<SshAction, { action: 'setDefault' | 'removeDefault' }>, active: Active): SshResult {
    const { origin } = input;
    const { defaults, keys } = this.data;
    const current = defaults.find(rule => rule.origin === origin);
    const keyId = input.action === 'setDefault' ? input.keyId : current?.keyId;
    if (!keys.some(key => key.id === keyId)) throw changed();
    const next = defaults.filter(rule => rule.origin !== origin);
    if (input.action === 'setDefault') {
      const { action, expectedVersion, ...rule } = input;
      next.push(rule);
    }
    if (current) {
      for (const target of active()) {
        if (this.external(target)) continue;
        const mapping = this.mapping(target);
        if (!mapping || !('origin' in mapping) || mapping.origin !== origin) continue;
        if (matchSshDefault(next, target.remote)?.keyId !== current.keyId) return failure('inUse');
      }
    }
    return this.save({ defaults: next });
  }

  private async host(input: Extract<SshAction, { origin: string }>, active: Active): Promise<SshResult> {
    const { origin } = input;
    if (!this.origins().includes(origin)) return failure('notApproved');
    const current = this.data.hosts.find(host => host.origin === origin);
    if (input.action === 'setDefault' || input.action === 'removeDefault') {
      if (!current) return failure('notTrusted');
      return this.changeDefault(input, active);
    }
    const rest = this.data.hosts.filter(host => host.origin !== origin);
    if (input.action === 'forget') {
      if (!current) throw changed();
      if (this.data.defaults.some(rule => rule.origin === origin) ||
          this.data.mappings.some(mapping => parseGitRemote(mapping.remote)!.origin === origin)) return failure('inUse');
      const state = this.save({ hosts: rest });
      rmSync(this.hostFile(current), { force: true });
      return state;
    }
    const keys = await discoverHostKeys(origin);
    if (!keys.length) return failure('hostUnavailable');
    if (input.action !== 'trust') {
      return { kind: 'fingerprints', origin, fingerprints: keys.map(({ algorithm, fingerprint }) => ({ algorithm, fingerprint })) };
    }
    // A browser can confirm a fingerprint, never supply a known_hosts line.
    const match = keys.find(key => key.fingerprint === input.fingerprint);
    if (!match) return failure('fingerprintChanged');
    const host = { origin, algorithm: match.algorithm, fingerprint: match.fingerprint };
    const file = this.hostFile(host);
    const temp = join(this.dir, 'new-' + randomUUID());
    writeFileSync(temp, match.line + '\n', { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temp, file);
    const state = this.save({ hosts: [...rest, host] });
    if (current && current.fingerprint !== host.fingerprint) rmSync(this.hostFile(current), { force: true });
    return state;
  }

  private async apply(input: SshAction, active: Active): Promise<SshResult> {
    const { keys, mappings, defaults } = this.data;
    if ('origin' in input) return this.host(input, active);
    if (input.action === 'generate') {
      if (keys.length >= 128) return failure('limit');
      if (keys.some(key => key.name === input.name)) return failure('duplicate');
      return this.generate(active => this.save({ keys: [...keys, { id: randomUUID(), name: input.name, active }] }));
    }
    if (input.action === 'unmap') {
      if (!mappings.some(item => same(item, input))) throw changed();
      if (!this.external(input) && activeTarget(active, input)) return failure('inUse');
      return this.save({ mappings: mappings.filter(item => !same(item, input)) });
    }
    const key = keys.find(item => item.id === input.keyId);
    if (!key) throw changed();
    const replace = (active: SshMaterial, pending?: SshMaterial) => this.save({
      keys: keys.map(item => item === key ? { id: key.id, name: key.name, active, pending } : item),
    });
    switch (input.action) {
      case 'deleteKey': {
        if (defaults.some(rule => rule.keyId === key.id) || mappings.some(item => item.keyId === key.id)) return failure('inUse');
        const state = this.save({ keys: keys.filter(item => item !== key) });
        rmSync(this.keyFile(key.active), { force: true });
        if (key.pending) rmSync(this.keyFile(key.pending), { force: true });
        return state;
      }
      case 'prepareRotation':
        if (key.pending) throw changed();
        return this.generate(pending => replace(key.active, pending));
      case 'cancelRotation': {
        if (!key.pending) throw changed();
        const state = replace(key.active);
        rmSync(this.keyFile(key.pending), { force: true });
        return state;
      }
      case 'activateRotation': {
        const pending = key.pending;
        if (!pending) throw changed();
        const targets = new Map<string, { remote: string; branch?: string }>();
        for (const mapping of mappings) {
          if (mapping.keyId !== key.id) continue;
          if (this.external(mapping)) return failure('external');
          targets.set(mapping.remote, mapping);
        }
        for (const target of active()) {
          if (this.external(target) || this.mapping(target)?.keyId !== key.id) continue;
          // A branch check proves readability too, but not visibility of a different branch.
          targets.delete(target.remote);
          targets.set(`${target.remote}\0${target.branch}`, target);
        }
        const checks = [...targets.values()];
        const signal = AbortSignal.timeout(20_000);
        for (let i = 0; i < checks.length; i += 4) {
          const probes = checks.slice(i, i + 4).map(({ remote, branch }) => {
            const source = this.transport(remote, pending);
            return source && probe(source, signal, branch);
          });
          const results = await Promise.allSettled(probes);
          if (signal.aborted || results.some(result => result.status !== 'fulfilled' || !result.value)) return failure('connection');
        }
        const state = replace(pending);
        rmSync(this.keyFile(key.active), { force: true });
        return state;
      }
      case 'test':
      case 'map': {
        const { projectId, remote, keyId } = input;
        if (this.external(input)) return failure('external');
        if (!this.origins().includes(parseGitRemote(remote)!.origin)) return failure('notApproved');
        const source = this.transport(remote, key.active);
        if (!source) return failure('notTrusted');
        // Re-test at save time. A client test result is never authorization.
        const branch = input.action === 'map' ? activeTarget(active, input)?.branch : undefined;
        const result = await probe(source, AbortSignal.timeout(20_000), branch);
        if (!result) return failure('connection');
        if (input.action === 'test') return result;
        const rest = mappings.filter(item => !same(item, input));
        if (rest.length >= 512) return failure('limit');
        return this.save({ mappings: [...rest, { projectId, remote, keyId }] });
      }
    }
  }
}
