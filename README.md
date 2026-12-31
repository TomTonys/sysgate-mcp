# sysgate-mcp

给 AI 用的「主机命令白名单网关」：一个跑在被操作机器上的 MCP 服务，只执行管理员写进配置文件 `sysgate.config.yaml` 里的命令。命令/权限不在配置里 → 直接回「无权限，找管理员加」，AI 没法自己扩权。

- 传输：MCP Streamable HTTP（`POST /mcp`），默认监听 `0.0.0.0:8787`
- 鉴权：`Authorization: Bearer <token>`，每个 token 带一份权限清单
- 执行：`argv` 直接 spawn，不经过 shell；参数按配置校验（enum / int / regex / string + 长度）
- 热更新：改完配置保存即生效，不用重启
- 审计：`logs/audit.log`（JSONL）
- 通用：跑在 Ubuntu 就操作 Ubuntu，跑在别的机器就操作那台机器（Linux / macOS；Windows 上 shell 类的 argv 自行适配）

## 目录

```
src/server.mjs           MCP 服务 + HTTP 入口
src/config.mjs           配置加载 / 校验 / 热更新
src/exec.mjs             参数校验、argv 渲染、带超时的 spawn
src/audit.mjs            审计日志
config/sysgate.example.yaml   示例配置（可照抄）
scripts/init-config.mjs  生成带随机 token 的配置
skill/SKILL.md           给 AI 智能体的配套 skill
deploy/sysgate.service   systemd 单元示例
test/smoke.mjs           端到端冒烟测试
```

## 快速开始

```bash
cd sysgate-mcp
npm install

# 1. 生成配置（随机 token，权限 600；token 只显示这一次）
npm run init-config

# 2. 校验配置（不启动）
npm run check

# 3. 启动
npm start
```

启动后：

```
MCP:  http://<本机IP>:8787/mcp
健康: http://<本机IP>:8787/healthz
```

冒烟测试（起一个临时端口、临时配置，跑完自动清理）：

```bash
npm test
```

## 配置说明 `sysgate.config.yaml`

```yaml
server:
  host: 0.0.0.0        # 局域网访问；只给本机用改成 127.0.0.1
  port: 8787
  path: /mcp
  auditLog: logs/audit.log   # 相对配置文件目录；null 关闭
  auditLogArgs: true         # 审计里是否记参数

defaults:
  timeoutMs: 30000
  maxOutputBytes: 65536

tokens:
  - name: ops-bot
    token: "<长随机串>"
    permissions: [read, service]
  # - name: monitor
  #   tokenEnv: SYSGATE_MONITOR_TOKEN
  #   permissions: [read]

commands:
  host.info:
    description: 主机名、内核与架构
    permission: read
    argv: ["uname", "-a"]

  service.restart:
    description: 重启 systemd 服务
    permission: service
    argv: ["systemctl", "restart", "{{unit}}"]
    params:
      unit:
        description: 服务名
        type: enum
        values: ["nginx", "dsh"]
        required: true
```

### 字段

| 字段 | 说明 |
|---|---|
| `tokens[].name` | 调用方名字，写进审计 |
| `tokens[].token` / `tokenEnv` | 密钥本体，或从环境变量读（`tokenEnv` 优先） |
| `tokens[].permissions` | 这个 token 能用的权限名，任意字符串 |
| `commands.<name>.permission` | 执行该命令需要的权限名（默认 `default`） |
| `commands.<name>.argv` | 参数数组，第一个是可执行文件；`{{参数名}}` 占位符会被替换 |
| `commands.<name>.params.<p>.type` | `string` / `int` / `enum` / `regex` |
| `params.<p>.values` | enum 的可选值 |
| `params.<p>.pattern` | regex 的正则 |
| `params.<p>.min` / `max` / `maxLength` | 数值范围 / 字符串长度上限 |
| `params.<p>.default` | 不传时的默认值；有默认值即视为非必填 |
| `params.<p>.required` | 是否必填（写了 `default` 时默认 false） |
| `commands.<name>.cwd` | 工作目录，相对配置文件目录 |
| `commands.<name>.timeoutMs` | 该命令超时 |
| `commands.<name>.maxOutputBytes` | 该命令 stdout / stderr 各自保留上限 |

**权限模型**：`token.permissions` 包含 `command.permission` 才允许执行。命令不在 `commands` 里 → 「不在白名单」；命令在但权限不够 → 「需要权限 X」；两种都提示去找管理员。

### 简短写法 `loose`（开放参数的命令）

只读查询类命令可以一行一条，不必写完整块：

```yaml
loose:
  permission: read          # 这一组统一权限（默认 default）
  description: 开放参数命令  # 可选，展开后命令的描述
  maxLength: 200            # 参数最大长度，默认 200
  allow: ["netstat", "ps", "ss", "df"]   # 只写可执行文件名
```

等价于给 `allow` 里每个名字自动展开成：

```yaml
netstat:
  description: 运行 netstat（参数开放，不经过 shell）
  permission: read
  argv: ["netstat", "{{args}}"]
  params:
    args: { type: string, default: "", maxLength: 200 }
```

AI 调用：`system_run_command({command: "netstat", args: {args: "-tulnp"}})`。

