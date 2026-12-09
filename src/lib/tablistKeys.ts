/**
 * Keyboard use of a row of tabs (WAI-ARIA tabs pattern): Left and Right move to the
 * previous and next tab and wrap around at the ends, Home and End go to the first and last.
 */

/** The index of the tab that `key` moves to from tab `index` of `count`, or null when the key does not move. */
export function tablistTarget(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case 'ArrowLeft': return (index - 1 + count) % count;
    case 'ArrowRight': return (index + 1) % count;
    case 'Home': return 0;
    case 'End': return count - 1;
    default: return null;
  }
}
