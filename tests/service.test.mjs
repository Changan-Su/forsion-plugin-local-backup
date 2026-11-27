// The engine service and routes: config / state files, the queue, pre-restore, read failures. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createService } from '../tangu-plugins/local-backup-engine/src/service.mjs';
import { createPlugin } from '../tangu-plugins/local-backup-engine/src/index.mjs';

async function world(t, files = { '项目/读书会.md': '# 读书会\n第一版\n' }) {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'lb-svc-'));
  t.after(() => fsp.rm(base, { recursive: true, force: true }));
  const home = path.join(base, 'home'), dataDir = path.join(base, 'plugin-data', 'local-backup'), vault = path.join(home, 'Documents', '我的智库');
  await fsp.mkdir(vault, { recursive: true });
  for (const [rel, body] of Object.entries(files)) { const p = path.join(vault, rel); await fsp.mkdir(path.dirname(p), { recursive: true }); await fsp.writeFile(p, body); }
  const svc = createService({ dataDir, home, schedule: false });
  t.after(() => svc.close());
  return { base, home, dataDir, vault, svc, vaults: [{ root: vault, name: '我的智库' }] };
}
const idle = async (svc) => { for (let i = 0; i < 500 && (svc.running || svc.queue.length); i++) await new Promise((r) => setTimeout(r, 10)); };

test('first report sets up: default folder named in the app language, fixed afterwards; cloud mirrors start off', async (t) => {
  const { svc, home, vault, vaults, dataDir } = await world(t);
  const s0 = await svc.status({});
  assert.equal(s0.config, null, 'nothing is written before a vault is reported');
  assert.equal(await fsp.stat(path.join(dataDir, 'config.json')).catch(() => null), null);
  const s = await svc.status({ vaults: [...vaults, { root: path.join(home, 'Cloud'), name: '蓬洲云', cloud: true }], locale: 'zh' });
  assert.equal(s.config.dest, path.join(home, 'Forsion 备份'));
  assert.deepEqual(s.vaults.map((v) => [v.name, v.enabled]), [['我的智库', true], ['蓬洲云', false]]);
  assert.equal(s.config.enabled, false, 'automatic backups wait for "Start backing up"');
  assert.equal(s.dest.code, 'will-create');
  assert.equal(await fsp.stat(path.join(home, 'Forsion 备份')).catch(() => null), null, 'opening the page creates nothing');
  await svc.tick();
  assert.equal(svc.queue.length + (svc.running ? 1 : 0), 0, 'nothing scheduled before it is started');
  const again = await svc.status({ vaults, locale: 'en' });
  assert.equal(again.config.dest, path.join(home, 'Forsion 备份'), 'switching language does not move the backups');
  // A setting the user chose is never reset by a later report.
  await svc.patchConfig({ vault: { root: vault, enabled: false } });
  await svc.status({ vaults, locale: 'zh' });
  assert.equal((await svc.status({})).vaults.find((v) => v.root === vault).enabled, false);
});

test('a config.json that cannot be read: nothing runs, nothing is written over it, reset sets it aside', async (t) => {
  const { dataDir, home, vaults } = await world(t);
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.writeFile(path.join(dataDir, 'config.json'), '{"dest": "/x", "vaults": {');
  const svc = createService({ dataDir, home, schedule: false });
  t.after(() => svc.close());
  const s = await svc.status({ vaults, locale: 'zh' });
  assert.equal(s.configError, 'corrupt');
  await assert.rejects(svc.run({}), { code: 'config-unreadable' });
  await assert.rejects(svc.patchConfig({ enabled: false }), { code: 'config-unreadable' });
  await svc.tick();
  assert.equal(await fsp.readFile(path.join(dataDir, 'config.json'), 'utf8'), '{"dest": "/x", "vaults": {', 'left exactly as it was');
  await svc.resetConfig({ locale: 'zh' });
  const kept = (await fsp.readdir(dataDir)).filter((n) => n.startsWith('config.json.broken-'));
  assert.equal(kept.length, 1, 'the old file is kept beside the new one');
  assert.equal((await svc.status({ vaults, locale: 'zh' })).vaults.length, 1);
});

