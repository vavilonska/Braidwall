import { execFile, spawn, spawnSync, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import { hash } from 'node:crypto';
import { isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { readUsage, type Turn } from './map-usage.ts';

interface Client { executable: string; model: string; version: string }
interface MapTarget { entry: string; config: string; project: string; revision: string }
type Failure = 'not_authorized' | 'spawn' | 'timeout' | 'cancelled' | 'exit' | 'stream' | 'protocol' | 'usage'
  | 'empty_answer' | 'forbidden' | 'environment';

// Preserve the CLI's ordinary login and system policy locations, not API keys,
// agent credentials, shell startup overrides or the parent test environment.
export function loginEnvironment(source: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['HOME', 'USERPROFILE', 'CODEX_HOME', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'PATH',
    'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'ProgramFiles', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL']) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}

const flags = ['--json', '--ephemeral', '--ignore-user-config'];
const qualified = new WeakMap<Client, string>();

export function supportsExec(help: string) {
  return [...flags, '--sandbox', '--skip-git-repo-check', '-C', '-m', '-c'].every(flag =>
    new RegExp(`(?:^|[\\s,])${flag}(?=[\\s,=]|$)`).test(help)) && /\bread-only\b/.test(help) && /\bstdin\b/i.test(help);
}

function authorized(executable: string, model: string) {
  return process.env.BW_MAP_EVAL_LIVE === '1' && process.env.BW_MAP_EVAL_REVIEW === undefined
    && process.env.BW_MAP_EVAL_CODEX === executable && process.env.BW_MAP_EVAL_MODEL === model;
}

export function codex(root: string): Client | undefined {
  const { BW_MAP_EVAL_CODEX: executable, BW_MAP_EVAL_MODEL: model } = process.env;
  if (!executable || !model || !authorized(executable, model) || !isAbsolute(root) || !isAbsolute(executable)
    || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(executable)) || !/^[a-z0-9][a-z0-9._/-]{0,127}$/i.test(model)) return;
  const env = loginEnvironment(process.env);
  function probe(args: string[]) {
    const result = spawnSync(executable!, args, { cwd: root, env, windowsHide: true, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, killSignal: 'SIGKILL' });
    return result.status === 0 && !result.error ? result.stdout.trim() : '';
  }
  const version = probe(['--version']);
  if (!/^codex-cli \d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/i.test(version) || !supportsExec(probe(['exec', '--help']))) return;
  const client = Object.freeze({ executable, model, version });
  qualified.set(client, root);
  return client;
}

// JSON string literals and string arrays are valid TOML basic values once DEL is escaped.
function toml(value: string | string[]) {
  return JSON.stringify(value).replaceAll('\x7f', '\\u007f');
}

export function turnArgs(root: string, model: string, map?: MapTarget) {
  const args = ['exec', ...flags, '--sandbox', 'read-only', '--skip-git-repo-check', '-C', root, '-m', model,
    '-c', 'model_reasoning_effort="medium"', '-c', 'web_search="disabled"'];
  if (map) {
    const config = toml(map.config);
    for (const setting of [
      `command=${toml(process.execPath)}`, `args=${toml([map.entry, 'mcp', '--profile', 'work', '--project', map.project])}`,
      `cwd=${toml(root)}`, `env={LOCALAPPDATA=${config},XDG_CONFIG_HOME=${config}}`, 'required=true',
      'enabled_tools=["code_explore","code_status"]',
    ]) args.push('-c', `mcp_servers.braidwall.${setting}`);
  }
  args.push('-');
  return args;
}

type Local = 'search' | 'read' | 'lsp' | 'other' | 'unknown';
interface Diagnostic {
  kind: Local | 'explore' | 'status'; ok: boolean | null; tokens: number | null;
  after?: number | null; fallbackFor?: number | null;
  outcome?: 'hit' | 'miss' | 'unconfirmed' | null; bodyTokens?: number | null;
  truncated?: boolean | null; stale?: boolean | null; localWarning?: boolean | null;
}

