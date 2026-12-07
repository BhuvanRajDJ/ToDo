/**
 * Aurora Companion - Background Service Worker (Manifest V3)
 *
 * Responsibilities (zero ephemeral source-of-truth state — persisted in chrome.storage.local):
 * 1. Side Panel behavior (openPanelOnActionClick + fallback) & Full Tab / UI focus launch
 * 2. Serialized Focus Timer engine (runTimerMutation mutex, chrome.alarms + setTimeout fallback, badge)
 * 3. MV3 Offscreen Document audio playback (OFFSCREEN_PLAY_ALARM / OFFSCREEN_STOP_ALARM / OFFSCREEN_IDLE)
 * 4. Notifications gating, Snooze (+5m / +15m), Task due-time reminder alarms (SYNC_TASK_ALARMS)
 * 5. Active Tab Capture, Context Menu ("Add to Aurora Today"), Wipe & Tier 1 Sync message routing
 */

importScripts("sync_engine.js", "storage.js", "drive_sync.js", "chrome_task_sync.js");

const TIMER_STATE_KEY = "aurora_timer_state";
const TIMER_COMPLETIONS_KEY = "aurora_timer_completions";
const PENDING_CAPTURES_KEY = "aurora_pending_captures";
const TIMER_PREFS_KEY = "aurora_timer_prefs";
const NOTIFICATIONS_ENABLED_KEY = "aurora_notifications_enabled";
const ALARM_SOUND_KEY = "aurora_alarm_sound";
const TASK_ALARM_META_KEY = "aurora_task_alarm_meta";
const PENDING_NAV_VIEW_KEY = "aurora_pending_nav_view";

const ALARM_TIMER_COMPLETE = "aurora_timer_complete";
const ALARM_TIMER_BADGE = "aurora_timer_badge";
const ALARM_BADGE_RESTORE = "aurora_badge_restore";
const TASK_DUE_ALARM_PREFIX = "aurora_task_due_";

const CONTEXT_MENU_ID = "aurora_add_to_today";
const NOTIF_TIMER_PREFIX = "aurora_timer_done_";
const NOTIF_CAPTURE_PREFIX = "aurora_capture_done_";
const NOTIF_TASK_DUE_PREFIX = "aurora_due_";
const NOTIF_GENERAL_PREFIX = "aurora_notif_";

const SUB_35S_FALLBACK_MS = 35000;
const TASK_ALARM_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TASK_DUE_ALARMS = 15;

const DEFAULT_DURATIONS = {
  pomodoro: 25 * 60,
  shortBreak: 5 * 60,
  longBreak: 15 * 60,
  stopwatch: 0
};

const DEFAULT_TIMER_PREFS = {
  pomodoroMin: 25,
  shortBreakMin: 5,
  longBreakMin: 15,
  autoStartBreaks: false,
  autoStartFocus: false
};

let timerOpQueue = Promise.resolve();
let timerCompletionTimeoutId = null;
let badgeRestoreTimerId = null;
let creatingOffscreenPromise = null;

function runTimerMutation(fn) {
  const next = timerOpQueue.then(fn, fn);
  timerOpQueue = next.catch(() => {});
  return next;
}

function clampMinutes(val, fallback) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(180, n));
}

function normalizeTimerPrefs(raw) {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_TIMER_PREFS };
  return {
    pomodoroMin: clampMinutes(raw.pomodoroMin, DEFAULT_TIMER_PREFS.pomodoroMin),
    shortBreakMin: clampMinutes(raw.shortBreakMin, DEFAULT_TIMER_PREFS.shortBreakMin),
    longBreakMin: clampMinutes(raw.longBreakMin, DEFAULT_TIMER_PREFS.longBreakMin),
    autoStartBreaks: Boolean(raw.autoStartBreaks),
    autoStartFocus: Boolean(raw.autoStartFocus)
  };
}

async function readTimerPrefs() {
  const res = await chrome.storage.local.get(TIMER_PREFS_KEY);
  return normalizeTimerPrefs(res[TIMER_PREFS_KEY]);
}

async function writeTimerPrefs(prefs) {
  const normalized = normalizeTimerPrefs(prefs);
  await chrome.storage.local.set({ [TIMER_PREFS_KEY]: normalized });
  return normalized;
}

function getDefaultDurationForMode(mode, prefs = DEFAULT_TIMER_PREFS) {
  if (mode === "pomodoro") return (prefs.pomodoroMin || 25) * 60;
  if (mode === "shortBreak") return (prefs.shortBreakMin || 5) * 60;
  if (mode === "longBreak") return (prefs.longBreakMin || 15) * 60;
  if (mode === "stopwatch") return 0;
  return (prefs.pomodoroMin || 25) * 60;
}

function createDefaultTimerState(mode = "pomodoro", prefs = DEFAULT_TIMER_PREFS) {
  const validMode = Object.prototype.hasOwnProperty.call(DEFAULT_DURATIONS, mode) ? mode : "pomodoro";
  const dur = getDefaultDurationForMode(validMode, prefs);
  return {
    isRunning: false,
    type: validMode,
    duration: dur,
    totalDuration: dur,
    customDuration: null,
    activeTaskId: null,
    activeTaskTitle: "",
    savedFocusTaskId: null,
    savedFocusTaskTitle: "",
    targetEndTime: null,
    stopwatchStartTime: null,
    completedSessions: 0,
    alarmActive: false,
    isMicroStart: false,
    isSnooze: false,
    lastCompletedType: null,
    lastCompletedAt: null,
    updatedAt: Date.now()
  };
}

function normalizeTimerState(raw) {
  const base = createDefaultTimerState(raw?.type || "pomodoro");
  if (!raw || typeof raw !== "object") return base;
  const customDur = typeof raw.customDuration === "number" && Number.isFinite(raw.customDuration) && raw.customDuration > 0
    ? Math.round(raw.customDuration)
    : null;
  return {
    ...base,
    ...raw,
    type: Object.prototype.hasOwnProperty.call(DEFAULT_DURATIONS, raw.type) ? raw.type : "pomodoro",
    duration: typeof raw.duration === "number" && Number.isFinite(raw.duration) ? Math.max(0, Math.round(raw.duration)) : base.duration,
    totalDuration: typeof raw.totalDuration === "number" && Number.isFinite(raw.totalDuration) ? Math.max(0, Math.round(raw.totalDuration)) : base.totalDuration,
    customDuration: customDur,
    completedSessions: typeof raw.completedSessions === "number" && Number.isFinite(raw.completedSessions) ? Math.max(0, Math.floor(raw.completedSessions)) : 0,
    isRunning: Boolean(raw.isRunning),
    alarmActive: Boolean(raw.alarmActive),
    isMicroStart: Boolean(raw.isMicroStart),
    isSnooze: Boolean(raw.isSnooze),
    activeTaskTitle: typeof raw.activeTaskTitle === "string" ? raw.activeTaskTitle : "",
    savedFocusTaskId: raw.savedFocusTaskId ?? null,
    savedFocusTaskTitle: typeof raw.savedFocusTaskTitle === "string" ? raw.savedFocusTaskTitle : ""
  };
}

