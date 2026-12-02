export function expandSpintax(template, rng = Math.random) {
  let result = String(template || '');
  const pattern = /\{([^{}]+)\}/;
  let guard = 0;
  while (pattern.test(result) && guard < 100) {
    result = result.replace(pattern, (_, group) => {
      const options = group.split('|');
      const idx = Math.floor(rng() * options.length);
      return options[idx] ?? '';
    });
    guard++;
  }
  return result.replace(/\s{2,}/g, ' ').trim();
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchesTargetFilter(target, videoMeta = {}) {
  if (!target || target.type === 'video' || !target.strictMatch) {
    return { ok: true, reason: 'no_filter' };
  }

  const desc = String(videoMeta.desc || '');
  const hashtags = Array.isArray(videoMeta.hashtags)
    ? videoMeta.hashtags.map((h) => String(h).replace(/^#+/, '').toLowerCase()).filter(Boolean)
    : [];

  if (target.type === 'hashtag') {
    const cleanTag = String(target.value || '').replace(/^#+/, '').trim().toLowerCase();
    if (!cleanTag) return { ok: true, reason: 'empty_tag' };

    const inList = hashtags.includes(cleanTag);
    const hashRegex = new RegExp(`(^|\\s)#${escapeRegExp(cleanTag)}(?![\\p{L}\\p{N}_])`, 'iu');
    const inDesc = hashRegex.test(desc) || desc.toLowerCase().includes(`#${cleanTag}`);

    if (inList || inDesc) {
      return { ok: true, reason: inList ? 'matched_challenge_list' : 'matched_desc_hashtag' };
    }
    return {
      ok: false,
      reason: `Hashtag #${cleanTag} not found in video metadata/description`,
    };
  }

  if (target.type === 'search') {
    const query = String(target.value || '').trim().toLowerCase();
    if (!query) return { ok: true, reason: 'empty_query' };

    const haystack = `${desc} ${hashtags.map((h) => `#${h}`).join(' ')}`.toLowerCase();
    const tokens = query.split(/\s+/).filter(Boolean);
    const missing = tokens.filter((t) => !haystack.includes(t));
    if (missing.length === 0) {
      return { ok: true, reason: 'matched_search_tokens' };
    }
    return {
      ok: false,
      reason: `Search tokens missing (${missing.join(', ')}) in video metadata`,
    };
  }

  return { ok: true, reason: 'unknown_type' };
}

export function refreshAccountWindows(account, nowMs = Date.now()) {
  if (!account.stats) {
    account.stats = {
      hourlyCount: 0,
      hourlyWindowStart: null,
      dailyCount: 0,
      dailyDate: null,
      totalPosted: 0,
      totalFailed: 0,
    };
  }

  const today = new Date(nowMs).toISOString().slice(0, 10);
  if (account.stats.dailyDate !== today) {
    account.stats.dailyDate = today;
    account.stats.dailyCount = 0;
  }

  const winStart = account.stats.hourlyWindowStart
    ? Date.parse(account.stats.hourlyWindowStart)
    : 0;
  if (!winStart || nowMs - winStart >= 3600_000) {
    account.stats.hourlyWindowStart = new Date(nowMs).toISOString();
    account.stats.hourlyCount = 0;
  }

  if (account.status === 'cooldown' && account.cooldownUntil) {
    const until = Date.parse(account.cooldownUntil);
    if (!Number.isFinite(until) || until <= nowMs) {
      account.status = 'ready';
      account.cooldownUntil = null;
    }
  }

  return account;
}

export function pickNextAccount(accounts, settings, nowMs = Date.now(), nextAllowedMap = new Map()) {
  const hourlyLimit = Math.max(1, Number(settings.hourlyLimit) || 15);
  const dailyLimit = Math.max(1, Number(settings.dailyLimit) || 60);

  const eligible = [];
  let earliestWaitMs = null;

  for (const acc of accounts) {
    refreshAccountWindows(acc, nowMs);

    if (acc.status === 'cooldown' && acc.cooldownUntil) {
      const wait = Date.parse(acc.cooldownUntil) - nowMs;
      if (wait > 0) {
        earliestWaitMs = earliestWaitMs === null ? wait : Math.min(earliestWaitMs, wait);
      }
      continue;
    }

    if (acc.status !== 'ready') continue;
    if (acc.stats.dailyCount >= dailyLimit) continue;

    if (acc.stats.hourlyCount >= hourlyLimit) {
      const winReset = Date.parse(acc.stats.hourlyWindowStart) + 3600_000 - nowMs;
      if (winReset > 0) {
        earliestWaitMs = earliestWaitMs === null ? winReset : Math.min(earliestWaitMs, winReset);
      }
      continue;
    }

    const nextAllowed = nextAllowedMap.get(acc.id) || 0;
    if (nextAllowed > nowMs) {
      const wait = nextAllowed - nowMs;
      earliestWaitMs = earliestWaitMs === null ? wait : Math.min(earliestWaitMs, wait);
      continue;
    }

    eligible.push(acc);
  }

  if (eligible.length > 0) {
    eligible.sort((a, b) => {
      if (a.stats.hourlyCount !== b.stats.hourlyCount) {
        return a.stats.hourlyCount - b.stats.hourlyCount;
      }
      return (nextAllowedMap.get(a.id) || 0) - (nextAllowedMap.get(b.id) || 0);
    });
    return { account: eligible[0], waitMs: 0, reason: 'ok' };
  }

  if (earliestWaitMs !== null) {
    return { account: null, waitMs: earliestWaitMs, reason: 'COOLDOWN_WAIT' };
  }

  return { account: null, waitMs: null, reason: 'NO_ELIGIBLE_ACCOUNTS' };
}

export function recordAccountOutcome(account, ok, info = {}, settings = {}, nowMs = Date.now()) {
  refreshAccountWindows(account, nowMs);
  if (ok) {
    account.stats.hourlyCount += 1;
    account.stats.dailyCount += 1;
    account.stats.totalPosted += 1;
    return account;
  }

  account.stats.totalFailed += 1;
  const reason = info.reason || '';
  if (reason === 'CAPTCHA_DETECTED') {
    account.status = 'captcha_paused';
  } else if (reason === 'NOT_LOGGED_IN' || reason === 'LOGIN_MODAL') {
    account.status = 'expired';
  } else if (reason === 'API_ERROR' || reason === 'RATE_LIMIT') {
    const mins = Math.max(1, Number(settings.errorCooldownMin) || 30);
    account.status = 'cooldown';
    account.cooldownUntil = new Date(nowMs + mins * 60_000).toISOString();
  }
  return account;
}

export function computeRandomDelayMs(minSec, maxSec, rng = Math.random) {
  const min = Math.max(1, Number(minSec) || 1);
  const max = Math.max(min, Number(maxSec) || min);
  return Math.round((min + rng() * (max - min)) * 1000);
}
