/** Compare JSON values regardless of postgres jsonb key ordering. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((value, index) => sameJson(value, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  const others = Object.keys(right);
  return keys.length === others.length && keys.every(k => Object.prototype.hasOwnProperty.call(right, k)
    && sameJson(left[k], right[k]));
}

/**
 * PostgreSQL's territory_normalize_state_v4 rewrites derived baseline stats,
 * balanceVersion and normalized equipment *stat fields* during each save.
 * These deterministic server-only transformations do NOT change rewarded
 * equipment identity, level, quantity, currency, XP, materials or chest state.
 * Compare every other field exactly so missing loot or an unrelated write can
 * never silently confirm a victory.
 */
function comparableStoredVictory(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const copy = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  delete copy.balanceVersion; // normalized to 4 by the live trigger
  delete copy.saveWriteId; // #466 per-request write marker, not progress
  // The permanent-material trigger replaces the legacy material lots with a
  // single 9999-expiring mirror on every server save. This is not loot: the
  // authoritative quantity is forgeMaterials, compared exactly below.
  delete copy.forgeMaterialBatches;
  // The live BEFORE UPDATE trigger territory_normalize_state_v4 also calls
  // territory_normalize_gear_v4 for equipped, inventory and belt gear. Derived
  // stats/base fields can change during an otherwise correctly persisted win.
  // Keep item identity, slot, name, rarity, LEVEL, quantity and every other
  // field exact: accepting missing/extra loot or a different item is unsafe.
  const normalizeGearForReadback = (gear: unknown): void => {
    if (!gear || typeof gear !== 'object' || Array.isArray(gear)) return;
    const record = gear as Record<string, unknown>;
    for (const field of ['attack', 'defense', 'hp', 'critChance', 'baseStats', 'baseLevel', 'upgradeCount']) {
      delete record[field];
    }
  };
  if (copy.player && typeof copy.player === 'object' && !Array.isArray(copy.player)) {
    const player = copy.player as Record<string, unknown>;
    const existing = player.stats;
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      const stats = existing as Record<string, unknown>;
      for (const field of ['maxHp','hp','attack','defense','critChance','critDamage']) delete stats[field];
      player.stats = stats;
    } else {
      player.stats = {};
    }
    if (player.equipped && typeof player.equipped === 'object' && !Array.isArray(player.equipped)) {
      for (const equipped of Object.values(player.equipped)) normalizeGearForReadback(equipped);
    }
  }
  for (const group of ['inventory', 'belt'] as const) {
    const items = copy[group];
    if (Array.isArray(items)) {
      for (const item of items) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          normalizeGearForReadback((item as Record<string, unknown>).equipment);
        }
      }
    }
  }
  return copy;
}
/** #466: a server row equals a submitted snapshot up to the live triggers' deterministic normalization. */
export function samePersistedState(a: unknown, b: unknown): boolean {
  // Accept the server's cosmetic/material expiry normalization ONLY when the
  // raw server record contains the exact canonical mirror of its material
  // balance. A missing or extra forge material is still an unconfirmed win.
  // serverHasExactVictory passes the cloud row FIRST, journaled snapshot second.
  if (a && typeof a === 'object' && !Array.isArray(a)) {
    const server = a as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(server, 'forgeMaterialBatches')) {
      const balance = server.forgeMaterials;
      if (!Number.isSafeInteger(balance) || (balance as number) < 0) return false;
      const canonical = (balance as number) > 0
        ? [{ qty: balance, expiresAt: '9999-12-31T23:59:59.000Z' }] : [];
      if (!sameJson(server.forgeMaterialBatches, canonical)) return false;
    }
  }
  return sameJson(comparableStoredVictory(a), comparableStoredVictory(b));
}
