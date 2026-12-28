/** At most `count` of `items`, in order and spread over all of them: the first, the last and between. */
export function spreadOver<T>(items: readonly T[], count: number): T[] {
  if (items.length <= count) return [...items];
  return Array.from({ length: count }, (_, index) => items[count === 1 ? 0 : Math.round(index * (items.length - 1) / (count - 1))]!);
}
