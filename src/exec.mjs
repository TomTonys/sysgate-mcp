// Whitelisted command execution: argument validation, argv rendering, spawn with timeout.
import { spawn } from 'node:child_process';
import path from 'node:path';

export const DEFAULT_MAX_ARG_LENGTH = 4096;

/** Validate AI-supplied args against the command's param spec. */
export function resolveArgs(cmd, rawArgs) {
  const errors = [];
  const out = {};
  const input = rawArgs === undefined || rawArgs === null ? {} : rawArgs;

  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['args 必须是对象，形如 {"参数名": "值"}'] };
  }

  const unknown = Object.keys(input).filter((k) => !(k in cmd.params));
  if (unknown.length) {
    errors.push(
      `未知参数 ${unknown.join('、')}（该命令可用参数：${Object.keys(cmd.params).join('、') || '无'}）`,
    );
  }

  for (const [name, spec] of Object.entries(cmd.params)) {
    let v = input[name];
    const required = spec.required ?? spec.default === undefined;

    if (v === undefined || v === null || v === '') {
      if (spec.default !== undefined) v = spec.default;
      else if (required) {
        errors.push(`缺少必填参数 ${name}`);
        continue;
      } else continue;
    }

    if (typeof v === 'object' || typeof v === 'boolean') {
      errors.push(`参数 ${name} 必须是字符串或数字`);
      continue;
    }

    let s = String(v);
    if (s.includes('\0')) {
      errors.push(`参数 ${name} 含有非法字符`);
      continue;
    }

    switch (spec.type) {
      case 'int': {
        const n = typeof v === 'number' ? v : /^-?\d+$/.test(s.trim()) ? Number(s.trim()) : NaN;
        if (!Number.isInteger(n)) {
          errors.push(`参数 ${name} 必须是整数`);
          continue;
        }
        if (spec.min !== undefined && n < spec.min) errors.push(`参数 ${name} 不能小于 ${spec.min}`);
        if (spec.max !== undefined && n > spec.max) errors.push(`参数 ${name} 不能大于 ${spec.max}`);
        s = String(n);
        break;
      }
      case 'enum': {
        const allowed = (spec.values ?? []).map(String);
        if (!allowed.includes(s)) {
          errors.push(`参数 ${name} 只能是：${allowed.join('、')}`);
          continue;
        }
        break;
      }
      case 'regex': {
        if (!new RegExp(spec.pattern).test(s)) errors.push(`参数 ${name} 不符合要求的格式`);
        break;
      }
      case 'string':
      default: {
        if (s.length > (spec.maxLength ?? DEFAULT_MAX_ARG_LENGTH)) {
          errors.push(`参数 ${name} 太长（最多 ${spec.maxLength ?? DEFAULT_MAX_ARG_LENGTH} 字符）`);
        }
        break;
      }
    }
    out[name] = s;
  }

  return errors.length ? { ok: false, errors } : { ok: true, args: out };
}

/** Replace {{param}} placeholders with validated arg values. */
export function renderArgv(cmd, args) {
  return cmd.argv
    .map((part) =>
      part.replace(/\{\{\s*([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*\}\}/g, (_, name) => args[name] ?? ''),
    )
    // 参数为空时整段占位符会变空串，去掉它们，避免把 "" 当参数传给命令
    .filter((part) => part !== '');
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      /* fall through */
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
}

/**
 * Spawn argv directly (never through a shell) and collect bounded output.
 * Resolves with { outcome, exitCode, signal, stdout, stderr, stdoutTruncated, stderrTruncated, durationMs, error? }
 */
export function runCommand({ argv, cwd, timeoutMs, maxOutputBytes, env }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    let timedOut = false;
    let spawnError = null;
    let timer = null;

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;


    const finish = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const outcome = spawnError
        ? 'spawn_error'
        : timedOut
          ? 'timeout'
          : signal
            ? 'signal'
            : exitCode === 0
              ? 'ok'
              : 'non_zero';
      resolve({
        outcome,
        exitCode: exitCode ?? null,
        signal: signal ?? null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        stdoutTruncated: stdoutTruncated,
        stderrTruncated: stderrTruncated,
        durationMs: Date.now() - started,
        error: spawnError,
      });
    };

    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      spawnError = e.message;
      // chunks declared above; finish only needs them
      finish(null, null);
      return;
    }

    child.stdout.on('data', (buf) => {
      if (stdoutBytes < maxOutputBytes) {
        const slice = buf.subarray(0, maxOutputBytes - stdoutBytes);
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
        if (slice.length < buf.length) stdoutTruncated = true;
      } else {
        stdoutTruncated = true;
      }
    });
    child.stderr.on('data', (buf) => {
      if (stderrBytes < maxOutputBytes) {
        const slice = buf.subarray(0, maxOutputBytes - stderrBytes);
        stderrChunks.push(slice);
        stderrBytes += slice.length;
        if (slice.length < buf.length) stderrTruncated = true;
      } else {
        stderrTruncated = true;
      }
    });

    child.on('error', (e) => {
      spawnError = e.message;
      finish(null, null);
    });
    child.on('close', (code, signal) => finish(code, signal));

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

/** Resolve a per-command cwd against the config file directory. */
export function resolveCwd(cmd, baseDir) {
  if (!cmd.cwd) return baseDir;
  return path.isAbsolute(cmd.cwd) ? cmd.cwd : path.join(baseDir, cmd.cwd);
}
