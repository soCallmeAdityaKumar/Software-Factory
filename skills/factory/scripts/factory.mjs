#!/usr/bin/env node
// Job tool for the /factory skill. Owns job.json, git worktrees, checks and merges.
// The agents supply judgement; this file enforces the rules they must not skip:
//   - work reaches review only when committed and passing its checks
//   - nothing is built before the plan is checked and the developer approved the design
//   - a verdict counts only for the exact commit that was reviewed
//   - a task merges only when both of the above hold for its current HEAD
// No dependencies beyond Node 18+ and git.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.resolve(process.env.FACTORY_HOME || path.join(os.homedir(), '.claude-factory'));
const JOBS = path.join(HOME, 'jobs');
const CONFIG = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'config.json'), 'utf8'));
const PORT = Number(process.env.FACTORY_PORT || CONFIG.dashboardPort);
const WIN = process.platform === 'win32';

const ROLES = ['builder', 'fixer'];
const ACTIVE = ['building', 'review', 'fixing', 'passed', 'conflict', 'blocked'];
const MAX_PARALLEL = CONFIG.maxParallelTasks;
const MAX_ROUNDS = CONFIG.maxReviewRounds;
const MAX_TASKS = CONFIG.maxTasksPerJob;
// A subagent's prompt cache lasts about five minutes. After that, resuming it pays for its whole context again.
const RESUME_WITHIN_MIN = CONFIG.resumeWithinMin;
// Ignored files a fresh worktree usually needs before it can build.
const DEFAULT_COPY = CONFIG.alwaysCopyIfIgnored;

class Refusal extends Error {}
const refuse = (msg) => { throw new Refusal(msg); };
const now = () => new Date().toISOString();
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// ---------- git ----------

function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync('git', ['-c', 'core.longpaths=true', ...args], { cwd, encoding: 'utf8', maxBuffer: 64e6 });
  if (r.error) refuse(`git could not run in ${cwd}: ${r.error.message}`);
  if (r.status !== 0 && !allowFail) refuse(`git ${args.join(' ')} failed in ${cwd}\n${(r.stderr || r.stdout).trim()}`);
  return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr.trim() };
}
const head = (cwd) => git(cwd, ['rev-parse', 'HEAD']).out;
const dirty = (cwd) => git(cwd, ['status', '--porcelain']).out;

// ---------- locks and state ----------

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const removeLock = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });

// The pid in a lock, or null while it has none.
function lockOwner(lockDir) {
  try { return Number(fs.readFileSync(path.join(lockDir, 'pid'), 'utf8')) || null; } catch { return null; }
}

// Removes a lock whose owner died. Another process may release it and a third take it while we look, so:
// one process at a time, and the lock must still name the owner after that owner was seen to be dead.
function breakIfStale(lockDir) {
  const older = (dir, ms) => { try { return Date.now() - fs.statSync(dir).mtimeMs > ms; } catch { return false; } };
  const abandoned = () => {
    const pid = lockOwner(lockDir);
    // Without a pid it was either just created, or its owner died before writing one.
    return pid ? !alive(pid) && lockOwner(lockDir) === pid : older(lockDir, 10_000) && lockOwner(lockDir) === null;
  };
  if (!abandoned()) return;
  const guard = `${lockDir}.break`;
  try { fs.mkdirSync(guard); } catch {
    if (older(guard, 10_000)) removeLock(guard);
    return;
  }
  try { if (abandoned()) removeLock(lockDir); } finally { removeLock(guard); }
}

function acquire(lockDir, waitMs) {
  const deadline = Date.now() + waitMs;
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(path.join(lockDir, 'pid'), String(process.pid));
      return () => removeLock(lockDir);
    } catch (e) {
      // Windows reports EPERM while another process is deleting the directory.
      if (!['EEXIST', 'EPERM', 'ENOENT'].includes(e.code)) throw e;
    }
    breakIfStale(lockDir);
    if (Date.now() > deadline) refuse(`Timed out waiting for ${lockDir}`);
    else sleep(100);
  }
}

const jobDir = (id) => path.join(JOBS, id);

function resolveId(ref) {
  if (!ref) refuse('Job id missing. Run "status" to list jobs.');
  const all = listIds();
  const hits = all.includes(ref) ? [ref] : all.filter((id) => id.startsWith(`${ref}-`));
  if (hits.length !== 1) refuse(`No single job matches "${ref}". Jobs: ${all.join(', ') || 'none'}`);
  return hits[0];
}

const listIds = () => (fs.existsSync(JOBS) ? fs.readdirSync(JOBS).filter((d) => /^\d{3,}-/.test(d)).sort() : []);

function read(id) {
  // A reader can land in the middle of the rename on Windows, so retry briefly.
  for (let i = 0; ; i++) {
    try { return JSON.parse(fs.readFileSync(path.join(jobDir(id), 'job.json'), 'utf8')); } catch (e) {
      if (i >= 20) refuse(`Cannot read job ${id}: ${e.message}`);
      sleep(25);
    }
  }
}

function write(job) {
  job.updated = now();
  const file = path.join(jobDir(job.id), 'job.json');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2));
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (i >= 40) throw e;
      sleep(25);
    }
  }
}

function mutate(id, fn) {
  const release = acquire(path.join(jobDir(id), '.lock'), 120_000);
  try {
    const job = read(id);
    const result = fn(job);
    write(job);
    return result;
  } finally { release(); }
}

const event = (job, text) => { job.events.push({ at: now(), text }); };

function unitOf(job, unitId) {
  if (unitId === 'final') return job.final ?? refuse('This job has no accepted plan yet. Run "plan" first.');
  return job.tasks.find((t) => t.id === unitId)
    ?? refuse(`No task "${unitId}" in ${job.id}. Tasks: ${job.tasks.map((t) => t.id).join(', ') || 'none'}, final`);
}

const treeRoot = (job) => path.join(HOME, 'wt', job.id.split('-')[0]);
const treeOf = (job, unit) => path.join(treeRoot(job), unit.id === 'final' ? 'main' : unit.id);
const taskBranch = (job, task) => `${job.branch}--${task.id}`;

// ---------- shell ----------

function findBash() {
  if (!WIN) return 'bash';
  const fromEnv = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  // Plain "bash" on PATH may be WSL, which sees a different filesystem.
  const exec = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout?.trim();
  const candidate = exec && path.resolve(exec, '..', '..', '..', 'bin', 'bash.exe');
  return candidate && fs.existsSync(candidate) ? candidate : refuse('Git Bash not found. Install Git for Windows or set CLAUDE_CODE_GIT_BASH_PATH.');
}

function killTree(child) {
  if (WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']);
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }
}

