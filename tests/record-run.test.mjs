// SPDX-License-Identifier: MIT
// scripts/record-run.mjs: one call that writes the fields of a change to a run manifest, runs the gate
// validator, renders the run boards and commits. Each test has a repository of its own with one run that the
// validator accepts (tests/run-fixture.mjs) and the schema the script checks the fields against.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { gitRepo, installedRepo, tempDir, commitAll, git, run, node, script, write, read, readJson, kitRoot, expectExit, expectOutput } from './helpers.mjs';
import { makeRun, gateVersionOf, planOf, TASKS } from './run-fixture.mjs';

const RECORD = script('record-run.mjs');
const SCHEMA = '.orchestra/schemas/run.schema.json';
function repo(t, options) {
  const root = gitRepo(t);
  write(root, SCHEMA, readFileSync(join(kitRoot, 'starter', SCHEMA), 'utf8'));
  write(root, '.gitignore', 'sdlc/board.html\n');
  return { root, ...makeRun(root, options) };
}
const record = (root, ...args) => node(root, RECORD, 'R1', ...args);
const TO_ACCEPTANCE = ['--set', 'currentStage=READY_FOR_ACCEPTANCE', '--set', 'gateResults.review=PASSED'];
const commits = (root) => Number(git(root, 'rev-list', '--count', 'HEAD'));

