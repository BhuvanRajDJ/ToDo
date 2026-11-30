/* Recent-task sync for the background service worker. Chrome handles device delivery. */
const AuroraChromeTaskSync = (() => {
  const Storage = globalThis.AuroraStorage;
  const KEY_PREFIX = "aurora_task_v1_";
  const ALARM = "aurora_chrome_task_sync";
  const STATUS_KEY = "aurora_chrome_task_sync_status";
  const SYNC_BUDGET = 96 * 1024;
  const encoder = new TextEncoder();
  let pending = Promise.resolve();

  function enqueue(work) {
    const result = pending.then(work);
    pending = result.catch(() => {});
    return result;
  }

  function entryBytes(key, value) {
    return encoder.encode(key + JSON.stringify(value)).byteLength;
  }

  function isRecentRecord(key, value, cutoff) {
    return /^[0-9a-f-]{36}$/i.test(value?.syncId || "")
      && key === KEY_PREFIX + value.syncId
      && Number.isFinite(value.createdAt) && value.createdAt > cutoff
      && Number.isFinite(value.updatedAt) && typeof value.changeId === "string"
      && (value.task === null || typeof value.task?.title === "string");
  }

  async function report(status) {
    const old = (await chrome.storage.local.get(STATUS_KEY))[STATUS_KEY];
    if (JSON.stringify(old) !== JSON.stringify(status)) {
      await chrome.storage.local.set({ [STATUS_KEY]: status });
    }
    return status;
  }

  async function sync() {
    if (!await Storage.getPreference(Storage.TASK_SYNC_PREF, false)) {
      return { enabled: false };
    }

    try {
      const cutoff = Date.now() - Storage.TASK_SYNC_WINDOW;
      const snapshot = await chrome.storage.sync.get(null);
      const incoming = [];
      const expired = [];
      for (const [key, value] of Object.entries(snapshot)) {
        if (!key.startsWith(KEY_PREFIX)) continue;
        if (Number.isFinite(value?.createdAt) && value.createdAt <= cutoff) expired.push(key);
        else if (isRecentRecord(key, value, cutoff)) incoming.push(value);
      }

      const local = await Storage.reconcileTaskSync(incoming);
      if (!local.enabled) return { enabled: false };
      if (local.changed) Storage.broadcastDataChanged("tasks");
      if (expired.length) await chrome.storage.sync.remove(expired);

      let bytes = await chrome.storage.sync.getBytesInUse(null);
      let count = Object.keys(snapshot).length - expired.length;
      let skipped = 0;
      const updates = {};
      const quota = Math.min(SYNC_BUDGET, chrome.storage.sync.QUOTA_BYTES ?? 102400);
      const perItem = chrome.storage.sync.QUOTA_BYTES_PER_ITEM ?? 8192;
      const maxItems = chrome.storage.sync.MAX_ITEMS ?? 512;
      local.records.sort((a, b) => b.createdAt - a.createdAt);
      for (const { localId, ...record } of local.records) {
        const key = KEY_PREFIX + record.syncId;
        const previous = snapshot[key];
        if (isRecentRecord(key, previous, cutoff)
          && Storage.compareTaskSyncVersions(record, previous) <= 0) continue;

        const nextSize = entryBytes(key, record);
        const nextTotal = bytes + nextSize - (previous ? entryBytes(key, previous) : 0);
        if (nextSize > perItem || nextTotal > quota || (!previous && count >= maxItems)) {
          skipped += 1;
          continue;
        }
        if (!previous) count += 1;
        bytes = nextTotal;
        updates[key] = record;
      }
      if (Object.keys(updates).length) await chrome.storage.sync.set(updates);
      return await report({ enabled: true, bytes, quota, skipped });
    } catch (error) {
      console.warn("Aurora Chrome Sync could not finish:", error);
      return report({ enabled: true, failed: true });
    }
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

  async function start(reschedule = false) {
    if (await Storage.getPreference(Storage.TASK_SYNC_PREF) === undefined) {
      await Storage.reconcileTaskSync([], "default");
    }
    if (!await Storage.getPreference(Storage.TASK_SYNC_PREF, false)) {
      await chrome.alarms.clear(ALARM);
      return { enabled: false };
    }
    const alarm = await chrome.alarms.get(ALARM);
    const when = nextDailySync();
    if (reschedule || !alarm || alarm.periodInMinutes != null || alarm.scheduledTime !== when) {
      await chrome.alarms.create(ALARM, { when });
    }
    return sync();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "sync" && Object.keys(changes).some((key) => key.startsWith(KEY_PREFIX))) {
      void enqueue(sync).catch(console.warn);
    }
  });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM) void enqueue(() => start(true)).catch(console.warn);
  });
  chrome.runtime.onStartup.addListener(() => { void enqueue(start).catch(console.warn); });
  chrome.runtime.onInstalled.addListener(() => { void enqueue(start).catch(console.warn); });

  return {
    request: () => enqueue(start),
    async getStatus() {
      const enabled = await Storage.getPreference(Storage.TASK_SYNC_PREF, false);
      return enabled
        ? { ...(await chrome.storage.local.get(STATUS_KEY))[STATUS_KEY], enabled }
        : { enabled };
    }
  };
})();