// Output goes to a file, not a pipe: Gradle daemons inherit pipes and keep them open.
function runLogged(command, cwd, logFile, timeoutMin) {
  return new Promise((resolve) => {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const fd = fs.openSync(logFile, 'w');
    fs.writeSync(fd, `$ ${command}\n# in ${cwd}\n\n`);
    const started = Date.now();
    let timedOut = false;
    const child = spawn(findBash(), ['-c', command], { cwd, stdio: ['ignore', fd, fd], detached: !WIN, windowsHide: true });
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMin * 60_000);
    const done = (code, note) => {
      clearTimeout(timer);
      if (note) fs.appendFileSync(logFile, `\n${note}\n`);
      try { fs.closeSync(fd); } catch { /* closed */ }
      resolve({ ok: code === 0 && !timedOut, seconds: Math.round((Date.now() - started) / 1000), log: logFile });
    };
    child.on('error', (e) => done(1, `Could not start: ${e.message}`));
    child.on('exit', (code) => done(code, timedOut ? `Timed out after ${timeoutMin} min` : null));
  });
}

const tail = (file, lines) => fs.readFileSync(file, 'utf8').trimEnd().split(/\r?\n/).slice(-lines).join('\n');

// ---------- plan validation ----------

const scopeOf = (p) => p.replace(/\\/g, '/').replace(/^\.\//, '').split('*')[0];
const pathsOverlap = (a, b) => a.startsWith(b) || b.startsWith(a);
const overlaps = (a, b) => a.files.some((x) => b.files.some((y) => pathsOverlap(scopeOf(x), scopeOf(y))));

function insideTree(p) {
  const n = path.posix.normalize(String(p).replace(/\\/g, '/'));
  return !(n.startsWith('..') || n.startsWith('/') || /^[a-zA-Z]:/.test(n));
}

function validatePlan(p) {
  const bad = [];
  const str = (v) => typeof v === 'string' && v.trim() !== '';
  if (!Array.isArray(p.tasks) || !p.tasks.length) refuse('tasks.json needs a non-empty "tasks" array.');
  if (!Array.isArray(p.checks) || !p.checks.length) refuse('tasks.json needs a non-empty "checks" array: without checks nothing can be verified.');
  if (typeof p.approval !== 'boolean') bad.push('"approval" must be true or false');
  if (p.risk !== null && !str(p.risk)) bad.push('"risk" must be null or a short reason');
  const checkNames = new Set();
  for (const c of p.checks) {
    if (!str(c.name) || !/^[\w-]+$/.test(c.name)) bad.push(`check name "${c.name}" must use only letters, digits, - and _`);
    if (!str(c.run)) bad.push(`check "${c.name}" has no "run" command`);
    if (checkNames.has(c.name)) bad.push(`duplicate check "${c.name}"`);
    if (c.cwd && !insideTree(c.cwd)) bad.push(`check "${c.name}" cwd leaves the repo`);
    checkNames.add(c.name);
  }
  for (const f of p.copy ?? []) if (!insideTree(f)) bad.push(`copy path "${f}" leaves the repo`);
  if (p.tasks.length > MAX_TASKS) bad.push(`${p.tasks.length} tasks is more than one job may have (${MAX_TASKS}). Plan the first milestone and list the rest under "Later milestones" in plan.md`);
  const ids = new Set();
  for (const t of p.tasks) {
    if (!/^T\d+$/.test(t.id ?? '')) bad.push(`task id "${t.id}" must look like T1`);
    if (ids.has(t.id)) bad.push(`duplicate task ${t.id}`);
    ids.add(t.id);
    if (!str(t.title)) bad.push(`${t.id} has no title`);
    if (!ROLES.includes(t.role)) bad.push(`${t.id} role must be one of ${ROLES.join(', ')}`);
    if (!['full', 'light'].includes(t.review)) bad.push(`${t.id} review must be "full" or "light"`);
    if (typeof t.ui !== 'boolean') bad.push(`${t.id} needs "ui": true if it changes what users see, otherwise false`);
    if (!Array.isArray(t.files) || !t.files.length || !t.files.every(str)) bad.push(`${t.id} needs "files": the paths it will touch`);
    if (!Array.isArray(t.accept) || !t.accept.length) bad.push(`${t.id} needs "accept": how to tell it is done`);
    for (const c of t.checks ?? []) if (!checkNames.has(c)) bad.push(`${t.id} names unknown check "${c}"`);
  }
  for (const t of p.tasks) for (const d of t.needs ?? []) if (!ids.has(d)) bad.push(`${t.id} needs unknown task ${d}`);
  if (!bad.length) {
    const done = new Set();
    let left = [...p.tasks];
    while (left.length) {
      const free = left.filter((t) => (t.needs ?? []).every((d) => done.has(d)));
      if (!free.length) { bad.push(`dependency cycle among ${left.map((t) => t.id).join(', ')}`); break; }
      free.forEach((t) => done.add(t.id));
      left = left.filter((t) => !done.has(t.id));
    }
  }
  if (bad.length) refuse(`tasks.json is not valid:\n- ${bad.join('\n- ')}`);
}

// ---------- gates before building ----------

function hashFiles(root, files) {
  const h = createHash('sha256');
  for (const f of files) h.update(f).update('\0').update(fs.readFileSync(path.join(root, f))).update('\0');
  return h.digest('hex').slice(0, 12);
}

const planHash = (id) => hashFiles(jobDir(id), ['plan.md', 'tasks.json']);

function designHash(id) {
  const dir = jobDir(id);
  const walk = (rel) => fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(`${rel}/${e.name}`) : [`${rel}/${e.name}`]));
  return hashFiles(dir, ['design.md', ...walk('design').sort()]);
}