test('backup → change → in-place restore: the state before the restore is kept as its own snapshot', async (t) => {
  const { svc, vault, vaults } = await world(t);
  await svc.status({ vaults, locale: 'zh' });
  await svc.run({ root: vault });
  await idle(svc);
  let s = await svc.status({});
  const key = s.vaults[0].series.key;
  const [first] = (await svc.list({ series: key })).snapshots;
  assert.equal(first.reason, 'manual');
  await fsp.writeFile(path.join(vault, '项目/读书会.md'), '# 读书会\n被盖掉了\n');
  const diff = (await svc.snapshot({ series: key, id: first.id })).diff;
  assert.deepEqual(diff.changed.map((c) => c.rel), ['项目/读书会.md']);
  await assert.rejects(svc.preRestore({ series: key }), { code: 'bad-request' }, 'the files about to change must be named');
  const pre = await svc.preRestore({ series: key, rels: ['项目/读书会.md', '后来才有.md'] });
  const staged = await svc.stage({ series: key, id: first.id, rels: ['项目/读书会.md'] });
  assert.match(staged.files[0].path, /^cache\/staging\/[0-9a-f]{16}\/0$/);
  assert.equal(staged.files[0].rel, '项目/读书会.md');
  const list = (await svc.list({ series: key })).snapshots;
  const preSnap = list.find((x) => x.id === pre.id);
  assert.equal(preSnap.reason, 'pre-restore');
  const kept = await svc.preview({ series: key, id: pre.id, rel: '项目/读书会.md' });
  assert.equal(kept.text, '# 读书会\n被盖掉了\n', 'the overwritten text is in the pre-restore snapshot');
  const old = await svc.preview({ series: key, id: first.id, rel: '项目/读书会.md' });
  assert.equal(old.text, '# 读书会\n第一版\n');
  assert.equal(old.current, '# 读书会\n被盖掉了\n');
  await svc.unstage({ token: staged.token });
});

test('restore as a new folder next to the vault, never over it', async (t) => {
  const { svc, vault, vaults } = await world(t);
  await svc.status({ vaults, locale: 'zh' });
  await svc.run({ root: vault }); await idle(svc);
  const key = (await svc.status({})).vaults[0].series.key;
  const [snap] = (await svc.list({ series: key })).snapshots;
  const r = await svc.restoreFolder({ series: key, id: snap.id, name: '我的智库（11-27 14.00 的备份）' });
  assert.equal(path.dirname(r.path), path.dirname(vault));
  assert.equal(await fsp.readFile(path.join(r.path, '项目/读书会.md'), 'utf8'), '# 读书会\n第一版\n');
  const part = await svc.restoreFolder({ series: key, id: snap.id, name: '只要这一篇', rels: ['项目/读书会.md'] });
  assert.deepEqual(await fsp.readdir(part.path), ['项目']);
  await assert.rejects(svc.restoreFolder({ series: key, id: snap.id, rels: ['不在这一份里.md'] }), { code: 'bad-request' }, 'a path not in the snapshot is refused, not dropped');
  await assert.rejects(svc.restoreFolder({ series: key, id: snap.id, rels: ['../x'] }), { code: 'bad-request' });
});

test('a pre-restore run deletes nothing, and a file it could not save stops the restore', async (t) => {
  const { svc, vault, vaults, base } = await world(t, { 'a.md': 'a', 'locked.md': 'secret' });
  await svc.status({ vaults, locale: 'zh' });
  await svc.patchConfig({ capPercent: 5 });
  for (let i = 0; i < 5; i++) { await fsp.writeFile(path.join(vault, 'a.md'), `v${i}`); await svc.run({ root: vault }); await idle(svc); }
  const key = (await svc.status({})).vaults[0].series.key;
  const before = (await svc.list({ series: key })).snapshots.map((x) => x.id);
  await new Promise((r) => setTimeout(r, 1100)); // ids are per second
  const pre = await svc.preRestore({ series: key, rels: ['a.md'] });
  const after = (await svc.list({ series: key })).snapshots.map((x) => x.id);
  assert.deepEqual(after.filter((id) => id !== pre.id).sort(), before.sort(), 'nothing pruned or capped right before a restore');
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    await fsp.chmod(path.join(vault, 'locked.md'), 0o000);
    t.after(() => fsp.chmod(path.join(vault, 'locked.md'), 0o644).catch(() => {}));
    await new Promise((r) => setTimeout(r, 1100));
    await assert.rejects(svc.preRestore({ series: key, rels: ['locked.md'] }), { code: 'pre-restore-failed' });
  }
  void base;
});

test('settings changed at the same moment all stick (config writes take turns)', async (t) => {
  const { svc, vaults, dataDir } = await world(t);
  await svc.status({ vaults, locale: 'zh' });
  await Promise.all([svc.patchConfig({ intervalMinutes: 30 }), svc.patchConfig({ capPercent: 40 }), svc.patchConfig({ enabled: true })]);
  const c = JSON.parse(await fsp.readFile(path.join(dataDir, 'config.json'), 'utf8'));
  assert.deepEqual([c.intervalMinutes, c.capPercent, c.enabled], [30, 40, true]);
});

