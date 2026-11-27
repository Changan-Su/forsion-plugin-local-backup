# Changelog

## 0.1.0

- 第一版：按时间点备份智库到库外，有改动才存；硬链接去重；按时、手动和恢复前三种时间点；按小时 / 天 / 周保留，带占用上限。
  First version: point-in-time vault backups outside the vault, only when something changed; hard-link dedup; automatic, manual and before-restore points; hourly / daily / weekly retention with a size cap.
- 单个文件就地恢复（先存「恢复前」，写入后读回核对），整个库恢复到新文件夹，另存选中的文件。
  Restore single files in place (the current state is saved first and each write is read back), the whole vault to a new folder, or a copy of selected files.
- 移动硬盘没接上时不写别处、接上补一份；设置读不出来时暂停、不覆盖。
  Writes nowhere else while the external disk is away and catches up when it is back; pauses without overwriting when its settings can't be read.
