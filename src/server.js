import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  loadTimingsConfig,
  loadState,
  saveState,
  loadHistory,
  appendHistory,
  isVideoCommented,
  extractVideoId,
  newId,
  appendLog,
} from './storage.js';
import {
  expandSpintax,
  refreshAccountWindows,
  pickNextAccount,
  recordAccountOutcome,
  computeRandomDelayMs,
} from './scheduler.js';
import {
  createSessionPool,
  openLoginWindow,
  openAccountBrowser,
  importAccountCookies,
  verifyAccountSession,
  discoverVideos,
  inspectTikTokUrl,
  postComment,
} from './tiktok-worker.js';

const DEFAULT_PORT = Number(process.env.PORT) || 3847;
const PUBLIC_DIR = path.resolve(process.cwd(), 'public');

export function createApp() {
  const sseClients = new Set();
  const nextAllowedMap = new Map();

  const runner = {
    active: false,
    paused: false,
    pauseReason: null,
    stopRequested: false,
    step: 'IDLE',
    stepDetail: 'Ожидание запуска',
    currentAccount: null,
    currentVideo: null,
    completed: 0,
    total: 0,
    cooldownRemainingSec: 0,
    activeWorkers: 0,
    workers: {},
    lastFrame: null,
    lastFrameAt: null,
    queue: [],
  };

  function getRunnerSnapshot() {
    const { lastFrame: _omit, workers, ...rest } = runner;
    const cleanWorkers = {};
    for (const [accId, w] of Object.entries(workers || {})) {
      const { lastFrame: _wf, ...wRest } = w;
      cleanWorkers[accId] = wRest;
    }
    return { ...rest, workers: cleanWorkers };
  }

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function emitLog(level, message, meta = null) {
    const entry = appendLog(level, message, meta);
    broadcast('log', entry);
    return entry;
  }

  function emitRunner() {
    broadcast('runner', getRunnerSnapshot());
  }

  function emitFrame(dataUrl, meta = null) {
    if (!dataUrl) return;
    const ts = new Date().toISOString();
    runner.lastFrame = dataUrl;
    runner.lastFrameAt = ts;
    const accId = meta?.accountId || null;
    if (accId && runner.workers[accId]) {
      runner.workers[accId].lastFrame = dataUrl;
      runner.workers[accId].lastFrameAt = ts;
    }
    broadcast('frame', {
      dataUrl,
      ts,
      accountId: accId,
      accountLabel: meta?.accountLabel || null,
      step: meta?.step || (accId && runner.workers[accId]?.step) || runner.step,
      stepDetail: meta?.stepDetail || (accId && runner.workers[accId]?.stepDetail) || runner.stepDetail,
      currentVideo: meta?.currentVideo || (accId && runner.workers[accId]?.currentVideo) || runner.currentVideo,
    });
  }

  function emitStateChanged() {
    broadcast('state_changed', { ts: Date.now() });
  }

  async function waitWhilePausedOrCooldown(waitMs, reasonStep, detailPrefix, onTick = null) {
    const targetEnd = Date.now() + waitMs;
    while (Date.now() < targetEnd) {
      if (runner.stopRequested) return false;
      if (runner.paused) {
        if (!onTick) runner.cooldownRemainingSec = 0;
        emitRunner();
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      const remSec = Math.max(0, Math.ceil((targetEnd - Date.now()) / 1000));
      if (onTick) {
        onTick(remSec);
      } else {
        runner.step = reasonStep;
        runner.stepDetail = `${detailPrefix} (${remSec}с)`;
        runner.cooldownRemainingSec = remSec;
      }
      emitRunner();
      await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(200, targetEnd - Date.now()))));
    }
    if (!onTick) runner.cooldownRemainingSec = 0;
    else onTick(0);
    emitRunner();
    return !runner.stopRequested;
  }

  async function waitIfPaused() {
    while (runner.paused && !runner.stopRequested) {
      emitRunner();
      await new Promise((r) => setTimeout(r, 500));
    }
    return !runner.stopRequested;
  }

  async function startQueue({ mode = 'round_robin', targetIds = null } = {}) {
    const state = loadState();
    let changed = false;
    for (const acc of state.accounts) {
      const before = acc.status;
      refreshAccountWindows(acc);
      if (acc.status !== before) changed = true;
    }
    if (changed) saveState(state);
    const settings = state.settings;
    const readyAccounts = state.accounts.filter((a) => a.status === 'ready');
    const comments = state.comments;
    const enabledTargets = state.targets.filter(
      (t) => t.enabled && (!Array.isArray(targetIds) || targetIds.includes(t.id))
    );

    if (readyAccounts.length === 0) {
      throw new Error('Нет активных аккаунтов со статусом ready. Выполните вход.');
    }
    if (comments.length === 0) {
      throw new Error('Добавьте хотя бы один шаблон комментария.');
    }
    if (enabledTargets.length === 0) {
      throw new Error('Добавьте и включите хотя бы одну цель (видео, #хештег или поиск).');
    }

    runner.active = true;
    runner.paused = false;
    runner.pauseReason = null;
    runner.stopRequested = false;
    runner.completed = 0;
    runner.total = 0;
    runner.cooldownRemainingSec = 0;
    runner.activeWorkers = 0;
    runner.workers = {};
    runner.queue = [];
    runner.step = 'DISCOVERING';
    runner.stepDetail = 'Собираем список целевых видео...';
    emitRunner();

    emitLog(
      'info',
      `Запуск очереди: целей ${enabledTargets.length}, аккаунтов ${readyAccounts.length}, потоков до ${Math.max(1, Number(settings.maxConcurrency) || 3)}, режим=${mode}, пресет=${settings.preset}`
    );

    (async () => {
      const sessionPool = createSessionPool();
      try {
        const discoveredEntries = [];
        const history = loadHistory();

        for (const target of enabledTargets) {
          if (runner.stopRequested) break;
          if (target.type === 'video') {
            discoveredEntries.push({
              target,
              videoUrl: target.value,
              videoId: extractVideoId(target.value),
            });
            continue;
          }

          const latestState = loadState();
          const pick = pickNextAccount(latestState.accounts, settings, Date.now(), new Map());
          const scanAccount = pick.account || readyAccounts[0];
          const scanLabel = scanAccount.handle || scanAccount.label;
          runner.currentAccount = scanLabel;
          runner.step = 'DISCOVERING';
          runner.stepDetail = `Поиск видео по ${target.type === 'hashtag' ? '#' + target.value : '"' + target.value + '"'}...`;
          runner.workers[scanAccount.id] = {
            accountId: scanAccount.id,
            label: scanAccount.label,
            handle: scanAccount.handle || '',
            status: 'running',
            step: 'DISCOVERING',
            stepDetail: runner.stepDetail,
            currentVideo: null,
            cooldownRemainingSec: 0,
            postedCount: 0,
            failedCount: 0,
            lastFrame: null,
            lastFrameAt: null,
          };
          emitRunner();

          let res = { ok: false, items: [], filteredOutCount: 0 };
          while (!runner.stopRequested) {
            const cur = loadState();
            res = await discoverVideos({
              account: scanAccount,
              target,
              headless: cur.settings.headless,
              sessionPool,
              onStep: (step, detail) => {
                runner.step = step;
                runner.stepDetail = detail;
                if (runner.workers[scanAccount.id]) {
                  runner.workers[scanAccount.id].step = step;
                  runner.workers[scanAccount.id].stepDetail = detail;
                }
                emitRunner();
              },
              onFrame: (dataUrl) =>
                emitFrame(dataUrl, {
                  accountId: scanAccount.id,
                  accountLabel: scanLabel,
                  step: runner.workers[scanAccount.id]?.step || runner.step,
                  stepDetail: runner.workers[scanAccount.id]?.stepDetail || runner.stepDetail,
                }),
              shouldStop: () => runner.stopRequested,
            });

            if (res.ok || res.reason !== 'CAPTCHA_DETECTED') {
              break;
            }

            emitLog('warn', `Поиск для "${target.value}" прерван: ${res.reason} — ${res.message}`);
            runner.paused = true;
            runner.pauseReason = 'CAPTCHA_DETECTED';
            runner.step = 'PAUSED_CAPTCHA';
            runner.stepDetail = res.message;
            emitRunner();
            const resumed = await waitIfPaused();
            if (!resumed) break;
          }

          if (!res.ok && res.reason !== 'CAPTCHA_DETECTED') {
            emitLog('warn', `Поиск для "${target.value}" прерван: ${res.reason} — ${res.message}`);
          }

          emitLog(
            'info',
            `Цель "${target.value}": найдено ${res.items?.length || 0} видео (отсеяно фильтром: ${res.filteredOutCount || 0})`
          );

          for (const item of res.items || []) {
            discoveredEntries.push({
              target,
              videoUrl: item.url,
              videoId: item.videoId,
            });
          }
        }

        // Build job list
        const jobs = [];
        const seenUrls = new Set();
        let cIdx = 0;

        for (const entry of discoveredEntries) {
          const key = entry.videoId || entry.videoUrl;
          if (seenUrls.has(key)) continue;
          seenUrls.add(key);

          if (mode === 'all_accounts_per_video') {
            for (const acc of readyAccounts) {
              if (isVideoCommented(entry.videoUrl, acc.id, settings.dedupMode, history)) continue;
              const tpl = comments[cIdx % comments.length].text;
              cIdx++;
              jobs.push({
                id: newId('job'),
                target: entry.target,
                targetType: entry.target.type,
                targetValue: entry.target.value,
                videoUrl: entry.videoUrl,
                videoId: entry.videoId,
                preferredAccountId: acc.id,
                accountLabel: acc.handle || acc.label,
                commentTemplate: tpl,
                commentText: expandSpintax(tpl),
                status: 'pending',
                error: null,
                commentId: null,
              });
            }
          } else {
            if (
              settings.dedupMode === 'global' &&
              isVideoCommented(entry.videoUrl, null, 'global', history)
            ) {
              continue;
            }
            const tpl = comments[cIdx % comments.length].text;
            cIdx++;
            jobs.push({
              id: newId('job'),
              target: entry.target,
              targetType: entry.target.type,
              targetValue: entry.target.value,
              videoUrl: entry.videoUrl,
              videoId: entry.videoId,
              preferredAccountId: null,
              accountLabel: '',
              commentTemplate: tpl,
              commentText: expandSpintax(tpl),
              status: 'pending',
              error: null,
              commentId: null,
            });
          }
        }

        runner.queue = jobs;
        runner.total = jobs.length;
        emitRunner();

        if (jobs.length === 0) {
          emitLog('warn', 'Нет новых видео для комментирования (все отфильтрованы или уже в истории).');
          return;
        }

        emitLog('info', `Сформирована очередь из ${jobs.length} задач.`);

        const maxConc = Math.max(
          1,
          Math.min(8, Number(loadState().settings.maxConcurrency) || 3)
        );
        const latestAccounts = loadState().accounts.filter((a) => a.status === 'ready');
        const workerAccounts =
          mode === 'all_accounts_per_video'
            ? latestAccounts
            : latestAccounts.slice(0, Math.max(maxConc, latestAccounts.length));

        for (const acc of workerAccounts) {
          const prev = runner.workers[acc.id];
          runner.workers[acc.id] = {
            accountId: acc.id,
            label: acc.label,
            handle: acc.handle || '',
            status: 'idle',
            step: 'IDLE',
            stepDetail: 'Ожидание слота...',
            currentVideo: null,
            cooldownRemainingSec: 0,
            postedCount: 0,
            failedCount: 0,
            lastFrame: prev?.lastFrame || null,
            lastFrameAt: prev?.lastFrameAt || null,
          };
        }
        emitRunner();

        let inFlight = 0;

        function claimNextJobForAccount(accountId) {
          const cur = loadState();
          const acc = cur.accounts.find((a) => a.id === accountId);
          if (!acc) return { reason: 'NO_ACCOUNT' };

          const pick = pickNextAccount([acc], cur.settings, Date.now(), nextAllowedMap);
          if (!pick.account) {
            return { reason: pick.reason, waitMs: pick.waitMs || 0 };
          }

          for (const job of jobs) {
            if (job.status !== 'pending') continue;
            if (job.preferredAccountId && job.preferredAccountId !== accountId) continue;

            if (cur.settings.dedupMode === 'global') {
              const conflict = jobs.some(
                (other) =>
                  other !== job &&
                  (other.status === 'running' || other.status === 'posted') &&
                  (other.videoId && job.videoId
                    ? other.videoId === job.videoId
                    : other.videoUrl === job.videoUrl)
              );
              if (conflict || isVideoCommented(job.videoUrl, accountId, 'global')) {
                job.status = 'skipped_duplicate';
                runner.completed++;
                continue;
              }
            } else if (isVideoCommented(job.videoUrl, accountId, 'per_account')) {
              if (job.preferredAccountId === accountId) {
                job.status = 'skipped_duplicate';
                runner.completed++;
              }
              continue;
            }

            job.status = 'running';
            job.accountId = acc.id;
            job.accountLabel = acc.handle || acc.label;
            job.commentText = expandSpintax(job.commentTemplate);
            return { job, account: acc, settings: cur.settings };
          }

          const hasMore = jobs.some(
            (j) =>
              j.status === 'pending' &&
              (!j.preferredAccountId || j.preferredAccountId === accountId)
          );
          return { reason: hasMore ? 'WAIT' : 'NO_JOBS' };
        }

        async function runAccountWorker(acc, idx) {
          const w = runner.workers[acc.id];
          if (idx > 0) {
            await new Promise((r) => setTimeout(r, (idx % maxConc) * 650));
          }

          while (!runner.stopRequested) {
            if (!(await waitIfPaused())) break;

            // Concurrency gate (max active Camoufox sessions simultaneously)
            while (inFlight >= maxConc && !runner.stopRequested) {
              w.status = 'waiting_slot';
              w.stepDetail = `Ожидание слота (активно ${inFlight}/${maxConc})`;
              await new Promise((r) => setTimeout(r, 300));
            }
            if (runner.stopRequested) break;

            const claim = claimNextJobForAccount(acc.id);
            emitRunner();

            if (claim.reason === 'NO_JOBS' || claim.reason === 'NO_ACCOUNT') {
              w.status = 'done';
              w.step = 'IDLE';
              w.stepDetail = 'Задачи для аккаунта выполнены';
              w.currentVideo = null;
              w.cooldownRemainingSec = 0;
              emitRunner();
              break;
            }

            if (claim.reason === 'COOLDOWN_WAIT' && claim.waitMs > 0) {
              const hasPending = jobs.some(
                (j) =>
                  j.status === 'pending' &&
                  (!j.preferredAccountId || j.preferredAccountId === acc.id)
              );
              if (!hasPending) {
                w.status = 'done';
                w.step = 'IDLE';
                w.stepDetail = 'Задачи завершены';
                w.cooldownRemainingSec = 0;
                emitRunner();
                break;
              }
              const ok = await waitWhilePausedOrCooldown(
                Math.min(claim.waitMs, 60_000),
                'COOLDOWN_WAIT',
                `[${w.handle || w.label}] Кулдаун`,
                (remSec) => {
                  w.status = 'cooldown';
                  w.step = 'COOLDOWN_WAIT';
                  w.cooldownRemainingSec = remSec;
                  w.stepDetail = remSec > 0 ? `Пауза между комментами (${remSec}с)` : 'Готов';
                }
              );
              if (!ok) break;
              continue;
            }

            if (claim.reason === 'WAIT') {
              await new Promise((r) => setTimeout(r, 400));
              continue;
            }

            if (claim.reason && !claim.job) {
              w.status = 'cooldown';
              w.step = claim.reason;
              w.stepDetail = `Аккаунт недоступен: ${claim.reason}`;
              emitLog('warn', `[${w.handle || w.label}] Пропуск воркера: ${claim.reason}`);
              emitRunner();
              break;
            }

            const { job, account: pickedAccount, settings: curSettings } = claim;
            const accDisplay = pickedAccount.handle || pickedAccount.label;

            inFlight++;
            runner.activeWorkers = inFlight;
            w.status = 'running';
            w.handle = pickedAccount.handle || w.handle;
            w.currentVideo = job.videoUrl;
            w.step = 'OPEN_VIDEO';
            w.stepDetail = `Открываем ${job.videoUrl}`;
            runner.currentAccount = accDisplay;
            runner.currentVideo = job.videoUrl;
            emitRunner();

            let result;
            try {
              result = await postComment({
                account: pickedAccount,
                videoUrl: job.videoUrl,
                text: job.commentText,
                target: job.target,
                settings: curSettings,
                headless: curSettings.headless,
                sessionPool,
                onStep: (step, detail) => {
                  w.step = step;
                  w.stepDetail = detail;
                  w.status = step === 'PAUSED_CAPTCHA' ? 'paused' : 'running';
                  runner.step = step;
                  runner.stepDetail = `[${accDisplay}] ${detail}`;
                  runner.currentAccount = accDisplay;
                  runner.currentVideo = job.videoUrl;
                  emitRunner();
                },
                onFrame: (dataUrl) =>
                  emitFrame(dataUrl, {
                    accountId: pickedAccount.id,
                    accountLabel: accDisplay,
                    step: w.step,
                    stepDetail: w.stepDetail,
                    currentVideo: w.currentVideo,
                  }),
                shouldStop: () => runner.stopRequested,
              });
            } catch (err) {
              result = { ok: false, reason: 'WORKER_EXCEPTION', message: err.message };
            } finally {
              inFlight--;
              runner.activeWorkers = inFlight;
            }

            const afterState = loadState();
            const accToUpdate = afterState.accounts.find((a) => a.id === pickedAccount.id);

            if (result.ok) {
              job.status = 'posted';
              job.commentId = result.commentId;
              w.postedCount++;
              w.step = 'POSTED';
              w.stepDetail = `Отправлен "${job.commentText}"`;
              if (accToUpdate) {
                recordAccountOutcome(accToUpdate, true, {}, afterState.settings);
                saveState(afterState);
              }
              appendHistory({
                videoId: job.videoId,
                url: job.videoUrl,
                accountId: pickedAccount.id,
                accountLabel: pickedAccount.label,
                accountHandle: pickedAccount.handle,
                commentId: result.commentId,
                text: job.commentText,
                sourceType: job.targetType,
                sourceValue: job.targetValue,
              });

              const cooldownMs = computeRandomDelayMs(
                curSettings.minDelaySec,
                curSettings.maxDelaySec
              );
              nextAllowedMap.set(pickedAccount.id, Date.now() + cooldownMs);

              emitLog('success', `[${accDisplay}] Комментарий отправлен (${job.commentText})`, {
                videoUrl: job.videoUrl,
                commentId: result.commentId,
              });
              emitStateChanged();
            } else if (result.reason === 'SKIPPED_FILTER' || result.reason === 'COMMENTS_DISABLED') {
              job.status = 'skipped_filter';
              job.error = result.message;
              w.step = 'SKIPPED';
              w.stepDetail = result.message;
              emitLog('warn', `[${accDisplay}] Пропуск ${job.videoUrl}: ${result.message}`);
            } else {
              job.status = result.reason === 'CAPTCHA_DETECTED' ? 'paused_captcha' : 'failed';
              job.error = result.message || result.statusMsg || result.reason;
              w.failedCount++;
              w.status = result.reason === 'CAPTCHA_DETECTED' ? 'paused' : 'error';
              w.step = result.reason;
              w.stepDetail = job.error;
              if (accToUpdate) {
                recordAccountOutcome(accToUpdate, false, result, afterState.settings);
                saveState(afterState);
              }
              emitLog('error', `[${accDisplay}] ${result.reason}: ${job.error}`, {
                videoUrl: job.videoUrl,
                statusCode: result.statusCode,
              });
              emitStateChanged();

              if (result.reason === 'CAPTCHA_DETECTED') {
                runner.paused = true;
                runner.pauseReason = 'CAPTCHA_DETECTED';
                runner.step = 'PAUSED_CAPTCHA';
                runner.stepDetail = `Капча на аккаунте ${accDisplay}. Решите её в окне аккаунта и нажмите Продолжить.`;
                emitRunner();
                await waitIfPaused();
              }
            }

            runner.completed++;
            emitRunner();
          }
        }

        await Promise.all(workerAccounts.map((acc, idx) => runAccountWorker(acc, idx)));
      } catch (err) {
        emitLog('error', `Критическая ошибка очереди: ${err.message}`);
      } finally {
        await sessionPool.closeAll().catch(() => {});
        runner.active = false;
        runner.paused = false;
        runner.pauseReason = null;
        runner.stopRequested = false;
        runner.activeWorkers = 0;
        runner.step = 'IDLE';
        runner.stepDetail = `Завершено (${runner.completed}/${runner.total})`;
        runner.currentAccount = null;
        runner.currentVideo = null;
        runner.cooldownRemainingSec = 0;
        for (const w of Object.values(runner.workers)) {
          if (w.status === 'running' || w.status === 'cooldown' || w.status === 'idle' || w.status === 'waiting_slot') {
            w.status = 'done';
            w.step = 'IDLE';
            w.cooldownRemainingSec = 0;
          }
        }
        emitRunner();
        emitLog('info', `Очередь завершена (${runner.completed}/${runner.total}).`);
      }
    })();
  }

  function sendJson(res, status, data) {
    const payload = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 2 * 1024 * 1024) {
          reject(new Error('Body too large'));
          req.destroy();
        }
      });
      req.on('end', () => {
        if (!raw) return resolve({});
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(new Error('Invalid JSON body'));
        }
      });
      req.on('error', reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const { pathname } = url;

    try {
      if (req.method === 'GET' && pathname === '/') {
        const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
      }

      if (req.method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        sseClients.add(res);
        res.write(`event: runner\ndata: ${JSON.stringify(getRunnerSnapshot())}\n\n`);
        let sentWorkerFrames = 0;
        for (const w of Object.values(runner.workers || {})) {
          if (w.lastFrame) {
            sentWorkerFrames++;
            res.write(
              `event: frame\ndata: ${JSON.stringify({
                accountId: w.accountId,
                accountLabel: w.handle || w.label,
                step: w.step,
                stepDetail: w.stepDetail,
                currentVideo: w.currentVideo,
                dataUrl: w.lastFrame,
                ts: w.lastFrameAt,
              })}\n\n`
            );
          }
        }
        if (runner.lastFrame && sentWorkerFrames === 0) {
          res.write(`event: frame\ndata: ${JSON.stringify({ dataUrl: runner.lastFrame, ts: runner.lastFrameAt })}\n\n`);
        }
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        const state = loadState();
        let changed = false;
        for (const acc of state.accounts) {
          const before = acc.status;
          refreshAccountWindows(acc);
          if (acc.status !== before) changed = true;
        }
        if (changed) saveState(state);
        const timings = loadTimingsConfig();
        return sendJson(res, 200, {
          ...state,
          presets: timings.presets,
          runner: getRunnerSnapshot(),
        });
      }

      if (req.method === 'GET' && pathname === '/api/timings') {
        return sendJson(res, 200, loadTimingsConfig());
      }

      if (req.method === 'GET' && pathname === '/api/history') {
        return sendJson(res, 200, { history: loadHistory() });
      }

      if (req.method === 'POST' && pathname === '/api/accounts') {
        const body = await readBody(req);
        const label = String(body.label || '').trim();
        if (!label) return sendJson(res, 400, { error: 'label is required' });

        const state = loadState();
        const noProxy = Boolean(body.noProxy);
        const account = {
          id: newId('acc'),
          label,
          proxy: noProxy ? '' : String(body.proxy || '').trim(),
          noProxy,
          status: 'needs_login',
          handle: '',
          nickname: '',
          cooldownUntil: null,
          lastVerifiedAt: null,
          createdAt: new Date().toISOString(),
          stats: {
            hourlyCount: 0,
            hourlyWindowStart: null,
            dailyCount: 0,
            dailyDate: null,
            totalPosted: 0,
            totalFailed: 0,
          },
        };
        state.accounts.push(account);
        saveState(state);
        emitLog('info', `Аккаунт добавлен: ${label}`);
        emitStateChanged();
        return sendJson(res, 201, account);
      }

      const accDeleteMatch = pathname.match(/^\/api\/accounts\/([^/]+)$/);
      if (req.method === 'DELETE' && accDeleteMatch) {
        const id = accDeleteMatch[1];
        const state = loadState();
        state.accounts = state.accounts.filter((a) => a.id !== id);
        saveState(state);
        emitStateChanged();
        return sendJson(res, 200, { ok: true });
      }

      const accLoginMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/login$/);
      if (req.method === 'POST' && accLoginMatch) {
        const id = accLoginMatch[1];
        const body = await readBody(req);
        const state = loadState();
        const acc = state.accounts.find((a) => a.id === id);
        if (!acc) return sendJson(res, 404, { error: 'Account not found' });

        emitLog('info', `Открытие окна входа для [${acc.label}] (режим ${body.mode || 'qrcode'})...`);
        openLoginWindow(acc, {
          mode: body.mode || 'qrcode',
          onStatus: (msg) => emitLog('info', `[${acc.label}] ${msg}`),
          onFrame: (d) =>
            emitFrame(d, {
              accountId: acc.id,
              accountLabel: acc.handle || acc.label,
              step: 'LOGIN',
              stepDetail: 'Окно входа / QR',
            }),
        })
          .then((resLogin) => {
            const latest = loadState();
            const target = latest.accounts.find((a) => a.id === id);
            if (target) {
              target.status = resLogin.loggedIn ? 'ready' : 'needs_login';
              if (resLogin.handle) target.handle = resLogin.handle;
              if (resLogin.nickname) target.nickname = resLogin.nickname;
              target.lastVerifiedAt = new Date().toISOString();
              target.cooldownUntil = null;
              saveState(latest);
            }
            emitLog(
              resLogin.loggedIn ? 'success' : 'warn',
              `Вход завершён [${acc.label}]: loggedIn=${resLogin.loggedIn} ${resLogin.handle || ''}`,
              { cookies: resLogin.cookieNames }
            );
            emitStateChanged();
          })
          .catch((err) => {
            emitLog('error', `Ошибка входа [${acc.label}]: ${err.message}`);
          });

        return sendJson(res, 202, { ok: true, message: 'Login browser launching' });
      }

      const accCookiesMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/cookies$/);
      if (req.method === 'POST' && accCookiesMatch) {
        const id = accCookiesMatch[1];
        const body = await readBody(req);
        const state = loadState();
        const acc = state.accounts.find((a) => a.id === id);
        if (!acc) return sendJson(res, 404, { error: 'Account not found' });

        const result = await importAccountCookies(acc, body.cookiesRaw || body.cookiesJson || '');
        acc.status = result.ok ? 'ready' : 'needs_login';
        if (result.handle) acc.handle = result.handle;
        if (result.nickname) acc.nickname = result.nickname;
        acc.lastVerifiedAt = new Date().toISOString();
        acc.cooldownUntil = null;
        saveState(state);

        emitLog(
          result.ok ? 'success' : 'warn',
          `Импорт cookies [${acc.label}]: ${result.imported} шт, active=${result.ok} ${acc.handle}`
        );
        emitStateChanged();
        return sendJson(res, 200, result);
      }

      const accVerifyMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/verify$/);
      if (req.method === 'POST' && accVerifyMatch) {
        const id = accVerifyMatch[1];
        const state = loadState();
        const acc = state.accounts.find((a) => a.id === id);
        if (!acc) return sendJson(res, 404, { error: 'Account not found' });

        const result = await verifyAccountSession(acc, {
          onFrame: (d) =>
            emitFrame(d, {
              accountId: acc.id,
              accountLabel: acc.handle || acc.label,
              step: 'VERIFY',
              stepDetail: 'Проверка сессии',
            }),
        });
        acc.status = result.status;
        if (result.handle) acc.handle = result.handle;
        if (result.nickname) acc.nickname = result.nickname;
        acc.lastVerifiedAt = new Date().toISOString();
        saveState(state);

        emitLog(
          result.ok ? 'success' : 'warn',
          `Проверка сессии [${acc.label}]: status=${result.status} ${acc.handle}`
        );
        emitStateChanged();
        return sendJson(res, 200, result);
      }

      const accOpenMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/open$/);
      if (req.method === 'POST' && accOpenMatch) {
        const id = accOpenMatch[1];
        const body = await readBody(req);
        const state = loadState();
        const acc = state.accounts.find((a) => a.id === id);
        if (!acc) return sendJson(res, 404, { error: 'Account not found' });

        emitLog('info', `Открытие окна браузера для [${acc.label}]...`);
        openAccountBrowser(acc, {
          url: body.url || 'https://www.tiktok.com/',
          onStatus: (msg) => emitLog('info', `[${acc.label}] ${msg}`),
          onFrame: (d) =>
            emitFrame(d, {
              accountId: acc.id,
              accountLabel: acc.handle || acc.label,
              step: 'BROWSER',
              stepDetail: 'Браузер аккаунта',
            }),
        }).catch((err) => {
          emitLog('error', `Ошибка браузера [${acc.label}]: ${err.message}`);
        });

        return sendJson(res, 202, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/accounts/verify-all') {
        const state = loadState();
        const results = [];
        for (const acc of state.accounts) {
          const r = await verifyAccountSession(acc, {
            onFrame: (d) =>
              emitFrame(d, {
                accountId: acc.id,
                accountLabel: acc.handle || acc.label,
                step: 'VERIFY',
                stepDetail: 'Проверка сессии',
              }),
          });
          acc.status = r.status;
          if (r.handle) acc.handle = r.handle;
          if (r.nickname) acc.nickname = r.nickname;
          acc.lastVerifiedAt = new Date().toISOString();
          results.push({ id: acc.id, label: acc.label, ...r });
        }
        saveState(state);
        emitLog('info', `Проверено аккаунтов: ${results.length}`);
        emitStateChanged();
        return sendJson(res, 200, { results });
      }

      if (req.method === 'POST' && pathname === '/api/comments') {
        const body = await readBody(req);
        const text = String(body.text || '').trim();
        if (!text) return sendJson(res, 400, { error: 'text is required' });
        const state = loadState();
        const item = { id: newId('cmt'), text };
        state.comments.push(item);
        saveState(state);
        emitStateChanged();
        return sendJson(res, 201, item);
      }

      const cmtDeleteMatch = pathname.match(/^\/api\/comments\/([^/]+)$/);
      if (req.method === 'DELETE' && cmtDeleteMatch) {
        const id = cmtDeleteMatch[1];
        const state = loadState();
        state.comments = state.comments.filter((c) => c.id !== id);
        saveState(state);
        emitStateChanged();
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/targets') {
        const body = await readBody(req);
        const type = ['video', 'hashtag', 'search'].includes(body.type) ? body.type : 'video';
        let value = String(body.value || body.url || '').trim();
        if (type === 'hashtag') value = value.replace(/^#+/, '').trim();
        if (!value) return sendJson(res, 400, { error: 'value is required' });
        if (type === 'video' && !value.startsWith('http')) {
          return sendJson(res, 400, { error: 'Valid video URL starting with http is required' });
        }

        const state = loadState();
        const target = {
          id: newId('tgt'),
          type,
          value,
          maxVideos: Math.max(1, Math.min(100, Number(body.maxVideos) || 10)),
          strictMatch: body.strictMatch !== undefined ? Boolean(body.strictMatch) : type !== 'video',
          enabled: true,
          createdAt: new Date().toISOString(),
        };
        state.targets.push(target);
        saveState(state);
        emitStateChanged();
        return sendJson(res, 201, target);
      }

      const tgtMatch = pathname.match(/^\/api\/targets\/([^/]+)$/);
      if (req.method === 'PATCH' && tgtMatch) {
        const id = tgtMatch[1];
        const body = await readBody(req);
        const state = loadState();
        const tgt = state.targets.find((t) => t.id === id);
        if (!tgt) return sendJson(res, 404, { error: 'Target not found' });
        if (body.enabled !== undefined) tgt.enabled = Boolean(body.enabled);
        if (body.strictMatch !== undefined) tgt.strictMatch = Boolean(body.strictMatch);
        if (body.maxVideos !== undefined) tgt.maxVideos = Math.max(1, Math.min(100, Number(body.maxVideos)));
        saveState(state);
        emitStateChanged();
        return sendJson(res, 200, tgt);
      }

      if (req.method === 'DELETE' && tgtMatch) {
        const id = tgtMatch[1];
        const state = loadState();
        state.targets = state.targets.filter((t) => t.id !== id);
        saveState(state);
        emitStateChanged();
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/targets/preview-discover') {
        const body = await readBody(req);
        const state = loadState();
        const readyAcc =
          (body.accountId && state.accounts.find((a) => a.id === body.accountId)) ||
          state.accounts.find((a) => a.status === 'ready') ||
          state.accounts[0];

        if (!readyAcc) {
          return sendJson(res, 400, { error: 'Добавьте хотя бы один аккаунт для поиска через браузер.' });
        }

        const target =
          body.targetId
            ? state.targets.find((t) => t.id === body.targetId)
            : {
                id: 'preview',
                type: ['hashtag', 'search'].includes(body.type) ? body.type : 'hashtag',
                value: String(body.value || '').replace(/^#+/, '').trim(),
                maxVideos: Math.max(1, Math.min(50, Number(body.maxVideos) || 10)),
                strictMatch: body.strictMatch !== undefined ? Boolean(body.strictMatch) : true,
              };

        if (!target || !target.value) {
          return sendJson(res, 400, { error: 'Target or value is required' });
        }

        runner.step = 'DISCOVERING';
        runner.stepDetail = `Тестовый поиск: ${target.value}`;
        emitRunner();

        const result = await discoverVideos({
          account: readyAcc,
          target,
          headless: state.settings.headless,
          onStep: (step, detail) => {
            runner.step = step;
            runner.stepDetail = detail;
            emitRunner();
          },
          onFrame: (d) =>
            emitFrame(d, {
              accountId: readyAcc.id,
              accountLabel: readyAcc.handle || readyAcc.label,
              step: runner.step,
              stepDetail: runner.stepDetail,
            }),
        });

        runner.step = runner.active ? runner.step : 'IDLE';
        emitRunner();
        return sendJson(res, 200, result);
      }

      if (req.method === 'PUT' && pathname === '/api/settings') {
        const body = await readBody(req);
        const state = loadState();
        const timings = loadTimingsConfig();
        let next = { ...state.settings };

        if (body.preset && timings.presets[body.preset]) {
          next = { ...next, ...timings.presets[body.preset] };
        } else if (body.preset === 'custom') {
          next.preset = 'custom';
        }

        const numericFields = [
          'minDelaySec',
          'maxDelaySec',
          'watchMinSec',
          'watchMaxSec',
          'hourlyLimit',
          'dailyLimit',
          'errorCooldownMin',
        ];
        for (const f of numericFields) {
          if (body[f] !== undefined) next[f] = Math.max(1, Number(body[f]));
        }
        if (next.maxDelaySec < next.minDelaySec) next.maxDelaySec = next.minDelaySec;
        if (next.watchMaxSec < next.watchMinSec) next.watchMaxSec = next.watchMinSec;
        if (body.maxConcurrency !== undefined) {
          next.maxConcurrency = Math.max(1, Math.min(8, Number(body.maxConcurrency) || 3));
        }
        if (body.dedupMode === 'global' || body.dedupMode === 'per_account') {
          next.dedupMode = body.dedupMode;
        }
        if (body.browserEngine === 'camoufox' || body.browserEngine === 'chrome') {
          next.browserEngine = body.browserEngine;
        }
        if (body.headless !== undefined) {
          next.headless = Boolean(body.headless);
        }
        if (body.defaultProxy !== undefined) {
          next.defaultProxy = String(body.defaultProxy || '').trim();
        }

        state.settings = next;
        saveState(state);
        emitStateChanged();
        return sendJson(res, 200, next);
      }

      if (req.method === 'POST' && pathname === '/api/inspect') {
        const body = await readBody(req);
        const targetUrl = String(body.url || '').trim();
        if (!targetUrl.startsWith('http')) {
          return sendJson(res, 400, { error: 'Valid TikTok URL is required' });
        }
        const state = loadState();
        const account = body.accountId
          ? state.accounts.find((a) => a.id === body.accountId) || null
          : null;
        const result = await inspectTikTokUrl(targetUrl, account);
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/run') {
        if (runner.active) return sendJson(res, 409, { error: 'Очередь уже запущена' });
        const body = await readBody(req);
        await startQueue(body);
        return sendJson(res, 202, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/pause') {
        runner.paused = true;
        runner.pauseReason = 'USER_PAUSE';
        emitRunner();
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/resume') {
        runner.paused = false;
        runner.pauseReason = null;
        emitRunner();
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/stop') {
        runner.stopRequested = true;
        runner.paused = false;
        emitRunner();
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && pathname === '/api/logs/clear') {
        const state = loadState();
        state.logs = [];
        saveState(state);
        emitStateChanged();
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  });

  return { server, runner, closeSse: () => sseClients.forEach((r) => r.end()) };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const { server } = createApp();
  server.listen(DEFAULT_PORT, '127.0.0.1', () => {
    console.log(`TikTok Playwright Panel running at http://127.0.0.1:${DEFAULT_PORT}`);
  });
}
