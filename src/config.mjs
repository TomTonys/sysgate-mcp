// sysgate config: load, validate, hot-reload.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import YAML from 'yaml';
import { z } from 'zod';

export const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*\}\}/g;

const ParamSchema = z
  .object({
    type: z.enum(['string', 'int', 'enum', 'regex']).default('string'),
    description: z.string().optional(),
    values: z.array(z.union([z.string(), z.number()])).optional(),
    pattern: z.string().optional(),
    min: z.number().int().optional(),
    max: z.number().int().optional(),
    maxLength: z.number().int().positive().optional(),
    default: z.union([z.string(), z.number()]).optional(),
    required: z.boolean().optional(),
  })
  .strict();

const CommandSchema = z
  .object({
    description: z.string().default(''),
    permission: z.string().min(1).default('default'),
    argv: z.array(z.string().min(1)).min(1),
    params: z.record(z.string().min(1), ParamSchema).default({}),
    cwd: z.string().optional(),
    timeoutMs: z.number().int().positive().max(600_000).optional(),
    maxOutputBytes: z.number().int().positive().optional(),
    // 整段占位符含空白时按空白拆成多个 argv（loose 展开的命令会打开；commands 里默认关闭）
    splitArgs: z.boolean().default(false),
  })
  .strict();

const TokenSchema = z
  .object({
    name: z.string().min(1),
    token: z.string().min(1).optional(),
    tokenEnv: z.string().min(1).optional(),
    permissions: z.array(z.string().min(1)).default([]),
  })
  .strict();

// 简短写法：loose 组里的每个名字自动变成一条「固定命令 + 开放参数」的命令。
// 例：loose: { permission: read, allow: ["netstat", "ps"] } 等价于
// netstat: { permission: read, argv: ["netstat", "{{args}}"], params: { args: {maxLength: 200} } }
const LooseSchema = z
  .object({
    permission: z.string().min(1).default('default'),
    description: z.string().default(''),
    maxLength: z.number().int().positive().max(4096).default(200),
    timeoutMs: z.number().int().positive().max(600_000).optional(),
    maxOutputBytes: z.number().int().positive().optional(),
    allow: z.array(z.string().min(1)).min(1),
  })
  .strict();

const ConfigSchema = z
  .object({
    server: z
      .object({
        host: z.string().default('0.0.0.0'),
        port: z.number().int().min(1).max(65535).default(8787),
        path: z.string().default('/mcp'),
        auditLog: z.string().nullable().default('logs/audit.log'),
        auditLogArgs: z.boolean().default(true),
      })
      .strict()
      .default({}),
    defaults: z
      .object({
        timeoutMs: z.number().int().positive().max(600_000).default(30_000),
        maxOutputBytes: z.number().int().positive().default(65_536),
      })
      .strict()
      .default({}),
    tokens: z.array(TokenSchema).min(1),
    commands: z.record(z.string().min(1), CommandSchema),
    loose: LooseSchema.optional(),
  })
  .strict();

/** 把 loose 组展开成普通的 commands 条目（名字冲突时报错）。 */
function expandLoose(config) {
  if (!config.loose) return;
  const { permission, description, maxLength, timeoutMs, maxOutputBytes, allow } = config.loose;
  for (const name of allow) {
    if (/\s/.test(name)) throw new ConfigError(`loose.allow 里的 "${name}" 不能包含空白`);
    if (Object.hasOwn(config.commands, name)) {
      throw new ConfigError(`loose.allow 里的 "${name}" 已经在 commands 里定义过，请二选一`);
    }
    config.commands[name] = {
      description: description || `运行 ${name}（参数开放，不经过 shell）`,
      permission,
      argv: [name, '{{args}}'],
      splitArgs: true,
      params: {
        args: {
          type: 'string',
          description: `${name} 的参数，多个参数用空格分隔`,
          maxLength,
          default: '',
        },
      },
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
    };
  }
  delete config.loose;
}

export class ConfigError extends Error {}

