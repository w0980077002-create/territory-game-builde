# Напоминания от @TeritoryGameBot

Выключены, пока не развёрнут сервер. Игрок получает сообщения, только если сам включил «Напоминания от бота» в настройках игры и разрешил боту писать. Без ответа сервера переключатель скрыт.

- **Поводы:** энергия восстановилась полностью или с 00:00 UTC не забран ежедневный подарок.
- **Пределы:** одно тихое сообщение за 20 часов, с 10:00 до 21:00 по времени игрока, не раньше чем через 3 часа после игры. После трёх сообщений подряд без возвращения бот замолкает.
- **Отключение:** тот же переключатель; при блокировке бота согласие снимается само.
- **Данные:** `players` только читается. Хранятся согласие, язык, часовой сдвиг и время последнего сообщения.
- Повторов нет: сообщение отмечается до отправки. При сбое оно теряется, а не дублируется.

## Запуск

1. Выполнить `supabase/staged/territory_bot_reminders_v1.sql`.
2. Секреты функции: `TERRITORY_REMINDERS_KEY` (не короче 32 случайных символов, не публиковать) и `TERRITORY_REMINDERS_ENABLED=true`. `TELEGRAM_BOT_TOKEN` уже есть.
3. Развернуть `bot-reminders`, Verify JWT **выключен**: функция сама проверяет игрока, а `/tick` защищён ключом.
4. Положить тот же ключ в Vault под именем `territory_reminders_key` и включить расписание (нужны `pg_cron` и `pg_net`):

```sql
SELECT cron.schedule('territory-bot-reminders-v1','*/5 * * * *',$$
  SELECT net.http_post(
    url:='https://wmyrdpbwlkzsktnhookx.supabase.co/functions/v1/bot-reminders/tick',
    headers:=jsonb_build_object('Content-Type','application/json','x-reminders-key',
      (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='territory_reminders_key')),
    body:='{}'::jsonb, timeout_milliseconds:=60000)
$$);
```

За один запуск уходит до 20 сообщений.

5. Проверка: в Telegram включить переключатель на своём аккаунте. Возвраты по кнопке видны в аналитике: `territory_app_open`, `entry = reminder`.

Остановка: `SELECT cron.unschedule('territory-bot-reminders-v1');`, затем `TERRITORY_REMINDERS_ENABLED=false`.

Проверка кода: `node scripts/check-bot-reminders.mjs` (PGlite и поддельный Telegram, реальная доставка не проверяется).
