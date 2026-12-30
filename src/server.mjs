#!/usr/bin/env node
// sysgate: whitelisted host-command gateway exposed as an MCP server (Streamable HTTP).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { ConfigStore, findToken, ConfigError } from './config.mjs';
import { resolveArgs, renderArgv, runCommand, resolveCwd } from './exec.mjs';
import { appendAudit } from './audit.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const MAX_BODY_BYTES = 1024 * 1024;

const ts = () => new Date().toISOString();
const log = (...a) => console.log(`[${ts()}]`, ...a);

function usage() {
  return `sysgate-mcp ${PKG.version} — 白名单主机命令 MCP 服务

用法:
  sysgate-mcp [--config <path>] [--check] [--help]

选项:
  --config <path>  配置文件路径 (默认 ./sysgate.config.yaml，其次本包目录下的同名文件)
  --check          只校验配置并打印摘要，不启动服务
  --help           显示本帮助

环境变量:
  SYSGATE_CONFIG   配置文件路径（--config 优先）

MCP 端点:  http://<host>:<port><path>   (默认 /mcp)
鉴权:      Authorization: Bearer <token>
健康检查:  GET /healthz
`;
}

function parseCli(argv) {
  const out = { config: process.env.SYSGATE_CONFIG || null, check: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') {
      out.config = argv[++i];
      if (!out.config) {
        console.error('--config 需要一个路径');
        process.exit(2);
      }
    } else if (a === '--check') out.check = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else {
      console.error(`未知参数: ${a}\n`);
      console.error(usage());
      process.exit(2);
    }
  }
  return out;
}

function resolveConfigPath(cliPath) {
  if (cliPath) return path.resolve(cliPath);
  const candidates = [
    path.resolve(process.cwd(), 'sysgate.config.yaml'),
    path.resolve(__dirname, '..', 'sysgate.config.yaml'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return candidates[0];
}

// ---------- text formatting ----------

const STATUS = {
  ok: '成功',
  non_zero: '失败',
  timeout: '超时',
  signal: '被信号终止',
  spawn_error: '启动失败',
};

function formatCommandList(cfg, token) {
  const names = Object.keys(cfg.commands);
  const head = `当前 token：${token.name}（权限：${token.permissions.join('、') || '无'}）`;
  if (!names.length) {
    return [
      head,
      '',
      '本机白名单里目前没有任何命令。请联系管理员在配置文件 sysgate.config.yaml 的 commands 里添加。',
    ].join('\n');
  }
  const lines = [head, ''];
  for (const [name, cmd] of Object.entries(cfg.commands)) {
    const allowed = token.permissions.includes(cmd.permission);
    lines.push(`${allowed ? '✅' : '⛔'} ${name}${cmd.description ? ` — ${cmd.description}` : ''}`);
    if (!allowed) lines.push(`   需要权限 "${cmd.permission}"（当前 token 没有）`);
    const params = Object.entries(cmd.params);
    if (!params.length) {
      lines.push('   参数：无');
      continue;
    }
    lines.push('   参数：');
    for (const [pname, p] of params) {
      const required = (p.required ?? p.default === undefined) ? '必填' : `可选，默认 ${p.default}`;
      let typeDesc = '字符串';
      if (p.type === 'enum') typeDesc = `可选值：${p.values.map(String).join(' / ')}`;
      else if (p.type === 'regex') typeDesc = `需匹配正则 ${p.pattern}`;
      else if (p.type === 'int') {
        typeDesc =
          p.min !== undefined || p.max !== undefined
            ? `整数（${p.min ?? '-∞'} ~ ${p.max ?? '+∞'}）`
            : '整数';
      }
      lines.push(`   - ${pname}（${typeDesc}；${required}）${p.description ? ` ${p.description}` : ''}`);
    }
  }
  lines.push('', '说明：只能执行标 ✅ 的命令；标 ⛔ 或不在上面的命令会返回无权限。');
  return lines.join('\n');
}

function formatRunResult({ commandName, result, timeoutMs, maxOutputBytes }) {
  const lines = [
    `命令：${commandName}`,
    `状态：${STATUS[result.outcome] ?? result.outcome}${result.exitCode !== null ? `（exit ${result.exitCode}）` : ''}`,
    `耗时：${result.durationMs}ms`,
  ];
  if (result.outcome === 'timeout') lines.push(`说明：超过 ${timeoutMs}ms 已强制终止`);
  if (result.outcome === 'spawn_error' && result.error) lines.push(`说明：${result.error}`);
  if (result.outcome === 'signal' && result.signal) lines.push(`说明：信号 ${result.signal}`);
  lines.push('', 'stdout:', result.stdout || '(空)');
  if (result.stdoutTruncated) lines.push(`（stdout 超过 ${maxOutputBytes} 字节，已截断）`);
  lines.push('', 'stderr:', result.stderr || '(空)');
  if (result.stderrTruncated) lines.push(`（stderr 超过 ${maxOutputBytes} 字节，已截断）`);
  return lines.join('\n');
}

const textResult = (text, isError = false) => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError: true } : {}),
});

