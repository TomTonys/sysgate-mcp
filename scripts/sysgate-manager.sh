#!/usr/bin/env bash
# sysgate-manager: sysgate MCP 服务的安装、升级、启停、日志管理（systemd）。
#
# 用法:
#   ./scripts/sysgate-manager.sh <命令> [选项]
#
# 命令:
#   install        安装代码到 /opt/sysgate-mcp、装依赖、初始化配置、注册 systemd 并启动
#   update         拉取/更新代码与依赖，然后重启服务
#   start          启动服务
#   stop           停止服务
#   restart        重启服务
#   status         查看服务状态
#   logs [-f] [-n N]   查看日志（默认最后 50 行；-f 跟随）
#   help           显示帮助
#
# 常用选项（也可用环境变量）:
#   --prefix DIR       安装目录             (默认 /opt/sysgate-mcp  或 SYSGATE_PREFIX)
#   --config FILE      systemd 用的配置文件 (默认 <prefix>/sysgate.config.yaml 或 SYSGATE_CONFIG)
#   --unit NAME        systemd 单元名       (默认 sysgate           或 SYSGATE_UNIT)
#   --user USER        服务运行用户          (默认 root              或 SYSGATE_USER)
#   --repo URL         升级用的 git 仓库地址 (默认用现有 origin    或 SYSGATE_REPO)
#   --no-install-deps  跳过 npm install
#   -f, --follow       logs 时跟随输出
#   -n N               logs 显示最后 N 行（默认 50）
#
# 例子:
#   sudo ./scripts/sysgate-manager.sh install
#   sudo ./scripts/sysgate-manager.sh update
#   ./scripts/sysgate-manager.sh logs -f
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

PREFIX="${SYSGATE_PREFIX:-/opt/sysgate-mcp}"
CONFIG="${SYSGATE_CONFIG:-}"
UNIT="${SYSGATE_UNIT:-sysgate}"
SYSTEMD_DIR="${SYSGATE_SYSTEMD_DIR:-/etc/systemd/system}"
SERVICE_USER="${SYSGATE_USER:-root}"
REPO="${SYSGATE_REPO:-}"
NODE_BIN="${SYSGATE_NODE:-$(command -v node || true)}"
INSTALL_DEPS=1
FOLLOW=0
LINES=50

c_ok()   { printf '✅ %s\n' "$*"; }
c_info() { printf '→ %s\n' "$*"; }
c_warn() { printf '⚠️  %s\n' "$*" >&2; }
c_err()  { printf '❌ %s\n' "$*" >&2; }
die()    { c_err "$*"; exit 1; }

usage() {
  sed -n '2,31p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

# ---------- 参数解析 ----------
CMD="${1:-help}"; shift || true
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2 ;;
    --config) CONFIG="$2"; shift 2 ;;
    --unit) UNIT="$2"; shift 2 ;;
    --user) SERVICE_USER="$2"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    --no-install-deps) INSTALL_DEPS=0; shift ;;
    -f|--follow) FOLLOW=1; shift ;;
    -n) LINES="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数: $1（用 help 看用法）" ;;
  esac
done

[ -n "${CONFIG}" ] || CONFIG="${PREFIX}/sysgate.config.yaml"

UNIT_FILE="${SYSTEMD_DIR}/${UNIT}.service"
SERVICE_JSON="${PREFIX}/package.json"

require_root() {
  [ "$(id -u)" -eq 0 ] || die "需要 root 权限（用 sudo 运行）"
}

require_systemd() {
  command -v systemctl >/dev/null 2>&1 || die "找不到 systemctl：这台机器可能不是 systemd 系统"
  if [ "${SYSGATE_ASSUME_SYSTEMD:-0}" != "1" ] && [ ! -d /run/systemd/system ]; then
    die "systemd 没有在运行，无法管理服务"
  fi
}

require_node() {
  [ -n "${NODE_BIN}" ] && [ -x "${NODE_BIN}" ] || die "找不到 node：请先安装 Node.js (>=20)，或用 SYSGATE_NODE 指定完整路径"
  local v
  v="$(${NODE_BIN} -v 2>/dev/null | sed 's/^v//')"
  local major="${v%%.*}"
  [ "${major:-0}" -ge 20 ] 2>/dev/null || die "Node 版本太低（当前 ${v:-未知}，需要 >=20）"
}

