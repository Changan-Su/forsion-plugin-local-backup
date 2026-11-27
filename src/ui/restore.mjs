// In-place restore, the one path that writes into the vault. Kept free of DOM and host globals so tests can drive it.
//   1. a full "before restore" snapshot (the engine); if it fails, nothing is written
//   2. the engine copies the chosen files out of the backup into the plugin data folder, with their checksums
//   3. each one is read through ctx.storage, checked, written with ctx.app.writeBytes and read back to check again
//   4. files that came later go to the vault trash (recoverable), never deleted outright
// Every write re-checks that the same vault is still open: a vault switch mid-way stops the rest.
export const STAGE_MAX = 256 * 1024 ** 2;

export async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

const norm = (p) => String(p ?? '').replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
export const samePath = (a, b) => !!a && !!b && norm(a) === norm(b);

/**
 * @param {object} o
 * @param {(path: string, body?: object) => Promise<any>} o.req   engine request
 * @param {{ readBytes(p: string): Promise<Uint8Array|null> }} o.storage   ctx.storage
 * @param {{ vaultRoot?(): string|null, writeBytes?(p: string, b: Uint8Array): Promise<void>, readBytes?(p: string): Promise<Uint8Array|null>, trash?(p: string): Promise<void> }} o.app
 * @param {{ series: string, id: string }} o.snapshot
 * @param {string} o.vaultRoot   the vault the snapshot belongs to
 * @param {{ rel: string, size: number, tag: 'changed'|'missing'|'added'|null }[]} o.items
 * @returns {Promise<{ restored: number, failed: string[], tooLarge: string[], noTrash: boolean, preAt: number }>}
 */
export async function restoreInPlace({ req, storage, app, snapshot, vaultRoot, items, now = () => Date.now() }) {
  const live = () => samePath(app.vaultRoot?.(), vaultRoot);
  if (!live()) throw Object.assign(new Error('not-live'), { code: 'not-live' });
  if (typeof app.writeBytes !== 'function') throw Object.assign(new Error('needs-host'), { code: 'needs-host' });
  const write = items.filter((p) => p.tag !== 'added' && p.size <= STAGE_MAX);
  const tooLarge = items.filter((p) => p.tag !== 'added' && p.size > STAGE_MAX).map((p) => p.rel);
  const trash = items.filter((p) => p.tag === 'added');
  const preAt = now();
  try { await req('/pre-restore', { series: snapshot.series }); } catch (e) {
    throw Object.assign(new Error(e?.message ?? 'pre-restore failed'), { code: 'pre-restore-failed', cause: e });
  }
  const failed = [];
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
          if (!bytes || bytes.byteLength !== f.size) throw new Error('staged copy unreadable');
          if (f.sha256 && (await sha256Hex(bytes)) !== f.sha256) throw new Error('staged copy changed');
          if (!live()) throw new Error('vault changed');
          await app.writeBytes(f.rel, bytes);
          if (typeof app.readBytes === 'function') {
            const back = await app.readBytes(f.rel);
            if (!back) throw new Error('not written');
            if (f.sha256 && (await sha256Hex(back)) !== f.sha256) throw new Error('read back differs');
          }
          restored++;
        } catch { failed.push(f.rel); }
      }
    }
    if (trash.length) {
      if (typeof app.trash !== 'function') noTrash = true;
      else for (const p of trash) {
        if (!live()) { failed.push(p.rel); continue; }
        try { await app.trash(p.rel); restored++; } catch { failed.push(p.rel); }
      }
    }
  } finally {
    if (token) await req('/unstage', { token }).catch(() => {});
  }
  return { restored, failed, tooLarge, noTrash, preAt };
}
