// Local backup core: scan a vault, write a time-point snapshot, prune old ones, read and restore them.
// No plugin context here, so tests/ can drive it against temporary folders.
//
// On disk (the destination folder the user picked, default ~/Forsion 备份):
//   <dest>/<vault name>/series.json                         which vault this series belongs to
//   <dest>/<vault name>/2026-11-27 14-00-00/backup.json     manifest (written last)
//   <dest>/<vault name>/2026-11-27 14-00-00/<vault name>/   the vault as it was, browsable in Finder / Explorer
// A snapshot is written into `.writing-<random>` (with a marker file) and renamed into place only when complete,
// so a folder with a valid backup.json is always a whole snapshot. Unchanged files are hard links to the previous
// snapshot; changed files are copied (cloned where the file system can). We only ever delete folders we can
// recognise as ours: a valid backup.json with our format and plugin id, or a marked `.writing-` folder.
import { promises as fsp, constants as FS, createReadStream } from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const FORMAT = 'forsion-local-backup';
export const PLUGIN_ID = 'local-backup';
export const VERSION = 1;
export const MANIFEST = 'backup.json';
export const SERIES = 'series.json';
const WRITING_MARK = '.forsion-backup-writing';
const DELETING_MARK = '.forsion-backup-deleting';
const LOCK = '.forsion-backup.lock';
export const ID_RE = /^\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}(?: \(\d{1,3}\))?$/;
const WIN = process.platform === 'win32';
const FOLD_CASE = WIN || process.platform === 'darwin';
const HOUR = 3600_000;
export const DAY = 24 * HOUR;
const GiB = 1024 ** 3;

export class BackupError extends Error {
  constructor(code, message, extra) { super(message ?? code); this.code = code; if (extra) Object.assign(this, extra); }
}

// ── What is not backed up ────────────────────────────────────────────────────────────────────────────────────
// The vault trash and the sync trash (already deleted things), git internals, the temp / lock files of atomic
// writes in flight (same patterns Extend's sync ignores), and OS litter. Everything else, dot folders included
// (.amadeus holds the attachments), is the user's data.
const IGNORED_DIRS = new Set(['.trash', '.sync-trash', '.git']);
const IGNORED_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', 'icon\r']);
const TEMP_RE = /\.tmp-\d+-\d+-\d+$/;
const LOCK_RE = /^\..+\.lock$/;
export function ignored(name, isDir) {
  const lower = name.toLowerCase();
  if (isDir) return IGNORED_DIRS.has(lower);
  return IGNORED_FILES.has(lower) || TEMP_RE.test(name) || LOCK_RE.test(name);
}

// ── Small helpers ────────────────────────────────────────────────────────────────────────────────────────────
const fold = (p) => (FOLD_CASE ? p.toLowerCase() : p);
export function samePath(a, b) { return typeof a === 'string' && typeof b === 'string' && fold(path.resolve(a)) === fold(path.resolve(b)); }
/** a is b or inside b. */
export function within(a, b) {
  const rel = path.relative(fold(path.resolve(b)), fold(path.resolve(a)));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
const real = (p) => fsp.realpath(p).catch(() => path.resolve(p));
const rand = () => crypto.randomBytes(6).toString('hex');
const notFound = (e) => e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');

/** A vault-relative path from a manifest or a request: `/`-separated, no empty / `.` / `..` segments. */
export function safeRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 4096 || rel.includes('\0') || (WIN && rel.includes('\\'))) return false;
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return false;
  return rel.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}
const abs = (root, rel) => path.join(root, ...rel.split('/'));

/** A folder name that is safe on every platform; stable for the same input. */
export function safeName(name, fallback = 'Vault') {
  let s = String(name ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_').replace(/^[\s.]+|[\s.]+$/g, '');
  if (s.length > 80) s = s.slice(0, 80).replace(/[\s.]+$/g, '');
  if (!s) s = fallback;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = `_${s}`;
  return s;
}
const pad = (n) => String(n).padStart(2, '0');
/** Snapshot folder name, local time: `2026-11-27 14-00-00`. */
export function formatId(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

/** Read JSON: `{ missing: true }` when the file does not exist, `{ value }` when it parses. Any other failure
 *  (permission, I/O, half-written, not JSON) throws `unreadable`: a read that failed is not an absent file. */
export async function readJson(file) {
  let text;
  try {
    // Never follow a link: a backup.json or series.json pointing elsewhere must not make a folder look like ours.
    const st = await fsp.lstat(file);
    if (!st.isFile()) throw new BackupError('unreadable', `${path.basename(file)} is not a regular file`, { corrupt: true });
    text = await fsp.readFile(file, 'utf8');
  } catch (e) {
    if (e instanceof BackupError) throw e;
    if (notFound(e)) return { missing: true };
    throw new BackupError('unreadable', `${path.basename(file)}: ${e.code ?? e.message}`, { cause: e });
  }
  try { return { value: JSON.parse(text) }; } catch (e) {
    throw new BackupError('unreadable', `${path.basename(file)} is not valid JSON`, { cause: e, corrupt: true });
  }
}
/** Atomic JSON write: temp file in the same folder, flushed, then renamed over the target. */
export async function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${rand()}`;
  const fh = await fsp.open(tmp, 'w');
  try {
    await fh.writeFile(JSON.stringify(value, null, 1));
    await fh.sync().catch((e) => { if (!['EINVAL', 'ENOTSUP', 'EPERM'].includes(e.code)) throw e; });
  } catch (e) { await fh.close().catch(() => {}); await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
  await fh.close();
  try { await fsp.rename(tmp, file); } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
  await syncDir(path.dirname(file));
}
/** Flush a folder's entries (POSIX); best effort, a no-op where folders can't be opened for syncing. */
export async function syncDir(dir) {
  if (WIN) return;
  let fh;
  try { fh = await fsp.open(dir, 'r'); await fh.sync(); } catch { /* best effort */ } finally { await fh?.close().catch(() => {}); }
}
/** Create `file` only if it does not exist (atomic: link fails on an existing target). False when it existed. */
async function writeJsonExclusive(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${rand()}`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 1), { flag: 'wx' });
  try { await fsp.link(tmp, file); return true; } catch (e) {
    if (e.code === 'EEXIST') return false;
    if (!NO_LINKS.has(e.code)) throw e;
    // exFAT / FAT / some shares have no hard links: claim with a rename unless something is already there. The caller
    // reads the claim back and only takes the folder if it names the same vault.
    if (await fsp.lstat(file).then(() => true, (x) => (notFound(x) ? false : Promise.reject(x)))) return false;
    await fsp.rename(tmp, file);
    return true;
  } finally { await fsp.rm(tmp, { force: true }); }
}
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'ENOSYS', 'EXDEV', 'EINVAL']);
/** The vault (from `vaultRoots`) that `dest` would sit inside or hold, for a `dest` that may not exist yet: compared
 *  through the real path of its nearest existing parent. Null when it overlaps none. */
