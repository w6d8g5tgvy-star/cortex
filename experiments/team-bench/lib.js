'use strict';
// Shared helpers for the team efficiency benchmark (real Claude Code runs; uses the user's ordinary plan).
// Every arm gets a fresh copy of the same fixture in a temp git repo, the same task text, and is graded afterwards by
// hidden tests the agents never see (hidden/ is never copied).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const HERE = __dirname;
const TASKS = fs.readFileSync(path.join(HERE, 'fixture', 'TASKS.md'), 'utf8');
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@example.com', '-c', 'core.autocrlf=false', ...a], { cwd, encoding: 'utf8', windowsHide: true });

function freshRepo(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `team-bench-${label}-`));
  fs.cpSync(path.join(HERE, 'fixture'), dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'user.name', 'bench'); git(dir, 'config', 'user.email', 'bench@example.com');
  git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'fixture');
  return dir;
}

function grade(dir) {
  const out = execFileSync(process.execPath, [path.join(HERE, 'hidden', 'grade.js'), dir], { encoding: 'utf8', windowsHide: true });
  return JSON.parse(out.trim().split('\n').pop());
}

/** One headless Claude Code run. Returns { ok, ms, cost, tokens, turns, model, text }. */
function claude(prompt, { cwd, model, maxMinutes = 20, permission = 'acceptEdits', extra = [] }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const args = ['-p', '--output-format', 'json', '--permission-mode', permission, '--model', model, ...extra];
    const c = spawn('claude', args, { cwd, windowsHide: true, env: { ...process.env, CORTEX_QUIET: '1' } });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.stdin.end(prompt);
    const timer = setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* gone */ } }, maxMinutes * 60000);
    c.on('close', (code) => {
      clearTimeout(timer);
      let j = null; try { j = JSON.parse(out.trim().split('\n').pop()); } catch { /* not json */ }
      const u = (j && j.usage) || {};
      resolve({
        ok: code === 0 && j && !j.is_error, code, ms: Date.now() - t0,
        cost: j ? j.total_cost_usd ?? null : null,
        tokens: { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 },
        turns: j ? j.num_turns : null, modelUsage: j ? j.modelUsage || null : null,
        text: j ? String(j.result || '') : (err || out).slice(0, 4000), // full: plans are parsed from it
      });
    });
  });
}

const sum = (runs) => runs.reduce((a, r) => ({
  cost: a.cost + (r.cost || 0), input: a.input + r.tokens.input, output: a.output + r.tokens.output,
  cacheRead: a.cacheRead + r.tokens.cacheRead, cacheWrite: a.cacheWrite + r.tokens.cacheWrite, turns: a.turns + (r.turns || 0),
}), { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 });

function record(result) {
  const f = path.join(HERE, 'results.jsonl');
  fs.appendFileSync(f, JSON.stringify({ at: new Date().toISOString(), ...result }) + '\n');
  return result;
}

module.exports = { HERE, TASKS, git, freshRepo, grade, claude, sum, record };
