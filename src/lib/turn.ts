/** Angles for Rotate by any angle (Organize › Rotate): pure helpers for its dialog. */

const deg = (r: number) => (r * 180) / Math.PI;
const rad = (d: number) => (d * Math.PI) / 180;

/** An angle in (−180, 180], rounded to a hundredth of a degree. */
export function normAngle(a: number): number {
  const r = Math.round((((((a + 180) % 360) + 360) % 360) - 180) * 100) / 100;
  return r === -180 ? 180 : r === 0 ? 0 : r;
}

/**
 * How far to turn (degrees clockwise) so that a line drawn on the screen from
 * `a` to `b` runs straight: level when it is nearer level, upright when nearer
 * upright. Null for a line too short to tell.
 */
export function straightenAngle(a: { x: number; y: number }, b: { x: number; y: number }): number | null {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.hypot(dx, dy) < 8) return null;
  // Screen y runs down, so atan2 is clockwise; fold into [−45°, 45°) from the nearest axis.
  const t = ((((deg(Math.atan2(dy, dx)) + 45) % 90) + 90) % 90) - 45;
  return t === 0 ? 0 : -t;
}

/** Size of the box that holds a w × h rectangle turned by `angle` degrees. */
export function turnedSize(w: number, h: number, angle: number): { width: number; height: number } {
  const c = Math.abs(Math.cos(rad(angle)));
  const s = Math.abs(Math.sin(rad(angle)));
  return { width: w * c + h * s, height: w * s + h * c };
}