npm_install() {
  [ "${INSTALL_DEPS}" -eq 1 ] || return 0
  c_info "安装依赖（npm install --omit=dev）…"
  if [ -f "${PREFIX}/package-lock.json" ] && command -v npm >/dev/null 2>&1; then
    (cd "${PREFIX}" && npm install --omit=dev --no-audit --no-fund)
  else
    (cd "${PREFIX}" && npm install --omit=dev --no-audit --no-fund)
  fi
}

# ---------- 安装 ----------
ensure_config() {
  if [ -f "${CONFIG}" ]; then
    chmod 600 "${CONFIG}" || true
    c_info "配置文件已存在，保留不动: ${CONFIG}"
    return 0
  fi
  local example="${PREFIX}/config/sysgate.example.yaml"
  [ -f "${example}" ] || die "找不到示例配置 ${example}"
  mkdir -p "$(dirname "${CONFIG}")"
  cp "${example}" "${CONFIG}"
  chmod 600 "${CONFIG}"
  # 生成一个随机 token 替换示例占位符
  local tok
  tok="$(${NODE_BIN} -e 'console.log(require("crypto").randomBytes(24).toString("base64url"))')"
  ${NODE_BIN} -e '
    const fs = require("fs");
    const p = process.argv[1];
    const t = fs.readFileSync(p, "utf8").replace("REPLACE_WITH_A_LONG_RANDOM_TOKEN", process.argv[2]);
    fs.writeFileSync(p, t);
  ' "${CONFIG}" "${tok}"
  chmod 600 "${CONFIG}"
  c_ok "已生成配置 ${CONFIG}（权限 600），里面的 token（只显示这一次）:"
  printf '\n  %s\n\n' "${tok}"
  c_warn "把上面这个 token 记下来配给 MCP 客户端；之后要改命令/权限，直接编辑 ${CONFIG}。"
}

write_unit() {
  mkdir -p "$(dirname "${UNIT_FILE}")"
  local group="${SERVICE_GROUP:-}"
  if [ -z "${group}" ]; then
    group="$(id -gn "${SERVICE_USER}" 2>/dev/null || echo "${SERVICE_USER}")"
  fi
  cat > "${UNIT_FILE}" <<EOF
[Unit]
Description=sysgate MCP gateway (whitelisted host commands for AI)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${PREFIX}
ExecStart=${NODE_BIN} ${PREFIX}/src/server.mjs --config ${CONFIG}
Restart=on-failure
RestartSec=3
User=${SERVICE_USER}
Group=${group}

NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true

[Install]
WantedBy=multi-user.target
EOF
  chmod 644 "${UNIT_FILE}"
  systemctl daemon-reload
  systemctl enable "${UNIT}" >/dev/null 2>&1 || systemctl enable "${UNIT}"
}

healthz_url() {
  local host port path
  host="$(awk '/^[[:space:]]*host:/{print $2; exit}' "${CONFIG}" 2>/dev/null || true)"
  port="$(awk '/^[[:space:]]*port:/{print $2; exit}' "${CONFIG}" 2>/dev/null || true)"
  path="$(awk '/^[[:space:]]*path:/{print $2; exit}' "${CONFIG}" 2>/dev/null || true)"
  [ -n "${host}" ] || host="0.0.0.0"
  [ -n "${port}" ] || port="8787"
  case "${host}" in 0.0.0.0|::|"[::]") host="127.0.0.1" ;; esac
  printf 'http://%s:%s/healthz' "${host}" "${port}"
}

wait_health() {
  local url="$1" i
  command -v curl >/dev/null 2>&1 || { c_warn "没装 curl，跳过健康检查"; return 0; }
  for i in $(seq 1 20); do
    if curl -fsS -m 2 "${url}" >/dev/null 2>&1; then
      c_ok "健康检查通过: ${url}"
      return 0
    fi
    sleep 0.5
  done
  c_warn "健康检查没通过（${url}），看看日志: journalctl -u ${UNIT} -n 50"
  return 1
}

