# Библиотека аудио (`audioAssets`)

Функция «Библиотека аудио» позволяет переиспользовать уже загруженные на сервер песни без повторной загрузки и дублирования файлов в Supabase Storage. Работают три механизма:
- **Каталог «Библиотека аудио»** с поиском по названию песни и исполнителю (`/api/audio/search`, модальное окно в редакторе `/create` и `/edit/[id]`).
- **Автоматическая дедупликация по SHA-256** при выборе локального файла в браузере (`/api/audio/check` и `/api/audio/register`).
- **Единый счётчик использований (`usageCount`)**: файл не удаляется из хранилища, пока на него ссылается хотя бы одно караоке.

> Определение «той же песни в другом файле» (аудиоотпечатки / Content ID) в данной версии **не реализовано**: дедупликация работает исключительно по точному совпадению байтов (SHA-256).

---

## 1. Модель данных (Firestore)

### Коллекция `audioAssets/{sha256}`
ID документа — 64-символьный hex SHA-256 в нижнем регистре (он же `audioAssetId`). Чтение и запись с клиента полностью запрещены (`allow read, write: if false`).

| Поле | Тип | Описание |
|---|---|---|
| `sha256` | `string` | SHA-256 хэш байтов файла (64 hex-символа) |
| `storagePath` | `string` | Путь объекта в бакете Supabase Storage (`audio/{uid}/...`); публичный URL вычисляется функцией проекта |
| `sizeBytes` | `number` | Размер файла в байтах (до 40 МБ) |
| `mimeType` | `string` | MIME-тип из `Content-Type` объекта (`audio/*`) |
| `durationSec` | `number \| null` | Целая длительность в секундах (`1..7200`) или `null` |
| `title` | `string` | Название песни (1–120 символов) |
| `artist` | `string` | Исполнитель (0–120 символов) |
| `searchTokens` | `string[]` | Нормализованные уникальные токены длины `>= 2` (макс. 12) |
| `searchKeys` | `string[]` | Префиксы длиной `2..15` от каждого токена |
| `uploaderId` | `string \| null` | UID первого загрузчика (или `null` после удаления аккаунта при сохранении общего файла) |
| `registeredBy` | `string[]` | UID пользователей, загрузивших/зарегистрировавших этот файл (до 200; влияет на видимость приватных записей в `scope=mine`) |
| `isPublic` | `boolean` | Доступен ли файл в общем поиске каталога |
| `publicConsentAt` | `Timestamp \| null` | Время подтверждения прав на публикацию в общий каталог |
| `status` | `'active' \| 'restricted' \| 'removed'` | Вычисляемый статус: `removed` необратим; при `restrictedReportIds.length > 0 \|\| staffRestricted` → `restricted`; иначе `active` |
| `restrictedReportIds` | `string[]` | ID открытых copyright-жалоб на треки с этим аудио |
| `staffRestricted` | `boolean` | Ручное ограничение со стороны персонала (`moderator`/`admin`) |
| `removedAt` | `Timestamp \| null` | Время удаления файла по авторским правам или модерацией |
| `removedReason` | `string \| null` | Причина удаления |
| `usageCount` | `number` | Транзакционный счётчик ссылающихся караоке (`>= 0`) |
| `zeroSince` | `Timestamp \| null` | Время, с которого `usageCount == 0` (для 7-дневного GC) |
| `lastRecountAt` | `Timestamp` | Время последнего пересчёта `usageCount` |
| `createdAt`, `updatedAt` | `Timestamp` | Временные метки |

### Расширения существующих коллекций
- **`karaokes/{id}`**: добавлено поле `audioAssetId?: string | null` (+ существующее `audioSha256?: string | null`). В `firestore.rules` изменение `audioAssetId` и `audioSha256` с клиента после создания документа запрещено — эти поля обновляет только сервер через Admin SDK (`/api/audio/attach`, `/api/audio/detach`).
- **`reports/{reportId}`**: для жалоб `copyright` при наличии `karaoke.audioAssetId` заполняется `audioAssetId: string`.
- **`blockedAudioHashes/{sha256}`**: документ `{ sha256, reportId: string | null, createdAt }`; `reportId` может быть `null`, если файл удалён вручную через админку `/admin/audio`.

---

## 2. Поток работы пользователя и бэкенда

