// Privacy-preserving, best-effort product events. Never attach Telegram IDs,
// account identifiers, messages, currencies, URLs, or gameplay state.
const ANALYTICS_URL = 'https://eu.i.posthog.com/i/v0/e/';
const INSTALL_KEY = 'territory_analytics_install_v1';
const STEPS_KEY = 'territory_analytics_starter_v2';
const PROJECT_TOKEN = 'phc_C53PmJMEtNSmHTj5aJi6VYXtZzZHTi2obKFkAt5Zkq8t';
const EVENT_NAMES = new Set([
  'territory_app_open', 'territory_screen_open', 'territory_battle_open',
  'territory_hall_game_open', 'territory_hall_ticket_claim',
  'territory_hall_no_tickets', 'territory_hall_round_start',
  'territory_hall_round_end', 'territory_newcomer_fight_click',
  'territory_pve_fight_start', 'territory_pve_fight_end',
  'territory_referral_share_click', 'territory_referral_link_copy',
  'territory_referral_reward_claim', 'territory_profession_unlock',
  'territory_craft_completed', 'territory_shop_purchase', 'territory_salvage_completed',
  'territory_arena_fight_start', 'territory_quest_claim', 'territory_client_error',
  'territory_screen_dwell',
  'territory_events_action', 'territory_starter_step', 'territory_section_locked',
  'territory_stars_checkout', 'territory_ad_video',
]);
// Read-only starter milestones (starterJourney.ts): the newcomer funnel. A new
// step needs a new STEPS_KEY version, or old devices would report past progress.
const STARTER_STEPS = new Set(['first-fight', 'three-fights', 'daily-gift', 'first-equipment', 'all-sections', 'level-five']);
const DAY_MS = 86_400_000;
const MAX_INSTALL_DAY = 90;
const SCREENS = new Set([
  'city','inventory','hero','battle','map','games','clan','shop',
  'forge','arena','leaderboard','quests','hall-play',
  'professions','auction','friends','messages','events','trials',
]);
const MODES = new Set(['campaign','trial','duel','team','chaos','monopoly','treasury','dice','tower','targets','wheel','slots',
  'daily-reward','hall-tickets','daily-quests','blessing','gather','mail','weekly-quests','arena-weekly','championship','clan','stars-pack','dark-stone-video']);

// One random, anonymous install ID per device storage, so D1/D7/D30 can be
// counted. It is never derived from or linked to Telegram or player IDs.
type Install = { id: string; firstDay: number; fresh: boolean };
let currentInstall: Install | null | undefined;

const utcDay = (ms: number) => Math.floor(ms / DAY_MS);
const validId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value);

/** Whole UTC days since the first open on this device, capped (90 = 90+). */
export function installDay(firstDay: number, now = Date.now()): number {
  return Math.min(MAX_INSTALL_DAY, Math.max(0, utcDay(now) - firstDay));
}

/** Enumerated entry channel. Referral codes themselves are never sent. */
export function entrySource(startParam: unknown): 'referral' | 'direct' | 'reminder' | 'other' {
  if (typeof startParam !== 'string' || startParam === '') return 'direct';
  if (startParam === 'reminder') return 'reminder';
  return /^ref_[a-f0-9]{14}$/.test(startParam) ? 'referral' : 'other';
}

export function readInstall(storage: Pick<Storage, 'getItem' | 'setItem'> | null, newId: () => string, now = Date.now()): Install {
  try {
    const saved = JSON.parse(storage?.getItem(INSTALL_KEY) ?? 'null');
    if (saved && validId(saved.id) && Number.isInteger(saved.firstDay) && saved.firstDay <= utcDay(now)) {
      return { id: saved.id, firstDay: saved.firstDay, fresh: false };
    }
  } catch { /* Corrupt value: start a new anonymous install. */ }
  const created = { id: newId(), firstDay: utcDay(now), fresh: true };
  try { storage?.setItem(INSTALL_KEY, JSON.stringify({ id: created.id, firstDay: created.firstDay })); } catch { /* Private mode. */ }
  return created;
}

function install(): Install | null {
  if (currentInstall !== undefined) return currentInstall;
  if (!import.meta.env.PROD || !globalThis.crypto?.randomUUID) return currentInstall = null;
  let storage: Storage | null = null;
  try { storage = localStorage; } catch { /* WebView without storage. */ }
  return currentInstall = readInstall(storage, () => crypto.randomUUID());
}

/** Steps to report: the first observation on a device is a silent baseline, so a
 * veteran opening a new device is not counted as a newcomer. Each step once. */
