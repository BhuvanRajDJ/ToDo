(function () {
  "use strict";

  const ACCENT_NORMALIZE = {
    indigo: "aurora",
    emerald: "pine",
    rose: "terracotta",
    amber: "solar"
  };

  const LEGACY_ACCENT_CLASS = {
    aurora: "indigo",
    pine: "emerald",
    terracotta: "rose",
    solar: "amber"
  };

  const VALID_THEMES = new Set(["system", "light", "dark"]);
  const VALID_ACCENTS = new Set(["aurora", "pine", "terracotta", "solar"]);
  const VALID_STYLES = new Set(["atelier", "neo-brutalism"]);
  const VALID_SOUNDS = new Set(["default_beeps", "soft_chime"]);

  const state = {
    step: 1,
    theme: "dark",
    accent: "aurora",
    uiStyle: "atelier",
    wakeUpTime: "06:00",
    sleepTime: "23:00",
    notificationsEnabled: true,
    alarmSound: "default_beeps",
    syncMode: "off"
  };

  let previewAudio = null;
  let previewCtx = null;
  let previewTimeout = null;

  function normalizeAccent(raw) {
    const val = String(raw || "").trim().toLowerCase();
    const mapped = ACCENT_NORMALIZE[val] || val;
    return VALID_ACCENTS.has(mapped) ? mapped : "aurora";
  }

  function normalizeTheme(raw) {
    const val = String(raw || "").trim().toLowerCase();
    return VALID_THEMES.has(val) ? val : "dark";
  }

  function normalizeUiStyle(raw) {
    const val = String(raw || "").trim().toLowerCase();
    return VALID_STYLES.has(val) ? val : "atelier";
  }

  function normalizeAlarmSound(raw) {
    const val = String(raw || "").trim();
    return VALID_SOUNDS.has(val) ? val : "default_beeps";
  }

  function resolveTheme(theme) {
    if (theme === "system") {
      return window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark";
    }
    return theme === "light" ? "light" : "dark";
  }

  function applyThemePreferences() {
    const theme = normalizeTheme(state.theme);
    const accent = normalizeAccent(state.accent);
    const uiStyle = normalizeUiStyle(state.uiStyle);
    const resolvedTheme = resolveTheme(theme);
    const legacyAccent = LEGACY_ACCENT_CLASS[accent] || "indigo";

    const docEl = document.documentElement;
    if (docEl) {
      docEl.style.colorScheme = resolvedTheme;
      docEl.dataset.theme = theme;
      docEl.dataset.resolvedTheme = resolvedTheme;
      docEl.dataset.accent = accent;
      docEl.dataset.style = uiStyle;
      docEl.classList.remove("theme-dark", "theme-light");
      docEl.classList.add(`theme-${resolvedTheme}`);
    }

    if (document.body) {
      document.body.style.colorScheme = resolvedTheme;
      document.body.classList.remove(
        "theme-dark",
        "theme-light",
        "accent-indigo",
        "accent-emerald",
        "accent-rose",
        "accent-amber"
      );
      document.body.classList.add(`theme-${resolvedTheme}`, `accent-${legacyAccent}`);
      document.body.dataset.theme = theme;
      document.body.dataset.resolvedTheme = resolvedTheme;
      document.body.dataset.accent = accent;
      document.body.dataset.style = uiStyle;
    }

    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.setAttribute("content", theme === "system" ? "light dark" : theme);
    }
  }

  function sendRuntimeMessage(message) {
    return new Promise((resolve) => {
      try {
        if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
          chrome.runtime.sendMessage(message, (res) => {
            if (chrome.runtime.lastError) {
              resolve({ success: false, error: chrome.runtime.lastError.message });
              return;
            }
            resolve(res || { success: false });
          });
          return;
        }
      } catch (err) {
        resolve({ success: false, error: err && err.message ? err.message : "Messaging unavailable" });
        return;
      }
      resolve({ success: false, error: "Extension runtime unavailable" });
    });
  }

  async function savePref(key, value) {
    const Storage = window.AuroraStorage;
    if (!Storage) return;
    try {
      await Storage.savePreference(key, value);
      Storage.broadcastDataChanged("preferences");
    } catch (err) {
      console.warn("Aurora Welcome: Failed to save preference:", key, err);
    }
  }

  async function savePrefBatch(entries) {
    const Storage = window.AuroraStorage;
    if (!Storage || !Array.isArray(entries) || entries.length === 0) return;
    try {
      if (typeof Storage.putBatch === "function") {
        await Storage.putBatch("preferences", entries);
      } else {
        for (const item of entries) {
          await Storage.savePreference(item.key, item.value);
        }
      }
      Storage.broadcastDataChanged("preferences");
    } catch (err) {
      console.warn("Aurora Welcome: Failed to save preference batch:", err);
    }
  }

  async function mirrorLocalSetting(key, value) {
    const Storage = window.AuroraStorage;
    if (Storage && typeof Storage.setExtensionLocal === "function") {
      await Storage.setExtensionLocal(key, value);
      return;
    }
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      try {
        await chrome.storage.local.set({ [key]: value });
      } catch (_) {}
    }
  }

  async function checkNotificationPermission() {
    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id && chrome.notifications) {
      if (typeof chrome.notifications.getPermissionLevel === "function") {
        return new Promise((resolve) => {
          try {
            chrome.notifications.getPermissionLevel((level) => {
              resolve(level === "granted");
            });
          } catch (_) {
            resolve(true);
          }
        });
      }
      return true;
    }
    if (typeof Notification !== "undefined") {
      if (Notification.permission === "granted") return true;
      if (Notification.permission === "denied") return false;
      try {
        const result = await Notification.requestPermission();
        return result === "granted";
      } catch (_) {
        return false;
      }
    }
    return false;
  }

  function stopPreviewAudio() {
    if (previewAudio) {
      try {
        previewAudio.pause();
      } catch (_) {}
      previewAudio = null;
    }
    if (previewCtx) {
      try {
        void previewCtx.close();
      } catch (_) {}
      previewCtx = null;
    }
    if (previewTimeout) {
      clearTimeout(previewTimeout);
      previewTimeout = null;
    }
  }

  async function previewAlarmSound(sound) {
    stopPreviewAudio();
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      previewCtx = ctx;
      if (ctx.state === "suspended") {
        await ctx.resume().catch(() => {});
      }

      const t0 = ctx.currentTime;
      if (sound === "soft_chime") {
        [523.25, 659.25, 783.99].forEach((freq, idx) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          const start = t0 + idx * 0.16;
          osc.type = "sine";
          osc.frequency.setValueAtTime(freq, start);
          gain.gain.setValueAtTime(0.001, start);
          gain.gain.exponentialRampToValueAtTime(0.18, start + 0.03);
          gain.gain.exponentialRampToValueAtTime(0.001, start + 0.45);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(start);
          osc.stop(start + 0.47);
        });
        previewTimeout = setTimeout(() => {
          if (previewCtx === ctx) {
            try { ctx.close(); } catch (_) {}
            previewCtx = null;
          }
        }, 1200);
        return;
      }

      const playBeep = (offsetSec) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(880, ctx.currentTime + offsetSec);
        gain.gain.setValueAtTime(0.001, ctx.currentTime + offsetSec);
        gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + offsetSec + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + offsetSec + 0.18);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + offsetSec);
        osc.stop(ctx.currentTime + offsetSec + 0.19);
      };

      playBeep(0);
      playBeep(0.24);

      previewTimeout = setTimeout(() => {
        if (previewCtx === ctx) {
          try {
            void ctx.close();
          } catch (_) {}
          previewCtx = null;
        }
      }, 1000);
    } catch (_) {}
  }

  function renderControls() {
    document.querySelectorAll("#welcome_theme_toggle button[data-theme]").forEach((btn) => {
      const active = btn.getAttribute("data-theme") === state.theme;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });

    document.querySelectorAll("#welcome_accent_toggle button[data-accent]").forEach((btn) => {
      const active = btn.getAttribute("data-accent") === state.accent;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });

    const wakeInput = document.getElementById("welcome_wake_time");
    const sleepInput = document.getElementById("welcome_sleep_time");
    if (wakeInput && wakeInput.value !== state.wakeUpTime) wakeInput.value = state.wakeUpTime;
    if (sleepInput && sleepInput.value !== state.sleepTime) sleepInput.value = state.sleepTime;

    document.querySelectorAll("#welcome_notif_toggle button[data-notif]").forEach((btn) => {
      const val = btn.getAttribute("data-notif") === "true";
      const active = val === state.notificationsEnabled;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });

    document.querySelectorAll("#welcome_alarm_sound_toggle button[data-sound]").forEach((btn) => {
      const active = btn.getAttribute("data-sound") === state.alarmSound;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });

    document.querySelectorAll("#welcome_sync_toggle button[data-sync-mode]").forEach((btn) => {
      const active = btn.getAttribute("data-sync-mode") === state.syncMode;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });

    const syncStatus = document.getElementById("welcome_sync_status");
    if (syncStatus) {
      syncStatus.textContent =
        state.syncMode === "chrome_sync"
          ? "Chrome Profile Sync enabled. Tasks, goals, habits, routines, and preferences will sync with your Google profile."
          : "Local-only mode active. You can enable Chrome Sync anytime in Settings.";
    }

    const summaryAppearance = document.getElementById("welcome_summary_appearance");
    if (summaryAppearance) {
      const themeLabel = state.theme.charAt(0).toUpperCase() + state.theme.slice(1);
      const accentLabel = state.accent.charAt(0).toUpperCase() + state.accent.slice(1);
      summaryAppearance.textContent = `${themeLabel} theme · ${accentLabel} accent · ${state.wakeUpTime} – ${state.sleepTime}`;
    }

    const summaryAlerts = document.getElementById("welcome_summary_alerts");
    if (summaryAlerts) {
      const notifLabel = state.notificationsEnabled ? "Notifications on" : "Notifications off";
      const soundLabel = state.alarmSound === "soft_chime" ? "Soft Chime alarm" : "Beeps alarm";
      summaryAlerts.textContent = `${notifLabel} · ${soundLabel}`;
    }

    const summarySync = document.getElementById("welcome_summary_sync");
    if (summarySync) {
      summarySync.textContent =
        state.syncMode === "chrome_sync"
          ? "Chrome Profile Sync enabled (Tier 1)."
          : "Local-only storage (Chrome Sync off).";
    }
  }

  function setStep(nextStep) {
    const clamped = Math.max(1, Math.min(4, Number(nextStep) || 1));
    if (state.step === 2 && clamped !== 2) {
      stopPreviewAudio();
    }
    state.step = clamped;

    document.querySelectorAll("section[data-step]").forEach((sec) => {
      const s = Number(sec.getAttribute("data-step"));
      sec.hidden = s !== state.step;
    });

    document.querySelectorAll("#welcome_stepper button[data-step-target]").forEach((btn) => {
      const target = Number(btn.getAttribute("data-step-target"));
      const isCurrent = target === state.step;
      btn.classList.toggle("active", isCurrent);
      if (isCurrent) btn.setAttribute("aria-current", "step");
      else btn.removeAttribute("aria-current");
    });

    const prevBtn = document.getElementById("welcome_prev_btn");
    const nextBtn = document.getElementById("welcome_next_btn");
    const counter = document.getElementById("welcome_step_counter");
    if (prevBtn) prevBtn.hidden = state.step <= 1;
    if (nextBtn) nextBtn.hidden = state.step >= 4;
    if (counter) counter.textContent = `Step ${state.step} of 4`;

    renderControls();
  }

  async function markOnboardingComplete() {
    await savePrefBatch([
      { key: "welcome_dialog_shown", value: true },
      { key: "banner_dismissed", value: true }
    ]);
  }

  async function hydrateFromStorage() {
    const Storage = window.AuroraStorage;
    if (!Storage || typeof Storage.getAllPreferences !== "function") {
      applyThemePreferences();
      renderControls();
      return;
    }

    try {
      const prefsMap = await Storage.getAllPreferences();
      const prefs = typeof Storage.buildPreferencesObject === "function"
        ? Storage.buildPreferencesObject(prefsMap)
        : prefsMap;

      state.theme = normalizeTheme(prefs.theme);
      state.accent = normalizeAccent(prefs.accent);
      state.uiStyle = normalizeUiStyle(prefs.uiStyle || prefsMap.ui_style);
      state.wakeUpTime = prefs.routinePrefs?.wakeUpTime || prefsMap.routine_prefs?.wakeUpTime || "06:00";
      state.sleepTime = prefs.routinePrefs?.sleepTime || prefsMap.routine_prefs?.sleepTime || "23:00";
      state.notificationsEnabled = prefs.notificationsEnabled !== false;
      state.alarmSound = normalizeAlarmSound(prefs.alarmSound || prefsMap.alarm_sound);
      state.syncMode = prefs.syncMode === "chrome_sync" ? "chrome_sync" : "off";

      await Promise.all([
        mirrorLocalSetting("aurora_notifications_enabled", state.notificationsEnabled),
        mirrorLocalSetting("aurora_alarm_sound", state.alarmSound)
      ]);
    } catch (err) {
      console.warn("Aurora Welcome: Failed to load saved preferences:", err);
    }

    applyThemePreferences();
    renderControls();
  }

  function bindEvents() {
    document.getElementById("welcome_stepper")?.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-step-target]");
      if (!btn) return;
      setStep(Number(btn.getAttribute("data-step-target")));
    });

    document.getElementById("welcome_prev_btn")?.addEventListener("click", () => {
      setStep(state.step - 1);
    });

    document.getElementById("welcome_next_btn")?.addEventListener("click", () => {
      setStep(state.step + 1);
    });

    document.getElementById("welcome_theme_toggle")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-theme]");
      if (!btn) return;
      state.theme = normalizeTheme(btn.getAttribute("data-theme"));
      applyThemePreferences();
      renderControls();
      await savePref("theme", state.theme);
    });

    document.getElementById("welcome_accent_toggle")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-accent]");
      if (!btn) return;
      state.accent = normalizeAccent(btn.getAttribute("data-accent"));
      applyThemePreferences();
      renderControls();
      await savePref("accent", state.accent);
    });

    const wakeInput = document.getElementById("welcome_wake_time");
    const sleepInput = document.getElementById("welcome_sleep_time");
    const handleRoutineChange = async () => {
      state.wakeUpTime = wakeInput?.value || "06:00";
      state.sleepTime = sleepInput?.value || "23:00";
      renderControls();
      await savePref("routine_prefs", {
        wakeUpTime: state.wakeUpTime,
        sleepTime: state.sleepTime
      });
    };
    wakeInput?.addEventListener("change", () => { void handleRoutineChange(); });
    sleepInput?.addEventListener("change", () => { void handleRoutineChange(); });

    document.getElementById("welcome_notif_toggle")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-notif]");
      if (!btn) return;
      const requested = btn.getAttribute("data-notif") === "true";
      const statusEl = document.getElementById("welcome_notif_status");

      let finalEnabled = requested;
      if (requested) {
        const granted = await checkNotificationPermission();
        if (!granted) {
          finalEnabled = false;
          if (statusEl) {
            statusEl.textContent = "Browser notifications are blocked in browser settings. Staying off.";
          }
        } else if (statusEl) {
          statusEl.textContent = "Focus completion and due-time notifications enabled.";
        }
      } else if (statusEl) {
        statusEl.textContent = "Browser notifications disabled. Timer alarms will still appear inside Aurora.";
      }

      state.notificationsEnabled = finalEnabled;
      renderControls();
      await mirrorLocalSetting("aurora_notifications_enabled", finalEnabled);
      await savePrefBatch([
        { key: "notifications_enabled", value: finalEnabled },
        { key: "banner_dismissed", value: true }
      ]);
    });

    document.getElementById("welcome_alarm_sound_toggle")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-sound]");
      if (!btn) return;
      const sound = normalizeAlarmSound(btn.getAttribute("data-sound"));
      state.alarmSound = sound;
      renderControls();
      void previewAlarmSound(sound);
      await mirrorLocalSetting("aurora_alarm_sound", sound);
      await savePref("alarm_sound", sound);
    });

    document.getElementById("welcome_alarm_preview_btn")?.addEventListener("click", () => {
      void previewAlarmSound(state.alarmSound);
    });

    document.getElementById("welcome_sync_toggle")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-sync-mode]");
      if (!btn) return;
      const mode = btn.getAttribute("data-sync-mode") === "chrome_sync" ? "chrome_sync" : "off";
      state.syncMode = mode;
      renderControls();

      const Storage = window.AuroraStorage;
      const modeKey = Storage?.SYNC_MODE_PREF || "sync_mode";
      const legacyKey = Storage?.TASK_SYNC_PREF || "chrome_task_sync";
      await savePrefBatch([
        { key: modeKey, value: mode },
        { key: legacyKey, value: mode === "chrome_sync" }
      ]);

      await sendRuntimeMessage({ type: "SYNC_SET_MODE", mode, payload: { mode } });
    });

    const openSidePanelBtn = document.getElementById("open_side_panel_btn");
    openSidePanelBtn?.addEventListener("click", async () => {
      stopPreviewAudio();
      openSidePanelBtn.disabled = true;
      await markOnboardingComplete();
      const res = await sendRuntimeMessage({ type: "OPEN_SIDE_PANEL" });
      if (res && res.success) {
        const statusEl = document.getElementById("welcome_launch_status");
        if (statusEl) {
          statusEl.textContent = "Aurora Side Panel opened. You can close this tab or keep working.";
          statusEl.hidden = false;
        }
        openSidePanelBtn.textContent = "Side Panel Opened";
        openSidePanelBtn.disabled = false;
        return;
      }
      window.location.href = "index.html";
    });

    document.getElementById("open_full_tab_btn")?.addEventListener("click", async () => {
      stopPreviewAudio();
      await markOnboardingComplete();
      window.location.href = "index.html";
    });

    if (window.matchMedia) {
      window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
        if (state.theme === "system") {
          applyThemePreferences();
        }
      });
    }

    window.addEventListener("pagehide", stopPreviewAudio);
  }

  async function init() {
    applyThemePreferences();
    bindEvents();
    await hydrateFromStorage();
    setStep(1);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { void init(); });
  } else {
    void init();
  }
})();
