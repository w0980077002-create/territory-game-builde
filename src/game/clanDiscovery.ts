import type { ClanSummary } from './clanApi';

type ClanAccess = Pick<ClanSummary, 'id' | 'members' | 'capacity' | 'min_level' | 'join_mode'>;

/** A snapshot hint for discovery, never an authorization or membership decision. */
export function getClanAccess(clan: ClanAccess, playerLevel: number) {
  const full = clan.members >= clan.capacity;
  const levelTooLow = playerLevel < clan.min_level;
  const closed = clan.join_mode === 'closed';
  return { full, levelTooLow, closed, available: !full && !levelTooLow && !closed };
}

/** Filter only returned results, keeping server order and visible pending applications. */
export function filterClanCatalog<T extends ClanAccess>(
  clans: T[], applications: string[], playerLevel: number, availableOnly: boolean,
): T[] {
  if (!availableOnly) return clans;
  const pending = new Set(applications);
  return clans.filter(clan => pending.has(clan.id) || getClanAccess(clan, playerLevel).available);
}