export function newStarterSteps(known: readonly string[] | null, done: readonly string[]): { report: string[]; known: string[] } {
  const valid = done.filter(step => STARTER_STEPS.has(step));
  if (known === null) return { report: [], known: [...new Set(valid)] };
  const report = [...new Set(valid.filter(step => !known.includes(step)))];
  return { report, known: [...known, ...report] };
}

let knownSteps: string[] | null | undefined;
export function noteStarterProgress(done: readonly string[]): void {
  if (!install()) return;
  if (knownSteps === undefined) {
    try {
      const saved = JSON.parse(localStorage.getItem(STEPS_KEY) ?? 'null');
      knownSteps = Array.isArray(saved) ? saved.filter((step): step is string => STARTER_STEPS.has(step)) : null;
    } catch { knownSteps = null; }
  }
  const next = newStarterSteps(knownSteps, done);
  if (knownSteps !== null && next.report.length === 0) return;
  knownSteps = next.known;
  try { localStorage.setItem(STEPS_KEY, JSON.stringify(knownSteps)); } catch { /* Memory only this session. */ }
  for (const step of next.report) {
    sendEvent('territory_starter_step', { $process_person_profile: false, source: 'territory_web_client', step });
  }
}

type GameEvent = 'territory_screen_open' | 'territory_battle_open'
  | 'territory_hall_game_open' | 'territory_hall_ticket_claim'
  | 'territory_hall_no_tickets' | 'territory_hall_round_start'
  | 'territory_hall_round_end' | 'territory_newcomer_fight_click'
  | 'territory_pve_fight_start' | 'territory_pve_fight_end'
  | 'territory_referral_share_click' | 'territory_referral_link_copy'
  | 'territory_referral_reward_claim' | 'territory_profession_unlock'
  | 'territory_craft_completed' | 'territory_shop_purchase' | 'territory_salvage_completed'
  | 'territory_arena_fight_start' | 'territory_quest_claim' | 'territory_client_error'
  | 'territory_screen_dwell' | 'territory_events_action' | 'territory_starter_step' | 'territory_section_locked'
  | 'territory_stars_checkout' | 'territory_ad_video';
type GameEventProps = {
  screen?: string;
  mode?: string;
  outcome?: 'won' | 'lost' | 'error' | 'success';
  duration?: 'under_10s' | '10_60s' | 'over_60s';
  foe?: 'boss' | 'normal';
  control?: 'auto' | 'manual';
  chapter?: '1' | '2' | '3+';
};

// Only allow enumerated event names and enumerated public properties.
export function captureGameEvent(name: GameEvent, details: GameEventProps = {}): void {
  if (!EVENT_NAMES.has(name)) return;
  const properties: Record<string, string | boolean> = {
    $process_person_profile: false,
    source: 'territory_web_client',
  };
  if (details.screen && SCREENS.has(details.screen)) properties.screen = details.screen;
  if (details.mode && MODES.has(details.mode)) properties.mode = details.mode;
  if (details.outcome && ['won', 'lost', 'error', 'success'].includes(details.outcome)) {
    properties.outcome = details.outcome;
  }
  if (details.duration && ['under_10s', '10_60s', 'over_60s'].includes(details.duration)) {
    properties.duration = details.duration;
  }
  if (details.foe && ['boss', 'normal'].includes(details.foe)) properties.foe = details.foe;
  if (details.control && ['auto', 'manual'].includes(details.control)) properties.control = details.control;
  if (details.chapter && ['1', '2', '3+'].includes(details.chapter)) properties.chapter = details.chapter;
  sendEvent(name, properties);
}

function sendEvent(event: string, properties: Record<string, string | boolean | number>): void {
  const device = install();
  if (!device || !EVENT_NAMES.has(event)) return;
  properties.install_day = installDay(device.firstDay);
  // Events must never block UI, login, the save queue or critical requests.
  try {
    void fetch(ANALYTICS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      mode: 'cors',
      credentials: 'omit',
      keepalive: false,
      body: JSON.stringify({
        api_key: PROJECT_TOKEN,
        event,
        distinct_id: `territory_install_${device.id}`,
        properties,
      }),
    }).catch(() => undefined);
  } catch { /* Telemetry is optional, especially in Telegram WebView. */ }
}

export function captureGameOpen(startParam?: unknown): void {
  const device = install();
  sendEvent('territory_app_open', {
    $process_person_profile: false,
    source: 'territory_web_client',
    entry: entrySource(startParam),
    first_open: !!device?.fresh,
  });
}
