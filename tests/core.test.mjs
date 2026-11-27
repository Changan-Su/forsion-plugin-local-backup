// Snapshot / retention / restore against real temporary folders. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkDest, createSnapshot, deleteSnapshot, diffWithCurrent, enforceCap, ignored, listSnapshots, planRetention,
  pruneSeries, readManifest, restoreToFolder, safeName, safeRel, scan, seriesDir, stageFiles, within, acquireLock, DAY, MANIFEST,
} from '../tangu-plugins/local-backup-engine/src/core.mjs';

const WIN = process.platform === 'win32';
const ROOT = process.getuid?.() === 0;

async function tmpdir(t) {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), 'lb-core-'));
  t.after(() => fsp.rm(d, { recursive: true, force: true }));
  return d;
}
async function put(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(root, ...rel.split('/'));
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, body);
  }
}
/** rel → content of every file under root (sorted), for comparing whole trees. */
async function tree(root) {
  const out = {};
  async function walk(dir, rel) {
    for (const d of await fsp.readdir(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) await walk(path.join(dir, d.name), r);
      else if (d.isFile()) out[r] = (await fsp.readFile(path.join(dir, d.name))).toString('base64');
    }
  }
  await walk(root, '');
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}
async function setup(t, files) {
  const base = await tmpdir(t);
  const vault = path.join(base, '我的智库'), dest = path.join(base, 'Forsion 备份');
  await fsp.mkdir(vault); await fsp.mkdir(dest);
  await put(vault, files);
  return { base, vault, dest, v: { root: vault, name: '我的智库' } };
}
const NOTE = '# 读书会\n\n第一版\n';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 4, 5]);

test('backup → change and delete → restore the snapshot as a folder gives back the original exactly', async (t) => {
  const { base, vault, dest, v } = await setup(t, { '项目/读书会.md': NOTE, '.amadeus/assets/cover.png': PNG, '空的/.keep': '', 'Tasks.db': '{"rows":[]}' });
  await fsp.mkdir(path.join(vault, '空文件夹'));
  const before = await tree(vault);
  const r = await createSnapshot({ dest, vault: v, reason: 'manual', now: Date.parse('2026-11-27T06:00:00Z') });
  assert.ok(r.id);
  await fsp.writeFile(path.join(vault, '项目/读书会.md'), '# 读书会\n\n被同步盖掉了\n');
  await fsp.rm(path.join(vault, '.amadeus'), { recursive: true });
  const m = await readManifest(r.series, r.id);
  const out = await restoreToFolder(m, base, '我的智库（恢复）');
  assert.deepEqual(await tree(out), before);
  assert.ok((await fsp.stat(path.join(out, '空文件夹'))).isDirectory(), 'empty folders come back');
  if (!WIN) {
    const st = await fsp.stat(path.join(out, '项目/读书会.md'));
    assert.ok(st.mode & 0o200, 'restored files are writable, not read-only like the snapshot copies');
  }
  // never over anything: a second restore with the same name gets a new folder
  const again = await restoreToFolder(m, base, '我的智库（恢复）');
  assert.notEqual(again, out);
  assert.deepEqual(await tree(again), before);
});

test('restoring single files: staged copies match the snapshot byte for byte; writing them back restores the vault', async (t) => {
  const { vault, dest, v, base } = await setup(t, { 'a.md': NOTE, 'img/p.png': PNG });
  const r = await createSnapshot({ dest, vault: v, reason: 'manual' });
  await fsp.writeFile(path.join(vault, 'a.md'), 'changed');
  await fsp.rm(path.join(vault, 'img/p.png'));
  const m = await readManifest(r.series, r.id);
  const diff = await diffWithCurrent(m, vault);
  assert.deepEqual(diff.changed.map((x) => x.rel), ['a.md']);
  assert.deepEqual(diff.missing.map((x) => x.rel), ['img/p.png']);
  const staged = await stageFiles(m, ['a.md', 'img/p.png'], path.join(base, 'stage'));
  for (const f of staged) {
    const bytes = await fsp.readFile(path.join(base, 'stage', ...f.rel.split('/')));
    await fsp.mkdir(path.dirname(path.join(vault, f.rel)), { recursive: true });
    await fsp.writeFile(path.join(vault, f.rel), bytes); // what the desktop half does with ctx.app.writeBytes
  }
  const after = await diffWithCurrent(m, vault);
  assert.equal(after.changed.length + after.missing.length + after.added.length, 0);
  assert.equal(await fsp.readFile(path.join(vault, 'a.md'), 'utf8'), NOTE);
});

