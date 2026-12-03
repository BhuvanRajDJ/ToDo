/**
 * Aurora Companion - Transactional IndexedDB Storage & Cross-Context Sync Service
 * Standalone MV3-safe classic script exposing globalThis.AuroraStorage / window.AuroraStorage.
 *
 * Features:
 * - Schema v4 migration from v1/v2/v3 preserving all existing numeric task IDs and stores
 * - New `goals` store and `syncState` store (replacing `taskSync`) with 30-day tombstones
 * - Secondary indexes on tasks, goals, habits, routines, and syncState
 * - Transactional dirty tracking (`trackEntityChange`) + throttled sync wakeup (1500ms)
 * - Sync helpers (`getDirtySyncRecords`, `buildSyncEntries`, `applyRemoteSyncBundle`,
 *   `markSyncEntriesSynced`, `pruneExpiredTombstones`) for AuroraSyncCoordinator
 * - Deterministic recurring task completion/undo via AuroraSyncEngine.deriveRecurringSyncId
 * - Backup v2 export, v1+v2 validation, non-destructive `mergeBackup`, `restoreBackup`
 * - Safe `closeAndDeleteDatabase()` (`DB_PREPARE_WIPE` + `onblocked` abort)
 * - BroadcastChannel("aurora_sync") + chrome.storage.onChanged live status propagation
 */
