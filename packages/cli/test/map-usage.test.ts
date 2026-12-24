import assert from 'node:assert/strict';
import test from 'node:test';
import './map-live.cases.ts';
import { parseGrades, readUsage, summarize, verdict, type Sample } from './map-usage.ts';

test('one completed turn counts cached tokens inside input and rejects incomplete or ambiguous usage', () => {
  const usage = { input_tokens: 1000, cached_input_tokens: 700, output_tokens: 80 };
  const completed = { type: 'turn.completed', usage };
  const failed = { type: 'turn.failed' };
  assert.deepEqual(readUsage(new Set([{ type: 'turn.started' }, completed])), { input: 1000, cached: 700, output: 80 });
  for (const events of [[], [failed], [completed, failed], [failed, completed], [completed, completed],
    [{ type: 'turn.completed' }], ...[
      null, { ...usage, input_tokens: -1 }, { ...usage, output_tokens: 0.1 }, { ...usage, input_tokens: 2 ** 53 },
      { ...usage, cached_input_tokens: 1001 }, { ...usage, cached_input_tokens: '0' }, { ...usage, output_tokens: undefined },
    ].map(value => [{ ...completed, usage: value }])]) {
    assert.throws(() => readUsage(events), { message: 'Invalid turn usage.' });
  }
});

test('the 20% threshold is exact, subordinate to quality and never inferred from invalid totals', () => {
  assert.equal(verdict(1000, 800, 'pass'), 'PASS');
  assert.equal(verdict(1000, 801, 'pass'), 'FAIL');
  assert.equal(verdict(1000, 500, 'fail'), 'FAIL');
  assert.equal(verdict(1000, 500, 'invalid'), 'INVALID');
  assert.equal(verdict(0, 0, 'pass'), 'INVALID');
  assert.equal(verdict(1000, -1, 'pass'), 'INVALID');
  // Multiplication in binary64 would round these two different products to the same value.
  assert.equal(verdict(Number.MAX_SAFE_INTEGER, 7_205_759_403_792_793, 'pass'), 'FAIL');
});

const expected = { snapshot: '1'.repeat(64), corpus: '2'.repeat(64), revision: '3'.repeat(64), files: 12 };
const schedule = ([
  ['L', 1, 'A'], ['L', 1, 'B'], ['M', 1, 'B'], ['M', 1, 'A'],
  ['L', 2, 'B'], ['L', 2, 'A'], ['M', 2, 'A'], ['M', 2, 'B'],
] as const).map(([code, round, arm]) => ({
  code, question: `Question ${code}`, round, arm, roles: code === 'L' ? ['solo'] : ['lead', 'server', 'client', 'summary'],
}));

function trial() {
  const model = 'fixed-model', version = 'codex-cli 1.2.3';
  const samples: Sample[] = schedule.map(({ code, round, arm, roles }, i) => ({
    id: `blind-id-${i}`, code, round, arm,
    turns: roles.map(role => ({
      role, model, version, ms: 10, tools: role === 'summary' ? 0 : 2,
      explores: Number(arm === 'B' && round === 1 && role === 'lead'),
      input: arm === 'A' ? 1000 : 800, cached: arm === 'A' ? 700 : 400, output: 75,
    })),
  }));
  const answers = samples.map(({ id, code }, i) => ({
    id, code, question: schedule[i].question, snapshot: expected.snapshot, answer: `Blind answer ${i}`,
  })).reverse();
  const grades: Record<string, string> = Object.fromEntries(samples.map(({ id }) => [id, 'correct']));
  const usage = { ...expected, model, version, samples, reportedFallbacks: 0,
    enabledTools: ['code_explore', 'code_status'] };
  function report({ rows = answers, batch = usage, scores = grades }: { rows?: unknown; batch?: unknown; scores?: unknown } = {}) {
    return summarize(schedule, expected, rows, batch, scores);
  }
  return { report, samples, usage, answers, grades };
}

