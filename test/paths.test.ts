import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { PathPolicy, RunnerError, isInside } from '../src/paths.ts';

let tmp: string;
let root: string;
let quarantine: string;
let policy: PathPolicy;
before(() => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dar-paths-')));
  root = path.join(tmp, 'root');
  quarantine = path.join(root, 'quarantine'); // inside the root on purpose: quarantine still wins
  fs.mkdirSync(quarantine, { recursive: true });
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'sub', 'f.txt'), 'x');
  fs.writeFileSync(path.join(tmp, 'outside.txt'), 'x');
  fs.writeFileSync(path.join(quarantine, 'q.txt'), 'x');
  policy = new PathPolicy([root], [quarantine]);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const status = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof RunnerError ? e.status : -1;
  }
  return 0;
};

test('isInside: sibling prefixes and parents are outside', () => {
  assert.ok(isInside(root, root));
  assert.ok(isInside(root, path.join(root, 'a', 'b')));
  assert.ok(!isInside(root, root + '-other'));
  assert.ok(!isInside(root, path.dirname(root)));
});

test('canonical accepts existing dirs and files inside a root', () => {
  assert.equal(policy.canonical(root, 'dir'), root);
  assert.equal(policy.canonical(path.join(root, 'sub', '..', 'sub', 'f.txt'), 'file'), path.join(root, 'sub', 'f.txt'));
});

test('canonical rejects relative, missing, wrong-kind, outside and quarantined paths', () => {
  assert.equal(
    status(() => policy.canonical('sub', 'dir')),
    400,
  );
  assert.equal(
    status(() => policy.canonical(42, 'dir')),
    400,
  );
  assert.equal(
    status(() => policy.canonical(path.join(root, 'nope'), 'dir')),
    400,
  );
  assert.equal(
    status(() => policy.canonical(path.join(root, 'sub', 'f.txt'), 'dir')),
    400,
  );
  assert.equal(
    status(() => policy.canonical(path.join(root, 'sub'), 'file')),
    400,
  );
  assert.equal(
    status(() => policy.canonical(path.join(tmp, 'outside.txt'), 'file')),
    400,
  );
  assert.equal(
    status(() => policy.canonical(path.join(root, '..', 'outside.txt'), 'file')),
    400,
  );
  assert.equal(
    status(() => policy.canonical(quarantine, 'dir')),
    400,
  );
  assert.equal(
    status(() => policy.canonical(path.join(quarantine, 'q.txt'), 'file')),
    400,
  );
});

test('every path refusal has the same message; the reason is kept for the log only', () => {
  const refusal = (p: unknown, kind: 'dir' | 'file') => {
    try {
      policy.canonical(p, kind);
    } catch (e) {
      return [(e as Error).message, (e as { detail?: string }).detail];
    }
    return null;
  };
  const cases = [
    refusal('sub', 'dir'),
    refusal(path.join(root, 'nope'), 'dir'),
    refusal(path.join(root, 'sub', 'f.txt'), 'dir'),
    refusal(path.join(tmp, 'outside.txt'), 'file'),
    refusal(quarantine, 'dir'),
  ];
  for (const c of cases) assert.equal(c?.[0], 'path not allowed');
  assert.equal(new Set(cases.map((c) => c?.[1])).size, cases.length, 'distinct reasons for the log');
});

test('a symlink out of the root is resolved first and rejected', (t) => {
  const link = path.join(root, 'link');
  try {
    fs.symlinkSync(tmp, link, 'junction');
  } catch {
    return t.skip('cannot create links here');
  }
  assert.equal(
    status(() => policy.canonical(path.join(link, 'outside.txt'), 'file')),
    400,
  );
});

test('a root inside quarantine, or a missing root, is a configuration error', () => {
  assert.throws(() => new PathPolicy([path.join(quarantine)], [quarantine]), /quarantine/);
  assert.throws(() => new PathPolicy([path.join(tmp, 'missing')], []), /does not exist/);
});
