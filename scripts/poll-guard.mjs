#!/usr/bin/env node
// PreToolUse hook: stop agents from burning wall-clock time on sleep-polling.
//
// Refused (rule 1 is checked first, then 3, then 2, so the most specific advice wins):
// 1. A sleep of 5 s or more in a command that reads a background task's output file
//    (/tasks/<id>.output), in the foreground or background: Claude Code sends a notification
//    when the task ends. A loop on that file is fine only if every sleep in it is under 5 s
//    (the recommended `until grep -q <marker> <file>; do sleep 1; done`).
// 2. A fixed wait of 30 s or more: a lone `sleep 30+`, a loop sleeping 30 s+ per pass, or a
//    counted loop with no test whose passes add up to 30 s+.
// 3. Polling CI with a sleep of 5 s or more (gh run view/list, gh pr checks, gh pr view
//    statusCheckRollup, gh api .../runs or .../checks). A loop that only looks up a
//    just-pushed run id with `gh run list` and sleeps at most 5 s per pass is allowed, as is
//    any command that runs gh run watch or gh pr checks --watch.
// A sleep inside a condition loop that never touches the file or CI does not count for 1 or 3.
// Rules 2 and 3 skip run_in_background calls. Heredoc bodies, quoted strings and comments
// are ignored. Exit 2 with the reason on stderr refuses the call and tells the agent why.
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const FIXED_LIMIT_S = 30;
export const POLL_MIN_S = 5;

