// Append-only JSONL audit log.
import fs from 'node:fs';
import path from 'node:path';

export function appendAudit(config, entry) {
  const rel = config.server.auditLog;
  if (!rel) return;
  const file = path.isAbsolute(rel) ? rel : path.join(config._baseDir, rel);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', {
      mode: 0o600,
    });
  } catch (e) {
    console.error(`[audit] 写审计日志失败 (${file}): ${e.message}`);
  }
}
