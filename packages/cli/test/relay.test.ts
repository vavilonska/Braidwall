import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createProjectResolver, parseMapFlag } from '../src/relay/projects.ts';
import { collectLocalActivity } from '../src/relay/sources.ts';
import { processAgyHookEvent } from '../src/relay/index.ts';

test('relay collector aggregates AGY spool, OMP bridge + stats subagents, and Codex spawn edges with .braidwall.json mapping and redaction', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bw-relay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

  const serverUrl = 'https://wall.example';
  const projAlpha = join(dir, 'alpha-repo');
  const projBeta = join(dir, 'beta-repo');
  const unmappedDir = join(dir, 'scratch-repo');
  mkdirSync(join(projAlpha, 'sub'), { recursive: true });
  mkdirSync(projBeta, { recursive: true });
  mkdirSync(unmappedDir, { recursive: true });
  writeFileSync(join(projAlpha, '.braidwall.json'), JSON.stringify({ serverUrl, projectId: 'proj-alpha' }));

  const now = Date.now();
  const spoolPath = join(dir, 'agy-spool.json');

  // 1. Feed AGY lifecycle hook events (including SessionStart + PostToolUse session_open -> binding link!).
  await processAgyHookEvent(JSON.stringify({
    conversationId: 'conv-root-1',
    cwd: join(projAlpha, 'sub'),
    modelName: 'gemini-pro',
    hookEventName: 'SessionStart',
  }), spoolPath, now - 60_000);

  await processAgyHookEvent(JSON.stringify({
    conversationId: 'conv-root-1',
    cwd: join(projAlpha, 'sub'),
    modelName: 'gemini-pro',
    hookEventName: 'PostToolUse',
    toolCall: { name: 'mcp_tern-omp-orchestrator_agy-tern-omp_session_open' },
    toolResponse: { binding: { binding_id: 'bind-001' } },
  }), spoolPath, now - 5_000);

  // 2. Populate synthetic OMP bridge SQLite + stats.db (with root session + subagent JSONL!).
  const ompSessionId = '01a2c12f-edb3-775d-aeb5-201f6d1d6c61';
  const bridgeDbPath = join(dir, 'bridge.sqlite');
  const bridgeDb = new DatabaseSync(bridgeDbPath);
  bridgeDb.exec(`
    CREATE TABLE bindings (
      binding_id TEXT PRIMARY KEY, tern_session TEXT, tern_block_id TEXT, project_cwd TEXT,
      omp_session_id TEXT, host_status TEXT, active_task_id TEXT, last_heartbeat_at TEXT,
      created_at TEXT, updated_at TEXT, session_title TEXT
    );
    CREATE TABLE questions (
      question_id TEXT PRIMARY KEY, binding_id TEXT, status TEXT, summary TEXT, created_at TEXT
    );
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, binding_id TEXT, type TEXT, created_at TEXT
    );
  `);
  bridgeDb.prepare(`
    INSERT INTO bindings VALUES(?, 'Default', 'blk-1', ?, ?, 'waiting_user', 'task-1', ?, ?, ?, ?)
  `).run('bind-001', projAlpha, ompSessionId, new Date(now - 2_000).toISOString(),
    new Date(now - 50_000).toISOString(), new Date(now - 2_000).toISOString(), '发布校验 bw_act_secret123456789012345678901234567890123');
  bridgeDb.prepare('INSERT INTO questions VALUES(?, ?, ?, ?, ?)').run(
    'q-1', 'bind-001', 'open', '确认采用高潮位？', new Date(now - 3_000).toISOString(),
  );
  bridgeDb.prepare('INSERT INTO events(binding_id, type, created_at) VALUES(?, ?, ?)').run(
    'bind-001', 'handshake', new Date(now - 49_000).toISOString(),
  );
  bridgeDb.close();

  const statsDbPath = join(dir, 'stats.db');
  const statsDb = new DatabaseSync(statsDbPath);
  statsDb.exec(`
    CREATE TABLE session_rollup (
      session_file TEXT PRIMARY KEY, requests INTEGER, started_at INTEGER, ended_at INTEGER,
      total_tokens INTEGER, cost_total REAL, unpriced INTEGER, models TEXT, tool_calls INTEGER
    );
  `);
  statsDb.prepare('INSERT INTO session_rollup VALUES(?, 5, ?, ?, 18500, 1.42, 0, ?, 4)').run(
    `C:\\sessions\\2026-12-29_${ompSessionId}.jsonl`, now - 48_000, now - 1_000, 'gpt-6.3',
  );
  statsDb.prepare('INSERT INTO session_rollup VALUES(?, 2, ?, ?, 4200, 0.25, 0, ?, 1)').run(
    `C:\\sessions\\2026-12-29_${ompSessionId}\\Explorer.jsonl`, now - 30_000, now - 1_000, 'gpt-6.3',
  );
  statsDb.close();

  // 3. Populate synthetic Codex state_5.sqlite with parent-child spawn edge.
  const codexDbPath = join(dir, 'codex.sqlite');
  const codexDb = new DatabaseSync(codexDbPath);
  codexDb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER, source TEXT,
      cwd TEXT, title TEXT, tokens_used INTEGER, archived INTEGER
    );
    CREATE TABLE thread_spawn_edges (
      parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY, status TEXT
    );
  `);
  const sec = Math.floor(now / 1000);
  codexDb.prepare('INSERT INTO threads VALUES(?, ?, ?, ?, ?, ?, ?, 0)').run(
    'codex-root', sec - 180, sec - 10, 'vscode', projBeta, 'Beta Root Check', 12_000,
  );
  codexDb.prepare('INSERT INTO threads VALUES(?, ?, ?, ?, ?, ?, ?, 0)').run(
    'codex-child', sec - 120, sec - 90, 'cli', unmappedDir, 'Unmapped Subcheck', 3_500,
  );
  codexDb.prepare('INSERT INTO thread_spawn_edges VALUES(?, ?, ?)').run('codex-root', 'codex-child', 'running');
  codexDb.close();

  const resolveProject = createProjectResolver({
    serverUrl,
    authorizedProjects: new Set(['proj-alpha', 'proj-beta']),
    explicitMaps: [parseMapFlag(`${projBeta}=proj-beta`)],
  });

  const collected = collectLocalActivity({
    now,
    ompBridgeDb: bridgeDbPath,
    ompStatsDb: statsDbPath,
    codexStateDb: codexDbPath,
    agySpoolPath: spoolPath,
    resolveProject,
    includeUnmapped: true,
  });

  const byId = new Map(collected.instances.map(i => [i.instanceId, i]));
  assert.equal(byId.size, 5);

  const agy = byId.get('agy:conv-root-1')!;
  assert.equal(agy.projectId, 'proj-alpha');
  assert.equal(agy.phase, 'running');

  const omp = byId.get(`omp:${ompSessionId}`)!;
  assert.equal(omp.projectId, 'proj-alpha');
  assert.equal(omp.parentId, 'agy:conv-root-1', 'AGY -> OMP link must come from hook dispatch link');
  assert.equal(omp.unlinked, false);
  assert.equal(omp.phase, 'waiting_user');
  assert.equal(omp.actions.length, 1);
  assert.equal(omp.spend.kind, 'actual');
  assert.equal(omp.spend.value, 1.42);
  assert.equal(omp.title, '[已脱敏]', 'credential-like string must be redacted before upload');

  const ompSub = byId.get(`omp-sub:${ompSessionId}:Explorer`)!;
  assert.equal(ompSub.parentId, `omp:${ompSessionId}`);
  assert.equal(ompSub.spend.value, 0.25);

  const codexRoot = byId.get('codex:codex-root')!;
  assert.equal(codexRoot.projectId, 'proj-beta');
  assert.equal(codexRoot.phase, 'running');
  assert.equal(codexRoot.spend.kind, 'tokens');
  assert.equal(codexRoot.spend.value, 12_000);

  const codexChild = byId.get('codex:codex-child')!;
  assert.equal(codexChild.projectId, null);
  assert.equal(codexChild.parentId, 'codex:codex-root');
  assert.equal(codexChild.phase, 'observed');
});
