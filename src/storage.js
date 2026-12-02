import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const FALLBACK_TIMINGS = {
  defaultPreset: 'fast',
  maxConcurrency: 3,
  presets: {
    turbo: {
      label: 'Турбо (макс. скорость)',
      minDelaySec: 4,
      maxDelaySec: 10,
      watchMinSec: 1,
      watchMaxSec: 3,
      hourlyLimit: 35,
      dailyLimit: 120,
    },
    fast: {
      label: 'Быстрый (уменьшенные тайминги)',
      minDelaySec: 8,
      maxDelaySec: 18,
      watchMinSec: 2,
      watchMaxSec: 4,
      hourlyLimit: 25,
      dailyLimit: 100,
    },
    standard: {
      label: 'Стандартный',
      minDelaySec: 55,
      maxDelaySec: 120,
      watchMinSec: 6,
      watchMaxSec: 12,
      hourlyLimit: 15,
      dailyLimit: 60,
    },
    conservative: {
      label: 'Осторожный (новые аккаунты)',
      minDelaySec: 120,
      maxDelaySec: 240,
      watchMinSec: 8,
      watchMaxSec: 16,
      hourlyLimit: 5,
      dailyLimit: 20,
    },
  },
  errorCooldownMin: 20,
};

export function getTimingsConfigPath() {
  return process.env.TIKTOK_TIMINGS_FILE
    ? path.resolve(process.env.TIKTOK_TIMINGS_FILE)
    : path.join(path.resolve(process.cwd()), 'config', 'timings.json');
}

