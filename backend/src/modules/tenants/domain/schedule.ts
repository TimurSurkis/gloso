export interface WorkingInterval { readonly start: string; readonly end: string }

/** One local day only; conversion to UTC components/DST is a separate future
 * scheduling responsibility. Lexical HH:mm order is valid after strict parsing.
 */
export function canonicalIntervals(input: readonly WorkingInterval[]): WorkingInterval[] | null {
  const ordered = input.map((value) => ({ ...value })).sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
  const output: { start: string; end: string }[] = [];
  for (const value of ordered) {
    if (value.start >= value.end) return null;
    const previous = output.at(-1);
    if (previous !== undefined && previous.end > value.start) return null;
    if (previous?.end === value.start) previous.end = value.end;
    else output.push(value);
  }
  return output;
}
