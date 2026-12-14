import type { TrialChestReward } from './trialLoot';
import type { MortarionRewardReceipt } from './mortarionRewards';
export interface PlayerStats {
  hp: number;
  maxHp: number;
  attack: number;
  defense: number;
  critChance: number;
  critDamage: number;
}

export type ArenaEffect = 'time' | 'adrenaline';

export interface EquipmentBaseStats {
  attack?: number;
  defense?: number;
  hp?: number;
  critChance?: number;
}

export interface Equipment {
  id: string;
  slot: 'helmet' | 'amulet' | 'armor' | 'weapon' | 'shield' | 'ring' | 'boots';
  name: string;
  icon: string;
  rarity: 'common' | 'rare' | 'epic' | 'legendary';
  attack?: number;
  defense?: number;
  hp?: number;
  critChance?: number;
  level: number;
  /** Original item level before forge upgrades; optional for legacy saves. */
  baseLevel?: number;
  /** Immutable stats before forge upgrades; optional for legacy saves. */
  baseStats?: EquipmentBaseStats;
  /** Number of successful forge upgrades. */
  upgradeCount?: number;
  /** Display hint only. The database independently validates owner-approved test gear by item ID. */
  adminTestLevel?: boolean;
  /** Server-restored rare balance for former epic/legendary boss loot; not a source of authority. */
  legacyRarityBalanced?: boolean;
}

export interface InventoryItem {
  id: string;
  /** Owner-only Mortarion QA copies: never real, tradable raid loot. */
  ownerTest?: boolean;
  testOnly?: boolean;
  canonicalItemId?: string;
  name: string;
  icon: string;
  type: 'potion' | 'elixir' | 'material' | 'equipment' | 'arena';
  rarity: 'common' | 'rare' | 'epic' | 'legendary';
  qty: number;
  /** Deprecated: old saves can carry expiresAt, but no consumables expire after 11.11.2026. */
  expiresAt?: string;
  arenaEffect?: ArenaEffect;
  description: string;
  effect?: {
    stat: keyof PlayerStats;
    value: number;
    duration?: 'instant' | 'battle';
  };
  equipment?: Equipment;
}

export interface Enemy {
  id: string;
  name: string;
  art: string;
  hp: number;
  maxHp: number;
  attack: number;
  defense: number;
  isBoss: boolean;
  rewardGold: number;
  rewardXp: number;
}

export interface Chapter {
  number: number;
  title: string;
  enemies: Enemy[];
  boss: Enemy;
  winsNeeded: number;
  rewardGold: number;
  rewardXp: number;
}

export interface Quest {
  id: string;
  title: string;
  description: string;
  icon: string;
  target: number;
  current: number;
  rewardGold: number;
  rewardXp: number;
  rewardGems: number;
  rewardStones?: number;
  claimed: boolean;
  type: 'daily' | 'weekly' | 'story';
}

export interface Achievement {
  id: string;
  title: string;
  description: string;
  icon: string;
  target: number;
  current: number;
  rewardGems: number;
  claimed: boolean;
}

export interface Follower {
  /** Companion role added in release 4; old saves omit it safely. */
  role?: 'guardian' | 'warrior' | 'healer' | 'hunter' | 'mage' | 'crystal' | 'pumpkin' | 'goose';
  id: string;
  name: string;
  icon: string;
  level: number;
  attack: number;
  defense: number;
  unlocked: boolean;
  description: string;
}

export interface ShopItem {
  id: string;
  name: string;
  icon: string;
  type: 'potion' | 'elixir' | 'equipment' | 'gem_pack' | 'material' | 'arena' | 'stone';
  amount?: number;
  rarity: 'common' | 'rare' | 'epic' | 'legendary';
  priceGold: number;
  arenaEffect?: ArenaEffect;
  priceGems?: number;
  description: string;
  effect?: {
    stat: keyof PlayerStats;
    value: number;
    duration?: 'instant' | 'battle';
  };
  equipment?: Equipment;
}