function fmtIssues(issues) {
  return issues
    .map((i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`)
    .join('; ');
}

/** Validate semantic rules zod cannot express. Returns warnings. */
export function validateConfig(config, { baseDir }) {
  const warnings = [];
  const errors = [];

  if (!config.server.path.startsWith('/')) errors.push('server.path 必须以 / 开头');

  const tokenNames = new Set();
  const tokenValues = new Set();
  for (const [i, t] of config.tokens.entries()) {
    if (tokenNames.has(t.name)) errors.push(`tokens[${i}].name 重复: ${t.name}`);
    tokenNames.add(t.name);
    if (!t.token && !t.tokenEnv) {
      errors.push(`tokens[${i}] (${t.name}) 需要 token 或 tokenEnv 之一`);
      continue;
    }
    if (t.token && t.tokenEnv) warnings.push(`tokens[${i}] (${t.name}) 同时写了 token 和 tokenEnv，使用 tokenEnv 优先`);
    const value = t.tokenEnv ? process.env[t.tokenEnv] : t.token;
    if (!value) {
      errors.push(`tokens[${i}] (${t.name}) 的 tokenEnv ${t.tokenEnv} 未设置或为空`);
      continue;
    }
    t._secret = value;
    if (/replace|change.?me|example/i.test(value)) {
      errors.push(`tokens[${i}] (${t.name}) 还是示例占位 token，请运行 npm run init-config 生成随机 token`);
    }
    if (tokenValues.has(value)) errors.push(`tokens[${i}] (${t.name}) 的 token 与其它 token 重复`);
    tokenValues.add(value);
    if (value.length < 16) warnings.push(`tokens[${i}] (${t.name}) 的 token 少于 16 个字符，建议换长一点的随机串`);
  }

  const commandNames = new Set(Object.keys(config.commands));
  for (const [name, cmd] of Object.entries(config.commands)) {
    if (/\s/.test(name)) errors.push(`命令名 "${name}" 不能包含空白`);

    // placeholders <-> params
    const used = new Set();
    for (const part of cmd.argv) {
      for (const m of part.matchAll(PLACEHOLDER_RE)) used.add(m[1]);
      const stripped = part.replace(PLACEHOLDER_RE, '');
      if (stripped.includes('{{') || stripped.includes('}}')) {
        errors.push(`commands.${name}.argv 里有写坏的占位符: ${JSON.stringify(part)}`);
      }
    }
    for (const p of used) {
      if (!(p in cmd.params)) errors.push(`commands.${name}.argv 用了占位符 {{${p}}}，但 params 里没有定义`);
    }
    for (const p of Object.keys(cmd.params)) {
      if (!used.has(p)) warnings.push(`commands.${name} 定义了参数 ${p}，但 argv 里没用到`);
    }

    for (const [pname, p] of Object.entries(cmd.params)) {
      const where = `commands.${name}.params.${pname}`;
      if (p.type === 'enum') {
        if (!p.values || p.values.length === 0) errors.push(`${where} 是 enum 但没有 values`);
        if (p.default !== undefined && p.values && !p.values.map(String).includes(String(p.default))) {
          errors.push(`${where}.default 不在 enum values 里`);
        }
      } else if (p.values) {
        warnings.push(`${where} 写了 values，但 type 不是 enum，会被忽略`);
      }
      if (p.type === 'regex') {
        if (!p.pattern) errors.push(`${where} 是 regex 但没有 pattern`);
        else {
          try {
            new RegExp(p.pattern);
          } catch (e) {
            errors.push(`${where}.pattern 不是合法正则: ${e.message}`);
          }
          if (p.default !== undefined && !new RegExp(p.pattern).test(String(p.default))) {
            errors.push(`${where}.default 不匹配 pattern`);
          }
        }
      } else if (p.pattern) {
        warnings.push(`${where} 写了 pattern，但 type 不是 regex，会被忽略`);
      }
      if (p.type === 'int' && p.default !== undefined) {
        const d = Number(p.default);
        if (!Number.isInteger(d)) errors.push(`${where}.default 不是整数`);
        else if ((p.min !== undefined && d < p.min) || (p.max !== undefined && d > p.max)) {
          errors.push(`${where}.default 超出 min/max`);
        }
      }
    }

    if (cmd.cwd) {
      const cwd = path.isAbsolute(cmd.cwd) ? cmd.cwd : path.join(baseDir, cmd.cwd);
      if (!fs.existsSync(cwd)) warnings.push(`commands.${name}.cwd 不存在: ${cwd}`);
    }
  }

  if (errors.length) throw new ConfigError(errors.join('\n'));
  return warnings;
}

/** Parse + validate one config file. Returns {config, warnings}. */
export function loadConfigFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new ConfigError(`读不到配置文件 ${file}: ${e.message}`);
  }
  let parsed;
  try {
    parsed = YAML.parse(raw);
  } catch (e) {
    throw new ConfigError(`配置文件 ${file} 不是合法 YAML: ${e.message}`);
  }
  const res = ConfigSchema.safeParse(parsed);
  if (!res.success) throw new ConfigError(`配置文件 ${file} 校验失败: ${fmtIssues(res.error.issues)}`);
  const config = res.data;
  expandLoose(config);
  config._baseDir = path.dirname(path.resolve(file));
  const warnings = validateConfig(config, { baseDir: config._baseDir });
  return { config, warnings };
}

/** Find the token record matching a bearer secret (constant-time compare). */
export function findToken(config, secret) {
  if (!secret) return null;
  const want = createHash('sha256').update(secret).digest();
  let hit = null;
  for (const t of config.tokens) {
    if (!t._secret) continue;
    const got = createHash('sha256').update(t._secret).digest();
    if (got.length === want.length && timingSafeEqual(got, want)) hit = t;
  }
  return hit;
}

/**
 * Reloads the config file when it changes on disk.
 * Keeps the last good config if a reload fails.
 */
export class ConfigStore {
  constructor(file) {
    this.file = path.resolve(file);
    this.config = null;
    this.warnings = [];
    this.lastError = null;
    this._stamp = '';
  }

  _stat() {
    try {
      const s = fs.statSync(this.file);
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return null;
    }
  }

  /** Initial load: throws on failure. */
  loadInitial() {
    const { config, warnings } = loadConfigFile(this.file);
    this.config = config;
    this.warnings = warnings;
    this.lastError = null;
    this._stamp = this._stat() ?? '';
    return config;
  }

  /** Hot reload if changed; returns current config. */
  get() {
    const stamp = this._stat();
    if (stamp && stamp !== this._stamp) {
      try {
        const { config, warnings } = loadConfigFile(this.file);
        this.config = config;
        this.warnings = warnings;
        this._stamp = stamp;
        this.lastError = null;
        this.onReload?.(warnings);
      } catch (e) {
        this._stamp = stamp;
        this.lastError = e;
        this.onReloadError?.(e);
      }
    }
    return this.config;
  }
}

export default { ConfigStore, loadConfigFile, findToken, ConfigError, PLACEHOLDER_RE };