// A task output file, or Claude Code's tasks directory itself (e.g. held in a variable).
const TASKS_OUTPUT = /\/tasks\/[^/\s"']+\.output(?![\w.])|\/claude-\d+\/\S*?\/tasks(?=$|[\s;"'])/g;
const CI_CHECK =
  /\bgh\s+(?:run\s+(?:view|list)\b|pr\s+checks\b(?![^;&|\n]*--watch)|pr\s+view\b[^;&|\n]*statusCheckRollup|api\s+\S*(?:\/runs\b|\/checks\b|check-runs|check-suites))/g;
const UNIT = { '': 1, s: 1, m: 60, h: 3600, d: 86400 };

/** Seconds for a `sleep` argument such as 240, 45s, 2m, 0.5h; null when not a literal. */
export function sleepSeconds(arg) {
  const m = /^(\d+(?:\.\d+)?|\.\d+)([smhd]?)$/.exec(arg ?? '');
  return m ? Number(m[1]) * UNIT[m[2]] : null;
}

/** Drop heredoc bodies and comments, and blank out quoted text (same length, so offsets
 * line up with the returned `plain` text, which keeps the quotes' contents). */
function prepare(cmd) {
  const lines = cmd.split('\n');
  const keep = [];
  let ends = [];
  for (const line of lines) {
    if (ends.length) {
      if (line.replace(/^\t+/, '').trim() === ends[0]) ends.shift();
      continue;
    }
    keep.push(line);
    for (const m of blank(line).masked.matchAll(/<<-?\s*/g)) {
      const d = /^(['"]?)([A-Za-z_][\w-]*)\1/.exec(line.slice(m.index + m[0].length));
      if (d) ends.push(d[2]);
    }
  }
  return blank(keep.join('\n'));
}

function blank(s) {
  let masked = '';
  let plain = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < s.length) {
        masked += '  ';
        plain += c + s[++i];
        continue;
      }
      if (c === quote) quote = null;
      masked += c === quote || quote === null ? c : c === '\n' ? '\n' : ' ';
      plain += c;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    if (c === '#' && (i === 0 || /[\s;&|(]/.test(s[i - 1]))) {
      const end = s.indexOf('\n', i);
      const stop = end === -1 ? s.length : end;
      masked += ' '.repeat(stop - i);
      plain += ' '.repeat(stop - i);
      i = stop - 1;
      continue;
    }
    masked += c;
    plain += c;
  }
  return { masked, plain };
}

// A word in command position: at the start, after an operator, or after a keyword that
// starts a command (do, then, else, ...).
const CMD_POS = String.raw`(?:^|[;&|(){}\n]|\b(?:do|then|else|elif|if|while|until|time|!)\s)\s*`;
const SLEEP = new RegExp(`${CMD_POS}(sleep)\\s+([^\\s;&|)]+)`, 'g');
const KEYWORD = new RegExp(`${CMD_POS}(for|while|until|done)(?=[\\s;)&|]|$)`, 'g');

/** Loops as spans of the masked text: {kind, start, end, condition}. */
function loops(masked) {
  const stack = [];
  const out = [];
  for (const m of masked.matchAll(KEYWORD)) {
    const at = m.index + m[0].length - m[1].length;
    if (m[1] === 'done') {
      const open = stack.pop();
      if (open) out.push({ ...open, end: at + 4 });
    } else stack.push({ kind: m[1], start: at });
  }
  return out.map((l) => {
    const text = masked.slice(l.start, l.end);
    const doAt = text.search(/[;\n]\s*do\b/);
    return { ...l, head: doAt === -1 ? text : text.slice(0, doAt), text };
  });
}

/** A loop that stops on a condition rather than after a fixed count. */
function isConditionLoop(loop) {
  if (/\b(break|exit|return)\b/.test(loop.text)) return true;
  if (loop.kind === 'for') return false;
  return !/^(while|until)\s+(true|false|:)\s*$/.test(loop.head.trim());
}

/** How many passes a `for` loop with no test makes, when it is a literal list or range. */
function passes(loop) {
  const h = loop.head.replace(/^for\s+\w+\s+in\s+/, '').trim();
  let m = /^\$\(seq\s+(?:(\d+)\s+)?(\d+)\)$/.exec(h);
  if (m) return Number(m[2]) - Number(m[1] ?? 1) + 1;
  m = /^\{(\d+)\.\.(\d+)\}$/.exec(h);
  if (m) return Number(m[2]) - Number(m[1]) + 1;
  if (h === loop.head.trim() || /[$`*?]/.test(h)) return null;
  return h.split(/\s+/).length;
}

const trim = (s) => {
  const one = s.replace(/\s*\n\s*/g, ' ⏎ ').trim();
  return one.length > 80 ? `${one.slice(0, 77)}...` : one;
};

const WAIT_TASKS =
  "Claude Code notifies you automatically when a background command or subagent finishes, so don't poll its output file. End your turn or do other independent work, and read the file after the notification. If you must wait on a condition in it, use the Monitor tool or a short `until grep -q <done-marker> <file>; do sleep 1; done` run in the background.";
const WAIT_CONDITION =
  'Wait on the condition instead, with a loop that checks it every 1–5 s, e.g. `until curl -sf URL; do sleep 2; done`, and run long waits with `run_in_background: true` so you are notified.';
const WAIT_CI =
  'Use `gh run watch <id> --exit-status` (or `gh pr checks <n> --watch`) with `run_in_background: true`; you will be notified when it ends. Give the run id; if it was just pushed, first find it with `gh run list --branch <b> --limit 1` in a short retry loop.';

/** The refusal message for a tool call, or null to allow it. */
export function decide(input) {
  if (input?.tool_name !== 'Bash') return null;
  const cmd = input.tool_input?.command;
  if (typeof cmd !== 'string' || !cmd.includes('sleep')) return null;
  const background = input.tool_input?.run_in_background === true;
  const { masked, plain } = prepare(cmd);
  const loopList = loops(masked);
  const sleeps = [...masked.matchAll(SLEEP)]
    .map((m) => {
      const start = m.index + m[0].lastIndexOf('sleep', m[0].length - m[2].length);
      const loop =
        loopList
          .filter((l) => l.start <= start && start < l.end)
          .toSorted((a, b) => b.start - a.start)[0] ?? null;
      return { s: sleepSeconds(m[2]), start, token: `sleep ${m[2]}`, loop };
    })
    .filter((x) => x.s !== null);
  if (sleeps.length === 0) return null;
  // Quote from the offending sleep (or the loop around it) onwards.
  const from = (x) => trim(plain.slice(x.loop?.start ?? x.start));
  // A sleep waits on a target unless it sits in loops that never touch the target (e.g. an
  // until-status loop followed by a one-off gh run view).
  const waitsOn = (targets) => (x) => {
    const around = loopList.filter((l) => l.start <= x.start && x.start < l.end);
    return (
      around.length === 0 ||
      around.some((l) => targets.some((t) => l.start <= t.index && t.index < l.end))
    );
  };

  // Rule 1: sleeping around a background task's output file.
  const outFiles = [...plain.matchAll(TASKS_OUTPUT)];
  if (outFiles.length) {
    const hit = sleeps.find((x) => x.s >= POLL_MIN_S && waitsOn(outFiles)(x));
    const file = outFiles.find((m) => m[0].endsWith('.output'));
    const what = file
      ? `the background task output file ${path.basename(file[0])}`
      : 'a background task output file';
    if (hit) return `Refused: \`${from(hit)}\` sleeps ${hit.s} s and reads ${what}. ${WAIT_TASKS}`;
  }
  if (background) return null;

  // Rule 3: sleep-polling CI. A command that already watches CI (and then reads the result)
  // is not polling; rule 3 still catches a long fixed sleep in it.
  const watches = /\bgh\s+(?:run\s+watch\b|pr\s+checks\b[^;&|\n]*--watch)/.test(plain);
  const ci = [...plain.matchAll(CI_CHECK)].filter((m) => {
    if (watches) return false;
    if (!/^gh\s+run\s+list/.test(m[0])) return true;
    const loop = loopList.find((l) => l.start <= m.index && m.index < l.end);
    const inLoop = (x) =>
      x.loop !== null && loop !== undefined && x.loop.start >= loop.start && x.loop.end <= loop.end;
    // Finding a just-pushed run id: a retry loop sleeping at most 5 s that ignores status.
    const lookup =
      loop &&
      isConditionLoop(loop) &&
      !/status|conclusion/.test(plain.slice(loop.start, loop.end)) &&
      sleeps.filter(inLoop).every((x) => x.s <= POLL_MIN_S);
    return !lookup;
  });
  if (ci.length) {
    const hit = sleeps.find((x) => x.s >= POLL_MIN_S && waitsOn(ci)(x));
    if (hit)
      return `Refused: \`${from(hit)}\` polls CI (${ci[0][0].replace(/\s+/g, ' ')}) with a ${hit.s} s sleep, which waits longer than needed and spends a tool call per look. ${WAIT_CI}`;
  }

  // Rule 2: fixed waits.
  for (const x of sleeps) {
    if (x.loop === null) {
      if (x.s >= FIXED_LIMIT_S)
        return `Refused: \`${trim(x.token)}\` is a fixed ${x.s} s wait. A fixed sleep waits the full time even when the thing finishes sooner. ${WAIT_CONDITION}`;
    } else if (x.s >= FIXED_LIMIT_S) {
      return `Refused: \`${from(x)}\` sleeps ${x.s} s per pass, so it notices the condition up to ${x.s} s late: a sleep that long waits the full time even when the thing finishes sooner. ${WAIT_CONDITION}`;
    } else if (!isConditionLoop(x.loop)) {
      const n = passes(x.loop);
      const total =
        n === null
          ? null
          : n * sleeps.filter((y) => y.loop === x.loop).reduce((a, y) => a + y.s, 0);
      if (total !== null && total >= FIXED_LIMIT_S)
        return `Refused: \`${from(x)}\` is a counted loop with no test, a fixed ${total} s wait. A fixed sleep waits the full time even when the thing finishes sooner. ${WAIT_CONDITION}`;
    }
  }
  return null;
}

async function readStdin() {
  let s = '';
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let input = null;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    process.exit(0); // never block on input we cannot parse
  }
  const reason = decide(input);
  if (reason !== null) {
    process.stderr.write(reason + '\n');
    process.exit(2);
  }
}
