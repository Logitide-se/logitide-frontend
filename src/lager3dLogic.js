// Ren logik för 3D-vyn, utan three.js, så att den kan testas.
// Alla tal kommer oförändrade från motorn (scene3d i analysen). Här räknas bara var saker ritas.

export const SHELF_HEIGHT = 2.4;   // samma höjd som i USD-filen (tvilling.py)
export const LEVELS = 5;           // hyllplan som ritas som linjer på hyllan

// Samma färgskala som USD-filen (tvilling._color): grå utan plock, annars från ljust till Logitides röda.
export function heatColor(v, mx) {
  if (!(v > 0) || !(mx > 0)) return [0.75, 0.75, 0.75];
  const a = 0.15 + 0.85 * Math.sqrt(Math.min(v, mx) / mx);
  const r3 = (x) => Math.round(x * 1000) / 1000;
  return [r3(1 - a * (1 - 0.894)), r3(1 - a), r3(1 - a * (1 - 0.169))];
}

// Färgklasser efter rang, så att de verkligt heta hyllorna sticker ut (som proffsverktygens värmekartor).
// Gränserna räknas på dagens plock per dag bland sektioner med plock och används oförändrade för förslaget,
// så att före och efter jämförs mot samma skala. Talen ändras inte, bara färgen.
//   4 = hetast 10 %, 3 = nästa 20 %, 2 = nästa 20 %, 1 = lägsta hälften, 0 = inget plock
export const HEAT_BANDS = [
  { band: 4, label: 'Hetast 10 %' },
  { band: 3, label: 'Varma 20 %' },
  { band: 2, label: 'Medel 20 %' },
  { band: 1, label: 'Lägsta 50 %' },
  { band: 0, label: 'Inget plock' },
];

export function heatThresholds(values) {
  const v = (values || []).filter(x => x > 0).sort((a, b) => b - a);
  if (!v.length) return null;
  const at = (share) => v[Math.max(1, Math.ceil(share * v.length)) - 1];
  return { t90: at(0.1), t70: at(0.3), t50: at(0.5), max: v[0], n: v.length };
}

export function heatBand(value, th) {
  if (!(value > 0) || !th) return 0;
  if (value >= th.t90) return 4;
  if (value >= th.t70) return 3;
  if (value >= th.t50) return 2;
  return 1;
}

// Gränserna i plock per dag till förklaringen, t.ex. "minst 210"
export function bandRange(band, th) {
  if (!th) return '';
  const f = (x) => Number(x).toLocaleString('sv-SE', { maximumFractionDigits: x < 10 ? 1 : 0 });
  if (band === 4) return `${f(th.t90)}–${f(th.max)}`;
  if (band === 3) return `${f(th.t70)}–${f(th.t90)}`;
  if (band === 2) return `${f(th.t50)}–${f(th.t70)}`;
  if (band === 1) return `under ${f(th.t50)}`;
  return '0';
}

// Hyllans djup och läge. Gången (där plockaren går) ligger på x = gångindex × gångavstånd,
// hyllan står till höger om den, som i USD-filen. Längs gången står sektion s på s × sektionslängd,
// samma modell som motorns gångavstånd. I 3D går lagret inåt mot minus z, packningen står fram.
export function rackDepth(layout) {
  return Math.min(1.1, layout.gang_m * 0.4);
}

export function rackPosition(gi, s, layout) {
  const depth = rackDepth(layout);
  return {
    x: gi * layout.gang_m + 0.4 + depth / 2,
    z: -s * layout.sektion_m,
    depth,
    width: layout.sektion_m * 0.95,
  };
}

// Punkt i motorns meter (x tvärs gångarna, y längs gångarna) till 3D (x, z)
export const toWorld = ([x, y]) => ({ x, z: -y });

export function pathLength(path) {
  let m = 0;
  for (let i = 1; i < (path || []).length; i += 1) {
    m += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
  }
  return m;
}

