// Desktop half without a browser: the in-place restore order and checks, the line diff, and what activate() registers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { restoreInPlace, samePath, sha256Hex } from '../src/ui/restore.mjs';
import { folded, lineDiff } from '../src/ui/diff.mjs';

const enc = (s) => new TextEncoder().encode(s);
const ROOT = '/Users/x/Documents/我的智库';

async function fake({ preRestore = true, vault = ROOT, switchAfterWrites = Infinity, corruptStaged = null, dropWrite = null } = {}) {
  const calls = [], disk = new Map([['a.md', enc('现在的 a')], ['new.md', enc('后来的')]]);
  const snap = new Map([['a.md', enc('那时的 a')], ['gone.md', enc('删掉之前')]]);
  const staged = new Map();
  let root = vault, writes = 0;
  const req = async (path, body) => {
    calls.push(path);
    if (path === '/pre-restore') {
      if (!preRestore) throw Object.assign(new Error('disk full'), { code: 'disk-low' });
      calls.preRels = body.rels;
      return { ok: true, id: '2026-11-27 15-00-00' };
    }
    if (path === '/stage') {
      const files = [];
      for (const rel of body.rels) {
        const bytes = snap.get(rel);
        const p = `cache/staging/0123456789abcdef/${rel}`;
        staged.set(p, rel === corruptStaged ? enc('bad') : bytes);
        files.push({ rel, path: p, size: bytes.byteLength, sha256: await sha256Hex(bytes) });
      }
      return { ok: true, token: '0123456789abcdef', files };
    }
    if (path === '/unstage') return { ok: true };
    throw new Error(`unexpected ${path}`);
  };
  const app = {
    vaultRoot: () => root,
    async writeBytes(rel, bytes) { calls.push(`write:${rel}`); if (rel !== dropWrite) disk.set(rel, bytes); if (++writes >= switchAfterWrites) root = '/elsewhere'; },
    async readBytes(rel) { return disk.get(rel) ?? null; },
    async trash(rel) { calls.push(`trash:${rel}`); disk.delete(rel); },
  };
  const storage = { async readBytes(p) { return staged.get(p) ?? null; } };
  const items = [{ rel: 'a.md', size: 6 + 2, tag: 'changed' }, { rel: 'gone.md', size: 12, tag: 'missing' }, { rel: 'new.md', size: 9, tag: 'added' }];
  for (const it of items) if (snap.has(it.rel)) it.size = snap.get(it.rel).byteLength;
  return { req, app, storage, calls, disk, items, run: () => restoreInPlace({ req, storage, app, snapshot: { series: '我的智库', id: '2026-11-27 14-00-00' }, vaultRoot: ROOT, items }) };
}
const text = (b) => new TextDecoder().decode(b);

test('restore in place: before-restore snapshot first, then write + read back, newer files to the trash', async () => {
  const f = await fake();
  const r = await f.run();
  assert.equal(f.calls[0], '/pre-restore', 'nothing happens before the current state is saved');
  assert.deepEqual(f.calls.preRels, ['a.md', 'gone.md', 'new.md'], 'the engine is told which files are about to change');
  assert.deepEqual(r.failed, []);
  assert.equal(r.restored, 3);
  assert.equal(text(f.disk.get('a.md')), '那时的 a');
  assert.equal(text(f.disk.get('gone.md')), '删掉之前');
  assert.equal(f.disk.has('new.md'), false);
  assert.ok(f.calls.includes('trash:new.md'));
  assert.equal(f.calls.at(-1), '/unstage', 'staged copies are cleaned up');
});

test('restore in place: if the before-restore snapshot fails, nothing is written', async () => {
  const f = await fake({ preRestore: false });
  await assert.rejects(f.run(), { code: 'pre-restore-failed' });
  assert.deepEqual(f.calls, ['/pre-restore']);
  assert.equal(text(f.disk.get('a.md')), '现在的 a');
});

test('restore in place: a staged copy that does not match its checksum is not written', async () => {
  const f = await fake({ corruptStaged: 'a.md' });
  const r = await f.run();
  assert.deepEqual(r.failed, ['a.md']);
  assert.ok(!f.calls.includes('write:a.md'));
  assert.equal(text(f.disk.get('a.md')), '现在的 a');
});

