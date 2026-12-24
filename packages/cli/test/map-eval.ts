import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CodeAnswer, CodeStatus } from '@braidwall/shared';
import { publicJson } from '../src/client.ts';
import { inventory, outside, readText, sha256, source } from '../src/code-sync/files.ts';
import { indexed } from './indexed.ts';
import { codex, runTurn } from './map-live.ts';
import { parseGrades, summarize, type Fingerprint, type Sample } from './map-usage.ts';
import { treeDigest } from '../../indexer/src/sync.ts';

// Frozen before the query changes. Only the question (never files or rubric) goes to the model.
const questions = [
  { code: 'L', question: 'canBindCode 在哪里？普通登记身份需要哪些条件？',
    files: ['shared/src/code.ts'], rubric: 'admin 单独分支；actor 身份及 actor 来源、未吊销、allProjects 与 canCreateProjects 同时成立。' },
  { code: 'T', question: '为什么提交号相同，私有工作区的查询仍可能提示本地版本无法核验？指出判断点。',
    files: ['cli/src/code-sync.ts', 'cli/src/code-sync/state.ts'],
    rubric: 'localDrift 使用 boundRoot、previous 核对绑定和同步凭据；workspaceRevision 缺失与不一致不同，不能只比 Git HEAD。' },
  { code: 'C', question: '本地项目没有 Git 时，从 syncCode 到 inventory 的路径是什么，什么时候不会上传？',
    files: ['cli/src/code-sync.ts', 'cli/src/code-sync/files.ts'],
    rubric: 'syncCode → snapshot → inventory；无 head 直接取清单；未显式允许或 dry-run 会在传输前返回。' },
  { code: 'D', question: 'shortest 如何避免只靠名称的捷径抢占可靠路径？谁调用它，每段跳数在哪生效？',
    files: ['indexer/src/query.ts', 'indexer/src/query/graph.ts'],
    rubric: 'explore 调 shortest → route → walk → directed，入队前过滤，排除名称边无解才重试；深度逐段限制，不保证编译器确认。' },
  { code: 'I', question: '若调整 codeExplore 的 sourceLines，哪些输入入口、片段渲染与网页调用需要核对？',
    files: ['shared/src/code.ts', 'cli/src/bin.ts', 'cli/src/commands/code.ts', 'cli/src/mcp.ts', 'server/src/code.ts',
      'indexer/src/service.ts', 'indexer/src/query/answer.ts', 'web/src/code/Inspector.tsx'],
    rubric: '共享输入 1–40，CLI 数值参数、共享命令和 MCP schema，网关和索引器均解析；片段渲染及网页显式 source、3/40 行。' },
  { code: 'N', question: '在没有 SCIP 的本地图上，能否凭名称链认定精确调用？精确定位和精确关系分别需要什么？',
    files: ['indexer/src/query.ts', 'indexer/src/query/graph.ts'],
    rubric: '不能；定义需 SCIP 节点，关系需实际 SCIP 边，声明不足以证明调用；未确认转本地 LSP。' },
  { code: 'M', question: 'NOW 晋升时哪些私有关联会继承？为何摘要看板和完整看板看到的 codeRefs 不同？',
    files: ['server/src/domain/mutations.ts', 'server/src/domain/code.ts', 'cli/src/commands/project.ts'],
    rubric: 'advanceRun 先 promoteLinks 后关闭，显式更新按仓库 replaceLinks、空数组删除；board 摘要不取私有链接，fullBoard 合并当前项目 /code/links，404/503 回普通看板。' },
] as const;
const instruction = '只读，仅查当前副本。给出简短结论和相对路径:行号证据；不确定就说明。不得改文件、联网、自行派发子代理或访问副本外的资料。不要复述工具、凭据或源码。'
  + '本地仅使用相对路径和简单只读搜索、读取命令或只读管道，勿读隐藏配置、使用脚本解释器、重定向或另启程序。';
const collaboration = {
  lead: '只查共享范围，给服务侧与客户端分支一份不超过 300 字的共同交接，说明位置、证据与待查缺口。',
  server: '仅回答服务侧：晋升时哪些私有关联会继承，显式更改如何处理？',
  client: '仅回答客户端：摘要看板与完整看板的私有关联有何差异，读取失败时如何处理？',
  summary: '只根据题目与两份分支结论汇总答案，禁止使用工具或查库。',
};
const schedule = [1, 2].flatMap(round => questions.flatMap(({ code, question }, index) => {
  const arms = (index + round) % 2 ? ['A', 'B'] as const : ['B', 'A'] as const;
  return arms.map(arm => ({ code, question, round, arm, roles: code === 'M' ? Object.keys(collaboration) : ['solo'] }));
}));
assert.equal(schedule.length, 28);
assert.equal(schedule.reduce((n, item) => n + item.roles.length, 0), 40);
const corpus = sha256(JSON.stringify({ questions, instruction, collaboration, schedule }));

