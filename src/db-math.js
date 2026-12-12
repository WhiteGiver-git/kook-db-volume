(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.KookDbMath = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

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
    var rounded = Math.round(db * 10) / 10;
    return normalizeZero(rounded);
  }

  function getRangeById(id) {
    for (var i = 0; i < RANGE_PRESETS.length; i++) {
      if (RANGE_PRESETS[i].id === id) {
        return RANGE_PRESETS[i];
      }
    }
    return RANGE_PRESETS[0];
  }

  /**
   * 将 dB 转换为底层音频引擎线性振幅增益 (0.0 ~ 10.0)
   * @param {number} db
   * @param {boolean} [muted=false]
   * @returns {number}
   */
  function dbToGain(db, muted) {
    if (muted || !Number.isFinite(db) || db <= -100) {
      return 0;
    }
    return clamp(Math.pow(10, db / 20), 0, MAX_ENGINE_GAIN);
  }

  /**
   * 将线性振幅增益转换为 dB（精确到 0.1 dB）
   * @param {number} gain
   * @returns {number}
   */
  function gainToDb(gain) {
    if (!(gain > 0.00001)) {
      return -Infinity;
    }
    return roundDb(20 * Math.log10(gain));
  }

  /**
   * KOOK PcRtcBackend 实际增益换算：100% 以上部分被压缩为 0.25x
   * @param {number} pct
   * @returns {number}
   */
  function kookPercentToEffectiveGain(pct) {
    var num = Number(pct);
    if (!Number.isFinite(num) || num <= 0) {
      return 0;
    }
    return (Math.min(num, 100) + Math.max((num - 100) * 0.25, 0)) / 100;
  }

  /**
   * 将 KOOK 历史百分比音量无损迁移为初始 dB 值
   * @param {number} pct
   * @returns {number}
   */
  function kookPercentToInitialDb(pct) {
    return gainToDb(kookPercentToEffectiveGain(pct));
  }

  /**
   * 将线性增益映射回 KOOK 原生百分比 [0, 300]，用于保持 UI 静音图标与状态同步
   * @param {number} gain
   * @param {boolean} [muted=false]
   * @returns {number}
   */
  function gainToKookPercent(gain, muted) {
    if (muted || !Number.isFinite(gain) || gain <= 0) {
      return 0;
    }
    if (gain <= 1) {
      return Math.max(0.5, gain * 100);
    }
    return Math.min(300, 100 + (gain * 100 - 100) * 4);
  }

  /**
   * 将滑块归一化位置 ratio ∈ [0, 1] 转换为 { db, muted }
   * @param {number} ratio
   * @param {{ minDb: number, maxDb: number }} range
   * @param {boolean} [enableSnap=true]
   * @returns {{ db: number, muted: boolean }}
   */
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

  /**
   * 将 dB 与静音状态反向映射为滑块归一化位置 ratio ∈ [0, 1]
   * @param {number} db
   * @param {boolean} muted
   * @param {{ minDb: number, maxDb: number }} range
   * @returns {number}
   */
  function dbToRatio(db, muted, range) {
    if (muted || !Number.isFinite(db)) {
      return 0;
    }
    var activeRange = range || RANGE_PRESETS[0];
    var clamped = clamp(db, activeRange.minDb, activeRange.maxDb);
    var span = activeRange.maxDb - activeRange.minDb;
    var t = span > 0 ? (clamped - activeRange.minDb) / span : 0;
    return clamp(MUTE_DEADZONE + t * (1 - MUTE_DEADZONE), MUTE_DEADZONE, 1);
  }

  /**
   * 格式化 dB 文本显示
   * @param {number} db
   * @param {boolean} [muted=false]
   * @returns {string}
   */
  function formatDb(db, muted) {
    if (muted || !Number.isFinite(db)) {
      return '-∞ dB';
    }
    if (Math.abs(db) < 0.05) {
      return '0.0 dB';
    }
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
});
