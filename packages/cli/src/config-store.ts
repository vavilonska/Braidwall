import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { id, profileName } from '@braidwall/shared';

export function origin(input: string): string {
  const url = URL.parse(input);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      !/^https?:\/\/[^\\/?#@\s]+\/?$/i.test(input) || url.href !== url.origin + '/') {
    throw new Error('Use a server origin (http[s]://host[:port]) without credentials, path, query or fragment.');
  }
  return url.origin;
}

export const projectIds = z.array(id).max(512).refine(ids => new Set(ids).size === ids.length, 'Duplicate project ID');

const profileSchema = z.strictObject({
  name: profileName, serverUrl: z.string().transform(origin), actorId: id,
  token: z.string().regex(/^bw_act_[A-Za-z0-9_-]+$/), projects: projectIds.min(1).nullable(),
});
type Profile = z.output<typeof profileSchema>;

type DirectoryMode = 'inspect' | 'create' | 'read';

function privateDirectory(path: string, mode: DirectoryMode) {
  if (mode === 'create') {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info && mode === 'inspect') return;
  if (!info?.isDirectory()) throw new Error('Missing or unsafe profile directory. Enroll first.');
  if (mode !== 'inspect' && process.platform !== 'win32') chmodSync(path, 0o700);
}

// Set an exact protected DACL, not an additive grant that leaves explicit third-party ACEs.
function restrictWindows(root: string) {
  const system = process.env.SystemRoot;
  if (!system || !isAbsolute(system)) throw new Error('Missing SystemRoot.');
  const system32 = join(system, 'System32');
  const script = `
    $ErrorActionPreference = 'Stop'
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    foreach ($path in @($env:BW_PROFILE_ROOT, [IO.Path]::Combine($env:BW_PROFILE_ROOT, 'profiles'))) {
      $acl = [Security.AccessControl.DirectorySecurity]::new()
      $acl.SetAccessRuleProtection($true, $false)
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
      [IO.Directory]::SetAccessControl($path, $acl)
      $check = [IO.Directory]::GetAccessControl($path)
      $rules = $check.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
      if (!$check.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value -or $rules[0].AccessControlType -ne 'Allow') {exit 1}
    }`;
  execFileSync(join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], {
      cwd: system32, windowsHide: true, stdio: 'ignore', timeout: 10_000,
      env: { SystemRoot: system, BW_PROFILE_ROOT: root, TEMP: process.env.TEMP, USERPROFILE: process.env.USERPROFILE },
    });
}

function profilePath(name: string, mode: DirectoryMode) {
  profileName.parse(name);
  const windows = process.platform === 'win32';
  const config = windows ? process.env.LOCALAPPDATA : process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  if (!config || !isAbsolute(config) || (windows && !/^[a-z]:[\\/]/i.test(config))) {
    throw new Error('A local absolute configuration directory is required.');
  }
  const base = resolve(config);
  // Reject links and junctions before mkdir or ACL changes, including in the configured base.
  for (let here = base; dirname(here) !== here; here = dirname(here)) {
    const info = lstatSync(here, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error('Unsafe configuration directory.');
  }
  if (mode === 'create') mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = join(base, 'braidwall');
  const directory = join(root, 'profiles');
  privateDirectory(root, mode);
  privateDirectory(directory, mode);
  if (windows && mode === 'create') restrictWindows(root);
  // The filename also serializes case-only competitors on case-sensitive volumes.
  return join(directory, name.toLowerCase() + '.json');
}

export function readProfile(name: string): Profile {
  const path = profilePath(name, 'read');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1) throw new Error('Missing or unsafe profile. Enroll first.');
  if (process.platform !== 'win32') chmodSync(path, 0o600);
  const profile = profileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  if (profile.name !== name) throw new Error('Profile name case does not match.');
  return profile;
}

export function writeJson(path: string, data: unknown) {
  writeAtomic(path, JSON.stringify(data, null, 2) + '\n');
}

export function writeAtomic(path: string, text: string) {
  publish(path, text, true);
}

function publish(path: string, text: string, replace: boolean) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  let moved = false;
  try {
    try {
      if (process.platform !== 'win32') fchmodSync(fd, 0o600);
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (replace) {
      renameSync(temp, path);
      moved = true;
    } else {
      // Atomic create-only publication; rename could replace an external profile.
      linkSync(temp, path);
    }
  } finally {
    if (!moved) unlinkSync(temp);
  }
}

function requireVacant(path: string) {
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('Profile already exists (names may not differ only by case).');
}

// No creation, permission changes or reservation while the user waits for approval or types a Join token.
export function preflightProfile(name: string) {
  const path = profilePath(name, 'inspect');
  requireVacant(path);
  if (lstatSync(path + '.lock', { throwIfNoEntry: false })) throw new Error('Profile registration in progress.');
}

export async function enrollProfile<T>(name: string, enroll: () => Promise<{ profile: Profile; result: T }>) {
  const path = profilePath(name, 'create');
  const lock = path + '.lock';
  let fd: number;
  try { fd = openSync(lock, 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Profile registration in progress.');
    throw error;
  }
  // A manually removed and recreated lock is not ours to release.
  const ownsLock = () => {
    const held = fstatSync(fd, { bigint: true });
    const current = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
    return current?.dev === held.dev && current.ino === held.ino;
  };
  try {
    requireVacant(path);
    const { profile, result } = await enroll();
    if (profilePath(name, 'inspect') !== path || !ownsLock()) throw new Error('Profile directory or lock changed.');
    publish(path, JSON.stringify(profileSchema.parse(profile), null, 2) + '\n', false);
    return result;
  } finally {
    try { if (ownsLock()) unlinkSync(lock); }
    finally { closeSync(fd); }
  }
}
