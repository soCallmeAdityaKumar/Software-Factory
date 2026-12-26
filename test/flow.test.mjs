import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setup } from './helpers.mjs';

test('full job: parallel tasks, dependency, final review, landing', (t) => {
  const f = setup(t);
  assert.match(f.open(), /START T1[\s\S]*START T2[\s\S]*WAIT T3 waits for T1/);
  f.no(/T3 cannot start/, 'start', '001', 'T3');
  f.ok('start', '001', 'T1'); f.ok('start', '001', 'T2');
  assert.ok(fs.existsSync(path.join(f.wt('T1'), 'local.properties')), 'ignored local file is copied');
  f.commit('T1', 'a/x.txt', 'one'); f.commit('T2', 'b/x.txt', 'two');
  f.pass('T1');
  assert.match(f.ok('merge', '001', 'T1'), /MERGED T1[\s\S]*START T3/);
  assert.ok(!fs.existsSync(f.wt('T1')), 'merged worktree is removed');
  f.pass('T2');
  assert.match(f.ok('merge', '001', 'T2'), /check final/);
  f.ok('start', '001', 'T3');
  assert.ok(fs.existsSync(path.join(f.wt('T3'), 'a/x.txt')), 'dependent task sees merged work');
  f.no(/Not every task/, 'built', '001', 'final');
  f.commit('T3', 'c/x.txt', 'three'); f.pass('T3'); f.ok('merge', '001', 'T3');
  f.no(/not ready/, 'land', '001');
  assert.match(f.pass('final'), /ready/);
  assert.ok(!fs.existsSync(path.join(f.repo, 'a/x.txt')), 'base is untouched until landing');
  f.ok('land', '001');
  assert.ok(fs.existsSync(path.join(f.repo, 'c/x.txt')));
  assert.equal(f.git(f.repo, 'branch', '--list', 'factory/*'), '');
});

test('conflicts are undone and handed back; overlapping tasks never run together', (t) => {
  const f = setup(t, {}, { T2: { files: ['./a/deep/file.txt'] } });
  assert.match(f.open(), /WAIT T2 waits for T1: both touch/);
  const g = setup(t); g.open(); g.ok('start', '001', 'T1'); g.ok('start', '001', 'T2');
  g.commit('T1', 'shared.txt', 'one'); g.commit('T2', 'shared.txt', 'two');
  g.pass('T1'); g.ok('merge', '001', 'T1'); g.pass('T2');
  assert.match(g.ok('merge', '001', 'T2'), /CONFLICT T2[\s\S]*shared\.txt/);
  assert.equal(g.git(g.wt('main'), 'status', '--porcelain'), '');
  assert.equal(g.job().tasks[1].state, 'conflict');
});

test('finished job can be reworked, even after clean', (t) => {
  const f = setup(t, { tasks: [{ id: 'T1', title: 'x', role: 'builder', review: 'full', ui: false, files: ['a/'], accept: ['y'] }] });
  f.open(); f.ok('start', '001', 'T1'); f.commit('T1', 'a/x.txt', '1'); f.pass('T1'); f.ok('merge', '001', 'T1');
  assert.equal(f.job().state, 'ready');
  f.ok('clean', '001'); f.ok('reopen', '001', 'final');
  f.no(/not ready/, 'land', '001');
  f.commit('main', 'a/x.txt', '2'); f.pass('final');
  fs.writeFileSync(path.join(f.repo, 'shared.txt'), 'my edit'); f.no(/Uncommitted/, 'land', '001');
  f.git(f.repo, 'checkout', '-q', 'shared.txt'); f.ok('land', '001');
});
