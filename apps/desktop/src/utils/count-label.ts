/** A count with its noun, for a line on screen: "1 contact", "1,204 contacts". */
export function countLabel(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}
