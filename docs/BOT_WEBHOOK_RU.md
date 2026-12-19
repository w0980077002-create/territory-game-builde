# Webhook @TeritoryGameBot

У бота может быть только один webhook. Им служит функция `territory-stars`, путь `/webhook`. Она принимает:

- оплату Stars: `pre_checkout_query`, `successful_payment`, `refunded_payment`;
- личные команды: `/start` (код приглашения `ref_…` переходит в Mini App как `startapp`), `/help`, `/paysupport`, `/terms`.

Команды не обращаются к базе и не меняют данные игроков. Группы, сообщения от ботов, обычный текст и неизвестные команды игнорируются.

## Запуск (делает владелец, секреты никуда не публиковать)

1. Задеплоить `territory-stars`, Verify JWT **выключен**. Telegram не присылает JWT, функцию защищает секрет webhook.
2. Секреты функции:
   - `TELEGRAM_BOT_TOKEN` — уже есть;
   - `TERRITORY_STARS_WEBHOOK_SECRET` — 32–256 символов `A-Za-z0-9_-`.

   Продажи остаются выключенными, пока не задан `TERRITORY_STARS_ENABLED=true` и не включены позиции каталога. Команды работают и без этого.
3. Перед заменой webhook проверить, не занят ли он: `getWebhookInfo` должен вернуть пустой `url`.
4. Зарегистрировать webhook:

```
curl -s "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -d url=https://wmyrdpbwlkzsktnhookx.supabase.co/functions/v1/territory-stars/webhook \
  -d secret_token=<TERRITORY_STARS_WEBHOOK_SECRET> \
  -d 'allowed_updates=["message","pre_checkout_query"]'
```

5. Проверка: отправить боту `/start` — придёт приветствие с кнопкой «Играть».
