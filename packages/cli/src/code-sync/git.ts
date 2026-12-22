import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { codePath, maxJsonBytes, revisionId } from '@braidwall/shared';
import { eligible, info, metadata, outside } from './files.ts';

const run = promisify(execFile);
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false });

export function gitRoot(root: string) {
  const git = exists(join(root, '.git'));
  if (git?.isDirectory()) return true;
  if (git) throw new Error('Code sync requires an ordinary checkout, not a linked Git directory.');
  for (let parent = dirname(root); parent !== dirname(parent); parent = dirname(parent)) {
    if (exists(join(parent, '.git')) || exists(join(parent, '.braidwall.json'))) {
      throw new Error('Run code sync from the bound repository root, not a subdirectory.');
    }
  }
  return false;
}

// Resolve only local refs. Never let a checkout choose a Git directory or load
// repository config (including include.path, filters, hooks and fsmonitor).
export async function head(root: string) {
  const git = join(root, '.git');
  if (exists(join(git, 'commondir'))) throw new Error('Linked Git directories are not supported.');
  const raw = (await metadata(join(git, 'HEAD'), 4096)).trim();
  if (!raw.startsWith('ref: ')) return revisionId.parse(raw);
  const ref = codePath.parse(raw.slice(5));
  if (!ref.startsWith('refs/heads/')) throw new Error('Unsupported Git HEAD.');
  const loose = join(git, ref);
  if (exists(loose)) return revisionId.parse((await metadata(loose, 4096)).trim());
  const packed = join(git, 'packed-refs');
  if (exists(packed)) {
    for (const line of (await metadata(packed, maxJsonBytes)).split('\n')) {
      if (line.endsWith(` ${ref}`)) return revisionId.parse(line.slice(0, line.indexOf(' ')));
    }
  }
  throw new Error('No local Git commit for HEAD.');
}

// Git reads the real index and objects, but its *own* directory and home are
// empty. Even a racy index entry cannot invoke a checkout's clean filter.
async function plumbing(root: string, revision: string, args: string[]) {
  const git = join(root, '.git');
  const index = join(git, 'index');
  const objects = join(git, 'objects');
  if (!info(index, Number.MAX_SAFE_INTEGER) || !exists(objects)?.isDirectory() || relative(objects, realpathSync.native(objects))) {
    throw new Error('Missing or unsafe Git index or objects directory.');
  }
  const objectInfo = join(objects, 'info');
  const objectInfoStat = exists(objectInfo);
  if (objectInfoStat && (!objectInfoStat.isDirectory() || exists(join(objectInfo, 'alternates')))) {
    throw new Error('External Git object stores are not supported.');
  }
  const base = realpathSync.native(tmpdir());
  if (!outside(root, base)) throw new Error('Git metadata checks require a temporary directory outside the repository.');
  const dir = mkdtempSync(join(base, 'braidwall-git-'));
  try {
    mkdirSync(join(dir, 'refs'));
    mkdirSync(join(dir, 'objects'));
    writeFileSync(join(dir, 'HEAD'), `${revision}\n`);
    if (revision.length === 64) writeFileSync(join(dir, 'config'), '[core]\nrepositoryFormatVersion = 1\n[extensions]\nobjectFormat = sha256\n');
    const env = {
      PATH: process.env.PATH?.split(delimiter).filter(p => isAbsolute(p) && outside(root, p)).join(delimiter),
      SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: dir,
      GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
      GIT_DIR: dir, GIT_WORK_TREE: root, GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects,
    };
    const { stdout } = await run('git', ['--no-pager', '-C', root, ...args], {
      cwd: dir, env, windowsHide: true, encoding: 'buffer', timeout: 10_000, maxBuffer: 64 * 1024 * 1024,
    }).catch(() => { throw new Error('Could not inspect the local Git checkout safely.'); });
    if (!isUtf8(stdout)) throw new Error('Non-UTF-8 Git paths are not supported.');
    return stdout.toString('utf8');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function trackedFiles(root: string, revision: string) {
  const files = new Set<string>();
  const entries = await plumbing(root, revision, ['ls-files', '--stage', '-t', '-z']);
  for (const entry of entries.split('\0')) {
    if (!entry) continue;
    const match = /^H (\d+) [0-9a-f]+ 0\t([\s\S]+)$/.exec(entry);
    if (!match) throw new Error('Resolve Git conflicts or sparse checkout before code sync.');
    if ((match[1] === '100644' || match[1] === '100755') && eligible(match[2])) files.add(match[2]);
  }
  return files;
}

export async function changedPaths(root: string, revision: string, deletedOnly = false) {
  const args = ['diff-index', '--name-only', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=all'];
  if (deletedOnly) args.push('--diff-filter=D');
  const changes = await plumbing(root, revision, [...args, revision, '--']);
  return new Set(changes.split('\0').filter(eligible));
}
