/** Russian count forms: 1 вещь, 2–4 вещи, 5+ вещей; 11–14 always take the third form. */
export function ruPlural(n: number, one: string, few: string, many: string): string {
  const abs = Math.abs(Math.trunc(n)), last = abs % 10, tens = abs % 100;
  if (tens >= 11 && tens <= 14) return many;
  if (last === 1) return one;
  return last >= 2 && last <= 4 ? few : many;
}

/** English count forms. */
export const enPlural = (n: number, one: string, other: string) => (Math.abs(n) === 1 ? one : other);
