import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function findCscExe() {
  const winDir = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function ensureUtf8Bom(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return;
  }
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  fs.writeFileSync(filePath, Buffer.concat([bom, buf]));
}

function main() {
  const cscPath = findCscExe();
  if (!cscPath) {
    console.error('未找到 .NET Framework 4 csc.exe 编译器。');
    process.exit(1);
  }

  const csSource = path.join(__dirname, 'packager', 'KookDbInstaller.cs');
  const resFiles = [
    {
      file: path.join(__dirname, 'loader', 'index.js'),
      id: 'KookDbInstaller.index.js',
    },
    {
      file: path.join(__dirname, 'loader', 'preload-inject.js'),
      id: 'KookDbInstaller.preload-inject.js',
    },
    {
      file: path.join(__dirname, 'src', 'kook-db-volume.js'),
      id: 'KookDbInstaller.kook-db-volume.js',
    },
  ];

  if (!fs.existsSync(csSource)) {
    throw new Error(`找不到源码文件: ${csSource}`);
  }
  for (const r of resFiles) {
    if (!fs.existsSync(r.file)) {
      throw new Error(`找不到待内嵌资源文件: ${r.file}`);
    }
  }

  ensureUtf8Bom(csSource);

  const distDir = path.join(__dirname, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  const outExe = path.join(distDir, 'KOOK-dB音量插件安装器.exe');

  const args = [
    '/nologo',
    '/target:winexe',
    '/optimize+',
    '/utf8output',
    '/platform:anycpu',
    '/r:System.dll',
    '/r:System.Core.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    '/r:System.Web.Extensions.dll',
    ...resFiles.map((r) => `/resource:${r.file},${r.id}`),
    `/out:${outExe}`,
    csSource,
  ];

  console.log(`正在使用 ${cscPath} 编译单文件 EXE...`);
  const output = execFileSync(cscPath, args, {
    cwd: __dirname,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (output && output.trim()) {
    console.log(output.trim());
  }

  const stat = fs.statSync(outExe);
  const sizeKb = (stat.size / 1024).toFixed(1);
  console.log(`编译成功: ${outExe} (${sizeKb} KB / ${stat.size} bytes)`);
}

main();