// ---------- MCP server ----------

function buildMcpServer({ store, tokenName, ip, audit }) {
  const server = new McpServer(
    { name: 'sysgate', version: PKG.version },
    {
      instructions:
        'sysgate 是本机命令白名单网关：只能执行管理员在配置里登记过的命令。' +
        '执行前先调用 system_list_commands 查看可用命令、参数和权限；' +
        '不在列表里的命令会直接返回无权限，请把提示原样转告用户、让管理员在 sysgate.config.yaml 里添加，不要尝试绕过。',
    },
  );

  server.registerTool(
    'system_list_commands',
    {
      title: '列出本机白名单命令',
      description:
        '列出本机通过 sysgate 开放的命令、参数结构、所需权限，以及当前 token 是否能执行。执行任何命令前先调用它。',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      const cfg = store.get();
      const token = cfg.tokens.find((t) => t.name === tokenName);
      if (!token) {
        return textResult(`❌ 无权限：当前 token「${tokenName}」已不在配置里。请联系管理员检查 sysgate.config.yaml 的 tokens。`, true);
      }
      return textResult(formatCommandList(cfg, token));
    },
  );

  server.registerTool(
    'system_run_command',
    {
      title: '执行白名单命令',
      description:
        '执行一条 sysgate 配置里登记过的命令。只接受 system_list_commands 返回的命令名；参数按该命令的参数说明传。' +
        '不在白名单或没有对应权限时会被拒绝，并提示找管理员添加。',
      inputSchema: {
        command: z.string().min(1).describe('命令名，必须是 system_list_commands 里列出的名字'),
        args: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe('命令参数，形如 {"参数名": "值"}；该命令没有参数就不传'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ command, args }) => {
      const cfg = store.get();
      const token = cfg.tokens.find((t) => t.name === tokenName);
      const base = {
        ip,
        token: tokenName,
        command,
        args: cfg.server.auditLogArgs ? (args ?? {}) : undefined,
      };

      if (!token) {
        audit(cfg, { ...base, outcome: 'denied', reason: 'token_removed' });
        return textResult(
          `❌ 无权限：当前 token「${tokenName}」已不在配置里。请联系管理员检查 sysgate.config.yaml 的 tokens。`,
          true,
        );
      }

      const cmd = Object.hasOwn(cfg.commands, command) ? cfg.commands[command] : undefined;
      if (!cmd) {
        audit(cfg, { ...base, outcome: 'denied', reason: 'command_not_configured' });
        const available = Object.keys(cfg.commands).join('、') || '（当前没有任何命令）';
        return textResult(
          `❌ 无权限：命令「${command}」不在本机白名单里，无法执行。\n` +
            `请联系管理员把它加到 sysgate.config.yaml 的 commands 里（并确认你的 token 有对应权限）后再试。\n` +
            `当前白名单里的命令：${available}`,
          true,
        );
      }

      if (!token.permissions.includes(cmd.permission)) {
        audit(cfg, { ...base, outcome: 'denied', reason: 'missing_permission', permission: cmd.permission });
        return textResult(
          `❌ 无权限：命令「${command}」需要权限 "${cmd.permission}"，当前 token「${token.name}」只有权限：` +
            `${token.permissions.join('、') || '无'}。\n` +
            `请联系管理员在 sysgate.config.yaml 的 tokens 里给这个 token 加上 "${cmd.permission}" 权限后再试。`,
          true,
        );
      }

      const resolved = resolveArgs(cmd, args);
      if (!resolved.ok) {
        audit(cfg, { ...base, outcome: 'denied', reason: 'invalid_args', errors: resolved.errors });
        return textResult(
          `❌ 参数不合法：${resolved.errors.join('；')}\n` +
            `请按 system_list_commands 里「${command}」的参数说明重新调用。`,
          true,
        );
      }

      const argv = renderArgv(cmd, resolved.args);
      const timeoutMs = cmd.timeoutMs ?? cfg.defaults.timeoutMs;
      const maxOutputBytes = cmd.maxOutputBytes ?? cfg.defaults.maxOutputBytes;
      const started = Date.now();
      const result = await runCommand({
        argv,
        cwd: resolveCwd(cmd, cfg._baseDir),
        timeoutMs,
        maxOutputBytes,
        env: process.env,
      });

      audit(cfg, {
        ...base,
        outcome: result.outcome === 'ok' ? 'ok' : 'error',
        execOutcome: result.outcome,
        exitCode: result.exitCode,
        durationMs: Date.now() - started,
      });

      return textResult(
        formatRunResult({ commandName: command, result, timeoutMs, maxOutputBytes }),
        result.outcome !== 'ok',
      );
    },
  );

  return server;
}

// ---------- HTTP ----------

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJsonRpcError(res, status, message, headers = {}) {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: null,
    error: { code: status === 401 ? -32001 : -32603, message },
  });
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function main() {
  const cli = parseCli(process.argv.slice(2));
  if (cli.help) {
    console.log(usage());
    return;
  }

  const configPath = resolveConfigPath(cli.config);
  const store = new ConfigStore(configPath);
  let bootConfig;
  try {
    bootConfig = store.loadInitial();
  } catch (e) {
    console.error(`❌ ${e instanceof ConfigError ? e.message : e.stack || e.message}`);
    process.exit(1);
  }

  const printWarnings = (ws) => {
    for (const w of ws) console.warn(`⚠️  ${w}`);
  };
  printWarnings(store.warnings);

  if (cli.check) {
    const cfg = store.config;
    console.log(`✅ 配置 OK: ${configPath}`);
    console.log(`   监听: ${cfg.server.host}:${cfg.server.port}${cfg.server.path}`);
    console.log(`   白名单命令 (${Object.keys(cfg.commands).length}): ${Object.keys(cfg.commands).join(', ') || '（空）'}`);
    console.log(`   调用方 token (${cfg.tokens.length}): ${cfg.tokens.map((t) => `${t.name}[${t.permissions.join('|') || '-'}]`).join(', ')}`);
    return;
  }

  store.onReload = (warnings) => {
    log(`配置已热更新: ${configPath}（${Object.keys(store.config.commands).length} 条命令, ${store.config.tokens.length} 个 token）`);
    printWarnings(warnings);
  };
  store.onReloadError = (e) => {
    console.error(`⚠️  配置热更新失败，继续用上一版: ${e.message}`);
  };

  const mcpPath = bootConfig.server.path;
  const audit = (cfg, entry) => appendAudit(cfg, entry);

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');

      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, service: 'sysgate', version: PKG.version }));
        return;
      }

      if (url.pathname !== mcpPath) {
        sendJsonRpcError(res, 404, `未知路径 ${url.pathname}，MCP 端点是 ${mcpPath}`);
        return;
      }

      if (req.method !== 'POST') {
        sendJsonRpcError(res, 405, '该 MCP 端点只接受 POST', { Allow: 'POST' });
        return;
      }

      const cfg = store.get();
      const auth = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
      const secret = auth?.[1]?.trim();
      const token = secret ? findToken(cfg, secret) : null;
      if (!token) {
        const ip = req.socket.remoteAddress ?? 'unknown';
        console.warn(`[${ts()}] 鉴权失败来自 ${ip}`);
        sendJsonRpcError(res, 401, '未授权：需要有效的 Authorization: Bearer <token>', {
          'WWW-Authenticate': 'Bearer realm="sysgate"',
        });
        return;
      }

      const body = await readJsonBody(req).catch((e) => {
        sendJsonRpcError(res, e.status ?? 400, e.message);
        return undefined;
      });
      if (body === undefined) return;

      const mcp = buildMcpServer({
        store,
        tokenName: token.name,
        ip: req.socket.remoteAddress ?? 'unknown',
        audit,
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      const cleanup = () => {
        Promise.resolve(transport.close()).catch(() => {});
        Promise.resolve(mcp.close()).catch(() => {});
      };
      res.on('close', cleanup);

      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      console.error(`[${ts()}] 请求处理出错: ${e.stack || e.message}`);
      if (!res.headersSent) sendJsonRpcError(res, 500, '服务内部错误');
      else res.end();
    }
  });

  httpServer.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`❌ 端口 ${bootConfig.server.port} 已被占用`);
    else console.error(`❌ HTTP 服务出错: ${e.message}`);
    process.exit(1);
  });

  httpServer.listen(bootConfig.server.port, bootConfig.server.host, () => {
    const { host, port, path: p } = bootConfig.server;
    log(`sysgate-mcp ${PKG.version} 已启动`);
    log(`  配置: ${configPath}`);
    log(`  MCP:  http://${host}:${port}${p}`);
    log(`  健康: http://${host}:${port}/healthz`);
    log(`  命令: ${Object.keys(bootConfig.commands).join(', ') || '（无）'}`);
    if (host === '0.0.0.0' || host === '::') {
      log('  监听所有网卡：请确认防火墙只放行可信来源，并且 token 足够长。');
    }
  });

  const shutdown = (sig) => {
    log(`收到 ${sig}，停止服务…`);
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main();
