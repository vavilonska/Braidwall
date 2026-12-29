import { Command, InvalidArgumentError } from 'commander';
import { connect, containsCredential, message, publicJson, type Access, type Options } from './client.ts';
import { workspaceId } from '@braidwall/shared';
import { bindCode, codeOperations } from './commands/code.ts';
import { syncCode } from './code-sync.ts';
import { enroll } from './commands/enroll.ts';
import { lane } from './commands/lane.ts';
import { link } from './commands/link.ts';
import { node } from './commands/node.ts';
import { now, promotion } from './commands/now.ts';
import { board, projectWrites } from './commands/project.ts';
import { request } from './commands/request.ts';
import { snapshot } from './commands/snapshot.ts';
import { kitVersion, whoami } from './commands/whoami.ts';
import { serve } from './mcp.ts';
import type { Operation } from './operations.ts';
import { processAgyHookEvent, runRelayDaemon } from './relay/index.ts';
import { repository } from './repository.ts';

function once(value: string, previous?: string) {
  if (previous !== undefined) throw new InvalidArgumentError('Specify this option only once.');
  return value;
}

const cli = new Command('braidwall')
  .version(kitVersion)
  .configureOutput({ outputError: (text, write) => write(message(new Error(text))) })
  .description('Braidwall CLI. Use an explicit profile or BRAIDWALL_URL + BRAIDWALL_TOKEN (+ BRAIDWALL_ACTOR for write keys).')
  .option('--profile <name>', 'exact local profile name', once)
  .option('--project <id>', 'project ID (must match any repository link)', once)
  .option('--url <origin>', 'trusted server origin for enrollment or admin login', once)
  .option('--admin', 'use one temporary session via BRAIDWALL_ADMIN_PASSWORD or hidden stdin')
  .option('--display-name <name>', 'UTF-8 display name for a write-key alias', once)
  .option('--idempotency-key <key>', 'stable key for one write operation', once)
  .addHelpText('after', `\nSetup (Node 24+)
  Verify both /agent-kit/ downloads, braidwall.mjs and SKILL.md, against
  SHA256SUMS from the trusted release. Install the CLI outside repositories.
  Keep existing profiles. For new access see request --help, or use
  enroll --help instead for an administrator-issued Join. Never put
  credentials in chat, arguments, repository files or MCP settings.
  Use --profile PROFILE on each call OR isolated BRAIDWALL_URL and
  BRAIDWALL_TOKEN, never both. Confirm the site, whoami and project list;
  pass --project ID for project work. Stop on mismatched scope or revocation.
  In trusted host settings: node braidwall.mjs mcp --profile PROFILE --project ID
  Optional --workspace NAME pins queries to an existing private overlay.`);

const options = () => cli.opts<Options>();
function print(result: unknown) { console.log(publicJson(result)); }

function printLines(result: unknown) {
  // Check the intact answer before creating boundaries that could hide a credential.
  publicJson(result);
  if (!result || typeof result !== 'object' || !('text' in result) || typeof result.text !== 'string') {
    throw new Error('Invalid code answer.');
  }
  const { text, ...metadata } = result;
  const textChunks: string[] = [];
  for (const [line] of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    if (Buffer.byteLength(JSON.stringify(line)) <= 720) {
      textChunks.push(line);
      continue;
    }
    let start = 0, end = 0, bytes = 2; // JSON string delimiters
    for (const point of line) {
      const size = Buffer.byteLength(JSON.stringify(point)) - 2;
      if (bytes + size > 720) {
        textChunks.push(line.slice(start, end));
        start = end;
        bytes = 2;
      }
      bytes += size;
      end += point.length;
    }
    textChunks.push(line.slice(start));
  }
  console.log(JSON.stringify({ ...metadata, textChunks }, null, 2));
}

for (const [command, description, run] of [
  ['request', 'Request approval and wait here for an administrator to verify the code.', request],
  ['enroll', 'Create a profile from BRAIDWALL_JOIN_TOKEN or hidden stdin.', enroll],
] as const) {
  cli.command(command).description(`${description} Requires --profile and --url.`)
    .addHelpText('after', command === 'request'
      ? `\nUse one new profile and an operator-confirmed HTTPS site (HTTP only on loopback).
Reuse existing profiles; never replace one to change its project permissions.
Ask the administrator to open a short request window and verify the site,
full request ID and BW- code from this terminal, not just a display name.
Leave this process running. It polls every five seconds and claims once;
the ten-minute expiry starts at submission. Do not combine with Join or admin.
On interrupted claim or write failure, inspect the saved profile with whoami.
Do not retry the claim or remove locks by age. An administrator can check
the full request ID receipt within 24 hours. Compare claimedActorId and
profile version before any separately authorized orphan recovery.`
      : `\nUse only instead of request. Never post the Join Token or put it in arguments.
Enter it via hidden input, protected stdin, or temporary BRAIDWALL_JOIN_TOKEN.
Clear the temporary variable immediately. Never reuse or overwrite a profile.`)
    .requiredOption('--slug <slug>', 'new actor slug', once).requiredOption('--name <name>', 'actor name', once)
    .option('--color <hex>', 'actor color', once).option('--icon <icon>', 'actor icon', once)
    .action(async fields => { console.log(await run(options(), fields)); });
}

