import {
  heatColor, themeHeatColor, rackPosition, toWorld, pathLength, savingPct, moveText, summary, cameraPose, aisleLabels, cellKey,
} from './lager3dLogic';

const L = { gangar: [1, 2, 3], sektioner: 9, gang_m: 3, sektion_m: 1, bak: 10 };

test('färgskalan är densamma som i USD-filen (samma facit som tvilling-testerna)', () => {
  expect(heatColor(0, 9)).toEqual([0.75, 0.75, 0.75]);
  expect(heatColor(9, 9)).toEqual([0.894, 0, 0.169]);
  expect(heatColor(2.25, 9)).toEqual([0.939, 0.425, 0.522]);
});

test('färgen i appen följer värmekartans formel: roten ur andelen × 92 % röd', () => {
  const base = [0, 0, 0]; const red = [1, 0.5, 0];
  expect(themeHeatColor(0, 10, base, red)).toEqual([0, 0, 0]);
  expect(themeHeatColor(10, 10, base, red)).toEqual([0.92, 0.46, 0]);
  // v = max/4 -> roten 0,5 -> 46 %
  expect(themeHeatColor(2.5, 10, base, red)[0]).toBeCloseTo(0.46, 6);
  // mer än max och negativt kläms
  expect(themeHeatColor(99, 10, base, red)).toEqual([0.92, 0.46, 0]);
  expect(themeHeatColor(-1, 10, base, red)).toEqual([0, 0, 0]);
});

test('hyllan står där USD-filen ställer den i x-led och vid sin sektion i z-led', () => {
  // x = 2 × 3 + 0,4 + 1,1/2 = 6,95 (samma som tvilling-testet), z = -sektion × sektionslängd
  const p = rackPosition(2, 2, { ...L, sektion_m: 1.2 });
  expect(p.x).toBeCloseTo(6.95, 6);
  expect(p.z).toBeCloseTo(-2.4, 6);
  expect(p.depth).toBeCloseTo(1.1, 6);
  expect(toWorld([3, 4])).toEqual({ x: 3, z: -4 });
});

test('linjens längd är motorns meter (samma rundor som facit i API:t)', () => {
  expect(pathLength([[0, 0], [0, 5], [0, 0], [6, 0], [6, 3], [6, 0], [0, 0]])).toBeCloseTo(28, 6);
  expect(pathLength([[0, 0], [0, 9], [0, 10], [3, 10], [3, 9], [3, 0], [0, 0]])).toBeCloseTo(26, 6);
  expect(pathLength([])).toBe(0);
});

test('besparing i procent med en decimal', () => {
  expect(savingPct(379.2, 320.4)).toBe(15.5);
  expect(savingPct(0, 1)).toBeNull();
  expect(savingPct(100, null)).toBeNull();
});

test('texten om flytt säger vart och med vem', () => {
  const inn = { move: { role: 'in', to: 'B-12-5', swap_with: 'HAN11100' } };
  const ut = { move: { role: 'out', to: 'H-11-4', swap_with: 'FIL11340' } };
  expect(moveText(inn, 'before')).toEqual({ tone: 'good', text: 'Flytta till B-12-5 (byter med HAN11100)' });
  expect(moveText(ut, 'before')).toEqual({ tone: 'muted', text: 'Ger plats: flyttas till H-11-4' });
  expect(moveText(inn, 'after').text).toBe('Flyttad hit: plockas ofta');
  expect(moveText({}, 'before')).toBeNull();
});

test('sammanfattningen visar motorns tal oförändrade', () => {
  const scene = { round: { lines: 20, before: { meters: 379.2 }, after: { meters: 320.4 } }, moves: new Array(30).fill({}), hot_far_count: 25 };
  const pick = { meters_per_day: { base_m: 1788, opt_m: 1493, moved_m: 1407 } };
  expect(summary(scene, pick)).toEqual({
    roundBefore: 379.2, roundAfter: 320.4, roundSaving: 15.5, roundLines: 20, moves: 30, hot: 25, dayBefore: 1788, dayAfter: 1407,
  });
  expect(summary({}, null).dayBefore).toBeNull();
});

test('kameran ser hela lagret och gånglappar glesas ut i stora lager', () => {
  const pose = cameraPose(L, 'angle', 1.5);
  pose.pos.concat(pose.target).forEach(v => expect(Number.isFinite(v)).toBe(true));
  expect(pose.pos[1]).toBeGreaterThan(5);
  expect(cameraPose(L, 'top').pos[1]).toBeGreaterThan(10);
  expect(aisleLabels([1, 2, 3]).length).toBe(3);
  const many = Array.from({ length: 40 }, (_, i) => i + 1);
  expect(aisleLabels(many).map(a => a.g)).toEqual([1, 5, 10, 15, 20, 25, 30, 35, 40]);
  expect(cellKey({ gang: 3, sektion: 7 })).toBe('3-7');
});
