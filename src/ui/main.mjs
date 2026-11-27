// Local backup, desktop half: the Space (time points on the left, one time point in the main view), the settings
// page, notices and the in-place restore. Everything that touches the backup folder runs in the engine half
// (tangu-plugins/local-backup-engine); this half asks it through ctx.tangu.request and writes restored files
// into the open vault through ctx.app, so the editor and sync see the change like any other edit.
import css from './style.css';
import { STR, tr } from './text.mjs';
import { folded, lineDiff } from './diff.mjs';
import { STAGE_MAX, restoreInPlace, samePath } from './restore.mjs';

const ENGINE = 'local-backup-engine';
const LIST = 'snapshots';
const VIEW = 'main';
const SPACE = 'local-backup';
const ROW_CAP = 1500;
const INTERVALS = [15, 30, 60, 180, 360, 720, 1440];

export function activate(ctx) {
  const lang = () => (ctx.getLocale?.() === 'en' ? 'en' : 'zh');
  const t = (k, v) => tr(lang(), k, v);
  const both = (k) => ({ zh: STR[k][0], en: STR[k][1] });
  const style = ctx.addStyle?.(css);

  // ── engine requests ──
  async function req(path, body) {
    if (typeof ctx.tangu?.request !== 'function') throw Object.assign(new Error('engine'), { code: 'engine' });
    try { return await ctx.tangu.request(ENGINE, path, { method: 'POST', body: body ?? {} }); } catch (e) {
      // 404 = the route isn't there: the engine half isn't loaded (sandbox, several accounts, an older engine).
      const code = typeof e?.code === 'string' && (STR[`code.${e.code}`] || /^[a-z-]+$/.test(e.code)) ? e.code : !e?.status || e.status === 404 ? 'engine' : 'error';
      throw Object.assign(new Error(String(e?.message ?? e)), { code, detail: String(e?.message ?? e) });
    }
  }
  const say = (e) => (STR[`code.${e?.code}`] ? t(`code.${e.code}`) : t('code.error', { detail: e?.detail ?? e?.message ?? '' }));
  // The host already heads each notification with the plugin's name, so no title of our own.
  const notify = (msg, level = 'info', extra = {}) => ctx.notify?.(msg, { level, ...extra });
  const fail = (e) => notify(say(e), 'error');
  const RESTORE_KEY = 'local-backup-restore';

  // ── formatting ──
  const loc = () => (lang() === 'en' ? 'en-US' : 'zh-CN');
  const startOfToday = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  const hm = (ms) => new Intl.DateTimeFormat(loc(), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
  function when(ms, { withDay = false } = {}) {
    const d = new Date(ms), sod = startOfToday();
    if (ms >= sod) return withDay ? `${t('today')} ${hm(ms)}` : hm(ms);
    if (ms >= sod - 864e5) return withDay ? `${t('yesterday')} ${hm(ms)}` : hm(ms);
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return new Intl.DateTimeFormat(loc(), { ...(sameYear ? {} : { year: 'numeric' }), month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
  }
  const full = (ms) => when(ms, { withDay: true });
  function dayGroup(ms) { const sod = startOfToday(); return ms >= sod ? t('today') : ms >= sod - 864e5 ? t('yesterday') : t('earlier'); }
  function ago(ms) {
    const d = Date.now() - ms;
    if (d < 60_000) return t('agoNow');
    if (d < 3600_000) return t('agoMinutes', { n: Math.floor(d / 60_000) });
    if (d < 864e5) return t('agoHours', { n: Math.floor(d / 3600_000) });
    return t('agoDays', { n: Math.floor(d / 864e5) });
  }
  function size(n) {
    if (!Number.isFinite(n)) return '';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
  }
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = (ms) => { const d = new Date(ms); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`; };
  const baseName = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() ?? String(p);

  // ── DOM helpers ──
  const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const icon = (name, px = 14) => ctx.ui?.icon?.(name, { size: px }) ?? h('span');
  function button(label, { kind = '', ic, onClick, disabled = false } = {}) {
    const b = h('button', `btn ${kind} sm`.replace(/\s+/g, ' ').trim());
    if (ic) b.append(icon(ic, 13));
    b.append(document.createTextNode(label));
    b.disabled = disabled;
    b.onclick = async () => {
      if (!onClick || b.disabled) return;
      b.disabled = true;
      try { await onClick(); } finally { if (b.isConnected) b.disabled = disabled; }
    };
    return b;
  }

  // ── shared state ──
  const S = { status: null, err: null, vaults: [], lists: new Map(), active: null, details: new Map(), loaded: false };
  const listSubs = new Set(), views = new Set(), pageSubs = new Set();
  let disposed = false, timer = null, refreshing = null;
  function emit() {
    if (disposed) return;
    for (const cb of [...listSubs, ...pageSubs]) { try { cb(); } catch (e) { console.warn('[local-backup]', e); } }
    for (const v of views) v.render();
  }
  async function reportVaults() {
    let list = null;
    // A failed read is not "no vaults": fall back to the open vault only (the engine only ever adds vaults).
    try { list = (await ctx.app.vaults?.()) ?? null; } catch { list = null; }
    if (!list) { const r = ctx.app.vaultRoot?.(); list = r ? [{ root: r, name: baseName(r), current: true, cloud: false }] : []; }
    S.vaults = list;
    return list.map(({ root, name, cloud }) => ({ root, name, cloud: !!cloud }));
  }
  const seriesKeys = () => [
    ...(S.status?.vaults ?? []).map((v) => v.series?.key).filter(Boolean),
    ...(S.status?.others ?? []).map((o) => o.key),
  ];
  function refresh() { return (refreshing ??= doRefresh().finally(() => { refreshing = null; })); }
  async function doRefresh() {
    try {
      const vaults = await reportVaults();
      S.status = await req('/status', { vaults, locale: lang() });
      S.err = null;
      const keys = seriesKeys();
      await Promise.all(keys.map(async (k) => { try { S.lists.set(k, await req('/list', { series: k })); } catch { /* keep the last listing */ } }));
      for (const k of [...S.lists.keys()]) if (!keys.includes(k)) S.lists.delete(k);
      notice();
    } catch (e) { S.err = e; }
    S.loaded = true;
    emit();
    schedule();
  }
  function schedule() {
    clearTimeout(timer);
    if (disposed) return;
    const busy = S.status?.running || S.status?.queued?.length;
    const watching = views.size || listSubs.size || pageSubs.size;
    timer = setTimeout(() => void refresh(), busy ? 2500 : watching ? 30_000 : 10 * 60_000);
  }
  function notice() {
    const n = S.status?.notice;
    if (!n) return;
    const msg = n.key === 'dest-missing' ? t('noticeMissing', { n: n.days }) : t('noticeDiskLow');
    notify(msg, 'warning', { key: `local-backup:${n.key}`, action: { label: t('open'), run: openSpace } });
    req('/notified', { key: n.key }).catch(() => {});
  }

  // ── actions ──
  async function openSpace() {
    const ok = await ctx.app.openSpace?.(SPACE).catch(() => false);
    if (!ok) ctx.openView?.(VIEW);
  }
  async function runNow() {
    try {
      if (S.status?.config && !S.status.config.enabled) await req('/config', { enabled: true });
      await req('/run', {});
      notify(t('queued'));
    } catch (e) { fail(e); }
    await refresh();
  }
  async function patch(p) {
    try { await req('/config', p); } catch (e) { fail(e); }
    await refresh();
  }
  async function pickDest() {
    if (typeof ctx.app.pickFolder !== 'function') return;
    let picked;
    try { picked = await ctx.app.pickFolder({ title: t('pickTitle'), defaultPath: S.status?.config?.dest }); } catch (e) { fail(e); return; }
    if (!picked) return;
    try {
      const r = await req('/config', { dest: picked, subfolder: t('subfolder') });
      notify(t('locationSet', { path: r.config.dest }), 'success');
    } catch (e) { fail(e); }
    await refresh();
  }
  const revealDest = () => req('/reveal', { dest: true }).catch(fail);
  async function openSettings() {
    let id = 'local-backup';
    try { const p = await ctx.storage?.hostPath?.(''); if (p) id = baseName(p); } catch { /* keep the manifest id */ }
    ctx.app.openSettings?.(`fplugin:${id}`);
  }
  async function resetConfig() {
    const ok = await (ctx.ui?.confirm?.({ title: t('resetConfirm'), body: t('resetBody'), ok: t('reset'), danger: true }) ?? Promise.resolve(false));
    if (!ok) return;
    try { await req('/config/reset', { locale: lang() }); } catch (e) { fail(e); }
    await refresh();
  }

  // ── status summary (list row, overview, settings) ──
  function lastBackupAt() {
    let best = 0;
    for (const l of S.lists.values()) { const s = l.snapshots?.[0]; if (s) best = Math.max(best, Date.parse(s.createdAt)); }
    return best || null;
  }
  function nextAt() {
    const st = S.status;
    if (!st?.config?.enabled) return null;
    let next = null;
    for (const v of st.vaults) {
      if (!v.enabled) continue;
      const at = (v.state?.lastAttemptAt ?? Date.now()) + st.config.intervalMinutes * 60_000;
      next = next == null ? at : Math.min(next, at);
    }
    return next && Math.max(next, Date.now());
  }
  function summary() {
    const st = S.status;
    if (S.err) return { tone: 'err', icon: 'warning', title: t('statusError'), line: say(S.err) };
    if (!st) return { tone: '', icon: 'archive', title: t('loading'), line: '' };
    if (st.configError) return { tone: 'err', icon: 'warning', title: t('statusError'), line: t('code.config-unreadable') };
    if (!st.config) return { tone: '', icon: 'archive', title: t('statusNever'), line: t('statusNeverLine') };
    if (st.running) {
      const v = st.vaults.find((x) => samePath(x.root, st.running.root));
      return { tone: '', icon: 'refresh', title: t('statusRunning'), line: st.running.total ? t('statusRunningOf', { vault: v?.name ?? '', done: st.running.done, total: st.running.total }) : (v?.name ?? ''), progress: st.running.total ? st.running.done / st.running.total : null };
    }
    const last = lastBackupAt();
    if (st.dest && !st.dest.ok && st.dest.code === 'dest-missing') return { tone: 'warn', icon: 'warning', title: t('statusMissing'), line: t('statusMissingLine', { ago: last ? ago(last) : t('neverBackedUp') }) };
    if (st.dest && !st.dest.ok && st.dest.code !== 'will-create') return { tone: 'err', icon: 'warning', title: t('statusError'), line: say({ code: st.dest.code }) };
    const bad = st.vaults.find((v) => v.enabled && ['disk-low', 'vault-unreadable', 'busy', 'series-name-taken', 'error', 'dest-unwritable', 'dest-unreadable'].includes(v.state?.lastCode));
    if (bad) return { tone: 'warn', icon: 'warning', title: t('statusError'), line: say({ code: bad.state.lastCode, detail: bad.state.lastError }) };
    if (!st.config.enabled) return { tone: '', icon: 'archive', title: last ? t('statusOff') : t('statusNever'), line: last ? t('statusLast', { time: full(last) }) : t('statusNeverLine') };
    const nx = nextAt();
    return { tone: '', icon: 'archive', title: last ? t('statusLast', { time: when(last, { withDay: true }) }) : t('statusNever'), line: nx ? t('statusNext', { time: hm(nx) }) : '' };
  }

  // ── left list: the time points ──
  const keyOf = (series, id) => `${series}\n${id}`;
  const splitKey = (k) => { const i = k.indexOf('\n'); return i < 0 ? null : { series: k.slice(0, i), id: k.slice(i + 1) }; };
  function subtitleOf(s) {
    const files = s.stats?.files ?? 0;
    if (s.reason === 'pre-restore') return t('preRestoreLine', { files });
    if (!s.stats?.linked && s.stats?.copied === files) return t('firstCopy', { files });
    return s.stats?.copied ? t('changedCount', { n: s.stats.copied, files }) : t('noChange', { files });
  }
  function rows() {
    const sum = summary();
    const out = [{ key: 'status', title: sum.title, subtitle: sum.line, icon: sum.icon }];
    const keys = seriesKeys();
    const multi = keys.length > 1;
    for (const k of keys) {
      const l = S.lists.get(k);
      if (!l) continue;
      for (const s of l.snapshots ?? []) {
        const ms = Date.parse(s.createdAt);
        out.push({
          key: keyOf(k, s.id), title: multi ? when(ms, { withDay: true }) : when(ms), subtitle: subtitleOf(s),
          group: multi ? (l.vault?.name ?? k) : dayGroup(ms), icon: s.reason === 'pre-restore' ? 'refresh' : 'clock',
          ...(s.reason === 'auto' ? {} : { hint: t(`reason_${s.reason}`) }),
        });
      }
    }
    return out;
  }
  function select(key) {
    if (key === 'status') S.active = null;
    else {
      const k = splitKey(key); if (!k) return;
      // Clicking a time point (even the one already open) compares it with the vault as it is now, not as it was
      // when the comparison was first drawn.
      S.active = k; S.details.delete(key);
      for (const v of views) v.sig = null;
    }
    if (!views.size) ctx.openView?.(VIEW);
    emit();
  }
  ctx.registerListSource?.({
    id: LIST,
    title: both('listTitle'),
    empty: { icon: 'archive', title: both('emptyTitle'), line: both('emptyLine') },
    items: () => rows(),
    subscribe(cb) { listSubs.add(cb); void refresh(); return () => { listSubs.delete(cb); schedule(); }; },
    activeKey: () => (S.active ? keyOf(S.active.series, S.active.id) : views.size ? 'status' : null),
    open: (item) => select(item.key),
    actions: [
      { id: 'run', label: both('backUpNow'), primary: true, icon: 'refresh', run: () => void runNow() },
      { id: 'folder', label: both('openFolder'), icon: 'folder-open', run: () => void revealDest() },
      { id: 'settings', label: both('settings'), icon: 'settings', run: () => void openSettings() },
    ],
    itemMenu(item) {
      const k = splitKey(item.key);
      if (!k) return [];
      return [
        { id: 'restore-vault', label: both('restoreVault'), icon: 'download', run: () => { S.active = k; emit(); void restoreVaultDialog(k); } },
        { id: 'reveal', label: both('showInFolder'), icon: 'folder-open', run: () => void req('/reveal', k).catch(fail) },
      ];
    },
  });

  // ── restore ──
  function dialog(opts) {
    if (!ctx.ui?.openDialog) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      ctx.ui.openDialog({ ...opts, onClose: () => finish(false), actions: [{ label: t('cancel') }, { label: opts.ok, primary: true, run: async () => { const r = await opts.run?.(); if (r === false) return false; finish(true); return undefined; } }] });
    });
  }
  function nameField(el, value) {
    const f = h('label', 'lb-field');
    f.append(h('span', null, t('folderName')));
    const input = h('input');
    input.value = value;
    f.append(input);
    el.append(f);
    queueMicrotask(() => { input.focus(); input.select(); });
    return input;
  }
  async function restoreFolder(k, { rels, name }) {
    try {
      const r = await req('/restore-folder', { series: k.series, id: k.id, name, ...(rels ? { rels } : {}) });
      notify(t('restoredTo', { path: r.path }), 'success', { action: { label: t('showInFolder'), run: () => void req('/reveal', { target: r.path }).catch(fail) } });
      return true;
    } catch (e) { fail(e); return false; }
  }
  async function restoreVaultDialog(k) {
    const l = S.lists.get(k.series);
    const s = l?.snapshots?.find((x) => x.id === k.id);
    if (!s) return;
    const ms = Date.parse(s.createdAt), vault = l.vault?.name ?? k.series;
    let input;
    await dialog({
      title: t('vaultDialogTitle'), body: t('vaultDialogBody', { time: full(ms), files: s.stats?.files ?? 0 }), width: 'md', ok: t('restoreGo'),
      mount: (el) => { input = nameField(el, t('folderDefault', { vault, time: stamp(ms) })); },
      run: () => restoreFolder(k, { name: input?.value?.trim() || t('folderDefault', { vault, time: stamp(ms) }) }),
    });
  }
  async function saveCopyDialog(k, detail, rels) {
    const ms = Date.parse(detail.createdAt), vault = detail.vault?.name ?? k.series;
    const fallback = t('copyFolderDefault', { vault, time: stamp(ms), n: rels.length });
    let input;
    await dialog({
      title: t('copyDialogTitle', { n: rels.length }), body: t('copyDialogBody'), width: 'md', ok: t('saveGo'),
      mount: (el) => { input = nameField(el, fallback); },
      run: () => restoreFolder(k, { rels, name: input?.value?.trim() || fallback }),
    });
  }
  /** In place (see restore.mjs): a "before restore" snapshot first, then each file written and read back. */
  async function restoreInPlaceFlow(k, detail, picked) {
    const big = picked.filter((p) => p.tag !== 'added' && p.size > STAGE_MAX).length;
    const count = picked.length - big;
    const trash = picked.filter((p) => p.tag === 'added').length;
    const lines = [t('restoreBody', { time: full(Date.parse(detail.createdAt)) })];
    if (trash) lines.push(t('restoreTrash', { n: trash }));
    if (big) lines.push(t('restoreTooLarge', { n: big }));
    const ok = await (ctx.ui?.confirm?.({ title: t('restoreTitle', { n: count }), body: lines.join(' '), ok: t('restoreGo') }) ?? Promise.resolve(false));
    if (!ok || !count) return;
    notify(t('restoring'), 'info', { key: RESTORE_KEY });
    let r;
    try { r = await restoreInPlace({ req, storage: ctx.storage, app: ctx.app, snapshot: k, vaultRoot: detail.vault.root, items: picked }); } catch (e) {
      const why = e?.cause?.code === 'pre-restore-failed' ? t('preRestoreGaps') : say(e?.cause);
      notify(e?.code === 'pre-restore-failed' ? `${t('code.pre-restore-failed')} ${why}` : say(e), 'error', { key: RESTORE_KEY });
      return;
    }
    const time = full(r.preAt);
    if (r.noTrash) notify(t('noTrash'), 'warning');
    if (r.trashKept?.length) notify(t('trashKept', { n: r.trashKept.length }), 'warning');
    // Same key as "Restoring…": the result takes its place instead of stacking beside it.
    if (r.failed.length) notify(t('restoredSome', { ok: r.restored, bad: r.failed.length, list: r.failed.slice(0, 3).join(lang() === 'en' ? ', ' : '、'), time }), 'warning', { sticky: true, key: RESTORE_KEY });
    else notify(t('restoredAll', { n: r.restored, time }), 'success', { key: RESTORE_KEY });
    S.details.delete(keyOf(k.series, k.id));
    for (const v of views) v.sig = null; // reload the comparison with the restored files
    await refresh();
  }

  // ── main view ──
  const fileIcon = (rel) => /\.md$/i.test(rel) ? 'page' : /\.db$/i.test(rel) ? 'database' : /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(rel) ? 'image' : /\.pdf$/i.test(rel) ? 'file-text' : 'attachment';
  ctx.registerView({
    id: VIEW, title: both('title'), icon: 'archive', workspaceSource: LIST,
    mount(el) {
      const head = ctx.ui?.setViewHead?.(el, { title: t('title') });
      const root = h('div', 'lb-view');
      el.append(root);
      const v = { sig: null, render, detail: null, seg: 'diff', sel: new Set(), previewRel: null, tab: null, empty: null };
      let token = 0;
      function clear() { v.empty?.dispose?.(); v.empty = null; root.replaceChildren(); }

      function render() {
        if (!S.loaded) { if (v.sig !== 'loading') { v.sig = 'loading'; clear(); root.append(h('div', 'lb-center lb-p', t('loading'))); } return; }
        const st = S.status;
        if (S.err?.code === 'engine' || S.err?.code === 'needs-host') return screen(`blocked:${S.err.code}`, () => emptyState({ icon: 'warning', title: t('title'), line: say(S.err) }));
        if (st?.configError) return screen('config', drawConfigError);
        if (S.active) {
          const k = keyOf(S.active.series, S.active.id);
          head?.update({ title: t('title') });
          if (v.sig !== `detail:${k}:${lang()}`) { v.sig = `detail:${k}:${lang()}`; v.seg = 'diff'; v.sel = new Set(); v.previewRel = null; v.tab = null; void loadDetail(k); }
          return;
        }
        head?.update({ title: t('title') });
        const fresh = !st?.config || (!st.config.enabled && !lastBackupAt());
        v.sig = null; // overview / welcome redraw on every update (no user state in them)
        clear();
        if (fresh) drawWelcome(); else drawOverview();
      }
      function screen(sig, draw) { if (v.sig === sig) return; v.sig = sig; clear(); draw(); }
      function emptyState(opts) {
        const box = h('div', 'lb-center');
        root.append(box);
        if (ctx.ui?.mountEmptyState) v.empty = ctx.ui.mountEmptyState(box, opts);
        else box.append(h('p', 'lb-p', typeof opts.line === 'string' ? opts.line : ''));
      }
      function drawConfigError() {
        const pad = h('div', 'lb-pad');
        const card = h('div', 'lb-card err');
        card.append(h('b', null, t('statusError')), h('p', 'lb-sub', t('code.config-unreadable')));
        const r = h('div', 'lb-row'); r.append(button(t('reset'), { kind: 'danger', onClick: resetConfig })); card.append(r);
        pad.append(card);
        const sc = h('div', 'lb-scroll'); sc.append(pad); root.append(sc);
      }
      function destCard() {
        const st = S.status;
        const card = h('div', 'lb-pick');
        card.append(icon('hard-drive', 16));
        const info = h('div');
        info.append(h('div', 'lb-path', st.dest?.display ?? st.config.dest));
        const bits = [];
        if (st.dest?.free != null) bits.push(t('free', { size: size(st.dest.free) }));
        if (st.dest?.code === 'will-create') bits.push(t('willCreate'));
        else if (st.dest && !st.dest.ok) bits.push(say({ code: st.dest.code }));
        if (bits.length) info.append(h('div', 'lb-sub', bits.join(' · ')));
        card.append(info, h('span', 'lb-sp'));
        if (typeof ctx.app.pickFolder === 'function') card.append(button(t('changeLocation'), { kind: 'ghost', onClick: pickDest }));
        return card;
      }
      function drawWelcome() {
        const st = S.status;
        const pad = h('div', 'lb-pad');
        const title = h('h1', 'lb-h1'); title.append(icon('archive', 18), document.createTextNode(t('title')));
        pad.append(title, h('p', 'lb-p', t('welcomeLine')));
        if (!st?.config) { pad.append(h('p', 'lb-p', S.vaults.length ? t('loading') : t('welcomeNoVault'))); }
        else {
          pad.append(destCard());
          if (st.vaults.some((x) => x.sameDisk)) pad.append(h('p', 'lb-p lb-small', t('sameDisk')));
          const r = h('div', 'lb-row');
          r.append(button(t('start'), { kind: 'primary', onClick: runNow }), button(t('later'), { kind: 'ghost', onClick: openSettings }));
          pad.append(r);
        }
        const sc = h('div', 'lb-scroll'); sc.append(pad); root.append(sc);
      }
      function drawOverview() {
        const st = S.status, sum = summary();
        const pad = h('div', 'lb-pad');
        const card = h('div', `lb-card ${sum.tone}`);
        card.append(h('b', null, sum.title));
        if (sum.line) card.append(h('p', 'lb-sub', sum.line));
        if (sum.progress != null) { const bar = h('div', 'lb-progress'); const i = h('i'); i.style.width = `${Math.round(sum.progress * 100)}%`; bar.append(i); card.append(bar); }
        const r = h('div', 'lb-row');
        r.append(button(t('backUpNow'), { kind: 'primary', ic: 'refresh', onClick: runNow, disabled: !!st.running }));
        if (st.dest?.ok) r.append(button(t('openFolder'), { kind: 'ghost', ic: 'folder-open', onClick: revealDest }));
        r.append(button(t('settings'), { kind: 'ghost', ic: 'settings', onClick: openSettings }));
        card.append(r);
        pad.append(card, destCard());
        if (st.vaults.some((x) => x.enabled && x.sameDisk)) pad.append(h('p', 'lb-p lb-small', t('sameDisk')));
        pad.append(h('div', 'lb-section', t('vaultsHead')));
        for (const x of st.vaults) {
          const row = h('div', 'lb-vault');
          row.append(icon(x.cloud ? 'cloud' : 'folder', 15));
          const box = h('div');
          const name = h('div', 'lb-name', x.name);
          if (x.cloud) name.append(h('span', 'lb-tag', t('cloudVault')));
          box.append(name);
          const latest = x.series?.latest;
          let line = !x.enabled ? t('vaultOff') : x.missing ? t('vaultMissing') : latest ? t('vaultLine', { count: x.series.count, time: full(Date.parse(latest.createdAt)) }) : t('vaultLineNone');
          const code = x.state?.lastCode;
          if (x.enabled && code && !['ok', 'unchanged', 'dest-missing'].includes(code)) line += ` · ${say({ code, detail: x.state.lastError })}`;
          box.append(h('div', 'lb-sub', line));
          row.append(box);
          pad.append(row);
        }
        if (st.others?.length) {
          pad.append(h('div', 'lb-section', t('othersHead')), h('p', 'lb-p lb-small', t('othersLine')));
          for (const o of st.others) {
            const row = h('div', 'lb-vault');
            row.append(icon('archive', 15));
            const box = h('div');
            box.append(h('div', 'lb-name', o.vault?.name ?? o.key), h('div', 'lb-sub', o.latest ? t('vaultLine', { count: o.count, time: full(Date.parse(o.latest.createdAt)) }) : t('vaultLineNone')));
            row.append(box);
            pad.append(row);
          }
        }
        const sc = h('div', 'lb-scroll'); sc.append(pad); root.append(sc);
      }

      async function loadDetail(k) {
        const my = ++token;
        clear();
        root.append(h('div', 'lb-center lb-p', t('loading')));
        const key = splitKey(k);
        let d = S.details.get(k);
        try { if (!d) { d = await req('/snapshot', key); S.details.set(k, d); } } catch (e) {
          if (my !== token) return;
          clear(); emptyState({ icon: 'warning', title: t('statusError'), line: say(e) }); return;
        }
        if (my !== token || disposed) return;
        v.detail = { key, d };
        drawDetail();
      }
      function entries() {
        const { d } = v.detail;
        if (v.seg === 'all' || !d.diff) return d.files.map((f) => ({ rel: f.rel, size: f.size, tag: null }));
        return [
          ...d.diff.changed.map((x) => ({ rel: x.rel, size: x.size, tag: 'changed' })),
          ...d.diff.missing.map((x) => ({ rel: x.rel, size: x.size, tag: 'missing' })),
          ...d.diff.added.map((x) => ({ rel: x.rel, size: x.size, tag: 'added' })),
        ];
      }
      function drawDetail() {
        const { key, d } = v.detail;
        clear();
        const ms = Date.parse(d.createdAt);
        const inPlace = d.live && samePath(ctx.app.vaultRoot?.(), d.vault.root);
        const top = h('div', 'lb-head');
        const left = h('div');
        left.append(h('h1', 'lb-h1', t('snapHead', { time: full(ms), vault: d.vault?.name ?? '' })));
        const subs = [t('snapSub', { files: d.stats?.files ?? d.fileCount, size: size(d.stats?.bytes) })];
        if (d.diff) {
          const n = d.diff.changed.length + d.diff.missing.length + d.diff.added.length;
          subs.push(n ? t('diffSummary', { changed: d.diff.changed.length, missing: d.diff.missing.length, added: d.diff.added.length }) : t('noDiff'));
        }
        left.append(h('p', 'lb-sub', subs.join(' · ')));
        top.append(left, h('span', 'lb-sp'), button(t('restoreVault'), { onClick: () => restoreVaultDialog(key) }));
        root.append(top);
        if (!inPlace) root.append(h('div', 'lb-note', d.live ? t('code.not-live') : t('notLive')));
        if (d.diff) {
          const seg = h('div', 'lb-seg');
          const diffN = d.diff.changed.length + d.diff.missing.length + d.diff.added.length;
          for (const [id, label] of [['diff', t('segDiff', { n: diffN })], ['all', t('segAll', { n: d.fileCount })]]) {
            const b = h('button', v.seg === id ? 'on' : '', label);
            b.onclick = () => { if (v.seg !== id) { v.seg = id; v.sel = new Set(); drawDetail(); } };
            seg.append(b);
          }
          root.append(seg);
        }
        const cols = h('div', 'lb-cols');
        const list = h('div', 'lb-list');
        const prev = h('div', 'lb-prev');
        cols.append(list, prev);
        root.append(cols);
        const all = entries();
        const byRel = new Map(all.map((e) => [e.rel, e]));
        const foot = h('div', 'lb-foot');
        const restoreBtn = button(t('restoreNone'), { kind: 'primary', onClick: () => restoreInPlaceFlow(key, d, [...v.sel].map((r) => byRel.get(r)).filter(Boolean)) });
        const copyBtn = button(t('saveCopy'), { kind: 'ghost', onClick: () => saveCopyDialog(key, d, [...v.sel].filter((r) => byRel.get(r)?.tag !== 'added')) });
        function syncFoot() {
          const n = v.sel.size, copyable = [...v.sel].filter((r) => byRel.get(r)?.tag !== 'added').length;
          restoreBtn.lastChild.textContent = n ? t('restoreN', { n }) : t('restoreNone');
          restoreBtn.disabled = !n || !inPlace;
          copyBtn.disabled = !copyable;
        }
        for (const e of all.slice(0, ROW_CAP)) {
          const row = h('div', `lb-file${v.previewRel === e.rel ? ' sel' : ''}`);
          const cb = h('input'); cb.type = 'checkbox'; cb.checked = v.sel.has(e.rel);
          cb.onclick = (ev) => { ev.stopPropagation(); if (cb.checked) v.sel.add(e.rel); else v.sel.delete(e.rel); syncFoot(); };
          const parts = e.rel.split('/');
          const name = h('span', 'lb-fname', parts.at(-1).replace(/\.md$/i, ''));
          if (parts.length > 1) name.append(h('small', null, parts.slice(0, -1).join('/')));
          row.append(cb, icon(fileIcon(e.rel), 14), name);
          if (e.tag) row.append(h('span', `lb-k ${e.tag}`, t(e.tag === 'changed' ? 'tagChanged' : e.tag === 'missing' ? 'tagMissing' : 'tagAdded')));
          row.onclick = () => { v.previewRel = e.rel; for (const r of list.children) r.classList?.remove('sel'); row.classList.add('sel'); void showPreview(prev, key, d, e, foot); };
          list.append(row);
        }
        if (all.length > ROW_CAP) list.append(h('div', 'lb-more', t('moreRows', { n: all.length - ROW_CAP })));
        foot.append(h('span', 'lb-hint', t('footHint')), copyBtn, restoreBtn);
        syncFoot();
        const cur = v.previewRel && byRel.get(v.previewRel);
        if (cur) void showPreview(prev, key, d, cur, foot); else { prev.append(h('div', 'lb-body lb-p', t('pickFile')), foot); }
      }
      let pv = 0;
      async function showPreview(prev, key, d, e, foot) {
        const my = ++pv;
        prev.replaceChildren(h('div', 'lb-body lb-p', t('loading')), foot);
        if (e.tag === 'added') { prev.replaceChildren(h('div', 'lb-body lb-p', t('addedNow')), foot); return; }
        let r;
        try { r = await req('/preview', { series: key.series, id: key.id, rel: e.rel }); } catch (err) { if (my === pv) prev.replaceChildren(h('div', 'lb-body lb-p', say(err)), foot); return; }
        if (my !== pv || disposed) return;
        const body = h('div', 'lb-body');
        const nodes = [];
        if (r.kind === 'text') {
          const canCompare = typeof r.current === 'string' && r.current !== r.text;
          const tab = v.tab && (v.tab !== 'compare' || canCompare) ? v.tab : canCompare && e.tag === 'changed' ? 'compare' : 'then';
          const tabs = h('div', 'lb-tabs');
          for (const [id, label] of [['then', t('tabThen')], ...(canCompare ? [['compare', t('tabCompare')]] : [])]) {
            const b = h('button', tab === id ? 'on' : '', label);
            b.onclick = () => { v.tab = id; void showPreview(prev, key, d, e, foot); };
            tabs.append(b);
          }
          nodes.push(tabs);
          const pre = h('pre');
          if (tab === 'compare') {
            const diff = lineDiff(r.text, r.current);
            if (!diff) { body.append(h('p', 'lb-p', t('tooLongDiff'))); pre.textContent = r.text; } else {
              for (const row of folded(diff)) {
                if (row.op === '…') { pre.append(h('span', 'lb-gap', `⋯ ${row.text}`)); continue; }
                pre.append(row.op === '-' ? h('del', null, row.text || ' ') : row.op === '+' ? h('ins', null, row.text || ' ') : document.createTextNode(`${row.text}\n`));
              }
            }
          } else pre.textContent = r.text;
          if (e.tag === 'missing') body.append(h('p', 'lb-p', t('goneNow')));
          body.append(pre);
        } else if (r.kind === 'image') {
          const img = h('img');
          let src = null;
          try { src = ctx.storage?.url?.(r.path) ?? null; } catch { src = null; }
          if (!src) { const bytes = await ctx.storage?.readBytes?.(r.path).catch(() => null); if (bytes) src = URL.createObjectURL(new Blob([bytes])); }
          if (src) { img.src = src; body.append(img); } else body.append(h('p', 'lb-p', t('noPreview', { size: size(r.size) })));
        } else body.append(h('p', 'lb-p', t('noPreview', { size: size(r.size) })));
        if (my !== pv) return;
        prev.replaceChildren(...nodes, body, foot);
      }

      views.add(v);
      render();
      void refresh();
      const offLocale = ctx.subscribeLocale?.(() => { v.sig = null; render(); if (v.detail && S.active) drawDetail(); });
      return () => { views.delete(v); offLocale?.(); v.empty?.dispose?.(); head?.dispose?.(); root.remove(); schedule(); };
    },
  });

  // ── settings page ──
  function settingsSchema() {
    const st = S.status;
    if (S.err) return { state: { kind: 'error', title: t('statusError'), desc: say(S.err), action: { label: t('retry'), onClick: () => refresh() } } };
    if (!st) return { state: { kind: 'loading', title: t('loading') } };
    if (st.configError) return { state: { kind: 'error', title: t('statusError'), desc: t('code.config-unreadable'), action: { label: t('reset'), kind: 'danger', onClick: resetConfig } } };
    if (!st.config) return { state: { kind: 'empty', icon: 'archive', title: t('statusNever'), desc: t('welcomeNoVault') } };
    const c = st.config;
    const caps = [...new Set([10, 20, 30, 50, c.capPercent])].sort((a, b) => a - b);
    const destDesc = [st.dest?.display ?? c.dest];
    if (st.dest?.code === 'will-create') destDesc.push(t('willCreate'));
    else if (st.dest && !st.dest.ok) destDesc.push(say({ code: st.dest.code }));
    else if (st.dest?.free != null) destDesc.push(t('free', { size: size(st.dest.free) }));
    return {
      groups: [
        {
          id: 'backup', icon: 'archive', title: t('title'), desc: t('sKeepDesc'),
          items: [
            { type: 'switch', id: 'auto', title: t('sAuto'), desc: t('sAutoDesc'), value: c.enabled, onChange: (x) => patch({ enabled: x }) },
            {
              type: 'button', id: 'where', title: t('sWhere'), desc: destDesc.join(' · '),
              buttons: [
                ...(typeof ctx.app.pickFolder === 'function' ? [{ label: t('changeLocation'), onClick: pickDest }] : []),
                ...(c.destAuto ? [] : [{ label: t('useDefault'), onClick: () => patch({ resetDest: true }) }]),
                ...(st.dest?.ok ? [{ label: t('openFolder'), icon: 'folder-open', onClick: revealDest }] : []),
              ],
            },
            { type: 'select', id: 'every', title: t('sEvery'), value: String(c.intervalMinutes), options: INTERVALS.map((n) => ({ value: String(n), label: t(`every${n}`) })), onChange: (x) => patch({ intervalMinutes: Number(x) }) },
            { type: 'select', id: 'cap', title: t('sCap'), desc: t('sCapDesc'), value: String(c.capPercent), options: caps.map((n) => ({ value: String(n), label: t('capOf', { n }) })), onChange: (x) => patch({ capPercent: Number(x) }) },
          ],
        },
        {
          id: 'vaults', icon: 'folder', title: t('sVaults'),
          items: st.vaults.length
            ? st.vaults.map((x) => ({ type: 'switch', id: `v:${x.root}`, title: x.name, desc: x.cloud ? t('sCloudDesc') : x.root, value: x.enabled, onChange: (on) => patch({ vault: { root: x.root, enabled: on } }) }))
            : [{ type: 'state', id: 'none', state: { kind: 'empty', title: t('sVaultsNone') } }],
        },
        {
          id: 'mirror', icon: 'cloud', title: t('sMirror'), desc: t('sMirrorDesc'),
          items: [{ type: 'button', id: 'sync', title: t('openSync'), buttons: [{ label: t('openSync'), icon: 'external-link', onClick: () => ctx.app.openSettings?.('sync/s-remote') }] }],
        },
      ],
    };
  }
  ctx.registerSettingsPage?.({
    id: 'main',
    title: () => t('settingsTitle'),
    keywords: '备份 恢复 快照 时间点 backup restore snapshot',
    mount(page) {
      const draw = () => { try { page.update(settingsSchema()); } catch (e) { console.warn('[local-backup] settings', e); } };
      pageSubs.add(draw);
      draw();
      void refresh();
      const off = ctx.subscribeLocale?.(draw);
      return () => { pageSubs.delete(draw); off?.(); schedule(); };
    },
  });

  ctx.registerCommand?.({ id: 'local-backup-open', title: () => t('commandOpen'), keywords: 'backup restore 备份 恢复', run: () => void openSpace() });
  ctx.registerCommand?.({ id: 'local-backup-run', title: () => t('commandRun'), keywords: 'backup 备份', run: () => void runNow() });

  // Report the vaults and pick up reminders a little after start (the vault is restored lazily), then every 10 min.
  timer = setTimeout(() => void refresh(), 4000);

  return () => {
    disposed = true;
    clearTimeout(timer);
    style?.dispose?.();
    listSubs.clear(); pageSubs.clear(); views.clear();
  };
}
