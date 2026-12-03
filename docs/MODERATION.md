# Система жалоб, модерации, авторских прав и апелляций

Документация описывает реализованную в KaraokeCraft архитектуру модерации, обработки авторских прав (по образцу DMCA 14+14 дней), трёхуровневых санкций и апелляций.

---

## 1. Модель данных (Firestore)

### Коллекция `reports/{reportId}`
| Поле | Тип | Описание |
| --- | --- | --- |
| `type` | `'copyright' \| 'spam' \| 'abuse' \| 'illegal' \| 'other'` | Категория жалобы |
| `targetType` | `'karaoke' \| 'comment' \| 'user'` | Тип объекта жалобы |
| `targetId` | `string` | ID трека, комментария или пользователя |
| `targetOwnerId` | `string` | UID владельца объекта |
| `reporterId` | `string` | UID отправителя жалобы |
| `reason` | `string` | Код причины из закрытого списка `REPORT_REASONS[type]` |
| `details` | `string` | Комментарий (0–2000; обязателен для `other` и ≥ 20 для `copyright`) |
| `status` | `'open' \| 'in_review' \| 'resolved' \| 'rejected' \| 'stale'` | Статус жалобы |
| `resolution` | `ReportResolution \| null` | Итог (`content_removed`, `content_restricted`, `user_restricted`, `user_banned`, `warning`, `no_violation`, `target_deleted`, `duplicate`, `expired`) |
| `moderatorId` | `string \| null` | UID модератора или `'system'` |
| `moderatorNote` | `string \| null` | Комментарий к решению (обязателен для ключевых решений) |
| `groupKey` | `string` | `${targetType}:${targetId}` для группировки в очереди |
| `createdAt`, `updatedAt`, `resolvedAt` | `Timestamp` / `Timestamp \| null` | Временные метки |

Дополнительные поля при `type === 'copyright'`:
- `claimant`: `{ name, email, organization, relationship: 'owner' \| 'authorized_agent' }`
- `originalWorkUrl`: `https://...`
- `statementGoodFaith`, `statementAccuracy`: `true`
- `signature`: `string`
- `noticeSentToAuthorAt`, `counterNoticeDeadline`: `Timestamp` (`+14 дней`)
- `counterNoticeId`: `string \| null`
- `restoreAfter`: `Timestamp \| null` (`+14 дней` с момента подачи встречного заявления)

### Коллекция `counterNotices/{id}`
- `reportId`, `authorId`, `statement` (20–2000), `signature`, `contactEmail`, `createdAt`, `status` (`'pending' \| 'accepted' \| 'rejected'`).

### Коллекция `appeals/{id}`
- `subjectType`: `'moderation_action' \| 'ban' \| 'strike'`
- `subjectId`: ID жалобы / трека / пользователя (для `ban`)
- `userId`, `text` (20–2000), `status`: `'open' \| 'accepted' \| 'rejected'`
- `reviewedBy`, `reviewerNote`, `originalActorId`, `targetType`, `targetId`, `createdAt`, `resolvedAt`

### Коллекция `moderationLog/{id}`
Неизменяемый журнал (append-only, запись только через Admin SDK):
- `actorId` (`uid` или `'system'`), `action`, `targetType`, `targetId`, `reportId`, `before`, `after`, `note`, `createdAt`.
- Разрешённые значения `action`: `report_created`, `report_status_changed`, `content_restricted`, `content_removed`, `content_restored`, `user_restricted`, `user_unrestricted`, `user_banned`, `user_unbanned`, `strike_added`, `strike_revoked`, `counter_notice_created`, `counter_notice_decided`, `appeal_created`, `appeal_decided`, `report_marked_stale`, `role_changed`, `audio_asset_restricted`, `audio_asset_restored`, `audio_asset_removed`.
- Поддерживаемый `targetType` для событий аудиоактивов: `'audio_asset'`.

### Коллекция `blockedAudioHashes/{sha256}`
- Документы с ID равным SHA-256 хэшу аудиофайла удалённого за нарушение авторских прав (`sha256`, `reportId`, `createdAt`). Чтение и запись с клиента полностью запрещены.

