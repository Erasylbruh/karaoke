// Editorial accents from the attacks in First-Frame Downbeat, in score seconds.
// A pair is the attack time and its relative visual weight within that part.
const guitar = [
  [.53,1], [.79,.34], [1.03,.72], [1.51,.8], [2.01,.65], [2.51,.30],
  [3,.94], [3.61,.42], [3.99,1], [4.48,.55], [4.96,.93], [5.60,.36],
  [5.97,1], [6.46,.47], [6.96,.84], [7.44,1], [7.94,.72], [8.92,1],
  [9.41,.48], [9.91,.86],
];
const drums = [
  [10.16,1], [10.93,.78], [11.42,.85], [11.90,1], [12.38,.75],
  [12.89,.83], [13.39,.9], [13.88,.82], [14.38,.82], [14.63,.48],
  [14.88,.94], [15.13,.46], [15.37,.68], [15.63,.87], [15.86,1],
  [16.36,1], [16.84,.64], [17.22,.73], [17.58,1], [17.82,.80],
  [18.31,1], [18.80,1], [19.17,.65], [19.53,.75], [19.77,.83],
  [20.02,1], [20.26,.72], [20.75,.8], [21.12,.71], [21.49,1],
  [21.73,.72], [22.22,1], [22.71,.95], [23.20,.88], [23.44,.73],
  [23.69,.88], [23.81,.56], [24.05,.71], [24.17,.57],
  [24.66,.65], [25.14,.77], [25.63,.86], [26.11,.75], [26.60,.86], [27.09,1],
];
const bass = [
  [16.61,.74], [17.21,.86], [17.57,.70], [18.06,.92], [18.55,.65],
  [18.79,.80], [19.40,1], [20.25,.74], [20.51,.75], [21.00,.96],
  [21.49,.78], [21.97,.97], [22.47,.83], [22.95,.72], [23.68,.75],
];

// Start the approach a few frames early so the maximum displacement, rather
// than the first invisible frame of a tween, lands on the audible transient.
function envelope(frame, events, attackFrames, releaseFrames) {
  let peak = 0;
  for (const [time, weight] of events) {
    const delta = frame - Math.round(time * 60);
    if (delta < -attackFrames || delta > releaseFrames) continue;
    const phase = delta < 0 ? 1 + delta / attackFrames : 1 - delta / releaseFrames;
    peak = Math.max(peak, weight * phase * phase * (3 - 2 * phase));
  }
  return peak;
}

export function scoreMotion(frame) {
  return {
    strings: envelope(frame, guitar, 3, 12),
    drum: envelope(frame, drums, 4, 11),
    bass: envelope(frame, bass, 7, 18),
  };
}

// The logo's final three responses land on separate guitar, bass and drum accents.
export function markAccent(frame, bar) {
  const parts = [
    [[27.57,.62],[28.05,.65],[28.55,.90]],
    [[28.00,.48],[28.31,.76],[28.81,1]],
    [[27.70,.55],[28.55,.66],[28.79,1]],
  ];
  return envelope(frame, parts[bar], 4, 12);
}