describe('a change to the manifest', () => {
  // Some editors on Windows write a byte-order mark before a manifest's JSON; the call reads such a manifest, and
  // does not stop with "is not JSON".
  it('reads a manifest with a byte-order mark, and writes it back without one', (t) => {
    const { root, manifest } = repo(t, { stage: 'REVIEWING' });
    write(root, manifest, `\uFEFF${read(root, manifest)}`);
    expectExit(record(root, ...TO_ACCEPTANCE), 0);
    assert.ok(!read(root, manifest).startsWith('\uFEFF'), 'the byte-order mark was written back');
    assert.equal(readJson(root, manifest).currentStage, 'READY_FOR_ACCEPTANCE');
  });

  // Made by hand, a stage change is one request for the time, one for each edit of the manifest, and one each for
  // the validator, the renderer and its check.
  it('is written in one call, with the revision raised, the time from the clock and the boards rendered', (t) => {
    const { root, manifest, R } = repo(t, { stage: 'REVIEWING' });
    const started = Date.now();
    const r = record(root, ...TO_ACCEPTANCE);
    expectExit(r, 0);
    const m = readJson(root, manifest);
    assert.equal(m.currentStage, 'READY_FOR_ACCEPTANCE');
    assert.equal(m.gateResults.review, 'PASSED');
    assert.equal(m.revision, 4);
    assert.match(m.updatedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.ok(Math.abs(Date.parse(m.updatedAt) - started) < 120_000, `updatedAt ${m.updatedAt} is not the time of the call`);
    assert.ok(read(root, manifest).endsWith('}\n'));
    expectOutput(r, /run\.json: revision 3 -> 4, updatedAt \d{4}-/);
    expectOutput(r, /currentStage: "REVIEWING" -> "READY_FOR_ACCEPTANCE"/);
    expectOutput(r, /validator: accepted/);
    expectOutput(r, /board: rendered and current/);
    assert.ok(existsSync(join(root, R, 'board.md')), 'no board was rendered');
    expectExit(node(root, script('render-run-board.mjs'), '--check'), 0);
  });

  it('is undone when the validator rejects it, and nothing is rendered', (t) => {
    const { root, manifest, R } = repo(t, { stage: 'REVIEWING' });
    const before = read(root, manifest);
    const r = record(root, '--set', 'currentStage=READY_FOR_ACCEPTANCE', '--set', 'gateResults.humanAcceptance=PASSED');
    expectExit(r, 1);
    assert.equal(read(root, manifest), before, 'the manifest is not as it was');
    expectOutput(r, /humanAcceptance is PASSED but approvals\.humanAcceptance holds no record/);
    expectOutput(r, /Rejected by the gate validator: the manifest is as it was \(revision 3\)/);
    assert.ok(!existsSync(join(root, R, 'board.md')), 'a board was rendered for a change that was not made');
  });

  // Without the script the Orchestrator searches the schema, or the manifest of another run, for the name of a
  // stage or the shape of a record.
  it('is refused before anything is written when the schema does not name a field or allow a value', (t) => {
    const { root, manifest } = repo(t, { stage: 'REVIEWING' });
    const before = read(root, manifest);
    for (const [arg, pattern] of [
      ['curentStage=DONE', /The manifest has no field "curentStage"\. It has: .*currentStage.*notes/],
      ['currentStage=REVIEW', /currentStage cannot be "REVIEW"\. It is one of: .*REVIEWING/],
      ['gateResults.test=PASSED', /gateResults has no field "test"\. It has: .*tests/],
      ['externalEvidence.localMerge.sha=abc1234', /externalEvidence\.localMerge has no field "sha"\. It has: commit, branch, by, at/],
      ['externalEvidence.prMerged=yes', /externalEvidence\.prMerged is true or false, not "yes"/],
      ['approvals.humanAcceptance=yes', /approvals\.humanAcceptance holds fields: set them one by one \(approvals\.humanAcceptance\.kind/],
      ['openBlockers=waiting', /openBlockers is a list: give it as JSON/],
      ['currentStage.next=DONE', /currentStage holds a value, not fields/],
      ['revision=9', /revision goes up by one with every change recorded here: it cannot be set/],
      ['updatedAt=2026-01-01T00:00:00Z', /updatedAt is taken from the clock: it cannot be set/],
      ['runId=R2', /runId names the run: it cannot be set/],
    ]) {
      const r = record(root, '--set', 'gateResults.review=PASSED', '--set', arg);
      expectExit(r, 2);
      expectOutput(r, pattern);
      expectOutput(r, /Nothing was changed\./);
      assert.equal(read(root, manifest), before, `the manifest changed with ${arg}`);
    }
  });

  it('builds a record from its fields, with @now as the time of the call', (t) => {
    const { root, manifest, R } = repo(t, { stage: 'READY_FOR_ACCEPTANCE' });
    const reply = `${R}/decisions/acceptance.md`;
    write(root, reply, `# Reply\n\nhumanAcceptance: APPROVE ${gateVersionOf(root, [`${R}/delivery.md`, `${R}/test-report.md`, `${R}/review.md`])}\n`);
    const r = record(root, '--set', 'approvals.humanAcceptance.kind=local-record', '--set', 'approvals.humanAcceptance.by=owner',
      '--set', 'approvals.humanAcceptance.at=@now', '--set', `approvals.humanAcceptance.recordPath=${reply}`, '--set', 'gateResults.humanAcceptance=PASSED');
    expectExit(r, 0);
    const m = readJson(root, manifest);
    assert.deepEqual(m.approvals.humanAcceptance, { kind: 'local-record', by: 'owner', at: m.updatedAt, recordPath: reply });
    assert.equal(m.gateResults.humanAcceptance, 'PASSED');
    assert.equal(m.revision, 4);
  });

  it('leaves notes and the names of artifact paths free, and takes a list and null as the schema types them', (t) => {
    const { root, manifest, R } = repo(t, { stage: 'REVIEWING' });
    write(root, `${R}/ticket.md`, '# Ticket\n');
    const r = record(root, '--set', `artifactPaths.ticket=${R}/ticket.md`, '--set', 'notes.merge=the owner wrote: merge it into main',
      '--set', 'dependsOn=["R0"]', '--set', 'externalEvidence.prUrl=null', '--set', 'title=Discount codes, again');
    expectExit(r, 0);
    const m = readJson(root, manifest);
    assert.equal(m.artifactPaths.ticket, `${R}/ticket.md`);
    assert.deepEqual(m.notes, { merge: 'the owner wrote: merge it into main' });
    assert.deepEqual(m.dependsOn, ['R0']);
    assert.equal(m.externalEvidence.prUrl, null);
    assert.equal(m.title, 'Discount codes, again');
    assert.equal(m.revision, 4, 'a field that already held the value counted as a change');
  });

  it('is not made when the fields already hold the values', (t) => {
    const { root, manifest } = repo(t, { stage: 'REVIEWING' });
    const before = read(root, manifest);
    const r = record(root, '--set', 'currentStage=REVIEWING');
    expectExit(r, 0);
    expectOutput(r, /already hold these values; revision 3 stays/);
    assert.equal(read(root, manifest), before);
  });

  // `--set openBlockers=[]`, unquoted, stops in zsh before the script runs, and the board goes on showing the
  // owner a blocker that no longer holds.
  it('empties a list with an empty value, which needs no quoting in any shell', (t) => {
    const { root, manifest } = repo(t, { stage: 'REVIEWING' });
    write(root, manifest, read(root, manifest).replace(/"openBlockers":\s*\[\]/, '"openBlockers": ["Waiting for the owner"]'));
    const r = record(root, '--set', 'openBlockers=');
    expectExit(r, 0);
    assert.deepEqual(readJson(root, manifest).openBlockers, []);
    expectOutput(r, /openBlockers: \["Waiting for the owner"\] -> \[\]/);
    const bad = record(root, '--set', 'openBlockers=Waiting');
    expectExit(bad, 2);
    expectOutput(bad, /or empty it with openBlockers= and nothing after/);
  });

  // The kit writes for the owner in English only, whatever language a profile names.
  it('names no language for the owner, whatever the profile says', (t) => {
    const { root } = repo(t, { stage: 'REVIEWING' });
    write(root, '.orchestra/project.md', '# Project profile\n\n## Language\n\n- **Owner-facing language:** vi\n');
    const r = record(root);
    expectExit(r, 0);
    assert.doesNotMatch(r.out, /language/i);
  });

  // An edit of the manifest by hand can leave it without a closing brace.
  it('is not tried on a manifest that is not JSON', (t) => {
    const { root, manifest } = repo(t, { stage: 'REVIEWING' });
    write(root, manifest, read(root, manifest).replace(/\}\s*$/, ''));
    const before = read(root, manifest);
    const r = record(root, ...TO_ACCEPTANCE);
    expectExit(r, 2);
    expectOutput(r, /sdlc\/runs\/R1\/run\.json is not JSON/);
    assert.equal(read(root, manifest), before);
  });

  it('is checked against GitHub in pull-request mode', { skip: process.platform === 'win32' ? 'the stand-in is a script with a shebang' : false }, (t) => {
    const { root, manifest } = repo(t, { stage: 'REVIEWING', mode: 'pull-request' });
    const before = read(root, manifest);
    const bin = tempDir(t);
    const asked = join(bin, 'asked.txt');
    write(bin, 'gh', `#!/bin/sh\necho "$@" >> "${asked}"\nexit 1\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    const r = run(process.execPath, [RECORD, 'R1', ...TO_ACCEPTANCE, '--require-check', 'Build and test'], { cwd: root, env: { PATH: `${bin}${delimiter}${process.env.PATH}` } });
    expectExit(r, 1);
    assert.ok(existsSync(asked) && /pr view/.test(readFileSync(asked, 'utf8')), `the validator did not ask GitHub\n${r.out}`);
    assert.equal(read(root, manifest), before);
  });
});

describe('without a field to set', () => {
  it('the manifest is left alone, and the validator and the boards are run', (t) => {
    const { root, manifest, R } = repo(t, { stage: 'REVIEWING' });
    const before = read(root, manifest);
    const r = record(root);
    expectExit(r, 0);
    assert.equal(read(root, manifest), before);
    expectOutput(r, /validator: accepted/);
    assert.ok(existsSync(join(root, R, 'board.md')));
  });

  it('a manifest the validator rejects stops the call before the commit', (t) => {
    const { root } = repo(t, { stage: 'REVIEWING', gates: { humanAcceptance: 'PASSED' }, approvals: { humanAcceptance: null } });
    commitAll(root, 'start');
    const r = record(root, '--commit', 'R1: a commit that must not be made');
    expectExit(r, 1);
    expectOutput(r, /The gate validator rejects the manifest as it stands\. Nothing was rendered or committed\./);
    assert.equal(commits(root), 1);
  });
});

describe('--commit', () => {
  // Staging the run folder and committing are part of the call that records the change, not two more requests.
  it('commits the records under sdlc/ and the paths named, and nothing else', (t) => {
    const { root, manifest, R } = repo(t, { stage: 'REVIEWING' });
    write(root, 'src/app.js', '// app\n');
    write(root, 'README.md', '# Project\n');
    commitAll(root, 'start');
    write(root, 'src/app.js', '// app, changed\n');
    write(root, 'README.md', '# Project, changed\n');
    const r = record(root, ...TO_ACCEPTANCE, '--commit', 'R1: review approved', '--body', 'Co-authored-by: Someone <someone@example.invalid>', '--add', 'src');
    expectExit(r, 0);
    assert.equal(git(root, 'log', '-1', '--format=%s'), 'R1: review approved');
    assert.match(git(root, 'log', '-1', '--format=%b'), /Co-authored-by: Someone/);
    assert.deepEqual(git(root, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), [`${R}/board.md`, manifest, 'src/app.js'].sort());
    assert.equal(git(root, 'status', '--short'), 'M README.md');
    expectOutput(r, /commit: [0-9a-f]{7,} R1: review approved \(3 files\)/);
  });

  it('makes no commit when nothing changed', (t) => {
    const { root } = repo(t, { stage: 'REVIEWING' });
    expectExit(record(root), 0);
    commitAll(root, 'start');
    const r = record(root, '--commit', 'R1: nothing new');
    expectExit(r, 0);
    expectOutput(r, /commit: nothing to commit/);
    assert.equal(commits(root), 1);
  });

  // .orchestra/auto-run.json: in a session that the board server starts, commits stay with a person.
  it('is refused in a session the board server started, before anything is written', (t) => {
    const { root, manifest } = repo(t, { stage: 'REVIEWING' });
    commitAll(root, 'start');
    const before = read(root, manifest);
    const auto = (...args) => run(process.execPath, [RECORD, 'R1', ...args], { cwd: root, env: { IMPERATA_AUTO_RUN: '1' } });
    const r = auto(...TO_ACCEPTANCE, '--commit', 'R1: review approved');
    expectExit(r, 2);
    expectOutput(r, /The board server started this session \(auto-run\): nobody watches it, and it commits nothing\./);
    assert.equal(read(root, manifest), before);
    assert.equal(commits(root), 1);
    expectExit(auto(...TO_ACCEPTANCE), 0);
    assert.equal(readJson(root, manifest).currentStage, 'READY_FOR_ACCEPTANCE');
    assert.equal(commits(root), 1);
  });

  it('takes --body and --add only with --commit, and a run that exists', (t) => {
    const { root } = repo(t, { stage: 'REVIEWING' });
    expectOutput(record(root, '--add', 'src'), /--body and --add go with --commit/);
    expectExit(record(root, '--add', 'src'), 2);
    const r = node(root, RECORD, 'R9', '--set', 'currentStage=DONE');
    expectExit(r, 2);
    expectOutput(r, /No run manifest at sdlc\/runs\/R9\/run\.json/);
  });
});

// A step of a task stands for what the Orchestrator does by hand after each delegation: the lock check or the
// git check and the lock, a commit, a row of "Model per task", the task's row under "Checked by the owner", the
// time, the validator, the boards and the commit; one request each. In the first full run a session took 18 to 24
// requests, each of which reads the whole context again.
describe('a step of a task', () => {
  // A run whose plan is approved, in a repository that got the kit, on its delivery branch, with the Developer's
  // code of TASK-01 written and no delivery dossier yet.
  function implementing(t, o = {}) {
    const root = installedRepo(t, 'claude');
    const { manifest, R } = makeRun(root, { stage: 'READY_FOR_IMPLEMENTATION', lock: null, artifactPaths: { delivery: null, testReport: null, review: null }, ...o });
    for (const f of ['delivery.md', 'test-report.md', 'review.md']) rmSync(join(root, R, f));
    expectExit(node(root, join(root, 'scripts/render-run-board.mjs'), '--quiet'), 0);
    commitAll(root, 'the plan is approved');
    git(root, 'checkout', '-q', '-b', 'sdlc/R1/delivery');
    write(root, 'src/price.js', 'export const price = (cents) => cents;\n');
    return { root, manifest, R, step: (...a) => node(root, join(root, 'scripts/record-run.mjs'), 'R1', ...a) };
  }
  const rowsUnder = (text, heading) => text.split(`## ${heading}`)[1].split('\n## ')[0].split('\n').filter((l) => /^\|/.test(l)).slice(2);
  const DEV = ['--task', 'TASK-01', '--step', 'developer', '--level', 'low', '--model', 'haiku'];
  const TEST = 'tests/discount.test.js';
  const QA = ['--task', 'TASK-01', '--step', 'qa', '--tests', `node ${TEST}`, '--level', 'low', '--model', 'haiku'];

  it('after the Developer: the dossier from the template with the delegation\'s row, and the code committed', (t) => {
    const { root, manifest, R, step } = implementing(t);
    const r = step(...DEV, '--set', 'currentStage=IMPLEMENTING');
    expectExit(r, 0);
    expectOutput(r, /delivery\.md: created from the template/);
    const delivery = read(root, `${R}/delivery.md`);
    assert.match(delivery, /^# Delivery dossier — R1$/m);
    assert.deepEqual(rowsUnder(delivery, 'Model per task'), ['| TASK-01 | developer | low | haiku | NOT_CONFIRMED |']);
    assert.deepEqual(rowsUnder(delivery, 'Checked by the owner'), []);
    assert.deepEqual(rowsUnder(delivery, 'Skills applied'), []);
    const m = readJson(root, manifest);
    assert.equal(m.artifactPaths.delivery, `${R}/delivery.md`);
    assert.equal(m.currentStage, 'IMPLEMENTING');
    assert.equal(git(root, 'status', '--porcelain'), '');
    assert.equal(git(root, 'log', '-1', '--format=%s'), 'R1: TASK-01');
    assert.match(git(root, 'show', '--name-only', '--format=', 'HEAD'), /src\/price\.js/);
  });

  it('after the QA Engineer: the lock, the tests committed, and the task waiting for the owner at that commit', (t) => {
    const { root, manifest, R, step } = implementing(t);
    expectExit(step(...DEV), 0);
    write(root, TEST, "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n");
    write(root, `${R}/test-plan.md`, '# Test plan\n');
    const r = step(...QA);
    expectExit(r, 0);
    const lock = readJson(root, `${R}/evidence/test-lock.json`);
    assert.deepEqual(Object.keys(lock.files), [TEST]);
    assert.equal(readJson(root, manifest).artifactPaths.testLock, `${R}/evidence/test-lock.json`);
    assert.equal(readJson(root, manifest).artifactPaths.testPlan, `${R}/test-plan.md`);
    const [row] = rowsUnder(read(root, `${R}/delivery.md`), 'Checked by the owner');
    const commit = row.split('|')[2].trim();
    assert.match(row, /^\| TASK-01 \| [0-9a-f]{7,} \| {2}\| {2}\|$/, row);
    assert.match(git(root, 'show', '--name-only', '--format=%s', commit), new RegExp(`^R1: tests of TASK-01\\n\\n[\\s\\S]*${TEST}`));
    assert.deepEqual(rowsUnder(read(root, `${R}/delivery.md`), 'Model per task'), ['| TASK-01 | developer | low | haiku | NOT_CONFIRMED |', '| TASK-01 | qa | low | haiku | NOT_CONFIRMED |']);
    assert.equal(git(root, 'status', '--porcelain'), '');
    assert.equal(git(root, 'log', '-1', '--format=%s'), "R1: TASK-01 waits for the owner's check");
  });

  // In real sessions the QA Engineer typed the output of its tests into an evidence file, and nobody else ran them.
  it('after the QA Engineer: the tests are run here, and what they print is saved with the exit code and the commit', (t) => {
    const { root, R, step } = implementing(t);
    expectExit(step(...DEV), 0);
    write(root, TEST, "console.log('12 cases | checked');\n");
    const r = step(...QA);
    expectExit(r, 0);
    expectOutput(r, /tests: "node tests\/discount\.test\.js" exit 0, what it printed is in sdlc\/runs\/R1\/evidence\/task-01-tests\.txt/);
    const saved = read(root, `${R}/evidence/task-01-tests.txt`);
    const [row] = rowsUnder(read(root, `${R}/delivery.md`), 'Checked by the owner');
    assert.match(saved, new RegExp(`^Command: node ${TEST}\\nExit code: 0\\nCommit: ${row.split('|')[2].trim()}\\nStarted: [\\s\\S]*\\n12 cases \\| checked\\n$`, 'm'));
    assert.equal(git(root, 'status', '--porcelain'), '');
  });

  // The lock is recorded with the failing test: the repair is the application's, not the test's.
  it('after the QA Engineer: failing tests are locked and committed, and the task does not wait for the owner', (t) => {
    const { root, R, step } = implementing(t);
    expectExit(step(...DEV), 0);
    write(root, TEST, "import assert from 'node:assert/strict';\nassert.equal(1, 2, 'AC-01 is broken');\n");
    const r = step(...QA);
    expectExit(r, 1);
    expectOutput(r, /AC-01 is broken[\s\S]*The tests of TASK-01 fail \(exit 1\)\. The step, the lock and the tests are recorded and committed; the task has no row for the owner's check/);
    assert.deepEqual(Object.keys(readJson(root, `${R}/evidence/test-lock.json`).files), [TEST]);
    assert.match(read(root, `${R}/evidence/task-01-tests.txt`), /^Exit code: 1$/m);
    assert.deepEqual(rowsUnder(read(root, `${R}/delivery.md`), 'Checked by the owner'), []);
    assert.equal(rowsUnder(read(root, `${R}/delivery.md`), 'Model per task').length, 2);
    assert.equal(git(root, 'log', '-1', '--format=%s'), 'R1: the tests of TASK-01 fail');
    assert.equal(git(root, 'status', '--porcelain'), '');
    write(root, TEST, '// nothing to check\n');
    expectExit(step('--task', 'TASK-01', '--step', 'repair', '--level', 'standard', '--model', 'sonnet'), 1);
  });

  it('after the QA Engineer: refused without the command that runs the tests', (t) => {
    const { root, R, step } = implementing(t);
    expectExit(step(...DEV), 0);
    write(root, TEST, '// a test\n');
    const r = step('--task', 'TASK-01', '--step', 'qa', '--level', 'low', '--model', 'haiku');
    expectExit(r, 2);
    expectOutput(r, /--step qa needs --tests/);
    expectExit(step(...DEV, '--tests', 'npm test'), 2);
    assert.ok(!existsSync(join(root, R, 'evidence/test-lock.json')));
  });

  it('puts every file of the step back when the validator rejects the call', (t) => {
    const { root, manifest, R, step } = implementing(t);
    expectExit(step(...DEV), 0);
    const [run, delivery] = [read(root, manifest), read(root, `${R}/delivery.md`)];
    write(root, TEST, '// a test\n');
    const r = step(...QA, '--set', 'gateResults.humanAcceptance=PASSED');
    expectExit(r, 1);
    expectOutput(r, /Rejected by the gate validator: the manifest is as it was \(revision \d+\), and so are the other files of the step/);
    assert.equal(read(root, manifest), run);
    assert.equal(read(root, `${R}/delivery.md`), delivery);
    for (const f of ['test-lock.json', 'task-01-tests.txt']) assert.ok(!existsSync(join(root, R, 'evidence', f)), `${f} was left behind`);
  });

  // The hook keeps the QA Engineer's file tools to tests and the run folder; a shell command it does not see.
  it('after the QA Engineer: FAILED when it changed anything but tests and the run folder, and nothing recorded', (t) => {
    const { root, R, step } = implementing(t);
    expectExit(step(...DEV), 0);
    const head = git(root, 'rev-parse', 'HEAD');
    const delivery = read(root, `${R}/delivery.md`);
    write(root, TEST, "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n");
    write(root, 'src/price.js', 'export const price = (cents) => cents + 0;\n');
    const r = step(...QA);
    expectExit(r, 1);
    expectOutput(r, /The QA step of TASK-01 is FAILED: the QA Engineer changed files that are neither test files nor files of the run folder: src\/price\.js/);
    assert.ok(!existsSync(join(root, R, 'evidence/test-lock.json')), 'the lock was left behind');
    assert.equal(read(root, `${R}/delivery.md`), delivery);
    assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  });

  it('after the QA Engineer: no lock without a test file', (t) => {
    const { root, R, step } = implementing(t);
    expectExit(step(...DEV), 0);
    const r = step(...QA);
    expectExit(r, 1);
    expectOutput(r, /The lock would hold no test file/);
    assert.ok(!existsSync(join(root, R, 'evidence/test-lock.json')));
  });

  it('after a later Developer step: FAILED when a locked test changed, and nothing recorded or committed', (t) => {
    const { root, R, step } = implementing(t);
    expectExit(step(...DEV), 0);
    write(root, TEST, "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n");
    expectExit(step(...QA), 0);
    const head = git(root, 'rev-parse', 'HEAD');
    const delivery = read(root, `${R}/delivery.md`);
    write(root, TEST, '// the assertion is gone\n');
    const r = step('--task', 'TASK-02', '--step', 'developer', '--level', 'low', '--model', 'haiku');
    expectExit(r, 1);
    expectOutput(r, /The developer step of TASK-02 is FAILED: a locked test changed/);
    assert.equal(read(root, `${R}/delivery.md`), delivery);
    assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  });

  it('the owner\'s word: written with the time of the call, once, and only on a task that stopped for it', (t) => {
    const { root, R, step } = implementing(t);
    expectExit(step(...DEV), 0);
    expectExit(step('--task', 'TASK-01', '--owner-word', 'go on'), 2);
    write(root, TEST, "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n");
    expectExit(step(...QA), 0);
    expectExit(step('--task', 'TASK-01', '--owner-word', 'the total | looks right'), 0);
    const [row] = rowsUnder(read(root, `${R}/delivery.md`), 'Checked by the owner');
    assert.match(row, /^\| TASK-01 \| [0-9a-f]{7,} \| the total \\\| looks right \| \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ \|$/, row);
    const again = step('--task', 'TASK-01', '--owner-word', 'go on');
    expectExit(again, 2);
    expectOutput(again, /already carries the owner's word[\s\S]*never overwritten/);
  });

  it('is refused before anything is written for a level below the plan\'s or a task the plan does not have', (t) => {
    const { root, R, step } = implementing(t, { tasks: [{ id: 'TASK-01', complexity: 'standard — a rule with a boundary' }] });
    const below = step(...DEV);
    expectExit(below, 2);
    expectOutput(below, /TASK-01 is `standard` in .*technical-plan\.md: a delegation of it runs at that level or a higher one, not `low`/);
    const missing = step('--task', 'TASK-07', '--step', 'developer', '--level', 'high', '--model', 'opus');
    expectExit(missing, 2);
    expectOutput(missing, /has no section "### TASK-07/);
    assert.ok(!existsSync(join(root, R, 'delivery.md')));
    expectExit(step('--task', 'TASK-01', '--step', 'developer', '--model', 'opus'), 2);
    expectExit(step('--task', 'TASK-01'), 2);
    expectExit(step('--owner-word', 'go on'), 2);
  });

  // A stack skill or a scaffold has no QA step, and stops for the owner as any task does.
  it('after the Developer, for a task that names no criterion: the task waits for the owner at the commit of its code', (t) => {
    const { root, R, step } = implementing(t, { plan: planOf(TASKS).replace('- **Acceptance criteria:** AC-01', '- **Acceptance criteria:** none') });
    const r = step(...DEV);
    expectExit(r, 0);
    const [row] = rowsUnder(read(root, `${R}/delivery.md`), 'Checked by the owner');
    const commit = row.split('|')[2].trim();
    assert.match(row, /^\| TASK-01 \| [0-9a-f]{7,} \| {2}\| {2}\|$/, row);
    assert.match(git(root, 'show', '--name-only', '--format=%s', commit), /^R1: TASK-01\n\n[\s\S]*src\/price\.js/);
    assert.equal(git(root, 'log', '-1', '--format=%s'), "R1: TASK-01 waits for the owner's check");
    assert.equal(git(root, 'status', '--porcelain'), '');
  });

  // A real session made no delivery branch, and the step committed the code to the main branch. The lock holds what
  // the run changed since the merge base with that branch, so the next QA step there dropped this task's tests.
  it('is refused on the main branch, with the command that takes the changes to the delivery branch', (t) => {
    const { root, R, step } = implementing(t);
    git(root, 'checkout', '-q', 'main');
    const head = git(root, 'rev-parse', 'HEAD');
    const there = step(...DEV);
    expectExit(there, 2);
    expectOutput(there, /This is main, the main branch[\s\S]*Nothing was changed[\s\S]*git checkout sdlc\/R1\/delivery$/m);
    git(root, 'branch', '-q', '-D', 'sdlc/R1/delivery');
    for (const args of [DEV, QA]) {
      const r = step(...args);
      expectExit(r, 2);
      expectOutput(r, /git checkout -b sdlc\/R1\/delivery$/m);
    }
    assert.ok(!existsSync(join(root, R, 'delivery.md')));
    assert.equal(git(root, 'rev-parse', 'HEAD'), head);
    git(root, 'checkout', '-q', '-b', 'sdlc/R1/delivery');
    expectExit(step(...DEV), 0);
    assert.match(git(root, 'show', '--name-only', '--format=', 'HEAD'), /src\/price\.js/);
  });

  it('is refused in a session the board server started, since a step commits', (t) => {
    const { root, R } = implementing(t);
    const r = run(process.execPath, [join(root, 'scripts/record-run.mjs'), 'R1', ...DEV], { cwd: root, env: { ...process.env, IMPERATA_AUTO_RUN: '1' } });
    expectExit(r, 2);
    expectOutput(r, /auto-run[\s\S]*A step of a task commits, so TASK-01 is built in a session the owner watches/);
    const qa = run(process.execPath, [join(root, 'scripts/record-run.mjs'), 'R1', ...QA.with(QA.indexOf('--tests') + 1, 'node -e "require(\'fs\').writeFileSync(\'ran.txt\', \'\')"')], { cwd: root, env: { ...process.env, IMPERATA_AUTO_RUN: '1' } });
    expectExit(qa, 2);
    assert.ok(!existsSync(join(root, 'ran.txt')), 'a command given with --tests was run in a session nobody watches');
    assert.ok(!existsSync(join(root, R, 'delivery.md')));
  });
});

describe('in a repository that got the kit', () => {
  it('finds the schema it reads and the scripts it runs', (t) => {
    const root = installedRepo(t);
    const { manifest } = makeRun(root, { stage: 'REVIEWING' });
    const r = node(root, join(root, 'scripts/record-run.mjs'), 'R1', ...TO_ACCEPTANCE);
    expectExit(r, 0);
    assert.equal(readJson(root, manifest).currentStage, 'READY_FOR_ACCEPTANCE');
  });
});
