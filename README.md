# 本地备份 · Local backup

按时间点把智库存一份到库外（你选的文件夹或移动硬盘），有改动才存。同步出事、误删误改时，可以退回到某一份。

Saves your vaults outside themselves as points in time, to a folder or external disk you choose, and only when something changed. After a sync mishap or a mistaken edit, you can go back to any of them.

## 用法 · How to use

- 打开 Ribbon 上的「本地备份」Space：左边是时间点，点一份看它和现在哪里不一样。第一次打开时确认位置，点「开始备份」。
  Open the Local backup Space from the ribbon. The left side lists the time points; pick one to see how it differs from now. The first time, confirm the location and press **Start backing up**.
- 单个文件：勾上要换回去的文件，点「恢复选中的 N 个」。恢复前先把现在的库存一份「恢复前」时间点，要换掉的文件有一个没存下就不恢复；每个文件写入后读回核对；后来才有的文件移进回收站，不直接删除，有文件没恢复成时它们原地不动。
  Single files: tick the files to bring back and press **Restore N selected**. The current vault is saved as a *Before restore* point first, and if any file about to be replaced isn't in it, nothing is restored. Each file is read back after writing. Files that came later go to the trash rather than being deleted, and stay where they are if any file failed to restore.
- 整个库：「把整个库恢复到新文件夹…」会在原来的库旁边新建一个文件夹，原来的库不动。
  Whole vault: **Restore the whole vault to a new folder…** makes a new folder next to the original vault and leaves the original untouched.
- 设置 › 插件设置 › 本地备份：位置、频率、要备份的库、最多占用多少空间。
  Settings › Plugin settings › Local backup: the location, frequency, vaults to back up, and how much space backups may take.

## 它怎么存 · How it stores

```
<备份位置>/<库名>/series.json
<备份位置>/<库名>/2026-11-27 14-00-00/backup.json
<备份位置>/<库名>/2026-11-27 14-00-00/<库名>/…   ← 那时的库，在访达 / 资源管理器里直接能看
```

- 没变的文件是指向上一份的硬链接，只有改过的文件占新空间；不支持硬链接的盘（exFAT 等）每天最多完整复制一份。
  Unchanged files are hard links to the previous copy, so only changed files take new space. Disks without hard links (exFAT and the like) get at most one full copy a day.
- 保留：一天内每小时一份，30 天内每天一份，一年内每周一份；手动和恢复前的保留 30 天；最新 3 份总留着。超过占用上限先删最旧的。盘快满时跳过这次，不删旧的。
  Kept: one per hour for a day, one per day for 30 days, one per week for a year. Manual and before-restore copies stay 30 days, and the newest 3 always stay. Past the size cap the oldest go first. When the disk is nearly full, that backup is skipped and nothing old is deleted.
- 不备份：库回收站 `.trash/`、同步回收站 `.sync-trash/`、`.git/`、写到一半的临时文件和锁文件、`.DS_Store` 之类的系统文件。`.amadeus/`（附件）照常备份。
  Not backed up: the vault trash, the sync trash, `.git/`, temp and lock files of writes in progress, and OS files like `.DS_Store`. `.amadeus/` (attachments) is backed up.
- 只删自己建的东西：带有效 `backup.json` 的时间点文件夹，和中断时留下、带标记的 `.writing-*`。读不出来的不删。
  It only deletes what it made: snapshot folders with a valid `backup.json`, and marked `.writing-*` folders left by an interrupted run. Anything it can't read is left alone.
- 移动硬盘没接上时不往别处写，接上后补一份；三天以上没接，每天提醒一次。
  While the external disk is unplugged, nothing is written anywhere else; it catches up when the disk is back. After three days, it reminds you once a day.

## 和同步的分工 · Backup and sync

同步（设置 › 同步）让各处保持「现在这份」；它的第二个去处是镜像。本地备份存的是能退回去的时间点。两者可以同时开。

Sync (Settings › Sync) keeps the current state the same everywhere, and its second destination is a mirror. Local backup keeps points in time you can go back to. Use both together if you like.

## 开发 · Development

```bash
npm ci
npm run build   # src/ui → main.js（已提交，改 src 后重跑）
npm run check   # main.js 同步、文案成对、清单、全部测试
```

引擎那半（`tangu-plugins/local-backup-engine/src`）是没有依赖的 ESM，原样运行。需要 Forsion 桌面版 2.14.3-beta.3 或更新版本（插件数据文件夹）；选位置用到 `ctx.app.pickFolder`、列出全部库用到 `ctx.app.vaults`，旧宿主上这两项缺省退化为只备份当前库、不能换位置。

The engine half (`tangu-plugins/local-backup-engine/src`) is plain ESM with no dependencies and runs as it is. Needs the Forsion desktop app 2.14.3-beta.3 or newer (for the plugin data folder). Choosing a location uses `ctx.app.pickFolder`, and listing every vault uses `ctx.app.vaults`; on hosts without them it backs up the open vault only and the location can't be changed.
