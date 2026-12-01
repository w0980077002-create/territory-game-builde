import { ensurePlayerSession } from './auth';
import { useGame } from './actions';
import { acceptMonopolyClaimReceipt, protectFortuneSave, releaseArenaRejectedAction, saveCloudSave, saveTokens } from './cloud';
import { supabase } from './supabase';
import type { MortarionRank } from './mortarionBoss';

export const WINTER_EVENT_NAME = 'Великий зимний марафон TERRITORY';
export const WINTER_BOSS_NAME = 'Морозный титан — Владыка зимы';
export const WINTER_ART = import.meta.env.BASE_URL + 'assets/territory/events/frost-titan.webp';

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
export const WINTER_COLLECTIVE = [
  ['100 000 золота', '100,000 gold'],
  ['По 50 каждого ресурса профессий', '50 of each crafting resource'],
  ['100 эликсиров', '100 elixirs'],
  ['100 боевых камней', '100 battle stones'],
  ['500 самоцветов', '500 gems'],
  ['3 фрагмента чертежей Стража', '3 Guardian blueprint fragments'],
  ['По одному из трёх редких ингредиентов', 'One of each of three rare ingredients'],
  ['Большой сундук · награда за первое место', 'Grand chest · first-place rewards'],
  ['1 камень пробуждения', '1 Awakening Stone'],
  ['Великая зимняя сокровищница', 'Great Winter Treasury'],
] as const;

export async function getWinterRaid(): Promise<WinterRaid | null> {
  const { data, error } = await supabase.rpc('territory_winter_marathon_state_v1');
  if (error) throw new Error(error.message);
  if (data?.visible === false) return null;
  if (data?.visible !== true || !Number.isSafeInteger(data.hp) || !Number.isSafeInteger(data.maxHp)
    || !Array.isArray(data.dailyTop) || !Array.isArray(data.overallTop)
    || !Array.isArray(data.hitResets) || !Array.isArray(data.pending) || !Array.isArray(data.milestones)) {
    throw new Error('winter_marathon_bad_response');
  }
  return data;
}

export async function hitWinterRaid(playerId: string): Promise<number> {
  if (!await ensurePlayerSession(playerId)) throw new Error('winter_marathon_auth_required');
  const { data, error } = await supabase.rpc('territory_winter_marathon_hit_v1');
  if (error) throw new Error(error.message);
  if (!Number.isSafeInteger(data?.hitDamage) || data.hitDamage <= 0) throw new Error('winter_marathon_bad_response');
  return data.hitDamage;
}

export async function claimWinterRaid(playerId: string): Promise<number> {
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
  return data.claimed;
}
