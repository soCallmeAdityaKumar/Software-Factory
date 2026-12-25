// Drives the real tool against throwaway git repos, playing the part of the agents.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TOOL = path.join(ROOT, 'skills/factory/scripts/factory.mjs');

export function setup(t, planOver = {}, taskOver = {}) {
  // A space in the path, because Windows user folders often have one.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory test '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const repo = path.join(root, 'repo');
  const env = { ...process.env, FACTORY_HOME: path.join(root, 'home') };
  const git = (cwd, ...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
  };
  const run = (...a) => { const r = spawnSync(process.execPath, [TOOL, ...a], { env, encoding: 'utf8' }); return { ok: r.status === 0, out: r.stdout + r.stderr }; };
  const ok = (...a) => { const r = run(...a); assert.ok(r.ok, `${a.join(' ')}\n${r.out}`); return r.out; };
  const no = (re, ...a) => { const r = run(...a); assert.ok(!r.ok, `${a.join(' ')} should have been refused\n${r.out}`); assert.match(r.out, re); return r.out; };
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 't'); git(repo, 'config', 'user.email', 't@example.com');
  fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'local.properties\n');
  fs.writeFileSync(path.join(repo, 'local.properties'), 'sdk.dir=x\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  ok('init', '--repo', repo, '--title', 'Add things!');
  const dir = path.join(root, 'home/jobs/001-add-things');
  const task = (id, files, extra = {}) => ({ id, title: `Task ${id}`, role: 'builder', review: 'full', ui: false, needs: [], files, accept: ['works'], ...extra, ...taskOver[id] });
  const plan = {
    approval: false, risk: null, checks: [{ name: 'no-bug', run: '! grep -rq BUG --include=*.txt .' }],
    tasks: [task('T1', ['a/']), task('T2', ['b/']), task('T3', ['c/'], { needs: ['T1'] })], ...planOver,
  };
  const wt = (id) => path.join(root, 'home/wt/001', id);
  const writePlan = (p = plan) => { fs.writeFileSync(path.join(dir, 'plan.md'), '# plan'); fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify(p)); };
  const passPlan = () => { const h = ok('check-plan', '1'.padStart(3, '0')).match(/PLAN (\w+)/)[1]; fs.writeFileSync(path.join(dir, 'plan-check.md'), `VERDICT: PASS\nPLAN: ${h}\n`); };
  const commit = (id, file, text) => { const f = path.join(wt(id), file); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); git(wt(id), 'add', '.'); git(wt(id), 'commit', '-qm', `edit ${file}`); };
  const review = (id, body, sha = git(wt(id === 'final' ? 'main' : id), 'rev-parse', 'HEAD')) => {
    const round = job().tasks.concat(job().final).find((x) => x.id === id).rounds + 1;
    fs.writeFileSync(path.join(dir, `review-${id}-${round}.md`), body.replace('SHA', sha));
  };
  const job = () => JSON.parse(fs.readFileSync(path.join(dir, 'job.json'), 'utf8'));
  const pass = (id) => { ok('check', '001', id); ok('built', '001', id); review(id, 'VERDICT: PASS\nCOMMIT: SHA\n'); return ok('verdict', '001', id); };
  const open = () => { writePlan(); passPlan(); return ok('plan', '001'); };
  return { root, repo, env, git, run, ok, no, dir, plan, wt, writePlan, passPlan, commit, review, job, pass, open };
}
