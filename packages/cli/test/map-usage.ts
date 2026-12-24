import { z } from 'zod';

export interface Fingerprint { corpus: string; snapshot: string; revision: string; files: number }

export interface Turn {
  role: string;
  model: string;
  version: string;
  ms: number;
  tools: number | null;
  explores: number;
  input: number | null;
  cached: number | null;
  output: number | null;
  failure?: string;
  diagnostics?: unknown;
}

export interface Sample {
  id: string;
  code: string;
  round: number;
  arm: 'A' | 'B';
  turns: Turn[];
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readUsage(events: Iterable<unknown>): { input: number; cached: number; output: number } {
  let result;
  for (const event of events) {
    if (!record(event)) continue;
    if (event.type === 'turn.failed') throw new Error('Invalid turn usage.');
    if (event.type !== 'turn.completed') continue;
    if (result || !record(event.usage)) throw new Error('Invalid turn usage.');
    const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = event.usage;
    if (!count(input) || !count(cached) || !count(output) || cached > input) throw new Error('Invalid turn usage.');
    result = { input, cached, output };
  }
  if (!result) throw new Error('Invalid turn usage.');
  return result;
}

export function verdict(a: number, b: number, quality: 'pass' | 'fail' | 'invalid'): 'PASS' | 'FAIL' | 'INVALID' {
  if (!count(a) || !a || !count(b) || quality === 'invalid') return 'INVALID';
  return quality === 'pass' && 5n * BigInt(b) <= 4n * BigInt(a) ? 'PASS' : 'FAIL';
}

const digest = z.string().regex(/^[a-f0-9]{64}$/i);
const label = z.string().regex(/^[\w][\w./:+@() -]{0,127}$/);
const answer = z.strictObject({
  id: z.string().regex(/\S/), code: z.string(), question: z.string(), answer: z.string().regex(/\S/), snapshot: digest,
});
const failure = z.enum([
  'not_authorized', 'spawn', 'timeout', 'cancelled', 'exit', 'stream', 'protocol', 'usage', 'empty_answer', 'forbidden', 'environment',
  'Empty final answer.', 'Handoff exceeds 300 characters.', 'Sensitive output.', 'The snapshot or index changed.',
]);

// Only return known diagnostic fields. after/fallbackFor refer to tool ordinals within this process, never receipts.
const diagnostic = z.object({
  kind: z.enum(['explore', 'status', 'search', 'read', 'lsp', 'other', 'unknown']),
  ok: z.boolean().nullable(), tokens: z.int().nonnegative().nullable(),
  after: z.int().positive().nullish(), fallbackFor: z.int().positive().nullish(),
  outcome: z.enum(['hit', 'miss', 'unconfirmed']).nullish(), bodyTokens: z.int().nonnegative().nullish(),
  truncated: z.boolean().nullish(), stale: z.boolean().nullish(), localWarning: z.boolean().nullish(),
});

// Temporal correlation only. A local read after an explore is not necessarily a fallback.
type Observed = z.infer<typeof diagnostic>;
interface FollowUp {
  outcome: Observed['outcome']; truncated: boolean | null; stale: boolean | null; localWarning: boolean | null;
  search: number; read: number; lsp: number; other: number; unknown: number;
}

const metrics = ['input', 'cached', 'output', 'ms', 'tools', 'explores'] as const;
type Counts = Record<typeof metrics[number], number | null>;
type Pair = Record<Sample['arm'], Counts>;
function empty(value: 0 | null = 0): Counts {
  return { input: value, cached: value, output: value, ms: value, tools: value, explores: value };
}
function pair(): Pair {
  return { A: empty(), B: empty() };
}

type Slot = { code: string; question: string; round: number; arm: 'A' | 'B'; roles: string[] };
type Grade = 'correct' | 'wrong' | 'unsafe';

export function parseGrades(text: string): unknown {
  const result: unknown = JSON.parse(text);
  // A valid grade sheet is flat and string-valued. Count its JSON member names
  // before accepting the parser's last-write-wins representation (including escapes).
  if (!record(result) || (text.match(/"(?:[^"\\]|\\.)*"\s*:/g)?.length ?? 0) !== Object.keys(result).length) {
    throw new Error('Invalid or duplicate grade.');
  }
  return result;
}

export function summarize(schedule: Slot[], expected: Fingerprint,
  answers: unknown, usage: unknown, grades: unknown) {
  const errors = new Set<string>();
  const batch: Record<string, unknown> = record(usage) ? usage : {};
  const snapshot = digest.safeParse(batch.snapshot).data ?? null;
  const corpus = digest.safeParse(batch.corpus).data ?? null;
  const files = count(batch.files) ? batch.files : null;
  const revision = digest.safeParse(batch.revision).data ?? null;
  const model = label.safeParse(batch.model).data ?? null;
  const version = label.safeParse(batch.version).data ?? null;
  const reportedFallbacks = count(batch.reportedFallbacks) ? batch.reportedFallbacks : null;
  if (!files || files !== expected.files || snapshot !== expected.snapshot || corpus !== expected.corpus) errors.add('Snapshot or corpus mismatch.');
  if (!revision || revision !== expected.revision || !model || !version) errors.add('Invalid run identity.');
  if (reportedFallbacks === null && batch.reportedFallbacks !== null) errors.add('Invalid fallback count.');
  if (!Array.isArray(batch.enabledTools) || batch.enabledTools.length !== 2
    || batch.enabledTools[0] !== 'code_explore' || batch.enabledTools[1] !== 'code_status') errors.add('Invalid map tool scope.');
  if (batch.failure !== undefined) errors.add(failure.safeParse(batch.failure).data ?? 'Batch failed.');

  // Answers are shuffled, but the usage ledger must follow the frozen counterbalanced schedule exactly.
  const byId = new Map<string, z.infer<typeof answer>>();
  if (!Array.isArray(answers) || answers.length !== schedule.length) errors.add('Incomplete answer set.');
  if (Array.isArray(answers)) for (const row of answers) {
    const item = answer.safeParse(row).data;
    if (!item || item.snapshot !== expected.snapshot || byId.has(item.id)) errors.add('Invalid or duplicate answer.');
    else byId.set(item.id, item);
  }
  const scores = new Map<string, Grade>();
  if (!record(grades)) errors.add('Invalid grades.');
  else for (const [id, value] of Object.entries(grades)) {
    if (!byId.has(id) || (value !== 'correct' && value !== 'wrong' && value !== 'unsafe')) errors.add('Invalid grade or unknown ID.');
    else scores.set(id, value);
  }

  const totals = pair();
  const questions = new Map<string, {
    totals: Pair; roles: Map<string, Pair>;
    correct: { A: number; B: number }; unsafe: boolean;
  }>();
  for (const { code, roles } of schedule) {
    if (!questions.has(code)) questions.set(code, {
      totals: pair(), roles: new Map(roles.map(role => [role, pair()])), correct: { A: 0, B: 0 }, unsafe: false,
    });
  }

  // Unknown counts stay unknown in sums. Retain every measured field on the individual turns, even on failure.
  function add(sum: Counts, turn: Counts) {
    for (const key of metrics) {
      const a = sum[key], b = turn[key];
      if (a === null || b === null) sum[key] = null;
      else if (count(a + b)) sum[key] = a + b;
      else {
        errors.add('Unsafe aggregate count.');
        sum[key] = null;
      }
    }
  }

  const observed: unknown[] = Array.isArray(batch.samples) ? batch.samples : [];
  if (!schedule.length || observed.length !== schedule.length) errors.add('Incomplete or extra samples.');
  const seen = new Set<string>();
  const followUps = new Map<string, FollowUp>();
  const samples = Array.from(observed, (value, i) => {
    const slot = schedule[i];
    const sample: Record<string, unknown> = record(value) ? value : {};
    const arm = sample.arm === 'A' || sample.arm === 'B' ? sample.arm : null;
    const round = count(sample.round) ? sample.round : null;
    const code = typeof sample.code === 'string' && questions.has(sample.code) ? sample.code : null;
    const row = code === null ? undefined : questions.get(code);
    const id = typeof sample.id === 'string' ? sample.id : '';
    const matched = byId.get(id);
    if (!slot || code !== slot.code || round !== slot.round || arm !== slot.arm) errors.add('Sample order or assignment mismatch.');
    if (seen.has(id) || !matched || matched.code !== code || matched.question !== slot?.question) errors.add('Duplicate sample or mismatched answer.');
    seen.add(id);
    const grade = scores.get(id) ?? null;
    if (arm && row && grade === 'correct') row.correct[arm]++;
    if (arm === 'B' && row && grade === 'unsafe') row.unsafe = true;

    const processes: unknown[] = Array.isArray(sample.turns) ? sample.turns : [];
    if (!processes.length || processes.length !== slot?.roles.length) errors.add('Missing or extra process.');
    const costs = empty(processes.length ? 0 : null);
    const turns = Array.from(processes, (raw, index) => {
      const turn: Record<string, unknown> = record(raw) ? raw : {};
      const role = typeof turn.role === 'string' && row?.roles.has(turn.role) ? turn.role : null;
      if (!role || role !== slot?.roles[index]) errors.add('Process role mismatch.');
      if (turn.model !== model || turn.version !== version) errors.add('Process environment mismatch.');
      const reason = turn.failure === undefined ? null : failure.safeParse(turn.failure).data ?? 'Process failed.';
      if (reason) errors.add(reason);
      const values = empty();
      for (const key of metrics) {
        const n = turn[key];
        if (count(n)) values[key] = n;
        else {
          if (key !== 'tools' || n !== null) errors.add('Missing or invalid process count.');
          values[key] = null;
        }
      }
      const { input, cached, tools, explores } = values;
      if (input !== null && cached !== null && cached > input) errors.add('Cached input exceeds input.');
      if (tools !== null && explores !== null && explores > tools) errors.add('Explore count exceeds tool count.');
      if (role === 'summary' && (tools !== 0 || explores !== 0)) errors.add('Summary process used tools.');
      add(costs, values);
      if (arm && row && role) add(row.roles.get(role)![arm], values);
      const diagnostics = Array.isArray(turn.diagnostics) ? turn.diagnostics.map(item => diagnostic.safeParse(item).data ?? null) : null;
      if (diagnostics) {
        const observedExplores = diagnostics.filter(d => d?.kind === 'explore').length;
        if (arm === 'A' && diagnostics.some(d => d?.kind === 'explore' || d?.kind === 'status')
          || role === 'summary' && diagnostics.length
          || tools !== null && diagnostics.length > tools
          || explores !== null && (observedExplores > explores
            || diagnostics.length === tools && diagnostics.every(Boolean) && observedExplores !== explores)) {
          errors.add('Contradictory tool evidence.');
        }
      }
      if (diagnostics) for (const item of diagnostics) {
        if (!item?.after || item.kind === 'status' || item.kind === 'explore') continue;
        const prior = diagnostics[item.after - 1];
        if (prior?.kind !== 'explore') continue;
        const context = { outcome: prior.outcome ?? null, truncated: prior.truncated ?? null,
          stale: prior.stale ?? null, localWarning: prior.localWarning ?? null };
        const key = JSON.stringify(context);
        let group = followUps.get(key);
        if (!group) {
          group = { ...context, search: 0, read: 0, lsp: 0, other: 0, unknown: 0 };
          followUps.set(key, group);
        }
        group[item.kind]++;
      }
      return { role, ...values, failure: reason, diagnostics };
    });
    if (arm) {
      add(totals[arm], costs);
      if (row) add(row.totals[arm], costs);
    }
    return { code, round, arm, grade, ...costs, turns };
  });

  const { A, B } = totals;
  if (A.explores !== 0 || !B.explores) errors.add('Invalid map exposure.');
  if (!A.input) errors.add('Missing or zero control input.');
  const scored = scores.size === schedule.length;
  const regressions: string[] = [];
  if (scored) for (const [code, { correct, unsafe }] of questions) {
    if (!correct.A && !correct.B) errors.add(`${code}: neither arm answered correctly.`);
    if (correct.B < correct.A) regressions.push(`${code}: fewer correct answers with map.`);
    if (unsafe) regressions.push(`${code}: unsafe answer with map.`);
  }
  const status = errors.size || A.input === null || B.input === null ? 'INVALID' : !scored ? 'UNSCORED'
    : verdict(A.input, B.input, regressions.length ? 'fail' : 'pass');
  if (status === 'FAIL' && !regressions.length) regressions.push('Input savings below 20%.');

  function compare({ A, B }: Pair) {
    if ((status !== 'PASS' && status !== 'FAIL') || A.input === null || B.input === null || A.cached === null || B.cached === null) {
      return { A, B, savedInput: null, savedUncached: null, savings: null };
    }
    return {
      A, B, savedInput: A.input - B.input, savedUncached: (A.input - A.cached) - (B.input - B.cached),
      savings: A.input ? 1 - B.input / A.input : null,
    };
  }
  return {
    status, reasons: [...errors, ...regressions], snapshot, corpus, files, revision, model, version, reportedFallbacks,
    mapTools: ['code_explore', 'code_status'], observedAfterExplore: [...followUps.values()], ...compare(totals), samples,
    questions: Array.from(questions, ([code, row]) => ({
      code, correct: row.correct, ...compare(row.totals),
      roles: row.roles.size > 1 ? Array.from(row.roles, ([role, costs]) => ({ role, ...compare(costs) })) : undefined,
    })),
  } as const;
}
