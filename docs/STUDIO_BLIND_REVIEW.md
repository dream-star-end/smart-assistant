# 媒体工坊 D4 · 离线盲评

这是人工探索性测评，不是自动打分、生成服务或发版条件。脚本只读写本机 JSON，不打开音视频、调用模型、上传文件、扣费或记录身份。**没有人工票即没有偏好结果**。不向代码仓库提交评测原始材料或票据。

## 1. 先冻结再评

在权限仅限组织者的项目外目录运行。把命令中的脚本路径替换成工作树内的实际路径。

```sh
node /path/to/scripts/studio-blind.mjs init pairs.json
node /path/to/scripts/studio-blind.mjs prepare pairs.json round-01
```

- init 生成 12 组待填题单：纪录、产品、科普各 4 组。每组锁定相同需求、素材、授权、输出规格与积分上限，先记录旧版再评新版。不因缺片替换题目或清除失败成本。不可用任何未经授权素材。
- old 与 new 各填 source、brief、rights、spec 四个匿名清单指纹（16–64 位小写十六进制）；不放原文、文件路径、用户标识或令牌。cap 是相同积分上限，cost 是实际总积分（含失败和重试），填非负整数。指纹只检查一致性，组织者必须自行核实真实文件、授权与去重结算。
- 可播片填匿名 clip 指纹、实测 durationSec（秒），failure=null。缺失片以 clip=null、durationSec=null，failure 选 missing/timeout/failed/canceled/unplayable/unauthorized。adopted 仅在明确采用时为 true；下载不算，明确未采用为 false，未知为 null。
- prepare 拒绝条件不一致、题单残缺或覆盖目录。为三名评审分别生成独立随机左右位置。**private-key.json 仅组织者保留**，order 的「槽号:题号」下 first 对应左片版本，右片取另一版，left/right 为匿名别名。组织者按此私下映射已授权的本机可播文件，隐去原名、版本、价格、元数据等线索；每人仅收到自己的 ballot-N.json 与对应匿名片，不接触映射或别人的票。槽号不是人员身份，需自行确保三人独立。

## 2. 逐对记录和汇总

完整观看后，综合题单任务、叙事清晰度、连续性、声音与字幕，按个人真实偏好填 choice（left/right/tie）及关键时间 atSec（所选视频中的秒数，平局可填写任一片时间）。未看留 null。不能播放先交组织者核实；若确属交付失败，冻结新批次，不当作胜负票。

```sh
node /path/to/scripts/studio-blind.mjs score round-01/private-key.json round-01/ballot-*.json
```

可少传票据检查缺票。结果保留逐组逐票偏好、时间、失败、成本与实际采用状态。三票齐才按组多数计胜，无多数记平；失败组和缺票组单列，不列入可比完成组。成本按批次含失败及重试，零采用或成功片采用未知时不计算每采用成本。缺票、缺片、超支均标 incomplete。完整批次须新版至少赢 8 组且每类胜数不少于负数才给出 explore（建议扩大试用），否则 review（复盘）。这不是统计显著性结论，也不作为自动上线、回退、交付或下载的门槛。