export async function overlapVault(dest, vaultRoots = []) {
  let base = path.resolve(dest);
  const rest = [];
  let destReal = null;
  for (;;) {
    try { destReal = path.join(await fsp.realpath(base), ...rest.slice().reverse()); break; } catch (e) {
      if (!notFound(e)) throw e;
      const up = path.dirname(base);
      if (up === base) { destReal = path.resolve(dest); break; }
      rest.push(path.basename(base)); base = up;
    }
  }
  for (const root of vaultRoots) { const r = await real(root); if (within(destReal, r) || within(r, destReal)) return root; }
  return null;
}
const isRealDir = async (p) => { try { return (await fsp.lstat(p)).isDirectory(); } catch (e) { if (notFound(e)) return null; throw e; } };

export function sha256File(file, signal) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = createReadStream(file, signal ? { signal } : undefined);
    s.on('data', (c) => h.update(c));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

// ── Scanning a vault ─────────────────────────────────────────────────────────────────────────────────────────
/** Walk a vault. Symlinks are recorded, never followed; sockets and devices are skipped. A folder or file that
 *  cannot be read lands in `skipped` (the rest is still backed up); the vault root itself failing throws. */
export async function scan(root, { exclude = [], signal } = {}) {
  const st = await fsp.stat(root).catch((e) => { throw new BackupError(notFound(e) ? 'vault-missing' : 'vault-unreadable', e.code, { cause: e }); });
  if (!st.isDirectory()) throw new BackupError('vault-missing', 'not a folder');
  const excluded = await Promise.all(exclude.filter(Boolean).map(real));
  const files = new Map(), dirs = [], symlinks = new Map(), skipped = [];
  async function walk(dir, rel) {
    signal?.throwIfAborted();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) {
      if (!rel) throw new BackupError('vault-unreadable', e.code, { cause: e });
      if (!notFound(e)) skipped.push({ rel, code: e.code ?? 'EIO' });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of entries) {
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      const child = path.join(dir, d.name);
      if (d.isSymbolicLink()) {
        try { symlinks.set(childRel, await fsp.readlink(child)); } catch (e) { if (!notFound(e)) skipped.push({ rel: childRel, code: e.code ?? 'EIO' }); }
      } else if (d.isDirectory()) {
        if (ignored(d.name, true)) continue;
        if (excluded.length) { const r = await real(child); if (excluded.some((x) => samePath(x, r))) continue; }
        dirs.push(childRel);
        await walk(child, childRel);
      } else if (d.isFile()) {
        if (ignored(d.name, false)) continue;
        try {
          const s = await fsp.lstat(child);
          files.set(childRel, { size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, mode: s.mode & 0o777 });
        } catch (e) { if (!notFound(e)) skipped.push({ rel: childRel, code: e.code ?? 'EIO' }); }
      }
    }
  }
  await walk(root, '');
  return { files, dirs, symlinks, skipped };
}

// ── Destination and series ───────────────────────────────────────────────────────────────────────────────────
/** Check the destination before writing. It is created only when `autoCreate` (the default folder in the home
 *  folder) and its parent exists: a folder on an external disk that is not plugged in must not be recreated on the
 *  internal disk. It must not overlap any vault, in either direction. */
export async function checkDest(dest, vaultRoots = [], { autoCreate = false } = {}) {
  if (typeof dest !== 'string' || !path.isAbsolute(dest)) return { ok: false, code: 'dest-invalid' };
  let st = await fsp.stat(dest).catch((e) => (notFound(e) ? null : e));
  if (st instanceof Error) return { ok: false, code: 'dest-unreadable', detail: st.code };
  if (!st) {
    if (!autoCreate) return { ok: false, code: 'dest-missing' };
    try { await fsp.mkdir(dest); } catch (e) { if (e.code !== 'EEXIST') return { ok: false, code: notFound(e) ? 'dest-missing' : 'dest-unwritable', detail: e.code }; }
    st = await fsp.stat(dest);
  }
  if (!st.isDirectory()) return { ok: false, code: 'dest-not-folder' };
  const destReal = await real(dest);
  for (const root of vaultRoots) {
    const r = await real(root);
    if (within(destReal, r) || within(r, destReal)) return { ok: false, code: 'dest-overlaps-vault', vault: root };
  }
  try { await fsp.access(dest, FS.W_OK); } catch (e) { return { ok: false, code: 'dest-unwritable', detail: e.code }; }
  return { ok: true, real: destReal, dev: st.dev };
}

