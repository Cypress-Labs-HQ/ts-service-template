#!/usr/bin/env node
// PreToolUse hook: keep bulky generated, vendored and lock files from flooding the context,
// without blocking targeted lookups in them.
//
// - Read of a bulky file needs a small range (limit <= READ_LINE_LIMIT lines).
// - Bash that would print a whole bulky file (cat/less/... or git diff/show with no pipe,
//   redirect or --stat) is refused. Piping through head/grep/jq/wc, listing a directory or
//   reading a package.json stays allowed: Bash output is already size-capped by Claude Code.
// Exit 2 with the reason on stderr refuses the call and tells the agent why.
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const READ_LINE_LIMIT = 200;

const BULKY_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.next', '__pycache__']);
const BULKY_FILE =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|[^/]+\.lock|[^/]+\.pyc|[^/]+\.min\.(js|css)|[^/]+\.generated\.[^/]+)$/;
/** Small, human-written files that are fine to read even inside a bulky directory. */
const SMALL_FILE = /(^|\/)(package\.json|[^/]+\.md|LICEN[CS]E[^/]*|[^/]+\.txt)$/i;

const DIR_HOLDS = {
  node_modules: 'installed dependencies',
  dist: 'build output',
  build: 'build output',
  coverage: 'coverage reports',
  '.next': 'Next.js build output',
  __pycache__: 'compiled Python bytecode',
};

/** Why a path's whole content would waste the context, or null when it would not: lockfiles,
 * minified or generated files, and anything under node_modules/dist/build/coverage/.next/
 * __pycache__ except small manifests and docs. */
export function bulkyReason(p) {
  if (typeof p !== 'string' || p === '') return null;
  const norm = p.replaceAll('\\', '/');
  const base = norm.split('/').at(-1) ?? '';
  if (BULKY_FILE.test(norm)) {
    if (base.endsWith('.pyc')) return 'it is compiled Python bytecode';
    if (/\.min\.(js|css)$/.test(base)) return 'it is a minified file';
    if (/\.generated\./.test(base)) return 'it is a generated file';
    return 'it is a dependency lockfile';
  }
  if (SMALL_FILE.test(norm)) return null;
  const dir = norm
    .split('/')
    .slice(0, -1)
    .find((seg) => BULKY_DIRS.has(seg));
  return dir === undefined ? null : `it is inside ${dir}/, which holds ${DIR_HOLDS[dir]}`;
}

export const isBulky = (p) => bulkyReason(p) !== null;

/** Split on an operator outside quotes. `ops` are matched longest first. */
function splitOutsideQuotes(s, ops) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }
    const op = ops.find((o) => s.startsWith(o, i));
    if (op) {
      out.push(cur);
      cur = '';
      i += op.length - 1;
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

const words = (s) =>
  (s.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ''));

const DUMPERS = new Set(['cat', 'bat', 'less', 'more', 'nl', 'tac']);
const GIT_SUMMARY = /^--(stat|shortstat|numstat|name-only|name-status|quiet|exit-code)\b/;

/** The bulky file a shell pipeline would print whole, or null. */
function dumpedFile(pipeline) {
  // Statement-level pipes: a second stage (head, grep, jq, wc, ...) limits what reaches the context.
  const stages = splitOutsideQuotes(pipeline, ['||', '|']).length === 1 ? [pipeline] : null;
  if (stages === null || /(^|[^0-9&])>{1,2}/.test(pipeline.replace(/2>&1|&>\/dev\/null/g, '')))
    return null;
  const w = words(pipeline);
  const at = w.findIndex((x) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(x)); // skip VAR=value prefixes
  const cmd = w[at];
  const args = w.slice(at + 1);
  if (DUMPERS.has(cmd)) return args.find((a) => !a.startsWith('-') && isBulky(a)) ?? null;
  if (cmd === 'git') {
    const sub = args.findIndex((a) => !a.startsWith('-') && a !== '-C');
    const rest = args.slice(sub + 1);
    if (!['diff', 'show', 'log'].includes(args[sub]) || rest.some((a) => GIT_SUMMARY.test(a)))
      return null;
    if (args[sub] === 'log' && !rest.some((a) => a === '-p' || a === '--patch')) return null;
    return (
      rest
        .map((a) => (a.includes(':') ? a.slice(a.indexOf(':') + 1) : a))
        .find((a) => !a.startsWith('-') && isBulky(a)) ?? null
    );
  }
  return null;
}

/** The refusal message for a tool call, or null to allow it. */
export function decide(input) {
  const tool = input?.tool_name;
  const ti = input?.tool_input ?? {};
  const why = tool === 'Read' ? bulkyReason(ti.file_path) : null;
  if (why !== null) {
    if (typeof ti.limit === 'number' && ti.limit <= READ_LINE_LIMIT) return null;
    const what =
      typeof ti.limit === 'number'
        ? `with limit ${ti.limit}, over the ${READ_LINE_LIMIT}-line cap`
        : 'with no line limit';
    const much = typeof ti.limit === 'number' ? 'That much of it' : 'All of it';
    return `Refused: Read of ${ti.file_path} ${what}. ${much} would flood the context, because ${why}. Read a slice instead: set limit (at most ${READ_LINE_LIMIT} lines), with offset to start further in; or use grep / head / jq for what you need.`;
  }
  if (tool === 'Bash' && typeof ti.command === 'string') {
    for (const statement of splitOutsideQuotes(ti.command, ['&&', ';', '\n'])) {
      const file = dumpedFile(statement);
      if (file !== null) {
        const shown = statement.length > 80 ? `${statement.slice(0, 77)}...` : statement;
        return `Refused: \`${shown}\` prints all of ${file} into the context: no pipe, redirect or --stat limits the output, and ${bulkyReason(file)}. Pipe it through head / tail / grep / jq / wc, use git diff --stat, or redirect it to a file.`;
      }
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