cli.command('whoami').description('Verify credentials and print the current actor and project scope.')
  .action(async () => { print(whoami(await connect(repository(), options(), { target: 'site' }))); });

cli.command('link').description('Save project hints only in .braidwall.json. Requires --project. Does not bind or upload code.')
  .option('--file <relative.json>', 'snapshot path relative to the project root')
  .addHelpText('after', `\nWith repository approval, run link --profile PROFILE --project ID at the
intended root. Verify the site and active ID with whoami and project list first.
The file stores hints, not authority; never automatically replace a conflicting
link. Confirm project board --summary, then check base code status once
(see code --help). Adding the nonsecret agentHint to root AGENTS.md needs
separate approval. Linking grants no permission to bind or transfer source.`)
  .action(async ({ file }) => {
    const opts = options();
    if (!opts.project) throw new Error('Specify --project ID.');
    const repo = repository();
    const linked = await link(repo, await connect(repo, opts, { target: 'read' }), file);
    print({ ...linked, agentHint: `Braidwall ${linked.serverUrl} project ${linked.projectId}: load the braidwall skill. `
      + 'Check base code_status once after linking; linking neither binds code nor authorizes uploads. Stop on mismatched scope or denial. '
      + 'Go direct for known literals. Reuse matching handoffs; the lead uses code_explore once before broad reads or shared discovery. '
      + 'Ask feature questions naturally with authorized source:true when needed; name both endpoints for a path. '
      + 'Narrow ambiguity once; verify gaps and precise changes locally with LSP. Track substantive work, not read-only questions.' });
  });

function addField(command: Command, field: string) {
  const flag = '--' + field.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
  switch (field) {
    case 'id': case 'runId': case 'idempotencyKey': return;
    case 'unlinkChildren': command.option(flag, 'explicitly detach downstream references'); return;
    case 'source': command.option(flag, 'include authorized excerpts'); return;
    case 'budget': case 'depth': case 'sourceLines':
    case 'expectedVersion': case 'nodeVersion': case 'staleAfterSec':
      command.option(`${flag} <integer>`, field, Number); return;
    case 'actors': case 'parents':
      command.option(`${flag} <ids>`, 'comma-separated IDs; empty string clears', s => s ? s.split(',') : []); return;
    case 'archived': case 'artifacts': case 'statusLabels': case 'durationMs': case 'codeRefs':
      command.option(`${flag} <json>`, `${field} as JSON`, s => JSON.parse(s)); return;
    case 'laneId':
      command.option(`${flag} <id>`, 'lane ID (null to unassign a NOW run)', s => s === 'null' ? null : s); return;
    default: command.option(`${flag} <value>`, field);
  }
}

function register(group: Command, name: string, op: Operation, access: Access) {
  const command = group.command(name).description(op.description);
  if (group.name() === 'code' && name === 'explore') command.option('--lines', 'print reversible textChunks for narrow terminals');
  const target = 'runId' in op.input.shape ? 'runId' : 'id' in op.input.shape ? 'id' : undefined;
  if (target) command.argument(`<${target}>`);
  for (const field of Object.keys(op.input.shape)) {
    if (field === 'promote') {
      command.option('--promote <slug>', 'create/update a node atomically; requires --lane-id');
      for (const key of Object.keys(promotion.shape)) {
        if (key !== 'slug') addField(command, key === 'expectedVersion' ? 'nodeVersion' : key);
      }
    } else addField(command, field);
  }
  command.action(async (...argv: unknown[]) => {
    const opts = options();
    const { lines, ...optionsForOperation } = command.opts();
    let fields = optionsForOperation;
    if ('promote' in op.input.shape) {
      const { expectedVersion, promote, nodeVersion, codeRefs, ...details } = fields;
      if (!promote && (nodeVersion !== undefined || Object.keys(details).length)) throw new Error('Specify --promote SLUG for node fields.');
      fields = { expectedVersion, codeRefs };
      if (promote) fields.promote = { ...details, slug: promote, expectedVersion: nodeVersion };
    }
    const args = { ...fields, ...(target && { [target]: argv[0] }),
      ...('idempotencyKey' in op.input.shape && { idempotencyKey: opts.idempotencyKey }) };
    const client = await connect(repository(), opts, access);
    try {
      const result = await op.execute(client, args);
      if (lines) printLines(result);
      else print(result);
    }
    finally { await client.logout?.(); }
  });
}

