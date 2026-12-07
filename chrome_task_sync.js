/* Tier 1 Chrome Profile Sync coordinator for the background service worker. */
const AuroraChromeTaskSync = (() => {
  "use strict";

  const Storage = globalThis.AuroraStorage;
  const Engine = globalThis.AuroraSyncEngine;

  const ALARM_DAILY = "aurora_chrome_task_sync";
  const ALARM_DEBOUNCE = "aurora_sync_debounce";
  const ALARM_RETRY = "aurora_sync_retry";

  const STATUS_KEY = "aurora_chrome_task_sync_status";
  const RATE_STATE_KEY = "aurora_sync_rate_state";
  const TIMER_STATE_KEY = "aurora_timer_state";

  const DEBOUNCE_MS = 2500;
  const DEBOUNCE_ALARM_MS = 30000;
  const FINGERPRINT_TTL_MS = 30000;
  const MAX_OPS_PER_MIN = 100;
  const MAX_OPS_PER_HOUR = 1500;
  const BASE_RETRY_MS = 30000;
  const RATE_LIMIT_RETRY_MS = 65000;
  const MAX_RETRY_MS = 30 * 60 * 1000;
  const MANIFEST_HEARTBEAT_MS = 60 * 60 * 1000;

  let pending = Promise.resolve();
  let debounceTimer = null;
  let isFlushing = false;
  const ownWriteFingerprints = new Map();

  function enqueue(work) {
    const result = pending.then(work);
    pending = result.catch(() => {});
    return result;
  }

  function isAuroraSyncKey(key) {
    return typeof key === "string" && key.startsWith("au_");
  }

  function baseKeyFromSyncKey(key) {
    const match = /^(.+)_c\d+$/.exec(key);
    return match ? match[1] : key;
  }

  function pruneFingerprints(now = Date.now()) {
    for (const [key, entry] of ownWriteFingerprints.entries()) {
      if (!entry || entry.expiresAt <= now) {
        ownWriteFingerprints.delete(key);
      }
    }
  }

  function recordOwnWrites(updates, removals) {
    const expiresAt = Date.now() + FINGERPRINT_TTL_MS;
    if (updates && typeof updates === "object") {
      for (const [key, val] of Object.entries(updates)) {
        const cid = typeof val?.cid === "string" && val.cid ? val.cid : "";
        const gen = typeof val?._gen === "string" && val._gen ? val._gen : "";
        ownWriteFingerprints.set(key, {
          changeId: cid,
          gen,
          valueJson: !cid && !gen ? JSON.stringify(val) : "",
          deleted: false,
          expiresAt
        });
      }
    }
    if (Array.isArray(removals)) {
      for (let i = 0; i < removals.length; i++) {
        ownWriteFingerprints.set(removals[i], {
          changeId: "",
          gen: "",
          valueJson: "",
          deleted: true,
          expiresAt
        });
      }
    }
  }

  function matchesOwnFingerprint(key, change) {
    const fp = ownWriteFingerprints.get(key);
    if (!fp) return false;
    const newVal = change?.newValue;
    if (newVal === undefined) {
      return fp.deleted === true;
    }
    if (fp.deleted) return false;
    if (fp.changeId && newVal?.cid === fp.changeId) return true;
    if (fp.gen && newVal?._gen === fp.gen) return true;
    if (fp.changeId && typeof newVal?._gen === "string" && fp.changeId.startsWith(newVal._gen)) return true;
    if (fp.valueJson) {
      try {
        return JSON.stringify(newVal) === fp.valueJson;
      } catch (_) {
        return false;
      }
    }
    return false;
  }

  async function readRateState(now = Date.now()) {
    const res = await chrome.storage.local.get(RATE_STATE_KEY);
    const raw = res[RATE_STATE_KEY];
    const minCutoff = now - 60 * 1000;
    const hourCutoff = now - 60 * 60 * 1000;
    const minuteWindowOps = Array.isArray(raw?.minuteWindowOps)
      ? raw.minuteWindowOps.filter((ts) => Number.isFinite(ts) && ts > minCutoff)
      : [];
    const hourWindowOps = Array.isArray(raw?.hourWindowOps)
      ? raw.hourWindowOps.filter((ts) => Number.isFinite(ts) && ts > hourCutoff)
      : [];
    return {
      minuteWindowOps,
      hourWindowOps,
      retryCount: Number.isFinite(raw?.retryCount) ? Math.max(0, raw.retryCount) : 0,
      nextRetryAt: Number.isFinite(raw?.nextRetryAt) ? raw.nextRetryAt : 0
    };
  }

  async function writeRateState(state) {
    await chrome.storage.local.set({ [RATE_STATE_KEY]: state });
  }

  async function checkRateBudget(now = Date.now()) {
    const state = await readRateState(now);
    if (state.nextRetryAt > now) {
      return { allowed: false, waitUntil: state.nextRetryAt, reason: "backoff", state };
    }
    if (state.minuteWindowOps.length >= MAX_OPS_PER_MIN) {
      const oldest = state.minuteWindowOps[0];
      const waitUntil = Math.max(now + BASE_RETRY_MS, oldest + 60 * 1000 + 500);
      return { allowed: false, waitUntil, reason: "minute_rate_limit", state };
    }
    if (state.hourWindowOps.length >= MAX_OPS_PER_HOUR) {
      const oldest = state.hourWindowOps[0];
      const waitUntil = Math.max(now + BASE_RETRY_MS, oldest + 60 * 60 * 1000 + 500);
      return { allowed: false, waitUntil, reason: "hour_rate_limit", state };
    }
    return { allowed: true, state };
  }

  async function recordWriteOps(opCount = 1, now = Date.now()) {
    const state = await readRateState(now);
    for (let i = 0; i < opCount; i++) {
      state.minuteWindowOps.push(now);
      state.hourWindowOps.push(now);
    }
    state.retryCount = 0;
    state.nextRetryAt = 0;
    await writeRateState(state);
  }

  async function scheduleBackoffRetry(error, now = Date.now()) {
    const state = await readRateState(now);
    const retryCount = state.retryCount + 1;
    const msg = String(error?.message || error || "");
    const isRateErr = /MAX_WRITE_OPERATIONS|rate/i.test(msg);
    const isQuotaErr = /QUOTA_BYTES/i.test(msg);
    const floorMs = isRateErr ? RATE_LIMIT_RETRY_MS : BASE_RETRY_MS;
    const expMs = BASE_RETRY_MS * Math.pow(2, Math.min(10, retryCount - 1));
    const jitter = Math.floor(Math.random() * 5000);
    const delayMs = Math.min(MAX_RETRY_MS, Math.max(floorMs, expMs)) + jitter;
    const retryAt = now + delayMs;

    await writeRateState({
      ...state,
      retryCount,
      nextRetryAt: retryAt
    });
    await chrome.alarms.create(ALARM_RETRY, { when: retryAt }).catch(() => {});

    return {
      retryAt,
      retryCount,
      errorCode: isRateErr ? "RATE_LIMIT" : (isQuotaErr ? "QUOTA_EXCEEDED" : "SYNC_ERROR"),
      errorMessage: msg
    };
  }

  async function getSyncMode() {
    const mode = await Storage.getPreference(Storage.SYNC_MODE_PREF, undefined);
    if (mode === "chrome_sync" || mode === "google_drive" || mode === "off") return mode;
    const legacy = await Storage.getPreference(Storage.TASK_SYNC_PREF, undefined);
    if (legacy === true) return "chrome_sync";
    return "off";
  }

  async function getProfileAccountId() {
    if (!chrome.identity?.getProfileUserInfo) return "";
    try {
      const info = await chrome.identity.getProfileUserInfo({ accountStatus: "ANY" });
      return String(info?.id || info?.email || "").trim();
    } catch (_) {
      return "";
    }
  }

  async function report(status) {
    const old = (await chrome.storage.local.get(STATUS_KEY))[STATUS_KEY];
    if (JSON.stringify(old) !== JSON.stringify(status)) {
      await chrome.storage.local.set({ [STATUS_KEY]: status });
    }
    return status;
  }

  function nextDailySync(now = new Date()) {
    const next = new Date(now);
    next.setHours(2, 0, 0, 0);
    if (next <= now) {
      next.setDate(next.getDate() + 1);
      next.setHours(2, 0, 0, 0);
    }
    return next.getTime();
  }

  async function ensureDailyAlarm(reschedule = false) {
    const alarm = await chrome.alarms.get(ALARM_DAILY);
    const when = nextDailySync();
    if (reschedule || !alarm || alarm.periodInMinutes != null || alarm.scheduledTime !== when) {
      await chrome.alarms.create(ALARM_DAILY, { when });
    }
  }

  async function clearSyncAlarms() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    await Promise.all([
      chrome.alarms.clear(ALARM_DAILY).catch(() => {}),
      chrome.alarms.clear(ALARM_DEBOUNCE).catch(() => {}),
      chrome.alarms.clear(ALARM_RETRY).catch(() => {})
    ]);
  }

  async function broadcastChangesToUI(applyResult) {
    if (!applyResult?.changed || !Array.isArray(applyResult.changedStores) || applyResult.changedStores.length === 0) {
      return;
    }
    const store = applyResult.changedStores.length === 1 ? applyResult.changedStores[0] : "all";
    Storage.broadcastSync("DATA_CHANGED", { store, changedStores: applyResult.changedStores });
    try {
      await chrome.runtime.sendMessage({
        type: "DATA_CHANGED",
        store,
        changedStores: applyResult.changedStores
      });
    } catch (_) {
      // No open UI listener; BroadcastChannel / storage remains authoritative.
    }
  }

  async function handleRemoteTaskDeletes(deletedTaskIds) {
    if (!Array.isArray(deletedTaskIds) || deletedTaskIds.length === 0) return;
    const res = await chrome.storage.local.get(TIMER_STATE_KEY);
    const timerState = res[TIMER_STATE_KEY];
    if (!timerState || timerState.activeTaskId == null) return;
    const activeIdStr = String(timerState.activeTaskId);
    const wasDeleted = deletedTaskIds.some((id) => id != null && String(id) === activeIdStr);
    if (wasDeleted && globalThis.AuroraTimerControl?.reset) {
      await globalThis.AuroraTimerControl.reset({ clearTask: true });
    }
  }

  async function syncNow(options = {}) {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    await chrome.alarms.clear(ALARM_DEBOUNCE).catch(() => {});

    const mode = await getSyncMode();
    if (mode !== "chrome_sync") {
      await clearSyncAlarms();
      return mode === "google_drive"
        ? { enabled: true, mode: "google_drive" }
        : report({ enabled: false, mode: "off" });
    }

    await ensureDailyAlarm(false);

    const nowMs = Date.now();
    try {
      await Storage.pruneExpiredTombstones(nowMs);

      const dirtyBefore = await Storage.getDirtySyncRecords();
      const dirtyEntityKeys = new Set(dirtyBefore.map((r) => r.entityKey).filter(Boolean));

      const [snapshot, currentAccountId, storedAccountId] = await Promise.all([
        chrome.storage.sync.get(null),
        getProfileAccountId(),
        Storage.getPreference(Storage.SYNC_ACCOUNT_ID_PREF, "")
      ]);
      const auRaw = {};
      let nonAuroraBytes = 0;
      let nonAuroraCount = 0;

      for (const [key, val] of Object.entries(snapshot || {})) {
        if (isAuroraSyncKey(key)) {
          auRaw[key] = val;
        } else {
          nonAuroraCount += 1;
          nonAuroraBytes += Engine.entryBytes(key, val);
        }
      }

      const { records: rawRecords, incompleteKeys } = Engine.reassembleChunks(auRaw);
      const incompleteSet = new Set(incompleteKeys || []);

      const decompressedRecords = {};
      for (const [key, val] of Object.entries(rawRecords)) {
        try {
          decompressedRecords[key] = await Engine.decompressPayload(val);
        } catch (err) {
          console.warn(`Aurora Chrome Sync: could not decompress ${key}:`, err);
        }
      }

      const manifestKey = Engine.KEY_PREFIXES.manifest;
      const remoteAccountId = String(decompressedRecords[manifestKey]?.accountId || "").trim();
      const normalizedStoredId = String(storedAccountId || "").trim();

      if (!options.ignoreAccountMismatch && currentAccountId) {
        const localMismatch = normalizedStoredId && normalizedStoredId !== currentAccountId;
        const remoteMismatch = remoteAccountId && remoteAccountId !== currentAccountId;
        if (localMismatch || remoteMismatch) {
          return report({
            enabled: true,
            mode: "chrome_sync",
            failed: true,
            accountMismatch: true,
            errorCode: "ACCOUNT_MISMATCH",
            currentAccountId,
            remoteAccountId: remoteAccountId || normalizedStoredId,
            errorMessage: "Chrome profile Google account changed. Choose Merge, Keep Local, or Replace Local in Settings."
          });
        }
      }

      if (currentAccountId && normalizedStoredId !== currentAccountId) {
        await Storage.savePreference(Storage.SYNC_ACCOUNT_ID_PREF, currentAccountId);
      }

      const applyResult = await Storage.applyRemoteSyncBundle(decompressedRecords, { nowMs });
      if (applyResult.deletedTaskIds?.length > 0) {
        await handleRemoteTaskDeletes(applyResult.deletedTaskIds);
      }
      await broadcastChangesToUI(applyResult);

      const existingDevices = decompressedRecords[manifestKey]?.devices;
      const built = await Storage.buildSyncEntries({
        nowMs,
        existingDevices,
        accountId: currentAccountId || normalizedStoredId
      });

      const preparedEntries = [];
      const entryMetaByKey = new Map();
      for (let i = 0; i < built.entries.length; i++) {
        const entry = built.entries[i];
        const compressedValue = entry.key === manifestKey
          ? entry.value
          : await Engine.compressPayload(entry.value);
        preparedEntries.push({
          ...entry,
          value: compressedValue
        });
        entryMetaByKey.set(entry.key, {
          entityKey: entry.entityKey || "",
          cid: entry.changeId || ""
        });
      }

      const rawQuota = Math.min(Engine.SYNC_BUDGET, chrome.storage.sync.QUOTA_BYTES ?? 102400);
      const effectiveBudget = Math.max(0, rawQuota - nonAuroraBytes);
      const rawMaxItems = chrome.storage.sync.MAX_ITEMS ?? 512;
      const effectiveMaxItems = Math.max(0, rawMaxItems - nonAuroraCount);

      const packResult = Engine.packForSyncBudget(preparedEntries, {
        budget: effectiveBudget,
        maxItems: effectiveMaxItems,
        chunk: true
      });

      const packedMap = packResult.packedMap || {};
      const evictedSet = new Set(packResult.evictedKeys || []);
      const evictedEntityKeys = new Set();
      for (const evictedKey of evictedSet) {
        const meta = entryMetaByKey.get(evictedKey);
        if (meta?.entityKey) evictedEntityKeys.add(meta.entityKey);
      }

      const updates = {};
      let hasNonManifestUpdates = false;
      for (const [key, val] of Object.entries(packedMap)) {
        if (key === manifestKey) continue;
        const baseKey = baseKeyFromSyncKey(key);
        const meta = entryMetaByKey.get(baseKey);

        if (incompleteSet.has(baseKey) && !(meta?.entityKey && dirtyEntityKeys.has(meta.entityKey))) {
          continue;
        }

        const prevRaw = auRaw[key];
        if (!prevRaw) {
          updates[key] = val;
          hasNonManifestUpdates = true;
          continue;
        }

        if (JSON.stringify(val) === JSON.stringify(prevRaw)) {
          continue;
        }

        if (meta?.entityKey && dirtyEntityKeys.has(meta.entityKey)) {
          updates[key] = val;
          hasNonManifestUpdates = true;
          continue;
        }

        const remoteCid = rawRecords[baseKey]?.cid || "";
        if (!meta?.cid || remoteCid !== meta.cid) {
          updates[key] = val;
          hasNonManifestUpdates = true;
        }
      }

      const removals = [];
      for (const existingKey of Object.keys(auRaw)) {
        if (Object.prototype.hasOwnProperty.call(packedMap, existingKey)) continue;
        const baseKey = baseKeyFromSyncKey(existingKey);
        if (incompleteSet.has(baseKey) && !updates[baseKey]) continue;
        removals.push(existingKey);
      }

      if (packedMap[manifestKey]) {
        const prevManifest = auRaw[manifestKey];
        const lastDeviceSeen = Number(prevManifest?.devices?.[built.deviceId]) || 0;
        if (!prevManifest || hasNonManifestUpdates || removals.length > 0 || (nowMs - lastDeviceSeen > MANIFEST_HEARTBEAT_MS)) {
          updates[manifestKey] = packedMap[manifestKey];
        }
      }

      const updateCount = Object.keys(updates).length;
      if (updateCount > 0 || removals.length > 0) {
        const budgetCheck = await checkRateBudget(nowMs);
        if (!budgetCheck.allowed) {
          await chrome.alarms.create(ALARM_RETRY, { when: budgetCheck.waitUntil }).catch(() => {});
          const currentBytes = chrome.storage.sync.getBytesInUse
            ? await chrome.storage.sync.getBytesInUse(null)
            : (packResult.totalBytes + nonAuroraBytes);
          return report({
            enabled: true,
            mode: "chrome_sync",
            failed: true,
            errorCode: budgetCheck.reason,
            retryAt: budgetCheck.waitUntil,
            bytes: currentBytes,
            quota: rawQuota,
            itemCount: packResult.itemCount,
            skipped: packResult.evictedKeys.length,
            skippedActiveCount: packResult.skippedActiveCount,
            quotaExceeded: packResult.quotaExceeded,
            clockSkewDetected: applyResult.clockSkewDetected
          });
        }

        isFlushing = true;
        recordOwnWrites(updates, removals);
        try {
          let ops = 0;
          if (updateCount > 0) {
            await chrome.storage.sync.set(updates);
            ops += 1;
          }
          if (removals.length > 0) {
            await chrome.storage.sync.remove(removals);
            ops += 1;
          }
          await recordWriteOps(ops, nowMs);
          await chrome.alarms.clear(ALARM_RETRY).catch(() => {});
        } catch (writeErr) {
          const retryInfo = await scheduleBackoffRetry(writeErr, nowMs);
          const currentBytes = chrome.storage.sync.getBytesInUse
            ? await chrome.storage.sync.getBytesInUse(null).catch(() => packResult.totalBytes)
            : packResult.totalBytes;
          return report({
            enabled: true,
            mode: "chrome_sync",
            failed: true,
            ...retryInfo,
            bytes: currentBytes,
            quota: rawQuota,
            itemCount: packResult.itemCount,
            skipped: packResult.evictedKeys.length,
            skippedActiveCount: packResult.skippedActiveCount,
            quotaExceeded: packResult.quotaExceeded,
            clockSkewDetected: applyResult.clockSkewDetected
          });
        } finally {
          isFlushing = false;
        }
      }

      const syncedDirtyKeys = (built.dirtyKeys || []).filter((d) => !evictedEntityKeys.has(d.entityKey));
      if (syncedDirtyKeys.length > 0) {
        await Storage.markSyncEntriesSynced(syncedDirtyKeys);
      }

      const bytes = chrome.storage.sync.getBytesInUse
        ? await chrome.storage.sync.getBytesInUse(null)
        : (packResult.totalBytes + nonAuroraBytes);

      return report({
        enabled: true,
        mode: "chrome_sync",
        failed: false,
        lastSyncAt: nowMs,
        bytes,
        quota: rawQuota,
        itemCount: packResult.itemCount,
        skipped: packResult.evictedKeys.length,
        skippedActiveCount: packResult.skippedActiveCount,
        quotaExceeded: packResult.quotaExceeded,
        clockSkewDetected: applyResult.clockSkewDetected,
        incompleteCount: incompleteSet.size
      });
    } catch (error) {
      console.warn("Aurora Chrome Sync could not finish:", error);
      const retryInfo = await scheduleBackoffRetry(error, nowMs).catch(() => ({
        errorCode: "SYNC_ERROR",
        errorMessage: error?.message || String(error)
      }));
      return report({
        enabled: true,
        mode: "chrome_sync",
        failed: true,
        ...retryInfo
      });
    }
  }

  async function scheduleDebouncedSync() {
    const mode = await getSyncMode();
    if (mode !== "chrome_sync") {
      return { enabled: false, mode: "off", queued: false };
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void enqueue(() => syncNow()).catch(console.warn);
    }, DEBOUNCE_MS);
    await chrome.alarms.create(ALARM_DEBOUNCE, { when: Date.now() + DEBOUNCE_ALARM_MS }).catch(() => {});
    return { enabled: true, mode: "chrome_sync", queued: true };
  }

  async function start(reschedule = false) {
    const mode = await getSyncMode();
    if (mode !== "chrome_sync") {
      await clearSyncAlarms();
      return report({ enabled: false, mode: "off" });
    }
    await ensureDailyAlarm(reschedule);
    return syncNow();
  }

  async function setMode(payload) {
    const rawMode = typeof payload === "string"
      ? payload
      : (payload?.mode ?? (payload?.enabled === true ? "chrome_sync" : "off"));
    const nextMode = (rawMode === "chrome_sync" || rawMode === "google_drive") ? rawMode : "off";

    await Storage.putBatch("preferences", [
      { key: Storage.SYNC_MODE_PREF, value: nextMode },
      { key: Storage.TASK_SYNC_PREF, value: nextMode === "chrome_sync" }
    ]);
    Storage.broadcastDataChanged("preferences");

    if (nextMode === "chrome_sync") {
      if (typeof globalThis.AuroraDriveSync?.clearAlarms === "function") {
        await globalThis.AuroraDriveSync.clearAlarms();
      }
      return enqueue(() => start(true));
    }
    await clearSyncAlarms();
    if (nextMode === "google_drive" && typeof globalThis.AuroraDriveSync?.syncNow === "function") {
      return globalThis.AuroraDriveSync.syncNow();
    }
    return report({ enabled: false, mode: "off" });
  }

  async function resolveAccountMismatch(resolution = "merge") {
    return enqueue(async () => {
      const currentAccountId = await getProfileAccountId();
      await Storage.savePreference(Storage.SYNC_ACCOUNT_ID_PREF, currentAccountId);

      if (resolution === "keep_local") {
        await wipeCloud();
        return syncNow({ ignoreAccountMismatch: true });
      }

      if (resolution === "replace_local") {
        const db = await Storage.openDB();
        await new Promise((resolve, reject) => {
          const stores = ["tasks", "goals", "habits", "routines", "journal", "syncState"];
          const tx = db.transaction(stores, "readwrite");
          stores.forEach((name) => tx.objectStore(name).clear());
          tx.oncomplete = () => resolve();
          tx.onerror = (e) => reject(e.target.error || tx.error);
        });
        Storage.broadcastSync("DATA_CHANGED", { store: "all" });
        return syncNow({ ignoreAccountMismatch: true });
      }

      return syncNow({ ignoreAccountMismatch: true });
    });
  }

  function clearRuntimeState() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    ownWriteFingerprints.clear();
  }

  async function wipeCloud() {
    return enqueue(async () => {
      await clearSyncAlarms();
      clearRuntimeState();
      if (!chrome.storage?.sync) return 0;
      const allSync = await chrome.storage.sync.get(null);
      const keysToRemove = Object.keys(allSync || {}).filter(
        (key) => key.startsWith("au_") || key.startsWith("aurora_task_v1_")
      );
      if (keysToRemove.length > 0) {
        isFlushing = true;
        recordOwnWrites(null, keysToRemove);
        try {
          await chrome.storage.sync.remove(keysToRemove);
        } finally {
          isFlushing = false;
        }
      }
      return keysToRemove.length;
    });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    const changedAuroraEntries = Object.entries(changes).filter(([key]) => isAuroraSyncKey(key));
    if (changedAuroraEntries.length === 0) return;

    pruneFingerprints();
    const allSelfEcho = changedAuroraEntries.every(([key, change]) => matchesOwnFingerprint(key, change));
    if (allSelfEcho) return;

    void enqueue(() => syncNow()).catch(console.warn);
  });

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_DAILY) {
      void enqueue(() => start(true)).catch(console.warn);
    } else if (alarm.name === ALARM_DEBOUNCE || alarm.name === ALARM_RETRY) {
      void enqueue(() => syncNow()).catch(console.warn);
    }
  });

  chrome.runtime.onStartup.addListener(() => {
    void enqueue(() => start(false)).catch(console.warn);
  });

  chrome.runtime.onInstalled.addListener(() => {
    void enqueue(() => start(false)).catch(console.warn);
  });

  return {
    request: (opts = {}) => (opts?.immediate ? enqueue(() => syncNow()) : scheduleDebouncedSync()),
    syncNow: () => enqueue(() => syncNow()),
    setMode,
    resolveAccountMismatch,
    clearRuntimeState,
    wipeCloud,
    async getStatus() {
      const mode = await getSyncMode();
      const enabled = mode === "chrome_sync";
      const stored = (await chrome.storage.local.get(STATUS_KEY))[STATUS_KEY];
      return enabled
        ? { ...(stored && typeof stored === "object" ? stored : {}), enabled: true, mode }
        : { enabled: false, mode };
    }
  };
})();