function loadPlan(id) {
  const dir = jobDir(id);
  if (!fs.existsSync(path.join(dir, 'plan.md'))) refuse('plan.md is missing.');
  let p;
  try { p = JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8').replace(/^\uFEFF/, '')); } catch (e) { refuse(`Cannot read tasks.json: ${e.message}`); }
  validatePlan(p);
  return p;
}

// Small enough to skip the separate plan check: one task, nothing risky, nothing to approve.
function notQuick(p) {
  if (p.tasks.length !== 1) return 'it has more than one task';
  if (p.risk) return `it is risky (${p.risk})`;
  if (p.approval) return 'the developer should approve the plan first';
  if (p.tasks[0].review !== 'full') return 'its only task needs a "full" review, because no other review follows';
  return null;
}

// With one task, its full review already covers the whole change, so a final review would read the same diff again.
const soleReview = (job) => job.tasks.length === 1 && job.tasks[0].review === 'full' && !job.risk;

function lastPlanCheck(id) {
  const file = path.join(jobDir(id), 'plan-check.md');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  return { passed: /^VERDICT: PASS\s*$/m.test(text), hash: text.match(/^PLAN: (\w+)\s*$/m)?.[1] };
}

const needsDesign = (job) => job.tasks.some((t) => t.ui);

function gateState(job) {
  if (job.approval && job.planApproved !== job.planHash) return 'plan-review';
  if (needsDesign(job) && !job.designApproved) return 'design';
  return 'building';
}

const GATE_HELP = {
  planning: 'the plan has not been accepted yet',
  'plan-review': 'the developer has not approved the plan',
  design: 'the design has not been made yet',
  'design-review': 'the developer has not approved the design',
};

function requireOpenGate(job) {
  if (job.state !== 'building') refuse(`Building has not opened: ${GATE_HELP[job.state] ?? `job is ${job.state}`}.`);
  if (planHash(job.id) !== job.planHash) refuse('The plan files changed after they were checked. Restore them, or if no task has started, run "check-plan" and "plan" again.');
  if (needsDesign(job) && designHash(job.id) !== job.designApproved) refuse('The design files changed after the developer approved them. Restore them, or run "redesign" and get approval again.');
}

function openGate(id) {
  const state = mutate(id, (j) => {
    j.state = gateState(j);
    j.question = j.state === 'plan-review' ? 'Read plan.md and approve it, or say what to change.' : null;
    return j.state;
  });
  if (state === 'building') commands.next([id]);
  else console.log(`NEXT ${state}: ${GATE_HELP[state]}`);
}

// ---------- task briefs ----------

// Splits markdown at its headings, ignoring "#" lines inside code fences.
function sectionsOf(text) {
  const out = [{ level: 0, title: '', from: 1, lines: [] }];
  let fence = null;
  text.split(/\r?\n/).forEach((line, i) => {
    const mark = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (mark && !fence) fence = mark;
    else if (mark && mark[0] === fence[0] && mark.length >= fence.length && !line.trim().slice(mark.length)) fence = null;
    const h = !mark && !fence && line.match(/^(#{1,6})\s+(.*)$/);
    if (h) out.push({ level: h[1].length, title: h[2], from: i + 1, lines: [] });
    out.at(-1).lines.push(line);
  });
  return out;
}

// One file with everything a task needs from the plan, so agents do not each read all of it.
// A section whose heading names tasks goes to those tasks and to the ones that directly need them; other sections go to everyone,
// except those marked "(not for builders)".
// What is left out is listed with its line numbers, so a wrong heading hides nothing.
function writeBrief(job, task) {
  const dir = jobDir(job.id);
  const wanted = new Set([task.id, ...(task.needs ?? [])]);
  const known = new Set(job.tasks.map((t) => t.id));
  const shown = []; const hidden = []; const parents = [];
  for (const s of sectionsOf(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8'))) {
    while (parents.length && parents.at(-1).level >= s.level) parents.pop();
    const named = (s.title.match(/\bT\d+\b/g) ?? []).filter((x) => known.has(x));
    const ids = /\(not for builders\)/i.test(s.title) ? ['none'] : named.length ? named : parents.at(-1)?.ids ?? [];
    parents.push({ level: s.level, ids });
    if (!ids.length || ids.some((x) => wanted.has(x))) shown.push(...s.lines);
    else hidden.push(`- lines ${s.from}-${s.from + s.lines.length - 1}: ${s.title}`);
  }
  const list = (items) => (items ?? []).map((x) => `- ${typeof x === 'string' ? x : JSON.stringify(x)}`).join('\n');
  const design = path.join(dir, 'design.md');
  const text = [
    `# ${task.id}: ${task.title}`,
    `Made from tasks.json and plan.md in ${dir}. Read this instead of those files.`,
    `Role ${task.role}, ${task.review} review, UI ${task.ui ? 'yes' : 'no'}, needs ${task.needs?.join(', ') || 'nothing'}, checks ${checksFor(job, task).map((c) => c.name).join(', ')}`,
    task.brief && `## What to build\n\n${task.brief}`,
    `## Accept\n\n${list(task.accept)}`,
    `## Files\n\n${list(task.files)}`,
    `---\n\nFrom plan.md:\n\n${shown.join('\n').trim()}`,
    hidden.length && `---\n\nParts of plan.md left out here. Read one only if your work touches it:\n\n${hidden.join('\n')}`,
    task.ui && fs.existsSync(design) && `---\n\nApproved design. Mockup: ${path.join(dir, 'design', 'index.html')}\n\n${fs.readFileSync(design, 'utf8').trim()}`,
  ].filter(Boolean).join('\n\n');
  const file = path.join(dir, 'briefs', `${task.id}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${text}\n`);
  return file;
}

// Everything a reviewer needs to be given.
function reviewLines(job, unit) {
  const tree = treeOf(job, unit);
  const isFinal = unit.id === 'final';
  const round = unit.rounds + 1;
  return [
    `REVIEW ${unit.id} round ${round}`,
    `WORKTREE ${tree}`,
    `COMMIT ${head(tree)}`,
    `DIFF git diff ${isFinal ? job.baseSha : job.branch}...HEAD`,
    unit.reviewedSha && `SINCE LAST REVIEW git diff ${unit.reviewedSha}..HEAD`,
    !isFinal && `BRIEF ${writeBrief(job, unit)}`,
    // Later rounds only check the fixes, as for any other work.
    !isFinal && round === 1 && soleReview(job) && 'ONLY REVIEW: this task is the whole job and no final review follows, so judge it against the full request',
    `WRITE ${path.join(jobDir(job.id), `review-${unit.id}-${round}.md`)}`,
  ].filter(Boolean).join('\n');
}

// ---------- worktrees ----------

function copyIgnored(job, tree) {
  for (const rel of new Set([...DEFAULT_COPY, ...(job.copy ?? [])])) {
    const from = path.join(job.repo, rel);
    const to = path.join(tree, rel);
    if (!fs.existsSync(from) || fs.existsSync(to)) continue;
    // Only ignored files: anything else would show up as an uncommitted change.
    if (!git(job.repo, ['check-ignore', '-q', rel], { allowFail: true }).ok) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
  }
}

async function makeTree(job, tree, branch, from) {
  if (!fs.existsSync(tree)) {
    fs.mkdirSync(path.dirname(tree), { recursive: true });
    git(job.repo, ['worktree', 'prune']);
    const exists = git(job.repo, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], { allowFail: true }).ok;
    git(job.repo, exists ? ['worktree', 'add', tree, branch] : ['worktree', 'add', '-b', branch, tree, from]);
  }
  copyIgnored(job, tree);
  for (const [i, cmd] of (job.setup ?? []).entries()) {
    const r = await runLogged(cmd, tree, path.join(jobDir(job.id), 'logs', `setup-${path.basename(tree)}-${i + 1}.log`), 20);
    if (!r.ok) refuse(`Setup command failed in ${tree}: ${cmd}\n${tail(r.log, 25)}`);
  }
}

// ---------- rules ----------

const checksFor = (job, unit) => (unit.id === 'final' || !unit.checks?.length || soleReview(job) ? job.checks : job.checks.filter((c) => unit.checks.includes(c.name)));

function checkProblems(job, unit, sha) {
  return checksFor(job, unit).flatMap((c) => {
    const r = unit.results?.[c.name];
    if (!r || r.sha !== sha) return [`${c.name}: not run on ${sha.slice(0, 8)}`];
    if (!r.ok && !job.knownFailing.includes(c.name)) return [`${c.name}: failed, see ${r.log}`];
    return [];
  });
}

function requireClean(tree) {
  const d = dirty(tree);
  if (d) refuse(`Uncommitted changes in ${tree}. Commit them or remove them:\n${d}`);
}

function resumeAdvice(unit) {
  const idle = Math.round((Date.now() - Date.parse(unit.builderIdleSince ?? 0)) / 60_000);
  return idle < RESUME_WITHIN_MIN
    ? 'AGENT resume the one that built it'
    : 'AGENT spawn a new builder: the earlier one has been idle too long to resume cheaply';
}

function readyTasks(job) {
  const active = job.tasks.filter((t) => ACTIVE.includes(t.state));
  // Work that is only waiting on a verdict or a person should not hold a builder slot.
  const slots = MAX_PARALLEL - active.filter((t) => ['building', 'fixing', 'conflict'].includes(t.state)).length;
  const picked = [];
  const waiting = [];
  for (const t of job.tasks.filter((x) => x.state === 'pending')) {
    const missing = t.needs.filter((d) => job.tasks.find((x) => x.id === d).state !== 'merged');
    const clash = [...active, ...picked].find((x) => overlaps(x, t));
    if (missing.length) waiting.push(`${t.id} waits for ${missing.join(', ')} to merge`);
    else if (clash) waiting.push(`${t.id} waits for ${clash.id}: both touch the same files`);
    else if (picked.length >= slots) waiting.push(`${t.id} waits for a free slot (limit ${MAX_PARALLEL})`);
    else picked.push(t);
  }
  return { picked, waiting };
}

// ---------- commands ----------

const commands = {
  init(_, o) {
    if (!o.repo || !o.title) refuse('init needs --repo <path> and --title "<short title>"');
    const given = path.resolve(o.repo);
    if (!fs.existsSync(given)) refuse(`Repo path does not exist: ${given}`);
    const top = git(given, ['rev-parse', '--show-toplevel'], { allowFail: true });
    if (!top.ok) refuse(`${given} is not a git repo. For a new project run "git init" there and make a first commit.`);
    const repo = path.resolve(top.out);
    const base = o.base || git(repo, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFail: true }).out;
    if (!base) refuse('The repo is on a detached HEAD. Pass --base <branch>.');
    const sha = git(repo, ['rev-parse', '--verify', '-q', `refs/heads/${base}^{commit}`], { allowFail: true });
    if (!sha.ok) refuse(`Branch "${base}" has no commits. Make a first commit, then retry.`);
    const slug = o.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32).replace(/-$/, '') || 'job';

    const release = acquire(path.join(HOME, '.init-lock'), 30_000);
    let id;
    try {
      const last = listIds().map((d) => parseInt(d, 10)).reduce((a, b) => Math.max(a, b), 0);
      id = `${String(last + 1).padStart(3, '0')}-${slug}`;
      fs.mkdirSync(path.join(jobDir(id), 'logs'), { recursive: true });
      const job = {
        id, title: o.title, repo, base, baseSha: sha.out, branch: `factory/${id}`, state: 'planning', created: now(),
        question: null, tasks: [], checks: [], setup: [], copy: [], knownFailing: [], final: null, tokens: {}, events: [],
      };
      event(job, 'Job created');
      write(job);
    } finally { release(); }
    console.log(`JOB ${id}\nDIR ${jobDir(id)}\nREPO ${repo}\nBASE ${base}`);
    const d = dirty(repo);
    if (d) console.log(`NOTE: the repo has uncommitted changes. The job starts from the last commit of ${base} and will not include them:\n${d}`);
  },

  // Validates the plan and says where the plan check goes.
  'check-plan'([ref]) {
    const id = resolveId(ref);
    const dir = jobDir(id);
    const p = loadPlan(id);
    const hash = planHash(id);
    // Keep each version that goes to the checker, so a repeat check can read only the changes.
    const copyOf = (h) => path.join(dir, 'checked', h);
    fs.mkdirSync(copyOf(hash), { recursive: true });
    for (const f of ['plan.md', 'tasks.json']) fs.copyFileSync(path.join(dir, f), path.join(copyOf(hash), f));
    console.log(`PLAN ${hash}\nWRITE ${path.join(dir, 'plan-check.md')}`);
    const last = lastPlanCheck(id).hash;
    if (last && last !== hash && fs.existsSync(copyOf(last))) {
      const diff = path.join(dir, 'checked', 'changes.diff');
      fs.writeFileSync(diff, `${git(path.join(dir, 'checked'), ['diff', '--no-index', last, hash], { allowFail: true }).out}\n`);
      console.log(`SINCE LAST CHECK ${diff}`);
    }
    if (!notQuick(p)) console.log('SMALL no plan check needed: run "plan <job> --quick"');
  },

  async plan([ref], o) {
    const id = resolveId(ref);
    if (['landed', 'cancelled'].includes(read(id).state)) refuse(`${id} is ${read(id).state}.`);
    if (read(id).tasks.some((t) => t.state !== 'pending')) refuse('Work has already started on this plan. Add follow-up work as a new job.');
    const p = loadPlan(id);
    const hash = planHash(id);
    const check = lastPlanCheck(id);
    if (o.quick) {
      const why = notQuick(p);
      if (why) refuse(`This plan needs a plan check, because ${why}. Run "check-plan" and have it checked.`);
    } else if (!check.passed || check.hash !== hash) {
      refuse(`plan-check.md must contain "VERDICT: PASS" and "PLAN: ${hash}" for the current plan. Run "check-plan" and have the plan checked.`);
    }
    const job = mutate(id, (j) => {
      j.checks = p.checks; j.setup = p.setup ?? []; j.copy = p.copy ?? [];
      j.approval = p.approval; j.risk = p.risk; j.planHash = hash;
      j.tasks = p.tasks.map((t) => ({ ...t, needs: t.needs ?? [], state: 'pending', rounds: 0, sentBack: 0, results: {} }));
      j.final = { id: 'final', title: 'Whole-change review', state: 'pending', rounds: 0, sentBack: 0, results: {} };
      return j;
    });
    await makeTree(job, treeOf(job, job.final), job.branch, job.baseSha);
    mutate(id, (j) => event(j, `Plan accepted: ${j.tasks.length} task(s)${o.quick ? ', small job' : ''}`));
    console.log(`Plan accepted: ${job.tasks.length} task(s) on branch ${job.branch}`);
    openGate(id);
  },

  'approve-plan'([ref]) {
    const id = resolveId(ref);
    mutate(id, (j) => {
      if (j.state !== 'plan-review') refuse(`${id} is ${j.state}, not waiting for plan approval.`);
      if (planHash(id) !== j.planHash) refuse('The plan changed since it was accepted. Run "plan" again.');
      j.planApproved = j.planHash; event(j, 'You approved the plan');
    });
    openGate(id);
  },

  // The developer wants plan changes: the plan goes back to the planner, then through the check again.
  replan([ref]) {
    const id = resolveId(ref);
    mutate(id, (j) => {
      if (j.state !== 'plan-review') refuse(`${id} is ${j.state}, not waiting for plan approval.`);
      j.state = 'planning'; j.question = null; event(j, 'Plan sent back for changes');
    });
    console.log('Plan is open for changes.');
  },

  // Blocks until the developer acts on the job (for example in the dashboard) or its state changes.
  async wait([ref]) {
    const id = resolveId(ref);
    const start = read(id);
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500));
      const j = read(id);
      const fresh = j.events.slice(start.events.length);
      if (j.state !== start.state || fresh.some((e) => e.text.startsWith('You '))) {
        for (const e of fresh) console.log(`EVENT ${e.text}`);
        console.log(`STATE ${j.state}`);
        return;
      }
    }
  },

  // Hands a finished design to the developer.
  design([ref]) {
    const id = resolveId(ref);
    mutate(id, (j) => {
      if (!['design', 'design-review'].includes(j.state)) refuse(`${id} is ${j.state}, not in design.`);
      for (const f of ['design.md', 'design/index.html']) if (!fs.existsSync(path.join(jobDir(id), f))) refuse(`${f} is missing.`);
      j.designShown = designHash(id); j.state = 'design-review';
      j.question = 'Review the design and approve it, or say what to change.';
      event(j, 'Design ready for you');
    });
    console.log(`SHOW ${path.join(jobDir(id), 'design', 'index.html')}\nOR http://localhost:${PORT}/design/${id}/index.html while the dashboard runs`);
  },

  redesign([ref]) {
    const id = resolveId(ref);
    mutate(id, (j) => {
      if (!needsDesign(j) || !['design-review', 'building'].includes(j.state)) refuse(`${id} is ${j.state}; there is no design to send back.`);
      if (j.tasks.some((t) => t.state !== 'pending')) refuse('Building has already started. Use a new job for a design change this large.');
      j.state = 'design'; j.designApproved = null; j.question = null; event(j, 'Design sent back');
    });
    console.log('Design is open for changes.');
  },

  'approve-design'([ref]) {
    const id = resolveId(ref);
    mutate(id, (j) => {
      if (j.state !== 'design-review') refuse(`${id} is ${j.state}, not waiting for design approval.`);
      if (designHash(id) !== j.designShown) refuse('The design changed after it was shown. Run "design" and show it again.');
      j.designApproved = j.designShown; event(j, 'You approved the design');
    });
    openGate(id);
  },

  next([ref]) {
    const job = read(resolveId(ref));
    if (GATE_HELP[job.state]) { console.log(`WAIT ${GATE_HELP[job.state]}`); return; }
    const { picked, waiting } = readyTasks(job);
    if (!job.baselineRun && job.tasks.every((t) => t.state !== 'merged')) console.log('NOTE baseline not run yet: run "check final --baseline" before the first merge, unless the repo is new');
    for (const t of picked) console.log(`START ${t.id} [${t.role}] ${t.title}`);
    for (const t of job.tasks.filter((x) => ACTIVE.includes(x.state))) console.log(`ACTIVE ${t.id} ${t.state}`);
    for (const w of waiting) console.log(`WAIT ${w}`);
    if (job.tasks.length && job.tasks.every((t) => t.state === 'merged')) console.log(`ALL TASKS MERGED. final is ${job.final.state}`);
  },

  async start([ref, taskId]) {
    const id = resolveId(ref);
    if (!taskId) {
      // Everything that is free right now.
      const j = read(id);
      if (j.state === 'building') for (const t of readyTasks(j).picked) await commands.start([id, t.id]);
      commands.next([id]);
      return;
    }
    const job = mutate(id, (j) => {
      const t = unitOf(j, taskId);
      if (taskId === 'final') refuse('final is not started; run checks on it once all tasks are merged.');
      requireOpenGate(j);
      if (t.state !== 'pending') refuse(`${taskId} is ${t.state}, not pending.`);
      if (!readyTasks(j).picked.includes(t)) refuse(`${taskId} cannot start yet:\n${readyTasks(j).waiting.join('\n')}`);
      t.state = 'building'; t.started = now();
      event(j, `${taskId} started (${t.role})`);
      return j;
    });
    const task = unitOf(job, taskId);
    try {
      await makeTree(job, treeOf(job, task), taskBranch(job, task), job.branch);
    } catch (e) {
      mutate(id, (j) => { unitOf(j, taskId).state = 'pending'; event(j, `${taskId} could not start`); });
      throw e;
    }
    console.log(`STARTED ${task.id} [${task.role}] ${task.title}\nWORKTREE ${treeOf(job, task)}\nBRANCH ${taskBranch(job, task)}\nBRIEF ${writeBrief(job, task)}`);
  },

  async check([ref, unitId], o) {
    const id = resolveId(ref);
    const job = read(id);
    const unit = unitOf(job, unitId);
    const tree = treeOf(job, unit);
    if (!fs.existsSync(tree)) refuse(`${unitId} has no worktree yet.`);
    const sha = head(tree);
    if (o.baseline && (unitId !== 'final' || sha !== job.baseSha)) refuse('--baseline only applies to "final" before anything has merged.');
    const wasDirty = Boolean(dirty(tree));
    // One set of checks at a time per machine: parallel Gradle builds exhaust memory.
    const release = acquire(path.join(HOME, '.check-lock'), 60 * 60_000);
    const results = [];
    try {
      for (const c of checksFor(job, unit)) {
        const log = path.join(jobDir(id), 'logs', `${o.baseline ? 'baseline' : unitId}-${c.name}.log`);
        results.push({ name: c.name, ...(await runLogged(c.run, path.join(tree, c.cwd ?? '.'), log, c.timeoutMin ?? 20)) });
      }
    } finally { release(); }
    // A result describes a commit, so it is only recorded when the tree matched that commit.
    const valid = !wasDirty && !dirty(tree) && head(tree) === sha;
    mutate(id, (j) => {
      const u = unitOf(j, unitId);
      if (o.baseline) j.baselineRun = true;
      for (const r of results) {
        if (o.baseline) {
          if (!r.ok && !j.knownFailing.includes(r.name)) j.knownFailing.push(r.name);
        } else {
          if (valid) u.results[r.name] = { ok: r.ok, sha, log: r.log, seconds: r.seconds };
          if (valid && r.ok) j.knownFailing = j.knownFailing.filter((n) => n !== r.name);
        }
      }
      event(j, `${o.baseline ? 'Baseline' : unitId} checks: ${results.map((r) => `${r.name} ${r.ok ? 'passed' : 'failed'}`).join(', ')}`);
    });
    for (const r of results) {
      console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name} (${r.seconds}s) ${r.log}`);
      if (!r.ok) console.log(tail(r.log, 40));
    }
    if (o.baseline) {
      const f = read(id).knownFailing;
      if (f.length) console.log(`These failed before any work and will not block the job until they first pass: ${f.join(', ')}`);
    } else if (!valid) console.log('NOT RECORDED: the worktree has uncommitted changes or moved during the run. Commit, then run check again.');
    const blocking = results.some((r) => !r.ok && !read(id).knownFailing.includes(r.name));
    if (o.submit && !o.baseline && valid && !blocking) commands.built([id, unitId]);
    else if (results.some((r) => !r.ok) || (o.submit && !valid)) process.exitCode = 1;
  },

  brief([ref, unitId]) {
    const id = resolveId(ref);
    const job = read(id);
    const unit = unitOf(job, unitId);
    if (unit.state === 'review') console.log(reviewLines(job, unit));
    else if (unitId === 'final') refuse('final covers the whole plan; read plan.md.');
    else console.log(`BRIEF ${writeBrief(job, unit)}`);
  },

  // The orchestrator calls this instead of trusting an agent that says "done".
  built([ref, unitId]) {
    const id = resolveId(ref);
    mutate(id, (j) => {
      const u = unitOf(j, unitId);
      const isFinal = unitId === 'final';
      if (!(isFinal ? ['pending', 'fixing'] : ['building', 'fixing', 'conflict']).includes(u.state)) refuse(`${unitId} is ${u.state}; nothing to hand to review.`);
      if (isFinal && !j.tasks.every((t) => t.state === 'merged')) refuse('Not every task is merged yet.');
      const tree = treeOf(j, u);
      requireClean(tree);
      const at = head(tree);
      if (git(tree, ['diff', '--quiet', `${isFinal ? j.baseSha : j.branch}...HEAD`], { allowFail: true }).ok) refuse(`${unitId} has no committed changes.`);
      if (u.reviewedSha === at && u.state === 'fixing') refuse(`${unitId} is still at the commit that was sent back. Nothing was fixed.`);
      const problems = checkProblems(j, u, at);
      if (problems.length) refuse(`${unitId} is not ready for review:\n- ${problems.join('\n- ')}`);
      u.state = 'review';
      // Only the builder's own hand-overs say how long the builder has been idle.
      if (u.sentTo !== 'fixer') u.builderIdleSince = now();
      j.state = isFinal ? 'final-review' : j.state;
      event(j, `${unitId} ready for review`);
    });
    const job = read(id);
    console.log(reviewLines(job, unitOf(job, unitId)));
  },

  verdict([ref, unitId], o) {
    const id = resolveId(ref);
    const line = mutate(id, (j) => {
      const u = unitOf(j, unitId);
      if (u.state !== 'review') refuse(`${unitId} is ${u.state}, not in review.`);
      const name = `review-${unitId}-${u.rounds + 1}.md`;
      const file = path.join(jobDir(id), name);
      if (!fs.existsSync(file)) refuse(`${name} does not exist.`);
      const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      const verdict = text.match(/^VERDICT: (PASS|CHANGES)\s*$/m)?.[1];
      const commit = text.match(/^COMMIT: ([0-9a-f]{7,40})\s*$/m)?.[1];
      if (!verdict || !commit) refuse(`${name} must contain "VERDICT: PASS" or "VERDICT: CHANGES" and "COMMIT: <sha>" on their own lines.`);
      const tree = treeOf(j, u);
      requireClean(tree);
      const at = head(tree);
      if (!at.startsWith(commit)) refuse(`${name} reviewed ${commit}, but ${unitId} is now at ${at.slice(0, 8)}. Review the current commit.`);
      const small = (text.match(/^\s*[-*] \[small\]/gm) ?? []).length;
      const deep = (text.match(/^\s*[-*] \[deep\]/gm) ?? []).length;
      if (verdict === 'CHANGES' && small + deep === 0) refuse(`${name} asks for changes but lists no "- [small]" or "- [deep]" findings.`);
      if (verdict === 'PASS' && small + deep > 0) refuse(`${name} says PASS but lists blocking findings. Use "- [note]" for remarks that do not block.`);
      u.rounds += 1; u.reviewedSha = at; u.lastReview = name;
      if (verdict === 'PASS' && unitId === 'final' && j.risk && u.firstPassSha !== at) {
        u.firstPassSha = at;
        event(j, 'final passed the first review; a second is required');
        return `SECOND REVIEW REQUIRED (${j.risk})\nWORKTREE ${tree}\nCOMMIT ${at}\nDIFF git diff ${j.baseSha}...HEAD\nWRITE ${path.join(jobDir(id), `review-final-${u.rounds + 1}.md`)}`;
      }
      if (verdict === 'PASS') {
        u.state = 'passed'; u.passedSha = at;
        if (unitId === 'final') j.state = 'ready';
        event(j, `${unitId} passed review`);
        return unitId === 'final' ? `PASS final. Job is ready on branch ${j.branch}` : `PASS ${unitId}. Merge it next.`;
      }
      u.sentBack += 1;
      const stop = u.sentBack >= MAX_ROUNDS;
      u.state = stop ? 'blocked' : 'fixing';
      u.sentTo = deep ? 'builder' : 'fixer';
      if (stop) j.question = `${unitId} was sent back ${u.sentBack} times. See ${name}.`;
      event(j, `${unitId} sent back: ${deep} deep, ${small} small${stop ? '. Needs you' : ''}`);
      return `CHANGES ${unitId}: ${deep} deep, ${small} small\n${stop ? 'ROUND LIMIT REACHED: ask the user how to proceed.' : `ROUTE ${deep ? 'builder' : 'fixer'}`}${deep && !stop && unitId !== 'final' ? `\n${resumeAdvice(u)}` : ''}\nFILE ${file}`;
    });
    console.log(line);
    if (o.merge && unitId !== 'final' && read(id).tasks.find((t) => t.id === unitId).state === 'passed') commands.merge([id, unitId]);
  },

  merge([ref, taskId]) {
    const id = resolveId(ref);
    console.log(mutate(id, (j) => {
      if (taskId === 'final') refuse('Use "land" to merge the finished job.');
      const t = unitOf(j, taskId);
      if (t.state !== 'passed') refuse(`${taskId} is ${t.state}; only a task that passed review can merge.`);
      const tree = treeOf(j, t);
      const target = treeOf(j, j.final);
      requireClean(tree); requireClean(target);
      if (head(tree) !== t.passedSha) refuse(`${taskId} changed after it passed review.`);
      const problems = checkProblems(j, t, t.passedSha);
      if (problems.length) refuse(`${taskId} cannot merge:\n- ${problems.join('\n- ')}`);
      const moved = !git(tree, ['merge-base', '--is-ancestor', j.branch, 'HEAD'], { allowFail: true }).ok;
      const m = git(target, ['merge', '--no-ff', '-m', `${taskId}: ${t.title}`, taskBranch(j, t)], { allowFail: true });
      if (!m.ok) {
        const files = git(target, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true }).out;
        git(target, ['merge', '--abort'], { allowFail: true });
        if (!files) refuse(`Merge of ${taskId} failed: ${m.err || m.out}`);
        t.state = 'conflict';
        event(j, `${taskId} conflicts with merged work`);
        return `CONFLICT ${taskId} in:\n${files}\nIn ${tree}, merge ${j.branch} into the task branch and resolve, then run check and built again.`;
      }
      t.state = 'merged'; t.finished = now();
      event(j, `${taskId} merged`);
      const content = (cwd, rev) => git(cwd, ['rev-parse', `${rev}^{tree}`]).out;
      if (soleReview(j) && content(target, 'HEAD') === content(target, t.passedSha)) {
        // Exactly what was reviewed and checked in full, so there is nothing new for a final review to read.
        const at = head(target);
        Object.assign(j.final, { state: 'passed', passedSha: at, reviewedSha: at, lastReview: t.lastReview });
        j.state = 'ready';
        event(j, `final passed: ${taskId} was the whole change`);
        return `MERGED ${taskId}\nPASS final. Job is ready on branch ${j.branch}`;
      }
      return `MERGED ${taskId}${moved ? '\nOther work merged since this task branched: run "check final" now to catch combined breakage early.' : ''}`;
    }));
    // The branch is fully merged, so its checkout is only taking up disk.
    const job = read(id);
    const task = unitOf(job, taskId);
    if (task.state === 'merged') removeTree(job, treeOf(job, task), taskBranch(job, task));
    if (job.state !== 'ready') commands.next([id]);
  },

  ask([ref, ...words]) {
    const id = resolveId(ref);
    mutate(id, (j) => { j.question = words.join(' ') || refuse('ask needs the question text'); event(j, `Waiting for you: ${j.question}`); });
    console.log('Recorded.');
  },

  // Records the user's answer verbatim so agents spawned later see it too.
  answer([ref, ...words]) {
    const id = resolveId(ref);
    const text = words.join(' ') || refuse('answer needs the answer text');
    mutate(id, (j) => {
      fs.appendFileSync(path.join(jobDir(id), 'answers.md'), `## ${now()}\n\n**Q:** ${j.question ?? '(unprompted)'}\n\n**A:** ${text}\n\n`);
      j.question = null; event(j, 'You answered');
    });
    console.log(`Saved to ${path.join(jobDir(id), 'answers.md')}`);
  },

  // Only after the user chose to continue past the round limit, or sent a finished job back.
  async reopen([ref, unitId]) {
    const id = resolveId(ref);
    mutate(id, (j) => {
      const u = unitOf(j, unitId);
      if (u.state !== 'blocked' && !(unitId === 'final' && u.state === 'passed' && j.state === 'ready')) refuse(`${unitId} is ${u.state}; only blocked work or a finished job can be reopened.`);
      // Allow one more round before stopping again.
      u.state = 'fixing'; u.sentBack = MAX_ROUNDS - 1;
      j.question = null; j.state = unitId === 'final' ? 'final-review' : 'building';
      event(j, `${unitId} reopened`);
    });
    const job = read(id);
    const tree = treeOf(job, unitOf(job, unitId));
    // "clean" may have removed the checkout after a finished job.
    if (!fs.existsSync(tree)) await makeTree(job, tree, job.branch, job.branch);
    console.log(`${unitId} is open for fixes again.\nWORKTREE ${tree}`);
  },

  tokens([ref, role, count]) {
    const n = Number(count);
    if (!/^[a-z-]+$/.test(role ?? '') || !(n >= 0)) refuse('tokens needs <job> <role> <count>');
    mutate(resolveId(ref), (j) => { j.tokens[role] = (j.tokens[role] ?? 0) + n; });
  },

  land([ref]) {
    const id = resolveId(ref);
    mutate(id, (j) => {
      if (j.state !== 'ready') refuse(`${id} is ${j.state}, not ready.`);
      const tree = treeOf(j, j.final);
      if (fs.existsSync(tree)) requireClean(tree);
      const tip = git(j.repo, ['rev-parse', `refs/heads/${j.branch}`]).out;
      if (tip !== j.final.passedSha) refuse(`${j.branch} changed after its final review.`);
      const on = git(j.repo, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFail: true }).out;
      if (on !== j.base) refuse(`${j.repo} is on "${on || 'detached HEAD'}". Switch it to ${j.base} first.`);
      requireClean(j.repo);
      const m = git(j.repo, ['merge', '--no-ff', '-m', `${j.title} (factory ${id})`, j.branch], { allowFail: true });
      if (!m.ok) { git(j.repo, ['merge', '--abort'], { allowFail: true }); refuse(`Merge into ${j.base} failed and was undone:\n${m.out || m.err}`); }
      j.state = 'landed'; event(j, `Merged into ${j.base}`);
    });
    console.log(`Merged into ${read(id).base} locally. Nothing was pushed.`);
    commands.clean([id]);
  },

  clean([ref]) {
    const id = resolveId(ref);
    const job = read(id);
    if (!['landed', 'ready', 'cancelled'].includes(job.state)) refuse(`${id} is ${job.state}. Finish or cancel it first.`);
    for (const t of job.tasks) if (t.state === 'merged') removeTree(job, treeOf(job, t), taskBranch(job, t));
    if (job.final) removeTree(job, treeOf(job, job.final), job.state === 'landed' ? job.branch : null);
    console.log('Worktrees removed. Job files kept.');
  },

  cancel([ref]) {
    const id = resolveId(ref);
    mutate(id, (j) => { if (j.state === 'landed') refuse('Already merged.'); j.state = 'cancelled'; j.question = null; event(j, 'Cancelled'); });
    console.log(`${id} cancelled. Its branches and worktrees are kept.`);
  },

  status([ref]) {
    if (!ref) {
      const ids = listIds();
      for (const id of ids) { const j = read(id); console.log(`${id}  ${j.state}${j.question ? '  NEEDS YOU' : ''}  ${j.repo}`); }
      if (!ids.length) console.log('No jobs yet.');
      return;
    }
    const j = read(resolveId(ref));
    console.log(`JOB ${j.id}\nSTATE ${j.state}\nDIR ${jobDir(j.id)}\nREPO ${j.repo}\nBASE ${j.base}\nBRANCH ${j.branch}`);
    if (j.question) console.log(`NEEDS YOU ${j.question}`);
    if (j.knownFailing.length) console.log(`FAILING SINCE BEFORE THE JOB ${j.knownFailing.join(', ')}`);
    for (const u of [...j.tasks, ...(j.final ? [j.final] : [])]) {
      const tree = treeOf(j, u);
      console.log(`${u.id} ${u.state} rounds=${u.rounds}${u.role ? ` [${u.role}${u.ui ? ', ui' : ''}, ${u.review} review]` : ''} ${u.title}${fs.existsSync(tree) ? `\n    ${tree}` : ''}`);
    }
    const spent = Object.entries(j.tokens).map(([r, n]) => `${r} ${n.toLocaleString('en-US')}`).join(', ');
    if (spent) console.log(`TOKENS ${spent}`);
  },

  dashboard: () => new Promise((resolve, reject) => {
    const types = { json: 'application/json', html: 'text/html', text: 'text/plain', css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', woff2: 'font/woff2' };
    const server = http.createServer((req, res) => {
      const send = (code, type, body, extra = {}) => {
        res.writeHead(code, { 'content-type': `${types[type]}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra });
        res.end(body);
      };
      try {
        // Job files can hold private code. Reject other hostnames so a web page cannot rebind to us.
        if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '')) return send(403, 'text', 'Forbidden');
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname === '/') return send(200, 'html', fs.readFileSync(path.join(HERE, 'dashboard.html')));
        if (url.pathname === '/api/act') {
          // The only write route. Another site's page can reach localhost too, so require our own
          // origin and a JSON body, which a cross-site form cannot send without a refused preflight.
          if (req.method !== 'POST') return send(405, 'text', 'Use POST');
          if (req.headers.origin !== `http://${req.headers.host}`) return send(403, 'text', 'Forbidden');
          if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) return send(415, 'text', 'Send JSON');
          let body = '';
          req.setEncoding('utf8');
          req.on('data', (c) => { body += c; if (body.length > 2e6) req.destroy(); });
          req.on('end', () => dashboardAct(body).then(
            (out) => send(200, 'json', JSON.stringify({ ok: true, out })),
            (e) => send(e instanceof Refusal ? 409 : 500, 'json', JSON.stringify({ ok: false, out: e.message })),
          ));
          return undefined;
        }
        if (url.pathname === '/api/jobs') {
          const jobs = listIds().reverse().map((id) => ({
            ...read(id),
            files: fs.readdirSync(jobDir(id)).filter((f) => f.endsWith('.md')).sort(),
            hasDesign: fs.existsSync(path.join(jobDir(id), 'design', 'index.html')),
          }));
          return send(200, 'json', JSON.stringify(jobs));
        }
        if (url.pathname === '/api/file') {
          const id = url.searchParams.get('job');
          const name = url.searchParams.get('name') ?? '';
          if (!listIds().includes(id) || !/^[\w-]+\.md$/.test(name)) return send(404, 'text', 'Not found');
          return send(200, 'text', fs.readFileSync(path.join(jobDir(id), name)));
        }
        const mock = decodeURIComponent(url.pathname).match(/^\/design\/([\w-]+)\/(.+)$/);
        if (mock && listIds().includes(mock[1])) {
          const root = path.join(jobDir(mock[1]), 'design') + path.sep;
          const file = path.resolve(root, mock[2]);
          const type = path.extname(file).slice(1);
          if (file.startsWith(root) && types[type] && fs.existsSync(file)) {
            // Sandboxed so a mockup's scripts cannot read other jobs through the API.
            return send(200, type, fs.readFileSync(file), { 'content-security-policy': 'sandbox allow-scripts allow-forms', 'access-control-allow-origin': 'null' });
          }
        }
        return send(404, 'text', 'Not found');
      } catch (e) { return send(500, 'text', String(e.message)); }
    });
    server.on('error', (e) => {
      if (e.code !== 'EADDRINUSE') return reject(e);
      console.log(`Port ${PORT} is in use. The dashboard is probably already open at http://localhost:${PORT}`);
      return resolve();
    });
    server.listen(PORT, '127.0.0.1', () => console.log(`Dashboard: http://localhost:${PORT}`));
  }),

  help() {
    console.log(`factory.mjs <command>
  init --repo <path> --title "<title>" [--base <branch>]
  check-plan <job>           validate the plan and print what the plan checker needs
  plan <job> [--quick]       accept a checked plan, create the job branch; --quick skips the check for a small job
  approve-plan <job>         the developer approved the plan
  replan <job>               the developer wants plan changes
  wait <job>                 block until the developer acts (e.g. in the dashboard) or the state changes
  design <job>               hand the design to the developer
  redesign <job>             the developer wants design changes
  approve-design <job>       the developer approved the design; building opens
  next <job>                 what can start now, and why the rest waits
  start <job> [task]         create the task's worktree and brief; without a task, start everything that is free
  brief <job> <task>         rewrite the task's brief; for work in review, print what the reviewer needs
  check <job> <task|final> [--baseline | --submit]   --submit also hands passing work to review
  built <job> <task|final>   verify and hand to review
  verdict <job> <task|final> [--merge]   read the review file and route it; --merge also merges a pass
  merge <job> <task>         merge a passed task into the job branch
  ask <job> <question>       show a question on the dashboard
  answer <job> <answer>      save the user's answer
  reopen <job> <task|final>  allow another round after the user decided
  tokens <job> <role> <n>    add to the token tally
  land <job>                 merge a ready job into its base branch (local only)
  clean <job> | cancel <job> | status [job] | dashboard
Data lives in ${HOME}`);
  },
};

