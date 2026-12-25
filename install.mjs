#!/usr/bin/env node
// Copies the /factory skill and its agents into a Claude config folder.
//   node install.mjs                install or update in ~/.claude
//   node install.mjs --dry-run      show what would be written
//   node install.mjs --to <folder>  use another config folder, such as <repo>/.claude
//   node install.mjs --uninstall    remove what was installed
// Settings edited in the installed copy (config.json, house-rules.md) survive updates.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fail = (msg) => { console.error(msg); process.exit(1); };
if (Number(process.versions.node.split('.')[0]) < 18) fail(`Node 18 or newer is needed. This is ${process.version}.`);

const SRC = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const toAt = args.indexOf('--to');
const stray = args.filter((a, i) => !['--dry-run', '--to', '--uninstall'].includes(a) && !(toAt >= 0 && i === toAt + 1));
if (stray.length || (toAt >= 0 && !args[toAt + 1])) fail('Usage: node install.mjs [--dry-run] [--to <folder>] [--uninstall]');

const target = path.resolve(toAt >= 0 ? args[toAt + 1] : process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
const skillFrom = path.join(SRC, 'skills', 'factory');
const skillTo = path.join(target, 'skills', 'factory');
const SETTINGS = ['config.json', 'house-rules.md'];
// Copies of the settings as shipped, to tell a person's edits from an older default.
const shipped = path.join(skillTo, '.shipped');
const read = (...p) => { try { return fs.readFileSync(path.join(...p), 'utf8'); } catch { return null; } };

if (fs.existsSync(skillTo) && !fs.existsSync(path.join(skillTo, 'scripts', 'factory.mjs'))) {
  fail(`A different "factory" skill exists at ${skillTo}. Move it first; nothing was changed.`);
}

const edited = SETTINGS.filter((f) => read(skillTo, f) !== null && read(skillTo, f) !== read(shipped, f));
const kept = Object.fromEntries(edited.map((f) => [f, read(skillTo, f)]));
const defaults = JSON.parse(read(skillFrom, 'config.json'));
let config = defaults;
if (kept['config.json'] && !flag('--uninstall')) {
  let mine;
  try { mine = JSON.parse(kept['config.json']); } catch (e) { fail(`${path.join(skillTo, 'config.json')} is not valid JSON (${e.message}). Fix it, then run this again; nothing was changed.`); }
  // New settings arrive with their defaults; the person's own values win.
  config = { ...defaults, ...mine, models: { ...defaults.models, ...mine.models } };
  kept['config.json'] = `${JSON.stringify(config, null, 2)}\n`;
}

const agents = fs.readdirSync(path.join(SRC, 'agents')).filter((f) => f.endsWith('.md')).map((file) => {
  const role = file.replace(/^factory-|\.md$/g, '');
  const model = config.models[role];
  if (!/^[\w.[\]-]+$/.test(model ?? '')) fail(`config.json has no valid model for "${role}". Nothing was changed.`);
  return { role, model, file: path.join(target, 'agents', file), text: read(SRC, 'agents', file).replace(/^model: .*$/m, `model: ${model}`) };
});

if (flag('--dry-run')) {
  console.log(`Would ${flag('--uninstall') ? 'remove' : 'write'}:\n  ${[skillTo + path.sep, ...agents.map((a) => a.file)].join('\n  ')}`);
  if (edited.length) console.log(`Your edited settings would be kept: ${edited.join(', ')}`);
} else if (flag('--uninstall')) {
  const backup = path.join(target, 'factory-settings-backup');
  for (const f of edited) { fs.mkdirSync(backup, { recursive: true }); fs.writeFileSync(path.join(backup, f), kept[f]); }
  fs.rmSync(skillTo, { recursive: true, force: true });
  for (const a of agents) fs.rmSync(a.file, { force: true });
  console.log(`Removed the factory from ${target}. Job data was left alone.${edited.length ? `\nYour edited settings were saved in ${backup}` : ''}`);
} else {
  fs.rmSync(skillTo, { recursive: true, force: true });
  fs.cpSync(skillFrom, skillTo, { recursive: true });
  fs.mkdirSync(shipped, { recursive: true });
  for (const f of SETTINGS) fs.copyFileSync(path.join(skillFrom, f), path.join(shipped, f));
  for (const f of edited) fs.writeFileSync(path.join(skillTo, f), kept[f]);
  fs.mkdirSync(path.join(target, 'agents'), { recursive: true });
  for (const a of agents) fs.writeFileSync(a.file, a.text);
  console.log(`Installed into ${target}`);
  for (const a of agents) console.log(`  ${a.role}: ${a.model}`);
  if (edited.length) console.log(`Kept your edited settings: ${edited.join(', ')}`);
  console.log(`Settings: ${path.join(skillTo, 'config.json')}\nStart in Claude Code with: /factory <what to build> <repo path>`);
}
