/**
 * ============================================================================
 * PARAMIND OS — api.js
 * مخصّص لمنظومة PARAMIND OS (00_Router_API.gs / 14_Profile_Onboarding_Leave.gs)
 * وهو منفصل عمداً عن أداة الإرسال المستقلة (index.html).
 *
 * تنبيه أمني: يُخزَّن sessionToken في localStorage، لذا احرص دائماً في أي واجهة
 * تستخدم هذا الملف على تهريب كل النصوص القادمة من الخادم قبل عرضها داخل HTML.
 * ============================================================================
 */
(function (global) {
  'use strict';

  const CONFIG = {
    API_URL: 'https://script.google.com/macros/s/AKfycbxiIhJo_TdLs79UjlP9EgqajkXaoRcd6noCdwH6WI6xprl6nug3w3ssGBfd0oucs3e2/exec',
    TOKEN_KEY: 'pm_session_token',
    SCOPE_KEY: 'pm_user_scope',
    USER_META_KEY: 'pm_user_meta',
    CACHE_PREFIX: 'pm_swr_v1|',
    DEFAULT_TIMEOUT_MS: 25000,
    UPLOAD_TIMEOUT_MS: 90000,
    DEFAULT_TTL_MS: 60 * 1000,           // دقيقة واحدة: بيانات طازجة (تتخطى الشبكة)
    DEFAULT_MAX_STALE_MS: 30 * 60 * 1000 // 30 دقيقة: أقصى عمر للعرض الفوري قبل انتظار الشبكة
  };

  let onAuthExpiredHandler = null;
  let sessionEpoch = 0;
  const inFlightMap = new Map();

  // ---- أدوات مساعدة للمفاتيح والتجزئة والتخزين الآمن ----

  function sanitizePart(val) {
    return String(val || '').replace(/[|\s]+/g, '_').slice(0, 64);
  }

  function stableStringify(value) {
    if (value === null || value === undefined) return 'null';
    if (value instanceof Date) {
      return JSON.stringify(Number.isNaN(value.getTime()) ? null : value.toISOString());
    }
    const t = typeof value;
    if (t === 'number') {
      return Number.isFinite(value) ? JSON.stringify(value) : 'null';
    }
    if (t === 'function' || t === 'symbol') return 'null';
    if (t !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) {
      return '[' + value.map(stableStringify).join(',') + ']';
    }
    const keys = Object.keys(value)
      .filter(function (k) {
        const vt = typeof value[k];
        return value[k] !== undefined && vt !== 'function' && vt !== 'symbol';
      })
      .sort();
    return '{' + keys.map(function (k) {
      return JSON.stringify(k) + ':' + stableStringify(value[k]);
    }).join(',') + '}';
  }

  function fnv1aHash(str) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
  }

  function getToken() {
    try { return localStorage.getItem(CONFIG.TOKEN_KEY) || ''; } catch (e) { return ''; }
  }

  function getUserScope() {
    try { return localStorage.getItem(CONFIG.SCOPE_KEY) || 'ANON'; } catch (e) { return 'ANON'; }
  }

  function computeScopeFromUser(user) {
    if (!user || typeof user !== 'object') return 'ANON';
    const uid = sanitizePart(String(user.uid || '').toUpperCase());
    const role = sanitizePart(String(user.role || '').toUpperCase());
    return uid ? (uid + ':' + role) : 'ANON';
  }

  function buildCacheKey(scope, action, payload) {
    const cleanScope = sanitizePart(scope || 'ANON');
    const cleanAction = sanitizePart(action);
    const sig = fnv1aHash(stableStringify(payload || {}));
    return CONFIG.CACHE_PREFIX + cleanScope + '|' + cleanAction + '|' + sig;
  }

  function readCacheEntry(key, expectedScope) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const entry = JSON.parse(raw);
      if (!entry || typeof entry !== 'object' || typeof entry.ts !== 'number') {
        localStorage.removeItem(key);
        return null;
      }
      if (expectedScope && entry.scope !== expectedScope) {
        return null;
      }
      return entry;
    } catch (e) {
      try { localStorage.removeItem(key); } catch (e2) {}
      return null;
    }
  }

  function evictOldestCacheEntries(countToRemove) {
    const items = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || k.indexOf(CONFIG.CACHE_PREFIX) !== 0) continue;
        try {
          const parsed = JSON.parse(localStorage.getItem(k) || 'null');
          items.push({ key: k, ts: parsed && typeof parsed.ts === 'number' ? parsed.ts : 0 });
        } catch (e) {
          items.push({ key: k, ts: 0 });
        }
      }
      items.sort(function (a, b) { return a.ts - b.ts; });
      const limit = Math.min(countToRemove, items.length);
      for (let j = 0; j < limit; j++) {
        localStorage.removeItem(items[j].key);
      }
      return limit;
    } catch (e) {
      return 0;
    }
  }

  function writeCacheEntry(key, scope, action, data) {
    const serialized = JSON.stringify({
      ts: Date.now(),
      scope: scope,
      action: action,
      hash: fnv1aHash(stableStringify(data)),
      data: data
    });

    try {
      localStorage.setItem(key, serialized);
      return true;
    } catch (err) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const removed = evictOldestCacheEntries(5 + attempt * 5);
        if (removed === 0) break;
        try {
          localStorage.setItem(key, serialized);
          return true;
        } catch (e2) {}
      }
      return false;
    }
  }

  // ---- إدارة الجلسة والكاش ----

  function clearAllCache() {
    try {
      const keysToDelete = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.indexOf(CONFIG.CACHE_PREFIX) === 0) keysToDelete.push(k);
      }
      keysToDelete.forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) {}
  }

  function setSession(token, user) {
    sessionEpoch++;
    inFlightMap.clear();
    const prevScope = getUserScope();
    const nextScope = computeScopeFromUser(user);

    if (prevScope !== nextScope) {
      clearAllCache();
    }

    try {
      if (token) localStorage.setItem(CONFIG.TOKEN_KEY, String(token));
      localStorage.setItem(CONFIG.SCOPE_KEY, nextScope);
      if (user) {
        localStorage.setItem(CONFIG.USER_META_KEY, JSON.stringify({
          uid: user.uid || '',
          fullName: user.fullName || '',
          role: user.role || '',
          department: user.department || ''
        }));
      }
    } catch (e) {}
  }

  function clearSession() {
    sessionEpoch++;
    inFlightMap.clear();
    try {
      localStorage.removeItem(CONFIG.TOKEN_KEY);
      localStorage.removeItem(CONFIG.SCOPE_KEY);
      localStorage.removeItem(CONFIG.USER_META_KEY);
    } catch (e) {}
    clearAllCache();
  }

  function invalidate(actions) {
    const scope = sanitizePart(getUserScope());
    const list = Array.isArray(actions) ? actions : [actions];
    const prefixes = list
      .filter(Boolean)
      .map(function (act) {
        return CONFIG.CACHE_PREFIX + scope + '|' + sanitizePart(act) + '|';
      });

    if (prefixes.length === 0) return;

    try {
      const keysToDelete = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k) continue;
        for (let j = 0; j < prefixes.length; j++) {
          if (k.indexOf(prefixes[j]) === 0) {
            keysToDelete.push(k);
            break;
          }
        }
      }
      keysToDelete.forEach(function (k) { localStorage.removeItem(k); });
    } catch (e) {}
  }

  // ---- الطلب الأساسي إلى Apps Script ----

  async function request(action, payload, options) {
    const opts = options || {};
    const bodyPayload = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : {};
    const timeoutMs = opts.timeoutMs || CONFIG.DEFAULT_TIMEOUT_MS;
    const reqEpoch = sessionEpoch;
    const token = opts.skipAuth ? '' : getToken();

    const dedupeKey = opts.dedupe ? (buildCacheKey(getUserScope(), action, bodyPayload) + '|REQ') : '';
    if (dedupeKey && inFlightMap.has(dedupeKey)) {
      return inFlightMap.get(dedupeKey);
    }

    const runner = (async function () {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(function () { controller.abort(); }, timeoutMs) : null;

      try {
        const res = await fetch(CONFIG.API_URL, {
          method: 'POST',
          redirect: 'follow',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({
            action: action,
            payload: bodyPayload,
            sessionToken: token
          }),
          signal: controller ? controller.signal : undefined
        });

        const rawText = await res.text();
        let data;
        try {
          data = JSON.parse(rawText);
        } catch (parseErr) {
          throw new Error('استجابة الخادم غير صالحة (تحقق من نشر Web App وعدم وجود خطأ في السكربت).');
        }

        if (!data || typeof data !== 'object') {
          throw new Error('استجابة فارغة من الخادم.');
        }

        if (data.ok === false) {
          if (data.code === 'AUTH_EXPIRED' && reqEpoch === sessionEpoch) {
            clearSession();
            if (typeof onAuthExpiredHandler === 'function') {
              try { onAuthExpiredHandler(data); } catch (cbErr) {}
            }
          }
          const apiErr = new Error(data.error || 'تعذر تنفيذ الطلب.');
          apiErr.code = data.code || 'REQUEST_ERROR';
          apiErr.requestId = data.requestId || '';
          throw apiErr;
        }

        return data;
      } catch (err) {
        if (err && err.name === 'AbortError') {
          const timeoutErr = new Error('انتهت مهلة الاتصال بالخادم، حاول مجدداً.');
          timeoutErr.code = 'TIMEOUT';
          throw timeoutErr;
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
        if (dedupeKey) inFlightMap.delete(dedupeKey);
      }
    })();

    if (dedupeKey) inFlightMap.set(dedupeKey, runner);
    return runner;
  }

  // ---- Stale-While-Revalidate (SWR) ----

  async function swr(action, payload, options) {
    const opts = options || {};
    const ttlMs = typeof opts.ttlMs === 'number' ? opts.ttlMs : CONFIG.DEFAULT_TTL_MS;
    const maxStaleMs = typeof opts.maxStaleMs === 'number' ? opts.maxStaleMs : CONFIG.DEFAULT_MAX_STALE_MS;
    const forceRefresh = Boolean(opts.forceRefresh);
    const onData = typeof opts.onData === 'function' ? opts.onData : null;
    const onError = typeof opts.onError === 'function' ? opts.onError : null;

    const reqEpoch = sessionEpoch;
    const scope = getUserScope();
    const cacheKey = buildCacheKey(scope, action, payload);
    const cached = readCacheEntry(cacheKey, scope);
    const ageMs = cached ? (Date.now() - cached.ts) : Infinity;
    const hasUsableCache = Boolean(cached && ageMs <= maxStaleMs);
    const isFresh = Boolean(hasUsableCache && ageMs <= ttlMs);

    if (hasUsableCache && onData) {
      onData(cached.data, {
        source: 'cache',
        isStale: !isFresh,
        ageMs: ageMs,
        updated: false
      });
    }

    if (isFresh && !forceRefresh && !opts.revalidateIfFresh) {
      return {
        data: cached.data,
        source: 'cache',
        fromCache: true,
        refreshPromise: Promise.resolve(cached.data)
      };
    }

    const refreshPromise = request(action, payload, {
      dedupe: true,
      timeoutMs: opts.timeoutMs
    }).then(function (freshData) {
      if (reqEpoch !== sessionEpoch || getUserScope() !== scope) {
        return freshData;
      }

      const nextHash = fnv1aHash(stableStringify(freshData));
      const changed = !cached || cached.hash !== nextHash;
      writeCacheEntry(cacheKey, scope, action, freshData);

      if (onData && (changed || !hasUsableCache)) {
        onData(freshData, {
          source: 'network',
          isStale: false,
          ageMs: 0,
          updated: changed
        });
      }
      return freshData;
    }).catch(function (err) {
      if (onError) {
        try { onError(err); } catch (e) {}
      }
      if (hasUsableCache) {
        return cached.data;
      }
      throw err;
    });

    if (hasUsableCache) {
      return {
        data: cached.data,
        source: 'cache',
        fromCache: true,
        refreshPromise: refreshPromise
      };
    }

    const networkData = await refreshPromise;
    return {
      data: networkData,
      source: 'network',
      fromCache: false,
      refreshPromise: Promise.resolve(networkData)
    };
  }

  // ---- دوال جاهزة مطابقة لـ 00_Router_API.gs ----

  const actions = {
    ping: function () {
      return request('ping', {}, { skipAuth: true });
    },

    login: async function (credentials) {
      clearSession();
      const res = await request('login', credentials, { skipAuth: true });
      if (res && res.sessionToken) {
        setSession(res.sessionToken, res.user || null);
      }
      return res;
    },

    logout: async function () {
      try {
        await request('logout', {});
      } catch (e) {
      } finally {
        clearSession();
      }
    },

    // --- الملف الشخصي والإجازة (14) ---
    getMyDashboard: function (opts) {
      return swr('getMyDashboard', {}, Object.assign({ ttlMs: 45000, maxStaleMs: 30 * 60000 }, opts));
    },

    changeUserCredentials: async function (payload) {
      const res = await request('changeUserCredentials', payload);
      if (res && res.sessionToken) {
        let meta = res.user || null;
        if (!meta) {
          try { meta = JSON.parse(localStorage.getItem(CONFIG.USER_META_KEY) || 'null'); } catch (e) {}
        }
        setSession(res.sessionToken, meta);
      }
      invalidate(['getMyDashboard']);
      return res;
    },

    updateOnboardingChecklist: async function (stepKey, isDone) {
      const res = await request('updateOnboardingChecklist', { stepKey: stepKey, isDone: isDone });
      invalidate(['getMyDashboard']);
      return res;
    },

    toggleLeaveFreezeMode: async function (payload) {
      const res = await request('toggleLeaveFreezeMode', payload);
      invalidate(['getMyDashboard', 'getMeetingsDashboard']);
      return res;
    },

    // --- الاجتماعات والحضور (21) ---
    getMeetingsDashboard: function (opts) {
      return swr('getMeetingsDashboard', {}, Object.assign({ ttlMs: 60000, maxStaleMs: 30 * 60000 }, opts));
    },

    createMeeting: async function (payload) {
      const res = await request('createMeeting', payload);
      invalidate(['getMeetingsDashboard', 'getMyDashboard']);
      return res;
    },

    recordMeetingAttendance: async function (payload) {
      const res = await request('recordMeetingAttendance', payload);
      invalidate(['getMeetingsDashboard', 'getMyDashboard']);
      return res;
    },

    deleteMeetingSoft: async function (meetingId) {
      const res = await request('deleteMeetingSoft', { meetingId: meetingId });
      invalidate(['getMeetingsDashboard', 'getMyDashboard']);
      return res;
    },

    // --- الأرشيف وملف الورشة (22) ---
    getSmartArchive: function (filters, opts) {
      return swr('getSmartArchive', filters || {}, Object.assign({ ttlMs: 90000, maxStaleMs: 30 * 60000 }, opts));
    },

    saveArchiveAsset: async function (payload) {
      const isUpload = Boolean(payload && payload.fileBase64);
      const res = await request('saveArchiveAsset', payload, {
        timeoutMs: isUpload ? CONFIG.UPLOAD_TIMEOUT_MS : CONFIG.DEFAULT_TIMEOUT_MS
      });
      invalidate(['getSmartArchive', 'getWorkshopCompleteDossier']);
      return res;
    },

    getWorkshopCompleteDossier: function (wsId, opts) {
      return swr('getWorkshopCompleteDossier', { wsId: String(wsId || '').trim().toUpperCase() },
        Object.assign({ ttlMs: 60000, maxStaleMs: 30 * 60000 }, opts));
    },

    getComplaintsAndIdeas: function (filters, opts) {
      return swr('getComplaintsAndIdeas', filters || {}, Object.assign({ ttlMs: 60000, maxStaleMs: 15 * 60000 }, opts));
    }
  };

  global.ParamindAPI = {
    configure: function (overrides) {
      if (overrides && typeof overrides === 'object') {
        if (typeof overrides.API_URL === 'string' && overrides.API_URL.trim()) {
          CONFIG.API_URL = overrides.API_URL.trim();
        }
        if (typeof overrides.DEFAULT_TTL_MS === 'number') CONFIG.DEFAULT_TTL_MS = overrides.DEFAULT_TTL_MS;
        if (typeof overrides.DEFAULT_MAX_STALE_MS === 'number') CONFIG.DEFAULT_MAX_STALE_MS = overrides.DEFAULT_MAX_STALE_MS;
      }
    },
    setAuthExpiredHandler: function (fn) {
      onAuthExpiredHandler = typeof fn === 'function' ? fn : null;
    },
    getToken: getToken,
    setSession: setSession,
    clearSession: clearSession,
    clearAllCache: clearAllCache,
    invalidate: invalidate,
    request: request,
    swr: swr,
    actions: actions
  };
})(window);