import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';

export function consumer(t: TestContext, bundle?: Uint8Array) {
  const root = mkdtempSync(join(tmpdir(), 'braidwall consumer '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'empty project');
  const config = join(root, 'private local');
  const profiles = join(config, 'braidwall', 'profiles');
  mkdirSync(cwd);
  const entry = join(cwd, 'braidwall.mjs');
  if (bundle) writeFileSync(entry, bundle);
  else copyFileSync(new URL('../dist/braidwall.mjs', import.meta.url), entry);
  assert.deepEqual(readdirSync(cwd), ['braidwall.mjs']);
  assert.equal(existsSync(join(root, 'node_modules')), false);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (/^(BRAIDWALL_|NODE_|NPM_|LOCALAPPDATA$|XDG_CONFIG_HOME$)/i.test(key)) delete env[key];
  Object.assign(env, {
    LOCALAPPDATA: config, APPDATA: config, XDG_CONFIG_HOME: config, HOME: root, USERPROFILE: root,
    TEMP: root, TMP: root, TMPDIR: root,
  });

  function start(args: string[], extra?: NodeJS.ProcessEnv, directory = cwd) {
    return spawn(process.execPath, ['--no-global-search-paths', entry, ...args], {
      cwd: directory, env: { ...env, ...extra }, windowsHide: true, timeout: 20_000,
    });
  }

  interface Invocation {
    env?: NodeJS.ProcessEnv; stdin?: string; directory?: string;
    onPrompt?: (line: string, child: ChildProcess) => Promise<void>;
  }
  async function run(args: string[], { env, stdin, directory, onPrompt }: Invocation = {}) {
    const child = start(args, env, directory);
    const closed = once(child, 'close');
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    const prompt = onPrompt && Promise.withResolvers<string>();
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr += chunk;
      if (prompt && stderr.includes('\n')) prompt.resolve(stderr.slice(0, stderr.indexOf('\n')));
    });
    child.stdin.end(stdin);
    if (prompt && onPrompt) {
      try {
        const first = await Promise.race([prompt.promise, closed.then(() => null)]);
        assert.ok(first, 'CLI exited before showing the verification code');
        await onPrompt(first, child);
      } catch (error) {
        child.kill();
        await closed;
        throw error;
      }
    }
    const [code, signal] = await closed;
    assert.equal(signal, null, 'CLI terminated by signal or timeout');
    const output = stdout + stderr;
    assert.ok(!/bw_(act|key|join|tv)_|bw_session=/i.test(output), 'credential in CLI output');
    for (const value of [env?.BRAIDWALL_ADMIN_PASSWORD, stdin?.trim()]) {
      if (value) assert.ok(!output.includes(value), 'secret in CLI output');
    }
    return { code, stdout, stderr };
  }

  async function ok<T>(args: string[], options?: Invocation): Promise<T> {
    const { code, stdout, stderr } = await run(args, options);
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout) as T;
  }

  async function reject(args: string[], options?: Invocation) {
    const { code, stdout, stderr } = await run(args, options);
    assert.notEqual(code, 0);
    assert.equal(stdout, '');
    assert.ok(stderr.trim());
    return stderr;
  }

  function verifyProfiles(expected = 2) {
    const files = readdirSync(profiles);
    assert.equal(files.length, expected);
    if (process.platform === 'win32') {
      const executable = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const script = `
        $ErrorActionPreference = 'Stop'
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $folder = [IO.DirectoryInfo]::new($env:BW_CHECK)
        if (!$folder.GetAccessControl().AreAccessRulesProtected -or !$folder.Parent.GetAccessControl().AreAccessRulesProtected) {exit 2}
        foreach ($file in @($folder.Parent, $folder) + $folder.GetFileSystemInfos()) {
          $acl = $file.GetAccessControl()
          $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
          if (!$rules.Count) {exit 3}
          foreach ($ace in $rules) {
            if ($ace.IdentityReference.Value -ne $sid -or $ace.AccessControlType -ne 'Allow') {exit 4}
          }
        }`;
      execFileSync(executable, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...env, BW_CHECK: profiles }, cwd, windowsHide: true });
    } else {
      assert.equal(statSync(join(profiles, '..')).mode & 0o777, 0o700);
      assert.equal(statSync(profiles).mode & 0o777, 0o700);
      for (const file of files) assert.equal(statSync(join(profiles, file)).mode & 0o777, 0o600);
    }
  }

  async function mcp<T>(args: string[], exercise: (rpc: (method: string, params: object) => Promise<T>,
    instructions: string | undefined) => Promise<void>, directory = cwd) {
    const child = start(['mcp', ...args], undefined, directory);
    const closed = once(child, 'close');
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    let nextId = 0;
    function send(method: string, params: object, id?: number) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }
    async function rpc(method: string, params: object) {
      const id = ++nextId;
      send(method, params, id);
      const reply = await lines.next();
      assert.ok(!/bw_(act|key|join|tv)_|bw_session=/i.test(stderr), 'credential in MCP diagnostics');
      assert.ok(!reply.done, `MCP exited before responding: ${stderr}`);
      assert.ok(!/bw_(act|key|join|tv)_|bw_session=/i.test(reply.value), 'MCP leaked credentials');
      const response = JSON.parse(reply.value);
      assert.equal(response.jsonrpc, '2.0');
      assert.equal(response.id, id);
      assert.equal(response.error, undefined);
      return response.result;
    }
    try {
      const init = await rpc('initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'isolated-consumer', version: '1' },
      }) as T & { capabilities: { tools: unknown }; instructions?: string };
      assert.ok(init.capabilities.tools);
      send('notifications/initialized', {});
      await exercise(rpc, init.instructions);
      child.stdin.end();
      assert.ok((await lines.next()).done, 'non-protocol output after final reply');
      const [code] = await closed;
      assert.equal(code, 0, stderr);
      assert.ok(!/bw_(act|key|join|tv)_|bw_session=/i.test(stderr), 'credential in MCP diagnostics');
    } finally {
      if (child.exitCode === null) child.kill();
      await closed;
    }
  }
  return { root, cwd, profiles, entry, config, run, ok, reject, verifyProfiles, mcp };
}
