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
  .option('--idempotency-key <key>', 'stable key for one write operation', once);

const options = () => cli.opts<Options>();
function print(result: unknown) { console.log(publicJson(result)); }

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
  .action(async ({ file }) => {
    const opts = options();
    if (!opts.project) throw new Error('Specify --project ID.');
    const repo = repository();
    const linked = await link(repo, await connect(repo, opts, { target: 'read' }), file);
    print({ ...linked, agentHint: `Braidwall ${linked.serverUrl} project ${linked.projectId}: load the braidwall skill. `
      + 'Check base code_status once after linking; follow the skill for missing-map setup and maintenance. Linking neither binds code nor authorizes uploads. '
      + 'Use code_explore before broad reads; verify precise changes with local LSP. Track substantive work, not read-only questions.' });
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
    let fields = command.opts();
    if ('promote' in op.input.shape) {
      const { expectedVersion, promote, nodeVersion, codeRefs, ...details } = fields;
      if (!promote && (nodeVersion !== undefined || Object.keys(details).length)) throw new Error('Specify --promote SLUG for node fields.');
      fields = { expectedVersion, codeRefs };
      if (promote) fields.promote = { ...details, slug: promote, expectedVersion: nodeVersion };
    }
    const args = { ...fields, ...(target && { [target]: argv[0] }),
      ...('idempotencyKey' in op.input.shape && { idempotencyKey: opts.idempotencyKey }) };
    const client = await connect(repository(), opts, access);
    try { print(await op.execute(client, args)); }
    finally { await client.logout?.(); }
  });
}

const projects = cli.command('project');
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

const code = cli.command('code').description('Bind or explore the project index. Only sync --allow-upload uploads source.');
for (const [name, op] of Object.entries(codeOperations())) register(code, name, op, { target: 'read' });
code.command('bind').description('Bind an approved source to an unbound base. Requires explicit --project ID; never uploads files.')
  .requiredOption('--provider <local|git|gitea>', 'explicit source type; never inferred from the checkout', once)
  .option('--repository <name>', 'local only: display label, not a path (default: local)', once)
  .option('--remote <url>', 'git/gitea: exact approved HTTPS or SSH fetch URL without credentials', once)
  .option('--from-origin', 'git/gitea: confirm this trusted checkout and use its single fetch origin instead of --remote')
  .option('--branch <name>', 'git/gitea: track this branch; omit to use the remote default verified at bind time', once)
  .allowExcessArguments(false)
  .addHelpText('after', `\nRequires an enrolled Actor with both allProjects and canCreateProjects, or --admin --url.
For git/gitea choose --remote or --from-origin. Examples:
  --remote https://forge.example/team/notes.git
  --remote ssh://git@forge.example:2222/team/notes.git  (git@ optional)
  --remote git@forge.example:team/notes.git             (port 22)
Use --from-origin only after reviewing the raw URL in .git/config. It ignores
includes, URL rewrites, push URLs and branch settings. It never changes origin.
The indexer checks the remote before binding. If it cannot verify the default
branch from the remote HEAD, specify an approved branch with --branch.
SSH uses the project's exact remote mapping first, then an administrator-approved
default for that site and organization. Never supply keys or paths.
On HTTP 422 follow the reported prerequisite. Ask an administrator to check
origin approval, host trust or read access in Index Settings when needed.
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
  for (const [name, op] of Object.entries(actions)) register(group, name, op, { target: 'write' });
}

const snapshots = cli.command('snapshot').description('Transfer a project snapshot. Review free text and artifacts before committing.');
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

try {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node.js >= 24 is required.');
  if (process.argv.slice(2).some(containsCredential)) throw new Error('Do not pass credentials on the command line.');
  await cli.parseAsync();
} catch (error) {
  console.error(message(error));
  process.exitCode = 1;
}