```text
[1] Пользователь выбирает локальный аудиофайл в /create или /edit/[id]
      │
      ├─► В браузере считается SHA-256 (Web Crypto API)
      ├─► POST /api/audio/check { sha256 }
      │     ├── 422 blocked_hash ──────────────────────► Сообщение об удалении по АП, загрузка прервана
      │     ├── 409 asset_unavailable ─────────────────► Сообщение о временной недоступности
      │     ├── 200 { exists: true, asset } ───────────► Диалог «Этот файл уже есть на сервере»:
      │     │                                              использовать существующий без загрузки
      │     └── 200 { exists: false } ─────────────────► Ввод метаданных (название, исполнитель,
      │                                                    чекбокс «Сделать доступным в библиотеке аудио»)
      │                                                    ↓
      │                                              POST /api/storage/upload -> PUT в Supabase
      │                                                    ↓
      │                                              POST /api/audio/register { storagePath, title, ... }
      │                                                (сервер сам стримит файл, считает SHA-256,
      │                                                 проверяет blockedAudioHashes / гонки, при дубле
      │                                                 удаляет лишний объект и возвращает канонический ID)
      │
[2] Или: «Выбрать из библиотеки» -> GET /api/audio/search?q=...&scope=public|mine
      │
[3] Сохранение / публикация караоке в Firestore -> POST /api/audio/attach { karaokeId, audioAssetId }
      │   (в одной транзакции: -1 старому активу, +1 новому активу, сброс zeroSince,
      │    при замене удалённого аудио снимает restrictedReason="audio_removed:..." и пишет лог content_restored)
      │
[4] Удаление трека (Creator Studio / админка) -> POST /api/audio/detach (или /api/admin/karaokes/release)
      │   (в транзакции: usageCount - 1; при 0 выставляет zeroSince, файл не удаляется сразу)
      │
[5] Ежедневный Cron (/api/cron/stale-reports) -> gcAudioAssets(db)
      └── удаляет из Supabase и audioAssets активы с usageCount == 0 старше 7 дней
```

---

## 3. API-роуты и коды ошибок

Общий формат ошибок: `{ error: string, code: string }`.
Уровни доступа (`lib/audio/http.ts`):
- **L1** (`requireAudioAccess(req, 'L1', bucket)`): авторизованный пользователь Firebase Auth с неподтверждённым или подтверждённым email, не забанен (`users/{uid}.banned` с `verifyIdToken(token, true)`).
- **L2** (`requireAudioAccess(req, 'L2', bucket)`): требования L1 + подтверждённая почта (`email_verified`) + отсутствие активного ограничения `users/{uid}.restrictions.upload`.

| Роут | Доступ / лимит (`lib/audio/rate-limit.ts`) | Входные данные | Ответы / ошибки |
|---|---|---|---|
| `POST /api/audio/check` | L2 / 30 в мин | `{ sha256: string (64 hex) }` | `200 { exists: false \| true, asset? }`, `400 validation`, `401 unauthorized`, `403 forbidden/banned`, `422 blocked_hash`, `409 asset_unavailable`, `429 rate_limited` |
| `GET /api/audio/search` | L1 / 30 в мин | `?q=...&scope=public\|mine` | `200 { items: PublicAsset[] }`, `400 query_too_short` (`q` задан, но токенов `< 2` символов нет) / `validation`, `401`, `403 banned`, `429` |
| `POST /api/audio/register` | L2 / 20 в час (`maxDuration = 60`) | `{ storagePath, title, artist?, durationSec?, isPublic?, rightsConfirmed? }` | `200 { assetId, url, deduplicated }`, `400 validation`, `403 forbidden/banned`, `404 not_found`, `409 asset_unavailable`, `413 too_large`, `415 not_audio`, `422 blocked_hash`, `429`, `501/502 storage_error` |
| `POST /api/audio/attach` | L2 / 60 в час (только `authorId`) | `{ karaokeId, audioAssetId }` | `200 { audioUrl }`, `400 validation`, `403 forbidden/banned`, `404 not_found` (в т.ч. чужой приватный актив), `409 asset_unavailable`, `422 blocked_hash`, `429` |
| `POST /api/audio/detach` | L1 / 60 в час (только `authorId`) | `{ karaokeId }` | `200 { ok: true, released, assetId }`, `400`, `403 forbidden/banned`, `404`, `429` |
| `PATCH /api/audio/[id]` | L1 / 30 в час (только `uploaderId`) | `{ title?, artist?, isPublic?, rightsConfirmed? }` | `200 { asset: PublicAsset }`, `400`, `403 forbidden/banned`, `404`, `409 asset_unavailable`, `429` |
| `POST /api/audio/account-cleanup` | L1 | `{}` | `200 { ok: true, releasedTracks, detachedAssets, deletedAssets }` |
| `GET /api/admin/audio` | `requireStaff` | `?status=all\|restricted\|removed` или `?id=<sha256>` | `200 { items: AdminAudioAssetItem[] }`, `400 validation`, `401/403` |
| `POST /api/admin/audio/[id]/action` | `requireStaff` | `{ action: 'restrict' \| 'restore' \| 'remove', note? }` (`note` обязателен для `remove`) | `200 { ok: true, status }`, `400 validation`, `401/403`, `404`, `409 asset_unavailable` (`restore` на `removed`) |
| `POST /api/admin/karaokes/release` | `requireStaff` | `{ karaokeId }` | `200 { ok: true, released, assetId }`, `400/401/403` |

