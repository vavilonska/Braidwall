import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { GraphView } from '../src/model.ts';
import { GraphStore } from '../src/store.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'braidwall-python-'));
  const store = new GraphStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return store;
}

function edges(graph: GraphView, path: string, name: string) {
  const source = [...graph.nodes.values()].find(n => n.path === path && n.name === name);
  assert.ok(source, `Missing ${name} in ${path}`);
  return graph.edges.filter(e => e.source === source.id && e.kind !== 'contains').map(e => {
    const target = graph.nodes.get(e.target)!;
    return [e.kind, e.line, target.path, target.name, target.line, e.evidence];
  });
}

test('unknown, external and shadowed Python receivers do not acquire unrelated members', async t => {
  const graph = await fixture(t).index('a', new Map([
    ['app.py', `import argparse
from pathlib import Path
from pkg import commands as cmd

def load(path):
    with path.open('rb') as stream:
        return decode(stream.read())

def decode(data):
    return data

def main():
    parser = argparse.ArgumentParser()
    parser.error('bad input')
    return load(Path('input'))

def shadow(cmd):
    cmd.execute()
    cmd.stream.open()
    cmd.factory().open()
`],
    ['pkg/commands.py', 'def execute(): pass\n'],
    ['other.py', `class Population:
    def open(self): pass
class _Parser:
    def error(self, text): pass
class ArgumentParser: pass
`],
  ]));
  assert.deepEqual(edges(graph, 'app.py', 'load'), [['calls', 7, 'app.py', 'decode', 9, 'ast']]);
  assert.deepEqual(edges(graph, 'app.py', 'main'), [['calls', 15, 'app.py', 'load', 5, 'ast']]);
  assert.deepEqual(edges(graph, 'app.py', 'shadow'), []);
});

test('Python member calls stay on the declaring class or explicitly imported module', async t => {
  const graph = await fixture(t).index('a', new Map([
    ['pkg/client.py', `from .worker import Worker as Job
from . import worker as jobs
from pkg.worker import submit as start

class Client:
    def run(self):
        self.open()
    def open(self): pass

def launch(job: Job):
    job.open()
    other = Job()
    other.open()
    jobs.submit()
    start()
`],
    ['pkg/worker.py', `class Worker:
    def open(self): pass

def submit(): pass
`],
    ['other.py', 'def submit(): pass\n'],
  ]));
  assert.deepEqual(edges(graph, 'pkg/client.py', 'run'), [['calls', 7, 'pkg/client.py', 'open', 8, 'ast']]);
  assert.deepEqual(edges(graph, 'pkg/client.py', 'launch').filter(([kind]) => kind === 'calls'), [
    ['calls', 11, 'pkg/worker.py', 'open', 2, 'ast'],
    ['calls', 13, 'pkg/worker.py', 'open', 2, 'ast'],
    ['calls', 14, 'pkg/worker.py', 'submit', 4, 'ast'],
    ['calls', 15, 'pkg/worker.py', 'submit', 4, 'ast'],
  ]);
});

test('Python registry values retain the assignment, exact use line and import binding across edits', async t => {
  const store = fixture(t);
  const path = 'pkg/catalog.py';
  const first = await store.index('a', new Map([
    [path, `from . import (
    commands,
    helpers as cb,
)
from .helpers import run as direct
import pkg.helpers as api
import pkg.commands

REGISTRY = {
    'command': Tool(
        commands.commands,
        'commands.commands',  # commands.commands
    ),
    'alias': cb.run,
    'direct': direct,
    'module': api.run,
    'qualified': pkg.commands.commands,
}
`],
    ['pkg/helpers.py', 'def run(): pass\n'],
    ['elsewhere/commands.py', 'def commands(): pass\n'],
  ]));
  const helpers = [14, 15, 16].map(line => ['references', line, 'pkg/helpers.py', 'run', 1, 'ast']);
  assert.deepEqual(edges(first, path, 'REGISTRY'), helpers);
  const graph = await store.index('b', new Map([['pkg/commands.py', '\ndef commands(): pass\n']]));
  assert.deepEqual(edges(graph, path, 'REGISTRY'), [
    ['references', 11, 'pkg/commands.py', 'commands', 2, 'ast'],
    ...helpers,
    ['references', 17, 'pkg/commands.py', 'commands', 2, 'ast'],
  ]);
  assert.deepEqual(edges(graph, path, '.'), [
    ['imports', 2, 'pkg/commands.py', 'commands.py', 1, 'ast'],
    ['imports', 3, 'pkg/helpers.py', 'helpers.py', 1, 'ast'],
  ]);
  const removed = await store.overlay(graph, new Map([['pkg/commands.py', null]]));
  assert.deepEqual(edges(removed, path, 'REGISTRY'), helpers);
});
