import assert from 'node:assert/strict';
import test from 'node:test';
import { encode } from 'gpt-tokenizer/encoding/o200k_base';
import { loginEnvironment, runTurn, supportsExec, turnArgs, TurnEvents } from './map-live.ts';

const root = 'C:\\fixture path\\project';
const client = { model: 'fixed-model', version: 'codex-cli 1.0.0' };
const map = { entry: 'C:\\cli\\a "b".mjs', config: 'C:\\profile\\a\nb', project: 'isolated', revision: 'a'.repeat(64) };
const end = JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 700, output_tokens: 50 } });
const answer = JSON.stringify({ type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: '位置:1' } });
const explore = { id: 'first', type: 'mcp_tool_call', server: 'braidwall', tool: 'code_explore', status: 'completed' };

function item(value: object, type = 'item.completed') {
  return JSON.stringify({ type, item: value });
}

test('live evaluator requires a qualified client and keeps stdin and MCP isolated', async () => {
  const help = '-C, --cd\n-m, --model\n-c, --config\n--sandbox [read-only]\n--json\n--ephemeral\n--ignore-user-config\n--skip-git-repo-check\nread from stdin';
  assert.equal(supportsExec(help), true);
  for (const flag of ['--json', '--ignore-user-config', '-C', 'read-only']) {
    assert.equal(supportsExec(help.replace(flag, flag === 'read-only' ? 'write' : `${flag}-unsupported`)), false);
  }
  const env = loginEnvironment({ PATH: 'trusted', CODEX_HOME: 'login', BRAIDWALL_TOKEN: 'local', OPENAI_API_KEY: 'model',
    CODEX_API_KEY: 'model', NODE_OPTIONS: '--require=external', BASH_ENV: 'external', BW_MAP_EVAL_LIVE: '1' });
  assert.deepEqual(env, { PATH: 'trusted', CODEX_HOME: 'login' });
  const unauthorized = await runTurn({ ...client, executable: '' }, root, 'solo', 'private');
  assert.equal(unauthorized.turn.failure, 'not_authorized');
  assert.equal(unauthorized.turn.input, null);
  const control = turnArgs(root, client.model);
  assert.deepEqual(control, ['exec', '--json', '--ephemeral', '--ignore-user-config', '--sandbox', 'read-only',
    '--skip-git-repo-check', '-C', root, '-m', client.model, '-c', 'model_reasoning_effort="medium"', '-c', 'web_search="disabled"', '-']);
  const enabled = turnArgs(root, client.model, map);
  assert.deepEqual(enabled.slice(0, control.length - 1), control.slice(0, -1));
  assert.equal(enabled.at(-1), '-');
  const settings = enabled.filter(arg => arg.startsWith('mcp_servers.braidwall.')).map(arg => arg.slice('mcp_servers.braidwall.'.length));
  assert.deepEqual(settings, [
    `command=${JSON.stringify(process.execPath)}`,
    `args=${JSON.stringify([map.entry, 'mcp', '--profile', 'work', '--project', map.project])}`,
    `cwd=${JSON.stringify(root)}`, 'env={LOCALAPPDATA="C:\\\\profile\\\\a\\nb",XDG_CONFIG_HOME="C:\\\\profile\\\\a\\nb"}',
    'required=true', 'enabled_tools=["code_explore","code_status"]',
  ]);
});

test('live JSONL counts unique tools including unsuccessful reads, links only adjacent receipts, and drops command data', () => {
  const events = new TurnEvents(client, root, 'solo', map.revision);
  const receipt = '0123456789abcdef';
  const body = JSON.stringify({ outcome: 'miss', revision: map.revision, tokens: 7, truncated: true, stale: false,
    localWarning: 'private warning', receipt, text: 'private source' });
  const result = { content: [{ type: 'text', text: body }] };
  const search = item({ id: 'search', type: 'command_execution', status: 'failed', exit_code: 1,
    command: '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "rg -n private packages"', aggregated_output: '' });
  for (const line of [
    '{"type":"thread.started"}', '{"type":"turn.started"}', item({ type: 'reasoning', text: 'private reasoning' }),
    item({ ...explore, result }), search, search,
    item({ id: 'read', type: 'command_execution', command: `/bin/bash -lc "sed -n '10,20p' packages/a.ts"`, exit_code: 0, aggregated_output: 'private output' }),
    item({ id: 'pipe', type: 'command_execution', command: 'Get-Content packages/b.ts | Select-Object -First 3' }),
    item({ ...explore, id: 'second', arguments: { fallbackFor: receipt }, status: 'failed', error: { message: 'private error' } }),
    item({ id: 'lsp', type: 'command_execution', command: 'lsp references packages/a.ts' }),
    item({ ...explore, id: 'status', tool: 'code_status' }),
    item({ id: 'other', type: 'command_execution', command: 'ls packages' }), answer, end,
  ]) assert.equal(events.line(line), undefined);
  const value = events.finish(22);
  assert.equal(value.answer, '位置:1');
  const { turn } = value;
  assert.equal(turn.tools, 8);
  assert.equal(turn.explores, 2);
  assert.deepEqual([turn.input, turn.cached, turn.output], [1000, 700, 50]);
  assert.doesNotMatch(JSON.stringify(value), /private|0123456789abcdef|a\.ts|PowerShell/);
  assert.ok(Array.isArray(turn.diagnostics));
  const [first, failed, read, pipe, second, lsp, , other] = turn.diagnostics;
  assert.deepEqual(first, { kind: 'explore', ok: true, outcome: 'miss', tokens: encode(body).length,
    bodyTokens: 7, truncated: true, stale: false, localWarning: true, fallbackFor: null });
  assert.deepEqual(failed, { kind: 'search', after: 1, ok: false, tokens: 0 });
  assert.equal(read.kind, 'read');
  assert.deepEqual(pipe, { kind: 'unknown', after: 1, ok: null, tokens: null });
  assert.equal(second.ok, false);
  assert.equal(second.outcome, null);
  assert.equal(second.fallbackFor, 1);
  assert.equal(lsp.kind, 'lsp');
  assert.equal(lsp.after, 5);
  assert.equal(other.after, null);
});

