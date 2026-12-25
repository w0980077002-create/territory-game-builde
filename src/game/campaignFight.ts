/** Labels of a campaign fight for the anonymous newcomer funnel: which boss is
 * lost, and on auto-battle or by hand. Read before the result changes the save. */
export function campaignFight(
  state: { currentChapter: number; settings: { auto: boolean } }, isBoss: boolean | undefined,
): { foe: 'boss' | 'normal'; control: 'auto' | 'manual'; chapter: '1' | '2' | '3+' } {
  const { currentChapter } = state;
  return {
    foe: isBoss ? 'boss' : 'normal',
    control: state.settings.auto ? 'auto' : 'manual',
    chapter: currentChapter <= 1 ? '1' : currentChapter === 2 ? '2' : '3+',
  };
}
