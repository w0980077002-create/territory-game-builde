export interface ClanBuilding {
  lvl: number;
  until?: string | null;
}

export const CAPITAL_BUILDINGS = ['hall', 'forge', 'library', 'treasury', 'tower', 'heroes'] as const;
type BuildingKey = typeof CAPITAL_BUILDINGS[number];

export function getBuildingPlan(key: string, building: ClanBuilding, role: string) {
  const known = CAPITAL_BUILDINGS.includes(key as BuildingKey);
  const levelValid = Number.isInteger(building.lvl) && building.lvl >= 0 && building.lvl <= 10;
  const pending = building.until != null;
  const finishTime = typeof building.until === 'string' && Number.isFinite(Date.parse(building.until))
    ? Date.parse(building.until) : null;
  const maxed = levelValid && building.lvl === 10;
  const allowedRole = role === 'leader' || role === 'deputy';
  const canRequest = known && levelValid && !pending && !maxed && allowedRole;
  // Display estimate from existing SQL: the RPC still decides eligibility and exact debit.
  const next = levelValid && !maxed ? building.lvl + 1 : null;
  return { pending, finishTime, maxed, allowedRole, canRequest, next,
    gold: next === null ? null : next * 800, points: next === null ? null : next * 20,
    minutes: next === null ? null : next * 10 };
}

export type UpgradeBlock = { reason: 'clan-level'; need: number } | { reason: 'hall-level'; need: number } | { reason: 'treasury'; gold: number; points: number };

/** Why the server would refuse now (20261204190000), from the loaded clan state. */
export function getUpgradeBlock(key: string, buildings: Record<string, ClanBuilding>,
  clan: { level: number; treasury_gold: number; treasury_points: number }): UpgradeBlock | null {
  const level = buildings[key]?.lvl ?? 0;
  const hall = key === 'hall' ? level : buildings.hall?.lvl ?? 1;
  if (clan.level < hall) return { reason: 'clan-level', need: hall };
  if (key !== 'hall' && level >= hall) return { reason: 'hall-level', need: level + 1 };
  const gold = Math.max(0, (level + 1) * 800 - clan.treasury_gold);
  const points = Math.max(0, (level + 1) * 20 - clan.treasury_points);
  return gold > 0 || points > 0 ? { reason: 'treasury', gold, points } : null;
}
