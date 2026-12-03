# Бесплатный деплой: Vercel + Firebase + Supabase

| Часть | Сервис | Тариф |
|---|---|---|
| Сайт (Next.js) | Vercel | Hobby, бесплатно. Только для некоммерческого использования: реклама, донаты или платные функции требуют тарифа Pro |
| Вход и база | Firebase Authentication + Firestore | Spark, бесплатно |
| Аудио, обложки, шрифты | Supabase Storage | Free, 1 ГБ |

Карта ни для одного из них не нужна.

## 1. Firebase (вход и база)

1. [Firebase Console](https://console.firebase.google.com/) → проект `karaoke-craft`.
2. **Authentication → Sign-in method → Email/Password → Enable.**
3. **Firestore Database → Create database** (режим production, регион любой).
4. Опубликовать правила из репозитория:
   ```bash
   npx firebase-tools login
   npx firebase-tools deploy --only firestore:rules
   ```
   или вставить `firestore.rules` в Firebase Console → Firestore → Rules → Publish.
5. **Authentication → Settings → Authorized domains → Add domain**: добавить домен сайта, например `karaokecraft.vercel.app`. Без этого вход на опубликованном сайте не сработает.

Подробности о данных и правилах лежат в [FIREBASE.md](FIREBASE.md).

## 2. Supabase (файлы)

1. [supabase.com](https://supabase.com/) → New project (бесплатный тариф).
2. **SQL Editor** → выполнить [supabase/storage.sql](../supabase/storage.sql). Скрипт создаёт публичный бакет `uploads` (до 40 МБ на файл, только аудио, шрифты и картинки).
3. **Project Settings → API Keys**: скопировать `Project URL`, публичный ключ (`sb_publishable_…` или `anon`) и **секретный** ключ (`sb_secret_…` или `service_role`).
4. Для локальной разработки создать `.env.local` по образцу [.env.example](../.env.example).

Как устроена загрузка: браузер просит у `/api/storage/upload` одноразовую подписанную ссылку. Роут проверяет вход, подтверждённую почту и бан, затем браузер отправляет файл прямо в Supabase. Поэтому файлы не упираются в лимит тела запроса Vercel. Удаление файлов идёт через `/api/storage/delete`. Обоим роутам нужен секретный ключ `SUPABASE_SERVICE_ROLE_KEY`.

Если секретного ключа нет, сайт загружает файлы напрямую публичным ключом. Это работает только с политикой из [supabase/storage.dev.sql](../supabase/storage.dev.sql) и годится лишь для отдельного тестового проекта.

## 3. Vercel (сайт)

1. Залить проект на GitHub.
2. [vercel.com](https://vercel.com/) → Add New → Project → выбрать репозиторий. Framework определится как Next.js.
3. **Settings → Environment Variables** (Production и Preview):

   | Переменная | Что это |
   |---|---|
   | `NEXT_PUBLIC_SITE_URL` | Адрес сайта для ссылок и sitemap, например `https://karaokecraft.vercel.app` |
   | `NEXT_PUBLIC_SUPABASE_URL` | Project URL из Supabase |
   | `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Публичный ключ Supabase |
   | `NEXT_PUBLIC_SUPABASE_BUCKET` | `uploads` |
   | `SUPABASE_SERVICE_ROLE_KEY` | **Секретный** ключ Supabase. Без приставки `NEXT_PUBLIC_`, иначе он попадёт в браузер |
   | `NEXT_PUBLIC_CONTACT_EMAIL`, `NEXT_PUBLIC_OPERATOR_NAME` | Необязательно: контакт и владелец для документов сайта, по умолчанию из `lib/legal.ts` |
   | `NEXT_PUBLIC_ALIGNER_URL` | Необязательно: постоянный адрес сервиса авто-тайминга, когда он переедет на сервер (CSP подхватит его сам) |

4. Deploy. После каждого push в `main` сайт пересобирается сам, поэтому изменения сначала проверяйте в отдельной ветке (Vercel даёт для неё preview-адрес).

## Порядок выкатки обновления от 21.11.2026 (ветка `fix/public-launch`)

Порядок важен: правила и код выкатываются отдельно.

1. **Подтвердите почту своего админ-аккаунта** (ссылка из письма или «Отправить ещё раз» на сайте). Новые правила пускают публикацию треков и отзывов только с подтверждённой почтой.
2. **Опубликуйте `firestore.rules`.** Старый код сайта с новыми правилами в основном работает. Исключения: смена тега в старом коде не сохранится, а треки и отзывы с неподтверждённой почты пропадут без сообщения. Поэтому шаг 3 делайте сразу за этим.
3. **Слейте ветку в `main`** и дождитесь сборки Vercel. Новый код, наоборот, работает и со старыми правилами, кроме удаления аккаунта: оно честно откажет, ничего не удалив.
4. **Админка → Пользователи → «Зарезервировать теги»**: закрепляет теги профилей, созданных до резервирования.
5. **Добавьте `SUPABASE_SERVICE_ROLE_KEY` в Vercel** и пересоберите сайт (Deployments → Redeploy). Проверьте загрузку песни на 8–10 МБ: она должна пройти.
6. **Закройте анонимную загрузку**: в Supabase → SQL Editor выполните
   `drop policy if exists "uploads: anyone can upload" on storage.objects;`
7. Проверьте: загрузка обложки и песни работает; на сайте без входа нельзя загрузить файл; удаление трека в Creator Studio убирает и его файлы; удаление тестового аккаунта проходит до конца.

**Не объявляйте сайт публично, пока не выполнен шаг 6.** До него анонимная загрузка в бакет открыта, а политика конфиденциальности уже обещает, что загружать файлы могут только вошедшие пользователи с подтверждённой почтой. До шага 5 удаление аккаунта честно отказывает («на сервере не настроено удаление файлов»).

## Что важно перед публичным запуском

- **Документы и закон**: см. `docs/PUBLISH_AUDIT.md` (не коммитьте его в публичный репозиторий до закрытия пунктов). Там перечислены требования законов РК, что уже сделано в коде и что нужно решить с юристом.
- **Жалобы**: закон РК «Об онлайн-платформах и онлайн-рекламе» требует мотивированного ответа на жалобу не позднее 20 календарных дней. Жалобы с сайта видны в `/admin/reports`, там же можно ответить заявителю. На почту `karaokecraft1@gmail.com` поставьте автоответ, подтверждающий получение письма.
- **Лимиты бесплатных тарифов**: Supabase — 1 ГБ хранилища и около 2 ГБ трафика в месяц, этого хватит примерно на 200 треков по 5 МБ. Firebase Spark — 50 000 чтений и 20 000 записей в день. Сейчас сайт при каждом открытии загружает все коллекции целиком, поэтому чтения расходуются быстро. При росте нужно перейти на запросы по страницам.

## Переменные для Firebase Admin SDK и Cron (модерация)

Серверные API-роуты модерации, апелляций и cron используют `firebase-admin` (инициализация в `lib/firebase/admin.ts`).

### Как создать ключ сервисного аккаунта Firebase
1. Откройте [Firebase Console](https://console.firebase.google.com/) → выберите проект `karaoke-craft` → значок шестерёнки → **Project settings** → вкладка **Service accounts**.
2. Нажмите **Generate new private key** и сохраните `.json`-файл (файл с ключом никогда не коммитьте в репозиторий — паттерны `*firebase-adminsdk*.json`, `*service-account*.json`, `serviceAccount*.json` добавлены в `.gitignore`).
3. Добавьте переменную окружения в **Vercel Project Settings → Environment Variables** (и при локальной разработке в `.env.local`):
   - Основной способ: `FIREBASE_SERVICE_ACCOUNT_JSON` — содержимое JSON-файла в одну строку.
   - Запасной способ: `FIREBASE_CLIENT_EMAIL` и `FIREBASE_PRIVATE_KEY` (с сохранением `\n` в приватном ключе; код автоматически преобразует `\\n` в переводы строк).

### Переменная для Vercel Cron
- `CRON_SECRET` — случайный секрет для ежедневной задачи `vercel.json` (`/api/cron/stale-reports`, расписание `0 3 * * *` UTC). Vercel автоматически передаёт заголовок `Authorization: Bearer $CRON_SECRET`. Тот же cron запускает `gcAudioAssets(db)` для пересчёта `usageCount` и очистки неиспользуемых `audioAssets` старше 7 дней.

## Порядок выкатки функции «Библиотека аудио» (`audioAssets`)

1. **Опубликуйте `firestore.rules` и `firestore.indexes.json`** (`npx firebase deploy --only firestore:rules,firestore:indexes`) и дождитесь в Firebase Console перехода всех 5 новых индексов `audioAssets` в статус **Enabled**.
2. **Задеплойте код приложения** (`next build` / Vercel) с новыми роутами `/api/audio/*`, `/admin/audio`, хуками модерации и задачей GC в cron.
3. **Запустите пробную миграцию (dry-run):** `npx tsx --env-file=.env.local scripts/migrate-audio-assets.ts` — проверьте итоговый отчёт и список `manualReview` (если найдутся хэши из `blockedAudioHashes`).
4. **Выполните миграцию метаданных без удаления файлов:** `npx tsx --env-file=.env.local scripts/migrate-audio-assets.ts --apply` (при большом числе треков можно идти батчами с `--limit N`).
5. **Только после проверки воспроизведения всех треков и отсутствия регрессий** при желании удалите дубликаты в Supabase Storage командой `npx tsx --env-file=.env.local scripts/migrate-audio-assets.ts --apply --delete-duplicates`. Подробности — в [docs/AUDIO_LIBRARY.md](AUDIO_LIBRARY.md).
