import fs from 'node:fs';
import {
  getProfileDir,
  getCamoufoxProfileDir,
  getStorageStatePath,
  extractVideoId,
  loadState,
} from './storage.js';
import { matchesTargetFilter, computeRandomDelayMs } from './scheduler.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function loadPlaywright() {
  try {
    const pr = await import('patchright');
    return { chromium: pr.chromium, isPatchright: true };
  } catch {
    // Fallback to standard playwright
  }
  try {
    const pw = await import('playwright');
    return { chromium: pw.chromium, isPatchright: false };
  } catch (err) {
    throw new Error(
      `Playwright/Patchright is not installed. Run "npm.cmd install" and "npx.cmd playwright install chromium". (${err.message})`
    );
  }
}

export function parseProxy(proxyStr) {
  if (!proxyStr || !proxyStr.trim()) return undefined;
  const raw = proxyStr.trim();
  try {
    const u = new URL(raw.includes('://') ? raw : `http://${raw}`);
    const proxy = { server: `${u.protocol}//${u.hostname}:${u.port || 80}` };
    if (u.username) proxy.username = decodeURIComponent(u.username);
    if (u.password) proxy.password = decodeURIComponent(u.password);
    return proxy;
  } catch {
    return { server: raw };
  }
}

export function parseCookiesInput(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) throw new Error('Cookies input is empty');

  // 1. JSON array (Cookie-Editor / Playwright format)
  if (raw.startsWith('[') || raw.startsWith('{')) {
    let parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) && Array.isArray(parsed.cookies)) {
      parsed = parsed.cookies;
    }
    if (!Array.isArray(parsed)) {
      throw new Error('JSON must be an array of cookies (or { cookies: [...] })');
    }
    return parsed
      .filter((c) => c && c.name && c.value !== undefined)
      .map((c) => ({
        name: String(c.name),
        value: String(c.value),
        domain: c.domain || '.tiktok.com',
        path: c.path || '/',
        httpOnly: Boolean(c.httpOnly),
        secure: c.secure !== undefined ? Boolean(c.secure) : true,
        sameSite:
          c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None'
            ? c.sameSite
            : 'Lax',
        ...(typeof c.expirationDate === 'number'
          ? { expires: c.expirationDate }
          : typeof c.expires === 'number'
          ? { expires: c.expires }
          : {}),
      }));
  }

  // 2. Raw HTTP Cookie header: "Cookie: sessionid=...; ttwid=..." or "sessionid=...; ttwid=..."
  if (raw.includes('=')) {
    const cleaned = raw.replace(/^cookie:\s*/i, '');
    const pairs = cleaned
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean);
    const out = [];
    for (const pair of pairs) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = pair.slice(0, eqIdx).trim();
      const value = pair.slice(eqIdx + 1).trim();
      if (!name) continue;
      out.push({
        name,
        value,
        domain: '.tiktok.com',
        path: '/',
        httpOnly: name === 'sessionid' || name === 'sid_tt',
        secure: true,
        sameSite: 'Lax',
      });
    }
    if (out.length === 0) throw new Error('No valid key=value pairs found in Cookie string');
    return out;
  }

  // 3. Bare sessionid token
  return [
    {
      name: 'sessionid',
      value: raw,
      domain: '.tiktok.com',
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    },
  ];
}

export function extractItemsFromApiPayload(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const rawList = [];

  if (Array.isArray(payload.itemList)) {
    rawList.push(...payload.itemList);
  }
  if (Array.isArray(payload.item_list)) {
    rawList.push(...payload.item_list);
  }
  if (Array.isArray(payload.data)) {
    for (const entry of payload.data) {
      if (entry?.item) rawList.push(entry.item);
      else if (entry?.item_info) rawList.push(entry.item_info);
      else if (entry?.id && (entry?.author || entry?.desc !== undefined)) rawList.push(entry);
    }
  }

  const normalized = [];
  const seen = new Set();

  for (const item of rawList) {
    if (!item || !item.id) continue;
    const videoId = String(item.id);
    if (seen.has(videoId)) continue;
    seen.add(videoId);

    const uniqueId = item.author?.uniqueId || item.author?.unique_id || '';
    const url = uniqueId
      ? `https://www.tiktok.com/@${uniqueId}/video/${videoId}`
      : `https://www.tiktok.com/@user/video/${videoId}`;

    const hashtags = [];
    if (Array.isArray(item.challenges)) {
      for (const ch of item.challenges) {
        if (ch?.title) hashtags.push(String(ch.title));
      }
    }
    if (Array.isArray(item.textExtra)) {
      for (const te of item.textExtra) {
        if (te?.hashtagName) hashtags.push(String(te.hashtagName));
      }
    }

    normalized.push({
      videoId,
      url,
      author: uniqueId,
      desc: String(item.desc || ''),
      hashtags: [...new Set(hashtags)],
      commentCount: Number(item.stats?.commentCount ?? item.statistics?.comment_count ?? 0),
      diggCount: Number(item.stats?.diggCount ?? item.statistics?.digg_count ?? 0),
      commentsEnabled: item.itemCommentStatus === undefined ? true : item.itemCommentStatus === 0,
      hasMetadata: true,
    });
  }

  return normalized;
}

