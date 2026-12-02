# TikTok Playwright / Camoufox Panel

Локальная панель автоматизации TikTok на **Node.js + Camoufox (Firefox) / Patchright (Chrome)** с веб-интерфейсом (`http://127.0.0.1:3847`), одновременной работой нескольких аккаунтов, Live-экранами браузеров (`~2.5 FPS`, SSE) и гибкими таймингами.

## Запуск с нуля в 1 клик (Windows — ничего ставить вручную не нужно)

Даже если на ПК **нет Git, нет Node.js и нет браузера Camoufox**, достаточно одного файла `RUN.bat`:

### Способ 1 — один файл (самый простой)
1. Скачайте файл **[RUN.bat](https://raw.githubusercontent.com/jgchkcu-maker/tiktok-camoufox-panel/main/RUN.bat)** (правой кнопкой → *«Сохранить ссылку как...»* → `RUN.bat`, или перешлите файл другу).
2. Запустите `RUN.bat` двойным кликом.

### Способ 2 — через ZIP с GitHub
1. Нажмите зелёную кнопку **Code → Download ZIP** и распакуйте архив.
2. Запустите `RUN.bat` (или `start.bat`).

### Что сделает `RUN.bat` автоматически:
1. Если запущен отдельно (не из папки проекта) — сам скачает и распакует репозиторий в папку `tiktok-camoufox-panel`.
2. Проверит `Node.js 22+` — если его нет, сам скачает официальный **портативный Node.js v22 LTS** в `.runtime\node\` (без установщиков и без прав администратора).
3. Установит зависимости (`npm install`).
4. Скачает антидетект-браузер **Camoufox** (`npx camoufox fetch`).
5. Запустит локальный сервер и сам откроет панель `http://127.0.0.1:3847` в браузере.

При всех последующих запусках `RUN.bat` / `start.bat` пропустит установку и откроет панель за пару секунд.
Если нужно только установить/проверить окружение без запуска сервера — используйте `install.bat`.

---

## Ручной запуск (для разработчиков)

```bash
npm install
npx camoufox fetch
npm start
```

Проверка тестами:

```bash
node --test tests/core.test.js
```

## Структура проекта

- `RUN.bat` — единый автономный скрипт (скачивание, портативный Node.js 22, `npm install`, `camoufox fetch`, запуск и открытие браузера)
- `install.bat` — только установка и проверка окружения (`RUN.bat --install-only`)
- `start.bat` — быстрый запуск панели (вызывает `RUN.bat`)
- `src/server.js` — HTTP/SSE сервер, API и параллельный планировщик воркеров по аккаунтам
- `src/tiktok-worker.js` — Camoufox / Patchright воркер, поиск видео, точный Draft.js ввод кириллицы, Live-кадры
- `src/scheduler.js` — ротация аккаунтов, лимиты, кулдауны и Spintax
- `src/storage.js` — локальное хранение состояния (`data/`) и загрузка `config/timings.json`
- `public/index.html` — веб-интерфейс с мульти-экранной Live-сеткой
- `config/timings.json` — пресеты таймингов (`turbo`, `fast`, `standard`, `conservative`) и `maxConcurrency`