### Расширения существующих коллекций
- **`users/{uid}`**: `role` (`'user' \| 'moderator' \| 'admin'`), `banned` (`boolean`), `banReason`, `bannedUntil`, `bannedBy`, `bannedByRole`, `restrictions` (`{ upload: Timestamp \| null, review: Timestamp \| null }`), `copyrightStrikes` (`Array<{ reportId, createdAt, revokedAt }>`).
- **`reports/{id}`**: для жалоб `copyright` может заполняться `audioAssetId: string | null`.
- **`karaokes/{id}`**: `visibility` расширено до `'public' \| 'unlisted' \| 'private' \| 'restricted' \| 'removed'`; добавлены `visibilityBeforeRestriction`, `restrictedReason`, `audioSha256`, `audioAssetId`.
- **`audioAssets/{sha256}`**: общие аудиофайлы (server-only, см. [docs/AUDIO_LIBRARY.md](AUDIO_LIBRARY.md)). При copyright-жалобе на трек с `audioAssetId` актив переводится в `restricted`, а при подтверждённом удалении аудио удаляется из Storage и скрываются (`audio_removed:<assetId>`) все связанные треки без страйков другим авторам. При удалении трека или аккаунта ссылка освобождается через `/api/audio/detach` или `/api/audio/account-cleanup`, не затрагивая файлы с `usageCount > 0`.
- **`comments/{id}`**: `visibility` (`'public' \| 'removed'`, документы без поля трактуются как `'public'`), `hiddenByBan`.
- **`notifications/{id}`**: серверные модерационные уведомления с `kind`, `title`, `body`, `relatedId`, `read`, `createdAt`.

---

## 2. Жизненный цикл жалобы и разделение очереди

```
                   +---> [in_review] ---+
                   |         |          |
   (создание) ---> [open] <--+          +--> [resolved] / [rejected]
                     |                  |
                     +---- (stale) -----+--> [stale]
```

Закрытые статусы (`resolved`, `rejected`, `stale`) терминальны: повторная смена статуса запрещена (`409 Conflict`).

Условия автоматического перевода в `stale` (`markStaleReports()`, `actorId = 'system'`):
1. Целевой объект удалён или имеет `visibility === 'removed'` → `resolution: 'target_deleted'`.
2. Владелец целевого объекта имеет активный бан → `resolution: 'target_deleted'`.
3. По тому же `groupKey` есть более поздняя жалоба `resolved` с `content_removed` или `user_banned` → `resolution: 'duplicate'`.
4. Жалоба (кроме `type === 'copyright'`) находится в `open`/`in_review` дольше 30 дней по `updatedAt` → `resolution: 'expired'`.

---

## 3. Авторские права (DMCA 14 + 14 дней) и страйки

1. **Подача жалобы `copyright`**:
   - Валидируется заявитель, `https://`-ссылка на оригинал, оба подтверждения и подпись.
   - Трек мгновенно переводится в `visibility: 'restricted'`, предыдущая видимость (`public` / `unlisted` / `private`) сохраняется в `visibilityBeforeRestriction`.
   - Автор получает уведомление `copyright_notice`, устанавливается срок `counterNoticeDeadline = +14 дней`.
2. **Встречное заявление (`POST /api/counter-notices`)**:
   - Автор может оспорить активную жалобу до истечения 14 дней.
   - Жалоба переходит в `in_review`, устанавливается `restoreAfter = +14 дней`, заявитель получает уведомление с контактным email (`CONTACT_EMAIL` из `lib/legal.ts`).
3. **Автоматика cron (`GET /api/cron/stale-reports`)**:
   - Если за 14 дней встречное заявление не подано — трек переводится в `visibility: 'removed'`, его `audioSha256` добавляется в `blockedAudioHashes`, автору выдаётся страйк.
   - Если встречное заявление подано и прошло 14 дней `restoreAfter` без решения модератора — жалоба закрывается как `no_violation`, видимость трека восстанавливается в `visibilityBeforeRestriction`.
