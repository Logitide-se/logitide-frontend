// Lagret i 3D direkt i webbläsaren: snurra och zooma, klicka på en hylla, växla före/efter och se plockrundan.
// Data: scene3d från analysen. Färgerna är samma som i USD-filen och talen är motorns, oförändrade.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import {
  SHELF_HEIGHT, LEVELS, heatThresholds, heatBand, bandRange, HEAT_BANDS, freqInfo, rackPosition, toWorld, cellKey, moveText, summary, cameraPose, bounds, aisleLabels,
} from './lager3dLogic';
import './Lager3D.css';

const ACCENT = 0x7C6EF8;
const GREEN = 0x2FBF71;
const nf = (n, d = 1) => (n == null ? '—' : Number(n).toLocaleString('sv-SE', { minimumFractionDigits: d, maximumFractionDigits: d }));
const nf0 = (n) => (n == null ? '—' : Math.round(n).toLocaleString('sv-SE'));

function cssVar(el, name, fallback) {
  const v = getComputedStyle(el).getPropertyValue(name).trim();
  return v || fallback;
}

function label(text, cls) {
  const div = document.createElement('div');
  div.className = `l3d-label ${cls || ''}`;
  div.textContent = text;
  return new CSS2DObject(div);
}

function fatLine(points, color, width, res, dashed = false) {
  const g = new LineGeometry();
  g.setPositions(points.flat());
  const m = new LineMaterial({ color, linewidth: width, dashed, dashSize: 0.6, gapSize: 0.35, transparent: true, opacity: width < 2 ? 0.75 : 0.95 });
  m.resolution.copy(res);
  const l = new Line2(g, m);
  if (dashed) l.computeLineDistances();
  return l;
}

