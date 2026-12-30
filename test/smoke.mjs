// End-to-end smoke test: boots a real server on a random port with a temp config,
// exercises the MCP client over Streamable HTTP, hot reload, audit log, auth failures.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const tmpDir = path.join(__dirname, '.tmp-smoke');
const tokenRead = 'smoke-read-' + randomBytes(16).toString('hex');
const tokenNoPerm = 'smoke-none-' + randomBytes(16).toString('hex');

let passed = 0;
const failures = [];
const check = (label, cond, detail = '') => {
  if (cond) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function writeConfig(file, { port, extraCommands = '' }) {
  const yaml = `server:
  host: 127.0.0.1
  port: ${port}
  path: /mcp
  auditLog: audit.log
  auditLogArgs: true

defaults:
  timeoutMs: 5000
  maxOutputBytes: 4096

tokens:
  - name: reader
    token: ${tokenRead}
    permissions: [read]
  - name: nobody
    token: ${tokenNoPerm}
    permissions: []

commands:
  echo:
    description: echo test
    permission: read
    argv: ["echo", "hello", "{{who}}"]
    params:
      who:
        type: enum
        values: ["world", "there"]
        default: "world"
  secret:
    permission: admin
    argv: ["echo", "top-secret"]
  slow:
    permission: read
    argv: ["sleep", "5"]
    timeoutMs: 300
  big:
    permission: read
    argv: ["node", "-e", "process.stdout.write('x'.repeat(20000))"]
    maxOutputBytes: 100
  fail:
    permission: read
    argv: ["node", "-e", "console.error('boom'); process.exit(3)"]
${extraCommands}`;
  fs.writeFileSync(file, yaml);
}

async function waitForHealth(url, child, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`服务提前退出，exit=${child.exitCode}`);
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  throw new Error('等待 /healthz 超时');
}

