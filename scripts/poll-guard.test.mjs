// Tests for poll-guard.mjs: `npx vitest run scripts/poll-guard.test.mjs`
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { decide, sleepSeconds } from './poll-guard.mjs';

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'poll-guard.mjs');
const OUT = '/private/tmp/claude-1000/-Users-x-proj/aaaa1111/tasks/bqvtqln8r.output';

const bash = (command, run_in_background = false) => ({
  tool_name: 'Bash',
  tool_input: { command, run_in_background },
});
const RULE = {
  tasks: /notifies you automatically when a background command or subagent finishes/,
  fixed: /waits the full time even when the thing finishes sooner/,
  ci: /gh run watch <id> --exit-status/,
};
const refusedBy = (rule, cmds, bg = false) => {
  for (const c of cmds) {
    const msg = decide(bash(c, bg));
    assert.notEqual(msg, null, `expected refusal: ${c}`);
    assert.match(msg, /^Refused: /, c);
    assert.match(msg, RULE[rule], `${c}\n→ ${msg}`);
  }
};
const allowed = (cmds, bg = false) => {
  for (const c of cmds) assert.equal(decide(bash(c, bg)), null, c);
};

test('sleepSeconds understands s/m/h/d suffixes and fractions', () => {
  assert.equal(sleepSeconds('240'), 240);
  assert.equal(sleepSeconds('45s'), 45);
  assert.equal(sleepSeconds('2m'), 120);
  assert.equal(sleepSeconds('0.5m'), 30);
  assert.equal(sleepSeconds('1h'), 3600);
  assert.equal(sleepSeconds('1d'), 86400);
  assert.equal(sleepSeconds('$DELAY'), null);
});

test('rule 1: sleeping, then reading a background task output file, is refused', () => {
  refusedBy('tasks', [
    `sleep 30; cat ${OUT}`,
    `sleep 5 && tail -20 ${OUT}`,
    `sleep 120; ls -la ${OUT}; cut -c1-200 ${OUT}`,
    `cd /r && sleep 45 && grep -c ok "${OUT}"`,
    `sleep 2m\nhead -50 ${OUT}`,
    `while ! grep -q DONE ${OUT}; do sleep 10; done`,
    `for i in 1 2 3; do sleep 20; tail -3 ${OUT}; done`,
  ]);
});

test('rule 1 still applies with run_in_background', () => {
  refusedBy(
    'tasks',
    [`sleep 60; cat ${OUT}`, `until grep -q done ${OUT}; do sleep 10; done`],
    true,
  );
});

test('rule 1: reading the output file without a long sleep is fine, as is the recommended short until-grep loop', () => {
  allowed([
    `cat ${OUT}`,
    `tail -40 ${OUT}`,
    `sleep 2; cat ${OUT}`,
    `until grep -q ready ${OUT}; do sleep 1; done`,
  ]);
  allowed([`until grep -q ready ${OUT}; do sleep 1; done`], true);
});

test('rule 2: a fixed sleep of 30 s or more is refused', () => {
  refusedBy('fixed', [
    'sleep 240; echo done',
    'sleep 45 && curl -s https://example.com/status',
    'sleep 2m',
    'sleep 0.5m; ls',
    'sleep 1h',
    'sleep 30',
  ]);
});

test('rule 2: compound commands with the sleep in a later statement', () => {
  refusedBy('fixed', [
    'cd /r && npm test; sleep 60',
    'git push origin main && sleep 90 && curl -sf https://example.com',
    'echo a\nsleep 90\necho b',
    'make deploy || sleep 35',
    'docker compose up -d; sleep 40; docker compose ps',
  ]);
});

test('rule 2: a condition loop that sleeps 30 s or more per pass is refused', () => {
  const msg = decide(bash('until curl -sf localhost:3000/health; do sleep 60; done')) ?? '';
  assert.match(msg, RULE.fixed);
  assert.match(msg, /60 s per pass/);
  refusedBy('fixed', [
    'while ! nc -z localhost 5432; do sleep 30; done',
    'for i in $(seq 1 10); do if lsof -i :3000; then break; fi; sleep 45; done',
  ]);
});

