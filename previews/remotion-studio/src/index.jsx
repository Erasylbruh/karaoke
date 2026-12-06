import React from 'react';
import {AbsoluteFill, Composition, interpolate, registerRoot, useCurrentFrame} from 'remotion';

import {Launch} from './Launch.jsx';

function SmokeTest() {
  const frame = useCurrentFrame();
  const progress = interpolate(frame, [0, 29], [0, 100], {extrapolateRight: 'clamp'});
  return (
    <AbsoluteFill style={{background: '#151824', color: '#fff3dd', justifyContent: 'center', padding: 96, fontFamily: 'Arial, sans-serif'}}>
      <div style={{fontSize: 86, fontWeight: 700}}>KaraokeCraft</div>
      <div style={{height: 10, marginTop: 32, borderRadius: 5, background: '#34394f', overflow: 'hidden'}}>
        <div style={{width: progress + '%', height: '100%', background: '#ffb05a'}} />
      </div>
    </AbsoluteFill>
  );
}

function Root() {
  return <><Composition id="KaraokeCraftLaunch" component={Launch} width={1080} height={1920} fps={60} durationInFrames={1800} /><Composition id="SmokeTest" component={SmokeTest} width={1080} height={1920} fps={30} durationInFrames={30} /></>;
}

registerRoot(Root);

