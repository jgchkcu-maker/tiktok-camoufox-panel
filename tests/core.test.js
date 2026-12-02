import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-panel-test-'));
process.env.TIKTOK_DATA_DIR = tmpDir;

const {
  loadState,
  saveState,
  appendHistory,
  isVideoCommented,
  extractVideoId,
} = await import('../src/storage.js');

const {
  expandSpintax,
  matchesTargetFilter,
  pickNextAccount,
  recordAccountOutcome,
  refreshAccountWindows,
} = await import('../src/scheduler.js');

const {
  parseCookiesInput,
  extractItemsFromApiPayload,
} = await import('../src/tiktok-worker.js');

const { createApp } = await import('../src/server.js');

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('extractVideoId parses URLs and bare IDs', () => {
  assert.equal(
    extractVideoId('https://www.tiktok.com/@tiktok/video/7412345678901234567?is_from_webapp=1'),
    '7412345678901234567'
  );
  assert.equal(extractVideoId('7412345678901234567'), '7412345678901234567');
  assert.equal(extractVideoId('https://www.tiktok.com/@tiktok'), null);
});

test('parseCookiesInput handles JSON array, Cookie header string, and bare sessionid', () => {
  const fromJson = parseCookiesInput(
    JSON.stringify([{ name: 'sessionid', value: 'abc123', domain: '.tiktok.com' }])
  );
  assert.equal(fromJson.length, 1);
  assert.equal(fromJson[0].name, 'sessionid');
  assert.equal(fromJson[0].value, 'abc123');

  const fromHeader = parseCookiesInput('Cookie: sessionid=xyz987; ttwid=t1; msToken=m1');
  assert.equal(fromHeader.length, 3);
  assert.equal(fromHeader[0].name, 'sessionid');
  assert.equal(fromHeader[0].value, 'xyz987');
  assert.equal(fromHeader[0].httpOnly, true);

  const fromBare = parseCookiesInput('bare_session_token_value');
  assert.equal(fromBare.length, 1);
  assert.equal(fromBare[0].name, 'sessionid');
  assert.equal(fromBare[0].value, 'bare_session_token_value');
});

test('expandSpintax resolves single, multi, and nested braces', () => {
  const out = expandSpintax('{Привет|Хай}! {Как {дела|жизнь}|Супер}', () => 0);
  assert.equal(out, 'Привет! Как дела');

  const out2 = expandSpintax('{A|B} {C|D}', () => 0.99);
  assert.equal(out2, 'B D');
});

test('matchesTargetFilter verifies hashtag and search strict matching', () => {
  const meta = {
    desc: 'Новый туториал по Python #Coding #Dev',
    hashtags: ['coding', 'dev'],
  };

  assert.equal(matchesTargetFilter({ type: 'hashtag', value: '#coding', strictMatch: true }, meta).ok, true);
  assert.equal(matchesTargetFilter({ type: 'hashtag', value: 'cooking', strictMatch: true }, meta).ok, false);
  assert.equal(matchesTargetFilter({ type: 'hashtag', value: 'cooking', strictMatch: false }, meta).ok, true);

  assert.equal(matchesTargetFilter({ type: 'search', value: 'туториал python', strictMatch: true }, meta).ok, true);
  assert.equal(matchesTargetFilter({ type: 'search', value: 'обзор ноутбука', strictMatch: true }, meta).ok, false);
});

test('extractItemsFromApiPayload handles both challenge itemList and search data payloads', () => {
  const tagPayload = {
    itemList: [
      {
        id: '1111111111111111111',
        desc: 'Video one #coding',
        author: { uniqueId: 'coder1' },
        challenges: [{ title: 'coding' }],
        stats: { commentCount: 12, diggCount: 100 },
        itemCommentStatus: 0,
      },
    ],
  };
  const tagItems = extractItemsFromApiPayload(tagPayload);
  assert.equal(tagItems.length, 1);
  assert.equal(tagItems[0].url, 'https://www.tiktok.com/@coder1/video/1111111111111111111');
  assert.deepEqual(tagItems[0].hashtags, ['coding']);

  const searchPayload = {
    data: [
      {
        type: 1,
        item: {
          id: '2222222222222222222',
          desc: 'Laptop review',
          author: { uniqueId: 'reviewer' },
          textExtra: [{ hashtagName: 'laptop' }],
          itemCommentStatus: 1,
        },
      },
    ],
  };
  const searchItems = extractItemsFromApiPayload(searchPayload);
  assert.equal(searchItems.length, 1);
  assert.equal(searchItems[0].commentsEnabled, false);
  assert.deepEqual(searchItems[0].hashtags, ['laptop']);
});