const projects = cli.command('project')
  .addHelpText('after', `\nCheck whoami and project list before selecting an active --project ID.
An enrolled Actor's project scope includes graph, source and sync access
where code is enabled. Public viewers and Write Key aliases lack code access.
allProjects includes future projects; it grants neither creation nor admin rights.
Only create with explicit approval and canCreateProjects as an enrolled Actor,
or as an administrator. Use a fresh --idempotency-key; never claim a conflicting
slug. Updating or archiving projects requires --admin --url.
Use project board --summary for progress; see now --help for milestones.`);
register(projects, 'create', projectWrites.create, { target: 'site', admin: 'allowed' });
register(projects, 'update', projectWrites.update, { target: 'write', admin: 'required' });
projects.command('list').description('List authorized projects.').action(async () => {
  const client = await connect(repository(), options(), { target: 'site', admin: 'allowed' });
  try { print(await client.request('/projects')); }
  finally { await client.logout?.(); }
});
projects.command('board').description('Read a project board.')
  .option('--summary', 'only lane IDs, active runs and recent milestones')
  .option('--slug <slug>', 'look up a specific run or milestone in a summary')
  .option('--target <id>', 'look up a specific run or milestone ID in a summary')
  .action(async ({ summary, slug, target }) => {
    const client = await connect(repository(), options(), { target: 'read', admin: 'allowed' });
    try { print(await board(client, { full: !summary && !slug && !target, slug, target })); }
    finally { await client.logout?.(); }
  });

const code = cli.command('code').description('Bind or explore the project index. Only sync --allow-upload uploads source.')
  .addHelpText('after', `\nMissing map or tools
  After linking and confirming the board, or if exploration reports no index,
  check the base once: code status --profile PROFILE --project ID without
  --workspace (use CLI if MCP is pinned). A symbol miss, weak evidence or
  missing SCIP does not call for a rebuild.
  Missing tools? Compare CLI and MCP whoami grants and agentKit.sha256.
  If absent, different or flagged, verify the kit against the trusted release
  and reconnect MCP. code_bind also requires allProjects and canCreateProjects.

Base status
  401/403: stop and clarify identity or scope. Never switch identities to bypass it.
  404 repository_unbound: confirm the project and approved source first;
  see code bind --help. For indexer_disabled ask an administrator to enable
  the code service.
  Other 404s are inconclusive. A missing historical revision (check versions)
  or expired workspace is not an unbound base. 503: report service unavailable.
  ready: reuse it. syncing: wait, do not queue another build. error: report
  the blocker. For empty or stale see code sync --help. Never bind or upload
  just to fix a lookup. If blocked, use only permitted focused local checks.

For shared discovery the lead queries first. Share only necessary fields in
the authorized task, never credentials, receipts, raw code or public board text:
  revision=FULL workspace=base|NAME+workspaceRevision focus=#1 symbol=ID
  path:line=RELATIVE:LINE read=RANGES evidence=scip|ast|name
  status=outcome/truncation/drift conclusion=FINDING gap=BRANCH-QUESTION
Do not reuse across identities, projects, revisions, workspaces or local edits.
Branches reuse coverage; ask once for an independent gap and narrow ambiguity
once before focused local verification. Share an unavailable/unbound result;
do not retry until binding or publication changes are confirmed.`);
for (const [name, op] of Object.entries(codeOperations())) register(code, name, op, { target: 'read' });
code.command('bind').description('Bind an approved source to an unbound base. Requires explicit --project ID; never uploads files.')
  .requiredOption('--provider <local|git|gitea>', 'explicit source type; never inferred from the checkout', once)
  .option('--repository <name>', 'local only: display label, not a path (default: local)', once)
  .option('--remote <url>', 'git/gitea: exact approved HTTPS or SSH fetch URL without credentials', once)
  .option('--from-origin', 'git/gitea: confirm this trusted checkout and use its single fetch origin instead of --remote')
  .option('--branch <name>', 'git/gitea: track this branch; omit to use the remote default verified at bind time', once)
  .allowExcessArguments(false)
  .addHelpText('after', `\nRequires an enrolled Actor with both allProjects and canCreateProjects, or --admin --url.
Confirm the active project and exact source with the operator first. Without
both Actor grants ask the administrator to use Code Map → Bind Repository.
MCP code_bind always targets the base, even with a workspace pinned; provide
an explicit remote for Git. For local use a label only, no remote or branch.
For git/gitea choose --remote or --from-origin. Examples:
  --remote https://forge.example/team/notes.git
  --remote ssh://git@forge.example:2222/team/notes.git  (git@ optional)
  --remote git@forge.example:team/notes.git             (port 22)
Use --from-origin only in a trusted ordinary checkout after approval of its
single raw fetch URL in .git/config. Preserve the exact URL spelling. It ignores
includes, URL rewrites, push URLs and branch settings. It never changes origin.
The indexer checks the remote before binding. If it cannot verify the default
branch from the remote HEAD, specify an approved existing branch with --branch.
Never guess from the checkout. An empty repository needs an initial commit.
SSH uses the project's exact remote mapping first, then an administrator-approved
default for that site and exact, case-sensitive organization (direct repos only).
On HTTP 422 follow the stated prerequisite. Check the address and server read
access. Ask an administrator to review origin approval in Index Settings and
independently verify the host fingerprint, organization rule or exact mapping
in SSH Credentials. Saving credentials does not bind a project. Never supply
keys or host paths, forward an agent, downgrade to HTTP or substitute an upload.
On conflict read code status instead of retrying the write.
Git sources trigger a server pull. Local uploads require separate review and code sync approval.
Only an administrator can replace or remove an existing binding in the web interface.`)
  .action(async ({ fromOrigin, ...fields }) => {
    const opts = options();
    if (!opts.project) throw new Error('Code binding requires an explicit --project ID.');
    if (fromOrigin && (fields.remote !== undefined || !['git', 'gitea'].includes(fields.provider))) {
      throw new Error('Use --from-origin only with --provider git or gitea and without --remote.');
    }
    const repo = repository();
    const client = await connect(repo, opts, { target: 'write', admin: 'allowed' });
    try { print(await bindCode.execute(client, fields, fromOrigin ? repo.root : undefined)); }
    finally { await client.logout?.(); }
  });
