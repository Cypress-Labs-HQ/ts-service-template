// Tests for context-guard.mjs: `npx vitest run scripts/context-guard.test.mjs`
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { READ_LINE_LIMIT, bulkyReason, decide, isBulky } from './context-guard.mjs';

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'context-guard.mjs');

const BULKY = [
  '/r/node_modules/resend/dist/index.js',
  'web/dist/client/assets/app.js',
  '/r/build/out.js',
  'coverage/lcov.info',
  '/r/.next/server/page.js',
  '/r/pkg/__pycache__/m.cpython-312.pyc',
  '/r/package-lock.json',
  'yarn.lock',
  '/r/poetry.lock',
  '/r/pnpm-lock.yaml',
  '/r/Cargo.lock',
  '/r/public/vendor.min.js',
  '/r/public/site.min.css',
  '/r/src/routeTree.generated.ts',
];
const SMALL = [
  '/r/node_modules/resend/package.json',
  '/r/src/index.ts',
  '/r/package.json',
  '/r/README.md',
  '/r/src/build-info.ts',
  '/r/docs/distribution.md',
  '/r/lockfile-notes.md',
  '/r/.env.example',
];

const read = (file_path, extra = {}) => ({
  tool_name: 'Read',
  tool_input: { file_path, ...extra },
});
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

test('isBulky: generated, vendored and lock files', () => {
  for (const p of BULKY) assert.equal(isBulky(p), true, p);
  for (const p of SMALL) assert.equal(isBulky(p), false, p);
});

test('Read: a whole bulky file is refused; a small range is allowed', () => {
  for (const p of BULKY) {
    assert.match(decide(read(p)) ?? '', /grep|head|limit/, p);
    assert.equal(decide(read(p, { offset: 1, limit: 80 })), null, p);
    assert.notEqual(decide(read(p, { limit: READ_LINE_LIMIT + 1 })), null, p);
  }
  for (const p of SMALL) assert.equal(decide(read(p)), null, p);
});

test('every limit up to the cap passes, anything above is refused', () => {
  for (const p of BULKY)
    for (let limit = 1; limit <= 5000; limit++)
      assert.equal(
        decide(read(p, { limit })) === null,
        limit <= READ_LINE_LIMIT,
        `${p} limit ${limit}`,
      );
});

test('Bash: targeted lookups in bulky places are allowed', () => {
  for (const c of [
    'ls -la web/node_modules',
    'cd /r/node_modules/resend && cat package.json | head -40 && ls dist && wc -c dist/*',
    'ls dist/client/assets | head -60',
    'git diff package-lock.json | head -60',
    'git diff --stat origin/main -- package-lock.json',
    'git show origin/main:package-lock.json > package-lock.json',
    'grep -n "version" package-lock.json | head',
    'jq .version node_modules/vite/package.json',
    'cat node_modules/resend/package.json',
    "python3 -c \"import json;print(json.load(open('coverage/coverage-summary.json'))['total'])\"",
    'npm run build 2>&1 | tail -15; ls web/dist/client',
    'cat src/index.ts',
  ])
    assert.equal(decide(bash(c)), null, c);
});

test('Bash: dumping a whole bulky file into the context is refused', () => {
  for (const c of [
    'cat package-lock.json',
    'cd /r && cat yarn.lock',
    'cat web/dist/client/assets/app.js',
    'less node_modules/resend/dist/index.js',
    'git diff package-lock.json',
    'git show HEAD:package-lock.json',
    'ls; cat public/vendor.min.js',
  ])
    assert.notEqual(decide(bash(c)), null, c);
});

test('piping a dump through a limiter always makes it allowed', () => {
  for (const p of BULKY)
    for (const lim of ['head -50', 'tail -20', 'wc -l', 'grep foo', 'jq .name', 'sed -n 1,40p'])
      assert.equal(decide(bash(`cat ${p} | ${lim}`)), null, `${p} | ${lim}`);
});

test('messages say what the file is, what was wrong with the call, and what to do instead', () => {
  assert.equal(bulkyReason('/r/package-lock.json'), 'it is a dependency lockfile');
  assert.equal(
    bulkyReason('/r/node_modules/resend/dist/index.js'),
    'it is inside node_modules/, which holds installed dependencies',
  );
  assert.equal(bulkyReason('web/dist/app.js'), 'it is inside dist/, which holds build output');
  assert.equal(bulkyReason('/r/public/vendor.min.js'), 'it is a minified file');
  assert.equal(bulkyReason('/r/src/index.ts'), null);

  const noLimit = decide(read('/r/package-lock.json')) ?? '';
  assert.match(noLimit, /^Refused: Read of \/r\/package-lock\.json with no line limit\./);
  assert.match(noLimit, /it is a dependency lockfile/);
  assert.match(noLimit, /set limit \(at most 200 lines\), with offset to start further in/);
  assert.doesNotMatch(noLimit, /offset \+ limit/);
  assert.match(
    decide(read('/r/package-lock.json', { limit: 500 })) ?? '',
    /with limit 500, over the 200-line cap\./,
  );

  const dump = decide(bash('cd /r && cat yarn.lock')) ?? '';
  assert.match(dump, /^Refused: `cat yarn\.lock` prints all of yarn\.lock into the context/);
  assert.match(dump, /no pipe, redirect or --stat limits the output/);
  assert.match(dump, /it is a dependency lockfile/);
});

test('other tools pass through', () => {
  assert.equal(
    decide({ tool_name: 'Grep', tool_input: { pattern: 'x', path: '/r/node_modules/resend' } }),
    null,
  );
  assert.equal(
    decide({ tool_name: 'Edit', tool_input: { file_path: '/r/package-lock.json' } }),
    null,
  );
  assert.equal(decide({ tool_name: 'Read' }), null);
});

test('CLI: exit 2 with the reason on stderr when refused, exit 0 otherwise', () => {
  const run = (input) =>
    spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: 'utf8' });
  const refused = run(read('/r/package-lock.json'));
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /package-lock\.json/);
  assert.equal(run(read('/r/src/index.ts')).status, 0);
  assert.equal(
    spawnSync(process.execPath, [HOOK], { input: 'not json', encoding: 'utf8' }).status,
    0,
  );
});
