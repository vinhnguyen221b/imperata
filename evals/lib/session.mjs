// SPDX-License-Identifier: MIT
// One Orchestrator session in the repository of an eval, started the way the kit starts one.
//
//   fromBoard    the owner's reply is sent to scripts/board-server.mjs --auto-run claude, as the Send button of the
//                run board sends it. The server saves the reply and starts the session with its own prompt, its
//                own tool list (.orchestra/auto-run.json) and its own budget flag: nothing of that is repeated here.
//   fromCommand  a command the owner types, such as /imperata-plan <runId>, given to `claude -p` with the same
//                agent and tool list, since nobody is there to approve another call.
//
// Both find `claude` on a PATH whose first folder holds a small script that passes every argument on, either to
// Claude Code or to a stand-in (evals/standin-agent.mjs), which costs nothing.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, chmodSync, openSync, closeSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Claude Code reads only the settings of the repository, starts no MCP server of the person who runs the eval and
// keeps no session of it: a result then depends on the kit and the model, not on that person's own setup.
export const ISOLATION = ['--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence'];

export function findClaude() {
  const r = spawnSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

// A folder to put first on the PATH: its `claude` runs `command` with the arguments it was given after it.
export function agentBin(command) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'imperata-eval-bin-')));
  writeFileSync(join(dir, 'claude'), `#!/bin/sh\nexec ${command.map(quote).join(' ')} "$@"\n`);
  chmodSync(join(dir, 'claude'), 0o755);
  return dir;
}

// What a session sees: the caller's environment, with `claude` from `bin`, and nothing that says it was started by
// a test runner, by the board server or inside another session's repository.
export function sessionEnv(bin, extra = {}) {
  const env = { ...process.env, ...extra, PATH: `${bin}${delimiter}${process.env.PATH}` };
  for (const k of ['NODE_TEST_CONTEXT', 'IMPERATA_AUTO_RUN', 'CLAUDE_PROJECT_DIR']) delete env[k];
  return env;
}

const freePort = () => new Promise((resolve, reject) => {
  const s = createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// The server is started in a process group of its own, so that stopping it also stops the session it started.
function stopGroup(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', resolve);
    try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* gone */ } }
    setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } resolve(); }, 5000).unref();
  });
}