// Runs a command in its own process, as the orchestrator would, so locking and output are identical.
function runSelf(...args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], { env: process.env });
    let out = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ ok: code === 0, out: out.trim() }));
  });
}

// What the developer can do from the dashboard: the same approvals and feedback as in chat.
async function dashboardAct(body) {
  let a;
  try { a = JSON.parse(body); } catch { refuse('Bad request.'); }
  const id = String(a.job ?? '');
  if (!listIds().includes(id)) refuse('No such job.');
  const text = typeof a.text === 'string' ? a.text.replace(/\r\n/g, '\n') : '';
  const state = read(id).state;
  const step = async (...args) => {
    const r = await runSelf(...args);
    if (!r.ok) refuse(r.out.replace(/^REFUSED: /, ''));
    return r.out;
  };
  if (a.action === 'approve') {
    if (state === 'plan-review') return step('approve-plan', id);
    if (state === 'design-review') return step('approve-design', id);
    refuse(`${id} is not waiting for an approval.`);
  }
  if (a.action === 'changes') {
    if (!text.trim()) refuse('Say what to change.');
    if (text.length > 20_000) refuse('That is too long for one request.');
    if (state === 'plan-review') { await step('replan', id); return step('answer', id, `Plan changes requested in the dashboard: ${text}`); }
    if (state === 'design-review') { await step('redesign', id); return step('answer', id, `Design changes requested in the dashboard: ${text}`); }
    refuse(`${id} is not waiting for your review.`);
  }
  if (a.action === 'edit-plan') {
    if (state !== 'plan-review') refuse(`${id} is ${state}; the plan can be edited here only while it waits for your approval.`);
    const file = path.join(jobDir(id), 'plan.md');
    const before = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    if (!text.trim()) refuse('The plan cannot be empty.');
    if (text === before) refuse('Nothing changed.');
    await step('replan', id);
    fs.writeFileSync(path.join(jobDir(id), 'plan.previous.md'), before);
    fs.writeFileSync(`${file}.tmp`, text); fs.renameSync(`${file}.tmp`, file);
    return step('answer', id, 'I edited plan.md in the dashboard; the version before my edit is plan.previous.md. Update tasks.json and the rest of the plan to match my edits, and keep them.');
  }
  refuse('Unknown action.');
}