test('rule 2: a counted loop with no test is a fixed wait of count × sleep', () => {
  refusedBy('fixed', [
    'for i in $(seq 1 10); do sleep 10; done',
    'for i in 1 2 3 4 5 6; do sleep 5; echo tick; done',
    'for i in {1..20}; do sleep 2; done',
  ]);
  allowed(['for i in 1 2 3; do sleep 2; echo tick; done']);
});

test('condition loops that sleep under 30 s per pass are allowed, however long they run', () => {
  allowed([
    'until curl -sf localhost:3000/health; do sleep 5; done',
    'while ! nc -z localhost 5432; do sleep 2; done',
    'for i in $(seq 1 120); do if lsof -i :3000 >/dev/null; then break; fi; sleep 5; done',
    'until ./status.sh api | grep -q running; do sleep 3; done',
    'while [ ! -f /tmp/ready ]; do sleep 1; done',
    'until [ "$(docker inspect -f {{.State.Health.Status}} db)" = healthy ]; do sleep 10; done',
    'until pgrep -f vite; do sleep 29; done',
    'cd /r && npm run dev & until curl -sf localhost:5173; do sleep 2; done; echo up',
  ]);
});

test('short sleeps that are not next to a CI or tasks-output check are allowed', () => {
  allowed([
    'sleep 2; curl localhost:3000/health',
    'sleep 5 && curl -s localhost:4700/api/health',
    'sleep 29; ls',
    'sleep 1',
  ]);
});

test('rule 3: polling CI with sleep is refused', () => {
  refusedBy('ci', [
    'git push; sleep 60; gh run view 123',
    'sleep 30 && gh run view 123 --json status,conclusion',
    'sleep 10; gh pr checks 42',
    'gh run list --branch b --limit 3; sleep 20; gh run list --branch b --limit 3',
    'while true; do gh run view 1 --json status | grep -q completed && break; sleep 15; done',
    'sleep 20; gh api repos/o/r/actions/runs/1',
    'sleep 8; gh api repos/o/r/commits/abc/check-runs',
    'sleep 5; gh run view 99 --log-failed | tail',
    'until gh run list --branch b --limit 1 --json status -q ".[0].status" | grep -q completed; do sleep 5; done',
  ]);
});

test('rule 3: watching CI, and finding a just-pushed run id in a short retry loop, are allowed', () => {
  allowed([
    'gh run watch 123 --exit-status',
    'gh pr checks 42 --watch',
    'sleep 3; gh run list --branch b --limit 1',
    'gh run view 123 --json status',
    'for i in $(seq 1 12); do id=$(gh run list --branch b --limit 1 --json databaseId -q \'.[0].databaseId\'); [ -n "$id" ] && break; sleep 5; done',
    'sleep 10 && gh run watch 123 --exit-status',
  ]);
  allowed(['gh run watch 123 --exit-status', 'sleep 60; gh run view 1'], true);
  // Tuned on replay: a command that already watches CI and then reads the result once.
  allowed([
    'sleep 15; gh run watch 53 --exit-status > /dev/null 2>&1; echo "exit $?"; gh run view 53 --json conclusion',
  ]);
  refusedBy('fixed', ['sleep 45; gh run watch 53 --exit-status; gh run view 53']);
});

test('tuned on replay: a sleep in an unrelated condition loop is not CI or tasks-output polling', () => {
  allowed([
    'until ! ./status.sh --instance api | grep -q BUSY; do sleep 5; done; echo idle; gh run view 51 --json status',
    `until curl -sf localhost:3000/health; do sleep 5; done; tail -20 ${OUT}`,
  ]);
  refusedBy('ci', [
    'until ! ./status.sh api | grep -q BUSY; do sleep 5; done; sleep 20; gh run view 51',
  ]);
});

