// The shape of `test_beacon`, an Uplink Style that exists only in the tests (#144). It is about
// as big as a style may get: ~3,000 cells and the whole 160 x 140 box. Its frame never moves,
// a row of studs is there in every other pose, and each of its five cards lifts in turn.
export const POSES = 5;

const block = (x, y, w, h) => Array.from({ length: w * h }, (_, i) => [x + (i % w), y + Math.floor(i / w)]);

export function cells(pose) {
  const out = [
    ...block(-75, -66, 160, 4), ...block(-75, 70, 160, 4),
    ...block(-75, -62, 4, 132), ...block(81, -62, 4, 132),
  ];
  for (let card = 0; card < 5; card++) out.push(...block(-60 + card * 28, pose === card ? -56 : -50, 11, 11));
  if (pose % 2 === 0) for (let i = 0; i < 20; i++) out.push([-60 + i * 6, 40]);
  out.push(...block(-50, 50, 1 + pose * 3, 1)); // no two poses have the same number of cells
  return out;
}

export const ASSETS = {
  test_beacon_ring: { w: 64, h: 64, fn: (x, y) => [255, 255, 255, Math.abs(Math.hypot(x, y) - 0.8) < 0.1 ? 1 : 0] },
};
