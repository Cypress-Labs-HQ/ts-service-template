#!/usr/bin/env node
/**
 * Claude Code hooks for this repo, wired in .claude/settings.json. They apply to agent sessions
 * only; a person at a terminal keeps the documented emergency bypass (`git push --no-verify`).
 *
 * - `guard-bash` (PreToolUse, Bash): refuses commands that skip the git hooks, so the pre-push
 *   gate (`npm run check:fast`) always runs before a branch reaches a PR.
 * - `post-edit` (PostToolUse, Edit/Write/MultiEdit): formats the edited file and runs the linters
 *   on it alone, fixing what they can. What is left is reported back to the agent at once, while
 *   the change is fresh; the project-wide checks (typecheck, knip, tests) stay in pre-push.
 *
 * Exit code 2 with a message on stderr is how a hook speaks to the agent: PreToolUse blocks the
 * call, PostToolUse reports after it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SEGMENT = /\s*(?:;|&&|\|\||\||\n)\s*/;

/** Why a shell command skips the git hooks, or null when it does not. */
export function bypassReason(command) {
  for (const seg of command.split(SEGMENT)) {
    if (!/(^|\s)git(\s|$)/.test(seg)) continue;
    if (/core\.hookspath/i.test(seg))
      return 'it changes core.hooksPath, which turns the git hooks off';
    if (/\b(?:push|commit)\b/.test(seg) && /(^|\s)--no-verify(\s|=|$)/.test(seg))
      return '--no-verify skips the git hooks';
    if (/\bcommit\b/.test(seg) && /(^|\s)-[a-zA-Z]*n[a-zA-Z]*(\s|$)/.test(seg))
      return '`git commit -n` skips the git hooks';
  }
  return null;
}

const CODE = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx']);
const FORMAT_ONLY = new Set(['.json', '.md', '.yml', '.yaml', '.css', '.html']);

/** The checks for one edited file, in order: format first, then fix, then report. */
export function editChecks(file) {
  const ext = path.extname(file);
  const prettier = { tool: 'prettier', args: ['--write', '--ignore-unknown'] };
  if (CODE.has(ext))
    return [
      prettier,
      { tool: 'eslint', args: ['--fix', '--no-warn-ignored'] },
      { tool: 'oxlint', args: ['--type-aware'] },
    ];
  if (FORMAT_ONLY.has(ext)) return [prettier];
  return [];
}

/** Runs the checks for `file` (absolute) from the repo root; the failures as text, or null. */
export function runEditChecks(root, file, run) {
  const rel = path.relative(root, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const failures = [];
  for (const { tool, args } of editChecks(file)) {
    const { status, output } = run(tool, [...args, file]);
    if (status !== 0) failures.push(`${tool} (${rel}):\n${output.trim()}`);
  }
  return failures.length === 0 ? null : failures.join('\n\n');
}

const gitRevParse = (cwd, ...a) =>
  spawnSync('git', ['-C', cwd, 'rev-parse', ...a], { encoding: 'utf8' });

/**
 * The worktree that holds `file`, when it is a checkout of this repository with dependencies
 * installed (agents edit in sibling worktrees, not only where the session started); else null.
 */
function worktreeOf(file) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const top = gitRevParse(
    path.dirname(file),
    '--show-toplevel',
    '--path-format=absolute',
    '--git-common-dir',
  );
  const mine = gitRevParse(here, '--path-format=absolute', '--git-common-dir');
  if (top.status !== 0 || mine.status !== 0) return null;
  const [root, common] = top.stdout.trim().split('\n');
  if (common !== mine.stdout.trim() || root === undefined) return null;
  return existsSync(path.join(root, 'node_modules', '.bin', 'prettier')) ? root : null;
}

function spawnTool(root) {
  return (tool, args) => {
    const r = spawnSync(path.join(root, 'node_modules', '.bin', tool), args, {
      cwd: root,
      encoding: 'utf8',
    });
    return {
      status: r.status ?? 1,
      output: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? String(r.error) : ''}`,
    };
  };
}

/** Reads stdin as a stream: `readFileSync(0)` fails with EAGAIN on a non-blocking pipe. */
async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function main(mode) {
  const input = JSON.parse((await readStdin()) || '{}');
  if (mode === 'guard-bash') {
    const reason = bypassReason(String(input.tool_input?.command ?? ''));
    if (reason === null) return 0;
    process.stderr.write(
      `Refused: ${reason}. The pre-push hook (npm run check:fast) is the gate before a PR; push without bypassing it, and fix what it reports.\n`,
    );
    return 2;
  }
  if (mode === 'post-edit') {
    const file = input.tool_input?.file_path;
    if (typeof file !== 'string') return 0;
    const abs = path.resolve(file);
    const root = existsSync(abs) ? worktreeOf(abs) : null;
    if (root === null) return 0;
    const failures = runEditChecks(root, abs, spawnTool(root));
    if (failures === null) return 0;
    process.stderr.write(
      `Formatted and auto-fixed ${path.relative(root, file)}; these problems remain, fix them now:\n\n${failures}\n`,
    );
    return 2;
  }
  process.stderr.write(`claude-hooks: unknown mode ${mode}\n`);
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  process.exitCode = await main(process.argv[2]);