function computeLiveTimerState(state) {
  if (!state.isRunning) return state;
  const now = Date.now();
  if (state.type === "stopwatch") {
    const start = state.stopwatchStartTime || now;
    return {
      ...state,
      duration: Math.max(0, Math.floor((now - start) / 1000))
    };
  }
  const end = state.targetEndTime || now;
  return {
    ...state,
    duration: Math.max(0, Math.ceil((end - now) / 1000))
  };
}

async function readTimerState() {
  const res = await chrome.storage.local.get(TIMER_STATE_KEY);
  return normalizeTimerState(res[TIMER_STATE_KEY]);
}

async function writeTimerState(state) {
  const next = { ...normalizeTimerState(state), updatedAt: Date.now() };
  await chrome.storage.local.set({ [TIMER_STATE_KEY]: next });
  return next;
}

async function readTimerCompletions() {
  const res = await chrome.storage.local.get(TIMER_COMPLETIONS_KEY);
  return Array.isArray(res[TIMER_COMPLETIONS_KEY]) ? res[TIMER_COMPLETIONS_KEY] : [];
}

async function writeTimerCompletions(list) {
  await chrome.storage.local.set({ [TIMER_COMPLETIONS_KEY]: Array.isArray(list) ? list : [] });
}

async function readPendingCaptures() {
  const res = await chrome.storage.local.get(PENDING_CAPTURES_KEY);
  return Array.isArray(res[PENDING_CAPTURES_KEY]) ? res[PENDING_CAPTURES_KEY] : [];
}

async function writePendingCaptures(list) {
  await chrome.storage.local.set({ [PENDING_CAPTURES_KEY]: Array.isArray(list) ? list : [] });
}

async function isNotificationsEnabled() {
  const res = await chrome.storage.local.get(NOTIFICATIONS_ENABLED_KEY);
  return res[NOTIFICATIONS_ENABLED_KEY] !== false;
}

async function createChromeNotification(id, options) {
  if (!chrome.notifications?.create) return false;
  if (!(await isNotificationsEnabled())) return false;
  await new Promise((resolve) => {
    chrome.notifications.create(id, options, () => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
  return true;
}

async function broadcastToPanels(message) {
  try {
    await chrome.runtime.sendMessage(message);
  } catch (_) {
    // No open extension UI context is listening; chrome.storage.local remains source of truth.
  }
}

// ---------------------------------------------------------------------------
// Offscreen Document Audio Management
// ---------------------------------------------------------------------------

async function hasOffscreenDocument() {
  if (!chrome.runtime?.getContexts) return false;
  const offscreenUrl = chrome.runtime.getURL("offscreen.html");
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [offscreenUrl]
  });
  return Array.isArray(contexts) && contexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (!chrome.offscreen?.createDocument) return false;
  if (await hasOffscreenDocument()) return true;
  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return true;
  }
  creatingOffscreenPromise = chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["AUDIO_PLAYBACK"],
    justification: "Play focus timer completion alarm sound when extension UI is closed."
  });
  try {
    await creatingOffscreenPromise;
    return true;
  } catch (err) {
    if (/single offscreen/i.test(err?.message || "")) return true;
    console.warn("Aurora Companion: Failed to create offscreen document:", err);
    return false;
  } finally {
    creatingOffscreenPromise = null;
  }
}

async function startOffscreenAlarm() {
  try {
    const res = await chrome.storage.local.get(ALARM_SOUND_KEY);
    const alarmSound = typeof res[ALARM_SOUND_KEY] === "string" && res[ALARM_SOUND_KEY]
      ? res[ALARM_SOUND_KEY]
      : "default_beeps";
    const ready = await ensureOffscreenDocument();
    if (!ready) return;
    await chrome.runtime.sendMessage({
      type: "OFFSCREEN_PLAY_ALARM",
      alarmSound
    }).catch(() => {});
  } catch (err) {
    console.warn("Aurora Companion: Could not start offscreen alarm:", err);
  }
}