test('never backed up: vault trash, sync trash, git, temp and lock files of writes in flight, OS litter, the backup folder', async (t) => {
  const { vault, dest, v } = await setup(t, {
    'keep.md': 'x', '.amadeus/a.png': PNG, '.trash/old.md': 'deleted', '.trash/.meta.json': '{}', '.sync-trash/x.md': 'x',
    '.git/HEAD': 'ref', 'note.md.tmp-1-2-3': 'half', '.Tasks.db.lock': '', '.DS_Store': 'x', 'sub/Thumbs.db': 'x', 'sub/desktop.ini': 'x',
  });
  const inside = path.join(vault, 'backups');
  await fsp.mkdir(inside);
  await put(inside, { 'old.md': 'x' });
  const s = await scan(vault, { exclude: [inside] });
  assert.deepEqual([...s.files.keys()].sort(), ['.amadeus/a.png', 'keep.md']);
  assert.equal((await checkDest(inside, [vault])).code, 'dest-overlaps-vault', 'a backup folder inside the vault is refused');
  assert.equal((await checkDest(path.dirname(vault), [vault])).code, 'dest-overlaps-vault', 'and so is a vault inside the backup folder');
  const r = await createSnapshot({ dest, vault: v, reason: 'manual' });
  const m = await readManifest(r.series, r.id);
  assert.deepEqual([...m.files.keys()].sort(), ['.amadeus/a.png', 'backups/old.md', 'keep.md']);
  assert.ok(ignored('.trash', true) && ignored('x.tmp-12-3-4', false) && !ignored('.amadeus', true));
});

test('missing or unwritable destination: nothing is written, nothing recreated on the internal disk, the vault untouched', async (t) => {
  const { base, vault, v } = await setup(t, { 'a.md': NOTE });
  const unplugged = path.join(base, 'Volumes', 'Backup', 'Forsion 备份');
  assert.equal((await checkDest(unplugged, [vault])).code, 'dest-missing');
  assert.equal((await checkDest(unplugged, [vault], { autoCreate: true })).code, 'dest-missing', 'auto-create never makes parent folders');
  assert.equal(await fsp.stat(path.join(base, 'Volumes')).catch(() => null), null);
  const home = path.join(base, 'Forsion Backups');
  assert.equal((await checkDest(home, [vault], { autoCreate: true })).ok, true, 'the default folder in the home folder is created');
  if (!WIN && !ROOT) {
    const ro = path.join(base, 'readonly');
    await fsp.mkdir(ro); await fsp.chmod(ro, 0o555);
    try {
      assert.equal((await checkDest(ro, [vault])).code, 'dest-unwritable');
      await assert.rejects(createSnapshot({ dest: ro, vault: v, reason: 'manual' }), (e) => ['EACCES', 'EPERM'].includes(e.code));
      assert.deepEqual(await fsp.readdir(ro), []);
    } finally { await fsp.chmod(ro, 0o755); }
  }
  assert.equal(await fsp.readFile(path.join(vault, 'a.md'), 'utf8'), NOTE);
});

test('unchanged vault: no new snapshot; changed: unchanged files are hard links, renamed files are linked too', async (t) => {
  const { vault, dest, v } = await setup(t, { 'a.md': NOTE, 'big.bin': Buffer.alloc(64 * 1024, 7) });
  const t0 = Date.parse('2026-11-27T01:00:00Z');
  const r1 = await createSnapshot({ dest, vault: v, now: t0 });
  assert.equal((await createSnapshot({ dest, vault: v, now: t0 + 3600_000 })).skipped, 'unchanged');
  await fsp.writeFile(path.join(vault, 'a.md'), NOTE + '第二版\n');
  await fsp.mkdir(path.join(vault, 'moved'));
  await fsp.rename(path.join(vault, 'big.bin'), path.join(vault, 'moved/big.bin'));
  const r2 = await createSnapshot({ dest, vault: v, now: t0 + 2 * 3600_000 });
  assert.ok(r2.id && r2.id !== r1.id);
  const m1 = await readManifest(r1.series, r1.id), m2 = await readManifest(r2.series, r2.id);
  if (m2.hardlinks) {
    assert.equal(m2.files.get('moved/big.bin').ino, m1.files.get('big.bin').ino, 'renamed file shares the stored copy');
    assert.equal(r2.stats.copied, 1);
  }
  assert.equal(await fsp.readFile(path.join(m1.contentDir, 'a.md'), 'utf8'), NOTE, 'the earlier snapshot still has the old text');
  if (!WIN && !ROOT) await assert.rejects(fsp.writeFile(path.join(m2.contentDir, 'a.md'), 'x'), 'snapshot copies are read-only');
});

