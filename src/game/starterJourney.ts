import type { GameState } from './types';
import { findHeroGearOpportunity } from './heroGearOpportunity';
import { ALL_OPEN_WINS } from './sectionUnlocks';

export type StarterDestination = 'battle' | 'inventory' | 'shop' | 'arena';
export type StarterMilestone = {
  id: 'first-fight' | 'three-fights' | 'first-equipment' | 'level-five';
  done: boolean;
  destination: StarterDestination;
  titleRu: string;
  titleEn: string;
  actionRu: string;
  actionEn: string;
};

/** An owner-adjusted level does not prove that the hero learned the first fights.
 * Keep actual veterans free of hints, but help any hero who has not yet won
 * three PvE fights. All information comes from the saved game state.
 */
export const shouldShowStarterJourney = (state: Pick<GameState,'player' | 'totalBattlesWon'>) =>
  state.player.level < 5 || state.totalBattlesWon < 3;

/** Completed milestone IDs, same rules as getStarterMilestones, without the
 * inventory scan: cheap enough for every render of the game shell. */
export function getStarterDoneIds(state: Pick<GameState, 'player' | 'totalBattlesWon'>): StarterMilestone['id'][] {
  const done: StarterMilestone['id'][] = [];
  if (state.totalBattlesWon >= 1) done.push('first-fight');
  if (state.totalBattlesWon >= 3) done.push('three-fights');
  if (Object.values(state.player.equipped ?? {}).some(Boolean)) done.push('first-equipment');
  if (state.player.level >= 5) done.push('level-five');
  return done;
}

/** The visible milestones plus the two retention steps of the newcomer funnel. */
export function getFunnelDoneIds(state: Pick<GameState, 'player' | 'totalBattlesWon' | 'dailyReward'>): string[] {
  const done: string[] = getStarterDoneIds(state);
  if ((state.dailyReward?.streak ?? 0) > 0) done.push('daily-gift');
  if (state.totalBattlesWon >= ALL_OPEN_WINS) done.push('all-sections');
  return done;
}

/** A read-only guide over saved gameplay progress. No new currency or tutorial flags. */
export function getStarterMilestones(state: Pick<GameState, 'player' | 'inventory' | 'totalBattlesWon'>): StarterMilestone[] {
  const hasEquipment = Object.values(state.player.equipped ?? {}).some(Boolean);
  // Share the post-victory ownership and equipment checks.
  const canEquip = !!findHeroGearOpportunity(state.inventory ?? [], state.player.equipped ?? {}, state.player.level);
  return [
    { id: 'first-fight', done: state.totalBattlesWon >= 1, destination: 'battle', titleRu: 'Победи первого врага', titleEn: 'Win your first fight', actionRu: 'В бой', actionEn: 'Fight' },
    { id: 'three-fights', done: state.totalBattlesWon >= 3, destination: 'battle', titleRu: 'Победи 3 врагов', titleEn: 'Win 3 fights', actionRu: 'Продолжить бой', actionEn: 'Keep fighting' },
    { id: 'first-equipment', done: hasEquipment, destination: canEquip ? 'inventory' : 'shop', titleRu: 'Надень первое снаряжение', titleEn: 'Equip your first item', actionRu: canEquip ? 'В инвентарь' : 'В лавку', actionEn: canEquip ? 'Inventory' : 'Shop' },
    { id: 'level-five', done: state.player.level >= 5, destination: 'battle', titleRu: 'Достигни 5-го уровня', titleEn: 'Reach level 5', actionRu: 'Развивать героя', actionEn: 'Level up' },
  ];
}

/** After the first win, put an actually OWNED equippable item ahead of
 * repetitive fights. Do not send players to a shop or claim a drop occurred
 * when the saved inventory has no valid equipment. Pure read-only guidance. */
export function getNextStarterMilestone(steps: readonly StarterMilestone[]): StarterMilestone | undefined {
  const firstFight = steps.find(step => step.id === 'first-fight');
  const equipment = steps.find(step => step.id === 'first-equipment');
  if (firstFight?.done && equipment && !equipment.done && equipment.destination === 'inventory') {
    return equipment;
  }
  return steps.find(step => !step.done);
}

/** The City roadmap is a real one-tap action, not a link to unrelated quests.
 * A claimable quest still wins priority; this helper never grants rewards.
 */
export function getHeroPathDestination(
  next: StarterMilestone | undefined,
  readyQuestCount: number,
): StarterDestination | 'quests' {
  return readyQuestCount > 0 ? 'quests' : next?.destination ?? 'quests';
}