test('destination unplugged: the run says so, nothing is created, and the next tick retries at once', async (t) => {
  const { svc, vault, vaults, base } = await world(t);
  await svc.status({ vaults, locale: 'zh' });
  const disk = path.join(base, 'Volumes', 'Backup');
  await fsp.mkdir(disk, { recursive: true });
  await svc.patchConfig({ dest: disk, enabled: true });
  await fsp.rm(disk, { recursive: true });
  await svc.run({ root: vault }); await idle(svc);
  const s = await svc.status({});
  assert.equal(s.vaults[0].state.lastCode, 'dest-missing');
  assert.equal(s.dest.ok, false); assert.equal(s.dest.code, 'dest-missing');
  assert.ok(s.destMissingSince);
  assert.equal(await fsp.stat(disk).catch(() => null), null, 'the missing disk folder is not recreated');
  await fsp.mkdir(disk, { recursive: true });
  await svc.tick(); await idle(svc);
  const after = await svc.status({});
  assert.equal(after.vaults[0].state.lastCode, 'ok');
  assert.equal(after.destMissingSince, null);
});

test('a destination inside a vault (or holding one) is refused with a reason', async (t) => {
  const { svc, vault, vaults, home } = await world(t);
  await svc.status({ vaults, locale: 'zh' });
  await fsp.mkdir(path.join(vault, 'backups'));
  await assert.rejects(svc.patchConfig({ dest: path.join(vault, 'backups') }), { code: 'dest-overlaps-vault' });
  await assert.rejects(svc.patchConfig({ dest: home }), { code: 'dest-overlaps-vault' });
  await assert.rejects(svc.patchConfig({ dest: 'relative/path' }), { code: 'dest-invalid' });
  // Picking the folder that holds the vault is fine: the backups go into a subfolder next to the vault.
  const parent = path.dirname(vault);
  const r = await svc.patchConfig({ dest: parent, subfolder: 'Forsion 备份' });
  assert.equal(r.config.dest, path.join(parent, 'Forsion 备份'));
  // Picking a folder inside the vault is refused before anything is made there.
  await fsp.mkdir(path.join(vault, 'inner'));
  await assert.rejects(svc.patchConfig({ dest: path.join(vault, 'inner'), subfolder: 'Forsion 备份' }), { code: 'dest-overlaps-vault' });
  assert.equal(await fsp.stat(path.join(vault, 'inner', 'Forsion 备份')).catch(() => null), null);
});

test('routes: JSON in, JSON out, errors carry a code; no user → 401', async (t) => {
  const { dataDir, home, vaults } = await world(t);
  const handlers = {};
  const ctx = {
    paths: { pluginDir: '/x', dataDir: '/y', bundleDataDir: dataDir },
    log() {}, registerPlugin() {}, sdk: {},
    registerScopedRoutes(mount) { mount({ post: (p, h) => { handlers[p] = h; } }); },
  };
  const plugin = createPlugin({ home, schedule: false });
  plugin.activate(ctx);
  t.after(() => plugin.deactivate());
  const call = (p, body, user = { userId: 'u' }) => new Promise((resolve) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(v) { resolve({ code: this.code, body: v }); } };
    handlers[p]({ body, user }, res);
  });
  assert.equal((await call('/status', {}, null)).code, 401);
  const s = await call('/status', { vaults, locale: 'en' });
  assert.equal(s.body.config.dest, path.join(home, 'Forsion Backups'));
  const bad = await call('/list', { series: '../etc' });
  assert.equal(bad.code, 400); assert.equal(bad.body.code, 'bad-request');
  const nope = await call('/preview', { series: 'x', id: '2026-11-27 14-00-00', rel: '../../a' });
  assert.equal(nope.body.ok, false);
  // An old host without a plugin data folder: routes answer with a clear code instead of crashing.
  const old = createPlugin({ home, schedule: false });
  const h2 = {};
  old.activate({ ...ctx, paths: { pluginDir: '/x', dataDir: '/y' }, registerScopedRoutes(mount) { mount({ post: (p, h) => { h2[p] = h; } }); } });
  const r = await new Promise((resolve) => h2['/status']({ body: {}, user: { userId: 'u' } }, { status(c) { this.c = c; return this; }, json(v) { resolve({ c: this.c, v }); } }));
  assert.equal(r.v.code, 'needs-host');
});
