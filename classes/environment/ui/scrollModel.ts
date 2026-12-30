/** Where a list that scrolls by whole lines is (`scrollList.tsx`). */

/** The first line in view of a list of `count` that shows `rows`. */
export const clampOffset = (offset: number, count: number, rows: number) =>
  Math.max(0, Math.min(offset, count - rows));

/** The first line in view with the middle of the scrollbar's thumb at `y`. */
export function barOffset(y: number, height: number, thumb: number, count: number, rows: number) {
  if (height <= thumb) return 0;
  const at = (y - thumb / 2) / (height - thumb);
  return clampOffset(Math.round(at * (count - rows)), count, rows);
}
