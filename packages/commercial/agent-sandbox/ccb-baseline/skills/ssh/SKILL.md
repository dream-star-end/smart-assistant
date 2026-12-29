---
name: ssh
description: 使用容器内置 OpenSSH 客户端（ssh/scp/sftp/ssh-keygen）连接远程主机、拷文件或管理密钥。用户要 SSH 登录、scp/sftp、生成密钥，或在自用 V5 实例用 host 通道操作宿主机时使用。
tags: [ssh, scp, sftp, openssh, host, reference-for:platform-capabilities]
priority: 4
---

# SSH：区分远程连接和自用宿主通道

- **外部主机**：仅连接用户明确授权的目标。容器已提供 `/usr/bin/ssh`、`scp`、`sftp`、`ssh-keygen`、`ssh-add`、`ssh-agent`、`ssh-keyscan`。`~/.local/bin` 中的旧副本可能遮蔽系统工具；用 `command -v ssh ssh-keygen scp sftp` 核对，优先系统路径。缺失则报告镜像问题，需按维护流程更新 runtime image；不要 `apt install openssh-client` 或复制二进制到用户目录。
- **自用 V5 本机宿主**：仅在已授权且提供 `~/.local/bin/host` 的管理员容器里使用。只读示例 `host hostname`；多个命令作为一个引号参数传入，不要写成 `host cmd ...`。商业版没有这条通道；连接失败不改变授权范围。

## 验证与失败处理

- 首次连接核验目标指纹；`Host key verification failed` 时停止，核对已知和当前指纹，获确认后再更新。不得关闭主机校验或擅删 `known_hosts`。
- 仅在明确需要时用 `ssh-keygen` 生成密钥，先确认目标文件不存在，避免覆盖。密钥目录权限 `700`、私钥 `600`，只交付 `.pub`。**永远不要在回复里打印私钥内容**，不复制私钥到远端，不索要口令。
- `Permission denied (publickey)` 时核对目标账号、指定密钥路径、公钥登记和权限；仍未授权即停止。不得改用其他账号重试。传输后核对文件位置和完整性，不把连接成功当作传输完成。
