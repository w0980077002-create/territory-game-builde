import type { GameState } from './types';

/** Shortcuts a brand-new hero meets one by one. Hero, Inventory, Battle, City,
 * Messages and Settings are never locked. */
export type GatedSection = 'quests' | 'shop' | 'trials' | 'friends' | 'events' | 'map' | 'forge'
  | 'arena' | 'games' | 'clan' | 'professions';

const WINS_NEEDED: Readonly<Record<GatedSection, number>> = {
  quests: 1, shop: 1,
  trials: 3, friends: 3, events: 3, map: 3, forge: 3,
  arena: 5, games: 5, clan: 5, professions: 5,
};
const SECTIONS = Object.keys(WINS_NEEDED) as GatedSection[];
/** From this many wins nothing is locked for anyone. */
export const ALL_OPEN_WINS = Math.max(...Object.values(WINS_NEEDED));

const NAMES: Readonly<Record<GatedSection, readonly [ru: string, en: string]>> = {
  quests: ['Задания', 'Quests'], shop: ['Лавка', 'Shop'],
  trials: ['Испытания', 'Trials'], friends: ['Друзья', 'Friends'], events: ['События', 'Events'],
  map: ['Карта', 'Map'], forge: ['Кузница', 'Forge'],
  arena: ['Арена', 'Arena'], games: ['Игры', 'Games'], clan: ['Клан', 'Clan'], professions: ['Профессии', 'Professions'],
};

type UnlockState = Pick<GameState, 'player' | 'totalBattlesWon' | 'totalBossesDefeated' | 'activeDays' | 'trialLevel' | 'professions'>;
type ArenaRecord = { wins: number; losses: number };

/** Only a fresh hero is guided. Anyone with real history (level 5, a boss, the
 * third day of play, Arena, Trials or a profession) keeps every section, so an
 * existing account never loses access and a stuck newcomer is never shut out. */
function isExperienced(state: UnlockState, arena: ArenaRecord): boolean {
  return state.player.level >= 5
    || state.totalBattlesWon >= ALL_OPEN_WINS
    || state.totalBossesDefeated > 0
    || (state.activeDays ?? 1) >= 3
    || (state.trialLevel ?? 1) > 1
    || !!state.professions?.active
    || arena.wins + arena.losses > 0;
}

/** Sections still closed, with the PvE wins missing for each. Read-only: derived
 * from saved progress, so there is no new flag to store, migrate or lose. */
export function lockedSections(state: UnlockState, arena: ArenaRecord): Partial<Record<GatedSection, number>> {
  const locked: Partial<Record<GatedSection, number>> = {};
  if (isExperienced(state, arena)) return locked;
  for (const section of SECTIONS) {
    const missing = WINS_NEEDED[section] - state.totalBattlesWon;
    if (missing > 0) locked[section] = missing;
  }
  return locked;
}

const sectionName = (section: GatedSection, en: boolean) => NAMES[section][en ? 1 : 0];

export function lockedMessage(section: GatedSection, missing: number, en: boolean): string {
  const name = sectionName(section, en);
  if (en) return `${name}: win ${missing} more ${missing === 1 ? 'fight' : 'fights'} to open`;
  return `${name}: ${missing === 1 ? 'осталась 1 победа' : missing < 5 ? `осталось ${missing} победы` : `осталось ${missing} побед`} до открытия`;
}

export function openedMessage(sections: readonly GatedSection[], en: boolean): string {
  return `${en ? 'Now open' : 'Открыто'}: ${sections.map(section => sectionName(section, en)).join(', ')}`;
}