test('a vault that suddenly reads as empty is not backed up automatically (manual still works)', async (t) => {
  const { vault, dest, v } = await setup(t, { 'a.md': NOTE });
  await createSnapshot({ dest, vault: v, now: Date.parse('2026-11-27T01:00:00Z') });
  await fsp.rm(path.join(vault, 'a.md'));
  assert.equal((await createSnapshot({ dest, vault: v, now: Date.parse('2026-11-27T03:00:00Z') })).skipped, 'vault-empty');
  assert.ok((await createSnapshot({ dest, vault: v, reason: 'manual', now: Date.parse('2026-11-27T04:00:00Z') })).id);
  await assert.rejects(createSnapshot({ dest, vault: { root: path.join(vault, 'nope'), name: 'x' } }), { code: 'vault-missing' });
});

test('interrupted runs: a marked .writing folder is cleaned up; folders that are not ours are never touched', async (t) => {
  const { vault, dest, v } = await setup(t, { 'a.md': NOTE });
  const r = await createSnapshot({ dest, vault: v, reason: 'manual', now: Date.parse('2026-11-27T01:00:00Z') });
  const half = path.join(r.series, '.writing-abc');
  await put(half, { '.forsion-backup-writing': JSON.stringify({ format: 'forsion-local-backup', pluginId: 'local-backup' }), '我的智库/a.md': 'half' });
  const foreign = path.join(r.series, '.writing-mine');
  await put(foreign, { 'notes.md': 'user data' });
  const lookalike = path.join(r.series, '.deleting-2026-01-02 00-00-00');
  await put(lookalike, { 'mine.md': 'not ours: no marker' });
  const userFolder = path.join(r.series, '2026-01-01 00-00-00');
  await put(userFolder, { 'mine.txt': 'not a snapshot' });
  await fsp.writeFile(path.join(vault, 'a.md'), 'v2');
  await createSnapshot({ dest, vault: v, reason: 'manual', now: Date.parse('2026-11-27T02:00:00Z') });
  assert.equal(await fsp.stat(half).catch(() => null), null);
  assert.ok(await fsp.stat(path.join(foreign, 'notes.md')));
  assert.ok(await fsp.stat(path.join(lookalike, 'mine.md')), 'a .deleting- folder without our marker is left alone');
  assert.equal((await listSnapshots(r.series)).broken[0].id, '2026-01-01 00-00-00');
  await assert.rejects(deleteSnapshot(r.series, '2026-01-01 00-00-00'), { code: 'snapshot-unrecognized' });
  assert.ok(await fsp.stat(path.join(userFolder, 'mine.txt')));
});

