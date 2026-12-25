const URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/admin-api`;
const TOKEN_KEY = 'territory_admin_token';

const ERRORS: Record<string, string> = {
  goose_gift_unconfirmed: 'Выдача не подтверждена. Проверьте идентификаторы и серверную установку; повтор не создаёт второго спутника.',
  network: 'Нет связи с сервером. Повторите тот же запрос после восстановления сети.',
  community_humor_unavailable: 'Управление чатом пока не установлено на сервере. ИИ-ответы выключены.',
  community_humor_update_failed: 'Не удалось изменить режим бота. Попробуй ещё раз.',
  community_ai_key_missing: 'Не настроен отдельный AI API-ключ. Ответы не включены.',
  community_bot_missing: 'Нет отдельного Telegram-токена community-бота.',
  community_notice_failed: 'Не удалось предупредить игроков в чате, поэтому ИИ-ответы не включены.',
  community_group_not_ready: 'Сначала выбери и включи мониторинг группы в Telegram.',
  runes_unavailable: 'Сервер рун недоступен. Повторите тот же запрос после восстановления связи.',
  rune_still_equipped: 'Сначала игрок должен снять эту руну.',
  rune_operation_reused: 'Идентификатор операции уже использован для другого запроса.',
  rune_unknown_id: 'Неизвестная руна.',
  rune_account_unavailable: 'Игрок недоступен для изменения рун.',
  season_unavailable: 'Управление сезоном пока не подключено на сервере',
  season_invalid_prize: 'Награды должны содержать положительное целое золото или синие алмазы',
  season_config_changed: 'Награды изменены в другой вкладке. Обнови данные и повтори',
  season_operation_collision: 'Повтор операции содержит другие награды. Обнови страницу',
  invalid_credentials: 'Неверный логин или пароль',
  too_many_attempts: 'Слишком много попыток. Подождите 15 минут',
  unauthorized: 'Сессия истекла, войдите снова',
  halloween_reward_unavailable: 'Статус награды недоступен: событие не завершилось или серверная часть ещё не установлена',
  geo_unavailable: 'Статистика стран пока не подключена на сервере',
  arena_economy_unavailable: 'Экономика Арены пока недоступна на сервере. Обнови страницу и повтори.',
  registrations_unavailable: 'Список новых игроков пока недоступен на сервере',
  bots_winter_marathon_unavailable: 'Не удалось получить или сохранить настройку Морозного титана.',
  bots_unavailable: 'Управление тестерами пока недоступно на сервере.',
  bots_update_failed: 'Не удалось сохранить параметры тестера. Проверь введённые значения.',
  bots_gear_failed: 'Не удалось изменить экипировку тестера. Проверь уровень, слот и предмет.',
  bots_wins_failed: 'Не удалось изменить победы тестера. Обнови карточку и повтори.',
  bots_wins_changed: 'Тестер успел провести бой. Обнови карточку и повтори установку числа побед.',
  bots_wins_range: 'Количество побед должно быть от 0 до 1 000 000.',
  not_found: 'Игрок не найден',
  recipient_not_found: 'Получатель не найден',
  empty_payload: 'Не указаны изменения',
  empty_mail: 'Заполните тему и текст письма',
  invalid_number: 'Некорректное число',
  invalid_reason: 'Укажи причину выдачи',
  invalid_request: 'Некорректный запрос. Обнови страницу',
  invalid_target: 'Выбери получателя',
  admin_not_configured: 'Защита админки не настроена. Обратись к владельцу',
  admin_auth_conflict: 'Пароль уже был изменён. Войди заново',
  weak_password: 'Новый пароль: минимум 14 символов, буквы и цифры',
  grant_already_claimed: 'Награда уже получена или была отменена',
  invalid_schedule_time: 'Укажи время рассылки от 2 минут до года вперёд',
  schedule_already_processed: 'Рассылка уже отправлена или отменена. Обнови список',
};

export class AdminError extends Error {
  constructor(public code: string) {
    super(ERRORS[code] ?? 'Ошибка сервера, попробуйте ещё раз');
  }
}

export function getAdminToken(): string | null {
  const t = localStorage.getItem(TOKEN_KEY);
  if (!t) return null;
  if (Number(t.split('.')[0]) < Date.now()) {
    localStorage.removeItem(TOKEN_KEY);
    return null;
  }
  return t;
}

export function clearAdminToken() {
  localStorage.removeItem(TOKEN_KEY);
}

async function call<T>(body: Record<string, unknown>): Promise<T> {
  let res: Response;
  try {
    res = await fetch(URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}` },
      body: JSON.stringify(body),
    });
  } catch {
    throw new AdminError('network');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || typeof data !== 'object' || 'error' in data) {
    const code = (data as { error?: string } | null)?.error ?? 'server_error';
    if (code === 'unauthorized') clearAdminToken();
    throw new AdminError(code);
  }
  return data as T;
}

