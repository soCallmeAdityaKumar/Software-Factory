import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setup } from './helpers.mjs';

test('work cannot reach review or merge without honest checks and verdicts', (t) => {
  const f = setup(t); f.open(); f.ok('start', '001', 'T1');
  f.no(/no committed changes/, 'built', '001', 'T1');
  f.commit('T1', 'a/x.txt', 'BUG');
  f.no(/not run on/, 'built', '001', 'T1');
  f.no(/FAIL no-bug/, 'check', '001', 'T1');
  f.no(/failed, see/, 'built', '001', 'T1');
  fs.writeFileSync(path.join(f.wt('T1'), 'a/x.txt'), 'fine');
  assert.match(f.run('check', '001', 'T1').out, /NOT RECORDED/);
  f.no(/Uncommitted/, 'built', '001', 'T1');
  f.commit('T1', 'a/x.txt', 'fine'); f.ok('check', '001', 'T1'); f.ok('built', '001', 'T1');
  f.no(/only a task that passed/, 'merge', '001', 'T1');
  f.review('T1', 'VERDICT: PASS\nCOMMIT: SHA\n- [small] a:1 - bad'); f.no(/lists blocking findings/, 'verdict', '001', 'T1');
  f.review('T1', 'VERDICT: CHANGES\nCOMMIT: SHA\n'); f.no(/lists no/, 'verdict', '001', 'T1');
  f.review('T1', 'VERDICT: PASS\nCOMMIT: SHA\n', 'deadbeef'); f.no(/now at/, 'verdict', '001', 'T1');
  f.review('T1', 'VERDICT: CHANGES\nCOMMIT: SHA\n- [small] a/x.txt:1 - bad\n');
  assert.match(f.ok('verdict', '001', 'T1'), /ROUTE fixer/);
  f.no(/Nothing was fixed/, 'built', '001', 'T1');
  f.commit('T1', 'a/x.txt', 'better'); f.pass('T1');
  f.commit('T1', 'a/y.txt', 'sneaky'); f.no(/changed after it passed/, 'merge', '001', 'T1');
});

test('stops for the developer at the round limit, then allows one more', (t) => {
  const f = setup(t); f.open(); f.ok('start', '001', 'T1');
  const bounce = (n) => { f.commit('T1', 'a/x.txt', `v${n}`); f.ok('check', '001', 'T1'); f.ok('built', '001', 'T1'); f.review('T1', 'VERDICT: CHANGES\nCOMMIT: SHA\n- [deep] a/x.txt:1 - bad\n'); return f.ok('verdict', '001', 'T1'); };
  assert.match(bounce(1), /ROUTE builder/); bounce(2);
  assert.match(bounce(3), /ROUND LIMIT/);
  assert.ok(f.job().question);
  f.no(/blocked/, 'built', '001', 'T1');
  f.ok('reopen', '001', 'T1');
  assert.match(bounce(4), /ROUND LIMIT/);
});

test('failures from before the job are reported but do not block until fixed once', (t) => {
  const f = setup(t, { checks: [{ name: 'broken', run: 'test -f a/fix.txt' }] }); f.open();
  f.no(/failed before any work/, 'check', '001', 'final', '--baseline');
  f.ok('start', '001', 'T2'); f.commit('T2', 'b/x.txt', '1');
  f.run('check', '001', 'T2'); f.ok('built', '001', 'T2');
  f.ok('start', '001', 'T1'); f.commit('T1', 'a/fix.txt', '1'); f.ok('check', '001', 'T1');
  assert.deepEqual(f.job().knownFailing, []);
});
