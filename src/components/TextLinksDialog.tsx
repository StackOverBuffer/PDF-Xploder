/** Bookmarks › Links from web addresses: which pages, and web and/or e-mail addresses. */
import { useState } from 'react';
import { CheckRow, Modal } from './Dialogs';
import { PageScopePicker, usePageScope } from './PageScope';
import { linkTextAddresses } from '../store/textLinkCommands';
import { useT } from '../lib/i18n';

export function TextLinksDialog({ close }: { close: () => void }) {
  const t = useT();
  const ps = usePageScope('document');
  const [web, setWeb] = useState(true);
  const [email, setEmail] = useState(true);
  const ok = () => {
    close();
    void linkTextAddresses(ps.pages, { web, email });
  };
  return (
    <Modal
      title={t('Links from web addresses')}
      onClose={close}
      footer={<><button onClick={close}>{t('Cancel')}</button><button className="primary" disabled={!ps.pages.length || (!web && !email)} onClick={ok}>{t('Create links')}</button></>}
    >
      <PageScopePicker state={ps} />
      <CheckRow checked={web} onChange={setWeb}>{t('Web addresses (https://…, www.…)')}</CheckRow>
      <CheckRow checked={email} onChange={setEmail}>{t('E-mail addresses')}</CheckRow>
      <p className="muted small">{t('Puts a link over every address written in the text, so a click opens it. Addresses that already have a link are left as they are. Scanned pages need OCR first.')}</p>
    </Modal>
  );
}