export type ProfessionId = 'smith' | 'alchemist' | 'artisan' | 'jeweler' | 'engineer';

export interface ProfessionProgress {
  active: ProfessionId | null;
  masteryLevel: number;
  masteryXp: number;
  lastGatherAt: number;
}

export interface GameState {
  /** #466: unique ID of the ordinary save request that wrote this row. Not game data. */
  saveWriteId?: string;
  /** Version of save-data migrations already applied. */
  balanceVersion?: number;
  /** Completed one-time cleanup schema marker, required for protected server recycling. */
  inventoryCleanupVersion?: number;
  /** Optional for backward compatibility with saves created before professions. */
  professions?: ProfessionProgress;
  player: {
    name: string;
    level: number;
    xp: number;
    xpToNext: number;
    gold: number;
    gems: number;
    redGems: number;
    energy: number;
    maxEnergy: number;
    stats: PlayerStats;
    equipped: Partial<Record<Equipment['slot'], Equipment>>;
  };
  inventory: InventoryItem[];
  /** Marks that legacy elixir stacks have received their one-time 7-day grace. */
  elixirExpiryStartedAt?: string;
  /** Legacy server wallet adapter: a single permanent lot mirrors forgeMaterials; no expiry gameplay. */
  forgeMaterialBatches?: { qty: number; expiresAt: string }[];
  currentChapter: number;
  chapterWins: number;
  totalBattlesWon: number;
  totalBossesDefeated: number;
  followers: Follower[];
  /** Session-scoped verification of server-owned Halloween raid entitlement. Always reset on cloud load. */
  halloweenCompanionVerified?: boolean;
  gooseCompanionVerified?: boolean;
  gooseCompanionTitle?: string;
  /** Exactly one companion is active in PvE; old saves use the first unlocked. */
  activeFollowerId?: string | null;
  quests: Quest[];
  achievements: Achievement[];
  forgeMaterials: number;
  storyProgress: number;
  lastEnergyAt: number;
  dailyResetDay: string;
  /** Week anchor for weekly quest reset. Missing on legacy saves; initialized without resetting progress. */
  weeklyResetWeek?: string;
  belt: (InventoryItem | null)[];
  /** Selection from the latest Arena entry, retained if a dose empties its slot. */
  arenaAutoBeltPreset?: (InventoryItem | null)[];
  activeDays: number;
  battleStones: number;
  settings: { speed: 1 | 2; auto: boolean };
  blessing: { day: string; charges: number };
  dailyReward: { streak: number; lastDay: string };
  mailClaimed: string[];
  trialLevel: number;
  /** Permanent, non-transferable reputation for future bracelet slots. */
  territoryCityReputation?: number;
  /** Granted only once per completed floor, including after test floor resets. */
  trialChestClaims?: number[];
  /** Floors with sealed, server-reserved Trial chests awaiting the player's choice to open. */
  trialChestUnopenedFloors?: number[];
  /** Server-confirmed history of opened Trial chests; legacy awards stay in trialChestClaims. */
  trialChestOpenedFloors?: number[];
  /** The last committed Trial chest for reward/result UI. */
  lastTrialChest?: TrialChestReward | null;
  /** One-time server-confirmed Mortarion raid 2026 rewards. */
  mortarionReward?: MortarionRewardReceipt | null;
  /** Permanent cosmetic title/frame/medal awarded from the final TOP-10. */
  winterMarathonHonor?: { eventId: 'winter_marathon_2026'; place: number | null; title: string; frame: string; medal: string } | null;
  mortarionHonor?: { eventId: string; place: number; title: string; frame: string; medal: string } | null;
  /** Non-transferable visual QA kit, separate from the real raid receipt/honors. */
  mortarionOwnerTestChest?: { testOnly: true; eventId: string; mailId: string; receivedAt: string; uniqueItems: number } | null;
  appearance: string;
  dailyStonesBought: number;
  dailyStonesDate: string;
}
