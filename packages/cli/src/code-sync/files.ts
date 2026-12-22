import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants, lstatSync, readdirSync, realpathSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  ignoredByRules as ignored, isCodeFile, isSyncPath as eligible, isSyncSource as source, maxCodeFileBytes,
  type CodeIgnoreRule,
} from '@braidwall/shared';
import ignore from 'ignore';

export { eligible, source };

export function outside(root: string, path: string) {
  const rel = relative(root, path);
  return isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`);
}

export function sha256(data: string) {
  return createHash('sha256').update(data).digest('hex');
}

function stamp(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export interface FileInfo { size: number; stamp: string }
export function info(path: string, limit: number): FileInfo | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  if (!stat?.isFile() || stat.nlink !== 1n || stat.size > limit) return;
  return { size: Number(stat.size), stamp: stamp(stat) };
}

// Pin the file across the read. A newly substituted link, also in any parent
// directory, must not turn a planned path into authority to read something else.
export async function readText(path: string, expected: FileInfo) {
  const changed = new Error('File or directory changed during code sync.');
  if (relative(path, realpathSync.native(path))) throw changed;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    async function check() {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stamp(stat) !== expected.stamp) throw changed;
    }
    await check();
    const bytes = Buffer.allocUnsafe(expected.size);
    for (let n = 0; n < bytes.length;) {
      const { bytesRead } = await file.read(bytes, n, bytes.length - n);
      if (!bytesRead) throw changed;
      n += bytesRead;
    }
    await check();
    if (isUtf8(bytes) && !bytes.includes(0)) return bytes.toString('utf8');
  } finally { await file.close(); }
}

export async function metadata(path: string, limit: number) {
  const expected = info(path, limit);
  const value = expected && await readText(path, expected);
  if (value === undefined) throw new Error('Unsafe or invalid local metadata.');
  return value;
}

export interface SourceFile extends FileInfo { path: string }
// Only read ignore rules and stat candidates here. The same pass checks drift
// without opening source files. Git limits traversal to indexed paths (incl. -N).
export async function inventory(root: string, tracked?: Set<string>, removals?: Set<string>) {
  const files: SourceFile[] = [];
  const digest = createHash('sha256');
  const rules: CodeIgnoreRule[] = [];
  const deleted: string[] = [];
  const children = new Map<string, Set<string>>();
  for (const paths of [tracked, removals]) if (paths) for (const path of paths) {
    let prefix = '';
    for (const part of path.split('/')) {
      let names = children.get(prefix);
      if (!names) children.set(prefix, names = new Set());
      names.add(part);
      prefix += part + '/';
    }
  }
  // Git's D also includes removals from the index alone. Only a genuinely
  // absent, allowed path is a tombstone; never traverse a replacement link.
  function missing(path: string) {
    if (removals?.has(path) && !ignored(rules, path)) deleted.push(path);
    const names = children.get(path + '/');
    if (names) for (const name of names) missing(`${path}/${name}`);
  }
  async function visit(dir: string, prefix: string) {
    if (relative(dir, realpathSync.native(dir))) throw new Error('Unsafe source directory.');
    const entries = readdirSync(dir, { withFileTypes: true });
    if (prefix && entries.some(e => /^\.(git|braidwall\.json)$/i.test(e.name))) return;
    const ignorePath = join(dir, '.gitignore');
    const local = lstatSync(ignorePath, { throwIfNoEntry: false });
    if (local) {
      const text = await metadata(ignorePath, maxCodeFileBytes);
      rules.push({ prefix, matcher: ignore({ ignorecase: process.platform !== 'linux' }).add(text) });
    }
    const expected = children.get(prefix);
    if (expected) {
      for (const entry of entries) expected.delete(entry.name);
      if (expected.size) {
        const actual = new Set(entries.map(entry => entry.name.normalize().toLowerCase()));
        for (const name of expected) {
          if (actual.has(name.normalize().toLowerCase())) throw new Error('Resolve Git file or directory case mismatch before syncing.');
          if (removals) missing(prefix + name);
        }
      }
    }
    for (const entry of entries) {
      const path = prefix + entry.name;
      if (entry.isDirectory()) {
        if (tracked ? !children.has(path + '/') : !isCodeFile(`${path}/a.c`)) continue;
        if (!ignored(rules, path + '/')) await visit(join(dir, entry.name), path + '/');
      } else if (entry.isFile() && (tracked ? tracked.has(path) : eligible(path)) && !ignored(rules, path)) {
        const file = info(join(dir, entry.name), maxCodeFileBytes);
        if (file) files.push({ path, ...file });
      }
    }
    if (local) rules.pop();
  }
  await visit(root, '');
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  for (const file of files) digest.update(file.path).update('\0').update(file.stamp).update('\0');
  if (deleted.length > 50_000) throw new Error('Code sync exceeds 50,000 deletions.');
  deleted.sort();
  for (const path of deleted) digest.update('\x01').update(path).update('\0');
  return { files, deleted, stamp: digest.digest('hex') };
}
