/**
 * File › Share: hand a file to the system share sheet (mail, messengers, AirDrop…) with
 * the Web Share API, and download it where the browser cannot share files.
 *
 * Browsers only open the share sheet shortly after a click (transient user activation,
 * a few seconds). Preparing a large document can take longer, so then the app asks once
 * more, and the click on Share in that question opens the sheet.
 */

export type ShareOutcome = 'shared' | 'cancelled' | 'downloaded';

export interface ShareDeps {
  /** The browser's navigator, or a stand-in in tests. */
  nav?: Pick<Navigator, 'share' | 'canShare'> & { userActivation?: { isActive: boolean } };
  /** Ask whether to share now (a fresh click); resolves true for Share. */
  confirm(): Promise<boolean>;
  /** Save the file to the downloads instead; `why` is the English message to show. */
  download(why: string): void;
}

export async function shareOrDownload(file: File, deps: ShareDeps): Promise<ShareOutcome> {
  const nav = deps.nav ?? (typeof navigator !== 'undefined' ? navigator : undefined);
  let canShare = false;
  try {
    canShare = !!nav?.share && !!nav.canShare?.({ files: [file] });
  } catch {
    // Some browsers throw instead of answering false.
  }
  if (!canShare) {
    deps.download('This browser cannot share files directly, so the PDF was downloaded for you to send.');
    return 'downloaded';
  }
  // The click that started it is too long ago: one more click opens the share sheet.
  let asked = false;
  if (nav!.userActivation && !nav!.userActivation.isActive) {
    asked = true;
    if (!(await deps.confirm())) return 'cancelled';
  }
  for (;;) {
    try {
      await nav!.share({ files: [file], title: file.name });
      return 'shared';
    } catch (e) {
      const name = (e as Error | null)?.name;
      if (name === 'AbortError') return 'cancelled';
      if (name === 'NotAllowedError' && !asked) {
        asked = true;
        if (!(await deps.confirm())) return 'cancelled';
        continue;
      }
      // Refused for another reason (too large for the share sheet, a type the system will not take…).
      deps.download('The file could not be shared, so it was downloaded for you to send.');
      return 'downloaded';
    }
  }
}
