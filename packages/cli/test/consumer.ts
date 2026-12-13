import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';

export function consumer(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'braidwall consumer '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'empty project');
  const config = join(root, 'private local');
  mkdirSync(cwd);
  const entry = join(cwd, 'braidwall.mjs');
  copyFileSync(new URL('../dist/braidwall.mjs', import.meta.url), entry);
  assert.deepEqual(readdirSync(cwd), ['braidwall.mjs']);
  assert.equal(existsSync(join(root, 'node_modules')), false);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (/^(BRAIDWALL_|NODE_|NPM_|LOCALAPPDATA$|XDG_CONFIG_HOME$)/i.test(key)) delete env[key];
  Object.assign(env, { LOCALAPPDATA: config, XDG_CONFIG_HOME: config });

  function start(args: string[], extra?: NodeJS.ProcessEnv, directory = cwd) {
    return spawn(process.execPath, ['--no-global-search-paths', entry, ...args], {
      cwd: directory, env: { ...env, ...extra }, windowsHide: true, timeout: 20_000,
    });
  }

  interface Invocation { env?: NodeJS.ProcessEnv; stdin?: string; directory?: string }
  async function run(args: string[], { env, stdin, directory }: Invocation = {}) {
    const child = start(args, env, directory);
    const closed = once(child, 'close');
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin.end(stdin);
    const [code, signal] = await closed;
    assert.equal(signal, null, 'CLI terminated by signal or timeout');
    const output = stdout + stderr;
    assert.ok(!/bw_(act|key|join)_/.test(output), 'credential in CLI output');
    if (env?.BRAIDWALL_ADMIN_PASSWORD) assert.ok(!output.includes(env.BRAIDWALL_ADMIN_PASSWORD), 'password in CLI output');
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

  function verifyProfiles() {
    const folder = join(config, 'braidwall', 'profiles');
    const files = readdirSync(folder);
    assert.equal(files.length, 2);
    if (process.platform === 'win32') {
      const executable = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const script = `
        $ErrorActionPreference = 'Stop'
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $folder = [IO.DirectoryInfo]::new($env:BW_CHECK)
        if (!$folder.GetAccessControl().AreAccessRulesProtected) {exit 2}
        foreach ($file in @($folder) + $folder.GetFileSystemInfos()) {
          $acl = $file.GetAccessControl()
          $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
          if (!$rules.Count) {exit 3}
          foreach ($ace in $rules) {
            if ($ace.IdentityReference.Value -ne $sid -or $ace.AccessControlType -ne 'Allow') {exit 4}
          }
        }`;
      execFileSync(executable, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...env, BW_CHECK: folder }, windowsHide: true });
    } else {
      assert.equal(statSync(folder).mode & 0o777, 0o700);
      for (const file of files) assert.equal(statSync(join(folder, file)).mode & 0o777, 0o600);
    }
  }

  async function mcp<T>(args: string[], exercise: (rpc: (method: string, params: object) => Promise<T>) => Promise<void>) {
    const child = start(['mcp', ...args]);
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
      assert.ok(!/bw_(act|key|join)_/.test(stderr), 'credential in MCP diagnostics');
      assert.ok(!reply.done, `MCP exited before responding: ${stderr}`);
      assert.ok(!/bw_(act|key|join)_/.test(reply.value), 'MCP leaked credentials');
      const response = JSON.parse(reply.value);
      assert.equal(response.jsonrpc, '2.0');
      assert.equal(response.id, id);
      assert.equal(response.error, undefined);
      return response.result;
    }
    try {
      const init = await rpc('initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'isolated-consumer', version: '1' },
      });
      assert.equal(init.serverInfo.version, '1.0.0');
      assert.ok(init.capabilities.tools);
      send('notifications/initialized', {});
      await exercise(rpc);
      child.stdin.end();
      assert.ok((await lines.next()).done, 'non-protocol output after final reply');
      const [code] = await closed;
      assert.equal(code, 0, stderr);
      assert.ok(!/bw_(act|key|join)_/.test(stderr), 'credential in MCP diagnostics');
    } finally {
      if (child.exitCode === null) child.kill();
      await closed;
    }
  }
  return { root, cwd, run, ok, reject, verifyProfiles, mcp };
}
