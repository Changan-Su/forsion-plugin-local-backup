// Engine half of the Local backup plugin. The desktop half talks to these routes through the host
// (`ctx.tangu.request('local-backup-engine', '/…')`): the host authenticates, pins the prefix to this plugin and
// refuses remote callers. The engine keeps running while the window is closed to the tray, so the hourly backup
// does not depend on a window being open.
import { createService } from './service.mjs';

const ID = 'local-backup-engine';
const ROUTES = ['status', 'notified', 'config', 'config/reset', 'run', 'list', 'snapshot', 'preview', 'stage', 'unstage', 'pre-restore', 'restore-folder', 'reveal'];
const METHOD = {
  status: 'status', notified: 'notified', config: 'patchConfig', 'config/reset': 'resetConfig', run: 'run', list: 'list',
  snapshot: 'snapshot', preview: 'preview', stage: 'stage', unstage: 'unstage', 'pre-restore': 'preRestore',
  'restore-folder': 'restoreFolder', reveal: 'reveal',
};
const STATUS = {
  'bad-request': 400, 'not-set-up': 409, 'config-unreadable': 409, 'vault-unknown': 404, 'series-missing': 404,
  'not-in-snapshot': 404, 'snapshot-unrecognized': 404, 'not-live': 409, busy: 409, 'needs-host': 501,
};

export function createPlugin(options = {}) {
  let service = null;
  return {
    activate(ctx) {
      service?.close();
      if (typeof ctx.registerScopedRoutes !== 'function') throw new Error('Local backup needs a local engine with plugin routes.');
      // bundleDataDir = the desktop half's ctx.storage folder (Forsion 2.14.3-beta.3+, plugins installed as a bundle).
      const dataDir = ctx.paths?.bundleDataDir;
      let unavailable = null;
      try { service = dataDir ? createService({ dataDir, log: (m) => ctx.log(m), ...options }) : null; } catch (e) { unavailable = e; }
      if (!service) unavailable ??= Object.assign(new Error('needs-host'), { code: 'needs-host' });
      ctx.registerScopedRoutes((router) => {
        for (const name of ROUTES) {
          router.post(`/${name}`, async (req, res) => {
            try {
              if (!req.user?.userId) { res.status(401).json({ ok: false, code: 'no-user' }); return; }
              if (!service) throw unavailable;
              res.json(await service[METHOD[name]](req.body ?? {}));
            } catch (e) {
              const code = typeof e?.code === 'string' ? e.code : 'error';
              if (!STATUS[code] && !/^(dest-|disk-|vault-|target-|pre-restore)/.test(code)) ctx.log(`/${name} failed: ${e?.stack ?? e}`);
              res.status(STATUS[code] ?? (/^(dest-|disk-|vault-|target-|pre-restore)/.test(code) ? 409 : 500)).json({ ok: false, error: code, code, detail: String(e?.message ?? e).slice(0, 300), ...(e?.vault ? { vault: e.vault } : {}) });
            }
          });
        }
      });
      ctx.registerPlugin({
        id: ID,
        name: '本地备份引擎',
        nameEn: 'Local backup engine',
        description: '按时把智库复制一份到你选的文件夹，并从中恢复。',
        descriptionEn: 'Copies your vaults to a folder you choose on a schedule, and restores from those copies.',
        scopes: ['global'],
        defaultEnabled: true,
        settings: { fields: [] },
      });
      ctx.log(`${ID} activated${service ? '' : ' (no plugin data folder: needs Forsion 2.14.3-beta.3 or newer)'}`);
    },
    deactivate() { service?.close(); service = null; },
  };
}

export default createPlugin();
