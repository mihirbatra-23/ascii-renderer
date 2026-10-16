/**
 * About: the title as this app renders it, what the app does and who made it, and the version with
 * the date of the commit it was built from. Opened from the wordmark menu (TopBar) and from Help in
 * the phone menu; open state is `store.ui.aboutOpen`. A centred dialog on desktop, a bottom sheet
 * on phones (kit Dialog).
 */
import { useId } from 'react';
import { useStore } from '../../state/store';
import { Dialog } from '../kit';
import { APP_VERSION, CASE_STUDY_URL } from '../start/samples';
// "ASCII RENDERER" set in Geist Mono 600, rendered by this app in Shape mode (Mono, Full ASCII,
// 150 columns) and saved with the TXT export: real engine output, not typed-out art.
import title from './about-title.txt?raw';
import './AboutDialog.css';

const RELEASED = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(__BUILD_DATE__));

export default function AboutDialog() {
  const open = useStore((s) => s.ui.aboutOpen);
  const setUi = useStore((s) => s.setUi);
  const buildId = useId();
  return (
    <Dialog open={open} onClose={() => setUi({ aboutOpen: false })} title="About ASCII Renderer" className="about-dlg">
      <div className="ab-art">
        <pre role="img" aria-label="ASCII Renderer">
          {title.trimEnd()}
        </pre>
      </div>
      <p className="ab-text">
        A studio for turning images, GIFs, video and live camera input into text-mode art, matching each cell to the glyph with the closest shape.
        Designed and built by Mihir Batra over a weekend in October 2026. Read the case study at{' '}
        <a href={CASE_STUDY_URL} target="_blank" rel="noreferrer">
          mihirbatra.in
        </a>{' '}
        to learn more.
      </p>
      <section aria-labelledby={buildId}>
        <header className="sh">
          <h3 id={buildId}>Build</h3>
        </header>
        <dl className="ab-facts">
          <div>
            <dt>Version</dt>
            <dd>{APP_VERSION}</dd>
          </div>
          <div>
            <dt>Released</dt>
            <dd>{RELEASED}</dd>
          </div>
        </dl>
      </section>
    </Dialog>
  );
}