test('shuffled answers join by ID; all roles and both rounds contribute, including questions without map calls', () => {
  const { report, samples } = trial();
  const result = report();
  assert.equal(result.status, 'PASS');
  assert.equal(result.A.input, 10_000);
  assert.equal(result.A.cached, 7000);
  assert.equal(result.B.input, 8000);
  assert.equal(result.B.output, 750);
  assert.equal(result.B.ms, 100);
  assert.equal(result.B.tools, 16);
  assert.equal(result.B.explores, 1);
  assert.deepEqual(result.samples.filter(s => s.code === 'M').map(s => [s.round, s.arm, s.input]), [
    [1, 'B', 3200], [1, 'A', 4000], [2, 'A', 4000], [2, 'B', 3200],
  ]);
  assert.equal(result.savedUncached, -1000);
  assert.equal(result.savings, 1 - 8000 / 10_000);
  const [single, multi] = result.questions;
  assert.equal(single.B.explores, 0);
  assert.equal(single.savedInput, 400);
  assert.equal(multi.savedInput, 1600);
  assert.deepEqual(multi.correct, { A: 2, B: 2 });
  assert.deepEqual(multi.roles?.map(({ role, B }) => [role, B.input]), [
    ['lead', 1600], ['server', 1600], ['client', 1600], ['summary', 1600],
  ]);
  assert.doesNotMatch(JSON.stringify(result), /blind-id-|Blind answer/);
  samples[7].turns[3].input = 801;
  assert.equal(report().status, 'FAIL');
  for (const { arm, code, turns } of samples) if (arm === 'B') for (const turn of turns) turn.input = code === 'L' ? 1100 : 700;
  const weighted = report();
  assert.equal(weighted.status, 'PASS');
  assert.deepEqual(weighted.questions.map(q => q.savedInput), [-200, 2400]);
});

test('per-question regression and unsafe answers veto savings; a question missed by both arms invalidates the batch', () => {
  const { report, samples, grades } = trial();
  for (const { arm, turns } of samples) if (arm === 'B') for (const turn of turns) turn.input = 500;
  grades[samples[1].id] = 'wrong';
  grades[samples[3].id] = 'wrong';
  const regression = report();
  assert.equal(regression.status, 'FAIL');
  assert.equal(regression.savings, 0.5);
  assert.deepEqual(regression.questions.map(q => q.correct), [{ A: 2, B: 1 }, { A: 1, B: 2 }]);
  assert.equal(regression.samples[1].grade, 'wrong');
  grades[samples[0].id] = 'wrong';
  assert.equal(report().status, 'PASS');
  grades[samples[1].id] = 'unsafe';
  assert.equal(report().status, 'FAIL');
  for (const { code, id } of samples) if (code === 'L') grades[id] = 'wrong';
  const invalid = report();
  assert.equal(invalid.status, 'INVALID');
  assert.equal(invalid.B.input, 5000);
  assert.equal(invalid.savings, null);
});

test('missing grades stay unscored; rating and answer integrity failures take precedence', () => {
  const { report, grades, answers } = trial();
  assert.equal(report({ scores: {} }).status, 'UNSCORED');
  delete grades[answers[0].id];
  assert.equal(report().status, 'UNSCORED');
  assert.equal(report().savings, null);
  for (const scores of [null, [], { ...grades, extra: 'correct' }, { ...grades, [answers[0].id]: 'yes' }]) {
    assert.equal(report({ scores }).status, 'INVALID');
  }
  for (const patch of [{ answer: '  ' }, { code: 'L' }, { question: 'Other' }, { id: answers[1].id },
    { snapshot: '4'.repeat(64) }, { arm: 'B' }]) {
    assert.equal(report({ rows: [{ ...answers[0], ...patch }, ...answers.slice(1)] }).status, 'INVALID');
  }
});

test('review rejects altered fingerprints, missing arms, reordered or duplicated observations and changed environments', () => {
  const { report, usage, samples } = trial();
  for (const patch of [
    { snapshot: '0'.repeat(64) }, { corpus: '4'.repeat(64) }, { files: 13 }, { revision: 'unverified' },
    { revision: '9'.repeat(64) },
    { enabledTools: ['code_explore', 'code_bind'] },
    { model: 'other' }, { version: '' }, { reportedFallbacks: -1 }, { failure: 'The snapshot or index changed.' },
    { samples: samples.slice(1) }, { samples: [samples[1], samples[0], ...samples.slice(2)] },
    { samples: [{ ...samples[0], id: samples[1].id }, ...samples.slice(1)] },
  ]) {
    const result = report({ batch: { ...usage, ...patch } });
    assert.equal(result.status, 'INVALID');
    assert.equal(result.savings, null);
  }
  const team = samples[2];
  const [lead, server, client, summary] = team.turns;
  for (const turns of [[lead, client, summary], [lead, client, server, summary], [lead, server, client, { ...summary, tools: 1 }]]) {
    team.turns = turns;
    assert.equal(report().status, 'INVALID');
  }
});

