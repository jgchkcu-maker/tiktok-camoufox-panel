# TikTok Playwright Panel

Локальная панель автоматизации TikTok на **Node.js + Camoufox / Patchright** с веб-интерфейсом (`http://127.0.0.1:3847`), поддержкой мультиаккаунта, живым стримом браузеров (SSE) и гибкими таймингами.

## Быстрый старт (Windows)

1. Установите **Node.js 22+** с [nodejs.org](https://nodejs.org/).
2. Запустите `install.bat` — скрипт проверит Node.js, установит npm-зависимости и скачает браузер **Camoufox**.
3. Запустите `start.bat` — поднимет локальный сервер на `http://127.0.0.1:3847` и автоматически откроет панель в браузере.

## Ручные команды

```bash
npm install
npx camoufox fetch
npm start
```

Запуск тестов:

```bash
node --test tests/core.test.js
```

## Структура проекта

- `src/server.js` — HTTP/SSE сервер, API и параллельный планировщик воркеров по аккаунтам
- `src/tiktok-worker.js` — работа с Camoufox / Patchright, поиск видео и публикация комментариев
- `src/scheduler.js` — ротация аккаунтов, лимиты, кулдауны и Spintax
- `src/storage.js` — хранение состояния, истории и загрузка `config/timings.json`
- `public/index.html` — веб-интерфейс с Live-сеткой браузеров
- `config/timings.json` — пресеты задержек (`turbo`, `fast`, `standard`, `conservative`) и `maxConcurrency`