test('live evaluator stops prohibited tools on start and rejects scope drift, not ordinary tool errors', () => {
  for (const attempt of [
    { ...explore, server: 'other' }, { ...explore, tool: 'code_bind' }, { type: 'web_search' }, { type: 'file_change' },
    { type: 'collab_tool_call' }, ...['curl example.invalid', 'rg foo && rm -rf .', 'cat ../profile', 'find . -delete',
      'rg --hidden hello .', 'rg -uu needle', 'grep -r project .', 'cat .*.json', 'Get-Content *.json',
      'Get-Content .braidwall.json', "sed -i 's/x/y/' packages/a.ts", 'rg foo > report', 'bash -lc "cat $(other)"']
      .map(command => ({ type: 'command_execution', command })),
  ]) {
    const events = new TurnEvents(client, root, 'server', map.revision);
    assert.equal(events.line(item({ id: 'attempt', ...attempt }, 'item.started')), 'forbidden');
  }
  assert.equal(new TurnEvents(client, root, 'solo').line(item(explore)), 'forbidden');
  assert.equal(new TurnEvents(client, root, 'summary').line(item({ type: 'command_execution', command: 'ls' })), 'forbidden');
  const drift = new TurnEvents(client, root, 'client', map.revision);
  const result = { content: [{ type: 'text', text: JSON.stringify({ revision: 'b'.repeat(64) }) }] };
  assert.equal(drift.line(item({ ...explore, result })), 'environment');
  drift.line(end);
  assert.equal(drift.finish(8).turn.input, 1000);
});

test('live JSONL cannot certify missing, duplicate or failed turns or use commentary as the answer', () => {
  for (const [lines, failure] of [
    [[answer], 'usage'], [[answer, end, end], 'usage'], [[answer, '{"type":"turn.failed"}'], 'usage'],
    [['bad JSON'], 'protocol'], [[item({ type: 'agent_message', phase: 'commentary', text: 'not final' }), end], 'empty_answer'],
  ] as const) {
    const events = new TurnEvents(client, root, 'lead');
    for (const line of lines) events.line(line);
    const value = events.finish(17);
    assert.equal(value.turn.failure, failure);
    assert.equal(value.answer, '');
  }
  const events = new TurnEvents(client, root, 'solo');
  events.line(answer);
  events.line(end);
  events.fail('exit');
  const { turn } = events.finish(99);
  assert.equal(turn.failure, 'exit');
  assert.equal(turn.input, 1000);
});

test('a model cannot forward current or earlier query receipts to a branch or answer file', () => {
  const receipts = ['0123456789abcdef', 'a-b_c-d_e-f_g-h_'];
  for (const role of ['lead', 'server', 'client', 'solo']) for (const leaked of receipts) {
    const events = new TurnEvents(client, root, role, map.revision);
    for (const [i, receipt] of receipts.entries()) {
      const text = JSON.stringify({ receipt, revision: map.revision, outcome: 'hit' });
      events.line(item({ ...explore, id: `q${i}`, result: { content: [{ type: 'text', text }] } }));
    }
    events.line(item({ id: 'answer', type: 'agent_message', text: `位置:1 ref=${leaked}suffix` }));
    events.line(end);
    const result = events.finish(1);
    assert.equal(result.answer, '');
    assert.equal(result.turn.failure, 'forbidden');
    assert.equal(result.turn.input, 1000);
    for (const receipt of receipts) assert.ok(!JSON.stringify(result).includes(receipt));
  }
});
