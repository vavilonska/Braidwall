import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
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

function privateDirectory(path: string, create: boolean) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isDirectory()) throw new Error('Missing or unsafe profile directory. Enroll first.');
  if (process.platform !== 'win32') chmodSync(path, 0o700);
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
    }`;
  execFileSync(join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], {
      cwd: system32, windowsHide: true, stdio: 'ignore',
      env: { SystemRoot: system, BW_PROFILE_ROOT: root, TEMP: process.env.TEMP, USERPROFILE: process.env.USERPROFILE },
    });
}

function profilePath(name: string, create: boolean) {
  profileName.parse(name);
  const windows = process.platform === 'win32';
  const base = windows ? process.env.LOCALAPPDATA : process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  if (!base || !isAbsolute(base)) throw new Error('A local absolute configuration directory is required.');
  if (create) mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = join(base, 'braidwall');
  const directory = join(root, 'profiles');
  privateDirectory(root, create);
  privateDirectory(directory, create);
  if (windows && create) restrictWindows(root);
  // The filename also serializes case-only competitors on case-sensitive volumes.
  return join(directory, name.toLowerCase() + '.json');
}

export function readProfile(name: string): Profile {
  const path = profilePath(name, false);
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
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export async function enrollProfile<T>(name: string, enroll: () => Promise<{ profile: Profile; result: T }>) {
  const path = profilePath(name, true);
  const lock = path + '.lock';
  try { closeSync(openSync(lock, 'wx', 0o600)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Profile registration in progress.');
    throw error;
  }
  try {
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('Profile already exists (names may not differ only by case).');
    const { profile, result } = await enroll();
    writeJson(path, profileSchema.parse(profile));
    return result;
  } finally { rmSync(lock, { force: true }); }
}
