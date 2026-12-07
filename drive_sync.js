/* Tier 2 Google Drive appDataFolder Sync coordinator for the background service worker. */
const AuroraDriveSync = (() => {
  "use strict";

  const Storage = globalThis.AuroraStorage;
  const Engine = globalThis.AuroraSyncEngine;

  const DRIVE_FILE_NAME = "aurora_companion_sync_v1.json";
  const DRIVE_SCOPE_APPDATA = "https://www.googleapis.com/auth/drive.appdata";
  const DRIVE_SCOPE_EMAIL = "https://www.googleapis.com/auth/userinfo.email";

  const AUTH_STORAGE_KEY = "aurora_drive_auth";
  const META_STORAGE_KEY = "aurora_drive_sync_meta";
  const CLIENT_ID_STORAGE_KEY = "aurora_drive_client_id";
  const STATUS_KEY = "aurora_chrome_task_sync_status";
  const TIMER_STATE_KEY = "aurora_timer_state";

  const ALARM_PERIODIC = "aurora_drive_sync_periodic";
  const ALARM_DEBOUNCE = "aurora_drive_sync_debounce";
  const ALARM_RETRY = "aurora_drive_sync_retry";

  const DEBOUNCE_MS = 10000;
  const DEBOUNCE_ALARM_MS = 30000;
  const PERIODIC_MINUTES = 15;
  const BASE_RETRY_MS = 30000;
  const MAX_RETRY_MS = 30 * 60 * 1000;

  let pending = Promise.resolve();
  let debounceTimer = null;

  function enqueue(work) {
    const result = pending.then(work);
    pending = result.catch(() => {});
    return result;
  }

  function base64UrlEncode(bytes) {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  async function sha256Base64Url(str) {
    const data = new TextEncoder().encode(str);
    const hash = await crypto.subtle.digest("SHA-256", data);
    return base64UrlEncode(new Uint8Array(hash));
  }

  function randomBase64Url(byteLength = 48) {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return base64UrlEncode(bytes);
  }

  async function getConfiguredClientId() {
    const local = await chrome.storage.local.get(CLIENT_ID_STORAGE_KEY);
    const custom = typeof local[CLIENT_ID_STORAGE_KEY] === "string" ? local[CLIENT_ID_STORAGE_KEY].trim() : "";
    if (custom) return custom;
    const manifestId = chrome.runtime.getManifest?.()?.oauth2?.client_id || "";
    return typeof manifestId === "string" ? manifestId.trim() : "";
  }

  function isPlaceholderClientId(clientId) {
    return !clientId || clientId.startsWith("YOUR_GOOGLE_OAUTH_CLIENT_ID");
  }

  async function setCustomClientId(clientId) {
    const trimmed = typeof clientId === "string" ? clientId.trim() : "";
    if (trimmed) {
      await chrome.storage.local.set({ [CLIENT_ID_STORAGE_KEY]: trimmed });
    } else {
      await chrome.storage.local.remove(CLIENT_ID_STORAGE_KEY);
    }
    return { clientId: await getConfiguredClientId() };
  }

  async function readAuthState() {
    const res = await chrome.storage.local.get(AUTH_STORAGE_KEY);
    return res[AUTH_STORAGE_KEY] && typeof res[AUTH_STORAGE_KEY] === "object" ? res[AUTH_STORAGE_KEY] : null;
  }

  async function writeAuthState(auth) {
    if (!auth) {
      await chrome.storage.local.remove(AUTH_STORAGE_KEY);
      return;
    }
    await chrome.storage.local.set({ [AUTH_STORAGE_KEY]: auth });
  }

  async function readMeta() {
    const res = await chrome.storage.local.get(META_STORAGE_KEY);
    return res[META_STORAGE_KEY] && typeof res[META_STORAGE_KEY] === "object" ? res[META_STORAGE_KEY] : {};
  }

  async function writeMeta(meta) {
    await chrome.storage.local.set({ [META_STORAGE_KEY]: meta || {} });
  }

  async function report(status) {
    const old = (await chrome.storage.local.get(STATUS_KEY))[STATUS_KEY];
    if (JSON.stringify(old) !== JSON.stringify(status)) {
      await chrome.storage.local.set({ [STATUS_KEY]: status });
    }
    return status;
  }

  async function fetchUserEmail(accessToken) {
    try {
      const resp = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!resp.ok) return "";
      const data = await resp.json();
      return typeof data?.email === "string" ? data.email : "";
    } catch (_) {
      return "";
    }
  }

  async function signInWithPkce(clientId) {
    if (!chrome.identity?.launchWebAuthFlow) {
      throw new Error("chrome.identity.launchWebAuthFlow is unavailable.");
    }
    const redirectUri = chrome.identity.getRedirectURL("oauth2");
    const codeVerifier = randomBase64Url(48);
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const state = crypto.randomUUID();

    const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", `${DRIVE_SCOPE_APPDATA} ${DRIVE_SCOPE_EMAIL}`);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("access_type", "offline");
    authUrl.searchParams.set("prompt", "select_account consent");

    const callbackUrl = await chrome.identity.launchWebAuthFlow({
      url: authUrl.toString(),
      interactive: true
    });
    if (!callbackUrl) {
      throw new Error("Google sign-in was cancelled.");
    }

    const parsed = new URL(callbackUrl);
    const err = parsed.searchParams.get("error");
    if (err) {
      throw new Error(`Google OAuth error: ${err}`);
    }
    const returnedState = parsed.searchParams.get("state");
    if (returnedState !== state) {
      throw new Error("OAuth state mismatch.");
    }
    const code = parsed.searchParams.get("code");
    if (!code) {
      throw new Error("Authorization code missing from OAuth callback.");
    }

    const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        code,
        code_verifier: codeVerifier,
        grant_type: "authorization_code",
        redirect_uri: redirectUri
      }).toString()
    });
    const tokenData = await tokenResp.json().catch(() => ({}));
    if (!tokenResp.ok || !tokenData.access_token) {
      throw new Error(tokenData.error_description || tokenData.error || "Could not exchange OAuth code for token.");
    }

    const expiresIn = Number(tokenData.expires_in) || 3600;
    const email = await fetchUserEmail(tokenData.access_token);
    const auth = {
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token || "",
      expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
      email,
      authMethod: "pkce"
    };
    await writeAuthState(auth);
    return auth;
  }

  async function signInWithChromeIdentity() {
    if (!chrome.identity?.getAuthToken) {
      throw new Error("chrome.identity.getAuthToken is unavailable.");
    }
    const tokenRes = await chrome.identity.getAuthToken({ interactive: true });
    const accessToken = typeof tokenRes === "string" ? tokenRes : tokenRes?.token;
    if (!accessToken) {
      throw new Error("Could not obtain Chrome identity OAuth token.");
    }
    const email = await fetchUserEmail(accessToken);
    const auth = {
      accessToken,
      refreshToken: "",
      expiresAt: Date.now() + 45 * 60 * 1000,
      email,
      authMethod: "chrome_identity"
    };
    await writeAuthState(auth);
    return auth;
  }

  async function signIn(options = {}) {
    const method = options?.method === "chrome_identity" ? "chrome_identity" : "pkce";
    const clientId = await getConfiguredClientId();
    if (isPlaceholderClientId(clientId)) {
      const redirectUri = chrome.identity?.getRedirectURL ? chrome.identity.getRedirectURL("oauth2") : "";
      const err = new Error(`Google OAuth Client ID is not configured. Add it in Settings or manifest.json (Redirect URI: ${redirectUri}).`);
      err.code = "OAUTH_CLIENT_ID_MISSING";
      throw err;
    }
    if (method === "chrome_identity") {
      return signInWithChromeIdentity();
    }
    return signInWithPkce(clientId);
  }

  async function refreshAccessToken(auth) {
    if (!auth) return null;
    if (auth.authMethod === "chrome_identity" && chrome.identity?.getAuthToken) {
      try {
        if (auth.accessToken && chrome.identity.removeCachedAuthToken) {
          await chrome.identity.removeCachedAuthToken({ token: auth.accessToken }).catch(() => {});
        }
        const tokenRes = await chrome.identity.getAuthToken({ interactive: false });
        const accessToken = typeof tokenRes === "string" ? tokenRes : tokenRes?.token;
        if (accessToken) {
          const next = { ...auth, accessToken, expiresAt: Date.now() + 45 * 60 * 1000 };
          await writeAuthState(next);
          return next;
        }
      } catch (_) {}
      return null;
    }

    if (!auth.refreshToken) return null;
    const clientId = await getConfiguredClientId();
    if (isPlaceholderClientId(clientId)) return null;

    const resp = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        refresh_token: auth.refreshToken,
        grant_type: "refresh_token"
      }).toString()
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.access_token) {
      if (data.error === "invalid_grant") {
        await writeAuthState(null);
      }
      return null;
    }
    const expiresIn = Number(data.expires_in) || 3600;
    const next = {
      ...auth,
      accessToken: data.access_token,
      expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000
    };
    await writeAuthState(next);
    return next;
  }

  async function getValidAccessToken() {
    let auth = await readAuthState();
    if (!auth || !auth.accessToken) return null;
    if (Date.now() < Number(auth.expiresAt || 0)) {
      return auth.accessToken;
    }
    auth = await refreshAccessToken(auth);
    return auth?.accessToken || null;
  }

  async function signOut() {
    const auth = await readAuthState();
    if (auth?.accessToken) {
      if (auth.authMethod === "chrome_identity" && chrome.identity?.removeCachedAuthToken) {
        await chrome.identity.removeCachedAuthToken({ token: auth.accessToken }).catch(() => {});
      }
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(auth.accessToken)}`, {
        method: "POST"
      }).catch(() => {});
    }
    await writeAuthState(null);
    await writeMeta({});
    return { signedOut: true };
  }

  async function driveFetch(url, accessToken, options = {}, allowRetry = true) {
    const resp = await fetch(url, {
      ...options,
      headers: {
        ...(options.headers || {}),
        Authorization: `Bearer ${accessToken}`
      }
    });
    if (resp.status === 401 && allowRetry) {
      const current = await readAuthState();
      const refreshed = await refreshAccessToken(current);
      if (refreshed?.accessToken) {
        return driveFetch(url, refreshed.accessToken, options, false);
      }
    }
    return resp;
  }

  async function findDriveSyncFile(accessToken) {
    const params = new URLSearchParams({
      spaces: "appDataFolder",
      q: `name = '${DRIVE_FILE_NAME}' and trashed = false`,
      fields: "files(id,name,headRevisionId,modifiedTime,size)",
      pageSize: "5"
    });
    const resp = await driveFetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, accessToken);
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Drive list failed (${resp.status}): ${text}`);
    }
    const data = await resp.json();
    const files = Array.isArray(data?.files) ? data.files : [];
    return files[0] || null;
  }

  async function downloadDriveFile(fileId, accessToken) {
    const resp = await driveFetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      accessToken
    );
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Drive download failed (${resp.status}): ${text}`);
    }
    const text = await resp.text();
    if (!text.trim()) return null;
    return JSON.parse(text);
  }

  async function uploadDriveFile(fileId, payloadObj, accessToken) {
    const boundary = `aurora_${crypto.randomUUID().replace(/-/g, "")}`;
    const metadata = fileId
      ? { name: DRIVE_FILE_NAME, mimeType: "application/json" }
      : { name: DRIVE_FILE_NAME, parents: ["appDataFolder"], mimeType: "application/json" };

    const body = [
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      JSON.stringify(metadata),
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      JSON.stringify(payloadObj),
      `--${boundary}--`
    ].join("\r\n");

    const endpoint = fileId
      ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=multipart&fields=id,headRevisionId,modifiedTime,size`
      : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,headRevisionId,modifiedTime,size`;

    const resp = await driveFetch(endpoint, accessToken, {
      method: fileId ? "PATCH" : "POST",
      headers: {
        "Content-Type": `multipart/related; boundary=${boundary}`
      },
      body
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      const err = new Error(`Drive upload failed (${resp.status}): ${text}`);
      err.status = resp.status;
      throw err;
    }
    return resp.json();
  }

  async function ensurePeriodicAlarm() {
    const alarm = await chrome.alarms.get(ALARM_PERIODIC);
    if (!alarm || alarm.periodInMinutes !== PERIODIC_MINUTES) {
      await chrome.alarms.create(ALARM_PERIODIC, { periodInMinutes: PERIODIC_MINUTES });
    }
  }

  async function clearAlarms() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    await Promise.all([
      chrome.alarms.clear(ALARM_PERIODIC).catch(() => {}),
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
    } catch (_) {}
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

  async function scheduleBackoffRetry(error, now = Date.now()) {
    const meta = await readMeta();
    const retryCount = (Number(meta.retryCount) || 0) + 1;
    const expMs = BASE_RETRY_MS * Math.pow(2, Math.min(8, retryCount - 1));
    const jitter = Math.floor(Math.random() * 4000);
    const retryAt = now + Math.min(MAX_RETRY_MS, expMs) + jitter;
    await writeMeta({ ...meta, retryCount, nextRetryAt: retryAt });
    await chrome.alarms.create(ALARM_RETRY, { when: retryAt }).catch(() => {});
    return {
      retryAt,
      retryCount,
      errorCode: error?.code || "DRIVE_SYNC_ERROR",
      errorMessage: error?.message || String(error)
    };
  }

  async function syncNow() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    await chrome.alarms.clear(ALARM_DEBOUNCE).catch(() => {});

    const mode = await Storage.getPreference(Storage.SYNC_MODE_PREF, "off");
    if (mode !== "google_drive") {
      await clearAlarms();
      return report({ enabled: false, mode: "off" });
    }

    await ensurePeriodicAlarm();

    const auth = await readAuthState();
    const accessToken = await getValidAccessToken();
    if (!accessToken) {
      return report({
        enabled: true,
        mode: "google_drive",
        failed: true,
        needsAuth: true,
        email: auth?.email || "",
        errorCode: "DRIVE_AUTH_REQUIRED",
        errorMessage: "Sign in to Google Drive to sync across profiles."
      });
    }

    const nowMs = Date.now();
    try {
      await Storage.pruneExpiredTombstones(nowMs);

      let attempt = 0;
      let finalResult = null;

      while (attempt < 3) {
        attempt += 1;
        const remoteFile = await findDriveSyncFile(accessToken);
        const remoteBundle = remoteFile ? await downloadDriveFile(remoteFile.id, accessToken) : null;
        const remoteRecords = remoteBundle?.records && typeof remoteBundle.records === "object"
          ? remoteBundle.records
          : (remoteBundle && typeof remoteBundle === "object" ? remoteBundle : {});

        const applyResult = await Storage.applyRemoteSyncBundle(remoteRecords, { nowMs });
        if (applyResult.deletedTaskIds?.length > 0) {
          await handleRemoteTaskDeletes(applyResult.deletedTaskIds);
        }
        await broadcastChangesToUI(applyResult);

        const dirtyBefore = await Storage.getDirtySyncRecords();
        const manifestKey = Engine.KEY_PREFIXES.manifest;
        const existingDevices = remoteRecords[manifestKey]?.devices;
        const built = await Storage.buildSyncEntries({
          nowMs,
          existingDevices,
          accountId: auth?.email || ""
        });

        const nextRecords = {};
        for (let i = 0; i < built.entries.length; i++) {
          const entry = built.entries[i];
          nextRecords[entry.key] = entry.value;
        }

        const shouldUpload = !remoteFile
          || dirtyBefore.length > 0
          || applyResult.appliedCount > 0
          || Object.keys(nextRecords).length !== Object.keys(remoteRecords).length;

        if (!shouldUpload) {
          const meta = await readMeta();
          await writeMeta({
            ...meta,
            fileId: remoteFile.id,
            headRevisionId: remoteFile.headRevisionId || meta.headRevisionId || "",
            retryCount: 0,
            nextRetryAt: 0
          });
          finalResult = {
            enabled: true,
            mode: "google_drive",
            failed: false,
            needsAuth: false,
            email: auth?.email || "",
            lastSyncAt: nowMs,
            bytes: Number(remoteFile.size) || JSON.stringify(remoteBundle || {}).length,
            itemCount: built.entries.length,
            clockSkewDetected: applyResult.clockSkewDetected
          };
          break;
        }

        // Optimistic concurrency check before upload
        if (remoteFile?.id) {
          const latestCheck = await findDriveSyncFile(accessToken);
          if (latestCheck && remoteFile.headRevisionId && latestCheck.headRevisionId !== remoteFile.headRevisionId) {
            continue;
          }
        }

        const snapshotPayload = {
          schemaVersion: 1,
          updatedAt: nowMs,
          accountEmail: auth?.email || "",
          records: nextRecords
        };

        try {
          const uploaded = await uploadDriveFile(remoteFile?.id || null, snapshotPayload, accessToken);
          if (built.dirtyKeys?.length > 0) {
            await Storage.markSyncEntriesSynced(built.dirtyKeys);
          }
          await writeMeta({
            fileId: uploaded.id,
            headRevisionId: uploaded.headRevisionId || "",
            retryCount: 0,
            nextRetryAt: 0
          });
          await chrome.alarms.clear(ALARM_RETRY).catch(() => {});

          finalResult = {
            enabled: true,
            mode: "google_drive",
            failed: false,
            needsAuth: false,
            email: auth?.email || "",
            lastSyncAt: nowMs,
            bytes: Number(uploaded.size) || JSON.stringify(snapshotPayload).length,
            itemCount: built.entries.length,
            clockSkewDetected: applyResult.clockSkewDetected
          };
          break;
        } catch (uploadErr) {
          if ((uploadErr?.status === 409 || uploadErr?.status === 412) && attempt < 3) {
            continue;
          }
          throw uploadErr;
        }
      }

      return report(finalResult || {
        enabled: true,
        mode: "google_drive",
        failed: false,
        needsAuth: false,
        email: auth?.email || "",
        lastSyncAt: nowMs
      });
    } catch (error) {
      console.warn("Aurora Drive Sync could not finish:", error);
      const retryInfo = await scheduleBackoffRetry(error, nowMs).catch(() => ({
        errorCode: "DRIVE_SYNC_ERROR",
        errorMessage: error?.message || String(error)
      }));
      return report({
        enabled: true,
        mode: "google_drive",
        failed: true,
        needsAuth: retryInfo.errorCode === "DRIVE_AUTH_REQUIRED",
        email: auth?.email || "",
        ...retryInfo
      });
    }
  }

  async function scheduleDebouncedSync() {
    const mode = await Storage.getPreference(Storage.SYNC_MODE_PREF, "off");
    if (mode !== "google_drive") {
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
    return { enabled: true, mode: "google_drive", queued: true };
  }

  async function wipeCloud() {
    return enqueue(async () => {
      await clearAlarms();
      const accessToken = await getValidAccessToken();
      if (!accessToken) return 0;
      const remoteFile = await findDriveSyncFile(accessToken).catch(() => null);
      if (!remoteFile?.id) return 0;
      const resp = await driveFetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(remoteFile.id)}`,
        accessToken,
        { method: "DELETE" }
      );
      await writeMeta({});
      return resp.ok ? 1 : 0;
    });
  }

  async function getStatus() {
    const mode = await Storage.getPreference(Storage.SYNC_MODE_PREF, "off");
    const enabled = mode === "google_drive";
    const [auth, clientId, stored] = await Promise.all([
      readAuthState(),
      getConfiguredClientId(),
      chrome.storage.local.get(STATUS_KEY).then((r) => r[STATUS_KEY])
    ]);
    const redirectUri = chrome.identity?.getRedirectURL ? chrome.identity.getRedirectURL("oauth2") : "";
    return {
      ...(enabled && stored && typeof stored === "object" ? stored : {}),
      enabled,
      mode,
      email: auth?.email || "",
      needsAuth: enabled && !auth?.accessToken,
      clientIdConfigured: !isPlaceholderClientId(clientId),
      customClientId: (await chrome.storage.local.get(CLIENT_ID_STORAGE_KEY))[CLIENT_ID_STORAGE_KEY] || "",
      redirectUri
    };
  }

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_PERIODIC || alarm.name === ALARM_DEBOUNCE || alarm.name === ALARM_RETRY) {
      void enqueue(() => syncNow()).catch(console.warn);
    }
  });

  return {
    request: (opts = {}) => (opts?.immediate ? enqueue(() => syncNow()) : scheduleDebouncedSync()),
    syncNow: () => enqueue(() => syncNow()),
    signIn: (opts = {}) => enqueue(async () => {
      const auth = await signIn(opts);
      const syncRes = await syncNow();
      return { ...syncRes, email: auth.email || syncRes.email || "" };
    }),
    signOut: () => enqueue(() => signOut()),
    setCustomClientId,
    clearAlarms,
    wipeCloud,
    getStatus
  };
})();