---

## 4. Алгоритм поиска (`lib/audio/search.ts`)

1. **`normalizeText(s)`**: `NFKC` → `NFD` → удаление диакритики (`\p{M}+`, включая преобразование `ё → е`, `й → и` с сохранением казахских букв `қ, ғ, ң, ү, ұ, ө, һ, ә, і`) → `toLowerCase()` → замена не-букв/не-цифр на пробел → `trim()`.
2. **`tokenize(s)`**: разбивка по пробелу, фильтрация токенов длиной `< 2`, дедупликация с сохранением порядка, максимум `MAX_SEARCH_TOKENS = 12` токенов.
3. **`buildSearchKeys(tokens)`**: для каждого токена префиксы от длины `2` до `min(token.length, 15)`.
4. **Запрос в Firestore (`searchAudioAssets`)**:
   - Максимум 100 символов запроса (`MAX_SEARCH_QUERY_LENGTH = 100`).
   - При непустом `q` выбирается один **primary key** — самый длинный токен запроса, обрезанный до 15 символов.
   - Для `scope=public`: при пустом `q` возвращает топ-20 активных публичных записей по `usageCount DESC`; при непустом `q` запрашивает до 40 кандидатов по `where('status', '==', 'active').where('isPublic', '==', true).where('searchKeys', 'array-contains', primaryKey).orderBy('usageCount', 'desc').limit(40)`, затем в памяти оставляет только те, у которых **каждый** токен запроса является префиксом хотя бы одного `searchTokens` актива, и возвращает первые 20.
   - Для `scope=mine`: загружает до 50 активных активов по `where('status', '==', 'active').where('registeredBy', 'array-contains', uid).orderBy('createdAt', 'desc').limit(50)` и фильтрует в памяти по `matchesQueryTokens`.

---

## 5. Интеграция с модерацией (`lib/audio/moderation-hooks.ts`)

1. **Подача жалобы `copyright` (`onCopyrightClaimFiled`)**: связывает `reports/{id}.audioAssetId = karaoke.audioAssetId`, добавляет `reportId` в `audioAssets/{id}.restrictedReportIds` и переводит статус в `restricted` (лог `audio_asset_restricted`). Другие караоке, уже использующие это аудио, **не скрываются** на этапе жалобы, но новые привязки и поиск этого актива блокируются.
2. **Удаление по авторским правам или админ-действие `remove` (`onCopyrightRemoval` через `transitionReport` и `executeAdminAudioAction`)**:
   - Ставит `status = 'removed'`, `removedAt`, `removedReason`.
   - Удаляет файл из Supabase Storage (`removeObject(storagePath)`).
   - Записывает `blockedAudioHashes/{sha256}` (`reportId` или `null` при ручном удалении из админки).
   - Батчами по 400 переводит все не-`restricted` и не-`removed` треки с этим `audioAssetId` в `visibility = 'restricted'`, `restrictedReason = 'audio_removed:' + assetId`, сохраняя `visibilityBeforeRestriction`, отправляет их авторам уведомления `restriction` (без выдачи страйков авторам других треков) и пишет `audio_asset_removed` в `moderationLog`.
   - В редакторе трек с `restrictedReason` вида `audio_removed:...` показывает жёлтый баннер; после привязки нового активного аудио через `/api/audio/attach` видимость автоматически восстанавливается в `visibilityBeforeRestriction` с записью `content_restored`.