/** Free and total bytes of the disk holding `dir`; null when the platform can't tell. */
export async function diskSpace(dir) {
  try { const s = await fsp.statfs(dir); return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch { return null; }
}
/** Bytes we keep free on the destination disk: 10% of it, at most 5 GiB. */
export const reserveOf = (total) => Math.min(5 * GiB, Math.floor((total || 0) * 0.1));

const rootKey = (root) => crypto.createHash('sha1').update(fold(path.resolve(root))).digest('hex').slice(0, 6);
const ourSeries = (v) => v && v.format === FORMAT && v.pluginId === PLUGIN_ID && typeof v.vault?.root === 'string';

/** The folder holding one vault's snapshots: `<dest>/<vault name>`, or `<vault name> (<hash>)` when another vault
 *  (or a folder that isn't ours) already has the name. A series.json we cannot read stops here: we don't guess. */
export async function seriesDir(dest, vault, { create = false } = {}) {
  const base = safeName(vault.name || path.basename(vault.root));
  for (const name of [base, `${base} (${rootKey(vault.root)})`]) {
    const dir = path.join(dest, name);
    const kind = await isRealDir(dir).catch((e) => { throw new BackupError('dest-unreadable', e.code, { cause: e }); });
    if (kind === false) continue; // a file or a link with that name: not ours
    const info = kind ? await readJson(path.join(dir, SERIES)) : { missing: true };
    if (info.missing) {
      let kids = null;
      try { kids = await fsp.readdir(dir); } catch (e) { if (!notFound(e)) throw new BackupError('dest-unreadable', e.code, { cause: e }); }
      if (kids && kids.length) continue; // somebody else's folder
      if (!create) return null;
      await fsp.mkdir(dir).catch((e) => { if (e.code !== 'EEXIST') throw e; });
      if (!(await isRealDir(dir))) continue;
      const claim = { format: FORMAT, pluginId: PLUGIN_ID, version: VERSION, vault: { root: path.resolve(vault.root), name: vault.name ?? base }, createdAt: new Date().toISOString() };
      if (await writeJsonExclusive(path.join(dir, SERIES), claim)) return dir;
      // Another process claimed it at the same moment: it is ours only if it names this vault.
      const again = await readJson(path.join(dir, SERIES));
      if (!again.missing && ourSeries(again.value) && samePath(again.value.vault.root, vault.root)) return dir;
      continue;
    }
    if (ourSeries(info.value) && samePath(info.value.vault.root, vault.root)) return dir;
  }
  throw new BackupError('series-name-taken', `No free folder name for ${base}`);
}

/** Every series in a destination (including vaults that have since moved): [{ dir, name, vault }]. */
export async function listSeries(dest) {
  let entries;
  try { entries = await fsp.readdir(dest, { withFileTypes: true }); } catch (e) {
    if (notFound(e)) return { series: [], unreadable: [] };
    throw new BackupError('dest-unreadable', e.code, { cause: e });
  }
  const series = [], unreadable = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const dir = path.join(dest, e.name);
    try {
      const r = await readJson(path.join(dir, SERIES));
      if (!r.missing && ourSeries(r.value)) series.push({ dir, name: e.name, vault: r.value.vault });
    } catch { unreadable.push(e.name); }
  }
  return { series, unreadable };
}

// ── Locking ──────────────────────────────────────────────────────────────────────────────────────────────────
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
/** One writer per series across processes (an installed app and a dev build can share a destination). The lock
 *  carries a token: release removes it only while it is still ours, and a stale lock is taken over by renaming it
 *  aside first (only one process wins the rename) and checking it is the stale one that was judged. A lock held by a
 *  live process on this computer is never taken; one from another computer counts as stale after 2 hours without a
 *  heartbeat (`beat()` refreshes it). */
export async function acquireLock(dir) {
  const file = path.join(dir, LOCK);
  const token = `${rand()}${rand()}`;
  const readLock = async (p) => { try { return JSON.parse(await fsp.readFile(p, 'utf8')); } catch { return null; } };
  for (let i = 0; i < 3; i++) {
    try {
      const fh = await fsp.open(file, 'wx');
      try { await fh.writeFile(JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now(), token })); } finally { await fh.close(); }
      return {
        token,
        beat: () => fsp.utimes(file, new Date(), new Date()).catch(() => {}),
        release: async () => { const cur = await readLock(file); if (cur?.token === token) await fsp.rm(file, { force: true }); },
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const info = await readLock(file);
      let age;
      try { age = Date.now() - (await fsp.stat(file)).mtimeMs; } catch { continue; }
      const stale = info
        ? (info.host === os.hostname() ? !alive(info.pid) : age > 2 * HOUR)
        : age > 10 * 60_000; // unreadable: only once it has sat there for a while
      if (!stale) throw new BackupError('busy', 'Another backup is writing to this folder');
      const aside = `${file}.stale-${rand()}`;
      try { await fsp.rename(file, aside); } catch { continue; } // another process took it over first
      const moved = await readLock(aside);
      if (info && moved?.token !== info.token) {
        // What we moved is a fresh lock someone took in between: give it back and stand aside.
        await fsp.link(aside, file).catch(() => {});
        await fsp.rm(aside, { force: true });
        throw new BackupError('busy', 'Another backup is writing to this folder');
      }
      await fsp.rm(aside, { force: true });
    }
  }
  throw new BackupError('busy', 'Another backup is writing to this folder');
}