export async function adminLogin(username: string, password: string) {
  const { token } = await call<{ token: string }>({ action: 'login', username, password });
  localStorage.setItem(TOKEN_KEY, token);
}

export function adminCall<T>(action: string, params: Record<string, unknown> = {}): Promise<T> {
  const token = getAdminToken();
  if (!token) return Promise.reject(new AdminError('unauthorized'));
  return call<T>({ ...params, action, token });
}

export async function isVerifiedAdmin(): Promise<boolean> {
  if (!getAdminToken()) return false;
  try {
    await adminCall('verify');
    return true;
  } catch {
    return false;
  }
}

export type Settings = { maintenance: boolean; arena_bots_enabled: boolean; shop_sale: boolean; gold_x2: boolean };

export interface PlayerSummary {
  id: string;
  telegramId: number | null;
  username: string | null;
  name: string;
  level: number;
  banned: boolean;
  createdAt: string;
  lastSeenAt: string | null;
  resources: Record<'gold' | 'gems' | 'redGems' | 'stones' | 'forgeMaterials', number>;
  items: Record<string, number>;
  equipped: Record<string, { name: string; level: number; attack: number; defense: number; hp: number; critChance: number; adminTestLevel?: boolean }>;
  combatStats?: { attack: number; defense: number; hp: number; critChance: number };
  reasons?: string[];
}

export type ActivityPeriod = 'online' | 'today' | 'week';

export interface PlayerActivity {
  id: string;
  telegramId: number | null;
  username: string | null;
  name: string;
  level: number;
  banned: boolean;
  lastSeenAt: string | null;
}

export interface GrantPayload {
  gold?: number;
  gems?: number;
  redGems?: number;
  stones?: number;
  forgeMaterials?: number;
  items?: Record<string, number>;
  equipLevels?: Record<string, number>;
}

export const RESOURCES: { key: string; label: string; item?: boolean; icon: string }[] = [
  { key: 'gold', label: 'Монеты', icon: '/gold-coin.webp' },
  { key: 'gems', label: 'Синие алмазы', icon: '/blue-gem.webp' },
  { key: 'redGems', label: 'Красные алмазы', icon: '/red-gem.webp' },
  { key: 'stones', label: 'Боевые камни', icon: '/battle-stone.webp' },
  { key: 'shop_stone_5', label: 'Связки камней (x5)', item: true, icon: '/battle-stone.webp' },
  { key: 'forgeMaterials', label: 'Материалы кузницы', icon: '/forge-material.webp' },
  { key: 'shop_potion_hp', label: 'Зелье здоровья', item: true, icon: '/potion-hp-viking.webp' },
  { key: 'shop_potion_hp_large', label: 'Большое зелье здоровья', item: true, icon: '/potion-hp-large-viking.webp' },
  { key: 'shop_elixir_atk', label: 'Эликсир силы', item: true, icon: '/elixir-attack-viking.webp' },
  { key: 'shop_elixir_def', label: 'Эликсир защиты', item: true, icon: '/elixir-defense-viking.webp' },
  { key: 'shop_elixir_crit', label: 'Эликсир крита', item: true, icon: '/elixir-crit-viking.webp' },
  { key: 'shop_arena_time', label: 'Зелье времени', item: true, icon: '/potion-time-viking.webp' },
  { key: 'shop_arena_adrenaline', label: 'Адреналин', item: true, icon: '/potion-adrenaline-viking.webp' },
];

/** Physical PostgreSQL int4 wallet bound, not an administrator reward quota. */
export const MAX_ADMIN_REWARD_QUANTITY = 2_147_483_647;

export function maxAdminRewardQuantity(key: string): number {
  // One shop_stone_5 unit deposits five stones into an int4 wallet.
  return key === 'shop_stone_5'
    ? Math.floor(MAX_ADMIN_REWARD_QUANTITY / 5)
    : MAX_ADMIN_REWARD_QUANTITY;
}

export function payloadFor(key: string, qty: number): GrantPayload {
  const r = RESOURCES.find((x) => x.key === key);
  if (!r) return {};
  return r.item ? { items: { [key]: qty } } : { [key]: qty };
}
