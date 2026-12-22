import { build } from 'esbuild';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const options = {
  target: 'node24', platform: 'node', format: 'esm', bundle: true, logLevel: 'info',
  legalComments: 'inline',
  banner: { js: "import {createRequire as __bwRequire} from 'node:module'; const require = __bwRequire(import.meta.url);" },
};
const bundle = 'packages/cli/dist/braidwall.mjs';
await Promise.all([
  build({ ...options, entryPoints: ['packages/shared/src/index.ts'], outfile: 'packages/shared/dist/index.mjs' }),
  build({ ...options, entryPoints: ['packages/server/src/index.ts'], outfile: 'packages/server/dist/index.mjs' }),
  build({ ...options, entryPoints: ['packages/indexer/src/index.ts'], outfile: 'packages/indexer/dist/index.mjs',
    external: ['@google-cloud/spannercg', 'gpt-tokenizer'] }),
  build({ ...options, entryPoints: ['packages/cli/src/bin.ts'], outfile: bundle, minify: true }),
]);
await chmod(bundle, 0o755);
const dir = 'packages/server/dist/agent-kit';
await mkdir(dir, { recursive: true });
const checksums = [];
for (const path of [bundle, 'skills/braidwall/SKILL.md']) {
  const data = await readFile(path);
  const name = path.split('/').at(-1);
  await writeFile(dir + '/' + name, data);
  checksums.push(createHash('sha256').update(data).digest('hex') + '  ' + name);
}
await writeFile(dir + '/SHA256SUMS', checksums.join('\n') + '\n');
