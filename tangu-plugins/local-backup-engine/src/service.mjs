// The backup service behind the engine routes: config and state files, the run queue, the schedule, and the
// read / restore operations the desktop half asks for. Created per activation; `close()` stops everything.
// The plugin data folder (shared with the desktop half's ctx.storage) holds config.json, state.json and
// cache/ (staged files for restoring). The engine is the only writer of config.json.
import { promises as fsp } from 'node:fs';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {
  BackupError, DAY, ID_RE, SERIES, checkDest, createSnapshot, diffWithCurrent, diskSpace, enforceCap, listSeries,
  listSnapshots, overlapVault, pruneSeries, readJson, readManifest, restoreToFolder, safeName, safeRel, samePath, sha256File, stageFiles,
  within, writeJsonAtomic, FORMAT, PLUGIN_ID,
} from './core.mjs';

const INTERVALS = [15, 30, 60, 180, 360, 720, 1440];
const TICK_MS = 5 * 60_000;
const TEXT_EXT = /\.(md|markdown|txt|json|canvas|csv|tsv|yaml|yml|toml|xml|html?|css|js|mjs|ts|tsx|py|sh|tex|bib|org|log|ini|svg|excalidraw)$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
const PREVIEW_TEXT_MAX = 200 * 1024;
const STAGE_TTL = 3600_000;

const vaultKey = (root) => path.resolve(root);
const now0 = () => Date.now();

export function defaultDest(locale, home = os.homedir()) {
  return path.join(home, locale === 'en' ? 'Forsion Backups' : 'Forsion 备份');
}

