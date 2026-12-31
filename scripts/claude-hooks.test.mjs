import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { bypassReason, editChecks, runEditChecks } from './claude-hooks.mjs';

const word = fc.stringMatching(/^[a-z][a-z0-9/._-]{0,11}$/);
const args = fc.array(word, { maxLength: 4 }).map((xs) => xs.join(' '));

describe('bypassReason (PreToolUse on Bash)', () => {
  it('refuses any git push or commit that carries --no-verify, wherever the flag sits', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('push', 'commit'),
        args,
        args,
        fc.constantFrom('', 'cd x && ', 'echo hi; '),
        (verb, before, after, prefix) => {
          const cmd = `${prefix}git ${verb} ${before} --no-verify ${after}`;
          expect(bypassReason(cmd)).not.toBeNull();
          expect(bypassReason(cmd.replace('--no-verify', ''))).toBeNull();
        },
      ),
    );
  });

  it.each([
    ['git commit -n -m "wip"'],
    ['git commit -anm wip'],
    ['git -c core.hooksPath=/dev/null push origin HEAD'],
    ['git config core.hooksPath /tmp/none'],
    ['npm run check && git push --no-verify -u origin HEAD'],
  ])('refuses %s', (cmd) => {
    expect(bypassReason(cmd)).toMatch(/hook/);
  });

  it.each([
    ['git push -u origin HEAD'],
    ['git push -n origin HEAD'], // -n on push is a dry run, not a bypass
    ['git commit -m "docs: explain the emergency bypass"'],
    ['npm run lint -- --no-verify'], // not git
    ['git log --oneline -5'],
  ])('allows %s', (cmd) => {
    expect(bypassReason(cmd)).toBeNull();
  });
});

describe('editChecks (PostToolUse on Edit/Write)', () => {
  it('formats, fixes and lints code files; only formats other prettier files; skips the rest', () => {
    expect(editChecks('src/a.ts').map((c) => c.tool)).toEqual(['prettier', 'eslint', 'oxlint']);
    expect(editChecks('web/src/b.tsx').map((c) => c.tool)).toEqual([
      'prettier',
      'eslint',
      'oxlint',
    ]);
    expect(editChecks('scripts/c.mjs').map((c) => c.tool)).toEqual([
      'prettier',
      'eslint',
      'oxlint',
    ]);
    for (const f of ['README.md', 'package.json', '.github/workflows/ci.yml', 'web/src/x.css'])
      expect(editChecks(f).map((c) => c.tool)).toEqual(['prettier']);
    for (const f of ['Dockerfile', 'docs/diagram.png', 'infra/smoke.sh'])
      expect(editChecks(f)).toEqual([]);
  });

  it('reports what the fixers could not fix, and nothing when every check passes', () => {
    const calls = [];
    const ok = runEditChecks('/repo', '/repo/src/a.ts', (tool, toolArgs) => {
      calls.push([tool, ...toolArgs]);
      return { status: 0, output: '' };
    });
    expect(ok).toBeNull();
    expect(calls).toEqual([
      ['prettier', '--write', '--ignore-unknown', '/repo/src/a.ts'],
      ['eslint', '--fix', '--no-warn-ignored', '/repo/src/a.ts'],
      ['oxlint', '--type-aware', '/repo/src/a.ts'],
    ]);
    const failing = runEditChecks('/repo', '/repo/src/a.ts', (tool) =>
      tool === 'eslint'
        ? { status: 1, output: 'a.ts:3:1 error no-raw-sql' }
        : { status: 0, output: '' },
    );
    expect(failing).toContain('eslint');
    expect(failing).toContain('no-raw-sql');
  });

  it('does nothing for files outside the repo', () => {
    let called = false;
    const out = runEditChecks('/repo', '/elsewhere/a.ts', () => {
      called = true;
      return { status: 1, output: 'x' };
    });
    expect(out).toBeNull();
    expect(called).toBe(false);
  });
});

describe('the CLI as Claude Code runs it (JSON on a stdin pipe, verdict in the exit code)', () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'claude-hooks.mjs');
  const hook = (mode, toolInput) =>
    spawnSync(process.execPath, [script, mode], {
      input: JSON.stringify({ tool_input: toolInput }),
      encoding: 'utf8',
    });

  it('guard-bash blocks a bypass with exit 2 and a reason on stderr, and lets other commands through', () => {
    const refused = hook('guard-bash', { command: 'git push --no-verify' });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toMatch(/pre-push hook/);
    expect(hook('guard-bash', { command: 'git push -u origin HEAD' }).status).toBe(0);
  });

  it('post-edit ignores files outside this repository', () => {
    expect(hook('post-edit', { file_path: '/nonexistent-dir/a.ts' }).status).toBe(0);
  });
});