const repository = realpathSync.native(process.cwd());
async function fingerprint(root: string, copyTo?: string): Promise<Fingerprint> {
  const manifest = new Map<string, string>();
  // inventory is sorted by repository-relative path, not filesystem order.
  for (const file of (await inventory(root)).files) {
    if (!/^packages\/(?:cli|indexer|server|shared|web)\/src\//.test(file.path)) continue;
    const text = await readText(join(root, file.path), file);
    if (text === undefined || !source(text)) continue;
    manifest.set(file.path, sha256(text));
    if (copyTo) {
      const destination = join(copyTo, file.path);
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      writeFileSync(destination, text, { flag: 'wx', mode: 0o400 });
    }
  }
  for (const item of questions) for (const path of item.files) {
    assert.ok(manifest.has(`packages/${path}`), `Missing scoring dependency: ${path}`);
  }
  return { corpus, snapshot: sha256(JSON.stringify([...manifest])), revision: treeDigest(manifest), files: manifest.size };
}

async function preflight(t: TestContext) {
  const { f, cli, admin, project } = await indexed(t);
  assert.match(f.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const root = mkdtempSync(join(cli.root, 'source-'));
  assert.ok(outside(repository, root));
  const fixture = await fingerprint(repository, root);
  const { token } = await admin<{ token: string }>('/tokens', { kind: 'join', projects: [project.id] });
  const profile = ['--profile', 'work'];
  await cli.ok(['enroll', '--url', f.origin, ...profile, '--slug', 'worker', '--name', 'Worker'], { stdin: token });
  const args = [...profile, '--project', project.id], directory = { directory: root };
  await cli.ok([...args, 'link'], directory);
  const sync = [...args, 'code', 'sync'];
  const preview = await cli.ok<{ dryRun: boolean; files: number }>([...sync, '--dry-run'], directory);
  assert.ok(preview.dryRun && preview.files === fixture.files);
  const { revision } = await cli.ok<{ revision: string }>([...sync, '--allow-upload'], directory);
  assert.equal(revision, fixture.revision);
  const status = async () => {
    const result = await cli.ok<CodeStatus>([...args, 'code', 'status'], directory);
    assert.equal(result.state, 'ready');
    assert.equal(result.files, fixture.files);
    assert.equal(result.revision, revision);
    return result.stats.reportedFallbacks;
  };
  await status();
  await cli.mcp<{ isError?: boolean; content: { text: string }[] }>(args, async rpc => {
    const lookup = await rpc('tools/call', { name: 'code_explore', arguments: { query: 'canBindCode', mode: 'quick' } });
    assert.ok(!lookup.isError);
    const result = JSON.parse(lookup.content[0].text) as CodeAnswer & { localWarning?: string };
    assert.equal(result.outcome, 'hit');
    assert.equal(result.revision, revision);
    assert.match(result.text, /canBindCode .*packages\/shared\/src\/code\.ts:\d+/);
    assert.ok(!result.stale && !result.localWarning);
  }, root);
  return { root, fixture, status, profiles: cli.profiles, map: { entry: cli.entry, config: cli.config, project: project.id, revision } };
}

function resultsDirectory(profiles: string) {
  const parent = realpathSync.native(tmpdir());
  assert.ok(outside(repository, parent));
  const path = mkdtempSync(join(parent, 'braidwall-map-'));
  if (process.platform === 'win32') {
    // Inherit the same protected current-user-only ACL as the isolated enrollment.
    const system = process.env.SystemRoot!;
    execFileSync(join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NonInteractive', '-NoProfile', '-Command',
        '$ErrorActionPreference="Stop"; Set-Acl -LiteralPath $env:RESULT -AclObject (Get-Acl -LiteralPath $env:PRIVATE)'], {
        windowsHide: true, timeout: 10_000, stdio: 'ignore', cwd: parent,
        env: { SystemRoot: system, PRIVATE: profiles, RESULT: path, TEMP: parent, USERPROFILE: process.env.USERPROFILE },
      });
  }
  return path;
}

function grade(directory: string, fixture: Fingerprint) {
  const json = (file: string) => JSON.parse(readFileSync(join(directory, file), 'utf8')) as unknown;
  const path = join(directory, 'grades.json');
  const grades = existsSync(path) ? parseGrades(readFileSync(path, 'utf8')) : {};
  return summarize(schedule, fixture, json('answers.json'), json('usage.json'), grades);
}

async function evaluate(t: TestContext) {
  const review = process.env.BW_MAP_EVAL_REVIEW, live = process.env.BW_MAP_EVAL_LIVE;
  if (review !== undefined) {
    if (!review || live !== undefined) return { status: 'INVALID', reason: 'Use review alone with a graded result directory.' };
    return grade(review, await fingerprint(repository));
  }
  const { root, fixture, status, profiles, map } = await preflight(t);
  const client = live === '1' ? codex(root) : undefined;
  if (!client) {
    assert.deepEqual(await fingerprint(root), fixture);
    return { status: 'NOT_MEASURED', ...fixture,
      reason: live === '1' ? 'Authorized Codex executable, fixed model or required options unavailable.' : 'Offline preflight only.' };
  }
  const skill = readFileSync(new URL('../../server/dist/agent-kit/SKILL.md', import.meta.url), 'utf8');
  const before = await status();
  const hint = join(root, '.braidwall.json'), parked = join(map.config, 'evaluation-link.json');
  const samples: Sample[] = [];
  const answers: { id: string; code: string; question: string; answer: string; snapshot: string }[] = [];
  let failure: string | undefined;
  for (const { arm, code, question, round, roles } of schedule) {
    const id = randomUUID(), sample: Sample = { id, code, arm, round, turns: [] };
    samples.push(sample);
    const messages = new Map<string, string>();
    let answer = '';
    for (const role of roles) {
      const tools = arm === 'B' && role !== 'summary' ? map : undefined;
      const context = role === 'summary' ? `服务侧：${messages.get('server')}\n客户端：${messages.get('client')}`
        : role === 'server' || role === 'client' ? `共同交接：${messages.get('lead')}` : '';
      const prompt = [tools && skill, instruction, question, collaboration[role as keyof typeof collaboration], context]
        .filter(Boolean).join('\n\n');
      // The source tree is the same for both arms. Hide even the unindexed local
      // link from control and summary processes, including recursive shell reads.
      if (!tools) renameSync(hint, parked);
      let result;
      try { result = await runTurn(client, root, role, prompt, tools); }
      finally { if (!tools) renameSync(parked, hint); }
      sample.turns.push(result.turn);
      answer = result.answer.trim();
      failure = result.turn.failure;
      if (!failure && !answer) failure = 'Empty final answer.';
      if (!failure && role === 'lead' && Array.from(answer).length > 300) failure = 'Handoff exceeds 300 characters.';
      if (!failure) {
        try { publicJson(answer); }
        catch { failure = 'Sensitive output.'; }
      }
      if (failure) break;
      messages.set(role, answer);
    }
    if (failure) break;
    answers.push({ id, code, question, answer, snapshot: fixture.snapshot });
  }
  let reportedFallbacks: number | null = null;
  try {
    reportedFallbacks = await status() - before;
    assert.deepEqual(await fingerprint(root), fixture);
    assert.deepEqual(await fingerprint(repository), fixture);
  } catch { failure ??= 'The snapshot or index changed.'; }
  const usage = { ...fixture, model: client.model, version: client.version,
    enabledTools: ['code_explore', 'code_status'], samples, reportedFallbacks, failure };
  for (let i = answers.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [answers[i], answers[j]] = [answers[j], answers[i]];
  }
  const report = summarize(schedule, fixture, answers, usage, {});
  const safeUsage = publicJson(usage), safeAnswers = publicJson(answers);
  const directory = resultsDirectory(profiles);
  writeFileSync(join(directory, 'usage.json'), safeUsage, { flag: 'wx', mode: 0o600 });
  writeFileSync(join(directory, 'answers.json'), safeAnswers, { flag: 'wx', mode: 0o600 });
  return { ...report, directory };
}

test('paired read-only code map evaluation', async t => {
  const report = await evaluate(t).catch(error => {
    if (process.env.BW_MAP_EVAL_LIVE !== '1' && process.env.BW_MAP_EVAL_REVIEW === undefined) {
      console.log('{"status":"INVALID"}');
      throw error;
    }
    return { status: 'INVALID', reason: 'Evaluation failed or results unreadable.' };
  });
  console.log(publicJson(report));
  assert.ok(!['INVALID', 'FAIL'].includes(report.status), report.status);
});
