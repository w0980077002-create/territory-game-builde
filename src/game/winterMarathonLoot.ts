import type { WinterLoot } from './winterMarathon';

const materials = 'assets/territory/ui/materials/';
const trials = 'assets/territory/ui/trial-loot/';
const icons: Record<string, [string, string, string]> = {
  gold: ['gold-coin.webp', 'Золото', 'Gold'],
  gems: ['blue-gem.webp', 'Самоцветы', 'Gems'],
  stones: ['battle-stone.webp', 'Боевые камни', 'Battle stones'],
  elixirs: ['elixir-attack-viking.webp', 'Боевые эликсиры', 'Battle elixirs'],
  shop_elixir_atk: ['elixir-attack-viking.webp', 'Эликсир силы', 'Attack elixir'],
  shop_elixir_def: ['elixir-defense-viking.webp', 'Эликсир защиты', 'Defense elixir'],
  shop_elixir_crit: ['elixir-crit-viking.webp', 'Эликсир крита', 'Critical elixir'],
  'gather-ore': [materials+'iron-ore.webp', 'Железная руда', 'Iron ore'],
  'gather-herb': [materials+'healing-herbs.webp', 'Лекарственная трава', 'Healing herbs'],
  'gather-wood': [materials+'wood-logs.webp', 'Древесина', 'Timber'],
  'gather-crystal': [materials+'magic-crystal.webp', 'Магический кристалл', 'Magic crystal'],
  'gather-hide': [materials+'animal-hide.webp', 'Шкура', 'Hide'],
  fragments: [trials+'blueprint-fragment.svg', 'Фрагменты Стража', 'Guardian fragments'],
  trial_component_guardian_shard: [trials+'guardian-shard.svg', 'Осколок силы Стража', 'Guardian Power Shard'],
  trial_component_trial_essence: [trials+'trial-essence.svg', 'Эссенция Испытаний', 'Trial Essence'],
  trial_component_ancient_mechanism: [trials+'ancient-mechanism.svg', 'Древний механизм', 'Ancient Mechanism'],
  cow_awakening_stone: ['assets/territory/ui/items/awakening-stone.svg', 'Камень пробуждения', 'Awakening Stone'],
};

export const WINTER_CHESTS = [
  'fortune/common-chest.webp', 'assets/territory/vip/chests/daily-2.svg', trials+'chest-explorer.svg',
  'assets/territory/vip/chests/daily-premium.webp', 'fortune/rare-chest.webp', trials+'chest-guardian-premium.webp',
  'assets/territory/vip/chests/weekly-premium.webp', materials+'royal-chest.webp',
  trials+'chest-legendary.svg', 'assets/territory/events/winter-chest-sealed.webp',
];

export const asset = (path: string) => import.meta.env.BASE_URL + path;
export const isRareWinterLoot = (id: string) => id === 'cow_awakening_stone' || id.startsWith('trial_') || id === 'fragments';
const loot = (id: string, quantity: number): WinterLoot => ({ id, quantity });
const gather = (quantity: number) => Object.keys(icons).filter(id => id.startsWith('gather-')).map(id => loot(id, quantity));
const ingredients = () => Object.keys(icons).filter(id => id.startsWith('trial_component_')).map(id => loot(id, 1));

export function winterLootDisplay(item: WinterLoot, en: boolean) {
  const fragment = item.id.match(/^trial_fragment_guardian_(blade|amulet)_([1-6])$/);
  if (fragment && en) {
    return { icon: asset(icons.fragments[0]), name: `Guardian's ${fragment[1]} · ${fragment[2]}/6` };
  }
  const spec = icons[item.id] ?? icons.fragments;
  return { icon: asset(spec[0]), name: fragment ? item.name ?? spec[1] : spec[en ? 2 : 1] };
}

export function rankedWinterLoot(amount: number, fragments: number) {
  return [
    loot('gold', amount*1000), loot('gems', amount*5), loot('elixirs', amount), loot('stones', amount),
    ...gather(amount), ...(fragments ? [loot('fragments', fragments)] : []),
  ];
}

export const collectiveWinterLoot = [
  [loot('gold', 100000)], gather(50), [loot('elixirs', 100)], [loot('stones', 100)], [loot('gems', 500)],
  [loot('fragments', 3)], ingredients(), rankedWinterLoot(100, 3), [loot('cow_awakening_stone', 1)],
  [loot('gold', 500000), loot('gems', 1000), loot('elixirs', 200), loot('stones', 200), ...gather(100),
    loot('fragments', 3), loot('cow_awakening_stone', 1), ...ingredients()],
];