4. **Система страйков (активное окно 90 дней)**:
   - **1 страйк**: предупреждение (`kind: 'strike'`).
   - **2 страйка**: ограничение загрузки (`restrictions.upload`) на 7 дней + уведомление `restriction`.
   - **3 страйка**: бессрочный бан аккаунта + скрытие контента (`owner_banned`).
   - При снятии страйка (`POST /api/admin/strikes/revoke` или принятии апелляции администратором) последствия автоматически пересчитываются.

### Известное ограничение фильтрации аудио по SHA-256
`blockedAudioHashes` проверяет точное совпадение SHA-256 байтов файла (`/api/storage/upload` и `/api/storage/confirm`). Перекодирование, обрезка или изменение битрейта меняет хэш. Перцептивный аудиофингерпринтинг / Content ID в данную версию намеренно не включён.

---

## 4. Трёхуровневые санкции и немедленный эффект бана

| Уровень | Механизм | Где проверяется |
| --- | --- | --- |
| **1. Контент** | `karaokes.visibility`: `restricted` (видит автор и staff, скачивание отключено) и `removed` (скрыт от всех, включая автора); `comments.visibility = 'removed'` | Firestore Rules, клиентские запросы (`canViewKaraoke`), API |
| **2. Ограничения пользователя** | `users.restrictions.upload` / `users.restrictions.review` (`Timestamp`) | Firestore Rules (`uploadAllowed`, `reviewAllowed`), `/api/storage/upload` |
| **3. Бан аккаунта** | `users.banned = true`, `bannedUntil`, `banReason` + `auth.revokeRefreshTokens(uid)` | `authenticateRequest()` на каждом серверном роуте + `notBanned()` в Rules |

**Немедленный эффект бана:** `auth.updateUser(uid, { disabled: true })` не используется, поэтому забаненный пользователь может войти в Firebase Auth и перенаправляется (`BanGate` / `/login`) исключительно на `/appeal`. Поскольку ID-токен Firebase после `revokeRefreshTokens` может жить до 1 часа, каждый серверный роут (кроме `GET /api/me/ban-status` и `POST /api/appeals`) проверяет `verifyIdToken(token, true)` **и** актуальное состояние `users/{uid}.banned` в Firestore, немедленно отвечая `403` с кодом `"banned"`.

---

## 5. Роли (`user`, `moderator`, `admin`)

- **Клиентский SDK**: не может изменять `role`, `banned`, `banReason`, `bannedUntil`, `restrictions`, `copyrightStrikes`, `status` (даже администратор не может менять их напрямую с клиента — только через серверные API).
- **Модератор (`moderator`)**: работает с очередью жалоб (`/admin/reports`), треками (`/admin/tracks`), апелляциями (`/admin/appeals`), видит логи по объектам активной очереди. Не может банить/ограничивать `admin`, снимать бан от `admin`, снимать страйки или менять роли.
- **Администратор (`admin`)**: все права модератора + полный журнал модерации (`/api/admin/moderation/log`), снятие страйков, управление ролями (`POST /api/admin/users/role`, с защитой от снятия роли `admin` с самого себя).

---

## 6. Уведомления (`/notifications`)

- **Социальные (клиентские)**: `like`, `comment`, `reply`, `playlist`, `follow`, `download` — создание разрешено в `firestore.rules` при совпадении `actorId == auth.uid`.
- **Модерационные (только сервер)**: `report_decision`, `copyright_notice`, `counter_notice_result`, `ban`, `restriction`, `strike`, `appeal_result` — клиентское создание и удаление до удаления аккаунта запрещены в Rules.

---

## 7. API-роуты модерации и хранилища