async function syncStorageCookiesIfNeeded(context, accountId) {
  const existing = await context.cookies('https://www.tiktok.com').catch(() => []);
  const hasSession = existing.some(
    (c) => (c.name === 'sessionid' || c.name === 'sid_tt') && Boolean(c.value)
  );
  if (hasSession) return;

  const statePath = getStorageStatePath(accountId);
  if (!fs.existsSync(statePath)) return;

  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!Array.isArray(raw?.cookies) || raw.cookies.length === 0) return;

    const cleaned = raw.cookies
      .filter((c) => c && c.name && c.value !== undefined && c.domain)
      .map((c) => ({
        name: String(c.name),
        value: String(c.value),
        domain: String(c.domain),
        path: String(c.path || '/'),
        httpOnly: Boolean(c.httpOnly),
        secure: Boolean(c.secure),
        sameSite:
          c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None'
            ? c.sameSite
            : 'Lax',
        ...(typeof c.expires === 'number' && c.expires > 0 ? { expires: c.expires } : {}),
      }));

    if (cleaned.length > 0) {
      await context.addCookies(cleaned).catch(async () => {
        for (const cookie of cleaned) {
          await context.addCookies([cookie]).catch(() => {});
        }
      });
    }
  } catch {
    // ignore corrupt storageState
  }
}

async function launchAccountContext(
  account,
  { headless = false, defaultProxy = '', browserEngine = null } = {}
) {
  const settings = loadState().settings || {};
  const engine = browserEngine || settings.browserEngine || 'camoufox';
  const proxy = account.noProxy
    ? undefined
    : parseProxy(account.proxy || defaultProxy || settings.defaultProxy);

  if (engine === 'camoufox') {
    try {
      const { Camoufox } = await import('camoufox');
      const foxDir = getCamoufoxProfileDir(account.id);
      const context = await Camoufox({
        persistent_context: true,
        user_data_dir: foxDir,
        headless,
        os: 'windows',
        locale: 'ru-RU',
        humanize: 0.5,
        canvas_noise: false,
        ...(proxy ? { proxy } : {}),
      });
      await syncStorageCookiesIfNeeded(context, account.id);
      return context;
    } catch (err) {
      console.warn(`[Camoufox fallback -> Chrome]: ${err.message}`);
    }
  }

  const { chromium, isPatchright } = await loadPlaywright();
  const profileDir = getProfileDir(account.id);

  let context;
  try {
    // Patchright best practice: real Chrome, viewport: null, no custom UA or --no-sandbox flags
    context = await chromium.launchPersistentContext(profileDir, {
      headless,
      channel: 'chrome',
      viewport: null,
      locale: 'ru-RU',
      proxy,
    });
  } catch {
    context = await chromium.launchPersistentContext(profileDir, {
      headless,
      viewport: null,
      userAgent: USER_AGENT,
      locale: 'ru-RU',
      proxy,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        '--disable-dev-shm-usage',
      ],
    });
  }

  // Only inject webdriver shim for stock Playwright; Patchright handles it natively without CDP leaks
  if (!isPatchright) {
    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });
  }

  return context;
}

export function createSessionPool() {
  const entries = new Map();

  return {
    async acquire(account, { headless = false, browserEngine = null } = {}) {
      const engine = browserEngine || loadState().settings?.browserEngine || 'camoufox';
      const existing = entries.get(account.id);
      if (existing && existing.headless === Boolean(headless) && existing.engine === engine) {
        try {
          if (!existing.page.isClosed()) {
            return { context: existing.context, page: existing.page, pooled: true };
          }
          const newPage = existing.context.pages()[0] || (await existing.context.newPage());
          existing.page = newPage;
          return { context: existing.context, page: newPage, pooled: true };
        } catch {
          entries.delete(account.id);
        }
      } else if (existing) {
        await existing.context.close().catch(() => {});
        entries.delete(account.id);
      }

      const context = await launchAccountContext(account, { headless, browserEngine: engine });
      const page = context.pages()[0] || (await context.newPage());
      entries.set(account.id, { context, page, headless: Boolean(headless), engine });
      return { context, page, pooled: true };
    },
    async closeAll() {
      for (const [, entry] of entries) {
        await entry.context.close().catch(() => {});
      }
      entries.clear();
    },
  };
}

async function humanMouseMove(page, targetX, targetY) {
  try {
    const engine = loadState().settings?.browserEngine || 'camoufox';
    if (engine === 'camoufox') {
      // Camoufox C++ humanize already interpolates natural Bezier curves on single move
      await page.mouse.move(targetX, targetY);
      return;
    }
    const midX = Math.round(targetX * (0.4 + Math.random() * 0.25) + (Math.random() - 0.5) * 80);
    const midY = Math.round(targetY * (0.4 + Math.random() * 0.25) + (Math.random() - 0.5) * 60);
    await page.mouse.move(Math.max(5, midX), Math.max(5, midY), {
      steps: 8 + Math.floor(Math.random() * 8),
    });
    await page.mouse.move(targetX, targetY, {
      steps: 10 + Math.floor(Math.random() * 12),
    });
  } catch {
    // ignore
  }
}

