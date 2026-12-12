import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LOADER_MARKER = 'kookDbVolumeLoader';

function parseArgs(argv) {
  const result = {
    command: 'install',
    kookDir: null,
    restart: false,
    interactive: false,
  };
  const rest = argv.slice(2);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === 'install' || arg === 'uninstall' || arg === 'status') {
      result.command = arg;
    } else if (arg === '--restart') {
      result.restart = true;
    } else if (arg === '--interactive') {
      result.interactive = true;
    } else if (arg === '--kook-dir' && i + 1 < rest.length) {
      result.kookDir = rest[++i];
    } else if (arg.startsWith('--kook-dir=')) {
      result.kookDir = arg.slice('--kook-dir='.length);
    }
  }
  return result;
}

async function askYesNo(promptText) {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = (await rl.question(promptText)).trim().toLowerCase();
    if (answer === '' || answer === 'y' || answer === 'yes') {
      return true;
    }
    if (answer === 'n' || answer === 'no') {
      return false;
    }
    return false;
  } finally {
    rl.close();
  }
}

function queryKookInstallLocationFromRegistry() {
  if (process.platform !== 'win32') return null;
  const regKeys = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  for (const key of regKeys) {
    try {
      const out = execFileSync('reg', ['query', key, '/s', '/f', 'KOOK', '/d'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const blocks = out.split(/\r?\n\r?\n+/);
      for (const block of blocks) {
        if (!/DisplayName\s+REG_\w+\s+KOOK\b/i.test(block)) continue;
        const match = block.match(/InstallLocation\s+REG_\w+\s+(.+)/i);
        if (match && match[1]) {
          const candidate = match[1].trim();
          if (fs.existsSync(candidate)) return candidate;
        }
      }
    } catch (_) {}
  }
  return null;
}

function hasAsarInResources(dir) {
  return (
    fs.existsSync(path.join(dir, 'resources', 'app.asar')) ||
    fs.existsSync(path.join(dir, 'resources', 'app-orig.asar'))
  );
}

function compareVersionDirNames(a, b) {
  const va = path.basename(a).replace(/^app-/i, '').split('.').map(Number);
  const vb = path.basename(b).replace(/^app-/i, '').split('.').map(Number);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const na = Number.isFinite(va[i]) ? va[i] : 0;
    const nb = Number.isFinite(vb[i]) ? vb[i] : 0;
    if (na !== nb) return na - nb;
  }
  return 0;
}

export function findKookRoot(explicitDir) {
  const candidates = [];
  if (explicitDir) candidates.push(explicitDir);

  const regDir = queryKookInstallLocationFromRegistry();
  if (regDir) candidates.push(regDir);

  const localAppData = process.env.LOCALAPPDATA || '';
  candidates.push(
    'D:\\Program Files\\KOOK',
    'C:\\Program Files\\KOOK',
    'C:\\Program Files (x86)\\KOOK',
    path.join(localAppData, 'KOOK'),
    path.join(localAppData, 'Programs', 'KOOK')
  );

  for (const dir of candidates) {
    if (!dir) continue;
    const resolved = path.resolve(dir);
    if (!fs.existsSync(resolved)) continue;
    if (hasAsarInResources(resolved)) {
      return { mode: 'direct-app', root: resolved, appDirs: [resolved] };
    }
    const entries = fs.readdirSync(resolved, { withFileTypes: true });
    const appDirs = entries
      .filter((e) => e.isDirectory() && /^app-\d+/i.test(e.name))
      .map((e) => path.join(resolved, e.name))
      .filter((p) => hasAsarInResources(p))
      .sort(compareVersionDirNames);

    if (appDirs.length > 0) {
      return { mode: 'squirrel-root', root: resolved, appDirs };
    }
  }
  return null;
}

/**
 * 零依赖直接读取 app.asar / app-orig.asar 头部与 package.json
 */
export function readPackageJsonFromAsar(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const headerBuf = Buffer.alloc(16);
    fs.readSync(fd, headerBuf, 0, 16, 0);
    const jsonLen = headerBuf.readUInt32LE(12);
    const jsonBuf = Buffer.alloc(jsonLen);
    fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
    const tree = JSON.parse(jsonBuf.toString('utf8'));
    const pkgNode = tree && tree.files && tree.files['package.json'];
    if (!pkgNode || pkgNode.unpacked) {
      throw new Error('asar 中未找到打包的 package.json');
    }
    const baseOffset = 16 + jsonLen + ((4 - (jsonLen % 4)) % 4);
    const size = Number(pkgNode.size);
    const offset = Number(pkgNode.offset);
    const pkgBuf = Buffer.alloc(size);
    fs.readSync(fd, pkgBuf, 0, size, baseOffset + offset);
    return JSON.parse(pkgBuf.toString('utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function isKookProcessRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq KOOK.exe', '/NH'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return /KOOK\.exe/i.test(out);
  } catch (_) {
    return false;
  }
}

async function stopKookAndWait(timeoutMs = 6000) {
  if (!isKookProcessRunning()) return false;
  try {
    execFileSync('taskkill', ['/IM', 'KOOK.exe', '/F'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (_) {}

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isKookProcessRunning()) {
      await new Promise((r) => setTimeout(r, 400));
      return true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return true;
}

function relaunchKook(found) {
  if (process.platform !== 'win32' || !found) return false;
  const updateExe = path.join(found.root, 'Update.exe');
  if (fs.existsSync(updateExe)) {
    const child = spawn(updateExe, ['--processStart', 'KOOK.exe'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return true;
  }
  const directExe = path.join(found.root, 'KOOK.exe');
  if (fs.existsSync(directExe)) {
    const child = spawn(directExe, [], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return true;
  }
  return false;
}

function isLockError(err) {
  return Boolean(err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES'));
}

function lstatSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (_) {
    return null;
  }
}

function removeJunctionSafely(junctionPath) {
  const st = lstatSafe(junctionPath);
  if (!st || !st.isSymbolicLink()) return false;
  try {
    fs.unlinkSync(junctionPath);
    return true;
  } catch (_) {
    fs.rmdirSync(junctionPath);
    return true;
  }
}

export function installToAppDir(appDir) {
  const resourcesDir = path.join(appDir, 'resources');
  const asarPath = path.join(resourcesDir, 'app.asar');
  const origAsarPath = path.join(resourcesDir, 'app-orig.asar');
  const unpackedSrc = path.join(resourcesDir, 'app.asar.unpacked');
  const unpackedJunction = path.join(resourcesDir, 'app-orig.asar.unpacked');
  const targetAppDir = path.join(resourcesDir, 'app');

  const hasAsar = fs.existsSync(asarPath);
  const hasOrigAsar = fs.existsSync(origAsarPath);

  if (!hasAsar && !hasOrigAsar) {
    throw new Error(`未在 ${resourcesDir} 找到 app.asar 或 app-orig.asar`);
  }

  // 1) 将 app.asar 无损重命名为 app-orig.asar，解除 Electron 对 resources/app 的遮挡
  if (hasAsar && !hasOrigAsar) {
    try {
      fs.renameSync(asarPath, origAsarPath);
    } catch (err) {
      if (isLockError(err)) {
        return { appDir, locked: true, error: err };
      }
      throw err;
    }
  } else if (hasAsar && hasOrigAsar) {
    // 若存在新版 app.asar（如客户端更新后覆盖生成），备份旧 app-orig.asar 并切换为最新
    const backupPath = path.join(resourcesDir, 'app-orig.asar.bak');
    try {
      if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
      fs.renameSync(origAsarPath, backupPath);
      fs.renameSync(asarPath, origAsarPath);
      fs.unlinkSync(backupPath);
    } catch (err) {
      try {
        if (!fs.existsSync(origAsarPath) && fs.existsSync(backupPath)) {
          fs.renameSync(backupPath, origAsarPath);
        }
      } catch (_) {}
      if (isLockError(err)) {
        return { appDir, locked: true, error: err };
      }
      throw err;
    }
  }

  // 2) 若存在 app.asar.unpacked，创建指向它的 NTFS 目录联接 app-orig.asar.unpacked
  if (fs.existsSync(unpackedSrc)) {
    const jStat = lstatSafe(unpackedJunction);
    if (!jStat) {
      fs.symlinkSync(unpackedSrc, unpackedJunction, 'junction');
    }
  }

  // 3) 写入 resources/app 引导文件与核心插件
  const origPkg = readPackageJsonFromAsar(origAsarPath);
  const loaderPkg = {
    name: origPkg.name || 'KOOK',
    version: origPkg.version || '0.0.0',
    buildVersion: origPkg.buildVersion || origPkg.version || '0.0.0',
    private: true,
    author: origPkg.author || { name: 'KOOK' },
    homepage: origPkg.homepage || 'https://www.kookapp.cn',
    main: 'index.js',
    [LOADER_MARKER]: true,
  };

  fs.mkdirSync(targetAppDir, { recursive: true });
  fs.writeFileSync(
    path.join(targetAppDir, 'package.json'),
    JSON.stringify(loaderPkg, null, 2) + '\n',
    'utf8'
  );
  fs.copyFileSync(path.join(__dirname, 'loader', 'index.js'), path.join(targetAppDir, 'index.js'));
  fs.copyFileSync(
    path.join(__dirname, 'loader', 'preload-inject.js'),
    path.join(targetAppDir, 'preload-inject.js')
  );
  fs.copyFileSync(
    path.join(__dirname, 'src', 'kook-db-volume.js'),
    path.join(targetAppDir, 'kook-db-volume.js')
  );

  return {
    appDir,
    targetAppDir,
    origAsarPath,
    version: loaderPkg.version,
    asarBytes: fs.statSync(origAsarPath).size,
    locked: false,
  };
}

export function uninstallFromAppDir(appDir) {
  const resourcesDir = path.join(appDir, 'resources');
  const asarPath = path.join(resourcesDir, 'app.asar');
  const origAsarPath = path.join(resourcesDir, 'app-orig.asar');
  const unpackedJunction = path.join(resourcesDir, 'app-orig.asar.unpacked');
  const targetAppDir = path.join(resourcesDir, 'app');
  const pkgPath = path.join(targetAppDir, 'package.json');

  let loaderRemoved = false;
  if (fs.existsSync(targetAppDir)) {
    if (!fs.existsSync(pkgPath)) {
      return { appDir, status: 'skipped-unknown-app-dir' };
    }
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (!pkg[LOADER_MARKER]) {
      return { appDir, status: 'skipped-non-plugin-dir' };
    }
    fs.rmSync(targetAppDir, { recursive: true, force: true });
    loaderRemoved = true;
  }

  // 安全移除 NTFS junction（严禁递归删除，只移除联接点本身）
  removeJunctionSafely(unpackedJunction);

  let asarRestored = false;
  if (fs.existsSync(origAsarPath) && !fs.existsSync(asarPath)) {
    try {
      fs.renameSync(origAsarPath, asarPath);
      asarRestored = true;
    } catch (err) {
      if (isLockError(err)) {
        return { appDir, status: 'locked', loaderRemoved, error: err };
      }
      throw err;
    }
  }

  if (!loaderRemoved && !asarRestored) {
    return { appDir, status: 'not-installed' };
  }
  return { appDir, status: 'uninstalled', loaderRemoved, asarRestored };
}

export function getAppDirStatus(appDir) {
  const resourcesDir = path.join(appDir, 'resources');
  const asarPath = path.join(resourcesDir, 'app.asar');
  const origAsarPath = path.join(resourcesDir, 'app-orig.asar');
  const unpackedSrc = path.join(resourcesDir, 'app.asar.unpacked');
  const unpackedJunction = path.join(resourcesDir, 'app-orig.asar.unpacked');
  const targetAppDir = path.join(resourcesDir, 'app');
  const requiredFiles = ['package.json', 'index.js', 'preload-inject.js', 'kook-db-volume.js'];

  const hasAsar = fs.existsSync(asarPath);
  const hasOrigAsar = fs.existsSync(origAsarPath);
  const shadowedByAsar = hasAsar;
  const asarBytes = hasOrigAsar
    ? fs.statSync(origAsarPath).size
    : hasAsar
      ? fs.statSync(asarPath).size
      : 0;

  const unpackedExists = fs.existsSync(unpackedSrc);
  const jStat = lstatSafe(unpackedJunction);
  const junctionOk = !unpackedExists || Boolean(jStat && jStat.isSymbolicLink());

  let isOurLoader = false;
  let version = null;
  const files = {};

  if (fs.existsSync(targetAppDir)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(targetAppDir, 'package.json'), 'utf8'));
      isOurLoader = Boolean(pkg[LOADER_MARKER]);
      version = pkg.version || null;
    } catch (_) {}

    for (const name of requiredFiles) {
      const fp = path.join(targetAppDir, name);
      files[name] = fs.existsSync(fp) ? fs.statSync(fp).size : 0;
    }
  }

  const installed = isOurLoader && requiredFiles.every((f) => files[f] > 0);
  const active = installed && !shadowedByAsar && hasOrigAsar && junctionOk;

  return {
    appDir,
    active,
    installed,
    shadowedByAsar,
    hasOrigAsar,
    junctionOk,
    isOurLoader,
    version,
    asarBytes,
    origAsarBytes: hasOrigAsar ? asarBytes : 0,
    files,
  };
}

async function main() {
  const args = parseArgs(process.argv);
  const found = findKookRoot(args.kookDir);

  if (!found) {
    console.error('未找到 KOOK 客户端安装目录，请使用 --kook-dir "你的KOOK安装路径" 指定。');
    process.exitCode = 1;
    return;
  }

  console.log(`检测到 KOOK 目录: ${found.root}`);
  console.log(`发现版本目录 (${found.appDirs.length} 个): ${found.appDirs.map((d) => path.basename(d)).join(', ')}`);

  if (args.command === 'status') {
    for (const dir of found.appDirs) {
      const st = getAppDirStatus(dir);
      console.log(
        `[${path.basename(dir)}] active=${st.active} shadowedByAsar=${st.shadowedByAsar} origAsarBytes=${st.origAsarBytes} junctionOk=${st.junctionOk} version=${st.version || '-'}`
      );
      if (Object.keys(st.files).length > 0) {
        console.log('  files:', JSON.stringify(st.files));
      }
    }
    return;
  }

  let shouldRestart = args.restart;
  if (!shouldRestart && args.interactive && isKookProcessRunning()) {
    const promptMsg =
      args.command === 'uninstall'
        ? '检测到 KOOK 正在运行，需先关闭才能恢复原版 app.asar。是否自动关闭并重启 KOOK？[Y/n]: '
        : '检测到 KOOK 正在运行，需先关闭才能切换加载入口。是否自动关闭并重启 KOOK？[Y/n]: ';
    const confirmed = await askYesNo(promptMsg);
    if (!confirmed) {
      console.log('已取消操作。你也可以先右键系统托盘彻底退出 KOOK，再重新双击本脚本。');
      return;
    }
    shouldRestart = true;
  }

  let stoppedByUs = false;
  if (shouldRestart) {
    stoppedByUs = await stopKookAndWait();
    if (stoppedByUs) {
      console.log('已关闭运行中的 KOOK.exe，继续执行...');
    }
  }

  if (args.command === 'uninstall') {
    let anyLocked = false;
    for (const dir of found.appDirs) {
      const res = uninstallFromAppDir(dir);
      if (res.status === 'locked') {
        anyLocked = true;
        console.warn(`[${path.basename(dir)}] 文件被占用 (KOOK.exe 正在运行)，无法重命名恢复 app.asar`);
      } else {
        console.log(`[${path.basename(dir)}] 卸载结果: ${res.status}`);
      }
    }
    if (anyLocked) {
      console.error('\n请彻底退出 KOOK 托盘程序后重新运行卸载，或使用 --restart 参数自动重启完成卸载。');
      process.exitCode = 2;
      return;
    }
    if (stoppedByUs) {
      relaunchKook(found);
      console.log('已重新启动 KOOK，恢复官方原生界面。');
    } else if (isKookProcessRunning()) {
      console.log('提示：检测到 KOOK.exe 正在运行，完全退出托盘并重启 KOOK 后即恢复官方原生滑块。');
    }
    return;
  }

  // install
  let anyLocked = false;
  for (const dir of found.appDirs) {
    const res = installToAppDir(dir);
    if (res.locked) {
      anyLocked = true;
      console.warn(
        `[${path.basename(dir)}] app.asar 正被运行中的 KOOK 进程占用，无法切换加载入口 (${res.error.code})`
      );
    } else {
      console.log(
        `[${path.basename(dir)}] 安装成功 -> ${res.targetAppDir} (KOOK v${res.version}, 原版已切为 app-orig.asar: ${res.asarBytes} bytes)`
      );
    }
  }

  if (anyLocked) {
    console.error(
      '\n[需要重启 KOOK] 检测到 KOOK.exe 正在锁定 app.asar。请右键系统托盘彻底退出 KOOK 后再次安装，或运行带 --restart 参数的命令 / 双击 安装插件.bat 选择 Y 自动完成。'
    );
    process.exitCode = 2;
    return;
  }

  if (stoppedByUs) {
    relaunchKook(found);
    console.log('\n安装完成并已自动重启 KOOK！');
  } else if (isKookProcessRunning()) {
    console.log('\n[提示] 检测到 KOOK.exe 正在运行，请彻底退出并重启 KOOK 使其生效。');
  } else {
    console.log('\n安装完成，现在启动 KOOK 客户端即可使用 dB 音量调节。');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main().catch((err) => {
    console.error('执行失败:', err);
    process.exitCode = 1;
  });
}
