/** Form › Tab order: whether the field boxes of Edit form show their tab-order numbers. */
import { create } from 'zustand';

export const useTabNumbers = create<{ show: boolean; set(show: boolean): void }>()((set) => ({
  show: false,
  set: (show) => set({ show }),
}));