(function (global) {
  "use strict";

  const DB_NAME = "aurora_companion_db";
  const DB_VERSION = 4;
  const GOALS_STORE = "goals";
  const SYNC_STATE_STORE = "syncState";
  const LEGACY_TASK_SYNC_STORE = "taskSync";

  const TASK_SYNC_PREF = "chrome_task_sync";
  const SYNC_MODE_PREF = "sync_mode";
  const SYNC_DEVICE_ID_PREF = "sync_device_id";
  const SYNC_ACCOUNT_ID_PREF = "sync_account_id";
  const SYNC_STATUS_LOCAL_KEY = "aurora_chrome_task_sync_status";
  const SYNCED_TASK_ID_PREFIX = "synced_";
  const SYNC_CHANNEL_NAME = "aurora_sync";

  const STORAGE_KEY_API_KEY = "aurora_gemini_api_key";
  const STORAGE_KEY_MODELS = "aurora_gemini_models";
  const STORAGE_KEY_LIVE_MODEL = "aurora_gemini_live_model";

  const BACKUP_APP_ID = "aurora-companion";
  const BACKUP_SCHEMA_VERSION = 2;
  const BACKUP_STORES = ["tasks", "goals", "routines", "habits", "journal", "preferences"];
  const FORBIDDEN_BACKUP_PREF_KEYS = new Set([
    STORAGE_KEY_API_KEY,
    STORAGE_KEY_MODELS,
    STORAGE_KEY_LIVE_MODEL,
    TASK_SYNC_PREF,
    SYNC_MODE_PREF,
    SYNC_DEVICE_ID_PREF,
    SYNC_ACCOUNT_ID_PREF,
    "aurora_timer_state",
    "aurora_timer_completions",
    "aurora_pending_captures"
  ]);

  const DEFAULT_SYNCABLE_PREF_KEYS = [
    "theme",
    "accent",
    "ui_style",
    "alarm_sound",
    "routine_prefs",
    "personality_profile",
    "tomorrow_plan",
    "grace_shield_week",
    "grace_shield_used",
    "evening_planning_streak",
    "evening_closure_dismissed",
    "sync_completed_window_days",
    "timer_prefs",
    "sound_chimes_enabled",
    "task_sort_mode",
    "xp_by_device"
  ];

  const SYNC_REQUEST_THROTTLE_MS = 1500;
  const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  const JOURNAL_WINDOW_DAYS = 90;
  const GOAL_ARCHIVE_SYNC_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
  const DAY_MS = 24 * 60 * 60 * 1000;

  const TAB_ID = `ctx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  let dbPromise = null;
  let activeDb = null;
  let syncChannel = null;
  const syncListeners = new Set();
  const trackedSyncTransactions = new WeakSet();
  let syncRequestTimer = null;
  let lastSyncRequestAt = 0;

  function getSyncEngine() {
    return global.AuroraSyncEngine
      || (typeof globalThis !== "undefined" ? globalThis.AuroraSyncEngine : null)
      || null;
  }

  function getSyncablePrefSet() {
    const engine = getSyncEngine();
    return new Set(Array.isArray(engine?.SYNCABLE_PREF_KEYS) ? engine.SYNCABLE_PREF_KEYS : DEFAULT_SYNCABLE_PREF_KEYS);
  }

  function hasChromeLocalStorage() {
    return typeof chrome !== "undefined" && !!(chrome.storage && chrome.storage.local);
  }

  function isPlainObject(val) {
    return val !== null && typeof val === "object" && !Array.isArray(val);
  }

  function clonePlainObject(val) {
    return isPlainObject(val) ? { ...val } : {};
  }

  function generateUUID() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function generateDeviceId() {
    return generateUUID().slice(0, 8);
  }

  function nextHlc(prevMs, nowMs = Date.now()) {
    const engine = getSyncEngine();
    if (engine && typeof engine.nextHlc === "function") {
      return engine.nextHlc(prevMs, nowMs);
    }
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const prev = Number.isFinite(prevMs) ? prevMs : 0;
    return Math.max(now, prev + 1);
  }

  function toLocalDateString(val) {
    if (!val) return "";
    if (val instanceof Date) {
      if (Number.isNaN(val.getTime())) return "";
      const y = val.getFullYear();
      const m = String(val.getMonth() + 1).padStart(2, "0");
      const d = String(val.getDate()).padStart(2, "0");
      return `${y}-${m}-${d}`;
    }
    if (typeof val !== "string") return "";
    const trimmed = val.trim();
    if (!trimmed) return "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return trimmed.slice(0, 10);
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, "0");
    const d = String(parsed.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function shiftDateStr(dateStr, deltaDays) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ""));
    if (!match) return "";
    const dt = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays);
    return toLocalDateString(dt);
  }

  function toTimestampMs(val) {
    if (typeof val === "number") return Number.isFinite(val) ? val : 0;
    if (typeof val === "string" && val.length > 0) {
      const parsed = Date.parse(val);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
  }

  function resolveTaskSyncId(task) {
    if (typeof task.syncId === "string" && task.syncId.trim()) return task.syncId.trim();
    if (task.id != null && String(task.id).startsWith(SYNCED_TASK_ID_PREFIX)) {
      return String(task.id).slice(SYNCED_TASK_ID_PREFIX.length);
    }
    return generateUUID();
  }

  /**
   * Normalize a task record so IndexedDB secondary indexes and sync metadata stay consistent.
   */
  function normalizeTask(task) {
    if (!task || typeof task !== "object") return task;
    const isGeneralFocus = task.id === "general_focus";
    const completed = Boolean(task.completed);
    const isLater = Boolean(task.isLater);
    const completedDate = typeof task.completedDate === "string" ? task.completedDate : "";
    const dueDate = typeof task.dueDate === "string" ? task.dueDate : "";
    const dueTime = typeof task.dueTime === "string" ? task.dueTime : "";
    const goalId = typeof task.goalId === "string" ? task.goalId : "";
    const rawSort = task.sortOrder !== undefined ? task.sortOrder : task.manualOrder;
    const sortOrder = (rawSort !== null && rawSort !== undefined && Number.isFinite(Number(rawSort)))
      ? Number(rawSort)
      : null;
    const recurrenceRule = isPlainObject(task.recurrenceRule) ? { ...task.recurrenceRule } : null;
    const recurrenceEndDate = typeof task.recurrenceEndDate === "string"
      ? task.recurrenceEndDate
      : (typeof task.recurringEndDate === "string" ? task.recurringEndDate : "");
    const recurrenceRootSyncId = typeof task.recurrenceRootSyncId === "string" ? task.recurrenceRootSyncId : "";
    const rawSeq = Number(task.recurrenceSeq);
    const recurrenceSeq = Number.isFinite(rawSeq) && rawSeq > 0 ? Math.floor(rawSeq) : null;
    const updatedAt = Number.isFinite(Number(task.updatedAt)) && Number(task.updatedAt) > 0
      ? Number(task.updatedAt)
      : (toTimestampMs(completedDate) || toTimestampMs(task.createdAt) || Date.now());
    const ft = clonePlainObject(task.ft);

    const out = {
      ...task,
      completed,
      isLater,
      dueDate,
      dueTime,
      goalId,
      sortOrder,
      recurrenceRule,
      recurrenceEndDate,
      recurrenceRootSyncId,
      recurrenceSeq,
      completedDate: completed ? (completedDate || task.completedDate || "") : null,
      completedFlag: completed ? 1 : 0,
      completedDateIndex: completed ? (completedDate || dueDate || "") : "",
      isLaterFlag: isLater ? 1 : 0,
      updatedAt,
      ft
    };
    if (!isGeneralFocus) {
      out.syncId = resolveTaskSyncId(task);
    }
    delete out.manualOrder;
    delete out.recurringEndDate;
    return out;
  }

  function normalizeGoal(goal) {
    if (!goal || typeof goal !== "object") return goal;
    const rawSyncId = typeof goal.syncId === "string" && goal.syncId.trim() ? goal.syncId.trim() : "";
    const rawId = goal.id != null && String(goal.id).trim() ? String(goal.id).trim() : "";
    const id = rawId || rawSyncId || generateUUID();
    const syncId = rawSyncId || (id.startsWith(SYNCED_TASK_ID_PREFIX) ? id.slice(SYNCED_TASK_ID_PREFIX.length) : id);
    const status = ["active", "completed", "archived"].includes(goal.status) ? goal.status : "active";
    const createdAt = typeof goal.createdAt === "string" && goal.createdAt ? goal.createdAt : new Date().toISOString();
    const updatedAt = Number.isFinite(Number(goal.updatedAt)) && Number(goal.updatedAt) > 0
      ? Number(goal.updatedAt)
      : (toTimestampMs(createdAt) || Date.now());
    const completedAt = typeof goal.completedAt === "string" && goal.completedAt ? goal.completedAt : null;

    const milestones = Array.isArray(goal.milestones)
      ? goal.milestones
        .filter((m) => m && typeof m === "object")
        .map((m) => {
          const rawWeight = Number(m.weight);
          const mUpd = Number.isFinite(Number(m.updatedAt)) && Number(m.updatedAt) > 0
            ? Number(m.updatedAt)
            : updatedAt;
          const mDel = m.deletedAt != null && m.deletedAt !== ""
            ? (Number.isFinite(Number(m.deletedAt)) ? Number(m.deletedAt) : (toTimestampMs(m.deletedAt) || null))
            : null;
          return {
            id: m.id != null && String(m.id) ? String(m.id) : generateUUID(),
            title: typeof m.title === "string" ? m.title : "",
            completed: Boolean(m.completed),
            weight: Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : 1,
            updatedAt: mUpd,
            deletedAt: mDel
          };
        })
      : [];

    const out = {
      ...goal,
      id,
      syncId,
      title: typeof goal.title === "string" ? goal.title : "",
      description: typeof goal.description === "string" ? goal.description : "",
      category: typeof goal.category === "string" ? goal.category : "",
      color: typeof goal.color === "string" && goal.color ? goal.color : "indigo",
      status,
      targetDate: typeof goal.targetDate === "string" ? goal.targetDate : "",
      completedAt,
      milestones,
      createdAt,
      updatedAt,
      ft: clonePlainObject(goal.ft)
    };
    delete out.deletedAt;
    return out;
  }

  function normalizeHabit(habit) {
    if (!habit || typeof habit !== "object") return habit;
    const rawSyncId = typeof habit.syncId === "string" && habit.syncId.trim() ? habit.syncId.trim() : "";
    const rawId = habit.id != null ? String(habit.id) : "";
    const syncId = rawSyncId || (rawId.startsWith(SYNCED_TASK_ID_PREFIX) ? rawId.slice(SYNCED_TASK_ID_PREFIX.length) : generateUUID());
    const updatedAt = Number.isFinite(Number(habit.updatedAt)) && Number(habit.updatedAt) > 0
      ? Number(habit.updatedAt)
      : (toTimestampMs(habit.createdAt) || Date.now());
    const scheduleType = ["daily", "weekdays", "custom_days", "weekly_target"].includes(habit.scheduleType)
      ? habit.scheduleType
      : "daily";
    const scheduleDays = Array.isArray(habit.scheduleDays)
      ? habit.scheduleDays.filter((d) => typeof d === "string")
      : [];
    const rawTarget = Number(habit.weeklyTarget);
    const weeklyTarget = Number.isFinite(rawTarget) && rawTarget > 0
      ? Math.min(7, Math.max(1, Math.floor(rawTarget)))
      : 3;
    const graceBridgedDates = Array.isArray(habit.graceBridgedDates)
      ? habit.graceBridgedDates.filter((d) => typeof d === "string")
      : [];

    return {
      ...habit,
      syncId,
      goalId: typeof habit.goalId === "string" ? habit.goalId : "",
      scheduleType,
      scheduleDays,
      weeklyTarget,
      graceBridgedDates,
      history: clonePlainObject(habit.history),
      historyFt: clonePlainObject(habit.historyFt),
      updatedAt,
      ft: clonePlainObject(habit.ft)
    };
  }

  function normalizeRoutine(routine) {
    if (!routine || typeof routine !== "object") return routine;
    const rawSyncId = typeof routine.syncId === "string" && routine.syncId.trim() ? routine.syncId.trim() : "";
    const rawId = routine.id != null ? String(routine.id) : "";
    const syncId = rawSyncId || (rawId.startsWith(SYNCED_TASK_ID_PREFIX) ? rawId.slice(SYNCED_TASK_ID_PREFIX.length) : generateUUID());
    const updatedAt = Number.isFinite(Number(routine.updatedAt)) && Number(routine.updatedAt) > 0
      ? Number(routine.updatedAt)
      : Date.now();
    const taskSyncId = typeof routine.taskSyncId === "string" && routine.taskSyncId.trim()
      ? routine.taskSyncId.trim()
      : null;

    return {
      ...routine,
      syncId,
      taskSyncId,
      updatedAt,
      ft: clonePlainObject(routine.ft)
    };
  }

  function normalizeJournal(entry) {
    if (!entry || typeof entry !== "object") return entry;
    const dateStr = typeof entry.dateStr === "string" ? entry.dateStr : "";
    const syncId = typeof entry.syncId === "string" && entry.syncId.trim() ? entry.syncId.trim() : dateStr;
    const updatedAt = Number.isFinite(Number(entry.updatedAt)) && Number(entry.updatedAt) > 0
      ? Number(entry.updatedAt)
      : (toTimestampMs(dateStr) || Date.now());

    return {
      ...entry,
      dateStr,
      syncId,
      updatedAt,
      ft: clonePlainObject(entry.ft)
    };
  }

  function prepareRecord(storeName, item) {
    if (storeName === "tasks") return normalizeTask(item);
    if (storeName === GOALS_STORE) return normalizeGoal(item);
    if (storeName === "habits") return normalizeHabit(item);
    if (storeName === "routines") return normalizeRoutine(item);
    if (storeName === "journal") return normalizeJournal(item);
    return item;
  }

  function ensureTaskIndexes(tasksStore) {
    if (!tasksStore.indexNames.contains("by_completed")) {
      tasksStore.createIndex("by_completed", "completedFlag", { unique: false });
    }
    if (!tasksStore.indexNames.contains("by_dueDate")) {
      tasksStore.createIndex("by_dueDate", "dueDate", { unique: false });
    }
    if (!tasksStore.indexNames.contains("by_completedDate")) {
      tasksStore.createIndex("by_completedDate", "completedDateIndex", { unique: false });
    }
    if (!tasksStore.indexNames.contains("by_isLater")) {
      tasksStore.createIndex("by_isLater", "isLaterFlag", { unique: false });
    }
    if (!tasksStore.indexNames.contains("by_completed_date")) {
      tasksStore.createIndex("by_completed_date", ["completedFlag", "completedDateIndex"], { unique: false });
    }
    if (!tasksStore.indexNames.contains("by_syncId")) {
      tasksStore.createIndex("by_syncId", "syncId", { unique: false });
    }
    if (!tasksStore.indexNames.contains("by_goalId")) {
      tasksStore.createIndex("by_goalId", "goalId", { unique: false });
    }
  }

  function ensureGoalIndexes(goalsStore) {
    if (!goalsStore.indexNames.contains("by_status")) {
      goalsStore.createIndex("by_status", "status", { unique: false });
    }
    if (!goalsStore.indexNames.contains("by_targetDate")) {
      goalsStore.createIndex("by_targetDate", "targetDate", { unique: false });
    }
    if (!goalsStore.indexNames.contains("by_syncId")) {
      goalsStore.createIndex("by_syncId", "syncId", { unique: false });
    }
    if (!goalsStore.indexNames.contains("by_updatedAt")) {
      goalsStore.createIndex("by_updatedAt", "updatedAt", { unique: false });
    }
  }

  function ensureHabitIndexes(habitsStore) {
    if (!habitsStore.indexNames.contains("by_syncId")) {
      habitsStore.createIndex("by_syncId", "syncId", { unique: false });
    }
    if (!habitsStore.indexNames.contains("by_goalId")) {
      habitsStore.createIndex("by_goalId", "goalId", { unique: false });
    }
  }

  function ensureRoutineIndexes(routinesStore) {
    if (!routinesStore.indexNames.contains("by_syncId")) {
      routinesStore.createIndex("by_syncId", "syncId", { unique: false });
    }
  }

  function ensureSyncStateIndexes(syncStateStore) {
    if (!syncStateStore.indexNames.contains("by_entityType")) {
      syncStateStore.createIndex("by_entityType", "entityType", { unique: false });
    }
    if (!syncStateStore.indexNames.contains("by_dirty")) {
      syncStateStore.createIndex("by_dirty", "dirtyFlag", { unique: false });
    }
    if (!syncStateStore.indexNames.contains("by_localId")) {
      syncStateStore.createIndex("by_localId", "localId", { unique: false });
    }
  }

  function buildInitialFieldTimestamps(record, fields, updatedAt, deviceId) {
    const ft = isPlainObject(record?.ft) ? { ...record.ft } : {};
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (!ft[f] && record && record[f] !== undefined) {
        ft[f] = [updatedAt, deviceId];
      }
    }
    return ft;
  }

  function runV4UpgradeMigration(db, tx, tasksStore, routinesStore, habitsStore, journalStore, prefsStore, syncStateStore) {
    const legacyRowsReq = db.objectStoreNames.contains(LEGACY_TASK_SYNC_STORE)
      ? tx.objectStore(LEGACY_TASK_SYNC_STORE).getAll()
      : null;
    const prefsRowsReq = prefsStore.getAll();

    let legacyRows = [];
    let prefsRows = [];
    let pendingReads = (legacyRowsReq ? 1 : 0) + 1;

    const onReadsReady = () => {
      pendingReads -= 1;
      if (pendingReads > 0) return;

      if (db.objectStoreNames.contains(LEGACY_TASK_SYNC_STORE)) {
        db.deleteObjectStore(LEGACY_TASK_SYNC_STORE);
      }

      const prefsMap = {};
      for (let i = 0; i < prefsRows.length; i++) {
        if (prefsRows[i] && prefsRows[i].key !== undefined) {
          prefsMap[prefsRows[i].key] = prefsRows[i].value;
        }
      }

      const deviceId = typeof prefsMap[SYNC_DEVICE_ID_PREF] === "string" && prefsMap[SYNC_DEVICE_ID_PREF]
        ? prefsMap[SYNC_DEVICE_ID_PREF]
        : generateDeviceId();
      if (!prefsMap[SYNC_DEVICE_ID_PREF]) {
        prefsStore.put({ key: SYNC_DEVICE_ID_PREF, value: deviceId });
      }

      if (prefsMap.xp_by_device === undefined && prefsMap.xp_total !== undefined) {
        prefsStore.put({
          key: "xp_by_device",
          value: { legacy: Math.max(0, Number(prefsMap.xp_total) || 0) }
        });
      }

      if (prefsMap[SYNC_MODE_PREF] === undefined) {
        const mode = prefsMap[TASK_SYNC_PREF] === true ? "chrome_sync" : "off";
        prefsStore.put({ key: SYNC_MODE_PREF, value: mode });
      }

      if (prefsMap.sync_completed_window_days === undefined) {
        prefsStore.put({ key: "sync_completed_window_days", value: 30 });
      }

      const legacyByLocalId = new Map();
      for (let i = 0; i < legacyRows.length; i++) {
        const entry = legacyRows[i];
        if (entry && entry.localId !== undefined) {
          legacyByLocalId.set(entry.localId, entry);
        }
      }

      const taskIdToSyncId = new Map();
      const seenTaskSyncIds = new Set();

      const tasksCursorReq = tasksStore.openCursor();
      tasksCursorReq.onsuccess = (ev) => {
        const cursor = ev.target.result;
        if (!cursor) {
          for (const entry of legacyByLocalId.values()) {
            if (entry && entry.task === null && entry.syncId && !seenTaskSyncIds.has(entry.syncId)) {
              const delAt = Number.isFinite(Number(entry.updatedAt)) && entry.updatedAt > 0
                ? Number(entry.updatedAt)
                : Date.now();
              syncStateStore.put({
                entityKey: `task:${entry.syncId}`,
                entityType: "task",
                syncId: entry.syncId,
                localId: entry.localId,
                updatedAt: delAt,
                deletedAt: delAt,
                changeId: entry.changeId || generateUUID(),
                dirtyFlag: 1,
                ft: {},
                payload: null
              });
            }
          }

          const routinesCursorReq = routinesStore.openCursor();
          routinesCursorReq.onsuccess = (rev) => {
            const rCursor = rev.target.result;
            if (!rCursor) return;
            const rVal = rCursor.value;
            const linkedSyncId = rVal.taskSyncId
              || (rVal.taskId != null ? (taskIdToSyncId.get(String(rVal.taskId)) || null) : null);
            const normalized = normalizeRoutine({ ...rVal, taskSyncId: linkedSyncId });
            const rFt = buildInitialFieldTimestamps(
              normalized,
              ["syncId", "title", "startTime", "endTime", "category", "color", "icon", "days", "date", "skipDates", "taskSyncId"],
              normalized.updatedAt,
              deviceId
            );
            normalized.ft = rFt;
            rCursor.update(normalized);
            syncStateStore.put({
              entityKey: `routine:${normalized.syncId}`,
              entityType: "routine",
              syncId: normalized.syncId,
              localId: normalized.id,
              updatedAt: normalized.updatedAt,
              deletedAt: null,
              changeId: generateUUID(),
              dirtyFlag: 1,
              ft: rFt,
              payload: extractSyncPayload("routine", normalized)
            });
            rCursor.continue();
          };
          return;
        }

        const val = cursor.value;
        if (val && val.id === "general_focus") {
          const normalizedGf = normalizeTask(val);
          cursor.update(normalizedGf);
          if (Array.isArray(normalizedGf.focusSessions) && normalizedGf.focusSessions.length > 0) {
            syncStateStore.put({
              entityKey: "general_focus:general_focus",
              entityType: "general_focus",
              syncId: "general_focus",
              localId: "general_focus",
              updatedAt: normalizedGf.updatedAt,
              deletedAt: null,
              changeId: generateUUID(),
              dirtyFlag: 1,
              ft: {},
              payload: { focusSessions: syncTaskFields(normalizedGf).focusSessions }
            });
          }
          cursor.continue();
          return;
        }

        const legacyEntry = legacyByLocalId.get(val.id);
        const syncId = legacyEntry?.syncId
          || (String(val.id).startsWith(SYNCED_TASK_ID_PREFIX) ? String(val.id).slice(SYNCED_TASK_ID_PREFIX.length) : null)
          || val.syncId
          || generateUUID();
        const updatedAt = Number.isFinite(Number(legacyEntry?.updatedAt)) && legacyEntry.updatedAt > 0
          ? Number(legacyEntry.updatedAt)
          : (Number.isFinite(Number(val.updatedAt)) && val.updatedAt > 0
            ? Number(val.updatedAt)
            : (toTimestampMs(val.completedDate) || toTimestampMs(val.createdAt) || Date.now()));

        const normalizedTask = normalizeTask({ ...val, syncId, updatedAt });
        const tFt = buildInitialFieldTimestamps(
          normalizedTask,
          [
            "syncId", "title", "description", "url", "category", "priority", "dueDate", "dueTime",
            "createdAt", "completedDate", "completed", "isLater", "recurring", "recurrenceRule",
            "recurrenceEndDate", "recurrenceRootSyncId", "recurrenceSeq", "sortOrder", "goalId",
            "estimatedDuration", "subtasks"
          ],
          updatedAt,
          deviceId
        );
        normalizedTask.ft = tFt;
        cursor.update(normalizedTask);

        seenTaskSyncIds.add(syncId);
        taskIdToSyncId.set(String(normalizedTask.id), syncId);

        syncStateStore.put({
          entityKey: `task:${syncId}`,
          entityType: "task",
          syncId,
          localId: normalizedTask.id,
          updatedAt,
          deletedAt: null,
          changeId: legacyEntry?.changeId || generateUUID(),
          dirtyFlag: 1,
          ft: tFt,
          payload: syncTaskFields(normalizedTask)
        });
        cursor.continue();
      };

      const habitsCursorReq = habitsStore.openCursor();
      habitsCursorReq.onsuccess = (hev) => {
        const hCursor = hev.target.result;
        if (!hCursor) return;
        const hVal = hCursor.value;
        const normalized = normalizeHabit(hVal);
        const hFt = buildInitialFieldTimestamps(
          normalized,
          ["syncId", "title", "category", "color", "goalId", "scheduleType", "scheduleDays", "weeklyTarget", "graceBridgedDates", "createdAt"],
          normalized.updatedAt,
          deviceId
        );
        const hHistFt = clonePlainObject(normalized.historyFt);
        for (const d of Object.keys(normalized.history || {})) {
          if (!hHistFt[d]) hHistFt[d] = [normalized.updatedAt, deviceId];
        }
        normalized.ft = hFt;
        normalized.historyFt = hHistFt;
        hCursor.update(normalized);
        syncStateStore.put({
          entityKey: `habit:${normalized.syncId}`,
          entityType: "habit",
          syncId: normalized.syncId,
          localId: normalized.id,
          updatedAt: normalized.updatedAt,
          deletedAt: null,
          changeId: generateUUID(),
          dirtyFlag: 1,
          ft: hFt,
          payload: extractSyncPayload("habit", normalized)
        });
        hCursor.continue();
      };

      const journalCursorReq = journalStore.openCursor();
      journalCursorReq.onsuccess = (jev) => {
        const jCursor = jev.target.result;
        if (!jCursor) return;
        const jVal = jCursor.value;
        const normalized = normalizeJournal(jVal);
        const jFt = buildInitialFieldTimestamps(
          normalized,
          ["dateStr", "syncId", "morningMood", "morningIntention", "eveningReflection", "highlights"],
          normalized.updatedAt,
          deviceId
        );
        normalized.ft = jFt;
        jCursor.update(normalized);
        syncStateStore.put({
          entityKey: `journal:${normalized.syncId}`,
          entityType: "journal",
          syncId: normalized.syncId,
          localId: normalized.dateStr,
          updatedAt: normalized.updatedAt,
          deletedAt: null,
          changeId: generateUUID(),
          dirtyFlag: 1,
          ft: jFt,
          payload: extractSyncPayload("journal", normalized)
        });
        jCursor.continue();
      };
    };

    if (legacyRowsReq) {
      legacyRowsReq.onsuccess = (e) => {
        legacyRows = e.target.result || [];
        onReadsReady();
      };
      legacyRowsReq.onerror = () => onReadsReady();
    }
    prefsRowsReq.onsuccess = (e) => {
      prefsRows = e.target.result || [];
      onReadsReady();
    };
    prefsRowsReq.onerror = () => onReadsReady();
  }

  function closeActiveConnection() {
    if (activeDb) {
      try {
        activeDb.close();
      } catch (_) {}
      activeDb = null;
    }
    dbPromise = null;
  }

  function openDB() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        let request;
        try {
          request = indexedDB.open(DB_NAME, DB_VERSION);
        } catch (err) {
          dbPromise = null;
          reject(err);
          return;
        }

        request.onupgradeneeded = (e) => {
          const db = e.target.result;
          const tx = e.target.transaction;
          const oldVersion = e.oldVersion || 0;

          const tasksStore = db.objectStoreNames.contains("tasks")
            ? tx.objectStore("tasks")
            : db.createObjectStore("tasks", { keyPath: "id" });
          ensureTaskIndexes(tasksStore);

          const goalsStore = db.objectStoreNames.contains(GOALS_STORE)
            ? tx.objectStore(GOALS_STORE)
            : db.createObjectStore(GOALS_STORE, { keyPath: "id" });
          ensureGoalIndexes(goalsStore);

          const routinesStore = db.objectStoreNames.contains("routines")
            ? tx.objectStore("routines")
            : db.createObjectStore("routines", { keyPath: "id" });
          ensureRoutineIndexes(routinesStore);

          const habitsStore = db.objectStoreNames.contains("habits")
            ? tx.objectStore("habits")
            : db.createObjectStore("habits", { keyPath: "id" });
          ensureHabitIndexes(habitsStore);

          const journalStore = db.objectStoreNames.contains("journal")
            ? tx.objectStore("journal")
            : db.createObjectStore("journal", { keyPath: "dateStr" });

          const prefsStore = db.objectStoreNames.contains("preferences")
            ? tx.objectStore("preferences")
            : db.createObjectStore("preferences", { keyPath: "key" });

          const syncStateStore = db.objectStoreNames.contains(SYNC_STATE_STORE)
            ? tx.objectStore(SYNC_STATE_STORE)
            : db.createObjectStore(SYNC_STATE_STORE, { keyPath: "entityKey" });
          ensureSyncStateIndexes(syncStateStore);

          if (oldVersion > 0 && oldVersion < 4) {
            runV4UpgradeMigration(
              db,
              tx,
              tasksStore,
              routinesStore,
              habitsStore,
              journalStore,
              prefsStore,
              syncStateStore
            );
          } else if (db.objectStoreNames.contains(LEGACY_TASK_SYNC_STORE)) {
            db.deleteObjectStore(LEGACY_TASK_SYNC_STORE);
          }
        };

        request.onsuccess = (e) => {
          const db = e.target.result;
          activeDb = db;
          db.onversionchange = () => {
            closeActiveConnection();
          };
          db.onclose = () => {
            if (activeDb === db) {
              activeDb = null;
              dbPromise = null;
            }
          };
          resolve(db);
        };

        request.onerror = (e) => {
          dbPromise = null;
          activeDb = null;
          reject(e.target.error || new Error("IndexedDB open failed"));
        };

        request.onblocked = () => {
          console.warn("AuroraStorage: IndexedDB upgrade blocked by another open context.");
        };
      });
    }
    return dbPromise;
  }

  async function countItems(storeName) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).count();
      req.onsuccess = (e) => resolve(e.target.result || 0);
      req.onerror = (e) => reject(e.target.error);
    });
  }

  async function getItem(storeName, key) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = (e) => resolve(e.target.result !== undefined ? e.target.result : null);
      req.onerror = (e) => reject(e.target.error);
    });
  }

  async function getAllItems(storeName) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = (e) => resolve(e.target.result || []);
      req.onerror = (e) => reject(e.target.error);
    });
  }

  function dispatchSyncPing() {
    lastSyncRequestAt = Date.now();
    if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.sendMessage === "function") {
      try {
        const res = chrome.runtime.sendMessage({ type: "CHROME_TASK_SYNC_REQUEST" });
        if (res && typeof res.catch === "function") res.catch(() => {});
      } catch (_) {}
    }
  }

  function scheduleSyncRequest() {
    const now = Date.now();
    const elapsed = now - lastSyncRequestAt;
    if (elapsed >= SYNC_REQUEST_THROTTLE_MS && !syncRequestTimer) {
      dispatchSyncPing();
      return;
    }
    if (!syncRequestTimer) {
      const waitMs = Math.max(50, SYNC_REQUEST_THROTTLE_MS - elapsed);
      syncRequestTimer = setTimeout(() => {
        syncRequestTimer = null;
        dispatchSyncPing();
      }, waitMs);
    }
  }

  function syncWriteTransaction(db, storeNames = []) {
    const allStores = Array.from(new Set([...storeNames, "preferences", SYNC_STATE_STORE]));
    const tx = db.transaction(allStores, "readwrite");
    let syncEnabled = false;
    try {
      const prefs = tx.objectStore("preferences");
      const modeReq = prefs.get(SYNC_MODE_PREF);
      modeReq.onsuccess = () => {
        const modeVal = modeReq.result?.value;
        if (modeVal === "chrome_sync" || modeVal === "google_drive") {
          syncEnabled = true;
        } else if (modeVal === undefined) {
          const legacyReq = prefs.get(TASK_SYNC_PREF);
          legacyReq.onsuccess = () => {
            if (legacyReq.result?.value === true) syncEnabled = true;
          };
        }
      };
    } catch (_) {}

    tx.addEventListener("complete", () => {
      if (trackedSyncTransactions.has(tx) && syncEnabled) {
        scheduleSyncRequest();
      }
    }, { once: true });
    return tx;
  }

  function storeToEntityType(storeName, localId) {
    if (storeName === "tasks" || storeName === "task") {
      return String(localId) === "general_focus" ? "general_focus" : "task";
    }
    if (storeName === GOALS_STORE || storeName === "goal") return "goal";
    if (storeName === "habits" || storeName === "habit") return "habit";
    if (storeName === "routines" || storeName === "routine") return "routine";
    if (storeName === "journal") return "journal";
    if (storeName === "preferences" || storeName === "prefs") return "prefs";
    return "";
  }

  function syncTaskFields(task) {
    const text = (value) => (typeof value === "string" ? value : "");
    const rawSortOrder = task.sortOrder !== undefined ? task.sortOrder : task.manualOrder;
    return {
      syncId: text(task.syncId),
      title: text(task.title),
      description: text(task.description),
      url: text(task.url),
      category: text(task.category),
      priority: text(task.priority),
      dueDate: text(task.dueDate),
      dueTime: text(task.dueTime),
      createdAt: text(task.createdAt),
      completedDate: text(task.completedDate),
      completed: Boolean(task.completed),
      isLater: Boolean(task.isLater),
      recurring: text(task.recurring),
      recurrenceRule: isPlainObject(task.recurrenceRule) ? { ...task.recurrenceRule } : null,
      recurrenceEndDate: text(task.recurrenceEndDate || task.recurringEndDate),
      recurrenceRootSyncId: text(task.recurrenceRootSyncId),
      recurrenceSeq: Number.isFinite(Number(task.recurrenceSeq)) && Number(task.recurrenceSeq) > 0
        ? Math.floor(Number(task.recurrenceSeq))
        : null,
      sortOrder: (rawSortOrder !== null && rawSortOrder !== undefined && Number.isFinite(Number(rawSortOrder)))
        ? Number(rawSortOrder)
        : null,
      goalId: text(task.goalId),
      estimatedDuration: Number.isFinite(Number(task.estimatedDuration)) ? Number(task.estimatedDuration) : 25,
      subtasks: Array.isArray(task.subtasks)
        ? task.subtasks
          .filter((subtask) => subtask && typeof subtask.title === "string")
          .map((subtask) => ({
            id: String(subtask.id ?? ""),
            title: subtask.title,
            completed: Boolean(subtask.completed),
            updatedAt: Number.isFinite(Number(subtask.updatedAt)) ? Number(subtask.updatedAt) : 0,
            deletedAt: (subtask.deletedAt !== null && subtask.deletedAt !== undefined && Number.isFinite(Number(subtask.deletedAt)))
              ? Number(subtask.deletedAt)
              : null
          }))
        : [],
      focusSessions: Array.isArray(task.focusSessions)
        ? task.focusSessions
          .filter((s) => s && typeof s === "object")
          .map((s) => ({
            completionId: String(s.completionId || ""),
            startTime: s.startTime ?? "",
            duration: Number.isFinite(Number(s.duration)) ? Number(s.duration) : 0
          }))
        : []
    };
  }

  function syncGoalFields(goal) {
    const norm = normalizeGoal(goal);
    return {
      id: norm.id,
      syncId: norm.syncId,
      title: norm.title,
      description: norm.description,
      category: norm.category,
      color: norm.color,
      status: norm.status,
      targetDate: norm.targetDate,
      completedAt: norm.completedAt,
      milestones: norm.milestones,
      createdAt: norm.createdAt
    };
  }

  function syncHabitFields(habit) {
    const norm = normalizeHabit(habit);
    return {
      syncId: norm.syncId,
      title: typeof norm.title === "string" ? norm.title : "",
      category: typeof norm.category === "string" ? norm.category : "",
      color: typeof norm.color === "string" ? norm.color : "",
      goalId: norm.goalId,
      scheduleType: norm.scheduleType,
      scheduleDays: norm.scheduleDays,
      weeklyTarget: norm.weeklyTarget,
      graceBridgedDates: norm.graceBridgedDates,
      history: norm.history,
      historyFt: norm.historyFt,
      createdAt: typeof norm.createdAt === "string" ? norm.createdAt : ""
    };
  }

  function syncRoutineFields(routine) {
    const norm = normalizeRoutine(routine);
    return {
      syncId: norm.syncId,
      title: typeof norm.title === "string" ? norm.title : "",
      startTime: typeof norm.startTime === "string" ? norm.startTime : "",
      endTime: typeof norm.endTime === "string" ? norm.endTime : "",
      category: typeof norm.category === "string" ? norm.category : "",
      color: typeof norm.color === "string" ? norm.color : "",
      icon: typeof norm.icon === "string" ? norm.icon : "",
      days: Array.isArray(norm.days) ? norm.days.slice() : [],
      date: typeof norm.date === "string" ? norm.date : "",
      skipDates: Array.isArray(norm.skipDates) ? norm.skipDates.slice() : [],
      taskSyncId: norm.taskSyncId
    };
  }

  function syncJournalFields(entry) {
    const norm = normalizeJournal(entry);
    return {
      dateStr: norm.dateStr,
      syncId: norm.syncId,
      morningMood: typeof norm.morningMood === "string" ? norm.morningMood : "",
      morningIntention: typeof norm.morningIntention === "string" ? norm.morningIntention : "",
      eveningReflection: typeof norm.eveningReflection === "string" ? norm.eveningReflection : "",
      highlights: Array.isArray(norm.highlights) ? norm.highlights.slice() : (typeof norm.highlights === "string" ? norm.highlights : "")
    };
  }

  function extractSyncPayload(entityType, record) {
    if (!record) return null;
    if (entityType === "task") return syncTaskFields(record);
    if (entityType === "general_focus") {
      return { focusSessions: syncTaskFields(record).focusSessions };
    }
    if (entityType === "goal") return syncGoalFields(record);
    if (entityType === "habit") return syncHabitFields(record);
    if (entityType === "routine") return syncRoutineFields(record);
    if (entityType === "journal") return syncJournalFields(record);
    return null;
  }

  function computeUpdatedFieldTimestamps(entityType, prevEntry, nextPayload, recordFt, nowHlc, deviceId) {
    const prevPayload = prevEntry?.payload || {};
    const nextFt = {
      ...(isPlainObject(prevEntry?.ft) ? prevEntry.ft : {}),
      ...(isPlainObject(recordFt) ? recordFt : {})
    };
    const keys = Object.keys(nextPayload || {});
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (entityType === "habit" && (k === "history" || k === "historyFt")) continue;
      if (!prevEntry || prevEntry.deletedAt != null || JSON.stringify(prevPayload[k]) !== JSON.stringify(nextPayload[k])) {
        nextFt[k] = [nowHlc, deviceId];
      } else if (!nextFt[k]) {
        nextFt[k] = [nowHlc, deviceId];
      }
    }
    return nextFt;
  }

  function findSyncStateEntryByLocalId(syncStateStore, entityType, localId, callback) {
    if (syncStateStore.indexNames.contains("by_localId")) {
      const req = syncStateStore.index("by_localId").getAll(localId);
      req.onsuccess = () => {
        const list = req.result || [];
        const match = list.find((entry) => entry && entry.entityType === entityType && entry.deletedAt == null)
          || list.find((entry) => entry && entry.entityType === entityType)
          || null;
        callback(match);
      };
      req.onerror = () => callback(null);
      return;
    }
    const allReq = syncStateStore.getAll();
    allReq.onsuccess = () => {
      const list = allReq.result || [];
      const match = list.find(
        (entry) => entry && entry.entityType === entityType && String(entry.localId) === String(localId)
      ) || null;
      callback(match);
    };
    allReq.onerror = () => callback(null);
  }

  /**
   * Record an entity upsert or delete inside an active IndexedDB readwrite transaction.
   * Updates `syncState` even when sync is paused so offline tombstones preserve true `deletedAt`.
   */
  function trackEntityChange(tx, storeName, localId, record, options = {}) {
    const entityType = storeToEntityType(storeName, localId);
    if (!entityType) return;

    const syncStateStore = tx.objectStore(SYNC_STATE_STORE);
    const prefsStore = tx.objectStore("preferences");

    if (entityType === "prefs") {
      const prefKey = String(localId);
      if (!getSyncablePrefSet().has(prefKey)) return;

      const devReq = prefsStore.get(SYNC_DEVICE_ID_PREF);
      const stateReq = syncStateStore.get("prefs:prefs");
      let deviceId = "";
      let prevState = null;
      let pending = 2;

      const finish = () => {
        pending -= 1;
        if (pending > 0) return;
        const dev = deviceId || generateDeviceId();
        const nowHlc = nextHlc(prevState?.updatedAt || 0);
        const nextFt = {
          ...(isPlainObject(prevState?.ft) ? prevState.ft : {}),
          [prefKey]: [nowHlc, dev]
        };
        const nextPayload = {
          ...(isPlainObject(prevState?.payload) ? prevState.payload : {}),
          [prefKey]: record ? record.value : undefined
        };
        syncStateStore.put({
          entityKey: "prefs:prefs",
          entityType: "prefs",
          syncId: "prefs",
          localId: "prefs",
          updatedAt: nowHlc,
          deletedAt: null,
          changeId: generateUUID(),
          dirtyFlag: 1,
          ft: nextFt,
          payload: nextPayload
        });
        trackedSyncTransactions.add(tx);
      };

      devReq.onsuccess = () => {
        deviceId = typeof devReq.result?.value === "string" ? devReq.result.value : "";
        finish();
      };
      devReq.onerror = () => finish();
      stateReq.onsuccess = () => {
        prevState = stateReq.result || null;
        finish();
      };
      stateReq.onerror = () => finish();
      return;
    }

    const devReq = prefsStore.get(SYNC_DEVICE_ID_PREF);
    let deviceId = "";
    let prevState = null;
    let pending = 2;

    const finish = () => {
      pending -= 1;
      if (pending > 0) return;
      const dev = deviceId || generateDeviceId();

      if (record === null || record === undefined) {
        const syncId = prevState?.syncId
          || (typeof options.syncId === "string" && options.syncId ? options.syncId : "")
          || (String(localId).startsWith(SYNCED_TASK_ID_PREFIX) ? String(localId).slice(SYNCED_TASK_ID_PREFIX.length) : "");
        if (!syncId) return;
        const nowHlc = nextHlc(prevState?.updatedAt || 0);
        syncStateStore.put({
          entityKey: `${entityType}:${syncId}`,
          entityType,
          syncId,
          localId,
          updatedAt: nowHlc,
          deletedAt: nowHlc,
          changeId: generateUUID(),
          dirtyFlag: 1,
          ft: isPlainObject(prevState?.ft) ? prevState.ft : {},
          payload: null
        });
        trackedSyncTransactions.add(tx);
        return;
      }

      if (entityType === "general_focus") {
        const sessions = Array.isArray(record.focusSessions) ? record.focusSessions : [];
        if (sessions.length === 0 && !prevState) return;
        const nextPayload = extractSyncPayload("general_focus", record);
        if (prevState && JSON.stringify(nextPayload) === JSON.stringify(prevState.payload)) return;
        const nowHlc = nextHlc(prevState?.updatedAt || 0);
        syncStateStore.put({
          entityKey: "general_focus:general_focus",
          entityType: "general_focus",
          syncId: "general_focus",
          localId: "general_focus",
          updatedAt: nowHlc,
          deletedAt: null,
          changeId: generateUUID(),
          dirtyFlag: 1,
          ft: {},
          payload: nextPayload
        });
        trackedSyncTransactions.add(tx);
        return;
      }

      const syncId = record.syncId || prevState?.syncId || generateUUID();
      const nextPayload = extractSyncPayload(entityType, record);
      if (prevState && prevState.deletedAt == null && JSON.stringify(nextPayload) === JSON.stringify(prevState.payload)) {
        return;
      }
      const nowHlc = nextHlc(Math.max(prevState?.updatedAt || 0, record.updatedAt || 0));
      const nextFt = computeUpdatedFieldTimestamps(entityType, prevState, nextPayload, record.ft, nowHlc, dev);
      syncStateStore.put({
        entityKey: `${entityType}:${syncId}`,
        entityType,
        syncId,
        localId: record.id ?? record.dateStr ?? localId ?? syncId,
        updatedAt: nowHlc,
        deletedAt: null,
        changeId: generateUUID(),
        dirtyFlag: 1,
        ft: nextFt,
        payload: nextPayload
      });
      trackedSyncTransactions.add(tx);
    };

    devReq.onsuccess = () => {
      deviceId = typeof devReq.result?.value === "string" ? devReq.result.value : "";
      finish();
    };
    devReq.onerror = () => finish();

    const knownSyncId = record?.syncId || options.syncId
      || (entityType === "general_focus" ? "general_focus" : "");
    if (knownSyncId) {
      const stateReq = syncStateStore.get(`${entityType}:${knownSyncId}`);
      stateReq.onsuccess = () => {
        prevState = stateReq.result || null;
        finish();
      };
      stateReq.onerror = () => finish();
    } else {
      findSyncStateEntryByLocalId(syncStateStore, entityType, localId, (match) => {
        prevState = match;
        finish();
      });
    }
  }

  function cleanupDeletedTaskReferencesInTx(tx, deletedTaskIds, deletedTaskSyncIds, onResult) {
    const idSet = new Set((deletedTaskIds || []).filter((id) => id !== null && id !== undefined).map(String));
    const syncIdSet = new Set((deletedTaskSyncIds || []).filter(Boolean).map(String));
    const out = { cleanedRoutines: false, cleanedTomorrowPlan: false };
    if (idSet.size === 0 && syncIdSet.size === 0) {
      if (onResult) onResult(out);
      return;
    }

    const routinesStore = tx.objectStore("routines");
    const prefsStore = tx.objectStore("preferences");
    let pending = 2;
    const done = () => {
      pending -= 1;
      if (pending === 0 && onResult) onResult(out);
    };

    const rReq = routinesStore.openCursor();
    rReq.onsuccess = (ev) => {
      const cursor = ev.target.result;
      if (!cursor) {
        done();
        return;
      }
      const r = cursor.value;
      const matchesId = r.taskId != null && idSet.has(String(r.taskId));
      const matchesSync = r.taskSyncId && syncIdSet.has(String(r.taskSyncId));
      if (matchesId || matchesSync) {
        const updated = normalizeRoutine({ ...r, taskId: null, taskSyncId: null, updatedAt: Date.now() });
        cursor.update(updated);
        trackEntityChange(tx, "routines", updated.id, updated);
        out.cleanedRoutines = true;
      }
      cursor.continue();
    };
    rReq.onerror = () => done();

    const pReq = prefsStore.get("tomorrow_plan");
    pReq.onsuccess = () => {
      const plan = pReq.result?.value;
      if (isPlainObject(plan)) {
        let modified = false;
        const nextPlan = { ...plan };
        const keystoneMatched = (plan.keystoneTaskId != null && idSet.has(String(plan.keystoneTaskId)))
          || (plan.keystoneTaskSyncId && syncIdSet.has(String(plan.keystoneTaskSyncId)));
        if (keystoneMatched) {
          nextPlan.keystoneTaskId = null;
          nextPlan.keystoneTaskSyncId = null;
          modified = true;
        }
        if (Array.isArray(plan.items)) {
          const filtered = plan.items.filter((item) => {
            if (!item || typeof item !== "object") return false;
            const mId = item.taskId != null && idSet.has(String(item.taskId));
            const mSync = item.taskSyncId && syncIdSet.has(String(item.taskSyncId));
            return !mId && !mSync;
          });
          if (filtered.length !== plan.items.length) {
            nextPlan.items = filtered;
            modified = true;
          }
        }
        if (modified) {
          const prefRecord = { key: "tomorrow_plan", value: nextPlan };
          prefsStore.put(prefRecord);
          trackEntityChange(tx, "preferences", "tomorrow_plan", prefRecord);
          out.cleanedTomorrowPlan = true;
        }
      }
      done();
    };
    pReq.onerror = () => done();
  }

  async function insertTask(task, minimumId = 1) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = syncWriteTransaction(db, ["tasks"]);
      const tasks = tx.objectStore("tasks");
      const preferences = tx.objectStore("preferences");
      let record;

      if (task.id !== undefined) {
        const existing = tasks.get(task.id);
        existing.onsuccess = () => {
          record = existing.result;
          if (record) return;
          record = prepareRecord("tasks", task);
          tasks.add(record);
          trackEntityChange(tx, "tasks", record.id, record);
        };
      } else {
        const request = preferences.get("next_id");
        request.onsuccess = () => {
          const id = Math.max(Number(minimumId) || 1, Number(request.result?.value) || 1);
          record = prepareRecord("tasks", { ...task, id });
          tasks.add(record);
          trackEntityChange(tx, "tasks", record.id, record);
          preferences.put({ key: "next_id", value: id + 1 });
        };
      }
      tx.oncomplete = () => resolve(record);
      tx.onabort = () => reject(tx.error || new Error("Task creation aborted"));
    });
  }

  /**
   * Atomically mark a recurring task completed and create its next occurrence
   * with a deterministic SHA-256 syncId (deduplicating via `by_syncId`).
   */
  async function completeRecurringTaskTransaction(completedTask, nextTaskDraft, minimumId = 1) {
    const engine = getSyncEngine();
    const completedBase = normalizeTask(completedTask);
    const rootSyncId = completedBase.recurrenceRootSyncId || completedBase.syncId;
    const currentSeq = Number.isFinite(Number(completedBase.recurrenceSeq)) && completedBase.recurrenceSeq > 0
      ? completedBase.recurrenceSeq
      : 1;
    const nextSeq = currentSeq + 1;
    const nextDueDate = typeof nextTaskDraft?.dueDate === "string" ? nextTaskDraft.dueDate : "";

    let deterministicSyncId = typeof nextTaskDraft?.syncId === "string" && nextTaskDraft.syncId
      ? nextTaskDraft.syncId
      : "";
    if (!deterministicSyncId) {
      if (engine && typeof engine.deriveRecurringSyncId === "function") {
        deterministicSyncId = await engine.deriveRecurringSyncId(rootSyncId, nextSeq, nextDueDate);
      } else {
        deterministicSyncId = generateUUID();
      }
    }

    const completedPrepared = normalizeTask({
      ...completedBase,
      recurrenceRootSyncId: rootSyncId,
      recurrenceSeq: currentSeq
    });

    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = syncWriteTransaction(db, ["tasks"]);
      const tasks = tx.objectStore("tasks");
      const preferences = tx.objectStore("preferences");
      let completedRecord = completedPrepared;
      let spawnedRecord = null;

      const lookupSpawned = (cb) => {
        if (tasks.indexNames.contains("by_syncId")) {
          const idxReq = tasks.index("by_syncId").get(deterministicSyncId);
          idxReq.onsuccess = () => cb(idxReq.result || null);
          idxReq.onerror = () => cb(null);
        } else {
          cb(null);
        }
      };

      lookupSpawned((existingSpawned) => {
        if (existingSpawned) {
          spawnedRecord = existingSpawned;
          completedRecord = normalizeTask({
            ...completedPrepared,
            spawnedNextTaskId: existingSpawned.id
          });
          tasks.put(completedRecord);
          trackEntityChange(tx, "tasks", completedRecord.id, completedRecord);
          return;
        }

        const req = preferences.get("next_id");
        req.onsuccess = () => {
          const nextId = Math.max(Number(minimumId) || 1, Number(req.result?.value) || 1);
          spawnedRecord = normalizeTask({
            ...nextTaskDraft,
            id: nextId,
            syncId: deterministicSyncId,
            recurrenceRootSyncId: rootSyncId,
            recurrenceSeq: nextSeq,
            spawnedNextTaskId: null
          });
          completedRecord = normalizeTask({
            ...completedPrepared,
            spawnedNextTaskId: nextId
          });
          tasks.put(completedRecord);
          tasks.add(spawnedRecord);
          trackEntityChange(tx, "tasks", completedRecord.id, completedRecord);
          trackEntityChange(tx, "tasks", spawnedRecord.id, spawnedRecord);
          preferences.put({ key: "next_id", value: nextId + 1 });
        };
      });

      tx.oncomplete = () => resolve({ completedRecord, spawnedRecord });
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = () => reject(tx.error || new Error("Recurring completion transaction aborted"));
    });
  }

  /**
   * Atomically restore a recurring task to active state and delete the
   * auto-created next occurrence (if still uncompleted) in one transaction.
   */
  async function undoRecurringCompletionTransaction(restoredTask, spawnedTaskId) {
    const db = await openDB();
    const targetSpawnedId = (spawnedTaskId !== null && spawnedTaskId !== undefined && spawnedTaskId !== "")
      ? spawnedTaskId
      : (restoredTask?.spawnedNextTaskId ?? null);
    const restoredRecord = normalizeTask({
      ...restoredTask,
      spawnedNextTaskId: null
    });

    return new Promise((resolve, reject) => {
      const tx = syncWriteTransaction(db, ["tasks", "routines"]);
      const tasks = tx.objectStore("tasks");
      let deletedSpawned = false;
      let cleanedRefs = { cleanedRoutines: false, cleanedTomorrowPlan: false };

      tasks.put(restoredRecord);
      trackEntityChange(tx, "tasks", restoredRecord.id, restoredRecord);

      if (targetSpawnedId !== null && targetSpawnedId !== undefined && targetSpawnedId !== "") {
        const getReq = tasks.get(targetSpawnedId);
        getReq.onsuccess = () => {
          const spawned = getReq.result;
          if (spawned && !spawned.completed) {
            tasks.delete(targetSpawnedId);
            trackEntityChange(tx, "tasks", targetSpawnedId, null, { syncId: spawned.syncId });
            deletedSpawned = true;
            cleanupDeletedTaskReferencesInTx(tx, [targetSpawnedId], [spawned.syncId], (res) => {
              cleanedRefs = res;
            });
          }
        };
      }

      tx.oncomplete = () => {
        if (cleanedRefs.cleanedRoutines) broadcastDataChanged("routines");
        if (cleanedRefs.cleanedTomorrowPlan) broadcastDataChanged("preferences");
        resolve({ restoredRecord, deletedSpawned });
      };
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = () => reject(tx.error || new Error("Undo recurring completion aborted"));
    });
  }

  async function recordFocusCompletion(event) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = syncWriteTransaction(db, ["tasks"]);
      const tasks = tx.objectStore("tasks");
      const request = tasks.get(event.taskId || "general_focus");
      let recorded = false;

      function record(task) {
        const sessions = task.focusSessions || [];
        if (sessions.some((session) => session.completionId === event.id)) return;
        const updated = prepareRecord("tasks", {
          ...task,
          updatedAt: Date.now(),
          focusSessions: [
            ...sessions,
            {
              completionId: event.id,
              startTime: event.completedAt,
              duration: event.minutes || 25
            }
          ]
        });
        tasks.put(updated);
        trackEntityChange(tx, "tasks", updated.id, updated);
        recorded = true;
      }

      request.onsuccess = () => {
        if (request.result) return record(request.result);
        const general = tasks.get("general_focus");
        general.onsuccess = () => record(general.result || {
          id: "general_focus",
          title: "General Focus",
          category: "",
          completed: false,
          createdAt: event.completedAt
        });
      };
      tx.oncomplete = () => resolve(recorded);
      tx.onabort = () => reject(tx.error || new Error("Could not log focus session"));
    });
  }

  async function putItem(storeName, item) {
    const db = await openDB();
    let record = prepareRecord(storeName, item);
    const localKey = storeName === "journal"
      ? record.dateStr
      : (storeName === "preferences" ? record.key : record.id);
    const txStores = storeName === "routines" ? ["routines", "tasks"] : [storeName];

    return new Promise((resolve, reject) => {
      const tx = syncWriteTransaction(db, txStores);
      const store = tx.objectStore(storeName);
      if (storeName === "routines" && !record.taskSyncId && record.taskId != null) {
        const tReq = tx.objectStore("tasks").get(record.taskId);
        tReq.onsuccess = () => {
          if (tReq.result?.syncId) {
            record = normalizeRoutine({ ...record, taskSyncId: tReq.result.syncId });
          }
          store.put(record);
          trackEntityChange(tx, storeName, localKey, record);
        };
        tReq.onerror = () => {
          store.put(record);
          trackEntityChange(tx, storeName, localKey, record);
        };
      } else {
        store.put(record);
        trackEntityChange(tx, storeName, localKey, record);
      }
      tx.oncomplete = () => resolve(record);
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = (e) => reject(e.target.error || tx.error || new Error("Transaction aborted"));
    });
  }

  async function deleteItem(storeName, id) {
    const db = await openDB();
    const txStores = storeName === "tasks" ? ["tasks", "routines"] : [storeName];
    return new Promise((resolve, reject) => {
      const tx = syncWriteTransaction(db, txStores);
      const store = tx.objectStore(storeName);
      let cleanedRefs = { cleanedRoutines: false, cleanedTomorrowPlan: false };

      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const existing = getReq.result || null;
        store.delete(id);
        trackEntityChange(tx, storeName, id, null, { syncId: existing?.syncId });
        if (storeName === "tasks" && id !== "general_focus") {
          cleanupDeletedTaskReferencesInTx(tx, [id], [existing?.syncId], (res) => {
            cleanedRefs = res;
          });
        }
      };
      getReq.onerror = () => {
        store.delete(id);
        trackEntityChange(tx, storeName, id, null);
      };

      tx.oncomplete = () => {
        if (cleanedRefs.cleanedRoutines) broadcastDataChanged("routines");
        if (cleanedRefs.cleanedTomorrowPlan) broadcastDataChanged("preferences");
        resolve(true);
      };
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = (e) => reject(e.target.error || tx.error || new Error("Transaction aborted"));
    });
  }

  async function commitDayPlan(date, weekday, changes) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = syncWriteTransaction(db, ["routines"]);
      const routines = tx.objectStore("routines");
      const request = routines.getAll();
      let conflict = false;

      request.onsuccess = () => {
        const rows = new Map(request.result.map((record) => [record.id, record]));
        const applies = (block) => (block.date
          ? block.date === date
          : block.days?.includes(weekday) && !block.skipDates?.includes(date));
        const changedIds = new Set(changes.map(({ before, after }) => (before || after).id));
        const occupied = request.result.filter((record) => !changedIds.has(record.id) && applies(record));

        for (const { before, after } of changes) {
          const id = (before || after).id;
          if (JSON.stringify(rows.get(id) || null) !== JSON.stringify(before || null)) {
            conflict = true;
            break;
          }
          if (!after || !applies(after)) continue;
          if (occupied.some((entry) =>
            (after.taskId != null && String(after.taskId) === String(entry.taskId))
            || (after.startTime < entry.endTime && after.endTime > entry.startTime))) {
            conflict = true;
            break;
          }
          occupied.push(after);
        }

        if (conflict) {
          tx.abort();
          return;
        }
        for (const { before, after } of changes) {
          if (after) {
            const normalized = normalizeRoutine(after);
            routines.put(normalized);
            trackEntityChange(tx, "routines", normalized.id, normalized);
          } else if (before) {
            routines.delete(before.id);
            trackEntityChange(tx, "routines", before.id, null, { syncId: before.syncId });
          }
        }
      };

      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(conflict
        ? new Error("The schedule changed or the selected blocks overlap. Review the schedule and try again.")
        : tx.error || new Error("Could not save the day plan."));
    });
  }

  async function putBatch(storeName, items) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const db = await openDB();
    const prepared = items.map((item) => prepareRecord(storeName, item));
    return new Promise((resolve, reject) => {
      const tx = syncWriteTransaction(db, [storeName]);
      const store = tx.objectStore(storeName);
      for (let i = 0; i < prepared.length; i++) {
        const rec = prepared[i];
        store.put(rec);
        const localKey = storeName === "journal"
          ? rec.dateStr
          : (storeName === "preferences" ? rec.key : rec.id);
        trackEntityChange(tx, storeName, localKey, rec);
      }
      tx.oncomplete = () => resolve(prepared);
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = (e) => reject(e.target.error || tx.error || new Error("Batch write aborted"));
    });
  }

  async function deleteBatch(storeName, ids) {
    if (!Array.isArray(ids) || ids.length === 0) return true;
    const db = await openDB();
    const txStores = storeName === "tasks" ? ["tasks", "routines"] : [storeName];
    return new Promise((resolve, reject) => {
      const tx = syncWriteTransaction(db, txStores);
      const store = tx.objectStore(storeName);
      let cleanedRefs = { cleanedRoutines: false, cleanedTomorrowPlan: false };
      let remaining = ids.length;
      const deletedIds = [];
      const deletedSyncIds = [];

      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const getReq = store.get(id);
        getReq.onsuccess = () => {
          const existing = getReq.result || null;
          store.delete(id);
          trackEntityChange(tx, storeName, id, null, { syncId: existing?.syncId });
          if (storeName === "tasks" && id !== "general_focus") {
            deletedIds.push(id);
            if (existing?.syncId) deletedSyncIds.push(existing.syncId);
          }
          remaining -= 1;
          if (remaining === 0 && storeName === "tasks" && deletedIds.length > 0) {
            cleanupDeletedTaskReferencesInTx(tx, deletedIds, deletedSyncIds, (res) => {
              cleanedRefs = res;
            });
          }
        };
        getReq.onerror = () => {
          store.delete(id);
          trackEntityChange(tx, storeName, id, null);
          remaining -= 1;
          if (remaining === 0 && storeName === "tasks" && deletedIds.length > 0) {
            cleanupDeletedTaskReferencesInTx(tx, deletedIds, deletedSyncIds, (res) => {
              cleanedRefs = res;
            });
          }
        };
      }

      tx.oncomplete = () => {
        if (cleanedRefs.cleanedRoutines) broadcastDataChanged("routines");
        if (cleanedRefs.cleanedTomorrowPlan) broadcastDataChanged("preferences");
        resolve(true);
      };
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = (e) => reject(e.target.error || tx.error || new Error("Batch delete aborted"));
    });
  }

  /**
   * Check whether all records in `tasks` carry numeric `completedFlag` index keys.
   */
  function checkTasksIndexCoverage(tx) {
    return new Promise((resolve, reject) => {
      const store = tx.objectStore("tasks");
      if (!store.indexNames.contains("by_completed")) {
        resolve({ covered: false, total: 0, activeCount: 0, completedCount: 0 });
        return;
      }
      const idx = store.index("by_completed");
      let total = 0;
      let activeCount = 0;
      let completedCount = 0;
      let remaining = 3;

      const done = () => {
        remaining -= 1;
        if (remaining === 0) {
          resolve({
            covered: activeCount + completedCount === total,
            total,
            activeCount,
            completedCount
          });
        }
      };

      const totalReq = store.count();
      totalReq.onsuccess = (e) => { total = e.target.result || 0; done(); };
      totalReq.onerror = (e) => reject(e.target.error);

      const actReq = idx.count(IDBKeyRange.only(0));
      actReq.onsuccess = (e) => { activeCount = e.target.result || 0; done(); };
      actReq.onerror = (e) => reject(e.target.error);

      const compReq = idx.count(IDBKeyRange.only(1));
      compReq.onsuccess = (e) => { completedCount = e.target.result || 0; done(); };
      compReq.onerror = (e) => reject(e.target.error);
    });
  }

  async function repairUnindexedTasks() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("tasks", "readwrite");
      const store = tx.objectStore("tasks");
      let repaired = 0;
      const req = store.openCursor();
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) return;
        const val = cursor.value;
        if (
          val &&
          (typeof val.completedFlag !== "number"
            || typeof val.isLaterFlag !== "number"
            || typeof val.completedDateIndex !== "string")
        ) {
          cursor.update(normalizeTask(val));
          repaired += 1;
        }
        cursor.continue();
      };
      req.onerror = (e) => reject(e.target.error);
      tx.oncomplete = () => resolve(repaired);
      tx.onerror = (e) => reject(e.target.error || tx.error);
    });
  }

  async function ensureTasksIndexed(db) {
    const coverage = await new Promise((resolve, reject) => {
      const tx = db.transaction("tasks", "readonly");
      checkTasksIndexCoverage(tx).then(resolve, reject);
    });
    if (!coverage.covered && coverage.total > 0) {
      await repairUnindexedTasks();
    }
    return coverage;
  }

  async function getActiveTasks() {
    const db = await openDB();
    await ensureTasksIndexed(db);

    return new Promise((resolve, reject) => {
      const tx = db.transaction("tasks", "readonly");
      const store = tx.objectStore("tasks");
      if (store.indexNames.contains("by_completed")) {
        const req = store.index("by_completed").getAll(IDBKeyRange.only(0));
        req.onsuccess = (e) => resolve(e.target.result || []);
        req.onerror = (e) => reject(e.target.error);
      } else {
        const results = [];
        const req = store.openCursor();
        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (!cursor) {
            resolve(results);
            return;
          }
          if (!cursor.value.completed) results.push(cursor.value);
          cursor.continue();
        };
        req.onerror = (e) => reject(e.target.error);
      }
    });
  }

  async function getCompletedCount() {
    const db = await openDB();
    const coverage = await ensureTasksIndexed(db);
    if (coverage.covered) return coverage.completedCount;

    return new Promise((resolve, reject) => {
      const tx = db.transaction("tasks", "readonly");
      const store = tx.objectStore("tasks");
      const req = store.index("by_completed").count(IDBKeyRange.only(1));
      req.onsuccess = (e) => resolve(e.target.result || 0);
      req.onerror = (e) => reject(e.target.error);
    });
  }

  /**
   * Fetch all tasks completed on a specific local YYYY-MM-DD date.
   * Scans +/- 1 day on `by_completed_date` so UTC ISO timestamps around midnight are never missed.
   */
  async function getCompletedTasksForDate(dateStr) {
    const target = toLocalDateString(dateStr);
    if (!target) return [];
    const db = await openDB();
    await ensureTasksIndexed(db);

    const prevDay = shiftDateStr(target, -1);
    const nextDay = shiftDateStr(target, 1);

    return new Promise((resolve, reject) => {
      const tx = db.transaction("tasks", "readonly");
      const store = tx.objectStore("tasks");
      const idx = store.index("by_completed_date");
      const range = IDBKeyRange.bound([1, prevDay], [1, `${nextDay}\uffff`]);
      const results = [];

      const req = idx.openCursor(range, "prev");
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) {
          resolve(results);
          return;
        }
        const task = cursor.value;
        if (task && task.id !== "general_focus") {
          const localCompDate = toLocalDateString(task.completedDate || task.completedDateIndex);
          if (localCompDate === target) {
            results.push(task);
          }
        }
        cursor.continue();
      };
      req.onerror = (e) => reject(e.target.error);
    });
  }

  /**
   * Aggregate completed task counts grouped by `goalId`.
   */
  async function countCompletedByGoal() {
    const db = await openDB();
    await ensureTasksIndexed(db);

    return new Promise((resolve, reject) => {
      const tx = db.transaction("tasks", "readonly");
      const store = tx.objectStore("tasks");
      const idx = store.index("by_completed");
      const counts = {};

      const req = idx.openCursor(IDBKeyRange.only(1));
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) {
          resolve(counts);
          return;
        }
        const task = cursor.value;
        if (task && task.id !== "general_focus" && typeof task.goalId === "string" && task.goalId) {
          counts[task.goalId] = (counts[task.goalId] || 0) + 1;
        }
        cursor.continue();
      };
      req.onerror = (e) => reject(e.target.error);
    });
  }

  /**
   * Lazy cursor-paginated fetch of completed tasks ordered newest-completed first.
   * Supports search (title, description, category, url), priority, category, and dateStr filters,
   * returning exact `matchedTotal` when filtered.
   */
  async function getCompletedTasksPage(options = {}) {
    const offset = Math.max(0, Number(options.offset) || 0);
    const limit = Math.max(1, Number(options.limit) || 50);
    const search = (options.search || "").trim().toLowerCase();
    const priority = options.priority || "All";
    const category = options.category || "All";
    const dateStr = toLocalDateString(options.dateStr || "");
    const hasFilters = Boolean(search) || priority !== "All" || category !== "All" || Boolean(dateStr);

    const db = await openDB();
    const coverage = await ensureTasksIndexed(db);

    return new Promise((resolve, reject) => {
      const tx = db.transaction("tasks", "readonly");
      const store = tx.objectStore("tasks");
      const idx = store.index("by_completed_date");

      const range = dateStr
        ? IDBKeyRange.bound([1, shiftDateStr(dateStr, -1)], [1, `${shiftDateStr(dateStr, 1)}\uffff`])
        : IDBKeyRange.bound([1, ""], [1, "\uffff"]);

      let totalCompleted = coverage.covered ? coverage.completedCount : 0;
      if (!hasFilters && !coverage.covered) {
        const countReq = store.index("by_completed").count(IDBKeyRange.only(1));
        countReq.onsuccess = (ev) => { totalCompleted = ev.target.result || 0; };
      }

      const items = [];
      let matchedTotal = 0;
      let advanced = false;

      const cursorReq = idx.openCursor(range, "prev");
      cursorReq.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) {
          const total = hasFilters ? matchedTotal : totalCompleted;
          resolve({
            items,
            total,
            hasMore: hasFilters ? matchedTotal > offset + items.length : false,
            nextOffset: offset + items.length
          });
          return;
        }

        const task = cursor.value;

        if (!hasFilters) {
          if (offset > 0 && !advanced) {
            advanced = true;
            cursor.advance(offset);
            return;
          }
          if (task.id === "general_focus") {
            cursor.continue();
            return;
          }
          if (items.length < limit) {
            items.push(task);
            cursor.continue();
          } else {
            resolve({
              items,
              total: totalCompleted,
              hasMore: true,
              nextOffset: offset + items.length
            });
          }
          return;
        }

        if (task.id !== "general_focus") {
          const matchesSearch = !search
            || (task.title && task.title.toLowerCase().includes(search))
            || (task.description && task.description.toLowerCase().includes(search))
            || (task.category && task.category.toLowerCase().includes(search))
            || (task.url && task.url.toLowerCase().includes(search));
          const matchesPriority = priority === "All" || task.priority === priority;
          const matchesCategory = category === "All" || task.category === category;
          const matchesDate = !dateStr || toLocalDateString(task.completedDate || task.completedDateIndex) === dateStr;

          if (matchesSearch && matchesPriority && matchesCategory && matchesDate) {
            if (matchedTotal >= offset && items.length < limit) {
              items.push(task);
            }
            matchedTotal += 1;
          }
        }
        cursor.continue();
      };
      cursorReq.onerror = (e) => reject(e.target.error);
    });
  }

  async function getPreference(key, defaultValue) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("preferences", "readonly");
      const req = tx.objectStore("preferences").get(key);
      req.onsuccess = (e) => {
        const res = e.target.result;
        resolve(res ? res.value : defaultValue);
      };
      req.onerror = (e) => reject(e.target.error);
    });
  }

  async function savePreference(key, value) {
    await putItem("preferences", { key, value });
  }

  async function getAllPreferences() {
    const rows = await getAllItems("preferences");
    const map = {};
    for (let i = 0; i < rows.length; i++) {
      if (rows[i] && rows[i].key !== undefined) {
        map[rows[i].key] = rows[i].value;
      }
    }
    return map;
  }

  // -------------------------------------------------------------------------
  // Unified Gemini API Key & Extension Local Storage Helpers
  // -------------------------------------------------------------------------
  async function getManagedApiKey() {
    if (typeof chrome !== "undefined" && chrome.storage?.managed) {
      try {
        const policy = await chrome.storage.managed.get(STORAGE_KEY_API_KEY);
        const managedKey = policy?.[STORAGE_KEY_API_KEY];
        if (typeof managedKey === "string" && managedKey.trim()) return managedKey.trim();
      } catch (_) {}
    }
    return "";
  }

  async function getApiKey() {
    const managedKey = await getManagedApiKey();
    if (managedKey) return managedKey;
    let key = "";
    if (hasChromeLocalStorage()) {
      try {
        const res = await chrome.storage.local.get(STORAGE_KEY_API_KEY);
        if (res && typeof res[STORAGE_KEY_API_KEY] === "string") {
          key = res[STORAGE_KEY_API_KEY].trim();
        }
      } catch (err) {
        console.warn("AuroraStorage: chrome.storage.local getApiKey failed:", err);
      }
    }

    if (!key) {
      try {
        const localKey = (localStorage.getItem(STORAGE_KEY_API_KEY) || "").trim();
        if (localKey) {
          key = localKey;
          if (hasChromeLocalStorage()) {
            chrome.storage.local.set({ [STORAGE_KEY_API_KEY]: key }).catch(() => {});
          }
        }
      } catch (_) {}
    }

    return key;
  }

  async function setApiKey(rawKey) {
    const key = (rawKey || "").trim();
    if (await getManagedApiKey()) throw new Error("Your organization manages this connection.");
    if (hasChromeLocalStorage()) {
      await chrome.storage.local.set({ [STORAGE_KEY_API_KEY]: key });
      try { localStorage.removeItem(STORAGE_KEY_API_KEY); } catch (_) {}
    } else {
      localStorage.setItem(STORAGE_KEY_API_KEY, key);
    }
    broadcastSync("API_KEY_CHANGED", { hasKey: Boolean(key) });
    return key;
  }

  async function clearApiKey() {
    if (hasChromeLocalStorage()) {
      try {
        await chrome.storage.local.remove([STORAGE_KEY_API_KEY, STORAGE_KEY_MODELS]);
      } catch (err) {
        console.warn("AuroraStorage: chrome.storage.local clearApiKey failed:", err);
      }
    }
    try {
      localStorage.removeItem(STORAGE_KEY_API_KEY);
      localStorage.removeItem(STORAGE_KEY_MODELS);
    } catch (_) {}
    broadcastSync("API_KEY_CHANGED", { hasKey: false });
    return true;
  }

  async function getExtensionLocal(key, fallback = null) {
    if (hasChromeLocalStorage()) {
      try {
        const res = await chrome.storage.local.get(key);
        if (res && res[key] !== undefined) return res[key];
      } catch (_) {}
    }
    try {
      const raw = localStorage.getItem(key);
      if (raw !== null) {
        try {
          return JSON.parse(raw);
        } catch (_) {
          return raw;
        }
      }
    } catch (_) {}
    return fallback;
  }

  async function setExtensionLocal(key, value) {
    if (hasChromeLocalStorage()) {
      try {
        await chrome.storage.local.set({ [key]: value });
      } catch (_) {}
    }
    try {
      if (value === undefined || value === null) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
      }
    } catch (_) {}
    return value;
  }

  // -------------------------------------------------------------------------
  // Cross-Context Sync via BroadcastChannel("aurora_sync") & chrome.storage.onChanged
  // -------------------------------------------------------------------------
  let chromeStorageBridgeBound = false;

  function notifySyncListeners(msg) {
    syncListeners.forEach((cb) => {
      try {
        cb(msg);
      } catch (err) {
        console.error("AuroraStorage: sync listener error:", err);
      }
    });
  }

  function ensureSyncChannel() {
    if (!chromeStorageBridgeBound && typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
      chromeStorageBridgeBound = true;
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local" && areaName !== "managed") return;
        if (changes[STORAGE_KEY_API_KEY]) {
          const hasKey = Boolean(changes[STORAGE_KEY_API_KEY].newValue);
          notifySyncListeners({ type: "API_KEY_CHANGED", hasKey, sourceId: "chrome_storage", ts: Date.now() });
        }
        if (areaName !== "local") return;
        if (changes.aurora_timer_state && changes.aurora_timer_state.newValue) {
          notifySyncListeners({
            type: "TIMER_SYNC",
            state: changes.aurora_timer_state.newValue,
            sourceId: "chrome_storage",
            ts: Date.now()
          });
        }
        if (changes.aurora_pending_captures && Array.isArray(changes.aurora_pending_captures.newValue)) {
          notifySyncListeners({
            type: "PENDING_CAPTURES_UPDATED",
            count: changes.aurora_pending_captures.newValue.length,
            sourceId: "chrome_storage",
            ts: Date.now()
          });
        }
        if (changes[SYNC_STATUS_LOCAL_KEY]) {
          notifySyncListeners({
            type: "SYNC_STATUS_CHANGED",
            status: changes[SYNC_STATUS_LOCAL_KEY].newValue || null,
            sourceId: "chrome_storage",
            ts: Date.now()
          });
        }
      });
    }

    if (syncChannel || typeof BroadcastChannel === "undefined") return syncChannel;
    try {
      syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
      syncChannel.onmessage = (event) => {
        const msg = event.data;
        if (!msg || msg.sourceId === TAB_ID) return;
        if (msg.type === "DB_PREPARE_WIPE" || msg.type === "DB_RESET") {
          closeActiveConnection();
        }
        notifySyncListeners(msg);
      };
    } catch (err) {
      console.warn("AuroraStorage: BroadcastChannel unavailable:", err);
      syncChannel = null;
    }
    return syncChannel;
  }

  function broadcastSync(type, payload = {}) {
    const ch = ensureSyncChannel();
    if (!ch) return;
    try {
      ch.postMessage({
        type,
        ...(payload && typeof payload === "object" ? payload : {}),
        payload,
        sourceId: TAB_ID,
        ts: Date.now()
      });
    } catch (err) {
      console.warn("AuroraStorage: BroadcastChannel post failed:", err);
    }
  }

  function broadcastDataChanged(store = "all") {
    broadcastSync("DATA_CHANGED", { store });
  }

  function onSync(callback) {
    if (typeof callback !== "function") return () => {};
    ensureSyncChannel();
    syncListeners.add(callback);
    return () => {
      syncListeners.delete(callback);
    };
  }

  // -------------------------------------------------------------------------
  // Initialization, Legacy Migration, and Boot Loading
  // -------------------------------------------------------------------------
  async function init() {
    await openDB();

    let legacyTasksExist = false;
    try {
      legacyTasksExist = localStorage.getItem("aurora_tasks") !== null;
    } catch (_) {}

    if (legacyTasksExist) {
      const parseLocal = (k, fallback) => {
        try {
          const raw = localStorage.getItem(k);
          return raw ? JSON.parse(raw) : fallback;
        } catch (_) {
          return fallback;
        }
      };

      const oldTasks = parseLocal("aurora_tasks", []);
      const oldRoutines = parseLocal("aurora_routines", []);
      const oldHabits = parseLocal("aurora_habits", []);
      const oldJournal = parseLocal("aurora_journal", {});
      const oldNextId = parseInt(localStorage.getItem("aurora_next_id") || "1", 10) || 1;
      const oldPrefs = parseLocal("aurora_routines_prefs", { wakeUpTime: "06:00", sleepTime: "23:00" });
      const oldTheme = localStorage.getItem("aurora_theme") || "dark";
      const oldAccent = localStorage.getItem("aurora_accent") || "indigo";
      const oldSidebarCollapsed = localStorage.getItem("aurora_sidebar_collapsed") === "true";
      const oldNotifsEnabled = localStorage.getItem("aurora_notifications_enabled") !== "false";
      const oldBannerDismissed = localStorage.getItem("aurora_banner_dismissed") === "true";

      const journalRows = Object.keys(oldJournal).map((dateStr) => ({
        dateStr,
        ...oldJournal[dateStr]
      }));

      const prefRows = [
        { key: "next_id", value: oldNextId },
        { key: "routine_prefs", value: oldPrefs },
        { key: "theme", value: oldTheme },
        { key: "accent", value: oldAccent },
        { key: "sidebar_collapsed", value: oldSidebarCollapsed },
        { key: "notifications_enabled", value: oldNotifsEnabled },
        { key: "banner_dismissed", value: oldBannerDismissed },
        { key: SYNC_MODE_PREF, value: "off" },
        { key: SYNC_DEVICE_ID_PREF, value: generateDeviceId() },
        { key: "sync_completed_window_days", value: 30 }
      ];

      await Promise.all([
        putBatch("tasks", oldTasks),
        putBatch("routines", oldRoutines),
        putBatch("habits", oldHabits),
        putBatch("journal", journalRows),
        putBatch("preferences", prefRows)
      ]);

      const keysToRemove = [
        "aurora_tasks", "aurora_next_id", "aurora_theme", "aurora_accent",
        "aurora_routines", "aurora_routines_prefs", "aurora_habits", "aurora_journal",
        "aurora_sidebar_collapsed", "aurora_notifications_enabled", "aurora_banner_dismissed",
        "indigo_tasks", "indigo_next_id", "indigo_theme", "indigo_accent", "indigo_notifications_enabled"
      ];
      keysToRemove.forEach((k) => {
        try { localStorage.removeItem(k); } catch (_) {}
      });
      return;
    }

    const existingPrefs = await getAllPreferences();
    const defaultPrefs = {
      next_id: 1,
      routine_prefs: { wakeUpTime: "06:00", sleepTime: "23:00" },
      theme: "dark",
      accent: "indigo",
      ui_style: "atelier",
      sync_mode: existingPrefs[TASK_SYNC_PREF] === true ? "chrome_sync" : "off",
      sync_device_id: generateDeviceId(),
      sync_completed_window_days: 30
    };

    const missingPrefs = [];
    Object.keys(defaultPrefs).forEach((k) => {
      if (existingPrefs[k] === undefined) {
        missingPrefs.push({ key: k, value: defaultPrefs[k] });
      }
    });
    if (missingPrefs.length > 0) {
      await putBatch("preferences", missingPrefs);
    }
  }

  function buildPreferencesObject(prefsMap = {}) {
    const engine = getSyncEngine();
    const xpByDevice = isPlainObject(prefsMap.xp_by_device) ? { ...prefsMap.xp_by_device } : null;
    const computedXp = xpByDevice && Object.keys(xpByDevice).length > 0
      ? (engine && typeof engine.computeTotalXp === "function"
        ? engine.computeTotalXp(xpByDevice)
        : Object.values(xpByDevice).reduce((sum, n) => sum + Math.max(0, Number(n) || 0), 0))
      : Math.max(0, Number(prefsMap.xp_total) || 0);

    const syncMode = typeof prefsMap[SYNC_MODE_PREF] === "string" && prefsMap[SYNC_MODE_PREF]
      ? prefsMap[SYNC_MODE_PREF]
      : (prefsMap[TASK_SYNC_PREF] === true ? "chrome_sync" : "off");

    const rawWindow = Number(prefsMap.sync_completed_window_days);
    const syncCompletedWindowDays = Number.isFinite(rawWindow) && rawWindow >= 0 ? rawWindow : 30;

    return {
      nextId: prefsMap.next_id !== undefined ? prefsMap.next_id : 1,
      routinePrefs: prefsMap.routine_prefs || { wakeUpTime: "06:00", sleepTime: "23:00" },
      theme: prefsMap.theme || "dark",
      accent: prefsMap.accent || "indigo",
      sidebarCollapsed: Boolean(prefsMap.sidebar_collapsed),
      notificationsEnabled: prefsMap.notifications_enabled !== false,
      bannerDismissed: Boolean(prefsMap.banner_dismissed),
      uiStyle: prefsMap.ui_style || "atelier",
      alarmSound: prefsMap.alarm_sound || "default_beeps",
      personalityProfile: prefsMap.personality_profile || null,
      welcomeDialogShown: Boolean(prefsMap.welcome_dialog_shown),
      tomorrowPlan: prefsMap.tomorrow_plan || null,
      xpByDevice,
      xpTotal: computedXp,
      timerPrefs: isPlainObject(prefsMap.timer_prefs) ? { ...prefsMap.timer_prefs } : null,
      soundChimesEnabled: prefsMap.sound_chimes_enabled !== false,
      taskSortMode: typeof prefsMap.task_sort_mode === "string" && prefsMap.task_sort_mode
        ? prefsMap.task_sort_mode
        : "manual",
      syncCompletedWindowDays,
      syncMode,
      syncDeviceId: typeof prefsMap[SYNC_DEVICE_ID_PREF] === "string" ? prefsMap[SYNC_DEVICE_ID_PREF] : "",
      syncAccountId: typeof prefsMap[SYNC_ACCOUNT_ID_PREF] === "string" ? prefsMap[SYNC_ACCOUNT_ID_PREF] : "",
      graceShieldWeek: typeof prefsMap.grace_shield_week === "string" ? prefsMap.grace_shield_week : "",
      graceShieldUsed: Boolean(prefsMap.grace_shield_used),
      eveningPlanningStreak: Number(prefsMap.evening_planning_streak) || 0,
      eveningClosureDismissed: typeof prefsMap.evening_closure_dismissed === "string" ? prefsMap.evening_closure_dismissed : "",
      overdueNotifiedDate: typeof prefsMap.overdue_notified_date === "string" ? prefsMap.overdue_notified_date : ""
    };
  }

  /**
   * Fast boot loader: loads active tasks, goals, routines, habits, journal, preferences,
   * today's completed tasks, and per-goal completed counts.
   */
  async function loadInitialData(todayStr = toLocalDateString(new Date())) {
    const [
      activeTasks,
      completedCount,
      goals,
      routines,
      habits,
      journalList,
      prefsMap,
      todayCompletedTasks,
      goalCompletedCounts
    ] = await Promise.all([
      getActiveTasks(),
      getCompletedCount(),
      getAllItems(GOALS_STORE),
      getAllItems("routines"),
      getAllItems("habits"),
      getAllItems("journal"),
      getAllPreferences(),
      getCompletedTasksForDate(todayStr),
      countCompletedByGoal()
    ]);

    const journal = {};
    for (let i = 0; i < journalList.length; i++) {
      const { dateStr, ...entry } = journalList[i];
      if (dateStr) journal[dateStr] = entry;
    }

    return {
      tasks: activeTasks,
      completedCount,
      goals,
      routines,
      habits,
      journal,
      preferences: buildPreferencesObject(prefsMap),
      todayCompletedTasks,
      goalCompletedCounts
    };
  }

  /**
   * Full data loader (includes completed tasks and goals) for insights/export/backward compatibility.
   */
  async function loadAllData() {
    const [tasks, goals, routines, habits, journalList, prefsMap] = await Promise.all([
      getAllItems("tasks"),
      getAllItems(GOALS_STORE),
      getAllItems("routines"),
      getAllItems("habits"),
      getAllItems("journal"),
      getAllPreferences()
    ]);

    const journal = {};
    for (let i = 0; i < journalList.length; i++) {
      const { dateStr, ...entry } = journalList[i];
      if (dateStr) journal[dateStr] = entry;
    }

    return {
      tasks,
      goals,
      routines,
      habits,
      journal,
      preferences: buildPreferencesObject(prefsMap)
    };
  }

  function stripTransientTaskFields(task) {
    if (!task || typeof task !== "object") return task;
    const { _searchText, _createdAtMs, ...clean } = task;
    return clean;
  }

  // -------------------------------------------------------------------------
  // Sync Helper APIs for chrome_task_sync.js (AuroraSyncCoordinator)
  // -------------------------------------------------------------------------
  async function getDirtySyncRecords() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(SYNC_STATE_STORE, "readonly");
      const store = tx.objectStore(SYNC_STATE_STORE);
      if (store.indexNames.contains("by_dirty")) {
        const req = store.index("by_dirty").getAll(IDBKeyRange.only(1));
        req.onsuccess = (e) => resolve(e.target.result || []);
        req.onerror = (e) => reject(e.target.error);
      } else {
        const req = store.getAll();
        req.onsuccess = (e) => resolve((e.target.result || []).filter((r) => r && r.dirtyFlag === 1));
        req.onerror = (e) => reject(e.target.error);
      }
    });
  }

  function isTombstoneExpired(deletedAt, nowMs = Date.now()) {
    const engine = getSyncEngine();
    if (engine && typeof engine.isTombstoneExpired === "function") {
      return engine.isTombstoneExpired(deletedAt, nowMs);
    }
    const delMs = Array.isArray(deletedAt) ? Number(deletedAt[0]) : toTimestampMs(deletedAt);
    if (!Number.isFinite(delMs) || delMs <= 0) return false;
    return nowMs - delMs > TOMBSTONE_TTL_MS;
  }

  async function buildSyncEntries(options = {}) {
    const engine = getSyncEngine();
    const prefixes = engine?.KEY_PREFIXES || {
      manifest: "au_m",
      prefs: "au_p",
      general_focus: "au_fg",
      task: "au_t_",
      goal: "au_g_",
      habit: "au_h_",
      routine: "au_r_",
      journal: "au_j_"
    };

    const db = await openDB();
    const raw = await new Promise((resolve, reject) => {
      const stores = ["tasks", GOALS_STORE, "habits", "routines", "journal", "preferences", SYNC_STATE_STORE];
      const tx = db.transaction(stores, "readonly");
      const out = {};
      stores.forEach((name) => {
        const req = tx.objectStore(name).getAll();
        req.onsuccess = (e) => { out[name] = e.target.result || []; };
        req.onerror = (e) => reject(e.target.error);
      });
      tx.oncomplete = () => resolve(out);
      tx.onerror = (e) => reject(e.target.error || tx.error);
    });

    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const prefsMap = {};
    for (let i = 0; i < raw.preferences.length; i++) {
      const p = raw.preferences[i];
      if (p && p.key !== undefined) prefsMap[p.key] = p.value;
    }

    const deviceId = typeof prefsMap[SYNC_DEVICE_ID_PREF] === "string" && prefsMap[SYNC_DEVICE_ID_PREF]
      ? prefsMap[SYNC_DEVICE_ID_PREF]
      : generateDeviceId();
    const syncAccountId = options.accountId !== undefined
      ? String(options.accountId || "")
      : String(prefsMap[SYNC_ACCOUNT_ID_PREF] || "");
    const rawWin = Number(options.completedWindowDays ?? prefsMap.sync_completed_window_days);
    const completedWindowDays = Number.isFinite(rawWin) && rawWin >= 0 ? rawWin : 30;
    const completedCutoffMs = nowMs - completedWindowDays * DAY_MS;
    const journalCutoffStr = shiftDateStr(toLocalDateString(new Date(nowMs)), -JOURNAL_WINDOW_DAYS);

    const syncStateByKey = new Map();
    for (let i = 0; i < raw[SYNC_STATE_STORE].length; i++) {
      const s = raw[SYNC_STATE_STORE][i];
      if (s && s.entityKey) syncStateByKey.set(s.entityKey, s);
    }

    const taskIdToSyncId = new Map();
    for (let i = 0; i < raw.tasks.length; i++) {
      const t = raw.tasks[i];
      if (t && t.id !== "general_focus" && t.syncId) {
        taskIdToSyncId.set(String(t.id), t.syncId);
      }
    }

    const entries = [];
    const dirtyKeys = [];

    if (options.includeManifest !== false) {
      entries.push({
        key: prefixes.manifest,
        value: {
          schemaVer: 2,
          accountId: syncAccountId,
          updatedAt: nowMs,
          devices: {
            ...(isPlainObject(options.existingDevices) ? options.existingDevices : {}),
            [deviceId]: nowMs
          }
        },
        priority: 1
      });
    }

    // Preferences (`au_p`)
    const syncableSet = getSyncablePrefSet();
    const syncablePrefs = {};
    for (const key of syncableSet) {
      if (prefsMap[key] !== undefined) {
        if (key === "tomorrow_plan" && isPlainObject(prefsMap[key])) {
          const plan = { ...prefsMap[key] };
          if (plan.keystoneTaskId != null && !plan.keystoneTaskSyncId) {
            plan.keystoneTaskSyncId = taskIdToSyncId.get(String(plan.keystoneTaskId)) || null;
          }
          if (Array.isArray(plan.items)) {
            plan.items = plan.items.map((item) => (
              item && typeof item === "object"
                ? {
                  ...item,
                  taskSyncId: item.taskSyncId || (item.taskId != null ? taskIdToSyncId.get(String(item.taskId)) || null : null)
                }
                : item
            ));
          }
          syncablePrefs[key] = plan;
        } else {
          syncablePrefs[key] = prefsMap[key];
        }
      }
    }
    const prefsState = syncStateByKey.get("prefs:prefs");
    if (Object.keys(syncablePrefs).length > 0) {
      entries.push({
        key: prefixes.prefs,
        entityKey: "prefs:prefs",
        changeId: prefsState?.changeId || "",
        updatedAt: prefsState?.updatedAt || nowMs,
        value: {
          v: syncablePrefs,
          ft: isPlainObject(prefsState?.ft) ? prefsState.ft : {},
          cid: prefsState?.changeId || ""
        }
      });
      if (prefsState?.dirtyFlag === 1) dirtyKeys.push({ entityKey: "prefs:prefs", changeId: prefsState.changeId });
    }

    // Tasks + general_focus
    for (let i = 0; i < raw.tasks.length; i++) {
      const task = normalizeTask(raw.tasks[i]);
      if (task.id === "general_focus") {
        const sessions = syncTaskFields(task).focusSessions;
        if (sessions.length > 0) {
          const gfState = syncStateByKey.get("general_focus:general_focus");
          entries.push({
            key: prefixes.general_focus,
            entityKey: "general_focus:general_focus",
            changeId: gfState?.changeId || "",
            updatedAt: gfState?.updatedAt || task.updatedAt || nowMs,
            value: {
              v: { focusSessions: sessions },
              cid: gfState?.changeId || ""
            }
          });
          if (gfState?.dirtyFlag === 1) {
            dirtyKeys.push({ entityKey: "general_focus:general_focus", changeId: gfState.changeId });
          }
        }
        continue;
      }

      if (task.completed) {
        if (completedWindowDays === 0) continue;
        const compMs = toTimestampMs(task.completedDate) || task.updatedAt || 0;
        if (compMs < completedCutoffMs) continue;
      }

      const entityKey = `task:${task.syncId}`;
      const state = syncStateByKey.get(entityKey);
      const cid = state?.changeId || "";
      entries.push({
        key: `${prefixes.task}${task.syncId}`,
        entityKey,
        changeId: cid,
        completed: task.completed,
        dueDate: task.dueDate,
        completedDate: task.completedDate || "",
        updatedAt: state?.updatedAt || task.updatedAt,
        value: {
          v: syncTaskFields(task),
          ft: isPlainObject(state?.ft) && Object.keys(state.ft).length > 0 ? state.ft : task.ft,
          cid
        }
      });
      if (state?.dirtyFlag === 1) dirtyKeys.push({ entityKey, changeId: cid });
    }

    // Goals
    for (let i = 0; i < raw[GOALS_STORE].length; i++) {
      const goal = normalizeGoal(raw[GOALS_STORE][i]);
      if (goal.status !== "active") {
        const refMs = toTimestampMs(goal.completedAt) || goal.updatedAt || 0;
        if (nowMs - refMs > GOAL_ARCHIVE_SYNC_WINDOW_MS) continue;
      }
      const entityKey = `goal:${goal.syncId}`;
      const state = syncStateByKey.get(entityKey);
      const cid = state?.changeId || "";
      entries.push({
        key: `${prefixes.goal}${goal.syncId}`,
        entityKey,
        changeId: cid,
        updatedAt: state?.updatedAt || goal.updatedAt,
        value: {
          v: { ...syncGoalFields(goal), updatedAt: goal.updatedAt },
          ft: isPlainObject(state?.ft) && Object.keys(state.ft).length > 0 ? state.ft : goal.ft,
          cid
        }
      });
      if (state?.dirtyFlag === 1) dirtyKeys.push({ entityKey, changeId: cid });
    }

    // Habits
    for (let i = 0; i < raw.habits.length; i++) {
      const habit = normalizeHabit(raw.habits[i]);
      const entityKey = `habit:${habit.syncId}`;
      const state = syncStateByKey.get(entityKey);
      const cid = state?.changeId || "";
      entries.push({
        key: `${prefixes.habit}${habit.syncId}`,
        entityKey,
        changeId: cid,
        updatedAt: state?.updatedAt || habit.updatedAt,
        value: {
          v: { ...syncHabitFields(habit), updatedAt: habit.updatedAt },
          ft: isPlainObject(state?.ft) && Object.keys(state.ft).length > 0 ? state.ft : habit.ft,
          cid
        }
      });
      if (state?.dirtyFlag === 1) dirtyKeys.push({ entityKey, changeId: cid });
    }

    // Routines
    for (let i = 0; i < raw.routines.length; i++) {
      const routine = normalizeRoutine(raw.routines[i]);
      const resolvedTaskSyncId = routine.taskSyncId
        || (routine.taskId != null ? (taskIdToSyncId.get(String(routine.taskId)) || null) : null);
      const entityKey = `routine:${routine.syncId}`;
      const state = syncStateByKey.get(entityKey);
      const cid = state?.changeId || "";
      entries.push({
        key: `${prefixes.routine}${routine.syncId}`,
        entityKey,
        changeId: cid,
        updatedAt: state?.updatedAt || routine.updatedAt,
        value: {
          v: { ...syncRoutineFields(routine), taskSyncId: resolvedTaskSyncId, updatedAt: routine.updatedAt },
          ft: isPlainObject(state?.ft) && Object.keys(state.ft).length > 0 ? state.ft : routine.ft,
          cid
        }
      });
      if (state?.dirtyFlag === 1) dirtyKeys.push({ entityKey, changeId: cid });
    }

    // Journal (rolling 90d window)
    for (let i = 0; i < raw.journal.length; i++) {
      const entry = normalizeJournal(raw.journal[i]);
      if (!entry.dateStr || (journalCutoffStr && entry.dateStr < journalCutoffStr)) continue;
      const entityKey = `journal:${entry.syncId}`;
      const state = syncStateByKey.get(entityKey);
      const cid = state?.changeId || "";
      const compactDate = entry.dateStr.replace(/-/g, "");
      entries.push({
        key: `${prefixes.journal}${compactDate}`,
        entityKey,
        changeId: cid,
        updatedAt: state?.updatedAt || entry.updatedAt,
        value: {
          v: { ...syncJournalFields(entry), updatedAt: entry.updatedAt },
          ft: isPlainObject(state?.ft) && Object.keys(state.ft).length > 0 ? state.ft : entry.ft,
          cid
        }
      });
      if (state?.dirtyFlag === 1) dirtyKeys.push({ entityKey, changeId: cid });
    }

    // Active tombstones (within 30-day TTL)
    const activeEntryKeys = new Set(entries.map((e) => e.entityKey).filter(Boolean));
    for (const state of syncStateByKey.values()) {
      if (!state || state.deletedAt == null || activeEntryKeys.has(state.entityKey)) continue;
      if (isTombstoneExpired(state.deletedAt, nowMs)) continue;
      let prefix = "";
      if (state.entityType === "task") prefix = prefixes.task;
      else if (state.entityType === "goal") prefix = prefixes.goal;
      else if (state.entityType === "habit") prefix = prefixes.habit;
      else if (state.entityType === "routine") prefix = prefixes.routine;
      else if (state.entityType === "journal") prefix = prefixes.journal;
      if (!prefix) continue;
      const keySuffix = state.entityType === "journal" ? String(state.syncId).replace(/-/g, "") : state.syncId;
      entries.push({
        key: `${prefix}${keySuffix}`,
        entityKey: state.entityKey,
        changeId: state.changeId || "",
        isTombstone: true,
        updatedAt: state.deletedAt,
        value: {
          v: null,
          del: [state.deletedAt, deviceId],
          cid: state.changeId || ""
        }
      });
      if (state.dirtyFlag === 1) dirtyKeys.push({ entityKey: state.entityKey, changeId: state.changeId || "" });
    }

    return {
      entries,
      deviceId,
      syncCompletedWindowDays: completedWindowDays,
      dirtyKeys
    };
  }

  function parseRemoteBundleInput(remoteBundle, prefixes) {
    const parsed = {
      tasks: [],
      goals: [],
      habits: [],
      routines: [],
      journal: [],
      generalFocus: null,
      prefs: null
    };
    if (!remoteBundle || typeof remoteBundle !== "object") return parsed;

    if (Array.isArray(remoteBundle.tasks) || Array.isArray(remoteBundle.goals) || Array.isArray(remoteBundle.habits)
      || Array.isArray(remoteBundle.routines) || Array.isArray(remoteBundle.journal)
      || remoteBundle.prefs || remoteBundle.general_focus || remoteBundle.generalFocus) {
      if (Array.isArray(remoteBundle.tasks)) {
        for (const t of remoteBundle.tasks) parsed.tasks.push({ syncId: t?.syncId || t?.v?.syncId, record: t });
      }
      if (Array.isArray(remoteBundle.goals)) {
        for (const g of remoteBundle.goals) parsed.goals.push({ syncId: g?.syncId || g?.v?.syncId || g?.id || g?.v?.id, record: g });
      }
      if (Array.isArray(remoteBundle.habits)) {
        for (const h of remoteBundle.habits) parsed.habits.push({ syncId: h?.syncId || h?.v?.syncId, record: h });
      }
      if (Array.isArray(remoteBundle.routines)) {
        for (const r of remoteBundle.routines) parsed.routines.push({ syncId: r?.syncId || r?.v?.syncId, record: r });
      }
      if (Array.isArray(remoteBundle.journal)) {
        for (const j of remoteBundle.journal) parsed.journal.push({ syncId: j?.dateStr || j?.v?.dateStr || j?.syncId, record: j });
      }
      parsed.generalFocus = remoteBundle.general_focus || remoteBundle.generalFocus || null;
      parsed.prefs = remoteBundle.prefs || remoteBundle.preferences || null;
      return parsed;
    }

    const source = isPlainObject(remoteBundle.records) ? remoteBundle.records : remoteBundle;
    for (const [key, val] of Object.entries(source)) {
      if (!val || typeof val !== "object") continue;
      if (key === prefixes.prefs) {
        parsed.prefs = val;
      } else if (key === prefixes.general_focus) {
        parsed.generalFocus = val;
      } else if (key.startsWith(prefixes.task)) {
        parsed.tasks.push({ syncId: key.slice(prefixes.task.length), record: val });
      } else if (key.startsWith(prefixes.goal)) {
        parsed.goals.push({ syncId: key.slice(prefixes.goal.length), record: val });
      } else if (key.startsWith(prefixes.habit)) {
        parsed.habits.push({ syncId: key.slice(prefixes.habit.length), record: val });
      } else if (key.startsWith(prefixes.routine)) {
        parsed.routines.push({ syncId: key.slice(prefixes.routine.length), record: val });
      } else if (key.startsWith(prefixes.journal)) {
        const rawDate = key.slice(prefixes.journal.length);
        const dateStr = rawDate.length === 8 && /^\d{8}$/.test(rawDate)
          ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
          : (val.v?.dateStr || val.dateStr || rawDate);
        parsed.journal.push({ syncId: dateStr, record: val });
      }
    }
    return parsed;
  }

  function detectRemoteClockSkew(engine, record, nowMs) {
    if (!engine || typeof engine.isClockSkewed !== "function" || !record || typeof record !== "object") {
      return false;
    }
    const inner = isPlainObject(record.v) ? record.v : record;
    const ft = isPlainObject(record.ft) ? record.ft : (isPlainObject(inner?.ft) ? inner.ft : {});
    if (engine.isClockSkewed(record.del, nowMs) || engine.isClockSkewed(inner?.updatedAt, nowMs)) return true;
    for (const stamp of Object.values(ft)) {
      if (engine.isClockSkewed(stamp, nowMs)) return true;
    }
    if (isPlainObject(inner?.historyFt)) {
      for (const stamp of Object.values(inner.historyFt)) {
        if (engine.isClockSkewed(stamp, nowMs)) return true;
      }
    }
    return false;
  }

  /**
   * Apply a reconciled remote bundle (either flat `au_*` map or typed lists) atomically
   * into IndexedDB using `AuroraSyncEngine.mergeEntity`, cleaning stale task refs on delete.
   */
  async function applyRemoteSyncBundle(remoteBundle, options = {}) {
    const engine = getSyncEngine();
    if (!engine) {
      throw new Error("AuroraSyncEngine is required for applyRemoteSyncBundle.");
    }
    const prefixes = engine.KEY_PREFIXES;
    const parsed = parseRemoteBundleInput(remoteBundle, prefixes);
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const db = await openDB();

    return new Promise((resolve, reject) => {
      const stores = ["tasks", GOALS_STORE, "habits", "routines", "journal", "preferences", SYNC_STATE_STORE];
      const tx = db.transaction(stores, "readwrite");
      const tasksStore = tx.objectStore("tasks");
      const goalsStore = tx.objectStore(GOALS_STORE);
      const habitsStore = tx.objectStore("habits");
      const routinesStore = tx.objectStore("routines");
      const journalStore = tx.objectStore("journal");
      const prefsStore = tx.objectStore("preferences");
      const syncStateStore = tx.objectStore(SYNC_STATE_STORE);

      const state = {};
      let pending = stores.length;
      const changedStores = new Set();
      const deletedTaskIds = [];
      const deletedTaskSyncIds = [];
      let clockSkewDetected = false;
      let appliedCount = 0;

      const onLoaded = () => {
        pending -= 1;
        if (pending > 0) return;

        const syncStateByKey = new Map();
        for (const s of state[SYNC_STATE_STORE]) {
          if (s && s.entityKey) syncStateByKey.set(s.entityKey, s);
        }

        const prefsMap = {};
        for (const p of state.preferences) {
          if (p && p.key !== undefined) prefsMap[p.key] = p.value;
        }
        const deviceId = typeof prefsMap[SYNC_DEVICE_ID_PREF] === "string" && prefsMap[SYNC_DEVICE_ID_PREF]
          ? prefsMap[SYNC_DEVICE_ID_PREF]
          : generateDeviceId();

        let generalFocusTask = null;
        const tasksBySyncId = new Map();
        for (const t of state.tasks) {
          if (t.id === "general_focus") generalFocusTask = t;
          else if (t.syncId) tasksBySyncId.set(t.syncId, t);
        }

        const goalsBySyncId = new Map();
        for (const g of state[GOALS_STORE]) {
          if (g.syncId) goalsBySyncId.set(g.syncId, g);
        }

        const habitsBySyncId = new Map();
        for (const h of state.habits) {
          if (h.syncId) habitsBySyncId.set(h.syncId, h);
        }

        const routinesBySyncId = new Map();
        for (const r of state.routines) {
          if (r.syncId) routinesBySyncId.set(r.syncId, r);
        }

        const journalByDate = new Map();
        for (const j of state.journal) {
          if (j.dateStr) journalByDate.set(j.dateStr, j);
        }

        // 1. Goals first (tasks/habits reference goalId)
        for (const item of parsed.goals) {
          if (!item.syncId) continue;
          if (detectRemoteClockSkew(engine, item.record, nowMs)) clockSkewDetected = true;
          const entityKey = `goal:${item.syncId}`;
          const prevSync = syncStateByKey.get(entityKey);
          const localGoal = goalsBySyncId.get(item.syncId) || null;
          const localWrapped = localGoal
            ? { v: syncGoalFields(localGoal), ft: localGoal.ft || prevSync?.ft || {}, updatedAt: localGoal.updatedAt }
            : (prevSync?.deletedAt ? { v: null, del: prevSync.deletedAt } : null);

          const res = engine.mergeEntity("goal", localWrapped, item.record, {
            envelope: true,
            nowMs,
            localDeletedAt: !localGoal ? prevSync?.deletedAt : null
          });

          if (res.deleted) {
            if (localGoal) {
              goalsStore.delete(localGoal.id);
              goalsBySyncId.delete(item.syncId);
              changedStores.add(GOALS_STORE);
              appliedCount += 1;
            }
            if (!prevSync || prevSync.deletedAt !== res.deletedAt) {
              syncStateStore.put({
                entityKey,
                entityType: "goal",
                syncId: item.syncId,
                localId: localGoal?.id ?? prevSync?.localId ?? item.syncId,
                updatedAt: res.deletedAt,
                deletedAt: res.deletedAt,
                changeId: item.record?.cid || generateUUID(),
                dirtyFlag: 0,
                ft: {},
                payload: null
              });
            }
          } else if (res.record) {
            const localId = localGoal?.id ?? res.record.id ?? item.syncId;
            const mergedGoal = normalizeGoal({ ...localGoal, ...res.record, id: localId, syncId: item.syncId });
            if (!localGoal || JSON.stringify(syncGoalFields(localGoal)) !== JSON.stringify(syncGoalFields(mergedGoal))
              || localGoal.updatedAt !== mergedGoal.updatedAt) {
              goalsStore.put(mergedGoal);
              goalsBySyncId.set(item.syncId, mergedGoal);
              changedStores.add(GOALS_STORE);
              appliedCount += 1;
            }
            syncStateStore.put({
              entityKey,
              entityType: "goal",
              syncId: item.syncId,
              localId,
              updatedAt: mergedGoal.updatedAt,
              deletedAt: null,
              changeId: item.record?.cid || generateUUID(),
              dirtyFlag: res.resurrected ? 1 : 0,
              ft: mergedGoal.ft,
              payload: syncGoalFields(mergedGoal)
            });
          }
        }

        // 2. Tasks
        for (const item of parsed.tasks) {
          if (!item.syncId) continue;
          if (detectRemoteClockSkew(engine, item.record, nowMs)) clockSkewDetected = true;
          const entityKey = `task:${item.syncId}`;
          const prevSync = syncStateByKey.get(entityKey);
          const localTask = tasksBySyncId.get(item.syncId) || null;
          const localWrapped = localTask
            ? { v: syncTaskFields(localTask), ft: localTask.ft || prevSync?.ft || {}, updatedAt: localTask.updatedAt }
            : (prevSync?.deletedAt ? { v: null, del: prevSync.deletedAt } : null);

          const res = engine.mergeEntity("task", localWrapped, item.record, {
            envelope: true,
            nowMs,
            localDeletedAt: !localTask ? prevSync?.deletedAt : null
          });

          if (res.deleted) {
            if (localTask) {
              tasksStore.delete(localTask.id);
              tasksBySyncId.delete(item.syncId);
              deletedTaskIds.push(localTask.id);
              deletedTaskSyncIds.push(item.syncId);
              changedStores.add("tasks");
              appliedCount += 1;
            }
            if (!prevSync || prevSync.deletedAt !== res.deletedAt) {
              syncStateStore.put({
                entityKey,
                entityType: "task",
                syncId: item.syncId,
                localId: localTask?.id ?? prevSync?.localId ?? `${SYNCED_TASK_ID_PREFIX}${item.syncId}`,
                updatedAt: res.deletedAt,
                deletedAt: res.deletedAt,
                changeId: item.record?.cid || generateUUID(),
                dirtyFlag: 0,
                ft: {},
                payload: null
              });
            }
          } else if (res.record) {
            const localId = localTask?.id ?? `${SYNCED_TASK_ID_PREFIX}${item.syncId}`;
            const mergedTask = normalizeTask({
              ...localTask,
              ...res.record,
              id: localId,
              syncId: item.syncId,
              spawnedNextTaskId: localTask?.spawnedNextTaskId ?? null
            });
            if (!localTask || JSON.stringify(syncTaskFields(localTask)) !== JSON.stringify(syncTaskFields(mergedTask))
              || localTask.updatedAt !== mergedTask.updatedAt) {
              tasksStore.put(mergedTask);
              tasksBySyncId.set(item.syncId, mergedTask);
              changedStores.add("tasks");
              appliedCount += 1;
            }
            syncStateStore.put({
              entityKey,
              entityType: "task",
              syncId: item.syncId,
              localId,
              updatedAt: mergedTask.updatedAt,
              deletedAt: null,
              changeId: item.record?.cid || generateUUID(),
              dirtyFlag: res.resurrected ? 1 : 0,
              ft: mergedTask.ft,
              payload: syncTaskFields(mergedTask)
            });
          }
        }

        // 3. general_focus
        if (parsed.generalFocus) {
          const mergedGf = engine.mergeEntity("general_focus", generalFocusTask, parsed.generalFocus);
          const nextSessions = mergedGf?.focusSessions || [];
          const prevSessions = generalFocusTask?.focusSessions || [];
          if (JSON.stringify(prevSessions) !== JSON.stringify(nextSessions)) {
            const updatedGf = normalizeTask({
              ...(generalFocusTask || {
                id: "general_focus",
                title: "General Focus",
                category: "",
                completed: false,
                createdAt: new Date(nowMs).toISOString()
              }),
              focusSessions: nextSessions,
              updatedAt: nowMs
            });
            tasksStore.put(updatedGf);
            changedStores.add("tasks");
            appliedCount += 1;
            syncStateStore.put({
              entityKey: "general_focus:general_focus",
              entityType: "general_focus",
              syncId: "general_focus",
              localId: "general_focus",
              updatedAt: nowMs,
              deletedAt: null,
              changeId: parsed.generalFocus?.cid || generateUUID(),
              dirtyFlag: 0,
              ft: {},
              payload: { focusSessions: nextSessions }
            });
          }
        }

        // 4. Habits
        for (const item of parsed.habits) {
          if (!item.syncId) continue;
          if (detectRemoteClockSkew(engine, item.record, nowMs)) clockSkewDetected = true;
          const entityKey = `habit:${item.syncId}`;
          const prevSync = syncStateByKey.get(entityKey);
          const localHabit = habitsBySyncId.get(item.syncId) || null;
          const localWrapped = localHabit
            ? { v: syncHabitFields(localHabit), ft: localHabit.ft || prevSync?.ft || {}, updatedAt: localHabit.updatedAt }
            : (prevSync?.deletedAt ? { v: null, del: prevSync.deletedAt } : null);

          const res = engine.mergeEntity("habit", localWrapped, item.record, {
            envelope: true,
            nowMs,
            localDeletedAt: !localHabit ? prevSync?.deletedAt : null
          });

          if (res.deleted) {
            if (localHabit) {
              habitsStore.delete(localHabit.id);
              habitsBySyncId.delete(item.syncId);
              changedStores.add("habits");
              appliedCount += 1;
            }
            if (!prevSync || prevSync.deletedAt !== res.deletedAt) {
              syncStateStore.put({
                entityKey,
                entityType: "habit",
                syncId: item.syncId,
                localId: localHabit?.id ?? prevSync?.localId ?? `${SYNCED_TASK_ID_PREFIX}${item.syncId}`,
                updatedAt: res.deletedAt,
                deletedAt: res.deletedAt,
                changeId: item.record?.cid || generateUUID(),
                dirtyFlag: 0,
                ft: {},
                payload: null
              });
            }
          } else if (res.record) {
            const localId = localHabit?.id ?? `${SYNCED_TASK_ID_PREFIX}${item.syncId}`;
            const mergedHabit = normalizeHabit({ ...localHabit, ...res.record, id: localId, syncId: item.syncId });
            if (!localHabit || JSON.stringify(syncHabitFields(localHabit)) !== JSON.stringify(syncHabitFields(mergedHabit))
              || localHabit.updatedAt !== mergedHabit.updatedAt) {
              habitsStore.put(mergedHabit);
              habitsBySyncId.set(item.syncId, mergedHabit);
              changedStores.add("habits");
              appliedCount += 1;
            }
            syncStateStore.put({
              entityKey,
              entityType: "habit",
              syncId: item.syncId,
              localId,
              updatedAt: mergedHabit.updatedAt,
              deletedAt: null,
              changeId: item.record?.cid || generateUUID(),
              dirtyFlag: res.resurrected ? 1 : 0,
              ft: mergedHabit.ft,
              payload: syncHabitFields(mergedHabit)
            });
          }
        }

        // 5. Routines
        for (const item of parsed.routines) {
          if (!item.syncId) continue;
          if (detectRemoteClockSkew(engine, item.record, nowMs)) clockSkewDetected = true;
          const entityKey = `routine:${item.syncId}`;
          const prevSync = syncStateByKey.get(entityKey);
          const localRoutine = routinesBySyncId.get(item.syncId) || null;
          const localWrapped = localRoutine
            ? { v: syncRoutineFields(localRoutine), ft: localRoutine.ft || prevSync?.ft || {}, updatedAt: localRoutine.updatedAt }
            : (prevSync?.deletedAt ? { v: null, del: prevSync.deletedAt } : null);

          const res = engine.mergeEntity("routine", localWrapped, item.record, {
            envelope: true,
            nowMs,
            localDeletedAt: !localRoutine ? prevSync?.deletedAt : null
          });

          if (res.deleted) {
            if (localRoutine) {
              routinesStore.delete(localRoutine.id);
              routinesBySyncId.delete(item.syncId);
              changedStores.add("routines");
              appliedCount += 1;
            }
            if (!prevSync || prevSync.deletedAt !== res.deletedAt) {
              syncStateStore.put({
                entityKey,
                entityType: "routine",
                syncId: item.syncId,
                localId: localRoutine?.id ?? prevSync?.localId ?? `${SYNCED_TASK_ID_PREFIX}${item.syncId}`,
                updatedAt: res.deletedAt,
                deletedAt: res.deletedAt,
                changeId: item.record?.cid || generateUUID(),
                dirtyFlag: 0,
                ft: {},
                payload: null
              });
            }
          } else if (res.record) {
            const localId = localRoutine?.id ?? `${SYNCED_TASK_ID_PREFIX}${item.syncId}`;
            const linkedTask = res.record.taskSyncId ? tasksBySyncId.get(res.record.taskSyncId) : null;
            const resolvedTaskId = linkedTask ? linkedTask.id : null;
            const mergedRoutine = normalizeRoutine({
              ...localRoutine,
              ...res.record,
              id: localId,
              syncId: item.syncId,
              taskId: resolvedTaskId
            });
            if (!localRoutine || JSON.stringify(syncRoutineFields(localRoutine)) !== JSON.stringify(syncRoutineFields(mergedRoutine))
              || localRoutine.taskId !== mergedRoutine.taskId) {
              routinesStore.put(mergedRoutine);
              routinesBySyncId.set(item.syncId, mergedRoutine);
              changedStores.add("routines");
              appliedCount += 1;
            }
            syncStateStore.put({
              entityKey,
              entityType: "routine",
              syncId: item.syncId,
              localId,
              updatedAt: mergedRoutine.updatedAt,
              deletedAt: null,
              changeId: item.record?.cid || generateUUID(),
              dirtyFlag: res.resurrected ? 1 : 0,
              ft: mergedRoutine.ft,
              payload: syncRoutineFields(mergedRoutine)
            });
          }
        }

        // 6. Journal
        for (const item of parsed.journal) {
          if (!item.syncId) continue;
          if (detectRemoteClockSkew(engine, item.record, nowMs)) clockSkewDetected = true;
          const entityKey = `journal:${item.syncId}`;
          const prevSync = syncStateByKey.get(entityKey);
          const localJournal = journalByDate.get(item.syncId) || null;
          const localWrapped = localJournal
            ? { v: syncJournalFields(localJournal), ft: localJournal.ft || prevSync?.ft || {}, updatedAt: localJournal.updatedAt }
            : null;

          const res = engine.mergeEntity("journal", localWrapped, item.record, {
            envelope: true,
            nowMs,
            localDeletedAt: !localJournal ? prevSync?.deletedAt : null
          });
          if (res.deleted) {
            if (localJournal) {
              journalStore.delete(item.syncId);
              journalByDate.delete(item.syncId);
              changedStores.add("journal");
              appliedCount += 1;
            }
            if (!prevSync || prevSync.deletedAt !== res.deletedAt) {
              syncStateStore.put({
                entityKey,
                entityType: "journal",
                syncId: item.syncId,
                localId: item.syncId,
                updatedAt: res.deletedAt,
                deletedAt: res.deletedAt,
                changeId: item.record?.cid || generateUUID(),
                dirtyFlag: 0,
                ft: {},
                payload: null
              });
            }
          } else if (res.record) {
            const mergedJournal = normalizeJournal({
              ...localJournal,
              ...res.record,
              dateStr: item.syncId,
              syncId: item.syncId
            });
            if (!localJournal || JSON.stringify(syncJournalFields(localJournal)) !== JSON.stringify(syncJournalFields(mergedJournal))) {
              journalStore.put(mergedJournal);
              journalByDate.set(item.syncId, mergedJournal);
              changedStores.add("journal");
              appliedCount += 1;
            }
            syncStateStore.put({
              entityKey,
              entityType: "journal",
              syncId: item.syncId,
              localId: item.syncId,
              updatedAt: mergedJournal.updatedAt,
              deletedAt: null,
              changeId: item.record?.cid || generateUUID(),
              dirtyFlag: 0,
              ft: mergedJournal.ft,
              payload: syncJournalFields(mergedJournal)
            });
          }
        }

        // 7. Preferences
        if (parsed.prefs) {
          if (detectRemoteClockSkew(engine, parsed.prefs, nowMs)) clockSkewDetected = true;
          const prevPrefSync = syncStateByKey.get("prefs:prefs");
          const localSyncPrefs = {};
          for (const key of getSyncablePrefSet()) {
            if (prefsMap[key] !== undefined) localSyncPrefs[key] = prefsMap[key];
          }
          const mergedPrefsRes = engine.mergePreferences(
            localSyncPrefs,
            parsed.prefs?.v || parsed.prefs,
            prevPrefSync?.ft || {},
            parsed.prefs?.ft || {},
            { nowMs }
          );

          const nextPrefs = mergedPrefsRes.prefs || {};
          if (isPlainObject(nextPrefs.tomorrow_plan)) {
            const plan = { ...nextPrefs.tomorrow_plan };
            if (plan.keystoneTaskSyncId) {
              const matched = tasksBySyncId.get(plan.keystoneTaskSyncId);
              plan.keystoneTaskId = matched ? matched.id : null;
            }
            if (Array.isArray(plan.items)) {
              plan.items = plan.items.map((it) => {
                if (!it || typeof it !== "object") return it;
                if (it.taskSyncId) {
                  const m = tasksBySyncId.get(it.taskSyncId);
                  return { ...it, taskId: m ? m.id : null };
                }
                return it;
              });
            }
            nextPrefs.tomorrow_plan = plan;
          }

          let prefsModified = false;
          for (const [k, v] of Object.entries(nextPrefs)) {
            if (JSON.stringify(prefsMap[k]) !== JSON.stringify(v)) {
              prefsStore.put({ key: k, value: v });
              prefsMap[k] = v;
              prefsModified = true;
            }
          }
          if (isPlainObject(nextPrefs.xp_by_device)) {
            const totalXp = engine.computeTotalXp(nextPrefs.xp_by_device);
            if (prefsMap.xp_total !== totalXp) {
              prefsStore.put({ key: "xp_total", value: totalXp });
              prefsModified = true;
            }
          }
          if (prefsModified) {
            changedStores.add("preferences");
            appliedCount += 1;
          }
          syncStateStore.put({
            entityKey: "prefs:prefs",
            entityType: "prefs",
            syncId: "prefs",
            localId: "prefs",
            updatedAt: nowMs,
            deletedAt: null,
            changeId: parsed.prefs?.cid || generateUUID(),
            dirtyFlag: 0,
            ft: mergedPrefsRes.ft || {},
            payload: nextPrefs
          });
        }

        if (deletedTaskIds.length > 0 || deletedTaskSyncIds.length > 0) {
          cleanupDeletedTaskReferencesInTx(tx, deletedTaskIds, deletedTaskSyncIds, (cleanRes) => {
            if (cleanRes.cleanedRoutines) changedStores.add("routines");
            if (cleanRes.cleanedTomorrowPlan) changedStores.add("preferences");
          });
        }

        // Ensure device ID exists locally
        if (!prefsMap[SYNC_DEVICE_ID_PREF]) {
          prefsStore.put({ key: SYNC_DEVICE_ID_PREF, value: deviceId });
        }
      };

      stores.forEach((name) => {
        const req = tx.objectStore(name).getAll();
        req.onsuccess = (e) => {
          state[name] = e.target.result || [];
          onLoaded();
        };
        req.onerror = (e) => reject(e.target.error);
      });

      tx.oncomplete = () => {
        resolve({
          changed: changedStores.size > 0,
          changedStores: Array.from(changedStores),
          deletedTaskIds,
          deletedTaskSyncIds,
          clockSkewDetected,
          appliedCount
        });
      };
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = () => reject(tx.error || new Error("applyRemoteSyncBundle aborted"));
    });
  }

  async function markSyncEntriesSynced(entriesList) {
    if (!Array.isArray(entriesList) || entriesList.length === 0) return 0;
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(SYNC_STATE_STORE, "readwrite");
      const store = tx.objectStore(SYNC_STATE_STORE);
      let cleared = 0;

      for (let i = 0; i < entriesList.length; i++) {
        const item = entriesList[i];
        const entityKey = typeof item === "string" ? item : item?.entityKey;
        const expectedChangeId = typeof item === "object" ? item?.changeId : "";
        if (!entityKey) continue;
        const req = store.get(entityKey);
        req.onsuccess = () => {
          const row = req.result;
          if (!row || row.dirtyFlag === 0) return;
          if (expectedChangeId && row.changeId && row.changeId !== expectedChangeId) return;
          store.put({ ...row, dirtyFlag: 0 });
          cleared += 1;
        };
      }

      tx.oncomplete = () => resolve(cleared);
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = () => reject(tx.error || new Error("markSyncEntriesSynced aborted"));
    });
  }

  async function pruneExpiredTombstones(nowMs = Date.now()) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(SYNC_STATE_STORE, "readwrite");
      const store = tx.objectStore(SYNC_STATE_STORE);
      const engine = getSyncEngine();
      const prefixes = engine?.KEY_PREFIXES || {
        task: "au_t_",
        goal: "au_g_",
        habit: "au_h_",
        routine: "au_r_",
        journal: "au_j_"
      };
      const prunedEntityKeys = [];
      const prunedRemoteKeys = [];

      const req = store.openCursor();
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) return;
        const row = cursor.value;
        if (row && row.deletedAt != null && isTombstoneExpired(row.deletedAt, nowMs)) {
          prunedEntityKeys.push(row.entityKey);
          const pfx = prefixes[row.entityType] || "";
          if (pfx && row.syncId) {
            const suffix = row.entityType === "journal" ? String(row.syncId).replace(/-/g, "") : row.syncId;
            prunedRemoteKeys.push(`${pfx}${suffix}`);
          }
          cursor.delete();
        }
        cursor.continue();
      };
      req.onerror = (e) => reject(e.target.error);

      tx.oncomplete = () => resolve({
        prunedCount: prunedEntityKeys.length,
        prunedEntityKeys,
        prunedRemoteKeys
      });
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = () => reject(tx.error || new Error("pruneExpiredTombstones aborted"));
    });
  }

  function compareTaskSyncVersions(left, right) {
    return (left?.updatedAt || 0) - (right?.updatedAt || 0)
      || String(left?.changeId || "").localeCompare(String(right?.changeId || ""));
  }

  async function reconcileTaskSync(_incoming, enableMode) {
    if (enableMode === "enable") {
      await putBatch("preferences", [
        { key: SYNC_MODE_PREF, value: "chrome_sync" },
        { key: TASK_SYNC_PREF, value: true }
      ]);
    }
    const mode = await getPreference(SYNC_MODE_PREF, "off");
    return {
      enabled: mode === "chrome_sync" || mode === "google_drive",
      changed: false,
      records: []
    };
  }

  // -------------------------------------------------------------------------
  // Backup Export (v2), Validation (v1+v2), Non-Destructive Merge, & Restore
  // -------------------------------------------------------------------------
  async function exportBackup() {
    const db = await openDB();
    const raw = await new Promise((resolve, reject) => {
      const tx = db.transaction([...BACKUP_STORES, SYNC_STATE_STORE], "readonly");
      const out = {};
      [...BACKUP_STORES, SYNC_STATE_STORE].forEach((storeName) => {
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = (e) => {
          out[storeName] = e.target.result || [];
        };
        req.onerror = (e) => reject(e.target.error);
      });
      tx.oncomplete = () => resolve(out);
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = () => reject(tx.error || new Error("Backup export aborted"));
    });

    const tasks = raw.tasks.map((t) => normalizeTask(stripTransientTaskFields(t)));
    const goals = raw[GOALS_STORE].map((g) => normalizeGoal(g));
    const routines = raw.routines.map((r) => normalizeRoutine(r));
    const habits = raw.habits.map((h) => normalizeHabit(h));
    const journal = raw.journal.map((j) => normalizeJournal(j));
    const preferences = raw.preferences.filter(
      (row) => row && typeof row.key === "string" && !FORBIDDEN_BACKUP_PREF_KEYS.has(row.key)
    );

    const nowMs = Date.now();
    const syncTombstones = (raw[SYNC_STATE_STORE] || [])
      .filter((row) => row && row.deletedAt != null && !isTombstoneExpired(row.deletedAt, nowMs))
      .map((row) => ({
        entityType: row.entityType,
        syncId: row.syncId,
        deletedAt: row.deletedAt,
        changeId: row.changeId || ""
      }));

    const userTaskCount = tasks.filter((t) => t && t.id !== "general_focus").length;

    return {
      app: BACKUP_APP_ID,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      counts: {
        tasks: userTaskCount,
        totalTasks: tasks.length,
        goals: goals.length,
        routines: routines.length,
        habits: habits.length,
        journal: journal.length,
        preferences: preferences.length
      },
      data: {
        tasks,
        goals,
        routines,
        habits,
        journal,
        preferences,
        syncTombstones
      }
    };
  }

  function validateBackup(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { valid: false, error: "Backup file must contain a JSON object." };
    }
    if (raw.app !== BACKUP_APP_ID) {
      return { valid: false, error: "This file is not an Aurora Companion backup." };
    }
    if (raw.schemaVersion !== 1 && raw.schemaVersion !== BACKUP_SCHEMA_VERSION) {
      return { valid: false, error: `Unsupported backup version (${String(raw.schemaVersion)}).` };
    }
    if (!raw.data || typeof raw.data !== "object" || Array.isArray(raw.data)) {
      return { valid: false, error: "Backup file is missing the data payload." };
    }

    const requiredStores = raw.schemaVersion === 1
      ? ["tasks", "routines", "habits", "journal", "preferences"]
      : BACKUP_STORES;

    for (let i = 0; i < requiredStores.length; i++) {
      const storeName = requiredStores[i];
      if (!Array.isArray(raw.data[storeName])) {
        return { valid: false, error: `Backup file is missing a valid "${storeName}" list.` };
      }
    }
    if (raw.data.goals !== undefined && !Array.isArray(raw.data.goals)) {
      return { valid: false, error: 'Backup file has an invalid "goals" list.' };
    }

    const seenTaskIds = new Set();
    const tasks = [];
    let maxNumericTaskId = 0;
    for (let i = 0; i < raw.data.tasks.length; i++) {
      const item = raw.data.tasks[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { valid: false, error: `Invalid task entry at index ${i}.` };
      }
      if (item.id === undefined || item.id === null || item.id === "") {
        return { valid: false, error: `Task at index ${i} is missing an id.` };
      }
      if (item.id !== "general_focus" && typeof item.title !== "string") {
        return { valid: false, error: `Task "${String(item.id)}" is missing a valid title.` };
      }
      const key = String(item.id);
      if (seenTaskIds.has(key)) {
        return { valid: false, error: `Duplicate task id "${key}" in backup.` };
      }
      seenTaskIds.add(key);
      if (item.id !== "general_focus") {
        const numId = Number(item.id);
        if (Number.isSafeInteger(numId) && numId > maxNumericTaskId) maxNumericTaskId = numId;
      }
      tasks.push(normalizeTask(stripTransientTaskFields(item)));
    }

    const rawGoals = Array.isArray(raw.data.goals) ? raw.data.goals : [];
    const seenGoalIds = new Set();
    const goals = [];
    for (let i = 0; i < rawGoals.length; i++) {
      const item = rawGoals[i];
      if (!item || typeof item !== "object" || Array.isArray(item) || item.id === undefined || item.id === null || item.id === "") {
        return { valid: false, error: `Invalid goal entry at index ${i}.` };
      }
      const key = String(item.id);
      if (seenGoalIds.has(key)) {
        return { valid: false, error: `Duplicate goal id "${key}" in backup.` };
      }
      seenGoalIds.add(key);
      goals.push(normalizeGoal(item));
    }

    const seenRoutineIds = new Set();
    const routines = [];
    for (let i = 0; i < raw.data.routines.length; i++) {
      const item = raw.data.routines[i];
      if (!item || typeof item !== "object" || Array.isArray(item) || item.id === undefined || item.id === null || item.id === "") {
        return { valid: false, error: `Invalid routine entry at index ${i}.` };
      }
      const key = String(item.id);
      if (seenRoutineIds.has(key)) {
        return { valid: false, error: `Duplicate routine id "${key}" in backup.` };
      }
      seenRoutineIds.add(key);
      routines.push(normalizeRoutine(item));
    }

    const seenHabitIds = new Set();
    const habits = [];
    for (let i = 0; i < raw.data.habits.length; i++) {
      const item = raw.data.habits[i];
      if (!item || typeof item !== "object" || Array.isArray(item) || item.id === undefined || item.id === null || item.id === "") {
        return { valid: false, error: `Invalid habit entry at index ${i}.` };
      }
      const key = String(item.id);
      if (seenHabitIds.has(key)) {
        return { valid: false, error: `Duplicate habit id "${key}" in backup.` };
      }
      seenHabitIds.add(key);
      habits.push(normalizeHabit(item));
    }

    const seenJournalDates = new Set();
    const journal = [];
    for (let i = 0; i < raw.data.journal.length; i++) {
      const item = raw.data.journal[i];
      if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.dateStr !== "string" || !item.dateStr.trim()) {
        return { valid: false, error: `Invalid journal entry at index ${i}.` };
      }
      if (seenJournalDates.has(item.dateStr)) {
        return { valid: false, error: `Duplicate journal entry "${item.dateStr}" in backup.` };
      }
      seenJournalDates.add(item.dateStr);
      journal.push(normalizeJournal(item));
    }

    const prefMap = new Map();
    for (let i = 0; i < raw.data.preferences.length; i++) {
      const item = raw.data.preferences[i];
      if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.key !== "string" || !item.key.trim()) {
        return { valid: false, error: `Invalid preference entry at index ${i}.` };
      }
      if (FORBIDDEN_BACKUP_PREF_KEYS.has(item.key)) continue;
      prefMap.set(item.key, { key: item.key, value: item.value });
    }

    const existingNextId = Number(prefMap.get("next_id")?.value) || 1;
    const safeNextId = Math.max(existingNextId, maxNumericTaskId + 1, 1);
    prefMap.set("next_id", { key: "next_id", value: safeNextId });
    const preferences = Array.from(prefMap.values());

    const syncTombstones = Array.isArray(raw.data.syncTombstones)
      ? raw.data.syncTombstones.filter((t) => t && typeof t.entityType === "string" && typeof t.syncId === "string" && t.deletedAt != null)
      : [];

    const userTaskCount = tasks.filter((t) => t.id !== "general_focus").length;
    return {
      valid: true,
      schemaVersion: raw.schemaVersion,
      summary: {
        exportedAt: typeof raw.exportedAt === "string" ? raw.exportedAt : null,
        tasks: userTaskCount,
        totalTasks: tasks.length,
        goals: goals.length,
        routines: routines.length,
        habits: habits.length,
        journal: journal.length,
        preferences: preferences.length
      },
      normalizedData: {
        tasks,
        goals,
        routines,
        habits,
        journal,
        preferences,
        syncTombstones
      }
    };
  }

  /**
   * Non-destructive JSON backup merge: preserves existing local records, merges matching entities
   * via AuroraSyncEngine field-level LWW, remaps colliding IDs and task/goal links, and sums XP buckets.
   */
  async function mergeBackup(rawBackup) {
    const validation = validateBackup(rawBackup);
    if (!validation.valid) {
      throw new Error(validation.error || "Invalid backup file.");
    }
    const engine = getSyncEngine();
    if (!engine) {
      throw new Error("AuroraSyncEngine is required for mergeBackup.");
    }

    const db = await openDB();
    const { normalizedData, summary, schemaVersion } = validation;
    const isV1 = schemaVersion === 1;
    const nowMs = Date.now();

    const stats = await new Promise((resolve, reject) => {
      const stores = [...BACKUP_STORES, SYNC_STATE_STORE];
      const tx = db.transaction(stores, "readwrite");
      const raw = {};
      let pending = stores.length;
      const counts = { added: 0, updated: 0 };

      const onLoaded = () => {
        pending -= 1;
        if (pending > 0) return;

        const tasksStore = tx.objectStore("tasks");
        const goalsStore = tx.objectStore(GOALS_STORE);
        const habitsStore = tx.objectStore("habits");
        const routinesStore = tx.objectStore("routines");
        const journalStore = tx.objectStore("journal");
        const prefsStore = tx.objectStore("preferences");
        const syncStateStore = tx.objectStore(SYNC_STATE_STORE);

        const localPrefsMap = {};
        for (const p of raw.preferences) {
          if (p && p.key !== undefined) localPrefsMap[p.key] = p.value;
        }
        const deviceId = typeof localPrefsMap[SYNC_DEVICE_ID_PREF] === "string" && localPrefsMap[SYNC_DEVICE_ID_PREF]
          ? localPrefsMap[SYNC_DEVICE_ID_PREF]
          : generateDeviceId();

        // Index local goals
        const goalsBySyncId = new Map();
        const goalsById = new Map();
        const goalsByComposite = new Map();
        for (const g of raw[GOALS_STORE]) {
          if (g.syncId) goalsBySyncId.set(g.syncId, g);
          goalsById.set(String(g.id), g);
          goalsByComposite.set(`${String(g.title || "").trim().toLowerCase()}|${g.createdAt || ""}`, g);
        }

        const incomingGoalIdMap = new Map();
        for (const incGoal of normalizedData.goals) {
          const match = goalsBySyncId.get(incGoal.syncId)
            || goalsById.get(String(incGoal.id))
            || (isV1 ? goalsByComposite.get(`${incGoal.title.trim().toLowerCase()}|${incGoal.createdAt || ""}`) : null);

          if (match) {
            const merged = engine.mergeEntity("goal", match, incGoal, { nowMs });
            const finalGoal = normalizeGoal({ ...match, ...merged, id: match.id, syncId: match.syncId });
            goalsStore.put(finalGoal);
            incomingGoalIdMap.set(incGoal.id, finalGoal.id);
            syncStateStore.put({
              entityKey: `goal:${finalGoal.syncId}`,
              entityType: "goal",
              syncId: finalGoal.syncId,
              localId: finalGoal.id,
              updatedAt: finalGoal.updatedAt,
              deletedAt: null,
              changeId: generateUUID(),
              dirtyFlag: 1,
              ft: finalGoal.ft,
              payload: syncGoalFields(finalGoal)
            });
            counts.updated += 1;
          } else {
            const newId = goalsById.has(String(incGoal.id)) ? generateUUID() : incGoal.id;
            const inserted = normalizeGoal({ ...incGoal, id: newId });
            goalsStore.put(inserted);
            goalsById.set(String(inserted.id), inserted);
            goalsBySyncId.set(inserted.syncId, inserted);
            incomingGoalIdMap.set(incGoal.id, inserted.id);
            syncStateStore.put({
              entityKey: `goal:${inserted.syncId}`,
              entityType: "goal",
              syncId: inserted.syncId,
              localId: inserted.id,
              updatedAt: inserted.updatedAt,
              deletedAt: null,
              changeId: generateUUID(),
              dirtyFlag: 1,
              ft: inserted.ft,
              payload: syncGoalFields(inserted)
            });
            counts.added += 1;
          }
        }

        // Index local tasks
        let localGeneralFocus = null;
        const tasksBySyncId = new Map();
        const tasksById = new Map();
        const tasksByComposite = new Map();
        let maxLocalNumId = 0;

        for (const t of raw.tasks) {
          if (t.id === "general_focus") {
            localGeneralFocus = t;
            continue;
          }
          if (t.syncId) tasksBySyncId.set(t.syncId, t);
          tasksById.set(String(t.id), t);
          const numId = Number(t.id);
          if (Number.isSafeInteger(numId) && numId > maxLocalNumId) maxLocalNumId = numId;
          tasksByComposite.set(`${String(t.title || "").trim().toLowerCase()}|${t.createdAt || ""}`, t);
        }

        let nextTaskNumId = Math.max(Number(localPrefsMap.next_id) || 1, maxLocalNumId + 1, 1);
        const incomingTaskIdMap = new Map();

        for (const incTask of normalizedData.tasks) {
          if (incTask.id === "general_focus") {
            const mergedGf = engine.mergeEntity("general_focus", localGeneralFocus, incTask);
            const nextGf = normalizeTask({
              ...(localGeneralFocus || {
                id: "general_focus",
                title: "General Focus",
                category: "",
                completed: false,
                createdAt: incTask.createdAt || new Date(nowMs).toISOString()
              }),
              focusSessions: mergedGf.focusSessions || [],
              updatedAt: nowMs
            });
            tasksStore.put(nextGf);
            syncStateStore.put({
              entityKey: "general_focus:general_focus",
              entityType: "general_focus",
              syncId: "general_focus",
              localId: "general_focus",
              updatedAt: nowMs,
              deletedAt: null,
              changeId: generateUUID(),
              dirtyFlag: 1,
              ft: {},
              payload: { focusSessions: syncTaskFields(nextGf).focusSessions }
            });
            continue;
          }

          const mappedGoalId = incTask.goalId ? (incomingGoalIdMap.get(incTask.goalId) || incTask.goalId) : "";
          const remappedInc = { ...incTask, goalId: mappedGoalId };

          const match = tasksBySyncId.get(incTask.syncId)
            || (isV1 ? tasksByComposite.get(`${incTask.title.trim().toLowerCase()}|${incTask.createdAt || ""}`) : null);

          if (match) {
            const merged = engine.mergeEntity("task", match, remappedInc, { nowMs });
            const finalTask = normalizeTask({
              ...match,
              ...merged,
              id: match.id,
              syncId: match.syncId,
              spawnedNextTaskId: match.spawnedNextTaskId ?? null
            });
            tasksStore.put(finalTask);
            tasksBySyncId.set(finalTask.syncId, finalTask);
            incomingTaskIdMap.set(String(incTask.id), { id: finalTask.id, syncId: finalTask.syncId });
            syncStateStore.put({
              entityKey: `task:${finalTask.syncId}`,
              entityType: "task",
              syncId: finalTask.syncId,
              localId: finalTask.id,
              updatedAt: finalTask.updatedAt,
              deletedAt: null,
              changeId: generateUUID(),
              dirtyFlag: 1,
              ft: finalTask.ft,
              payload: syncTaskFields(finalTask)
            });
            counts.updated += 1;
          } else {
            let assignedId = incTask.id;
            if (tasksById.has(String(assignedId))) {
              assignedId = nextTaskNumId++;
            } else {
              const numId = Number(assignedId);
              if (Number.isSafeInteger(numId) && numId >= nextTaskNumId) {
                nextTaskNumId = numId + 1;
              }
            }
            const inserted = normalizeTask({ ...remappedInc, id: assignedId, spawnedNextTaskId: null });
            tasksStore.put(inserted);
            tasksById.set(String(inserted.id), inserted);
            tasksBySyncId.set(inserted.syncId, inserted);
            incomingTaskIdMap.set(String(incTask.id), { id: inserted.id, syncId: inserted.syncId });
            syncStateStore.put({
              entityKey: `task:${inserted.syncId}`,
              entityType: "task",
              syncId: inserted.syncId,
              localId: inserted.id,
              updatedAt: inserted.updatedAt,
              deletedAt: null,
              changeId: generateUUID(),
              dirtyFlag: 1,
              ft: inserted.ft,
              payload: syncTaskFields(inserted)
            });
            counts.added += 1;
          }
        }

        // Habits
        const habitsBySyncId = new Map();
        const habitsById = new Map();
        const habitsByComposite = new Map();
        for (const h of raw.habits) {
          if (h.syncId) habitsBySyncId.set(h.syncId, h);
          habitsById.set(String(h.id), h);
          habitsByComposite.set(`${String(h.title || "").trim().toLowerCase()}|${h.createdAt || ""}`, h);
        }

        for (const incHabit of normalizedData.habits) {
          const mappedGoalId = incHabit.goalId ? (incomingGoalIdMap.get(incHabit.goalId) || incHabit.goalId) : "";
          const remappedInc = { ...incHabit, goalId: mappedGoalId };
          const match = habitsBySyncId.get(incHabit.syncId)
            || (isV1 ? habitsByComposite.get(`${String(incHabit.title || "").trim().toLowerCase()}|${incHabit.createdAt || ""}`) : null);

          if (match) {
            const merged = engine.mergeEntity("habit", match, remappedInc, { nowMs });
            const finalHabit = normalizeHabit({ ...match, ...merged, id: match.id, syncId: match.syncId });
            habitsStore.put(finalHabit);
            syncStateStore.put({
              entityKey: `habit:${finalHabit.syncId}`,
              entityType: "habit",
              syncId: finalHabit.syncId,
              localId: finalHabit.id,
              updatedAt: finalHabit.updatedAt,
              deletedAt: null,
              changeId: generateUUID(),
              dirtyFlag: 1,
              ft: finalHabit.ft,
              payload: syncHabitFields(finalHabit)
            });
            counts.updated += 1;
          } else {
            const newId = habitsById.has(String(incHabit.id)) ? `hab_${generateUUID().slice(0, 8)}` : incHabit.id;
            const inserted = normalizeHabit({ ...remappedInc, id: newId });
            habitsStore.put(inserted);
            habitsById.set(String(inserted.id), inserted);
            habitsBySyncId.set(inserted.syncId, inserted);
            syncStateStore.put({
              entityKey: `habit:${inserted.syncId}`,
              entityType: "habit",
              syncId: inserted.syncId,
              localId: inserted.id,
              updatedAt: inserted.updatedAt,
              deletedAt: null,
              changeId: generateUUID(),
              dirtyFlag: 1,
              ft: inserted.ft,
              payload: syncHabitFields(inserted)
            });
            counts.added += 1;
          }
        }

        // Routines
        const routinesBySyncId = new Map();
        const routinesById = new Map();
        const routinesByComposite = new Map();
        for (const r of raw.routines) {
          if (r.syncId) routinesBySyncId.set(r.syncId, r);
          routinesById.set(String(r.id), r);
          routinesByComposite.set(`${String(r.title || "").trim().toLowerCase()}|${r.startTime || ""}|${r.endTime || ""}`, r);
        }

        for (const incRoutine of normalizedData.routines) {
          let resolvedTaskId = null;
          let resolvedTaskSyncId = incRoutine.taskSyncId || null;
          if (incRoutine.taskId != null && incomingTaskIdMap.has(String(incRoutine.taskId))) {
            const mapped = incomingTaskIdMap.get(String(incRoutine.taskId));
            resolvedTaskId = mapped.id;
            resolvedTaskSyncId = mapped.syncId;
          } else if (resolvedTaskSyncId && tasksBySyncId.has(resolvedTaskSyncId)) {
            resolvedTaskId = tasksBySyncId.get(resolvedTaskSyncId).id;
          }

          const remappedInc = { ...incRoutine, taskId: resolvedTaskId, taskSyncId: resolvedTaskSyncId };
          const match = routinesBySyncId.get(incRoutine.syncId)
            || (isV1 ? routinesByComposite.get(`${String(incRoutine.title || "").trim().toLowerCase()}|${incRoutine.startTime || ""}|${incRoutine.endTime || ""}`) : null);

          if (match) {
            const merged = engine.mergeEntity("routine", match, remappedInc, { nowMs });
            const linked = merged.taskSyncId ? tasksBySyncId.get(merged.taskSyncId) : null;
            const finalRoutine = normalizeRoutine({
              ...match,
              ...merged,
              id: match.id,
              syncId: match.syncId,
              taskId: linked ? linked.id : (match.taskId ?? null)
            });
            routinesStore.put(finalRoutine);
            syncStateStore.put({
              entityKey: `routine:${finalRoutine.syncId}`,
              entityType: "routine",
              syncId: finalRoutine.syncId,
              localId: finalRoutine.id,
              updatedAt: finalRoutine.updatedAt,
              deletedAt: null,
              changeId: generateUUID(),
              dirtyFlag: 1,
              ft: finalRoutine.ft,
              payload: syncRoutineFields(finalRoutine)
            });
            counts.updated += 1;
          } else {
            const newId = routinesById.has(String(incRoutine.id)) ? `rtn_${generateUUID().slice(0, 8)}` : incRoutine.id;
            const inserted = normalizeRoutine({ ...remappedInc, id: newId });
            routinesStore.put(inserted);
            routinesById.set(String(inserted.id), inserted);
            routinesBySyncId.set(inserted.syncId, inserted);
            syncStateStore.put({
              entityKey: `routine:${inserted.syncId}`,
              entityType: "routine",
              syncId: inserted.syncId,
              localId: inserted.id,
              updatedAt: inserted.updatedAt,
              deletedAt: null,
              changeId: generateUUID(),
              dirtyFlag: 1,
              ft: inserted.ft,
              payload: syncRoutineFields(inserted)
            });
            counts.added += 1;
          }
        }

        // Journal
        const journalByDate = new Map();
        for (const j of raw.journal) {
          if (j.dateStr) journalByDate.set(j.dateStr, j);
        }

        for (const incJournal of normalizedData.journal) {
          const match = journalByDate.get(incJournal.dateStr) || null;
          if (match) {
            const merged = engine.mergeEntity("journal", match, incJournal, { nowMs });
            const finalJournal = normalizeJournal({ ...match, ...merged, dateStr: match.dateStr, syncId: match.dateStr });
            journalStore.put(finalJournal);
            syncStateStore.put({
              entityKey: `journal:${finalJournal.syncId}`,
              entityType: "journal",
              syncId: finalJournal.syncId,
              localId: finalJournal.dateStr,
              updatedAt: finalJournal.updatedAt,
              deletedAt: null,
              changeId: generateUUID(),
              dirtyFlag: 1,
              ft: finalJournal.ft,
              payload: syncJournalFields(finalJournal)
            });
            counts.updated += 1;
          } else {
            const inserted = normalizeJournal(incJournal);
            journalStore.put(inserted);
            syncStateStore.put({
              entityKey: `journal:${inserted.syncId}`,
              entityType: "journal",
              syncId: inserted.syncId,
              localId: inserted.dateStr,
              updatedAt: inserted.updatedAt,
              deletedAt: null,
              changeId: generateUUID(),
              dirtyFlag: 1,
              ft: inserted.ft,
              payload: syncJournalFields(inserted)
            });
            counts.added += 1;
          }
        }

        // Preferences
        const incPrefsMap = {};
        for (const p of normalizedData.preferences) {
          if (p && p.key) incPrefsMap[p.key] = p.value;
        }

        if (isPlainObject(incPrefsMap.tomorrow_plan)) {
          const plan = { ...incPrefsMap.tomorrow_plan };
          if (plan.keystoneTaskId != null && incomingTaskIdMap.has(String(plan.keystoneTaskId))) {
            const m = incomingTaskIdMap.get(String(plan.keystoneTaskId));
            plan.keystoneTaskId = m.id;
            plan.keystoneTaskSyncId = m.syncId;
          } else if (plan.keystoneTaskSyncId && tasksBySyncId.has(plan.keystoneTaskSyncId)) {
            plan.keystoneTaskId = tasksBySyncId.get(plan.keystoneTaskSyncId).id;
          }
          if (Array.isArray(plan.items)) {
            plan.items = plan.items.map((item) => {
              if (!item || typeof item !== "object") return item;
              if (item.taskId != null && incomingTaskIdMap.has(String(item.taskId))) {
                const m = incomingTaskIdMap.get(String(item.taskId));
                return { ...item, taskId: m.id, taskSyncId: m.syncId };
              }
              if (item.taskSyncId && tasksBySyncId.has(item.taskSyncId)) {
                return { ...item, taskId: tasksBySyncId.get(item.taskSyncId).id };
              }
              return item;
            });
          }
          incPrefsMap.tomorrow_plan = plan;
        }

        // XP bucket merge (supporting both v2 xp_by_device and v1 xp_total)
        const localXpBuckets = isPlainObject(localPrefsMap.xp_by_device)
          ? { ...localPrefsMap.xp_by_device }
          : (localPrefsMap.xp_total !== undefined ? { legacy: Math.max(0, Number(localPrefsMap.xp_total) || 0) } : {});
        const incXpBuckets = isPlainObject(incPrefsMap.xp_by_device)
          ? { ...incPrefsMap.xp_by_device }
          : (incPrefsMap.xp_total !== undefined ? { backup_import: Math.max(0, Number(incPrefsMap.xp_total) || 0) } : {});
        if (Object.keys(localXpBuckets).length > 0 || Object.keys(incXpBuckets).length > 0) {
          const mergedXp = engine.mergeXpBuckets
            ? engine.mergeXpBuckets(localXpBuckets, incXpBuckets)
            : { ...localXpBuckets, ...incXpBuckets };
          prefsStore.put({ key: "xp_by_device", value: mergedXp });
          prefsStore.put({ key: "xp_total", value: engine.computeTotalXp(mergedXp) });
        }

        for (const [k, v] of Object.entries(incPrefsMap)) {
          if (k === "xp_by_device" || k === "xp_total" || k === "next_id" || FORBIDDEN_BACKUP_PREF_KEYS.has(k)) continue;
          if (localPrefsMap[k] === undefined) {
            prefsStore.put({ key: k, value: v });
          }
        }

        prefsStore.put({ key: "next_id", value: nextTaskNumId });
        if (!localPrefsMap[SYNC_DEVICE_ID_PREF]) {
          prefsStore.put({ key: SYNC_DEVICE_ID_PREF, value: deviceId });
        }
      };

      stores.forEach((name) => {
        const req = tx.objectStore(name).getAll();
        req.onsuccess = (e) => {
          raw[name] = e.target.result || [];
          onLoaded();
        };
        req.onerror = (e) => reject(e.target.error);
      });

      tx.oncomplete = () => resolve(counts);
      tx.onerror = (e) => reject(e.target.error || tx.error || new Error("Merge backup transaction failed."));
      tx.onabort = () => reject(tx.error || new Error("Merge backup transaction aborted."));
    });

    broadcastDataChanged("all");
    return { ...summary, merged: stats };
  }

  async function clearTransientExtensionState() {
    const transientKeys = ["aurora_timer_state", "aurora_timer_completions", "aurora_pending_captures"];
    if (hasChromeLocalStorage()) {
      try {
        await chrome.storage.local.remove(transientKeys);
      } catch (_) {}
    }
    for (let i = 0; i < transientKeys.length; i++) {
      try { localStorage.removeItem(transientKeys[i]); } catch (_) {}
    }
    if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.sendMessage === "function") {
      const msgTypes = ["TIMER_RESET", "CONSUME_PENDING_CAPTURES", "TIMER_ACK_COMPLETIONS"];
      for (let i = 0; i < msgTypes.length; i++) {
        try {
          const p = chrome.runtime.sendMessage({ type: msgTypes[i] });
          if (p && typeof p.catch === "function") p.catch(() => {});
        } catch (_) {}
      }
    }
  }

  /**
   * Validate and atomically replace all planner IndexedDB stores from a backup.
   * Re-seeds `syncState`, pauses sync (`sync_mode = "off"`), and clears transient timer/capture state.
   */
  async function restoreBackup(rawBackup) {
    const validation = validateBackup(rawBackup);
    if (!validation.valid) {
      throw new Error(validation.error || "Invalid backup file.");
    }

    await clearTransientExtensionState();

    const db = await openDB();
    const { normalizedData, summary } = validation;
    const existingDeviceId = await getPreference(SYNC_DEVICE_ID_PREF, "");
    const existingAccountId = await getPreference(SYNC_ACCOUNT_ID_PREF, "");
    const deviceId = typeof existingDeviceId === "string" && existingDeviceId ? existingDeviceId : generateDeviceId();

    await new Promise((resolve, reject) => {
      const tx = db.transaction([...BACKUP_STORES, SYNC_STATE_STORE], "readwrite");
      const syncStateStore = tx.objectStore(SYNC_STATE_STORE);
      syncStateStore.clear();

      for (let i = 0; i < BACKUP_STORES.length; i++) {
        const storeName = BACKUP_STORES[i];
        const store = tx.objectStore(storeName);
        store.clear();
        const rows = normalizedData[storeName] || [];
        for (let j = 0; j < rows.length; j++) {
          const rec = prepareRecord(storeName, rows[j]);
          store.put(rec);
          if (storeName !== "preferences") {
            const entityType = storeToEntityType(storeName, rec.id ?? rec.dateStr);
            if (entityType === "general_focus") {
              if (Array.isArray(rec.focusSessions) && rec.focusSessions.length > 0) {
                syncStateStore.put({
                  entityKey: "general_focus:general_focus",
                  entityType: "general_focus",
                  syncId: "general_focus",
                  localId: "general_focus",
                  updatedAt: rec.updatedAt || Date.now(),
                  deletedAt: null,
                  changeId: generateUUID(),
                  dirtyFlag: 1,
                  ft: {},
                  payload: extractSyncPayload("general_focus", rec)
                });
              }
            } else if (entityType) {
              syncStateStore.put({
                entityKey: `${entityType}:${rec.syncId}`,
                entityType,
                syncId: rec.syncId,
                localId: rec.id ?? rec.dateStr ?? rec.syncId,
                updatedAt: rec.updatedAt || Date.now(),
                deletedAt: null,
                changeId: generateUUID(),
                dirtyFlag: 1,
                ft: clonePlainObject(rec.ft),
                payload: extractSyncPayload(entityType, rec)
              });
            }
          }
        }
      }

      if (Array.isArray(normalizedData.syncTombstones)) {
        const nowMs = Date.now();
        for (const tomb of normalizedData.syncTombstones) {
          if (!isTombstoneExpired(tomb.deletedAt, nowMs)) {
            syncStateStore.put({
              entityKey: `${tomb.entityType}:${tomb.syncId}`,
              entityType: tomb.entityType,
              syncId: tomb.syncId,
              localId: `${SYNCED_TASK_ID_PREFIX}${tomb.syncId}`,
              updatedAt: tomb.deletedAt,
              deletedAt: tomb.deletedAt,
              changeId: tomb.changeId || generateUUID(),
              dirtyFlag: 1,
              ft: {},
              payload: null
            });
          }
        }
      }

      const prefsStore = tx.objectStore("preferences");
      const restoredPrefs = new Map(normalizedData.preferences.map((p) => [p.key, p.value]));
      if (!restoredPrefs.has("xp_by_device") && restoredPrefs.has("xp_total")) {
        prefsStore.put({
          key: "xp_by_device",
          value: { legacy: Math.max(0, Number(restoredPrefs.get("xp_total")) || 0) }
        });
      }
      prefsStore.put({ key: TASK_SYNC_PREF, value: false });
      prefsStore.put({ key: SYNC_MODE_PREF, value: "off" });
      prefsStore.put({ key: SYNC_DEVICE_ID_PREF, value: deviceId });
      if (existingAccountId) {
        prefsStore.put({ key: SYNC_ACCOUNT_ID_PREF, value: existingAccountId });
      }

      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(e.target.error || tx.error || new Error("Restore transaction failed."));
      tx.onabort = () => reject(tx.error || new Error("Restore transaction aborted."));
    });

    broadcastSync("DB_RESET", {});
    return summary;
  }

  /**
   * Broadcast `DB_PREPARE_WIPE`, close active IDB handles, and delete the database.
   * Resolves `false` on `onblocked` so callers abort cleanly instead of wiping partial state.
   */
  async function closeAndDeleteDatabase() {
    broadcastSync("DB_PREPARE_WIPE", {});
    if (typeof BroadcastChannel !== "undefined") {
      await new Promise((r) => setTimeout(r, 120));
    }
    closeActiveConnection();

    return new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = () => resolve(true);
      req.onerror = (e) => reject(e.target.error || new Error("Failed to delete database"));
      req.onblocked = () => {
        console.warn("AuroraStorage: deleteDatabase blocked by another open context.");
        resolve(false);
      };
    });
  }

  const AuroraStorage = {
    DB_NAME,
    DB_VERSION,
    GOALS_STORE,
    SYNC_STATE_STORE,
    BACKUP_STORES,
    BACKUP_SCHEMA_VERSION,
    FORBIDDEN_BACKUP_PREF_KEYS,
    SYNC_CHANNEL_NAME,
    STORAGE_KEY_API_KEY,
    TASK_SYNC_PREF,
    SYNC_MODE_PREF,
    SYNC_DEVICE_ID_PREF,
    SYNC_ACCOUNT_ID_PREF,
    SYNCED_TASK_ID_PREFIX,
    TOMBSTONE_TTL_MS,
    TAB_ID,
    openDB,
    closeActiveConnection,
    closeAndDeleteDatabase,
    init,
    loadInitialData,
    loadAllData,
    countItems,
    getItem,
    getAllItems,
    insertTask,
    completeRecurringTaskTransaction,
    undoRecurringCompletionTransaction,
    recordFocusCompletion,
    exportBackup,
    validateBackup,
    mergeBackup,
    restoreBackup,
    putItem,
    deleteItem,
    commitDayPlan,
    putBatch,
    deleteBatch,
    getActiveTasks,
    getCompletedCount,
    getCompletedTasksPage,
    getCompletedTasksForDate,
    countCompletedByGoal,
    buildPreferencesObject,
    getPreference,
    savePreference,
    getAllPreferences,
    getManagedApiKey,
    getApiKey,
    setApiKey,
    clearApiKey,
    getExtensionLocal,
    setExtensionLocal,
    ensureSyncChannel,
    broadcastSync,
    broadcastDataChanged,
    onSync,
    normalizeTask,
    normalizeGoal,
    normalizeHabit,
    normalizeRoutine,
    normalizeJournal,
    syncTaskFields,
    trackEntityChange,
    getDirtySyncRecords,
    buildSyncEntries,
    applyRemoteSyncBundle,
    markSyncEntriesSynced,
    pruneExpiredTombstones,
    reconcileTaskSync,
    compareTaskSyncVersions
  };

  global.AuroraStorage = AuroraStorage;
  if (typeof module === "object" && module && module.exports) {
    module.exports = AuroraStorage;
  }
})(typeof window !== "undefined" ? window : globalThis);