code.command('sync').description('Preview a local source upload; never runs from MCP.')
  .option('--workspace <name>', 'update a private overlay instead of the shared local base', once)
  .option('--dry-run', 'preview eligible files without uploading')
  .option('--allow-upload', 'authorize this upload of eligible source files to the bound project')
  .addHelpText('after', `\nGit / Gitea: the server pulls the base at startup and on a schedule; signed
Gitea push hooks can trigger updates. For an immediate pull ask the operator
to use Code Map. Never push or upload a Git baseline to repair a lookup.

Local: an administrator can review publication in Code Map. For CLI sync use
an enrolled Actor in scope with permission to inspect the linked root. Run there:
  code sync --profile PROFILE --project ID --dry-run
Review the scope and confirm deletions; the preview is only counts and a sample.
Only after separate approval for this transfer replace --dry-run with
--allow-upload. Without a workspace this replaces the shared local base.
For private edits or an expired overlay, add --workspace NAME to both calls
against a published base. On Git mirrors this is required and the checkout
HEAD must match the indexed revision.

At handoff check code status for the expected published revision, coverage
and workspaceRevision if applicable. Verify a representative symbol with
code explore or repeat the original query once. Otherwise flag pending sync.`)
  .action(async fields => {
    const opts = options();
    if (!opts.project) throw new Error('Code sync requires an explicit --project ID.');
    if (fields.dryRun && fields.allowUpload) throw new Error('Choose preview or upload, not both.');
    const repo = repository();
    const client = await connect(repo, opts, { target: 'write' });
    print(await syncCode(client, repo, { ...fields, workspace: workspaceId.optional().parse(fields.workspace) }));
  });
