/**
 * GUI walk: a built Genesis desktop (managed = real local engine) in a temporary home, with this plugin installed into
 * <home>/plugins/local-backup. Walks: first open → start → change the vault → compare → restore in place (note, a
 * .amadeus attachment, a newer file to the trash) → note open in the editor → whole vault to a new folder → choose
 * another location (system dialog stubbed in the throwaway main process) → that disk unplugged → settings page.
 * Never touches ~/.forsion, ~/.tangu or a real vault: TANGU_HOME, the vault and the backup folder are all temporary,
 * and the backup location is pre-set inside the temporary home (HOME is not overridden: that brings up keychain prompts).
 *
 *   GENESIS=<built Genesis checkout: desktop/out + tangu-agent/dist> STAGE_ELECTRON=<Electron binary, optional> \
 *   node <repo root>/.claude/hooks/devlock.cjs run --vehicle=e2e --what="本地备份 GUI 走查" --eta=8 -- node verify/gui-walk.cjs
 * Output: verify/.out/*.png + verify/.out/report.json. Exit 1 when a step failed.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const REPO = path.resolve(__dirname, '..')
const GENESIS = path.resolve(process.env.GENESIS || path.join(REPO, '../../.worktrees/genesis-plugin-folder-api'))
const DESKTOP = path.join(GENESIS, 'desktop')
const OUT = path.join(__dirname, '.out')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const VAULT = '我的智库'
const NOTE = '项目/读书会筹备.md'
const NOTE_TEXT = '# 读书会筹备\n\n- 时间：周六下午 2 点\n- 地点：图书馆二楼\n\n## 分工\n\n- 订场地\n- 准备讨论题\n'
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005fe02fe0dc8e0ac0000000049454e44ae426082', 'hex')
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')

const configPath = (home) => path.join(home, 'tangu', 'plugin-data', 'local-backup', 'config.json')
const REAL_DEFAULTS = [path.join(os.homedir(), 'Forsion 备份'), path.join(os.homedir(), 'Forsion Backups')]
function seed(home) {
  const w = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s) }
  const vault = path.join(home, 'Documents', VAULT)
  const files = {
    '欢迎.md': '# 欢迎\n\n这是走查用的智库。\n',
    [NOTE]: NOTE_TEXT,
    '项目/书单.db': JSON.stringify({ version: 1, columns: [], rows: [] }),
    '日记/2026-11-27.md': '# 11 月 27 日\n\n同步出了十个冲突副本。\n',
    '.amadeus/assets/cover-3f2a.png': PNG,
    '.trash/0b5e.md': '# 旧草稿\n',
    '.trash/.meta.json': JSON.stringify({ '0b5e.md': { original: '项目/旧草稿.md', deletedAt: Date.now() } }),
  }
  for (const [rel, data] of Object.entries(files)) w(path.join(vault, rel), data)
  // The plugin itself, as a store zip would unpack it.
  const dst = path.join(home, 'plugins', 'local-backup')
  for (const rel of ['manifest.json', 'main.js', 'spaces', 'tangu-plugins']) fs.cpSync(path.join(REPO, rel), path.join(dst, rel), { recursive: true })
  // Backups stay inside the temporary home: pre-set the location (the default would be in the real home folder).
  const dest = path.join(home, 'Forsion 备份')
  // The managed engine's home is <TANGU_HOME>/tangu (desktop forsionHome.ts), so its plugin data lives under it.
  w(configPath(home), JSON.stringify({ version: 1, enabled: false, dest, destAuto: true, defaultDest: dest, intervalMinutes: 60, capPercent: 20, vaults: {} }))
  const profile = path.join(home, 'userdata')
  for (const d of [profile, `${profile}-dev`]) {
    w(path.join(d, 'tangu-desktop-config.json'), JSON.stringify({ mode: 'managed', sandbox: 'none', browserEnabled: false, unitHostEnabled: false, defaultWorkspaceDir: path.join(home, 'workspace') }))
    for (const f of ['amadeus-config.json', 'amadeus-config.dev.json']) w(path.join(d, f), JSON.stringify({ lastVault: vault, localVault: vault, vaults: [{ root: vault }] }))
    w(path.join(d, 'startup-appearance.json'), JSON.stringify({ showSplash: false }))
  }
  fs.mkdirSync(path.join(home, 'workspace'), { recursive: true })
  return { vault, dest, profile }
}

;(async () => {
  fs.mkdirSync(OUT, { recursive: true })
  for (const need of ['desktop/out/main/main.js', 'tangu-agent/dist/standalone/main.js']) if (!fs.existsSync(path.join(GENESIS, need))) throw Error(`GENESIS needs a build: missing ${need}`)
  const electron = require(path.join(DESKTOP, 'scripts/lib/launch-electron.cjs'))
  const { skipOnboarding } = require(path.join(DESKTOP, 'scripts/lib/skip-onboarding.cjs'))
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lb-walk-')))
  const { vault, dest, profile } = seed(home)
  const report = { home, genesis: require('child_process').execFileSync('git', ['-C', GENESIS, 'rev-parse', '--short', 'HEAD']).toString().trim(), steps: [] }
  const env = { ...process.env, TANGU_HOME: home, FORSION_WORKSPACE_DIR: path.join(home, 'workspace'), TANGU_CLOUD_URL: 'http://127.0.0.1:9', TANGU_BROWSER_CDP: 'off', TANGU_BROWSER_EXTENSION: '0', TANGU_HARNESS_QUIET: '1', PI_CU_SOCKET_PATH: path.join(home, 'bridge.sock') }
  delete env.GENESIS; delete env.STAGE_ELECTRON
  const app = await electron.launch({ cwd: DESKTOP, args: [`--user-data-dir=${profile}`, '--lang=zh-CN', DESKTOP], env, timeout: 120_000, ...(process.env.STAGE_ELECTRON ? { executablePath: process.env.STAGE_ELECTRON } : {}) })
  const logs = []
  let win
  const shot = async (name) => { const f = path.join(OUT, `${name}.png`); await win.screenshot({ path: f }).catch(() => {}); return path.basename(f) }
  const step = async (name, fn) => {
    const t0 = Date.now()
    try { const detail = await fn(); report.steps.push({ name, ok: true, ms: Date.now() - t0, ...(detail ? { detail } : {}) }); console.log(`✓ ${name}`) } catch (e) {
      report.steps.push({ name, ok: false, error: String(e?.message ?? e).slice(0, 500), shot: await shot(`fail-${name.replace(/\W+/g, '-')}`) })
      console.log(`✗ ${name}: ${String(e?.message ?? e).split('\n')[0]}`)
    }
  }
  const until = async (fn, what, ms = 30_000) => { const by = Date.now() + ms; let last; while (Date.now() < by) { try { last = await fn(); if (last) return last } catch (e) { last = e } await sleep(400) } throw Error(`timed out: ${what} (${last?.message ?? last})`) }
  const snaps = () => { const d = path.join(dest, VAULT); return fs.existsSync(d) ? fs.readdirSync(d).filter((n) => /^\d{4}-\d{2}-\d{2} /.test(n)).sort() : [] }
  const manifest = (id) => JSON.parse(fs.readFileSync(path.join(dest, VAULT, id, 'backup.json'), 'utf8'))
  // ctx.ui.confirm renders dialog.plugin-dialog (.btn.primary); ctx.ui.openDialog renders .dialog-btn[data-primary].
  const primary = () => win.locator('dialog.plugin-dialog .btn.primary:visible, .dialog-btn[data-primary]:visible').last()
  let guardFailed = null
  const realBefore = REAL_DEFAULTS.filter((p) => fs.existsSync(p))
  try {
    win = await app.firstWindow({ timeout: 120_000 })
    win.on('console', (m) => { if (['error', 'warning'].includes(m.type()) || /local-backup/.test(m.text())) logs.push(`${m.type()}: ${m.text()}`.slice(0, 300)) })
    win.on('response', (r) => { if (r.url().includes('/extensions/')) logs.push(`http ${r.status()} ${r.url().replace(/^.*\/extensions\//, '')}`) })
    await win.locator('#root').waitFor({ state: 'attached', timeout: 60_000 })
    await skipOnboarding(win)
    win.setDefaultTimeout(15_000)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 900))

    await step('engine ready + plugin engine routes', async () => {
      await until(() => win.evaluate(async () => (await window.tangu.getConfig()).backendState?.state === 'ready'), 'managed engine', 90_000)
    })
    await step('open the Local backup Space (first open)', async () => {
      const button = win.locator('button[data-space-id="local-backup"]:visible, button[data-space-id$=":local-backup"]:visible').first()
      await until(async () => {
        if (await button.isVisible().catch(() => false)) return true
        await win.locator('[data-rb-more="top"]:visible').first().click({ timeout: 2000 }).catch(() => {})
        return false
      }, 'Space button', 60_000)
      await button.click()
      await until(() => win.locator('.lb-view').isVisible(), 'main view')
      await until(() => win.getByRole('button', { name: '开始备份', exact: true }).isVisible(), 'welcome screen')
      // Guard: the engine must have picked up the seeded location inside the temporary home. If it didn't, stop
      // here, before anything could be written to the real home folder.
      const c = JSON.parse(fs.readFileSync(configPath(home), 'utf8'))
      if (c.dest !== dest) { guardFailed = `engine config dest is ${c.dest}, expected ${dest}`; throw Error(guardFailed) }
      if (!(await win.locator('.lb-view').innerText()).includes(dest)) { guardFailed = 'welcome screen does not show the temporary location'; throw Error(guardFailed) }
      return { shot: await shot('01-welcome'), created: fs.existsSync(dest) }
    })
    if (guardFailed) throw Error(`stopped: ${guardFailed}`)
    await step('start backing up → first snapshot, with attachments, without the trash', async () => {
      await win.getByRole('button', { name: '开始备份', exact: true }).click()
      const [id] = await until(() => snaps().length && snaps(), 'first snapshot on disk', 60_000)
      const m = manifest(id)
      if (!m.files['.amadeus/assets/cover-3f2a.png']) throw Error('attachment not backed up')
      if (Object.keys(m.files).some((k) => k.startsWith('.trash/'))) throw Error('trash was backed up')
      await until(() => win.locator('.wb-view--left .t2s-srow').nth(1).isVisible(), 'time point in the list')
      await sleep(800)
      return { id, files: Object.keys(m.files).length, shot: await shot('02-overview') }
    })
    // The vault changes: a sync overwrites the note, the attachment disappears, a conflict copy shows up.
    fs.writeFileSync(path.join(vault, NOTE), '# 读书会筹备\n\n被同步盖掉了\n')
    fs.rmSync(path.join(vault, '.amadeus/assets/cover-3f2a.png'))
    fs.writeFileSync(path.join(vault, '项目/读书会筹备 (conflict 2026-11-27 1012).md'), '# 冲突副本\n')
    await step('compare a time point with now', async () => {
      await win.locator('.wb-view--left .t2s-srow').nth(1).click()
      await until(() => win.locator('.lb-file').count(), 'file rows')
      const tags = await win.locator('.lb-file .lb-k').allTextContents()
      for (const t of ['改了', '现在没有', '现在多出']) if (!tags.includes(t)) throw Error(`missing tag ${t}: ${tags}`)
      await win.locator('.lb-file', { hasText: '读书会筹备' }).filter({ hasText: '改了' }).click()
      await until(() => win.locator('.lb-body del, .lb-body ins').count(), 'line diff')
      return { tags, shot: await shot('03-compare') }
    })
    await step('restore in place: note, attachment, newer file to the trash; before-restore kept', async () => {
      for (const cb of await win.locator('.lb-file input[type=checkbox]').all()) await cb.check()
      await win.getByRole('button', { name: /恢复选中的 3 个/ }).click()
      await until(() => primary().isVisible(), 'confirm dialog')
      const shotConfirm = await shot('04-confirm')
      await primary().click()
      await until(() => fs.readFileSync(path.join(vault, NOTE), 'utf8') === NOTE_TEXT, 'note restored')
      await until(() => fs.existsSync(path.join(vault, '.amadeus/assets/cover-3f2a.png')) && sha(fs.readFileSync(path.join(vault, '.amadeus/assets/cover-3f2a.png'))) === sha(PNG), 'attachment restored byte for byte')
      await until(() => !fs.existsSync(path.join(vault, '项目/读书会筹备 (conflict 2026-11-27 1012).md')), 'conflict copy moved away')
      const inTrash = fs.readdirSync(path.join(vault, '.trash')).length > 2
      const all = snaps(), pre = all.map((id) => manifest(id)).find((m) => m.reason === 'pre-restore')
      if (!pre) throw Error(`no pre-restore snapshot: ${all}`)
      const kept = fs.readFileSync(path.join(dest, VAULT, pre.id, pre.content, NOTE), 'utf8')
      if (!kept.includes('被同步盖掉了')) throw Error('pre-restore does not hold the overwritten text')
      await sleep(1500)
      return { inTrash, snapshots: all.length, shotConfirm, shot: await shot('05-restored') }
    })
    await step('restore the note while it is open in the editor', async () => {
      // Open the note the way Genesis's own rigs do (daily-template.e2e.cjs): the notes Space, then the note's row in
      // the left tree. The v4 editor shows the "# 读书会筹备" heading as the page title, outside .ProseMirror.
      const notesSpace = win.locator('.rb-space[aria-label="笔记"], .rb-space[aria-label="Note"]').first()
      const body = win.locator('.unified-body .ProseMirror').first()
      const tabOpen = () => win.locator('.wb-tab-name', { hasText: '读书会筹备' }).first().isVisible().catch(() => false)
      await notesSpace.click()
      await until(async () => {
        if ((await tabOpen()) && (await body.isVisible().catch(() => false))) return true
        const row = win.locator('.wb-view--left .t2s-srow', { hasText: '读书会筹备' }).first()
        if (await row.isVisible().catch(() => false)) { await row.click().catch(() => {}); return false }
        const folder = win.locator('.wb-view--left', { hasText: '项目' }).getByText('项目', { exact: true }).first()
        if (await folder.isVisible().catch(() => false)) await folder.click().catch(() => {})
        else await win.evaluate((p) => window.dispatchEvent(new CustomEvent('amadeus:open-file', { detail: { path: p } })), NOTE).catch(() => {})
        return false
      }, 'note open in the editor', 30_000).catch(async (e) => {
        const seen = await win.evaluate(() => ({ tabs: [...document.querySelectorAll('.wb-tab-name')].map((x) => x.textContent), editable: [...document.querySelectorAll('[contenteditable="true"]')].map((x) => `${x.className}`.slice(0, 40) + ':' + (x.textContent || '').slice(0, 30)) })).catch(() => null)
        throw Error(`${e.message} ${JSON.stringify(seen)}`)
      })
      await win.waitForTimeout(1200)
      await win.locator('.unified-body .ProseMirror li, .unified-body .ProseMirror > p').last().click()
      await win.keyboard.press('End')
      await win.keyboard.type('走查时加的一行')
      await until(() => fs.readFileSync(path.join(vault, NOTE), 'utf8').includes('走查时加的一行'), 'typed line saved to disk', 15_000)
      const typed = fs.readFileSync(path.join(vault, NOTE), 'utf8')
      await win.locator('button[data-space-id="local-backup"]:visible, button[data-space-id$=":local-backup"]:visible').first().click().catch(async () => {
        await win.locator('[data-rb-more="top"]:visible').first().click(); await win.locator('button[data-space-id$="local-backup"]').first().click()
      })
      await win.locator('.wb-view--left .t2s-srow').last().click() // the first (oldest) time point
      await until(() => win.locator('.lb-file', { hasText: '读书会筹备' }).count(), 'note listed as changed')
      await win.locator('.lb-file', { hasText: '读书会筹备' }).first().locator('input').check()
      await win.getByRole('button', { name: /恢复选中的 1 个/ }).click()
      await until(() => primary().isVisible(), 'confirm')
      await primary().click()
      await until(() => fs.readFileSync(path.join(vault, NOTE), 'utf8') === NOTE_TEXT, 'restored on disk')
      await notesSpace.click()
      await sleep(4000) // a stale editor would save its text back within this time
      const disk = fs.readFileSync(path.join(vault, NOTE), 'utf8')
      const shown = await body.innerText().catch(() => '')
      if (disk !== NOTE_TEXT) throw Error(`the open editor wrote its old text back: ${JSON.stringify(disk.slice(0, 80))}`)
      return { typedSaved: typed.includes('走查时加的一行'), editorShowsRestored: !shown.includes('走查时加的一行'), shot: await shot('06-editor-after-restore') }
    })
    await step('restore the whole vault to a new folder', async () => {
      await win.locator('button[data-space-id$="local-backup"]').first().click().catch(() => {})
      await win.locator('.wb-view--left .t2s-srow').last().click()
      await win.locator('.lb-view').getByRole('button', { name: '把整个库恢复到新文件夹…' }).click()
      await until(() => primary().isVisible(), 'dialog')
      const shotDialog = await shot('07-vault-dialog')
      await primary().click()
      const made = await until(() => fs.readdirSync(path.dirname(vault)).find((n) => n !== VAULT && n.startsWith(VAULT)), 'new folder', 30_000)
      const text = fs.readFileSync(path.join(path.dirname(vault), made, NOTE), 'utf8')
      if (text !== NOTE_TEXT) throw Error('restored folder content differs')
      return { folder: made, shotDialog }
    })
    await step('choose another location (dialog stubbed), then unplug it', async () => {
      const disk = path.join(home, 'Volumes', 'Backup')
      fs.mkdirSync(disk, { recursive: true })
      await app.evaluate(({ dialog }, p) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] }) }, disk)
      await win.locator('.wb-view--left .t2s-srow').first().click() // status row → overview
      await win.getByRole('button', { name: '换个位置…' }).first().click()
      const cfg = () => JSON.parse(fs.readFileSync(configPath(home), 'utf8'))
      await until(() => cfg().dest === path.join(disk, 'Forsion 备份'), 'config points at <disk>/Forsion 备份')
      fs.rmSync(path.join(home, 'Volumes'), { recursive: true })
      await win.getByRole('button', { name: '立即备份' }).first().click()
      await until(() => win.getByText('备份盘没接上').first().isVisible(), 'unplugged state shown', 20_000)
      if (fs.existsSync(path.join(home, 'Volumes'))) throw Error('the unplugged disk folder was recreated')
      return { shot: await shot('08-unplugged') }
    })
    await step('settings page', async () => {
      const pending = app.waitForEvent('window', { timeout: 15_000 }).catch(() => null)
      await win.evaluate(() => window.dispatchEvent(new CustomEvent('forsion:open-settings', { detail: 'fplugin:local-backup' })))
      const sw = (await pending) ?? win
      await sleep(2500)
      const text = await sw.locator('body').innerText()
      for (const t of ['自动备份', '备份位置', '检查频率', '要备份的库']) if (!text.includes(t)) throw Error(`settings missing ${t}`)
      const f = path.join(OUT, '09-settings.png'); await sw.screenshot({ path: f })
      return { shot: path.basename(f) }
    })
    await step('dark mode', async () => {
      await win.bringToFront?.()
      await win.evaluate(() => { const r = document.documentElement; r.dataset.mode = 'dark'; r.classList.add('dark') })
      await win.locator('button[data-space-id$="local-backup"]').first().click().catch(() => {})
      await win.locator('.wb-view--left .t2s-srow').nth(1).click().catch(() => {})
      await sleep(1500)
      return { shot: await shot('10-dark') }
    })
  } finally {
    const leaked = REAL_DEFAULTS.filter((p) => fs.existsSync(p) && !realBefore.includes(p))
    if (leaked.length) { report.leaked = leaked; console.log(`✗ created in the real home folder: ${leaked.join(', ')}`); process.exitCode = 1 }
    report.logs = logs.slice(-60)
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1))
    const closing = app.close().catch(() => {})
    const t = setTimeout(() => { try { app.process()?.kill('SIGTERM') } catch { /* gone */ } }, 8000)
    await closing; clearTimeout(t)
    if (!process.env.KEEP_HOME) fs.rmSync(home, { recursive: true, force: true })
    if (report.steps.some((s) => !s.ok) || guardFailed) process.exitCode = 1
  }
})().catch((e) => { console.error(e); process.exit(1) })