3. **Закрытие copyright-жалобы без удаления (`onCopyrightClaimCleared`)**: удаляет `reportId` из `restrictedReportIds`; возвращает `status = 'active'` (и логирует `audio_asset_restored`) только если список жалоб пуст **и** `staffRestricted === false`.
4. **Принятие апелляции на copyright-удаление (`onCopyrightRemovalReverted` в `decideAppeal`)**: удаляет `blockedAudioHashes/{sha256}`, если его `reportId` совпадает с отменённой жалобой; актив остаётся `removed` (файл уже удалён из хранилища), целевой трек остаётся `restricted` (`audio_removed:${assetId}`) с сохранённым `visibilityBeforeRestriction`, а в уведомление `appeal_result` добавляется пояснение о необходимости загрузить или выбрать другой аудиофайл.

---

## 6. Сборщик мусора и пересчёт (`lib/audio/gc.ts`)

Вызывается в `GET /api/cron/stale-reports` после `runModerationCron(db)` в отдельном `try/catch` с бюджетом времени `45 000 мс`:
- **Шаг A**: до 100 активов `usageCount == 0` и `status == 'active'`:
  - Пересчитывает реальные ссылки в `karaokes` (`.where('audioAssetId', '==', id).count().get()`).
  - Если реальных ссылок `> 0` — исправляет `usageCount` и сбрасывает `zeroSince = null`.
  - Если `0` и `zeroSince == null` — фиксирует текущее время в `zeroSince`.
  - Если `zeroSince` старше **7 дней** — транзакционно удаляет документ `audioAssets/{id}` и объект из Supabase Storage (запись в `blockedAudioHashes` **не** создаётся).
- **Шаг B**: до 50 `active`-активов, отсортированных по возрастанию `lastRecountAt` — сверяет `usageCount` и `zeroSince` с реальными ссылками и обновляет `lastRecountAt`. Активы со статусом `restricted` и `removed` не трогаются.

---

## 7. Миграция существующих треков (`scripts/migrate-audio-assets.ts`)

Последовательный возобновляемый скрипт (обрабатывает по 1 файлу за раз пачками по 100 документов по `FieldPath.documentId()`):

```bash
# 1. Пробный запуск без изменений в БД и Storage (dry-run по умолчанию):
npx tsx --env-file=.env.local scripts/migrate-audio-assets.ts

# 2. Пробный прогон или миграция с ограничением числа кандидатов:
npx tsx --env-file=.env.local scripts/migrate-audio-assets.ts --apply --limit 50

# 3. Полная миграция без удаления старых файлов:
npx tsx --env-file=.env.local scripts/migrate-audio-assets.ts --apply

# 4. Повторный проход с очисткой старых дублей в Supabase Storage (только после проверки п. 3!):
npx tsx --env-file=.env.local scripts/migrate-audio-assets.ts --apply --delete-duplicates
```

Поведение и защита:
- `--delete-duplicates` без `--apply` немедленно завершается с кодом `1`.
- Документы, уже имеющие `audioAssetId`, без `audioUrl`, с внешним URL (не из Supabase-бакета проекта) пропускаются; при обрыве скрипт безопасно запускается повторно.
- Найденные в `blockedAudioHashes` или уже удалённые активы пропускаются и попадают в массив `manualReview` отчёта.
- Удаление старого дубля выполняется только если в `karaokes` больше нет ни одного документа с прежним `audioUrl`.
- Созданные миграцией активы имеют `isPublic: false` и `durationSec: null`.

---

## 8. Известные ограничения

- **Точное совпадение байтов**: разные битрейты/форматы/метаданные (ID3-теги) одного и того же трека дают разные SHA-256 и считаются разными файлами.
- **Per-instance rate limiting**: лимиты в `lib/audio/rate-limit.ts` хранятся в памяти инстанса (в serverless на Vercel с несколькими холодными инстансами лимит приблизительный).
- **Локальный режим без Supabase (`idb:<id>`)**: если переменные Supabase не настроены и аудио сохранено в IndexedDB браузера, регистрация в `audioAssets` не выполняется.
- **Устаревшие треки до запуска миграции**: пока не выполнен `scripts/migrate-audio-assets.ts --apply`, старые треки не имеют `audioAssetId` и очищаются прежним способом при удалении файла.
- **Совместный файл при удалении по АП / админом**: удаление `audioAssets/{id}` скрывает (`visibility = 'restricted'`) все привязанные к нему треки с сохранением их исходной видимости; авторы могут самостоятельно восстановить трек, выбрав другое аудио в редакторе.
- **Серверное управление ссылкой в `karaokes`**: после создания документа клиентские правила Firestore запрещают напрямую менять `audioAssetId` и `audioSha256` — привязка и отвязка идут через API.
