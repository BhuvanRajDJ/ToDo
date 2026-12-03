/**
 * Aurora Companion - Shared Deterministic Sync Engine
 * MV3-safe UMD/global classic script usable in Service Workers (self / globalThis),
 * Window contexts (window), and Node/CommonJS tests.
 *
 * Responsibilities:
 * - Hybrid Logical Clock (HLC) & per-field stamp comparison + clock-skew guard
 * - Deterministic SHA-256 UUID derivation for recurring task occurrences
 * - Native deflate-raw compression/decompression with safe fallback
 * - Deterministic UTF-8-safe chunking & reassembly within Chrome Sync item limits
 * - Per-field LWW merge for tasks, goals, habits, routines, journal, general_focus, prefs
 * - Priority packing within 96 KB / 512-item Chrome Sync budget
 * - 30-day tombstone expiry checks
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof globalThis !== "undefined") {
    globalThis.AuroraSyncEngine = api;
  }
  if (typeof window !== "undefined") {
    window.AuroraSyncEngine = api;
  }
  if (typeof self !== "undefined") {
    self.AuroraSyncEngine = api;
  }
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const SYNC_BUDGET = 98304; // 96 * 1024 bytes (4 KB headroom below Chrome 102,400 B)
  const MAX_CHUNK_RECORD_BYTES = 7600; // 592 B headroom below Chrome 8,192 B per-item limit
  const SLICE_BYTES = 7200;
  const MAX_ITEMS = 512;
  const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  const JOURNAL_WINDOW_DAYS = 90;
  const DEFAULT_COMPLETED_WINDOW_DAYS = 30;
  const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
  const COMPRESSION_THRESHOLD_BYTES = 1536;

  const KEY_PREFIXES = {
    manifest: "au_m",
    prefs: "au_p",
    general_focus: "au_fg",
    task: "au_t_",
    goal: "au_g_",
    habit: "au_h_",
    routine: "au_r_",
    journal: "au_j_"
  };
  Object.defineProperties(KEY_PREFIXES, {
    MANIFEST: { value: "au_m", enumerable: false },
    PREFS: { value: "au_p", enumerable: false },
    GENERAL_FOCUS: { value: "au_fg", enumerable: false },
    generalFocus: { value: "au_fg", enumerable: false },
    TASK: { value: "au_t_", enumerable: false },
    GOAL: { value: "au_g_", enumerable: false },
    HABIT: { value: "au_h_", enumerable: false },
    ROUTINE: { value: "au_r_", enumerable: false },
    JOURNAL: { value: "au_j_", enumerable: false }
  });
  Object.freeze(KEY_PREFIXES);

  const SYNCABLE_PREF_KEYS = Object.freeze([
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
  ]);

  const ENTITY_SCALAR_FIELDS = Object.freeze({
    task: Object.freeze([
      "syncId",
      "title",
      "description",
      "url",
      "category",
      "priority",
      "dueDate",
      "dueTime",
      "createdAt",
      "completedDate",
      "completed",
      "isLater",
      "recurring",
      "recurrenceRule",
      "recurrenceEndDate",
      "recurrenceRootSyncId",
      "recurrenceSeq",
      "sortOrder",
      "goalId",
      "estimatedDuration"
    ]),
    goal: Object.freeze([
      "id",
      "syncId",
      "title",
      "description",
      "category",
      "color",
      "status",
      "targetDate",
      "completedAt",
      "createdAt"
    ]),
    habit: Object.freeze([
      "syncId",
      "title",
      "category",
      "color",
      "goalId",
      "scheduleType",
      "scheduleDays",
      "weeklyTarget",
      "graceBridgedDates",
      "createdAt"
    ]),
    routine: Object.freeze([
      "syncId",
      "title",
      "startTime",
      "endTime",
      "category",
      "color",
      "icon",
      "days",
      "date",
      "skipDates",
      "taskSyncId"
    ]),
    journal: Object.freeze([
      "dateStr",
      "syncId",
      "morningMood",
      "morningIntention",
      "eveningReflection",
      "highlights"
    ])
  });

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const CHUNK_KEY_RE = /^(.+)_c(\d+)$/;

  function isPlainObject(val) {
    return val !== null && typeof val === "object" && !Array.isArray(val);
  }

  function toTimestampMs(val) {
    if (typeof val === "number") {
      return Number.isFinite(val) ? val : 0;
    }
    if (typeof val === "string" && val.length > 0) {
      const parsed = Date.parse(val);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    if (Array.isArray(val) && val.length > 0) {
      return toTimestampMs(val[0]);
    }
    return 0;
  }

  function randomGenId() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID().slice(0, 8);
    }
    return Math.random().toString(16).slice(2, 10).padEnd(8, "0");
  }

  function nextHlc(prevMs, nowMs = Date.now()) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const prev = Number.isFinite(prevMs) ? prevMs : 0;
    return Math.max(now, prev + 1);
  }

  function makeStamp(hlcMs, deviceId) {
    const ms = Number.isFinite(hlcMs) ? hlcMs : Date.now();
    const dev = typeof deviceId === "string" ? deviceId : String(deviceId ?? "");
    return [ms, dev];
  }

  function parseStamp(stamp) {
    if (Array.isArray(stamp)) {
      const ms = Number(stamp[0]);
      if (!Number.isFinite(ms)) return null;
      const dev = typeof stamp[1] === "string" ? stamp[1] : String(stamp[1] ?? "");
      return [ms, dev];
    }
    if (typeof stamp === "number" && Number.isFinite(stamp)) {
      return [stamp, ""];
    }
    return null;
  }

  function compareStamps(a, b) {
    const pa = parseStamp(a);
    const pb = parseStamp(b);
    if (!pa && !pb) return 0;
    if (!pa) return -1;
    if (!pb) return 1;
    if (pa[0] !== pb[0]) {
      return pa[0] > pb[0] ? 1 : -1;
    }
    if (pa[1] === pb[1]) return 0;
    return pa[1] > pb[1] ? 1 : -1;
  }

  function isClockSkewed(remoteMs, nowMs = Date.now(), toleranceMs = CLOCK_SKEW_TOLERANCE_MS) {
    const ms = Array.isArray(remoteMs) ? Number(remoteMs[0]) : toTimestampMs(remoteMs);
    if (!Number.isFinite(ms) || ms <= 0) return false;
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const tol = Number.isFinite(toleranceMs) ? toleranceMs : CLOCK_SKEW_TOLERANCE_MS;
    return ms > now + tol;
  }

  function clampRemoteStamp(stamp, nowMs, toleranceMs) {
    const parsed = parseStamp(stamp);
    if (!parsed) return null;
    if (isClockSkewed(parsed[0], nowMs, toleranceMs)) {
      return [nowMs, parsed[1]];
    }
    return parsed;
  }

  async function deriveRecurringSyncId(rootSyncId, nextSeq, nextDueDate) {
    const input = `aurora-rec:${String(rootSyncId ?? "")}:${String(nextSeq ?? "")}:${String(nextDueDate ?? "")}`;
    const subtle = typeof crypto !== "undefined" ? crypto.subtle : null;
    if (!subtle || typeof subtle.digest !== "function") {
      throw new Error("Web Crypto SubtleCrypto.digest is unavailable for deriveRecurringSyncId.");
    }
    const digest = await subtle.digest("SHA-256", encoder.encode(input));
    const bytes = new Uint8Array(digest).slice(0, 16);
    // Format as RFC 4122 UUID v5-compatible 8-4-4-4-12 hex string.
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }

  function bytesToBase64(bytes) {
    const CHUNK = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    if (typeof btoa === "function") {
      return btoa(binary);
    }
    if (typeof Buffer !== "undefined") {
      return Buffer.from(bytes).toString("base64");
    }
    throw new Error("No base64 encoder available.");
  }

  function base64ToBytes(b64) {
    if (typeof atob === "function") {
      const binary = atob(b64);
      const out = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        out[i] = binary.charCodeAt(i);
      }
      return out;
    }
    if (typeof Buffer !== "undefined") {
      return new Uint8Array(Buffer.from(b64, "base64"));
    }
    throw new Error("No base64 decoder available.");
  }

  async function transformStreamBytes(bytes, stream) {
    const writer = stream.writable.getWriter();
    const writePromise = writer.write(bytes).then(() => writer.close());
    const reader = stream.readable.getReader();
    const chunks = [];
    let totalLen = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        totalLen += value.byteLength;
      }
    }
    await writePromise;
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      merged.set(chunks[i], offset);
      offset += chunks[i].byteLength;
    }
    return merged;
  }

  async function compressPayload(obj, options = {}) {
    if (obj === undefined || obj === null) return obj;
    if (isPlainObject(obj) && typeof obj.z === "string" && Object.keys(obj).length === 1) {
      return obj;
    }
    const json = typeof obj === "string" ? obj : JSON.stringify(obj);
    if (typeof json !== "string") return obj;
    const rawBytes = encoder.encode(json);
    const threshold = options.force
      ? 0
      : (Number.isFinite(options.threshold) ? options.threshold : COMPRESSION_THRESHOLD_BYTES);
    if (rawBytes.byteLength <= threshold) {
      return obj;
    }
    if (typeof CompressionStream === "undefined") {
      return obj;
    }
    try {
      const compressed = await transformStreamBytes(rawBytes, new CompressionStream("deflate-raw"));
      const wrapped = { z: bytesToBase64(compressed) };
      const wrappedBytes = encoder.encode(JSON.stringify(wrapped)).byteLength;
      return wrappedBytes < rawBytes.byteLength ? wrapped : obj;
    } catch (_) {
      return obj;
    }
  }

  async function decompressPayload(val) {
    if (!isPlainObject(val) || typeof val.z !== "string" || Object.keys(val).length !== 1) {
      return val;
    }
    if (typeof DecompressionStream === "undefined") {
      throw new Error("DecompressionStream('deflate-raw') is unavailable to decode compressed payload.");
    }
    const compressedBytes = base64ToBytes(val.z);
    const decompressed = await transformStreamBytes(compressedBytes, new DecompressionStream("deflate-raw"));
    const text = decoder.decode(decompressed);
    return JSON.parse(text);
  }

  function entryBytes(key, value) {
    const serialized = JSON.stringify(value);
    return encoder.encode(String(key) + (serialized === undefined ? "null" : serialized)).byteLength;
  }

  function isHighSurrogate(code) {
    return code >= 0xd800 && code <= 0xdbff;
  }

  function isLowSurrogate(code) {
    return code >= 0xdc00 && code <= 0xdfff;
  }

  function clampBoundary(str, minIdx, idx) {
    if (idx <= minIdx) return minIdx;
    if (idx < str.length && isLowSurrogate(str.charCodeAt(idx)) && isHighSurrogate(str.charCodeAt(idx - 1))) {
      return idx - 1 > minIdx ? idx - 1 : idx + 1;
    }
    return idx;
  }

  function sliceJsonStringByBytes(baseKey, rawStr, gen, sliceBytes) {
    const slices = [];
    const probeKey = `${baseKey}_c999`;
    let pos = 0;

    while (pos < rawStr.length) {
      const minStep = (pos + 1 < rawStr.length && isHighSurrogate(rawStr.charCodeAt(pos)) && isLowSurrogate(rawStr.charCodeAt(pos + 1))) ? 2 : 1;
      let lo = pos + minStep;
      let hi = Math.min(rawStr.length, pos + sliceBytes);
      let best = lo;

      if (entryBytes(probeKey, { _c: 999, _gen: gen, _s: rawStr.slice(pos, hi) }) <= sliceBytes) {
        best = clampBoundary(rawStr, lo, hi);
      } else {
        while (lo <= hi) {
          const midRaw = Math.floor((lo + hi) / 2);
          const mid = clampBoundary(rawStr, pos + minStep, midRaw);
          const candidate = { _c: 999, _gen: gen, _s: rawStr.slice(pos, mid) };
          if (entryBytes(probeKey, candidate) <= sliceBytes) {
            best = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
      }

      if (best <= pos) {
        best = pos + minStep;
      }
      slices.push(rawStr.slice(pos, best));
      pos = best;
    }

    return slices.length > 0 ? slices : [""];
  }

  function toEntriesList(entriesMap) {
    if (!entriesMap) return [];
    if (entriesMap instanceof Map) {
      return Array.from(entriesMap.entries());
    }
    if (Array.isArray(entriesMap)) {
      return entriesMap.map((item) => Array.isArray(item) ? [item[0], item[1]] : [item.key, item.value]);
    }
    return Object.entries(entriesMap);
  }

  function chunkEntries(entriesMap, options = {}) {
    const maxRecordBytes = Number.isFinite(options.maxRecordBytes)
      ? options.maxRecordBytes
      : MAX_CHUNK_RECORD_BYTES;
    const sliceBytes = Number.isFinite(options.sliceBytes)
      ? options.sliceBytes
      : SLICE_BYTES;
    const out = {};

    for (const [key, value] of toEntriesList(entriesMap)) {
      if (!key) continue;
      if (entryBytes(key, value) <= maxRecordBytes) {
        out[key] = value;
        continue;
      }

      const rawStr = JSON.stringify(value) ?? "null";
      const genSource = (isPlainObject(value) && typeof value.cid === "string" && value.cid)
        || (typeof options.changeId === "string" && options.changeId)
        || randomGenId();
      const gen = String(genSource).slice(0, 8);
      const slices = sliceJsonStringByBytes(key, rawStr, gen, sliceBytes);

      if (slices.length === 1) {
        out[key] = value;
        continue;
      }

      out[key] = { _c: slices.length, _gen: gen, _s: slices[0] };
      for (let i = 1; i < slices.length; i++) {
        out[`${key}_c${i}`] = { _gen: gen, _s: slices[i] };
      }
    }

    return out;
  }

  function isChunkHeader(val) {
    return isPlainObject(val)
      && Number.isInteger(val._c)
      && val._c > 1
      && typeof val._gen === "string"
      && typeof val._s === "string";
  }

  function isContinuationChunk(val) {
    return isPlainObject(val)
      && val._c === undefined
      && typeof val._gen === "string"
      && typeof val._s === "string";
  }

  function reassembleChunks(rawSyncMap) {
    const source = rawSyncMap instanceof Map
      ? Object.fromEntries(rawSyncMap.entries())
      : (rawSyncMap || {});
    const records = {};
    const incompleteSet = new Set();
    const orphanBases = new Set();

    for (const [key, val] of Object.entries(source)) {
      const match = CHUNK_KEY_RE.exec(key);
      if (match && Number(match[2]) >= 1 && isContinuationChunk(val)) {
        const baseKey = match[1];
        if (!isChunkHeader(source[baseKey])) {
          orphanBases.add(baseKey);
        }
        continue;
      }

      if (isChunkHeader(val)) {
        const total = val._c;
        const gen = val._gen;
        let combined = val._s;
        let valid = true;

        for (let i = 1; i < total; i++) {
          const chunk = source[`${key}_c${i}`];
          if (!isContinuationChunk(chunk) || chunk._gen !== gen) {
            valid = false;
            break;
          }
          combined += chunk._s;
        }

        if (!valid) {
          incompleteSet.add(key);
          continue;
        }

        try {
          records[key] = JSON.parse(combined);
        } catch (_) {
          incompleteSet.add(key);
        }
        continue;
      }

      records[key] = val;
    }

    for (const baseKey of orphanBases) {
      if (!Object.prototype.hasOwnProperty.call(records, baseKey)) {
        incompleteSet.add(baseKey);
      }
    }

    return {
      records,
      incompleteKeys: Array.from(incompleteSet)
    };
  }

  function normalizeSubtaskItem(item) {
    if (!isPlainObject(item) || item.id == null || item.id === "") return null;
    const deletedMs = toTimestampMs(item.deletedAt);
    return {
      id: String(item.id),
      title: typeof item.title === "string" ? item.title : "",
      completed: Boolean(item.completed),
      updatedAt: toTimestampMs(item.updatedAt),
      deletedAt: deletedMs > 0 ? deletedMs : null
    };
  }

  function normalizeMilestoneItem(item) {
    if (!isPlainObject(item) || item.id == null || item.id === "") return null;
    const deletedMs = toTimestampMs(item.deletedAt);
    const rawWeight = Number(item.weight);
    return {
      id: String(item.id),
      title: typeof item.title === "string" ? item.title : "",
      completed: Boolean(item.completed),
      weight: Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : 1,
      updatedAt: toTimestampMs(item.updatedAt),
      deletedAt: deletedMs > 0 ? deletedMs : null
    };
  }

  function mergeVersionedItems(localList, remoteList, normalizeFn, options = {}) {
    const orderedIds = [];
    const byId = new Map();

    function consider(rawItem, isRemote) {
      const item = normalizeFn(rawItem);
      if (!item) return;
      const existing = byId.get(item.id);
      if (!existing) {
        orderedIds.push(item.id);
        byId.set(item.id, item);
        return;
      }

      const existingEff = Math.max(existing.updatedAt, existing.deletedAt || 0);
      const nextEff = Math.max(item.updatedAt, item.deletedAt || 0);
      if (nextEff > existingEff) {
        byId.set(item.id, item);
      } else if (nextEff === existingEff && isRemote) {
        const existingDel = existing.deletedAt || 0;
        const nextDel = item.deletedAt || 0;
        if (nextDel > existingDel) {
          byId.set(item.id, item);
        }
      }
    }

    if (Array.isArray(localList)) {
      for (let i = 0; i < localList.length; i++) consider(localList[i], false);
    }
    if (Array.isArray(remoteList)) {
      for (let i = 0; i < remoteList.length; i++) consider(remoteList[i], true);
    }

    const keepDeleted = Boolean(options.keepDeleted);
    const out = [];
    for (let i = 0; i < orderedIds.length; i++) {
      const item = byId.get(orderedIds[i]);
      const isDeleted = item.deletedAt !== null && item.deletedAt >= item.updatedAt;
      if (!keepDeleted && isDeleted) continue;
      out.push(item);
    }
    return out;
  }

  function mergeSubtasks(localList, remoteList, options = {}) {
    return mergeVersionedItems(localList, remoteList, normalizeSubtaskItem, options);
  }

  function mergeMilestones(localList, remoteList, options = {}) {
    return mergeVersionedItems(localList, remoteList, normalizeMilestoneItem, options);
  }

  function mergeFocusSessions(localList, remoteList) {
    const byId = new Map();

    function ingest(list) {
      if (!Array.isArray(list)) return;
      for (let i = 0; i < list.length; i++) {
        const raw = list[i];
        if (!isPlainObject(raw)) continue;
        const startTime = typeof raw.startTime === "string" || typeof raw.startTime === "number"
          ? raw.startTime
          : "";
        const duration = Number.isFinite(Number(raw.duration)) ? Number(raw.duration) : 0;
        const completionId = (typeof raw.completionId === "string" && raw.completionId.length > 0)
          ? raw.completionId
          : `legacy:${String(startTime)}:${duration}`;

        const normalized = {
          completionId,
          startTime,
          duration
        };
        const prev = byId.get(completionId);
        if (!prev || (duration > prev.duration && prev.duration === 0)) {
          byId.set(completionId, normalized);
        }
      }
    }

    ingest(localList);
    ingest(remoteList);

    return Array.from(byId.values()).sort((a, b) => {
      const ta = toTimestampMs(a.startTime);
      const tb = toTimestampMs(b.startTime);
      if (ta !== tb) return ta - tb;
      return String(a.completionId) > String(b.completionId) ? 1 : (String(a.completionId) < String(b.completionId) ? -1 : 0);
    });
  }

  function mergeHabitHistory(localHist, localFt, remoteHist, remoteFt) {
    const lHist = isPlainObject(localHist) ? localHist : {};
    const rHist = isPlainObject(remoteHist) ? remoteHist : {};
    const lFt = isPlainObject(localFt) ? localFt : {};
    const rFt = isPlainObject(remoteFt) ? remoteFt : {};

    const dates = new Set([
      ...Object.keys(lHist),
      ...Object.keys(rHist),
      ...Object.keys(lFt),
      ...Object.keys(rFt)
    ]);

    const history = {};
    const historyFt = {};

    for (const dateStr of dates) {
      const lStamp = parseStamp(lFt[dateStr]);
      const rStamp = parseStamp(rFt[dateStr]);
      const lVal = Boolean(lHist[dateStr]);
      const rVal = Boolean(rHist[dateStr]);

      if (lStamp || rStamp) {
        const cmp = compareStamps(rStamp, lStamp);
        if (cmp > 0) {
          if (rVal) history[dateStr] = true;
          historyFt[dateStr] = rStamp;
        } else {
          if (lVal) history[dateStr] = true;
          if (lStamp) historyFt[dateStr] = lStamp;
        }
      } else if (lVal || rVal) {
        history[dateStr] = true;
      }
    }

    return { history, historyFt };
  }

  function mergeXpBuckets(localBuckets, remoteBuckets) {
    const lMap = isPlainObject(localBuckets) ? localBuckets : {};
    const rMap = isPlainObject(remoteBuckets) ? remoteBuckets : {};
    const devices = new Set([...Object.keys(lMap), ...Object.keys(rMap)]);
    const merged = {};
    for (const dev of devices) {
      const lVal = Number(lMap[dev]);
      const rVal = Number(rMap[dev]);
      const best = Math.max(
        0,
        Number.isFinite(lVal) ? lVal : 0,
        Number.isFinite(rVal) ? rVal : 0
      );
      if (best > 0 || Object.prototype.hasOwnProperty.call(lMap, dev) || Object.prototype.hasOwnProperty.call(rMap, dev)) {
        merged[dev] = best;
      }
    }
    return merged;
  }

  function computeTotalXp(xpByDevice) {
    if (!isPlainObject(xpByDevice)) return 0;
    let total = 0;
    for (const val of Object.values(xpByDevice)) {
      const num = Number(val);
      if (Number.isFinite(num) && num > 0) {
        total += num;
      }
    }
    return Math.max(0, total);
  }

  function mergePreferences(localPrefs, remotePrefs, localFt, remoteFt, options = {}) {
    const lPrefs = isPlainObject(localPrefs) ? localPrefs : {};
    const rPrefs = isPlainObject(remotePrefs) ? remotePrefs : {};
    const lFtRaw = isPlainObject(localFt) ? localFt : (isPlainObject(lPrefs.ft) ? lPrefs.ft : {});
    const rFtRaw = isPlainObject(remoteFt) ? remoteFt : (isPlainObject(rPrefs.ft) ? rPrefs.ft : {});
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const shouldClamp = options.clampSkew !== false;

    const prefs = {};
    const ft = {};

    for (let i = 0; i < SYNCABLE_PREF_KEYS.length; i++) {
      const key = SYNCABLE_PREF_KEYS[i];
      const hasLocal = lPrefs[key] !== undefined;
      const hasRemote = rPrefs[key] !== undefined;
      const lStamp = parseStamp(lFtRaw[key]);
      const rawRStamp = parseStamp(rFtRaw[key]);
      const rStamp = (shouldClamp && rawRStamp) ? clampRemoteStamp(rawRStamp, nowMs, options.toleranceMs) : rawRStamp;

      if (key === "xp_by_device") {
        if (hasLocal || hasRemote) {
          prefs.xp_by_device = mergeXpBuckets(lPrefs.xp_by_device, rPrefs.xp_by_device);
        }
        const xpCmp = compareStamps(rStamp, lStamp);
        if (xpCmp > 0 && rStamp) ft.xp_by_device = rStamp;
        else if (lStamp) ft.xp_by_device = lStamp;
        else if (rStamp) ft.xp_by_device = rStamp;
        continue;
      }

      if (!hasLocal && !hasRemote) continue;

      const cmp = compareStamps(rStamp, lStamp);
      if (cmp > 0 || (cmp === 0 && !hasLocal && hasRemote)) {
        if (hasRemote) {
          prefs[key] = rPrefs[key];
          if (rStamp) ft[key] = rStamp;
        }
      } else if (hasLocal) {
        prefs[key] = lPrefs[key];
        if (lStamp) ft[key] = lStamp;
      } else if (hasRemote) {
        prefs[key] = rPrefs[key];
        if (rStamp) ft[key] = rStamp;
      }
    }

    return { prefs, ft };
  }

  function unwrapWireRecord(record) {
    if (record === null || record === undefined) return { data: null, ft: {}, del: null };
    if (isPlainObject(record) && Object.prototype.hasOwnProperty.call(record, "v")) {
      const del = record.del != null ? parseStamp(record.del) : null;
      if (record.v === null) {
        return { data: null, ft: isPlainObject(record.ft) ? record.ft : {}, del };
      }
      const data = isPlainObject(record.v) ? record.v : {};
      const ft = isPlainObject(record.ft) ? record.ft : (isPlainObject(data.ft) ? data.ft : {});
      return { data, ft, del };
    }
    if (isPlainObject(record)) {
      const del = record.deletedAt != null
        ? parseStamp(record.deletedAt) || (toTimestampMs(record.deletedAt) ? [toTimestampMs(record.deletedAt), ""] : null)
        : (record.del != null ? parseStamp(record.del) : null);
      const isTombstoneOnly = Boolean(del) && !record.title && !record.dateStr && record.v === undefined;
      return {
        data: isTombstoneOnly ? null : record,
        ft: isPlainObject(record.ft) ? record.ft : {},
        del
      };
    }
    return { data: null, ft: {}, del: null };
  }

  function getFieldStamp(record, ftObj, field, nowMs, shouldClamp, toleranceMs, isRemote) {
    let stamp = parseStamp(ftObj?.[field]);
    if (!stamp && record && record[field] !== undefined && Number.isFinite(record.updatedAt)) {
      stamp = [record.updatedAt, ""];
    }
    if (stamp && isRemote && shouldClamp) {
      return clampRemoteStamp(stamp, nowMs, toleranceMs);
    }
    return stamp;
  }

  function maxStampInRecord(record, ftObj, nowMs, shouldClamp, toleranceMs, isRemote) {
    let best = null;
    if (isPlainObject(ftObj)) {
      for (const raw of Object.values(ftObj)) {
        const s = isRemote && shouldClamp
          ? clampRemoteStamp(raw, nowMs, toleranceMs)
          : parseStamp(raw);
        if (s && compareStamps(s, best) > 0) best = s;
      }
    }
    if (record && Number.isFinite(record.updatedAt)) {
      const u = isRemote && shouldClamp
        ? clampRemoteStamp([record.updatedAt, ""], nowMs, toleranceMs)
        : [record.updatedAt, ""];
      if (compareStamps(u, best) > 0) best = u;
    }
    if (record && Array.isArray(record.subtasks)) {
      for (let i = 0; i < record.subtasks.length; i++) {
        const sub = record.subtasks[i];
        const ms = Math.max(toTimestampMs(sub?.updatedAt), toTimestampMs(sub?.deletedAt));
        if (ms > 0) {
          const s = isRemote && shouldClamp ? clampRemoteStamp([ms, ""], nowMs, toleranceMs) : [ms, ""];
          if (compareStamps(s, best) > 0) best = s;
        }
      }
    }
    if (record && Array.isArray(record.milestones)) {
      for (let i = 0; i < record.milestones.length; i++) {
        const m = record.milestones[i];
        const ms = Math.max(toTimestampMs(m?.updatedAt), toTimestampMs(m?.deletedAt));
        if (ms > 0) {
          const s = isRemote && shouldClamp ? clampRemoteStamp([ms, ""], nowMs, toleranceMs) : [ms, ""];
          if (compareStamps(s, best) > 0) best = s;
        }
      }
    }
    if (record && isPlainObject(record.historyFt)) {
      for (const raw of Object.values(record.historyFt)) {
        const s = isRemote && shouldClamp
          ? clampRemoteStamp(raw, nowMs, toleranceMs)
          : parseStamp(raw);
        if (s && compareStamps(s, best) > 0) best = s;
      }
    }
    return best;
  }

  function mergeEntity(entityType, localRecord, remoteRecord, options = {}) {
    if (entityType === "prefs" || entityType === "preferences") {
      const l = unwrapWireRecord(localRecord);
      const r = unwrapWireRecord(remoteRecord);
      return mergePreferences(l.data, r.data, l.ft, r.ft, options);
    }

    if (entityType === "general_focus") {
      const l = unwrapWireRecord(localRecord);
      const r = unwrapWireRecord(remoteRecord);
      return {
        focusSessions: mergeFocusSessions(l.data?.focusSessions, r.data?.focusSessions)
      };
    }

    const scalarFields = ENTITY_SCALAR_FIELDS[entityType];
    if (!scalarFields) {
      throw new Error(`Unsupported entityType in mergeEntity: ${String(entityType)}`);
    }

    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const shouldClamp = options.clampSkew !== false;
    const toleranceMs = options.toleranceMs;

    const l = unwrapWireRecord(localRecord);
    const r = unwrapWireRecord(remoteRecord);

    const localDel = options.localDeletedAt != null
      ? parseStamp(options.localDeletedAt) || (toTimestampMs(options.localDeletedAt) ? [toTimestampMs(options.localDeletedAt), ""] : null)
      : l.del;
    const rawRemoteDel = options.remoteDeletedAt != null
      ? parseStamp(options.remoteDeletedAt) || (toTimestampMs(options.remoteDeletedAt) ? [toTimestampMs(options.remoteDeletedAt), ""] : null)
      : r.del;
    const remoteDel = (shouldClamp && rawRemoteDel)
      ? clampRemoteStamp(rawRemoteDel, nowMs, toleranceMs)
      : rawRemoteDel;

    const maxDel = compareStamps(remoteDel, localDel) > 0 ? remoteDel : localDel;

    if (maxDel) {
      const lMax = l.data ? maxStampInRecord(l.data, l.ft, nowMs, shouldClamp, toleranceMs, false) : null;
      const rMax = r.data ? maxStampInRecord(r.data, r.ft, nowMs, shouldClamp, toleranceMs, true) : null;
      const lAliveAfterDel = Boolean(l.data) && compareStamps(lMax, maxDel) > 0;
      const rAliveAfterDel = Boolean(r.data) && compareStamps(rMax, maxDel) > 0;

      if (!lAliveAfterDel && !rAliveAfterDel) {
        if (options.envelope) {
          return {
            record: null,
            deleted: true,
            deletedAt: maxDel[0],
            deletedStamp: maxDel,
            resurrected: false
          };
        }
        return null;
      }

      if (!lAliveAfterDel) l.data = null;
      if (!rAliveAfterDel) r.data = null;
    }

    if (!l.data && !r.data) {
      return options.envelope
        ? { record: null, deleted: false, deletedAt: null, deletedStamp: null, resurrected: false }
        : null;
    }

    const merged = {};
    const mergedFt = {};
    let maxFieldMs = 0;

    for (let i = 0; i < scalarFields.length; i++) {
      const field = scalarFields[i];
      const lHas = Boolean(l.data) && l.data[field] !== undefined;
      const rHas = Boolean(r.data) && r.data[field] !== undefined;
      if (!lHas && !rHas) continue;

      const lStamp = getFieldStamp(l.data, l.ft, field, nowMs, shouldClamp, toleranceMs, false);
      const rStamp = getFieldStamp(r.data, r.ft, field, nowMs, shouldClamp, toleranceMs, true);
      const cmp = compareStamps(rStamp, lStamp);

      if (cmp > 0 || (cmp === 0 && !lHas && rHas)) {
        merged[field] = r.data[field];
        if (rStamp) {
          mergedFt[field] = rStamp;
          if (rStamp[0] > maxFieldMs) maxFieldMs = rStamp[0];
        }
      } else if (lHas) {
        merged[field] = l.data[field];
        if (lStamp) {
          mergedFt[field] = lStamp;
          if (lStamp[0] > maxFieldMs) maxFieldMs = lStamp[0];
        }
      } else if (rHas) {
        merged[field] = r.data[field];
        if (rStamp) {
          mergedFt[field] = rStamp;
          if (rStamp[0] > maxFieldMs) maxFieldMs = rStamp[0];
        }
      }
    }

    if (entityType === "task") {
      merged.subtasks = mergeSubtasks(l.data?.subtasks, r.data?.subtasks, options);
      merged.focusSessions = mergeFocusSessions(l.data?.focusSessions, r.data?.focusSessions);
      const subStamp = compareStamps(
        getFieldStamp(r.data, r.ft, "subtasks", nowMs, shouldClamp, toleranceMs, true),
        getFieldStamp(l.data, l.ft, "subtasks", nowMs, shouldClamp, toleranceMs, false)
      ) > 0
        ? getFieldStamp(r.data, r.ft, "subtasks", nowMs, shouldClamp, toleranceMs, true)
        : getFieldStamp(l.data, l.ft, "subtasks", nowMs, shouldClamp, toleranceMs, false);
      if (subStamp) mergedFt.subtasks = subStamp;
    } else if (entityType === "goal") {
      merged.milestones = mergeMilestones(l.data?.milestones, r.data?.milestones, options);
      const msStamp = compareStamps(
        getFieldStamp(r.data, r.ft, "milestones", nowMs, shouldClamp, toleranceMs, true),
        getFieldStamp(l.data, l.ft, "milestones", nowMs, shouldClamp, toleranceMs, false)
      ) > 0
        ? getFieldStamp(r.data, r.ft, "milestones", nowMs, shouldClamp, toleranceMs, true)
        : getFieldStamp(l.data, l.ft, "milestones", nowMs, shouldClamp, toleranceMs, false);
      if (msStamp) mergedFt.milestones = msStamp;
      if (!merged.id && merged.syncId) {
        merged.id = merged.syncId;
      }
    } else if (entityType === "habit") {
      const histResult = mergeHabitHistory(
        l.data?.history,
        l.data?.historyFt,
        r.data?.history,
        r.data?.historyFt
      );
      merged.history = histResult.history;
      merged.historyFt = histResult.historyFt;
      for (const s of Object.values(histResult.historyFt)) {
        if (Array.isArray(s) && s[0] > maxFieldMs) maxFieldMs = s[0];
      }
    } else if (entityType === "journal") {
      if (!merged.syncId && merged.dateStr) {
        merged.syncId = merged.dateStr;
      }
    }

    const lUpd = l.data ? toTimestampMs(l.data.updatedAt) : 0;
    const rawRUpd = r.data ? toTimestampMs(r.data.updatedAt) : 0;
    const rUpd = shouldClamp && isClockSkewed(rawRUpd, nowMs, toleranceMs) ? nowMs : rawRUpd;
    merged.updatedAt = Math.max(lUpd, rUpd, maxFieldMs);
    merged.ft = mergedFt;

    if (options.envelope) {
      return {
        record: merged,
        deleted: false,
        deletedAt: null,
        deletedStamp: null,
        resurrected: Boolean(maxDel)
      };
    }
    return merged;
  }

  function classifyCandidate(rawEntry) {
    const entry = Array.isArray(rawEntry)
      ? { key: rawEntry[0], value: rawEntry[1] }
      : (isPlainObject(rawEntry) ? rawEntry : {});
    const key = String(entry.key || "");
    const value = entry.value;
    const inner = isPlainObject(value) && isPlainObject(value.v) ? value.v : value;

    const isTombstone = entry.isTombstone === true
      || (isPlainObject(value) && (value.v === null || value.del != null || value.deletedAt != null) && !inner?.title && !inner?.dateStr);

    let tier = 3;
    let subRank = 0;

    if (Number.isFinite(entry.priority)) {
      tier = entry.priority;
    } else if (key === KEY_PREFIXES.manifest) {
      tier = 1;
      subRank = 0;
    } else if (key === KEY_PREFIXES.prefs) {
      tier = 1;
      subRank = 1;
    } else if (key === KEY_PREFIXES.general_focus) {
      tier = 1;
      subRank = 2;
    } else if (isTombstone) {
      tier = 4;
    } else if (key.startsWith(KEY_PREFIXES.task)) {
      const completed = entry.completed !== undefined
        ? Boolean(entry.completed)
        : Boolean(inner?.completed);
      tier = completed ? 6 : 2;
    } else if (
      key.startsWith(KEY_PREFIXES.goal)
      || key.startsWith(KEY_PREFIXES.habit)
      || key.startsWith(KEY_PREFIXES.routine)
    ) {
      tier = 3;
    } else if (key.startsWith(KEY_PREFIXES.journal)) {
      tier = 5;
    }

    const dueDate = typeof (entry.dueDate ?? inner?.dueDate) === "string" ? (entry.dueDate ?? inner.dueDate) : "";
    const completedDate = typeof (entry.completedDate ?? inner?.completedDate) === "string"
      ? (entry.completedDate ?? inner.completedDate)
      : "";
    const updatedAt = toTimestampMs(entry.updatedAt ?? inner?.updatedAt ?? value?.del ?? value?.deletedAt);
    const isActivePriority = entry.isActive !== undefined ? Boolean(entry.isActive) : tier <= 4;

    return {
      key,
      value,
      tier,
      subRank,
      dueDate,
      completedDate,
      updatedAt,
      isActivePriority
    };
  }

  function compareCandidates(a, b) {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier === 1 && a.subRank !== b.subRank) return a.subRank - b.subRank;

    if (a.tier === 2) {
      // Active tasks: dated tasks first (most recent / urgent dueDate), then updatedAt desc.
      if (a.dueDate !== b.dueDate) {
        if (!a.dueDate) return 1;
        if (!b.dueDate) return -1;
        return b.dueDate > a.dueDate ? 1 : -1;
      }
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    } else if (a.tier === 5) {
      // Journal entries: newest date key first.
      if (a.key !== b.key) return b.key > a.key ? 1 : -1;
    } else if (a.tier === 6) {
      // Completed tasks: newest completedDate (or updatedAt) first.
      if (a.completedDate !== b.completedDate) {
        return b.completedDate > a.completedDate ? 1 : -1;
      }
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    } else if (a.updatedAt !== b.updatedAt) {
      return b.updatedAt - a.updatedAt;
    }

    return a.key > b.key ? 1 : (a.key < b.key ? -1 : 0);
  }

  function packForSyncBudget(candidateEntries, options = {}) {
    const budget = Number.isFinite(options.budget) ? options.budget : SYNC_BUDGET;
    const maxItems = Number.isFinite(options.maxItems) ? options.maxItems : MAX_ITEMS;
    const shouldChunk = options.chunk !== false;

    let rawList;
    if (Array.isArray(candidateEntries)) {
      rawList = candidateEntries;
    } else if (candidateEntries instanceof Map) {
      rawList = Array.from(candidateEntries.entries());
    } else if (isPlainObject(candidateEntries)) {
      rawList = Object.entries(candidateEntries);
    } else {
      rawList = [];
    }

    const candidates = rawList
      .map(classifyCandidate)
      .filter((c) => c.key.length > 0)
      .sort(compareCandidates);

    const packedMap = {};
    const evictedKeys = [];
    let skippedActiveCount = 0;
    let totalBytes = 0;
    let itemCount = 0;
    let quotaExceeded = false;

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const pieces = shouldChunk
        ? chunkEntries({ [candidate.key]: candidate.value }, options)
        : { [candidate.key]: candidate.value };

      const pieceEntries = Object.entries(pieces);
      let pieceBytes = 0;
      for (let j = 0; j < pieceEntries.length; j++) {
        pieceBytes += entryBytes(pieceEntries[j][0], pieceEntries[j][1]);
      }

      const fitsBudget = totalBytes + pieceBytes <= budget;
      const fitsCount = itemCount + pieceEntries.length <= maxItems;

      if (fitsBudget && fitsCount) {
        for (let j = 0; j < pieceEntries.length; j++) {
          packedMap[pieceEntries[j][0]] = pieceEntries[j][1];
        }
        totalBytes += pieceBytes;
        itemCount += pieceEntries.length;
      } else {
        evictedKeys.push(candidate.key);
        if (candidate.isActivePriority) {
          skippedActiveCount += 1;
          quotaExceeded = true;
        }
      }
    }

    return {
      packedMap,
      evictedKeys,
      skippedActiveCount,
      totalBytes,
      itemCount,
      quotaExceeded
    };
  }

  function isTombstoneExpired(deletedAt, nowMs = Date.now()) {
    const delMs = Array.isArray(deletedAt) ? Number(deletedAt[0]) : toTimestampMs(deletedAt);
    if (!Number.isFinite(delMs) || delMs <= 0) return false;
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    return now - delMs > TOMBSTONE_TTL_MS;
  }

  return Object.freeze({
    SYNC_BUDGET,
    MAX_CHUNK_RECORD_BYTES,
    SLICE_BYTES,
    MAX_ITEMS,
    TOMBSTONE_TTL_MS,
    JOURNAL_WINDOW_DAYS,
    DEFAULT_COMPLETED_WINDOW_DAYS,
    CLOCK_SKEW_TOLERANCE_MS,
    COMPRESSION_THRESHOLD_BYTES,
    KEY_PREFIXES,
    SYNCABLE_PREF_KEYS,
    ENTITY_SCALAR_FIELDS,
    nextHlc,
    makeStamp,
    compareStamps,
    isClockSkewed,
    deriveRecurringSyncId,
    compressPayload,
    decompressPayload,
    entryBytes,
    chunkEntries,
    reassembleChunks,
    mergeEntity,
    mergeSubtasks,
    mergeMilestones,
    mergeFocusSessions,
    mergeHabitHistory,
    mergePreferences,
    computeTotalXp,
    packForSyncBudget,
    isTombstoneExpired
  });
});
