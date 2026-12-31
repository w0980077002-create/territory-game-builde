import { advanceIdleCombat, createIdleCombat } from '../../../src/game/idleEngine/index.ts';

// Everyone commands the same sentinel, including a clanless level-one player.
// Neither fighter is loaded from, or written back into, the ordinary game.
function sentinel(attack: number, defense: number) {
  return {
    stats: { hp: 100, maxHp: 100, attack, defense, critChance: 0, dodgeChance: 0, blockChance: 0 },
    loadout: { skills: [], passives: [] },
  };
}

export function duel(tactic: 'guard' | 'charge') {
  const fight = createIdleCombat({
    seed: 2027, stage: 1, mode: 'pve', control: 'auto',
    hero: tactic === 'guard' ? sentinel(24, 22) : sentinel(33, 0),
    enemy: sentinel(36, 3),
    catalog: { skills: [], passives: [], runes: [] },
    rules: {
      stepMs: 50, maxDurationMs: 10000, approachMs: 150, attackIntervalMs: 800,
      basicWindupMs: 150, basicMultiplier: 1, defenseFactor: 1, magicDefenseFactor: 1,
      minimumDamage: 1, critMultiplier: 2, blockMultiplier: .5,
      maxEnergy: 100, initialEnergy: 0, energyPerSecond: 0,
      modeDamageMultiplier: { pve: 1, boss: 1, pvp: 1 },
    },
  });
  const { state, events } = advanceIdleCombat(fight, fight.input.rules.maxDurationMs);
  return {
    won: state.status === 'hero_won',
    hits: events.filter(e => e.type === 'impact').map(e => ({ actor: e.actor, damage: e.value })),
  };
}

type Status = { visible: boolean; active?: boolean; receipt?: string | null };
export async function handlePass(body: unknown, ledger: (victory: boolean) => Promise<Status>) {
  if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !('action' in body)) throw Error('bad_command');
  const action = body.action;
  if (action === 'status') return ledger(false);
  if (action !== 'charge' && action !== 'guard') throw Error('bad_command');
  const battle = duel(action);
  const snapshot = await ledger(battle.won);
  if (!snapshot.active || (!!snapshot.receipt !== battle.won)) return snapshot;
  return { ...snapshot, hits: battle.hits };
}
