(() => {
  "use strict";

  const SAFETY_AUTO_STOP_MS = 2 * 60 * 1000;
  const BEEP_INTERVAL_MS = 1500;

  let alarmAudio = null;
  let audioCtx = null;
  let beepIntervalId = null;
  let safetyTimeoutId = null;
  let playbackToken = 0;

  function notifyIdle() {
    try {
      const maybePromise = chrome.runtime.sendMessage({ type: "OFFSCREEN_IDLE" });
      if (maybePromise && typeof maybePromise.catch === "function") {
        maybePromise.catch(() => {});
      }
    } catch (_) {}
  }

  function clearSafetyTimeout() {
    if (safetyTimeoutId !== null) {
      clearTimeout(safetyTimeoutId);
      safetyTimeoutId = null;
    }
  }

  function stopAlarm({ notify = false } = {}) {
    playbackToken += 1;
    clearSafetyTimeout();

    if (beepIntervalId !== null) {
      clearInterval(beepIntervalId);
      beepIntervalId = null;
    }

    if (audioCtx) {
      const ctx = audioCtx;
      audioCtx = null;
      try {
        ctx.close().catch(() => {});
      } catch (_) {}
    }

    if (alarmAudio) {
      try {
        alarmAudio.pause();
        alarmAudio.currentTime = 0;
      } catch (_) {}
    }

    if (notify) {
      notifyIdle();
    }
  }

  function scheduleSafetyAutoStop(token) {
    clearSafetyTimeout();
    safetyTimeoutId = setTimeout(() => {
      if (token !== playbackToken) return;
      stopAlarm({ notify: true });
    }, SAFETY_AUTO_STOP_MS);
  }

  function triggerDoubleBeep(ctx) {
    if (!ctx || ctx.state === "closed") return;
    try {
      const now = ctx.currentTime;
      [0, 0.24].forEach((offset) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(880, now + offset);
        gain.gain.setValueAtTime(0.0001, now + offset);
        gain.gain.linearRampToValueAtTime(0.14, now + offset + 0.04);
        gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.16);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + offset);
        osc.stop(now + offset + 0.17);
      });
    } catch (_) {}
  }

  async function playDefaultBeeps(token) {
    const AudioCtx = self.AudioContext || self.webkitAudioContext;
    if (!AudioCtx) {
      stopAlarm({ notify: true });
      return;
    }

    try {
      const ctx = new AudioCtx();
      audioCtx = ctx;

      if (ctx.state === "suspended") {
        await ctx.resume().catch(() => {});
      }

      if (token !== playbackToken || audioCtx !== ctx) {
        try {
          ctx.close().catch(() => {});
        } catch (_) {}
        return;
      }

      triggerDoubleBeep(ctx);
      beepIntervalId = setInterval(() => {
        if (token !== playbackToken || audioCtx !== ctx) return;
        triggerDoubleBeep(ctx);
      }, BEEP_INTERVAL_MS);
    } catch (_) {
      if (token === playbackToken) {
        stopAlarm({ notify: true });
      }
    }
  }

  async function playAlarm(alarmSound) {
    stopAlarm({ notify: false });
    const token = playbackToken;
    scheduleSafetyAutoStop(token);

    if (alarmSound === "steady_ascent") {
      try {
        if (!alarmAudio) {
          alarmAudio = new Audio("A_Steady_Ascent.mp3");
          alarmAudio.loop = true;
        }
        alarmAudio.currentTime = 0;
        await alarmAudio.play();
        if (token !== playbackToken) {
          alarmAudio.pause();
          alarmAudio.currentTime = 0;
        }
        return;
      } catch (_) {
        if (token !== playbackToken) return;
      }
    }

    await playDefaultBeeps(token);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") return false;

    if (message.type === "OFFSCREEN_PLAY_ALARM") {
      const alarmSound = message.alarmSound ?? message.payload?.alarmSound ?? "default_beeps";
      playAlarm(alarmSound)
        .then(() => sendResponse({ success: true }))
        .catch((err) => sendResponse({ success: false, error: err?.message || String(err) }));
      return true;
    }

    if (message.type === "OFFSCREEN_STOP_ALARM") {
      stopAlarm({ notify: true });
      sendResponse({ success: true });
      return false;
    }

    return false;
  });
})();
