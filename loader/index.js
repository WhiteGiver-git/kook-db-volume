'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const electron = require('electron');

const origAsarCandidate = path.resolve(__dirname, '../app-orig.asar');
const fallbackAsarCandidate = path.resolve(__dirname, '../app.asar');
const asarPath = fs.existsSync(origAsarCandidate) ? origAsarCandidate : fallbackAsarCandidate;
const bootstrapPath = path.join(asarPath, 'src/bootstrap.js');
const preloadInjectPath = path.resolve(__dirname, 'preload-inject.js');
const pluginScriptPath = path.resolve(__dirname, 'kook-db-volume.js');
const bootLogPath = path.join(os.tmpdir(), 'kook-db-volume.log');

const argv = Array.isArray(process.argv) ? process.argv : [];
const isOverlayOrSquirrel = argv.some(
  (arg) => arg === '--overlay-main' || String(arg).startsWith('--squirrel')
);

function writeBootLog(msg, truncate) {
  try {
    const line = `[${new Date().toISOString()}] [loader pid=${process.pid}] ${msg}\n`;
    if (truncate) {
      fs.writeFileSync(bootLogPath, line, 'utf8');
    } else {
      fs.appendFileSync(bootLogPath, line, 'utf8');
    }
  } catch (_) {}
}

if (!isOverlayOrSquirrel) {
  writeBootLog(`init asarPath=${asarPath}`, true);
}

try {
  if (electron.app && typeof electron.app.setAppPath === 'function') {
    electron.app.setAppPath(asarPath);
    if (!isOverlayOrSquirrel) {
      writeBootLog('app.setAppPath ok');
    }
  }
} catch (err) {
  console.error('[kook-db-volume/loader] setAppPath failed:', err);
  if (!isOverlayOrSquirrel) {
    writeBootLog(`app.setAppPath error: ${err && err.message}`);
  }
}

if (!isOverlayOrSquirrel && electron.app) {
  const attachedSessions = new WeakSet();
  let cachedPluginCode = null;

  function getPluginCode() {
    if (cachedPluginCode !== null) return cachedPluginCode;
    try {
      cachedPluginCode = fs.readFileSync(pluginScriptPath, 'utf8');
    } catch (err) {
      console.error('[kook-db-volume/loader] read plugin script failed:', err);
      cachedPluginCode = '';
    }
    return cachedPluginCode;
  }

  function attachPreloadToSession(sess, source) {
    if (!sess || attachedSessions.has(sess)) return;
    attachedSessions.add(sess);

    try {
      if (typeof sess.registerPreloadScript === 'function') {
        sess.registerPreloadScript({
          id: 'kook-db-volume-preload',
          type: 'frame',
          filePath: preloadInjectPath,
        });
        writeBootLog(`registerPreloadScript ok (${source})`);
        return;
      }
    } catch (err) {
      console.warn('[kook-db-volume/loader] registerPreloadScript failed, falling back:', err);
      writeBootLog(`registerPreloadScript failed (${source}): ${err && err.message}`);
    }

    try {
      if (typeof sess.getPreloads === 'function' && typeof sess.setPreloads === 'function') {
        const current = sess.getPreloads() || [];
        if (!current.includes(preloadInjectPath)) {
          sess.setPreloads([...current, preloadInjectPath]);
        }
        writeBootLog(`setPreloads ok (${source})`);
      }
    } catch (err) {
      console.error('[kook-db-volume/loader] setPreloads failed:', err);
      writeBootLog(`setPreloads failed (${source}): ${err && err.message}`);
    }
  }

  function isMainKookAppUrl(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return false;
    const isKookHost =
      /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//i.test(urlStr) ||
      /(?:kookapp|kookyuyin)\.cn/i.test(urlStr);
    if (!isKookHost) return false;
    const isExcluded =
      /\b(?:picture|toolbar|widget|popout|activity|countdown|browser|kk-daily|team-match|private_voice|go-wild|noscript|thirdappcallback|yidun)\.(?:htm|html)\b|tray|overlay|captcha|screenshot/i.test(
        urlStr
      );
    return !isExcluded;
  }

  electron.app.on('session-created', (sess) => {
    attachPreloadToSession(sess, 'session-created');
  });

  // 使用同步 once('ready') 确保早于主程序 app.on('ready') 创建 BrowserWindow 之前完成注册
  electron.app.once('ready', () => {
    if (electron.session && electron.session.defaultSession) {
      attachPreloadToSession(electron.session.defaultSession, 'ready');
    }
  });

  electron.app.whenReady().then(() => {
    if (electron.session && electron.session.defaultSession) {
      attachPreloadToSession(electron.session.defaultSession, 'whenReady');
    }
  });

  // 兜底：若页面导航绕过了 session preload，在 dom-ready 时幂等补挂并唤醒 UI 与服务探测，同时回传诊断状态
  electron.app.on('web-contents-created', (_event, wc) => {
    if (!wc || typeof wc.on !== 'function') return;
    let diagTimer = null;

    function runEnsureUiAndLog(stage, url, injectIfMissing) {
      if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return;
      const code = injectIfMissing ? getPluginCode() : '';
      const snippet = [
        '(function(){',
        '  try {',
        injectIfMissing && code
          ? `    if (!window.__KOOK_DB_VOLUME__ || !window.__KOOK_DB_VOLUME__.initialized) {\n${code}\n    }`
          : '',
        '    if (window.__KOOK_DB_VOLUME__ && typeof window.__KOOK_DB_VOLUME__.ensureUiReady === "function") {',
        '      return { ok: true, diag: window.__KOOK_DB_VOLUME__.ensureUiReady() };',
        '    }',
        '    return { ok: false, reason: "missing-plugin-global" };',
        '  } catch (e) {',
        '    return { ok: false, reason: e && (e.stack || e.message || String(e)) };',
        '  }',
        '})()',
      ].join('\n');

      wc.executeJavaScript(snippet, false)
        .then((res) => {
          writeBootLog(`${stage} url=${url} result=${JSON.stringify(res)}`);
        })
        .catch((err) => {
          writeBootLog(`${stage} url=${url} execError=${(err && err.message) || String(err)}`);
        });
    }

    wc.on('dom-ready', () => {
      try {
        const url = typeof wc.getURL === 'function' ? wc.getURL() : '';
        if (!isMainKookAppUrl(url)) return;
        runEnsureUiAndLog('dom-ready check', url, true);
        if (diagTimer) clearTimeout(diagTimer);
        diagTimer = setTimeout(() => {
          diagTimer = null;
          runEnsureUiAndLog('post-load diag', url, true);
        }, 3500);
      } catch (err) {
        writeBootLog(`dom-ready handler error: ${(err && err.message) || String(err)}`);
      }
    });

    wc.once('destroyed', () => {
      if (diagTimer) {
        clearTimeout(diagTimer);
        diagTimer = null;
      }
    });
  });
}

require(bootstrapPath);
