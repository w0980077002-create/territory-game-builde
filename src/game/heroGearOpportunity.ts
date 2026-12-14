import type { Equipment, InventoryItem } from './types';

/** Read-only suggestion from the existing saved inventory. Never grants or equips items. */
export type HeroGearOpportunity = {
  item: InventoryItem & { equipment: Equipment };
  kind: 'empty' | 'upgrade' | 'compare';
};
const stats = ['attack', 'defense', 'hp', 'critChance'] as const;
// A malformed legacy inventory entry must not masquerade as equipable loot.
const validSlots = new Set<Equipment['slot']>(['helmet', 'amulet', 'armor', 'weapon', 'shield', 'ring', 'boots']);
const value = (gear: Equipment, key: (typeof stats)[number]) =>
  Number.isFinite(gear[key]) ? (gear[key] ?? 0) : 0;

/** Only call an item stronger when it cannot lower ANY listed combat stat. */
export function strictlyStrongerGear(candidate: Equipment, equipped: Equipment): boolean {
  if (candidate.slot !== equipped.slot || candidate.id === equipped.id) return false;
  const differences = stats.map(key => value(candidate, key) - value(equipped, key));
  return differences.every(delta => delta >= 0) && differences.some(delta => delta > 0);
}

/** A real trade-off is worth inspecting, but must never be called an upgrade. */
export function tradeoffGear(candidate: Equipment, equipped: Equipment): boolean {
  if (candidate.slot !== equipped.slot || candidate.id === equipped.id) return false;
  const differences = stats.map(key => value(candidate, key) - value(equipped, key));
  return differences.some(delta => delta > 0) && differences.some(delta => delta < 0);
}

export function findHeroGearOpportunity(
  inventory: readonly InventoryItem[],
  equipped: Partial<Record<Equipment['slot'], Equipment>>,
  heroLevel: number,
): HeroGearOpportunity | null {
  // equipItem resolves the outer ID before checking level or quantity.
  // Even an unusable second equipment row makes the selection ambiguous.
  const equipmentCounts = new Map<string, number>();
  for (const item of inventory) {
    if (item.type === 'equipment') equipmentCounts.set(item.id, (equipmentCounts.get(item.id) ?? 0) + 1);
  }
  const owned = inventory.filter((item): item is InventoryItem & { equipment: Equipment } =>
    item.type === 'equipment' && item.qty === 1 && typeof item.id === 'string' && !!item.id
    && equipmentCounts.get(item.id) === 1 && typeof item.equipment?.id === 'string' && !!item.equipment.id
    && validSlots.has(item.equipment.slot)
    // Match equipItem before ranking so a locked item cannot hide a usable one.
    // Older inventory entries can lack a level.
    && (item.equipment.level === undefined || item.equipment.level <= heroLevel));
  // Inventory order is not a measure of combat strength. If several owned
  // items compete for the same slot, prefer one that is at least as strong
  // in EVERY combat stat and strictly stronger in one. Incomparable builds
  // remain genuine tactical choices: never invent a universal stat weight.
  const pickDominant = (candidates: typeof owned) => {
    // Preserve the first eligible slot rather than inventing a global stat
    // weight across weapons, armor and rings. But inspect ALL owned items in
    // that slot: interleaved inventory order must not hide a better weapon.
    const firstSlot = candidates[0]?.equipment.slot;
    if (!firstSlot) return null;
    return candidates
      .filter(item => item.equipment.slot === firstSlot)
      .reduce<(typeof owned)[number] | null>((best, item) => {
        if (!best) return item;
        const deltas = stats.map(key => value(item.equipment, key) - value(best.equipment, key));
        return deltas.every(delta => delta >= 0) && deltas.some(delta => delta > 0) ? item : best;
      }, null);
  };
  const empty = pickDominant(owned.filter(item => !equipped[item.equipment.slot]));
  if (empty) return { item: empty, kind: 'empty' };
  const upgrade = pickDominant(owned.filter(item => {
    const current = equipped[item.equipment.slot];
    return !!current && strictlyStrongerGear(item.equipment, current);
  }));
  if (upgrade) return { item: upgrade, kind: 'upgrade' };
  // Show the player a meaningful tactical choice only after empty slots and
  // unequivocal upgrades. No item is equipped or changed by this suggestion.
  const tradeoff = pickDominant(owned.filter(item => {
    const current = equipped[item.equipment.slot];
    return !!current && tradeoffGear(item.equipment, current);
  }));
  return tradeoff ? { item: tradeoff, kind: 'compare' } : null;
}
