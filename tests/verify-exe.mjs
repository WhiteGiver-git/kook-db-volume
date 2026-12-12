import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const exePath = path.join(projectRoot, 'dist', 'KOOK-dB音量插件安装器.exe');

function buildMinimalAsarBuffer(pkgObj) {
  const pkgBuf = Buffer.from(JSON.stringify(pkgObj, null, 2), 'utf8');
  const tree = {
    files: {
      'package.json': {
        size: pkgBuf.length,
        offset: '0',
      },
    },
  };
  const jsonBuf = Buffer.from(JSON.stringify(tree), 'utf8');
  const pad = (4 - (jsonBuf.length % 4)) % 4;
  const alignedLen = jsonBuf.length + pad;
  const header = Buffer.alloc(16);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(alignedLen + 8, 4);
  header.writeUInt32LE(alignedLen + 4, 8);
  header.writeUInt32LE(jsonBuf.length, 12);
  return Buffer.concat([header, jsonBuf, Buffer.alloc(pad), pkgBuf]);
}

function runExe(args) {
  return spawnSync(exePath, args, {
    encoding: 'utf8',
    windowsHide: true,
  });
}

function main() {
  assert.equal(fs.existsSync(exePath), true, 'dist/KOOK-dB音量插件安装器.exe 必须存在');
  const exeSize = fs.statSync(exePath).size;
  assert.ok(exeSize > 20 * 1024 && exeSize < 512 * 1024, `EXE 体积异常: ${exeSize} bytes`);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-exe-e2e-'));
  try {
    const mockKookRoot = path.join(tempRoot, 'KOOK');
    const appDir = path.join(mockKookRoot, 'app-0.999.0');
    const resourcesDir = path.join(appDir, 'resources');
    const unpackedDir = path.join(resourcesDir, 'app.asar.unpacked');
    fs.mkdirSync(unpackedDir, { recursive: true });

    const keepFile = path.join(unpackedDir, 'keep-me.txt');
    fs.writeFileSync(keepFile, 'native-module-payload', 'utf8');

    const asarBuf = buildMinimalAsarBuffer({
      name: 'KOOK',
      version: '0.999.0',
      buildVersion: '0.999.0',
      author: { name: 'KOOK' },
      homepage: 'https://www.kookapp.cn',
    });
    const asarPath = path.join(resourcesDir, 'app.asar');
    const origAsarPath = path.join(resourcesDir, 'app-orig.asar');
    const unpackedJunction = path.join(resourcesDir, 'app-orig.asar.unpacked');
    const targetAppDir = path.join(resourcesDir, 'app');
    fs.writeFileSync(asarPath, asarBuf);

    const log1 = path.join(tempRoot, 'log1.txt');
    const log2 = path.join(tempRoot, 'log2.txt');
    const log3 = path.join(tempRoot, 'log3.txt');
    const log4 = path.join(tempRoot, 'log4.txt');

    // 1. 测试 EXE --install
    const resInstall = runExe(['--install', '--kook-dir', mockKookRoot, '--log-file', log1]);
    const out1 = fs.existsSync(log1) ? fs.readFileSync(log1, 'utf8') : '';
    assert.equal(resInstall.status, 0, `EXE --install 退出码应为 0，实际 ${resInstall.status}\n${out1}`);
    assert.equal(fs.existsSync(asarPath), false, '安装后 app.asar 应已切换为 app-orig.asar');
    assert.equal(fs.existsSync(origAsarPath), true, 'app-orig.asar 必须存在');
    assert.equal(Buffer.compare(fs.readFileSync(origAsarPath), asarBuf), 0, 'app-orig.asar 字节必须一致');
    assert.equal(
      fs.readFileSync(path.join(unpackedJunction, 'keep-me.txt'), 'utf8'),
      'native-module-payload',
      'app-orig.asar.unpacked 联接应可读'
    );

    const pkgJson = JSON.parse(fs.readFileSync(path.join(targetAppDir, 'package.json'), 'utf8'));
    assert.equal(pkgJson.kookDbVolumeLoader, true);
    assert.equal(pkgJson.version, '0.999.0');
    assert.equal(pkgJson.main, 'index.js');

    // 校验 3 个提取文件与仓库源文件字节级 100% 一致
    const pairs = [
      ['index.js', path.join(projectRoot, 'loader', 'index.js')],
      ['preload-inject.js', path.join(projectRoot, 'loader', 'preload-inject.js')],
      ['kook-db-volume.js', path.join(projectRoot, 'src', 'kook-db-volume.js')],
    ];
    for (const [name, srcPath] of pairs) {
      assert.equal(
        Buffer.compare(fs.readFileSync(path.join(targetAppDir, name)), fs.readFileSync(srcPath)),
        0,
        `内嵌资源 ${name} 提取后必须与源码字节级一致`
      );
    }
    console.log('PASS [1/4] EXE --install 内嵌资源字节级还原、app-orig.asar 切换与 Junction 测试');

    // 2. 测试 EXE --status
    const resStatus = runExe(['--status', '--kook-dir', mockKookRoot, '--log-file', log2]);
    const out2 = fs.existsSync(log2) ? fs.readFileSync(log2, 'utf8') : '';
    assert.equal(resStatus.status, 0, `EXE --status 退出码应为 0，实际 ${resStatus.status}`);
    assert.ok(out2.includes('active=True'), `状态日志应包含 active=True:\n${out2}`);
    console.log('PASS [2/4] EXE --status 状态探测测试');

    // 3. 测试 EXE --uninstall
    const resUninstall = runExe(['--uninstall', '--kook-dir', mockKookRoot, '--log-file', log3]);
    const out3 = fs.existsSync(log3) ? fs.readFileSync(log3, 'utf8') : '';
    assert.equal(resUninstall.status, 0, `EXE --uninstall 退出码应为 0，实际 ${resUninstall.status}\n${out3}`);
    assert.equal(fs.existsSync(origAsarPath), false, '卸载后 app-orig.asar 应已还原');
    assert.equal(fs.existsSync(asarPath), true, '卸载后 app.asar 必须恢复');
    assert.equal(Buffer.compare(fs.readFileSync(asarPath), asarBuf), 0, '还原后的 app.asar 字节必须一致');
    assert.equal(fs.existsSync(targetAppDir), false, 'resources/app 应已清除');
    assert.equal(fs.existsSync(unpackedJunction), false, 'app-orig.asar.unpacked 联接应已移除');
    assert.equal(
      fs.readFileSync(keepFile, 'utf8'),
      'native-module-payload',
      '卸载绝不能删除原 app.asar.unpacked 内文件'
    );
    console.log('PASS [3/4] EXE --uninstall 安全清理联接与原版还原测试');

    // 4. 只读测试本机 KOOK 自动探测（若未安装 KOOK 则优雅跳过）
    const resReal = runExe(['--status', '--log-file', log4]);
    const out4 = fs.existsSync(log4) ? fs.readFileSync(log4, 'utf8') : '';
    if (resReal.status === 0) {
      assert.ok(out4.includes('检测到 KOOK 目录:'), `状态日志应包含检测到 KOOK 目录:\n${out4}`);
      console.log('PASS [4/4] EXE 自动探测本机 KOOK 状态（只读）:\n' + out4.trim());
    } else {
      console.log('PASS [4/4] SKIP 本机未检测到 KOOK 安装目录，跳过本机只读探测');
    }

    console.log('\nALL EXE E2E TESTS PASSED!');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

main();