export function createService({ dataDir, log = () => {}, now = now0, home = os.homedir(), schedule = true }) {
  if (!dataDir) throw new BackupError('needs-host', 'This Forsion version does not give the plugin a data folder');
  const configFile = path.join(dataDir, 'config.json');
  const stateFile = path.join(dataDir, 'state.json');
  const stagingRoot = path.join(dataDir, 'cache', 'staging');
  const previewRoot = path.join(dataDir, 'cache', 'preview');
  let config = null; // null = not set up yet (the desktop half hasn't reported a vault)
  let configError = null; // a config.json we could not read: run nothing, write nothing until reset
  let state = { vaults: {}, destMissingSince: null, notifiedAt: {} };
  let loaded = null;
  let running = null;
  const queue = [];
  const revealable = new Set();
  const activeStage = new Map(); // token → staged at; a restore in progress keeps its staged copies
  let stateWritable = true;
  let timer = null, closed = false;
  const controller = new AbortController();

  // ── config / state files ──
  async function load() {
    await fsp.mkdir(dataDir, { recursive: true });
    try {
      const r = await readJson(configFile);
      config = r.missing ? null : normalize(r.value);
    } catch (e) {
      configError = e.code === 'unreadable' ? (e.corrupt ? 'corrupt' : 'unreadable') : String(e.message);
      log(`config.json could not be read (${e.message}); backups paused until it is reset`);
    }
    try {
      const r = await readJson(stateFile);
      if (!r.missing && r.value && typeof r.value === 'object') state = { vaults: {}, notifiedAt: {}, ...r.value };
    } catch (e) {
      // state.json only caches what the destination already records (which snapshots exist): a corrupt one is set
      // aside and started afresh. One that can't be read right now is left alone and not written over this session.
      if (e.corrupt) {
        log(`state.json is damaged (${e.message}); set aside, starting a new one`);
        await fsp.rename(stateFile, `${stateFile}.broken-${Date.now()}`).catch(() => {});
      } else {
        stateWritable = false;
        log(`state.json could not be read (${e.message}); kept as is, not written this session`);
      }
    }
  }
  const ready = () => (loaded ??= load());
  function normalize(c) {
    if (!c || typeof c !== 'object' || typeof c.dest !== 'string') throw Object.assign(new BackupError('unreadable', 'config.json is not a backup config'), { corrupt: true });
    return {
      version: 1,
      enabled: c.enabled !== false,
      dest: c.dest,
      destAuto: c.destAuto === true,
      defaultDest: typeof c.defaultDest === 'string' ? c.defaultDest : c.dest,
      intervalMinutes: INTERVALS.includes(c.intervalMinutes) ? c.intervalMinutes : 60,
      capPercent: Number.isInteger(c.capPercent) && c.capPercent >= 5 && c.capPercent <= 90 ? c.capPercent : 20,
      vaults: c.vaults && typeof c.vaults === 'object' ? c.vaults : {},
    };
  }
  // Writes go out one at a time and always carry the latest config / state.
  let configWrites = Promise.resolve(), stateWrites = Promise.resolve();
  // Callers save the next config first and only then make it the live one: a save that fails changes nothing.
  const saveConfig = (value = config) => (configWrites = configWrites.catch(() => {}).then(() => writeJsonAtomic(configFile, value)));
  const saveState = () => {
    if (!stateWritable) return Promise.resolve();
    return (stateWrites = stateWrites.then(() => writeJsonAtomic(stateFile, state)).catch((e) => log(`state.json write failed: ${e.message}`)));
  };
  // Changes to the config (vault reports, settings, reset) take turns, so one never undoes another.
  let configTurn = Promise.resolve();
  const configLocked = (fn) => { const run = configTurn.then(fn, fn); configTurn = run.catch(() => {}); return run; };

  /** The desktop half reports the vaults it knows. New ones are added (cloud mirrors off by default); settings the
   *  user already chose are never changed. The first report creates the config with the default destination in the
   *  app's language at that moment, fixed from then on. */
  const mergeVaults = (list, locale) => configLocked(() => mergeVaultsNow(list, locale));
  async function mergeVaultsNow(list, locale) {
    if (configError || !Array.isArray(list)) return;
    const clean = list.filter((v) => v && typeof v.root === 'string' && path.isAbsolute(v.root)).slice(0, 50);
    if (!clean.length) return;
    let dirty = false;
    let next;
    if (!config) {
      // Off until the person presses "Start backing up" (and sees where the copies go).
      const dest = defaultDest(locale, home);
      next = { version: 1, enabled: false, dest, destAuto: true, defaultDest: dest, intervalMinutes: 60, capPercent: 20, vaults: {} };
      dirty = true;
    } else next = { ...config, vaults: { ...config.vaults } };
    for (const v of clean) {
      const key = vaultKey(v.root);
      const name = typeof v.name === 'string' && v.name.trim() ? v.name.trim().slice(0, 120) : path.basename(key);
      const cur = next.vaults[key];
      if (!cur) { next.vaults[key] = { name, enabled: v.cloud !== true, cloud: v.cloud === true, addedAt: new Date(now()).toISOString() }; dirty = true; }
      else if (cur.name !== name) { next.vaults[key] = { ...cur, name }; dirty = true; }
    }
    if (dirty) { await saveConfig(next); config = next; }
  }

  // ── destination helpers ──
  const roots = () => Object.keys(config?.vaults ?? {});
  async function seriesByKey(key) {
    if (typeof key !== 'string' || !key || key.startsWith('.') || /[\\/\0]/.test(key)) throw new BackupError('bad-request', 'Bad series');
    const dir = path.join(config.dest, key);
    if (!(await fsp.lstat(dir).catch(() => null))?.isDirectory()) throw new BackupError('series-missing', key);
    const r = await readJson(path.join(dir, SERIES));
    if (r.missing || r.value?.format !== FORMAT || r.value?.pluginId !== PLUGIN_ID) throw new BackupError('series-missing', key);
    return { dir, vault: r.value.vault };
  }

  // ── run queue ──
  function enqueue(root, reason) {
    const key = vaultKey(root);
    const same = queue.find((q) => q.root === key && (q.reason === reason || (reason === 'manual' && q.reason === 'auto')));
    if (same) { if (reason === 'manual') same.reason = 'manual'; return same.promise; }
    const item = { root: key, reason };
    item.promise = new Promise((resolve, reject) => { item.resolve = resolve; item.reject = reject; });
    item.promise.catch(() => {});
    queue.push(item);
    queueMicrotask(pump);
    return item.promise;
  }
  async function pump() {
    if (running || closed || !queue.length) return;
    const item = queue.shift();
    running = { root: item.root, reason: item.reason, startedAt: now(), done: 0, total: 0 };
    try { item.resolve(await runOne(item)); } catch (e) { item.reject(e); } finally { running = null; queueMicrotask(pump); }
  }
  async function runOne({ root, reason }) {
    if (configError) throw new BackupError('config-unreadable');
    const v = config?.vaults[root];
    if (!v) throw new BackupError('vault-unknown');
    const st = (state.vaults[root] ??= {});
    const t = now();
    // The destination is fixed for the whole run: a settings change meanwhile applies from the next run.
    const destPath = config.dest, capPercent = config.capPercent;
    const dest = await checkDest(destPath, roots(), { autoCreate: config.destAuto });
    if (!dest.ok) {
      if (dest.code === 'dest-missing') state.destMissingSince ??= t;
      Object.assign(st, { lastCode: dest.code, lastCodeAt: t });
      await saveState();
      throw new BackupError(dest.code);
    }
    state.destMissingSince = null;
    try {
      const res = await createSnapshot({
        dest: destPath, vault: { root, name: v.name }, reason, force: reason !== 'auto', now: t, signal: controller.signal,
        onProgress: (p) => { if (running) Object.assign(running, p); },
      });
      Object.assign(st, { lastAttemptAt: t, lastCode: res.skipped ?? 'ok', lastCodeAt: t, lastError: null });
      if (res.id) Object.assign(st, { lastOkAt: t, lastId: res.id, lastStats: res.stats });
      // Nothing is deleted right before a restore: the snapshot being restored from must stay put.
      if (res.id && reason !== 'pre-restore') {
        const pr = await pruneSeries(res.series, t).catch((e) => ({ error: e }));
        if (pr.error) log(`prune failed: ${pr.error.message}`);
        const space = await diskSpace(destPath);
        if (space?.total) {
          const cap = await enforceCap(destPath, Math.floor(space.total * capPercent / 100)).catch((e) => ({ error: e }));
          if (cap.error) log(`size cap check failed: ${cap.error.message}`);
          st.overCap = !!cap.overCap;
        }
      }
      await saveState();
      return res;
    } catch (e) {
      Object.assign(st, { lastAttemptAt: t, lastCode: e.code ?? 'error', lastCodeAt: t, lastError: String(e.message ?? e).slice(0, 300) });
      await saveState();
      log(`backup of ${root} failed: ${e.stack ?? e}`);
      throw e;
    }
  }

  // ── schedule ──
  async function tick() {
    if (closed) return;
    await ready();
    if (configError || !config?.enabled) return;
    const t = now();
    for (const [root, v] of Object.entries(config.vaults)) {
      if (!v.enabled) continue;
      const st = state.vaults[root] ?? {};
      // A missing destination doesn't count as an attempt: the moment the disk is back, the backup runs.
      const due = !st.lastAttemptAt || t - st.lastAttemptAt >= config.intervalMinutes * 60_000 || st.lastCode === 'dest-missing';
      if (due && !(running?.root === root) && !queue.some((q) => q.root === root)) enqueue(root, 'auto').catch(() => {});
    }
    cleanStaging().catch(() => {});
  }
  if (schedule) {
    setTimeout(() => void tick(), 45_000).unref?.();
    timer = setInterval(() => void tick(), TICK_MS);
    timer.unref?.();
  }

  async function cleanStaging() {
    for (const root of [stagingRoot, previewRoot]) {
      let kids = [];
      try { kids = await fsp.readdir(root); } catch { continue; }
      for (const k of kids) {
        const p = path.join(root, k);
        const at = activeStage.get(k);
        if (at && now() - at < DAY) continue;
        activeStage.delete(k);
        const st = await fsp.stat(p).catch(() => null);
        if (st && now() - st.mtimeMs > STAGE_TTL) await fsp.rm(p, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  // ── API used by the routes ──
  const needConfig = () => {
    if (configError) throw new BackupError('config-unreadable');
    if (!config) throw new BackupError('not-set-up');
  };
  const publicConfig = () => config && { enabled: config.enabled, dest: config.dest, destAuto: config.destAuto, defaultDest: config.defaultDest, intervalMinutes: config.intervalMinutes, capPercent: config.capPercent };

  async function status({ vaults, locale } = {}) {
    await ready();
    await mergeVaults(vaults, locale);
    const out = { ok: true, configError, config: publicConfig(), running: running && { ...running }, queued: queue.map((q) => ({ root: q.root, reason: q.reason })), destMissingSince: state.destMissingSince ?? null };
    if (!config) return { ...out, vaults: [], others: [] };
    // Looking must not create anything: the default folder is made by the first backup, not by opening the page.
    const dest = await checkDest(config.dest, roots(), { autoCreate: false });
    const willCreate = !dest.ok && dest.code === 'dest-missing' && config.destAuto;
    const near = dest.ok ? config.dest : willCreate ? path.dirname(config.dest) : null;
    const space = near ? await diskSpace(near) : null;
    const display = within(config.dest, home) ? `~${config.dest.slice(path.resolve(home).length) || ''}` : config.dest;
    out.dest = { path: config.dest, display, ok: dest.ok, code: dest.ok ? null : willCreate ? 'will-create' : dest.code, free: space?.free ?? null, total: space?.total ?? null };
    const seriesInfo = new Map();
    if (dest.ok) {
      const { series } = await listSeries(config.dest).catch(() => ({ series: [] }));
      for (const s of series) {
        const l = await listSnapshots(s.dir).catch(() => null);
        const latest = l?.snaps.at(-1);
        seriesInfo.set(s.name, { key: s.name, vault: s.vault, count: l?.snaps.length ?? 0, broken: l?.broken.length ?? 0, latest: latest ? { id: latest.id, createdAt: latest.createdAt, reason: latest.reason } : null });
      }
    }
    const destDev = near ? (await fsp.stat(near).catch(() => null))?.dev ?? null : null;
    out.vaults = [];
    for (const [root, v] of Object.entries(config.vaults)) {
      const s = [...seriesInfo.values()].find((x) => samePath(x.vault.root, root));
      if (s) seriesInfo.delete(s.key);
      const rs = await fsp.stat(root).catch(() => null);
      out.vaults.push({
        root, name: v.name, enabled: v.enabled, cloud: !!v.cloud, missing: !rs,
        sameDisk: destDev != null && rs ? rs.dev === destDev : false,
        series: s ?? null, state: state.vaults[root] ?? {},
      });
    }
    out.others = [...seriesInfo.values()];
    // One reminder a day once the destination has been away for 3 days, or the disk is too full to back up.
    const t = now();
    const quiet = (k) => !state.notifiedAt?.[k] || t - state.notifiedAt[k] > DAY;
    if (config.enabled && state.destMissingSince && t - state.destMissingSince > 3 * DAY && quiet('dest-missing')) out.notice = { key: 'dest-missing', days: Math.floor((t - state.destMissingSince) / DAY) };
    else if (config.enabled && Object.values(state.vaults).some((s) => s.lastCode === 'disk-low') && quiet('disk-low')) out.notice = { key: 'disk-low' };
    return out;
  }

  async function notified({ key }) {
    await ready();
    if (key !== 'dest-missing' && key !== 'disk-low') throw new BackupError('bad-request');
    (state.notifiedAt ??= {})[key] = now();
    await saveState();
    return { ok: true };
  }

  const patchConfig = (patch = {}) => configLocked(() => patchConfigNow(patch));
  async function patchConfigNow(patch) {
    await ready(); needConfig();
    const next = { ...config, vaults: { ...config.vaults } };
    if ('enabled' in patch) next.enabled = patch.enabled === true;
    if ('intervalMinutes' in patch) { if (!INTERVALS.includes(patch.intervalMinutes)) throw new BackupError('bad-request', 'interval'); next.intervalMinutes = patch.intervalMinutes; }
    if ('capPercent' in patch) { const n = patch.capPercent; if (!Number.isInteger(n) || n < 5 || n > 90) throw new BackupError('bad-request', 'cap'); next.capPercent = n; }
    if (patch.vault && typeof patch.vault.root === 'string') {
      const key = vaultKey(patch.vault.root);
      if (!next.vaults[key]) throw new BackupError('vault-unknown');
      next.vaults[key] = { ...next.vaults[key], enabled: patch.vault.enabled === true };
    }
    if (patch.resetDest === true) { next.dest = next.defaultDest; next.destAuto = true; }
    else if ('dest' in patch) {
      if (typeof patch.dest !== 'string' || !path.isAbsolute(patch.dest)) throw new BackupError('dest-invalid');
      let d = path.resolve(patch.dest);
      // A folder picked in the system dialog (often a disk's root): the backups go into a subfolder named for them,
      // unless the pick already is that folder. Only the subfolder itself is created, inside a folder that exists.
      if (typeof patch.subfolder === 'string' && patch.subfolder.trim()) {
        const sub = safeName(patch.subfolder.trim(), 'Forsion Backups');
        if (path.basename(d) !== sub) {
          const parent = await fsp.stat(d).catch(() => null);
          if (!parent?.isDirectory()) throw new BackupError('dest-missing');
          // Check the folder that would be made, before making it: a pick inside a vault must not leave a stray folder
          // in it, and picking the folder that holds a vault is fine (the subfolder sits next to the vault).
          const hit = await overlapVault(path.join(d, sub), Object.keys(next.vaults));
          if (hit) throw new BackupError('dest-overlaps-vault', 'dest-overlaps-vault', { vault: hit });
          d = path.join(d, sub);
          await fsp.mkdir(d).catch((e) => { if (e.code !== 'EEXIST') throw new BackupError('dest-unwritable', e.code); });
        }
      }
      const c = await checkDest(d, Object.keys(next.vaults), { autoCreate: false });
      if (!c.ok) throw new BackupError(c.code, c.code, { vault: c.vault });
      next.dest = d; next.destAuto = samePath(d, next.defaultDest);
    }
    await saveConfig(next);
    config = next;
    if (patch.dest || patch.resetDest) { state.destMissingSince = null; await saveState(); }
    return { ok: true, config: publicConfig() };
  }

  /** Set an unreadable config.json aside (kept as config.json.broken-<time>) and start from defaults. */
  const resetConfig = (o = {}) => configLocked(() => resetConfigNow(o));
  async function resetConfigNow({ locale } = {}) {
    await ready();
    if (!configError) return { ok: true, config: publicConfig() };
    await fsp.rename(configFile, `${configFile}.broken-${Date.now()}`).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    const dest = defaultDest(locale, home);
    const fresh = { version: 1, enabled: true, dest, destAuto: true, defaultDest: dest, intervalMinutes: 60, capPercent: 20, vaults: {} };
    configError = null; config = null;
    await saveConfig(fresh);
    config = fresh;
    return { ok: true, config: publicConfig() };
  }

  async function run({ root } = {}) {
    await ready(); needConfig();
    const targets = root ? [vaultKey(root)] : Object.entries(config.vaults).filter(([, v]) => v.enabled).map(([r]) => r);
    for (const r of targets) if (!config.vaults[r]) throw new BackupError('vault-unknown');
    for (const r of targets) enqueue(r, 'manual').catch(() => {});
    return { ok: true, queued: targets.length };
  }

  async function list({ series }) {
    await ready(); needConfig();
    const s = await seriesByKey(series);
    const l = await listSnapshots(s.dir);
    return { ok: true, vault: s.vault, snapshots: l.snaps.map(({ dir, ...x }) => x).reverse(), broken: l.broken };
  }

  async function manifestOf(series, id) {
    if (!ID_RE.test(String(id))) throw new BackupError('bad-request', 'Bad id');
    const s = await seriesByKey(series);
    return { s, m: await readManifest(s.dir, id) };
  }
  /** In-place restore is offered only for a vault this computer has, at the path the snapshot came from. */
  const liveRoot = async (m) => {
    const key = Object.keys(config.vaults).find((r) => samePath(r, m.vault.root));
    if (!key) return null;
    return (await fsp.stat(key).catch(() => null))?.isDirectory() ? key : null;
  };

  async function snapshot({ series, id }) {
    await ready(); needConfig();
    const { m } = await manifestOf(series, id);
    const root = await liveRoot(m);
    const files = [...m.files].slice(0, 20000).map(([rel, f]) => ({ rel, size: f.size, mtimeMs: f.mtimeMs }));
    const base = { ok: true, id: m.id, createdAt: m.createdAt, reason: m.reason, vault: m.vault, stats: m.stats, live: !!root, files, fileCount: m.files.size };
    if (!root) return base;
    return { ...base, diff: await diffWithCurrent(m, root, { signal: controller.signal }) };
  }

  async function preview({ series, id, rel }) {
    await ready(); needConfig();
    if (!safeRel(rel)) throw new BackupError('bad-request', 'Bad path');
    const { m } = await manifestOf(series, id);
    const f = m.files.get(rel);
    if (!f) throw new BackupError('not-in-snapshot', rel);
    const file = path.join(m.contentDir, ...rel.split('/'));
    if (IMAGE_EXT.test(rel) && f.size <= 32 * 1024 ** 2) {
      const name = `${crypto.createHash('sha1').update(`${series}\n${id}\n${rel}`).digest('hex').slice(0, 16)}${path.extname(rel).toLowerCase()}`;
      await fsp.mkdir(previewRoot, { recursive: true });
      await fsp.copyFile(file, path.join(previewRoot, name));
      await fsp.chmod(path.join(previewRoot, name), 0o644).catch(() => {});
      return { ok: true, kind: 'image', path: `cache/preview/${name}`, size: f.size };
    }
    if (TEXT_EXT.test(rel) && f.size <= PREVIEW_TEXT_MAX) {
      const text = await fsp.readFile(file, 'utf8');
      let current = null;
      const root = await liveRoot(m);
      if (root) {
        const p = path.join(root, ...rel.split('/'));
        const st = await fsp.stat(p).catch(() => null);
        if (st?.isFile() && st.size <= PREVIEW_TEXT_MAX) current = await fsp.readFile(p, 'utf8').catch(() => null);
      }
      return { ok: true, kind: 'text', text, current, size: f.size };
    }
    return { ok: true, kind: 'binary', size: f.size };
  }

  async function stage({ series, id, rels }) {
    await ready(); needConfig();
    if (!Array.isArray(rels) || !rels.length || rels.length > 5000) throw new BackupError('bad-request', 'rels');
    const { m } = await manifestOf(series, id);
    if (!(await liveRoot(m))) throw new BackupError('not-live');
    await cleanStaging().catch(() => {});
    const token = crypto.randomBytes(8).toString('hex');
    activeStage.set(token, now());
    // Staged under numbers, not vault paths: whatever characters a note's path has, the plugin-data path stays plain.
    const files = await stageFiles(m, rels, path.join(stagingRoot, token), { nameOf: (_rel, i) => String(i) });
    return { ok: true, token, files: files.map((f) => ({ rel: f.rel, size: f.size, sha256: f.sha256, ...(f.tooLarge ? { tooLarge: true, path: null } : { path: `cache/staging/${token}/${f.name}` }) })) };
  }
  async function unstage({ token }) {
    if (typeof token !== 'string' || !/^[0-9a-f]{16}$/.test(token)) throw new BackupError('bad-request');
    activeStage.delete(token);
    await fsp.rm(path.join(stagingRoot, token), { recursive: true, force: true });
    return { ok: true };
  }

  /** Before any in-place restore: a full snapshot of the vault as it is now. The restore must not go ahead if this fails. */
  async function preRestore({ series, rels }) {
    await ready(); needConfig();
    if (!Array.isArray(rels) || !rels.length || rels.length > 5000 || !rels.every(safeRel)) throw new BackupError('bad-request', 'rels');
    const s = await seriesByKey(series);
    const root = Object.keys(config.vaults).find((r) => samePath(r, s.vault.root));
    if (!root) throw new BackupError('not-live');
    const res = await enqueue(root, 'pre-restore');
    if (!res?.id) throw new BackupError('pre-restore-failed', res?.skipped ?? 'no snapshot');
    // Every file the restore is about to overwrite or move to the trash must be in it, copied whole and still.
    const m = await readManifest(res.series, res.id);
    const skipped = new Set((m.stats?.skipped ?? []).map((x) => x.rel));
    const gaps = [];
    for (const rel of rels) {
      const st = await fsp.lstat(path.join(root, ...rel.split('/'))).catch((e) => (e.code === 'ENOENT' || e.code === 'ENOTDIR' ? null : e));
      if (st instanceof Error) { gaps.push(rel); continue; }
      if (!st) continue; // nothing there now: nothing to keep
      const f = m.files.get(rel);
      if (!st.isFile() || !f || f.unstable || skipped.has(rel) || !f.sha256) { gaps.push(rel); continue; }
      // Changed since it was saved? Then the saved copy is not what the restore would overwrite.
      const liveSha = await sha256File(path.join(root, ...rel.split("/")), controller.signal).catch(() => null);
      if (liveSha !== f.sha256) gaps.push(rel);
    }
    if (gaps.length || (m.stats?.skippedCount ?? 0) > (m.stats?.skipped?.length ?? 0)) {
      throw new BackupError('pre-restore-failed', `not saved: ${gaps.slice(0, 5).join(', ') || 'some files'}`, { gaps: gaps.slice(0, 50) });
    }
    return { ok: true, id: res.id };
  }

  /** Restore a snapshot (or some of its files) as a new folder next to the vault it came from. */
  async function restoreFolder({ series, id, name, rels }) {
    await ready(); needConfig();
    const { m } = await manifestOf(series, id);
    let mm = m;
    if (rels !== undefined && rels !== null) {
      // Exactly the files asked for: a path that isn't in this snapshot is a mistake, not something to drop quietly.
      if (!Array.isArray(rels) || !rels.length || rels.length > 20000 || !rels.every((r) => safeRel(r) && m.files.has(r))) throw new BackupError('bad-request', 'rels');
      const want = new Set(rels);
      const files = new Map([...m.files].filter(([rel]) => want.has(rel)));
      const dirs = [...new Set([...files.keys()].flatMap((rel) => rel.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/'))))];
      mm = { ...m, files, dirs, symlinks: new Map() };
    }
    const parentOfVault = path.dirname(m.vault.root);
    const parent = (await fsp.stat(parentOfVault).catch(() => null))?.isDirectory() ? parentOfVault : home;
    if (config.dest && within(parent, config.dest)) throw new BackupError('target-in-dest');
    const fallback = `${safeName(m.vault.name)} (${m.id})`;
    const out = await restoreToFolder(mm, parent, typeof name === 'string' && name.trim() ? name : fallback, { signal: controller.signal });
    revealable.add(out);
    return { ok: true, path: out };
  }

  /** Show a backup or restored folder in Finder / Explorer. Only paths inside the destination or made by a restore. */
  async function reveal({ target, series, id, dest } = {}) {
    await ready(); needConfig();
    if (dest === true) target = config.dest;
    else if (series) { const s = await seriesByKey(series); target = id && ID_RE.test(String(id)) ? path.join(s.dir, id) : s.dir; }
    if (typeof target !== 'string' || !path.isAbsolute(target)) throw new BackupError('bad-request');
    if (!(await fsp.stat(target).catch(() => null))) throw new BackupError('dest-missing');
    if (!within(target, config.dest) && ![...revealable].some((p) => samePath(p, target))) throw new BackupError('bad-request', 'Not a backup path');
    const [cmd, args] = process.platform === 'darwin' ? ['open', ['-R', target]]
      : process.platform === 'win32' ? ['explorer.exe', [`/select,${target}`]]
        : ['xdg-open', [path.dirname(target)]];
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    return { ok: true };
  }

  function close() {
    closed = true;
    controller.abort();
    if (timer) clearInterval(timer);
    timer = null;
    for (const q of queue.splice(0)) q.reject(new BackupError('closed'));
  }

  return { ready, status, notified, patchConfig, resetConfig, run, list, snapshot, preview, stage, unstage, preRestore, restoreFolder, reveal, tick, close, get running() { return running; }, get queue() { return queue; } };
}
