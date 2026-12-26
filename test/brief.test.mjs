import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setup } from './helpers.mjs';

const PLAN = `# Plan
goal text
## Contracts
### Shared rules
rules text
### Repository (T1)
repo text
\`\`\`bash
# not a heading (T2)
fence text
\`\`\`
#### Detail
detail text
### Screens (T2)
screens text
## Later milestones (not for builders)
later text
`;

test('a brief holds the task, its own parts of the plan, and a list of what was left out', (t) => {
  const f = setup(t); f.writePlan(); fs.writeFileSync(path.join(f.dir, 'plan.md'), PLAN);
  f.passPlan(); f.ok('plan', '001'); f.ok('brief', '001', 'T3');
  const brief = (id) => fs.readFileSync(path.join(f.dir, 'briefs', `${id}.md`), 'utf8');
  // T3 needs T1, so it sees T1's contracts too, including the untagged part below them.
  for (const re of [/# T3: Task T3/, /- works/, /goal text/, /rules text/, /repo text/, /fence text/, /detail text/]) assert.match(brief('T3'), re);
  for (const re of [/screens text/, /later text/]) assert.doesNotMatch(brief('T3'), re);
  const at = PLAN.split('\n').indexOf('### Screens (T2)') + 1;
  assert.ok(brief('T3').includes(`- lines ${at}-${at + 1}: Screens (T2)`));
  f.ok('brief', '001', 'T2');
  assert.match(brief('T2'), /screens text/); assert.doesNotMatch(brief('T2'), /repo text|detail text/);
});

test('start without a task starts what is free; submit and merge need no extra steps', (t) => {
  const f = setup(t); f.open();
  const out = f.ok('start', '001');
  assert.match(out, /STARTED T1[\s\S]*BRIEF .*T1\.md[\s\S]*STARTED T2[\s\S]*WAIT T3/);
  f.commit('T1', 'a/x.txt', '1');
  fs.writeFileSync(path.join(f.wt('T1'), 'a/x.txt'), 'uncommitted');
  f.no(/NOT RECORDED/, 'check', '001', 'T1', '--submit');
  assert.equal(f.job().tasks[0].state, 'building');
  f.git(f.wt('T1'), 'checkout', '-q', '.');
  const sent = f.ok('check', '001', 'T1', '--submit');
  assert.match(sent, /REVIEW T1 round 1[\s\S]*BRIEF [\s\S]*WRITE .*review-T1-1\.md/); assert.doesNotMatch(sent, /ONLY REVIEW/);
  assert.match(f.ok('brief', '001', 'T1'), /REVIEW T1 round 1/, 'a new session can get the same details');
  f.review('T1', 'VERDICT: PASS\nCOMMIT: SHA\n');
  assert.match(f.ok('verdict', '001', 'T1', '--merge'), /MERGED T1[\s\S]*START T3/);
});

test('a rejected task is not merged, and only a recently active builder is resumed', (t) => {
  const f = setup(t); f.open(); f.ok('start', '001', 'T1');
  const reject = (n, kind) => { f.commit('T1', 'a/x.txt', `v${n}`); f.ok('check', '001', 'T1', '--submit'); f.review('T1', `VERDICT: CHANGES\nCOMMIT: SHA\n- [${kind}] a/x.txt:1 - bad\n`); };
  reject(1, 'small');
  const small = f.ok('verdict', '001', 'T1', '--merge');
  assert.match(small, /ROUTE fixer/); assert.doesNotMatch(small, /AGENT|MERGED/);
  // Pretend the builder finished long ago; the fixer's hand-over just now must not count as the builder's.
  const file = path.join(f.dir, 'job.json'); const j = f.job();
  j.tasks[0].builderIdleSince = new Date(Date.now() - 20 * 60_000).toISOString(); fs.writeFileSync(file, JSON.stringify(j));
  reject(2, 'deep');
  assert.match(f.ok('verdict', '001', 'T1', '--merge'), /ROUTE builder\nAGENT spawn a new/);
  f.commit('T1', 'a/x.txt', 'v3'); f.ok('check', '001', 'T1', '--submit');
  assert.ok(Date.now() - Date.parse(f.job().tasks[0].builderIdleSince) < 60_000);
});

test('a repeat plan check gets only the changes since the last one', (t) => {
  const f = setup(t); f.writePlan();
  const hash = f.ok('check-plan', '001').match(/PLAN (\w+)/)[1];
  fs.writeFileSync(path.join(f.dir, 'plan-check.md'), `VERDICT: CHANGES\nPLAN: ${hash}\n- [fix] x\n`);
  assert.doesNotMatch(f.ok('check-plan', '001'), /SINCE/);
  fs.writeFileSync(path.join(f.dir, 'plan.md'), '# plan\nnew line\n');
  // Running it twice must not lose the changes the checker has not seen.
  f.ok('check-plan', '001');
  const diff = f.ok('check-plan', '001').match(/SINCE LAST CHECK (.*)/)[1].trim();
  assert.match(fs.readFileSync(diff, 'utf8'), /\+new line/);
});

test('a plan over the task limit is told to use milestones', (t) => {
  const f = setup(t);
  f.writePlan({ ...f.plan, tasks: Array.from({ length: 7 }, (_, i) => ({ ...f.plan.tasks[0], id: `T${i + 1}`, files: [`d${i}/`] })) });
  f.no(/7 tasks[\s\S]*milestone/, 'check-plan', '001');
});
