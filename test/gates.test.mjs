import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setup } from './helpers.mjs';

test('building waits for a checked plan, plan approval and design approval', (t) => {
  const f = setup(t, { approval: true }, { T1: { ui: true } });
  f.writePlan();
  f.no(/plan-check\.md/, 'plan', '001');
  f.passPlan();
  f.writePlan({ ...f.plan, risk: 'changed after the check' });
  f.no(/for the current plan/, 'plan', '001');
  f.writePlan(); f.passPlan();
  assert.match(f.ok('plan', '001'), /NEXT plan-review/);
  f.no(/not approved the plan/, 'start', '001', 'T2');
  assert.match(f.ok('approve-plan', '001'), /NEXT design/);
  f.no(/design has not been made/, 'start', '001', 'T2');
  f.no(/design\.md is missing/, 'design', '001');
  fs.mkdirSync(path.join(f.dir, 'design'));
  fs.writeFileSync(path.join(f.dir, 'design.md'), 'd'); fs.writeFileSync(path.join(f.dir, 'design/index.html'), 'v1');
  f.no(/not waiting for design approval/, 'approve-design', '001');
  f.ok('design', '001');
  f.no(/not approved the design/, 'start', '001', 'T1');
  fs.writeFileSync(path.join(f.dir, 'design/index.html'), 'v2');
  f.no(/changed after it was shown/, 'approve-design', '001');
  f.ok('answer', '001', 'bigger', 'title'); f.ok('redesign', '001'); f.ok('design', '001');
  assert.match(f.ok('approve-design', '001'), /START T1/);
  fs.writeFileSync(path.join(f.dir, 'design/index.html'), 'v3');
  f.no(/changed after the developer approved/, 'start', '001', 'T1');
  fs.writeFileSync(path.join(f.dir, 'design/index.html'), 'v2');
  fs.writeFileSync(path.join(f.dir, 'plan.md'), 'edited'); f.no(/plan files changed/, 'start', '001', 'T1');
  fs.writeFileSync(path.join(f.dir, 'plan.md'), '# plan');
  f.ok('start', '001', 'T1');
  assert.match(fs.readFileSync(path.join(f.dir, 'answers.md'), 'utf8'), /bigger title/);
});

test('bad plans are rejected with every problem listed', (t) => {
  const f = setup(t);
  f.writePlan({ approval: 'no', risk: null, checks: [{ name: 'x', run: 'true', cwd: '../..' }], copy: ['C:/secret'], tasks: [{ id: 'T1', title: 'x', role: 'designer', review: 'full', files: ['a'], accept: ['a'], needs: ['T9'] }] });
  const out = f.no(/approval/, 'check-plan', '001');
  for (const re of [/cwd leaves/, /copy path/, /role must/, /"ui"/, /unknown task T9/]) assert.match(out, re);
  f.writePlan({ ...f.plan, tasks: f.plan.tasks.map((x) => (x.id === 'T1' ? { ...x, needs: ['T3'] } : x)) });
  f.no(/cycle/, 'check-plan', '001');
});

test('risky change needs two final passes at the same commit', (t) => {
  const f = setup(t, { risk: 'login', tasks: [{ id: 'T1', title: 'x', role: 'builder', review: 'full', ui: false, files: ['a/'], accept: ['y'] }] });
  f.open(); f.ok('start', '001', 'T1'); f.commit('T1', 'a/x.txt', '1'); f.pass('T1'); f.ok('merge', '001', 'T1');
  assert.match(f.pass('final'), /SECOND REVIEW REQUIRED/);
  f.no(/not ready/, 'land', '001');
  assert.match(f.run('verdict', '001', 'final').out, /review-final-2\.md does not exist/);
  f.review('final', 'VERDICT: PASS\nCOMMIT: SHA\n'); assert.match(f.ok('verdict', '001', 'final'), /ready/);
});
