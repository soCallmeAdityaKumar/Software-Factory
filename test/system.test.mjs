import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ROOT, TOOL, setup } from './helpers.mjs';

test('parallel processes do not lose state updates; hung checks time out', async (t) => {
  const f = setup(t, { checks: [{ name: 'hang', run: 'sleep 60', timeoutMin: 0.02 }] }); f.open();
  await Promise.all(Array.from({ length: 12 }, () => new Promise((res) => spawn(process.execPath, [TOOL, 'tokens', '001', 'builder', '10'], { env: f.env }).on('exit', res))));
  assert.equal(f.job().tokens.builder, 120);
  f.ok('start', '001', 'T1'); f.commit('T1', 'a/x', '1');
  const began = Date.now(); f.no(/Timed out/, 'check', '001', 'T1'); assert.ok(Date.now() - began < 20_000);
});

test('dashboard serves job data, sandboxes mockups and blocks other hosts and paths', async (t) => {
  const f = setup(t); const port = 47000 + (process.pid % 1000);
  fs.mkdirSync(path.join(f.dir, 'design')); fs.writeFileSync(path.join(f.dir, 'design/index.html'), 'mock');
  const p = spawn(process.execPath, [TOOL, 'dashboard'], { env: { ...f.env, FACTORY_PORT: String(port) } });
  const closed = new Promise((r) => p.on('exit', r));
  try {
    await new Promise((res) => p.stdout.once('data', res));
    const base = `http://localhost:${port}`;
    assert.equal((await (await fetch(`${base}/api/jobs`)).json())[0].hasDesign, true);
    const mock = await fetch(`${base}/design/001-add-things/index.html`);
    assert.equal(await mock.text(), 'mock'); assert.match(mock.headers.get('content-security-policy'), /^sandbox/);
    for (const u of ['/design/001-add-things/..%2fjob.json', '/api/file?job=001-add-things&name=..%2f..%2fx.md', '/api/file?job=..&name=x.md']) assert.equal((await fetch(base + u)).status, 404, u);
    const http = await import('node:http');
    const status = await new Promise((res) => http.get({ port, host: '127.0.0.1', path: '/api/jobs', headers: { host: 'evil.example' } }, (r) => { r.resume(); res(r.statusCode); }));
    assert.equal(status, 403);
  } finally { p.kill(); await closed; }
});

test('installer applies models, keeps edited settings on update, and uninstalls', (t) => {
  const f = setup(t); const to = path.join(f.root, 'cfg'); const skill = path.join(to, 'skills/factory');
  const inst = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'install.mjs'), '--to', to, ...a], { encoding: 'utf8' });
  const model = (role) => fs.readFileSync(path.join(to, `agents/factory-${role}.md`), 'utf8').match(/^model: (.*)$/m)[1];
  inst('--dry-run'); assert.ok(!fs.existsSync(to));
  assert.equal(inst().status, 0); assert.equal(model('fixer'), 'sonnet');
  assert.doesNotMatch(inst().stdout, /Kept your/);
  // The person changed one model; the file predates a newer setting and a newer role.
  fs.writeFileSync(path.join(skill, 'config.json'), JSON.stringify({ models: { planner: 'opus' }, maxParallelTasks: 5 }));
  fs.appendFileSync(path.join(skill, 'house-rules.md'), '- my rule\n');
  for (let i = 0; i < 2; i++) {
    assert.match(inst().stdout, /Kept your edited settings: config\.json, house-rules\.md/);
    assert.equal(model('planner'), 'opus'); assert.equal(model('fixer'), 'sonnet');
    const c = JSON.parse(fs.readFileSync(path.join(skill, 'config.json'), 'utf8'));
    assert.equal(c.maxParallelTasks, 5); assert.equal(c.maxReviewRounds, 3);
    assert.match(fs.readFileSync(path.join(skill, 'house-rules.md'), 'utf8'), /my rule/);
  }
  fs.writeFileSync(path.join(skill, 'config.json'), '{ broken');
  const bad = inst(); assert.equal(bad.status, 1); assert.match(bad.stderr, /not valid JSON/);
  assert.equal(fs.readFileSync(path.join(skill, 'config.json'), 'utf8'), '{ broken');
  assert.equal(inst('--uninstall').status, 0); assert.ok(!fs.existsSync(skill));
  assert.deepEqual(fs.readdirSync(path.join(to, 'agents')), []);
  assert.match(fs.readFileSync(path.join(to, 'factory-settings-backup/house-rules.md'), 'utf8'), /my rule/);
  fs.mkdirSync(skill, { recursive: true }); assert.equal(inst().status, 1);
});