async function connect(port, token) {
  const client = new Client({ name: 'sysgate-smoke', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

const callRun = async (client, args) => {
  const r = await client.callTool({ name: 'system_run_command', arguments: args });
  return { text: r.content?.map((c) => c.text).join('\n') ?? '', isError: r.isError === true };
};

async function main() {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  const configPath = path.join(tmpDir, 'config.yaml');
  const port = await freePort();
  writeConfig(configPath, { port });

  let serverLog = '';
  const child = spawn(process.execPath, [path.join(pkgRoot, 'src', 'server.mjs'), '--config', configPath], {
    cwd: pkgRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => (serverLog += d));
  child.stderr.on('data', (d) => (serverLog += d));

  let reader;
  let nobody;
  try {
    console.log(`\n启动服务 127.0.0.1:${port}`);
    await waitForHealth(`http://127.0.0.1:${port}/healthz`, child);
    console.log(`  ✓ /healthz 200`);

    // --- HTTP auth layer ---
    const post = (headers) =>
      fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: '{}',
      });
    check('无 token → 401', (await post({})).status === 401);
    check('错 token → 401', (await post({ Authorization: 'Bearer nope-nope-nope-nope' })).status === 401);
    check('错误路径 → 404', (await fetch(`http://127.0.0.1:${port}/nope`)).status === 404);
    check('GET /mcp → 405', (await fetch(`http://127.0.0.1:${port}/mcp`)).status === 405);

    // --- MCP layer ---
    console.log('\nMCP 连接与工具');
    reader = await connect(port, tokenRead);
    const { tools } = await reader.listTools();
    const names = tools.map((t) => t.name).sort();
    check('工具列表 = system_list_commands + system_run_command', names.join(',') === 'system_list_commands,system_run_command', names.join(','));

    const list = (await reader.callTool({ name: 'system_list_commands', arguments: {} })).content[0].text;
    check('列表含 ✅ echo', list.includes('✅ echo'));
    check('列表含 ⛔ secret + 权限提示', list.includes('⛔ secret') && list.includes('需要权限 "admin"'));
    check('列表显示当前 token 权限', list.includes('当前 token：reader') && list.includes('权限：read'));

    console.log('\n白名单执行');
    let r = await callRun(reader, { command: 'echo' });
    check('echo 默认参数 → hello world', r.text.includes('hello world') && !r.isError, r.text);

    r = await callRun(reader, { command: 'echo', args: { who: 'there' } });
    check('echo 参数 → hello there', r.text.includes('hello there') && !r.isError);

    r = await callRun(reader, { command: 'echo', args: { who: 'nope' } });
    check('非法 enum → 参数不合法', r.isError && r.text.includes('参数不合法') && r.text.includes('只能是'), r.text);

    r = await callRun(reader, { command: 'echo', args: { bogus: 'x' } });
    check('未知参数 → 参数不合法', r.isError && r.text.includes('未知参数'));

    r = await callRun(reader, { command: 'ls' });
    check('配置外命令 → 不在白名单', r.isError && r.text.includes('不在本机白名单') && r.text.includes('管理员') && r.text.includes('echo'), r.text);

    r = await callRun(reader, { command: 'secret' });
    check('权限不够 → 需要权限 admin', r.isError && r.text.includes('需要权限 "admin"') && r.text.includes('tokens'), r.text);

    r = await callRun(reader, { command: 'fail' });
    check('非零退出 → 失败(exit 3) + stderr', r.isError && r.text.includes('失败（exit 3）') && r.text.includes('boom'), r.text);

    r = await callRun(reader, { command: 'slow' });
    check('超时 → 状态：超时', r.isError && r.text.includes('超时') && r.text.includes('300ms'), r.text);

    r = await callRun(reader, { command: 'big' });
    check('输出截断 → 提示已截断', r.text.includes('已截断') && r.text.length < 2000, `len=${r.text.length}`);

    console.log('\n配置热更新');
    writeConfig(configPath, {
      port,
      extraCommands: `  reloaded.cmd:\n    description: hot reload test\n    permission: read\n    argv: ["echo", "reloaded-ok"]\n`,
    });
    await sleep(50);
    const list2 = (await reader.callTool({ name: 'system_list_commands', arguments: {} })).content[0].text;
    check('热更新后列表出现 reloaded.cmd', list2.includes('reloaded.cmd'));
    r = await callRun(reader, { command: 'reloaded.cmd' });
    check('热更新命令可执行', r.text.includes('reloaded-ok') && !r.isError, r.text);

    console.log('\n无任何权限的 token');
    nobody = await connect(port, tokenNoPerm);
    const list3 = (await nobody.callTool({ name: 'system_list_commands', arguments: {} })).content[0].text;
    check('列表标 ⛔ echo', list3.includes('⛔ echo'));
    r = await callRun(nobody, { command: 'echo' });
    check('无权限 token 执行 → 需要权限 read', r.isError && r.text.includes('需要权限 "read"') && r.text.includes('nobody'), r.text);

    console.log('\n审计日志');
    const auditLines = fs
      .readFileSync(path.join(tmpDir, 'audit.log'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    check('记录了成功执行', auditLines.some((l) => l.token === 'reader' && l.command === 'echo' && l.outcome === 'ok'));
    check('记录了白名单拒绝', auditLines.some((l) => l.outcome === 'denied' && l.reason === 'command_not_configured'));
    check('记录了权限拒绝', auditLines.some((l) => l.outcome === 'denied' && l.reason === 'missing_permission'));
    check('记录了参数拒绝', auditLines.some((l) => l.outcome === 'denied' && l.reason === 'invalid_args'));
    check('审计带远端 IP', auditLines.every((l) => typeof l.ip === 'string' && l.ip.length > 0));
  } catch (e) {
    failures.push(`异常: ${e.message}`);
    console.error(`\n✗ 异常: ${e.stack || e.message}`);
  } finally {
    try {
      await reader?.close();
    } catch {}
    try {
      await nobody?.close();
    } catch {}
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    if (failures.length) console.error('\n--- 服务端日志 ---\n' + serverLog.trim().split('\n').slice(-20).join('\n'));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\n${failures.length ? '❌' : '✅'} ${passed} 通过, ${failures.length} 失败`);
  if (failures.length) {
    for (const f of failures) console.error(`   - ${f}`);
    process.exit(1);
  }
}

main();
