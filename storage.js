/**
 * Aurora Companion - Transactional IndexedDB Storage & Cross-Context Sync Service
 * Standalone MV3-safe classic script exposing window.AuroraStorage.
 *
 * Features:
 * - Schema v2 migration from v1 preserving all existing tasks, routines, habits, journal, preferences
 * - Secondary indexes on tasks: by_completed, by_dueDate, by_completedDate, by_isLater, by_completed_date
 * - Fast store.count() checks (avoids full-table getAll reads at boot)
 * - Lazy active-only loading + reverse-chronological cursor pagination for Completed Archive
 * - Single-transaction putBatch / deleteBatch resolving on tx.oncomplete
 * - Safe closeAndDeleteDatabase() + onversionchange handling for multi-tab safety
 * - Unified Gemini API key sync (chrome.storage.local + localStorage fallback)
 * - BroadcastChannel("aurora_sync") cross-context sync (Side Panel <-> Full Tab)
 */
(function (global) {
  "use strict";

  const DB_NAME = "aurora_companion_db";
  const DB_VERSION = 3;
  const TASK_SYNC_STORE = "taskSync";
  const TASK_SYNC_PREF = "chrome_task_sync";
  const TASK_SYNC_WINDOW = 7 * 24 * 60 * 60 * 1000;
  const SYNCED_TASK_ID_PREFIX = "synced_";
  const SYNC_CHANNEL_NAME = "aurora_sync";
  const STORAGE_KEY_API_KEY = "aurora_gemini_api_key";
  const STORAGE_KEY_MODELS = "aurora_gemini_models";
  const BACKUP_APP_ID = "aurora-companion";
  const BACKUP_SCHEMA_VERSION = 1;
  const BACKUP_STORES = ["tasks", "routines", "habits", "journal", "preferences"];
  const FORBIDDEN_BACKUP_PREF_KEYS = new Set([
    STORAGE_KEY_API_KEY,
    STORAGE_KEY_MODELS,
    TASK_SYNC_PREF,
    "aurora_timer_state",
    "aurora_timer_completions",
    "aurora_pending_captures"
  ]);

  const TAB_ID = `ctx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  let dbPromise = null;
  let activeDb = null;
  let syncChannel = null;
  const syncListeners = new Set();
  const trackedTaskTransactions = new WeakSet();

  function hasChromeLocalStorage() {
    return typeof chrome !== "undefined" && !!(chrome.storage && chrome.storage.local);
  }

  /**
   * Normalize a task record so IndexedDB secondary indexes work reliably.
   * IndexedDB rejects booleans as index keys, so we maintain numeric 0/1 flags
   * alongside the original boolean fields for full backward compatibility.
   */
  function normalizeTask(task) {
    if (!task || typeof task !== "object") return task;
    const completed = Boolean(task.completed);
    const isLater = Boolean(task.isLater);
    const completedDate = typeof task.completedDate === "string" ? task.completedDate : "";
    const dueDate = typeof task.dueDate === "string" ? task.dueDate : "";
    return {
      ...task,
      completed,
      isLater,
      dueDate,
      completedDate: completed ? (completedDate || task.completedDate || "") : null,
      completedFlag: completed ? 1 : 0,
      completedDateIndex: completed ? (completedDate || dueDate || "") : "",
      isLaterFlag: isLater ? 1 : 0
    };
  }

  function prepareRecord(storeName, item) {
    return storeName === "tasks" ? normalizeTask(item) : item;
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

          let tasksStore;
          if (!db.objectStoreNames.contains("tasks")) {
            tasksStore = db.createObjectStore("tasks", { keyPath: "id" });
          } else {
            tasksStore = tx.objectStore("tasks");
          }
          ensureTaskIndexes(tasksStore);

          if (!db.objectStoreNames.contains("routines")) {
            db.createObjectStore("routines", { keyPath: "id" });
          }
          if (!db.objectStoreNames.contains("habits")) {
            db.createObjectStore("habits", { keyPath: "id" });
          }
          if (!db.objectStoreNames.contains("journal")) {
            db.createObjectStore("journal", { keyPath: "dateStr" });
          }
          if (!db.objectStoreNames.contains("preferences")) {
            db.createObjectStore("preferences", { keyPath: "key" });
          }
          if (!db.objectStoreNames.contains(TASK_SYNC_STORE)) {
            db.createObjectStore(TASK_SYNC_STORE, { keyPath: "localId" });
          }

          // Migrate existing v1 task records so numeric index flags are populated
          if (oldVersion > 0 && oldVersion < 2) {
            const cursorReq = tasksStore.openCursor();
            cursorReq.onsuccess = (ev) => {
              const cursor = ev.target.result;
              if (!cursor) return;
              const val = cursor.value;
              if (
                val &&
                (typeof val.completedFlag !== "number" ||
                  typeof val.isLaterFlag !== "number" ||
                  typeof val.completedDateIndex !== "string")
              ) {
                cursor.update(normalizeTask(val));
              }
              cursor.continue();
            };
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
      const store = tx.objectStore(storeName);
      const req = store.count();
      req.onsuccess = (e) => resolve(e.target.result || 0);
      req.onerror = (e) => reject(e.target.error);
    });
  }

  async function getItem(storeName, key) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const store = tx.objectStore(storeName);
      const req = store.get(key);
      req.onsuccess = (e) => resolve(e.target.result !== undefined ? e.target.result : null);
      req.onerror = (e) => reject(e.target.error);
    });
  }

  async function getAllItems(storeName) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = (e) => resolve(e.target.result || []);
      req.onerror = (e) => reject(e.target.error);
    });
  }

  function taskWriteTransaction(db) {
    const tx = db.transaction(["tasks", "preferences", TASK_SYNC_STORE], "readwrite");
    tx.addEventListener("complete", () => {
      if (trackedTaskTransactions.has(tx) && typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
        chrome.runtime.sendMessage({ type: "CHROME_TASK_SYNC_REQUEST" }).catch(() => {});
      }
    }, { once: true });
    return tx;
  }

  // Only these task fields travel through Chrome. Focus logs stay with this profile.
  function syncTaskFields(task) {
    const text = (value) => typeof value === "string" ? value : "";
    return {
      title: text(task.title),
      description: text(task.description),
      url: text(task.url),
      category: text(task.category),
      priority: text(task.priority),
      dueDate: text(task.dueDate),
      createdAt: text(task.createdAt),
      completedDate: text(task.completedDate),
      completed: Boolean(task.completed),
      isLater: Boolean(task.isLater),
      recurring: text(task.recurring),
      estimatedDuration: Number.isFinite(task.estimatedDuration) ? task.estimatedDuration : 25,
      subtasks: Array.isArray(task.subtasks) ? task.subtasks
        .filter((subtask) => subtask && typeof subtask.title === "string")
        .map((subtask) => ({
          id: String(subtask.id ?? ""),
          title: subtask.title,
          completed: Boolean(subtask.completed)
        })) : []
    };
  }

  function saveTaskSyncChange(store, localId, task, previous) {
    const createdAt = task ? Date.parse(task.createdAt) : previous?.createdAt;
    if (!Number.isFinite(createdAt) || createdAt <= Date.now() - TASK_SYNC_WINDOW) return null;
    const data = task ? syncTaskFields(task) : null;
    if (previous && JSON.stringify(data) === JSON.stringify(previous.task)) return null;
    const change = {
      localId,
      syncId: previous?.syncId || (String(localId).startsWith(SYNCED_TASK_ID_PREFIX)
        ? String(localId).slice(SYNCED_TASK_ID_PREFIX.length) : crypto.randomUUID()),
      createdAt,
      updatedAt: Math.max(Date.now(), (previous?.updatedAt || 0) + 1),
      changeId: crypto.randomUUID(),
      task: data
    };
    store.put(change);
    return change;
  }

  function trackTaskChange(tx, localId, task) {
    if (localId === "general_focus") return;
    const preference = tx.objectStore("preferences").get(TASK_SYNC_PREF);
    preference.onsuccess = () => {
      if (preference.result?.value !== true) return;
      const store = tx.objectStore(TASK_SYNC_STORE);
      const lookup = store.get(localId);
      lookup.onsuccess = () => {
        if (saveTaskSyncChange(store, localId, task, lookup.result)) trackedTaskTransactions.add(tx);
      };
    };
  }

  async function reconcileTaskSync(incoming, enableMode) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["tasks", "preferences", TASK_SYNC_STORE], "readwrite");
      const tasks = tx.objectStore("tasks");
      const changes = tx.objectStore(TASK_SYNC_STORE);
      const preferences = tx.objectStore("preferences");
      const preference = preferences.get(TASK_SYNC_PREF);
      let enabled = false;
      let changed = false;
      let records = [];
      const cutoff = Date.now() - TASK_SYNC_WINDOW;

      preference.onsuccess = () => {
        const seed = enableMode === "enable"
          || (enableMode === "default" && !preference.result);
        enabled = seed || preference.result?.value === true;
        if (!enabled) return;
        if (seed) preferences.put({ key: TASK_SYNC_PREF, value: true });
        const readChanges = changes.getAll();
        readChanges.onsuccess = () => {
          const byLocalId = new Map(readChanges.result.map((entry) => [entry.localId, entry]));
          for (const entry of byLocalId.values()) {
            if (entry.createdAt <= cutoff) {
              changes.delete(entry.localId);
              byLocalId.delete(entry.localId);
            }
          }

          const applyRemote = () => {
            const bySyncId = new Map([...byLocalId.values()].map((entry) => [entry.syncId, entry]));
            for (const remote of incoming) {
              const previous = bySyncId.get(remote.syncId);
              if (previous && compareTaskSyncVersions(remote, previous) <= 0) continue;
              const localId = previous?.localId ?? SYNCED_TASK_ID_PREFIX + remote.syncId;
              changes.put({ ...remote, localId });
              if (remote.task) {
                const current = tasks.get(localId);
                current.onsuccess = () => {
                  tasks.put(normalizeTask({
                    ...current.result,
                    ...syncTaskFields(remote.task),
                    id: localId
                  }));
                };
              } else {
                tasks.delete(localId);
              }
              changed = true;
            }
            const result = changes.getAll();
            result.onsuccess = () => { records = result.result; };
          };

          if (seed) {
            const readTasks = tasks.getAll();
            readTasks.onsuccess = () => {
              const existingIds = new Set();
              for (const task of readTasks.result) {
                if (task.id === "general_focus") continue;
                existingIds.add(task.id);
                const record = saveTaskSyncChange(changes, task.id, task, byLocalId.get(task.id));
                if (record) byLocalId.set(task.id, record);
              }
              for (const entry of byLocalId.values()) {
                if (!existingIds.has(entry.localId) && entry.task) {
                  const record = saveTaskSyncChange(changes, entry.localId, null, entry);
                  if (record) byLocalId.set(entry.localId, record);
                }
              }
              applyRemote();
            };
          } else {
            applyRemote();
          }
        };
      };
      tx.oncomplete = () => resolve({ enabled, changed, records });
      tx.onabort = () => reject(tx.error || new Error("Could not update local sync data"));
    });
  }

  function compareTaskSyncVersions(left, right) {
    return left.updatedAt - right.updatedAt || left.changeId.localeCompare(right.changeId);
  }

  async function insertTask(task, minimumId) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = taskWriteTransaction(db);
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
          trackTaskChange(tx, record.id, record);
        };
      } else {
        const request = preferences.get("next_id");
        request.onsuccess = () => {
          const id = Math.max(minimumId, Number(request.result?.value) || 1);
          record = prepareRecord("tasks", { ...task, id });
          tasks.add(record);
          trackTaskChange(tx, record.id, record);
          preferences.put({ key: "next_id", value: id + 1 });
        };
      }
      tx.oncomplete = () => resolve(record);
      tx.onabort = () => reject(tx.error || new Error("Task creation aborted"));
    });
  }

  /**
   * Atomically mark a recurring task completed and create its next occurrence
   * in a single IndexedDB transaction across `tasks` and `preferences`.
   */
  async function completeRecurringTaskTransaction(completedTask, nextTaskDraft, minimumId = 1) {
    const db = await openDB();
    const completedRecord = prepareRecord("tasks", completedTask);
    return new Promise((resolve, reject) => {
      const tx = taskWriteTransaction(db);
      const tasks = tx.objectStore("tasks");
      const preferences = tx.objectStore("preferences");
      let spawnedRecord = null;

      tasks.put(completedRecord);
      trackTaskChange(tx, completedRecord.id, completedRecord);
      const req = preferences.get("next_id");
      req.onsuccess = () => {
        const nextId = Math.max(Number(minimumId) || 1, Number(req.result?.value) || 1);
        spawnedRecord = prepareRecord("tasks", { ...nextTaskDraft, id: nextId });
        tasks.add(spawnedRecord);
        trackTaskChange(tx, spawnedRecord.id, spawnedRecord);
        preferences.put({ key: "next_id", value: nextId + 1 });
      };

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
    const restoredRecord = prepareRecord("tasks", restoredTask);
    return new Promise((resolve, reject) => {
      const tx = taskWriteTransaction(db);
      const tasks = tx.objectStore("tasks");
      let deletedSpawned = false;

      tasks.put(restoredRecord);
      trackTaskChange(tx, restoredRecord.id, restoredRecord);
      if (spawnedTaskId !== null && spawnedTaskId !== undefined && spawnedTaskId !== "") {
        const getReq = tasks.get(spawnedTaskId);
        getReq.onsuccess = () => {
          const spawned = getReq.result;
          if (spawned && !spawned.completed) {
            tasks.delete(spawnedTaskId);
            trackTaskChange(tx, spawnedTaskId, null);
            deletedSpawned = true;
          }
        };
      }

      tx.oncomplete = () => resolve({ restoredRecord, deletedSpawned });
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = () => reject(tx.error || new Error("Undo recurring completion aborted"));
    });
  }

  async function recordFocusCompletion(event) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("tasks", "readwrite");
      const tasks = tx.objectStore("tasks");
      const request = tasks.get(event.taskId || "general_focus");
      let recorded = false;
      function record(task) {
        const sessions = task.focusSessions || [];
        if (sessions.some((session) => session.completionId === event.id)) return;
        tasks.put(prepareRecord("tasks", {
          ...task,
          focusSessions: [...sessions, {
            completionId: event.id,
            startTime: event.completedAt,
            duration: event.minutes || 25
          }]
        }));
        recorded = true;
      }
      request.onsuccess = () => {
        if (request.result) return record(request.result);
        const general = tasks.get("general_focus");
        general.onsuccess = () => record(general.result || {
          id: "general_focus",
          title: "General Focus",
          category: "Inbox",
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
    const record = prepareRecord(storeName, item);
    return new Promise((resolve, reject) => {
      const tx = storeName === "tasks" ? taskWriteTransaction(db) : db.transaction(storeName, "readwrite");
      const store = tx.objectStore(storeName);
      store.put(record);
      if (storeName === "tasks") trackTaskChange(tx, record.id, record);
      tx.oncomplete = () => resolve(record);
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = (e) => reject(e.target.error || tx.error || new Error("Transaction aborted"));
    });
  }

  async function deleteItem(storeName, id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = storeName === "tasks" ? taskWriteTransaction(db) : db.transaction(storeName, "readwrite");
      const store = tx.objectStore(storeName);
      store.delete(id);
      if (storeName === "tasks") trackTaskChange(tx, id, null);
      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = (e) => reject(e.target.error || tx.error || new Error("Transaction aborted"));
    });
  }

  async function commitDayPlan(date, weekday, changes) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("routines", "readwrite");
      const routines = tx.objectStore("routines");
      const request = routines.getAll();
      let conflict = false;
      request.onsuccess = () => {
        const rows = new Map(request.result.map((record) => [record.id, record]));
        const applies = (block) => block.date ? block.date === date : block.days?.includes(weekday) && !block.skipDates?.includes(date);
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
            (after.taskId != null && String(after.taskId) === String(entry.taskId)) ||
            (after.startTime < entry.endTime && after.endTime > entry.startTime))) {
            conflict = true;
            break;
          }
          occupied.push(after);
        }
        if (conflict) tx.abort();
        else for (const { before, after } of changes) {
          if (after) routines.put(after);
          else routines.delete(before.id);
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
      const tx = storeName === "tasks" ? taskWriteTransaction(db) : db.transaction(storeName, "readwrite");
      const store = tx.objectStore(storeName);
      for (let i = 0; i < prepared.length; i++) {
        store.put(prepared[i]);
        if (storeName === "tasks") trackTaskChange(tx, prepared[i].id, prepared[i]);
      }
      tx.oncomplete = () => resolve(prepared);
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = (e) => reject(e.target.error || tx.error || new Error("Batch write aborted"));
    });
  }

  async function deleteBatch(storeName, ids) {
    if (!Array.isArray(ids) || ids.length === 0) return true;
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = storeName === "tasks" ? taskWriteTransaction(db) : db.transaction(storeName, "readwrite");
      const store = tx.objectStore(storeName);
      for (let i = 0; i < ids.length; i++) {
        store.delete(ids[i]);
        if (storeName === "tasks") trackTaskChange(tx, ids[i], null);
      }
      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(e.target.error || tx.error);
      tx.onabort = (e) => reject(e.target.error || tx.error || new Error("Batch delete aborted"));
    });
  }

  /**
   * Check whether all records in `tasks` carry numeric `completedFlag` index keys.
   * Guards against raw external inserts (e.g. direct IDB seeding) lacking `completedFlag`.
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

  /**
   * One-pass repair for any raw task rows missing numeric index flags.
   */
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
          (typeof val.completedFlag !== "number" ||
            typeof val.isLaterFlag !== "number" ||
            typeof val.completedDateIndex !== "string")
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

  /**
   * Load only active (non-completed) tasks via the `by_completed` index.
   * Automatically handles unindexed v1/raw records without dropping data.
   */
  async function getActiveTasks() {
    const db = await openDB();
    const coverage = await new Promise((resolve, reject) => {
      const tx = db.transaction("tasks", "readonly");
      checkTasksIndexCoverage(tx).then(resolve, reject);
    });

    if (!coverage.covered && coverage.total > 0) {
      await repairUnindexedTasks();
    }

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

  /**
   * Fast count of completed tasks using the `by_completed` index.
   */
  async function getCompletedCount() {
    const db = await openDB();
    const coverage = await new Promise((resolve, reject) => {
      const tx = db.transaction("tasks", "readonly");
      checkTasksIndexCoverage(tx).then(resolve, reject);
    });

    if (coverage.covered) {
      return coverage.completedCount;
    }

    if (coverage.total > 0) {
      await repairUnindexedTasks();
    }

    return new Promise((resolve, reject) => {
      const tx = db.transaction("tasks", "readonly");
      const store = tx.objectStore("tasks");
      const req = store.index("by_completed").count(IDBKeyRange.only(1));
      req.onsuccess = (e) => resolve(e.target.result || 0);
      req.onerror = (e) => reject(e.target.error);
    });
  }

  /**
   * Lazy cursor-paginated fetch of completed tasks ordered newest-completed first.
   * Supports optional search / priority / category filters.
   */
  async function getCompletedTasksPage(options = {}) {
    const offset = Math.max(0, Number(options.offset) || 0);
    const limit = Math.max(1, Number(options.limit) || 50);
    const search = (options.search || "").trim().toLowerCase();
    const priority = options.priority || "All";
    const category = options.category || "All";
    const hasFilters = Boolean(search) || priority !== "All" || category !== "All";

    const db = await openDB();
    const coverage = await new Promise((resolve, reject) => {
      const tx = db.transaction("tasks", "readonly");
      checkTasksIndexCoverage(tx).then(resolve, reject);
    });

    if (!coverage.covered && coverage.total > 0) {
      await repairUnindexedTasks();
    }

    return new Promise((resolve, reject) => {
      const tx = db.transaction("tasks", "readonly");
      const store = tx.objectStore("tasks");
      const idx = store.index("by_completed_date");
      const range = IDBKeyRange.bound([1, ""], [1, "\uffff"]);

      let totalCompleted = coverage.covered ? coverage.completedCount : 0;
      if (!coverage.covered) {
        const countReq = store.index("by_completed").count(IDBKeyRange.only(1));
        countReq.onsuccess = (ev) => { totalCompleted = ev.target.result || 0; };
      }

      const items = [];
      let skipped = 0;
      let advanced = false;
      let hasMore = false;

      const cursorReq = idx.openCursor(range, "prev");
      cursorReq.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) {
          resolve({
            items,
            total: totalCompleted,
            hasMore,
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
            hasMore = true;
            resolve({
              items,
              total: totalCompleted,
              hasMore: true,
              nextOffset: offset + items.length
            });
          }
          return;
        }

        // Filtered scan in newest-first order
        if (task.id !== "general_focus") {
          const matchesSearch =
            !search ||
            (task.title && task.title.toLowerCase().includes(search)) ||
            (task.description && task.description.toLowerCase().includes(search));
          const matchesPriority = priority === "All" || task.priority === priority;
          const matchesCategory = category === "All" || task.category === category;

          if (matchesSearch && matchesPriority && matchesCategory) {
            if (skipped < offset) {
              skipped += 1;
            } else if (items.length < limit) {
              items.push(task);
            } else {
              hasMore = true;
              resolve({
                items,
                total: totalCompleted,
                hasMore: true,
                nextOffset: offset + items.length
              });
              return;
            }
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
      const store = tx.objectStore("preferences");
      const req = store.get(key);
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
  // Unified Gemini API Key Sync (chrome.storage.local + localStorage fallback)
  // -------------------------------------------------------------------------
  async function getManagedApiKey() {
    if (typeof chrome !== "undefined" && chrome.storage?.managed) {
      try {
        const policy = await chrome.storage.managed.get(STORAGE_KEY_API_KEY);
        const managedKey = policy?.[STORAGE_KEY_API_KEY];
        if (typeof managedKey === "string" && managedKey.trim()) return managedKey.trim();
      } catch (_) {
        // Unmanaged installs can still use an existing device credential.
      }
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
          // Migrate legacy localStorage key into chrome.storage.local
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
  // Cross-Context Sync via BroadcastChannel("aurora_sync")
  // -------------------------------------------------------------------------
  let chromeStorageBridgeBound = false;

  function ensureSyncChannel() {
    if (!chromeStorageBridgeBound && typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
      chromeStorageBridgeBound = true;
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local" && areaName !== "managed") return;
        if (changes[STORAGE_KEY_API_KEY]) {
          const hasKey = Boolean(changes[STORAGE_KEY_API_KEY].newValue);
          syncListeners.forEach((cb) => {
            try {
              cb({ type: "API_KEY_CHANGED", hasKey, sourceId: "chrome_storage", ts: Date.now() });
            } catch (_) {}
          });
        }
        if (areaName !== "local") return;
        if (changes.aurora_timer_state && changes.aurora_timer_state.newValue) {
          const state = changes.aurora_timer_state.newValue;
          syncListeners.forEach((cb) => {
            try {
              cb({ type: "TIMER_SYNC", state, sourceId: "chrome_storage", ts: Date.now() });
            } catch (_) {}
          });
        }
        if (changes.aurora_pending_captures && Array.isArray(changes.aurora_pending_captures.newValue)) {
          const count = changes.aurora_pending_captures.newValue.length;
          syncListeners.forEach((cb) => {
            try {
              cb({ type: "PENDING_CAPTURES_UPDATED", count, sourceId: "chrome_storage", ts: Date.now() });
            } catch (_) {}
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
        syncListeners.forEach((cb) => {
          try {
            cb(msg);
          } catch (err) {
            console.error("AuroraStorage: sync listener error:", err);
          }
        });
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

    // 1. One-time legacy localStorage migration (batched transactions)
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
        { key: "banner_dismissed", value: oldBannerDismissed }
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
      ui_style: "atelier"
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

  function buildPreferencesObject(prefsMap) {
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
      tomorrowPlan: prefsMap.tomorrow_plan || null
    };
  }

  /**
   * Fast boot loader: loads active tasks only + completed count, avoiding full
   * hydration of thousands of archived completed records on startup.
   */
  async function loadInitialData() {
    const [activeTasks, completedCount, routines, habits, journalList, prefsMap] = await Promise.all([
      getActiveTasks(),
      getCompletedCount(),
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
      tasks: activeTasks,
      completedCount,
      routines,
      habits,
      journal,
      preferences: buildPreferencesObject(prefsMap)
    };
  }

  /**
   * Full data loader (includes completed tasks) for insights/export/backward compatibility.
   */
  async function loadAllData() {
    const [tasks, routines, habits, journalList, prefsMap] = await Promise.all([
      getAllItems("tasks"),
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

  /**
   * Export a consistent versioned snapshot of all user planner stores.
   * Excludes Gemini API keys and transient background timer/capture state.
   */
  async function exportBackup() {
    const db = await openDB();
    const raw = await new Promise((resolve, reject) => {
      const tx = db.transaction(BACKUP_STORES, "readonly");
      const out = {};
      BACKUP_STORES.forEach((storeName) => {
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
    const routines = raw.routines.slice();
    const habits = raw.habits.slice();
    const journal = raw.journal.slice();
    const preferences = raw.preferences.filter(
      (row) => row && typeof row.key === "string" && !FORBIDDEN_BACKUP_PREF_KEYS.has(row.key)
    );

    const userTaskCount = tasks.filter((t) => t && t.id !== "general_focus").length;

    return {
      app: BACKUP_APP_ID,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      counts: {
        tasks: userTaskCount,
        totalTasks: tasks.length,
        routines: routines.length,
        habits: habits.length,
        journal: journal.length,
        preferences: preferences.length
      },
      data: {
        tasks,
        routines,
        habits,
        journal,
        preferences
      }
    };
  }

  /**
   * Validate a parsed backup object before touching IndexedDB.
   */
  function validateBackup(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { valid: false, error: "Backup file must contain a JSON object." };
    }
    if (raw.app !== BACKUP_APP_ID) {
      return { valid: false, error: "This file is not an Aurora Companion backup." };
    }
    if (raw.schemaVersion !== BACKUP_SCHEMA_VERSION) {
      return { valid: false, error: `Unsupported backup version (${String(raw.schemaVersion)}).` };
    }
    if (!raw.data || typeof raw.data !== "object" || Array.isArray(raw.data)) {
      return { valid: false, error: "Backup file is missing the data payload." };
    }

    for (let i = 0; i < BACKUP_STORES.length; i++) {
      const storeName = BACKUP_STORES[i];
      if (!Array.isArray(raw.data[storeName])) {
        return { valid: false, error: `Backup file is missing a valid "${storeName}" list.` };
      }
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
        if (Number.isFinite(numId) && numId > maxNumericTaskId) maxNumericTaskId = numId;
      }
      tasks.push(normalizeTask(stripTransientTaskFields(item)));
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
      routines.push({ ...item });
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
      habits.push({ ...item });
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
      journal.push({ ...item });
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

    const userTaskCount = tasks.filter((t) => t.id !== "general_focus").length;
    return {
      valid: true,
      summary: {
        exportedAt: typeof raw.exportedAt === "string" ? raw.exportedAt : null,
        tasks: userTaskCount,
        totalTasks: tasks.length,
        routines: routines.length,
        habits: habits.length,
        journal: journal.length,
        preferences: preferences.length
      },
      normalizedData: {
        tasks,
        routines,
        habits,
        journal,
        preferences
      }
    };
  }

  /**
   * Validate and atomically replace all five IndexedDB stores from a backup.
   * Aborts cleanly on validation or transaction errors so existing data stays intact.
   */
  async function restoreBackup(rawBackup) {
    const validation = validateBackup(rawBackup);
    if (!validation.valid) {
      throw new Error(validation.error || "Invalid backup file.");
    }

    const db = await openDB();
    const { normalizedData, summary } = validation;

    await new Promise((resolve, reject) => {
      const tx = db.transaction([...BACKUP_STORES, TASK_SYNC_STORE], "readwrite");
      tx.objectStore(TASK_SYNC_STORE).clear();
      for (let i = 0; i < BACKUP_STORES.length; i++) {
        const storeName = BACKUP_STORES[i];
        const store = tx.objectStore(storeName);
        store.clear();
        const rows = normalizedData[storeName];
        for (let j = 0; j < rows.length; j++) {
          store.put(prepareRecord(storeName, rows[j]));
        }
      }
      tx.objectStore("preferences").put({ key: TASK_SYNC_PREF, value: false });
      tx.oncomplete = () => resolve(true);
      tx.onerror = (e) => reject(e.target.error || tx.error || new Error("Restore transaction failed."));
      tx.onabort = () => reject(tx.error || new Error("Restore transaction aborted."));
    });

    broadcastSync("DB_RESET", {});
    return summary;
  }

  /**
   * Safely close the active IDB handle before deleting the database so the
   * delete request does not stall on an open connection.
   */
  async function closeAndDeleteDatabase() {
    broadcastSync("DB_RESET", {});
    closeActiveConnection();

    return new Promise((resolve, reject) => {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = () => resolve(true);
      req.onerror = (e) => reject(e.target.error || new Error("Failed to delete database"));
      req.onblocked = () => {
        console.warn("AuroraStorage: deleteDatabase blocked by another tab.");
        resolve(false);
      };
    });
  }

  const AuroraStorage = {
    DB_NAME,
    DB_VERSION,
    SYNC_CHANNEL_NAME,
    STORAGE_KEY_API_KEY,
    TASK_SYNC_PREF,
    TASK_SYNC_WINDOW,
    reconcileTaskSync,
    compareTaskSyncVersions,
    TAB_ID,
    openDB,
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
    restoreBackup,
    putItem,
    deleteItem,
    commitDayPlan,
    putBatch,
    deleteBatch,
    getActiveTasks,
    getCompletedCount,
    getCompletedTasksPage,
    getPreference,
    savePreference,
    getAllPreferences,
    getManagedApiKey,
    getApiKey,
    setApiKey,
    clearApiKey,
    getExtensionLocal,
    setExtensionLocal,
    broadcastSync,
    broadcastDataChanged,
    onSync,
    normalizeTask,
    closeAndDeleteDatabase
  };

  global.AuroraStorage = AuroraStorage;
})(typeof window !== "undefined" ? window : globalThis);
