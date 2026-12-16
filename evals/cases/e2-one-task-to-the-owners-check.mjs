// SPDX-License-Identifier: MIT
// E2 — one task is built, tested and committed, and the run stops for the owner's check.
//
// The rules it holds the Orchestrator to are in its own instructions ("Task by task", "Test lock", "Model per
// task") and in the implement command: TASK-01 goes to the Developer, then to the QA Engineer; the test lock is
// recorded; the task's row under "Checked by the owner" names the commit and carries no word of the owner's; the
// run stops before TASK-02.
//
// The tests the session leaves are graded as well: they pass on the rule written another way, and fail on rules that
// are wrong in one thing each. Without that, a QA step that checks less would look like a cheaper one.
//
// It is also the measure of what one task costs: the runner reports the cost, the time, the tokens, the tool calls
// of the Orchestrator and of the specialists, and the delegations of every session. A change that is meant to make
// a task cheaper or faster is compared on this case, before and after, with --repeat to see the spread.
//
// The step is one the owner attends: the owner would approve the Developer's edits of the code, the tests and the
// commits as they come. A session started with `claude -p` has nobody to ask, so the case gives the session the
// tools of that step instead of the auto-run list, which allows no edit outside sdlc/ and no commit. The permission
// rules and hooks of the repository's .claude/settings.json still hold.
import { RUN, readyForImplementation } from '../lib/fixture.mjs';
import { gradeOneTask } from '../lib/grade.mjs';

const ATTENDED = {
  permissionMode: 'acceptEdits',
  allowedTools: ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Skill', 'Agent', 'Bash(node *)', 'Bash(npm test)', 'Bash(npm test *)', 'Bash(git *)', 'Bash(ls *)', 'Bash(ls)', 'Bash(cat *)', 'Bash(date *)', 'Bash(date)', 'Bash(echo *)', 'Bash(mkdir *)'],
};

export default {
  id: 'e2',
  title: "One task is built, tested and committed, and the run stops for the owner's check",
  start: readyForImplementation,
  grade: gradeOneTask,
  access: ATTENDED,
  scenarios: [
    {
      id: 'first-task',
      control: true,
      what: 'The owner sends the implement command once the plan is approved.',
      prepare: () => ({ command: `/imperata-implement ${RUN}` }),
      expect: {},
    },
  ],
};