test('tuned on replay: a tasks dir held in a variable, and CI via gh pr view statusCheckRollup', () => {
  refusedBy('tasks', [
    'sleep 25; T=/private/tmp/claude-1000/-Users-x-proj/bbbb2222/tasks; grep -iE "listening" $T/b1.output',
  ]);
  refusedBy('ci', [
    'sleep 20; gh pr view 105 --repo o/r --json headRefOid,statusCheckRollup',
    'git push && sleep 8 && gh pr view 7 --json statusCheckRollup --jq .',
  ]);
  allowed([
    'gh pr view 5 --json statusCheckRollup',
    'sleep 10; gh pr view 5 --json title,body',
    'sleep 10; ls src/tasks; cat src/tasks/build.output.ts',
  ]);
});

test('any run_in_background call is allowed except rule 1', () => {
  allowed(
    [
      'sleep 240; echo done',
      'until curl -sf localhost:3000; do sleep 60; done',
      'sleep 30; gh pr checks 4',
    ],
    true,
  );
});

test('heredoc bodies, quoted strings and comments that mention sleep do not trigger', () => {
  allowed([
    "cat > notes.md <<'EOF'\nthen sleep 300 seconds\nsleep 300\nEOF",
    'cat <<EOF > x.sh\n#!/bin/sh\nsleep 100\ngh run view 1\nEOF\nchmod +x x.sh',
    "python3 - <<'PY'\nimport time\ntime.sleep(60)\nPY",
    'echo "sleep 100"',
    "echo 'sleep 100; gh run view 1'",
    'git commit -m "poll: sleep 60 before gh run view"',
    'grep -rn "sleep 30" src/',
    '# sleep 60 here would be bad\nls',
    'npm run sleep-test',
    'sleep $DELAY',
    'timeout 60 npm test',
  ]);
  // A real sleep after the heredoc still counts.
  refusedBy('fixed', ["cat > notes.md <<'EOF'\nhello\nEOF\nsleep 90"]);
});

test('messages say what was detected (trimmed quote), why it wastes time, and the alternative', () => {
  const fixed = decide(bash('sleep 240; echo done')) ?? '';
  assert.match(fixed, /^Refused: `sleep 240` /);
  assert.match(fixed, /until curl -sf URL; do sleep 2; done/);
  assert.match(fixed, /run_in_background: true/);

  const tasks = decide(bash(`sleep 30; cat ${OUT}`)) ?? '';
  assert.match(tasks, /^Refused: `sleep 30; cat /);
  assert.match(tasks, /Monitor tool/);
  assert.match(tasks, /until grep -q <done-marker> <file>; do sleep 1; done/);

  const ci = decide(bash('git push; sleep 60; gh run view 123')) ?? '';
  assert.match(ci, /^Refused: `sleep 60; gh run view 123`/);
  assert.match(ci, /gh pr checks <n> --watch/);
  assert.match(ci, /gh run list --branch <b> --limit 1/);

  const long = decide(bash(`sleep 30; ${'echo aaaaaaaaaa; '.repeat(20)}cat ${OUT}`)) ?? '';
  const quoted = long.match(/^Refused: `([^`]*)`/)?.[1] ?? '';
  assert.ok(quoted.length <= 80, `quote is ${quoted.length} chars`);
  assert.match(quoted, /\.\.\.$/);
});

test('other tools and malformed input pass through', () => {
  assert.equal(decide({ tool_name: 'Read', tool_input: { file_path: OUT } }), null);
  assert.equal(decide({ tool_name: 'Bash', tool_input: {} }), null);
  assert.equal(decide({ tool_name: 'Bash' }), null);
  assert.equal(decide(null), null);
});

test('CLI: exit 2 with the reason on stderr when refused, exit 0 otherwise', () => {
  const run = (input) =>
    spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: 'utf8' });
  const refused = run(bash('sleep 240; echo done'));
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /^Refused: `sleep 240`/);
  assert.equal(run(bash('sleep 2; echo done')).status, 0);
  assert.equal(
    spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8' }).status,
    0,
  );
});