function removeTree(job, tree, branch) {
  if (fs.existsSync(tree)) {
    // --force because ignored build output is expected; tracked changes were already refused.
    const r = git(job.repo, ['worktree', 'remove', '--force', tree], { allowFail: true });
    if (!r.ok) { console.log(`NOTE: could not remove ${tree} (${r.err}). A build daemon may hold files; stop it and run "clean".`); return; }
  }
  if (branch) git(job.repo, ['branch', '-D', branch], { allowFail: true });
}

function parse(argv) {
  const pos = []; const opt = {};
  for (let i = 0; i < argv.length; i++) {
    if (['--baseline', '--quick', '--submit', '--merge'].includes(argv[i])) opt[argv[i].slice(2)] = true;
    else if (['--repo', '--title', '--base'].includes(argv[i])) opt[argv[i].slice(2)] = argv[++i];
    else pos.push(argv[i]);
  }
  return { pos, opt };
}

const [cmd = 'help', ...rest] = process.argv.slice(2);
try {
  if (!Object.hasOwn(commands, cmd)) refuse(`Unknown command "${cmd}". Run "help".`);
  const { pos, opt } = parse(rest);
  await commands[cmd](pos, opt);
} catch (e) {
  console.error(e instanceof Refusal ? `REFUSED: ${e.message}` : e.stack);
  process.exitCode = 1;
}
