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

   Продажи закрыты, пока позиции каталога не включены (`active=true` в `territory_private.stars_catalog_v1`): без этого сервер не создаёт заказ и отклоняет оплату. Аварийная пауза: `active=false` или секрет `TERRITORY_STARS_ENABLED=false`. Команды работают и без этого.
3. Подключить бота. Токен и секрет вводить не нужно, сервер берёт их сам:

```
curl -s -X POST https://wmyrdpbwlkzsktnhookx.supabase.co/functions/v1/territory-stars \
  -H 'content-type: application/json' -d '{"action":"connect_bot"}'
```

   - `{"webhook":"connected"}` — подключён. После смены токена или секрета вызвать ещё раз.
   - `{"webhook":"occupied","host":"…"}` — webhook занят сервисом на этом домене, он не заменён. Сначала выяснить, чей он.
   - Заменяется только старый обработчик проекта `territory-sdolars-server` (`/start` и `/game`, без оплат). Обе команды теперь отвечает `territory-stars`.
   - Поле `sales` в ответе: `catalog` — продажи открывает каталог, `paused` — включена аварийная пауза. На паузе магазин не показывает наборы, а уже оплаченные заказы всё равно выдаются.
   - `503` — Telegram отказал. Повторить через минуту.
4. Проверка: отправить боту `/start` — придёт приветствие с кнопкой «Играть».