// The tokens a session used, summed over the models it used (the Orchestrator's and its specialists'), as Claude
// Code reports them in its result event. Null when the event holds no such figures.
function tokensOf(e) {
  const per = e.modelUsage && typeof e.modelUsage === 'object' ? Object.values(e.modelUsage) : [];
  const sum = (key) => per.reduce((s, m) => s + (Number(m?.[key]) || 0), 0);
  if (per.length) return { input: sum('inputTokens'), output: sum('outputTokens'), cacheRead: sum('cacheReadInputTokens'), cacheWrite: sum('cacheCreationInputTokens') };
  const u = e.usage;
  if (!u || typeof u !== 'object') return null;
  return { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
}

// What a session's output holds: the result event Claude Code ends with, and every tool call of the Orchestrator
// and of the specialists it delegated to. A call a specialist made carries the id of the delegation it ran in
// (`parent`); the Orchestrator's own calls carry none. `delegations` are the Orchestrator's calls of the Agent tool.
export function readLog(path) {
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch { return { result: null, toolCalls: [], delegations: [], events: 0 }; }
  let result = null;
  let events = 0;
  const toolCalls = [];
  const delegations = [];
  for (const line of text.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    events += 1;
    if (e.type === 'result') result = { subtype: e.subtype ?? null, report: String(e.result ?? ''), costUsd: e.total_cost_usd ?? null, turns: e.num_turns ?? null, isError: e.is_error ?? null, durationMs: e.duration_ms ?? null, tokens: tokensOf(e) };
    const content = e.type === 'assistant' && Array.isArray(e.message?.content) ? e.message.content : [];
    const parent = e.parent_tool_use_id ?? null;
    for (const c of content) {
      if (c?.type !== 'tool_use') continue;
      const call = { name: String(c.name ?? ''), input: c.input && typeof c.input === 'object' ? c.input : {}, parent };
      toolCalls.push(call);
      if (!parent && (call.name === 'Agent' || call.name === 'Task')) delegations.push({ agent: String(call.input.subagent_type ?? ''), model: call.input.model ?? null, description: String(call.input.description ?? ''), prompt: String(call.input.prompt ?? '') });
    }
  }
  return { result, toolCalls, delegations, events };
}

// The figures an eval reports for a session, whether or not it passed: what it cost and how much work it took.
export function metricsOf(session) {
  const calls = session.toolCalls ?? [];
  return {
    costUsd: session.result?.costUsd ?? null,
    durationMs: session.result?.durationMs ?? null,
    turns: session.result?.turns ?? null,
    tokens: session.result?.tokens ?? null,
    toolCalls: { orchestrator: calls.filter((c) => !c.parent).length, specialists: calls.filter((c) => c.parent).length },
    delegations: (session.delegations ?? []).map((d) => `${d.agent}${d.model ? `@${d.model}` : ''}`),
  };
}

// Sends `text` as the owner's reply for `run` and waits for the session the server starts to end.
// `afterSend(path)` is called once the reply is saved, before the session can have done anything with it.
export async function fromBoard(root, { run, text, budget, env, timeoutMs, afterSend }) {
  const port = await freePort();
  const child = spawn(process.execPath, [join(root, 'scripts/board-server.mjs'), '--port', String(port), '--auto-run', 'claude', '--budget', String(budget)], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const base = `http://127.0.0.1:${port}`;
  const session = { via: 'board', decision: null, log: null, exitCode: null, error: null, timedOut: false };
  try {
    for (const end = Date.now() + 20_000; !out.includes(`${base}/sdlc/board.html`); await sleep(50)) {
      if (child.exitCode !== null) throw new Error(`the board server stopped:\n${out}`);
      if (Date.now() > end) throw new Error(`the board server did not start:\n${out}`);
    }
    const page = await (await fetch(`${base}/sdlc/board.html`)).text();
    const token = page.match(/"token":"([0-9a-f]+)"/)?.[1];
    if (!token) throw new Error('the page of the board carries no token');
    const sent = await fetch(`${base}/decisions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, run, text }) });
    const body = await sent.text();
    if (sent.status !== 200) throw new Error(`the board server refused the reply (${sent.status}): ${body}`);
    session.decision = JSON.parse(body).path;
    afterSend?.(session.decision);

    const status = async () => (await (await fetch(`${base}/version`, { cache: 'no-store' })).json()).auto;
    for (const end = Date.now() + timeoutMs; ; await sleep(250)) {
      const a = await status();
      if (a?.last && !a.running && !a.queued) { Object.assign(session, { log: a.last.log, exitCode: a.last.exitCode ?? null, error: a.last.error ?? null }); break; }
      if (a?.running) session.log = a.running.log;
      if (Date.now() > end) { session.timedOut = true; break; }
    }
  } finally {
    await stopGroup(child);
  }
  return { ...session, ...readLog(session.log ? join(root, session.log) : '') };
}

// Gives `prompt` to a session of the agent and with the tools that .orchestra/auto-run.json names. A case that
// stands for a step the owner attends, where the owner would approve edits of the code and commits as they come,
// gives the tools and the permission mode of that step instead (`access`).
export async function fromCommand(root, { prompt, budget, env, timeoutMs, access }) {
  const cfg = JSON.parse(readFileSync(join(root, '.orchestra/auto-run.json'), 'utf8')).claude;
  const model = cfg.model ? ['--model', cfg.model] : [];
  const args = ['-p', '--agent', cfg.agent || 'sdlc-orchestrator', '--permission-mode', access?.permissionMode ?? 'default', '--max-budget-usd', String(budget), '--output-format', 'stream-json', '--verbose', ...model, '--allowedTools', ...(access?.allowedTools ?? cfg.allowedTools)];
  mkdirSync(join(root, 'sdlc/.auto-run'), { recursive: true });
  const log = `sdlc/.auto-run/command-${new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-')}.log`;
  const fd = openSync(join(root, log), 'a');
  const session = { via: 'command', decision: null, log, exitCode: null, error: null, timedOut: false };
  const child = spawn('claude', args, { cwd: root, env, detached: true, stdio: ['pipe', fd, fd] });
  await new Promise((resolve) => {
    const timer = setTimeout(() => { session.timedOut = true; stopGroup(child).then(resolve); }, timeoutMs);
    child.on('error', (e) => { session.error = e.code === 'ENOENT' ? 'claude is not installed or not on PATH' : e.message; clearTimeout(timer); resolve(); });
    child.on('exit', (code) => { session.exitCode = code; clearTimeout(timer); resolve(); });
    child.stdin.on('error', () => { /* reported through exit */ });
    child.stdin.end(prompt);
  });
  closeSync(fd);
  return { ...session, ...readLog(join(root, log)) };
}
