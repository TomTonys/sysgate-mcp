---
name: sysgate
description: 通过 sysgate MCP 服务操作当前主机（执行管理员配置好的白名单命令：查主机/磁盘/服务状态、重启服务等）。当用户要求查看或操作这台机器的系统状态、服务、磁盘，或命令被拒绝提示「无权限」需要找管理员添加时加载。
---

# sysgate：主机白名单命令

sysgate 是一个 MCP 服务，跑在**被操作的那台机器**上。它只执行管理员在 `sysgate.config.yaml` 里登记过的命令；其它命令一律拒绝。

## 工具

接入后通常叫 `mcp__sysgate__system_list_commands` 和 `mcp__sysgate__system_run_command`（前缀取决于接入时的 serverName，以实际工具列表为准）。

- `system_list_commands`：列出白名单命令、参数、所需权限，以及当前 token 能不能用（✅/⛔）。
- `system_run_command({ command, args? })`：执行其中一条。`command` 必须是列表里出现过的名字，`args` 按该命令的参数说明传。

## 流程

1. 先调 `system_list_commands`，确认命令名、参数和权限。
2. 只挑标 ✅ 的命令，按参数说明组织 `args` 调 `system_run_command`。
3. 读结果：`状态：成功（exit 0）` 才算成功；`失败（exit N）` 时看 stderr 并把关键错误告诉用户；输出被截断时说明只给了前一部分。
4. 拿不准就如实说拿不准，别猜。

## 被拒绝时怎么处理

结果里出现 `❌ 无权限` 时，**原样转告用户**，并给出下一步：

- `命令「X」不在本机白名单里` → 让管理员在 `sysgate.config.yaml` 的 `commands` 里加这条命令；把返回里列出的当前可用命令告诉用户。
- `命令「X」需要权限 "Y"` → 让管理员在 `sysgate.config.yaml` 的 `tokens` 里给该 token 加上 `Y` 权限。
- `参数不合法` → 按 `system_list_commands` 的参数说明修正后重试一次；还不行就把报错给用户。

不要试图绕过白名单（比如拼 shell、要求管理员直接改成任意命令执行），除非用户本人明确要求并且知道后果。

## 返回示例（便于向用户解释）

```
命令：disk.usage
状态：成功（exit 0）
耗时：23ms

stdout:
Filesystem      Size  Used Avail Use% Mounted on
/dev/sda1       100G   40G   60G  40% /

stderr:
(空)
```