// This is a conservative audit of public command events, not a replacement for
// the read-only sandbox. Accept simple local reads and pipelines, not scripts.
function localCommand(raw: unknown, root: string): Local | undefined {
  if (typeof raw !== 'string') return;
  const command = raw.trim();
  const wrapper = /^(?:"[^"]*[\\/]|\S*[\\/]|"?)(?:powershell|pwsh|bash|zsh|sh)(?:\.exe)?"?\s+(?:-(?:noprofile|nologo|noninteractive)\s+)*-(?:command|lc|c)\s+/i.exec(command);
  let body = command.slice(wrapper?.[0].length ?? 0);
  if (wrapper && /^(['"])[\s\S]*\1$/.test(body)) body = body.slice(1, -1).replaceAll("'\\''", "'").replaceAll('\\"', '"');
  if (/[`\0]|%\w+%/.test(body)) return;
  let kind: Local | undefined;
  let stage: string[] = [];
  function accept() {
    const name = stage.shift()?.toLowerCase().replace(/\.exe$/, '');
    if (!name) return false;
    let action: Local;
    if (/^(rg|grep|find|select-string)$/.test(name)) action = 'search';
    else if (/^(cat|sed|get-content)$/.test(name)) action = 'read';
    else if (name === 'lsp') action = 'lsp';
    else if (/^(ls|dir|pwd|wc|nl|head|tail|cut|get-childitem|get-item|get-location|test-path|select-object|measure-object)$/.test(name)) action = 'other';
    else return false;
    if (name === 'sed' && !(stage[0] === '-n' && /^\d+(?:,(?:\d+|\$))?p(?:;\s*\d+(?:,(?:\d+|\$))?p)*$/.test(stage[1])
      && stage.slice(2).every(arg => !arg.startsWith('-')))) return false;
    if (stage.some(arg => /^(?:--(?:pre|hostname-bin)(?:=|$)|-(?:delete|exec(?:dir)?|ok(?:dir)?|fprint.*|fls)$)/i.test(arg))) return false;
    if (stage.some(arg => /^(?:--hidden(?:=|$)|-[a-z]*u[a-z]*u|-(?:force|hidden)$)/i.test(arg))) return false;
    const scoped = stage.some(arg => /^(?:\.[\\/])?packages(?:[\\/]|$)/i.test(arg));
    if (!scoped && (name === 'find' || name === 'grep' && stage.some(arg => /^-(?:-[^ ]*recur|[a-z]*r)/i.test(arg))
      || stage.some(arg => /^-recurse$/i.test(arg)))) return false;
    kind = kind ? 'unknown' : action;
    stage = [];
    return true;
  }
  for (const part of body.match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s'";&|<>])+|&&|\|\|?|;|\r?\n|\S/g) ?? []) {
    if (/^(?:&&|\|\|?|;|\r?\n)$/.test(part)) {
      if (!accept()) return;
      continue;
    }
    if (/^[&<>"']$/.test(part) || (!part.startsWith("'") && /\$[({\w]/.test(part))) return;
    const arg = part.replace(/['"]/g, '');
    const path = isAbsolute(arg) ? relative(root, arg) : arg;
    if (isAbsolute(path) || /(?:^|[=:\\/])(?:\.\.|~|\.braidwall\.json)(?:[\\/]|$)|^[a-z]+:|^\\\\/i.test(path)
      || /^(?:\.[\\/])?\.[*?[]/.test(path) || /^(?:\.[\\/])?\*(?:\.json)?$/i.test(path)) return;
    stage.push(arg);
  }
  return accept() ? kind : undefined;
}

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
}
function parse(text: unknown) {
  if (typeof text !== 'string') return;
  try { return fields(JSON.parse(text)); } catch { return; }
}
const plainText = { disallowedSpecial: new Set<string>() };
function tokens(output: unknown) {
  return typeof output === 'string' ? countTokens(output, plainText) : null;
}

/** One process only. Retain anonymous measurements, the latest receipt for
 * matching (never serialized), and the final answer, not the JSONL stream. */
export class TurnEvents {
  #root: string;
  #role: string;
  #revision?: string;
  #client: Pick<Client, 'version' | 'model'>;
  #failure?: Failure;
  #answer = '';
  #usage?: Pick<Turn, 'input' | 'cached' | 'output'>;
  #started = false;
  #terminal = false;
  #ids = new Set<string>();
  #pending = new Map<string, number | null>();
  #entries: Diagnostic[] = [];
  #explores = 0;
  #after: number | null = null;
  #receipt?: { digest: string; position: number };
  #receiptDigests = new Set<string>();

  constructor(client: Pick<Client, 'version' | 'model'>, root: string, role: string, revision?: string) {
    this.#client = client;
    this.#root = root;
    this.#role = role;
    this.#revision = revision;
  }

  fail(reason: Failure) { return this.#failure ??= reason; }

  line(line: string): Failure | undefined {
    const event = parse(line);
    if (!event) return this.fail('protocol');
    if (event.model !== undefined && event.model !== this.#client.model) this.fail('environment');
    if (event.type === 'turn.completed' || event.type === 'turn.failed') {
      if (this.#terminal) {
        this.#usage = undefined;
        return this.fail('usage');
      }
      this.#terminal = true;
      try { this.#usage = readUsage([event]); } catch { return this.fail('usage'); }
      return this.#failure;
    }
    if (this.#failure) return this.#failure;
    if (this.#terminal) return this.fail('protocol');
    if (event.type === 'thread.started' && !this.#started) return;
    if (event.type === 'turn.started' && !this.#started) {
      this.#started = true;
      return;
    }
    const item = fields(event.item);
    const completed = event.type === 'item.completed';
    if (!item || !(completed || event.type === 'item.started' || event.type === 'item.updated')) return this.fail('protocol');
    if (item.type === 'reasoning' || item.type === 'todo_list') return;
    if (item.type === 'agent_message') {
      if (completed) this.#answer = typeof item.text === 'string' && (!item.phase || item.phase === 'final_answer') ? item.text.trim() : '';
      return;
    }
    if (this.#role === 'summary') return this.fail('forbidden');
    let kind: Diagnostic['kind'] | undefined;
    if (item.type === 'command_execution') kind = localCommand(item.command, this.#root);
    if (item.type === 'mcp_tool_call' && this.#revision && item.server === 'braidwall') {
      if (item.tool === 'code_explore') kind = 'explore';
      if (item.tool === 'code_status') kind = 'status';
    }
    if (!kind) return this.fail('forbidden');
    if (typeof item.id !== 'string' || !item.id) return this.fail('protocol');
    if (this.#ids.has(item.id)) return;
    this.#answer = '';
    if (kind === 'explore' || kind === 'status') this.#after = null;
    if (!completed) {
      if (!this.#pending.has(item.id)) this.#pending.set(item.id, this.#after);
      return;
    }
    this.#ids.add(item.id);
    const after = this.#pending.has(item.id) && this.#pending.get(item.id) !== this.#after ? null : this.#after;
    this.#pending.delete(item.id);
    const ok = item.status === 'failed' || item.error != null ? false : item.status === 'completed' ? true : null;
    if (kind === 'explore' || kind === 'status') return this.#map(item, kind, ok);
    const exit = item.exit_code;
    this.#entries.push({ kind, after, ok: typeof exit === 'number' ? exit === 0 && ok !== false : ok,
      tokens: tokens(item.aggregated_output) });
  }

  #map(item: Fields, kind: 'explore' | 'status', ok: boolean | null) {
    const result = fields(item.result);
    const content = result?.content;
    const text = Array.isArray(content) && content.length === 1 ? fields(content[0])?.text : fields(item.error)?.message;
    const body = parse(text) ?? fields(result?.structured_content);
    if (result?.isError || result?.is_error || (!body && typeof text === 'string')) ok = false;
    const entry: Diagnostic = { kind, ok, tokens: tokens(text) };
    this.#entries.push(entry);
    if (kind === 'explore') {
      this.#explores++;
      this.#after = this.#entries.length;
      const args = fields(item.arguments) ?? parse(item.arguments);
      entry.fallbackFor = this.#receipt && typeof args?.fallbackFor === 'string'
        && this.#receipt.digest === hash('sha256', args.fallbackFor) ? this.#receipt.position : null;
      this.#receipt = undefined;
      if (typeof body?.receipt === 'string' && /^[\w-]{16}$/.test(body.receipt)) {
        const digest = hash('sha256', body.receipt);
        this.#receipt = { digest, position: this.#after };
        this.#receiptDigests.add(digest);
      }
      const outcome = body?.outcome;
      entry.outcome = outcome === 'hit' || outcome === 'miss' || outcome === 'unconfirmed' ? outcome : null;
      entry.bodyTokens = typeof body?.tokens === 'number' && Number.isSafeInteger(body.tokens) && body.tokens >= 0 ? body.tokens : null;
      entry.truncated = typeof body?.truncated === 'boolean' ? body.truncated : null;
      entry.stale = typeof body?.stale === 'boolean' ? body.stale : null;
      entry.localWarning = body ? Boolean(body.localWarning) : null;
    }
    if (!body && typeof text === 'string' && /^HTTP (401|403)\b/.test(text)) return this.fail('forbidden');
    if (body && ((body.revision !== undefined && body.revision !== this.#revision) || body.workspace != null
      || body.workspaceRevision != null || (kind === 'status' && body.state !== undefined && body.state !== 'ready'))) {
      return this.fail('environment');
    }
  }

  finish(ms: number): { turn: Turn; answer: string } {
    // An echoed receipt is neither a handoff nor an answer. Check earlier
    // receipts too, without retaining their raw values or exporting fingerprints.
    if (this.#receiptDigests.size) for (const [, token] of this.#answer.matchAll(/(?=([\w-]{16}))/g)) {
      if (!this.#receiptDigests.has(hash('sha256', token))) continue;
      this.fail('forbidden');
      break;
    }
    const failure = this.#failure ?? (!this.#usage ? 'usage' : !this.#answer ? 'empty_answer' : undefined);
    const { model, version } = this.#client;
    return { turn: { role: this.#role, model, version, ms,
      tools: failure === 'protocol' || this.#pending.size || (!this.#terminal && !this.#ids.size) ? null : this.#ids.size,
      explores: this.#explores, diagnostics: this.#entries,
      ...(this.#usage ?? { input: null, cached: null, output: null }), ...(failure && { failure }) },
      answer: failure ? '' : this.#answer };
  }
}

// The CLI owns shell and stdio MCP descendants. Keep the POSIX group attached
// to our supervision and wait for Windows tree termination before returning.
async function terminate(child: ChildProcess, env: NodeJS.ProcessEnv) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      await promisify(execFile)(join(env.SystemRoot!, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
        { env, windowsHide: true, timeout: 5000 });
    } else process.kill(-child.pid, 'SIGKILL');
  } catch {
    // An exit can race the tree operation. ChildProcess.kill checks the original handle.
    child.kill('SIGKILL');
  }
}

export async function runTurn(client: Client, root: string, role: string, prompt: string, map?: MapTarget) {
  const events = new TurnEvents(client, root, role, map?.revision);
  if (qualified.get(client) !== root || !authorized(client.executable, client.model) || (role === 'summary' && map)) {
    events.fail('not_authorized');
    return events.finish(0);
  }
  const start = performance.now();
  const env = loginEnvironment(process.env);
  let child: ChildProcessByStdio<Writable, Readable, null>;
  try {
    child = spawn(client.executable, turnArgs(root, client.model, map), { env, cwd: root, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'ignore'] });
  } catch {
    events.fail('spawn');
    return events.finish(Math.round(performance.now() - start));
  }
  let stopping: Promise<void> | undefined;
  const stop = (reason: Failure) => {
    events.fail(reason);
    stopping ??= terminate(child, env);
  };
  const cancel = () => stop('cancelled');
  const timer = setTimeout(() => {
    stop('timeout');
    child.stdout.destroy();
    child.stdin.destroy();
  }, 180_000);
  const closed = Promise.withResolvers<number | null>();
  child.once('close', closed.resolve);
  child.on('error', () => stop('spawn'));
  child.stdin.on('error', () => stop('stream'));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('error', () => stop('stream'));
  lines.on('line', line => {
    const failure = events.line(line);
    if (failure) stop(failure);
  });
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    child.stdin.end(prompt);
    if (await closed.promise !== 0) events.fail('exit');
  } finally {
    clearTimeout(timer);
    lines.close();
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    await stopping;
  }
  return events.finish(Math.round(performance.now() - start));
}
