/**
 * Keyboard focus in dialogs: which element a dialog focuses when it opens, and keeping
 * Tab and Shift+Tab inside it (WAI-ARIA dialog pattern).
 */

const TABBABLE = 'a[href], area[href], button, input, select, textarea, iframe, summary, [tabindex], [contenteditable=""], [contenteditable="true"]';
const FIELD = 'input:not([type="hidden"]), select, textarea, [contenteditable=""], [contenteditable="true"]';

/** A form field (not a button or link). */
export const isField = (el: Element): boolean => el.matches(FIELD);

function visible(el: HTMLElement): boolean {
  if (!el.getClientRects().length) return false;
  return getComputedStyle(el).visibility !== 'hidden';
}

/**
 * The elements Tab reaches inside `root`, in order. Of a radio group only the checked
 * button counts (or every button while none is checked), as browsers do.
 */
export function tabbables(root: HTMLElement): HTMLElement[] {
  const all = [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter(
    (el) => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[inert]') && visible(el),
  );
  return all.filter((el) => {
    if (!(el instanceof HTMLInputElement) || el.type !== 'radio' || el.checked || !el.name) return true;
    return !all.some((o) => o instanceof HTMLInputElement && o.type === 'radio' && o.name === el.name && o.checked);
  });
}

/**
 * What a dialog focuses when it opens: its first field; without one, the first thing
 * Tab reaches in its body; then its enabled primary button; else nothing (the caller
 * focuses the dialog itself).
 */
export function initialFocus(dialog: HTMLElement): HTMLElement | null {
  const list = tabbables(dialog);
  const body = dialog.querySelector('.modal-body') ?? dialog;
  const inBody = list.filter((el) => body.contains(el));
  return (
    inBody.find((el) => el.matches(FIELD)) ??
    inBody[0] ??
    dialog.querySelector<HTMLElement>('.modal-foot button.primary:not(:disabled)') ??
    null
  );
}

/**
 * Keep Tab inside `dialog`: from its last element Tab wraps to the first, Shift+Tab the
 * other way, and focus outside the dialog comes back in. Returns whether it moved focus.
 */
export function trapTab(dialog: HTMLElement, e: KeyboardEvent): boolean {
  const list = tabbables(dialog);
  const active = document.activeElement;
  const move = (el: HTMLElement) => {
    e.preventDefault();
    el.focus();
    return true;
  };
  if (!list.length) {
    e.preventDefault();
    dialog.focus();
    return true;
  }
  const first = list[0];
  const last = list[list.length - 1];
  if (!active || active === dialog || !dialog.contains(active)) return move(e.shiftKey ? last : first);
  if (!e.shiftKey && active === last) return move(first);
  if (e.shiftKey && active === first) return move(last);
  return false;
}
