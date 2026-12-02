import { ensurePlayerSession } from './auth';
import { useGame } from './actions';
import { acceptMonopolyClaimReceipt, protectFortuneSave, releaseArenaRejectedAction, saveCloudSave, saveTokens } from './cloud';
import { supabase } from './supabase';
import type { MortarionRank } from './mortarionBoss';

export const WINTER_EVENT_NAME = 'Великий зимний марафон TERRITORY';
export const WINTER_BOSS_NAME = 'Морозный титан — Владыка зимы';
export const WINTER_ART = import.meta.env.BASE_URL + 'assets/territory/events/frost-titan.webp';

export interface WinterStanding extends MortarionRank {
  mine?: boolean;
  eligible?: boolean;
  photo?: string | null;
  appearance?: string;
}

interface WinterStandingBoard {
  top: WinterStanding[];
  mine: WinterStanding | null;
}

export interface WinterLoot {
  id: string;
  quantity: number;
  name?: string;
}

export interface WinterTesterDamage { slot: number; name: string; damage: number }

export interface WinterRaid {
  visible: true;
  active: boolean;
  hp: number;
  maxHp: number;
  endsAt: string;
  serverNow: string;
  nextHitAt: string | null;
  nextDayAt: string;
  hitResets: string[];
  dayDamage: number;
  dayHits: number;
  totalDamage: number;
  totalHits: number;
  activeDays: number;
  dailyTop: MortarionRank[];
  overallTop: MortarionRank[];
  milestones: number[];
  pending: string[];
  visualDaily?: WinterStandingBoard;
  visualOverall?: WinterStandingBoard;
  claimedSources?: string[];
  automatedDaily?: WinterTesterDamage[];
  automatedOverall?: WinterTesterDamage[];
}

export const WINTER_DAILY = [
  { place: '1', amount: 100, fragments: 3 },
  { place: '2', amount: 90, fragments: 2 },
  { place: '3', amount: 80, fragments: 2 },
  { place: '4–5', amount: 70, fragments: 1 },
  { place: '6–10', amount: 60, fragments: 1 },
  { place: '11–15', amount: 40, fragments: 1 },
  { place: '16–20', amount: 30, fragments: 1 },
  { place: '21+', amount: 10, fragments: 0 },
];
export const WINTER_ATTENDANCE = [3, 5, 7, 10, 14];
export async function getWinterRaid(detailed = false): Promise<WinterRaid | null> {
  const rpc = detailed ? 'territory_winter_marathon_presentation_v1' : 'territory_winter_marathon_state_v1';
  const { data, error } = await supabase.rpc(rpc);
  if (detailed && error?.code === 'PGRST202') return getWinterRaid();
  if (error) throw new Error(error.message);
  if (data?.visible === false) return null;
  const timestamps = [data?.serverNow, data?.endsAt, data?.nextDayAt,
    ...(data?.nextHitAt == null ? [] : [data.nextHitAt]),
    ...(Array.isArray(data?.hitResets) ? data.hitResets : [])];
  if (timestamps.some(value => typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
    || data?.visible !== true || !Number.isSafeInteger(data.hp) || !Number.isSafeInteger(data.maxHp)
    || !Array.isArray(data.dailyTop) || !Array.isArray(data.overallTop)
    || !Array.isArray(data.hitResets) || !Array.isArray(data.pending) || !Array.isArray(data.milestones)) {
    throw new Error('winter_marathon_bad_response');
  }
  return data;
}

export async function hitWinterRaid(playerId: string, requestId: string): Promise<number> {
  if (!await ensurePlayerSession(playerId)) throw new Error('winter_marathon_auth_required');
  let result = await supabase.rpc('territory_winter_marathon_hit_v2', { p_request_id: requestId });
  const legacy = result.error?.code === 'PGRST202';
  if (legacy) {
    result = await supabase.rpc('territory_winter_marathon_hit_v1');
    // The legacy endpoint cannot safely replay an unconfirmed request.
    if (result.error) throw new Error(result.error.message || 'winter_marathon_legacy_unconfirmed');
  }
  if (result.error) {
    if (!result.error.code || result.status >= 500) throw new Error('winter_marathon_hit_unconfirmed');
    throw new Error(result.error.message);
  }
  if (!Number.isSafeInteger(result.data?.hitDamage) || result.data.hitDamage <= 0) {
    throw new Error(legacy ? 'winter_marathon_legacy_unconfirmed' : 'winter_marathon_hit_unconfirmed');
  }
  return result.data.hitDamage;
}

export async function claimWinterRaid(playerId: string): Promise<{ count: number; loot: WinterLoot[] }> {
  if (!await ensurePlayerSession(playerId)) throw new Error('winter_marathon_auth_required');
  const snapshot = useGame.get();
  if (!await saveCloudSave(playerId, snapshot) || useGame.get() !== snapshot) {
    throw new Error('winter_marathon_reload_required');
  }
  const expected = saveTokens.get(playerId);
  if (!expected) throw new Error('winter_marathon_reload_required');
  protectFortuneSave(playerId);
  const { data, error } = await supabase.rpc('territory_winter_marathon_claim_v1', { p_expected: expected });
  if (error) {
    if (/^(?:P000[12]|2[23][A-Z0-9]{3})$/.test(error.code ?? '')) releaseArenaRejectedAction(playerId);
    throw new Error(error.message);
  }
  const state = acceptMonopolyClaimReceipt(playerId, data);
  useGame.set(state);
  const loot: WinterLoot[] = [];
  const wallet = [
    ['gold', state.player.gold - snapshot.player.gold],
    ['gems', state.player.gems - snapshot.player.gems],
    ['stones', state.battleStones - snapshot.battleStones],
  ] as const;
  for (const [id, quantity] of wallet) {
    if (quantity > 0) loot.push({ id, quantity });
  }
  const previousItems = new Map<string, number>();
  const receivedItems = new Map<string, WinterLoot>();
  for (const item of snapshot.inventory) previousItems.set(item.id, (previousItems.get(item.id) ?? 0) + item.qty);
  for (const item of state.inventory) {
    const existing = receivedItems.get(item.id);
    receivedItems.set(item.id, { id: item.id, quantity: (existing?.quantity ?? 0) + item.qty, name: item.name });
  }
  for (const item of receivedItems.values()) {
    const quantity = item.quantity - (previousItems.get(item.id) ?? 0);
    if (quantity > 0) loot.push({ ...item, quantity });
  }
  const count = Number(data.claimed);
  return { count, loot: count > 0 ? loot : [] };
}
