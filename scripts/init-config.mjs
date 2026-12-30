#!/usr/bin/env node
// Generate sysgate.config.yaml with a fresh random token from the example config.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = { out: path.join(pkgRoot, 'sysgate.config.yaml'), force: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i] ?? '');
    else if (argv[i] === '--force') out.force = true;
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('用法: npm run init-config -- [--out <path>] [--force]');
      process.exit(0);
    } else {
      console.error(`未知参数: ${argv[i]}`);
      process.exit(2);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (fs.existsSync(args.out) && !args.force) {
  console.error(`❌ ${args.out} 已存在。要覆盖请加 --force（会换掉里面的 token）。`);
  process.exit(1);
}

const example = fs.readFileSync(path.join(pkgRoot, 'config', 'sysgate.example.yaml'), 'utf8');
const token = randomBytes(24).toString('base64url');
const text = example.replace('REPLACE_WITH_A_LONG_RANDOM_TOKEN', token);
fs.writeFileSync(args.out, text, { mode: 0o600 });
fs.chmodSync(args.out, 0o600);

console.log(`✅ 已生成 ${args.out}（权限 600）`);
console.log('');
console.log('AI 调用方要用的 token（只显示这一次，请保存好）：');
console.log(`  ${token}`);
console.log('');
console.log('下一步：');
console.log(`  1. 按需改 ${args.out} 里的 commands / tokens`);
console.log(`  2. 校验: npm run check -- --config ${args.out}`);
console.log(`  3. 启动: npm start -- --config ${args.out}`);
