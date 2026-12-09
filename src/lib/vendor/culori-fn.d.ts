// The parts of culori's tree-shakeable entry that src/lib/vendor/culoriRgb.ts uses (culori ships no types).
declare module 'culori/fn' {
  type Color = { mode: string; [channel: string]: number | string | undefined };
  type Mode = { mode: string };
  export const modeRgb: Mode;
  export function useMode(mode: Mode): unknown;
  export function converter(mode: string): (color: string | Color) => Color | undefined;
}