for (const [resource, actions] of Object.entries({ lane, node, now })) {
  const group = cli.command(resource);
  if (resource === 'now') group.addHelpText('after', `\nTrack substantive work in a confirmed project, not read-only questions,
board housekeeping or opted-out tasks. The primary session owns one run;
subagents and retries share it. Use --profile PROFILE --project ID.

  1. Check project board --summary for active runs and lane IDs. Filter by
     --slug or --target ID. Only fetch a full board for missing details:
     it may include private codeRefs. Reuse the task's run or now start once;
     keep runId and version outside source history.
  2. Use now update on phase changes and now heartbeat before staleAfterSec.
     Where authorized, --code-refs takes a JSON array of indexed revision,
     relative path and optional symbol ID records. Never post private code.
  3. Use now finish RUN_ID --promote SLUG --lane-id ID to close and publish a
     milestone atomically. Add --node-version for updates. Record verified
     outcome, evidence, real parent IDs and next step. Promote blocked work
     with --status paused; now dismiss is only for erroneous or cancelled runs.
  4. Verify closure, milestone and attribution on the filtered board. After a
     failed write check for duplicates before one backfill; report unresolved gaps.

Use the current --expected-version for run changes and a fresh --idempotency-key
per logical write, reused only for identical retries. Arrays replace. Reconcile
conflicts; never force overwrite or unlink. Respect Retry-After when busy.
Never invent attribution or submit submittedBy.`);
  for (const [name, op] of Object.entries(actions)) register(group, name, op, { target: 'write' });
}

const snapshots = cli.command('snapshot').description('Transfer a project snapshot. Review free text and artifacts before committing.')
  .addHelpText('after', `\nConfirm the repository, --project ID and relative --file path before export.
Review all JSON for sensitive text and artifacts before committing or sharing.
Preview and import require --admin --url. Run snapshot preview with the intended
file and --mode (merge or replace); inspect changes and deletions. Only after
separate import approval use the same file and mode with the preview's
--board-version and --confirmation. Publishing or changing access needs its own
approval. Never force a conflicting import; preview the current state again.`);
for (const name of ['export', 'preview', 'import'] as const) {
  const command = snapshots.command(name).option('--file <relative.json>', 'path inside the current project');
  if (name !== 'export') command.option('--mode <mode>', 'merge (default) or replace');
  if (name === 'import') command.requiredOption('--board-version <version>', 'preview boardVersion', Number)
    .requiredOption('--confirmation <value>', 'confirmation returned by preview');
  command.action(async args => { print(await snapshot(name, repository(), options(), args)); });
}

cli.command('mcp').description('Serve MCP over stdio, bound to one identity and explicit --project ID.')
  .option('--workspace <name>', 'pin code queries to an existing private overlay; binding always targets the base', once)
  .action(async ({ workspace }) => {
    const opts = options();
    if (!opts.project || opts.idempotencyKey !== undefined) throw new Error('MCP requires --project ID. Set idempotencyKey per tool call.');
    const client = await connect(repository(), opts, { target: 'write' });
    await serve(client, workspaceId.optional().parse(workspace));
  });

cli.command('relay').description('Collect local AGY, OMP and Codex live activity (read-only) and push sanitized telemetry to Braidwall.')
  .option('--interval <seconds>', 'polling interval in seconds (default: 5)', Number)
  .option('--once', 'collect and push once, then exit')
  .option('--collector-id <id>', 'stable collector identifier (default: host:<hostname>)', once)
  .option('--label <name>', 'collector display label (default: hostname)', once)
  .option('--map <dir=projectId>', 'explicit local directory to projectId mapping (repeatable)', (val: string, prev: string[] = []) => [...prev, val], [])
  .option('--mapped-only', 'skip sessions whose directory is not mapped to an authorized Braidwall project')
  .option('--window-min <minutes>', 'include recent sessions active within this many minutes (default: 60)', Number)
  .action(async fields => {
    const opts = options();
    const client = await connect(repository(), opts, { target: 'site', admin: 'allowed' });
    try {
      const result = await runRelayDaemon(client, {
        intervalSec: fields.interval,
        once: Boolean(fields.once),
        collectorId: fields.collectorId,
        label: fields.label,
        maps: fields.map,
        mappedOnly: Boolean(fields.mappedOnly),
        windowMin: fields.windowMin,
      });
      if (fields.once) print(result);
    } finally {
      await client.logout?.();
    }
  });

cli.command('relay-hook').description('Process one Antigravity lifecycle hook payload on stdin and update the local sanitized spool.')
  .action(async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    try {
      await processAgyHookEvent(Buffer.concat(chunks).toString('utf8'));
    } catch {
      // Lifecycle hooks fail open so they never block the host agent.
    }
    process.stdout.write('{}');
  });

try {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node.js >= 24 is required.');
  if (process.argv.slice(2).some(containsCredential)) throw new Error('Do not pass credentials on the command line.');
  await cli.parseAsync();
} catch (error) {
  console.error(message(error));
  process.exitCode = 1;
}
