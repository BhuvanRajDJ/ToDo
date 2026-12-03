/**
 * Aurora Companion - Gemini Live Voice Companion (MV3 Safe)
 * Real-time bidirectional voice coaching and hands-free task/habit/timer/journal control.
 *
 * Contract alignments (#13 & #14):
 * - Native <dialog id="gemini_live_dialog"> with clean teardown on close/Esc/backdrop dismiss
 * - Unified API key sync via window.AuroraStorage (chrome.storage.local + localStorage fallback)
 * - Dynamic bidiGenerateContent model discovery from Gemini v1beta/models
 * - Unified journal schema (eveningReflection + morningMood) matching Journal UI
 * - Zero duplicate window.indigoApp.render() calls (store events drive UI updates)
 * - Side Panel mic permission recovery CTA (#live_mic_permission_cta + #live_open_tab_for_mic_btn)
 */

(function () {
  "use strict";

  const STORAGE_KEY_API_KEY = "aurora_gemini_api_key";
  const STORAGE_KEY_LIVE_MODEL = "aurora_gemini_live_model";
  const WS_BASE_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
  const MODELS_API_URL = "https://generativelanguage.googleapis.com/v1beta/models";

  const DEFAULT_LIVE_MODEL = "models/gemini-3.8-live";
  const CANDIDATE_LIVE_MODELS = [
    "models/gemini-3.8-live",
    "models/gemini-3.1-flash-live-preview",
    "models/gemini-2.5-flash-native-audio-preview-12-2025"
  ];
  const RETIRED_LIVE_MODELS = [
    "models/gemini-2.0-flash-live-001",
    "models/gemini-live-2.5-flash-preview"
  ];
  const VALID_TASK_RECURRENCE = ["none", "daily", "weekdays", "weekly", "biweekly", "monthly", "yearly"];
  const VALID_GOAL_STATUSES = ["active", "completed", "archived"];
  const loadedWorkletContexts = new WeakSet();

  let socket = null;
  let setupTimeout = null;
  let sessionGeneration = 0;
  let audioContext = null;
  let mediaStream = null;
  let audioInputSource = null;
  let audioProcessorNode = null;
  let muteGainNode = null;
  let isSessionActive = false;
  let isConnecting = false;
  let nextPlayTime = 0;
  let activeAudioSources = [];
  let currentTranscriptSender = null;
  let currentTranscriptNode = null;
  let interimUserNode = null;

  // DOM Elements (bound in init)
  let liveDialog = null;
  let closeBtn = null;
  let headerLiveBtn = null;
  let toggleSessionBtn = null;
  let statusText = null;
  let statusLabel = null;
  let liveStage = null;
  let actionNotice = null;
  let actionLabel = null;
  let actionText = null;
  let transcriptBox = null;
  let micPermissionCta = null;
  let openTabForMicBtn = null;

  // -------------------------------------------------------------------------
  // Unified Storage Helpers (AuroraStorage -> managed -> local -> localStorage)
  // -------------------------------------------------------------------------
  async function loadApiKey() {
    let key = "";
    try {
      if (window.AuroraStorage?.getApiKey) {
        key = await window.AuroraStorage.getApiKey();
      } else {
        if (typeof chrome !== "undefined" && chrome.storage?.managed) {
          try {
            const policy = await chrome.storage.managed.get(STORAGE_KEY_API_KEY);
            const managedKey = policy?.[STORAGE_KEY_API_KEY];
            if (typeof managedKey === "string" && managedKey.trim()) {
              return managedKey.trim();
            }
          } catch (_) {}
        }
        if (typeof chrome !== "undefined" && chrome.storage?.local) {
          const res = await chrome.storage.local.get(STORAGE_KEY_API_KEY);
          key = res[STORAGE_KEY_API_KEY] || "";
        } else {
          key = localStorage.getItem(STORAGE_KEY_API_KEY) || "";
        }
      }
    } catch (err) {
      console.warn("Aurora Live: Failed to load API key:", err);
    }
    return typeof key === "string" ? key.trim() : "";
  }

  function normalizeModelResourceName(name) {
    const raw = String(name || "").trim();
    if (!raw) return "";
    return raw.startsWith("models/") ? raw : `models/${raw}`;
  }

  function isRetiredLiveModel(modelName) {
    const normalized = normalizeModelResourceName(modelName).toLowerCase();
    if (!normalized) return false;
    return RETIRED_LIVE_MODELS.some((retired) => normalized === retired.toLowerCase());
  }

  async function loadCachedLiveModel() {
    try {
      let cached = "";
      if (window.AuroraStorage?.getExtensionLocal) {
        cached = (await window.AuroraStorage.getExtensionLocal(STORAGE_KEY_LIVE_MODEL, "")) || "";
      } else if (typeof chrome !== "undefined" && chrome.storage?.local) {
        const res = await chrome.storage.local.get(STORAGE_KEY_LIVE_MODEL);
        cached = res[STORAGE_KEY_LIVE_MODEL] || "";
      } else {
        cached = localStorage.getItem(STORAGE_KEY_LIVE_MODEL) || "";
      }

      // Automatically invalidate deprecated or retired preview models
      if (cached && isRetiredLiveModel(cached)) {
        await saveCachedLiveModel("");
        return "";
      }
      return cached;
    } catch (_) {
      return "";
    }
  }

  async function saveCachedLiveModel(modelName) {
    try {
      if (window.AuroraStorage?.setExtensionLocal) {
        await window.AuroraStorage.setExtensionLocal(STORAGE_KEY_LIVE_MODEL, modelName);
        return;
      }
      if (typeof chrome !== "undefined" && chrome.storage?.local) {
        await chrome.storage.local.set({ [STORAGE_KEY_LIVE_MODEL]: modelName });
      }
      localStorage.setItem(STORAGE_KEY_LIVE_MODEL, modelName);
    } catch (_) {}
  }

  async function resolveLiveModel(apiKey, forceRefresh = false) {
    if (!forceRefresh) {
      const cached = await loadCachedLiveModel();
      if (cached && cached.startsWith("models/")) {
        return cached;
      }
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`${MODELS_API_URL}?key=${encodeURIComponent(apiKey)}`, {
        signal: controller.signal
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        const errMsg = errBody.error?.message || "";
        if (res.status === 400 || res.status === 403) {
          if (/API key not valid|API_KEY_INVALID/i.test(errMsg)) {
            throw new Error("Invalid Gemini API key.");
          }
        }
        console.warn(`Aurora Live: Models catalog request returned HTTP ${res.status}. Using default model.`);
        return DEFAULT_LIVE_MODEL;
      }
      const payload = await res.json();
      const models = Array.isArray(payload.models) ? payload.models : [];

      const rankModel = (name) => {
        const lower = String(name || "").toLowerCase();
        if (lower.includes("3.8-live-extended-thinking")) return 1;
        if (lower.includes("3.8-live")) return 0;
        if (lower.includes("native-audio") && lower.includes("2.5")) return 2;
        if (lower.includes("native-audio")) return 3;
        if (lower.includes("live") && lower.includes("2.5")) return 4;
        if (lower.includes("live") && lower.includes("2.0")) return 5;
        if (lower.includes("flash")) return 6;
        return 7;
      };

      // 1. Check for models explicitly advertising bidiGenerateContent in their methods
      const bidiModels = models.filter(
        (m) => Array.isArray(m.supportedGenerationMethods)
          && m.supportedGenerationMethods.includes("bidiGenerateContent")
          && !isRetiredLiveModel(m.name)
      );

      if (bidiModels.length > 0) {
        bidiModels.sort((a, b) => rankModel(a.name) - rankModel(b.name));
        const chosen = normalizeModelResourceName(bidiModels[0].name);
        await saveCachedLiveModel(chosen);
        return chosen;
      }

      // 2. Check for live/audio model identifiers present in the catalog
      const liveNamed = models.filter((m) => {
        const n = String(m.name || "").toLowerCase();
        return (n.includes("3.8-live") || n.includes("native-audio") || n.includes("live"))
          && !isRetiredLiveModel(m.name);
      });

      if (liveNamed.length > 0) {
        liveNamed.sort((a, b) => rankModel(a.name) - rankModel(b.name));
        const chosen = normalizeModelResourceName(liveNamed[0].name);
        await saveCachedLiveModel(chosen);
        return chosen;
      }

      // 3. Fallback: Google AI Studio models.list catalog does not enumerate WebSocket endpoints
      // for standard consumer/developer keys. Use production GA Gemini 3.8 Live directly.
      await saveCachedLiveModel(DEFAULT_LIVE_MODEL);
      return DEFAULT_LIVE_MODEL;
    } catch (err) {
      if (err.name === "AbortError") {
        console.warn("Aurora Live: Models discovery timed out. Using default live model.");
        return DEFAULT_LIVE_MODEL;
      }
      if (err.message && err.message.includes("Invalid Gemini API key")) {
        throw err;
      }
      console.warn("Aurora Live: Error querying models catalog. Using default live model:", err);
      return DEFAULT_LIVE_MODEL;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // -------------------------------------------------------------------------
  // Dialog & Status Helpers
  // -------------------------------------------------------------------------
  function hideMicPermissionCta() {
    if (micPermissionCta) {
      micPermissionCta.hidden = true;
    }
  }

  function showMicPermissionCta() {
    if (micPermissionCta) {
      micPermissionCta.hidden = false;
    }
  }

  async function openFullTabForMic() {
    try {
      if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
        const response = await chrome.runtime.sendMessage({ type: "OPEN_FULL_TAB" });
        if (response?.success) return;
      }
    } catch (_) {}
    window.open("index.html", "_blank", "noopener");
  }

  function openLiveDialog() {
    if (!liveDialog) return;
    hideMicPermissionCta();

    if (typeof liveDialog.showModal === "function") {
      if (!liveDialog.open) {
        liveDialog.showModal();
      }
    } else {
      liveDialog.style.display = "flex";
    }
  }

  function closeLiveDialog() {
    if (isSessionActive || isConnecting) {
      stopLiveSession();
    }
    if (!liveDialog) return;

    if (typeof liveDialog.close === "function") {
      if (liveDialog.open) {
        liveDialog.close();
      }
    } else {
      liveDialog.style.display = "none";
    }
  }

  const statusLabels = {
    idle: "Ready", connecting: "Connecting", listening: "Listening",
    thinking: "Thinking", searching: "Searching", focusing: "Focusing",
    acting: "Working", speaking: "Speaking", error: "Needs attention"
  };

  function setStatus(state, message) {
    if (liveStage) liveStage.dataset.state = state;
    const label = statusLabels[state];
    if (statusLabel && statusLabel.textContent !== label) statusLabel.textContent = label;
    if (statusText && statusText.textContent !== message) statusText.textContent = message;
  }

  function announceAction(tone, label, message) {
    if (!actionNotice || !liveDialog?.open) return;
    actionNotice.dataset.tone = tone;
    actionLabel.textContent = label;
    actionText.textContent = message;
    actionNotice.hidden = false;
  }

  // -------------------------------------------------------------------------
  // Safe Transcript Rendering (zero unescaped innerHTML)
  // -------------------------------------------------------------------------
  function createTranscriptParagraph(sender, text, extraClass = "") {
    const p = document.createElement("p");
    p.className = `transcript_entry ${sender}${extraClass ? ` ${extraClass}` : ""}`;

    const strong = document.createElement("strong");
    const speaker = sender === "user" ? "You" : (sender === "system" ? "System" : "Aurora");
    strong.textContent = `${speaker}: `;

    const span = document.createElement("span");
    span.className = "transcript_text";
    span.textContent = text;

    p.appendChild(strong);
    p.appendChild(span);
    return p;
  }

  function appendTranscript(sender, text, isChunk = false) {
    if (!transcriptBox || !text) return;
    const placeholder = transcriptBox.querySelector(".transcript_placeholder");
    if (placeholder) placeholder.remove();

    if (isChunk && currentTranscriptSender === sender && currentTranscriptNode) {
      const textSpan = currentTranscriptNode.querySelector(".transcript_text");
      if (textSpan) {
        textSpan.textContent += text;
      }
    } else {
      const p = createTranscriptParagraph(sender, text);
      transcriptBox.appendChild(p);
      currentTranscriptSender = sender;
      currentTranscriptNode = p;
    }
    transcriptBox.scrollTop = transcriptBox.scrollHeight;
  }

  function updateInterimUserTranscript(text) {
    if (!transcriptBox || !text) return;
    const placeholder = transcriptBox.querySelector(".transcript_placeholder");
    if (placeholder) placeholder.remove();

    if (!interimUserNode) {
      interimUserNode = createTranscriptParagraph("user", text, "interim");
      interimUserNode.style.opacity = "0.7";
      transcriptBox.appendChild(interimUserNode);
    } else {
      const span = interimUserNode.querySelector(".transcript_text");
      if (span) span.textContent = text;
    }
    transcriptBox.scrollTop = transcriptBox.scrollHeight;
  }

  function clearInterimUserTranscript() {
    if (interimUserNode) {
      interimUserNode.remove();
      interimUserNode = null;
    }
  }

  function finalizeTranscriptTurn() {
    currentTranscriptSender = null;
    currentTranscriptNode = null;
  }

  // -------------------------------------------------------------------------
  // Start & Run Gemini Live Session
  // -------------------------------------------------------------------------
  async function startLiveSession() {
    if (isSessionActive || isConnecting) return;

    if (!navigator.onLine) {
      setStatus("error", "You appear to be offline. Connect to the internet for Voice Companion.");
      return;
    }

    isConnecting = true;
    const generation = ++sessionGeneration;
    hideMicPermissionCta();
    if (actionNotice) actionNotice.hidden = true;
    setStatus("connecting", "Opening your voice session.");
    if (toggleSessionBtn) toggleSessionBtn.textContent = "Cancel connection";

    // Initialize AudioContext inside user activation gesture
    try {
      if (!audioContext || audioContext.state === "closed") {
        audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
      }
      if (audioContext.state === "suspended") {
        await audioContext.resume();
      }
      nextPlayTime = audioContext.currentTime;
    } catch (audioErr) {
      console.warn("Aurora Live: AudioContext init warning:", audioErr);
    }

    if (generation !== sessionGeneration) return;
    const apiKey = await loadApiKey();
    if (generation !== sessionGeneration) return;
    if (!apiKey) {
      setStatus("error", "Add a Gemini API key in AI settings to start a conversation.");
      stopLiveSession(true);
      return;
    }
    if (window.indigoApp) window.indigoApp.geminiApiKey = apiKey;

    let liveModel;
    try {
      setStatus("connecting", "Checking voice availability.");
      liveModel = await resolveLiveModel(apiKey, false);
    } catch (_) {
      if (generation !== sessionGeneration) return;
      setStatus("error", "Could not connect to the voice service. Try again or contact your administrator.");
      stopLiveSession(true);
      return;
    }

    const candidateModels = [
      liveModel,
      ...CANDIDATE_LIVE_MODELS.filter((m) => m !== liveModel)
    ];

    const attemptConnect = async (index) => {
      if (generation !== sessionGeneration || (!isConnecting && !isSessionActive)) {
        return;
      }

      clearTimeout(setupTimeout);
      if (index >= candidateModels.length) {
        isConnecting = false;
        setStatus(
          "error",
          "Could not start a voice session. Try again shortly or contact your administrator."
        );
        stopLiveSession(true);
        return;
      }

      const activeModel = candidateModels[index];
      setStatus(
        "connecting",
        index === 0 ? "Opening the voice connection." : "Trying another voice connection."
      );

      // Cleanly teardown any prior socket attempt
      if (socket) {
        try {
          socket.onopen = null;
          socket.onmessage = null;
          socket.onerror = null;
          socket.onclose = null;
          socket.close();
        } catch (_) {}
        socket = null;
      }

      try {
        const wsUrl = `${WS_BASE_URL}?key=${encodeURIComponent(apiKey)}`;
        const ws = new WebSocket(wsUrl);
        socket = ws;
        setupTimeout = setTimeout(() => {
          if (socket !== ws) return;
          console.warn(`Aurora Live: Setup timed out for ${activeModel}`);
          void attemptConnect(index + 1);
        }, 10000);

        let setupHandshakeDone = false;

        ws.onopen = () => {
          if (socket !== ws) return;
          setStatus("connecting", "Preparing your voice session.");
          const setupMessage = buildSetupMessage(activeModel);
          ws.send(JSON.stringify(setupMessage));
        };

        ws.onmessage = async (event) => {
          if (socket !== ws) return;
          try {
            let data;
            if (event.data instanceof Blob) {
              const text = await event.data.text();
              data = JSON.parse(text);
            } else {
              data = JSON.parse(event.data);
            }

            if (data.error) {
              console.warn(`Aurora Live: Server error on model ${activeModel}:`, data.error);
              if (!setupHandshakeDone) {
                void attemptConnect(index + 1);
                return;
              }
            }

            if (data.setupComplete) {
              clearTimeout(setupTimeout);
              setupHandshakeDone = true;
              await saveCachedLiveModel(activeModel);
              try {
                if (socket !== ws) return;
                setStatus("connecting", "Waiting for microphone permission.");
                await startAudioRecording(ws);
                if (socket !== ws) return;
              } catch (micErr) {
                if (socket !== ws) return;
                handleMicrophoneError(micErr);
                stopLiveSession(true);
                return;
              }
              isConnecting = false;
              isSessionActive = true;
              hideMicPermissionCta();
              setStatus("listening", "Speak whenever you’re ready.");
              if (toggleSessionBtn) {
                toggleSessionBtn.disabled = false;
                toggleSessionBtn.textContent = "End conversation";
                toggleSessionBtn.classList.add("danger");
              }
              return;
            }

            if (socket === ws) await handleServerMessage(data, ws);
          } catch (err) {
            console.error("Aurora Live: Error parsing server message:", err);
          }
        };

        ws.onerror = () => {
          if (socket !== ws) return;
          if (!setupHandshakeDone && isConnecting) {
            console.warn(`Aurora Live: WebSocket error on ${activeModel}. Trying next candidate.`);
            void attemptConnect(index + 1);
            return;
          }
          if (isSessionActive) {
            setStatus("error", "Connection error. Check your connection and try again.");
            stopLiveSession(true);
          }
        };

        ws.onclose = async (event) => {
          if (socket !== ws) return;
          if (!setupHandshakeDone && isConnecting) {
            console.warn(
              `Aurora Live: WebSocket closed before setup for ${activeModel} (code ${event.code}). Trying fallback...`
            );
            void attemptConnect(index + 1);
            return;
          }

          const abnormal = event.code !== 1000 && event.code !== 1005;
          if (abnormal) {
            if (event.code === 1008 || /not found|unsupported|invalid/i.test(event.reason || "")) {
              await saveCachedLiveModel("");
            }
            setStatus("error", "The voice connection ended. Start a new conversation to reconnect.");
            stopLiveSession(true);
          } else if (isSessionActive || isConnecting) {
            stopLiveSession(false);
          }
        };
      } catch (err) {
        if (!setupHandshakeDone && index + 1 < candidateModels.length) {
          void attemptConnect(index + 1);
        } else {
          setStatus("error", "Could not open the voice connection. Try again.");
          stopLiveSession(true);
        }
      }
    };

    void attemptConnect(0);
  }

  function handleMicrophoneError(err) {
    const errName = err?.name || "";
    const isPermissionIssue =
      errName === "NotAllowedError" ||
      errName === "PermissionDeniedError" ||
      errName === "SecurityError";

    if (isPermissionIssue) {
      setStatus(
        "error",
        "Microphone access is blocked in the Side Panel. Open Aurora in a full tab once to grant microphone permission."
      );
      showMicPermissionCta();
    } else if (errName === "NotFoundError") {
      setStatus("error", "No microphone detected. Connect a microphone and try again.");
    } else {
      setStatus("error", `Microphone error: ${err?.message || "Unable to access microphone."}`);
    }
  }

  function buildSetupMessage(liveModel) {
    const store = window.indigoApp?.store;
    const profile = store?.personalityProfile;
    let systemPromptText =
      "You are Aurora, an executive and mindful productivity companion. You provide full hands-free operational control of the user's tasks, goals, atomic habits, daily routines, focus timer, and journal reflections. Speak concisely, supportively, and directly.";

    if (profile && profile.archetype) {
      systemPromptText += ` The user's archetype is '${profile.archetype}'. Peak clarity window: '${profile.chronotypeLabel || profile.chronotype || "Morning"}'. Pacing: '${profile.pacingLabel || profile.pacing || "Sprints"}'. Coaching voice: '${profile.coachVoiceLabel || profile.coachVoice || "Stoic"}'. Match this coaching tone consistently.`;
    }

    systemPromptText +=
      " Execute the tools immediately when asked to create, complete, update, or delete tasks, manage goals and milestones, log habits, start or pause the focus timer, or log reflections. For task creation, confirm only after saving and share the first step and suggested subtasks returned by the tool. If analysis failed after saving, say it failed and that the user can ask to retry on the existing task. Never promise to finish it later. For other actions, briefly report the result.";

    return {
      setup: {
        model: liveModel,
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: "Aoede"
              }
            }
          }
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction: {
          parts: [{ text: systemPromptText }]
        },
        tools: [
          {
            functionDeclarations: [
              {
                name: "manage_task",
                description: "Manage tasks in the focus pipeline: create and analyze, analyze an existing task, complete, update, delete, list, or add subtasks.",
                parameters: {
                  type: "OBJECT",
                  properties: {
                    action: {
                      type: "STRING",
                      enum: ["create", "analyze", "complete", "delete", "update", "add_subtask", "list"],
                      description: "Action to execute"
                    },
                    title: { type: "STRING", description: "Title of the task or search query" },
                    taskId: { type: "STRING", description: "Optional task ID (numeric or synced string ID)" },
                    priority: { type: "STRING", enum: ["Low", "Medium", "High"], description: "Priority level" },
                    category: { type: "STRING", description: "Optional user tag" },
                    dueDate: { type: "STRING", description: "Optional due date in YYYY-MM-DD format" },
                    isLater: { type: "BOOLEAN", description: "True to move task to Later backlog" },
                    recurring: {
                      type: "STRING",
                      enum: ["none", "daily", "weekdays", "weekly", "biweekly", "monthly", "yearly"],
                      description: "Recurrence cadence"
                    },
                    goalId: { type: "STRING", description: "Optional goal ID to link this task to" },
                    goalTitle: { type: "STRING", description: "Optional goal title to link this task to" },
                    subtaskTitle: { type: "STRING", description: "Title of subtask to add" },
                    estimatedDuration: { type: "INTEGER", description: "Estimated duration in minutes" }
                  },
                  required: ["action"]
                }
              },
              {
                name: "manage_goal",
                description: "Manage goals, milestones, and linked tasks: create, update, complete, delete, list, add_milestone, toggle_milestone, or link_task.",
                parameters: {
                  type: "OBJECT",
                  properties: {
                    action: {
                      type: "STRING",
                      enum: ["create", "update", "complete", "delete", "list", "add_milestone", "toggle_milestone", "link_task"],
                      description: "Action to execute"
                    },
                    goalId: { type: "STRING", description: "Optional goal ID" },
                    title: { type: "STRING", description: "Goal title or search query" },
                    description: { type: "STRING", description: "Optional goal notes or why" },
                    targetDate: { type: "STRING", description: "Optional target date in YYYY-MM-DD format" },
                    category: { type: "STRING", description: "Optional goal category" },
                    milestoneTitle: { type: "STRING", description: "Milestone title for add_milestone or toggle_milestone" },
                    milestoneId: { type: "STRING", description: "Milestone ID for toggle_milestone" },
                    taskId: { type: "STRING", description: "Task ID for link_task" },
                    taskTitle: { type: "STRING", description: "Task title for link_task" },
                    status: {
                      type: "STRING",
                      enum: ["active", "completed", "archived"],
                      description: "Goal status"
                    }
                  },
                  required: ["action"]
                }
              },
              {
                name: "manage_habit",
                description: "Manage atomic habits and streak tracking: create, log completion, delete, or list.",
                parameters: {
                  type: "OBJECT",
                  properties: {
                    action: {
                      type: "STRING",
                      enum: ["create", "complete", "delete", "list", "get_streaks"],
                      description: "Action to execute"
                    },
                    title: { type: "STRING", description: "Habit title or name to find" },
                    habitId: { type: "STRING", description: "Optional habit ID" },
                    category: { type: "STRING", description: "Optional user tag" },
                    goalId: { type: "STRING", description: "Optional goal ID to link this habit to" },
                    goalTitle: { type: "STRING", description: "Optional goal title to link this habit to" }
                  },
                  required: ["action"]
                }
              },
              {
                name: "control_focus_timer",
                description: "Control the Pomodoro focus timer: start, pause, reset, or switch modes.",
                parameters: {
                  type: "OBJECT",
                  properties: {
                    action: {
                      type: "STRING",
                      enum: ["start", "pause", "reset", "switch_mode"],
                      description: "Timer action"
                    },
                    mode: {
                      type: "STRING",
                      enum: ["pomodoro", "shortBreak", "longBreak", "stopwatch"],
                      description: "Timer mode"
                    },
                    durationMinutes: { type: "INTEGER", description: "Optional duration in minutes" },
                    taskId: { type: "STRING", description: "Optional task ID (numeric or synced string ID) to link this focus session to" },
                    taskTitle: { type: "STRING", description: "Optional task title to link this focus session to" }
                  },
                  required: ["action"]
                }
              },
              {
                name: "get_behavioral_profile_and_insights",
                description: "Retrieve user's behavioral personality profile and consistency metrics."
              },
              {
                name: "log_reflection_journal",
                description: "Log mindful reflection, daily mood, energy level, or wins into today's journal.",
                parameters: {
                  type: "OBJECT",
                  properties: {
                    reflection: { type: "STRING", description: "Mindful reflection text" },
                    mood: {
                      type: "STRING",
                      enum: ["great", "good", "neutral", "drained", "stressed"],
                      description: "Current emotional valence"
                    },
                    energy: { type: "INTEGER", description: "Energy rating from 1 to 5" },
                    wins: { type: "STRING", description: "Daily win or achievement" }
                  },
                  required: ["reflection"]
                }
              },
              {
                name: "create_task",
                description: "Create a new focus task in the user's pipeline.",
                parameters: {
                  type: "OBJECT",
                  properties: {
                    title: { type: "STRING", description: "Title of the task" },
                    priority: { type: "STRING", enum: ["Low", "Medium", "High"], description: "Task priority" },
                    category: { type: "STRING", description: "Optional user tag" }
                  },
                  required: ["title"]
                }
              },
              {
                name: "get_todays_focus",
                description: "Retrieve summary of user's active tasks and completion streak."
              }
            ]
          }
        ]
      }
    };
  }

  // -------------------------------------------------------------------------
  // Server Content & Tool Execution (zero duplicate render() calls)
  // -------------------------------------------------------------------------
  async function handleServerMessage(data, ws) {
    if (data.serverContent) {
      if (data.serverContent.interimInputTranscription?.text) {
        updateInterimUserTranscript(data.serverContent.interimInputTranscription.text);
      }
      if (data.serverContent.inputTranscription?.text) {
        clearInterimUserTranscript();
        finalizeTranscriptTurn();
        appendTranscript("user", data.serverContent.inputTranscription.text, false);
        finalizeTranscriptTurn();
        if (!ws.pendingToolCalls && !activeAudioSources.length) setStatus("thinking", "Preparing a response.");
      }
      if (data.serverContent.outputTranscription?.text) {
        appendTranscript("model", data.serverContent.outputTranscription.text, true);
      }

      const parts = data.serverContent.modelTurn?.parts || [];
      for (const part of parts) {
        if (part.text) {
          appendTranscript("model", part.text, true);
        }
        if (part.inlineData && part.inlineData.mimeType?.startsWith("audio/")) {
          ws.turnComplete = false;
          playAudioChunk(part.inlineData.data);
        }
      }

      if (data.serverContent.interrupted) {
        clearInterimUserTranscript();
        finalizeTranscriptTurn();
        stopAudioPlayback();
        setStatus("listening", "Speak whenever you’re ready.");
      }

      if (data.serverContent.turnComplete) {
        ws.turnComplete = true;
        clearInterimUserTranscript();
        finalizeTranscriptTurn();
        if (!activeAudioSources.length && !ws.pendingToolCalls) setStatus("listening", "Speak whenever you’re ready.");
      }
    }

    if (data.toolCall) {
      finalizeTranscriptTurn();
      ws.pendingToolCalls = (ws.pendingToolCalls || 0) + 1;
      try {
        await handleToolCalls(data.toolCall, ws);
      } finally {
        ws.pendingToolCalls -= 1;
      }
    }
  }

  function getTodayDateString() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function mapVoiceMoodToJournalMood(mood) {
    const map = {
      great: "energized",
      good: "calm",
      neutral: "peaceful",
      drained: "tired",
      stressed: "tired"
    };
    return map[mood] || "calm";
  }

  function findTaskByQuery(tasks, query, id) {
    if (id !== undefined && id !== null && id !== "") {
      const match = tasks.find((t) => String(t.id) === String(id));
      if (match) return match;
    }
    if (!query || typeof query !== "string") return null;
    const q = query.trim().toLowerCase();
    const exact = tasks.find((t) => (t.title || "").toLowerCase() === q);
    if (exact) return exact;
    const starts = tasks.find((t) => (t.title || "").toLowerCase().startsWith(q));
    if (starts) return starts;
    return tasks.find((t) => (t.title || "").toLowerCase().includes(q) || q.includes((t.title || "").toLowerCase())) || null;
  }

  function isValidIsoDate(str) {
    if (typeof str !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
    const [y, m, d] = str.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
  }

  function findGoalByQuery(goals, query, id) {
    if (!Array.isArray(goals)) return null;
    if (id !== undefined && id !== null && id !== "") {
      const idStr = String(id);
      const match = goals.find((g) => String(g.id) === idStr || (g.syncId && String(g.syncId) === idStr));
      if (match) return match;
    }
    if (!query || typeof query !== "string") return null;
    const q = query.trim().toLowerCase();
    if (!q) return null;
    const exact = goals.find((g) => (g.title || "").toLowerCase() === q);
    if (exact) return exact;
    const starts = goals.find((g) => (g.title || "").toLowerCase().startsWith(q));
    if (starts) return starts;
    return goals.find((g) => (g.title || "").toLowerCase().includes(q) || q.includes((g.title || "").toLowerCase())) || null;
  }

  function findMilestoneByQuery(milestones, title, id) {
    if (!Array.isArray(milestones)) return null;
    if (id !== undefined && id !== null && id !== "") {
      const match = milestones.find((m) => String(m.id) === String(id));
      if (match) return match;
    }
    if (!title || typeof title !== "string") return null;
    const q = title.trim().toLowerCase();
    if (!q) return null;
    const exact = milestones.find((m) => (m.title || "").toLowerCase() === q);
    if (exact) return exact;
    return milestones.find((m) => (m.title || "").toLowerCase().includes(q) || q.includes((m.title || "").toLowerCase())) || null;
  }

  function findHabitByQuery(habits, query, id) {
    if (id) {
      const match = habits.find((h) => h.id === id);
      if (match) return match;
    }
    if (!query || typeof query !== "string") return null;
    const q = query.trim().toLowerCase();
    const exact = habits.find((h) => (h.title || "").toLowerCase() === q);
    if (exact) return exact;
    return habits.find((h) => (h.title || "").toLowerCase().includes(q) || q.includes((h.title || "").toLowerCase())) || null;
  }

  async function handleToolCalls(toolCall, ws) {
    const calls = toolCall.functionCalls || [];
    const responses = [];
    const store = window.indigoApp?.store;
    async function analyzeVoiceTask(task) {
      if (socket === ws) setStatus("thinking", "Breaking down the task into next steps.");
      const analysis = await window.indigoApp.generateTaskBreakdown(task);
      if (socket === ws) appendTranscript("system", [analysis.firstMicroStep, ...analysis.subtasks].join("\n"));
      return analysis;
    }

    async function executeTool(call) {
      const action = call.args?.action;
      if (call.name === "control_focus_timer") setStatus("focusing", "Updating the focus timer.");
      else if (action === "list" || action === "get_streaks" || call.name.startsWith("get_")) {
        setStatus("searching", "Looking up your workspace information.");
      } else setStatus("acting", "Updating your workspace.");
      let result = { success: false, error: "Aurora could not perform that action." };

      if (!store) {
        result = { success: false, error: "TaskStore is not ready." };
      } else if (call.name === "manage_task" || call.name === "create_task") {
        const action = call.args?.action || (call.name === "create_task" ? "create" : "list");
        const tasks = (store.tasks || []).filter((t) => t.id !== "general_focus");

        if (action === "create") {
          const title = typeof call.args?.title === "string" ? call.args.title.trim() : "";
          if (!title) throw new Error("Enter a task title.");
          const priority = call.args?.priority || "Medium";
          const category = typeof call.args?.category === "string" ? call.args.category.trim() : "";
          const estimatedDuration = parseInt(call.args?.estimatedDuration, 10) || 25;
          const isLater = Boolean(call.args?.isLater);
          const rawDueDate = typeof call.args?.dueDate === "string" ? call.args.dueDate.trim() : "";
          if (rawDueDate && !isValidIsoDate(rawDueDate)) {
            throw new Error("Invalid dueDate format. Use YYYY-MM-DD.");
          }
          const dueDate = rawDueDate || (isLater ? "" : getTodayDateString());
          const recurringRaw = typeof call.args?.recurring === "string" ? call.args.recurring.trim() : "none";
          if (!VALID_TASK_RECURRENCE.includes(recurringRaw)) {
            throw new Error("Invalid recurring cadence.");
          }
          let goalId = "";
          if (call.args?.goalId || call.args?.goalTitle) {
            const matchedGoal = findGoalByQuery(store.goals || [], call.args?.goalTitle, call.args?.goalId);
            if (!matchedGoal) {
              throw new Error(`Goal matching "${call.args?.goalTitle || call.args?.goalId}" was not found.`);
            }
            goalId = matchedGoal.id;
          }

          const newTask = await store.addTask({
            title,
            priority,
            category,
            estimatedDuration,
            dueDate,
            isLater,
            recurring: recurringRaw,
            goalId,
            description: "Captured via Aurora Live Voice"
          });
          if (!newTask) throw new Error("Could not save the task.");
          const catSuffix = category ? ` in ${category}` : "";
          appendTranscript("system", `Created task: "${title}" (${priority}${catSuffix}).`);
          if (socket === ws) announceAction("success", "Task added", title);
          result = { success: true, taskId: newTask.id, message: `Created task "${title}".` };
          try {
            result.analysis = await analyzeVoiceTask(newTask);
          } catch (err) {
            result.analysisError = err.message;
            if (socket === ws) {
              announceAction("warning", "Task saved", "The breakdown failed. Ask Aurora to retry the breakdown.");
              appendTranscript("system", "Task saved. Ask Aurora to analyze it again to retry the breakdown.");
            }
          }
        } else if (action === "analyze") {
          const task = findTaskByQuery(tasks, call.args?.title, call.args?.taskId);
          if (!task) throw new Error("Task to analyze was not found.");
          result = { success: true, taskId: task.id, analysis: await analyzeVoiceTask(task), message: "Task breakdown ready." };
        } else if (action === "complete") {
          const task = findTaskByQuery(tasks, call.args?.title, call.args?.taskId);
          if (task) {
            const completed = task.completed ? task : await store.toggleTaskComplete(task.id);
            if (!completed) throw new Error("Could not complete the task.");
            const state = completed.completed ? "completed" : "active";
            appendTranscript("system", `Marked "${task.title}" as ${state}.`);
            result = { success: true, taskId: task.id, completed: completed.completed, message: `Task "${task.title}" is now ${state}.` };
          } else {
            result = { success: false, error: `Task matching "${call.args?.title || call.args?.taskId}" was not found.` };
          }
        } else if (action === "delete") {
          const task = findTaskByQuery(tasks, call.args?.title, call.args?.taskId);
          if (task) {
            const deletedTitle = task.title;
            const deleted = await store.deleteTask(task.id);
            if (!deleted) throw new Error("Could not delete the task.");
            appendTranscript("system", `Deleted task: "${deletedTitle}".`);
            result = { success: true, message: `Task "${deletedTitle}" deleted.` };
          } else {
            result = { success: false, error: `Task matching "${call.args?.title || call.args?.taskId}" was not found.` };
          }
        } else if (action === "update") {
          const task = findTaskByQuery(tasks, call.args?.title, call.args?.taskId);
          if (task) {
            const updates = {};
            if (call.args?.priority) updates.priority = call.args.priority;
            if (call.args?.category !== undefined) updates.category = String(call.args.category || "").trim();
            if (call.args?.estimatedDuration !== undefined) {
              const dur = parseInt(call.args.estimatedDuration, 10);
              if (Number.isFinite(dur) && dur > 0) updates.estimatedDuration = dur;
            }
            if (call.args?.dueDate !== undefined) {
              const rawDue = typeof call.args.dueDate === "string" ? call.args.dueDate.trim() : "";
              if (rawDue && !isValidIsoDate(rawDue)) {
                throw new Error("Invalid dueDate format. Use YYYY-MM-DD.");
              }
              updates.dueDate = rawDue;
            }
            if (typeof call.args?.isLater === "boolean") {
              updates.isLater = call.args.isLater;
              if (!call.args.isLater && !updates.dueDate && !task.dueDate) {
                updates.dueDate = getTodayDateString();
              }
            }
            if (call.args?.recurring !== undefined) {
              const rec = String(call.args.recurring || "").trim();
              if (!VALID_TASK_RECURRENCE.includes(rec)) {
                throw new Error("Invalid recurring cadence.");
              }
              updates.recurring = rec;
            }
            if (call.args?.goalId !== undefined || call.args?.goalTitle !== undefined) {
              if (call.args.goalId === "" && !call.args?.goalTitle) {
                updates.goalId = "";
              } else {
                const matchedGoal = findGoalByQuery(store.goals || [], call.args?.goalTitle, call.args?.goalId);
                if (!matchedGoal) {
                  throw new Error(`Goal matching "${call.args?.goalTitle || call.args?.goalId}" was not found.`);
                }
                updates.goalId = matchedGoal.id;
              }
            }
            if (Object.keys(updates).length === 0) {
              throw new Error("No task fields provided to update.");
            }
            if (!await store.saveTaskChanges(task.id, updates)) throw new Error("Could not save the task changes.");
            appendTranscript("system", `Updated task "${task.title}".`);
            result = { success: true, taskId: task.id, message: `Updated task "${task.title}".` };
          } else {
            result = { success: false, error: `Task matching "${call.args?.title || call.args?.taskId}" was not found.` };
          }
        } else if (action === "add_subtask") {
          const task = findTaskByQuery(tasks, call.args?.title, call.args?.taskId);
          const subtaskTitle = call.args?.subtaskTitle?.trim();
          if (task && subtaskTitle) {
            const subRes = await store.addSubtask(task.id, subtaskTitle);
            if (subRes === false || subRes === null) throw new Error("Could not add the subtask.");
            appendTranscript("system", `Added subtask "${subtaskTitle}" to "${task.title}".`);
            result = { success: true, taskId: task.id, message: `Added subtask "${subtaskTitle}" to "${task.title}".` };
          } else {
            result = { success: false, error: "Task not found or subtask title was missing." };
          }
        } else if (action === "list") {
          const uncompleted = tasks.filter((t) => !t.completed);
          result = {
            totalTasks: tasks.length,
            activeCount: uncompleted.length,
            activeTasks: uncompleted.slice(0, 8).map((t) => ({
              id: t.id,
              title: t.title,
              priority: t.priority,
              category: t.category,
              duration: t.estimatedDuration,
              dueDate: t.dueDate || "",
              isLater: Boolean(t.isLater),
              recurring: t.recurring || "none",
              goalId: t.goalId || ""
            }))
          };
        }
      } else if (call.name === "manage_goal") {
        const goalAction = call.args?.action || "list";
        const goals = Array.isArray(store.goals) ? store.goals : [];

        if (goalAction === "create") {
          if (typeof store.addGoal !== "function") throw new Error("Goals are not available.");
          const title = typeof call.args?.title === "string" ? call.args.title.trim() : "";
          if (!title) throw new Error("Enter a goal title.");
          const description = typeof call.args?.description === "string" ? call.args.description.trim() : "";
          const category = typeof call.args?.category === "string" ? call.args.category.trim() : "";
          const targetDate = typeof call.args?.targetDate === "string" ? call.args.targetDate.trim() : "";
          if (targetDate && !isValidIsoDate(targetDate)) {
            throw new Error("Invalid targetDate format. Use YYYY-MM-DD.");
          }
          const status = typeof call.args?.status === "string" && call.args.status ? call.args.status.trim() : "active";
          if (!VALID_GOAL_STATUSES.includes(status)) {
            throw new Error("Invalid goal status. Use active, completed, or archived.");
          }
          const created = await store.addGoal({ title, description, targetDate, category, status });
          if (!created) throw new Error("Could not create the goal.");
          appendTranscript("system", `Created goal: "${created.title}".`);
          result = { success: true, goalId: created.id, message: `Created goal "${created.title}".` };
        } else if (goalAction === "update") {
          if (typeof store.updateGoal !== "function") throw new Error("Goals are not available.");
          const goal = findGoalByQuery(goals, call.args?.title, call.args?.goalId);
          if (!goal) {
            result = { success: false, error: `Goal matching "${call.args?.title || call.args?.goalId}" was not found.` };
          } else {
            const updates = {};
            if (call.args?.goalId && typeof call.args?.title === "string" && call.args.title.trim()) {
              updates.title = call.args.title.trim();
            }
            if (call.args?.description !== undefined) updates.description = String(call.args.description || "").trim();
            if (call.args?.category !== undefined) updates.category = String(call.args.category || "").trim();
            if (call.args?.targetDate !== undefined) {
              const td = typeof call.args.targetDate === "string" ? call.args.targetDate.trim() : "";
              if (td && !isValidIsoDate(td)) throw new Error("Invalid targetDate format. Use YYYY-MM-DD.");
              updates.targetDate = td;
            }
            if (call.args?.status !== undefined) {
              const nextStatus = String(call.args.status || "").trim();
              if (!VALID_GOAL_STATUSES.includes(nextStatus)) {
                throw new Error("Invalid goal status. Use active, completed, or archived.");
              }
              updates.status = nextStatus;
            }
            if (Object.keys(updates).length === 0) throw new Error("No goal fields provided to update.");
            const updated = await store.updateGoal(goal.id, updates);
            if (!updated) throw new Error("Could not update the goal.");
            appendTranscript("system", `Updated goal "${updated.title}".`);
            result = { success: true, goalId: updated.id, message: `Updated goal "${updated.title}".` };
          }
        } else if (goalAction === "complete") {
          const goal = findGoalByQuery(goals, call.args?.title, call.args?.goalId);
          if (!goal) {
            result = { success: false, error: `Goal matching "${call.args?.title || call.args?.goalId}" was not found.` };
          } else {
            const completedGoal = typeof store.toggleGoalStatus === "function"
              ? await store.toggleGoalStatus(goal.id, "completed")
              : (typeof store.updateGoal === "function"
                ? await store.updateGoal(goal.id, { status: "completed", completedAt: new Date().toISOString() })
                : null);
            if (!completedGoal) throw new Error("Could not complete the goal.");
            appendTranscript("system", `Completed goal: "${goal.title}".`);
            result = { success: true, goalId: goal.id, status: "completed", message: `Goal "${goal.title}" marked completed.` };
          }
        } else if (goalAction === "delete") {
          if (typeof store.deleteGoal !== "function") throw new Error("Goals are not available.");
          const goal = findGoalByQuery(goals, call.args?.title, call.args?.goalId);
          if (!goal) {
            result = { success: false, error: `Goal matching "${call.args?.title || call.args?.goalId}" was not found.` };
          } else {
            const deletedTitle = goal.title;
            const deleted = await store.deleteGoal(goal.id);
            if (deleted === false || deleted === null) throw new Error("Could not delete the goal.");
            appendTranscript("system", `Deleted goal: "${deletedTitle}".`);
            result = { success: true, message: `Goal "${deletedTitle}" deleted.` };
          }
        } else if (goalAction === "list") {
          const statusFilter = typeof call.args?.status === "string" ? call.args.status.trim() : "";
          const filtered = statusFilter ? goals.filter((g) => g.status === statusFilter) : goals;
          result = {
            success: true,
            totalGoals: goals.length,
            goals: filtered.map((g) => {
              const progress = typeof store.computeGoalProgress === "function" ? store.computeGoalProgress(g) : null;
              return {
                id: g.id,
                title: g.title,
                status: g.status || "active",
                targetDate: g.targetDate || "",
                category: g.category || "",
                progressPercent: progress ? progress.percent : 0,
                milestones: Array.isArray(g.milestones)
                  ? g.milestones.filter((m) => !m.deletedAt).map((m) => ({
                      id: m.id,
                      title: m.title,
                      completed: Boolean(m.completed)
                    }))
                  : []
              };
            })
          };
        } else if (goalAction === "add_milestone") {
          if (typeof store.addGoalMilestone !== "function") throw new Error("Goal milestones are not available.");
          const goal = findGoalByQuery(goals, call.args?.title, call.args?.goalId);
          const milestoneTitle = typeof call.args?.milestoneTitle === "string" ? call.args.milestoneTitle.trim() : "";
          if (!goal || !milestoneTitle) {
            result = { success: false, error: "Goal not found or milestone title was missing." };
          } else {
            const added = await store.addGoalMilestone(goal.id, milestoneTitle, 1);
            if (added === false || added === null) throw new Error("Could not add the milestone.");
            appendTranscript("system", `Added milestone "${milestoneTitle}" to "${goal.title}".`);
            result = { success: true, goalId: goal.id, message: `Added milestone "${milestoneTitle}" to "${goal.title}".` };
          }
        } else if (goalAction === "toggle_milestone") {
          if (typeof store.toggleGoalMilestone !== "function") throw new Error("Goal milestones are not available.");
          const goal = findGoalByQuery(goals, call.args?.title, call.args?.goalId);
          if (!goal) {
            result = { success: false, error: `Goal matching "${call.args?.title || call.args?.goalId}" was not found.` };
          } else {
            const ms = findMilestoneByQuery(
              (goal.milestones || []).filter((m) => !m.deletedAt),
              call.args?.milestoneTitle,
              call.args?.milestoneId
            );
            if (!ms) {
              result = { success: false, error: "Milestone was not found on that goal." };
            } else {
              const toggled = await store.toggleGoalMilestone(goal.id, ms.id);
              if (toggled === false || toggled === null) throw new Error("Could not toggle the milestone.");
              appendTranscript("system", `Updated milestone "${ms.title}" on "${goal.title}".`);
              result = { success: true, goalId: goal.id, milestoneId: ms.id, message: `Updated milestone "${ms.title}".` };
            }
          }
        } else if (goalAction === "link_task") {
          const goal = findGoalByQuery(goals, call.args?.title, call.args?.goalId);
          if (!goal) {
            result = { success: false, error: `Goal matching "${call.args?.title || call.args?.goalId}" was not found.` };
          } else {
            const tasks = (store.tasks || []).filter((t) => t.id !== "general_focus");
            const task = findTaskByQuery(tasks, call.args?.taskTitle, call.args?.taskId);
            if (!task) {
              result = { success: false, error: `Task matching "${call.args?.taskTitle || call.args?.taskId}" was not found.` };
            } else {
              const saved = await store.saveTaskChanges(task.id, { goalId: goal.id });
              if (!saved) throw new Error("Could not link the task to the goal.");
              appendTranscript("system", `Linked "${task.title}" to goal "${goal.title}".`);
              result = { success: true, goalId: goal.id, taskId: task.id, message: `Linked "${task.title}" to "${goal.title}".` };
            }
          }
        }
      } else if (call.name === "manage_habit") {
        const action = call.args?.action || "list";
        const habits = store.habits || [];
        const today = getTodayDateString();

        if (action === "create") {
          const title = (call.args?.title || "New Habit").trim();
          const category = call.args?.category?.trim() || "";
          let goalId = "";
          if (call.args?.goalId || call.args?.goalTitle) {
            const matchedGoal = findGoalByQuery(store.goals || [], call.args?.goalTitle, call.args?.goalId);
            if (!matchedGoal) {
              throw new Error(`Goal matching "${call.args?.goalTitle || call.args?.goalId}" was not found.`);
            }
            goalId = matchedGoal.id;
          }
          const habit = await store.addHabit(title, category, "indigo", goalId ? { goalId } : undefined);
          if (!habit) throw new Error("Could not create the habit.");
          if (goalId && !habit.goalId && typeof store.updateHabit === "function") {
            await store.updateHabit(habit.id, { title: habit.title, category: habit.category, color: habit.color, goalId });
          }
          const catSuffix = category ? ` (${category})` : "";
          appendTranscript("system", `Created habit: "${title}"${catSuffix}.`);
          result = { success: true, habitId: habit?.id, message: `Created habit "${title}".` };
        } else if (action === "complete") {
          const habit = findHabitByQuery(habits, call.args?.title, call.args?.habitId);
          if (habit) {
            if (!habit.history?.[today]) {
              const toggled = await store.toggleHabitCompletion(habit.id, today);
              if (toggled === false || toggled === null) {
                throw new Error("Could not log the habit completion.");
              }
            }
            const latestHabit = store.habitMap?.get(String(habit.id)) || habit;
            const doneToday = Boolean(latestHabit.history?.[today]);
            const streak = latestHabit.streak || 0;
            appendTranscript("system", `Habit "${latestHabit.title}" updated. Streak: ${streak}d.`);
            result = { success: true, habitId: latestHabit.id, doneToday, streak, message: `Habit "${latestHabit.title}" logged. Streak: ${streak} days.` };
          } else {
            result = { success: false, error: `Could not find habit matching "${call.args?.title || call.args?.habitId}".` };
          }
        } else if (action === "delete") {
          const habit = findHabitByQuery(habits, call.args?.title, call.args?.habitId);
          if (habit) {
            const deletedTitle = habit.title;
            const deleted = await store.deleteHabit(habit.id);
            if (deleted === false || deleted === null) throw new Error("Could not delete the habit.");
            appendTranscript("system", `Deleted habit: "${deletedTitle}".`);
            result = { success: true, message: `Habit "${deletedTitle}" deleted.` };
          } else {
            result = { success: false, error: `Could not find habit matching "${call.args?.title || call.args?.habitId}".` };
          }
        } else if (action === "list" || action === "get_streaks") {
          result = {
            totalHabits: habits.length,
            habits: habits.map((h) => ({
              id: h.id,
              title: h.title,
              category: h.category,
              goalId: h.goalId || "",
              streak: h.streak || 0,
              maxStreak: h.maxStreak || 0,
              doneToday: Boolean(h.history?.[today])
            }))
          };
        }
      } else if (call.name === "control_focus_timer") {
        const action = call.args?.action || "start";
        const timer = store.timer;

        if (action === "start") {
          let matchedTaskId = null;
          if (call.args?.taskId || call.args?.taskTitle) {
            const task = findTaskByQuery(store.tasks || [], call.args?.taskTitle, call.args?.taskId);
            if (task) matchedTaskId = task.id;
          }

          const validModes = ["pomodoro", "shortBreak", "longBreak", "stopwatch"];
          const mode = call.args?.mode;
          if (mode && !validModes.includes(mode)) throw new Error("Invalid timer mode.");
          const minutes = Number(call.args?.durationMinutes);
          const durationSec = Number.isFinite(minutes) && minutes > 0
            ? Math.min(180, Math.max(1, Math.round(minutes))) * 60
            : undefined;
          if (!await store.startTimer(matchedTaskId, { mode, durationSec })) {
            throw new Error("Could not start the focus timer.");
          }
          const started = store.timer;
          const minsLeft = Math.ceil(started.duration / 60);
          appendTranscript("system", "Focus timer started (" + started.type + ").");
          result = { success: true, isRunning: true, durationMinutes: minsLeft, mode: started.type, message: "Focus timer started." };
        } else if (action === "pause") {
          const paused = await store.pauseTimer();
          if (paused === false) throw new Error("Could not pause the focus timer.");
          appendTranscript("system", "Focus timer paused.");
          result = { success: true, isRunning: false, message: "Focus timer paused." };
        } else if (action === "reset") {
          const reset = await store.resetTimer();
          if (reset === false) throw new Error("Could not reset the focus timer.");
          appendTranscript("system", "Focus timer reset.");
          result = { success: true, isRunning: false, message: "Focus timer reset." };
        } else if (action === "switch_mode") {
          const mode = call.args?.mode;
          if (["pomodoro", "shortBreak", "longBreak", "stopwatch"].includes(mode)) {
            if (timer.isRunning) {
              const paused = await store.pauseTimer();
              if (paused === false) throw new Error("Could not pause the active timer.");
            }
            const switched = await store.changeTimerType(mode);
            if (switched === false) throw new Error("Could not switch timer mode.");
            appendTranscript("system", `Switched timer mode to ${mode}.`);
            result = { success: true, mode, message: `Timer switched to ${mode}.` };
          } else {
            result = { success: false, error: "Invalid mode. Use pomodoro, shortBreak, longBreak, or stopwatch." };
          }
        }
      } else if (call.name === "get_behavioral_profile_and_insights" || call.name === "get_todays_focus") {
        const profile = store.personalityProfile || null;
        const tasks = (store.tasks || []).filter((t) => t.id !== "general_focus");
        const uncompleted = tasks.filter((t) => !t.completed);
        const completedCount = typeof store.completedCount === "number"
          ? store.completedCount
          : tasks.filter((t) => t.completed).length;
        const habits = store.habits || [];
        const activeGoals = (store.goals || []).filter((g) => g.status === "active");
        const today = getTodayDateString();
        const todayJournal = store.journal?.[today] || null;

        result = {
          hasProfile: Boolean(profile),
          profile: profile
            ? {
                archetype: profile.archetype,
                superpower: profile.superpower,
                chronotype: profile.chronotypeLabel || profile.chronotype,
                pacing: profile.pacingLabel || profile.pacing,
                coachVoice: profile.coachVoiceLabel || profile.coachVoice,
                capacityLimit: profile.capacityLimit || 3
              }
            : null,
          productivityMetrics: {
            activeTasksCount: uncompleted.length,
            completedTasksCount: completedCount,
            topPriorities: uncompleted.slice(0, 3).map((t) => t.title),
            activeGoalsCount: activeGoals.length,
            activeGoals: activeGoals.slice(0, 6).map((g) => {
              const progress = typeof store.computeGoalProgress === "function" ? store.computeGoalProgress(g) : null;
              return {
                id: g.id,
                title: g.title,
                targetDate: g.targetDate || "",
                progressPercent: progress ? progress.percent : 0,
                milestonesCount: Array.isArray(g.milestones) ? g.milestones.filter((m) => !m.deletedAt).length : 0
              };
            }),
            habitsStreakSummary: habits.map((h) => ({
              title: h.title,
              streak: h.streak || 0,
              doneToday: Boolean(h.history?.[today])
            })),
            timerState: {
              isRunning: Boolean(store.timer?.isRunning),
              type: store.timer?.type || "pomodoro",
              durationMinutes: Math.ceil((store.timer?.duration || 0) / 60)
            },
            todayJournalEntry: todayJournal
              ? {
                  mood: todayJournal.morningMood || todayJournal.mood || "",
                  morningIntention: todayJournal.morningIntention || "",
                  eveningReflection: todayJournal.eveningReflection || todayJournal.reflection || ""
                }
              : null
          }
        };
      } else if (call.name === "log_reflection_journal") {
        const today = getTodayDateString();
        const reflection = (call.args?.reflection || "Daily voice reflection.").trim();
        const mood = call.args?.mood || "good";
        const morningMood = mapVoiceMoodToJournalMood(mood);
        const energy = Math.max(1, Math.min(5, parseInt(call.args?.energy, 10) || 4));
        const wins = (call.args?.wins || "").trim();

        const existing = store.journal?.[today] || {};
        const addition = wins ? `${reflection}\n\n**Win:** ${wins}` : reflection;
        const mergedReflection = existing.eveningReflection
          ? `${existing.eveningReflection.trim()}\n\n${addition}`
          : addition;

        const saved = await store.saveJournalEntry(today, {
          morningIntention: existing.morningIntention || "",
          morningMood,
          eveningReflection: mergedReflection,
          shutdownComplete: Boolean(existing.shutdownComplete),
          mood,
          energy,
          wins,
          loggedVia: "Aurora Voice Companion",
          updatedAt: new Date().toISOString()
        });
        if (!saved) throw new Error("Could not save today's journal reflection.");
        appendTranscript("system", "Saved reflection to today's Journal.");
        result = { success: true, date: today, message: "Reflection logged into today's journal." };
      }
      return result;
    }

    for (const call of calls) {
      if (socket !== ws) return;
      let result;
      try {
        result = await executeTool(call);
      } catch (err) {
        result = { success: false, error: err.message };
      }
      if (socket === ws) {
        if (result.success === false) {
          announceAction("warning", "Action incomplete", result.error || "Try asking again.");
          appendTranscript("system", result.error || "Could not complete the action.");
        } else if (result.analysis && (call.args?.action === "create" || call.name === "create_task")) {
          announceAction("success", "Task added", "Your suggested next steps are in the conversation.");
        } else if (result.message && !result.analysisError) {
          announceAction("success", "Action complete", result.message);
        }
      }
      responses.push({ id: call.id, name: call.name, response: { output: result } });
    }

    if (socket === ws && ws.readyState === WebSocket.OPEN) {
      setStatus("thinking", "Preparing a response.");
      ws.send(
        JSON.stringify({
          toolResponse: {
            functionResponses: responses
          }
        })
      );
    }
  }

  // -------------------------------------------------------------------------
  // Audio Capture (PCM 16kHz Mono) & Playback (PCM 24kHz)
  // -------------------------------------------------------------------------
  async function startAudioRecording(ws) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone capture is not supported in this browser context.");
    }

    if (!audioContext || audioContext.state === "closed") {
      audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
    }
    if (audioContext.state === "suspended") {
      await audioContext.resume();
    }
    nextPlayTime = audioContext.currentTime;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: 16000,
        echoCancellation: true,
        noiseSuppression: true
      }
    });

    if (socket !== ws) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    mediaStream = stream;
    audioInputSource = audioContext.createMediaStreamSource(stream);

    if (!audioContext.audioWorklet) {
      throw new Error("AudioWorklet is not supported in this browser context.");
    }
    if (!loadedWorkletContexts.has(audioContext)) {
      const workletUrl =
        typeof chrome !== "undefined" && chrome.runtime?.getURL
          ? chrome.runtime.getURL("pcm_worklet_processor.js")
          : "pcm_worklet_processor.js";
      await audioContext.audioWorklet.addModule(workletUrl);
      loadedWorkletContexts.add(audioContext);
    }

    if (socket !== ws || !audioContext || audioContext.state === "closed") {
      return;
    }

    const workletNode = new AudioWorkletNode(audioContext, "aurora-pcm-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1
    });
    const sampleRate = audioContext.sampleRate || 16000;

    workletNode.port.onmessage = (event) => {
      if (!isSessionActive || socket !== ws || ws.readyState !== WebSocket.OPEN || ws.pendingToolCalls) return;
      const pcmBuffer = event.data;
      if (!(pcmBuffer instanceof ArrayBuffer) || pcmBuffer.byteLength === 0) return;

      const base64Chunk = bufferToBase64(pcmBuffer);
      ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              mimeType: "audio/pcm;rate=" + sampleRate,
              data: base64Chunk
            }
          }
        })
      );
    };

    muteGainNode = audioContext.createGain();
    muteGainNode.gain.value = 0;
    audioInputSource.connect(workletNode);
    workletNode.connect(muteGainNode);
    muteGainNode.connect(audioContext.destination);
    audioProcessorNode = workletNode;
  }

  function bufferToBase64(buffer) {
    let binary = "";
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return window.btoa(binary);
  }

  function playAudioChunk(base64Data) {
    try {
      if (!audioContext || audioContext.state === "closed") return;
      if (audioContext.state === "suspended") {
        void audioContext.resume();
      }
      setStatus("speaking", "Aurora is responding.");

      const binaryStr = window.atob(base64Data);
      const len = binaryStr.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binaryStr.charCodeAt(i);
      }

      const sampleCount = Math.floor(len / 2);
      const pcm16 = new Int16Array(bytes.buffer, bytes.byteOffset, sampleCount);
      const audioBuffer = audioContext.createBuffer(1, pcm16.length, 24000);
      const channelData = audioBuffer.getChannelData(0);
      for (let i = 0; i < pcm16.length; i++) {
        channelData[i] = pcm16[i] / 32768.0;
      }

      const sourceNode = audioContext.createBufferSource();
      sourceNode.buffer = audioBuffer;
      sourceNode.connect(audioContext.destination);

      sourceNode.onended = () => {
        const idx = activeAudioSources.indexOf(sourceNode);
        if (idx !== -1) activeAudioSources.splice(idx, 1);
        if (activeAudioSources.length === 0 && isSessionActive && socket?.turnComplete && !socket.pendingToolCalls) {
          setStatus("listening", "Speak whenever you’re ready.");
        }
      };
      activeAudioSources.push(sourceNode);

      const startTime = Math.max(audioContext.currentTime, nextPlayTime);
      sourceNode.start(startTime);
      nextPlayTime = startTime + audioBuffer.duration;
    } catch (err) {
      console.error("Aurora Live: Error playing audio chunk:", err);
    }
  }

  function stopAudioPlayback() {
    while (activeAudioSources.length > 0) {
      const src = activeAudioSources.pop();
      try {
        src.stop();
        src.disconnect();
      } catch (_) {}
    }
    if (audioContext) {
      nextPlayTime = audioContext.currentTime;
    }
  }

  function resetSessionButton() {
    if (toggleSessionBtn) {
      toggleSessionBtn.disabled = false;
      toggleSessionBtn.textContent = "Start conversation";
      toggleSessionBtn.classList.remove("danger");
    }
  }

  function stopLiveSession(preserveErrorStatus = false) {
    sessionGeneration += 1;
    clearTimeout(setupTimeout);
    isSessionActive = false;
    isConnecting = false;
    finalizeTranscriptTurn();
    clearInterimUserTranscript();
    stopAudioPlayback();

    if (socket) {
      const activeSock = socket;
      socket = null;
      try {
        activeSock.onopen = null;
        activeSock.onmessage = null;
        activeSock.onerror = null;
        activeSock.onclose = null;
        activeSock.close(1000, "User ended session");
      } catch (_) {}
    }

    if (mediaStream) {
      mediaStream.getTracks().forEach((track) => track.stop());
      mediaStream = null;
    }

    if (audioProcessorNode) {
      try {
        if (audioProcessorNode.port) {
          audioProcessorNode.port.onmessage = null;
          audioProcessorNode.port.close?.();
        }
        audioProcessorNode.onaudioprocess = null;
        audioProcessorNode.disconnect();
      } catch (_) {}
      audioProcessorNode = null;
    }

    if (muteGainNode) {
      try {
        muteGainNode.disconnect();
      } catch (_) {}
      muteGainNode = null;
    }

    if (audioInputSource) {
      try {
        audioInputSource.disconnect();
      } catch (_) {}
      audioInputSource = null;
    }

    if (audioContext) {
      const ctx = audioContext;
      audioContext = null;
      try {
        void ctx.close();
      } catch (_) {}
    }

    if (!preserveErrorStatus) {
      setStatus("idle", "Start a session to talk to Aurora.");
    }
    resetSessionButton();
  }

  // -------------------------------------------------------------------------
  // Initialization
  // -------------------------------------------------------------------------
  function init() {
    liveDialog = document.getElementById("gemini_live_dialog");
    closeBtn = document.getElementById("close_live_dialog");
    headerLiveBtn = document.getElementById("header_gemini_live_btn");
    toggleSessionBtn = document.getElementById("toggle_live_session_btn");
    statusText = document.getElementById("live_status_text");
    statusLabel = document.getElementById("live_status_label");
    liveStage = liveDialog?.querySelector(".live_stage");
    actionNotice = document.getElementById("live_action_notice");
    actionLabel = document.getElementById("live_action_label");
    actionText = document.getElementById("live_action_text");
    transcriptBox = document.getElementById("live_transcript_box");
    micPermissionCta = document.getElementById("live_mic_permission_cta");
    openTabForMicBtn = document.getElementById("live_open_tab_for_mic_btn");

    if (headerLiveBtn) {
      headerLiveBtn.addEventListener("click", openLiveDialog);
    }

    if (closeBtn) {
      closeBtn.addEventListener("click", closeLiveDialog);
    }
    document.getElementById("live_ai_settings_btn")?.addEventListener("click", () => {
      const app = window.indigoApp;
      if (!app) return;
      closeLiveDialog();
      app.focusAIConnection = true;
      app.store.setView("settings");
    });

    if (openTabForMicBtn) {
      openTabForMicBtn.addEventListener("click", () => {
        void openFullTabForMic();
      });
    }

    if (toggleSessionBtn) {
      toggleSessionBtn.addEventListener("click", () => {
        if (isSessionActive || isConnecting) {
          stopLiveSession(false);
        } else {
          void startLiveSession();
        }
      });
    }

    if (liveDialog) {
      // Native <dialog> close event handles Esc and closedby="any" backdrop dismiss
      liveDialog.addEventListener("close", () => {
        if (isSessionActive || isConnecting) {
          stopLiveSession(false);
        }
      });

      // Fallback backdrop dismiss when native closedby="any" is unsupported
      liveDialog.addEventListener("click", (e) => {
        if (e.target !== liveDialog) return;
        if (liveDialog.tagName !== "DIALOG") {
          closeLiveDialog();
          return;
        }
        if ("closedBy" in HTMLDialogElement.prototype) return;
        const rect = liveDialog.getBoundingClientRect();
        const outside =
          e.clientX < rect.left ||
          e.clientX > rect.right ||
          e.clientY < rect.top ||
          e.clientY > rect.bottom;
        if (outside) {
          closeLiveDialog();
        }
      });
    }

    window.addEventListener("pagehide", () => {
      if (isSessionActive || isConnecting) {
        stopLiveSession(false);
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