test('scheduler rotates accounts, enforces hourly/daily limits, and sets cooldown on API error', () => {
  const now = Date.parse('2026-12-02T12:00:00Z');
  const settings = { hourlyLimit: 2, dailyLimit: 5, errorCooldownMin: 30 };
  const accounts = [
    { id: 'a1', label: 'acc1', status: 'ready', stats: { hourlyCount: 1, hourlyWindowStart: new Date(now).toISOString(), dailyCount: 1, dailyDate: '2026-12-02', totalPosted: 1, totalFailed: 0 } },
    { id: 'a2', label: 'acc2', status: 'ready', stats: { hourlyCount: 0, hourlyWindowStart: new Date(now).toISOString(), dailyCount: 0, dailyDate: '2026-12-02', totalPosted: 0, totalFailed: 0 } },
  ];

  // Should pick a2 because hourlyCount is lower (0 < 1)
  const pick1 = pickNextAccount(accounts, settings, now, new Map());
  assert.equal(pick1.account.id, 'a2');

  // Record API error on a2 -> cooldown
  recordAccountOutcome(accounts[1], false, { reason: 'API_ERROR' }, settings, now);
  assert.equal(accounts[1].status, 'cooldown');

  // Now should pick a1
  const pick2 = pickNextAccount(accounts, settings, now, new Map());
  assert.equal(pick2.account.id, 'a1');

  // After 31 minutes, a2 recovers from cooldown
  refreshAccountWindows(accounts[1], now + 31 * 60_000);
  assert.equal(accounts[1].status, 'ready');
});

test('deduplication history tracks global vs per_account modes', () => {
  appendHistory({
    videoId: '7400000000000000001',
    url: 'https://www.tiktok.com/@u/video/7400000000000000001',
    accountId: 'acc_1',
    text: 'hi',
  });

  assert.equal(isVideoCommented('https://www.tiktok.com/@u/video/7400000000000000001', 'acc_2', 'global'), true);
  assert.equal(isVideoCommented('https://www.tiktok.com/@u/video/7400000000000000001', 'acc_2', 'per_account'), false);
  assert.equal(isVideoCommented('https://www.tiktok.com/@u/video/7400000000000000001', 'acc_1', 'per_account'), true);
});

test('HTTP server API & SSE smoke test', async () => {
  const { server, closeSse } = createApp();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Live-экран браузер'));
    assert.ok(html.includes('id="liveGrid"'));

    const accRes = await fetch(`${base}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'smoke_acc', noProxy: true }),
    });
    assert.equal(accRes.status, 201);
    const accCreated = await accRes.json();
    assert.equal(accCreated.noProxy, true);
    assert.equal(accCreated.proxy, '');

    const timingsRes = await fetch(`${base}/api/timings`);
    assert.equal(timingsRes.status, 200);
    const timings = await timingsRes.json();
    assert.equal(timings.defaultPreset, 'fast');
    assert.equal(timings.maxConcurrency, 3);
    assert.equal(timings.presets.turbo.minDelaySec, 4);
    assert.equal(timings.presets.turbo.watchMinSec, 1);
    assert.equal(timings.presets.fast.minDelaySec, 8);
    assert.equal(timings.presets.fast.watchMinSec, 2);

    const tgtRes = await fetch(`${base}/api/targets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'hashtag', value: '#coding', maxVideos: 5, strictMatch: true }),
    });
    assert.equal(tgtRes.status, 201);
    const tgt = await tgtRes.json();
    assert.equal(tgt.value, 'coding');

    const setRes = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'conservative', dedupMode: 'global', maxConcurrency: 4 }),
    });
    assert.equal(setRes.status, 200);
    const settings = await setRes.json();
    assert.equal(settings.hourlyLimit, 5);
    assert.equal(settings.minDelaySec, 120);
    assert.equal(settings.maxConcurrency, 4);

    const stateRes = await fetch(`${base}/api/state`);
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(typeof stateJson.runner.workers, 'object');
    assert.equal(stateJson.runner.activeWorkers, 0);

    // Check SSE initial runner event
    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    assert.ok(chunk.includes('event: runner'));
    ac.abort();
  } finally {
    closeSse();
    await new Promise((resolve) => server.close(resolve));
  }
});
