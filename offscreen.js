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

  async function playSoftChime(token) {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) return;

    if (audioCtx) {
      try { await audioCtx.close(); } catch (_) {}
      audioCtx = null;
    }

    const ctx = new AudioCtx();
    audioCtx = ctx;
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      await ctx.resume().catch(() => {});
    }

    const playChord = () => {
      if (token !== playbackToken || !audioCtx) return;
      const t0 = ctx.currentTime;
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
    };

    playChord();
    beepIntervalId = setInterval(() => {
      if (token !== playbackToken) return;
      playChord();
    }, 2400);
  }

  async function playAlarm(alarmSound) {
    stopAlarm({ notify: false });
    const token = playbackToken;
    scheduleSafetyAutoStop(token);

    if (alarmSound === "custom") {
      try {
        const res = await chrome.storage.local.get("aurora_custom_alarm_data");
        const customSrc = res?.aurora_custom_alarm_data?.src;
        if (typeof customSrc === "string" && customSrc) {
          alarmAudio = new Audio(customSrc);
          alarmAudio.loop = true;
          alarmAudio.currentTime = 0;
          await alarmAudio.play();
          if (token !== playbackToken) {
            alarmAudio.pause();
            alarmAudio.currentTime = 0;
          }
          return;
        }
      } catch (_) {
        if (token !== playbackToken) return;
      }
    }

    if (alarmSound === "soft_chime") {
      await playSoftChime(token);
      return;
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