async function stopOffscreenAlarm() {
  try {
    if (chrome.runtime?.getContexts && !(await hasOffscreenDocument())) {
      return;
    }
    await chrome.runtime.sendMessage({ type: "OFFSCREEN_STOP_ALARM" }).catch(() => {});
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// Timer Alarms & Badge
// ---------------------------------------------------------------------------

async function clearTimerAlarms() {
  if (timerCompletionTimeoutId !== null) {
    clearTimeout(timerCompletionTimeoutId);
    timerCompletionTimeoutId = null;
  }
  try {
    await chrome.alarms.clear(ALARM_TIMER_COMPLETE);
    await chrome.alarms.clear(ALARM_TIMER_BADGE);
  } catch (err) {
    console.warn("Aurora Companion: Failed to clear timer alarms:", err);
  }
}

async function syncBadgeForTimer(state) {
  if (!chrome.action?.setBadgeText) return;
  try {
    const live = computeLiveTimerState(state);

    if (live.isRunning) {
      let badgeText = "";
      let badgeColor = "#6366f1";

      if (live.type === "stopwatch") {
        const mins = Math.floor(live.duration / 60);
        badgeText = mins < 100 ? `${mins}m` : "99+";
      } else {
        badgeText = live.duration >= 60 ? `${Math.ceil(live.duration / 60)}m` : "<1m";
        if (live.type === "shortBreak" || live.type === "longBreak") {
          badgeColor = "#10b981";
        }
      }

      await chrome.action.setBadgeText({ text: badgeText });
      await chrome.action.setBadgeBackgroundColor({ color: badgeColor });
      return;
    }

    if (live.alarmActive) {
      await chrome.action.setBadgeText({ text: "✓" });
      await chrome.action.setBadgeBackgroundColor({ color: "#10b981" });
      return;
    }

    if (live.type !== "stopwatch" && live.duration > 0 && live.duration < live.totalDuration) {
      await chrome.action.setBadgeText({ text: "II" });
      await chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
      return;
    }

    await chrome.action.setBadgeText({ text: "" });
  } catch (err) {
    console.warn("Aurora Companion: Failed to update badge:", err);
  }
}

async function scheduleTimerAlarms(state) {
  await clearTimerAlarms();
  if (!state.isRunning) return;

  if (state.type !== "stopwatch" && state.targetEndTime) {
    await chrome.alarms.create(ALARM_TIMER_COMPLETE, { when: state.targetEndTime });
    const remainingMs = state.targetEndTime - Date.now();
    if (remainingMs < SUB_35S_FALLBACK_MS) {
      timerCompletionTimeoutId = setTimeout(() => {
        timerCompletionTimeoutId = null;
        void completeTimerInBackground().catch((err) => {
          console.error("Aurora Companion: Sub-35s timer completion error:", err);
        });
      }, Math.max(0, remainingMs));
    }
  }
  await chrome.alarms.create(ALARM_TIMER_BADGE, { periodInMinutes: 0.5 });
}

// ---------------------------------------------------------------------------
// Unlocked Timer Mutations (ALWAYS called inside runTimerMutation)
// ---------------------------------------------------------------------------

async function _startTimerInBackground(payload = {}) {
  await stopOffscreenAlarm();
  const [current, prefs] = await Promise.all([readTimerState(), readTimerPrefs()]);

  const mode = payload.mode && Object.prototype.hasOwnProperty.call(DEFAULT_DURATIONS, payload.mode)
    ? payload.mode
    : current.type;

  const modeChanged = mode !== current.type;
  const requestedDuration = Math.round(payload.durationSec);
  const hasDuration = typeof payload.durationSec === "number" && Number.isFinite(requestedDuration)
    && (mode === "stopwatch" ? requestedDuration >= 0 : requestedDuration > 0);

  let durationSec;
  if (hasDuration) {
    durationSec = requestedDuration;
  } else if (modeChanged) {
    durationSec = getDefaultDurationForMode(mode, prefs);
  } else if (mode !== "stopwatch" && current.duration <= 0) {
    durationSec = current.customDuration || getDefaultDurationForMode(mode, prefs);
  } else {
    durationSec = current.duration;
  }

  let totalDuration;
  if (hasDuration) {
    totalDuration = !modeChanged && current.duration === durationSec && current.totalDuration > durationSec
      ? current.totalDuration
      : durationSec;
  } else if (modeChanged || current.totalDuration < durationSec || (mode !== "stopwatch" && current.totalDuration <= 0)) {
    totalDuration = durationSec || getDefaultDurationForMode(mode, prefs);
  } else {
    totalDuration = current.totalDuration;
  }

  const customDuration = hasDuration
    ? (payload.customDuration ? durationSec : (modeChanged ? null : current.customDuration))
    : (modeChanged ? null : current.customDuration);

  const activeTaskId = payload.taskId !== undefined ? payload.taskId : current.activeTaskId;
  const activeTaskTitle = payload.taskTitle !== undefined ? String(payload.taskTitle || "") : current.activeTaskTitle;
  const isMicroStart = payload.isMicroStart !== undefined
    ? Boolean(payload.isMicroStart)
    : (modeChanged ? false : current.isMicroStart);
  const isSnooze = payload.isSnooze !== undefined ? Boolean(payload.isSnooze) : false;

  const savedFocusTaskId = mode === "pomodoro" ? null : current.savedFocusTaskId;
  const savedFocusTaskTitle = mode === "pomodoro" ? "" : current.savedFocusTaskTitle;

  const now = Date.now();
  const nextState = {
    ...current,
    isRunning: true,
    type: mode,
    duration: durationSec,
    totalDuration,
    customDuration,
    activeTaskId,
    activeTaskTitle,
    savedFocusTaskId,
    savedFocusTaskTitle,
    targetEndTime: mode === "stopwatch" ? null : now + durationSec * 1000,
    stopwatchStartTime: mode === "stopwatch" ? now - durationSec * 1000 : null,
    alarmActive: false,
    isMicroStart,
    isSnooze
  };

  const saved = await writeTimerState(nextState);
  try {
    await scheduleTimerAlarms(saved);
  } catch (err) {
    await writeTimerState(current);
    await scheduleTimerAlarms(current);
    throw err;
  }
  await syncBadgeForTimer(saved);
  const live = computeLiveTimerState(saved);
  await broadcastToPanels({
    type: "TIMER_STATE_UPDATED",
    state: live,
    ...(payload._completedEvent ? { completedEvent: payload._completedEvent } : {})
  });
  return live;
}

async function _pauseTimerInBackground() {
  await stopOffscreenAlarm();
  const current = await readTimerState();
  const live = computeLiveTimerState(current);
  const nextState = {
    ...live,
    isRunning: false,
    targetEndTime: null,
    stopwatchStartTime: null,
    alarmActive: false
  };

  await clearTimerAlarms();
  const saved = await writeTimerState(nextState);
  await syncBadgeForTimer(saved);
  await broadcastToPanels({ type: "TIMER_STATE_UPDATED", state: saved });
  return saved;
}

async function _resumeTimerInBackground() {
  const [current, prefs] = await Promise.all([readTimerState(), readTimerPrefs()]);
  if (current.isRunning) {
    return computeLiveTimerState(current);
  }
  return _startTimerInBackground({
    mode: current.type,
    durationSec: current.type === "stopwatch"
      ? current.duration
      : (current.duration > 0 ? current.duration : (current.customDuration || getDefaultDurationForMode(current.type, prefs))),
    taskId: current.activeTaskId,
    taskTitle: current.activeTaskTitle,
    isMicroStart: current.isMicroStart,
    isSnooze: current.isSnooze
  });
}

async function _setCustomDurationInBackground(payload = {}) {
  const current = await readTimerState();
  if (current.isRunning) {
    throw new Error("Pause the timer before changing its duration.");
  }
  if (current.type === "stopwatch") {
    throw new Error("Cannot set duration in stopwatch mode.");
  }
  const rawSec = Number(payload.durationSec);
  if (!Number.isFinite(rawSec) || rawSec <= 0) {
    throw new Error("Invalid custom duration.");
  }
  const durationSec = Math.max(60, Math.min(10800, Math.round(rawSec)));
  const saved = await writeTimerState({
    ...current,
    duration: durationSec,
    totalDuration: durationSec,
    customDuration: durationSec,
    alarmActive: false
  });
  await syncBadgeForTimer(saved);
  await broadcastToPanels({ type: "TIMER_STATE_UPDATED", state: saved });
  return saved;
}

async function _resetTimerInBackground(payload = {}) {
  await stopOffscreenAlarm();
  const [current, prefs] = await Promise.all([readTimerState(), readTimerPrefs()]);
  const live = computeLiveTimerState(current);

  let completedEvent = null;
  if (current.type === "stopwatch" && live.duration >= 60) {
    const now = Date.now();
    const minutes = Math.max(1, Math.round(live.duration / 60));
    completedEvent = {
      id: `tc_${now}_${Math.random().toString(36).slice(2, 6)}`,
      taskId: current.activeTaskId || "general_focus",
      minutes,
      type: "stopwatch",
      completedAt: new Date(now).toISOString()
    };
    const completions = await readTimerCompletions();
    completions.push(completedEvent);
    await writeTimerCompletions(completions);
  }

  const mode = payload.mode && Object.prototype.hasOwnProperty.call(DEFAULT_DURATIONS, payload.mode)
    ? payload.mode
    : current.type;
  const durationSec = typeof payload.durationSec === "number" && Number.isFinite(payload.durationSec) && payload.durationSec >= 0
    ? Math.round(payload.durationSec)
    : getDefaultDurationForMode(mode, prefs);
  const clearTask = payload.clearTask !== false;

  const nextState = {
    ...current,
    isRunning: false,
    type: mode,
    duration: durationSec,
    totalDuration: durationSec,
    customDuration: null,
    activeTaskId: clearTask ? null : current.activeTaskId,
    activeTaskTitle: clearTask ? "" : current.activeTaskTitle,
    savedFocusTaskId: clearTask ? null : current.savedFocusTaskId,
    savedFocusTaskTitle: clearTask ? "" : current.savedFocusTaskTitle,
    targetEndTime: null,
    stopwatchStartTime: null,
    alarmActive: false,
    isMicroStart: false,
    isSnooze: false
  };

  await clearTimerAlarms();
  const saved = await writeTimerState(nextState);
  await syncBadgeForTimer(saved);
  await broadcastToPanels({
    type: "TIMER_STATE_UPDATED",
    state: saved,
    ...(completedEvent ? { completedEvent } : {})
  });
  return { state: saved, completedEvent };
}

async function _skipTimerInBackground(payload = {}) {
  await stopOffscreenAlarm();
  const [current, prefs] = await Promise.all([readTimerState(), readTimerPrefs()]);
  const autoStart = payload.autoStart === true;

  let nextMode = "pomodoro";
  let completedSessions = current.completedSessions || 0;
  let savedFocusTaskId = current.savedFocusTaskId ?? null;
  let savedFocusTaskTitle = current.savedFocusTaskTitle || "";
  let activeTaskId = null;
  let activeTaskTitle = "";

  if (current.type === "pomodoro") {
    savedFocusTaskId = current.activeTaskId ?? current.savedFocusTaskId ?? null;
    savedFocusTaskTitle = current.activeTaskTitle || current.savedFocusTaskTitle || "";
    if (completedSessions >= 3) {
      nextMode = "longBreak";
      completedSessions = 0;
    } else {
      nextMode = "shortBreak";
    }
  } else {
    nextMode = "pomodoro";
    activeTaskId = payload.taskId !== undefined ? payload.taskId : (current.savedFocusTaskId ?? null);
    activeTaskTitle = payload.taskTitle !== undefined ? String(payload.taskTitle || "") : (current.savedFocusTaskTitle || "");
    savedFocusTaskId = null;
    savedFocusTaskTitle = "";
  }

  const nextDuration = getDefaultDurationForMode(nextMode, prefs);

  await clearTimerAlarms();
  const resetState = await writeTimerState({
    ...current,
    isRunning: false,
    type: nextMode,
    duration: nextDuration,
    totalDuration: nextDuration,
    customDuration: null,
    activeTaskId,
    activeTaskTitle,
    savedFocusTaskId,
    savedFocusTaskTitle,
    targetEndTime: null,
    stopwatchStartTime: null,
    completedSessions,
    alarmActive: false,
    isMicroStart: false,
    isSnooze: false
  });

  if (autoStart) {
    return _startTimerInBackground({
      mode: nextMode,
      durationSec: nextDuration,
      taskId: resetState.activeTaskId,
      taskTitle: resetState.activeTaskTitle
    });
  }

  await syncBadgeForTimer(resetState);
  await broadcastToPanels({ type: "TIMER_STATE_UPDATED", state: resetState });
  return resetState;
}

async function _dismissAlarmInBackground() {
  await stopOffscreenAlarm();
  const current = await readTimerState();
  const saved = await writeTimerState({
    ...current,
    alarmActive: false
  });
  await syncBadgeForTimer(saved);
  await broadcastToPanels({ type: "TIMER_STATE_UPDATED", state: saved });
  return saved;
}

async function _snoozeAlarmInBackground(minutes = 5) {
  const mins = Math.max(1, Math.min(60, Math.round(Number(minutes) || 5)));
  await stopOffscreenAlarm();
  const current = await readTimerState();
  const snoozeMode = current.lastCompletedType && current.lastCompletedType !== "stopwatch"
    ? current.lastCompletedType
    : (current.type !== "stopwatch" ? current.type : "pomodoro");
  const taskId = snoozeMode === "pomodoro"
    ? (current.savedFocusTaskId ?? current.activeTaskId ?? null)
    : null;
  const taskTitle = snoozeMode === "pomodoro"
    ? (current.savedFocusTaskTitle || current.activeTaskTitle || "")
    : "";

  return _startTimerInBackground({
    mode: snoozeMode,
    durationSec: mins * 60,
    taskId,
    taskTitle,
    isSnooze: true,
    isMicroStart: false
  });
}

async function _finalizeExpiredTimer() {
  const [current, prefs] = await Promise.all([readTimerState(), readTimerPrefs()]);
  if (!current.isRunning || current.type === "stopwatch") {
    return { state: current, completedEvent: null };
  }

  const now = Date.now();
  if (current.targetEndTime && now < current.targetEndTime - 1500) {
    await scheduleTimerAlarms(current);
    return { state: computeLiveTimerState(current), completedEvent: null };
  }

  await clearTimerAlarms();

  const completionEpoch = (current.targetEndTime && current.targetEndTime <= now) ? current.targetEndTime : now;
  const completedAt = new Date(completionEpoch).toISOString();
  const completedType = current.type;
  let completedSessions = current.completedSessions || 0;
  let completedEvent = null;
  let savedFocusTaskId = current.savedFocusTaskId ?? null;
  let savedFocusTaskTitle = current.savedFocusTaskTitle || "";

  if (completedType === "pomodoro") {
    savedFocusTaskId = current.activeTaskId ?? null;
    savedFocusTaskTitle = current.activeTaskTitle || "";

    if (!current.isSnooze) {
      const minutes = Math.max(1, Math.round((current.totalDuration || getDefaultDurationForMode("pomodoro", prefs)) / 60));
      completedEvent = {
        id: `tc_${completionEpoch}_${Math.random().toString(36).slice(2, 6)}`,
        taskId: current.activeTaskId || "general_focus",
        minutes,
        type: "pomodoro",
        completedAt
      };
      const completions = await readTimerCompletions();
      completions.push(completedEvent);
      await writeTimerCompletions(completions);
      if (!current.isMicroStart) {
        completedSessions += 1;
      }
    }
  }

  let nextType = "pomodoro";
  if (completedType === "pomodoro") {
    if (completedSessions >= 4) {
      nextType = "longBreak";
      completedSessions = 0;
    } else {
      nextType = "shortBreak";
    }
  }

  const nextDuration = getDefaultDurationForMode(nextType, prefs);
  const shouldAutoStart = (completedType === "pomodoro" && prefs.autoStartBreaks)
    || (completedType !== "pomodoro" && prefs.autoStartFocus);

  const saved = await writeTimerState({
    ...current,
    isRunning: false,
    type: nextType,
    duration: nextDuration,
    totalDuration: nextDuration,
    customDuration: null,
    activeTaskId: null,
    activeTaskTitle: "",
    savedFocusTaskId,
    savedFocusTaskTitle,
    targetEndTime: null,
    stopwatchStartTime: null,
    completedSessions,
    alarmActive: !shouldAutoStart,
    isMicroStart: false,
    isSnooze: false,
    lastCompletedType: completedType,
    lastCompletedAt: completedAt
  });

  try {
    const notifTitle = completedType === "pomodoro" ? "Focus Session Complete" : "Break Complete";
    const nextLabel = nextType === "pomodoro"
      ? "Start Focus"
      : (nextType === "longBreak" ? "Start Long Break" : "Start Short Break");
    const taskNote = current.activeTaskTitle ? ` (${current.activeTaskTitle})` : "";
    const notifMsg = completedType === "pomodoro"
      ? `Session logged${taskNote}. Time for a mindful break.`
      : "Recharge complete. Ready to lock into your next block?";

    await createChromeNotification(`${NOTIF_TIMER_PREFIX}${now}`, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon-128.png"),
      title: notifTitle,
      message: notifMsg,
      buttons: [{ title: nextLabel }, { title: "Snooze 5m" }],
      priority: 2
    });
  } catch (err) {
    console.warn("Aurora Companion: Notification failed:", err);
  }

  if (shouldAutoStart) {
    const startedState = await _startTimerInBackground({
      mode: nextType,
      durationSec: nextDuration,
      taskId: nextType === "pomodoro" ? savedFocusTaskId : null,
      taskTitle: nextType === "pomodoro" ? savedFocusTaskTitle : "",
      _completedEvent: completedEvent
    });
    return { state: startedState, completedEvent };
  }

  await startOffscreenAlarm();
  await syncBadgeForTimer(saved);
  await broadcastToPanels({
    type: "TIMER_STATE_UPDATED",
    state: saved,
    completedEvent
  });

  return { state: saved, completedEvent };
}

async function _getHydratedTimerState() {
  const current = await readTimerState();
  if (current.isRunning && current.type !== "stopwatch" && current.targetEndTime && Date.now() >= current.targetEndTime) {
    await _finalizeExpiredTimer();
  }
  const fresh = await readTimerState();
  const completions = await readTimerCompletions();
  return { state: computeLiveTimerState(fresh), completions };
}

async function _updateTimerPrefsInBackground(rawPrefs) {
  const prefs = await writeTimerPrefs(rawPrefs);
  const current = await readTimerState();
  if (!current.isRunning && !current.alarmActive && !current.customDuration
    && current.type !== "stopwatch" && current.duration === current.totalDuration) {
    const nextDur = getDefaultDurationForMode(current.type, prefs);
    if (nextDur !== current.duration) {
      const updated = await writeTimerState({
        ...current,
        duration: nextDur,
        totalDuration: nextDur
      });
      await syncBadgeForTimer(updated);
      await broadcastToPanels({ type: "TIMER_STATE_UPDATED", state: updated });
    }
  }
  return prefs;
}

// Serialized public timer operations
function startTimerInBackground(payload = {}) {
  return runTimerMutation(() => _startTimerInBackground(payload));
}

function pauseTimerInBackground() {
  return runTimerMutation(() => _pauseTimerInBackground());
}

function resumeTimerInBackground() {
  return runTimerMutation(() => _resumeTimerInBackground());
}

function setCustomDurationInBackground(payload = {}) {
  return runTimerMutation(() => _setCustomDurationInBackground(payload));
}

function resetTimerInBackground(payload = {}) {
  return runTimerMutation(() => _resetTimerInBackground(payload));
}

function skipTimerInBackground(payload = {}) {
  return runTimerMutation(() => _skipTimerInBackground(payload));
}

function dismissAlarmInBackground() {
  return runTimerMutation(() => _dismissAlarmInBackground());
}

function snoozeAlarmInBackground(minutes = 5) {
  return runTimerMutation(() => _snoozeAlarmInBackground(minutes));
}

function completeTimerInBackground() {
  return runTimerMutation(() => _finalizeExpiredTimer());
}

function getHydratedTimerState() {
  return runTimerMutation(() => _getHydratedTimerState());
}

function updateTimerPrefsInBackground(prefs) {
  return runTimerMutation(() => _updateTimerPrefsInBackground(prefs));
}

globalThis.AuroraTimerControl = {
  reset: (opts) => resetTimerInBackground(opts).then((res) => res.state)
};

// ---------------------------------------------------------------------------
// Task Due-Time Alarms
// ---------------------------------------------------------------------------

async function clearTaskDueAlarms() {
  const alarms = await chrome.alarms.getAll();
  const clears = alarms
    .filter((a) => a.name.startsWith(TASK_DUE_ALARM_PREFIX))
    .map((a) => chrome.alarms.clear(a.name).catch(() => {}));
  await Promise.all(clears);
}

function parseTaskDueEpoch(dueDate, dueTime) {
  if (typeof dueDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return NaN;
  if (typeof dueTime !== "string" || !/^\d{2}:\d{2}$/.test(dueTime)) return NaN;
  const [y, m, d] = dueDate.split("-").map(Number);
  const [hh, mm] = dueTime.split(":").map(Number);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return NaN;
  return new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
}

async function syncTaskDueAlarms(tasks = []) {
  await clearTaskDueAlarms();
  const now = Date.now();
  const horizon = now + TASK_ALARM_HORIZON_MS;

  const upcoming = [];
  if (Array.isArray(tasks)) {
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      if (!t || t.completed || t.isLater || t.id === "general_focus" || t.id == null) continue;
      const triggerAt = parseTaskDueEpoch(t.dueDate, t.dueTime);
      if (!Number.isFinite(triggerAt) || triggerAt <= now || triggerAt > horizon) continue;
      upcoming.push({
        taskId: t.id,
        title: typeof t.title === "string" && t.title.trim() ? t.title.trim() : "Scheduled Task",
        dueDate: t.dueDate,
        dueTime: t.dueTime,
        triggerAt
      });
    }
  }

  upcoming.sort((a, b) => a.triggerAt - b.triggerAt);
  const selected = upcoming.slice(0, MAX_TASK_DUE_ALARMS);
  const meta = {};
  for (let i = 0; i < selected.length; i++) {
    const item = selected[i];
    meta[String(item.taskId)] = item;
    await chrome.alarms.create(`${TASK_DUE_ALARM_PREFIX}${item.taskId}`, { when: item.triggerAt });
  }
  await chrome.storage.local.set({ [TASK_ALARM_META_KEY]: meta });
  return { scheduled: selected.length };
}

// ---------------------------------------------------------------------------
// UI Open / Focus & Capture Helpers
// ---------------------------------------------------------------------------

async function openOrFocusAuroraUI(targetView = "focus") {
  const indexUrl = chrome.runtime.getURL("index.html");
  try {
    const tabs = await chrome.tabs.query({ url: `${indexUrl}*` });
    if (Array.isArray(tabs) && tabs.length > 0) {
      const tab = tabs[0];
      if (tab.windowId != null) {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      if (tab.id != null) {
        await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
      }
      await broadcastToPanels({ type: "NAVIGATE_VIEW", view: targetView });
      return { success: true, mode: "tab_focused" };
    }
  } catch (err) {
    console.warn("Aurora Companion: Tab query failed while focusing UI:", err);
  }

  await chrome.storage.local.set({ [PENDING_NAV_VIEW_KEY]: targetView }).catch(() => {});

  try {
    if (chrome.sidePanel?.open) {
      const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null)
        || await chrome.windows.getLastFocused().catch(() => null);
      if (win?.id != null) {
        await chrome.sidePanel.open({ windowId: win.id });
        await broadcastToPanels({ type: "NAVIGATE_VIEW", view: targetView });
        return { success: true, mode: "side_panel" };
      }
    }
  } catch (_) {
    // Fall back to opening a tab below.
  }

  const tab = await chrome.tabs.create({ url: indexUrl });
  return { success: true, mode: "tab_created", tabId: tab?.id };
}

async function captureActiveTab() {
  const extensionOrigin = chrome.runtime.getURL("");
  const pickBestTab = (tabs) => {
    if (!Array.isArray(tabs) || tabs.length === 0) return null;
    return tabs.find((t) => t && t.url && !t.url.startsWith(extensionOrigin)) || null;
  };

  let tab = null;
  try {
    const currentTabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = pickBestTab(currentTabs);

    if (!tab) {
      const focusedTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      tab = pickBestTab(focusedTabs);
    }

    if (!tab) {
      const allActiveTabs = await chrome.tabs.query({ active: true });
      tab = pickBestTab(allActiveTabs);
    }
  } catch (err) {
    return { success: false, error: `Could not read active tab: ${err.message || String(err)}` };
  }

  if (!tab) {
    return { success: false, error: "Switch to a webpage tab to capture it as a task." };
  }

  return {
    success: true,
    tab: {
      title: (tab.title || tab.url || "Untitled Page").trim(),
      url: tab.url || "",
      favIconUrl: tab.favIconUrl || ""
    }
  };
}

async function setupSidePanelBehavior() {
  try {
    if (chrome.sidePanel?.setPanelBehavior) {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    }
  } catch (err) {
    console.warn("Aurora Companion: Could not set side panel behavior:", err);
  }
}

async function registerContextMenu() {
  if (!chrome.contextMenus) return;
  try {
    await new Promise((resolve) => {
      chrome.contextMenus.removeAll(() => {
        void chrome.runtime.lastError;
        resolve();
      });
    });

    await new Promise((resolve) => {
      chrome.contextMenus.create(
        {
          id: CONTEXT_MENU_ID,
          title: "Add to Aurora Today",
          contexts: ["page", "selection", "link"]
        },
        () => {
          void chrome.runtime.lastError;
          resolve();
        }
      );
    });
  } catch (err) {
    console.warn("Aurora Companion: Context menu setup error:", err);
  }
}

async function restoreRuntimeState() {
  await setupSidePanelBehavior();
  const { state } = await getHydratedTimerState();
  if (state.isRunning) {
    await scheduleTimerAlarms(state);
  }
  await syncBadgeForTimer(state);
}

async function wipeExtensionState({ wipeCloud = false } = {}) {
  await stopOffscreenAlarm();
  if (chrome.offscreen?.closeDocument && await hasOffscreenDocument()) {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
  if (timerCompletionTimeoutId !== null) {
    clearTimeout(timerCompletionTimeoutId);
    timerCompletionTimeoutId = null;
  }
  if (badgeRestoreTimerId !== null) {
    clearTimeout(badgeRestoreTimerId);
    badgeRestoreTimerId = null;
  }

  if (typeof AuroraChromeTaskSync?.clearRuntimeState === "function") {
    AuroraChromeTaskSync.clearRuntimeState();
  }

  await chrome.alarms.clearAll().catch(() => {});
  if (chrome.action?.setBadgeText) {
    await chrome.action.setBadgeText({ text: "" }).catch(() => {});
  }

  await chrome.storage.local.remove([
    TIMER_STATE_KEY,
    TIMER_COMPLETIONS_KEY,
    PENDING_CAPTURES_KEY,
    TIMER_PREFS_KEY,
    NOTIFICATIONS_ENABLED_KEY,
    ALARM_SOUND_KEY,
    "aurora_custom_alarm_data",
    TASK_ALARM_META_KEY,
    PENDING_NAV_VIEW_KEY,
    "aurora_overdue_notified_date",
    "aurora_gemini_api_key",
    "aurora_gemini_models",
    "aurora_gemini_live_model",
    "aurora_chrome_task_sync_status",
    "aurora_sync_rate_state",
    "aurora_drive_auth",
    "aurora_drive_sync_meta",
    "aurora_drive_client_id"
  ]).catch(() => {});

  if (wipeCloud) {
    if (typeof AuroraChromeTaskSync?.wipeCloud === "function") {
      await AuroraChromeTaskSync.wipeCloud();
    } else if (chrome.storage?.sync) {
      const allSync = await chrome.storage.sync.get(null).catch(() => ({}));
      const keysToRemove = Object.keys(allSync || {}).filter(
        (k) => k.startsWith("au_") || k.startsWith("aurora_task_v1_")
      );
      if (keysToRemove.length > 0) {
        await chrome.storage.sync.remove(keysToRemove).catch(() => {});
      }
    }
    if (typeof AuroraDriveSync?.wipeCloud === "function") {
      await AuroraDriveSync.wipeCloud();
    }
  }

  return { success: true };
}

// ---------------------------------------------------------------------------
// Top-level MV3 Event Listeners (synchronous registration required)
// ---------------------------------------------------------------------------

void setupSidePanelBehavior();

if (chrome.action?.onClicked && !chrome.sidePanel?.setPanelBehavior) {
  chrome.action.onClicked.addListener(async (tab) => {
    try {
      if (chrome.sidePanel?.open && tab?.windowId) {
        await chrome.sidePanel.open({ windowId: tab.windowId });
      }
    } catch (error) {
      console.error("Aurora Companion: Error opening side panel on click:", error);
    }
  });
}

chrome.runtime.onInstalled.addListener((details) => {
  (async () => {
    await registerContextMenu();
    await restoreRuntimeState();
    if (details && details.reason === "install") {
      try {
        await chrome.tabs.create({ url: "welcome.html" });
      } catch (err) {
        console.warn("Aurora Companion: Failed to open welcome tab:", err);
      }
    }
  })();
});

chrome.runtime.onStartup.addListener(() => {
  (async () => {
    await registerContextMenu();
    await restoreRuntimeState();
  })();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  (async () => {
    try {
      if (alarm.name === ALARM_TIMER_COMPLETE) {
        await completeTimerInBackground();
      } else if (alarm.name === ALARM_TIMER_BADGE) {
        const result = await runTimerMutation(async () => {
          const current = await readTimerState();
          if (!current.isRunning) {
            await chrome.alarms.clear(ALARM_TIMER_BADGE);
            return { current, expired: false };
          }
          if (current.type !== "stopwatch" && current.targetEndTime && Date.now() >= current.targetEndTime) {
            await _finalizeExpiredTimer();
            return { current: null, expired: true };
          }
          return { current, expired: false };
        });
        if (!result.expired && result.current) {
          await syncBadgeForTimer(result.current);
        }
      } else if (alarm.name === ALARM_BADGE_RESTORE) {
        const current = await readTimerState();
        await syncBadgeForTimer(current);
      } else if (alarm.name.startsWith(TASK_DUE_ALARM_PREFIX)) {
        const taskId = alarm.name.slice(TASK_DUE_ALARM_PREFIX.length);
        const res = await chrome.storage.local.get(TASK_ALARM_META_KEY);
        const meta = res[TASK_ALARM_META_KEY] || {};
        const taskMeta = meta[taskId];
        await createChromeNotification(`${NOTIF_TASK_DUE_PREFIX}${taskId}_${Date.now()}`, {
          type: "basic",
          iconUrl: chrome.runtime.getURL("icons/icon-128.png"),
          title: "Task Due Now",
          message: taskMeta?.title || "You have a scheduled task due.",
          buttons: [{ title: "Start Focus" }, { title: "Snooze 15m" }],
          priority: 2
        });
      }
    } catch (err) {
      console.error("Aurora Companion: Alarm handler error:", err);
    }
  })();
});

chrome.contextMenus?.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID) return;

  (async () => {
    try {
      const selectedText = typeof info.selectionText === "string" ? info.selectionText.trim() : "";
      const targetUrl = info.linkUrl || info.pageUrl || tab?.url || "";
      const rawTitle = selectedText || tab?.title || targetUrl || "Captured Web Item";
      const title = rawTitle.length > 180 ? `${rawTitle.slice(0, 177)}...` : rawTitle;
      const description = selectedText && tab?.title ? `From: ${tab.title}` : "";

      const captureItem = {
        id: `ctx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        title,
        url: targetUrl,
        description,
        createdAt: new Date().toISOString(),
        source: "context_menu"
      };

      const queue = await readPendingCaptures();
      queue.push(captureItem);
      await writePendingCaptures(queue);

      if (chrome.action?.setBadgeText) {
        if (badgeRestoreTimerId !== null) {
          clearTimeout(badgeRestoreTimerId);
          badgeRestoreTimerId = null;
        }
        await chrome.action.setBadgeText({ text: "+1" });
        await chrome.action.setBadgeBackgroundColor({ color: "#6366f1" });
        badgeRestoreTimerId = setTimeout(() => {
          badgeRestoreTimerId = null;
          void readTimerState().then(syncBadgeForTimer).catch(() => {});
        }, 3000);
        await chrome.alarms.create(ALARM_BADGE_RESTORE, { when: Date.now() + 30000 });
      }

      await createChromeNotification(`${NOTIF_CAPTURE_PREFIX}${Date.now()}`, {
        type: "basic",
        iconUrl: chrome.runtime.getURL("icons/icon-128.png"),
        title: "Added to Aurora Today",
        message: title,
        priority: 1
      });

      await broadcastToPanels({
        type: "PENDING_CAPTURES_UPDATED",
        count: queue.length,
        latest: captureItem
      });
    } catch (err) {
      console.error("Aurora Companion: Context menu capture failed:", err);
    }
  })();
});

chrome.notifications?.onButtonClicked.addListener((notificationId, buttonIndex) => {
  (async () => {
    try {
      await new Promise((resolve) => {
        chrome.notifications.clear(notificationId, () => {
          void chrome.runtime.lastError;
          resolve();
        });
      });

      if (notificationId.startsWith(NOTIF_TIMER_PREFIX)) {
        if (buttonIndex === 0) {
          await runTimerMutation(async () => {
            const [current, prefs] = await Promise.all([readTimerState(), readTimerPrefs()]);
            const dur = current.duration || getDefaultDurationForMode(current.type, prefs);
            const taskId = current.type === "pomodoro"
              ? (current.savedFocusTaskId ?? current.activeTaskId ?? null)
              : null;
            const taskTitle = current.type === "pomodoro"
              ? (current.savedFocusTaskTitle || current.activeTaskTitle || "")
              : "";
            await _startTimerInBackground({
              mode: current.type,
              durationSec: dur,
              taskId,
              taskTitle
            });
          });
        } else {
          await snoozeAlarmInBackground(5);
        }
      } else if (notificationId.startsWith(NOTIF_TASK_DUE_PREFIX)) {
        const raw = notificationId.slice(NOTIF_TASK_DUE_PREFIX.length);
        const lastUnderscore = raw.lastIndexOf("_");
        const taskId = lastUnderscore > 0 ? raw.slice(0, lastUnderscore) : raw;
        const res = await chrome.storage.local.get(TASK_ALARM_META_KEY);
        const meta = res[TASK_ALARM_META_KEY] || {};
        const taskMeta = meta[taskId];

        if (buttonIndex === 0) {
          const prefs = await readTimerPrefs();
          await startTimerInBackground({
            mode: "pomodoro",
            durationSec: getDefaultDurationForMode("pomodoro", prefs),
            taskId: taskMeta?.taskId ?? taskId,
            taskTitle: taskMeta?.title || ""
          });
          await openOrFocusAuroraUI("focus");
        } else {
          const snoozeAt = Date.now() + 15 * 60 * 1000;
          if (taskMeta) {
            meta[taskId] = { ...taskMeta, triggerAt: snoozeAt };
            await chrome.storage.local.set({ [TASK_ALARM_META_KEY]: meta });
          }
          await chrome.alarms.create(`${TASK_DUE_ALARM_PREFIX}${taskId}`, { when: snoozeAt });
        }
      }
    } catch (err) {
      console.error("Aurora Companion: Notification action failed:", err);
    }
  })();
});

chrome.notifications?.onClicked.addListener((notificationId) => {
  (async () => {
    try {
      await new Promise((resolve) => {
        chrome.notifications.clear(notificationId, () => {
          void chrome.runtime.lastError;
          resolve();
        });
      });
      if (notificationId.startsWith(NOTIF_TIMER_PREFIX)) {
        await dismissAlarmInBackground();
        await openOrFocusAuroraUI("focus");
      } else {
        await openOrFocusAuroraUI("today");
      }
    } catch (err) {
      console.warn("Aurora Companion: Notification click error:", err);
    }
  })();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") {
    return false;
  }

  (async () => {
    try {
      switch (message.type) {
        case "CHROME_TASK_SYNC_STATUS":
        case "SYNC_GET_STATUS": {
          const mode = await AuroraStorage.getPreference(AuroraStorage.SYNC_MODE_PREF, "off");
          const status = mode === "google_drive"
            ? await AuroraDriveSync.getStatus()
            : await AuroraChromeTaskSync.getStatus();
          sendResponse({ success: true, ...status });
          break;
        }

        case "CHROME_TASK_SYNC_REQUEST": {
          const mode = await AuroraStorage.getPreference(AuroraStorage.SYNC_MODE_PREF, "off");
          const res = mode === "google_drive"
            ? await AuroraDriveSync.request(message.payload || {})
            : await AuroraChromeTaskSync.request(message.payload || {});
          sendResponse({ success: true, ...res });
          break;
        }

        case "SYNC_NOW": {
          const mode = await AuroraStorage.getPreference(AuroraStorage.SYNC_MODE_PREF, "off");
          const res = mode === "google_drive"
            ? await AuroraDriveSync.syncNow()
            : await AuroraChromeTaskSync.syncNow();
          sendResponse({ success: !res?.failed, ...res });
          break;
        }

        case "SYNC_SET_MODE": {
          const res = await AuroraChromeTaskSync.setMode(message.payload ?? message);
          sendResponse({ success: true, ...res });
          break;
        }

        case "DRIVE_SIGN_IN": {
          const res = await AuroraDriveSync.signIn(message.payload || {});
          sendResponse({ success: !res?.failed, ...res });
          break;
        }

        case "DRIVE_SIGN_OUT": {
          const res = await AuroraDriveSync.signOut();
          const status = await AuroraDriveSync.getStatus();
          sendResponse({ success: true, ...res, ...status });
          break;
        }

        case "DRIVE_SET_CLIENT_ID": {
          const res = await AuroraDriveSync.setCustomClientId(message.payload?.clientId);
          const status = await AuroraDriveSync.getStatus();
          sendResponse({ success: true, ...res, ...status });
          break;
        }

        case "SYNC_RESOLVE_MISMATCH": {
          const res = await AuroraChromeTaskSync.resolveAccountMismatch(message.payload?.resolution || "merge");
          sendResponse({ success: !res?.failed, ...res });
          break;
        }

        case "OPEN_FULL_TAB": {
          const fullTabUrl = chrome.runtime.getURL("index.html");
          const tab = await chrome.tabs.create({ url: fullTabUrl });
          sendResponse({ success: true, tabId: tab.id });
          break;
        }

        case "OPEN_SIDE_PANEL": {
          let windowId = sender?.tab?.windowId;
          if (windowId == null) {
            const win = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null)
              || await chrome.windows.getLastFocused().catch(() => null);
            windowId = win?.id;
          }
          if (chrome.sidePanel?.open && windowId != null) {
            await chrome.sidePanel.open({ windowId });
            sendResponse({ success: true, windowId });
          } else {
            sendResponse({ success: false, error: "Side panel API unavailable" });
          }
          break;
        }

        case "CAPTURE_ACTIVE_TAB": {
          const result = await captureActiveTab();
          sendResponse(result);
          break;
        }

        case "GET_PENDING_CAPTURES": {
          const captures = await readPendingCaptures();
          sendResponse({ success: true, captures });
          break;
        }

        case "CONSUME_PENDING_CAPTURES": {
          const ids = Array.isArray(message.payload?.ids) ? new Set(message.payload.ids) : null;
          const queue = await readPendingCaptures();
          const remaining = ids ? queue.filter((item) => !ids.has(item.id)) : [];
          await writePendingCaptures(remaining);
          sendResponse({ success: true, remaining: remaining.length });
          break;
        }

        case "TIMER_GET_STATE": {
          const { state, completions } = await getHydratedTimerState();
          sendResponse({ success: true, state, completions });
          break;
        }

        case "TIMER_START": {
          const state = await startTimerInBackground(message.payload || {});
          sendResponse({ success: true, state });
          break;
        }

        case "TIMER_PAUSE": {
          const state = await pauseTimerInBackground();
          sendResponse({ success: true, state });
          break;
        }

        case "TIMER_RESUME": {
          const state = await resumeTimerInBackground();
          sendResponse({ success: true, state });
          break;
        }

        case "TIMER_SET_DURATION": {
          const state = await setCustomDurationInBackground(message.payload || {});
          sendResponse({ success: true, state });
          break;
        }

        case "TIMER_RESET": {
          const { state, completedEvent } = await resetTimerInBackground(message.payload || {});
          sendResponse({ success: true, state, completedEvent });
          break;
        }

        case "TIMER_SKIP": {
          const state = await skipTimerInBackground(message.payload || {});
          sendResponse({ success: true, state });
          break;
        }

        case "TIMER_DISMISS_ALARM": {
          const state = await dismissAlarmInBackground();
          sendResponse({ success: true, state });
          break;
        }

        case "TIMER_SNOOZE": {
          const minutes = message.payload?.minutes ?? 5;
          const state = await snoozeAlarmInBackground(minutes);
          sendResponse({ success: true, state });
          break;
        }

        case "TIMER_UPDATE_PREFS": {
          const prefs = await updateTimerPrefsInBackground(message.payload || {});
          sendResponse({ success: true, prefs });
          break;
        }

        case "SYNC_RUNTIME_PREFS": {
          const payload = message.payload || {};
          const localUpdates = {};
          if (payload.notificationsEnabled !== undefined) {
            localUpdates[NOTIFICATIONS_ENABLED_KEY] = Boolean(payload.notificationsEnabled);
          }
          if (typeof payload.alarmSound === "string" && payload.alarmSound) {
            localUpdates[ALARM_SOUND_KEY] = payload.alarmSound;
          }
          if (Object.keys(localUpdates).length > 0) {
            await chrome.storage.local.set(localUpdates);
          }
          let prefs = null;
          if (payload.timerPrefs && typeof payload.timerPrefs === "object") {
            prefs = await updateTimerPrefsInBackground(payload.timerPrefs);
          }
          sendResponse({ success: true, prefs });
          break;
        }

        case "TIMER_ACK_COMPLETIONS": {
          const ackIds = Array.isArray(message.payload?.ids) ? new Set(message.payload.ids) : null;
          const existing = await readTimerCompletions();
          const remaining = ackIds ? existing.filter((item) => !ackIds.has(item.id)) : [];
          await writeTimerCompletions(remaining);
          sendResponse({ success: true, remaining: remaining.length });
          break;
        }

        case "SYNC_TASK_ALARMS": {
          const result = await syncTaskDueAlarms(message.payload?.tasks || []);
          sendResponse({ success: true, ...result });
          break;
        }

        case "SEND_CHROME_NOTIFICATION": {
          const title = typeof message.payload?.title === "string" ? message.payload.title : "Aurora Companion";
          const body = typeof message.payload?.message === "string" ? message.payload.message : "";
          const created = await createChromeNotification(`${NOTIF_GENERAL_PREFIX}${Date.now()}`, {
            type: "basic",
            iconUrl: chrome.runtime.getURL("icons/icon-128.png"),
            title,
            message: body,
            priority: 1
          });
          sendResponse({ success: created, disabled: !created });
          break;
        }

        case "OFFSCREEN_IDLE": {
          if (chrome.offscreen?.closeDocument) {
            await chrome.offscreen.closeDocument().catch(() => {});
          }
          await runTimerMutation(async () => {
            const current = await readTimerState();
            if (!current.alarmActive) return;
            const saved = await writeTimerState({ ...current, alarmActive: false });
            await syncBadgeForTimer(saved);
            await broadcastToPanels({ type: "TIMER_STATE_UPDATED", state: saved });
          });
          sendResponse({ success: true });
          break;
        }

        case "WIPE_LOCAL_EXTENSION_STATE": {
          const res = await wipeExtensionState(message.payload || {});
          sendResponse(res);
          break;
        }

        default: {
          sendResponse({ success: false, error: `Unknown message type: ${message.type}` });
          break;
        }
      }
    } catch (error) {
      console.error(`Aurora Companion: Failed handling ${message.type}:`, error);
      sendResponse({ success: false, error: error?.message || String(error) });
    }
  })();

  return true; // Keep message channel open for async response
});