test('retention: newest 3, manual and pre-restore 30 days, hourly for a day, daily for a month, weekly for a year', () => {
  const now = Date.parse('2026-11-27T12:00:00Z');
  const at = (ms, reason = 'auto') => ({ id: new Date(ms).toISOString(), createdAt: new Date(ms).toISOString(), reason });
  const snaps = [];
  for (let h = 0; h < 48; h++) for (const m of [0, 20, 40]) snaps.push(at(now - h * 3600_000 - m * 60_000));
  for (let d = 2; d < 400; d++) snaps.push(at(now - d * DAY));
  snaps.push(at(now - 20 * DAY - 1000, 'pre-restore'), at(now - 40 * DAY - 1000, 'pre-restore'), at(now - 10 * DAY - 2000, 'manual'));
  const { keep, drop } = planRetention(snaps, now);
  const kept = snaps.filter((s) => keep.has(s.id));
  const within = (lo, hi) => kept.filter((s) => now - Date.parse(s.createdAt) >= lo && now - Date.parse(s.createdAt) < hi);
  assert.ok(within(0, DAY).length >= 24 && within(0, DAY).length <= 26, 'about one per hour today');
  assert.ok(keep.has(at(now - 20 * DAY - 1000).id) && keep.has(at(now - 10 * DAY - 2000).id), 'manual / pre-restore within 30 days stay');
  assert.ok(within(365 * DAY, 1000 * DAY).length === 0, 'nothing older than a year');
  const weekly = within(31 * DAY, 365 * DAY);
  assert.ok(weekly.length >= 47 && weekly.length <= 49, `about one per week (${weekly.length})`);
  assert.equal(new Set([...drop, ...keep]).size, snaps.length);
  assert.deepEqual(planRetention(snaps.slice(0, 2), now).drop, [], 'never drops below the newest 3');
});

test('pruning deletes only our snapshots, and nothing at all when a manifest cannot be read', async (t) => {
  const { vault, dest, v } = await setup(t, { 'a.md': NOTE });
  const t0 = Date.parse('2026-10-01T01:00:00Z');
  for (let i = 0; i < 6; i++) { await fsp.writeFile(path.join(vault, 'a.md'), `v${i}`); await createSnapshot({ dest, vault: v, reason: 'auto', now: t0 + i * 600_000 }); }
  const series = await seriesDir(dest, v);
  const now = t0 + 40 * DAY;
  if (!WIN && !ROOT) {
    const { snaps } = await listSnapshots(series);
    const victim = path.join(snaps[0].dir, MANIFEST);
    await fsp.chmod(victim, 0o000);
    const blocked = await pruneSeries(series, now);
    await fsp.chmod(victim, 0o644);
    assert.equal(blocked.blocked, 'unreadable');
    assert.equal((await listSnapshots(series)).snaps.length, 6, 'nothing deleted');
  }
  const res = await pruneSeries(series, now);
  assert.equal(res.deleted.length, 3, 'six in one day, a month ago: keep the newest 3');
  assert.equal((await listSnapshots(series)).snaps.length, 3);
});

test('size cap removes the oldest first and keeps the newest 3', async (t) => {
  const { vault, dest, v } = await setup(t, { 'keep.bin': Buffer.alloc(5_000, 9) });
  for (let i = 0; i < 6; i++) { await fsp.writeFile(path.join(vault, 'f.bin'), Buffer.alloc(10_000, i)); await createSnapshot({ dest, vault: v, reason: 'manual', now: Date.parse('2026-11-20T00:00:00Z') + i * 1000 }); }
  const series = await seriesDir(dest, v);
  const all = (await listSnapshots(series)).snaps.map((s) => s.id);
  const linked = (await readManifest(series, all[0])).hardlinks;
  const res = await enforceCap(dest, 40_000);
  const left = (await listSnapshots(series)).snaps.map((s) => s.id);
  if (linked) {
    // 6 versions of f.bin (60 KB) + keep.bin once (5 KB, shared by all): deleting the 3 oldest gets to 35 KB.
    assert.deepEqual(res.deleted.map((d) => d.id), all.slice(0, 3), JSON.stringify(res));
    assert.equal(res.usage, 35_000);
  }
  assert.ok(left.length >= 3 && left.at(-1) === all.at(-1), 'the newest stay');
});

test('names and paths are safe', () => {
  assert.equal(safeName('a/b:c*'), 'a_b_c_');
  assert.equal(safeName('...'), 'Vault');
  assert.equal(safeName('CON'), '_CON');
  for (const bad of ['../x', '/etc', 'a//b', 'a/./b', 'C:/x', '']) assert.equal(safeRel(bad), false, bad);
  assert.equal(safeRel('a\\b'), !WIN, 'a backslash is an ordinary file name character outside Windows');
  assert.equal(safeRel('.amadeus/a.png'), true);
  assert.equal(within('/a/..notes', '/a'), true, 'a folder whose name starts with two dots is inside');
  assert.equal(within('/a/../b', '/a'), false);
  assert.equal(within('/b', '/a'), false);
});

