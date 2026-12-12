# 验证说明

```bash
node test/run.js               # 输出到 $SOLO_CHECK_OUTPUT_DIR（单独执行时为 mktemp 目录）
node test/run.js /tmp/out      # 显式指定输出目录
```

覆盖范围：最亮叠加与参考实现逐字节比对、逐点来源与同亮取最早、剔除后重算与上限、
写到一半暂停 / 另一窗口剔除并下载修正版 / 恢复后叠加、暂停期间 SIGKILL 后恢复
（修正版 + 逐点来源 + 剔除记录，序号续接）、64 张与 16 MiB 磁盘预算。

产物：`basic-stack.png`、`basic-after-exclude.png`、`pause-corrected.png`、
`pause-resumed.png`、`crash-recovered.png`、`test-summary.json`。
