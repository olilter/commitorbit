#!/usr/bin/env node
// 把已打包好的单文件 Release EXE 导出到好找的位置，方便直接双击启动。
//
// 用法（在仓库根目录）：
//   node scripts/export-exe.mjs              # 导出到 <仓库>/release/CommitOrbit.exe
//   node scripts/export-exe.mjs --desktop    # 同时复制一份到当前用户桌面 CommitOrbit.exe
//   npm run exe:export / npm run exe:export:desktop
// 说明：只复制产物、不重新编译；如刚改过源码请先 `npm run exe:release`。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src-tauri', 'target', 'release', 'commitorbit.exe');
const OUT_DIR = path.join(ROOT, 'release');
const OUT = path.join(OUT_DIR, 'CommitOrbit.exe');
const toDesktop = process.argv.includes('--desktop');

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const fmt = (bytes) => `${(bytes / 1048576).toFixed(2)} MB (${bytes.toLocaleString('en-US')} bytes)`;

if (!fs.existsSync(SRC)) {
  console.error('[export] 找不到 Release EXE: ' + SRC + '\n         先执行 npm run exe:release');
  process.exit(1);
}
const st = fs.statSync(SRC);

// 源码比 EXE 新时给出提醒（不阻止导出）
const newer = [];
(function scan(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'target' || ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) scan(p);
    else if (ent.isFile() && fs.statSync(p).mtimeMs > st.mtimeMs) newer.push(path.relative(ROOT, p));
  }
})(path.join(ROOT, 'src'));
if (newer.length) {
  console.log(`[export] 提醒：有 ${newer.length} 个源码文件比该 EXE 新（例如 ${newer.slice(0, 3).join(', ')}）；如需最新内容请先 npm run exe:release`);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.copyFileSync(SRC, OUT);
fs.chmodSync(OUT, 0o755);
const hash = sha256(OUT);
console.log(`[export] ${OUT}`);
console.log(`         大小 ${fmt(st.size)}，EXE 构建时间 ${st.mtime.toISOString()}，sha256 ${hash.slice(0, 16)}…`);

if (toDesktop) {
  const desktop = path.join(os.homedir(), 'Desktop');
  if (fs.existsSync(desktop)) {
    const dst = path.join(desktop, 'CommitOrbit.exe');
    fs.copyFileSync(SRC, dst);
    fs.chmodSync(dst, 0o755);
    console.log(`[export] 已复制到桌面：${dst}（双击即可启动；sha256 校验 ${sha256(dst) === hash ? '一致' : '不一致'}）`);
  } else {
    console.log('[export] 未找到桌面目录，跳过桌面复制');
  }
}
