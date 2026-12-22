import type { ClanState } from './clanApi';

export type ClanProgress = Pick<ClanState, 'pending_boss_rewards' | 'quests' | 'boss' | 'boss_attacks_left' | 'boss_claimed' | 'my_boss_damage' | 'war' | 'my_war_strikes_today'>;
type ClanStep = { target: 'clan-boss-rewards' | 'clan-quests' | 'clan-boss' | 'clan-war' | 'clan-chat'; ru: string; en: string; actionRu: string; actionEn: string; icon: 'gift' | 'quest' | 'boss' | 'chat' };

/** Display only: server receipts and existing RPCs remain authoritative. */
export function getClanDailyProgress(state: ClanProgress) {
  return {
    total: state.quests.length,
    claimed: state.quests.filter(q => q.claimed).length,
    ready: state.quests.filter(q => !q.claimed && q.progress >= q.target && q.member >= q.member_req).length,
    bossAttacks: state.boss && state.boss.hp > 0 ? Math.max(0, state.boss_attacks_left) : null,
    warStrikes: state.war ? Math.max(0, Math.min(5, 5 - state.my_war_strikes_today)) : null,
  };
}

/** Read-only priority derived exclusively from server-returned clan state. */
export function getClanNextStep(state: ClanProgress): ClanStep {
  if (state.pending_boss_rewards.length > 0) {
    return { target: 'clan-boss-rewards', ru: 'Есть награда за босса', en: 'Boss reward is ready',
      actionRu: 'К наградам', actionEn: 'View rewards', icon: 'gift' };
  }
  if (state.boss && state.boss.hp <= 0 && !state.boss_claimed && state.my_boss_damage > 0) {
    return { target: 'clan-boss', ru: 'Победа над боссом подтверждена', en: 'Boss defeated — reward available',
      actionRu: 'Забрать награду', actionEn: 'Claim reward', icon: 'gift' };
  }
  if (state.quests.some(q => !q.claimed && q.progress >= q.target && q.member >= q.member_req)) {
    return { target: 'clan-quests', ru: 'Клановое задание выполнено', en: 'Clan quest completed',
      actionRu: 'Забрать награду', actionEn: 'Claim quest', icon: 'quest' };
  }
  if (state.war && state.my_war_strikes_today >= 0 && state.my_war_strikes_today < 5) {
    return { target: 'clan-war', ru: 'Клану нужна твоя помощь в войне', en: 'Your clan needs you in the war',
      actionRu: 'К войне', actionEn: 'Go to war', icon: 'boss' };
  }
  if (state.boss && state.boss.hp > 0 && state.boss_attacks_left > 0) {
    return { target: 'clan-boss', ru: 'Можно атаковать кланового босса', en: 'Clan boss can be attacked',
      actionRu: 'К боссу', actionEn: 'Go to boss', icon: 'boss' };
  }
  if (state.quests.some(q => !q.claimed)) {
    return { target: 'clan-quests', ru: 'Проверь общий и личный вклад в задания', en: 'Check clan and personal quest progress',
      actionRu: 'К заданиям', actionEn: 'View quests', icon: 'quest' };
  }
  return { target: 'clan-chat', ru: 'Обсуди следующий поход с кланом', en: 'Plan the next raid with your clan',
    actionRu: 'Открыть чат', actionEn: 'Open chat', icon: 'chat' };
}

