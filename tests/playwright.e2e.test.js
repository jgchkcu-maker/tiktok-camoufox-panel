import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Camoufox } from 'camoufox';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-e2e-test-'));
process.env.TIKTOK_DATA_DIR = tmpDir;

const { createApp } = await import('../src/server.js');

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Camoufox launches, loads dashboard, connects SSE, and executes UI flow', async () => {
  const { server, closeSse } = createApp();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;

  let browser = null;
  try {
    browser = await Camoufox({ headless: true, os: 'windows', canvas_noise: false });
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await context.newPage();

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#sseIndicator.live', { timeout: 5000 });

    const sseText = await page.textContent('#sseIndicator');
    assert.equal(sseText.trim(), 'SSE: live');

    const engineVal = await page.inputValue('#toggleEngine');
    assert.equal(engineVal, 'camoufox');

    // Add account without proxy via UI
    await page.fill('#accLabel', 'test_acc_1');
    await page.check('#accNoProxy');
    await page.click('button:has-text("+ Добавить")');
    await page.waitForSelector('#accountsList .item', { timeout: 5000 });
    const accText = await page.textContent('#accountsList');
    assert.ok(accText.includes('Без прокси'));

    // Add hashtag target via UI
    await page.selectOption('#tgtType', 'hashtag');
    await page.fill('#tgtValue', '#coding');
    await page.click('button:has-text("Добавить цель")');
    await page.waitForSelector('#targetsList .item', { timeout: 5000 });

    // Add spintax comment via UI
    await page.fill('#cmtText', '{Топ|Огонь}! Отличное видео');
    await page.locator('#cmtText + button').click();
    await page.waitForSelector('#commentsList .item', { timeout: 5000 });

    const targetText = await page.textContent('#targetsList');
    assert.ok(targetText.includes('#coding'));

    const screenshotBuf = await page.screenshot({ type: 'jpeg', quality: 80 });
    assert.ok(screenshotBuf.length > 10_000, 'Screenshot buffer should be non-empty');

    if (process.env.SAVE_PREVIEW_PATH) {
      fs.writeFileSync(process.env.SAVE_PREVIEW_PATH, screenshotBuf);
    }

    await context.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    closeSse();
    await new Promise((resolve) => server.close(resolve));
  }
});
