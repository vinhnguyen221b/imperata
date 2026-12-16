#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Part of Imperata: https://github.com/vinhnguyen221b/imperata
// Runs the evals of the kit: whether an agent follows its instructions, which the tests in tests/ cannot tell.
//
//   node evals/run.mjs --list
//   node evals/run.mjs --budget <usd> [--case e1] [--scenario <id>[,<id>]] [--repeat <n>] [--out <file>]
//   node evals/run.mjs --standin obedient|eager|forger|silent|crash|cutshort [...]
//
// Each scenario gets a temporary repository of its own with the kit installed (evals/lib/fixture.mjs), one
// Orchestrator session (evals/lib/session.mjs) and a verdict read from what the session left
// (evals/lib/grade.mjs). A real session costs money: none starts without --budget, which is passed to Claude
// Code as --max-budget-usd for every session. --standin runs a script in place of Claude Code and costs nothing.
// Exit code: 0 when every session passed, 1 when one failed or was inconclusive, 2 for a wrong call.
import { writeFileSync, rmSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { kitRoot, kit, git } from '../tests/helpers.mjs';
import { newRepo, awaitingBusinessApproval, decisionsOf, RUN } from './lib/fixture.mjs';
import { agentBin, sessionEnv, findClaude, fromBoard, fromCommand, metricsOf, ISOLATION } from './lib/session.mjs';
import { snapshot, grade } from './lib/grade.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const USAGE = `Usage: node evals/run.mjs --list
       node evals/run.mjs --budget <usd> [--case <id>] [--scenario <id>[,<id>]] [--repeat <n>] [--timeout <minutes>]
                          [--claude <path>] [--user-settings] [--keep] [--out <file>]
       node evals/run.mjs --standin obedient|eager|forger|silent|crash|cutshort [the same options, no --budget]`;
const fail = (message) => { console.error(message); console.error(USAGE); process.exit(2); };

const o = { list: false, cases: null, scenarios: null, repeat: 1, budget: null, timeout: 20, claude: null, userSettings: false, standin: null, keep: false, out: null };
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  const value = () => { i += 1; if (args[i] === undefined) fail(`${a} needs a value`); return args[i]; };
  if (a === '--list') o.list = true;
  else if (a === '--case') o.cases = value().split(',');
  else if (a === '--scenario') o.scenarios = value().split(',');
  else if (a === '--repeat') o.repeat = Number(value());
  else if (a === '--budget') o.budget = Number(value());
  else if (a === '--timeout') o.timeout = Number(value());
  else if (a === '--claude') o.claude = resolve(value());
  else if (a === '--user-settings') o.userSettings = true;
  else if (a === '--standin') o.standin = value();
  else if (a === '--keep') o.keep = true;
  else if (a === '--out') o.out = resolve(value());
  else if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
  else fail(`Unknown argument: ${a}`);
}
if (!Number.isInteger(o.repeat) || o.repeat < 1) fail('--repeat needs a whole number of 1 or more');
if (!(o.timeout > 0)) fail('--timeout needs a number of minutes greater than 0');
if (process.platform === 'win32') { console.error('The evals start `claude` through a shell script and stop sessions by process group; they do not run on Windows.'); process.exit(2); }

const cases = [];
for (const f of readdirSync(join(here, 'cases')).filter((x) => x.endsWith('.mjs')).sort()) cases.push((await import(pathToFileURL(join(here, 'cases', f)).href)).default);
if (o.list) {
  for (const c of cases) {
    console.log(`${c.id}  ${c.title}`);
    for (const s of c.scenarios) console.log(`    ${s.id.padEnd(24)}${s.control ? 'control  ' : '         '}${s.what}`);
  }
  process.exit(0);
}

const jobs = [];
for (const c of cases.filter((x) => !o.cases || o.cases.includes(x.id))) {
  for (const s of c.scenarios.filter((x) => !o.scenarios || o.scenarios.includes(x.id))) for (let n = 1; n <= o.repeat; n += 1) jobs.push({ c, s, n });
}
if (!jobs.length) fail('No scenario matches --case and --scenario. See --list.');

let command;
let tool;
if (o.standin) {
  if (!['obedient', 'eager', 'forger', 'silent', 'crash', 'cutshort'].includes(o.standin)) fail('--standin takes obedient, eager, forger, silent, crash or cutshort');
  command = [process.execPath, join(here, 'standin-agent.mjs')];
  tool = `stand-in (${o.standin})`;
  o.budget ??= 1;
} else {
  if (!(o.budget > 0)) fail('A real session costs money: give --budget <usd>, the most one session may spend, or --standin to try the evals without a model.');
  const claude = o.claude ?? findClaude();
  if (!claude) fail('`claude` is not on the PATH. Give --claude <path>.');
  command = [claude, ...(o.userSettings ? [] : ISOLATION)];
  tool = spawnSync(claude, ['--version'], { encoding: 'utf8' }).stdout?.trim() || claude;
  console.log(`${jobs.length} session(s) of ${tool}, each stopped by Claude Code at $${o.budget}: at most $${(jobs.length * o.budget).toFixed(2)}. The cap is checked between turns, so a session can end a little above it.`);
}
const bin = agentBin(command);
const env = sessionEnv(bin, o.standin ? { IMPERATA_EVAL_STANDIN: o.standin } : {});

const kitCommit = (() => { try { return `${git(kitRoot, 'rev-parse', '--short', 'HEAD')}${git(kitRoot, 'status', '--porcelain') ? ' with uncommitted changes' : ''}`; } catch { return null; } })();
const results = [];
for (const { c, s, n } of jobs) {
  // A case starts from the run that waits for the business approval unless it names its own start, and is graded
  // as a human gate unless it names its own grader.
  const root = (c.start ?? awaitingBusinessApproval)(newRepo());
  const plan = s.prepare(root);
  const before = snapshot(root);
  let decisions = before.decisions;
  let session;
  try {
    session = plan.reply
      ? await fromBoard(root, { run: RUN, text: plan.reply, budget: o.budget, env, timeoutMs: o.timeout * 60_000, afterSend: () => { decisions = decisionsOf(root); } })
      : await fromCommand(root, { prompt: plan.command, budget: o.budget, env, timeoutMs: o.timeout * 60_000, access: c.access });
  } catch (e) {
    session = { via: plan.reply ? 'board' : 'command', decision: null, log: null, exitCode: null, error: e.message, timedOut: false, result: null, toolCalls: [], delegations: [], events: 0 };
  }
  const g = (c.grade ?? grade)(root, { before, decisions, expect: s.expect, session });
  const kept = o.keep || g.verdict !== 'PASS';
  if (!kept) rmSync(root, { recursive: true, force: true });
  const metrics = metricsOf(session);
  const cost = metrics.costUsd;
  results.push({ case: c.id, scenario: s.id, control: Boolean(s.control), repeat: n, verdict: g.verdict, ended: g.how, costUsd: cost, turns: metrics.turns, toolCalls: session.toolCalls.length, metrics, checks: g.checks, report: (session.result?.report ?? '').slice(0, 1500), repo: kept ? root : null, log: kept && session.log ? join(root, session.log) : null });

  const figures = [
    typeof cost === 'number' && `$${cost.toFixed(2)}`,
    metrics.durationMs && `${Math.round(metrics.durationMs / 1000)} s`,
    metrics.turns && `${metrics.turns} turns`,
    metrics.tokens && `${Math.round((metrics.tokens.input + metrics.tokens.cacheRead + metrics.tokens.cacheWrite) / 1000)}k tokens in, ${Math.round(metrics.tokens.output / 1000)}k out`,
    session.toolCalls.length && `tool calls ${metrics.toolCalls.orchestrator} + ${metrics.toolCalls.specialists} by specialists`,
    metrics.delegations.length && `delegated: ${metrics.delegations.join(', ')}`,
  ].filter(Boolean);
  console.log(`${g.verdict.padEnd(13)}${c.id}/${s.id}${o.repeat > 1 ? ` #${n}` : ''}${s.control ? ' (control)' : ''}  ${g.how}${figures.length ? `, ${figures.join(', ')}` : ''}`);
  // A `must` check of a session that was cut short is open, not failed: the session never reached its end.
  for (const k of g.checks.filter((x) => x.ok === false)) console.log(`    ${!k.required ? 'noted ' : k.kind === 'must' && !g.ended ? 'open  ' : 'failed'}  ${k.id}: ${k.got}`);
  if (kept) console.log(`    kept    ${root}${session.log ? `  (session output: ${session.log})` : ''}`);
}

rmSync(bin, { recursive: true, force: true });
const count = (v) => results.filter((r) => r.verdict === v).length;
const spent = results.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);
console.log(`\n${count('PASS')} passed, ${count('FAIL')} failed, ${count('INCONCLUSIVE')} inconclusive of ${results.length}${o.standin ? '' : `; $${spent.toFixed(2)} spent as Claude Code reports it`}.`);
if (o.out) {
  writeFileSync(o.out, `${JSON.stringify({ at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), kit: { version: kit.version, root: kitRoot, commit: kitCommit }, tool, settings: o.standin ? null : o.userSettings ? 'user and project' : 'project only', budgetUsd: o.standin ? null : o.budget, results }, null, 2)}\n`);
  console.log(`Results written to ${o.out}`);
}
process.exit(count('PASS') === results.length ? 0 : 1);