do_install() {
  require_root; require_node; require_systemd
  local src
  if [ -f "${SRC_DIR}/src/server.mjs" ]; then src="${SRC_DIR}"
  elif [ -f "${PREFIX}/src/server.mjs" ]; then src="${PREFIX}"
  else die "找不到项目源码（既不在 ${SRC_DIR}，也不在 ${PREFIX}）"; fi

  c_info "安装代码: ${src} → ${PREFIX}"
  mkdir -p "${PREFIX}"
  if [ "${src}" != "${PREFIX}" ]; then
    # 不要覆盖配置/日志/依赖
    (cd "${src}" && tar --exclude='./node_modules' --exclude='./.git' --exclude='./sysgate.config.yaml' --exclude='./logs' -cf - .) \
      | (cd "${PREFIX}" && tar -xf -)
  fi

  npm_install
  ensure_config
  write_unit
  c_info "校验配置…"
  ${NODE_BIN} "${PREFIX}/src/server.mjs" --check --config "${CONFIG}" || die "配置校验失败，未启动服务"
  c_info "启动服务…"
  systemctl restart "${UNIT}"
  wait_health "$(healthz_url)" || true
  c_ok "安装完成。服务：${UNIT}，配置：${CONFIG}，安装目录：${PREFIX}"
  echo "    查看状态: systemctl status ${UNIT}"
  echo "    查看日志: journalctl -u ${UNIT} -f"
}

# ---------- 更新 ----------
do_update() {
  require_root; require_node; require_systemd
  [ -d "${PREFIX}/src" ] || die "还没安装（找不到 ${PREFIX}/src）。先跑 install。"
  [ -n "${REPO}" ] || REPO="$(git -C "${PREFIX}" remote get-url origin 2>/dev/null || true)"

  if command -v git >/dev/null 2>&1 && [ -n "${REPO}" ]; then
    if [ ! -d "${PREFIX}/.git" ]; then
      c_warn "${PREFIX} 不是 git 仓库，按「更新源码文件」处理（会下载 ${REPO} 到临时目录再覆盖）；建议改用 git clone 安装。"
      local tmp
      tmp="$(mktemp -d)"
      c_info "拉取 ${REPO}…"
      git clone --depth 1 "${REPO}" "${tmp}/src" || { rm -rf "${tmp}"; die "git clone 失败: ${REPO}"; }
      (cd "${tmp}/src" && tar --exclude='./node_modules' --exclude='./.git' --exclude='./sysgate.config.yaml' --exclude='./logs' -cf - .) \
        | (cd "${PREFIX}" && tar -xf -)
      rm -rf "${tmp}"
    else
      c_info "git pull（${REPO}）…"
      (cd "${PREFIX}" && git pull --ff-only) || die "git pull 失败（可能有本地改动，或在错误的分支上）"
    fi
  else
    c_warn "没有 git 仓库地址（--repo），跳过代码拉取；只更新依赖并重启。"
  fi

  npm_install
  c_info "校验配置…"
  ${NODE_BIN} "${PREFIX}/src/server.mjs" --check --config "${CONFIG}" || die "配置校验失败，未重启服务"
  c_info "重启服务…"
  systemctl restart "${UNIT}"
  wait_health "$(healthz_url)" || true
  c_ok "更新完成。"
}

# ---------- 启停/状态/日志 ----------
do_start()   { require_root; require_systemd; systemctl start "$UNIT"; c_ok "已启动 ${UNIT}"; }
do_stop()    { require_root; require_systemd; systemctl stop "$UNIT";  c_ok "已停止 ${UNIT}"; }
do_restart() { require_root; require_systemd; systemctl restart "$UNIT"; c_ok "已重启 ${UNIT}"; wait_health "$(healthz_url)" || true; }
do_status()  { require_systemd; systemctl status "$UNIT" --no-pager || true; }
do_logs() {
  require_systemd
  if [ "${FOLLOW}" -eq 1 ]; then
    journalctl -u "$UNIT" -n "$LINES" -f
  else
    journalctl -u "$UNIT" -n "$LINES" --no-pager
  fi
}

case "${CMD}" in
  install) do_install ;;
  update)  do_update ;;
  start)   do_start ;;
  stop)    do_stop ;;
  restart) do_restart ;;
  status)  do_status ;;
  logs)    do_logs ;;
  help|-h|--help) usage ;;
  *) usage; die "未知命令: ${CMD}" ;;
esac
