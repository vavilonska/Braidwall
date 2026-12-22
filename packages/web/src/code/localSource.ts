import ignore from 'ignore';
import {
  ignoredByRules, isSyncPath, isSyncSource, maxCodeFileBytes, maxJsonBytes,
  type CodeIgnoreRule, type CodeStatus, type CodeSync,
} from '@braidwall/shared';

export class LocalUploadError extends Error {}
export interface LocalTarget { projectId: string; origin: string; status: CodeStatus }
export type Progress = (note: string) => void;
export const maxFiles = 50_000;
export const maxStagedBytes = 128 * 1024 * 1024;
const encoder = new TextEncoder();
// The CLI and indexer hash the original bytes, including any UTF-8 BOM.
const decoder = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true });
const changed = '本地文件已变化或无法读取，请重新选择目录。';
const invalidDirectory = '请选择单个项目根目录，不能混用目录或包含不安全的路径。';
const invalidMetadata = '无法安全读取目录中的 .gitignore 或 .braidwall.json，请检查大小和 UTF-8 编码。';
const invalidBinding = '所选目录的 .braidwall.json 与当前站点或项目不符，请检查绑定。';

interface Candidate { path: string; file: File }
interface Fingerprint { file: File; hash: string }

// A FileList is a flat snapshot. Only File objects from the picker can grant
// read access; neither a server response nor an ignore rule can add a file.
function directory(selection: Iterable<File>) {
  const candidates: Candidate[] = [];
  const excluded = new Set<string>();
  const ignores = new Map<string, File>();
  let root = '', total = 0, binding: File | undefined;
  for (const file of selection) {
    const raw = file.webkitRelativePath;
    const slash = raw.indexOf('/');
    if (slash < 1 || !raw.isWellFormed() || /[\\:\x00-\x1f\x7f]|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(raw)
        || !file.name || raw.slice(raw.lastIndexOf('/') + 1) !== file.name) throw new LocalUploadError(invalidDirectory);
    root ||= raw.slice(0, slash);
    if (raw.slice(0, slash) !== root) throw new LocalUploadError(invalidDirectory);
    total++;
    const path = raw.slice(slash + 1);
    // A nested repository may present .git as a file or as a directory.
    const boundary = /(?:^|\/)\.(?:git|braidwall\.json)(?:\/|$)/i.exec(path);
    if (boundary) {
      if (boundary.index) excluded.add(path.slice(0, boundary.index + 1));
      else if (path.toLowerCase() === '.braidwall.json') {
        if (binding) throw new LocalUploadError(invalidDirectory);
        binding = file;
      }
    } else if (file.name.toLowerCase() === '.gitignore') {
      const prefix = path.slice(0, -file.name.length);
      if (ignores.has(prefix)) throw new LocalUploadError(invalidDirectory);
      ignores.set(prefix, file);
    } else if (file.size <= maxCodeFileBytes && isSyncPath(path)) {
      candidates.push({ path, file });
    }
  }
  candidates.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { candidates, excluded, ignores, binding, root, total };
}

