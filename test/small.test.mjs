import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setup } from './helpers.mjs';

const one = (extra = {}) => ({ id: 'T1', title: 'x', role: 'builder', review: 'full', ui: false, files: ['a/'], accept: ['y'], ...extra });

test('small job: no plan check, one full review with every check, then ready to land', (t) => {
  const f = setup(t, { checks: [{ name: 'quick', run: 'true' }, { name: 'no-bug', run: '! grep -rq BUG --include=*.txt .' }], tasks: [one({ checks: ['quick'] })] });
  f.writePlan();
  f.no(/plan-check\.md/, 'plan', '001');
  assert.match(f.ok('check-plan', '001'), /SMALL/);
  assert.match(f.ok('plan', '001', '--quick'), /START T1/);
  f.ok('start', '001', 'T1'); f.commit('T1', 'a/x.txt', 'BUG');
  // The task names one check, but nothing runs later, so all of them count.
  f.no(/FAIL no-bug/, 'check', '001', 'T1', '--submit');
  assert.equal(f.job().tasks[0].state, 'building');
  f.commit('T1', 'a/x.txt', 'fine');
  assert.match(f.ok('check', '001', 'T1', '--submit'), /ONLY REVIEW/);
  f.review('T1', 'VERDICT: CHANGES\nCOMMIT: SHA\n- [small] a/x.txt:1 - bad\n'); f.ok('verdict', '001', 'T1', '--merge');
  f.commit('T1', 'a/x.txt', 'better');
  assert.doesNotMatch(f.ok('check', '001', 'T1', '--submit'), /ONLY REVIEW/, 'a fix gets a normal repeat review');
  f.review('T1', 'VERDICT: PASS\nCOMMIT: SHA\n');
  assert.match(f.ok('verdict', '001', 'T1', '--merge'), /MERGED T1\nPASS final/);
  assert.equal(f.job().state, 'ready');
  f.ok('land', '001');
  assert.ok(fs.existsSync(path.join(f.repo, 'a/x.txt')));
});

test('the short route is refused for anything bigger, riskier or lightly reviewed', (t) => {
  const f = setup(t);
  const tryQuick = (re, over) => { f.writePlan({ ...f.plan, ...over }); f.no(re, 'plan', '001', '--quick'); assert.doesNotMatch(f.ok('check-plan', '001'), /SMALL/); };
  tryQuick(/more than one task/, {});
  tryQuick(/risky \(login\)/, { tasks: [one()], risk: 'login' });
  tryQuick(/approve the plan first/, { tasks: [one()], approval: true });
  tryQuick(/"full" review/, { tasks: [one({ review: 'light' })] });
});

test('one light task still gets a final review', (t) => {
  const f = setup(t, { tasks: [one({ review: 'light' })] });
  f.open(); f.ok('start', '001', 'T1'); f.commit('T1', 'a/x.txt', '1'); f.pass('T1');
  assert.match(f.ok('merge', '001', 'T1'), /final is pending/);
  f.no(/not ready/, 'land', '001');
});

test('content that was not reviewed never skips the final review', (t) => {
  const f = setup(t, { tasks: [one()] });
  f.open(); f.ok('start', '001', 'T1'); f.commit('T1', 'a/x.txt', '1'); f.pass('T1');
  f.commit('main', 'b/other.txt', 'unreviewed');
  assert.match(f.ok('merge', '001', 'T1'), /final is pending/);
  f.no(/not ready/, 'land', '001');
});