export function savingPct(before, after) {
  if (!(before > 0) || after == null) return null;
  return Math.round(1000 * (1 - after / before)) / 10;
}

export const cellKey = (c) => `${c.gang}-${c.sektion}`;

// Text om artikeln borde flyttas, i enkel svenska
export function moveText(item, mode) {
  const m = item?.move;
  if (!m) return null;
  if (mode === 'after') {
    return m.role === 'in'
      ? { tone: 'good', text: 'Flyttad hit: plockas ofta' }
      : { tone: 'muted', text: 'Flyttad hit för att ge plats' };
  }
  return m.role === 'in'
    ? { tone: 'good', text: `Flytta till ${m.to} (byter med ${m.swap_with})` }
    : { tone: 'muted', text: `Ger plats: flyttas till ${m.to}` };
}

// Sammanfattning till panelen, direkt från motorns tal
export function summary(scene, pick) {
  const r = scene?.round;
  const day = pick?.meters_per_day;
  return {
    roundBefore: r?.before?.meters ?? null,
    roundAfter: r?.after?.meters ?? null,
    roundSaving: savingPct(r?.before?.meters, r?.after?.meters),
    roundLines: r?.lines ?? null,
    moves: scene?.moves?.length ?? 0,
    hot: scene?.hot_far_count ?? 0,
    dayBefore: day?.base_m ?? null,
    dayAfter: day?.moved_m ?? null,
  };
}

// Kameralägen: snett framifrån och rakt ovanifrån. Lagrets mitt och storlek i meter.
export function bounds(layout) {
  const w = Math.max(1, (layout.gangar.length - 1) * layout.gang_m + 1.6);
  const d = Math.max(1, (layout.bak) * layout.sektion_m);
  return { w, d, cx: w / 2 - 0.2, cz: -d / 2 };
}

export function cameraPose(layout, view, aspect = 1.4) {
  const { w, d, cx, cz } = bounds(layout);
  // Avstånd så att hela lagret (med packningen) får plats i bilden, fov 42 grader
  const half = Math.tan((42 / 2) * Math.PI / 180);
  const fit = Math.max((d + 4) / (2 * half), (w + 4) / (2 * half * Math.max(aspect, 0.6)));
  if (view === 'top') return { pos: [cx, fit * 1.05 + 3, cz + 0.01], target: [cx, 0, cz] };
  const dist = fit * 1.12 + 5;
  const az = -0.38;   // lite från vänster, där packningen står
  const el = 0.72;    // snett ovanifrån
  return {
    pos: [cx + dist * Math.sin(az) * Math.cos(el), dist * Math.sin(el), cz + dist * Math.cos(az) * Math.cos(el)],
    target: [cx, 0, cz + d * 0.12 + 1],
  };
}

// Gånglappar: alla gångar upp till 30, annars var femte (och första och sista)
export function aisleLabels(gangar) {
  if (gangar.length <= 30) return gangar.map((g, gi) => ({ g, gi }));
  return gangar.map((g, gi) => ({ g, gi })).filter(({ gi }) => gi === 0 || gi === gangar.length - 1 || (gi + 1) % 5 === 0);
}

// Vilket mått plockfrekvensen bygger på (slottingtrappan i motorn). Äldre analyser saknar fältet
// och räknades alltid på förbrukning.
export function freqInfo(freq) {
  if (freq?.source === 'orderrader') {
    return { source: 'orderrader', basis: 'Beräknad', unit: 'rader/dag', title: 'Orderrader per dag och sektion',
      chip: 'Beräknad på orderrader', long: 'antal orderrader per dag, alltså hur ofta någon faktiskt går dit' };
  }
  return { source: 'forbrukning', basis: 'Uppskattad', unit: 'st/dag', title: 'Förbrukning per dag och sektion',
    chip: 'Uppskattad på förbrukning', long: 'förbrukning i styck per dag, eftersom orderrader saknas' };
}