// ── Reading snapshots ────────────────────────────────────────────────────────────────────────────────────────
export function validManifest(m, id) {
  return !!m && m.format === FORMAT && m.pluginId === PLUGIN_ID && m.version === VERSION && m.id === id &&
    typeof m.content === 'string' && safeRel(m.content) && !m.content.includes('/') &&
    typeof m.createdAt === 'string' && typeof m.finishedAt === 'string' && m.files && typeof m.files === 'object' && !Array.isArray(m.files);
}
const summaryCache = new Map(); // `${file}|${mtime}|${size}` → summary (manifests never change once written)
const summarize = (m) => ({ id: m.id, createdAt: m.createdAt, finishedAt: m.finishedAt, reason: m.reason, vault: m.vault, content: m.content, stats: m.stats, hardlinks: !!m.hardlinks });

/** Snapshots in a series, oldest first, as summaries (no file list). Folders that are not ours are ignored;
 *  folders that look like snapshots but whose manifest is missing or broken come back in `broken` (never deleted).
 *  `unreadable` = a manifest that failed to read (I/O, permission): callers must not delete anything then. */
export async function listSnapshots(dir, { fresh = false } = {}) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) {
    if (notFound(e)) return { snaps: [], broken: [], writing: [], deleting: [], unreadable: false };
    throw new BackupError('dest-unreadable', e.code, { cause: e });
  }
  const snaps = [], broken = [], writing = [], deleting = [];
  let unreadable = false;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith('.writing-')) { writing.push(e.name); continue; }
    if (e.name.startsWith('.deleting-')) { deleting.push(e.name); continue; }
    if (!ID_RE.test(e.name)) continue;
    const file = path.join(dir, e.name, MANIFEST);
    let st;
    try { st = await fsp.stat(file); } catch (err) {
      if (notFound(err)) { broken.push({ id: e.name, code: 'no-manifest' }); } else { unreadable = true; broken.push({ id: e.name, code: 'unreadable' }); }
      continue;
    }
    const key = `${file}|${st.mtimeMs}|${st.size}`;
    let sum = fresh ? null : summaryCache.get(key);
    if (!sum) {
      try {
        const r = await readJson(file);
        if (r.missing || !validManifest(r.value, e.name)) { broken.push({ id: e.name, code: r.missing ? 'no-manifest' : 'unrecognized' }); continue; }
        sum = summarize(r.value);
        if (summaryCache.size > 2000) summaryCache.clear();
        summaryCache.set(key, sum);
      } catch (err) {
        if (err.corrupt) broken.push({ id: e.name, code: 'unrecognized' }); else { unreadable = true; broken.push({ id: e.name, code: 'unreadable' }); }
        continue;
      }
    }
    snaps.push({ ...sum, dir: path.join(dir, e.name) });
  }
  snaps.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
  return { snaps, broken, writing, deleting, unreadable };
}

/** The whole manifest of one snapshot, with `files` as a Map (rel → entry). Throws on anything unexpected. */
export async function readManifest(series, id) {
  if (!ID_RE.test(id)) throw new BackupError('bad-request', 'Not a snapshot id');
  const dir = path.join(series, id);
  if (!(await isRealDir(dir))) throw new BackupError('snapshot-unrecognized', id);
  const r = await readJson(path.join(dir, MANIFEST));
  if (r.missing || !validManifest(r.value, id)) throw new BackupError('snapshot-unrecognized', id);
  const m = r.value;
  if (!(await isRealDir(path.join(dir, m.content)))) throw new BackupError('snapshot-unrecognized', id);
  const files = new Map();
  for (const [rel, f] of Object.entries(m.files)) if (safeRel(rel) && f && Number.isFinite(f.size)) files.set(rel, f);
  return { ...m, files, dirs: (m.dirs ?? []).filter(safeRel), symlinks: new Map(Object.entries(m.symlinks ?? {}).filter(([k]) => safeRel(k))), dir, contentDir: path.join(dir, m.content) };
}

// ── Writing a snapshot ───────────────────────────────────────────────────────────────────────────────────────
const linkProbe = new Map();
/** Can this folder hold hard links? (exFAT / FAT / some network shares cannot.) Cached per folder. */
export async function probeHardlinks(dir) {
  if (linkProbe.has(dir)) return linkProbe.get(dir);
  const a = path.join(dir, `.probe-${rand()}`), b = `${a}-l`;
  let ok = false;
  try {
    await fsp.writeFile(a, 'x');
    await fsp.link(a, b);
    ok = (await fsp.lstat(a)).nlink >= 2;
  } catch { ok = false; } finally { await fsp.rm(a, { force: true }); await fsp.rm(b, { force: true }); }
  linkProbe.set(dir, ok);
  return ok;
}

/** Remove what an interrupted run left: marked `.writing-*` folders and `.deleting-*` snapshot folders. Only called
 *  while holding the series lock. */