test('restore in place: a write the host dropped is caught by reading it back, and then nothing goes to the trash', async () => {
  const f = await fake({ dropWrite: 'gone.md' });
  const r = await f.run();
  assert.deepEqual(r.failed, ['gone.md']);
  assert.deepEqual(r.trashKept, ['new.md'], 'a half-done restore keeps the newer files');
  assert.ok(f.disk.has('new.md'));
  assert.ok(!f.calls.some((c) => c.startsWith('trash:')));
});

test('restore in place: a host that cannot read back is not used to write', async () => {
  const f = await fake();
  delete f.app.readBytes;
  await assert.rejects(f.run(), { code: 'needs-host' });
  assert.deepEqual(f.calls, []);
});

test('restore in place: a name with a backslash is left for "Save a copy", never written or trashed by path', async () => {
  const f = await fake();
  f.items.push({ rel: 'odd\\name.md', size: 3, tag: 'added' });
  const r = await f.run();
  assert.ok(r.failed.includes('odd\\name.md'));
  assert.ok(!f.calls.some((c) => c.includes('odd')), 'no host call touches it');
  assert.ok(!f.calls.preRels.includes('odd\\name.md'));
  assert.deepEqual(r.trashKept, ['new.md'], 'with a file left out, nothing goes to the trash');
});

test('paths: letter case counts only where the disk ignores it', () => {
  assert.equal(samePath('/Users/x/Notes', '/users/x/notes/', true), true);
  assert.equal(samePath('/home/x/Notes', '/home/x/notes', false), false);
  assert.equal(samePath('/home/x/Notes/', '/home/x/Notes', false), true);
});

test('restore in place: switching vaults mid-way stops writing into the other vault', async () => {
  const f = await fake({ switchAfterWrites: 1 });
  const r = await f.run();
  assert.equal(f.calls.filter((c) => c.startsWith('write:')).length, 1);
  assert.deepEqual(r.failed, ['gone.md']);
  assert.deepEqual(r.trashKept, ['new.md'], 'nothing is trashed after a stop');
  const wrong = await fake({ vault: '/another' });
  await assert.rejects(wrong.run(), { code: 'not-live' });
  assert.deepEqual(wrong.calls, []);
});

test('line diff: removed and added lines, unchanged runs folded', () => {
  const a = ['# 读书会', '', '- 时间：周六', '- 订场地', '- 准备讨论题', ...Array.from({ length: 20 }, (_, i) => `行 ${i}`)].join('\n');
  const b = a.replace('- 订场地', '- 订场地（已订，301 室）');
  const rows = lineDiff(a, b);
  assert.deepEqual(rows.filter((r) => r.op !== ' '), [{ op: '-', text: '- 订场地' }, { op: '+', text: '- 订场地（已订，301 室）' }]);
  const f = folded(rows);
  assert.equal(f.at(-1).op, '…');
  assert.equal(lineDiff('x\n'.repeat(3000), 'y\n'.repeat(3000)), null, 'too big to compare → caller shows the text instead');
});

test('activate registers the Space parts and the settings page; nothing touches the vault on load', async () => {
  const src = readFileSync(new URL('../main.js', import.meta.url), 'utf8');
  const reg = { list: [], views: [], pages: [], commands: [] };
  const writes = [];
  const ctx = {
    getLocale: () => 'en', subscribeLocale: () => () => {},
    addStyle: () => ({ dispose() {} }),
    registerListSource: (s) => reg.list.push(s), registerView: (v) => reg.views.push(v),
    registerSettingsPage: (p) => reg.pages.push(p), registerCommand: (c) => reg.commands.push(c),
    app: { writeBytes: async (p) => writes.push(p), vaultRoot: () => null },
    tangu: { request: async () => { throw Object.assign(new Error('x'), { code: 'engine' }); } },
    ui: {}, openView() {},
  };
  // main.js is a setup body: `ctx` is a free variable and the body returns the cleanup.
  const cleanup = new Function('ctx', src)(ctx);
  assert.equal(typeof cleanup, 'function');
  assert.deepEqual(reg.list.map((s) => s.id), ['snapshots']);
  assert.deepEqual(reg.views.map((v) => v.id), ['main']);
  assert.equal(reg.pages.length, 1);
  assert.deepEqual(reg.commands.map((c) => c.id).sort(), ['local-backup-open', 'local-backup-run']);
  assert.equal(reg.commands[0].title().startsWith('Open') || reg.commands[0].title().startsWith('Local'), true, 'titles follow the language');
  assert.equal(reg.list[0].items()[0].key, 'status');
  cleanup();
  assert.deepEqual(writes, []);
});
