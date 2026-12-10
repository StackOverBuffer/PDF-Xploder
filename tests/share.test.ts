import { describe, expect, it } from 'vitest';
import { shareOrDownload, type ShareDeps } from '../src/lib/share';

const file = new File(['%PDF-1.7'], 'a.pdf', { type: 'application/pdf' });

function setup(o: { canShare?: boolean; active?: boolean; errors?: string[]; confirm?: boolean } = {}) {
  const log: string[] = [];
  const errors = [...(o.errors ?? [])];
  const nav: NonNullable<ShareDeps['nav']> = {
    canShare: (o.canShare === false ? undefined : () => true) as Navigator['canShare'],
    share: async () => {
      log.push('share');
      const e = errors.shift();
      if (e) throw new DOMException(e, e);
    },
    ...(o.active === undefined ? {} : { userActivation: { isActive: o.active } }),
  };
  const deps: ShareDeps = {
    nav,
    confirm: async () => (log.push('confirm'), o.confirm ?? true),
    download: (why) => log.push(`download: ${why}`),
  };
  return { log, deps };
}

describe('shareOrDownload', () => {
  it('shares right away after a recent click', async () => {
    const { log, deps } = setup({ active: true });
    expect(await shareOrDownload(file, deps)).toBe('shared');
    expect(log).toEqual(['share']);
  });
  it('downloads where files cannot be shared', async () => {
    const { log, deps } = setup({ canShare: false });
    expect(await shareOrDownload(file, deps)).toBe('downloaded');
    expect(log).toEqual(['download: This browser cannot share files directly, so the PDF was downloaded for you to send.']);
  });
  it('asks for one more click when preparing took too long', async () => {
    const { log, deps } = setup({ active: false });
    expect(await shareOrDownload(file, deps)).toBe('shared');
    expect(log).toEqual(['confirm', 'share']);
  });
  it('asks once more when the browser refuses for lack of a click, without a userActivation API', async () => {
    const { log, deps } = setup({ errors: ['NotAllowedError'] });
    expect(await shareOrDownload(file, deps)).toBe('shared');
    expect(log).toEqual(['share', 'confirm', 'share']);
  });
  it('stops when the share sheet or the question is cancelled', async () => {
    expect(await shareOrDownload(file, setup({ errors: ['AbortError'] }).deps)).toBe('cancelled');
    const { log, deps } = setup({ active: false, confirm: false });
    expect(await shareOrDownload(file, deps)).toBe('cancelled');
    expect(log).toEqual(['confirm']);
  });
  it('downloads when sharing fails for another reason, or is refused twice', async () => {
    expect(await shareOrDownload(file, setup({ errors: ['DataError'] }).deps)).toBe('downloaded');
    const { log, deps } = setup({ errors: ['NotAllowedError', 'NotAllowedError'] });
    expect(await shareOrDownload(file, deps)).toBe('downloaded');
    expect(log.at(-1)).toBe('download: The file could not be shared, so it was downloaded for you to send.');
  });
});