- 参数是**一个字符串**，不经过 shell，多个参数用空格分隔；`;`、`|` 不会被执行。
- `allow` 里的名字和 `commands` 冲突会报错；`loose` 里的名字不能含空白。
- 只放只读、参数无害的查询命令（`netstat` / `ps` / `ss` / `df` / `free` / `ip` 这类）。像 `ssh`（`-o ProxyCommand=`）、`find`（`-exec`）、`awk`（`system()`）这种带选项能间接执行东西的，不要放进 `loose`。

**热更新**：保存配置后下一次请求自动重载；新配置校验失败时继续用上一版并在终端打错误。`server.port/host/path` 的改动需要重启。

## 给 AI 智能体接入

### 1) 连 MCP

DSH（`~/.dsh/profiles/web/mcp.yml`，由「MCP 管理」插件维护）：

```yaml
servers:
  - name: sysgate
    transport: streamable-http
    url: http://<主机IP>:8787/mcp
    headers:
      Authorization: Bearer <token>
```

接入后工具名是 `mcp__sysgate__system_list_commands` 和 `mcp__sysgate__system_run_command`。

其它支持 Streamable HTTP 的 MCP 客户端：填 URL + `Authorization` header 即可。

### 2) 装 skill

把 `skill/SKILL.md` 放到 DSH 扫描的 skills 目录（任选其一）：

- 项目级：`<项目根>/.dsh/skills/sysgate/SKILL.md`
- 用户级：`~/.dsh/skills/sysgate/SKILL.md`

skill 内容只教 AI 怎么用工具、被拒绝时怎么转告用户，不含任何 token。

## 部署为 systemd 服务

```bash
sudo mkdir -p /opt/sysgate-mcp && sudo cp -r . /opt/sysgate-mcp
cd /opt/sysgate-mcp && sudo npm install --omit=dev
sudo npm run init-config
sudo mkdir -p /etc/sysgate && sudo mv sysgate.config.yaml /etc/sysgate/config.yaml
```

编辑 `deploy/sysgate.service` 里的路径与 `User=`，然后：

```bash
sudo cp deploy/sysgate.service /etc/systemd/system/sysgate.service
sudo systemctl daemon-reload
sudo systemctl enable --now sysgate
journalctl -u sysgate -f
```

### 一键管理脚本 `scripts/sysgate-manager.sh`

不想手动抄上面的步骤，可以用脚本（需要 root + systemd）：

```bash
sudo ./scripts/sysgate-manager.sh install   # 装到 /opt/sysgate-mcp，生成 /opt/sysgate-mcp/sysgate.config.yaml，注册并启动 systemd
sudo ./scripts/sysgate-manager.sh update    # git pull → 装依赖 → 校验配置 → 重启
sudo ./scripts/sysgate-manager.sh start | stop | restart | status
sudo ./scripts/sysgate-manager.sh logs      # 最后 50 行；logs -f 跟随；logs -n 200 看更多
```

可用选项（也认环境变量）：`--prefix DIR`（默认 `/opt/sysgate-mcp`）、`--config FILE`（默认 `<prefix>/sysgate.config.yaml`，即 `/opt/sysgate-mcp/sysgate.config.yaml`）、`--unit NAME`（默认 `sysgate`）、`--user USER`（默认 `root`）、`--repo URL`（update 时拉哪个仓库，默认用安装目录的 origin）、`--no-install-deps`。
`install` 不会覆盖已有的配置文件；第一次会生成带随机 token 的配置并把 token 打印一次。

> 如果命令要 root 权限（如 `systemctl restart`），要么服务用 root 跑（爆炸半径大），要么给服务用户配对应的 sudoers 白名单再让命令走 `sudo -n`。

## 审计

`logs/audit.log`，每行一条：

```json
{"ts":"2026-12-30T...Z","ip":"192.168.1.20","token":"ops-bot","command":"service.restart","args":{"unit":"nginx"},"outcome":"ok","execOutcome":"ok","exitCode":0,"durationMs":42}
```

被拒绝的请求也会记：`"outcome":"denied"`，`"reason"` 是 `command_not_configured` / `missing_permission` / `invalid_args` / `token_removed`。

## 安全提醒

- 白名单的生产者不是 AI，是管理员——**不要**为了省事把 `bash -lc {{cmd}}` 这类命令加进去给不信任的调用方。
- `token` 用 `npm run init-config` 生成的长随机串；配置文件权限 600。
- 局域网监听时，防火墙只放行可信来源；不要直接暴露公网。
- `argv` 直接 spawn，不经 shell：`;`、`|`、`$()` 在普通参数里只是字面量，不会被解释。
- 参数校验发生在拼接之前；enum 是防注入最稳的类型。

## 常见问题

**Q: 为什么 AI 说没权限但我配置里明明写了？**
看一眼 token 的 `permissions` 是否包含该命令的 `permission`；`npm run check` 会打印每条命令与各自权限。

**Q: 改了配置没生效？**
下一次请求会热重载；如果终端有「配置热更新失败」的日志，说明新配置没通过校验，按报错改。端口/路径改动需重启。

**Q: 怎么不改 token 加一个新调用方？**
在 `tokens` 里加一项（建议用 `tokenEnv`），保存即可，新 token 立即可用。

**Q: 输出太大？**
默认单条命令 stdout / stderr 各保留 64KB，超出会标记「已截断」，可在命令或 `defaults` 里调 `maxOutputBytes`。
