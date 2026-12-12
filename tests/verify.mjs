import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  findKookRoot,
  installToAppDir,
  uninstallFromAppDir,
  getAppDirStatus,
} from '../installer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const DbMath = require(path.join(projectRoot, 'src', 'db-math.js'));

function approxEqual(actual, expected, eps = 1e-4, msg = '') {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${msg ? msg + ': ' : ''}expected ${expected} ± ${eps}, got ${actual}`
  );
}

// =========================================================================
// 轻量级 DOM 仿真器（无需 jsdom 即可精确验证 DOM 操作、样式、事件与 React Fiber）
// =========================================================================
function createMockDomEnv() {
  class MockClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromStr(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    _syncToStr() {
      this._el._className = Array.from(this._set).join(' ');
    }
    add(...names) {
      for (const n of names) {
        for (const p of String(n).split(/\s+/).filter(Boolean)) this._set.add(p);
      }
      this._syncToStr();
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
      this._syncToStr();
    }
    contains(name) {
      return this._set.has(name);
    }
  }

  class MockElement {
    constructor(tagName, ownerDocument) {
      this.nodeType = 1;
      this.tagName = String(tagName).toUpperCase();
      this.ownerDocument = ownerDocument;
      this.childNodes = [];
      this.parentNode = null;
      this._attrs = {};
      this._className = '';
      this.classList = new MockClassList(this);
      this.style = {};
      this._listeners = new Map();
      this._textContent = '';
      this.id = '';
      this._rect = { left: 0, top: 0, width: 160, height: 16 };
      this.offsetWidth = 160;
    }
    get className() {
      return this._className;
    }
    set className(val) {
      this._className = String(val || '');
      this.classList._syncFromStr(this._className);
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.documentElement) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const list = this.parentNode.childNodes;
      const idx = list.indexOf(this);
      return idx >= 0 && idx + 1 < list.length ? list[idx + 1] : null;
    }
    get firstElementChild() {
      for (const c of this.childNodes) {
        if (c && c.nodeType === 1) return c;
      }
      return null;
    }
    get nextSibling() {
      return this.nextElementSibling;
    }
    get textContent() {
      if (this.childNodes.length === 0) return this._textContent;
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(val) {
      this.childNodes.forEach((c) => {
        c.parentNode = null;
      });
      this.childNodes = [];
      this._textContent = String(val == null ? '' : val);
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
      const idx = this.childNodes.indexOf(refNode);
      if (idx === -1) return this.appendChild(newNode);
      newNode.parentNode = this;
      this.childNodes.splice(idx, 0, newNode);
      return newNode;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx === -1) throw new Error('NotFoundError: node is not a child');
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    setAttribute(k, v) {
      const key = String(k);
      const val = String(v);
      this._attrs[key] = val;
      if (key === 'id') this.id = val;
      if (key === 'class') this.className = val;
    }
    removeAttribute(k) {
      delete this._attrs[String(k)];
    }
    getAttribute(k) {
      const key = String(k);
      if (key === 'id' && this.id) return this.id;
      return Object.prototype.hasOwnProperty.call(this._attrs, key) ? this._attrs[key] : null;
    }
    getBoundingClientRect() {
      return { ...this._rect, width: this.offsetWidth };
    }
    focus() {}
    blur() {}
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push({ fn, capture });
    }
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      const list = this._listeners.get(type);
      if (!list) return;
      this._listeners.set(
        type,
        list.filter((item) => item.fn !== fn || item.capture !== capture)
      );
    }
    dispatchEvent(eventObj) {
      const ev = eventObj;
      if (!ev.target) ev.target = this;
      if (!ev.currentTarget) ev.currentTarget = this;
      if (ev.bubbles === undefined) ev.bubbles = true;
      if (ev.defaultPrevented === undefined) ev.defaultPrevented = false;
      if (ev.propagationStopped === undefined) ev.propagationStopped = false;
      if (ev.button === undefined) ev.button = 0;
      if (ev.shiftKey === undefined) ev.shiftKey = false;
      if (ev.clientX === undefined) ev.clientX = 0;
      if (ev.deltaY === undefined) ev.deltaY = 0;
      if (typeof ev.preventDefault !== 'function') {
        ev.preventDefault = function () {
          this.defaultPrevented = true;
        };
      }
      if (typeof ev.stopPropagation !== 'function') {
        ev.stopPropagation = function () {
          this.propagationStopped = true;
        };
      }
      const path = [];
      let cur = this;
      while (cur) {
        path.push(cur);
        cur = cur.parentNode;
      }
      path.push(this.ownerDocument);

      // Capture phase
      for (let i = path.length - 1; i >= 0; i--) {
        if (ev.propagationStopped) break;
        const node = path[i];
        const handlers = (node._listeners.get(ev.type) || []).filter((h) => h.capture);
        for (const h of handlers) {
          ev.currentTarget = node;
          h.fn.call(node, ev);
        }
      }
      // Bubble phase
      for (let i = 0; i < path.length; i++) {
        if (ev.propagationStopped) break;
        const node = path[i];
        const handlers = (node._listeners.get(ev.type) || []).filter((h) => !h.capture);
        for (const h of handlers) {
          ev.currentTarget = node;
          h.fn.call(node, ev);
        }
      }
      return !ev.defaultPrevented;
    }
    _matchesSingleSelector(sel) {
      if (sel === '.rangeslider:not(.kook-db-rangeslider)') {
        return this.classList.contains('rangeslider') && !this.classList.contains('kook-db-rangeslider');
      }
      if (sel.startsWith('[') && sel.endsWith(']')) {
        const inner = sel.slice(1, -1);
        const eqIdx = inner.indexOf('=');
        if (eqIdx === -1) return Object.prototype.hasOwnProperty.call(this._attrs, inner);
        const attrName = inner.slice(0, eqIdx).trim();
        let attrVal = inner.slice(eqIdx + 1).trim();
        if (
          (attrVal.startsWith('"') && attrVal.endsWith('"')) ||
          (attrVal.startsWith("'") && attrVal.endsWith("'"))
        ) {
          attrVal = attrVal.slice(1, -1);
        }
        return this.getAttribute(attrName) === attrVal;
      }
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
      return this.tagName === sel.toUpperCase();
    }
    _matchesSelector(sel) {
      const s = String(sel || '').trim();
      if (!s) return false;
      if (s === '.rangeslider__handle-tooltip > span') {
        return (
          this.tagName === 'SPAN' &&
          this.parentElement &&
          this.parentElement.classList.contains('rangeslider__handle-tooltip')
        );
      }
      if (s.includes(' ')) {
        const parts = s.split(/\s+/).filter(Boolean);
        const last = parts[parts.length - 1];
        if (!this._matchesSingleSelector(last)) return false;
        let cur = this.parentElement;
        for (let i = parts.length - 2; i >= 0; i--) {
          while (cur && !cur._matchesSingleSelector(parts[i])) {
            cur = cur.parentElement;
          }
          if (!cur) return false;
          cur = cur.parentElement;
        }
        return true;
      }
      return this._matchesSingleSelector(s);
    }
    querySelectorAll(sel) {
      const results = [];
      const walk = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            if (child._matchesSelector(sel)) results.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return results;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const doc = {
    readyState: 'complete',
    _listeners: new Map(),
    createElement(tag) {
      return new MockElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new MockElement(tag, doc);
    },
    getElementById(id) {
      return doc.documentElement ? doc.documentElement.querySelector('#' + id) : null;
    },
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push({ fn, capture });
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      const list = this._listeners.get(type);
      if (!list) return;
      this._listeners.set(
        type,
        list.filter((item) => item.fn !== fn || item.capture !== capture)
      );
    },
  };
  doc.documentElement = new MockElement('html', doc);
  doc.head = new MockElement('head', doc);
  doc.body = new MockElement('body', doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const storageMap = new Map();
  const localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };

  return { doc, localStorage, storageMap };
}

// =========================================================================
// Test 1: 数学精度与边界测试
// =========================================================================
function runMathTests() {
  const defaultRange = DbMath.getRangeById('default');
  assert.equal(defaultRange.minDb, -40);
  assert.equal(defaultRange.maxDb, 12);

  assert.equal(DbMath.dbToGain(0, false), 1.0, '0 dB 必须严格等于 1.0x');
  approxEqual(DbMath.dbToGain(-6, false), 0.5011872336, 1e-6, '-6 dB 增益');
  approxEqual(DbMath.dbToGain(-40, false), 0.01, 1e-9, '-40 dB 增益');
  approxEqual(DbMath.dbToGain(12, false), 3.9810717055, 1e-6, '+12 dB 增益');
  assert.equal(DbMath.dbToGain(20, false), 10.0, '+20 dB 最大引擎增益');
  assert.equal(DbMath.dbToGain(-Infinity, false), 0, '-∞ dB 静音');
  assert.equal(DbMath.dbToGain(6, true), 0, '静音标志优先返回 0');

  assert.equal(DbMath.gainToDb(1.0), 0);
  assert.equal(DbMath.gainToDb(0.5011872336), -6.0);
  assert.equal(DbMath.gainToDb(0), -Infinity);

  // 磁吸与死区测试
  assert.deepEqual(DbMath.ratioToDb(0, defaultRange, true), { db: -Infinity, muted: true });
  assert.deepEqual(DbMath.ratioToDb(0.02, defaultRange, true), { db: -Infinity, muted: true });
  const nearZeroRatio = DbMath.dbToRatio(-0.5, false, defaultRange);
  assert.equal(DbMath.ratioToDb(nearZeroRatio, defaultRange, true).db, 0, '±0.6 dB 内磁吸到 0.0 dB');
  assert.equal(DbMath.ratioToDb(nearZeroRatio, defaultRange, false).db, -0.5, '按住 Shift 关闭磁吸');

  // KOOK 旧音量无损折算测试
  assert.equal(DbMath.kookPercentToInitialDb(100), 0);
  assert.equal(DbMath.kookPercentToInitialDb(50), -6.0);
  assert.equal(DbMath.kookPercentToInitialDb(300), 3.5);
  assert.equal(DbMath.kookPercentToInitialDb(0), -Infinity);

  // 回传 KOOK 百分比测试
  assert.ok(DbMath.gainToKookPercent(DbMath.dbToGain(-35), false) >= 0.5, '极低 dB 不得下溢成 0 静音');
  assert.equal(DbMath.gainToKookPercent(1.0, false), 100);
  assert.equal(DbMath.gainToKookPercent(1.5, false), 300);
  assert.equal(DbMath.gainToKookPercent(DbMath.dbToGain(12), false), 300);
  assert.equal(DbMath.gainToKookPercent(1.0, true), 0);

  // 格式化
  assert.equal(DbMath.formatDb(0, false), '0.0 dB');
  assert.equal(DbMath.formatDb(12, false), '+12.0 dB');
  assert.equal(DbMath.formatDb(-6.5, false), '-6.5 dB');
  assert.equal(DbMath.formatDb(0, true), '-∞ dB');
  assert.equal(DbMath.formatDb(-Infinity, false), '-∞ dB');

  console.log('PASS [1/11] 数学换算、磁吸死区与 KOOK 历史音量迁移测试');
}

// =========================================================================
// Test 2 & 3: 双层音频 Hook 仿真 + 精简模式 UI 挂载与完整交互测试
// =========================================================================
async function runAudioHookAndUiTests() {
  const { doc, localStorage } = createMockDomEnv();

  // 预存一名用户 8888 的历史 dB 记录 (+6.0 dB)，用于测试进频道重放
  localStorage.setItem(
    'kook_db_volume_v1',
    JSON.stringify({
      rangeId: 'default',
      users: {
        '8888': { db: 6.0, muted: false, prevDb: 6.0 },
      },
    })
  );

  // 模拟底层 C++ 音频引擎调用栈、PcRtcBackend 压缩公式与 voiceService
  const nmCalls = [];
  const peerConsumers = new Map([
    ['9527', 'c_9527'],
    ['8888', 'c_8888'],
  ]);
  const peerVolumes = { '9527': 100, '8888': 100 };
  let antispamLimited = false;
  let safeMode = false;

  const sandbox = {
    console,
    Math,
    Number,
    Object,
    Array,
    String,
    Boolean,
    Map,
    Set,
    WeakSet,
    Promise,
    JSON,
    document: doc,
    localStorage,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => fn(),
    process: { isMainFrame: true },
    module: { exports: {} },
    require: (reqPath) => {
      if (reqPath === './kook-db-volume.js' || reqPath === '../src/kook-db-volume.js') {
        const pluginSrc = fs.readFileSync(
          path.join(projectRoot, 'src', 'kook-db-volume.js'),
          'utf8'
        );
        vm.runInContext(pluginSrc, ctx);
        return {};
      }
      throw new Error('Unexpected require in sandbox: ' + reqPath);
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.global = sandbox;

  const ctx = vm.createContext(sandbox);

  // 1) 先加载 loader/preload-inject.js（在 global.Kaiheila 赋值之前），验证早期拦截
  const preloadSrc = fs.readFileSync(
    path.join(projectRoot, 'loader', 'preload-inject.js'),
    'utf8'
  );
  vm.runInContext(preloadSrc, ctx);

  // 2) 模拟 KOOK 原版 src/preload/preload.js 赋值 global.Kaiheila
  const origNmSetAudioVolume = (cid, gain) => {
    nmCalls.push({ cid: String(cid), gain: Number(gain) });
  };
  sandbox.global.Kaiheila = {
    createMedia(emitter) {
      return {
        setAudioVolume(consumerId, gain) {
          origNmSetAudioVolume(consumerId, gain);
        },
        uninitialize() {},
      };
    },
  };

  // 3) 模拟 KOOK 渲染层创建 mediaClient 与挂载 voiceService
  const emitter = {
    onPullStreamEvent() {},
    onJoinSucceed() {},
    onPeerClosed() {},
  };
  const mediaClient = sandbox.window.Kaiheila.createMedia(emitter);

  // 真实复现 f_00226e 中的 PcRtcBackend 0.25x 压缩与 OutputService [0, 300] 截断
  const pcRtcBackend = {
    setUserVolume(uid, pct) {
      const cid = peerConsumers.get(String(uid));
      if (cid) {
        const compressed = Math.min(pct, 100) + Math.max((pct - 100) * 0.25, 0);
        mediaClient.setAudioVolume(cid, compressed / 100);
      }
      return Promise.resolve();
    },
  };

  const voiceService = {
    output: {
      setPeerVolume(uid, val, silent) {
        const clamped = Math.max(0, Math.min(300, val));
        pcRtcBackend.setUserVolume(uid, clamped);
        if (!silent) peerVolumes[String(uid)] = clamped;
        return Promise.resolve();
      },
      resetAllPeerVolumes() {},
    },
    safety: {
      getPeerAntispamLimited: () => antispamLimited,
      getPeerUseSafeMode: () => safeMode,
    },
  };

  sandbox.window.__hostStub = {
    remoteAccess: {
      getService(remoteKey, serviceName) {
        if (remoteKey === 'voice_runtime' && serviceName === 'voiceService') {
          return voiceService;
        }
        return null;
      },
    },
    store: {
      getState() {
        return { voice: { output: { peerVolumes } } };
      },
    },
  };

  // 测试流加入时自动重放用户 8888 的 +6.0 dB 浮点增益
  emitter.onPullStreamEvent({ id: 'c_8888', peer_id: '8888' });
  await Promise.resolve();
  assert.ok(nmCalls.length >= 1, '新流拉取时应自动重放已保存 dB 增益');
  approxEqual(nmCalls[nmCalls.length - 1].gain, Math.pow(10, 6 / 20), 1e-4, '用户 8888 +6.0 dB 自动重放');

  // 测试直接通过 API 设置 +12.0 dB，必须绕过 PcRtcBackend 0.25x 压缩（1.5x）而传入真实 3.98107x
  nmCalls.length = 0;
  sandbox.window.__KOOK_DB_VOLUME__.setUserVolume('9527', 12.0, false);
  assert.equal(peerVolumes['9527'], 300, 'KOOK 状态同步应限制在 300');
  assert.ok(nmCalls.length >= 1, '底层引擎应收到 setAudioVolume 调用');
  approxEqual(
    nmCalls[nmCalls.length - 1].gain,
    Math.pow(10, 12 / 20),
    1e-4,
    '+12.0 dB 应绕过 0.25x 压缩直接传给引擎'
  );

  // 测试设置 -35.0 dB：底层得到精确 0.0177828，同时 KOOK peerVolumes > 0 不误标静音
  nmCalls.length = 0;
  sandbox.window.__KOOK_DB_VOLUME__.setUserVolume('9527', -35.0, false);
  assert.ok(peerVolumes['9527'] > 0, '-35.0 dB 不得被 KOOK 标记为静音 0');
  approxEqual(nmCalls[nmCalls.length - 1].gain, Math.pow(10, -35 / 20), 1e-5, '-35.0 dB 精确增益');

  // 测试外部静音与恢复保留原 dB（从 -35.0 dB 静音后再恢复）
  voiceService.output.setPeerVolume('9527', 0);
  assert.equal(nmCalls[nmCalls.length - 1].gain, 0, '外部静音应传入 0');
  assert.equal(sandbox.window.__KOOK_DB_VOLUME__.getUserVolume('9527').muted, true);

  voiceService.output.setPeerVolume('9527', 100);
  assert.equal(sandbox.window.__KOOK_DB_VOLUME__.getUserVolume('9527').muted, false);
  assert.equal(sandbox.window.__KOOK_DB_VOLUME__.getUserVolume('9527').db, -35.0);
  approxEqual(nmCalls[nmCalls.length - 1].gain, Math.pow(10, -35 / 20), 1e-5, '恢复静音应还原之前的 -35.0 dB');

  // 测试安全静音保护：即使记录为 +12 dB，安全静音强制传入 0 时绝不覆盖解除静音
  sandbox.window.__KOOK_DB_VOLUME__.setUserVolume('9527', 12.0, false);
  nmCalls.length = 0;
  mediaClient.setAudioVolume('c_9527', 0);
  assert.equal(nmCalls[nmCalls.length - 1].gain, 0, '底层显式静音 0 必须保留为 0');

  console.log('PASS [2/11] 双层音频引擎 Hook（早期拦截、绕过0.25x压缩、防误静音、重放与恢复）测试');

  // =========================================================================
  // Test 3: UI DOM 挂载与拖拽 / 滚轮 / 双击复位 / 量程切换测试
  // =========================================================================
  sandbox.window.__KOOK_DB_VOLUME__.setUserVolume('9527', 0, false);

  const menuItem = doc.createElement('div');
  menuItem.className = 'kook-menu-item';
  const labelEl = doc.createElement('div');
  labelEl.className = 'setting-label';
  labelEl.textContent = '调整用户音量';

  const panelEl = doc.createElement('div');
  panelEl.className = 'setting-pannel between-center';
  panelEl.__reactFiber$mock = {
    memoizedProps: {},
    return: {
      memoizedProps: { userInfo: { id: '9527' } },
      return: null,
    },
  };

  const origSlider = doc.createElement('div');
  origSlider.className = 'rangeslider rangeslider-horizontal flex1';
  origSlider.setAttribute('aria-valuemin', '0');
  origSlider.setAttribute('aria-valuemax', '300');
  origSlider.setAttribute('aria-valuenow', '100');
  const origFill = doc.createElement('div');
  origFill.className = 'rangeslider__fill';
  const origHandle = doc.createElement('div');
  origHandle.className = 'rangeslider__handle';
  origSlider.appendChild(origFill);
  origSlider.appendChild(origHandle);

  const panelRight = doc.createElement('div');
  panelRight.className = 'setting-panel-right flex flex-v-center';

  panelEl.appendChild(origSlider);
  panelEl.appendChild(panelRight);
  menuItem.appendChild(labelEl);
  menuItem.appendChild(panelEl);
  doc.body.appendChild(menuItem);

  sandbox.window.__KOOK_DB_VOLUME__.scanNow();

  // 断言原滑块仍在原父节点下，且已安全隐藏
  assert.equal(origSlider.parentNode, panelEl, '严禁从 DOM 移除 React 持有的原滑块');
  assert.equal(origSlider.style.display, 'none', '原滑块应被安全隐藏');
  assert.equal(origSlider.getAttribute('data-kook-orig-hidden'), '1');

  const dbSlider = panelEl.querySelector('.kook-db-rangeslider');
  const readout = labelEl.querySelector('.kook-db-readout');
  const zeroTick = dbSlider.querySelector('.kook-db-zero-tick');
  const tipSpan = dbSlider.querySelector('.rangeslider__handle-tooltip > span');

  assert.ok(dbSlider, '应生成新 dB 滑块');
  assert.ok(readout, '标题旁应生成 dB 读数');
  assert.ok(zeroTick, '应生成 0 dB 刻度参考线');
  assert.equal(readout.textContent, '0.0 dB');
  assert.equal(tipSpan.textContent, '0.0 dB');

  // 设定轨道与手柄尺寸，模拟拖到最右端 (+12.0 dB)
  dbSlider.offsetWidth = 160;
  dbSlider.querySelector('.rangeslider__handle').offsetWidth = 12;

  nmCalls.length = 0;
  dbSlider.dispatchEvent({ type: 'mousedown', button: 0, clientX: 160 });
  doc._listeners.get('mousemove').forEach((h) =>
    h.fn({ clientX: 160, shiftKey: false, stopPropagation() {} })
  );
  doc._listeners.get('mouseup').forEach((h) => h.fn({ stopPropagation() {} }));

  assert.equal(readout.textContent, '+12.0 dB', '拖到最右端应显示 +12.0 dB');
  assert.equal(tipSpan.textContent, '+12.0 dB');
  approxEqual(nmCalls[nmCalls.length - 1].gain, Math.pow(10, 12 / 20), 1e-4, '拖拽后引擎应收到 +12 dB 增益');

  // 滚轮微调测试：普通向下滚轮 -0.5 dB，Shift+滚轮 -0.1 dB
  const wheelNormal = {
    type: 'wheel',
    deltaY: 100,
    shiftKey: false,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
  };
  panelEl.dispatchEvent(wheelNormal);
  assert.equal(wheelNormal.defaultPrevented, true, '滚轮必须拦截默认滚动');
  assert.equal(wheelNormal.propagationStopped, true, '滚轮必须阻止事件传给原 React 滑块');
  assert.equal(readout.textContent, '+11.5 dB');

  panelEl.dispatchEvent({
    type: 'wheel',
    deltaY: 100,
    shiftKey: true,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(readout.textContent, '+11.4 dB');

  // 双击复位 0.0 dB 测试
  nmCalls.length = 0;
  dbSlider.dispatchEvent({ type: 'dblclick' });
  assert.equal(readout.textContent, '0.0 dB', '双击应复位至 0.0 dB');
  approxEqual(nmCalls[nmCalls.length - 1].gain, 1.0, 1e-6, '复位后增益应恢复 1.0x');

  // 右键切换量程测试（切换到 -60 ~ +20 dB，拖至最右端验证 10.0x 增益）
  readout.dispatchEvent({ type: 'contextmenu' });
  const presetMenu = labelEl.querySelector('.kook-db-preset-menu');
  assert.ok(presetMenu, '右键读数应弹出量程切换菜单');
  const wideItem = presetMenu.querySelector('[data-range-id="wide"]');
  assert.ok(wideItem, '应包含 wide 宽量程预设');
  wideItem.dispatchEvent({ type: 'mousedown', button: 0 });
  assert.equal(sandbox.window.__KOOK_DB_VOLUME__.getRange().id, 'wide');

  dbSlider.dispatchEvent({ type: 'mousedown', button: 0, clientX: 160 });
  doc._listeners.get('mouseup').forEach((h) => h.fn({ stopPropagation() {} }));
  assert.equal(readout.textContent, '+20.0 dB');
  approxEqual(nmCalls[nmCalls.length - 1].gain, 10.0, 1e-6, '宽量程最右端应达到 10.0x 引擎最大增益');

  const diag = sandbox.window.__KOOK_DB_VOLUME__.getDiagnostics();
  assert.equal(diag.hookedKaiheila, true);
  assert.equal(diag.hookedVoiceService, true);

  console.log('PASS [3/11] 原生 UI 无损挂载、拖拽、滚轮微调、双击复位与量程切换测试');
}

// =========================================================================
// Test 6~9: 独立入场/离场音效、他人/自己伴奏混音与左下角 UI 交互测试
// =========================================================================
async function runMixerModuleTests() {
  const { doc, localStorage } = createMockDomEnv();

  const nmAudioCalls = [];
  const nmMusicCalls = [];
  const emitterListeners = new Map();
  const busListeners = new Map();
  const previewAudios = [];

  const mockCachedAudio = { src: '/assets/audio/user-join.mp3', volume: 0.05 };
  const playerVolumeHistory = [];
  const musicAccompCalls = [];

  let hostState = {
    global: { userInfo: { id: 'self_100' } },
    audio: {
      localConfig: { beepVolume: 5, accompanimentVolume: 100, selectedHeadphoneId: 'spk_1' },
      currentAudioChannelUserList: [
        { id: 'self_100', accompaniment: null },
        { id: 'u_bgm', accompaniment: null },
      ],
    },
    voice: {
      output: { peerVolumes: { u_bgm: 50, u_clean: 100 } },
      room: { peers: [] },
    },
  };

  class MockAudio {
    constructor(src) {
      this.src = src || '';
      this.volume = 1;
      this.sinkId = '';
      this.played = false;
      previewAudios.push(this);
    }
    setSinkId(id) {
      this.sinkId = id;
      return Promise.resolve();
    }
    play() {
      this.played = true;
      return Promise.resolve();
    }
  }

  let mediaClient = null;
  let mediaEmitter = null;
  let startMusicResult = 0;

  const sandbox = {
    console,
    Math,
    Number,
    Object,
    Array,
    String,
    Boolean,
    Map,
    Set,
    WeakSet,
    Promise,
    JSON,
    Date,
    Audio: MockAudio,
    PUBLIC_URL: '/app',
    innerWidth: 1280,
    innerHeight: 720,
    document: doc,
    localStorage,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => fn(),
    process: { isMainFrame: true },
    module: { exports: {} },
    require: (reqPath) => {
      if (reqPath === './kook-db-volume.js' || reqPath === '../src/kook-db-volume.js') {
        const pluginSrc = fs.readFileSync(
          path.join(projectRoot, 'src', 'kook-db-volume.js'),
          'utf8'
        );
        vm.runInContext(pluginSrc, ctx);
        return {};
      }
      throw new Error('Unexpected require in mixer sandbox: ' + reqPath);
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.global = sandbox;

  const ctx = vm.createContext(sandbox);
  const preloadSrc = fs.readFileSync(path.join(projectRoot, 'loader', 'preload-inject.js'), 'utf8');
  vm.runInContext(preloadSrc, ctx);

  sandbox.global.Kaiheila = {
    emitter: {
      on(ev, fn) {
        if (!emitterListeners.has(ev)) emitterListeners.set(ev, []);
        emitterListeners.get(ev).push(fn);
      },
      off(ev, fn) {
        if (!emitterListeners.has(ev)) return;
        emitterListeners.set(
          ev,
          emitterListeners.get(ev).filter((f) => f !== fn)
        );
      },
      emit(ev, payload) {
        (emitterListeners.get(ev) || []).forEach((fn) => fn(payload));
      },
    },
    createMedia(em) {
      mediaEmitter = em;
      mediaClient = {
        setAudioVolume(cid, gain) {
          nmAudioCalls.push({ cid: String(cid), gain: Number(gain) });
        },
        setMusicCaptureVolume(vol) {
          nmMusicCalls.push(Number(vol));
        },
        startMusicCapture() {
          return startMusicResult;
        },
        uninitialize() {},
      };
      return mediaClient;
    },
  };

  mediaEmitter = {
    onPullStreamEvent() {},
    onJoinSucceed() {},
    onPeerEvent() {},
    onPeerClosed() {},
  };
  mediaClient = sandbox.window.Kaiheila.createMedia(mediaEmitter);

  const player = {
    _volume: 0.05,
    _cache: new Map([['/app/assets/audio/user-join.mp3', mockCachedAudio]]),
    setVolume(v) {
      this._volume = v;
      playerVolumeHistory.push(v);
    },
    _doPlay() {
      mockCachedAudio.volume = this._volume;
      return Promise.resolve();
    },
    play() {
      return this._doPlay();
    },
    purePlay() {
      return this._doPlay();
    },
  };

  const enterLeaveService = {
    _player: player,
    _applyVolume() {
      this._player.setVolume(hostState.audio.localConfig.beepVolume / 100);
    },
    _playFile() {
      this._applyVolume();
      return this._player.play('/app/assets/audio/user-join.mp3', 1);
    },
    _playDecoration(url) {
      this._applyVolume();
      return this._player.purePlay(url);
    },
    _onPeerLeave() {
      this._applyVolume();
      return this._player.play('/app/assets/audio/user-leave.mp3', 2);
    },
  };

  const voiceService = {
    _enterLeaveSound: enterLeaveService,
    output: {
      setPeerVolume(uid, val, silent) {
        const cid = uid === 'u_bgm' ? 'c_bgm' : 'c_clean';
        const compressed = Math.min(val, 100) + Math.max((val - 100) * 0.25, 0);
        mediaClient.setAudioVolume(cid, compressed / 100);
        if (!silent) hostState.voice.output.peerVolumes[String(uid)] = val;
        return Promise.resolve();
      },
      resetAllPeerVolumes() {},
    },
    audioCapture: {
      setAccompanimentVolume(pct) {
        musicAccompCalls.push(pct);
        mediaClient.setMusicCaptureVolume(Math.max(0, Math.min(100, pct)) / 100);
      },
      hookAccompaniment() {
        return Promise.resolve(0);
      },
    },
    safety: {
      getPeerAntispamLimited: () => false,
      getPeerUseSafeMode: () => false,
    },
    getVoiceState: () => ({ room: { peers: hostState.voice.room.peers } }),
  };

  sandbox.window.__hostStub = {
    remoteAccess: {
      getService(remoteKey, serviceName) {
        if (remoteKey === 'voice_runtime' && serviceName === 'voiceService') {
          return voiceService;
        }
        return null;
      },
    },
    eventBus: {
      on(ev, fn) {
        if (!busListeners.has(ev)) busListeners.set(ev, []);
        busListeners.get(ev).push(fn);
      },
      emit(ev, payload) {
        (busListeners.get(ev) || []).forEach((fn) => fn(payload));
      },
    },
    store: {
      getState: () => hostState,
    },
  };

  // 构建左下角语音控制栏 DOM（.audio-box-bottom > .audio-controller-icos）
  const bottomBox = doc.createElement('div');
  bottomBox.className = 'audio-box-bottom';
  const controllerBox = doc.createElement('div');
  controllerBox.className = 'audio-controller-box';
  const icosBox = doc.createElement('div');
  icosBox.className = 'audio-controller-icos';
  controllerBox.appendChild(icosBox);
  bottomBox.appendChild(controllerBox);
  doc.body.appendChild(bottomBox);

  // 触发扫描绑定服务与左下角按钮
  sandbox.window.__KOOK_DB_VOLUME__.scanNow();

  // Bind consumers
  mediaEmitter.onPullStreamEvent({ id: 'c_bgm', peer_id: 'u_bgm' });
  mediaEmitter.onPullStreamEvent({ id: 'c_clean', peer_id: 'u_clean' });
  await Promise.resolve();

  // -------------------------------------------------------------------------
  // Test 6: 入场/离场音效独立 dB 控制（不改动全局 beepVolume）
  // -------------------------------------------------------------------------
  enterLeaveService._applyVolume();
  approxEqual(player._volume, 0.05, 1e-6, '未启用独立控制时应保持 KOOK 原生 5% 提示音音量');

  sandbox.window.__KOOK_DB_VOLUME__.setEnterLeaveVolume(-12.0, false, true);
  approxEqual(player._volume, Math.pow(10, -12 / 20), 1e-4, '启用独立入场音效后应应用 -12.0 dB');
  approxEqual(mockCachedAudio.volume, Math.pow(10, -12 / 20), 1e-4, '已缓存音效元素应同步刷新音量');
  assert.equal(hostState.audio.localConfig.beepVolume, 5, '不得修改 KOOK 原生全局 beepVolume');

  // KOOK 播放默认进房音、个性入场音和离场音时即使执行 _applyVolume(beepVolume=5) 也应维持 -12.0 dB
  enterLeaveService._playFile();
  approxEqual(player._volume, Math.pow(10, -12 / 20), 1e-4, '播放默认进房音应维持 -12.0 dB');
  enterLeaveService._playDecoration('https://img.kookapp.cn/custom-join.mp3');
  approxEqual(player._volume, Math.pow(10, -12 / 20), 1e-4, '播放个性入场音应维持 -12.0 dB');

  sandbox.window.__KOOK_DB_VOLUME__.setEnterLeaveVolume(-Infinity, true, true);
  enterLeaveService._onPeerLeave();
  assert.equal(player._volume, 0, '入场/离场音效静音应同时作用于离场音效');
  assert.equal(mockCachedAudio.volume, 0);

  // 切换回跟随系统设置
  sandbox.window.__KOOK_DB_VOLUME__.setEnterLeaveVolume(-12.0, false, false);
  enterLeaveService._applyVolume();
  approxEqual(player._volume, 0.05, 1e-6, '切换回跟随系统后应恢复原生 beepVolume');
  console.log('PASS [6/11] 入场/离场音效独立 dB 控制与实时缓存同步测试');

  // -------------------------------------------------------------------------
  // Test 7: 他人伴奏自动识别与 dB 叠加/停播恢复（排除自己，保留安全静音）
  // -------------------------------------------------------------------------
  // 设置 u_bgm 个人音量为 -6.0 dB，他人伴奏为 -10.0 dB
  sandbox.window.__KOOK_DB_VOLUME__.setUserVolume('u_bgm', -6.0, false);
  sandbox.window.__KOOK_DB_VOLUME__.setRemoteAccompVolume(-10.0, false, true);
  nmAudioCalls.length = 0;

  // u_bgm 开启伴奏 -> 应叠加 (-6.0) + (-10.0) = -16.0 dB
  sandbox.global.Kaiheila.emitter.emit('start-accompaniment', { peer_id: 'u_bgm' });
  assert.ok(nmAudioCalls.length >= 1, '他人开伴奏应立即重算引擎增益');
  approxEqual(
    nmAudioCalls[nmAudioCalls.length - 1].gain,
    Math.pow(10, -16 / 20),
    1e-4,
    '他人开启伴奏应叠加个人 dB 与伴奏 dB (-16.0 dB)'
  );
  assert.deepEqual(sandbox.window.__KOOK_DB_VOLUME__.getMixerState().accompanimentPeers, ['u_bgm']);

  // 他人伴奏一键静音 -> 0
  nmAudioCalls.length = 0;
  sandbox.window.__KOOK_DB_VOLUME__.setRemoteAccompVolume(-Infinity, true, true);
  assert.equal(nmAudioCalls[nmAudioCalls.length - 1].gain, 0, '他人伴奏静音应输出 0');

  // u_bgm 停止伴奏 -> 立即无损恢复至个人音量 -6.0 dB
  nmAudioCalls.length = 0;
  sandbox.global.Kaiheila.emitter.emit('stop-accompaniment', { peer_id: 'u_bgm' });
  approxEqual(
    nmAudioCalls[nmAudioCalls.length - 1].gain,
    Math.pow(10, -6 / 20),
    1e-4,
    '他人停止伴奏应立即恢复个人音量 -6.0 dB'
  );
  assert.deepEqual(sandbox.window.__KOOK_DB_VOLUME__.getMixerState().accompanimentPeers, []);

  // 验证通过 eventBus voice.peer.updated 同样可识别伴奏且安全静音 0 不会被覆盖
  hostState.voice.room.peers = [{ uid: 'u_bgm', accompaniment: {} }];
  sandbox.window.__KOOK_DB_VOLUME__.setRemoteAccompVolume(-6.0, false, true);
  sandbox.window.__hostStub.eventBus.emit('voice.peer.updated', { uid: 'u_bgm', accompaniment: {} });
  approxEqual(nmAudioCalls[nmAudioCalls.length - 1].gain, Math.pow(10, -12 / 20), 1e-4);
  mediaClient.setAudioVolume('c_bgm', 0);
  assert.equal(nmAudioCalls[nmAudioCalls.length - 1].gain, 0, '安全静音传 0 必须保留 0');

  // 自己 UID 开启伴奏不应被计入他人伴奏列表
  sandbox.global.Kaiheila.emitter.emit('start-accompaniment', { peer_id: 'self_100' });
  assert.equal(
    sandbox.window.__KOOK_DB_VOLUME__.getMixerState().accompanimentPeers.includes('self_100'),
    false,
    '他人伴奏列表不得包含自己'
  );
  console.log('PASS [7/11] 他人伴奏自动识别、个人音量叠加、停播恢复与安全静音保护测试');

  // -------------------------------------------------------------------------
  // Test 8: KOOK 原生伴奏竖向滑块实时 dB 显示、滚轮微调与双击复位（且不覆写 setMusicCaptureVolume）
  // -------------------------------------------------------------------------
  nmMusicCalls.length = 0;
  client: {
    // 确认不再劫持 setMusicCaptureVolume，传什么值原样透传
    mediaClient.setMusicCaptureVolume(0.42);
    assert.equal(nmMusicCalls[nmMusicCalls.length - 1], 0.42, '移除我的伴奏推流后 setMusicCaptureVolume 应原样透传');
  }

  // 构建 KOOK 原生伴奏竖向滑块 DOM（.accompaniment-entry > .slider-wrapper[aria-label="伴奏音量"] > .slider-box > .rangeslider）
  const accompEntry = doc.createElement('div');
  accompEntry.className = 'accompaniment-entry';
  const accompWrapper = doc.createElement('div');
  accompWrapper.className = 'slider-wrapper ka11y ka11y-voice-accompaniment-volume';
  accompWrapper.setAttribute('role', 'group');
  accompWrapper.setAttribute('aria-label', '伴奏音量');
  const accompBox = doc.createElement('div');
  accompBox.className = 'slider-box';
  const accompSlider = doc.createElement('div');
  accompSlider.className = 'rangeslider rangeslider-vertical';
  accompSlider.setAttribute('aria-valuemin', '0');
  accompSlider.setAttribute('aria-valuemax', '100');
  accompSlider.setAttribute('aria-valuenow', '100');

  let nativeAccompVal = 100;
  const nativeAccompOnChangeCalls = [];
  accompSlider.__reactFiber$mock = {
    memoizedProps: {
      value: nativeAccompVal,
      onChange(v) {
        nativeAccompVal = v;
        nativeAccompOnChangeCalls.push(v);
        accompSlider.setAttribute('aria-valuenow', String(v));
        voiceService.audioCapture.setAccompanimentVolume(v);
      },
      onChangeComplete() {},
    },
    return: null,
  };

  accompBox.appendChild(accompSlider);
  accompWrapper.appendChild(accompBox);
  accompEntry.appendChild(accompWrapper);
  doc.body.appendChild(accompEntry);

  sandbox.window.__KOOK_DB_VOLUME__.scanNow();

  const accompBadge = accompWrapper.querySelector('.kook-db-accomp-badge');
  assert.ok(accompBadge, '原生伴奏竖向滑块上方应挂载实时 dB 显示徽章');
  assert.equal(accompBadge.textContent, '0.0 dB', '100% 伴奏应显示 0.0 dB');
  assert.equal(accompBadge.classList.contains('is-zero'), true);

  // 原生滑块变化到 50% -> 徽章实时变为 -6.0 dB
  accompSlider.setAttribute('aria-valuenow', '50');
  voiceService.audioCapture.setAccompanimentVolume(50);
  assert.equal(accompBadge.textContent, '-6.0 dB', '50% 伴奏应实时显示 -6.0 dB');

  // 静音 0% -> 显示 -∞ dB
  accompSlider.setAttribute('aria-valuenow', '0');
  voiceService.audioCapture.setAccompanimentVolume(0);
  assert.equal(accompBadge.textContent, '-∞ dB', '0% 伴奏应显示 -∞ dB');
  assert.equal(accompBadge.classList.contains('is-muted'), true);

  // 滚轮向上微调：从 50% 上调应触发 React onChange 并更新读数
  accompSlider.setAttribute('aria-valuenow', '50');
  voiceService.audioCapture.setAccompanimentVolume(50);
  const wheelEventAccomp = {
    type: 'wheel',
    deltaY: -100,
    shiftKey: false,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
  };
  accompWrapper.dispatchEvent(wheelEventAccomp);
  assert.equal(wheelEventAccomp.defaultPrevented, true);
  assert.ok(nativeAccompVal > 50, '原生伴奏滑块向上滚轮应增大百分比');

  // 双击伴奏 dB 徽章复位至 100% (0.0 dB)
  accompBadge.dispatchEvent({ type: 'dblclick' });
  assert.equal(nativeAccompVal, 100, '双击伴奏 dB 徽章应复位至 100%');
  assert.equal(accompBadge.textContent, '0.0 dB');
  console.log('PASS [8/11] KOOK 原生伴奏竖向滑块实时 dB 显示、滚轮微调与双击复位测试');

  // -------------------------------------------------------------------------
  // Test 9: 左下角语音栏按钮、弹窗混音面板 UI 交互与持久化测试
  // -------------------------------------------------------------------------
  const mixerBtn = icosBox.querySelector('.kook-db-mixer-btn');
  assert.ok(mixerBtn, '左下角语音栏应挂载混音按钮');
  assert.equal(mixerBtn.classList.contains('has-accomp-active'), true, '频道有他人伴奏时按钮应点亮提示点');

  // 点击打开混音弹窗
  mixerBtn.dispatchEvent({ type: 'click' });
  const popover = doc.body.querySelector('.kook-db-mixer-popover');
  assert.ok(popover, '点击混音按钮应弹出混音面板');

  const elRow = popover.querySelector('[data-mixer-channel="enterLeave"]');
  const raRow = popover.querySelector('[data-mixer-channel="remoteAccomp"]');
  const saRow = popover.querySelector('[data-mixer-channel="selfAccomp"]');
  assert.ok(elRow && raRow, '弹窗应包含入场/离场音效与他人伴奏两条控制项');
  assert.equal(saRow, null, '弹窗应已移除「我的伴奏推流」控制项');
  assert.equal(popover.querySelector('.rangeslider__handle-tooltip'), null, '混音弹窗不得复用 KOOK 全局 rangeslider 类以免提示框常驻重叠');
  assert.ok(elRow.querySelector('.kook-db-m-slider') && elRow.querySelector('.kook-db-m-tip'), '混音弹窗应使用隔离的 kook-db-m-* 滑块样式类');
  assert.equal(raRow.querySelector('.kook-db-mixer-badge').textContent, '伴奏中: 1人', '应实时显示正在开伴奏的成员数');

  // 试听按钮测试
  previewAudios.length = 0;
  const previewBtn = elRow.querySelector('[data-mixer-preview="enterLeave"]');
  previewBtn.dispatchEvent({ type: 'click' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(previewAudios.length, 1, '点击试听应播放一次入场音效');
  assert.equal(previewAudios[0].sinkId, 'spk_1', '试听应同步输出到 KOOK 当前耳机设备');
  assert.equal(previewAudios[0].played, true);

  // 滚轮调节 enterLeave (+0.5 dB -> 需要先开启/设到已知值 -20.0 dB)
  sandbox.window.__KOOK_DB_VOLUME__.setEnterLeaveVolume(-20.0, false, true);
  const elSlider = elRow.querySelector('[data-mixer-slider="enterLeave"]');
  const elReadout = elRow.querySelector('.kook-db-readout');
  assert.equal(elReadout.textContent, '-20.0 dB');

  elRow.dispatchEvent({ type: 'wheel', deltaY: -100, shiftKey: false });
  assert.equal(elReadout.textContent, '-19.5 dB', '混音滑块向上滚轮应增加 0.5 dB');
  elRow.dispatchEvent({ type: 'wheel', deltaY: -100, shiftKey: true });
  assert.equal(elReadout.textContent, '-19.4 dB', '混音滑块 Shift+滚轮应增加 0.1 dB');

  // 拖拽他人伴奏滑块到 0 静音
  raRow.querySelector('[data-mixer-slider="remoteAccomp"]').offsetWidth = 160;
  raRow.querySelector('.kook-db-m-handle').offsetWidth = 12;
  const raSlider = raRow.querySelector('[data-mixer-slider="remoteAccomp"]');
  raSlider.dispatchEvent({ type: 'mousedown', button: 0, clientX: 0 });
  doc._listeners.get('mouseup').forEach((h) => h.fn({ stopPropagation() {} }));
  assert.equal(raRow.querySelector('.kook-db-readout').textContent, '-∞ dB', '拖到最左端应静音他人伴奏');

  // 双击他人伴奏滑块复位 0.0 dB
  raSlider.dispatchEvent({ type: 'dblclick' });
  assert.equal(raRow.querySelector('.kook-db-readout').textContent, '0.0 dB', '双击应复位 0.0 dB');

  // 验证 localStorage 持久化结构保留用户和 mixer 数据
  const persisted = JSON.parse(localStorage.getItem('kook_db_volume_v1'));
  assert.ok(persisted && persisted.users && persisted.mixer, 'localStorage 应同时保存 users 和 mixer');
  assert.equal(persisted.mixer.enterLeave.enabled, true);
  assert.equal(persisted.mixer.enterLeave.db, -19.4);

  // 点击面板外部自动关闭弹窗
  doc._listeners.get('mousedown').forEach((h) => h.fn({ target: doc.body }));
  assert.equal(doc.body.querySelector('.kook-db-mixer-popover'), null, '点击弹窗外部应关闭混音面板');

  const diag = sandbox.window.__KOOK_DB_VOLUME__.getDiagnostics();
  assert.equal(diag.hookedEnterLeave, true);
  assert.equal(diag.hookedAudioCapture, true);
  assert.equal(diag.nativeAccompBadgesCount, 1);
  assert.equal(diag.mixerButtonMounted, true);
  assert.equal(diag.lastError, null, '混音测试期间不应出现运行时错误');

  console.log('PASS [9/11] 左下角混音按钮、双行弹窗面板、隔离滑块样式、试听与关闭测试');
}

// =========================================================================
// Test 10: preload document-start 延迟 DOM 恢复、容器优先级与诊断输出测试
// =========================================================================
function runLateDocumentAndPriorityTests() {
  const { doc, localStorage } = createMockDomEnv();

  // 模拟 Electron document-start 最早时机：documentElement / head / body 均为 null
  const lateHtml = doc.documentElement;
  const lateBody = doc.body;
  doc.readyState = 'loading';
  doc.documentElement = null;
  doc.head = null;
  doc.body = null;

  let observerCount = 0;
  class MockMutationObserver {
    constructor(cb) {
      this._cb = cb;
      observerCount++;
    }
    observe() {}
    disconnect() {}
  }

  const sandbox = {
    console,
    Math,
    Number,
    Object,
    Array,
    String,
    Boolean,
    Map,
    Set,
    WeakSet,
    Promise,
    JSON,
    Date,
    MutationObserver: MockMutationObserver,
    document: doc,
    localStorage,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => fn(),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.global = sandbox;

  const pluginSrc = fs.readFileSync(path.join(projectRoot, 'src', 'kook-db-volume.js'), 'utf8');
  vm.runInNewContext(pluginSrc, sandbox);

  const initialDiag = sandbox.window.__KOOK_DB_VOLUME__.getDiagnostics();
  assert.equal(initialDiag.observerAttached, false, 'DOM 未创建前 observerAttached 应为 false');
  assert.equal(initialDiag.lastError, null, 'documentElement 为 null 时不得抛错');

  // 随后 DOM 构建完成：同时存在 .audio-box-buttons（在前）和 .audio-box-bottom > .audio-controller-icos（在后）
  doc.documentElement = lateHtml;
  doc.head = lateHtml.childNodes[0];
  doc.body = lateBody;
  doc.readyState = 'complete';

  const boxButtons = doc.createElement('div');
  boxButtons.className = 'audio-box-buttons';
  lateBody.appendChild(boxButtons);

  const bottomBox = doc.createElement('div');
  bottomBox.className = 'audio-box-bottom';
  const icos = doc.createElement('div');
  icos.className = 'audio-controller-icos';
  bottomBox.appendChild(icos);
  lateBody.appendChild(bottomBox);

  // 通过 ensureUiReady() 唤醒挂载（模拟 dom-ready 握手）
  const diag = sandbox.window.__KOOK_DB_VOLUME__.ensureUiReady();
  assert.equal(diag.version, '1.2.0');
  assert.equal(diag.observerAttached, true, 'DOM 就绪后 ensureUiReady 必须成功挂载 MutationObserver');
  assert.equal(diag.styleInjected, true, '必须注入样式表');
  assert.equal(diag.hasAudioControllerIcos, true);
  assert.equal(diag.mixerButtonMounted, true);
  assert.equal(diag.lastError, null);
  assert.ok(observerCount >= 1);

  const btnInIcos = icos.querySelector('.kook-db-mixer-btn');
  const btnInButtons = boxButtons.querySelector('.kook-db-mixer-btn');
  assert.ok(btnInIcos, '按钮必须优先挂载在 .audio-box-bottom .audio-controller-icos');
  assert.equal(btnInButtons, null, '不应优先挂到 .audio-box-buttons');
  assert.equal(btnInIcos.classList.contains('audio-icon'), false, '不应携带 KOOK 的 audio-icon 类避免 CSS 冲突');

  console.log('PASS [10/11] document-start 延迟 DOM 恢复、容器优先级与诊断校验测试');
}

// =========================================================================
// Test 11: 真实 KOOK Fiber AppHostContext 发现与 HTMLMediaElement.play VIP 特效双层拦截测试
// =========================================================================
function runFiberHostContextAndMediaPlayTests() {
  const { doc, localStorage } = createMockDomEnv();

  const player = {
    _volume: 0.05,
    _cache: new Map(),
    setVolume(v) {
      this._volume = v;
    },
    _doPlay(url) {
      const a = new MockAudio(url);
      a.volume = this._volume;
      return a.play();
    },
    play(url) {
      return this._doPlay(url);
    },
    purePlay(url) {
      return this._doPlay(url);
    },
  };

  const vipUrl = 'https://img.kookapp.cn/assets/custom-vip-dragon.mp3?v=2';
  const hostState = {
    global: { userInfo: { id: 'self_1' } },
    audio: {
      localConfig: { beepVolume: 5, accompanimentVolume: 100 },
      currentAudioChannelUserList: [
        { id: 'vip_99', extra: { decorations: { join_voice: vipUrl } } },
      ],
    },
    voice: { room: { peers: [] } },
  };

  const realVoiceService = {
    _enterLeaveSound: {
      _player: player,
      _applyVolume() {
        this._player.setVolume(hostState.audio.localConfig.beepVolume / 100);
      },
      _playDecoration(url) {
        this._applyVolume();
        return this._player.purePlay(url);
      },
    },
    output: {
      setPeerVolume() {
        return Promise.resolve();
      },
    },
    audioCapture: {
      setAccompanimentVolume() {},
    },
    safety: {
      getPeerAntispamLimited: () => false,
      getPeerUseSafeMode: () => false,
    },
    getVoiceState: () => ({ room: { peers: [] } }),
  };

  const realAppHostContext = {
    remoteAccess: {
      getService(remoteKey, serviceName) {
        if (remoteKey === 'voice_runtime' && serviceName === 'voiceService') {
          return realVoiceService;
        }
        return null;
      },
    },
    eventBus: { on() {} },
    store: { getState: () => hostState },
  };

  class MockHTMLMediaElement {
    constructor(src) {
      this.src = src || '';
      this.currentSrc = this.src;
      this.volume = 1;
      this.muted = false;
      this.ended = false;
      this._evListeners = new Map();
    }
    addEventListener(t, fn) {
      if (!this._evListeners.has(t)) this._evListeners.set(t, []);
      this._evListeners.get(t).push(fn);
    }
    play() {
      return Promise.resolve();
    }
  }
  class MockAudio extends MockHTMLMediaElement {}

  // 真实 KOOK DOM 结构：__hostStub 无 remoteAccess；#root React Container 持有 AppHostContext.Provider
  const rootDiv = doc.createElement('div');
  rootDiv.id = 'root';
  const bottomBox = doc.createElement('div');
  bottomBox.className = 'audio-box-bottom';
  const icos = doc.createElement('div');
  icos.className = 'audio-controller-icos';
  bottomBox.appendChild(icos);
  rootDiv.appendChild(bottomBox);
  doc.body.appendChild(rootDiv);

  const rootFiber = {
    memoizedProps: {},
    child: {
      memoizedProps: {},
      sibling: {
        memoizedProps: { value: realAppHostContext },
        child: null,
        sibling: null,
      },
      child: null,
    },
  };
  rootDiv.__reactContainer$real = { current: rootFiber };

  const sandbox = {
    console,
    Math,
    Number,
    Object,
    Array,
    String,
    Boolean,
    Map,
    Set,
    WeakSet,
    Promise,
    JSON,
    Date,
    HTMLMediaElement: MockHTMLMediaElement,
    Audio: MockAudio,
    // 关键：模拟真实 KOOK 客户端的 window.__hostStub（没有 remoteAccess）和 window.reduxStore
    __hostStub: { LazyImage: {}, models: {} },
    reduxStore: { getState: () => hostState },
    document: doc,
    localStorage,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => fn(),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.global = sandbox;

  const pluginSrc = fs.readFileSync(path.join(projectRoot, 'src', 'kook-db-volume.js'), 'utf8');
  vm.runInNewContext(pluginSrc, sandbox);

  const diag = sandbox.window.__KOOK_DB_VOLUME__.ensureUiReady();
  assert.equal(diag.hookedHostContext, true, '必须穿透 React Fiber 容器找到真实 AppHostContext');
  assert.equal(diag.hookedVoiceService, true, '找到 AppHostContext 后必须成功挂钩 voiceService.output');
  assert.equal(diag.hookedEnterLeave, true, '找到 AppHostContext 后必须成功挂钩 _enterLeaveSound');
  assert.equal(diag.hookedMediaPlay, true, '必须挂钩 HTMLMediaElement.prototype.play 作为底层兜底');
  assert.equal(diag.lastError, null);

  // 启用独立入场音效 (-12.0 dB)，分别测试默认 user-join.mp3 与 VIP 特殊入场音效
  sandbox.window.__KOOK_DB_VOLUME__.setEnterLeaveVolume(-12.0, false, true);

  const defaultJoinAudio = new MockAudio('/assets/audio/user-join.mp3');
  defaultJoinAudio.volume = 0.05;
  defaultJoinAudio.play();
  approxEqual(defaultJoinAudio.volume, Math.pow(10, -12 / 20), 1e-4, 'Layer2 应拦截 user-join.mp3 应用 -12.0 dB');
  assert.equal(defaultJoinAudio.muted, false);

  const vipAudio = new MockAudio(vipUrl);
  vipAudio.volume = 0.05;
  vipAudio.play();
  approxEqual(vipAudio.volume, Math.pow(10, -12 / 20), 1e-4, 'Layer2 应识别并拦截 VIP 特殊入场音效 URL');
  assert.equal(vipAudio.muted, false);

  // 正在播放特殊音效时立即拖动到静音 (-∞ dB) -> 正在播放的 audio 实例立即静音
  sandbox.window.__KOOK_DB_VOLUME__.setEnterLeaveVolume(-Infinity, true, true);
  assert.equal(vipAudio.volume, 0, '拖到静音时正在播放的 VIP 音效音量应立即归 0');
  assert.equal(vipAudio.muted, true, '拖到静音时应同时设置 muted=true');

  // 切换回跟随系统设置 -> 立即解除 muted 并恢复系统 beepVolume (5% = 0.05)
  sandbox.window.__KOOK_DB_VOLUME__.setEnterLeaveVolume(-12.0, false, false);
  assert.equal(vipAudio.muted, false, '切回跟随系统应恢复 muted=false');
  approxEqual(vipAudio.volume, 0.05, 1e-6, '切回跟随系统应恢复原生 5% 音量');

  console.log('PASS [11/11] Fiber AppHostContext 发现与 HTMLMediaElement.play VIP 特殊入场音效双层拦截测试');
}

// =========================================================================
// Test 4: 文件产物与油猴脚本一致性检查
// =========================================================================
function runArtifactConsistencyTests() {
  const coreSrc = fs.readFileSync(path.join(projectRoot, 'src', 'kook-db-volume.js'), 'utf8');
  const userSrc = fs.readFileSync(path.join(projectRoot, 'dist', 'kook-db-volume.user.js'), 'utf8');
  assert.ok(userSrc.includes('==UserScript=='), '油猴脚本应包含 UserScript 元数据头');
  assert.ok(userSrc.includes('@match        https://www.kookapp.cn/app*'));
  assert.ok(userSrc.endsWith(coreSrc), 'dist/kook-db-volume.user.js 主体必须与 src/kook-db-volume.js 保持同步');

  const convPath = path.join(projectRoot, '.conversation.json');
  if (fs.existsSync(convPath)) {
    const conv = JSON.parse(fs.readFileSync(convPath, 'utf8'));
    assert.ok(
      typeof conv.conversationId === 'string' && conv.conversationId.length > 0,
      '若存在 .conversation.json 则必须包含有效 conversationId'
    );
  }

  console.log('PASS [4/11] 油猴脚本同源性与工作区元数据校验');
}

// =========================================================================
// Test 5: 安装/卸载与 NTFS Junction 安全闭环测试
// =========================================================================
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

function runInstallerRoundTripTest() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kook-db-vol-test-'));
  try {
    const appDir = path.join(tempRoot, 'app-0.999.0');
    const resourcesDir = path.join(appDir, 'resources');
    const unpackedDir = path.join(resourcesDir, 'app.asar.unpacked');
    fs.mkdirSync(unpackedDir, { recursive: true });

    const keepFile = path.join(unpackedDir, 'keep-me.txt');
    fs.writeFileSync(keepFile, 'original-native-addon-data', 'utf8');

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
    fs.writeFileSync(asarPath, asarBuf);

    // 1. 安装
    const installRes = installToAppDir(appDir);
    assert.equal(installRes.locked, false);
    assert.equal(installRes.version, '0.999.0');
    assert.equal(fs.existsSync(asarPath), false, '安装后 app.asar 应已重命名为 app-orig.asar');
    assert.equal(fs.existsSync(origAsarPath), true, 'app-orig.asar 必须存在');
    assert.equal(
      Buffer.compare(fs.readFileSync(origAsarPath), asarBuf),
      0,
      'app-orig.asar 字节必须与原版完全一致'
    );

    // 验证 NTFS Junction 联接可读
    assert.equal(
      fs.readFileSync(path.join(unpackedJunction, 'keep-me.txt'), 'utf8'),
      'original-native-addon-data'
    );

    // 验证安装后 findKookRoot 仍可识别并读取状态
    const found = findKookRoot(tempRoot);
    assert.ok(found && found.appDirs.length === 1, '安装后 findKookRoot 仍应识别 app-0.999.0');
    const stInstalled = getAppDirStatus(appDir);
    assert.equal(stInstalled.active, true);
    assert.equal(stInstalled.shadowedByAsar, false);
    assert.equal(stInstalled.hasOrigAsar, true);
    assert.equal(stInstalled.junctionOk, true);

    // 2. 卸载
    const uninstallRes = uninstallFromAppDir(appDir);
    assert.equal(uninstallRes.status, 'uninstalled');
    assert.equal(fs.existsSync(origAsarPath), false, '卸载后 app-orig.asar 应已还原');
    assert.equal(fs.existsSync(asarPath), true, '卸载后 app.asar 必须恢复');
    assert.equal(
      Buffer.compare(fs.readFileSync(asarPath), asarBuf),
      0,
      '恢复后的 app.asar 字节必须与原版完全一致'
    );
    assert.equal(fs.existsSync(path.join(resourcesDir, 'app')), false, 'resources/app 应已清理');
    assert.equal(fs.existsSync(unpackedJunction), false, 'app-orig.asar.unpacked 联接应已移除');
    assert.equal(
      fs.readFileSync(keepFile, 'utf8'),
      'original-native-addon-data',
      '卸载绝不能损坏原 app.asar.unpacked 内任何文件'
    );

    const stUninstalled = getAppDirStatus(appDir);
    assert.equal(stUninstalled.active, false);

    console.log('PASS [5/11] 安装/卸载切换 app-orig.asar 与 NTFS Junction 安全闭环测试');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

(async () => {
  runMathTests();
  await runAudioHookAndUiTests();
  runArtifactConsistencyTests();
  runInstallerRoundTripTest();
  await runMixerModuleTests();
  runLateDocumentAndPriorityTests();
  runFiberHostContextAndMediaPlayTests();
  console.log('\nALL TESTS PASSED!');
})().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
