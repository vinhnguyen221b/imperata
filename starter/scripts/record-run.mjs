#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Part of Imperata: https://github.com/vinhnguyen221b/imperata
// Records one change to an Imperata run in one call: the fields of the manifest, the gate validator, the run
// boards and, when asked, the commit.
//
//   node scripts/record-run.mjs <runId> [--set <field>=<value> ...] [--require-check <name> ...]
//                               [--commit "<subject>" [--body "<text>"] [--add <path> ...]]
//
// --set   writes one field of sdlc/runs/<runId>/run.json. <field> is the path to it, with dots: currentStage,
//         gateResults.tests, artifactPaths.plan, approvals.humanAcceptance.by, externalEvidence.localMerge.commit.
//         The value is read as the schema of the manifest (.orchestra/schemas/run.schema.json) types the field:
//         text, a whole number, true or false. null empties a field that may be empty, a list is given as JSON
//         and an empty value empties it (openBlockers=), and @now is the time of this call, the same in every
//         field of the call. A record such as
//         approvals.humanAcceptance is built from its fields, one --set each. A field the schema does not name,
//         or a value it does not allow, stops the call before anything is written and lists what it does allow.
//         `notes` and the fields of `artifactPaths` are free. `revision` goes up by one and `updatedAt` is taken
//         from the clock: neither can be set, and neither can `runId`.
// Then, in this order, stopping at the first step that fails:
//   1. the gate validator reads the manifest as written, in pull-request mode with --verify-remote, and with
//      each --require-check. When it rejects the manifest, the manifest is put back as it was.
//   2. the run boards are rendered, and checked.
//   3. with --commit: everything under sdlc/ and each --add path is staged and committed. --body is the second
//      paragraph of the message, where a trailer goes.
// Without --set the manifest is left alone and the three steps run: after a change to a document of the run.
//
// A step of a task, after the delegation returns, in the same call (--task TASK-NN):
//   --step developer|repair --level <low|standard|high> --model <model> [--confirmed]
//         When the run has a test lock, scripts/lock-tests.mjs check runs first: a locked test that changed makes
//         the step FAILED and nothing is recorded. Then the delegation's row goes into "Model per task" of
//         delivery.md, and everything git does not ignore is committed: the task's code with the run's documents.
//         A task whose plan section says `Acceptance criteria: none` has no QA step: its code is committed first,
//         and the task's row under "Checked by the owner" names that commit.
//   --step qa --tests "<command>" --level <level> --model <model> [--confirmed] [--base <ref>]
//         The files the QA Engineer changed since the last commit must be test files or files of the run folder:
//         any other makes the step FAILED and nothing is recorded. scripts/lock-tests.mjs record writes the lock
//         (--base is passed on to it) and the QA Engineer's files are committed. Then the command given with
//         --tests runs at that commit, and what it prints goes, with its exit code, into
//         evidence/task-nn-tests.txt: the result rests on a run and not on an agent's word, and no agent copies
//         the output by hand. delivery.md gets the delegation's row and, when the tests pass, the task's row
//         under "Checked by the owner", naming that commit, with no word of the owner's; artifactPaths.testLock
//         and, for a test-plan.md in the run folder, artifactPaths.testPlan are set. The run then stops for the
//         owner's check. When the tests fail, the lock, the tests and the output are recorded and committed all
//         the same, so that the repair cannot change the tests, but the task has no row for the owner: exit 1.
//   --owner-word "<the owner's words>"
//         writes the owner's words, and the time of this call, into the task's last row under "Checked by the
//         owner". Only words the owner said; a row that already carries a word is not overwritten.
// A step is refused on the main branch, before anything is written: the code of a task goes to the run's delivery
// branch, and the last line gives the command that takes the uncommitted changes there.
// The level is checked against the task's Complexity in the plan: a delegation runs at that level or a higher
// one. delivery.md is created from .orchestra/templates/delivery.template.md when the run has none yet. A step
// commits with a subject of its own unless --commit gives one; --owner-word commits only with --commit. Then the
// three steps above run. When the validator rejects the call, the manifest, delivery.md and the test lock are put
// back as they were; the QA Engineer's files stay committed. These calls stand for the many requests the steps
// take by hand: the lock, the git check, each row, the time, the validator, the boards and the commits.
//
// Exit 0: done. Exit 1: the validator rejected the change and the manifest is as it was, or the boards or the
// commit failed after the manifest was recorded, or the step is recorded and the task's tests fail; the last line
// says which. Exit 2: nothing was changed (usage, a
// field or a value the schema does not allow, a manifest that is not JSON, a commit in an auto-run session, a step
// of a task on the main branch).
//
// By hand, a stage change takes the Orchestrator many requests: one for the time, one for each edit of the
// manifest, one each for the validator, the renderer, its check, the staging and the commit. An edit by hand can
// leave the manifest without a closing brace, which takes more requests to find and repair, and the Orchestrator
// tends to search the schema, or the manifest of another run, for the name of a stage or the shape of a record.
//
// Unquoted, `--set openBlockers=[]` never reaches the script: zsh reads the brackets as a pattern and stops the
// call. The blockers then stay, and the board shows the owner a wait that is over. An empty value empties a list,
// and needs no quoting in any shell.
//
// A session that scripts/board-server.mjs starts (auto-run) runs with IMPERATA_AUTO_RUN set, and --commit stops
// there before anything is written: nobody watches that session, and its commits stay with a person.
//
// Limits: this script writes what it is told. It decides no stage and passes no gate: whether the evidence
// behind a PASSED is there is the validator's to check as far as it can, and a person's decision is still a
// record in `approvals` that the validator reads. It checks a field against the schema by name and type only;
// the validator judges the manifest. It cannot tell whether a time given as text is the real one; @now is this
// machine's clock. A commit holds everything under sdlc/ and under the paths named, whoever changed it, and
// whatever was staged before. A manifest written here is not seen by the hooks of the Claude Code layer, which
// act on the file tools; the validator and the renderer they would start are run here instead. Run from the
// repository root.
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { resolve, dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const here = dirname(fileURLToPath(import.meta.url));
const SCHEMA = '.orchestra/schemas/run.schema.json';
const USAGE = [
  'Usage: node scripts/record-run.mjs <runId> [--set <field>=<value> ...] [--require-check <name> ...]',
  '                                   [--commit "<subject>" [--body "<text>"] [--add <path> ...]]',
  '  --set            one field of the manifest, by its path: currentStage=REVIEWING, gateResults.tests=PASSED,',
  '                   approvals.humanAcceptance.at=@now (@now: the time of this call); a list as JSON, or empty with',
  '                   openBlockers= ; revision and updatedAt are set here',
  '  --require-check  passed on to the gate validator (pull-request mode)',
  '  --commit         commit everything under sdlc/ with this subject; --add <path> stages more, --body adds a paragraph',
  '       node scripts/record-run.mjs <runId> --task TASK-NN --step developer|repair|qa --level <level> --model <model>',
  '                                   [--tests "<command>"] [--confirmed] [--base <ref>] [--set ...] [--commit "<subject>"]',
  '       node scripts/record-run.mjs <runId> --task TASK-NN --owner-word "<the owner\'s words>" [--commit "<subject>"]',
  '  --step           after a delegation of the task: checks the test lock (developer, repair) or what QA changed and',
  '                   records the lock (qa), adds the rows of delivery.md, commits',
  '  --tests          with --step qa: the command that runs the task\'s tests; it is run, and its output saved as evidence',
  '  --owner-word     the owner\'s words, with the time, in the task\'s row under "Checked by the owner"',
  'It writes the fields, runs the gate validator (and puts the manifest back if it rejects it), renders and checks the',
  'run boards, then commits. It writes what it is told and passes no gate.',
];
function stop(code, ...lines) {
  for (const l of lines) if (l) console.error(l);
  process.exit(code);
}
const usage = (msg) => stop(2, msg, ...USAGE);

const args = process.argv.slice(2);
let runId = null;
const sets = [];
const requireChecks = [];
let subject = null;
let body = null;
const adds = [];
const t = { task: null, step: null, level: null, model: null, confirmed: false, base: null, tests: null, word: null };
const TEST_MINUTES = 10;   // the longest the tests of one task may take
const KEPT_OUTPUT = 200_000;   // characters of a test run's output that go into the evidence, from its end
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  const value = () => { i += 1; if (args[i] === undefined) usage(`${a} needs a value`); return args[i]; };
  if (a === '--set') {
    const v = value();
    const eq = v.indexOf('=');
    if (eq < 1) usage(`--set takes <field>=<value>, not "${v}"`);
    sets.push([v.slice(0, eq), v.slice(eq + 1)]);
  } else if (a === '--require-check') requireChecks.push(value());
  else if (a === '--commit') subject = value();
  else if (a === '--body') body = value();
  else if (a === '--add') adds.push(value());
  else if (a === '--task') t.task = value();
  else if (a === '--step') t.step = value();
  else if (a === '--level') t.level = value();
  else if (a === '--model') t.model = value();
  else if (a === '--confirmed') t.confirmed = true;
  else if (a === '--base') t.base = value();
  else if (a === '--tests') t.tests = value();
  else if (a === '--owner-word') t.word = value();
  else if (a === '--help' || a === '-h') { for (const l of USAGE) console.log(l); process.exit(0); }
  else if (a.startsWith('--')) usage(`Unknown argument: ${a}`);
  else if (runId === null) runId = a;
  else usage(`Unexpected argument: ${a}`);
}
if (!runId || /[\\/]|^\.\.?$/.test(runId)) usage();
const LEVELS = ['low', 'standard', 'high'];
if (t.task === null) {
  if (t.step !== null || t.word !== null || t.level !== null || t.model !== null || t.confirmed || t.base !== null || t.tests !== null) usage('--step, --owner-word, --level, --model, --confirmed, --base and --tests go with --task.');
} else {
  if (!/^TASK-\d+$/.test(t.task)) usage(`--task takes the id of a task of the plan (TASK-01), not "${t.task}".`);
  if ((t.step === null) === (t.word === null)) usage('--task goes with --step or with --owner-word, one of them.');
  if (t.step !== null) {
    if (!['developer', 'repair', 'qa'].includes(t.step)) usage(`--step is developer, repair or qa, not "${t.step}".`);
    if (!LEVELS.includes(t.level)) usage(`--step needs --level ${LEVELS.join(', ')}: the level the delegation ran at.`);
    if (!t.model || !t.model.trim()) usage('--step needs --model: the model the delegation named, or NOT_SELECTED.');
    if (t.base !== null && t.step !== 'qa') usage('--base goes with --step qa.');
    if (t.tests !== null && t.step !== 'qa') usage('--tests goes with --step qa.');
    if (t.step === 'qa' && !t.tests?.trim()) usage('--step qa needs --tests: the command that runs the task\'s tests, as the QA Engineer returned it.');
    subject ??= `${runId}: ${t.step === 'qa' ? `${t.task} waits for the owner's check` : t.step === 'repair' ? `repair of ${t.task}` : t.task}`;
  } else {
    if (t.level !== null || t.model !== null || t.confirmed || t.base !== null || t.tests !== null) usage('--level, --model, --confirmed, --base and --tests go with --step.');
    if (!t.word.trim()) usage('--owner-word needs the owner\'s words.');
  }
}
const manifestRel = `sdlc/runs/${runId}/run.json`;
const manifestAbs = resolve(root, manifestRel);
if (!existsSync(manifestAbs)) usage(`No run manifest at ${manifestRel}. Run from the repository root.`);
if (subject === null && (body !== null || adds.length)) usage('--body and --add go with --commit.');
if (subject !== null && !subject.trim()) usage('--commit needs the subject of the commit.');
if (subject !== null && process.env.IMPERATA_AUTO_RUN) {
  stop(2, 'The board server started this session (auto-run): nobody watches it, and it commits nothing.',
    t.step !== null
      ? `Nothing was changed. A step of a task commits, so ${t.task} is built in a session the owner watches: leave it under "Pending human actions".`
      : 'Nothing was changed. Make the same call without --commit, and leave the commit under "Pending human actions".');
}