export default function Lager3D({ scene, pick, customer, onClose, onDownloadUsd }) {
  const wrapRef = useRef(null);
  const mountRef = useRef(null);
  const tipRef = useRef(null);
  const api = useRef({});
  const [mode, setMode] = useState('before');
  const [showRoute, setShowRoute] = useState(true);
  const [showMoves, setShowMoves] = useState(false);
  const [selected, setSelected] = useState(null);
  const [hoverCell, setHoverCell] = useState(null);
  const [glError, setGlError] = useState(false);
  const cells = scene.cells;
  const fq = freqInfo(scene.frequency);
  const th = useMemo(() => heatThresholds(scene.cells.map(c => c.before)), [scene]);
  const byKey = useMemo(() => Object.fromEntries(cells.map(c => [cellKey(c), c])), [cells]);
  const sum = summary(scene, pick);
  const layout = scene.layout;

  // ── Bygg scenen en gång ───────────────────────────────────────────────
  useEffect(() => {
    const mount = mountRef.current;
    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    } catch (e) {
      setGlError(true);
      return undefined;
    }
    const bg = new THREE.Color(cssVar(wrapRef.current, '--bg', '#0E0F13'));
    const isLight = bg.getHSL({}).l > 0.5;
    const rgb = (c) => { const x = new THREE.Color(c); return [x.r, x.g, x.b]; };
    const textCol = cssVar(wrapRef.current, '--text', '#EDEDEF');
    // Samma färgklasser som värmekartan (CSS-variablerna --heat-0 … --heat-4 i App.css)
    const bandCol = [0, 1, 2, 3, 4].map(b => rgb(cssVar(wrapRef.current, `--heat-${b}`, ['#2A2A30', '#45454D', '#77737F', '#F5A524', '#F2555A'][b])));
    const heat = (v) => bandCol[heatBand(v, th)];
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(bg);
    mount.appendChild(renderer.domElement);
    const labels = new CSS2DRenderer();
    labels.domElement.className = 'l3d-labels';
    mount.appendChild(labels.domElement);

    const s3 = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(42, 1, 0.1, 2000);
    const controls = new OrbitControls(cam, renderer.domElement);
    controls.enableDamping = true;
    controls.maxPolarAngle = Math.PI / 2 - 0.05;
    controls.screenSpacePanning = false;
    const res = new THREE.Vector2(1, 1);

    s3.add(new THREE.HemisphereLight(0xffffff, isLight ? 0xb8bcc8 : 0x30323c, isLight ? 1.6 : 1.4));
    const sun = new THREE.DirectionalLight(0xffffff, 1.4);
    sun.position.set(-20, 40, 25);
    s3.add(sun);

    // Golv och tvärgångar
    const { w, d, cx, cz } = bounds(layout);
    const floorCol = bg.clone().offsetHSL(0, 0, isLight ? -0.06 : 0.05);
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(w + 6, d + 6), new THREE.MeshStandardMaterial({ color: floorCol, roughness: 1 }));
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(cx, -0.01, cz + 1);
    s3.add(floor);
    const aisleCol = floorCol.clone().offsetHSL(0, 0, isLight ? -0.04 : 0.035);
    [0, layout.bak * layout.sektion_m].forEach((y) => {
      const strip = new THREE.Mesh(new THREE.PlaneGeometry(w + 1.5, layout.sektion_m * 0.9), new THREE.MeshStandardMaterial({ color: aisleCol, roughness: 1 }));
      strip.rotation.x = -Math.PI / 2;
      strip.position.set(cx, 0, -y);
      s3.add(strip);
    });

    // Hyllor: en instans per sektion med plock
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.75, metalness: 0.0 });
    const racks = new THREE.InstancedMesh(geo, mat, cells.length);
    const m4 = new THREE.Matrix4();
    const beams = [];
    cells.forEach((c, i) => {
      const p = rackPosition(c.gi, c.sektion, layout);
      m4.compose(new THREE.Vector3(p.x, SHELF_HEIGHT / 2, p.z), new THREE.Quaternion(), new THREE.Vector3(p.depth, SHELF_HEIGHT, p.width));
      racks.setMatrixAt(i, m4);
      const [r, g, b] = heat(c.before);
      racks.setColorAt(i, new THREE.Color(r, g, b));
      // Hyllplan som linjer på gångsidan
      for (let k = 1; k < LEVELS; k += 1) {
        const y = (SHELF_HEIGHT * k) / LEVELS;
        const xf = p.x - p.depth / 2 - 0.002;
        beams.push(xf, y, p.z - p.width / 2, xf, y, p.z + p.width / 2);
      }
    });
    racks.instanceColor.needsUpdate = true;
    s3.add(racks);
    const beamGeo = new THREE.BufferGeometry();
    beamGeo.setAttribute('position', new THREE.Float32BufferAttribute(beams, 3));
    s3.add(new THREE.LineSegments(beamGeo, new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.22 })));

    // Heta platser långt från packningen: markering ovanpå (svart i USD-filen och i ljust läge, vit i mörkt, som ringarna i kartan)
    let hotMesh = null;
    const hot = cells.filter(c => c.hot_far);
    if (hot.length) {
      const hm = new THREE.InstancedMesh(new THREE.BoxGeometry(0.35, 0.35, 0.35), new THREE.MeshStandardMaterial({ color: new THREE.Color(textCol), emissive: new THREE.Color(textCol), emissiveIntensity: isLight ? 0 : 0.35 }), hot.length);
      hot.forEach((c, i) => {
        const p = rackPosition(c.gi, c.sektion, layout);
        m4.makeTranslation(p.x, SHELF_HEIGHT + 0.35, p.z);
        hm.setMatrixAt(i, m4);
      });
      s3.add(hm);
      hotMesh = hm;
    }

    // Packning fram vid gång 1
    const pack = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.0, 1.0), new THREE.MeshStandardMaterial({ color: 0x1a1b20 }));
    pack.position.set(-layout.gang_m * 0.2, 0.5, layout.sektion_m * 1.2);
    s3.add(pack);
    const packLbl = label('Packning', 'l3d-label-strong');
    packLbl.position.set(pack.position.x, 1.45, pack.position.z);
    s3.add(packLbl);
    aisleLabels(layout.gangar).forEach(({ g, gi }) => {
      const l = label(`Gång ${g}`);
      l.position.set(gi * layout.gang_m + 0.4, 0.05, layout.sektion_m * 0.15);
      s3.add(l);
    });

    // Markering av vald hylla
    const sel = new THREE.Group();
    sel.add(new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)), new THREE.LineBasicMaterial({ color: ACCENT })));
    sel.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: ACCENT, transparent: true, opacity: 0.28, depthWrite: false })));
    sel.visible = false;
    s3.add(sel);

    const routeGroup = new THREE.Group();
    const moveGroup = new THREE.Group();
    s3.add(routeGroup, moveGroup);

    const setView = (view) => {
      const pose = cameraPose(layout, view, mount.clientWidth / Math.max(1, mount.clientHeight));
      cam.position.set(...pose.pos);
      controls.target.set(...pose.target);
      controls.update();
    };
    const resize = () => {
      const { clientWidth: cw, clientHeight: ch } = mount;
      if (!cw || !ch) return;
      renderer.setSize(cw, ch);
      labels.setSize(cw, ch);
      cam.aspect = cw / ch;
      cam.updateProjectionMatrix();
      res.set(cw, ch);
      [routeGroup, moveGroup].forEach(gr => gr.traverse(o => { if (o.material?.resolution) o.material.resolution.copy(res); }));
    };
    const ro = new ResizeObserver(resize);
    ro.observe(mount);
    resize();
    setView('angle');

    // Färgövergång före/efter
    let anim = null;
    const colorsFor = (m) => cells.map(c => heat(m === 'after' ? c.after : c.before));
    let current = colorsFor('before');
    const setMode3d = (m) => {
      if (hotMesh) hotMesh.visible = m !== 'after';
      const from = current, to = colorsFor(m), t0 = performance.now();
      anim = (now) => {
        const t = Math.min(1, (now - t0) / 450);
        const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
        const col = new THREE.Color();
        cells.forEach((c, i) => {
          col.setRGB(from[i][0] + (to[i][0] - from[i][0]) * e, from[i][1] + (to[i][1] - from[i][1]) * e, from[i][2] + (to[i][2] - from[i][2]) * e);
          racks.setColorAt(i, col);
        });
        racks.instanceColor.needsUpdate = true;
        if (t >= 1) { current = to; anim = null; }
      };
    };

    const clearGroup = (gr) => {
      [...gr.children].forEach(o => {
        gr.remove(o);
        o.traverse?.(x => { x.geometry?.dispose?.(); x.material?.dispose?.(); if (x.element) x.element.remove(); });
        if (o.element) o.element.remove();
      });
    };

    const drawRoute = (m, show) => {
      clearGroup(routeGroup);
      if (!show || !scene.round) return;
      const r = scene.round[m === 'after' ? 'after' : 'before'];
      const pts = r.path.map(p => { const q = toWorld(p); return [q.x, 0.06, q.z]; });
      routeGroup.add(fatLine(pts, ACCENT, 4, res));
      r.stops.forEach((st, i) => {
        const q = toWorld([st.gi * layout.gang_m, st.sektion * layout.sektion_m]);
        const dot = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 0.08, 20), new THREE.MeshBasicMaterial({ color: ACCENT }));
        dot.position.set(q.x, 0.08, q.z);
        routeGroup.add(dot);
        const l = label(String(i + 1), 'l3d-stop');
        l.position.set(q.x, 0.35, q.z);
        routeGroup.add(l);
      });
    };

    // Flyttar som bågar från dagens plats till den nya. Alla visas med förslaget när "Flyttar" är på;
    // annars bara flyttarna till och från den valda hyllan, så att bilden förblir lugn.
    const drawMoves = (m, show, cell) => {
      clearGroup(moveGroup);
      const touches = (mv) => cell && ((mv.from_xy[0] === cell.gi && mv.from_xy[1] === cell.sektion)
        || (mv.to_xy[0] === cell.gi && mv.to_xy[1] === cell.sektion));
      const list = scene.moves.filter(mv => (show && m === 'after') || touches(mv));
      list.forEach((mv) => {
        const a = rackPosition(mv.from_xy[0], mv.from_xy[1], layout);
        const b = rackPosition(mv.to_xy[0], mv.to_xy[1], layout);
        const dist = Math.hypot(a.x - b.x, a.z - b.z);
        const curve = new THREE.QuadraticBezierCurve3(
          new THREE.Vector3(a.x, SHELF_HEIGHT + 0.1, a.z),
          new THREE.Vector3((a.x + b.x) / 2, SHELF_HEIGHT + 1 + dist * 0.18, (a.z + b.z) / 2),
          new THREE.Vector3(b.x, SHELF_HEIGHT + 0.1, b.z));
        const focus = touches(mv);
        moveGroup.add(fatLine(curve.getPoints(40).map(v => [v.x, v.y, v.z]), GREEN, focus ? 3.2 : 1.6, res));
        const tip = new THREE.Mesh(new THREE.ConeGeometry(0.22, 0.5, 16), new THREE.MeshBasicMaterial({ color: GREEN }));
        tip.position.set(b.x, SHELF_HEIGHT + 0.35, b.z);
        tip.rotation.x = Math.PI;
        moveGroup.add(tip);
      });
    };

    // Klick och hovring
    const ray = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const hit = (ev) => {
      const rect = renderer.domElement.getBoundingClientRect();
      ndc.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
      ray.setFromCamera(ndc, cam);
      const h = ray.intersectObject(racks)[0];
      return h ? cells[h.instanceId] : null;
    };
    let down = null;
    let lastHover = null;
    const onDown = (ev) => { down = [ev.clientX, ev.clientY]; };
    const onUp = (ev) => {
      if (!down || Math.hypot(ev.clientX - down[0], ev.clientY - down[1]) > 5) return;
      const c = hit(ev);
      setSelected(c ? cellKey(c) : null);
    };
    const onMove = (ev) => {
      const c = hit(ev);
      renderer.domElement.style.cursor = c ? 'pointer' : 'grab';
      const k = c ? cellKey(c) : null;
      if (k !== lastHover) { lastHover = k; setHoverCell(k); }
      if (tipRef.current) {
        const rect = mount.getBoundingClientRect();
        tipRef.current.style.transform = `translate(${ev.clientX - rect.left + 14}px, ${ev.clientY - rect.top + 14}px)`;
      }
    };
    const onLeave = () => { lastHover = null; setHoverCell(null); };
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointerup', onUp);
    renderer.domElement.addEventListener('pointermove', onMove);
    renderer.domElement.addEventListener('pointerleave', onLeave);

    const select = (c) => {
      if (!c) { sel.visible = false; return; }
      const p = rackPosition(c.gi, c.sektion, layout);
      sel.scale.set(p.depth + 0.25, SHELF_HEIGHT + 0.3, p.width + 0.2);
      sel.position.set(p.x, SHELF_HEIGHT / 2, p.z);
      sel.visible = true;
    };

    renderer.setAnimationLoop((now) => {
      if (anim) anim(now);
      controls.update();
      renderer.render(s3, cam);
      labels.render(s3, cam);
    });

    api.current = { setView, setMode3d, drawRoute, drawMoves, select, renderer };
    // För automatiska tester: var på skärmen en hylla syns (gång, sektion) -> [x, y] i sidans pixlar
    mount.dataset.ready = '1';
    mount.l3dScreenPos = (gang, sektion) => {
      const c = cells.find(x => x.gang === gang && x.sektion === sektion);
      if (!c) return null;
      const p = rackPosition(c.gi, c.sektion, layout);
      const v = new THREE.Vector3(p.x - p.depth / 2, SHELF_HEIGHT * 0.6, p.z).project(cam);
      const rect = renderer.domElement.getBoundingClientRect();
      return [rect.left + (v.x + 1) / 2 * rect.width, rect.top + (1 - v.y) / 2 * rect.height];
    };
    return () => {
      renderer.setAnimationLoop(null);
      ro.disconnect();
      controls.dispose();
      renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('pointerup', onUp);
      renderer.domElement.removeEventListener('pointermove', onMove);
      renderer.domElement.removeEventListener('pointerleave', onLeave);
      s3.traverse(o => { o.geometry?.dispose?.(); if (o.material) [].concat(o.material).forEach(x => x.dispose()); });
      renderer.dispose();
      mount.innerHTML = '';
      api.current = {};
    };
  }, [scene, cells, layout, th]);

  useEffect(() => { api.current.setMode3d?.(mode); }, [mode]);
  useEffect(() => { api.current.drawRoute?.(mode, showRoute); }, [mode, showRoute]);
  useEffect(() => { api.current.drawMoves?.(mode, showMoves, selected ? byKey[selected] : null); }, [mode, showMoves, selected, byKey]);
  useEffect(() => { api.current.select?.(selected ? byKey[selected] : null); }, [selected, byKey]);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') { if (selected) setSelected(null); else onClose?.(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, onClose]);

  const fullscreen = () => {
    const el = wrapRef.current;
    if (document.fullscreenElement) document.exitFullscreen?.();
    else el?.requestFullscreen?.();
  };

  const cell = selected ? byKey[selected] : null;
  const hc = hoverCell ? byKey[hoverCell] : null;
  const after = mode === 'after';
  const items = cell ? (after ? cell.articles_after : cell.articles_before) : [];
  const count = cell ? (after ? cell.count_after : cell.count_before) : 0;
  const round = scene.round?.[after ? 'after' : 'before'];

  return (
    <div className="l3d" ref={wrapRef} role="dialog" aria-modal="true" aria-label="Lagret i 3D">
      <header className="l3d-top">
        <div className="l3d-title">
          <span className="lt-eyebrow">Lagret i 3D{customer ? ` · ${customer}` : ''}</span>
          <b>{layout.gangar.length} gångar · {layout.sektioner} sektioner · {nf0(scene.articles)} artiklar</b>
        </div>
        <div className="l3d-seg" role="group" aria-label="Före eller efter">
          <button type="button" className={!after ? 'on' : ''} aria-pressed={!after} onClick={() => setMode('before')}>I dag</button>
          <button type="button" className={after ? 'on' : ''} aria-pressed={after} onClick={() => setMode('after')}>Med förslaget</button>
        </div>
        <div className="l3d-actions">
          <label className="l3d-check"><input type="checkbox" checked={showRoute} onChange={e => setShowRoute(e.target.checked)} /> Plockrunda</label>
          <label className="l3d-check" title="Alla flyttar visas med förslaget. Klicka på en hylla för att se dess flyttar."><input type="checkbox" checked={showMoves} onChange={e => setShowMoves(e.target.checked)} /> Flyttar</label>
          <button type="button" className="lt-btn lt-btn-secondary lt-btn-sm" onClick={() => api.current.setView?.('angle')}>Snett</button>
          <button type="button" className="lt-btn lt-btn-secondary lt-btn-sm" onClick={() => api.current.setView?.('top')}>Ovanifrån</button>
          <button type="button" className="lt-btn lt-btn-secondary lt-btn-sm" onClick={fullscreen}>Helskärm</button>
          <button type="button" className="l3d-close" onClick={onClose} aria-label="Stäng 3D-vyn">×</button>
        </div>
      </header>

      <div className="l3d-body">
        <div className="l3d-canvas" ref={mountRef}>
          {glError && (
            <div className="l3d-noGL">
              Den här webbläsaren kan inte visa 3D (WebGL är avstängt). Ladda ned 3D-modellen och öppna den i en USD-visare i stället.
            </div>
          )}
          <div className="l3d-tip" ref={tipRef} hidden={!hc}>
            {hc && <>
              <b>Gång {hc.gang}, sektion {hc.sektion}</b>
              <span>{nf(after ? hc.after : hc.before)} {fq.unit} · {HEAT_BANDS.find(b => b.band === heatBand(after ? hc.after : hc.before, th))?.label.toLowerCase()}{hc.hot_far && !after ? ' · het men långt bort' : ''}</span>
            </>}
          </div>
          <div className="l3d-legend">
            <span className="l3d-legend-title">{fq.title}</span>
            <span className={`lt-chip ${fq.basis === 'Beräknad' ? 'lt-chip-ok' : 'lt-chip-warn'} l3d-legend-chip`} title={scene.basis_note}><span className="dot" />{fq.chip}</span>
            {HEAT_BANDS.map(b => (
              <span key={b.band} className="l3d-legend-row l3d-band-row">
                <i className={`l3d-band b${b.band}`} />
                <span>{b.label}</span>
                <em>{bandRange(b.band, th)}</em>
              </span>
            ))}
            <span className="l3d-legend-note">Gränserna är dagens plock. Med förslaget används samma gränser.</span>
            {!after && <span className="l3d-legend-row"><i className="l3d-sw-hot" /> Het men långt från packningen</span>}
            {showRoute && <span className="l3d-legend-row"><i className="l3d-sw-route" /> Plockrunda</span>}
            {((showMoves && after) || cell?.moves_in || cell?.moves_out) ? <span className="l3d-legend-row"><i className="l3d-sw-move" /> Flytt (pilen pekar på nya platsen)</span> : null}
          </div>
          <div className="l3d-help">Dra för att snurra · scrolla för att zooma · högerklick för att flytta · klicka på en hylla</div>
        </div>

        <aside className="l3d-panel">
          {!cell && (
            <>
              <p className="l3d-lead">
                {after
                  ? <>Med förslaget flyttas <b>{nf0(sum.moves)} artiklar</b> närmare packningen och rundan går i kortaste ordning.</>
                  : <>I dag ligger <b>{nf0(sum.hot)} heta platser</b> långt från packningen. Klicka på en hylla för att se artiklarna.</>}
              </p>
              <div className="l3d-kpis">
                <div className="l3d-kpi">
                  <span>Exempelrunda, {sum.roundLines} orderrader</span>
                  <b>{nf0(round?.meters)} <small>m</small></b>
                  <em>{after ? `${nf0(sum.roundBefore)} m i dag · ${nf(sum.roundSaving)} % kortare` : `${nf0(sum.roundAfter)} m med förslaget`}</em>
                </div>
                <div className="l3d-kpi">
                  <span>Hela dagen, gångväg</span>
                  <b>{nf0(after ? sum.dayAfter : sum.dayBefore)} <small>m</small></b>
                  <em>{after ? `${nf0(sum.dayBefore)} m i dag` : `${nf0(sum.dayAfter)} m med förslaget`}</em>
                </div>
                <div className="l3d-kpi">
                  <span>Föreslagna flyttar</span>
                  <b>{nf0(sum.moves)}</b>
                  <em>byten mellan snabba och långsamma artiklar</em>
                </div>
              </div>
              <details className="l3d-how">
                <summary>Så räknas det</summary>
                <p>Plockfrekvensen är {fq.long}. Färgen visar var sektionen ligger bland alla sektioner: röd = de 10 % med högst frekvens, orange = nästa 20 %, grå = resten. Gränserna står i förklaringen och är desamma som i värmekartan. {scene.basis_note}.</p>
                <p>Flyttarna byter de artiklar med högst frekvens utanför de 15 % platserna närmast packningen mot de lägsta på de platserna, högst 30 byten.</p>
                <p>I dag: plocklistan i platsordning med dagens placering. Med förslaget: samma orderrader med flyttförslaget och kortaste ordning. Meter räknas längs gångarna med byte via främre eller bakre tvärgången, samma modell som under Slotting.</p>
                <p><span className={`lt-chip ${scene.basis === 'Beräknad' ? 'lt-chip-ok' : 'lt-chip-warn'}`}><span className="dot" />{scene.basis}</span></p>
              </details>
              {onDownloadUsd && (
                <button type="button" className="lt-btn lt-btn-secondary lt-btn-sm" onClick={onDownloadUsd}>Ladda ned 3D-modell (USD)</button>
              )}
            </>
          )}
          {cell && (
            <>
              <div className="l3d-cell-head">
                <div>
                  <span className="lt-eyebrow">Hylla</span>
                  <h3>Gång {cell.gang} · sektion {cell.sektion}</h3>
                </div>
                <button type="button" className="l3d-close sm" onClick={() => setSelected(null)} aria-label="Stäng hyllan">×</button>
              </div>
              {cell.hot_far && <p className="l3d-flag">Het men långt från packningen i dag</p>}
              <div className="l3d-ba">
                <div className={!after ? 'on' : ''}><span>I dag</span><b>{nf(cell.before)}</b><small>{fq.unit}</small></div>
                <div className={after ? 'on' : ''}><span>Med förslaget</span><b>{nf(cell.after)}</b><small>{fq.unit}</small></div>
              </div>
              <p className="lt-hint" style={{ margin: '6px 0 10px' }}>
                {nf0(count)} artiklar {after ? 'med förslaget' : 'i dag'}
                {(after ? cell.moves_in : cell.moves_out) > 0 && <> · {after ? `${cell.moves_in} flyttas hit` : `${cell.moves_out} bör flyttas`}</>}
              </p>
              <ul className="l3d-items">
                {items.map(it => {
                  const mt = moveText(it, mode);
                  return (
                    <li key={it.article + it.location}>
                      <div>
                        <span className="lt-mono">{it.article}</span>
                        {it.name && <span className="l3d-name">{it.name}</span>}
                        <span className="l3d-loc">{it.location}</span>
                      </div>
                      <div className="l3d-right">
                        <b>{nf(it.per_day, fq.source === 'orderrader' ? 2 : 1)}</b><small>{fq.unit}</small>
                      </div>
                      {mt && <span className={`l3d-move ${mt.tone}`}>{mt.text}</span>}
                    </li>
                  );
                })}
              </ul>
              {count > items.length && <p className="lt-hint">Visar de {items.length} mest plockade av {nf0(count)}.</p>}
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
