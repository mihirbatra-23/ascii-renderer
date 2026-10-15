/**
 * Display (ALGORITHM §10): effects that show the render as a display would, each off at 0. Bloom
 * with its radius (which stays in place, disabled, while bloom is off, so switching it does not
 * shift the dock), scanlines, CRT curvature and, for GIF, video and the camera, persistence. They
 * apply to the render and to PNG, GIF and video exports; the Export panel says when a format keeps
 * the characters instead. On phones the section is in the Color tab, with the rest of the look.
 */
import { selectIsAnimated, useStore } from '../../state/store';
import { IconButton, Section } from '../kit';
import { ParamSlider, store } from './controls';
import { TIPS } from './copy';

export function DisplaySection() {
  const animated = useStore(selectIsAnimated);
  const bloom = useStore((s) => s.params.bloom > 0);
  return (
    <Section
      title="Display"
      tab="color"
      action={<IconButton icon="reset" label="Reset effects" size="sm" onClick={() => store().resetParams('display')} />}
    >
      <div className="rows">
        <ParamSlider param="bloom" label="Bloom" tooltip={TIPS.bloom} />
        <ParamSlider param="bloomRadius" label="Radius" tooltip={TIPS.bloomRadius} disabled={!bloom} />
        <ParamSlider param="scanlines" label="Scanlines" tooltip={TIPS.scanlines} />
        <ParamSlider param="curvature" label="Curvature" tooltip={TIPS.curvature} />
        {animated && <ParamSlider param="persistence" label="Persistence" tooltip={{ body: TIPS.persistence, unit: ' ms' }} />}
      </div>
    </Section>
  );
}