export function loadTimingsConfig() {
  const cfgPath = getTimingsConfigPath();
  let parsed = null;
  if (fs.existsSync(cfgPath)) {
    try {
      parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {
      parsed = null;
    }
  }
  const presets = {};
  const sourcePresets = { ...FALLBACK_TIMINGS.presets, ...(parsed?.presets || {}) };
  for (const [key, val] of Object.entries(sourcePresets)) {
    if (!val || typeof val !== 'object') continue;
    presets[key] = {
      preset: key,
      label: String(val.label || key),
      minDelaySec: Math.max(1, Number(val.minDelaySec) || 15),
      maxDelaySec: Math.max(1, Number(val.maxDelaySec) || 35),
      watchMinSec: Math.max(1, Number(val.watchMinSec) || 3),
      watchMaxSec: Math.max(1, Number(val.watchMaxSec) || 6),
      hourlyLimit: Math.max(1, Number(val.hourlyLimit) || 25),
      dailyLimit: Math.max(1, Number(val.dailyLimit) || 100),
    };
  }
  const defaultPreset = presets[parsed?.defaultPreset]
    ? parsed.defaultPreset
    : presets.fast
    ? 'fast'
    : Object.keys(presets)[0];
  return {
    defaultPreset,
    maxConcurrency: Math.max(
      1,
      Math.min(8, Number(parsed?.maxConcurrency) || FALLBACK_TIMINGS.maxConcurrency)
    ),
    presets,
    errorCooldownMin: Math.max(
      1,
      Number(parsed?.errorCooldownMin) || FALLBACK_TIMINGS.errorCooldownMin
    ),
  };
}

export const SAFETY_PRESETS = loadTimingsConfig().presets;

export function getDefaultSettings() {
  const cfg = loadTimingsConfig();
  const base = cfg.presets[cfg.defaultPreset] || cfg.presets.fast;
  return {
    ...base,
    maxConcurrency: cfg.maxConcurrency || 3,
    browserEngine: 'camoufox',
    dedupMode: 'global',
    headless: false,
    errorCooldownMin: cfg.errorCooldownMin,
    defaultProxy: '',
  };
}

export const DEFAULT_SETTINGS = getDefaultSettings();

function getPaths() {
  const dataDir = process.env.TIKTOK_DATA_DIR
    ? path.resolve(process.env.TIKTOK_DATA_DIR)
    : path.join(path.resolve(process.cwd()), 'data');
  return {
    dataDir,
    profilesDir: path.join(dataDir, 'profiles'),
    stateFile: path.join(dataDir, 'state.json'),
    historyFile: path.join(dataDir, 'history.json'),
  };
}

function defaultAccountStats() {
  return {
    hourlyCount: 0,
    hourlyWindowStart: null,
    dailyCount: 0,
    dailyDate: null,
    totalPosted: 0,
    totalFailed: 0,
  };
}

function defaultState() {
  return {
    accounts: [],
    comments: [],
    targets: [],
    settings: getDefaultSettings(),
    logs: [],
  };
}

export function ensureDirs() {
  const { dataDir, profilesDir } = getPaths();
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(profilesDir, { recursive: true });
}

export function getProfileDir(accountId) {
  ensureDirs();
  const { profilesDir } = getPaths();
  const dir = path.join(profilesDir, accountId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getCamoufoxProfileDir(accountId) {
  ensureDirs();
  const { dataDir } = getPaths();
  const dir = path.join(dataDir, 'profiles_camoufox', accountId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getStorageStatePath(accountId) {
  return path.join(getProfileDir(accountId), 'storageState.json');
}

export function extractVideoId(urlOrId) {
  if (!urlOrId) return null;
  const s = String(urlOrId).trim();
  if (/^\d{10,25}$/.test(s)) return s;
  const m = s.match(/\/video\/(\d{10,25})/);
  return m ? m[1] : null;
}

function normalizeAccount(acc) {
  return {
    id: acc.id,
    label: String(acc.label || ''),
    proxy: String(acc.proxy || ''),
    noProxy: Boolean(acc.noProxy),
    status: acc.status || 'needs_login',
    handle: acc.handle || '',
    nickname: acc.nickname || '',
    cooldownUntil: acc.cooldownUntil || null,
    lastVerifiedAt: acc.lastVerifiedAt || null,
    createdAt: acc.createdAt || new Date().toISOString(),
    stats: { ...defaultAccountStats(), ...(acc.stats || {}) },
  };
}

function normalizeTarget(t) {
  const type = ['video', 'hashtag', 'search'].includes(t.type) ? t.type : 'video';
  let value = String(t.value || t.url || '').trim();
  if (type === 'hashtag') {
    value = value.replace(/^#+/, '').trim();
  }
  return {
    id: t.id || newId('tgt'),
    type,
    value,
    maxVideos: Math.max(1, Math.min(100, Number(t.maxVideos) || 10)),
    strictMatch: t.strictMatch !== undefined ? Boolean(t.strictMatch) : type !== 'video',
    enabled: t.enabled !== undefined ? Boolean(t.enabled) : true,
    createdAt: t.createdAt || new Date().toISOString(),
  };
}

export function loadState() {
  ensureDirs();
  const { stateFile } = getPaths();
  if (!fs.existsSync(stateFile)) {
    const initial = defaultState();
    saveState(initial);
    return initial;
  }

  try {
    const raw = fs.readFileSync(stateFile, 'utf8');
    const parsed = JSON.parse(raw);

    let targets = Array.isArray(parsed.targets) ? parsed.targets.map(normalizeTarget) : [];
    if (targets.length === 0 && Array.isArray(parsed.videos) && parsed.videos.length > 0) {
      targets = parsed.videos.map((v) =>
        normalizeTarget({ id: v.id, type: 'video', value: v.url, enabled: true })
      );
    }

    return {
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts.map(normalizeAccount) : [],
      comments: Array.isArray(parsed.comments) ? parsed.comments : [],
      targets,
      settings: { ...getDefaultSettings(), ...(parsed.settings || {}) },
      logs: Array.isArray(parsed.logs) ? parsed.logs : [],
    };
  } catch {
    return defaultState();
  }
}

export function saveState(state) {
  ensureDirs();
  const { stateFile } = getPaths();
  const tmp = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, stateFile);
}

export function loadHistory() {
  ensureDirs();
  const { historyFile } = getPaths();
  if (!fs.existsSync(historyFile)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveHistory(entries) {
  ensureDirs();
  const { historyFile } = getPaths();
  const tmp = `${historyFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), 'utf8');
  fs.renameSync(tmp, historyFile);
}

export function appendHistory(entry) {
  const history = loadHistory();
  const videoId = entry.videoId || extractVideoId(entry.url);
  const record = {
    id: newId('hist'),
    videoId,
    url: entry.url,
    accountId: entry.accountId,
    accountLabel: entry.accountLabel || '',
    accountHandle: entry.accountHandle || '',
    commentId: entry.commentId || null,
    text: entry.text,
    sourceType: entry.sourceType || 'video',
    sourceValue: entry.sourceValue || '',
    ts: new Date().toISOString(),
  };
  history.unshift(record);
  if (history.length > 5000) history.length = 5000;
  saveHistory(history);
  return record;
}

export function isVideoCommented(videoUrlOrId, accountId, dedupMode = 'global', historyOverride = null) {
  const history = historyOverride || loadHistory();
  const vid = extractVideoId(videoUrlOrId);
  return history.some((h) => {
    const sameVideo = vid ? h.videoId === vid : h.url === videoUrlOrId;
    if (!sameVideo) return false;
    if (dedupMode === 'per_account') {
      return h.accountId === accountId;
    }
    return true;
  });
}

export function newId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

export function appendLog(level, message, meta = null) {
  const state = loadState();
  const entry = {
    id: newId('log'),
    ts: new Date().toISOString(),
    level,
    message,
    meta,
  };
  state.logs.unshift(entry);
  if (state.logs.length > 300) {
    state.logs = state.logs.slice(0, 300);
  }
  saveState(state);
  return entry;
}