async function humanClickLocator(page, locator, { force = false } = {}) {
  await locator.scrollIntoViewIfNeeded().catch(() => {});
  const box = await locator.boundingBox().catch(() => null);
  if (box && box.width > 4 && box.height > 4) {
    const tx = Math.round(box.x + box.width * (0.35 + Math.random() * 0.3));
    const ty = Math.round(box.y + box.height * (0.35 + Math.random() * 0.3));
    await humanMouseMove(page, tx, ty);
    await page.waitForTimeout(70 + Math.floor(Math.random() * 110));
    await page.mouse.click(tx, ty);
  } else {
    await locator.click({ timeout: 8000, force });
  }
}

async function humanWarmup(page, compact = false) {
  try {
    const vp = (await page.evaluate(() => ({ w: window.innerWidth || 1200, h: window.innerHeight || 800 }))) || {
      w: 1200,
      h: 800,
    };
    const moves = compact ? 1 : 2 + Math.floor(Math.random() * 2);
    for (let i = 0; i < moves; i++) {
      const x = 140 + Math.floor(Math.random() * Math.max(200, vp.w - 280));
      const y = 140 + Math.floor(Math.random() * Math.max(200, vp.h - 280));
      await humanMouseMove(page, x, y);
      await page.waitForTimeout((compact ? 100 : 200) + Math.floor(Math.random() * 200));
    }
    await page.mouse.wheel(0, 140 + Math.floor(Math.random() * 180));
    await page.waitForTimeout((compact ? 180 : 400) + Math.floor(Math.random() * 300));
  } catch {
    // ignore
  }
}

async function captureFrameNow(page, onFrame) {
  if (!onFrame || !page || page.isClosed()) return;
  try {
    const buf = await page.screenshot({ type: 'jpeg', quality: 45 });
    onFrame(`data:image/jpeg;base64,${buf.toString('base64')}`);
  } catch {
    // Ignore transient screenshot errors during navigation/close
  }
}