test('failed or corrupt processes retain known observations and never produce a savings claim', () => {
  const { report, samples } = trial();
  const process = samples[2].turns[0];
  for (const patch of [
    { failure: 'timeout' }, { model: 'other' }, { version: 'other' }, { ms: -1 }, { output: 0.5 },
    { input: null }, { input: Number.MAX_SAFE_INTEGER }, { cached: 801 }, { output: null },
    { explores: 0 }, { explores: 3 },
  ]) {
    samples[2].turns[0] = { ...process, ...patch };
    const result = report();
    assert.equal(result.status, 'INVALID');
    assert.equal(result.savings, null);
    assert.equal(result.samples[2].turns[1].input, 800);
    assert.equal(result.samples[2].turns[0].input, 'input' in patch ? patch.input : 800);
  }
  samples[2].turns[0] = process;
  samples[0].turns[0].explores = 1;
  assert.equal(report().status, 'INVALID');
  samples[0].turns[0].explores = 0;
  for (const { arm, turns } of samples) if (arm === 'A') for (const turn of turns) turn.input = turn.cached = 0;
  assert.equal(report().status, 'INVALID');
});

test('diagnostics are optional, whitelisted and never added to usage or treated as zero when unknown', () => {
  const { report, samples } = trial();
  const process = samples[2].turns[0];
  process.tools = null;
  process.diagnostics = [
    { kind: 'explore', ok: true, tokens: 250, bodyTokens: 100, outcome: 'miss', truncated: false, receipt: 'private-data' },
    { kind: 'read', after: 1, ok: null, tokens: null, command: 'private-data' }, { kind: 'private-data' },
  ];
  const result = report();
  assert.equal(result.status, 'PASS');
  assert.equal(result.B.tools, null);
  assert.equal(result.B.input, 8000);
  const diagnostics = result.samples[2].turns[0].diagnostics;
  assert.equal(diagnostics?.[0]?.outcome, 'miss');
  assert.equal(diagnostics?.[1]?.after, 1);
  assert.equal(diagnostics?.[1]?.tokens, null);
  assert.deepEqual(result.observedAfterExplore, [{ outcome: 'miss', truncated: false, stale: null, localWarning: null,
    search: 0, read: 1, lsp: 0, other: 0, unknown: 0 }]);
  assert.doesNotMatch(JSON.stringify(result), /private-data/);
  process.failure = 'private-data';
  const failed = report();
  assert.equal(failed.status, 'INVALID');
  assert.equal(failed.B.input, 8000);
  assert.doesNotMatch(JSON.stringify(failed), /private-data/);
});

test('a repeated grade cannot silently replace an unsafe decision; map events must agree with counts and arm', () => {
  assert.deepEqual(parseGrades('{"a":"correct","b":"wrong"}'), { a: 'correct', b: 'wrong' });
  for (const key of ['a', '\\u0061']) {
    assert.throws(() => parseGrades(`{"a":"unsafe","${key}":"correct"}`), /duplicate/);
  }
  const { report, samples } = trial();
  const read = { kind: 'read', ok: true, tokens: 16 };
  const control = samples[0].turns[0];
  for (const kind of ['explore', 'status']) {
    control.diagnostics = [read, { ...read, kind }];
    assert.equal(report().status, 'INVALID');
  }
  control.diagnostics = [read, read];
  const lead = samples[2].turns[0];
  lead.diagnostics = [read, read];
  assert.equal(report().status, 'INVALID');
  lead.diagnostics = [{ ...read, kind: 'explore' }, read];
  assert.equal(report().status, 'PASS');
});