| Метод и путь | Доступ | Назначение / основные коды ответов |
| --- | --- | --- |
| `POST /api/reports` | Авторизованный (не забанен) | Создание жалобы (`201`, `400`, `403 self_report/banned`, `404`, `409 duplicate_report`, `429 rate_limit`) |
| `GET /api/reports/mine` | Авторизованный | Список отправленных пользователем жалоб |
| `POST /api/reports/sync-target` | Авторизованный | Перевод активных жалоб в `stale (target_deleted)` после удаления трека/отзыва |
| `POST /api/counter-notices` | Автор трека (не забанен) | Подача встречного заявления по copyright (`201`, `403`, `404`, `409`) |
| `GET /api/counter-notices/mine` | Авторизованный | Встречные заявления и открытые copyright-претензии по трекам автора |
| `POST /api/karaokes/visibility` | Автор трека | Смена `visibility` между `public \| unlisted \| private` (запрещено для `restricted`/`removed`) |
| `POST /api/karaokes/sync-audio` | Автор трека | Сохранение `audioSha256` после загрузки с проверкой `blockedAudioHashes` (`422`) |
| `POST /api/storage/upload` | Авторизованный | Выдача signed URL / загрузка с проверкой `banned`, `restrictions.upload` (`403`) и `blockedAudioHashes` (`422`) |
| `POST /api/storage/confirm` | Авторизованный | Серверная проверка SHA-256 загруженного аудио и удаление при совпадении (`422`) |
| `GET /api/me/ban-status` | Авторизованный (включая забаненных) | Причина/срок бана, активные страйки, оспариваемые решения и апелляции |
| `POST /api/appeals` | Авторизованный (включая забаненных) | Подача апелляции в течение 30 дней, макс. 1 на `(userId, subjectId)` (`201`, `400`, `404`, `409`) |
| `GET /api/appeals/mine` | Авторизованный (включая забаненных) | Список своих апелляций |
| `GET /api/admin/reports` | Staff | Очередь жалоб (`tab=active\|archive`), фильтры, группировка, счётчики |
| `POST /api/admin/moderation/action` | Staff | Смена статуса, решения по группе жалоб и прямые санкции (`400`, `403`, `404`, `409`) |
| `GET /api/admin/moderation/log` | Staff (ограниченно для модератора) | Журнал действий; полный доступ только у `admin` |
| `GET /api/admin/users` | Staff | Поиск/список пользователей с банами, ограничениями и активными страйками |
| `POST /api/admin/users/role` | Admin only | Назначение роли `user \| moderator \| admin` (`403` при снятии с себя) |
| `POST /api/admin/strikes/revoke` | Admin only | Ручное снятие страйка с пересчётом ограничений/бана |
| `GET /api/admin/appeals` | Staff | Список открытых/закрытых апелляций и флаг `canCurrentStaffReview` |
| `POST /api/admin/appeals/decide` | Staff | Решение по апелляции с запретом самопроверки (`reviewerId === originalActorId` → `403`) |
| `GET /api/admin/audio` | Staff | Список и поиск `audioAssets` по статусу или SHA-256 ID (`/admin/audio`) |
| `POST /api/admin/audio/[id]/action` | Staff | Ручные действия `restrict \| restore \| remove` над аудиоактивом |
| `POST /api/admin/karaokes/release` | Staff | Транзакционное освобождение `karaokes.audioAssetId` перед полным удалением трека |
| `GET /api/cron/stale-reports` | Vercel Cron (`Bearer CRON_SECRET`) | Ежедневная очистка истёкших банов/ограничений, 14-дневных copyright-сроков, stale-жалоб и 7-дневный GC `audioAssets` |

---

## 8. Локальное тестирование и эмулятор Firebase

Для проверки правил Firestore и бизнес-логики без обращения к продакшн-базе используйте эмулятор:

```bash
npm run test          # юнит- и интеграционные тесты (storage + moderation + audio)
npm run test:rules    # запуск Firestore Security Rules против Firebase Emulator (tests/firestore.rules.test.mjs + tests/moderation-rules.test.mjs)
npm run emulators     # локальный запуск эмуляторов Auth (9099) и Firestore (8080) для проекта demo-karaoke
```

Ручной скрипт однократной миграции (legacy `projectReports` → `reports`, backfill полей по умолчанию):

```bash
npx tsx scripts/migrate-reports.ts --dry-run
npx tsx scripts/migrate-reports.ts
```