function startFrameStreamer(page, onFrame, intervalMs = 400) {
  if (!onFrame) return () => {};
  let busy = false;
  let stopped = false;

  const timer = setInterval(async () => {
    if (stopped || busy || page.isClosed()) return;
    busy = true;
    try {
      await captureFrameNow(page, onFrame);
    } finally {
      busy = false;
    }
  }, intervalMs);

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

async function extractLoggedUser(page) {
  const fromRehydration = await page.evaluate(() => {
    const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
    if (el) {
      try {
        const json = JSON.parse(el.textContent || '{}');
        const user = json?.__DEFAULT_SCOPE__?.['webapp.app-context']?.user;
        if (user && (user.uniqueId || user.uid)) {
          return {
            uniqueId: user.uniqueId || '',
            nickname: user.nickName || user.nickname || '',
          };
        }
      } catch {
        // ignore
      }
    }
    const navLink = document.querySelector('a[data-e2e="nav-profile"]');
    if (navLink) {
      const href = navLink.getAttribute('href') || '';
      const m = href.match(/\/@([^/?]+)/);
      if (m) return { uniqueId: m[1], nickname: '' };
    }
    return null;
  });

  if (fromRehydration?.uniqueId) return fromRehydration;

  // Secondary in-page fetch check
  try {
    const info = await page.evaluate(async () => {
      const r = await fetch('https://www.tiktok.com/passport/web/account/info/', {
        credentials: 'include',
      });
      if (!r.ok) return null;
      const d = await r.json();
      if (d?.data?.username || d?.data?.screen_name) {
        return {
          uniqueId: d.data.username || '',
          nickname: d.data.screen_name || '',
        };
      }
      return null;
    });
    if (info) return info;
  } catch {
    // ignore
  }

  return { uniqueId: '', nickname: '' };
}

async function hasSessionCookie(context) {
  const cookies = await context.cookies('https://www.tiktok.com');
  return cookies.some((c) => (c.name === 'sessionid' || c.name === 'sid_tt') && Boolean(c.value));
}

export async function openLoginWindow(account, { mode = 'qrcode', onStatus, onFrame } = {}) {
  const context = await launchAccountContext(account, { headless: false });
  const page = context.pages()[0] || (await context.newPage());
  const stopStreamer = startFrameStreamer(page, onFrame, 450);

  const loginUrl =
    mode === 'qrcode'
      ? 'https://www.tiktok.com/login/qrcode'
      : 'https://www.tiktok.com/login';

  try {
    await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await captureFrameNow(page, onFrame);
    onStatus?.('Окно входа открыто. Отсканируйте QR или войдите вручную — сессия сохранится автоматически.');

    const deadline = Date.now() + 5 * 60 * 1000;
    let loggedIn = false;

    while (Date.now() < deadline) {
      if (page.isClosed()) break;
      if (await hasSessionCookie(context)) {
        loggedIn = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }

    let userInfo = { uniqueId: '', nickname: '' };
    if (loggedIn && !page.isClosed()) {
      onStatus?.('Сессия обнаружена! Сохраняем профиль и определяем @username...');
      await page.goto('https://www.tiktok.com/foryou', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await page.waitForTimeout(2500);
      userInfo = await extractLoggedUser(page);
      await context.storageState({ path: getStorageStatePath(account.id) }).catch(() => {});
      await captureFrameNow(page, onFrame);
    }

    const cookies = await context.cookies('https://www.tiktok.com');
    const cookieNames = [...new Set(cookies.map((c) => c.name))];
    return {
      loggedIn,
      handle: userInfo.uniqueId ? `@${userInfo.uniqueId.replace(/^@/, '')}` : '',
      nickname: userInfo.nickname || '',
      cookieNames,
    };
  } finally {
    stopStreamer();
    await context.close().catch(() => {});
  }
}

export async function importAccountCookies(account, rawInput) {
  const normalized = parseCookiesInput(rawInput);
  const context = await launchAccountContext(account, { headless: true });
  try {
    await context.addCookies(normalized);
    await context.storageState({ path: getStorageStatePath(account.id) }).catch(() => {});
  } finally {
    await context.close().catch(() => {});
  }

  const check = await verifyAccountSession(account);
  return {
    imported: normalized.length,
    ...check,
  };
}

export async function verifyAccountSession(account, { onFrame } = {}) {
  const context = await launchAccountContext(account, { headless: false });
  const page = context.pages()[0] || (await context.newPage());
  try {
    await page.goto('https://www.tiktok.com/foryou', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(2500);
    await captureFrameNow(page, onFrame);

    const hasSession = await hasSessionCookie(context);
    const userInfo = hasSession ? await extractLoggedUser(page) : { uniqueId: '', nickname: '' };
    if (hasSession) {
      await context.storageState({ path: getStorageStatePath(account.id) }).catch(() => {});
    }

    return {
      ok: hasSession,
      status: hasSession ? 'ready' : 'expired',
      hasSession,
      handle: userInfo.uniqueId ? `@${userInfo.uniqueId.replace(/^@/, '')}` : account.handle || '',
      nickname: userInfo.nickname || account.nickname || '',
    };
  } finally {
    await context.close().catch(() => {});
  }
}

async function detectManualBlock(page) {
  return page.evaluate(() => {
    const captchaSelectors = [
      '.captcha-verify-container',
      '#captcha-verify-container-main-page',
      '#captcha_slide_button',
      '.secsdk-captcha-drag-icon',
      '#captcha-verify-image',
      '.captcha-disable-scroll',
      '[id*="captcha-verify"]',
      'div[class*="captcha_verify"]',
      '.TUXModal-overlay [id*="captcha"]',
    ];
    const hasCaptcha = captchaSelectors.some((sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const style = window.getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden';
    });
    const hasLoginModal = Boolean(
      document.querySelector('[data-e2e="login-modal"]') ||
        document.querySelector('#loginContainer')
    );
    return { hasCaptcha, hasLoginModal };
  });
}

async function waitForCaptchaResolved(page, { headless, onStep, onFrame, shouldStop }) {
  if (headless) return false;
  onStep?.('PAUSED_CAPTCHA', 'Обнаружена капча — решите пазл вручную в открытом окне браузера...');
  const deadline = Date.now() + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    if (shouldStop?.() || page.isClosed()) return false;
    await captureFrameNow(page, onFrame);
    const block = await detectManualBlock(page).catch(() => ({ hasCaptcha: false }));
    if (!block.hasCaptcha) {
      await page.waitForTimeout(2000);
      return true;
    }
    await page.waitForTimeout(1000);
  }
  return false;
}

export async function openAccountBrowser(account, { url = 'https://www.tiktok.com/foryou', onStatus, onFrame } = {}) {
  const context = await launchAccountContext(account, { headless: false });
  const page = context.pages()[0] || (await context.newPage());
  const stopStreamer = startFrameStreamer(page, onFrame, 450);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await captureFrameNow(page, onFrame);
    onStatus?.('Окно браузера открыто. Закройте его после проверки/решения капчи.');

    const deadline = Date.now() + 10 * 60 * 1000;
    while (Date.now() < deadline && !page.isClosed()) {
      await new Promise((r) => setTimeout(r, 1000));
    }
    await context.storageState({ path: getStorageStatePath(account.id) }).catch(() => {});
    return { ok: true };
  } finally {
    stopStreamer();
    await context.close().catch(() => {});
  }
}

export async function discoverVideos({
  account,
  target,
  headless = false,
  sessionPool = null,
  onStep,
  onFrame,
  shouldStop,
}) {
  if (target.type === 'video') {
    return {
      ok: true,
      items: [
        {
          videoId: extractVideoId(target.value),
          url: target.value,
          author: '',
          desc: '',
          hashtags: [],
          commentsEnabled: true,
          hasMetadata: false,
        },
      ],
      filteredOutCount: 0,
    };
  }

  const maxVideos = Math.max(1, Math.min(100, Number(target.maxVideos) || 10));
  const cleanTag = String(target.value || '').replace(/^#+/, '').trim();
  const targetUrl =
    target.type === 'hashtag'
      ? `https://www.tiktok.com/tag/${encodeURIComponent(cleanTag)}`
      : `https://www.tiktok.com/search/video?q=${encodeURIComponent(String(target.value || '').trim())}`;

  const session = sessionPool
    ? await sessionPool.acquire(account, { headless })
    : (() => null)();
  const context = session ? session.context : await launchAccountContext(account, { headless });
  const page = session ? session.page : context.pages()[0] || (await context.newPage());
  const stopStreamer = startFrameStreamer(page, onFrame, 400);

  const collected = new Map();

  const onResponse = async (res) => {
    const u = res.url();
    if (
      u.includes('/api/challenge/item_list/') ||
      u.includes('/api/search/item/full/') ||
      u.includes('/api/search/general/full/')
    ) {
      try {
        const json = await res.json();
        const extracted = extractItemsFromApiPayload(json);
        for (const item of extracted) {
          if (!collected.has(item.videoId)) {
            collected.set(item.videoId, item);
          }
        }
      } catch {
        // ignore non-JSON
      }
    }
  };

  try {
    // Organic entry: warm up /foryou feed first BEFORE attaching target collector
    if (!page.url().includes('tiktok.com')) {
      onStep?.('DISCOVERING', 'Прогреваем ленту /foryou (webmssdk / msToken)...');
      await page
        .goto('https://www.tiktok.com/foryou', { waitUntil: 'domcontentloaded', timeout: 15000 })
        .catch(() => {});
      await page.waitForTimeout(800);
      await humanWarmup(page, true);
    }

    page.on('response', onResponse);

    let navigatedViaSearch = false;
    if (target.type === 'search') {
      const searchInput = page.locator('[data-e2e="search-user-input"]').first();
      if ((await searchInput.count()) > 0) {
        onStep?.('DISCOVERING', `Вводим запрос "${target.value}" в поиск TikTok...`);
        await humanClickLocator(page, searchInput);
        await page.keyboard.press('Control+A');
        await page.keyboard.insertText(String(target.value || '').trim());
        await page.waitForTimeout(220);
        await page.keyboard.press('Enter');
        navigatedViaSearch = true;
      }
    }

    if (!navigatedViaSearch) {
      onStep?.('DISCOVERING', `Открываем ${targetUrl}`);
      await page.goto(targetUrl, {
        waitUntil: 'domcontentloaded',
        referer: 'https://www.tiktok.com/foryou',
        timeout: 45000,
      });
    }

    await humanWarmup(page, true);

    // Wait up to 16s for either video items, API payload, or captcha modal (skipping skeleton phase)
    let hydrateDeadline = Date.now() + 16000;
    while (Date.now() < hydrateDeadline) {
      if (shouldStop?.()) break;

      const block = await detectManualBlock(page);
      if (block.hasCaptcha) {
        await captureFrameNow(page, onFrame);
        if (!headless) {
          const solved = await waitForCaptchaResolved(page, { headless, onStep, onFrame, shouldStop });
          if (solved) {
            onStep?.('DISCOVERING', 'Капча пройдена, загружаем список видео...');
            await page.waitForTimeout(1500);
            if (collected.size === 0) {
              await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
              await page.waitForTimeout(1500);
            }
            hydrateDeadline = Date.now() + 16000;
            continue;
          }
        }
        return {
          ok: false,
          reason: 'CAPTCHA_DETECTED',
          message: 'TikTok показал пазл-капчу. Выключите "Скрытый браузер (Headless)" или откройте "Браузер" у аккаунта, чтобы пройти проверку.',
          items: [],
        };
      }

      const domVideoCount = await page.evaluate(
        () => document.querySelectorAll('a[href*="/video/"]').length
      );
      if (collected.size > 0 || domVideoCount > 0) {
        break;
      }
      await page.waitForTimeout(450);
    }

    await captureFrameNow(page, onFrame);

    let idleScrolls = 0;
    for (let s = 0; s < 14; s++) {
      if (shouldStop?.()) break;

      // Also collect DOM links as fallback
      const domLinks = await page.evaluate(() => {
        const anchors = [...document.querySelectorAll('a[href*="/video/"]')];
        return anchors
          .map((a) => ({
            href: a.href,
            text: a.textContent || '',
          }))
          .filter((x) => /\/@[^/]+\/video\/\d+/.test(x.href));
      });

      for (const link of domLinks) {
        const vid = extractVideoId(link.href);
        if (vid && !collected.has(vid)) {
          const authorMatch = link.href.match(/\/@([^/]+)\/video\//);
          collected.set(vid, {
            videoId: vid,
            url: link.href.split('?')[0],
            author: authorMatch ? authorMatch[1] : '',
            desc: '',
            hashtags: [],
            commentsEnabled: true,
            hasMetadata: false,
          });
        }
      }

      // Check how many items already pass filter
      const passing = [...collected.values()].filter(
        (item) => !item.hasMetadata || matchesTargetFilter(target, item).ok
      );
      onStep?.('DISCOVERING', `Собрано ${collected.size} видео (подходят по фильтру: ${passing.length}/${maxVideos})`);

      if (passing.length >= maxVideos) break;

      const beforeSize = collected.size;
      await page.mouse.wheel(0, 950);
      await page.waitForTimeout(1000 + Math.floor(Math.random() * 700));
      await captureFrameNow(page, onFrame);

      const midBlock = await detectManualBlock(page);
      if (midBlock.hasCaptcha) {
        if (!headless) {
          const solved = await waitForCaptchaResolved(page, { headless, onStep, onFrame, shouldStop });
          if (solved) continue;
        }
        return {
          ok: false,
          reason: 'CAPTCHA_DETECTED',
          message: 'TikTok показал капчу во время прокрутки выдачи.',
          items: passing.slice(0, maxVideos),
        };
      }

      if (collected.size === beforeSize) {
        idleScrolls++;
        if (idleScrolls >= 3) break;
      } else {
        idleScrolls = 0;
      }
    }

    const allItems = [...collected.values()];
    const kept = [];
    let filteredOutCount = 0;
    for (const item of allItems) {
      if (item.hasMetadata && !matchesTargetFilter(target, item).ok) {
        filteredOutCount++;
        continue;
      }
      kept.push(item);
      if (kept.length >= maxVideos) break;
    }

    return {
      ok: true,
      items: kept,
      totalSeen: allItems.length,
      filteredOutCount,
    };
  } finally {
    page.off('response', onResponse);
    stopStreamer();
    if (!sessionPool) {
      await context.close().catch(() => {});
    }
  }
}

async function readVideoPageMetadata(page) {
  return page.evaluate(() => {
    const out = { desc: '', hashtags: [], commentsEnabled: true, author: '' };
    const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
    if (el) {
      try {
        const json = JSON.parse(el.textContent || '{}');
        const item = json?.__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct;
        if (item) {
          out.desc = String(item.desc || '');
          out.author = item.author?.uniqueId || '';
          if (item.itemCommentStatus !== undefined) {
            out.commentsEnabled = item.itemCommentStatus === 0;
          }
          const tags = [];
          if (Array.isArray(item.challenges)) {
            for (const ch of item.challenges) if (ch?.title) tags.push(String(ch.title));
          }
          if (Array.isArray(item.textExtra)) {
            for (const te of item.textExtra) if (te?.hashtagName) tags.push(String(te.hashtagName));
          }
          out.hashtags = [...new Set(tags)];
          return out;
        }
      } catch {
        // ignore
      }
    }

    const descNode = document.querySelector('[data-e2e="browse-video-desc"], [data-e2e="video-desc"]');
    if (descNode) {
      out.desc = descNode.textContent || '';
    }
    const tagLinks = [...document.querySelectorAll('a[href*="/tag/"]')];
    out.hashtags = tagLinks
      .map((a) => (a.textContent || '').replace(/^#+/, '').trim())
      .filter(Boolean);
    return out;
  });
}

async function readCommentEditorText(page) {
  return page.evaluate(() => {
    const root =
      document.querySelector('[data-e2e="comment-text"]') ||
      document.querySelector('[data-e2e="comment-input"]');
    const ce =
      root?.querySelector('[contenteditable="true"]') ||
      root ||
      document.querySelector('div[contenteditable="true"][role="textbox"]');
    return (ce?.innerText || ce?.textContent || '').replace(/\u00a0/g, ' ').trim();
  });
}

async function isCommentPostDisabled(postBtn) {
  return postBtn
    .evaluate((el) => {
      if (!el) return true;
      return (
        Boolean(el.disabled) ||
        el.getAttribute('disabled') !== null ||
        el.getAttribute('aria-disabled') === 'true'
      );
    })
    .catch(() => true);
}

export async function postComment({
  account,
  videoUrl,
  text,
  target = null,
  settings = {},
  headless = false,
  sessionPool = null,
  onStep,
  onFrame,
  shouldStop,
}) {
  const session = sessionPool
    ? await sessionPool.acquire(account, { headless })
    : null;
  const context = session ? session.context : await launchAccountContext(account, { headless });
  const page = session ? session.page : context.pages()[0] || (await context.newPage());
  const stopStreamer = startFrameStreamer(page, onFrame, 400);

  let publishTimer = null;
  let onResponse = null;

  try {
    onStep?.('OPEN_VIDEO', `Открываем ${videoUrl}`);
    await page.goto(videoUrl, {
      waitUntil: 'domcontentloaded',
      referer: 'https://www.tiktok.com/',
      timeout: 45000,
    });

    // Wait for React hydration (either comment box, comment icon, login modal, or captcha)
    await page
      .locator(
        '[data-e2e="comment-text"]:visible, [data-e2e="comment-input"]:visible, [data-e2e="comment-icon"]:visible, [data-e2e="browse-comment-icon"]:visible, [data-e2e="login-modal"]:visible, .captcha-verify-container:visible, #captcha-verify-container-main-page:visible'
      )
      .first()
      .waitFor({ state: 'visible', timeout: 16000 })
      .catch(() => {});
    await captureFrameNow(page, onFrame);

    if (!(await hasSessionCookie(context))) {
      return {
        ok: false,
        reason: 'NOT_LOGGED_IN',
        message: 'Нет активной sessionid в профиле аккаунта.',
      };
    }

    const block = await detectManualBlock(page);
    if (block.hasCaptcha) {
      await captureFrameNow(page, onFrame);
      if (!headless) {
        const solved = await waitForCaptchaResolved(page, { headless, onStep, onFrame, shouldStop });
        if (!solved) {
          return {
            ok: false,
            reason: 'CAPTCHA_DETECTED',
            message: 'Капча не была пройдена вовремя.',
          };
        }
      } else {
        return {
          ok: false,
          reason: 'CAPTCHA_DETECTED',
          message: 'TikTok запросил капчу. Отключите Headless и пройдите проверку в окне.',
        };
      }
    }
    if (block.hasLoginModal) {
      return {
        ok: false,
        reason: 'LOGIN_MODAL',
        message: 'TikTok показал окно логина. Требуется повторный вход.',
      };
    }

    onStep?.('VERIFY_TARGET', 'Проверяем описание, хештеги и доступность комментариев...');
    const videoMeta = await readVideoPageMetadata(page);
    if (!videoMeta.commentsEnabled) {
      return {
        ok: false,
        reason: 'COMMENTS_DISABLED',
        message: 'Автор отключил комментарии под этим видео.',
        videoMeta,
      };
    }

    if (target && target.type !== 'video' && target.strictMatch) {
      const check = matchesTargetFilter(target, videoMeta);
      if (!check.ok) {
        return {
          ok: false,
          reason: 'SKIPPED_FILTER',
          message: check.reason,
          videoMeta,
        };
      }
    }

    const watchMs = computeRandomDelayMs(
      settings.watchMinSec ?? 2,
      settings.watchMaxSec ?? 4
    );
    onStep?.('WATCH_WARMUP', `Просмотр видео (${Math.round(watchMs / 1000)}с)...`);
    const watchEnd = Date.now() + watchMs;
    await humanWarmup(page, watchMs <= 3500);
    while (Date.now() < watchEnd) {
      if (shouldStop?.()) {
        return { ok: false, reason: 'STOPPED', message: 'Остановлено пользователем.' };
      }
      await page.waitForTimeout(Math.min(500, Math.max(150, watchEnd - Date.now())));
    }

    // Immediately open comments panel if right rail opened on "Вам может понравиться"
    const commentWrapperSel = '[data-e2e="comment-text"], [data-e2e="comment-input"]';
    const wrapperLocator = page.locator(commentWrapperSel).first();
    let boxVisible = await wrapperLocator.isVisible().catch(() => false);

    if (!boxVisible) {
      const iconToggle = page
        .locator('[data-e2e="comment-icon"]:visible, [data-e2e="browse-comment-icon"]:visible')
        .first();
      if ((await iconToggle.count()) > 0) {
        await iconToggle.click({ timeout: 5000 }).catch(() => {});
        boxVisible = await wrapperLocator
          .waitFor({ state: 'visible', timeout: 8000 })
          .then(() => true)
          .catch(() => false);
      }
      if (!boxVisible) {
        const commentsTab = page
          .locator('button:has-text("Комментарии"), [role="tab"]:has-text("Комментарии"), button:has-text("Comments")')
          .first();
        if ((await commentsTab.count()) > 0) {
          await commentsTab.click({ timeout: 4000 }).catch(() => {});
          boxVisible = await wrapperLocator
            .waitFor({ state: 'visible', timeout: 6000 })
            .then(() => true)
            .catch(() => false);
        }
      }
    }

    if (!boxVisible) {
      await captureFrameNow(page, onFrame);
      return {
        ok: false,
        reason: 'INPUT_NOT_FOUND',
        message: 'Поле комментария не найдено (возможно, комментарии закрыты).',
        videoMeta,
      };
    }

    onStep?.('TYPE_COMMENT', `Вводим текст: "${text}"`);
    await humanClickLocator(page, wrapperLocator, { force: true });
    await wrapperLocator.click({ force: true, timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(120);

    // Reliable Draft.js Cyrillic input via keyboard.insertText + verify actual DOM text
    await page.keyboard.insertText(text);
    await page.waitForTimeout(280);

    const expectedTrimmed = String(text || '').trim();
    let actualText = await readCommentEditorText(page);
    if (actualText !== expectedTrimmed) {
      await page.keyboard.press('Control+a').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await page.waitForTimeout(100);
      await page.evaluate((t) => {
        const ce =
          document.querySelector('[data-e2e="comment-text"] [contenteditable="true"]') ||
          document.querySelector('[data-e2e="comment-input"] [contenteditable="true"]') ||
          document.querySelector('[data-e2e="comment-text"]');
        if (!ce) return;
        ce.focus();
        const dt = new DataTransfer();
        dt.setData('text/plain', t);
        ce.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
        );
      }, text);
      await page.waitForTimeout(300);
      actualText = await readCommentEditorText(page);
    }

    if (actualText !== expectedTrimmed) {
      await captureFrameNow(page, onFrame);
      return {
        ok: false,
        reason: 'INPUT_MISMATCH',
        message: `Ошибка ввода в Draft.js: в поле "${actualText}" вместо "${expectedTrimmed}".`,
        videoMeta,
      };
    }

    await captureFrameNow(page, onFrame);

    onStep?.('PUBLISH_AND_VERIFY', 'Отправляем комментарий и ждём ответ /api/comment/publish/...');
    const postBtn = page.locator('[data-e2e="comment-post"]').first();
    const hasPostBtn = (await postBtn.count()) > 0;
    if (hasPostBtn) {
      let disabled = await isCommentPostDisabled(postBtn);
      if (disabled) {
        await page.keyboard.press('Space');
        await page.keyboard.press('Backspace');
        await page.waitForTimeout(250);
        disabled = await isCommentPostDisabled(postBtn);
      }
      if (disabled) {
        await captureFrameNow(page, onFrame);
        return {
          ok: false,
          reason: 'SUBMIT_DISABLED',
          message: 'Кнопка публикации осталась неактивной после ввода текста.',
          videoMeta,
        };
      }
    }

    // Start response listener & 22s timeout ONLY right before clicking Send
    let resolvePublish;
    const publishPromise = new Promise((resolve) => {
      resolvePublish = resolve;
    });

    onResponse = async (res) => {
      if (res.url().includes('/api/comment/publish/')) {
        let body = null;
        try {
          body = await res.json();
        } catch {
          try {
            body = await res.text();
          } catch {
            body = null;
          }
        }
        page.off('response', onResponse);
        resolvePublish({ httpStatus: res.status(), body });
      }
    };
    page.on('response', onResponse);

    publishTimer = setTimeout(() => {
      if (onResponse) page.off('response', onResponse);
      resolvePublish(null);
    }, 22000);

    if (hasPostBtn) {
      await humanClickLocator(page, postBtn, { force: true });
    } else {
      await page.keyboard.press('Enter');
    }

    const publishResult = await publishPromise;
    clearTimeout(publishTimer);
    publishTimer = null;
    await page.waitForTimeout(450);
    await captureFrameNow(page, onFrame);

    if (!publishResult) {
      return {
        ok: false,
        reason: 'NO_API_RESPONSE',
        message: 'Таймаут ожидания ответа (22с) от /api/comment/publish/.',
        videoMeta,
      };
    }

    const statusCode = publishResult.body?.status_code;
    const statusMsg =
      publishResult.body?.status_msg || publishResult.body?.message || 'Unknown API error';
    if (publishResult.httpStatus === 200 && statusCode === 0) {
      await context.storageState({ path: getStorageStatePath(account.id) }).catch(() => {});
      return {
        ok: true,
        httpStatus: publishResult.httpStatus,
        commentId: publishResult.body?.comment?.cid || null,
        body: publishResult.body,
        videoMeta,
      };
    }

    return {
      ok: false,
      reason: 'API_ERROR',
      httpStatus: publishResult.httpStatus,
      statusCode,
      statusMsg,
      message: `HTTP ${publishResult.httpStatus}, status_code=${statusCode}: ${statusMsg}`,
      body: publishResult.body,
      videoMeta,
    };
  } finally {
    if (publishTimer) clearTimeout(publishTimer);
    if (onResponse) page.off('response', onResponse);
    stopStreamer();
    if (!sessionPool) {
      await context.close().catch(() => {});
    }
  }
}

export async function inspectTikTokUrl(url, account = null) {
  if (!account) {
    const resp = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7',
      },
    });
    const html = await resp.text();
    const cookies = resp.headers.getSetCookie
      ? resp.headers.getSetCookie().map((c) => c.split(';')[0])
      : [];

    let rehydration = null;
    const match = html.match(
      /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/
    );
    if (match) {
      try {
        rehydration = JSON.parse(match[1]);
      } catch {
        rehydration = null;
      }
    }

    const defaultScope = rehydration?.__DEFAULT_SCOPE__ || {};
    const videoDetail = defaultScope['webapp.video-detail']?.itemInfo?.itemStruct || null;
    const userDetail = defaultScope['webapp.user-detail']?.userInfo || null;

    return {
      mode: 'http',
      status: resp.status,
      htmlLength: html.length,
      cookiesSet: cookies,
      hasBytedAcrawler: html.includes('byted_acrawler'),
      scopeKeys: Object.keys(defaultScope),
      video: videoDetail
        ? {
            id: videoDetail.id,
            desc: videoDetail.desc,
            author: videoDetail.author?.uniqueId,
            stats: videoDetail.stats,
          }
        : null,
      user: userDetail
        ? {
            uniqueId: userDetail.user?.uniqueId,
            nickname: userDetail.user?.nickname,
            stats: userDetail.stats,
          }
        : null,
    };
  }

  const context = await launchAccountContext(account, { headless: true });
  const page = context.pages()[0] || (await context.newPage());
  const apiHits = [];

  page.on('response', async (res) => {
    const u = res.url();
    if (
      u.includes('/api/comment/list/') ||
      u.includes('/api/item/detail/') ||
      u.includes('/api/challenge/item_list/') ||
      u.includes('/api/search/')
    ) {
      apiHits.push({ url: u.split('?')[0], status: res.status() });
    }
  });

  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(3000);
    const cookies = await context.cookies('https://www.tiktok.com');
    const rehydration = await page.evaluate(() => {
      const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
      if (!el) return null;
      try {
        return JSON.parse(el.textContent || '{}');
      } catch {
        return null;
      }
    });

    const defaultScope = rehydration?.__DEFAULT_SCOPE__ || {};
    const videoDetail = defaultScope['webapp.video-detail']?.itemInfo?.itemStruct || null;

    return {
      mode: 'playwright',
      status: response?.status() || null,
      cookiesPresent: cookies.map((c) => c.name),
      hasSession: cookies.some((c) => c.name === 'sessionid' && c.value),
      apiHits,
      scopeKeys: Object.keys(defaultScope),
      video: videoDetail
        ? {
            id: videoDetail.id,
            desc: videoDetail.desc,
            author: videoDetail.author?.uniqueId,
            stats: videoDetail.stats,
          }
        : null,
    };
  } finally {
    await context.close().catch(() => {});
  }
}
