// ==UserScript==
// @name         KOOK 语音用户音量 dB 调节
// @namespace    https://www.kookapp.cn/
// @version      1.2.0
// @description  将 KOOK 语音频道用户音量改为对数 dB 调节，支持入场/离场及特殊音效、他人伴奏混音与原生伴奏滑块 dB 显示
// @match        https://www.kookapp.cn/app*
// @match        https://www.kookyuyin.cn/app*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(function (root) {
  'use strict';

  if (root && root.__KOOK_DB_VOLUME__ && root.__KOOK_DB_VOLUME__.initialized) {
    return;
  }

  // =========================================================================
  // 1. 音频 dB 数学核心（与 src/db-math.js 保持完全一致，确保单文件无依赖运行）
  // =========================================================================
  var MathCore = (function createMathCore() {
    if (root && root.KookDbMath && typeof root.KookDbMath.dbToGain === 'function') {
      return root.KookDbMath;
    }

    var RANGE_PRESETS = Object.freeze([
      Object.freeze({ id: 'default', label: '-40 ~ +12 dB (默认)', minDb: -40, maxDb: 12 }),
      Object.freeze({ id: 'wide', label: '-60 ~ +20 dB (宽量程/最大增益)', minDb: -60, maxDb: 20 }),
      Object.freeze({ id: 'native', label: '-40 ~ +9.5 dB (300% 上限)', minDb: -40, maxDb: 9.5 }),
      Object.freeze({ id: 'fine', label: '-30 ~ +6 dB (精细微调)', minDb: -30, maxDb: 6 }),
    ]);

    var MUTE_DEADZONE = 0.02;
    var ZERO_SNAP_DB = 0.6;
    var MAX_ENGINE_GAIN = 10.0;

    function clamp(val, min, max) {
      return Math.min(max, Math.max(min, val));
    }

    function normalizeZero(val) {
      return Object.is(val, -0) ? 0 : val;
    }

    function roundDb(db) {
      if (!Number.isFinite(db)) return -Infinity;
      return normalizeZero(Math.round(db * 10) / 10);
    }

    function getRangeById(id) {
      for (var i = 0; i < RANGE_PRESETS.length; i++) {
        if (RANGE_PRESETS[i].id === id) return RANGE_PRESETS[i];
      }
      return RANGE_PRESETS[0];
    }

    function dbToGain(db, muted) {
      if (muted || !Number.isFinite(db) || db <= -100) return 0;
      return clamp(Math.pow(10, db / 20), 0, MAX_ENGINE_GAIN);
    }

    function gainToDb(gain) {
      if (!(gain > 0.00001)) return -Infinity;
      return roundDb(20 * Math.log10(gain));
    }

    function kookPercentToEffectiveGain(pct) {
      var num = Number(pct);
      if (!Number.isFinite(num) || num <= 0) return 0;
      return (Math.min(num, 100) + Math.max((num - 100) * 0.25, 0)) / 100;
    }

    function kookPercentToInitialDb(pct) {
      return gainToDb(kookPercentToEffectiveGain(pct));
    }

    function gainToKookPercent(gain, muted) {
      if (muted || !Number.isFinite(gain) || gain <= 0) return 0;
      if (gain <= 1) return Math.max(0.5, gain * 100);
      return Math.min(300, 100 + (gain * 100 - 100) * 4);
    }

    function ratioToDb(ratio, range, enableSnap) {
      var r = clamp(Number.isFinite(ratio) ? ratio : 0, 0, 1);
      var activeRange = range || RANGE_PRESETS[0];
      var snap = enableSnap === undefined ? true : Boolean(enableSnap);

      if (r <= MUTE_DEADZONE) {
        return { db: -Infinity, muted: true };
      }
      var t = (r - MUTE_DEADZONE) / (1 - MUTE_DEADZONE);
      var rawDb = activeRange.minDb + t * (activeRange.maxDb - activeRange.minDb);
      var db = roundDb(rawDb);
      if (snap && Math.abs(db) <= ZERO_SNAP_DB) {
        db = 0;
      }
      db = normalizeZero(clamp(db, activeRange.minDb, activeRange.maxDb));
      return { db: db, muted: false };
    }

    function dbToRatio(db, muted, range) {
      if (muted || !Number.isFinite(db)) return 0;
      var activeRange = range || RANGE_PRESETS[0];
      var clamped = clamp(db, activeRange.minDb, activeRange.maxDb);
      var span = activeRange.maxDb - activeRange.minDb;
      var t = span > 0 ? (clamped - activeRange.minDb) / span : 0;
      return clamp(MUTE_DEADZONE + t * (1 - MUTE_DEADZONE), MUTE_DEADZONE, 1);
    }

    function formatDb(db, muted) {
      if (muted || !Number.isFinite(db)) return '-∞ dB';
      if (Math.abs(db) < 0.05) return '0.0 dB';
      var fixed = normalizeZero(roundDb(db)).toFixed(1);
      return db > 0 ? '+' + fixed + ' dB' : fixed + ' dB';
    }

    return {
      RANGE_PRESETS: RANGE_PRESETS,
      MUTE_DEADZONE: MUTE_DEADZONE,
      ZERO_SNAP_DB: ZERO_SNAP_DB,
      MAX_ENGINE_GAIN: MAX_ENGINE_GAIN,
      clamp: clamp,
      roundDb: roundDb,
      getRangeById: getRangeById,
      dbToGain: dbToGain,
      gainToDb: gainToDb,
      kookPercentToEffectiveGain: kookPercentToEffectiveGain,
      kookPercentToInitialDb: kookPercentToInitialDb,
      gainToKookPercent: gainToKookPercent,
      ratioToDb: ratioToDb,
      dbToRatio: dbToRatio,
      formatDb: formatDb,
    };
  })();

  // =========================================================================
  // 2. 持久化存储管理
  // =========================================================================
  var STORAGE_KEY = 'kook_db_volume_v1';
  var UNIT_GAIN_RANGE = Object.freeze({ id: 'unit', label: '-40 ~ 0 dB', minDb: -40, maxDb: 0 });
  var DEFAULT_MIXER_STORE = Object.freeze({
    enterLeave: Object.freeze({ enabled: false, db: -26.0, muted: false, prevDb: -26.0 }),
    remoteAccomp: Object.freeze({ enabled: true, db: 0.0, muted: false, prevDb: 0.0 }),
  });
  var memoryFallbackStore = null;

  function normalizeMixerChannel(raw, def) {
    var base = def || DEFAULT_MIXER_STORE.remoteAccomp;
    if (!raw || typeof raw !== 'object') {
      return {
        enabled: Boolean(base.enabled),
        db: base.db,
        muted: Boolean(base.muted),
        prevDb: base.prevDb,
      };
    }
    var enabled = typeof raw.enabled === 'boolean' ? raw.enabled : Boolean(base.enabled);
    var muted = Boolean(raw.muted) || raw.db === null || !Number.isFinite(Number(raw.db));
    var db = muted ? -Infinity : MathCore.roundDb(Number(raw.db));
    var prevDb = Number.isFinite(Number(raw.prevDb)) ? MathCore.roundDb(Number(raw.prevDb)) : base.prevDb;
    return { enabled: enabled, db: db, muted: muted, prevDb: prevDb };
  }

  function serializeMixerChannel(rec) {
    var isMuted = Boolean(rec.muted) || !Number.isFinite(rec.db);
    var dbVal = isMuted ? null : MathCore.roundDb(rec.db);
    var prevDb = Number.isFinite(rec.prevDb) ? MathCore.roundDb(rec.prevDb) : 0;
    return {
      enabled: Boolean(rec.enabled),
      db: dbVal,
      muted: isMuted,
      prevDb: prevDb,
    };
  }

  function loadStore() {
    var fallback = {
      rangeId: 'default',
      users: {},
      mixer: {
        enterLeave: normalizeMixerChannel(null, DEFAULT_MIXER_STORE.enterLeave),
        remoteAccomp: normalizeMixerChannel(null, DEFAULT_MIXER_STORE.remoteAccomp),
      },
    };
    try {
      var parsed = null;
      if (root && root.localStorage) {
        var raw = root.localStorage.getItem(STORAGE_KEY);
        if (!raw) return fallback;
        parsed = JSON.parse(raw);
      } else if (memoryFallbackStore) {
        parsed = memoryFallbackStore;
      }
      if (parsed && typeof parsed === 'object') {
        var m = parsed.mixer && typeof parsed.mixer === 'object' ? parsed.mixer : {};
        return {
          rangeId: typeof parsed.rangeId === 'string' ? parsed.rangeId : 'default',
          users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {},
          mixer: {
            enterLeave: normalizeMixerChannel(m.enterLeave, DEFAULT_MIXER_STORE.enterLeave),
            remoteAccomp: normalizeMixerChannel(m.remoteAccomp, DEFAULT_MIXER_STORE.remoteAccomp),
          },
        };
      }
    } catch (_) {}
    return fallback;
  }

  function saveStore(store) {
    memoryFallbackStore = store;
    try {
      if (root && root.localStorage) {
        root.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
      }
    } catch (_) {}
  }

  function normalizeStoredRecord(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var muted = Boolean(raw.muted) || raw.db === null || !Number.isFinite(Number(raw.db));
    var db = muted ? -Infinity : MathCore.roundDb(Number(raw.db));
    var prevDb = Number.isFinite(Number(raw.prevDb)) ? MathCore.roundDb(Number(raw.prevDb)) : 0;
    return { db: db, muted: muted, prevDb: prevDb };
  }

  function getStoredUserRaw(uid) {
    if (!uid) return null;
    var store = loadStore();
    return normalizeStoredRecord(store.users[String(uid)]);
  }

  function getUserRecord(uid, fallbackKookPct) {
    var key = String(uid || '');
    var existing = getStoredUserRaw(key);
    if (existing) return existing;

    var initialPct = Number.isFinite(Number(fallbackKookPct)) ? Number(fallbackKookPct) : 100;
    var initialDb = MathCore.kookPercentToInitialDb(initialPct);
    var muted = !Number.isFinite(initialDb);
    return {
      db: muted ? -Infinity : initialDb,
      muted: muted,
      prevDb: muted ? 0 : initialDb,
    };
  }

  function setUserRecord(uid, next) {
    var key = String(uid || '');
    if (!key) return;
    var store = loadStore();
    var existing = normalizeStoredRecord(store.users[key]);
    var isMuted = Boolean(next.muted) || !Number.isFinite(next.db);
    var dbVal = isMuted ? -Infinity : MathCore.roundDb(next.db);
    var prevDb = Number.isFinite(next.prevDb)
      ? MathCore.roundDb(next.prevDb)
      : !isMuted
        ? dbVal
        : existing && Number.isFinite(existing.prevDb)
          ? existing.prevDb
          : 0;

    store.users[key] = {
      db: isMuted ? null : dbVal,
      muted: isMuted,
      prevDb: prevDb,
    };
    saveStore(store);
  }

  function getActiveRange() {
    var store = loadStore();
    return MathCore.getRangeById(store.rangeId);
  }

  function setActiveRangeId(rangeId) {
    var range = MathCore.getRangeById(rangeId);
    var store = loadStore();
    store.rangeId = range.id;
    saveStore(store);
    return range;
  }

  function resetAllStoredUsers() {
    var store = loadStore();
    store.users = {};
    saveStore(store);
  }

  function getHostAudioLocalConfig() {
    try {
      var store = getHostReduxStore();
      var state = store && typeof store.getState === 'function' ? store.getState() : null;
      if (state && state.audio && state.audio.localConfig) {
        return state.audio.localConfig;
      }
      var ctx = getAppHostContextSafe();
      var ctxAlc = ctx && ctx.services && ctx.services.audioLocalConfig ? ctx.services.audioLocalConfig : null;
      if (ctxAlc && typeof ctxAlc.getAudioState === 'function') {
        var ctxAudioState = ctxAlc.getAudioState();
        if (ctxAudioState && ctxAudioState.localConfig) return ctxAudioState.localConfig;
      }
      var vs = getVoiceServiceSafe();
      var alc = vs && vs.deps && vs.deps.hostContext && vs.deps.hostContext.services
        ? vs.deps.hostContext.services.audioLocalConfig
        : null;
      if (alc && typeof alc.getAudioState === 'function') {
        var audioState = alc.getAudioState();
        if (audioState && audioState.localConfig) return audioState.localConfig;
      }
    } catch (_) {}
    return null;
  }

  function getHostBeepVolumePct() {
    var cfg = getHostAudioLocalConfig();
    if (cfg && typeof cfg.beepVolume === 'number' && Number.isFinite(cfg.beepVolume)) {
      return cfg.beepVolume;
    }
    return 5;
  }

  function getHostAccompVolumePct() {
    if (typeof lastHostAccompPct === 'number' && Number.isFinite(lastHostAccompPct)) {
      return lastHostAccompPct;
    }
    var cfg = getHostAudioLocalConfig();
    if (cfg && typeof cfg.accompanimentVolume === 'number' && Number.isFinite(cfg.accompanimentVolume)) {
      return cfg.accompanimentVolume;
    }
    return 100;
  }

  function getSelfUserId() {
    try {
      var store = getHostReduxStore();
      var state = store && typeof store.getState === 'function' ? store.getState() : null;
      if (state && state.global && state.global.userInfo && state.global.userInfo.id != null) {
        return String(state.global.userInfo.id);
      }
      var ctx = getAppHostContextSafe();
      var ctxUserSvc = ctx && ctx.services && ctx.services.user ? ctx.services.user : null;
      if (ctxUserSvc && typeof ctxUserSvc.getCurrentUser === 'function') {
        var cu = ctxUserSvc.getCurrentUser();
        if (cu && cu.id != null) return String(cu.id);
      }
      var vs = getVoiceServiceSafe();
      var userSvc = vs && vs.deps && vs.deps.hostContext && vs.deps.hostContext.services
        ? vs.deps.hostContext.services.user
        : null;
      if (userSvc && typeof userSvc.getCurrentUser === 'function') {
        var u = userSvc.getCurrentUser();
        if (u && u.id != null) return String(u.id);
      }
    } catch (_) {}
    return null;
  }

  function pctToUnitDbState(pct) {
    var num = Number(pct);
    if (!Number.isFinite(num) || num <= 0) {
      return { db: -Infinity, muted: true };
    }
    var rawDb = MathCore.gainToDb(MathCore.clamp(num / 100, 0, 1));
    if (!Number.isFinite(rawDb)) return { db: -Infinity, muted: true };
    return {
      db: MathCore.roundDb(MathCore.clamp(rawDb, UNIT_GAIN_RANGE.minDb, UNIT_GAIN_RANGE.maxDb)),
      muted: false,
    };
  }

  function getMixerChannel(key) {
    var store = loadStore();
    var def = DEFAULT_MIXER_STORE[key] || DEFAULT_MIXER_STORE.remoteAccomp;
    var rec = store.mixer && store.mixer[key]
      ? store.mixer[key]
      : normalizeMixerChannel(null, def);
    if (rec.enabled || key !== 'enterLeave') {
      return rec;
    }
    var pct = getHostBeepVolumePct();
    var mapped = pctToUnitDbState(pct);
    return {
      enabled: false,
      db: mapped.db,
      muted: mapped.muted,
      prevDb: Number.isFinite(mapped.db) ? mapped.db : rec.prevDb,
    };
  }

  function setMixerChannel(key, next) {
    if (!DEFAULT_MIXER_STORE[key]) return;
    var store = loadStore();
    var existing = store.mixer[key] || normalizeMixerChannel(null, DEFAULT_MIXER_STORE[key]);
    var enabled = typeof next.enabled === 'boolean' ? next.enabled : existing.enabled;
    var isMuted = Boolean(next.muted) || !Number.isFinite(next.db);
    var dbVal = isMuted ? -Infinity : MathCore.roundDb(next.db);
    if (key === 'enterLeave' && !isMuted) {
      dbVal = MathCore.roundDb(MathCore.clamp(dbVal, UNIT_GAIN_RANGE.minDb, UNIT_GAIN_RANGE.maxDb));
    }
    var prevDb = Number.isFinite(next.prevDb)
      ? MathCore.roundDb(next.prevDb)
      : !isMuted
        ? dbVal
        : Number.isFinite(existing.prevDb)
          ? existing.prevDb
          : DEFAULT_MIXER_STORE[key].prevDb;

    store.mixer[key] = serializeMixerChannel({
      enabled: enabled,
      db: dbVal,
      muted: isMuted,
      prevDb: prevDb,
    });
    saveStore(store);
  }

  function resetAllMixerChannels() {
    var store = loadStore();
    store.mixer = {
      enterLeave: serializeMixerChannel(DEFAULT_MIXER_STORE.enterLeave),
      remoteAccomp: serializeMixerChannel(DEFAULT_MIXER_STORE.remoteAccomp),
    };
    saveStore(store);
  }

  // =========================================================================
  // 3. 双层音频引擎桥接（底层 createMedia + 上层 voiceService）
  // =========================================================================
  var consumerToUid = new Map();
  var uidToConsumers = new Map();
  var activeMediaClients = new Set();
  var accompanimentPeers = new Set();
  var hookedVoiceOutputs = typeof WeakSet === 'function' ? new WeakSet() : null;
  var hookedKaiheilaRefs = typeof WeakSet === 'function' ? new WeakSet() : null;
  var hookedGlobalEmitters = typeof WeakSet === 'function' ? new WeakSet() : null;
  var hookedEventBuses = typeof WeakSet === 'function' ? new WeakSet() : null;
  var hookedEnterLeaveRefs = typeof WeakSet === 'function' ? new WeakSet() : null;
  var hookedAudioCaptureRefs = typeof WeakSet === 'function' ? new WeakSet() : null;
  var hookedDocWaitRefs = typeof WeakSet === 'function' ? new WeakSet() : null;
  var activePanelControllers = new Set();
  var mixerUiListeners = new Set();
  var nativeAccompListeners = new Set();
  var activeNativeAccompControllers = new Set();
  var enterLeaveDecorationUrls = new Set();
  var activeEnterLeaveAudios = new Set();
  var cachedAppHostContext = null;
  var observedDocument = null;
  var activeDomObserver = null;
  var lastRuntimeError = null;

  var activeSettingUid = null;
  var internalCallDepth = 0;
  var internalEnterLeaveVolDepth = 0;
  var mediaPlayHooked = false;
  var lastHostAccompPct = null;

  function findFiberOnElement(el) {
    if (!el || typeof el !== 'object') return null;
    var keys = Object.keys(el);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0) {
        return el[k];
      }
      if (k.indexOf('__reactContainer$') === 0) {
        var c = el[k];
        if (c && typeof c === 'object') {
          if (c.current) return c.current;
          if (c.stateNode && c.stateNode.current) return c.stateNode.current;
          return c;
        }
      }
    }
    return null;
  }

  function isValidAppHostContext(obj) {
    return Boolean(
      obj &&
        typeof obj === 'object' &&
        obj.remoteAccess &&
        typeof obj.remoteAccess.getService === 'function'
    );
  }

  function extractHostContextFromFiberProps(fiber) {
    if (!fiber || typeof fiber !== 'object') return null;
    var props = fiber.memoizedProps || fiber.pendingProps;
    if (props && typeof props === 'object' && isValidAppHostContext(props.value)) {
      return props.value;
    }
    if (fiber.pendingProps && typeof fiber.pendingProps === 'object' && isValidAppHostContext(fiber.pendingProps.value)) {
      return fiber.pendingProps.value;
    }
    return null;
  }

  function searchHostContextInFiberSubtree(startFiber, maxNodes) {
    if (!startFiber) return null;
    var queue = [startFiber];
    var visited = 0;
    while (queue.length > 0 && visited < maxNodes) {
      var node = queue.shift();
      visited++;
      var found = extractHostContextFromFiberProps(node);
      if (found) return found;
      if (node.child) {
        var childCursor = node.child;
        while (childCursor && queue.length + visited < maxNodes * 2) {
          queue.push(childCursor);
          childCursor = childCursor.sibling;
        }
      }
    }
    return null;
  }

  function getAppHostContextSafe() {
    try {
      if (isValidAppHostContext(cachedAppHostContext)) {
        return cachedAppHostContext;
      }
      if (isValidAppHostContext(root.__hostStub)) {
        cachedAppHostContext = root.__hostStub;
        return cachedAppHostContext;
      }
      var doc = root.document;
      var docRoot = doc && (doc.body || doc.documentElement);
      if (!doc) return null;

      // 1) 从已知挂载点沿 React Fiber .return 向上查找 AppHostContextProvider.value
      var probeEls = [];
      if (docRoot && typeof docRoot.querySelector === 'function') {
        var selectors = ['.audio-box-bottom', '.audio-controller-icos', '.app-main-wrapper'];
        for (var i = 0; i < selectors.length; i++) {
          var matched = docRoot.querySelector(selectors[i]);
          if (matched) probeEls.push(matched);
        }
      }
      for (var p = 0; p < probeEls.length; p++) {
        var fiber = findFiberOnElement(probeEls[p]);
        var hop = 0;
        while (fiber && hop < 120) {
          var ctxUp = extractHostContextFromFiberProps(fiber);
          if (ctxUp) {
            cachedAppHostContext = ctxUp;
            return ctxUp;
          }
          fiber = fiber.return;
          hop++;
        }
      }

      // 2) 从 #root 或 body 首子节点沿 React Fiber 树 BFS 向下探测（上限 ~180 个 Fiber 节点）
      var containerCandidates = [];
      if (typeof doc.getElementById === 'function') {
        var rootEl = doc.getElementById('root');
        if (rootEl) containerCandidates.push(rootEl);
      }
      if (doc.body) {
        containerCandidates.push(doc.body);
        if (doc.body.firstElementChild) {
          containerCandidates.push(doc.body.firstElementChild);
        }
      }
      for (var c = 0; c < containerCandidates.length; c++) {
        var startFiber = findFiberOnElement(containerCandidates[c]);
        if (startFiber) {
          var ctxDown = searchHostContextInFiberSubtree(startFiber, 180);
          if (ctxDown) {
            cachedAppHostContext = ctxDown;
            return ctxDown;
          }
        }
      }
    } catch (_) {}
    return null;
  }

  function getHostReduxStore() {
    try {
      if (root.reduxStore && typeof root.reduxStore.getState === 'function') {
        return root.reduxStore;
      }
      var ctx = getAppHostContextSafe();
      if (ctx && ctx.store && typeof ctx.store.getState === 'function') {
        return ctx.store;
      }
      if (root.__hostStub && root.__hostStub.store && typeof root.__hostStub.store.getState === 'function') {
        return root.__hostStub.store;
      }
    } catch (_) {}
    return null;
  }

  function notifyNativeAccompSliders() {
    nativeAccompListeners.forEach(function (fn) {
      try {
        fn();
      } catch (_) {}
    });
  }

  function recordError(tag, err) {
    var msg = err && err.message ? err.message : String(err);
    lastRuntimeError = tag + ': ' + msg;
    try {
      if (typeof console !== 'undefined' && typeof console.error === 'function') {
        console.error('[kook-db-volume]', tag, err);
      }
    } catch (_) {}
  }

  function bindConsumer(uid, consumerId) {
    var u = uid != null ? String(uid) : '';
    var c = consumerId != null ? String(consumerId) : '';
    if (!u || !c) return;
    consumerToUid.set(c, u);
    var set = uidToConsumers.get(u);
    if (!set) {
      set = new Set();
      uidToConsumers.set(u, set);
    }
    set.add(c);
  }

  function unbindUidConsumers(uid) {
    var u = uid != null ? String(uid) : '';
    if (!u) return;
    var set = uidToConsumers.get(u);
    if (!set) return;
    set.forEach(function (c) {
      if (consumerToUid.get(c) === u) {
        consumerToUid.delete(c);
      }
    });
    uidToConsumers.delete(u);
  }

  function getVoiceServiceSafe() {
    try {
      var ctx = getAppHostContextSafe();
      if (ctx && ctx.remoteAccess && typeof ctx.remoteAccess.getService === 'function') {
        return ctx.remoteAccess.getService('voice_runtime', 'voiceService') || null;
      }
    } catch (_) {}
    return null;
  }

  function getHostVoicePeerVolume(uid) {
    var u = String(uid || '');
    if (!u) return null;
    try {
      var store = getHostReduxStore();
      var state = store && typeof store.getState === 'function' ? store.getState() : null;
      if (state && state.voice && state.voice.output && state.voice.output.peerVolumes) {
        var pv = state.voice.output.peerVolumes[u];
        if (pv !== undefined && pv !== null) return Number(pv);
      }
      if (state && state.audio && state.audio.localConfig && state.audio.localConfig.usersVolume) {
        var uv = state.audio.localConfig.usersVolume[u];
        if (uv !== undefined && uv !== null) return Number(uv);
      }
    } catch (_) {}
    return null;
  }

  function isPeerSafetyMuted(uid) {
    try {
      var vs = getVoiceServiceSafe();
      if (!vs || !vs.safety) return false;
      var antispam =
        typeof vs.safety.getPeerAntispamLimited === 'function'
          ? Boolean(vs.safety.getPeerAntispamLimited(uid))
          : false;
      var safeMode =
        typeof vs.safety.getPeerUseSafeMode === 'function'
          ? Boolean(vs.safety.getPeerUseSafeMode(uid))
          : false;
      return antispam || safeMode;
    } catch (_) {
      return false;
    }
  }

  function notifyMixerUi() {
    mixerUiListeners.forEach(function (fn) {
      try {
        fn();
      } catch (_) {}
    });
  }

  function computeEffectivePeerGain(uid, rawGainFromUpstream) {
    if (rawGainFromUpstream === 0) {
      return 0;
    }
    var u = String(uid || '');
    var rec = getStoredUserRaw(u);
    var baseDb;
    var baseMuted;

    if (rec) {
      baseDb = rec.db;
      baseMuted = rec.muted;
    } else if (typeof rawGainFromUpstream === 'number' && Number.isFinite(rawGainFromUpstream)) {
      baseMuted = rawGainFromUpstream <= 0;
      baseDb = baseMuted ? -Infinity : MathCore.gainToDb(rawGainFromUpstream);
    } else {
      var hostPct = getHostVoicePeerVolume(u);
      var effectivePct = hostPct !== null ? hostPct : 100;
      baseMuted = effectivePct <= 0;
      baseDb = baseMuted ? -Infinity : MathCore.kookPercentToInitialDb(effectivePct);
    }

    if (baseMuted || !Number.isFinite(baseDb)) {
      return 0;
    }

    var isRemoteAccomp = Boolean(u && accompanimentPeers.has(u));
    var ra = isRemoteAccomp ? getMixerChannel('remoteAccomp') : null;
    if (isRemoteAccomp && ra && ra.enabled) {
      if (ra.muted || !Number.isFinite(ra.db)) {
        return 0;
      }
      return MathCore.dbToGain(baseDb + ra.db, false);
    }

    if (rec) {
      return MathCore.dbToGain(baseDb, false);
    }
    if (typeof rawGainFromUpstream === 'number' && Number.isFinite(rawGainFromUpstream)) {
      return rawGainFromUpstream;
    }
    return MathCore.dbToGain(baseDb, false);
  }

  function applyDirectEngineGain(uid, exactGain) {
    var u = String(uid || '');
    if (!u) return false;
    var cids = uidToConsumers.get(u);
    if (!cids || cids.size === 0) return false;
    var applied = false;
    activeMediaClients.forEach(function (client) {
      if (!client || typeof client.__kookOrigSetAudioVolume !== 'function') return;
      cids.forEach(function (cid) {
        try {
          client.__kookOrigSetAudioVolume(cid, exactGain);
          applied = true;
        } catch (_) {}
      });
    });
    return applied;
  }

  function reapplyEffectiveGainForUser(uid) {
    var u = String(uid || '');
    if (!u || isPeerSafetyMuted(u)) return false;
    var effectiveGain = computeEffectivePeerGain(u, null);
    return applyDirectEngineGain(u, effectiveGain);
  }

  function setPeerAccompanimentState(uid, active) {
    var u = String(uid || '');
    if (!u) return;
    var selfUid = getSelfUserId();
    var nextActive = Boolean(active) && (!selfUid || u !== selfUid);
    var had = accompanimentPeers.has(u);
    if (had === nextActive) return;
    if (nextActive) {
      accompanimentPeers.add(u);
    } else {
      accompanimentPeers.delete(u);
    }
    reapplyEffectiveGainForUser(u);
    notifyMixerUi();
  }

  function clearAllAccompanimentPeers() {
    if (accompanimentPeers.size === 0) return;
    var prev = Array.from(accompanimentPeers);
    accompanimentPeers.clear();
    for (var i = 0; i < prev.length; i++) {
      reapplyEffectiveGainForUser(prev[i]);
    }
    notifyMixerUi();
  }

  function syncAccompanimentPeersFromState() {
    try {
      var nextSet = new Set();
      var selfUid = getSelfUserId();
      var vs = getVoiceServiceSafe();
      var voiceState = vs && typeof vs.getVoiceState === 'function' ? vs.getVoiceState() : null;
      if (voiceState && voiceState.room && Array.isArray(voiceState.room.peers)) {
        for (var i = 0; i < voiceState.room.peers.length; i++) {
          var rp = voiceState.room.peers[i];
          if (!rp) continue;
          var rUid = rp.uid != null ? String(rp.uid) : (rp.id != null ? String(rp.id) : '');
          if (rUid && rUid !== selfUid && rp.accompaniment) {
            nextSet.add(rUid);
          }
        }
      }
      var store = getHostReduxStore();
      var state = store && typeof store.getState === 'function' ? store.getState() : null;
      if (state && state.audio && Array.isArray(state.audio.currentAudioChannelUserList)) {
        var list = state.audio.currentAudioChannelUserList;
        for (var j = 0; j < list.length; j++) {
          var up = list[j];
          if (!up) continue;
          var uId = up.id != null ? String(up.id) : (up.uid != null ? String(up.uid) : '');
          if (uId && uId !== selfUid && up.accompaniment) {
            nextSet.add(uId);
          }
        }
      }

      var changed = [];
      nextSet.forEach(function (u) {
        if (!accompanimentPeers.has(u)) {
          accompanimentPeers.add(u);
          changed.push(u);
        }
      });
      accompanimentPeers.forEach(function (u) {
        if (!nextSet.has(u)) {
          accompanimentPeers.delete(u);
          changed.push(u);
        }
      });

      if (changed.length > 0) {
        for (var k = 0; k < changed.length; k++) {
          reapplyEffectiveGainForUser(changed[k]);
        }
        notifyMixerUi();
      }
    } catch (_) {}
  }

  function applyRemoteAccompGainToAll() {
    accompanimentPeers.forEach(function (u) {
      reapplyEffectiveGainForUser(u);
    });
  }

  function wrapMediaEmitter(emitter) {
    if (!emitter || typeof emitter !== 'object' || emitter.__kookDbWrapped) {
      return emitter;
    }
    try {
      emitter.__kookDbWrapped = true;
    } catch (_) {
      return emitter;
    }

    function replayStoredGainForPair(uid, cid) {
      if (!uid || !cid) return;
      bindConsumer(uid, cid);
      var rec = getStoredUserRaw(uid);
      var ra = getMixerChannel('remoteAccomp');
      var hasAccompOffset = accompanimentPeers.has(uid) && ra && ra.enabled;
      if (!rec && !hasAccompOffset) return;
      if (isPeerSafetyMuted(uid)) return;
      var gain = computeEffectivePeerGain(uid, null);
      try {
        if (typeof Promise === 'function') {
          Promise.resolve().then(function () {
            applyDirectEngineGain(uid, gain);
          });
        }
      } catch (_) {}
    }

    if (typeof emitter.onPullStreamEvent === 'function') {
      var origOnPull = emitter.onPullStreamEvent;
      emitter.onPullStreamEvent = function (ret) {
        try {
          if (ret && typeof ret === 'object') {
            var cid = ret.id !== undefined ? ret.id : ret.consumer_id;
            var uid =
              ret.peer_id !== undefined
                ? ret.peer_id
                : ret.uid !== undefined
                  ? ret.uid
                  : ret.peer && ret.peer.peer_id !== undefined
                    ? ret.peer.peer_id
                    : null;
            if (uid != null && cid != null) {
              replayStoredGainForPair(String(uid), String(cid));
            }
          }
        } catch (_) {}
        return origOnPull.apply(this, arguments);
      };
    }

    if (typeof emitter.onJoinSucceed === 'function') {
      var origOnJoin = emitter.onJoinSucceed;
      emitter.onJoinSucceed = function (ret) {
        try {
          if (ret && Array.isArray(ret.peers)) {
            for (var i = 0; i < ret.peers.length; i++) {
              var p = ret.peers[i];
              if (!p) continue;
              var uid = p.peer_id !== undefined ? p.peer_id : p.uid;
              var cid =
                p.consumer_id !== undefined
                  ? p.consumer_id
                  : p.audio_consumer_id !== undefined
                    ? p.audio_consumer_id
                    : null;
              if (uid != null && p.accompaniment) {
                setPeerAccompanimentState(String(uid), true);
              }
              if (uid != null && cid != null) {
                replayStoredGainForPair(String(uid), String(cid));
              }
            }
          }
          syncAccompanimentPeersFromState();
        } catch (_) {}
        return origOnJoin.apply(this, arguments);
      };
    }

    if (typeof emitter.onPeerEvent === 'function') {
      var origOnPeerEvent = emitter.onPeerEvent;
      emitter.onPeerEvent = function (ret) {
        try {
          if (ret && typeof ret === 'object') {
            var uid = ret.peer_id !== undefined ? ret.peer_id : ret.uid;
            if (uid != null) {
              if (ret.event === 2) {
                setPeerAccompanimentState(String(uid), true);
              } else if (ret.event === 3) {
                setPeerAccompanimentState(String(uid), false);
              }
            }
          }
        } catch (_) {}
        return origOnPeerEvent.apply(this, arguments);
      };
    }

    if (typeof emitter.onPeerClosed === 'function') {
      var origOnPeerClosed = emitter.onPeerClosed;
      emitter.onPeerClosed = function (peer) {
        try {
          var uid = peer && (peer.peer_id !== undefined ? peer.peer_id : peer.id);
          if (uid != null) {
            var uidStr = String(uid);
            unbindUidConsumers(uidStr);
            if (accompanimentPeers.has(uidStr)) {
              accompanimentPeers.delete(uidStr);
              notifyMixerUi();
            }
          }
        } catch (_) {}
        return origOnPeerClosed.apply(this, arguments);
      };
    }

    return emitter;
  }

  function hookMediaClient(client) {
    if (!client || typeof client !== 'object' || client.__kookDbMediaHooked) {
      return client;
    }

    var hasAudioVol = typeof client.setAudioVolume === 'function';
    var hasMusicVol = typeof client.setMusicCaptureVolume === 'function';
    if (!hasAudioVol && !hasMusicVol) {
      return client;
    }

    client.__kookDbMediaHooked = true;
    activeMediaClients.add(client);

    if (hasAudioVol) {
      var origSetAudioVolume = client.setAudioVolume.bind(client);
      client.__kookOrigSetAudioVolume = origSetAudioVolume;

      client.setAudioVolume = function (consumerId, rawGain) {
        var cid = consumerId != null ? String(consumerId) : '';
        var uid = activeSettingUid || (cid ? consumerToUid.get(cid) : null);

        if (activeSettingUid && cid) {
          bindConsumer(activeSettingUid, cid);
        }

        var finalGain = rawGain;
        if (uid) {
          finalGain = computeEffectivePeerGain(uid, rawGain);
        }
        return origSetAudioVolume(consumerId, finalGain);
      };
    }

    if (hasMusicVol) {
      var origSetMusicCaptureVolume = client.setMusicCaptureVolume.bind(client);
      client.__kookOrigSetMusicCaptureVolume = origSetMusicCaptureVolume;

      client.setMusicCaptureVolume = function (rawVol) {
        var num = Number(rawVol);
        if (Number.isFinite(num)) {
          lastHostAccompPct = MathCore.clamp(num * 100, 0, 100);
          notifyNativeAccompSliders();
        }
        return origSetMusicCaptureVolume(rawVol);
      };
    }

    if (typeof client.uninitialize === 'function') {
      var origUninit = client.uninitialize.bind(client);
      client.uninitialize = function () {
        activeMediaClients.delete(client);
        return origUninit.apply(this, arguments);
      };
    }

    return client;
  }

  function hookKaiheilaObject(kh) {
    if (!kh || typeof kh !== 'object') return false;

    if (kh.media && typeof kh.media === 'object') {
      hookMediaClient(kh.media);
    }

    if (kh.emitter && typeof kh.emitter.on === 'function') {
      if (!hookedGlobalEmitters || !hookedGlobalEmitters.has(kh.emitter)) {
        if (!kh.emitter.__kookDbAccompEmitterHooked) {
          kh.emitter.on('start-accompaniment', function (payload) {
            var pid = payload && typeof payload === 'object'
              ? (payload.peer_id !== undefined ? payload.peer_id : payload.peerId)
              : payload;
            if (pid != null && pid !== '') {
              setPeerAccompanimentState(String(pid), true);
            }
          });
          kh.emitter.on('stop-accompaniment', function (payload) {
            var pid = payload && typeof payload === 'object'
              ? (payload.peer_id !== undefined ? payload.peer_id : payload.peerId)
              : payload;
            if (pid != null && pid !== '') {
              setPeerAccompanimentState(String(pid), false);
            }
          });
          kh.emitter.__kookDbAccompEmitterHooked = true;
        }
        if (hookedGlobalEmitters) hookedGlobalEmitters.add(kh.emitter);
      }
    }

    if (hookedKaiheilaRefs && hookedKaiheilaRefs.has(kh)) return true;
    if (typeof kh.createMedia !== 'function') return false;

    if (!kh.__kookDbCreateMediaHooked) {
      var origCreateMedia = kh.createMedia;
      kh.createMedia = function (emitter) {
        var wrappedEmitter = wrapMediaEmitter(emitter);
        var client = origCreateMedia.call(this, wrappedEmitter);
        return hookMediaClient(client);
      };
      kh.__kookDbCreateMediaHooked = true;
    }

    if (hookedKaiheilaRefs) {
      hookedKaiheilaRefs.add(kh);
    }
    return true;
  }

  function notifyPanelsForUser(uid) {
    var target = uid != null ? String(uid) : null;
    activePanelControllers.forEach(function (ctrl) {
      if (!ctrl || !ctrl.isConnected()) {
        activePanelControllers.delete(ctrl);
        return;
      }
      if (target === null || ctrl.uid === target) {
        ctrl.syncFromStore();
      }
    });
  }

  function hookVoiceServiceOutput() {
    var vs = getVoiceServiceSafe();
    if (!vs || !vs.output || typeof vs.output.setPeerVolume !== 'function') {
      return false;
    }
    var output = vs.output;
    if (hookedVoiceOutputs && hookedVoiceOutputs.has(output)) return true;
    if (output.__kookDbOutputHooked) return true;

    var origSetPeerVolume = output.setPeerVolume;
    output.setPeerVolume = function (uid, val, silent) {
      var args = Array.prototype.slice.call(arguments);
      var uidStr = uid != null ? String(uid) : '';
      var isInternal = internalCallDepth > 0;
      var prevUid = activeSettingUid;
      activeSettingUid = uidStr || prevUid;

      if (!isInternal && !silent && uidStr) {
        var existing = getStoredUserRaw(uidStr);
        var numericVal = Number(val);
        if (numericVal === 0) {
          var prevDbVal = existing
            ? Number.isFinite(existing.db)
              ? existing.db
              : existing.prevDb
            : 0;
          setUserRecord(uidStr, { db: -Infinity, muted: true, prevDb: prevDbVal });
          notifyPanelsForUser(uidStr);
        } else if (existing && existing.muted) {
          var restoredDb = Number.isFinite(existing.prevDb) ? existing.prevDb : 0;
          setUserRecord(uidStr, { db: restoredDb, muted: false, prevDb: restoredDb });
          var restoredGain = MathCore.dbToGain(restoredDb, false);
          var syncedPct = MathCore.gainToKookPercent(restoredGain, false);
          args[1] = syncedPct;
          notifyPanelsForUser(uidStr);
        }
      }

      try {
        return origSetPeerVolume.apply(this, args);
      } finally {
        activeSettingUid = prevUid;
      }
    };

    if (typeof output.resetAllPeerVolumes === 'function') {
      var origResetAll = output.resetAllPeerVolumes;
      output.resetAllPeerVolumes = function () {
        resetAllStoredUsers();
        notifyPanelsForUser(null);
        return origResetAll.apply(this, arguments);
      };
    }

    output.__kookDbOutputHooked = true;
    if (hookedVoiceOutputs) {
      hookedVoiceOutputs.add(output);
    }
    return true;
  }

  function applyUserDbVolume(uid, db, muted) {
    var uidStr = String(uid || '');
    if (!uidStr) return;

    hookVoiceServiceOutput();
    setUserRecord(uidStr, { db: db, muted: muted });

    var exactGain = MathCore.dbToGain(db, muted);
    var effectiveGain = computeEffectivePeerGain(uidStr, exactGain);
    var kookPct = MathCore.gainToKookPercent(exactGain, muted);

    var vs = getVoiceServiceSafe();
    if (vs && vs.output && typeof vs.output.setPeerVolume === 'function') {
      var prevUid = activeSettingUid;
      activeSettingUid = uidStr;
      internalCallDepth += 1;
      try {
        var res = vs.output.setPeerVolume(uidStr, kookPct);
        if (res && typeof res.catch === 'function') {
          res.catch(function () {});
        }
      } catch (_) {
      } finally {
        internalCallDepth -= 1;
        activeSettingUid = prevUid;
      }
    }

    // 直接再向下层媒体引擎精准刷一次无压缩浮点增益（含他人伴奏叠加）
    applyDirectEngineGain(uidStr, effectiveGain);
  }

  function recordEnterLeaveUrl(url) {
    if (typeof url !== 'string') return;
    var trimmed = url.trim();
    if (!trimmed) return;
    if (enterLeaveDecorationUrls.size >= 200 && !enterLeaveDecorationUrls.has(trimmed)) {
      var firstIt = enterLeaveDecorationUrls.values().next();
      if (firstIt && !firstIt.done) {
        enterLeaveDecorationUrls.delete(firstIt.value);
      }
    }
    enterLeaveDecorationUrls.add(trimmed);
  }

  function extractDecorationUrl(val) {
    if (!val) return '';
    if (typeof val === 'string') return val;
    if (typeof val === 'object') {
      if (typeof val.url === 'string') return val.url;
      if (typeof val.src === 'string') return val.src;
    }
    return '';
  }

  function collectKnownDecorationUrlsFromUser(u) {
    if (!u || typeof u !== 'object') return;
    var deco = u.extra && u.extra.decorations ? u.extra.decorations : u.decorations;
    if (!deco || typeof deco !== 'object') return;
    var joinUrl = extractDecorationUrl(deco.join_voice);
    var leaveUrl = extractDecorationUrl(deco.leave_voice);
    if (joinUrl) recordEnterLeaveUrl(joinUrl);
    if (leaveUrl) recordEnterLeaveUrl(leaveUrl);
  }

  function collectKnownDecorationUrlsFromState() {
    try {
      var vs = getVoiceServiceSafe();
      var voiceState = vs && typeof vs.getVoiceState === 'function' ? vs.getVoiceState() : null;
      if (voiceState && voiceState.room && Array.isArray(voiceState.room.peers)) {
        for (var i = 0; i < voiceState.room.peers.length; i++) {
          collectKnownDecorationUrlsFromUser(voiceState.room.peers[i]);
        }
      }
      var store = getHostReduxStore();
      var state = store && typeof store.getState === 'function' ? store.getState() : null;
      if (state && state.global && state.global.userInfo) {
        collectKnownDecorationUrlsFromUser(state.global.userInfo);
      }
      if (state && state.audio && Array.isArray(state.audio.currentAudioChannelUserList)) {
        for (var j = 0; j < state.audio.currentAudioChannelUserList.length; j++) {
          collectKnownDecorationUrlsFromUser(state.audio.currentAudioChannelUserList[j]);
        }
      }
    } catch (_) {}
  }

  function isEnterLeaveAudioElement(el) {
    if (!el || typeof el !== 'object') return false;
    try {
      var vs = getVoiceServiceSafe();
      var cache = vs && vs._enterLeaveSound && vs._enterLeaveSound._player && vs._enterLeaveSound._player._cache;
      if (cache && typeof cache.forEach === 'function') {
        var foundInCache = false;
        cache.forEach(function (cachedEl) {
          if (cachedEl === el) foundInCache = true;
        });
        if (foundInCache) return true;
      }
    } catch (_) {}

    var url = '';
    try {
      url = el.currentSrc || el.src || '';
      if (url) url = String(url);
    } catch (_) {
      url = '';
    }
    if (!url) return false;

    if (enterLeaveDecorationUrls.has(url)) return true;
    if (/\/(?:user-join|user-leave|exit-channel|join[_-]?voice|leave[_-]?voice)(?:\.[a-z0-9]+)?(?:\?|#|$)/i.test(url)) {
      return true;
    }

    collectKnownDecorationUrlsFromState();
    return enterLeaveDecorationUrls.has(url);
  }

  function applyGainToAudioEl(audioEl, gain, isOverride) {
    if (!audioEl || typeof audioEl !== 'object') return;
    try {
      if (isOverride) {
        audioEl.muted = gain <= 0;
        audioEl.__kookDbMutedByPlugin = gain <= 0;
      } else if (audioEl.__kookDbMutedByPlugin) {
        audioEl.muted = false;
        audioEl.__kookDbMutedByPlugin = false;
      }
      audioEl.volume = gain;
    } catch (_) {}
  }

  function getEnterLeaveLinearGain() {
    var el = getMixerChannel('enterLeave');
    if (!el || !el.enabled) return null;
    return MathCore.clamp(MathCore.dbToGain(el.db, el.muted), 0, 1);
  }

  function applyEnterLeavePlayerGain(player, gain, isOverride) {
    if (gain == null) return;
    var overrideFlag = Boolean(isOverride);
    if (player && typeof player === 'object') {
      internalEnterLeaveVolDepth += 1;
      try {
        if (typeof player.setVolume === 'function') {
          player.setVolume(gain);
        } else {
          player._volume = gain;
        }
      } catch (_) {
      } finally {
        internalEnterLeaveVolDepth -= 1;
      }
      try {
        if (player._cache && typeof player._cache.forEach === 'function') {
          player._cache.forEach(function (audioEl) {
            applyGainToAudioEl(audioEl, gain, overrideFlag);
          });
        }
      } catch (_) {}
    }
    activeEnterLeaveAudios.forEach(function (audioEl) {
      if (!audioEl || audioEl.ended) {
        activeEnterLeaveAudios.delete(audioEl);
        return;
      }
      applyGainToAudioEl(audioEl, gain, overrideFlag);
    });
  }

  function hookHtmlMediaElementPlay() {
    var proto = null;
    try {
      if (root.HTMLMediaElement && root.HTMLMediaElement.prototype) {
        proto = root.HTMLMediaElement.prototype;
      } else if (root.Audio && root.Audio.prototype) {
        proto = root.Audio.prototype;
      }
    } catch (_) {}
    if (!proto || typeof proto.play !== 'function') return false;
    if (proto.__kookDbMediaPlayHooked) {
      mediaPlayHooked = true;
      return true;
    }

    try {
      var origPlay = proto.play;
      proto.play = function () {
        try {
          if (isEnterLeaveAudioElement(this)) {
            var selfEl = this;
            activeEnterLeaveAudios.add(selfEl);
            if (!selfEl.__kookDbTrackListeners && typeof selfEl.addEventListener === 'function') {
              selfEl.__kookDbTrackListeners = true;
              var cleanupTracked = function () {
                activeEnterLeaveAudios.delete(selfEl);
              };
              selfEl.addEventListener('ended', cleanupTracked);
              selfEl.addEventListener('error', cleanupTracked);
            }
            var overrideGain = getEnterLeaveLinearGain();
            if (overrideGain !== null) {
              applyGainToAudioEl(selfEl, overrideGain, true);
            } else if (selfEl.__kookDbMutedByPlugin) {
              applyGainToAudioEl(selfEl, MathCore.clamp(getHostBeepVolumePct() / 100, 0, 1), false);
            }
          }
        } catch (_) {}
        return origPlay.apply(this, arguments);
      };
      proto.__kookDbMediaPlayHooked = true;
      mediaPlayHooked = true;
      return true;
    } catch (_) {
      return false;
    }
  }

  function hookEnterLeaveSound() {
    hookHtmlMediaElementPlay();
    collectKnownDecorationUrlsFromState();
    var vs = getVoiceServiceSafe();
    var els = vs && vs._enterLeaveSound;
    if (!els || typeof els !== 'object') return false;
    if (hookedEnterLeaveRefs && hookedEnterLeaveRefs.has(els)) return true;
    if (els.__kookDbEnterLeaveHooked) return true;

    if (typeof els._applyVolume === 'function') {
      var origApplyVol = els._applyVolume;
      els._applyVolume = function () {
        var res = origApplyVol.apply(this, arguments);
        var overrideGain = getEnterLeaveLinearGain();
        if (overrideGain !== null) {
          applyEnterLeavePlayerGain(this._player, overrideGain, true);
        }
        return res;
      };
    }

    if (typeof els._playDecoration === 'function') {
      var origPlayDeco = els._playDecoration;
      els._playDecoration = function (url) {
        recordEnterLeaveUrl(url);
        var overrideGain = getEnterLeaveLinearGain();
        if (overrideGain !== null) {
          applyEnterLeavePlayerGain(this._player, overrideGain, true);
        }
        return origPlayDeco.apply(this, arguments);
      };
    }

    if (typeof els._playFile === 'function') {
      var origPlayFile = els._playFile;
      els._playFile = function (file) {
        if (typeof file === 'string') recordEnterLeaveUrl(file);
        var overrideGain = getEnterLeaveLinearGain();
        if (overrideGain !== null) {
          applyEnterLeavePlayerGain(this._player, overrideGain, true);
        }
        return origPlayFile.apply(this, arguments);
      };
    }

    var player = els._player;
    if (player && typeof player === 'object' && !player.__kookDbPlayerHooked) {
      if (typeof player.setVolume === 'function') {
        var origSetVolume = player.setVolume;
        player.setVolume = function () {
          var args = Array.prototype.slice.call(arguments);
          if (internalEnterLeaveVolDepth === 0) {
            var overrideGain = getEnterLeaveLinearGain();
            if (overrideGain !== null) {
              args[0] = overrideGain;
            }
          }
          return origSetVolume.apply(this, args);
        };
      }
      ['play', 'purePlay', '_doPlay'].forEach(function (methodName) {
        if (typeof player[methodName] === 'function') {
          var origMethod = player[methodName];
          player[methodName] = function () {
            if (typeof arguments[0] === 'string') {
              recordEnterLeaveUrl(arguments[0]);
            }
            var overrideGain = getEnterLeaveLinearGain();
            if (overrideGain !== null) {
              applyEnterLeavePlayerGain(this, overrideGain, true);
            }
            return origMethod.apply(this, arguments);
          };
        }
      });
      player.__kookDbPlayerHooked = true;
    }

    els.__kookDbEnterLeaveHooked = true;
    if (hookedEnterLeaveRefs) hookedEnterLeaveRefs.add(els);
    applyEnterLeaveVolumeNow();
    return true;
  }

  function applyEnterLeaveVolumeNow() {
    var el = getMixerChannel('enterLeave');
    var isOverride = Boolean(el.enabled);
    var gain = isOverride
      ? MathCore.clamp(MathCore.dbToGain(el.db, el.muted), 0, 1)
      : MathCore.clamp(getHostBeepVolumePct() / 100, 0, 1);
    var vs = getVoiceServiceSafe();
    var els = vs && vs._enterLeaveSound;
    applyEnterLeavePlayerGain(els ? els._player : null, gain, isOverride);
  }

  function previewEnterLeaveSound() {
    var el = getMixerChannel('enterLeave');
    var gain = MathCore.clamp(MathCore.dbToGain(el.db, el.muted), 0, 1);
    try {
      var AudioCtor = root.Audio || (typeof Audio === 'function' ? Audio : null);
      if (!AudioCtor) return false;
      var baseUrl = typeof root.PUBLIC_URL === 'string' ? root.PUBLIC_URL : '';
      var url = baseUrl + '/assets/audio/user-join.mp3';
      recordEnterLeaveUrl(url);
      var audio = new AudioCtor(url);
      applyGainToAudioEl(audio, gain, Boolean(el.enabled));
      activeEnterLeaveAudios.add(audio);
      if (!audio.__kookDbTrackListeners && typeof audio.addEventListener === 'function') {
        audio.__kookDbTrackListeners = true;
        var cleanPreview = function () {
          activeEnterLeaveAudios.delete(audio);
        };
        audio.addEventListener('ended', cleanPreview);
        audio.addEventListener('error', cleanPreview);
      }
      var cfg = getHostAudioLocalConfig();
      var sinkId = cfg && typeof cfg.selectedHeadphoneId === 'string' ? cfg.selectedHeadphoneId : '';
      if (sinkId && typeof audio.setSinkId === 'function' && audio.sinkId !== sinkId) {
        Promise.resolve(audio.setSinkId(sinkId))
          .catch(function () {})
          .then(function () {
            var p = audio.play && audio.play();
            if (p && typeof p.catch === 'function') p.catch(function () {});
          });
      } else {
        var p = audio.play && audio.play();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  function hookAudioCapture() {
    var vs = getVoiceServiceSafe();
    var ac = vs && vs.audioCapture;
    if (!ac || typeof ac !== 'object') return false;
    if (hookedAudioCaptureRefs && hookedAudioCaptureRefs.has(ac)) return true;
    if (ac.__kookDbAccompHooked) return true;

    if (typeof ac.setAccompanimentVolume === 'function') {
      var origSetAccompVol = ac.setAccompanimentVolume;
      ac.setAccompanimentVolume = function (pct) {
        var num = Number(pct);
        if (Number.isFinite(num)) {
          lastHostAccompPct = MathCore.clamp(num, 0, 100);
          notifyNativeAccompSliders();
        }
        return origSetAccompVol.apply(this, arguments);
      };
    }

    ac.__kookDbAccompHooked = true;
    if (hookedAudioCaptureRefs) hookedAudioCaptureRefs.add(ac);
    return true;
  }

  function hookHostEventBus() {
    var buses = [];
    try {
      var ctx = getAppHostContextSafe();
      if (ctx && ctx.eventBus) buses.push(ctx.eventBus);
      if (root.__hostStub && root.__hostStub.eventBus) buses.push(root.__hostStub.eventBus);
      var vs = getVoiceServiceSafe();
      if (vs && vs.deps && vs.deps.eventBus) buses.push(vs.deps.eventBus);
    } catch (_) {}

    var hookedAny = false;
    for (var i = 0; i < buses.length; i++) {
      var bus = buses[i];
      if (!bus || typeof bus.on !== 'function') continue;
      if (hookedEventBuses && hookedEventBuses.has(bus)) {
        hookedAny = true;
        continue;
      }
      if (!bus.__kookDbBusHooked) {
        bus.on('voice.peer.updated', function (ev) {
          if (ev && ev.uid != null && ev.accompaniment !== undefined) {
            setPeerAccompanimentState(String(ev.uid), Boolean(ev.accompaniment));
          }
        });
        bus.on('voice.room.left', clearAllAccompanimentPeers);
        bus.on('my-leave', clearAllAccompanimentPeers);
        bus.__kookDbBusHooked = true;
      }
      if (hookedEventBuses) hookedEventBuses.add(bus);
      hookedAny = true;
    }
    return hookedAny;
  }

  // 导出早期钩子给 preload-inject.js 调用
  root.__KOOK_DB_EARLY_HOOK__ = function (kh) {
    hookKaiheilaObject(kh);
  };

  if (root.Kaiheila) {
    hookKaiheilaObject(root.Kaiheila);
  }
  hookHtmlMediaElementPlay();

  // =========================================================================
  // 4. 精简模式原生样式滑块 UI 接管
  // =========================================================================
  var VOLUME_LABEL_TEXTS = {
    调整用户音量: true,
    用户音量: true,
    使用者音量: true,
    'User Volume': true,
    ユーザーの音量: true,
  };

  var STYLE_ID = 'kook-db-volume-style';

  function ensureStylesInjected(doc) {
    if (!doc || !doc.head || doc.getElementById(STYLE_ID)) return;
    var style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '.setting-label.kook-db-label-row {',
      '  display: flex !important;',
      '  align-items: center !important;',
      '  justify-content: space-between !important;',
      '  gap: 8px;',
      '  position: relative;',
      '}',
      '.kook-db-readout {',
      '  font-size: 12px;',
      '  line-height: 16px;',
      '  font-weight: 600;',
      '  font-variant-numeric: tabular-nums;',
      '  padding: 1px 6px;',
      '  border-radius: 4px;',
      '  cursor: pointer;',
      '  user-select: none;',
      '  transition: color 0.12s ease, background-color 0.12s ease;',
      '}',
      '.kook-db-readout:hover {',
      '  background: rgba(255, 255, 255, 0.08);',
      '}',
      '.kook-db-readout.is-zero { color: #67d42b; }',
      '.kook-db-readout.is-boost { color: #faad14; }',
      '.kook-db-readout.is-attenuated { color: rgba(235, 238, 245, 0.85); }',
      '.kook-db-readout.is-muted { color: rgba(235, 238, 245, 0.42); }',
      '.kook-db-rangeslider {',
      '  position: relative;',
      '  touch-action: none;',
      '}',
      '.kook-db-rangeslider.is-disabled {',
      '  opacity: 0.45;',
      '  pointer-events: none;',
      '}',
      '.kook-db-rangeslider .rangeslider__handle {',
      '  transition: none !important;',
      '}',
      '.kook-db-rangeslider .rangeslider__fill {',
      '  transition: none !important;',
      '}',
      '.kook-db-rangeslider .rangeslider__handle-tooltip {',
      '  display: none;',
      '  width: auto !important;',
      '  min-width: 52px !important;',
      '  padding: 0 7px !important;',
      '  white-space: nowrap !important;',
      '  font-variant-numeric: tabular-nums;',
      '  pointer-events: none;',
      '}',
      '.kook-db-rangeslider.is-tip-visible .rangeslider__handle-tooltip,',
      '.kook-db-rangeslider.is-dragging .rangeslider__handle-tooltip,',
      '.kook-db-rangeslider .rangeslider__handle:hover .rangeslider__handle-tooltip {',
      '  display: block;',
      '}',
      '.kook-db-zero-tick {',
      '  position: absolute;',
      '  top: 50%;',
      '  width: 2px;',
      '  height: 8px;',
      '  transform: translate(-1px, -50%);',
      '  background: rgba(255, 255, 255, 0.38);',
      '  border-radius: 1px;',
      '  pointer-events: none;',
      '  z-index: 1;',
      '}',
      '.kook-db-preset-menu {',
      '  position: absolute;',
      '  right: 0;',
      '  top: calc(100% + 4px);',
      '  min-width: 196px;',
      '  padding: 4px;',
      '  background: #23252a;',
      '  border: 1px solid rgba(255, 255, 255, 0.1);',
      '  border-radius: 6px;',
      '  box-shadow: 0 8px 20px rgba(0, 0, 0, 0.45);',
      '  z-index: 9999;',
      '}',
      '.kook-db-preset-title {',
      '  padding: 4px 8px;',
      '  font-size: 11px;',
      '  color: rgba(255, 255, 255, 0.48);',
      '}',
      '.kook-db-preset-item {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  padding: 5px 8px;',
      '  font-size: 12px;',
      '  line-height: 16px;',
      '  color: rgba(255, 255, 255, 0.88);',
      '  border-radius: 4px;',
      '  cursor: pointer;',
      '}',
      '.kook-db-preset-item:hover {',
      '  background: rgba(255, 255, 255, 0.08);',
      '}',
      '.kook-db-preset-item.is-active {',
      '  color: #67d42b;',
      '  font-weight: 600;',
      '}',
      '.kook-db-mixer-btn {',
      '  position: relative;',
      '  display: inline-flex !important;',
      '  align-items: center !important;',
      '  justify-content: center !important;',
      '  flex-shrink: 0 !important;',
      '  visibility: visible !important;',
      '  opacity: 1 !important;',
      '  width: 28px;',
      '  height: 28px;',
      '  margin-left: 4px;',
      '  border-radius: 6px;',
      '  color: rgba(235, 238, 245, 0.78);',
      '  cursor: pointer;',
      '  user-select: none;',
      '  transition: color 0.14s ease, background-color 0.14s ease;',
      '}',
      '.kook-db-mixer-btn svg {',
      '  display: block;',
      '  width: 18px;',
      '  height: 18px;',
      '  pointer-events: none;',
      '}',
      '.kook-db-mixer-btn:hover,',
      '.kook-db-mixer-btn.is-open {',
      '  color: #ffffff;',
      '  background: rgba(255, 255, 255, 0.09);',
      '}',
      '.kook-db-mixer-btn.is-open {',
      '  color: #67d42b;',
      '}',
      '.kook-db-mixer-dot {',
      '  position: absolute;',
      '  top: 4px;',
      '  right: 4px;',
      '  width: 6px;',
      '  height: 6px;',
      '  border-radius: 50%;',
      '  background: #67d42b;',
      '  box-shadow: 0 0 0 1.5px #1e2024;',
      '  display: none;',
      '  pointer-events: none;',
      '}',
      '.kook-db-mixer-btn.has-override .kook-db-mixer-dot {',
      '  display: block;',
      '}',
      '.kook-db-mixer-btn.has-accomp-active .kook-db-mixer-dot {',
      '  display: block;',
      '  background: #faad14;',
      '}',
      '.kook-db-mixer-popover {',
      '  position: fixed;',
      '  width: 296px;',
      '  background: #23252a;',
      '  border: 1px solid rgba(255, 255, 255, 0.09);',
      '  border-radius: 10px;',
      '  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.56);',
      '  padding: 12px;',
      '  color: #ebeef5;',
      '  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;',
      '  z-index: 10020;',
      '  box-sizing: border-box;',
      '}',
      '.kook-db-mixer-header {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  padding-bottom: 8px;',
      '  margin-bottom: 10px;',
      '  border-bottom: 1px solid rgba(255, 255, 255, 0.07);',
      '}',
      '.kook-db-mixer-title {',
      '  font-size: 13px;',
      '  font-weight: 600;',
      '  color: #ffffff;',
      '}',
      '.kook-db-mixer-close {',
      '  width: 22px;',
      '  height: 22px;',
      '  display: inline-flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  border-radius: 4px;',
      '  font-size: 14px;',
      '  line-height: 1;',
      '  color: rgba(255, 255, 255, 0.55);',
      '  cursor: pointer;',
      '}',
      '.kook-db-mixer-close:hover {',
      '  color: #ffffff;',
      '  background: rgba(255, 255, 255, 0.08);',
      '}',
      '.kook-db-mixer-section {',
      '  padding: 8px 9px;',
      '  margin-bottom: 8px;',
      '  background: rgba(255, 255, 255, 0.03);',
      '  border: 1px solid rgba(255, 255, 255, 0.05);',
      '  border-radius: 8px;',
      '}',
      '.kook-db-mixer-section:last-of-type {',
      '  margin-bottom: 0;',
      '}',
      '.kook-db-mixer-row-head {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  gap: 6px;',
      '  margin-bottom: 8px;',
      '}',
      '.kook-db-mixer-row-left {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 6px;',
      '  min-width: 0;',
      '}',
      '.kook-db-mixer-row-name {',
      '  font-size: 12px;',
      '  font-weight: 600;',
      '  color: rgba(255, 255, 255, 0.92);',
      '  white-space: nowrap;',
      '}',
      '.kook-db-mixer-badge {',
      '  font-size: 10px;',
      '  line-height: 14px;',
      '  padding: 1px 5px;',
      '  border-radius: 4px;',
      '  background: rgba(255, 255, 255, 0.07);',
      '  color: rgba(255, 255, 255, 0.58);',
      '  white-space: nowrap;',
      '}',
      '.kook-db-mixer-badge.is-clickable {',
      '  cursor: pointer;',
      '}',
      '.kook-db-mixer-badge.is-active {',
      '  background: rgba(103, 212, 43, 0.16);',
      '  color: #67d42b;',
      '}',
      '.kook-db-mixer-badge.is-warn {',
      '  background: rgba(250, 173, 20, 0.18);',
      '  color: #faad14;',
      '}',
      '.kook-db-mixer-row-right {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  flex-shrink: 0;',
      '}',
      '.kook-db-mixer-mini-btn {',
      '  padding: 1px 6px;',
      '  font-size: 11px;',
      '  line-height: 16px;',
      '  border-radius: 4px;',
      '  background: rgba(255, 255, 255, 0.08);',
      '  color: rgba(235, 238, 245, 0.85);',
      '  cursor: pointer;',
      '  user-select: none;',
      '  border: none;',
      '}',
      '.kook-db-mixer-mini-btn:hover {',
      '  background: rgba(255, 255, 255, 0.15);',
      '  color: #ffffff;',
      '}',
      '.kook-db-mixer-slider-row {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 8px;',
      '}',
      '.kook-db-mixer-mute-btn {',
      '  width: 22px;',
      '  height: 22px;',
      '  display: inline-flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  border-radius: 4px;',
      '  color: rgba(235, 238, 245, 0.78);',
      '  cursor: pointer;',
      '  flex-shrink: 0;',
      '}',
      '.kook-db-mixer-mute-btn:hover {',
      '  background: rgba(255, 255, 255, 0.09);',
      '  color: #ffffff;',
      '}',
      '.kook-db-mixer-mute-btn.is-muted {',
      '  color: #ff5c5c;',
      '}',
      '.kook-db-m-slider {',
      '  flex: 1;',
      '  height: 4px;',
      '  margin: 7px 0;',
      '  background: rgba(255, 255, 255, 0.16);',
      '  border-radius: 2px;',
      '  cursor: pointer;',
      '  position: relative;',
      '  box-sizing: border-box;',
      '  touch-action: none;',
      '}',
      '.kook-db-m-fill {',
      '  height: 100%;',
      '  background: #67d42b;',
      '  border-radius: 2px;',
      '  pointer-events: none;',
      '}',
      '.kook-db-m-handle {',
      '  position: absolute;',
      '  top: 50%;',
      '  width: 14px;',
      '  height: 14px;',
      '  transform: translateY(-50%);',
      '  border-radius: 50%;',
      '  background: #ffffff;',
      '  border: 2px solid #67d42b;',
      '  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.45);',
      '  cursor: grab;',
      '  box-sizing: border-box;',
      '  z-index: 2;',
      '}',
      '.kook-db-m-tip {',
      '  display: none;',
      '  position: absolute;',
      '  bottom: 20px;',
      '  left: 50%;',
      '  transform: translateX(-50%);',
      '  min-width: 52px;',
      '  padding: 0 7px;',
      '  background: #14161a;',
      '  color: #ffffff;',
      '  font-size: 11px;',
      '  line-height: 20px;',
      '  border-radius: 4px;',
      '  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.45);',
      '  text-align: center;',
      '  white-space: nowrap;',
      '  font-variant-numeric: tabular-nums;',
      '  pointer-events: none;',
      '  z-index: 4;',
      '}',
      '.kook-db-m-slider.is-dragging .kook-db-m-tip,',
      '.kook-db-m-slider.is-tip-visible .kook-db-m-tip,',
      '.kook-db-m-handle:hover .kook-db-m-tip {',
      '  display: block;',
      '}',
      '.slider-wrapper.kook-db-accomp-enhanced {',
      '  overflow: visible !important;',
      '}',
      '.kook-db-accomp-badge {',
      '  position: absolute;',
      '  bottom: calc(100% + 6px);',
      '  left: 50%;',
      '  transform: translateX(-50%);',
      '  padding: 2px 7px;',
      '  border-radius: 5px;',
      '  background: #1e2026;',
      '  border: 1px solid rgba(255, 255, 255, 0.12);',
      '  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.45);',
      '  font-size: 11px;',
      '  line-height: 15px;',
      '  font-weight: 600;',
      '  font-variant-numeric: tabular-nums;',
      '  white-space: nowrap;',
      '  user-select: none;',
      '  cursor: pointer;',
      '  z-index: 20;',
      '  color: rgba(235, 238, 245, 0.88);',
      '}',
      '.kook-db-accomp-badge:hover {',
      '  background: #292c34;',
      '}',
      '.kook-db-accomp-badge.is-zero { color: #67d42b; }',
      '.kook-db-accomp-badge.is-attenuated { color: rgba(235, 238, 245, 0.88); }',
      '.kook-db-accomp-badge.is-muted { color: rgba(235, 238, 245, 0.46); }',
      '.kook-db-mixer-subnote {',
      '  margin-top: 5px;',
      '  font-size: 11px;',
      '  line-height: 15px;',
      '  color: rgba(235, 238, 245, 0.45);',
      '}',
      '.kook-db-mixer-footer {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: space-between;',
      '  margin-top: 10px;',
      '  padding-top: 8px;',
      '  border-top: 1px solid rgba(255, 255, 255, 0.07);',
      '  font-size: 11px;',
      '  color: rgba(235, 238, 245, 0.48);',
      '}',
    ].join('\n');
    doc.head.appendChild(style);
  }

  function extractUserInfoFromDom(panelEl) {
    var cursor = panelEl;
    for (var depth = 0; depth < 6 && cursor; depth++) {
      var fiber = findFiberOnElement(cursor);
      var hop = 0;
      while (fiber && hop < 28) {
        var props = fiber.memoizedProps || fiber.pendingProps;
        if (props && typeof props === 'object') {
          if (props.userInfo && props.userInfo.id != null) {
            return String(props.userInfo.id);
          }
          if (props.entity && props.entity.userId != null) {
            return String(props.entity.userId);
          }
          if (props.userId != null && (typeof props.userId === 'string' || typeof props.userId === 'number')) {
            return String(props.userId);
          }
        }
        fiber = fiber.return;
        hop++;
      }
      cursor = cursor.parentElement;
    }

    var attrNode = panelEl;
    for (var d = 0; d < 4 && attrNode; d++) {
      if (attrNode.getAttribute) {
        var attrUid =
          attrNode.getAttribute('data-user-id') ||
          attrNode.getAttribute('data-entity-user-id') ||
          attrNode.getAttribute('data-uid');
        if (attrUid) return String(attrUid);
      }
      attrNode = attrNode.parentElement;
    }
    return null;
  }

  function extractInitialKookPct(uid, origSlider) {
    var hostPct = getHostVoicePeerVolume(uid);
    if (hostPct !== null) return hostPct;
    if (origSlider && origSlider.getAttribute) {
      var ariaNow = origSlider.getAttribute('aria-valuenow');
      if (ariaNow !== null && ariaNow !== '') {
        var num = Number(ariaNow);
        if (Number.isFinite(num)) return num;
      }
    }
    return 100;
  }

  function isPanelDisabled(uid, panelEl, origSlider) {
    if (isPeerSafetyMuted(uid)) {
      var vs = getVoiceServiceSafe();
      if (vs && vs.safety && typeof vs.safety.getPeerAntispamLimited === 'function') {
        if (vs.safety.getPeerAntispamLimited(uid)) return true;
      }
    }
    if (panelEl && panelEl.classList && panelEl.classList.contains('disabled')) {
      return true;
    }
    if (panelEl && panelEl.getAttribute) {
      var stateAttr = panelEl.getAttribute('data-state') || '';
      if (stateAttr.indexOf('antispam-limited') !== -1 || stateAttr.indexOf('disabled') !== -1) {
        return true;
      }
    }
    return false;
  }

  function mountDbSliderOnLabel(labelEl) {
    try {
      if (!labelEl || labelEl.getAttribute('data-kook-db-mounted') === '1') return;

      var rawText = (labelEl.textContent || '').trim();
      if (!VOLUME_LABEL_TEXTS[rawText]) return;

      var container = labelEl.parentElement;
      if (!container) return;

      var panelEl = labelEl.nextElementSibling;
      if (!panelEl || !panelEl.classList || !panelEl.classList.contains('setting-pannel')) {
        panelEl = container.querySelector('.setting-pannel');
      }
      if (!panelEl) return;

      var origSlider = panelEl.querySelector('.rangeslider:not(.kook-db-rangeslider)');
      if (!origSlider) return;

      var uid = extractUserInfoFromDom(panelEl);
      if (!uid) return;

    var doc = labelEl.ownerDocument || root.document;
    ensureStylesInjected(doc);
    hookVoiceServiceOutput();

    labelEl.setAttribute('data-kook-db-mounted', '1');
    labelEl.classList.add('kook-db-label-row');

    // 保留原标题文本节点，在右侧附加实时 dB 读数
    var titleSpan = doc.createElement('span');
    titleSpan.className = 'kook-db-title-text';
    titleSpan.textContent = rawText;

    var readout = doc.createElement('span');
    readout.className = 'kook-db-readout';
    readout.title = '双击复位 0.0 dB · 右键切换量程 · 滚轮微调';

    labelEl.textContent = '';
    labelEl.appendChild(titleSpan);
    labelEl.appendChild(readout);

    // 严禁移除 React 持有的原滑块节点：隐藏即可防止 React 卸载报错
    origSlider.setAttribute('data-kook-orig-hidden', '1');
    origSlider.style.display = 'none';

    // 构建与 KOOK 原生滑块样式完全一致的替代滑块
    var dbSlider = doc.createElement('div');
    dbSlider.className = 'rangeslider rangeslider-horizontal flex1 kook-db-rangeslider';
    dbSlider.setAttribute('role', 'slider');
    dbSlider.setAttribute('tabindex', '0');

    var zeroTick = doc.createElement('div');
    zeroTick.className = 'kook-db-zero-tick';

    var fillEl = doc.createElement('div');
    fillEl.className = 'rangeslider__fill';

    var handleEl = doc.createElement('div');
    handleEl.className = 'rangeslider__handle';
    handleEl.setAttribute('tabindex', '0');

    var tooltipEl = doc.createElement('div');
    tooltipEl.className = 'rangeslider__handle-tooltip';
    var tooltipSpan = doc.createElement('span');
    tooltipEl.appendChild(tooltipSpan);

    var handleLabel = doc.createElement('div');
    handleLabel.className = 'rangeslider__handle-label';

    handleEl.appendChild(tooltipEl);
    handleEl.appendChild(handleLabel);

    dbSlider.appendChild(zeroTick);
    dbSlider.appendChild(fillEl);
    dbSlider.appendChild(handleEl);

    origSlider.parentNode.insertBefore(dbSlider, origSlider.nextSibling);

    var fallbackPct = extractInitialKookPct(uid, origSlider);
    var rec = getUserRecord(uid, fallbackPct);
    var currentState = {
      db: rec.db,
      muted: rec.muted,
    };
    var tipTimer = null;
    var presetMenu = null;
    var isDragging = false;

    function updateReadoutStyle(db, muted) {
      readout.textContent = MathCore.formatDb(db, muted);
      readout.classList.remove('is-zero', 'is-boost', 'is-attenuated', 'is-muted');
      if (muted || !Number.isFinite(db)) {
        readout.classList.add('is-muted');
      } else if (Math.abs(db) < 0.05) {
        readout.classList.add('is-zero');
      } else if (db > 0) {
        readout.classList.add('is-boost');
      } else {
        readout.classList.add('is-attenuated');
      }
    }

    function positionHandleAndFill(ratio) {
      var sliderWidth = dbSlider.offsetWidth || 0;
      var handleWidth = handleEl.offsetWidth || 0;
      if (sliderWidth > 0 && handleWidth > 0 && sliderWidth > handleWidth) {
        var limit = sliderWidth - handleWidth;
        var grab = handleWidth / 2;
        var handleLeft = Math.round(ratio * limit);
        handleEl.style.left = handleLeft + 'px';
        fillEl.style.width = handleLeft + grab + 'px';
      } else {
        var pctStr = (ratio * 100).toFixed(2) + '%';
        handleEl.style.left = pctStr;
        fillEl.style.width = pctStr;
      }
    }

    function updateZeroTick(range) {
      if (range.minDb < 0 && range.maxDb > 0) {
        var zeroRatio = MathCore.dbToRatio(0, false, range);
        var sliderWidth = dbSlider.offsetWidth || 0;
        var handleWidth = handleEl.offsetWidth || 0;
        zeroTick.style.display = 'block';
        if (sliderWidth > 0 && handleWidth > 0 && sliderWidth > handleWidth) {
          var limit = sliderWidth - handleWidth;
          var grab = handleWidth / 2;
          zeroTick.style.left = Math.round(zeroRatio * limit) + grab + 'px';
        } else {
          zeroTick.style.left = (zeroRatio * 100).toFixed(2) + '%';
        }
      } else {
        zeroTick.style.display = 'none';
      }
    }

    function render() {
      var range = getActiveRange();
      var disabled = isPanelDisabled(uid, panelEl, origSlider);
      if (disabled) {
        dbSlider.classList.add('is-disabled');
      } else {
        dbSlider.classList.remove('is-disabled');
      }

      var dispDb = disabled ? -Infinity : currentState.db;
      var dispMuted = disabled ? true : currentState.muted;
      var ratio = MathCore.dbToRatio(dispDb, dispMuted, range);
      var formatted = MathCore.formatDb(dispDb, dispMuted);

      updateReadoutStyle(dispDb, dispMuted);
      tooltipSpan.textContent = formatted;
      dbSlider.setAttribute('aria-valuemin', String(range.minDb));
      dbSlider.setAttribute('aria-valuemax', String(range.maxDb));
      dbSlider.setAttribute('aria-valuenow', dispMuted ? '-Infinity' : String(dispDb));
      dbSlider.setAttribute('aria-valuetext', formatted);

      positionHandleAndFill(ratio);
      updateZeroTick(range);
    }

    function showTempTip(durationMs) {
      if (tipTimer) {
        clearTimeout(tipTimer);
        tipTimer = null;
      }
      dbSlider.classList.add('is-tip-visible');
      tipTimer = setTimeout(function () {
        dbSlider.classList.remove('is-tip-visible');
        tipTimer = null;
      }, durationMs || 1400);
    }

    function commitDbState(nextDb, nextMuted) {
      currentState.db = nextMuted ? -Infinity : MathCore.roundDb(nextDb);
      currentState.muted = Boolean(nextMuted) || !Number.isFinite(currentState.db);
      render();
      applyUserDbVolume(uid, currentState.db, currentState.muted);
    }

    function computeRatioFromClientX(clientX) {
      var rect = dbSlider.getBoundingClientRect();
      var handleWidth = handleEl.offsetWidth || 0;
      var sliderWidth = rect.width || dbSlider.offsetWidth || 1;
      if (sliderWidth <= handleWidth || handleWidth <= 0) {
        return MathCore.clamp((clientX - rect.left) / sliderWidth, 0, 1);
      }
      var grab = handleWidth / 2;
      var limit = sliderWidth - handleWidth;
      var pos = clientX - rect.left - grab;
      return MathCore.clamp(pos / limit, 0, 1);
    }

    function handlePointerMove(ev) {
      if (!isDragging) return;
      ev.stopPropagation();
      var range = getActiveRange();
      var ratio = computeRatioFromClientX(ev.clientX);
      var mapped = MathCore.ratioToDb(ratio, range, !ev.shiftKey);
      commitDbState(mapped.db, mapped.muted);
    }

    function handlePointerUp(ev) {
      if (!isDragging) return;
      isDragging = false;
      dbSlider.classList.remove('is-dragging');
      doc.removeEventListener('mousemove', handlePointerMove, true);
      doc.removeEventListener('mouseup', handlePointerUp, true);
      if (ev) ev.stopPropagation();
    }

    dbSlider.addEventListener('mousedown', function (ev) {
      if (ev.button !== 0) return;
      if (isPanelDisabled(uid, panelEl, origSlider)) return;
      ev.preventDefault();
      ev.stopPropagation();
      closePresetMenu();

      isDragging = true;
      dbSlider.classList.add('is-dragging');
      var range = getActiveRange();
      var ratio = computeRatioFromClientX(ev.clientX);
      var mapped = MathCore.ratioToDb(ratio, range, !ev.shiftKey);
      commitDbState(mapped.db, mapped.muted);

      doc.addEventListener('mousemove', handlePointerMove, true);
      doc.addEventListener('mouseup', handlePointerUp, true);
    });

    function resetToZero(ev) {
      if (ev) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      if (isPanelDisabled(uid, panelEl, origSlider)) return;
      commitDbState(0, false);
      showTempTip(1200);
    }

    dbSlider.addEventListener('dblclick', resetToZero);
    readout.addEventListener('dblclick', resetToZero);

    function handleWheel(ev) {
      if (isPanelDisabled(uid, panelEl, origSlider)) return;
      ev.preventDefault();
      ev.stopPropagation();

      var range = getActiveRange();
      var step = ev.shiftKey ? 0.1 : 0.5;
      var goingUp = ev.deltaY < 0;

      if (currentState.muted || !Number.isFinite(currentState.db)) {
        if (goingUp) {
          commitDbState(range.minDb, false);
        } else {
          commitDbState(-Infinity, true);
        }
        showTempTip(1400);
        return;
      }

      if (!goingUp && currentState.db <= range.minDb + 0.05) {
        commitDbState(-Infinity, true);
        showTempTip(1400);
        return;
      }

      var nextDb = MathCore.roundDb(
        MathCore.clamp(currentState.db + (goingUp ? step : -step), range.minDb, range.maxDb)
      );
      commitDbState(nextDb, false);
      showTempTip(1400);
    }

    // 在 capture 阶段拦截滚轮，防止原 React 组件响应 onWheel
    panelEl.addEventListener('wheel', handleWheel, { passive: false, capture: true });

    function closePresetMenu() {
      if (presetMenu && presetMenu.parentNode) {
        presetMenu.parentNode.removeChild(presetMenu);
      }
      presetMenu = null;
      doc.removeEventListener('mousedown', onDocMouseDownForMenu, true);
    }

    function onDocMouseDownForMenu(ev) {
      if (presetMenu && !presetMenu.contains(ev.target) && ev.target !== readout) {
        closePresetMenu();
      }
    }

    function openPresetMenu(ev) {
      ev.preventDefault();
      ev.stopPropagation();
      if (presetMenu) {
        closePresetMenu();
        return;
      }

      presetMenu = doc.createElement('div');
      presetMenu.className = 'kook-db-preset-menu';

      var title = doc.createElement('div');
      title.className = 'kook-db-preset-title';
      title.textContent = '选择 dB 调节量程';
      presetMenu.appendChild(title);

      var activeId = getActiveRange().id;
      for (var i = 0; i < MathCore.RANGE_PRESETS.length; i++) {
        (function (preset) {
          var item = doc.createElement('div');
          item.className = 'kook-db-preset-item' + (preset.id === activeId ? ' is-active' : '');
          item.setAttribute('data-range-id', preset.id);
          item.textContent = preset.label;
          item.addEventListener('mousedown', function (e) {
            e.preventDefault();
            e.stopPropagation();
            setActiveRangeId(preset.id);
            closePresetMenu();
            render();
            // 广播更新其它同步挂载的面板
            activePanelControllers.forEach(function (c) {
              if (c !== controller && c.isConnected()) c.render();
            });
          });
          presetMenu.appendChild(item);
        })(MathCore.RANGE_PRESETS[i]);
      }

      labelEl.appendChild(presetMenu);
      setTimeout(function () {
        doc.addEventListener('mousedown', onDocMouseDownForMenu, true);
      }, 0);
    }

    readout.addEventListener('contextmenu', openPresetMenu);
    readout.addEventListener('mousedown', function (ev) {
      ev.stopPropagation();
    });

    var resizeObserver = null;
    if (typeof root.ResizeObserver === 'function') {
      resizeObserver = new root.ResizeObserver(function () {
        if (!dbSlider.isConnected) {
          cleanup();
          return;
        }
        render();
      });
      resizeObserver.observe(dbSlider);
    }

    function cleanup() {
      handlePointerUp();
      closePresetMenu();
      if (tipTimer) {
        clearTimeout(tipTimer);
        tipTimer = null;
      }
      if (resizeObserver) {
        try {
          resizeObserver.disconnect();
        } catch (_) {}
        resizeObserver = null;
      }
      activePanelControllers.delete(controller);
    }

    var controller = {
      uid: uid,
      isConnected: function () {
        return Boolean(dbSlider && dbSlider.isConnected);
      },
      render: render,
      syncFromStore: function () {
        var latest = getStoredUserRaw(uid);
        if (latest) {
          currentState.db = latest.db;
          currentState.muted = latest.muted;
        } else {
          var pct = extractInitialKookPct(uid, origSlider);
          var fallback = getUserRecord(uid, pct);
          currentState.db = fallback.db;
          currentState.muted = fallback.muted;
        }
        render();
      },
      cleanup: cleanup,
    };

    activePanelControllers.add(controller);
    render();

    if (typeof root.requestAnimationFrame === 'function') {
      root.requestAnimationFrame(function () {
        if (controller.isConnected()) render();
      });
    }
    } catch (err) {
      recordError('mountDbSliderOnLabel', err);
    }
  }

  // =========================================================================
  // 5. 入场/离场音效与伴奏独立 dB 混音模块（左下角语音控制栏入口 + 悬浮弹窗）
  // =========================================================================
  function createSvgEl(doc, tag, attrs) {
    var ns = 'http://www.w3.org/2000/svg';
    var el = typeof doc.createElementNS === 'function'
      ? doc.createElementNS(ns, tag)
      : doc.createElement(tag);
    if (attrs) {
      var keys = Object.keys(attrs);
      for (var i = 0; i < keys.length; i++) {
        el.setAttribute(keys[i], String(attrs[keys[i]]));
      }
    }
    return el;
  }

  function createSvgIcon(doc, type) {
    var svg = createSvgEl(doc, 'svg', {
      width: type === 'mixer' ? '18' : '15',
      height: type === 'mixer' ? '18' : '15',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    });

    if (type === 'mixer') {
      svg.appendChild(createSvgEl(doc, 'line', { x1: '4', y1: '6', x2: '20', y2: '6' }));
      svg.appendChild(createSvgEl(doc, 'circle', { cx: '9', cy: '6', r: '2', fill: 'currentColor' }));
      svg.appendChild(createSvgEl(doc, 'line', { x1: '4', y1: '12', x2: '20', y2: '12' }));
      svg.appendChild(createSvgEl(doc, 'circle', { cx: '15', cy: '12', r: '2', fill: 'currentColor' }));
      svg.appendChild(createSvgEl(doc, 'line', { x1: '4', y1: '18', x2: '20', y2: '18' }));
      svg.appendChild(createSvgEl(doc, 'circle', { cx: '11', cy: '18', r: '2', fill: 'currentColor' }));
    } else if (type === 'speaker-muted') {
      svg.appendChild(createSvgEl(doc, 'polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' }));
      svg.appendChild(createSvgEl(doc, 'line', { x1: '22', y1: '9', x2: '16', y2: '15' }));
      svg.appendChild(createSvgEl(doc, 'line', { x1: '16', y1: '9', x2: '22', y2: '15' }));
    } else {
      svg.appendChild(createSvgEl(doc, 'polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' }));
      svg.appendChild(createSvgEl(doc, 'path', { d: 'M15.54 8.46a5 5 0 0 1 0 7.07' }));
      svg.appendChild(createSvgEl(doc, 'path', { d: 'M19.07 4.93a10 10 0 0 1 0 14.14' }));
    }
    return svg;
  }

  function applyReadoutVisual(readout, db, muted) {
    readout.textContent = MathCore.formatDb(db, muted);
    readout.classList.remove('is-zero', 'is-boost', 'is-attenuated', 'is-muted');
    if (muted || !Number.isFinite(db)) {
      readout.classList.add('is-muted');
    } else if (Math.abs(db) < 0.05) {
      readout.classList.add('is-zero');
    } else if (db > 0) {
      readout.classList.add('is-boost');
    } else {
      readout.classList.add('is-attenuated');
    }
  }

  function setMixerChannelAndApply(key, db, muted, enabled) {
    var cur = getMixerChannel(key);
    var nextEnabled = enabled === undefined ? true : Boolean(enabled);
    var nextMuted = Boolean(muted) || !Number.isFinite(db);
    var nextDb = nextMuted ? -Infinity : MathCore.roundDb(db);
    var prevDb = !nextMuted
      ? nextDb
      : Number.isFinite(cur.db)
        ? cur.db
        : cur.prevDb;

    setMixerChannel(key, {
      enabled: nextEnabled,
      db: nextDb,
      muted: nextMuted,
      prevDb: prevDb,
    });

    if (key === 'enterLeave') {
      applyEnterLeaveVolumeNow();
    } else if (key === 'remoteAccomp') {
      applyRemoteAccompGainToAll();
    }
    notifyMixerUi();
  }

  function toggleMixerChannelMute(key) {
    var cur = getMixerChannel(key);
    if (cur.muted || !Number.isFinite(cur.db)) {
      var restored = Number.isFinite(cur.prevDb) ? cur.prevDb : DEFAULT_MIXER_STORE[key].prevDb;
      setMixerChannelAndApply(key, restored, false, true);
    } else {
      setMixerChannelAndApply(key, -Infinity, true, true);
    }
  }

  function createMixerChannelRow(doc, opts) {
    var key = opts.key;
    var section = doc.createElement('div');
    section.className = 'kook-db-mixer-section';
    section.setAttribute('data-mixer-channel', key);

    var head = doc.createElement('div');
    head.className = 'kook-db-mixer-row-head';

    var left = doc.createElement('div');
    left.className = 'kook-db-mixer-row-left';

    var titleEl = doc.createElement('span');
    titleEl.className = 'kook-db-mixer-row-name';
    titleEl.textContent = opts.title;

    var badgeEl = doc.createElement('span');
    badgeEl.className = 'kook-db-mixer-badge';

    left.appendChild(titleEl);
    left.appendChild(badgeEl);

    var right = doc.createElement('div');
    right.className = 'kook-db-mixer-row-right';

    if (opts.showPreview) {
      var previewBtn = doc.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = 'kook-db-mixer-mini-btn';
      previewBtn.setAttribute('data-mixer-preview', key);
      previewBtn.textContent = '试听';
      previewBtn.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        previewEnterLeaveSound();
      });
      right.appendChild(previewBtn);
    }

    var readout = doc.createElement('span');
    readout.className = 'kook-db-readout';
    readout.title = '双击复位 · 滚轮微调';
    right.appendChild(readout);

    head.appendChild(left);
    head.appendChild(right);

    var sliderRow = doc.createElement('div');
    sliderRow.className = 'kook-db-mixer-slider-row';

    var muteBtn = doc.createElement('div');
    muteBtn.className = 'kook-db-mixer-mute-btn';
    muteBtn.setAttribute('role', 'button');
    muteBtn.setAttribute('tabindex', '0');
    muteBtn.setAttribute('data-mixer-mute', key);
    muteBtn.title = '静音 / 恢复';

    var dbSlider = doc.createElement('div');
    dbSlider.className = 'kook-db-m-slider';
    dbSlider.setAttribute('role', 'slider');
    dbSlider.setAttribute('tabindex', '0');
    dbSlider.setAttribute('data-mixer-slider', key);

    var zeroTick = doc.createElement('div');
    zeroTick.className = 'kook-db-zero-tick';

    var fillEl = doc.createElement('div');
    fillEl.className = 'kook-db-m-fill';

    var handleEl = doc.createElement('div');
    handleEl.className = 'kook-db-m-handle';
    handleEl.setAttribute('tabindex', '0');

    var tooltipEl = doc.createElement('div');
    tooltipEl.className = 'kook-db-m-tip';
    var tooltipSpan = doc.createElement('span');
    tooltipEl.appendChild(tooltipSpan);

    handleEl.appendChild(tooltipEl);

    dbSlider.appendChild(zeroTick);
    dbSlider.appendChild(fillEl);
    dbSlider.appendChild(handleEl);

    sliderRow.appendChild(muteBtn);
    sliderRow.appendChild(dbSlider);

    var subnote = doc.createElement('div');
    subnote.className = 'kook-db-mixer-subnote';
    subnote.textContent = opts.note;

    section.appendChild(head);
    section.appendChild(sliderRow);
    section.appendChild(subnote);

    var tipTimer = null;
    var isDragging = false;
    var lastRenderedMuted = null;

    function getRowRange() {
      return opts.useActiveRange ? getActiveRange() : UNIT_GAIN_RANGE;
    }

    function updateBadge() {
      var st = getMixerChannel(key);
      badgeEl.classList.remove('is-active', 'is-warn', 'is-clickable');
      if (key === 'remoteAccomp') {
        var count = accompanimentPeers.size;
        if (count > 0) {
          badgeEl.textContent = '伴奏中: ' + count + '人';
          badgeEl.classList.add('is-warn');
        } else {
          badgeEl.textContent = '暂无伴奏成员';
        }
        badgeEl.title = '自动识别语音频道中开启伴奏的其他成员';
      } else {
        badgeEl.classList.add('is-clickable');
        if (st.enabled) {
          badgeEl.textContent = '独立 dB';
          badgeEl.classList.add('is-active');
          badgeEl.title = '点击切换回跟随 KOOK 原生设置';
        } else {
          badgeEl.textContent = key === 'enterLeave' ? '跟随系统' : '跟随设置';
          badgeEl.title = '拖动滑块或点击即可启用独立 dB 控制';
        }
      }
    }

    function updateMuteIcon(muted) {
      if (lastRenderedMuted === muted) return;
      lastRenderedMuted = muted;
      muteBtn.textContent = '';
      muteBtn.appendChild(createSvgIcon(doc, muted ? 'speaker-muted' : 'speaker'));
      if (muted) {
        muteBtn.classList.add('is-muted');
      } else {
        muteBtn.classList.remove('is-muted');
      }
    }

    function render() {
      var range = getRowRange();
      var st = getMixerChannel(key);
      var ratio = MathCore.dbToRatio(st.db, st.muted, range);
      var formatted = MathCore.formatDb(st.db, st.muted);

      updateBadge();
      applyReadoutVisual(readout, st.db, st.muted);
      updateMuteIcon(st.muted || !Number.isFinite(st.db));
      tooltipSpan.textContent = formatted;
      dbSlider.setAttribute('aria-valuemin', String(range.minDb));
      dbSlider.setAttribute('aria-valuemax', String(range.maxDb));
      dbSlider.setAttribute('aria-valuenow', st.muted ? '-Infinity' : String(st.db));
      dbSlider.setAttribute('aria-valuetext', formatted);

      var sliderWidth = dbSlider.offsetWidth || 0;
      var handleWidth = handleEl.offsetWidth || 0;
      if (sliderWidth > 0 && handleWidth > 0 && sliderWidth > handleWidth) {
        var limit = sliderWidth - handleWidth;
        var grab = handleWidth / 2;
        var handleLeft = Math.round(ratio * limit);
        handleEl.style.left = handleLeft + 'px';
        fillEl.style.width = handleLeft + grab + 'px';
      } else {
        var pctStr = (ratio * 100).toFixed(2) + '%';
        handleEl.style.left = pctStr;
        fillEl.style.width = pctStr;
      }

      if (range.minDb < 0 && range.maxDb > 0) {
        var zeroRatio = MathCore.dbToRatio(0, false, range);
        zeroTick.style.display = 'block';
        if (sliderWidth > 0 && handleWidth > 0 && sliderWidth > handleWidth) {
          zeroTick.style.left = Math.round(zeroRatio * (sliderWidth - handleWidth)) + handleWidth / 2 + 'px';
        } else {
          zeroTick.style.left = (zeroRatio * 100).toFixed(2) + '%';
        }
      } else {
        zeroTick.style.display = 'none';
      }
    }

    function showTempTip(durationMs) {
      if (tipTimer) {
        clearTimeout(tipTimer);
        tipTimer = null;
      }
      dbSlider.classList.add('is-tip-visible');
      tipTimer = setTimeout(function () {
        dbSlider.classList.remove('is-tip-visible');
        tipTimer = null;
      }, durationMs || 1400);
    }

    function computeRatioFromClientX(clientX) {
      var rect = dbSlider.getBoundingClientRect();
      var handleWidth = handleEl.offsetWidth || 0;
      var sliderWidth = rect.width || dbSlider.offsetWidth || 1;
      if (sliderWidth <= handleWidth || handleWidth <= 0) {
        return MathCore.clamp((clientX - rect.left) / sliderWidth, 0, 1);
      }
      var grab = handleWidth / 2;
      var limit = sliderWidth - handleWidth;
      var pos = clientX - rect.left - grab;
      return MathCore.clamp(pos / limit, 0, 1);
    }

    function handleMove(ev) {
      if (!isDragging) return;
      ev.stopPropagation();
      var range = getRowRange();
      var mapped = MathCore.ratioToDb(computeRatioFromClientX(ev.clientX), range, !ev.shiftKey);
      setMixerChannelAndApply(key, mapped.db, mapped.muted, true);
    }

    function handleUp(ev) {
      if (!isDragging) return;
      isDragging = false;
      dbSlider.classList.remove('is-dragging');
      doc.removeEventListener('mousemove', handleMove, true);
      doc.removeEventListener('mouseup', handleUp, true);
      if (ev) ev.stopPropagation();
    }

    dbSlider.addEventListener('mousedown', function (ev) {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      isDragging = true;
      dbSlider.classList.add('is-dragging');
      var range = getRowRange();
      var mapped = MathCore.ratioToDb(computeRatioFromClientX(ev.clientX), range, !ev.shiftKey);
      setMixerChannelAndApply(key, mapped.db, mapped.muted, true);
      doc.addEventListener('mousemove', handleMove, true);
      doc.addEventListener('mouseup', handleUp, true);
    });

    function onReset(ev) {
      if (ev) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      var defDb = opts.resetDb;
      setMixerChannelAndApply(key, defDb, false, true);
      showTempTip(1200);
    }

    dbSlider.addEventListener('dblclick', onReset);
    readout.addEventListener('dblclick', onReset);

    section.addEventListener('wheel', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      var range = getRowRange();
      var cur = getMixerChannel(key);
      var step = ev.shiftKey ? 0.1 : 0.5;
      var goingUp = ev.deltaY < 0;

      if (cur.muted || !Number.isFinite(cur.db)) {
        setMixerChannelAndApply(key, goingUp ? range.minDb : -Infinity, !goingUp, true);
        showTempTip(1400);
        return;
      }
      if (!goingUp && cur.db <= range.minDb + 0.05) {
        setMixerChannelAndApply(key, -Infinity, true, true);
        showTempTip(1400);
        return;
      }
      var nextDb = MathCore.roundDb(
        MathCore.clamp(cur.db + (goingUp ? step : -step), range.minDb, range.maxDb)
      );
      setMixerChannelAndApply(key, nextDb, false, true);
      showTempTip(1400);
    }, { passive: false, capture: true });

    muteBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      toggleMixerChannelMute(key);
    });

    if (key !== 'remoteAccomp') {
      badgeEl.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        var cur = getMixerChannel(key);
        setMixerChannelAndApply(key, cur.db, cur.muted, !cur.enabled);
      });
    }

    render();

    return {
      el: section,
      render: render,
      cleanup: function () {
        handleUp();
        if (tipTimer) {
          clearTimeout(tipTimer);
          tipTimer = null;
        }
      },
    };
  }

  var activeMixerPopover = null;
  var activeMixerButton = null;
  var activeMixerRowHandles = [];
  var activeMixerResizeObserver = null;

  function updateMixerButtonBadgeState() {
    if (!activeMixerButton || !activeMixerButton.isConnected) return;
    if (activeMixerPopover) {
      activeMixerButton.classList.add('is-open');
    } else {
      activeMixerButton.classList.remove('is-open');
    }
    var el = getMixerChannel('enterLeave');
    var ra = getMixerChannel('remoteAccomp');
    var hasOverride = el.enabled || ra.muted || Math.abs(ra.db) >= 0.05;
    if (hasOverride) {
      activeMixerButton.classList.add('has-override');
    } else {
      activeMixerButton.classList.remove('has-override');
    }
    if (accompanimentPeers.size > 0) {
      activeMixerButton.classList.add('has-accomp-active');
    } else {
      activeMixerButton.classList.remove('has-accomp-active');
    }
  }

  function closeMixerPopover() {
    var doc = root.document;
    for (var i = 0; i < activeMixerRowHandles.length; i++) {
      activeMixerRowHandles[i].cleanup();
    }
    activeMixerRowHandles = [];
    if (activeMixerResizeObserver) {
      try {
        activeMixerResizeObserver.disconnect();
      } catch (_) {}
      activeMixerResizeObserver = null;
    }
    if (activeMixerPopover && activeMixerPopover.parentNode) {
      activeMixerPopover.parentNode.removeChild(activeMixerPopover);
    }
    activeMixerPopover = null;
    if (doc) {
      doc.removeEventListener('mousedown', onDocMouseDownForMixer, true);
      doc.removeEventListener('keydown', onDocKeyDownForMixer, true);
    }
    updateMixerButtonBadgeState();
  }

  function onDocMouseDownForMixer(ev) {
    if (!activeMixerPopover) return;
    if (activeMixerPopover.contains(ev.target)) return;
    if (activeMixerButton && (ev.target === activeMixerButton || activeMixerButton.contains(ev.target))) {
      return;
    }
    closeMixerPopover();
  }

  function onDocKeyDownForMixer(ev) {
    if (ev && ev.key === 'Escape' && activeMixerPopover) {
      closeMixerPopover();
    }
  }

  function positionMixerPopover(popover, anchorEl) {
    if (!popover || !anchorEl || typeof anchorEl.getBoundingClientRect !== 'function') return;
    var rect = anchorEl.getBoundingClientRect();
    var winW = root.innerWidth || 1280;
    var winH = root.innerHeight || 720;
    var popW = popover.offsetWidth || 296;
    var popH = popover.offsetHeight || 340;
    var left = rect.left ? Math.max(12, Math.min(winW - popW - 12, rect.left)) : 16;
    var top = rect.top ? Math.max(12, rect.top - popH - 10) : Math.max(12, winH - popH - 64);
    popover.style.left = Math.round(left) + 'px';
    popover.style.top = Math.round(top) + 'px';
  }

  function openMixerPopover(anchorEl) {
    var doc = root.document;
    if (!doc || !doc.body) return null;

    ensureStylesInjected(doc);
    hookEnterLeaveSound();
    hookAudioCapture();
    hookHostEventBus();
    syncAccompanimentPeersFromState();

    if (activeMixerPopover) {
      closeMixerPopover();
    }

    var popover = doc.createElement('div');
    popover.className = 'kook-db-mixer-popover';
    popover.setAttribute('data-kook-db-mixer', '1');

    var header = doc.createElement('div');
    header.className = 'kook-db-mixer-header';
    var title = doc.createElement('span');
    title.className = 'kook-db-mixer-title';
    title.textContent = 'dB 音效与伴奏混音';
    var closeBtn = doc.createElement('span');
    closeBtn.className = 'kook-db-mixer-close';
    closeBtn.textContent = '×';
    closeBtn.title = '关闭';
    closeBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      closeMixerPopover();
    });
    header.appendChild(title);
    header.appendChild(closeBtn);
    popover.appendChild(header);

    var rows = [
      createMixerChannelRow(doc, {
        key: 'enterLeave',
        title: '入场 / 离场音效',
        resetDb: -26.0,
        useActiveRange: false,
        showPreview: true,
        note: '独立控制所有人进出房间及特殊入场音效，不影响消息与闭麦提示音',
      }),
      createMixerChannelRow(doc, {
        key: 'remoteAccomp',
        title: '他人伴奏音量',
        resetDb: 0.0,
        useActiveRange: true,
        showPreview: false,
        note: '自动对频道内开伴奏的成员叠加 dB 调节，停播恢复原音量',
      }),
    ];

    for (var i = 0; i < rows.length; i++) {
      popover.appendChild(rows[i].el);
    }

    var footer = doc.createElement('div');
    footer.className = 'kook-db-mixer-footer';
    var tip = doc.createElement('span');
    tip.textContent = '滚轮 ±0.5 dB · Shift ±0.1 dB · 双击复位';
    var resetAllBtn = doc.createElement('button');
    resetAllBtn.type = 'button';
    resetAllBtn.className = 'kook-db-mixer-mini-btn';
    resetAllBtn.setAttribute('data-mixer-reset-all', '1');
    resetAllBtn.textContent = '全部复位';
    resetAllBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      resetAllMixerChannels();
      applyEnterLeaveVolumeNow();
      applyRemoteAccompGainToAll();
      notifyMixerUi();
    });
    footer.appendChild(tip);
    footer.appendChild(resetAllBtn);
    popover.appendChild(footer);

    doc.body.appendChild(popover);
    activeMixerPopover = popover;
    activeMixerRowHandles = rows;

    positionMixerPopover(popover, anchorEl || activeMixerButton);
    if (typeof root.ResizeObserver === 'function') {
      activeMixerResizeObserver = new root.ResizeObserver(function () {
        if (!activeMixerPopover) return;
        for (var j = 0; j < activeMixerRowHandles.length; j++) {
          activeMixerRowHandles[j].render();
        }
        positionMixerPopover(activeMixerPopover, anchorEl || activeMixerButton);
      });
      activeMixerResizeObserver.observe(popover);
    }

    doc.addEventListener('mousedown', onDocMouseDownForMixer, true);
    doc.addEventListener('keydown', onDocKeyDownForMixer, true);
    updateMixerButtonBadgeState();

    if (typeof root.requestAnimationFrame === 'function') {
      root.requestAnimationFrame(function () {
        if (!activeMixerPopover) return;
        for (var k = 0; k < activeMixerRowHandles.length; k++) {
          activeMixerRowHandles[k].render();
        }
        positionMixerPopover(activeMixerPopover, anchorEl || activeMixerButton);
      });
    }
    return popover;
  }

  function findMixerContainer(rootNode) {
    var doc = root.document;
    var docRoot = doc && (doc.body || doc.documentElement);
    if (docRoot && typeof docRoot.querySelector === 'function') {
      var bottomIcos = docRoot.querySelector('.audio-box-bottom .audio-controller-icos');
      if (bottomIcos) return bottomIcos;
      var anyIcos = docRoot.querySelector('.audio-controller-icos');
      if (anyIcos) return anyIcos;
    }
    if (
      rootNode &&
      rootNode !== doc &&
      rootNode !== (doc && doc.body) &&
      rootNode !== (doc && doc.documentElement)
    ) {
      if (rootNode.classList && rootNode.classList.contains('audio-controller-icos')) {
        return rootNode;
      }
      if (typeof rootNode.querySelector === 'function') {
        var subIcos =
          rootNode.querySelector('.audio-box-bottom .audio-controller-icos') ||
          rootNode.querySelector('.audio-controller-icos') ||
          rootNode.querySelector('.audio-box-buttons');
        if (subIcos) return subIcos;
      }
    }
    if (docRoot && typeof docRoot.querySelector === 'function') {
      return docRoot.querySelector('.audio-box-buttons');
    }
    return null;
  }

  function mountMixerButton(rootNode) {
    try {
      var doc = root.document;
      if (!doc) return null;
      var container = findMixerContainer(rootNode || doc.body || doc.documentElement);
      if (!container) return null;

      var existing = container.querySelector('.kook-db-mixer-btn');
      if (existing) {
        activeMixerButton = existing;
        updateMixerButtonBadgeState();
        return existing;
      }

      if (
        activeMixerButton &&
        activeMixerButton.isConnected &&
        activeMixerButton.parentNode &&
        activeMixerButton.parentNode !== container &&
        container.classList &&
        container.classList.contains('audio-controller-icos')
      ) {
        try {
          activeMixerButton.parentNode.removeChild(activeMixerButton);
        } catch (_) {}
        activeMixerButton = null;
      }

      ensureStylesInjected(doc);

      var btn = doc.createElement('div');
      btn.className = 'kook-db-mixer-btn';
      btn.setAttribute('role', 'button');
      btn.setAttribute('tabindex', '0');
      btn.setAttribute('data-kook-db-mixer-btn', '1');
      btn.title = '入场音效与伴奏 dB 混音';

      btn.appendChild(createSvgIcon(doc, 'mixer'));
      var dot = doc.createElement('span');
      dot.className = 'kook-db-mixer-dot';
      btn.appendChild(dot);

      btn.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (activeMixerPopover) {
          closeMixerPopover();
        } else {
          openMixerPopover(btn);
        }
      });

      container.appendChild(btn);
      activeMixerButton = btn;
      updateMixerButtonBadgeState();
      return btn;
    } catch (err) {
      recordError('mountMixerButton', err);
      return null;
    }
  }

  mixerUiListeners.add(function () {
    for (var i = 0; i < activeMixerRowHandles.length; i++) {
      activeMixerRowHandles[i].render();
    }
    updateMixerButtonBadgeState();
  });

  // =========================================================================
  // 5B. KOOK 原生伴奏竖向滑块实时 dB 读数显示与滚轮/双击复位增强
  // =========================================================================
  function isNativeAccompWrapper(el) {
    if (!el || el.nodeType !== 1) return false;
    var hasSliderWrapper = el.classList && el.classList.contains('slider-wrapper');
    var hasKa11yClass = el.classList && el.classList.contains('ka11y-voice-accompaniment-volume');
    var ariaLabel = typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '';
    var parentHasEntry = Boolean(
      el.parentElement &&
      el.parentElement.classList &&
      el.parentElement.classList.contains('accompaniment-entry')
    );
    if (ariaLabel === '伴奏音量' && (hasSliderWrapper || hasKa11yClass || parentHasEntry)) {
      return true;
    }
    if (hasSliderWrapper && (hasKa11yClass || parentHasEntry)) {
      return true;
    }
    return false;
  }

  function findNativeAccompFiberHandlers(wrapperEl, sliderEl) {
    var result = { value: null, onChange: null, onChangeComplete: null };
    var candidates = [sliderEl, wrapperEl];
    for (var c = 0; c < candidates.length; c++) {
      var startEl = candidates[c];
      if (!startEl) continue;
      var fiber = findFiberOnElement(startEl);
      var hop = 0;
      while (fiber && hop < 16) {
        var props = fiber.memoizedProps || fiber.pendingProps;
        if (props && typeof props === 'object') {
          if (result.value === null && typeof props.value === 'number' && Number.isFinite(props.value)) {
            if (props.value >= 0 && props.value <= 100) {
              result.value = props.value;
            }
          }
          if (!result.onChange && typeof props.onChange === 'function') {
            result.onChange = props.onChange;
          }
          if (!result.onChangeComplete && typeof props.onChangeComplete === 'function') {
            result.onChangeComplete = props.onChangeComplete;
          }
        }
        var inst = fiber.stateNode;
        if (inst && typeof inst === 'object') {
          if (result.value === null && inst.state && typeof inst.state.value === 'number' && Number.isFinite(inst.state.value)) {
            if (inst.state.value >= 0 && inst.state.value <= 100) {
              result.value = inst.state.value;
            }
          }
          if (!result.onChange && typeof inst.handleChange === 'function') {
            result.onChange = inst.handleChange.bind(inst);
          }
          if (!result.onChangeComplete && typeof inst.onChangeComplete === 'function') {
            result.onChangeComplete = inst.onChangeComplete.bind(inst);
          }
        }
        if (result.onChange && result.value !== null) break;
        fiber = fiber.return;
        hop++;
      }
    }
    return result;
  }

  function readNativeAccompPct(wrapperEl, sliderEl) {
    if (sliderEl && typeof sliderEl.getAttribute === 'function') {
      var ariaNow = sliderEl.getAttribute('aria-valuenow');
      if (ariaNow !== null && ariaNow !== '') {
        var num = Number(ariaNow);
        if (Number.isFinite(num) && num >= 0 && num <= 100) {
          return num;
        }
      }
    }
    var fiberInfo = findNativeAccompFiberHandlers(wrapperEl, sliderEl);
    if (typeof fiberInfo.value === 'number' && Number.isFinite(fiberInfo.value)) {
      return fiberInfo.value;
    }
    return getHostAccompVolumePct();
  }

  function setNativeAccompPct(wrapperEl, sliderEl, nextPct) {
    var pct = Math.round(MathCore.clamp(Number(nextPct), 0, 100));
    lastHostAccompPct = pct;

    var handlers = findNativeAccompFiberHandlers(wrapperEl, sliderEl);
    if (handlers.onChange) {
      try {
        handlers.onChange(pct);
      } catch (_) {}
    }
    if (handlers.onChangeComplete) {
      try {
        handlers.onChangeComplete(pct);
      } catch (_) {}
    }

    if (!handlers.onChange) {
      var vs = getVoiceServiceSafe();
      var ac = vs && vs.audioCapture;
      if (ac && typeof ac.setAccompanimentVolume === 'function') {
        try {
          ac.setAccompanimentVolume(pct);
        } catch (_) {}
      }
      if (sliderEl && typeof sliderEl.setAttribute === 'function') {
        sliderEl.setAttribute('aria-valuenow', String(pct));
      }
    }
    return pct;
  }

  function mountDbBadgeOnNativeAccompSlider(wrapperEl) {
    try {
      if (!isNativeAccompWrapper(wrapperEl)) return null;
      if (wrapperEl.getAttribute('data-kook-db-accomp-mounted') === '1') {
        return wrapperEl.querySelector('.kook-db-accomp-badge');
      }

      var doc = wrapperEl.ownerDocument || root.document;
      if (!doc) return null;
      ensureStylesInjected(doc);

      wrapperEl.setAttribute('data-kook-db-accomp-mounted', '1');
      wrapperEl.classList.add('kook-db-accomp-enhanced');

      var badge = doc.createElement('div');
      badge.className = 'kook-db-accomp-badge';
      badge.setAttribute('data-kook-db-accomp-badge', '1');
      badge.title = '伴奏音量 dB · 滚轮微调 · 双击复位 0.0 dB';
      wrapperEl.appendChild(badge);

      function getSliderEl() {
        if (typeof wrapperEl.querySelector !== 'function') return null;
        return wrapperEl.querySelector('.rangeslider') || wrapperEl.querySelector('[role="slider"]');
      }

      function renderBadge() {
        var sliderEl = getSliderEl();
        var pct = readNativeAccompPct(wrapperEl, sliderEl);
        var mapped = pctToUnitDbState(pct);
        badge.textContent = MathCore.formatDb(mapped.db, mapped.muted);
        badge.classList.remove('is-zero', 'is-attenuated', 'is-muted');
        if (mapped.muted || !Number.isFinite(mapped.db)) {
          badge.classList.add('is-muted');
        } else if (Math.abs(mapped.db) < 0.05) {
          badge.classList.add('is-zero');
        } else {
          badge.classList.add('is-attenuated');
        }
      }

      var attrObserver = null;
      if (typeof root.MutationObserver === 'function') {
        try {
          attrObserver = new root.MutationObserver(function () {
            if (wrapperEl.isConnected) renderBadge();
          });
          attrObserver.observe(wrapperEl, {
            attributes: true,
            subtree: true,
            attributeFilter: ['aria-valuenow', 'style'],
          });
        } catch (_) {}
      }

      function onPointerUpdate() {
        renderBadge();
      }
      function onResetBadge(ev) {
        if (ev) {
          ev.preventDefault();
          ev.stopPropagation();
        }
        setNativeAccompPct(wrapperEl, getSliderEl(), 100);
        renderBadge();
      }
      function onWheelAccomp(ev) {
        if (!ev) return;
        ev.preventDefault();
        ev.stopPropagation();
        var sliderEl = getSliderEl();
        var curPct = readNativeAccompPct(wrapperEl, sliderEl);
        var curState = pctToUnitDbState(curPct);
        var step = ev.shiftKey ? 0.1 : 0.5;
        var goingUp = ev.deltaY < 0;

        var targetPct;
        if (curState.muted || !Number.isFinite(curState.db)) {
          targetPct = goingUp ? Math.max(1, Math.round(MathCore.dbToGain(UNIT_GAIN_RANGE.minDb, false) * 100)) : 0;
        } else if (!goingUp && curState.db <= UNIT_GAIN_RANGE.minDb + 0.05) {
          targetPct = 0;
        } else {
          var nextDb = MathCore.roundDb(
            MathCore.clamp(curState.db + (goingUp ? step : -step), UNIT_GAIN_RANGE.minDb, UNIT_GAIN_RANGE.maxDb)
          );
          targetPct = Math.round(MathCore.clamp(MathCore.dbToGain(nextDb, false) * 100, 0, 100));
          if (targetPct === Math.round(curPct)) {
            targetPct = goingUp ? Math.min(100, targetPct + 1) : Math.max(0, targetPct - 1);
          }
        }
        setNativeAccompPct(wrapperEl, sliderEl, targetPct);
        renderBadge();
      }

      wrapperEl.addEventListener('mousedown', onPointerUpdate);
      wrapperEl.addEventListener('mousemove', onPointerUpdate);
      wrapperEl.addEventListener('mouseup', onPointerUpdate);
      wrapperEl.addEventListener('wheel', onWheelAccomp, { passive: false, capture: true });
      badge.addEventListener('dblclick', onResetBadge);
      badge.addEventListener('mousedown', function (ev) {
        if (ev) ev.stopPropagation();
      });

      var listener = function () {
        if (!ctrl.isConnected()) {
          ctrl.cleanup();
          return;
        }
        renderBadge();
      };
      nativeAccompListeners.add(listener);

      var ctrl = {
        isConnected: function () {
          return Boolean(wrapperEl && wrapperEl.isConnected && badge && badge.isConnected);
        },
        render: renderBadge,
        cleanup: function () {
          nativeAccompListeners.delete(listener);
          if (attrObserver) {
            try {
              attrObserver.disconnect();
            } catch (_) {}
            attrObserver = null;
          }
          wrapperEl.removeEventListener('mousedown', onPointerUpdate);
          wrapperEl.removeEventListener('mousemove', onPointerUpdate);
          wrapperEl.removeEventListener('mouseup', onPointerUpdate);
          wrapperEl.removeEventListener('wheel', onWheelAccomp, { capture: true });
          activeNativeAccompControllers.delete(ctrl);
        },
      };

      activeNativeAccompControllers.add(ctrl);
      renderBadge();
      return badge;
    } catch (err) {
      recordError('mountDbBadgeOnNativeAccompSlider', err);
      return null;
    }
  }

  function scanAndMount(rootNode) {
    try {
      if (!rootNode) return;
      if (rootNode.classList && rootNode.classList.contains('setting-label')) {
        mountDbSliderOnLabel(rootNode);
      }
      if (isNativeAccompWrapper(rootNode)) {
        mountDbBadgeOnNativeAccompSlider(rootNode);
      }
      if (typeof rootNode.querySelectorAll === 'function') {
        var labels = rootNode.querySelectorAll('.setting-label');
        for (var i = 0; i < labels.length; i++) {
          mountDbSliderOnLabel(labels[i]);
        }
        var wrappers = rootNode.querySelectorAll('.slider-wrapper');
        for (var j = 0; j < wrappers.length; j++) {
          if (isNativeAccompWrapper(wrappers[j])) {
            mountDbBadgeOnNativeAccompSlider(wrappers[j]);
          }
        }
      }
      var needsMixerMount =
        !activeMixerButton ||
        !activeMixerButton.isConnected ||
        (activeMixerButton.parentNode &&
          activeMixerButton.parentNode.classList &&
          !activeMixerButton.parentNode.classList.contains('audio-controller-icos'));
      if (needsMixerMount) {
        mountMixerButton(rootNode);
      }
    } catch (err) {
      recordError('scanAndMount', err);
    }
  }

  function registerDocumentReadyListeners(doc) {
    if (!doc || (hookedDocWaitRefs && hookedDocWaitRefs.has(doc))) return;
    if (hookedDocWaitRefs) hookedDocWaitRefs.add(doc);

    function onReadyTrigger() {
      ensureDomObserverAttached();
      var scanRoot = doc.body || doc.documentElement;
      if (scanRoot) {
        ensureStylesInjected(doc);
        scanAndMount(scanRoot);
      }
    }

    if (typeof doc.addEventListener === 'function') {
      doc.addEventListener('DOMContentLoaded', onReadyTrigger);
      doc.addEventListener('readystatechange', onReadyTrigger);
    }
    if (typeof root.addEventListener === 'function') {
      root.addEventListener('load', onReadyTrigger);
    }
  }

  function ensureDomObserverAttached() {
    var doc = root.document;
    if (!doc) return false;

    if (observedDocument === doc && activeDomObserver) {
      ensureStylesInjected(doc);
      var existingRoot = doc.body || doc.documentElement;
      if (existingRoot) {
        scanAndMount(existingRoot);
      }
      return true;
    }

    var target = doc.documentElement || doc.body;
    if (!target) {
      registerDocumentReadyListeners(doc);
      return false;
    }

    if (activeDomObserver) {
      try {
        activeDomObserver.disconnect();
      } catch (_) {}
      activeDomObserver = null;
    }

    ensureStylesInjected(doc);
    scanAndMount(doc.body || target);

    if (typeof root.MutationObserver === 'function') {
      try {
        var observer = new root.MutationObserver(function (mutations) {
          for (var i = 0; i < mutations.length; i++) {
            var m = mutations[i];
            if (m.addedNodes && m.addedNodes.length) {
              for (var j = 0; j < m.addedNodes.length; j++) {
                var node = m.addedNodes[j];
                if (!node || node.nodeType !== 1) continue;
                scanAndMount(node);
              }
            }
            if (m.removedNodes && m.removedNodes.length) {
              activePanelControllers.forEach(function (ctrl) {
                try {
                  if (!ctrl.isConnected()) ctrl.cleanup();
                } catch (err) {
                  recordError('controllerCleanup', err);
                }
              });
              activeNativeAccompControllers.forEach(function (ctrl) {
                try {
                  if (!ctrl.isConnected()) ctrl.cleanup();
                } catch (err) {
                  recordError('accompCleanup', err);
                }
              });
              if (activeMixerButton && !activeMixerButton.isConnected) {
                activeMixerButton = null;
                mountMixerButton(doc.body || doc.documentElement);
              }
            }
          }
        });

        observer.observe(target, {
          childList: true,
          subtree: true,
        });
        activeDomObserver = observer;
        observedDocument = doc;
      } catch (err) {
        recordError('MutationObserver.observe', err);
      }
    }

    if (doc.readyState === 'loading') {
      registerDocumentReadyListeners(doc);
    }
    return Boolean(activeDomObserver);
  }

  function startObserver() {
    var doc = root.document;
    if (!doc) return;
    registerDocumentReadyListeners(doc);
    ensureDomObserverAttached();
  }

  // 周期探测异步加载的 voice_runtime / Kaiheila 对象（支持远程热更新切换）与 UI 自愈
  function startServiceProbe() {
    if (typeof root.setInterval !== 'function') return;
    var probeCount = 0;
    function probeOnce() {
      if (root.Kaiheila) hookKaiheilaObject(root.Kaiheila);
      hookHtmlMediaElementPlay();
      ensureDomObserverAttached();
      var doc = root.document;
      var scanRoot = doc && (doc.body || doc.documentElement);
      if (scanRoot) {
        scanAndMount(scanRoot);
      }
      var outOk = hookVoiceServiceOutput();
      var elOk = hookEnterLeaveSound();
      var capOk = hookAudioCapture();
      var busOk = hookHostEventBus();
      syncAccompanimentPeersFromState();
      return outOk && elOk && capOk && busOk;
    }

    var timer = root.setInterval(function () {
      probeCount++;
      var allOk = probeOnce();
      if (allOk && probeCount > 20) {
        root.clearInterval(timer);
        // 低频守护热更新重新挂载的 voiceService 与 UI 按钮
        root.setInterval(probeOnce, 2000);
      }
    }, 600);
  }

  startObserver();
  startServiceProbe();

  // =========================================================================
  // 6. 暴露控制接口与诊断视图
  // =========================================================================
  function ensureUiReady() {
    ensureDomObserverAttached();
    hookHtmlMediaElementPlay();
    if (root.Kaiheila) hookKaiheilaObject(root.Kaiheila);
    hookVoiceServiceOutput();
    hookEnterLeaveSound();
    hookAudioCapture();
    hookHostEventBus();
    syncAccompanimentPeersFromState();
    var doc = root.document;
    var scanRoot = doc && (doc.body || doc.documentElement);
    if (scanRoot) {
      scanAndMount(scanRoot);
    }
    return root.__KOOK_DB_VOLUME__.getDiagnostics();
  }

  function getDiagnosticsSnapshot() {
    var vs = getVoiceServiceSafe();
    var doc = root.document;
    var docRoot = doc && (doc.body || doc.documentElement);
    return {
      version: '1.2.0',
      hookedHostContext: Boolean(getAppHostContextSafe()),
      hookedKaiheila: Boolean(root.Kaiheila && root.Kaiheila.__kookDbCreateMediaHooked),
      hookedVoiceService: Boolean(vs && vs.output && vs.output.__kookDbOutputHooked),
      hookedEnterLeave: Boolean(vs && vs._enterLeaveSound && vs._enterLeaveSound.__kookDbEnterLeaveHooked),
      hookedAudioCapture: Boolean(vs && vs.audioCapture && vs.audioCapture.__kookDbAccompHooked),
      hookedMediaPlay: Boolean(mediaPlayHooked),
      observerAttached: Boolean(activeDomObserver && observedDocument === doc),
      styleInjected: Boolean(
        doc && (doc.head || doc.documentElement) && typeof doc.getElementById === 'function' && doc.getElementById(STYLE_ID)
      ),
      hasAudioControllerIcos: Boolean(
        docRoot && typeof docRoot.querySelector === 'function' && docRoot.querySelector('.audio-controller-icos')
      ),
      mappedConsumersCount: consumerToUid.size,
      activeMediaClientsCount: activeMediaClients.size,
      activePanelsCount: activePanelControllers.size,
      nativeAccompBadgesCount: activeNativeAccompControllers.size,
      accompanimentPeersCount: accompanimentPeers.size,
      mixerButtonMounted: Boolean(activeMixerButton && activeMixerButton.isConnected),
      rangeId: getActiveRange().id,
      lastError: lastRuntimeError,
    };
  }

  root.__KOOK_DB_VOLUME__ = {
    version: '1.2.0',
    initialized: true,
    math: MathCore,
    getRange: getActiveRange,
    setRange: function (id) {
      var r = setActiveRangeId(id);
      activePanelControllers.forEach(function (c) {
        if (c.isConnected()) c.render();
      });
      notifyMixerUi();
      return r;
    },
    getUserVolume: function (uid) {
      return getUserRecord(uid, getHostVoicePeerVolume(uid) ?? 100);
    },
    setUserVolume: function (uid, db, muted) {
      applyUserDbVolume(uid, db, Boolean(muted));
      notifyPanelsForUser(uid);
    },
    getMixerState: function () {
      return {
        enterLeave: getMixerChannel('enterLeave'),
        remoteAccomp: getMixerChannel('remoteAccomp'),
        accompanimentPeers: Array.from(accompanimentPeers),
      };
    },
    setEnterLeaveVolume: function (db, muted, enabled) {
      hookEnterLeaveSound();
      setMixerChannelAndApply('enterLeave', db, Boolean(muted), enabled);
    },
    setRemoteAccompVolume: function (db, muted, enabled) {
      hookHostEventBus();
      setMixerChannelAndApply('remoteAccomp', db, Boolean(muted), enabled);
    },
    setPeerAccompaniment: function (uid, active) {
      setPeerAccompanimentState(uid, active);
    },
    openMixerPanel: function () {
      return openMixerPopover(activeMixerButton);
    },
    closeMixerPanel: closeMixerPopover,
    toggleMixerPanel: function () {
      if (activeMixerPopover) {
        closeMixerPopover();
        return null;
      }
      return openMixerPopover(activeMixerButton);
    },
    resetAll: function () {
      resetAllStoredUsers();
      resetAllMixerChannels();
      applyEnterLeaveVolumeNow();
      applyRemoteAccompGainToAll();
      notifyPanelsForUser(null);
      notifyMixerUi();
    },
    ensureUiReady: ensureUiReady,
    scanNow: function () {
      ensureUiReady();
    },
    getDiagnostics: getDiagnosticsSnapshot,
  };
})(typeof window !== 'undefined' ? window : globalThis);