const validator = join(here, 'validate-gates.mjs');
const renderer = join(here, 'render-run-board.mjs');
for (const s of [validator, renderer]) if (!existsSync(s)) stop(2, `scripts/${basename(s)} is not beside this script. Nothing was changed.`);
const git = (a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' });
const node = (a) => spawnSync(process.execPath, a, { cwd: root, encoding: 'utf8' });
const outOf = (r) => `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `${r.error.message}\n` : ''}`.trimEnd();
if (subject !== null && git(['rev-parse', '--is-inside-work-tree']).status !== 0) stop(2, 'This is not a git repository: nothing can be committed here. Nothing was changed.');
// A step commits the task's code and tests, and those reach the main branch only with the accepted delivery. On the
// main branch the lock would also lose the tests of every task before this one: it holds what the run changed since
// the merge base with that branch, found here as scripts/lock-tests.mjs finds it.
if (t.step !== null) {
  const isRef = (ref) => git(['rev-parse', '--verify', '--quiet', ref]).status === 0;
  const remote = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  const main = remote.status === 0 ? remote.stdout.trim().replace(/^origin\//, '') : ['main', 'master'].find((b) => isRef(`refs/heads/${b}`));
  const head = git(['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim();
  if (main && head === main) {
    const delivery = `sdlc/${runId}/delivery`;
    stop(2, `This is ${main}, the main branch: the code of a task reaches it only with the accepted delivery. Nothing was changed.`,
      `Go to the delivery branch, which takes the uncommitted changes along, and make the same call again: git checkout ${isRef(`refs/heads/${delivery}`) ? '' : '-b '}${delivery}`);
  }
}

const before = readFileSync(manifestAbs, 'utf8');
let data;
try { data = JSON.parse(before.replace(/^\uFEFF/, '')); } catch (e) { stop(2, `${manifestRel} is not JSON (${e.message}). Repair it with the file tools first. Nothing was changed.`); }
if (data === null || typeof data !== 'object' || Array.isArray(data)) stop(2, `${manifestRel} does not hold a manifest. Nothing was changed.`);

// ---------------------------------------------------------------------------------------------
// The fields

const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const FREE = ['notes'];   // a field of the manifest that the schema does not name and the kit reads or writes
const FIXED = { revision: 'goes up by one with every change recorded here', updatedAt: 'is taken from the clock', runId: 'names the run' };
const typesOf = (n) => (n?.type === undefined ? [] : [].concat(n.type));
const short = (v) => { const s = JSON.stringify(v); return s === undefined ? 'nothing' : s.length > 90 ? `${s.slice(0, 87)}...` : s; };
const bad = (msg) => stop(2, msg, 'Nothing was changed.');

function valueOf(node, raw, field) {
  if (raw === '@now' && (!node || typesOf(node).includes('string'))) return now;
  if (!node) {
    if (raw === 'null') return null;
    if (/^\s*[[{]/.test(raw)) { try { return JSON.parse(raw); } catch (e) { bad(`${field}: the value starts as JSON and is not (${e.message}).`); } }
    return raw;
  }
  if (node.enum) {
    if (!node.enum.includes(raw)) bad(`${field} cannot be "${raw}". It is one of: ${node.enum.join(', ')}.`);
    return raw;
  }
  const types = typesOf(node);
  if (raw === 'null' && types.includes('null')) return null;
  if (types.includes('string')) {
    if (node.minLength && raw.length < node.minLength) bad(`${field} cannot be empty.`);
    return raw;
  }
  if (types.includes('integer')) {
    if (!/^-?\d+$/.test(raw)) bad(`${field} is a whole number, not "${raw}".`);
    return Number(raw);
  }
  if (types.includes('boolean')) {
    if (raw !== 'true' && raw !== 'false') bad(`${field} is true or false, not "${raw}".`);
    return raw === 'true';
  }
  if (types.includes('array') || types.includes('object')) {
    const list = types.includes('array');
    const names = Object.keys(node.properties || {});
    if (list && raw === '') return [];
    const how = list ? `${field} is a list: give it as JSON in quotes, for example ${field}='["..."]', or empty it with ${field}= and nothing after.`
      : `${field} holds fields: set them one by one${names.length ? ` (${names.map((n) => `${field}.${n}`).join(', ')})` : ''}${types.includes('null') ? ', or null to empty it' : ''}.`;
    let v;
    try { v = JSON.parse(raw); } catch { bad(how); }
    if (v === null || typeof v !== 'object' || Array.isArray(v) !== list) bad(how);
    const unknown = !list && node.properties ? Object.keys(v).filter((k) => !(k in node.properties)) : [];
    if (unknown.length) bad(`${field} has no field "${unknown[0]}". It has: ${names.join(', ')}.`);
    return v;
  }
  return raw;
}

const changes = [];
function apply(target, schema, field, raw) {
  const segs = field.split('.');
  if (segs.some((s) => !s)) bad(`"${field}" is not the path of a field.`);
  if (segs.length === 1 && field in FIXED) bad(`${field} ${FIXED[field]}: it cannot be set.`);
  let node = schema;   // the schema of the object the path is in; null where the schema leaves it open
  let obj = target;
  for (let i = 0; i < segs.length; i += 1) {
    const key = segs[i];
    const upTo = segs.slice(0, i + 1).join('.');
    let child = null;
    if (node?.properties) {
      if (key in node.properties) child = node.properties[key];
      else if (!(i === 0 && FREE.includes(key))) {
        const names = Object.keys(node.properties).filter((k) => !(i === 0 && k in FIXED)).concat(i === 0 ? FREE : []);
        bad(`${i === 0 ? 'The manifest' : segs.slice(0, i).join('.')} has no field "${key}". It has: ${names.join(', ')}.`);
      }
    }
    if (i === segs.length - 1) {
      const prev = obj[key];
      const val = valueOf(child, raw, field);
      if (JSON.stringify(prev) !== JSON.stringify(val)) {
        obj[key] = val;
        changes.push(`  ${field}: ${short(prev)} -> ${short(val)}`);
      }
      return;
    }
    if (child && !typesOf(child).includes('object')) bad(`${upTo} holds a value, not fields: "${field}" is not a field of the manifest.`);
    const cur = obj[key];
    if (cur === null || cur === undefined) obj[key] = {};
    else if (typeof cur !== 'object' || Array.isArray(cur)) bad(`${upTo} holds ${short(cur)}, not fields: set it as a whole, or empty it with ${upTo}=null first.`);
    obj = obj[key];
    node = child;
  }
}

// ---------------------------------------------------------------------------------------------
// A step of a task

// Files this call writes besides the manifest, with what they held before: put back when the validator rejects.
const restores = [];
const keep = (rel) => { const abs = resolve(root, rel); restores.push({ abs, text: existsSync(abs) ? readFileSync(abs, 'utf8') : null }); };
const putBack = () => { for (const r of restores.reverse()) { if (r.text === null) { try { unlinkSync(r.abs); } catch { /* gone */ } } else writeFileSync(r.abs, r.text); } };
const said = [];   // what the step did, printed once the call has passed the validator
let failing = null;   // what to say last when the step is recorded and the task's tests fail

// The cells of a Markdown table row; `\|` inside a cell is not a border.
const cellsOf = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
const rowOf = (cells) => `| ${cells.join(' | ')} |`;
const asCell = (s) => s.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
// The lines of the table under `## <heading>`: [first, last] indexes, the header and its separator included.
function tableIn(lines, heading) {
  const at = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (at < 0) return null;
  let first = -1;
  let last = -1;
  for (let i = at + 1; i < lines.length && !/^## /.test(lines[i]); i += 1) {
    if (/^\s*\|/.test(lines[i])) { if (first < 0) first = i; last = i; } else if (first >= 0) break;
  }
  return first >= 0 && last > first ? [first, last] : null;
}

if (t.task !== null) {
  const runDir = `sdlc/runs/${runId}`;
  const ap = data.artifactPaths && typeof data.artifactPaths === 'object' ? data.artifactPaths : {};
  const lockRel = `${runDir}/evidence/test-lock.json`;
  const lockScript = join(here, 'lock-tests.mjs');

  // The task and its level, from the plan.
  const planRel = [ap.tasks, ap.plan].find((p) => typeof p === 'string' && p && existsSync(resolve(root, p)));
  if (!planRel) bad('The manifest names no plan in artifactPaths.plan (or artifactPaths.tasks): a task step needs the task from it.');
  const plan = readFileSync(resolve(root, planRel), 'utf8');
  const section = plan.split(/^(?=### )/m).find((s) => new RegExp(`^### ${t.task}\\b`).test(s));
  if (!section) bad(`${planRel} has no section "### ${t.task} — <title>".`);
  if (t.step !== null) {
    const planned = (section.match(/^\s*-\s*\*\*Complexity:\*\*\s*`?(low|standard|high)\b/m) || [])[1];
    if (!planned) bad(`${t.task} in ${planRel} has no Complexity: send the task back to the Architect.`);
    if (LEVELS.indexOf(t.level) < LEVELS.indexOf(planned)) bad(`${t.task} is \`${planned}\` in ${planRel}: a delegation of it runs at that level or a higher one, not \`${t.level}\`.`);
  }

  // delivery.md, from the template when the run has none yet. The template's sample rows of the tables the
  // steps fill are left out: a row with empty cells fails the validator.
  const deliveryRel = typeof ap.delivery === 'string' && ap.delivery ? ap.delivery : `${runDir}/delivery.md`;
  const deliveryAbs = resolve(root, deliveryRel);
  if (!existsSync(deliveryAbs)) {
    if (t.word !== null) bad(`${deliveryRel} does not exist: ${t.task} has not stopped for the owner's check.`);
    const template = resolve(root, '.orchestra/templates/delivery.template.md');
    if (!existsSync(template)) bad(`${deliveryRel} does not exist, and neither does .orchestra/templates/delivery.template.md to create it from.`);
    const lines = readFileSync(template, 'utf8').replace(/<runId>/g, runId).split('\n');
    for (const heading of ['Skills applied', 'Checked by the owner', 'Model per task']) {
      const at = tableIn(lines, heading);
      if (at) lines.splice(at[0] + 2, at[1] - at[0] - 1);
    }
    keep(deliveryRel);
    writeFileSync(deliveryAbs, lines.join('\n'));
    said.push(`delivery.md: created from the template as ${deliveryRel}`);
  } else keep(deliveryRel);
  if (ap.delivery !== deliveryRel) sets.push(['artifactPaths.delivery', deliveryRel]);
  const lines = readFileSync(deliveryAbs, 'utf8').split('\n');
  const tableOrStop = (heading) => tableIn(lines, heading) ?? bad(`${deliveryRel} has no table under "## ${heading}" (.orchestra/templates/delivery.template.md).`);
  const ownerRows = () => { const [a, b] = tableOrStop('Checked by the owner'); const rows = []; for (let i = a + 2; i <= b; i += 1) if (cellsOf(lines[i])[0] === t.task) rows.push(i); return rows; };
  const run = (args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
  // The task's row under "Checked by the owner", naming the commit that holds it: the last row while it carries no
  // word of the owner's, a new one once it does (the owner found something wrong, and the task stops again).
  const waitsForOwner = (head) => {
    const rows = ownerRows();
    const last = rows[rows.length - 1];
    if (last !== undefined && !cellsOf(lines[last])[2]) { const cells = cellsOf(lines[last]); cells[1] = head; lines[last] = rowOf(cells); }
    else lines.splice(tableOrStop('Checked by the owner')[1] + 1, 0, rowOf([t.task, head, '', '']));
    said.push(`delivery.md: ${t.task} waits for the owner's check at ${head}`);
  };
  const commitNow = (paths, message, what) => {
    const add = git(['add', '-A', '--', ...paths]);
    const staged = add.status === 0 ? git(['diff', '--cached', '--name-only']).stdout.split('\n').filter(Boolean) : [];
    const c = add.status !== 0 ? add : staged.length ? git(['commit', '-q', '-m', message]) : add;
    if (c.status !== 0) { putBack(); stop(1, outOf(c), `${what} not committed. Nothing was recorded.`); }
    const head = git(['rev-parse', '--short', 'HEAD']).stdout.trim();
    return { head, count: staged.length };
  };

  // The task's tests, run at the commit that holds them. What they print is saved whatever the result.
  const testsPass = (head) => {
    const rel = `${runDir}/evidence/${t.task.toLowerCase()}-tests.txt`;
    const started = Date.now();
    const r = spawnSync(t.tests, { cwd: root, shell: true, encoding: 'utf8', timeout: TEST_MINUTES * 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    const exit = r.error?.code === 'ETIMEDOUT' ? `none: stopped after ${TEST_MINUTES} minutes` : r.error ? `none: ${r.error.message}` : `${r.status ?? `none: ${r.signal}`}`;
    const printed = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    keep(rel);
    writeFileSync(resolve(root, rel), [
      `Tests of ${t.task}, run by scripts/record-run.mjs`, `Command: ${t.tests}`, `Exit code: ${exit}`, `Commit: ${head}`,
      `Started: ${new Date(started).toISOString()}`, `Seconds: ${((Date.now() - started) / 1000).toFixed(1)}`, '',
      ...(printed.length > KEPT_OUTPUT ? [`(the last ${KEPT_OUTPUT} of ${printed.length} characters)`] : []), printed.slice(-KEPT_OUTPUT).trimEnd(), ''].join('\n'));
    said.push(`tests: "${t.tests}" exit ${exit}, what it printed is in ${rel}`);
    if (!r.error && r.status === 0) return true;
    failing = [printed.trimEnd().split('\n').slice(-25).join('\n'),
      `The tests of ${t.task} fail (exit ${exit}). The step, the lock and the tests are recorded and committed; the task has no row for the owner's check. Have the defect repaired, then have the QA Engineer test the task again.`];
    return false;
  };

  if (t.word !== null) {
    const i = ownerRows().pop();
    if (i === undefined || !cellsOf(lines[i])[1]) bad(`${t.task} has no row with a commit under "Checked by the owner" in ${deliveryRel}: it has not stopped for the owner's check.`);
    const cells = cellsOf(lines[i]);
    if (cells[2]) bad(`${t.task} already carries the owner's word under "Checked by the owner": "${cells[2]}". A word is never overwritten.`);
    cells[2] = asCell(t.word);
    cells[3] = now;
    lines[i] = rowOf(cells);
    said.push(`delivery.md: ${t.task} carries the owner's word, at ${now}`);
  } else {
    if (!existsSync(lockScript)) bad('scripts/lock-tests.mjs is not beside this script.');
    if (t.step !== 'qa') {
      // A locked test is the QA Engineer's: the Developer's step fails when one changed.
      if (existsSync(resolve(root, lockRel))) {
        const c = run([lockScript, 'check', runId]);
        if (c.status !== 0) stop(1, outOf(c), `The ${t.step} step of ${t.task} is FAILED: a locked test changed. Nothing was recorded or committed. Have the files listed restored from git, and count the attempt.`);
        said.push(`lock: ${(outOf(c).match(/\d+ test file\(s\)/) || ['the test files'])[0]} unchanged`);
      }
      adds.push('.');
      // A task that names no criterion (a stack skill, a scaffold) has no QA step: it stops for the owner here, at
      // the commit of its code.
      if (/^\s*-\s*\*\*Acceptance criteria:\*\*\s*`?none\b/mi.test(section)) {
        const { head, count } = commitNow(['.'], `${runId}: ${t.step === 'repair' ? `repair of ${t.task}` : t.task}`, `The code of ${t.task} was`);
        said.push(count ? `code: ${count} file(s) committed in ${head}` : `code: nothing new to commit; ${head} holds it`);
        waitsForOwner(head);
        if (subject === `${runId}: ${t.step === 'repair' ? `repair of ${t.task}` : t.task}`) subject = `${runId}: ${t.task} waits for the owner's check`;
      }
    } else {
      // What the QA Engineer changed since the Developer's step was committed, before the lock is written.
      const status = git(['status', '--porcelain', '-z', '--untracked-files=all']);
      if (status.status !== 0) bad(`git status failed: ${outOf(status)}`);
      const changed = [];
      const parts = status.stdout.split('\0').filter(Boolean);
      for (let i = 0; i < parts.length; i += 1) {
        changed.push(parts[i].slice(3));
        if (/^[RC]/.test(parts[i])) { i += 1; changed.push(parts[i]); }
      }
      const before = existsSync(resolve(root, lockRel)) ? JSON.parse(readFileSync(resolve(root, lockRel), 'utf8')) : null;
      keep(lockRel);
      const r = run([lockScript, 'record', runId, ...(t.base ? ['--base', t.base] : [])]);
      if (r.status !== 0) { putBack(); stop(1, outOf(r), `The test lock was not recorded for ${t.task}. Nothing was recorded or committed.`); }
      const files = Object.keys(JSON.parse(readFileSync(resolve(root, lockRel), 'utf8')).files || {});
      if (!files.length) { putBack(); stop(1, `The lock would hold no test file: git finds none that this run added or changed. If the run's tests are committed on the main branch, give --base <ref>. Nothing was recorded or committed.`); }
      const outsideRun = changed.filter((p) => !p.startsWith(`${runDir}/`) && !files.includes(p) && !(before?.files && p in before.files && !existsSync(resolve(root, p))));
      if (outsideRun.length) { putBack(); stop(1, `The QA step of ${t.task} is FAILED: the QA Engineer changed files that are neither test files nor files of the run folder: ${outsideRun.join(', ')}. Nothing was recorded or committed.`); }
      for (const l of outOf(r).split('\n')) if (/^WARNING/.test(l)) said.push(`lock: ${l}`);
      said.push(`lock: ${files.length} test file(s) recorded in ${lockRel}`);
      const own = changed.filter((p) => p !== lockRel);
      const { head, count } = own.length ? commitNow(own, `${runId}: tests of ${t.task}`, `The QA Engineer's files of ${t.task} were`) : { head: git(['rev-parse', '--short', 'HEAD']).stdout.trim(), count: 0 };
      said.push(count ? `tests: the QA Engineer's ${count} file(s) committed in ${head}` : `tests: nothing new to commit; ${head} holds them`);
      if (testsPass(head)) waitsForOwner(head);
      else if (subject === `${runId}: ${t.task} waits for the owner's check`) subject = `${runId}: the tests of ${t.task} fail`;
      if (ap.testLock !== lockRel) sets.push(['artifactPaths.testLock', lockRel]);
      if (!ap.testPlan && existsSync(resolve(root, runDir, 'test-plan.md'))) sets.push(['artifactPaths.testPlan', `${runDir}/test-plan.md`]);
    }
    const row = [t.task, t.step, t.level, asCell(t.model), t.confirmed ? 'CONFIRMED' : 'NOT_CONFIRMED'];
    lines.splice(tableOrStop('Model per task')[1] + 1, 0, rowOf(row));
    said.push(`delivery.md: Model per task ${row.join(' ')}`);
  }
  writeFileSync(deliveryAbs, lines.join('\n'));
}

let next = null;
if (sets.length) {
  let schema;
  try { schema = JSON.parse(readFileSync(resolve(root, SCHEMA), 'utf8')); }
  catch (e) { stop(2, `Cannot read ${SCHEMA} (${e.message.split('\n')[0]}): the fields cannot be checked without it. Nothing was changed.`); }
  next = JSON.parse(before.replace(/^\uFEFF/, ''));
  for (const [field, raw] of sets) apply(next, schema, field, raw);
  if (!changes.length) {
    next = null;
    console.log(`run.json: the fields already hold these values; revision ${data.revision} stays.`);
  } else {
    if (Number.isInteger(next.revision)) next.revision += 1;
    next.updatedAt = now;
    writeFileSync(manifestAbs, `${JSON.stringify(next, null, 2)}\n`);
  }
}

// ---------------------------------------------------------------------------------------------
// The validator, the boards, the commit

const recorded = next ? 'The manifest is recorded' : 'The manifest was not changed';
const mode = (next ?? data).approvalMode;
const v = node([validator, manifestRel, ...(mode === 'pull-request' ? ['--verify-remote'] : []), ...requireChecks.flatMap((c) => ['--require-check', c])]);
if (v.status !== 0) {
  if (next) writeFileSync(manifestAbs, before);
  putBack();
  stop(1, outOf(v), ...(next ? ['Not recorded:', ...changes] : []), ...(said.length ? ['Not recorded either:', ...said.map((s) => `  ${s}`)] : []), next
    ? `Rejected by the gate validator: the manifest is as it was (revision ${short(data.revision)})${restores.length ? ', and so are the other files of the step' : ''}. Nothing was rendered or committed${t.step === 'qa' ? ' but the QA Engineer\'s files' : ''}.`
    : 'The gate validator rejects the manifest as it stands. Nothing was rendered or committed.');
}
for (const s of said) console.log(s);
if (next) {
  console.log(`run.json: revision ${short(data.revision)} -> ${short(next.revision)}, updatedAt ${now}`);
  for (const c of changes) console.log(c);
}
console.log('validator: accepted');
if (outOf(v)) console.log(outOf(v));

const rendered = node([renderer, '--quiet']);
if (rendered.status !== 0) stop(1, outOf(rendered), `The run boards were not rendered. ${recorded}; nothing was committed.`);
const current = node([renderer, '--check', '--quiet']);
if (current.status !== 0) stop(1, outOf(current), `The run boards are not current after rendering. ${recorded}; nothing was committed.`);
console.log('board: rendered and current');

if (subject !== null) {
  const add = git(['add', '-A', '--', 'sdlc', ...adds]);
  if (add.status !== 0) stop(1, outOf(add), `Nothing was staged or committed. ${recorded} and the boards are rendered.`);
  const staged = git(['diff', '--cached', '--name-only']).stdout.split('\n').filter(Boolean);
  if (!staged.length) console.log('commit: nothing to commit');
  else {
    const c = git(['commit', '-q', '-m', subject, ...(body !== null ? ['-m', body] : [])]);
    if (c.status !== 0) stop(1, outOf(c), `The commit failed. ${recorded} and the boards are rendered; the files are staged.`);
    console.log(`commit: ${git(['rev-parse', '--short', 'HEAD']).stdout.trim()} ${subject} (${staged.length} file${staged.length === 1 ? '' : 's'})`);
  }
}
if (failing) stop(1, ...failing);
