/**
 * The small floating controls of autoscroll (pause, speed, stop) and of full screen (page
 * number, leave), and the autoscroll loop itself. Loaded when one of them is first used.
 */
import { useEffect, useState } from 'react';
import { Minimize, Minus, Pause, Play, Plus, X } from 'lucide-react';
import { useReading } from '../store/reading';
import { useStore } from '../store/store';
import { usePrefs } from '../lib/prefs';
import { speedStep, SPEEDS } from '../lib/reading';
import { changeSpeed, exitFullScreen, runAutoscroll, stopAutoscroll, togglePause } from '../store/readingMode';
import { tf, useT } from '../lib/i18n';

/** Shown for a moment after the pointer moves, so the page has the screen to itself. */
function useRecentMove(ms = 2500): boolean {
  const [shown, setShown] = useState(true);
  useEffect(() => {
    let timer = window.setTimeout(() => setShown(false), ms);
    const move = () => {
      setShown(true);
      clearTimeout(timer);
      timer = window.setTimeout(() => setShown(false), ms);
    };
    window.addEventListener('pointermove', move);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointermove', move);
    };
  }, [ms]);
  return shown;
}

function FullScreenBar() {
  const t = useT();
  const page = useStore((s) => s.currentPage);
  const count = useStore((s) => s.pageIds.length);
  const shown = useRecentMove();
  return (
    <div className={`reading-bar reading-top ${shown ? '' : 'faded'}`} role="toolbar" aria-label={t('Full screen')}>
      <span>{tf('Page {i} of {n}', { i: page + 1, n: count })}</span>
      <button onClick={exitFullScreen} title={`${t('Exit full screen')} (Esc)`}><Minimize size={16} /> {t('Exit full screen')}</button>
    </div>
  );
}

function AutoscrollBar() {
  const t = useT();
  const paused = useReading((r) => r.paused);
  const speed = usePrefs((p) => p.autoscrollSpeed);
  useEffect(() => (paused ? undefined : runAutoscroll()), [paused]);
  return (
    <div className="reading-bar reading-bottom" role="toolbar" aria-label={t('Autoscroll')}>
      <button onClick={togglePause} title={`${t(paused ? 'Resume' : 'Pause')} (${t('Space')})`} aria-pressed={paused}>
        {paused ? <Play size={16} /> : <Pause size={16} />}
      </button>
      <button onClick={() => changeSpeed(-1)} disabled={speed <= SPEEDS[0]} title={`${t('Slower')} (−)`}><Minus size={16} /></button>
      <span aria-live="polite">{tf('Speed {n}', { n: speedStep(speed) })}</span>
      <button onClick={() => changeSpeed(1)} disabled={speed >= SPEEDS[SPEEDS.length - 1]} title={`${t('Faster')} (+)`}><Plus size={16} /></button>
      <button onClick={stopAutoscroll} title={t('Stop autoscroll')}><X size={16} /></button>
    </div>
  );
}

export function ReadingControls() {
  const full = useReading((r) => r.full);
  const auto = useReading((r) => r.auto);
  return (
    <>
      {full && <FullScreenBar />}
      {auto && <AutoscrollBar />}
    </>
  );
}
