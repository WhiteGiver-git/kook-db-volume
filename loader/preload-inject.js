'use strict';

(function () {
  if (typeof process !== 'undefined' && process.isMainFrame === false) {
    return;
  }

  const targetGlobal = typeof window !== 'undefined' ? window : globalThis;

  function writePreloadLog(msg) {
    try {
      if (typeof require === 'function') {
        const fs = require('fs');
        const path = require('path');
        const os = require('os');
        const logFile = path.join(os.tmpdir(), 'kook-db-volume.log');
        fs.appendFileSync(logFile, `[${new Date().toISOString()}] [preload] ${msg}\n`, 'utf8');
      }
    } catch (_) {}
  }

  writePreloadLog('preload-inject loaded');

  function applyEarlyHook(kh) {
    if (
      kh &&
      typeof kh === 'object' &&
      typeof targetGlobal.__KOOK_DB_EARLY_HOOK__ === 'function'
    ) {
      try {
        targetGlobal.__KOOK_DB_EARLY_HOOK__(kh);
        writePreloadLog('Kaiheila hooked');
      } catch (err) {
        console.error('[kook-db-volume/preload] early hook failed:', err);
        writePreloadLog(`Kaiheila hook error: ${err && err.message}`);
      }
    }
  }

  // 在原版 src/preload/preload.js 设置 global.Kaiheila 之前或之后都能捕获 createMedia
  if (!targetGlobal.Kaiheila) {
    let currentKaiheila = targetGlobal.Kaiheila;
    try {
      const desc = Object.getOwnPropertyDescriptor(targetGlobal, 'Kaiheila');
      if (!desc || desc.configurable) {
        Object.defineProperty(targetGlobal, 'Kaiheila', {
          configurable: true,
          enumerable: true,
          get() {
            return currentKaiheila;
          },
          set(nextVal) {
            currentKaiheila = nextVal;
            applyEarlyHook(nextVal);
          },
        });
      }
    } catch (_) {}
  }

  // 加载核心插件脚本（同目录 kook-db-volume.js，仓库调试时回退 ../src/kook-db-volume.js）
  try {
    try {
      require('./kook-db-volume.js');
    } catch (err) {
      if (err && err.code === 'MODULE_NOT_FOUND') {
        require('../src/kook-db-volume.js');
      } else {
        throw err;
      }
    }
    const ver = targetGlobal.__KOOK_DB_VOLUME__ && targetGlobal.__KOOK_DB_VOLUME__.version;
    writePreloadLog(`kook-db-volume loaded version=${ver || 'unknown'}`);
  } catch (err) {
    writePreloadLog(`kook-db-volume load error: ${(err && (err.stack || err.message)) || String(err)}`);
    throw err;
  }

  if (targetGlobal.Kaiheila) {
    applyEarlyHook(targetGlobal.Kaiheila);
  }
})();
