// In-place restore, the one path that writes into the vault. Kept free of DOM and host globals so tests can drive it.
//   1. a full "before restore" snapshot (the engine); if it fails, nothing is written
//   2. the engine copies the chosen files out of the backup into the plugin data folder, with their checksums
//   3. each one is read through ctx.storage, checked, written with ctx.app.writeBytes and read back to check again
//   4. files that came later go to the vault trash (recoverable), never deleted outright
// Every write re-checks that the same vault is still open: a vault switch mid-way stops the rest. If any write fails,
// nothing goes to the trash: a half-done restore keeps every file that is there now.
export const STAGE_MAX = 256 * 1024 ** 2;

export async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

// macOS and Windows disks ignore letter case by default; elsewhere two spellings are two folders.
const PLATFORM = (globalThis.navigator?.userAgentData?.platform ?? globalThis.navigator?.platform ?? '').toLowerCase();
export const FOLD_CASE = /mac|win|darwin/.test(PLATFORM);
const WIN = /win/.test(PLATFORM) && !/darwin/.test(PLATFORM);
// Only Windows treats a backslash as a separator; elsewhere it is part of a name.
const norm = (p, fold) => {
  let s = String(p ?? '');
  s = WIN ? s.replace(/\\/g, '/').replace(/\/+$/, '') : s.replace(/\/+$/, '');
  return fold ? s.toLowerCase() : s;
};
export const samePath = (a, b, fold = FOLD_CASE) => !!a && !!b && norm(a, fold) === norm(b, fold);

/**
 * @param {object} o
 * @param {(path: string, body?: object) => Promise<any>} o.req   engine request
 * @param {{ readBytes(p: string): Promise<Uint8Array|null> }} o.storage   ctx.storage
 * @param {{ vaultRoot?(): string|null, writeBytes?(p: string, b: Uint8Array): Promise<void>, readBytes?(p: string): Promise<Uint8Array|null>, trash?(p: string): Promise<void> }} o.app
 * @param {{ series: string, id: string }} o.snapshot
 * @param {string} o.vaultRoot   the vault the snapshot belongs to
 * @param {{ rel: string, size: number, tag: 'changed'|'missing'|'added'|null }[]} o.items
 * @returns {Promise<{ restored: number, failed: string[], tooLarge: string[], noTrash: boolean, trashKept: string[], preAt: number }>}
 */
export async function restoreInPlace({ req, storage, app, snapshot, vaultRoot, items, now = () => Date.now(), fold }) {
  const live = () => samePath(app.vaultRoot?.(), vaultRoot, fold);
  if (!live()) throw Object.assign(new Error('not-live'), { code: 'not-live' });
  // Writing without reading back can't tell a dropped write from a done one.
  if (typeof app.writeBytes !== 'function' || typeof app.readBytes !== 'function') throw Object.assign(new Error('needs-host'), { code: 'needs-host' });
  // A backslash in a name (macOS / Linux) is turned into a folder separator by the host's file calls, so such a file
  // could be written or trashed at another path: those are left for "Save a copy" instead.
  const odd = items.filter((p) => p.rel.includes('\\'));
  const plain = items.filter((p) => !p.rel.includes('\\'));
  const write = plain.filter((p) => p.tag !== 'added' && p.size <= STAGE_MAX);
  const tooLarge = plain.filter((p) => p.tag !== 'added' && p.size > STAGE_MAX).map((p) => p.rel);
  const trash = plain.filter((p) => p.tag === 'added');
  const preAt = now();
  if (!write.length && !trash.length) return { restored: 0, failed: odd.map((p) => p.rel), tooLarge, noTrash: false, trashKept: [], preAt };
  try { await req('/pre-restore', { series: snapshot.series, rels: [...write, ...trash].map((p) => p.rel) }); } catch (e) {
    throw Object.assign(new Error(e?.message ?? 'pre-restore failed'), { code: 'pre-restore-failed', cause: e });
  }
  const failed = odd.map((p) => p.rel), trashKept = [];
  let restored = 0, token = null, noTrash = false;
  try {
    if (write.length) {
      const staged = await req('/stage', { series: snapshot.series, id: snapshot.id, rels: write.map((p) => p.rel) });
      token = staged.token;
      for (const f of staged.files) {
        try {
          if (f.tooLarge || !f.path) { tooLarge.push(f.rel); continue; }
          if (!live()) throw new Error('vault changed');
          const bytes = await storage.readBytes(f.path);
          if (!f.sha256) throw new Error('no checksum');
          if (!bytes || bytes.byteLength !== f.size) throw new Error('staged copy unreadable');
          if ((await sha256Hex(bytes)) !== f.sha256) throw new Error('staged copy changed');
          if (!live()) throw new Error('vault changed');
          await app.writeBytes(f.rel, bytes);
          const back = await app.readBytes(f.rel);
          if (!back || (await sha256Hex(back)) !== f.sha256) throw new Error('read back differs');
          restored++;
        } catch { failed.push(f.rel); }
      }
    }
    if (trash.length && (failed.length || tooLarge.length)) trashKept.push(...trash.map((p) => p.rel));
    else if (trash.length) {
      if (typeof app.trash !== 'function') noTrash = true;
      else for (const p of trash) {
        if (!live()) { failed.push(p.rel); continue; }
        try { await app.trash(p.rel); restored++; } catch { failed.push(p.rel); }
      }
    }
  } finally {
    if (token) await req('/unstage', { token }).catch(() => {});
  }
  return { restored, failed, tooLarge, noTrash, trashKept, preAt };
}
