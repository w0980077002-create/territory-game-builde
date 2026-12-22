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