test('odd file names (__proto__, backslash) are backed up and restored like any other', async (t) => {
  const files = { '__proto__': 'p', 'constructor.md': 'c', 'n.md': 'n' };
  if (!WIN) files['a\\b.md'] = 'slash';
  const { base, vault, dest, v } = await setup(t, files);
  const r = await createSnapshot({ dest, vault: v, reason: 'manual' });
  const m = await readManifest(r.series, r.id);
  assert.deepEqual([...m.files.keys()].sort(), Object.keys(files).sort());
  const out = await restoreToFolder(m, base, 'back');
  assert.deepEqual(await tree(out), await tree(vault));
});

test('folders and files reached through links are never taken for ours', async (t) => {
  if (WIN) return;
  const base = await tmpdir(t);
  const dest = path.join(base, 'dest'); await fsp.mkdir(dest);
  const vault = { root: path.join(base, 'Notes'), name: 'Notes' };
  await put(vault.root, { 'a.md': 'a' });
  // somebody else's folder, with a series.json that links to a real one elsewhere
  const other = path.join(base, 'elsewhere'); await fsp.mkdir(other);
  await fsp.writeFile(path.join(other, 'series.json'), JSON.stringify({ format: 'forsion-local-backup', pluginId: 'local-backup', version: 1, vault: { root: vault.root, name: 'Notes' } }));
  await fsp.mkdir(path.join(dest, 'Notes'));
  await fsp.symlink(path.join(other, 'series.json'), path.join(dest, 'Notes', 'series.json'));
  await assert.rejects(seriesDir(dest, vault, { create: true }), { code: 'unreadable' });
  // a link named like the series folder is skipped, not followed
  await fsp.rm(path.join(dest, 'Notes'), { recursive: true });
  await fsp.symlink(other, path.join(dest, 'Notes'));
  const s = await seriesDir(dest, vault, { create: true });
  assert.match(path.basename(s), /^Notes \([0-9a-f]{6}\)$/);
});

test('a destination without hard links (exFAT): the first backup still works, as a full copy', async (t) => {
  const { base, vault, dest, v } = await setup(t, { 'a.md': 'a', 'b/c.md': 'c' });
  const link = fsp.link;
  fsp.link = async () => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); };
  t.after(() => { fsp.link = link; });
  const r = await createSnapshot({ dest, vault: v, reason: 'manual' });
  assert.ok(r.id, 'series.json is claimed without a hard link');
  assert.equal(r.stats.linked, 0);
  const out = await restoreToFolder(await readManifest(r.series, r.id), base, 'back');
  assert.deepEqual(await tree(out), await tree(vault));
});

test('the lock: a second writer is turned away; release only removes our own lock', async (t) => {
  const dir = await tmpdir(t);
  const a = await acquireLock(dir);
  await assert.rejects(acquireLock(dir), { code: 'busy' });
  await fsp.rm(path.join(dir, '.forsion-backup.lock'));
  const b = await acquireLock(dir);
  await a.release(); // stale handle: must not remove b's lock
  await assert.rejects(acquireLock(dir), { code: 'busy' });
  await b.release();
  const c = await acquireLock(dir); await c.release();
});

test('a series folder name taken by another vault or by the user gets a suffix, never shared', async (t) => {
  const base = await tmpdir(t);
  const dest = path.join(base, 'dest'); await fsp.mkdir(dest);
  const a = path.join(base, 'one', 'Notes'), b = path.join(base, 'two', 'Notes');
  await put(a, { 'a.md': 'a' }); await put(b, { 'b.md': 'b' });
  await put(path.join(dest, 'Notes'), { 'mine.txt': 'user folder' });
  const sa = await seriesDir(dest, { root: a, name: 'Notes' }, { create: true });
  assert.match(path.basename(sa), /^Notes \([0-9a-f]{6}\)$/);
  const sb = await seriesDir(dest, { root: b, name: 'Notes' }, { create: true });
  assert.notEqual(sb, sa);
  assert.equal(await seriesDir(dest, { root: a, name: 'Notes' }), sa, 'found again by its series.json');
  await fsp.writeFile(path.join(sa, 'series.json'), '{broken');
  await assert.rejects(seriesDir(dest, { root: a, name: 'Notes' }, { create: true }), { code: 'unreadable' });
});
