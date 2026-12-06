#!/bin/sh
# oc-plugin — canonical in-container CLI for declarative-http and managed-browser
# Plugins (sandboxed-local is not wired on the master; see OCV5-383 FINDINGS). Credentials/browser state remain on the master; this
# wrapper sends only container identity + stdin JSON to /v3/plugins/*.
set -e
SELF_ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
# help-fast-path: stdout usage + exit 0; do not start tsx/node/network.
if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ] || [ "${1:-}" = "help" ]; then
  cat <<'EOF'
Usage: oc-plugin <command> [options]

Commands:
  list                                    列出当前可调用的插件目标与操作
  catalog [query]                         列出已安装的可用插件(可选关键词搜索)
  describe <plugin> [<action>]           查看操作说明与参数结构
  call <plugin> <action> [options]        调用插件操作(params 从 stdin 读 JSON)
  mcp list                                列出当前已启用的 Remote MCP 服务与工具摘要
  mcp probe <url> [--transport <type>]    探测免鉴权公开 Remote MCP 服务并发现工具
  mcp add --name <名称> --url <https://...> [--slug <slug>] [--transport <type>]
                                          挂载免鉴权公开 Remote MCP 服务并立即生效

Options (call):
  --account <targetId>       指定目标(同一插件有多个账户时必填)
  --confirm <id>             执行已被用户在确认卡批准的插件写操作
  --out <file>               结果含文件时,解码 base64 落盘到 <file>(只打印路径与大小)

Options (mcp):
  --transport <streamable-http|sse>  指定 Remote MCP 传输协议(默认 streamable-http)
  --name <名称>                      服务显示名称(mcp add 必填)
  --url <https://...>                公网 HTTPS MCP 地址(mcp add 必填)
  --slug <slug>                      自定义短标识(mcp add 可选)
EOF
  exit 0
fi

cd /opt/openclaude
exec npx --no-install tsx packages/gateway/src/ocPluginCli.ts "$@"