async function cleanupStale(dir, { writing, deleting }) {
  for (const name of writing) {
    const d = path.join(dir, name);
    const mark = await readJson(path.join(d, WRITING_MARK)).catch(() => null);
    if (mark?.value?.format === FORMAT && mark.value.pluginId === PLUGIN_ID) await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
  }
  for (const name of deleting) {
    // Only folders we marked before renaming them: a user folder that merely has the name is left alone.
    const d = path.join(dir, name);
    const mark = await readJson(path.join(d, DELETING_MARK)).catch(() => null);
    if (ID_RE.test(name.slice('.deleting-'.length)) && mark?.value?.format === FORMAT && mark.value.pluginId === PLUGIN_ID) {
      await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function copyStable(src, dst) {
  let before, after;
  for (let i = 0; i < 3; i++) {
    before = await fsp.lstat(src);
    await fsp.copyFile(src, dst, FS.COPYFILE_FICLONE);
    after = await fsp.lstat(src);
    if (before.size === after.size && before.mtimeMs === after.mtimeMs && before.ino === after.ino && before.ctimeMs === after.ctimeMs) return { stat: after, unstable: false };
  }
  return { stat: after, unstable: true };
}

/**
 * Write one snapshot of `vault` into `dest`. Returns `{ id, stats }`, or `{ skipped }` with:
 *   unchanged        nothing changed since the last snapshot (only when !force)
 *   vault-empty      the vault has no files but the last snapshot had some (auto runs only; a vault that suddenly
 *                    reads as empty is more likely unmounted or evicted than emptied on purpose)
 *   no-hardlinks-daily  the destination can't hold hard links and a full copy was made in the last 24 h (auto)
 * Throws BackupError: vault-missing / vault-unreadable / disk-low / busy / dest-* / series-name-taken.
 */
export async function createSnapshot({ dest, vault, reason = 'auto', force = false, now = Date.now(), signal, onProgress }) {
  const series = await seriesDir(dest, vault, { create: true });
  const lock = await acquireLock(series);
  const beat = setInterval(() => void lock.beat(), 5 * 60_000);
  beat.unref?.();
  let tmp = null;
  try {
    const listing = await listSnapshots(series);
    await cleanupStale(series, listing);
    // The newest snapshot whose manifest reads cleanly is the link base. Anything odd → no base (full copy).
    let base = null;
    for (const s of [...listing.snaps].reverse()) {
      try { base = await readManifest(series, s.id); break; } catch { /* try the one before */ }
    }
    const scanned = await scan(vault.root, { exclude: [dest], signal });
    if (reason === 'auto' && base && scanned.files.size === 0 && base.files.size > 0) return { skipped: 'vault-empty' };
    const hardlinks = await probeHardlinks(series);
    // Plan each file: link to the base copy when the content is the same, otherwise copy.
    const byStat = new Map(); // "size:mtime" → base entries, to recognise renamed / moved files
    if (base) for (const [rel, f] of base.files) { const k = `${f.size}:${f.mtimeMs}`; if (!byStat.has(k)) byStat.set(k, []); byStat.get(k).push(rel); }
    const plan = [];
    let changed = false, needBytes = 0;
    for (const [rel, f] of scanned.files) {
      signal?.throwIfAborted();
      const b = base?.files.get(rel);
      let sha;
      const hash = async () => (sha === undefined ? (sha = await sha256File(abs(vault.root, rel), signal).catch(() => null)) : sha);
      if (b && b.size === f.size && b.mtimeMs === f.mtimeMs) {
        if (b.ctimeMs === f.ctimeMs) { plan.push({ rel, f, from: rel, sha256: b.sha256 }); continue; }
        // Same size and time but something touched it (copied with preserved times, attributes): compare content.
        if ((await hash()) && sha === b.sha256) { plan.push({ rel, f, from: rel, sha256: sha }); continue; }
      }
      changed = true;
      const cands = byStat.get(`${f.size}:${f.mtimeMs}`);
      if (cands) {
        const hit = (await hash()) && cands.find((c) => base.files.get(c).sha256 === sha);
        if (hit) { plan.push({ rel, f, from: hit, sha256: sha }); continue; }
      }
      plan.push({ rel, f, from: null });
      needBytes += f.size;
    }
    if (base && !force) {
      const sameSet = scanned.files.size === base.files.size && [...base.files.keys()].every((k) => scanned.files.has(k));
      const sameDirs = scanned.dirs.length === base.dirs.length && scanned.dirs.every((d, i) => d === base.dirs[i]);
      const sameLinks = scanned.symlinks.size === base.symlinks.size && [...scanned.symlinks].every(([k, v]) => base.symlinks.get(k) === v);
      // Files the base could not read either are not a change worth a new snapshot every hour.
      if (!changed && sameSet && sameDirs && sameLinks) return { skipped: 'unchanged', last: base.id };
    }
    if (reason === 'auto' && !hardlinks && base && now - Date.parse(base.createdAt) < DAY) return { skipped: 'no-hardlinks-daily', last: base.id };
    if (!hardlinks) needBytes = plan.reduce((n, p) => n + p.f.size, 0);
    const space = await diskSpace(series);
    if (space && space.free - needBytes < reserveOf(space.total)) throw new BackupError('disk-low', 'Not enough free space on the backup disk', { need: needBytes, free: space.free });

    const writing = path.join(series, `.writing-${Date.now().toString(36)}-${rand()}`);
    await fsp.mkdir(writing); // a clash throws before `tmp` is set, so the catch below never removes a folder we didn't make
    tmp = writing;
    await writeJsonAtomic(path.join(tmp, WRITING_MARK), { format: FORMAT, pluginId: PLUGIN_ID, pid: process.pid, startedAt: new Date(now).toISOString() });
    const content = safeName(vault.name || path.basename(vault.root));
    const out = path.join(tmp, content);
    await fsp.mkdir(out);
    for (const d of scanned.dirs) await fsp.mkdir(abs(out, d), { recursive: true });
    const files = Object.create(null), skipped = [...scanned.skipped]; // no prototype: a file named __proto__ is a file
    let copied = 0, copiedBytes = 0, linked = 0, bytes = 0, unstable = 0, done = 0;
    for (const p of plan) {
      signal?.throwIfAborted();
      const dst = abs(out, p.rel);
      let entry = null;
      if (p.from && hardlinks) {
        const b = base.files.get(p.from);
        try {
          await fsp.link(abs(base.contentDir, p.from), dst);
          const s = await fsp.lstat(dst);
          if (s.size === b.size) { entry = { size: p.f.size, mtimeMs: p.f.mtimeMs, ctimeMs: p.f.ctimeMs, mode: p.f.mode, sha256: p.sha256 ?? b.sha256, ino: s.ino }; linked++; }
          else await fsp.rm(dst, { force: true }); // the old copy was damaged: take a fresh one
        } catch (e) { await fsp.rm(dst, { force: true }).catch(() => {}); if (e.code === 'ENOSPC') throw new BackupError('disk-low', 'The backup disk is full'); }
      }
      if (!entry) {
        try {
          const { stat, unstable: moving } = await copyStable(abs(vault.root, p.rel), dst);
          const sha = await sha256File(dst, signal);
          const s = await fsp.lstat(dst);
          if (!WIN) await fsp.chmod(dst, 0o444).catch(() => {});
          entry = { size: s.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, mode: p.f.mode, sha256: sha, ino: s.ino };
          if (moving) { entry.unstable = true; unstable++; }
          copied++; copiedBytes += s.size;
        } catch (e) {
          if (e.code === 'ENOSPC') throw new BackupError('disk-low', 'The backup disk is full');
          if (e.name === 'AbortError') throw e;
          if (!notFound(e)) skipped.push({ rel: p.rel, code: e.code ?? 'EIO' });
          continue; // deleted while we were backing up: it simply isn't in this snapshot
        }
      }
      files[p.rel] = entry; bytes += entry.size;
      if (onProgress && ++done % 200 === 0) onProgress({ done, total: plan.length });
    }
    const symlinks = Object.create(null);
    for (const [rel, target] of scanned.symlinks) {
      symlinks[rel] = target;
      await fsp.symlink(target, abs(out, rel)).catch(() => {}); // recorded in the manifest either way
    }
    let id = formatId(now);
    for (let n = 2; await fsp.stat(path.join(series, id)).then(() => true, () => false); n++) {
      if (n > 99) throw new BackupError('busy', 'Too many snapshots in the same second');
      id = `${formatId(now)} (${n})`;
    }
    const manifest = {
      format: FORMAT, version: VERSION, pluginId: PLUGIN_ID, id,
      vault: { root: path.resolve(vault.root), name: vault.name ?? content }, content,
      createdAt: new Date(now).toISOString(), finishedAt: new Date().toISOString(), reason, hardlinks,
      host: { platform: process.platform, hostname: os.hostname() },
      files, dirs: scanned.dirs, symlinks,
      stats: { files: Object.keys(files).length, bytes, copied, copiedBytes, linked, unstable, skipped: skipped.slice(0, 200), skippedCount: skipped.length },
    };
    await writeJsonAtomic(path.join(tmp, MANIFEST), manifest);
    await syncDir(tmp);
    await fsp.rename(tmp, path.join(series, id));
    tmp = null;
    await syncDir(series);
    await fsp.rm(path.join(series, id, WRITING_MARK), { force: true }).catch(() => {});
    return { id, series, stats: manifest.stats };
  } catch (e) {
    if (tmp) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw e;
  } finally {
    clearInterval(beat);
    await lock.release().catch(() => {});
  }
}

// ── Retention ────────────────────────────────────────────────────────────────────────────────────────────────
const hourKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}`; };
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };
const weekKey = (t) => { const d = new Date(t); const m = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)); return dayKey(m.getTime()); };

/** Which snapshots to keep: the newest `keepLatest`; manual and pre-restore ones for 30 days; otherwise the latest
 *  of each hour for a day, of each day for 30 days, of each week for a year. Pure; `snaps` = [{ id, createdAt, reason }]. */
export function planRetention(snaps, now, { keepLatest = 3 } = {}) {
  const sorted = snaps.map((s) => ({ ...s, t: Date.parse(s.createdAt) })).sort((a, b) => b.t - a.t);
  const keep = new Set(sorted.slice(0, keepLatest).map((s) => s.id));
  const buckets = new Set();
  for (const s of sorted) {
    const age = now - s.t;
    if (!Number.isFinite(s.t) || age < 0) { keep.add(s.id); continue; } // odd or future time: leave it be
    if ((s.reason === 'manual' || s.reason === 'pre-restore') && age < 30 * DAY) { keep.add(s.id); continue; }
    const key = age < DAY ? `h${hourKey(s.t)}` : age < 30 * DAY ? `d${dayKey(s.t)}` : age < 365 * DAY ? `w${weekKey(s.t)}` : null;
    if (key && !buckets.has(key)) { buckets.add(key); keep.add(s.id); }
  }
  return { keep, drop: sorted.filter((s) => !keep.has(s.id)).map((s) => s.id).reverse() };
}

/** Disk use of snapshots, counting each stored file once however many snapshots link to it.
 *  `series` = [{ dir, snaps: [{ id, createdAt }] }]; reads the manifests (inode numbers are recorded there). */
export async function usageModel(seriesList) {
  const refs = new Map(); // ino → { size, n }
  const owned = new Map(); // `${dir}|${id}` → inos
  for (const s of seriesList) {
    for (const snap of s.snaps) {
      const m = await readManifest(s.dir, snap.id); // throws → caller skips the cap check
      // A snapshot holds each inode once, however many of its paths point at it (renamed copies are linked too).
      const mine = new Map(); // key → size
      for (const [rel, f] of m.files) { const k = f.ino != null ? `i${f.ino}` : `${s.dir}|${snap.id}|${rel}`; if (!mine.has(k)) mine.set(k, f.size); }
      for (const [k, size] of mine) {
        const r = refs.get(k);
        if (r) r.n++; else refs.set(k, { size, n: 1 });
      }
      owned.set(`${s.dir}|${snap.id}`, [...mine.keys()]);
    }
  }
  let total = 0;
  for (const r of refs.values()) total += r.size;
  return {
    get total() { return total; },
    /** Bytes deleting this snapshot would free right now (files no other snapshot links to). */
    wouldFree(dir, id) {
      let freed = 0;
      for (const k of owned.get(`${dir}|${id}`) ?? []) { const r = refs.get(k); if (r && r.n === 1) freed += r.size; }
      return freed;
    },
    /** Bytes freed by deleting this snapshot now; applies the deletion to the model. */
    drop(dir, id) {
      let freed = 0;
      for (const k of owned.get(`${dir}|${id}`) ?? []) { const r = refs.get(k); if (r && --r.n === 0) { freed += r.size; refs.delete(k); } }
      owned.delete(`${dir}|${id}`);
      total -= freed;
      return freed;
    },
  };
}

/** Delete one snapshot. Re-checks the manifest right before; renames to `.deleting-<id>` first so a half-deleted
 *  folder never looks like a snapshot. Caller holds the series lock. */
export async function deleteSnapshot(series, id) {
  if (!ID_RE.test(id)) throw new BackupError('bad-request', 'Not a snapshot id');
  const dir = path.join(series, id);
  if (!(await isRealDir(dir))) throw new BackupError('snapshot-unrecognized', id);
  const r = await readJson(path.join(dir, MANIFEST));
  if (r.missing || !validManifest(r.value, id)) throw new BackupError('snapshot-unrecognized', id);
  if (await isRealDir(path.join(series, `.deleting-${id}`)) !== null) throw new BackupError('busy', 'A folder is in the way');
  const gone = path.join(series, `.deleting-${id}`);
  await writeJsonAtomic(path.join(dir, DELETING_MARK), { format: FORMAT, pluginId: PLUGIN_ID, at: new Date().toISOString() });
  await fsp.rename(dir, gone);
  await fsp.rm(gone, { recursive: true, force: true, maxRetries: 2 });
}

/** Age-based pruning of one series. Deletes nothing when any manifest failed to read. */
export async function pruneSeries(series, now = Date.now(), opts) {
  const lock = await acquireLock(series);
  try {
    const listing = await listSnapshots(series, { fresh: true });
    if (listing.unreadable) return { deleted: [], blocked: 'unreadable' };
    const { drop } = planRetention(listing.snaps, now, opts);
    // Read every manifest we are about to delete first: one that fails to read stops all deletion.
    for (const id of drop) {
      try { const r = await readJson(path.join(series, id, MANIFEST)); if (r.missing || !validManifest(r.value, id)) return { deleted: [], blocked: 'unrecognized' }; }
      catch { return { deleted: [], blocked: 'unreadable' }; }
    }
    const deleted = [];
    for (const id of drop) {
      try { await deleteSnapshot(series, id); deleted.push(id); } catch { return { deleted, blocked: 'unreadable' }; }
    }
    return { deleted };
  } finally { await lock.release().catch(() => {}); }
}

/** Over the size cap: delete the oldest snapshots across all series (never the newest `keepLatest` of a series)
 *  until the destination is back under `capBytes`. Deletes nothing when any listing or manifest fails to read. */
export async function enforceCap(dest, capBytes, { keepLatest = 3 } = {}) {
  const { series, unreadable } = await listSeries(dest);
  if (unreadable.length) return { deleted: [], blocked: 'unreadable' };
  const lists = [];
  for (const s of series) {
    const l = await listSnapshots(s.dir, { fresh: true });
    if (l.unreadable) return { deleted: [], blocked: 'unreadable' };
    lists.push({ dir: s.dir, snaps: l.snaps });
  }
  let model;
  try { model = await usageModel(lists); } catch { return { deleted: [], blocked: 'unreadable' }; }
  const before = model.total;
  if (model.total <= capBytes) return { deleted: [], usage: model.total };
  const candidates = lists.flatMap((l) => l.snaps.slice(0, Math.max(0, l.snaps.length - keepLatest)).map((s) => ({ dir: l.dir, id: s.id, t: Date.parse(s.createdAt) })))
    .sort((a, b) => a.t - b.t);
  const deleted = [];
  for (const c of candidates) {
    if (model.total <= capBytes) break;
    if (model.wouldFree(c.dir, c.id) === 0) continue; // everything in it is still in newer snapshots: deleting gains nothing
    let lock;
    try { lock = await acquireLock(c.dir); } catch { continue; }
    let ok = false;
    try { await deleteSnapshot(c.dir, c.id); model.drop(c.dir, c.id); deleted.push({ dir: c.dir, id: c.id }); ok = true; } catch { /* stop: the picture is no longer reliable */ } finally { await lock.release().catch(() => {}); }
    if (!ok) break;
  }
  return { deleted, usage: model.total, before, overCap: model.total > capBytes };
}

// ── Comparing and restoring ──────────────────────────────────────────────────────────────────────────────────
/** What differs between a snapshot and the vault now. `changed` / `missing` (in the snapshot, gone now) / `added`
 *  (new since). Same size but a different time is settled by content (within `hashBudget` bytes; past it the file
 *  is listed as changed with `unverified`). */
export async function diffWithCurrent(m, root, { signal, hashBudget = 512 * 1024 ** 2 } = {}) {
  const now = await scan(root, { signal });
  const changed = [], missing = [], added = [];
  let same = 0, budget = hashBudget;
  for (const [rel, f] of m.files) {
    const c = now.files.get(rel);
    if (!c) { missing.push({ rel, size: f.size, mtimeMs: f.mtimeMs }); continue; }
    if (c.size !== f.size) { changed.push({ rel, size: f.size, mtimeMs: f.mtimeMs, nowSize: c.size, nowMtimeMs: c.mtimeMs }); continue; }
    if (c.mtimeMs === f.mtimeMs) { same++; continue; }
    if (budget - c.size < 0) { changed.push({ rel, size: f.size, mtimeMs: f.mtimeMs, nowSize: c.size, nowMtimeMs: c.mtimeMs, unverified: true }); continue; }
    budget -= c.size;
    const sha = await sha256File(abs(root, rel), signal).catch(() => null);
    if (sha === f.sha256) same++;
    else changed.push({ rel, size: f.size, mtimeMs: f.mtimeMs, nowSize: c.size, nowMtimeMs: c.mtimeMs });
  }
  for (const [rel, c] of now.files) if (!m.files.has(rel)) added.push({ rel, size: c.size, mtimeMs: c.mtimeMs });
  return { changed, missing, added, same };
}

const writable = (mode) => ((Number.isInteger(mode) ? mode : 0o644) & 0o777) | 0o200;

/** Copy chosen files out of a snapshot into `outDir/<name>` (writable copies, content checked against the
 *  manifest); `nameOf(rel, i)` picks the file name (default: the vault-relative path). Files over `maxBytes` are
 *  reported, not copied. */
export async function stageFiles(m, rels, outDir, { maxBytes = 256 * 1024 ** 2, nameOf = (rel) => rel } = {}) {
  const out = [];
  for (const [i, rel] of rels.entries()) {
    if (!safeRel(rel)) throw new BackupError('bad-request', 'Bad path');
    const f = m.files.get(rel);
    if (!f) throw new BackupError('not-in-snapshot', rel);
    if (f.size > maxBytes) { out.push({ rel, size: f.size, tooLarge: true }); continue; }
    const name = nameOf(rel, i);
    const dst = abs(outDir, name);
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await fsp.copyFile(abs(m.contentDir, rel), dst);
    await fsp.chmod(dst, 0o644).catch(() => {});
    if (f.sha256 && (await sha256File(dst)) !== f.sha256) { await fsp.rm(dst, { force: true }); throw new BackupError('snapshot-damaged', rel); }
    out.push({ rel, name, size: f.size, sha256: f.sha256 });
  }
  return out;
}

/** Restore a whole snapshot as a new folder `<parent>/<name>` (never over anything): copies, never links, written
 *  into a temp folder and renamed into place. Returns the new folder's path. */
export async function restoreToFolder(m, parent, name, { signal } = {}) {
  const st = await fsp.stat(parent).catch(() => null);
  if (!st?.isDirectory()) throw new BackupError('target-missing', parent);
  let need = 0;
  for (const f of m.files.values()) need += f.size;
  const space = await diskSpace(parent);
  if (space && space.free - need < Math.min(GiB, reserveOf(space.total))) throw new BackupError('disk-low', 'Not enough free space to restore here', { need, free: space.free });
  const tmp = path.join(parent, `.forsion-restoring-${rand()}`);
  await fsp.mkdir(tmp);
  try {
    for (const d of m.dirs) await fsp.mkdir(abs(tmp, d), { recursive: true });
    for (const [rel, f] of m.files) {
      signal?.throwIfAborted();
      const dst = abs(tmp, rel);
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      await fsp.copyFile(abs(m.contentDir, rel), dst, FS.COPYFILE_FICLONE);
      await fsp.chmod(dst, writable(f.mode)).catch(() => {});
      if ((await fsp.lstat(dst)).size !== f.size) throw new BackupError('snapshot-damaged', rel);
      if (f.sha256 && (await sha256File(dst, signal)) !== f.sha256) throw new BackupError('snapshot-damaged', rel);
      await fsp.utimes(dst, new Date(), new Date(f.mtimeMs)).catch(() => {});
    }
    let linkFailures = 0;
    for (const [rel, target] of m.symlinks) await fsp.symlink(target, abs(tmp, rel)).catch(() => { linkFailures++; });
    const base = safeName(name);
    let final = path.join(parent, base);
    for (let n = 2; await fsp.lstat(final).then(() => true, () => false); n++) final = path.join(parent, `${base} (${n})`);
    await fsp.rename(tmp, final);
    restoreToFolder.linkFailures = linkFailures;
    return final;
  } catch (e) {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}