function checkBinding(text: string, { projectId, origin }: LocalTarget) {
  let hints;
  try { hints = JSON.parse(text); } catch { throw new LocalUploadError(invalidBinding); }
  if (!hints || typeof hints !== 'object' || Array.isArray(hints)
      || (hints.projectId !== undefined && hints.projectId !== projectId)
      || (hints.serverUrl !== undefined && (typeof hints.serverUrl !== 'string'
        || !/^https?:\/\/[^\\/?#@\s]+\/?$/i.test(hints.serverUrl) || URL.parse(hints.serverUrl)?.origin !== origin))) {
    throw new LocalUploadError(invalidBinding);
  }
}

async function digest(data: BufferSource) {
  const hash = await crypto.subtle.digest('SHA-256', data);
  let value = '';
  for (const byte of new Uint8Array(hash)) value += byte.toString(16).padStart(2, '0');
  return value;
}

async function readFile(file: File, signal: AbortSignal) {
  signal.throwIfAborted();
  let bytes;
  try { bytes = await file.arrayBuffer(); } catch { throw new LocalUploadError(changed); }
  signal.throwIfAborted();
  if (bytes.byteLength !== file.size) throw new LocalUploadError(changed);
  return bytes;
}

export async function verifiedBytes(file: File, hash: string, signal: AbortSignal) {
  const data = await readFile(file, signal);
  if (await digest(data) !== hash) throw new LocalUploadError(changed);
  return data;
}

export function jsonBytes(value: object) {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

export async function scanLocal(selection: Iterable<File>, target: LocalTarget, signal: AbortSignal, progress?: Progress) {
  if (!globalThis.crypto?.subtle) throw new LocalUploadError('请在 HTTPS 或本机安全环境中打开看板，再选择目录。');
  const { root, total, binding, ignores, excluded, candidates } = directory(selection);
  const metadata: Fingerprint[] = [];
  async function rulesText(file: File, limit: number) {
    if (file.size > limit) throw new LocalUploadError(invalidMetadata);
    const data = await readFile(file, signal);
    let text;
    try { text = decoder.decode(data); } catch { throw new LocalUploadError(invalidMetadata); }
    if (text.includes('\0')) throw new LocalUploadError(invalidMetadata);
    metadata.push({ file, hash:await digest(data) });
    return text;
  }
  if (binding) checkBinding(await rulesText(binding, 16_384), target);

  const { repositoryId, revision:base } = target.status;
  const plan: Extract<CodeSync, { action:'plan' }> = { action:'plan', repositoryId, base, files:[] };
  const files = new Map<string, File>();
  const names = new Set<string>();
  let size = jsonBytes(plan), bytes = 0, cursor = 0;
  const group: Candidate[] = [];
  async function scanGroup() {
    const hashes = await Promise.all(group.map(async ({ file }) => {
      const data = await readFile(file, signal);
      let text;
      try { text = decoder.decode(data); } catch { return; }
      if (isSyncSource(text)) return digest(data);
    }));
    for (const [index, hash] of hashes.entries()) {
      if (!hash) continue;
      const { path, file } = group[index];
      const key = path.normalize('NFC').toLowerCase();
      if (names.has(key)) throw new LocalUploadError('目录中存在大小写或 Unicode 规范化后重复的源码路径。');
      names.add(key);
      if (names.size > maxFiles) throw new LocalUploadError('源码清单不能超过 50,000 个文件。');
      const item = { path, hash };
      size += jsonBytes(item) + (files.size ? 1 : 0);
      if (size >= maxJsonBytes) throw new LocalUploadError('源码清单必须小于 8 MiB。');
      bytes += file.size;
      if (!base && bytes > maxStagedBytes) throw new LocalUploadError('首次发布的源码不能超过 128 MiB。');
      files.set(path, file);
      plan.files.push(item);
    }
    group.length = 0;
    if (cursor % 256 === 0) progress?.(`正在筛选源码… ${cursor} / ${candidates.length}`);
  }

  // Walk sorted prefixes as directories, retaining only the current stack of
  // matchers. Never read a nested ignore file through an excluded parent.
  const rules: CodeIgnoreRule[] = [];
  async function visit(prefix: string) {
    const local = ignores.get(prefix);
    if (local) {
      const text = await rulesText(local, maxCodeFileBytes);
      rules.push({ prefix, matcher:ignore({ ignorecase:!navigator.platform.startsWith('Linux') }).add(text) });
    }
    while (cursor < candidates.length && candidates[cursor].path.startsWith(prefix)) {
      const entry = candidates[cursor];
      const slash = entry.path.indexOf('/', prefix.length);
      if (slash !== -1) {
        const dir = entry.path.slice(0, slash + 1);
        if (excluded.has(dir) || ignoredByRules(rules, dir)) {
          do { cursor++; } while (cursor < candidates.length && candidates[cursor].path.startsWith(dir));
        } else await visit(dir);
      } else {
        cursor++;
        if (!ignoredByRules(rules, entry.path)) group.push(entry);
        if (group.length === 8) await scanGroup();
      }
    }
    if (local) rules.pop();
  }
  await visit('');
  if (group.length) await scanGroup();
  if (!files.size) throw new LocalUploadError('没有符合条件的源码。为避免清空共享索引，不能发布空目录。');

  // The local revision is the digest of sorted path + NUL + content hash.
  // Its input is smaller than the bounded JSON manifest, even for UTF-8 paths.
  const tree = new Uint8Array(size);
  let length = 0;
  for (const item of plan.files) {
    length += encoder.encodeInto(`${item.path}\0${item.hash}`, tree.subarray(length)).written;
  }
  const revision = await digest(tree.subarray(0, length));
  return { root, total, files, metadata, plan, bytes, revision };
}

export function decodeSource(data: ArrayBuffer) { return decoder.decode(data); }
