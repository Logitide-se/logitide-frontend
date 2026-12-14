import React, { useState, useCallback, useEffect, Suspense } from 'react';
import './App.css';
import { heatThresholds, heatBand, bandRange, HEAT_BANDS, freqInfo } from './lager3dLogic';
// 3D-vyn laddas först när den öppnas, så att resten av appen inte blir tyngre
const Lager3D = React.lazy(() => import('./Lager3D'));
const API_URL = 'https://web-production-2ab93.up.railway.app';

// ─── INLOGGNING PÅ ALLA ANROP ─────────────────────────────────────────────
// Varje anrop till Logitide-API:t får inloggningens token automatiskt. Svarar servern 401
// (inloggningen har gått ut) skickas en händelse så att appen visar inloggningen igen.
const AUTH_EXPIRED_EVENT = 'logitide-auth-expired';
(function installApiAuth() {
  if (typeof window === 'undefined' || !window.fetch || window.__logitideFetch) return;
  const original = window.fetch.bind(window);
  window.__logitideFetch = true;
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!url.startsWith(API_URL)) return original(input, init);
    const opts = { ...(init || {}) };
    const headers = new Headers(opts.headers || {});
    let token = null;
    try { token = localStorage.getItem('logitide_token'); } catch {}
    if (token && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);
    opts.headers = headers;
    const res = await original(input, opts);
    if (res.status === 401 && !url.includes('/auth/login')) {
      try { window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT)); } catch {}
    }
    return res;
  };
})();

// ─── KUNDER ───────────────────────────────────────────────────────────────
// Varje kund har egna inställningar (ledtider, MOQ, servicenivåer, zoner), egen historik och
// egna beslut (godkända/avfärdade inköp, avbockade flyttar). De sparas i webbläsaren per kund
// och på servern, så att de finns kvar vid nästa uppladdning och på andra datorer.
const CUSTOMER_KEY = 'logitide-customer';
const CUSTOMER_EVENT = 'logitide-customer-changed';
const SETTINGS_KEYS = ['logitide-globalSettings', 'logitide-supplierSettings', 'logitide-slottingConfig',
  'logitide-articleOverrides', 'logitide-articleMoq', 'logitide-healthTargets'];
function currentCustomer() {
  try { return JSON.parse(localStorage.getItem(CUSTOMER_KEY) || 'null'); } catch { return null; }
}
// Nyckel i webbläsaren för vald kund ("logitide-articleMoq|kund-3"). Utan kund: samma som förut.
function ck(key, c = currentCustomer()) { return c?.id ? `${key}|kund-${c.id}` : key; }
function lsGetJSON(key, def) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : def; } catch { return def; }
}
function lsSetJSON(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch {} }

async function selectCustomer(c) {
  if (!c?.id) {
    try { localStorage.removeItem(CUSTOMER_KEY); } catch {}
    window.dispatchEvent(new Event(CUSTOMER_EVENT));
    return null;
  }
  let chosen = { id: c.id, name: c.name || `Kund ${c.id}` };
  try {
    const res = await fetch(`${API_URL}/customers/${c.id}/state`);
    if (res.ok) {
      const st = await res.json();
      chosen = { id: st.id, name: st.name };
      // Servern är facit: skriv kundens inställningar och beslut till webbläsaren
      SETTINGS_KEYS.forEach(k => {
        const key = ck(k, chosen);
        if (st.settings && st.settings[k] != null) lsSetJSON(key, st.settings[k]);
        else { try { localStorage.removeItem(key); } catch {} }
      });
      lsSetJSON(ck('logitide-inkop', chosen), st.decisions?.purchases || {});
      lsSetJSON(ck('logitide-flytt', chosen), st.decisions?.moves || {});
    }
  } catch {}
  lsSetJSON(CUSTOMER_KEY, chosen);
  window.dispatchEvent(new Event(CUSTOMER_EVENT));
  return chosen;
}

let _settingsSyncTimer = null;
function syncCustomerSettings() {
  const c = currentCustomer();
  if (!c?.id) return;
  clearTimeout(_settingsSyncTimer);
  _settingsSyncTimer = setTimeout(() => {
    const settings = {};
    SETTINGS_KEYS.forEach(k => { const v = lsGetJSON(ck(k, c), null); if (v != null) settings[k] = v; });
    fetch(`${API_URL}/customers/${c.id}/settings`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings }),
    }).catch(() => {});
  }, 600);
}

function saveCustomerDecision(kind, article, decision) {
  const c = currentCustomer();
  if (!c?.id) return;
  fetch(`${API_URL}/customers/${c.id}/decisions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, article, decision: decision ?? null }),
  }).catch(() => {});
}

function useCustomer() {
  const [c, setC] = useState(currentCustomer);
  useEffect(() => {
    const on = () => setC(currentCustomer());
    window.addEventListener(CUSTOMER_EVENT, on);
    return () => window.removeEventListener(CUSTOMER_EVENT, on);
  }, []);
  return c;
}

// Analysen hör till en kund: välj den kunden så att rätt inställningar och beslut visas
async function ensureCustomerFor(data) {
  if (!data || !('customer_id' in data)) return;
  const cur = currentCustomer();
  if ((data.customer_id || null) === (cur?.id || null)) return;
  await selectCustomer(data.customer_id ? { id: data.customer_id } : null);
}

function CustomerPicker({ compact = false }) {
  const customer = useCustomer();
  const [list, setList] = useState(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    fetch(`${API_URL}/customers`).then(r => (r.ok ? r.json() : { customers: [] }))
      .then(d => setList(d.customers || [])).catch(() => setList([]));
  }, []);
  useEffect(() => { load(); }, [load]);

  const create = async () => {
    const n = name.trim();
    if (!n) return;
    setBusy(true); setError(null);
    try {
      const res = await fetch(`${API_URL}/customers`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: n }),
      });
      if (!res.ok) throw new Error(await readError(res, 'Kunde inte skapa kunden.'));
      const c = await res.json();
      await selectCustomer(c);
      setAdding(false); setName(''); load();
    } catch (e) {
      setError(e instanceof TypeError ? 'Kunde inte nå servern.' : e.message);
    } finally { setBusy(false); }
  };

  const onPick = async (v) => {
    if (v === '__new') { setAdding(true); return; }
    const c = (list || []).find(x => String(x.id) === v);
    await selectCustomer(c || null);
  };

  if (adding) {
    return (
      <div className={`lt-customer${compact ? ' is-compact' : ''}`}>
        <span className="lt-subtle">Ny kund:</span>
        <input className="lt-input" autoFocus value={name} placeholder="Kundens namn" aria-label="Kundens namn"
          onChange={e => setName(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') create(); if (e.key === 'Escape') setAdding(false); }} />
        <button className="lt-btn lt-btn-primary lt-btn-sm" onClick={create} disabled={busy || !name.trim()}>Skapa</button>
        <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => { setAdding(false); setError(null); }}>Avbryt</button>
        {error && <span className="lt-crit-text">{error}</span>}
      </div>
    );
  }
  return (
    <div className={`lt-customer${compact ? ' is-compact' : ''}`}>
      <span className="lt-subtle">Kund:</span>
      <select className="lt-select" value={customer?.id ? String(customer.id) : ''} aria-label="Välj kund"
        onChange={e => onPick(e.target.value)}>
        <option value="">Ingen kund vald (test)</option>
        {customer?.id && !(list || []).some(x => x.id === customer.id) && <option value={String(customer.id)}>{customer.name}</option>}
        {(list || []).map(c => <option key={c.id} value={String(c.id)}>{c.name}{c.analyses ? ` (${c.analyses})` : ''}</option>)}
        <option value="__new">+ Ny kund…</option>
      </select>
      {!compact && !customer?.id && <span className="lt-hint">Välj kund så sparas analys, inställningar och beslut på kunden.</span>}
    </div>
  );
}

// ─── THEME ────────────────────────────────────────────────────────────────
function useTheme() {
  const [theme, setTheme] = useState(() => {
    try { return localStorage.getItem('logitide-theme') || 'dark'; } catch { return 'dark'; }
  });
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('logitide-theme', theme); } catch {}
  }, [theme]);
  const toggle = () => setTheme(t => t === 'dark' ? 'light' : 'dark');
  return [theme, toggle];
}

// ─── ICONS ────────────────────────────────────────────────────────────────
const Icon = ({ name, size = 20 }) => {
  const icons = {
    upload: <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M17 8l-5-5-5 5M12 3v12"/></svg>,
    alert: <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0zM12 9v4M12 17h.01"/></svg>,
    check: <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="20 6 9 17 4 12"/></svg>,
    package: <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="16.5" y1="9.4" x2="7.5" y2="4.21"/><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 002 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>,
    trending: <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/></svg>,
    move: <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="5 9 2 12 5 15"/><polyline points="9 5 12 2 15 5"/><polyline points="15 19 12 22 9 19"/><polyline points="19 9 22 12 19 15"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="12" y1="2" x2="12" y2="22"/></svg>,
    money: <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6"/></svg>,
    grid: <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>,
    home: <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 9l9-7 9 7v11a2 2 0 01-2 2H5a2 2 0 01-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>,
    refresh: <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 11-2.12-9.36L23 10"/></svg>,
    download: <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>,
    clock: <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>,
    info: <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>,
  };
  return icons[name] || null;
};
// ─── HELPERS ──────────────────────────────────────────────────────────────
const fmt = (n) => n?.toLocaleString('sv-SE') ?? '—';
const fmtKr = (n, hasCostData = true) => {
  if (!hasCostData) return null; // caller handles missing-data display
  if (n == null || n === undefined) return '—';
  if (n === 0) return '0 kr';
  return `${Math.round(n).toLocaleString('sv-SE')} kr`;
};
const fmtDays = (n) => n === 999 ? '∞' : `${Number(n).toLocaleString('sv-SE', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} d`;
// Procent på svenska: 71,3 % (komma och mellanslag före %)
const fmtPct = (v, d = 1) => (v == null || Number.isNaN(Number(v)) ? '—' : `${Number(v).toLocaleString('sv-SE', { maximumFractionDigits: d })} %`);
const svNum = (n, d = 1) => Number(n).toLocaleString('sv-SE', { minimumFractionDigits: 0, maximumFractionDigits: d });
// Förbrukning i en enhet som inte avrundas till 0 (samma regel som motorn: st/dag, st/mån eller st/år)
function fmtRate(d) {
  const v = Number(d) || 0;
  if (v <= 0) return '0 st/dag';
  if (v >= 0.95) return `${svNum(v)} st/dag`;
  if (v * 365 / 12 >= 0.95) return `${svNum(v * 365 / 12)} st/mån`;
  return `${svNum(v * 365)} st/år`;
}
// Långa tider i år i stället för tusentals dagar
function fmtDuration(days) {
  const v = Number(days) || 0;
  if (v < 730) return `${Math.round(v)} dagar`;
  return `ca ${svNum(v / 365, v < 3650 ? 1 : 0)} år`;
}
const statusColor = (s) => ({
  CRITICAL: '#ef4444', WATCH: '#f97316', OK: '#22c55e',
  OVERSTOCK: '#a855f7', DEAD_STOCK: '#6b7280', NO_DATA: '#94a3b8'
}[s] || '#6b7280');
const statusLabel = (s) => ({
  CRITICAL: 'KRITISK', WATCH: 'BEVAKA', OK: 'OK',
  OVERSTOCK: 'ÖVERLAGER', DEAD_STOCK: 'DÖTT LAGER', NO_DATA: 'SAKNAR DATA'
}[s] || s);
const abcColor = (abc) => ({ A: '#22c55e', B: '#f59e0b', C: '#6b7280' }[abc] || '#6b7280');

// ─── LOKAL OMRÄKNING NÄR LEDTID ÄNDRAS ───────────────────────────────────
function moqMinSekSetting() {
  try {
    const v = JSON.parse(localStorage.getItem(ck('logitide-globalSettings')) || '{}').moqMinSek;
    return v != null && v !== '' && Number(v) >= 0 ? Number(v) : 5000;
  } catch { return 5000; }
}

// Inköpsförslaget delas i två: att beställa nu, och MOQ-förslag som väntar på kontroll.
// Samma antal och kr i alla vyer (servern avrundar en gång; äldre analyser räknas här).
function ordersOk(s) {
  if (!s) return 0;
  return s.articles_to_order_ok ?? Math.max(0, (s.articles_to_order || 0) - (s.moq_excess_count || 0));
}
function orderValueOk(s) {
  if (!s) return 0;
  return s.order_value_ok_sek ?? ((s.total_order_value_sek || 0) - (s.moq_warning_value_sek || 0));
}
function moqHeldCount(s) {
  return s?.moq_warning_value_sek > 0 || s?.moq_excess_count > 0 ? (s.moq_excess_count || 0) : 0;
}

function recalcArticle(a, newLeadTime) {
  // Saldo eller förbrukning saknas i filen: ingen status eller inköpsförslag går att räkna
  if (a.status === 'NO_DATA') return { ...a, lead_time_days: newLeadTime };
  // Speglar motor 3.0: säkerhetslager, beställningspunkt och status räknas om med ny ledtid.
  const lt = newLeadTime;
  const d = a.demand_per_day ?? 0;
  const hasDemand = d > 0;
  const pos = a.effective_stock ?? a.stock ?? 0;
  const cov = hasDemand ? pos / d : 999;
  const raw = hasDemand ? (a.stock ?? 0) / d : 999;
  let ss = a.safety_stock_units ?? 0;
  const cvUsed = a.demand_cv_used ?? a.demand_cv;
  if (hasDemand && (a.safety_stock_method === 'STATISTISK' || a.safety_stock_method === 'ANTAGEN_VARIATION') && a.z_value != null && cvUsed != null) {
    const sigmaD = cvUsed * d * Math.sqrt(365 / 12);
    const sigmaLt = a.lead_time_std_source === 'fil' && a.lead_time_std_used != null ? Math.min(a.lead_time_std_used, lt * 0.5) : lt * 0.10;
    ss = Math.min(Math.max(a.z_value * Math.sqrt(lt * sigmaD ** 2 + d ** 2 * sigmaLt ** 2), 1), d * 180);
  } else if (hasDemand && a.safety_stock_days != null) {
    ss = d * a.safety_stock_days;
  }
  ss = Math.round(ss * 10) / 10;
  const rop = Math.round((d * lt + ss) * 10) / 10;
  const upto = Math.round((rop + d * 30) * 10) / 10;
  const abcFactor = { A: 2.0, B: 1.5, C: 1.2 }[a.abc] ?? 1.5;
  const belowRop = hasDemand && pos <= rop;
  const late = !!a.order_late && raw < lt;
  const confirmEta = hasDemand && !!a.order_no_eta && raw < lt;
  let status = 'OK';
  if (!hasDemand) status = (a.stock ?? 0) > 0 ? 'DEAD_STOCK' : 'OK';
  else if (cov < lt || a.out_of_stock || a.stockout_before_delivery || late) status = 'CRITICAL';
  else if (belowRop || cov < lt * abcFactor || confirmEta) status = 'WATCH';
  else if (cov > 365) status = 'OVERSTOCK';
  const moq = Math.max(1, a.moq ?? 1);
  const need = upto - pos;
  const order_qty = belowRop && need > 0 ? Math.ceil(need / moq) * moq : 0;
  const afterDays = hasDemand ? (pos + order_qty) / d : 0;
  // Varna bara när det MOQ lägger till är värt något (Inställningar, standard 5 000 kr). Utan pris: varna på tid.
  const moqMinSek = moqMinSekSetting();
  const moqExtra = (order_qty - Math.max(0, Math.ceil(need))) * (a.cost ?? 0);
  const moq_warning = order_qty > 0 && moq > 1 && afterDays > 365 && !((a.cost ?? 0) > 0 && moqExtra < moqMinSek);
  return {
    ...a, lead_time_days: lt, lead_time_source: 'fil', status, order_qty,
    order_value: order_qty * (a.cost ?? 0), safety_stock_units: ss,
    safety_stock_days: hasDemand ? Math.round(ss / d * 10) / 10 : 0,
    reorder_point: rop, order_up_to: upto, below_reorder_point: belowRop,
    order_confirm_eta: confirmEta && status !== 'CRITICAL',
    moq_warning, moq_warning_days: moq_warning ? Math.round(afterDays) : 0,
  };
}

// ─── DATA QUALITY BANNER ──────────────────────────────────────────────────
const API = "https://web-production-2ab93.up.railway.app";

function ActionRow({ a, hasCost, articles }) {
  const [explanation, setExplanation] = useState(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);

  const fetchExplanation = async () => {
    if (explanation) { setOpen(!open); return; }
    setLoading(true);
    try {
      // Hitta full artikeldata för att skicka alla fakta till AI
      const art = articles?.find(r => r.article === a.article) || {};
      const res = await fetch(`${API}/explain-article`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          article: a.article,
          name: a.name || art.name || '',
          abc: a.abc || art.abc || '',
          xyz: art.xyz || null,
          status: a.status || art.status || '',
          stock: art.stock ?? 0,
          demand_per_day: art.demand_per_day ?? 0,
          coverage_days: art.coverage_days ?? 0,
          lead_time_days: art.lead_time_days ?? 14,
          order_qty: a.qty || 0,
          cost: art.cost ?? 0,
          loc: art.loc || '',
          ordered_qty: art.ordered_qty ?? 0,
          eta_date: art.eta_date || null,
          annual_value: art.annual_value ?? 0,
        })
      });
      const data = await res.json();
      if (data.explanation) { setExplanation(data.explanation); setOpen(true); }
    } catch(e) { /* tyst fel */ }
    setLoading(false);
  };

  return (
    <div className="action-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span className="action-icon">{a.icon}</span>
        <div className="action-body" style={{ flex: 1 }}>
          <span className="action-name">{a.name || a.article}</span>
          <span className="action-text">{a.action}</span>
          <span className="action-reason">{a.reason}</span>
        </div>
        {hasCost && a.value_sek > 0 && <span className="action-value">{Math.round(a.value_sek).toLocaleString('sv-SE')+' kr'}</span>}
        <button onClick={fetchExplanation} title="AI-förklaring" style={{
          background: 'none', border: '1px solid var(--border)', borderRadius: '6px',
          padding: '3px 8px', cursor: 'pointer', fontSize: '12px', color: 'var(--text3)',
          whiteSpace: 'nowrap', flexShrink: 0
        }}>
          {loading ? '...' : open ? '▲ Dölj' : '✦ Förklara'}
        </button>
      </div>
      {open && explanation && (
        <div style={{
          marginTop: '8px', marginLeft: '28px', padding: '10px 14px',
          background: 'var(--bg3)', border: '1px solid var(--border)',
          borderRadius: '6px', fontSize: '13px', color: 'var(--text)',
          lineHeight: '1.6', borderLeft: '3px solid #2196F3'
        }}>
          {explanation}
        </div>
      )}
    </div>
  );
}

function ValidationBanner({ validation }) {
  if (!validation || !validation.summary) return null;
  const hasWarnings = validation.warnings && validation.warnings.length > 0;
  const [expanded, setExpanded] = useState(false);
  return (
    <div style={{
      background: 'var(--bg2)',
      border: '1px solid var(--border)',
      borderLeft: '4px solid #2196F3',
      borderRadius: '8px',
      padding: '12px 16px',
      marginBottom: '12px',
      fontSize: '14px',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        <span style={{ fontSize: '16px' }}>✅</span>
        <span style={{ color: 'var(--text)', flex: 1 }}>{validation.summary}</span>
        {hasWarnings && (
          <button onClick={() => setExpanded(!expanded)} style={{
            background: 'none', border: 'none', cursor: 'pointer',
            color: 'var(--text3)', fontSize: '12px', padding: '2px 6px'
          }}>
            {validation.warnings.length} varning{validation.warnings.length > 1 ? 'ar' : ''} {expanded ? '▲' : '▼'}
          </button>
        )}
      </div>
      {expanded && hasWarnings && (
        <ul style={{ marginTop: '8px', paddingLeft: '24px', color: 'var(--text3)', fontSize: '13px' }}>
          {validation.warnings.map((w, i) => <li key={i} style={{ marginBottom: '4px' }}>⚠️ {w}</li>)}
        </ul>
      )}
    </div>
  );
}

function DataQualityBanner({ summary, dataQuality }) {
  const [expanded, setExpanded] = useState(false);
  const missing = [];
  if (!summary.has_cost_data) missing.push({ field: 'Inköpspris (cost)', impact: 'Kapitalanalys och ordervärde kan inte beräknas' });
  if (!summary.has_location_data) missing.push(summary.has_raw_location
    ? { field: 'Zoner för lagerplatserna', impact: 'Lagerplatserna finns men kunde inte kopplas till zoner. Ställ in zoner under Inställningar för att få en flyttlista' }
    : { field: 'Lagerplats', impact: 'Slotting ger plockklass och föreslagen zon, men ingen flyttlista' });
  if (!summary.has_lead_time_data) missing.push({ field: 'Ledtid (lead_time_days)', impact: 'Standardvärde 14 dagar används — justera för er verklighet' });
  if (missing.length === 0) return null;
  return (
    <div className="data-quality-banner">
      <div className="dq-header" onClick={() => setExpanded(!expanded)}>
        <span className="dq-icon"><Icon name="info" size={16} /></span>
        <span className="dq-title">
          {missing.length} kolumn{missing.length > 1 ? 'er' : ''} saknas i filen — analysen är delvis begränsad
        </span>
        <span className="dq-toggle">{expanded ? '▲' : '▼'}</span>
      </div>
      {expanded && (
        <div className="dq-body">
          {missing.map((m, i) => (
            <div key={i} className="dq-row">
              <span className="dq-field">{m.field}</span>
              <span className="dq-impact">{m.impact}</span>
            </div>
          ))}
          <p className="dq-tip">Lägg till dessa kolumner i er exportfil från WMS/ERP för en komplett analys.</p>
        </div>
      )}
    </div>
  );
}

// ─── INFO TOOLTIP ─────────────────────────────────────────────────────────
function InfoTooltip({ text }) {
  const [visible, setVisible] = useState(false);
  const ref = React.useRef(null);
  const [tooltipStyle, setTooltipStyle] = React.useState({});
  const [arrowInfo, setArrowInfo] = React.useState({ left: '50%', right: 'auto', style: {} });
  const hideTimer = React.useRef(null);

  const handleEnter = () => {
    clearTimeout(hideTimer.current);
    if (ref.current) {
      const rect = ref.current.getBoundingClientRect();
      const popupW = 260;
      const gap = 10;
      const spaceAbove = rect.top;
      const vertical = spaceAbove < 240 ? 'below' : 'above';

      // Horizontal: centre on icon, clamp to viewport
      let left = rect.left + rect.width / 2 - popupW / 2;
      if (left < 8) left = 8;
      if (left + popupW > window.innerWidth - 8) left = window.innerWidth - 8 - popupW;

      const top = vertical === 'above'
        ? rect.top - gap           // popup bottom will sit gap px above icon
        : rect.bottom + gap;       // popup top will sit gap px below icon

      // Arrow x relative to popup
      const iconCenterInPopup = (rect.left + rect.width / 2) - left;
      const arrowLeft = Math.max(10, Math.min(popupW - 10, iconCenterInPopup));

      setTooltipStyle({
        position: 'fixed',
        left,
        ...(vertical === 'above' ? { top: 'auto', bottom: window.innerHeight - rect.top + gap } : { top }),
        background: '#0f172a', border: '1px solid #334155', color: '#cbd5e1',
        borderRadius: 8, padding: '10px 14px', fontSize: 11, lineHeight: 1.6,
        width: popupW, zIndex: 9999, boxShadow: '0 4px 20px rgba(0,0,0,0.5)',
        whiteSpace: 'pre-line', textAlign: 'left', fontWeight: 400,
        pointerEvents: 'auto', cursor: 'text', userSelect: 'text',
      });
      setArrowInfo({
        arrowLeft,
        vertical,
      });
    }
    setVisible(true);
  };

  const handleLeave = () => {
    hideTimer.current = setTimeout(() => setVisible(false), 120);
  };

  const { arrowLeft, vertical } = arrowInfo;
  const arrowStyle = vertical === 'above'
    ? { top: '100%', borderColor: '#334155 transparent transparent transparent' }
    : { bottom: '100%', borderColor: 'transparent transparent #334155 transparent' };

  return (
    <span ref={ref} style={{ display: 'inline-flex', alignItems: 'center', marginLeft: 4, cursor: 'help', verticalAlign: 'middle' }}
      onMouseEnter={handleEnter} onMouseLeave={handleLeave}>
      <span style={{ color: '#64748b', display: 'flex' }}><Icon name="info" size={13} /></span>
      {visible && (
        <span style={tooltipStyle} onMouseEnter={() => clearTimeout(hideTimer.current)} onMouseLeave={handleLeave}>
          {text}
          <span style={{ position: 'absolute', left: arrowLeft, transform: 'translateX(-50%)',
            borderWidth: 5, borderStyle: 'solid', pointerEvents: 'none', ...arrowStyle }} />
        </span>
      )}
    </span>
  );
}

// ─── KPI CARD ─────────────────────────────────────────────────────────────
// Mini sparkline — generates a smooth SVG path from 8 data points
function Sparkline({ points, color, fill = true }) {
  if (!points || points.length < 2) return null;
  const w = 80, h = 28;
  const min = Math.min(...points), max = Math.max(...points);
  const range = max - min || 1;
  const xs = points.map((_, i) => (i / (points.length - 1)) * w);
  const ys = points.map(p => h - ((p - min) / range) * (h - 4) - 2);
  // Catmull-Rom smooth path
  let d = `M ${xs[0]} ${ys[0]}`;
  for (let i = 0; i < xs.length - 1; i++) {
    const cpx = (xs[i] + xs[i + 1]) / 2;
    d += ` C ${cpx} ${ys[i]}, ${cpx} ${ys[i + 1]}, ${xs[i + 1]} ${ys[i + 1]}`;
  }
  const areaPath = `${d} L ${xs[xs.length - 1]} ${h} L ${xs[0]} ${h} Z`;
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} style={{ display: 'block', overflow: 'visible' }}>
      {fill && <path d={areaPath} fill={color} fillOpacity="0.12" />}
      <path d={d} fill="none" stroke={color} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      {/* endpoint dot */}
      <circle cx={xs[xs.length - 1]} cy={ys[ys.length - 1]} r="2.5" fill={color} />
    </svg>
  );
}

// Trend arrow + % change
function TrendBadge({ direction, pct, color }) {
  if (!direction) return null;
  const up = direction === 'up';
  const arrow = up ? '↑' : '↓';
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 2,
      fontSize: 11, fontWeight: 600, color,
      background: `${color}18`, borderRadius: 4, padding: '1px 5px'
    }}>
      {arrow} {fmtPct(pct, 0)}
    </span>
  );
}

function KpiCard({ label, value, sub, color, missingReason, tooltip, sparkPoints, trend }) {
  if (missingReason) {
    return (
      <div className="kpi-card kpi-missing">
        <div className="kpi-label">{label}</div>
        <div className="kpi-value kpi-dash">—</div>
        <div className="kpi-missing-reason">{missingReason}</div>
      </div>
    );
  }
  return (
    <div className="kpi-card" style={{ position: 'relative', overflow: 'hidden' }}>
      {/* accent left bar */}
      <div style={{
        position: 'absolute', left: 0, top: 0, bottom: 0, width: 3,
        background: color, borderRadius: '8px 0 0 8px'
      }} />
      <div style={{ paddingLeft: 8 }}>
        <div className="kpi-label" style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2 }}>
          <span>{label}</span>
          {tooltip && <InfoTooltip text={tooltip} />}
          {trend && <TrendBadge direction={trend.direction} pct={trend.pct} color={color} />}
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 8 }}>
          <div>
            <div className="kpi-value" style={{ color, lineHeight: 1.1 }}>{value}</div>
            {sub && <div className="kpi-sub" style={{ whiteSpace: 'normal', wordBreak: 'break-word', overflowWrap: 'break-word', marginTop: 2 }}>{sub}</div>}
          </div>
          {sparkPoints && (
            <div style={{ flexShrink: 0, opacity: 0.85 }}>
              <Sparkline points={sparkPoints} color={color} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── CONFIDENCE WIDGET ────────────────────────────────────────────────────
function ConfidenceWidget({ summary, dataQuality }) {
  if (!summary) return null;
  const checks = [
    { ok: summary.has_cost_data, label: 'Inköpspris' },
    { ok: summary.has_location_data, label: 'Lagerplats' },
    { ok: summary.has_lead_time_data, label: 'Ledtid' },
    { ok: !(dataQuality?.zero_consumption > 0), label: 'Noll-förbrukning' },
    { ok: !(dataQuality?.suspected_errors > 0), label: 'Felinmatning' },
    { ok: !(dataQuality?.duplicate_ids > 0), label: 'Dubbletter' },
  ];
  const okCount = checks.filter(c => c.ok).length;
  const score = Math.round((okCount / checks.length) * 100);
  const color = score === 100 ? '#22c55e' : score >= 67 ? '#f59e0b' : '#ef4444';
  const label = score === 100 ? 'Analys helt tillförlitlig' : score >= 67 ? 'Analys med varningar' : 'Kontrollera datakvalitet';
  return (
    <div style={{ marginTop: 10, padding: '10px 12px', background: '#0f172a', borderRadius: 8, border: `1px solid ${color}44` }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
        <span style={{ color, fontSize: 8 }}>●</span>
        <span style={{ fontSize: 11, fontWeight: 700, color }}>{label}</span>
      </div>
      <div style={{ height: 5, borderRadius: 3, background: '#1e293b', marginBottom: 8 }}>
        <div style={{ height: '100%', width: `${score}%`, background: color, borderRadius: 3, transition: 'width 0.5s' }} />
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '4px 6px' }}>
        {checks.map((c, i) => (
          <span key={i} style={{ fontSize: 10, color: c.ok ? '#22c55e' : '#f59e0b', display: 'flex', alignItems: 'center', gap: 4 }}>
            <span style={{ fontSize: 11 }}>{c.ok ? '✓' : '⚠'}</span> {c.label}
          </span>
        ))}
      </div>
    </div>
  );
}

// ─── UPLOAD PAGE ──────────────────────────────────────────────────────────
// ─── ONBOARDING GUIDE MODAL ───────────────────────────────────────────────
function OnboardingGuide({ onClose }) {
  const tiers = [
    {
      level: '1',
      label: 'Obligatoriskt',
      color: '#ef4444',
      bg: 'rgba(239,68,68,0.08)',
      border: 'rgba(239,68,68,0.25)',
      icon: '🔴',
      desc: 'Utan dessa kolumner kan vi inte köra analysen.',
      fields: [
        { name: 'Artikelnummer', note: 'Unikt ID per artikel', ex: 'ART-1001' },
        { name: 'Lagersaldo', note: 'Aktuellt lager i antal enheter', ex: '250' },
        { name: 'Förbrukning / Försäljning', note: 'Per dag, vecka eller månad', ex: '12 st/dag' },
      ]
    },
    {
      level: '2',
      label: 'Rekommenderat',
      color: '#f97316',
      bg: 'rgba(249,115,22,0.08)',
      border: 'rgba(249,115,22,0.25)',
      icon: '🟠',
      desc: 'Med dessa kolumner får du inköpsförslag och kapitalanalys.',
      fields: [
        { name: 'Ledtid', note: 'Leveranstid i dagar', ex: '14 dagar' },
        { name: 'Inköpspris', note: 'Kostnad per enhet (kr)', ex: '125 kr' },
        { name: 'Artikelnamn / Beskrivning', note: 'Fritext', ex: 'Bult M8×30 Förzinkad' },
        { name: 'Lagerplats', note: 'Hyllplats eller zon i lagret', ex: 'A1-02' },
      ]
    },
    {
      level: '3',
      label: 'Ger full analys',
      color: '#22c55e',
      bg: 'rgba(34,197,94,0.08)',
      border: 'rgba(34,197,94,0.25)',
      icon: '🟢',
      desc: 'Dessa kolumner låser upp XYZ-analys, slottning och leveransbevak.',
      fields: [
        { name: 'Historisk förbrukning', note: 'Månadsvis, minst 6 månader → XYZ', ex: 'Jan: 120, Feb: 98…' },
        { name: 'Beställt antal', note: 'Pågående order som inte levererats', ex: '500' },
        { name: 'Förväntat leveransdatum', note: 'För pågående inköpsorder', ex: '2025-06-15' },
        { name: 'MOQ / Minsta orderenhet', note: 'Minsta kvantitet att beställa', ex: '100 st' },
      ]
    },
  ];

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.75)', backdropFilter: 'blur(4px)',
        zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20
      }}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          background: '#0f172a', border: '1px solid #1e293b', borderRadius: 20,
          padding: '36px 40px', maxWidth: 640, width: '100%', maxHeight: '90vh',
          overflowY: 'auto', position: 'relative', boxShadow: '0 24px 80px rgba(0,0,0,0.6)'
        }}
      >
        <button
          onClick={onClose}
          style={{
            position: 'absolute', top: 16, right: 20, background: 'none', border: 'none',
            color: '#64748b', fontSize: 22, cursor: 'pointer', lineHeight: 1
          }}
        >×</button>

        <div style={{ marginBottom: 28, textAlign: 'center' }}>
          <div style={{ fontSize: 36, marginBottom: 10 }}>📋</div>
          <h2 style={{ fontSize: 22, fontWeight: 800, color: '#f1f5f9', margin: 0 }}>Vad behöver jag ta med?</h2>
          <p style={{ fontSize: 13, color: '#64748b', marginTop: 8, lineHeight: 1.6 }}>
            Exportera en fil från ert affärssystem (ERP) med kolumnerna nedan.<br />
            Ju mer data, desto bättre rekommendationer.
          </p>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {tiers.map(tier => (
            <div key={tier.level} style={{
              background: tier.bg, border: `1px solid ${tier.border}`,
              borderRadius: 14, padding: '20px 24px'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
                <span style={{
                  background: tier.color, color: '#fff', borderRadius: '50%',
                  width: 24, height: 24, display: 'flex', alignItems: 'center',
                  justifyContent: 'center', fontSize: 12, fontWeight: 800, flexShrink: 0
                }}>{tier.level}</span>
                <span style={{ fontSize: 15, fontWeight: 700, color: '#f1f5f9' }}>{tier.label}</span>
              </div>
              <p style={{ fontSize: 12, color: '#94a3b8', margin: '0 0 14px 34px', lineHeight: 1.5 }}>{tier.desc}</p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginLeft: 34 }}>
                {tier.fields.map(f => (
                  <div key={f.name} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                    <div>
                      <span style={{ fontSize: 13, fontWeight: 600, color: '#e2e8f0' }}>{f.name}</span>
                      <span style={{ fontSize: 12, color: '#64748b', marginLeft: 8 }}>— {f.note}</span>
                    </div>
                    <span style={{
                      fontSize: 11, color: '#94a3b8', background: '#1e293b', borderRadius: 6,
                      padding: '2px 8px', whiteSpace: 'nowrap', flexShrink: 0, fontFamily: 'monospace'
                    }}>{f.ex}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>

        <div style={{
          marginTop: 24, padding: '14px 18px', background: '#1e293b',
          borderRadius: 10, fontSize: 12, color: '#94a3b8', lineHeight: 1.7
        }}>
          💡 <strong style={{ color: '#cbd5e1' }}>Tips:</strong> De flesta affärssystem kan exportera dessa kolumner direkt till Excel.
          Kolumnnamnen behöver inte vara exakta — Logitide känner automatiskt igen svenska och engelska varianter.
          Saknar ni viss data? Ingen fara — systemet ger rekommendationer <em>bara</em> på det ni har.
        </div>

        <button
          onClick={onClose}
          style={{
            width: '100%', marginTop: 20, padding: '12px 0', borderRadius: 10,
            background: '#6366f1', color: '#fff', border: 'none', fontWeight: 700,
            fontSize: 14, cursor: 'pointer'
          }}
        >Förstått — ladda upp fil →</button>
      </div>
    </div>
  );
}

// ─── IMPORT WIZARD (multi-fil ERP-import) ──────────────────────────────────
const LOGITIDE_FIELDS = [
  { key: 'Artikelnummer', label: 'Artikelnummer', required: true },
  { key: 'Artikelnamn',   label: 'Artikelnamn',   required: false },
  { key: 'Lagersaldo',    label: 'Lagersaldo',     required: true },
  { key: 'Inköpspris',    label: 'Inköpspris',     required: false },
  { key: 'Ledtid',        label: 'Ledtid (dagar)', required: false },
  { key: 'MOQ',           label: 'MOQ',            required: false },
  { key: 'Lagerposition', label: 'Lagerplats',     required: false },
  { key: 'Beställt antal',label: 'Beställt antal', required: false },
  { key: 'Förväntat leveransdatum', label: 'Förväntat lev.datum', required: false },
  { key: '__date__',      label: 'Datum (transaktion)',  required: false },
  { key: '__qty__',       label: 'Antal (transaktion)',  required: false },
];

function ImportWizard({ onAnalysis, onClose, auth }) {
  const [step, setStep] = useState(1);
  const [files, setFiles] = useState([]);
  const [mappingSuggestions, setMappingSuggestions] = useState(null); // {file_0: {col: {field, confidence}}}
  const [confirmedMapping, setConfirmedMapping] = useState({});       // {file_0: {col: fieldKey}}
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [dragging, setDragging] = useState(false);

  const addFiles = (newFiles) => {
    setFiles(prev => {
      const existing = new Set(prev.map(f => f.name));
      const filtered = Array.from(newFiles).filter(f => !existing.has(f.name));
      return [...prev, ...filtered].slice(0, 5);
    });
  };

  const removeFile = (i) => setFiles(prev => prev.filter((_, idx) => idx !== i));

  const handleDrop = (e) => {
    e.preventDefault();
    setDragging(false);
    addFiles(e.dataTransfer.files);
  };

  // Steg 1→2: skicka filer, hämta mappningsförslag
  const fetchSuggestions = async () => {
    if (!files.length) { setError('Lägg till minst en fil.'); return; }
    setLoading(true); setError(null);
    try {
      const form = new FormData();
      files.forEach(f => form.append('files', f));
      const res = await fetch(`${API_URL}/import/suggest-mappings`, { method: 'POST', body: form });
      if (!res.ok) { const e = await res.json(); throw new Error(e.detail || 'Kunde inte analysera filerna.'); }
      const data = await res.json();
      setMappingSuggestions(data);
      // Bygg confirmedMapping från suggestions (AUTO mappar direkt)
      const cm = {};
      Object.entries(data.files || {}).forEach(([fileKey, fdata]) => {
        cm[fileKey] = {};
        Object.entries(fdata.columns || {}).forEach(([col, suggestion]) => {
          cm[fileKey][col] = suggestion.field || '';
        });
      });
      setConfirmedMapping(cm);
      setStep(2);
    } catch(e) { setError(e.message); }
    finally { setLoading(false); }
  };

  // Steg 2→3: kör importen med bekräftad mappning
  const runImport = async () => {
    setLoading(true); setError(null);
    try {
      const form = new FormData();
      files.forEach(f => form.append('files', f));
      form.append('mapping', JSON.stringify(confirmedMapping));
      collectSettingsInto(form);
      const headers = {};
      if (auth?.token) headers['Authorization'] = `Bearer ${auth.token}`;
      const res = await fetch(`${API_URL}/import/run`, { method: 'POST', body: form, headers });
      if (!res.ok) { const e = await res.json(); throw new Error(e.detail || 'Import misslyckades.'); }
      const data = await res.json();
      window._lastAnalysisData = data;
      onAnalysis(data);
      onClose();
    } catch(e) { setError(e.message); }
    finally { setLoading(false); }
  };

  const updateMapping = (fileKey, col, newField) => {
    setConfirmedMapping(prev => ({
      ...prev,
      [fileKey]: { ...prev[fileKey], [col]: newField }
    }));
  };

  // Räkna summary
  const mappingStats = React.useMemo(() => {
    if (!mappingSuggestions) return { auto: 0, check: 0, missing: 0 };
    let auto = 0, check = 0, missing = 0;
    Object.values(mappingSuggestions.files || {}).forEach(fdata => {
      Object.values(fdata.columns || {}).forEach(s => {
        if (s.confidence === 'auto') auto++;
        else if (s.confidence === 'check') check++;
        else missing++;
      });
    });
    return { auto, check, missing };
  }, [mappingSuggestions]);

  // Förhandsgranskning — samla unika Logitide-fält som är bekräftade
  const confirmedFields = React.useMemo(() => {
    const fields = new Set();
    Object.values(confirmedMapping).forEach(fileMap => {
      Object.values(fileMap).forEach(f => { if (f && !f.startsWith('__')) fields.add(f); });
    });
    return fields;
  }, [confirmedMapping]);

  const missingRequired = ['Artikelnummer', 'Lagersaldo'].filter(f => !confirmedFields.has(f));

  const s = { // inline styles
    overlay: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 },
    modal: { background: '#0f172a', border: '1px solid #1e293b', borderRadius: 12, width: '100%', maxWidth: 860, maxHeight: '92vh', overflow: 'hidden', display: 'flex', flexDirection: 'column', boxShadow: '0 24px 64px rgba(0,0,0,0.6)' },
    header: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px 24px', borderBottom: '1px solid #1e293b' },
    title: { fontSize: 15, fontWeight: 700, color: '#f1f5f9' },
    closeBtn: { background: 'none', border: 'none', color: '#64748b', fontSize: 20, cursor: 'pointer', lineHeight: 1 },
    body: { flex: 1, overflowY: 'auto', padding: '20px 24px' },
    footer: { padding: '14px 24px', borderTop: '1px solid #1e293b', display: 'flex', alignItems: 'center', justifyContent: 'space-between' },
    btn: (variant) => ({
      padding: '8px 20px', borderRadius: 7, fontSize: 13, fontWeight: 600, cursor: 'pointer', border: 'none', fontFamily: 'inherit',
      ...(variant === 'primary' ? { background: '#3b82f6', color: '#fff' } :
          variant === 'success' ? { background: '#16a34a', color: '#fff' } :
          { background: 'transparent', border: '1px solid #334155', color: '#94a3b8' })
    }),
    dropZone: (active) => ({
      border: `2px dashed ${active ? '#3b82f6' : '#334155'}`,
      borderRadius: 10, padding: '36px 24px', textAlign: 'center', cursor: 'pointer',
      background: active ? 'rgba(59,130,246,0.07)' : '#0f172a', transition: 'all 0.15s',
      marginBottom: 16,
    }),
    chip: { display: 'flex', alignItems: 'center', gap: 8, background: '#1e293b', border: '1px solid #334155', borderRadius: 20, padding: '5px 12px 5px 10px', fontSize: 12, color: '#cbd5e1' },
    badge: (conf) => ({
      fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 3,
      background: conf === 'auto' ? 'rgba(34,197,94,0.15)' : conf === 'check' ? 'rgba(245,158,11,0.15)' : 'rgba(100,116,139,0.2)',
      color: conf === 'auto' ? '#22c55e' : conf === 'check' ? '#f59e0b' : '#64748b',
    }),
  };

  const stepLabels = ['Ladda upp filer', 'Mappa kolumner', 'Granska & importera'];

  return (
    <div style={s.overlay} onClick={e => e.target === e.currentTarget && onClose()}>
      <div style={s.modal}>
        {/* Header */}
        <div style={s.header}>
          <div>
            <div style={s.title}>Importera från ERP-system</div>
            {/* Steps */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 0, marginTop: 10 }}>
              {stepLabels.map((label, i) => (
                <React.Fragment key={i}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <div style={{
                      width: 22, height: 22, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center',
                      fontSize: 11, fontWeight: 700, flexShrink: 0,
                      background: i + 1 < step ? '#16a34a' : i + 1 === step ? '#3b82f6' : '#1e293b',
                      color: i + 1 <= step ? '#fff' : '#64748b',
                      border: i + 1 > step ? '1.5px solid #334155' : 'none',
                    }}>{i + 1 < step ? '✓' : i + 1}</div>
                    <span style={{ fontSize: 11, color: i + 1 === step ? '#e2e8f0' : i + 1 < step ? '#22c55e' : '#64748b', whiteSpace: 'nowrap' }}>{label}</span>
                  </div>
                  {i < 2 && <div style={{ width: 28, height: 1, background: i + 1 < step ? '#22c55e' : '#334155', margin: '0 8px' }} />}
                </React.Fragment>
              ))}
            </div>
          </div>
          <button style={s.closeBtn} onClick={onClose}>✕</button>
        </div>

        {/* Body */}
        <div style={s.body}>
          {error && (
            <div style={{ background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: 7, padding: '10px 14px', color: '#f87171', fontSize: 12, marginBottom: 16 }}>
              ⚠️ {error}
            </div>
          )}

          {/* STEG 1 — Filuppladdning */}
          {step === 1 && (
            <div>
              <p style={{ fontSize: 13, color: '#94a3b8', marginBottom: 16, lineHeight: 1.6 }}>
                Ladda upp 1–5 exportfiler från ert affärssystem. Systemet känner automatiskt igen kolumner från Jeeves, Visma, SAP, Monitor, Pyramid och de flesta andra ERP-system.
              </p>
              <div
                style={s.dropZone(dragging)}
                onDragOver={e => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={handleDrop}
                onClick={() => document.getElementById('mw-file-input').click()}
              >
                <div style={{ fontSize: 32, marginBottom: 8 }}>📂</div>
                <div style={{ fontSize: 14, fontWeight: 600, color: '#e2e8f0', marginBottom: 4 }}>Dra och släpp filer här</div>
                <div style={{ fontSize: 12, color: '#64748b', marginBottom: 16 }}>Excel (.xlsx) eller CSV · Max 5 filer · 20 MB per fil</div>
                <div style={{ display: 'inline-block', padding: '8px 20px', background: '#3b82f6', color: '#fff', borderRadius: 6, fontSize: 12, fontWeight: 600 }}>Välj filer</div>
                <input id="mw-file-input" type="file" accept=".xlsx,.csv" multiple style={{ display: 'none' }}
                  onChange={e => addFiles(e.target.files)} />
              </div>
              {files.length > 0 && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
                  {files.map((f, i) => (
                    <div key={i} style={s.chip}>
                      <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#22c55e', flexShrink: 0 }} />
                      <span style={{ fontFamily: 'monospace' }}>{f.name}</span>
                      <span style={{ color: '#475569', fontSize: 11 }}>{Math.round(f.size / 1024).toLocaleString('sv-SE')} kB</span>
                      <span onClick={() => removeFile(i)} style={{ color: '#475569', cursor: 'pointer', fontSize: 15, lineHeight: 1 }}>×</span>
                    </div>
                  ))}
                </div>
              )}
              <div style={{ marginTop: 20, background: '#1e293b', borderRadius: 8, padding: '12px 16px' }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>Exportera dessa kolumner från ditt system</div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {[
                    { label: 'Artikelnummer', req: true }, { label: 'Lagersaldo', req: true }, { label: 'Förbrukning/Försäljning', req: true },
                    { label: 'Inköpspris', req: false }, { label: 'Ledtid', req: false }, { label: 'Lagerplats', req: false },
                    { label: 'MOQ', req: false }, { label: 'Historisk förbrukning (12 mån)', req: false },
                  ].map(({ label, req }) => (
                    <span key={label} style={{
                      fontSize: 11, padding: '3px 8px', borderRadius: 4,
                      background: req ? 'rgba(99,102,241,0.12)' : '#0f172a',
                      color: req ? '#a5b4fc' : '#64748b',
                      border: `1px solid ${req ? 'rgba(99,102,241,0.25)' : '#334155'}`,
                    }}>{label}{req ? ' *' : ''}</span>
                  ))}
                </div>
                <div style={{ fontSize: 10, color: '#475569', marginTop: 8 }}>* Obligatoriskt · Övriga fält förbättrar analysen</div>
              </div>
            </div>
          )}

          {/* STEG 2 — Kolumnmappning */}
          {step === 2 && mappingSuggestions && (
            <div>
              <div style={{ display: 'flex', gap: 16, marginBottom: 16 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#22c55e', display: 'inline-block' }} />
                  <span style={{ fontWeight: 700, color: '#e2e8f0' }}>{mappingStats.auto}</span>
                  <span style={{ color: '#64748b' }}>automatisk</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#f59e0b', display: 'inline-block' }} />
                  <span style={{ fontWeight: 700, color: '#e2e8f0' }}>{mappingStats.check}</span>
                  <span style={{ color: '#64748b' }}>kontrollera</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#475569', display: 'inline-block' }} />
                  <span style={{ fontWeight: 700, color: '#e2e8f0' }}>{mappingStats.missing}</span>
                  <span style={{ color: '#64748b' }}>ej hittad</span>
                </div>
              </div>

              {Object.entries(mappingSuggestions.files || {}).map(([fileKey, fdata]) => (
                <div key={fileKey} style={{ marginBottom: 24 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: 10 }}>
                    📄 {fdata.filename || fileKey}
                  </div>
                  <div style={{ background: '#1e293b', borderRadius: 8, overflow: 'hidden', border: '1px solid #334155' }}>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 28px 1fr auto', gap: 0 }}>
                      <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.07em', textTransform: 'uppercase', color: '#475569', padding: '10px 12px 6px' }}>Kolumn i din fil</div>
                      <div />
                      <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.07em', textTransform: 'uppercase', color: '#475569', padding: '10px 12px 6px' }}>Logitide-fält</div>
                      <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.07em', textTransform: 'uppercase', color: '#475569', padding: '10px 12px 6px' }}>Konfidens</div>
                    </div>
                    {Object.entries(fdata.columns || {}).map(([col, suggestion], i) => {
                      const conf = suggestion.confidence || 'none';
                      const method = suggestion.method || '';
                      const fieldVal = suggestion.field || '';
                      const isMonth = fieldVal.startsWith('Månad_');
                      const isIgnore = method === 'ignore';
                      const curVal = confirmedMapping[fileKey]?.[col] || '';

                      // Månadskolumner och ignorerade kolumner — visa som låst rad
                      if (isMonth || isIgnore) {
                        return (
                          <div key={col} style={{
                            display: 'grid', gridTemplateColumns: '1fr 28px 1fr auto',
                            borderTop: i > 0 ? '1px solid #0f172a' : 'none',
                            alignItems: 'center', padding: '4px 12px',
                            opacity: 0.65,
                          }}>
                            <span style={{ fontFamily: 'monospace', fontSize: 12, color: '#94a3b8', paddingRight: 8 }}>{col}</span>
                            <span style={{ color: '#475569', fontSize: 13, textAlign: 'center' }}>→</span>
                            <span style={{ fontSize: 12, color: '#64748b', fontStyle: 'italic', padding: '5px 8px' }}>
                              {isMonth ? `📅 Månadsförbrukning (${fieldVal.replace('Månad_', 'mån ')})` : '— Ignoreras —'}
                            </span>
                            <div style={{ textAlign: 'right', paddingLeft: 8 }}>
                              <span style={{ ...s.badge('auto'), background: isIgnore ? '#1e293b' : undefined, color: isIgnore ? '#64748b' : undefined }}>
                                {isMonth ? 'AUTO' : 'IGNORERAS'}
                              </span>
                            </div>
                          </div>
                        );
                      }

                      return (
                        <div key={col} style={{
                          display: 'grid', gridTemplateColumns: '1fr 28px 1fr auto',
                          borderTop: i > 0 ? '1px solid #0f172a' : 'none',
                          alignItems: 'center', padding: '4px 12px',
                          background: conf === 'check' ? 'rgba(245,158,11,0.04)' : 'transparent',
                        }}>
                          <span style={{ fontFamily: 'monospace', fontSize: 12, color: '#94a3b8', paddingRight: 8, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{col}</span>
                          <span style={{ color: '#475569', fontSize: 13, textAlign: 'center' }}>→</span>
                          <select
                            value={curVal}
                            onChange={e => updateMapping(fileKey, col, e.target.value)}
                            style={{
                              background: '#0f172a', border: `1.5px solid ${conf === 'auto' ? '#22c55e' : conf === 'check' ? '#f59e0b' : '#334155'}`,
                              borderRadius: 5, padding: '5px 8px', fontSize: 12, color: '#e2e8f0',
                              cursor: 'pointer', width: '100%', fontFamily: 'inherit',
                            }}
                          >
                            <option value="">— Ignorera —</option>
                            {LOGITIDE_FIELDS.map(f => (
                              <option key={f.key} value={f.key}>{f.label}{f.required ? ' *' : ''}</option>
                            ))}
                          </select>
                          <div style={{ textAlign: 'right', paddingLeft: 8 }}>
                            <span style={s.badge(conf)}>
                              {conf === 'auto' ? 'AUTO' : conf === 'check' ? 'KONTROLLERA' : 'SAKNAS'}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* STEG 3 — Granska */}
          {step === 3 && (
            <div>
              <div style={{ background: '#1e293b', borderRadius: 8, padding: '16px 20px', marginBottom: 16 }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: '#e2e8f0', marginBottom: 10 }}>Importsammanfattning</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 12 }}>
                  <div style={{ textAlign: 'center' }}>
                    <div style={{ fontSize: 24, fontWeight: 800, color: '#3b82f6' }}>{files.length}</div>
                    <div style={{ fontSize: 11, color: '#64748b' }}>filer</div>
                  </div>
                  <div style={{ textAlign: 'center' }}>
                    <div style={{ fontSize: 24, fontWeight: 800, color: '#22c55e' }}>{confirmedFields.size}</div>
                    <div style={{ fontSize: 11, color: '#64748b' }}>fält mappade</div>
                  </div>
                  <div style={{ textAlign: 'center' }}>
                    <div style={{ fontSize: 24, fontWeight: 800, color: missingRequired.length ? '#ef4444' : '#22c55e' }}>{missingRequired.length === 0 ? '✓' : missingRequired.length}</div>
                    <div style={{ fontSize: 11, color: '#64748b' }}>obligatoriska saknas</div>
                  </div>
                </div>
              </div>
              {missingRequired.length > 0 && (
                <div style={{ background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: 7, padding: '10px 14px', color: '#f87171', fontSize: 12, marginBottom: 16 }}>
                  ⚠️ Obligatoriska fält saknas: <strong>{missingRequired.join(', ')}</strong>. Gå tillbaka och mappa dessa.
                </div>
              )}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {LOGITIDE_FIELDS.filter(f => !f.key.startsWith('__')).map(f => (
                  <div key={f.key} style={{
                    display: 'flex', alignItems: 'center', gap: 6,
                    padding: '5px 10px', borderRadius: 5, fontSize: 12,
                    background: confirmedFields.has(f.key) ? 'rgba(34,197,94,0.1)' : 'rgba(100,116,139,0.1)',
                    border: `1px solid ${confirmedFields.has(f.key) ? 'rgba(34,197,94,0.25)' : '#334155'}`,
                    color: confirmedFields.has(f.key) ? '#22c55e' : '#64748b',
                  }}>
                    <span>{confirmedFields.has(f.key) ? '✓' : '–'}</span>
                    <span>{f.label}</span>
                    {f.required && !confirmedFields.has(f.key) && <span style={{ color: '#ef4444' }}>*</span>}
                  </div>
                ))}
              </div>
              <div style={{ marginTop: 16, padding: '12px 16px', background: '#1e293b', borderRadius: 8, fontSize: 12, color: '#64748b', lineHeight: 1.7 }}>
                <strong style={{ color: '#94a3b8' }}>Filer:</strong> {files.map(f => f.name).join(', ')}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div style={s.footer}>
          {loading ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: '#64748b', fontSize: 13 }}>
              <div style={{ width: 18, height: 18, border: '2px solid #334155', borderTopColor: '#3b82f6', borderRadius: '50%', animation: 'spin 0.8s linear infinite' }} />
              {step === 1 ? 'Analyserar kolumner…' : 'Importerar data…'}
            </div>
          ) : (
            <button style={s.btn('ghost')} onClick={step === 1 ? onClose : () => setStep(step - 1)}>
              {step === 1 ? 'Avbryt' : '← Tillbaka'}
            </button>
          )}
          {!loading && (
            <div style={{ display: 'flex', gap: 8 }}>
              {step === 1 && (
                <button style={s.btn('primary')} onClick={fetchSuggestions} disabled={!files.length}>
                  Analysera kolumner →
                </button>
              )}
              {step === 2 && (
                <>
                  <button style={s.btn('ghost')} onClick={() => setStep(3)}>Förhandsgranska</button>
                  <button style={s.btn('primary')} onClick={() => setStep(3)}>Fortsätt →</button>
                </>
              )}
              {step === 3 && (
                <button style={{ ...s.btn('success'), opacity: missingRequired.length ? 0.5 : 1 }}
                  onClick={runImport} disabled={missingRequired.length > 0}>
                  🚀 Importera & analysera
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function UploadPage({ onAnalysis, auth, onLogout, theme, onToggleTheme }) {
  const [dragging, setDragging] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [showImportWizard, setShowImportWizard] = useState(false);
  const [loadingMsg, setLoadingMsg] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  // Väck Railway så servern är redo när användaren laddar upp filen
  useEffect(() => {
    fetch(`${API_URL}/health`).catch(() => {});
  }, []);
  const loadingMessages = ['Läser er fil…', 'Matchar kolumner…', 'Beräknar täcktid…', 'Analyserar ABC/XYZ…', 'Skapar rekommendationer…'];
  const handleFile = async (file) => {
    if (!file) return;
    window._lastUploadedFile = file; // Spara för export
    setLoading(true);
    setError(null);
    let msgIndex = 0;
    setLoadingMsg(loadingMessages[0]);
    const interval = setInterval(() => {
      msgIndex = (msgIndex + 1) % loadingMessages.length;
      setLoadingMsg(loadingMessages[msgIndex]);
    }, 1200);
    try {
      // ── Steg 1: Validera filen innan analys ────────────────────────────────
      setLoadingMsg('Kontrollerar filen…');
      const valForm = new FormData();
      valForm.append('file', file);
      let valRes;
      try {
        valRes = await fetch(`${API_URL}/validate`, { method: 'POST', body: valForm });
      } catch (networkErr) {
        throw new Error('Kunde inte nå servern. Kontrollera din internetanslutning och försök igen.');
      }
      if (valRes.ok) {
        const val = await valRes.json();
        if (!val.valid && val.errors?.length) {
          throw new Error(val.errors.join('\n'));
        }
        // Varningar: visa men stoppa inte analysen (sparas för senare)
        if (val.warnings?.length) {
          window._lastValidationWarnings = val.warnings;
        }
      }
      // ── Steg 2: Kör analysen ───────────────────────────────────────────────
      setLoadingMsg(loadingMessages[0]);
      const formData = new FormData();
      formData.append('file', file);
      collectSettingsInto(formData);
      let res;
      try {
        const headers = {};
        if (auth?.token) headers['Authorization'] = `Bearer ${auth.token}`;
        res = await fetch(`${API_URL}/analyze`, { method: 'POST', body: formData, headers });
      } catch (networkErr) {
        throw new Error('Kunde inte nå servern. Kontrollera din internetanslutning och försök igen.');
      }
      if (!res.ok) {
        let errMsg = 'Analysen misslyckades.';
        try {
          const err = await res.json();
          if (err.detail) {
            // Rensa bort Python-traceback men behåll det faktiska felmeddelandet
            const detail = typeof err.detail === 'string' ? err.detail : JSON.stringify(err.detail);
            errMsg = detail.includes('Traceback') ? 'Serverfel — kontakta support.' : detail;
          }
        } catch(e) {}
        throw new Error(errMsg);
      }
      const data = await res.json();
      window._lastAnalysisData = data; // Spara för månadsrapport
      onAnalysis(data);
    } catch (e) {
      setError(e.message);
    } finally {
      clearInterval(interval);
      setLoading(false);
    }
  };
  const onDrop = useCallback((e) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files[0];
    if (file) handleFile(file);
  }, []);
  return (
    <div className="upload-page">
      {/* ── Top bar ── */}
      <div style={{ position: 'absolute', top: 16, right: 16, display: 'flex', alignItems: 'center', gap: 10, zIndex: 10 }}>
        {auth && (
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={() => setShowHistory(!showHistory)} style={{ background: 'none', border: 'none', color: '#6366f1', cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
              {showHistory ? 'Dölj historik' : 'Historik'}
            </button>
            <button onClick={onLogout} style={{ background: 'none', border: 'none', color: 'var(--text3)', cursor: 'pointer', fontSize: 12 }}>Logga ut</button>
          </div>
        )}
        <ThemeToggle theme={theme} onToggle={onToggleTheme} />
      </div>

      <div className="upload-content">
        {/* ── Logo ── */}
        <div className="logo-area">
          <div className="logo-icon">📦</div>
          <div style={{ textAlign: 'left' }}>
            <h1 className="logo-text">Logitide</h1>
            <p className="logo-sub">OPTIMIZER</p>
          </div>
        </div>

        {/* ── Headline ── */}
        <h2 className="upload-headline">
          Förvandla din lagerfil till<br />
          <span className="highlight">handlingsbara beslut på 30 sekunder.</span>
        </h2>

        {/* ── Bento-kort ── */}
        <div className="bento-grid">
          <div className="bento-card abc">
            <span className="bento-icon">📊</span>
            <div className="bento-stat green">80%</div>
            <div className="bento-title">ABC-analys</div>
            <div className="bento-desc">Se vilka artiklar som driver 80 % av kapitalet</div>
          </div>
          <div className="bento-card buy">
            <span className="bento-icon">🛒</span>
            <div className="bento-stat blue">Auto</div>
            <div className="bento-title">Inköpsförslag</div>
            <div className="bento-desc">Baserat på ledtid, MOQ och faktisk förbrukning</div>
          </div>
          <div className="bento-card risk">
            <span className="bento-icon">⚠️</span>
            <div className="bento-stat amber">Live</div>
            <div className="bento-title">Kapital & risk</div>
            <div className="bento-desc">Identifiera överlager och kritiska brister direkt</div>
          </div>
        </div>

        {/* ── Guide-knapp ── */}
        <div style={{ textAlign: 'center', marginBottom: 12 }}>
          <button
            onClick={() => setShowGuide(true)}
            style={{
              background: 'none', border: '1px solid var(--border)', borderRadius: 8,
              color: 'var(--text2)', fontSize: 12, padding: '7px 18px', cursor: 'pointer',
              display: 'inline-flex', alignItems: 'center', gap: 6,
              transition: 'border-color .15s, color .15s',
            }}
            onMouseEnter={e => { e.currentTarget.style.borderColor = '#6366f1'; e.currentTarget.style.color = '#818cf8'; }}
            onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--border)'; e.currentTarget.style.color = 'var(--text2)'; }}
          >
            <span>📋</span> Vad behöver jag ta med?
          </button>
        </div>

        {showGuide && <OnboardingGuide onClose={() => setShowGuide(false)} />}

        {/* ── Upload / Loading ── */}
        {!loading ? (
          <>
            <div
              className={`drop-zone ${dragging ? 'dragging' : ''}`}
              onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              onClick={() => document.getElementById('file-input').click()}
            >
              <Icon name="upload" size={32} />
              <p className="drop-text">Släpp filen här</p>
              <p className="drop-sub">Excel (.xlsx, .xls) eller CSV · Max 20 MB</p>
              <span className="drop-cta">Välj fil</span>
              <input
                id="file-input"
                type="file"
                accept=".xlsx,.xls,.csv"
                style={{ display: 'none' }}
                onChange={(e) => handleFile(e.target.files[0])}
              />
            </div>
            {error && (
              <div className="error-box">
                <b>⚠️ Kunde inte analysera filen</b>
                {error.includes('\n')
                  ? error.split('\n').map((line, i) => <p key={i} style={{ margin: '4px 0' }}>{line}</p>)
                  : <p>{error}</p>
                }
              </div>
            )}
          </>
        ) : (
          <div className="loading-box">
            <div className="spinner" />
            <p className="loading-msg">{loadingMsg}</p>
          </div>
        )}

        {/* ── ERP multi-fil import ── */}
        {!loading && (
          <div style={{ textAlign: 'center', margin: '10px 0 4px' }}>
            <button className="erp-import-btn" onClick={() => setShowImportWizard(true)}>
              <span>📂</span> Importera från flera filer (ERP-export)
            </button>
          </div>
        )}

        {/* ── Trust-signaler ── */}
        <div className="trust-row">
          <span className="trust-item">🔒 Krypterad överföring</span>
          <span className="trust-dot" />
          <span className="trust-item">🇪🇺 Data stannar i EU</span>
          <span className="trust-dot" />
          <span className="trust-item">✓ Inga data säljs vidare</span>
        </div>

        {/* ── ERP-taggar ── */}
        <div className="supported">
          <span>Stöder:</span>
          {['Jeeves', 'SAP', 'Visma', 'Pyramid', 'Monitor', 'Excel-exporter'].map(erp => (
            <span key={erp} className="erp-tag">{erp}</span>
          ))}
        </div>

        {/* ── Inloggad info & historik ── */}
        {auth && (
          <div style={{ marginTop: 20, fontSize: 11, color: 'var(--text3)', textAlign: 'center' }}>
            Inloggad som {auth.email}{auth.company ? ` · ${auth.company}` : ''}
          </div>
        )}
        {showHistory && auth && <div style={{ marginTop: 16 }}><HistoryTab token={auth.token} /></div>}
      </div>

      {showImportWizard && (
        <ImportWizard
          onAnalysis={onAnalysis}
          onClose={() => setShowImportWizard(false)}
          auth={auth}
        />
      )}
    </div>
  );
}

// ─── OVERVIEW TAB ─────────────────────────────────────────────────────────
// ─── ARTICLE DETAIL PANEL ─────────────────────────────────────────────────
// ─── ARTICLE TABLE ────────────────────────────────────────────────────────
function ArticleTable({ articles, showExplanation = true, hasCost = true, hasLoc = true, onLedtidChange, ledtidOverrides = {}, onResetLedtider }) {
  const [filter, setFilter] = useState('Alla');
  const [abcFilter, setAbcFilter] = useState('Alla');
  const [groupFilter, setGroupFilter] = useState('');
  const groups = React.useMemo(() => [...new Set((articles || []).map(a => a.product_group).filter(Boolean))].sort((x, y) => x.localeCompare(y, 'sv')), [articles]);
  const [search, setSearch] = useState('');
  const [editingLedtid, setEditingLedtid] = useState(null); // article id
  const [editVal, setEditVal] = useState('');
  const [selectedArticle, setSelectedArticle] = useState(null);

  const handleLedtidClick = (a) => {
    if (!onLedtidChange) return;
    setEditingLedtid(a.article);
    setEditVal(String(Math.round(a.lead_time_days ?? 14)));
  };

  const commitLedtid = (articleId) => {
    const days = parseInt(editVal, 10);
    if (!isNaN(days) && days > 0 && days <= 730) {
      onLedtidChange(articleId, days);
    }
    setEditingLedtid(null);
  };
  const statusFilters = ['Alla', 'KRITISK', 'BEVAKA', 'OK', 'ÖVERLAGER', 'DÖTT LAGER', 'SAKNAR DATA'];
  const abcFilters = ['Alla', 'A', 'B', 'C'];
  const filtered = articles?.filter(a => {
    const matchStatus = filter === 'Alla' ||
      (filter === 'KRITISK' && a.status === 'CRITICAL') ||
      (filter === 'BEVAKA' && a.status === 'WATCH') ||
      (filter === 'OK' && a.status === 'OK') ||
      (filter === 'ÖVERLAGER' && a.status === 'OVERSTOCK') ||
      (filter === 'DÖTT LAGER' && a.status === 'DEAD_STOCK') ||
      (filter === 'SAKNAR DATA' && (a.status === 'NO_DATA' || (a.data_flags || []).length > 0));
    const matchAbc = (abcFilter === 'Alla' || a.abc === abcFilter) && (!groupFilter || a.product_group === groupFilter);
    const matchSearch = !search || a.name?.toLowerCase().includes(search.toLowerCase()) || a.article?.toLowerCase().includes(search.toLowerCase());
    return matchStatus && matchAbc && matchSearch;
  }) || [];
  return (
    <div>
      {selectedArticle && <ArticleDetailPanel
        article={selectedArticle}
        onClose={() => setSelectedArticle(null)}
        onLedtidChange={onLedtidChange}
        ledtidOverride={ledtidOverrides[selectedArticle?.article]}
      />}
      <div className="table-filters">
        <input className="search-input" placeholder="Sök på artikelnamn eller ID..." value={search} onChange={e => setSearch(e.target.value)} />
        <div className="filter-group">
          {statusFilters.map(f => (
            <button key={f} className={`filter-btn ${filter === f ? 'active' : ''}`} onClick={() => { setFilter(f); setSelectedArticle(null); }}>{f}</button>
          ))}
        </div>
        <div className="filter-group">
          {abcFilters.map(f => (
            <button key={f} className={`filter-btn ${abcFilter === f ? 'active' : ''}`} onClick={() => { setAbcFilter(f); setSelectedArticle(null); }}>{f}</button>
          ))}
          {groups.length > 1 && (
            <select className="lt-select" style={{ marginLeft: 8, height: 30, width: 'auto' }} value={groupFilter} aria-label="Varugrupp"
              onChange={e => { setGroupFilter(e.target.value); setSelectedArticle(null); }}>
              <option value="">Alla varugrupper</option>
              {groups.map(g => <option key={g} value={g}>{g}</option>)}
            </select>
          )}
        </div>
        {onResetLedtider && (
          <button onClick={onResetLedtider} style={{
            background: 'transparent', border: '1px solid #6366f144', color: '#6366f1',
            borderRadius: 6, padding: '4px 10px', fontSize: 11, cursor: 'pointer', fontWeight: 600,
            marginLeft: 'auto', whiteSpace: 'nowrap'
          }}
            onMouseEnter={e => { e.currentTarget.style.background = '#6366f118'; e.currentTarget.style.borderColor = '#6366f1'; }}
            onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.borderColor = '#6366f144'; }}
          >
            ↺ Återställ ledtider ({Object.keys(ledtidOverrides).length})
          </button>
        )}
      </div>
      {filtered.length === 0 && search && (
        <div style={{ padding: '32px', textAlign: 'center', color: 'var(--text3)', fontSize: 14 }}>
          Ingen artikel matchar "<strong>{search}</strong>" — prova artikelnummer eller delar av namnet.
        </div>
      )}
      {filtered.length > 0 && (
      <table className="article-table">
        <thead>
          <tr>
            <th>ARTIKEL</th><th>KLASS</th><th>SALDO</th><th>TÄCKTID</th>
            {onLedtidChange && <th title="Klicka på ledtid för att redigera">LEDTID <span style={{fontSize:9,color:'#475569'}}>✎</span></th>}
            <th>STATUS</th><th>ÅTGÄRD</th>
          </tr>
        </thead>
        <tbody>
          {(search ? filtered : filtered.slice(0, 100)).map((a, i) => (
            <React.Fragment key={i}>
              <tr
                style={{ cursor: 'pointer' }}
                onClick={() => setSelectedArticle(a)}
                onMouseEnter={e => { e.currentTarget.style.background = '#1a2235'; }}
                onMouseLeave={e => { e.currentTarget.style.background = ''; }}
                title="Klicka för detaljer"
              >
                <td><div className="art-name">{a.name}</div><div className="art-id">{a.article}</div></td>
                <td><span className="abc-chip" style={{ background: abcColor(a.abc) }}>{a.abc}{a.xyz ? `/${a.xyz}` : ''}</span></td>
                <td>{a.stock_missing ? <span className="lt-subtle" title="Saldo saknas i filen">saknas</span> : fmt(a.stock)}</td>
                <td style={{ color: a.status === 'CRITICAL' ? '#ef4444' : a.status === 'WATCH' ? '#f97316' : '#94a3b8' }}>{a.status === 'NO_DATA' ? '—' : fmtDays(a.coverage_days)}</td>
                {onLedtidChange && (
                  <td onClick={e => e.stopPropagation()}>
                    {editingLedtid === a.article ? (
                      <input
                        autoFocus
                        type="number"
                        min="1" max="730"
                        value={editVal}
                        onChange={e => setEditVal(e.target.value)}
                        onBlur={() => commitLedtid(a.article)}
                        onKeyDown={e => { if (e.key === 'Enter') commitLedtid(a.article); if (e.key === 'Escape') setEditingLedtid(null); }}
                        style={{ width: 54, background: '#1e293b', border: '1px solid #6366f1', borderRadius: 4, color: '#f1f5f9', fontSize: 12, padding: '2px 6px', textAlign: 'center' }}
                      />
                    ) : (
                      <span
                        onClick={() => handleLedtidClick(a)}
                        title="Klicka för att redigera ledtid"
                        style={{
                          cursor: 'pointer', color: ledtidOverrides[a.article] ? '#6366f1' : '#64748b',
                          fontSize: 12, borderBottom: '1px dashed #334155', paddingBottom: 1,
                          fontWeight: ledtidOverrides[a.article] ? 700 : 400,
                        }}
                      >
                        {Math.round(a.lead_time_days ?? 14)} d
                        {ledtidOverrides[a.article] && <span style={{ fontSize: 9, marginLeft: 3, color: '#6366f1' }}>✎</span>}
                      </span>
                    )}
                  </td>
                )}
                <td><span className="status-chip" style={{ background: statusColor(a.status) + '22', color: statusColor(a.status), border: `1px solid ${statusColor(a.status)}44` }}>{statusLabel(a.status)}</span></td>
                <td className="action-cell">
                  {a.order_qty > 0 && <span className="action-pill order">Beställ {fmt(a.order_qty)} st</span>}
                  {hasLoc && a.suggest_move && <span className="action-pill move">Flytta → Zon {a.recommended_zone}</span>}
                  {a.status === 'OK' && !a.order_qty && !a.suggest_move && <span className="action-pill ok">OK</span>}
                </td>
              </tr>
              {showExplanation && a.explanation && (
                <tr className="explanation-row"><td colSpan={6}><span className="explanation">{a.explanation}</span></td></tr>
              )}
            </React.Fragment>
          ))}
        </tbody>
      </table>
      )}
      {!search && filtered.length > 100 && (
        <p className="table-more">Visar 100 av {fmt(filtered.length)} artiklar — sök på artikelnummer eller namn för att hitta en specifik artikel</p>
      )}
      {search && filtered.length > 0 && (
        <p className="table-more">Visar {fmt(filtered.length)} träff{filtered.length !== 1 ? 'ar' : ''} på "{search}"</p>
      )}
    </div>
  );
}

// ─── PURCHASING TAB ────────────────────────────────────────────────────────
// ─── INKÖP v4 — inköpslista per leverantör med beslut ────────────────────
const REJECT_REASONS = ['Finns redan i lager', 'Beställd utanför systemet', 'Artikeln ska fasas ut', 'Leverantören kan inte leverera', 'Annat skäl'];

const dayDiff = (iso) => {
  if (!iso) return null;
  const t = new Date(); t.setHours(0, 0, 0, 0);
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00`);
  return Math.round((d - t) / 86400000);
};
const relDay = (iso) => {
  const n = dayDiff(iso);
  if (n == null) return '—';
  if (n <= 0) return 'idag';
  if (n === 1) return 'i morgon';
  return `om ${n} dagar`;
};
const shortDate = (iso) => {
  if (!iso) return '';
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00`);
  return `${d.getDate()} ${LT_MONTHS[d.getMonth()]}`;
};

function purchaseTag(a) {
  if (a.late_days > 0 && a.out_of_stock) return { label: 'Slut i lager', tone: 'crit' };
  if (a.late_days > 0) return { label: 'För sent', tone: 'crit' };
  if (a.moq_warning) return { label: 'Kontrollera MOQ', tone: 'warn' };
  const n = dayDiff(a.last_order_date);
  if (n != null && n <= 0) return { label: 'Sista dag idag', tone: 'warn' };
  if (n != null && n <= 7) return { label: 'Inom 7 dagar', tone: 'info' };
  return { label: 'Planera', tone: 'muted' };
}

function PurchaseLine({ a, dec, onDecide, hasCost, earlier = null }) {
  const [open, setOpen] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const qty = dec?.qty ?? a.order_qty;
  const moq = Math.max(1, Number(a.moq) || 1);
  const offPack = moq > 1 && qty % moq !== 0;
  const d = Number(a.demand_per_day) || 0;
  const after = d > 0 ? ((Number(a.effective_stock) || 0) + Number(qty || 0)) / d : null;
  const tag = purchaseTag(a);
  const status = dec?.status || 'pending';
  const setQty = (v) => {
    const n = Math.max(0, Math.round(Number(String(v).replace(',', '.')) || 0));
    onDecide(a.article, { ...(dec || {}), qty: n, status: status === 'rejected' ? 'pending' : status });
  };
  return (
    <>
      <tr className={`lt-po-row is-${status}`}>
        <td className="lt-po-art">
          <button className="lt-po-name" onClick={() => setOpen(o => !o)} aria-expanded={open}>
            {a.name || a.article}
          </button>
          <div className="lt-mono lt-subtle lt-po-id">{a.article}{a.abc ? ` · ${a.abc}${a.xyz ? '/' + a.xyz : ''}` : ''}</div>
        </td>
        <td><span className={`lt-action-type ${tag.tone}`}>{tag.label}</span></td>
        <td className="lt-po-when">
          {a.late_days > 0 ? (
            <><b className="lt-crit-text">{a.late_days} {a.late_days === 1 ? 'dag' : 'dagar'} för sent</b>
              <span>brist även vid order idag</span></>
          ) : (
            <><b>{relDay(a.last_order_date)}</b><span>{shortDate(a.last_order_date)}</span></>
          )}
        </td>
        <td className="num lt-num lt-po-cov">
          <b>{nf(a.coverage_days, a.coverage_days < 10 ? 1 : 0)} d</b>
          <span>ledtid {nf(a.lead_time_days, 0)} d</span>
        </td>
        <td className="num">
          <input className="lt-input lt-po-qty lt-num" inputMode="numeric" value={qty} aria-label={`Antal för ${a.article}`}
            disabled={status === 'rejected'} onChange={e => setQty(e.target.value)} />
          <div className="lt-po-qty-note">
            {qty !== a.order_qty ? `förslag ${fmt(a.order_qty)}` : (moq > 1 ? `MOQ ${fmt(moq)}` : '')}
            {offPack && <span className="lt-warn-text"> · ej hel förp.</span>}
            {after != null && after > 365 && <span className="lt-warn-text"> · räcker {fmtDuration(after)}</span>}
            {a.moq_warning && qty === a.order_qty && <div className="lt-warn-text">MOQ-varning · behov utan MOQ {fmt(a.order_qty_no_moq)} st</div>}
          </div>
        </td>
        <td className="num lt-num">{hasCost ? fmtKr(qty * (Number(a.cost) || 0)) : '—'}</td>
        <td className="lt-po-dec">
          {status === 'pending' && !rejecting && (
            <div className="lt-po-btns">
              <button className="lt-btn lt-btn-primary lt-btn-sm" onClick={() => onDecide(a.article, { ...(dec || {}), qty, status: 'approved' })}>Godkänn</button>
              <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => setRejecting(true)}>Avfärda</button>
            </div>
          )}
          {rejecting && (
            <div className="lt-po-btns">
              <select className="lt-select lt-po-reason" autoFocus defaultValue="" aria-label="Skäl"
                onChange={e => { if (e.target.value) { onDecide(a.article, { ...(dec || {}), qty, status: 'rejected', reason: e.target.value }); setRejecting(false); } }}>
                <option value="" disabled>Välj skäl</option>
                {REJECT_REASONS.map(r => <option key={r} value={r}>{r}</option>)}
              </select>
              <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => setRejecting(false)}>Avbryt</button>
            </div>
          )}
          {status === 'approved' && (
            <div className="lt-po-btns"><span className="lt-po-state ok" title={earlier ? 'Beslutet togs vid en tidigare analys av samma kund' : undefined}><LtIcon name="check" size={12} stroke={2.4} /> Godkänd{earlier ? ` ${shortDate(earlier)}` : ''}</span>
              <button className="lt-link-btn" onClick={() => onDecide(a.article, { ...(dec || {}), status: 'pending' })}>Ångra</button></div>
          )}
          {status === 'rejected' && (
            <div className="lt-po-btns"><span className="lt-po-state" title={earlier ? 'Beslutet togs vid en tidigare analys av samma kund' : undefined}>Avfärdad{earlier ? ` ${shortDate(earlier)}` : ''} · {dec.reason}</span>
              <button className="lt-link-btn" onClick={() => onDecide(a.article, { ...(dec || {}), status: 'pending', reason: undefined })}>Ångra</button></div>
          )}
        </td>
      </tr>
      {open && (
        <tr className="lt-po-detail">
          <td colSpan={7}>
            <div className="lt-po-timeline lt-num">
              <div><span>Saldot räcker till</span><b>{a.stockout_date ? `${shortDate(a.stockout_date)} (${relDay(a.stockout_date)})` : '—'}</b></div>
              <div><span>Beställ senast</span><b>{a.late_days > 0 ? 'redan passerat' : `${shortDate(a.last_order_date)} (${relDay(a.last_order_date)})`}</b></div>
              <div><span>Leverans om du beställer idag</span><b>{shortDate(a.arrival_if_ordered_today)}</b></div>
              <div><span>Räcker efter ordern</span><b>{after != null ? `${nf(after, 0)} dagar` : '—'}</b></div>
              {a.late_days > 0 && <div><span>Dagar utan lager</span><b className="lt-crit-text">ca {a.late_days}</b></div>}
            </div>
            <CalcBreakdown a={a} />
          </td>
        </tr>
      )}
    </>
  );
}

function PurchasingTab({ data }) {
  const { summary, articles = [] } = data;
  const hasCost = summary.has_cost_data;
  const fileKey = (data.import_meta?.filenames || []).join('+');
  const customer = useCustomer();
  const thisRun = summary.analysis_timestamp;
  // Med kund: besluten sparas på kunden och följer med till nästa uppladdning.
  // Från tidigare analyser följer bara Godkänd och Avfärdad med; ändrat antal gäller bara sin analys.
  const storeKey = customer?.id ? ck('logitide-inkop', customer) : `logitide-inkop|${thisRun}|${fileKey}`;
  const [decisions, setDecisions] = useState(() => {
    const all = lsGetJSON(storeKey, {});
    if (!customer?.id) return all;
    return Object.fromEntries(Object.entries(all).filter(([, d]) => d && (
      d.status === 'approved' || d.status === 'rejected' || d.analysis === thisRun)));
  });
  const [view, setView] = useState('order');
  const [abc, setAbc] = useState('Alla');
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState({});
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState(null);

  useEffect(() => {
    try { localStorage.setItem(storeKey, JSON.stringify(decisions)); } catch {}
  }, [decisions, storeKey]);

  if (articles.length && articles[0].last_order_date === undefined) {
    return (
      <div className="tab-content">
        <section className="lt-panel lt-panel-pad">
          <h3 style={{ margin: 0 }}>Inköp</h3>
          <p className="lt-hint">Den här analysen gjordes med en äldre version. Kör analysen igen för att få sista beställningsdag och inköpslista per leverantör.</p>
        </section>
      </div>
    );
  }

  const decide = (art, patch) => {
    const d = { ...patch, analysis: thisRun, decided_at: new Date().toISOString().slice(0, 10) };
    setDecisions(prev => ({ ...prev, [art]: d }));
    saveCustomerDecision('purchases', art, d);
  };
  const qtyOf = (a) => decisions[a.article]?.qty ?? a.order_qty;
  const stOf = (a) => decisions[a.article]?.status || 'pending';

  const toOrder = articles.filter(a => a.order_qty > 0);
  const expedite = articles.filter(a => a.status === 'CRITICAL' && !(a.order_qty > 0) && a.ordered_qty > 0)
    .sort((a, b) => (a.raw_coverage_days ?? 999) - (b.raw_coverage_days ?? 999));
  const upcoming = articles.filter(a => !(a.order_qty > 0) && a.demand_per_day > 0 && a.status !== 'CRITICAL' && (a.days_until_reorder ?? 999) <= 14)
    .sort((a, b) => (a.days_until_reorder ?? 999) - (b.days_until_reorder ?? 999));
  const rejected = toOrder.filter(a => stOf(a) === 'rejected');
  const active = toOrder.filter(a => stOf(a) !== 'rejected');

  const q = query.trim().toLowerCase();
  const matches = (a) => (abc === 'Alla' || a.abc === abc) && (!q || String(a.article).toLowerCase().includes(q) || String(a.name || '').toLowerCase().includes(q) || String(a.supplier || '').toLowerCase().includes(q));
  const urgency = (a) => (a.late_days > 0 ? -1000 - a.late_days : dayDiff(a.last_order_date) ?? 999);

  const listForView = view === 'rejected' ? rejected : active;
  const groups = {};
  listForView.filter(matches).forEach(a => {
    const k = (a.supplier || '').trim() || 'Utan leverantör';
    (groups[k] = groups[k] || []).push(a);
  });
  Object.values(groups).forEach(g => g.sort((x, y) => urgency(x) - urgency(y) || (y.risk_sek || 0) - (x.risk_sek || 0)));
  const groupKeys = Object.keys(groups).sort((x, y) =>
    (x === 'Utan leverantör') - (y === 'Utan leverantör') || urgency(groups[x][0]) - urgency(groups[y][0]) || x.localeCompare(y, 'sv'));

  // Ändrad kvantitet räknas om, annars samma ordervärde som analysen (så talet blir lika på alla sidor)
  const valueOf = (list) => list.reduce((s, a) => s + (decisions[a.article]?.qty != null || a.order_value == null
    ? qtyOf(a) * (Number(a.cost) || 0) : Number(a.order_value) || 0), 0);
  const critCount = summary?.critical ?? articles.filter(a => a.status === 'CRITICAL').length;
  const critRisk = summary?.total_risk_sek ?? articles.filter(a => a.status === 'CRITICAL').reduce((s, a) => s + (a.risk_sek || 0), 0);
  // MOQ-förslag som ger mer lager än gränsen räknas in först när de är godkända
  const moqHeld = active.filter(a => a.moq_warning && stOf(a) !== 'approved');
  const counted = active.filter(a => !(a.moq_warning && stOf(a) !== 'approved'));
  // Utan ändrade kvantiteter eller beslut visas analysens ordervärde, samma tal som Översikt och Kapital
  const countedValue = !summary || counted.length !== ordersOk(summary) || counted.some(a => decisions[a.article]?.qty != null)
    ? valueOf(counted) : orderValueOk(summary);
  const todayCount = active.filter(a => a.late_days > 0 || (dayDiff(a.last_order_date) ?? 99) <= 0).length;
  const weekCount = active.filter(a => !(a.late_days > 0) && (dayDiff(a.last_order_date) ?? 99) > 0 && dayDiff(a.last_order_date) <= 7).length;
  const lateCount = active.filter(a => a.late_days > 0).length;
  const approved = active.filter(a => stOf(a) === 'approved');
  const reviewed = toOrder.filter(a => stOf(a) !== 'pending').length;
  const suppliers = new Set(active.map(a => (a.supplier || '').trim() || 'Utan leverantör')).size;

  const doExport = async (list, onlyApproved) => {
    setExporting(true); setExportError(null);
    try {
      const lines = list.map(a => ({
        supplier: a.supplier, article: a.article, name: a.name, qty: qtyOf(a), suggested_qty: a.order_qty,
        moq: a.moq, unit_cost: a.cost, last_order_date: a.last_order_date, order_by_date: a.order_by_date,
        arrival: a.arrival_if_ordered_today, status: a.status, decision: stOf(a), reason: decisions[a.article]?.reason || '', abc: a.abc,
      }));
      const res = await fetch(`${API}/export/purchase-list`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: fileKey, analysis: summary.analysis_timestamp, only_approved: onlyApproved, lines }),
      });
      if (!res.ok) throw new Error(await readError(res, 'Exporten misslyckades.'));
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const el = document.createElement('a');
      el.href = url; el.download = `logitide_bestallningsunderlag_${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(el); el.click(); el.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setExportError(e.message || 'Exporten misslyckades. Försök igen.');
    }
    setExporting(false);
  };

  const riskKpi = (data.start?.kpis || []).find(k => k.key === 'risk');
  const buyActions = (data.start?.actions || []).filter(x => x.tab === 'purchasing');
  let brief;
  if (!toOrder.length && !expedite.length) {
    brief = { tone: 'good', title: 'Inget behöver beställas just nu',
      text: upcoming.length ? `${fmt(upcoming.length)} artiklar når beställningspunkten inom 14 dagar.` : 'Alla artiklar ligger över sin beställningspunkt.' };
  } else {
    brief = {
      tone: lateCount ? 'crit' : 'warn',
      title: `${fmt(counted.length)} artiklar ska beställas${hasCost ? ` för ${fmtMoney(countedValue).v} ${fmtMoney(countedValue).u}` : ''}`,
      lead: critCount ? `${fmt(critCount)} artiklar är kritiska${lateCount ? `, och ${fmt(lateCount)} blir brist även om ni beställer idag` : ''}.` : `Inga kritiska artiklar.${moqHeld.length ? ` ${fmt(moqHeld.length)} MOQ-förslag att kontrollera.` : ''}`,
      text: [
        critCount ? `${fmt(critCount)} är kritiska${hasCost && critRisk ? `: förbrukning för ${fmtKr(critRisk)} täcks inte innan påfyllning kan komma` : ''}${expedite.length ? ` (${fmt(critCount - expedite.length)} i listan, ${fmt(expedite.length)} att påskynda)` : ''}` : null,
        lateCount ? `Varav ${fmt(lateCount)} blir brist även om ni beställer idag` : null,
        todayCount - lateCount > 0 ? `${fmt(todayCount - lateCount)} till har sista beställningsdag idag` : null,
        weekCount ? `${fmt(weekCount)} inom en vecka` : null,
        moqHeld.length ? `${fmt(moqHeld.length)} förslag${hasCost ? ` för ${fmtKr(valueOf(moqHeld))}` : ''} blir stora på grund av MOQ och räknas in först när du godkänt dem` : null,
      ].filter(Boolean).join('. ') + '.',
    };
  }

  const views = [
    ['order', `Att beställa (${fmt(active.length)})`],
    ...(expedite.length ? [['expedite', `Påskynda (${fmt(expedite.length)})`]] : []),
    ...(upcoming.length ? [['upcoming', `Inom 14 dagar (${fmt(upcoming.length)})`]] : []),
    ...(rejected.length ? [['rejected', `Avfärdade (${fmt(rejected.length)})`]] : []),
  ];
  const activeView = views.some(([k]) => k === view) ? view : 'order';

  return (
    <div className="tab-content lt-overview">
      <TabLead
        eyebrow="Inköp" tone={brief.tone} basis={riskKpi?.basis}
        title={brief.title}
        lead={brief.lead}
        kpis={[
          { label: 'Förbrukning i risk', tone: critCount ? 'risk' : 'neutral',
            value: hasCost ? fmtMoney(critRisk || 0).v : fmt(critCount), unit: hasCost ? fmtMoney(critRisk || 0).u : 'artiklar',
            sub: critCount ? `${fmt(critCount)} kritiska artiklar tar slut innan ny leverans kan komma` : 'inga kritiska artiklar',
            basis: riskKpi?.basis,
            tooltip: 'Samma tal som i Översikten och sidhuvudet: artiklar som tar slut innan en ny leverans hinner komma.\nI risk = förbrukning som inte täcks innan påfyllning × inköpspris.' },
          { label: 'Att beställa', tone: 'capital',
            value: hasCost ? fmtMoney(countedValue).v : fmt(counted.length), unit: hasCost ? fmtMoney(countedValue).u : 'artiklar',
            sub: `${fmt(counted.length)} artiklar hos ${fmt(suppliers)} leverantörer${hasCost && moqHeld.length ? ` · ${fmtKr(valueOf(moqHeld))} MOQ att kontrollera` : ''}` },
          { label: 'Beställ idag', tone: todayCount ? 'warn' : 'neutral', value: fmt(todayCount), unit: 'artiklar',
            sub: [lateCount ? `varav ${fmt(lateCount)} för sent` : null, weekCount ? `${fmt(weekCount)} till inom 7 dagar` : null, expedite.length ? `${fmt(expedite.length)} att påskynda` : null].filter(Boolean).join(' · ') || 'sista dag är idag eller passerad',
            tooltip: 'Sista beställningsdag = den sista dagen du kan beställa utan att lagret tar slut:\nidag + (täcktid − ledtid). Täcktiden räknar med saldo och alla öppna order.' },
        ]}
        actions={buyActions.map(x => ({ ...x, onClick: () => setView(expedite.length && !toOrder.length ? 'expedite' : 'order') }))}
        aside={active.length > 0 && (
          <>
            <button className="lt-btn lt-btn-primary lt-btn-lg" disabled={exporting}
              onClick={() => doExport(approved.length ? approved : active, approved.length > 0)}>
              {exporting ? <span className="lt-spinner" style={{ width: 14, height: 14 }} /> : null}
              {approved.length ? `Exportera godkända (${fmt(approved.length)})` : 'Exportera alla förslag'}
            </button>
            <span className="lt-hint">Excel med en flik per leverantör</span>
            {exportError && <span className="lt-hint lt-crit-text">{exportError}</span>}
            {toOrder.length > 0 && (
              <div className="lt-po-progress" style={{ width: 220 }}>
                <div className="lt-minibar" role="img" aria-label={`${reviewed} av ${toOrder.length} granskade`}>
                  <span className="seg lt-po-progress-fill" style={{ width: `${Math.round(reviewed / toOrder.length * 100)}%` }} />
                </div>
                <span className="lt-hint lt-num">{fmt(reviewed)} av {fmt(toOrder.length)} granskade · {fmt(approved.length)} godkända{hasCost && approved.length ? ` för ${fmtKr(valueOf(approved))}` : ''}</span>
              </div>
            )}
          </>
        )}
        details={brief.text}
      />

      <section className="lt-panel">
        <div className="lt-panel-head lt-po-head">
          <div className="lt-seg" role="tablist">
            {views.map(([k, label]) => (
              <button key={k} role="tab" aria-selected={activeView === k} className={activeView === k ? 'is-active' : ''} onClick={() => setView(k)}>{label}</button>
            ))}
          </div>
          <div className="lt-po-filters">
            <div className="lt-seg" aria-label="ABC-klass">
              {['Alla', 'A', 'B', 'C'].map(c => (
                <button key={c} className={abc === c ? 'is-active' : ''} onClick={() => setAbc(c)}>{c}</button>
              ))}
            </div>
            <input className="lt-input lt-slot-search" placeholder="Sök artikel eller leverantör" value={query} onChange={e => setQuery(e.target.value)} aria-label="Sök" />
          </div>
        </div>

        {(activeView === 'order' || activeView === 'rejected') && (
          groupKeys.length === 0 ? <p className="lt-hint" style={{ padding: '16px 20px', margin: 0 }}>Inga artiklar matchar.</p> :
          groupKeys.map(k => {
            const list = groups[k];
            const pending = list.filter(a => stOf(a) === 'pending');
            const showAll = expanded[k];
            const shown = showAll ? list : list.slice(0, 25);
            const first = list[0];
            return (
              <div className="lt-po-group" key={k}>
                <div className="lt-po-group-head">
                  <div>
                    <h4>{k}</h4>
                    <span className="lt-hint lt-num">
                      {fmt(list.length)} {list.length === 1 ? 'rad' : 'rader'}{hasCost ? ` · ${fmtKr(valueOf(list))}` : ''} ·{' '}
                      {first.late_days > 0 ? 'redan för sent för några' : `första sista dag ${relDay(first.last_order_date)}`}
                    </span>
                  </div>
                  {activeView === 'order' && (
                    <div className="lt-po-btns">
                      {pending.length > 0 && (
                        <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => pending.forEach(a => decide(a.article, { ...(decisions[a.article] || {}), qty: qtyOf(a), status: 'approved' }))}>Godkänn alla ({fmt(pending.length)})</button>
                      )}
                      <button className="lt-btn lt-btn-ghost lt-btn-sm" disabled={exporting}
                        onClick={() => { const ap = list.filter(a => stOf(a) === 'approved'); doExport(ap.length ? ap : list, ap.length > 0); }}>Exportera</button>
                    </div>
                  )}
                </div>
                <div className="lt-slot-table-wrap">
                  <table className="lt-slot-table lt-po-table">
                    <thead>
                      <tr>
                        <th>Artikel</th><th>Läge</th><th>Beställ senast</th><th className="num">Räcker</th>
                        <th className="num">Antal</th><th className="num">Belopp</th><th>Beslut</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map(a => <PurchaseLine key={a.article} a={a} dec={decisions[a.article]} onDecide={decide} hasCost={hasCost}
                        earlier={decisions[a.article]?.analysis && decisions[a.article].analysis !== thisRun ? decisions[a.article].decided_at : null} />)}
                    </tbody>
                  </table>
                </div>
                {list.length > shown.length && (
                  <div className="lt-slot-more"><button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => setExpanded(e => ({ ...e, [k]: true }))}>Visa alla {fmt(list.length)}</button></div>
                )}
              </div>
            );
          })
        )}

        {activeView === 'expedite' && (
          <div className="lt-slot-table-wrap">
            <table className="lt-slot-table">
              <thead><tr><th>Artikel</th><th>Leverantör</th><th className="num">Beställt</th><th>Leverans väntas</th><th>Saldot räcker till</th><th>Läge</th></tr></thead>
              <tbody>
                {expedite.filter(matches).map(a => (
                  <tr key={a.article}>
                    <td><div className="lt-slot-art">{a.name || a.article}</div><div className="lt-mono lt-subtle lt-slot-id">{a.article}</div></td>
                    <td>{a.supplier || '—'}</td>
                    <td className="num lt-num">{fmt(a.ordered_qty)} st</td>
                    <td className="lt-num">{a.eta_date ? `${shortDate(a.eta_date)}${a.order_late ? ' · försenad' : ''}` : 'datum saknas'}</td>
                    <td className="lt-num">{a.out_of_stock ? 'slut nu' : `${shortDate(a.stockout_date)} (${relDay(a.stockout_date)})`}</td>
                    <td className="lt-slot-reason">{a.order_late ? 'Leveransen är försenad — kontakta leverantören' : 'Saldot tar slut innan leveransen — be om tidigare leverans'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {activeView === 'upcoming' && (
          <div className="lt-slot-table-wrap">
            <table className="lt-slot-table">
              <thead><tr><th>Artikel</th><th>Leverantör</th><th>Beställ</th><th className="num">Räcker</th><th className="num">Förväntat antal</th></tr></thead>
              <tbody>
                {upcoming.filter(matches).map(a => {
                  const moq = Math.max(1, Number(a.moq) || 1);
                  const need = Math.max(0, (a.order_up_to ?? 0) - (a.effective_stock ?? 0));
                  return (
                    <tr key={a.article}>
                      <td><div className="lt-slot-art">{a.name || a.article}</div><div className="lt-mono lt-subtle lt-slot-id">{a.article}</div></td>
                      <td>{a.supplier || '—'}</td>
                      <td className="lt-num"><b>{relDay(a.order_by_date)}</b> <span className="lt-subtle">{shortDate(a.order_by_date)}</span></td>
                      <td className="num lt-num">{nf(a.coverage_days, 0)} d</td>
                      <td className="num lt-num">{fmt(Math.ceil(need / moq) * moq)} st</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <p className="lt-hint lt-slot-method">
        Så räknar vi: en artikel ska beställas när lagerpositionen (saldo + alla öppna order) når beställningspunkten, alltså förbrukningen under ledtiden plus säkerhetslager.
        Förslaget fyller upp till beställningspunkten plus 30 dagars förbrukning, avrundat uppåt till hel förpackning. Sista beställningsdag är sista dagen du kan beställa innan lagret tar slut.
        {' '}{customer?.id ? `Dina beslut sparas på ${customer.name} och finns kvar vid nästa uppladdning. Ändrade antal gäller bara den här analysen.` : 'Dina beslut sparas i den här webbläsaren för den här analysen. Välj en kund på startsidan så sparas de till nästa uppladdning.'}
      </p>
    </div>
  );
}


// ─── SLOTTING v4 — plockklass, zon efter kapacitet, klassbyten ───────────
// Plockklasser visas med ord så att de inte blandas ihop med värde-ABC (koderna A–D finns kvar i datan)
const PICK_LABEL = { A: 'Snabb', B: 'Medel', C: 'Långsam', D: 'Ingen', U: 'Ingen klass' };
const pickLabel = (c) => PICK_LABEL[c] || c || '—';
function PickChip({ c }) {
  return <span className={`lt-pick p${c || 'U'}`}>{pickLabel(c)}</span>;
}
const SLOT_DIR = { 'NÄRMARE': { label: 'Närmare', tone: 'info' }, 'LÄNGRE BORT': { label: 'Gör plats', tone: 'muted' } };
const CHG_LABEL = { UPP: 'Upp', NED: 'Ned' };

function slotCsv(rows) {
  const head = ['Ordning', 'Artikelnummer', 'Benämning', 'Plockklass', 'Plock per dag', 'Nuvarande plats', 'Nuvarande zon', 'Ny zon', 'Riktning', 'Gör först', 'Skäl'];
  const esc = (x) => { const t = String(x ?? ''); return /[;"\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const lines = rows.map(a => [a.move_rank || '', a.article, a.name, pickLabel(a.slot_class), String(a.pick_velocity ?? '').replace('.', ','),
    a.loc_original, a.loc, a.recommended_zone, a.needs_location ? 'Placera' : (SLOT_DIR[a.move_direction]?.label || ''),
    a.move_top ? 'Ja' : '', a.move_reason].map(esc).join(';'));
  const blob = new Blob(['﻿' + [head.join(';'), ...lines].join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const el = document.createElement('a');
  el.href = url; el.download = 'logitide-flyttlista.csv'; el.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function SlottingTab({ data }) {
  const { summary, articles = [] } = data;
  const [view, setView] = useState('top');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(50);
  const customer = useCustomer();
  // Med kund: avbockade flyttar sparas på kunden och finns kvar vid nästa uppladdning
  const [done, setDone] = useState(() => customer?.id
    ? Object.fromEntries(Object.entries(lsGetJSON(ck('logitide-flytt', customer), {})).filter(([, v]) => v?.done).map(([k]) => [k, true]))
    : {});
  const toggleDone = (art) => {
    const v = !done[art];
    setDone(d => ({ ...d, [art]: v }));
    if (customer?.id) {
      const key = ck('logitide-flytt', customer);
      const all = lsGetJSON(key, {});
      if (v) all[art] = { done: true, decided_at: new Date().toISOString().slice(0, 10) }; else delete all[art];
      lsSetJSON(key, all);
      saveCustomerDecision('moves', art, v ? all[art] : null);
    }
  };

  if (summary.slotting_version !== '2') {
    return (
      <div className="tab-content">
        <section className="lt-panel lt-panel-pad">
          <h3 style={{ margin: 0 }}>Slotting</h3>
          <p className="lt-hint">Den här analysen gjordes med en äldre version. Kör analysen igen för att få plockklasser och flyttlista.</p>
        </section>
      </div>
    );
  }

  const placementKnown = summary.placement_known;
  const counts = summary.slot_class_counts || {};
  // Samma uppdelning som Datakontroll: Ingen plock = förbrukning 0 + förbrukning saknas i filen
  const noPickMissing = articles.filter(a => a.slot_class === 'D' && a.demand_missing).length;
  const measuredNoDemand = articles.filter(a => a.slot_unit_measured && !a.demand_missing && !(a.demand_per_day > 0)).length;
  const zones = summary.slot_zones || [];
  const moves = articles.filter(a => a.suggest_move).sort((a, b) => (a.move_rank || 0) - (b.move_rank || 0));
  const unplaced = articles.filter(a => a.needs_location).sort((a, b) => (b.pick_velocity || 0) - (a.pick_velocity || 0));
  const changes = articles.filter(a => a.slot_class_change === 'UPP' || a.slot_class_change === 'NED')
    .sort((a, b) => (b.pick_velocity || 0) - (a.pick_velocity || 0));
  const noLocList = !placementKnown ? articles.filter(a => !a.special_zone && (a.pick_velocity || 0) > 0)
    .sort((a, b) => (b.pick_velocity || 0) - (a.pick_velocity || 0)) : [];

  const lists = {
    top: moves.filter(a => a.move_top),
    all: moves,
    changes,
    unplaced: placementKnown ? unplaced : noLocList,
  };
  const q = query.trim().toLowerCase();
  const rowsFor = (k) => (lists[k] || []).filter(a => !q || String(a.article).toLowerCase().includes(q) || String(a.name || '').toLowerCase().includes(q));
  const zoneA = zones[0];
  // Plock per dag med fast antal decimaler (1,0 i stället för 1) så att talen i zonraden går att jämföra
  const fmtV = (x) => (x == null || Number.isNaN(Number(x)) ? '—'
    : Number(x).toLocaleString('sv-SE', { minimumFractionDigits: x < 1 ? 2 : 1, maximumFractionDigits: x < 1 ? 2 : 1 }));

  const pk = data.pick;
  const slotActions = (data.start?.actions || []).filter(x => x.tab === 'slotting');
  let brief;
  if (!placementKnown) {
    brief = { title: `${fmt(articles.length)} artiklar har fått en plockklass`,
      text: summary.has_raw_location
        ? 'Filen har lagerplatser, men de kunde inte kopplas till zoner. Logitide föreslår en zon per artikel utifrån hur ofta den plockas. Ställ in zoner under Inställningar och kör analysen igen för att få en flyttlista.'
        : 'Filen saknar lagerplatser, så Logitide föreslår en zon per artikel utifrån hur ofta den plockas. Lägg till lagerplats i filen för att få en flyttlista.' };
  } else if (summary.articles_to_move === 0) {
    brief = { title: 'Alla artiklar står i rätt zon', text: 'Ingen flytt behövs utifrån plockfrekvensen just nu.' };
  } else {
    brief = { title: `${fmt(summary.moves_top_closer)} ${summary.moves_top_closer === 1 ? 'flytt ger' : 'flyttar ger'} 80 % av vinsten`,
      text: `${fmt(summary.articles_to_move)} artiklar står i fel zon utifrån plockfrekvens och utrymme. ` +
        (zoneA ? `Zon ${zoneA.zone} plockas i snitt ${fmtV(zoneA.avg_velocity)} st/dag per artikel i dag, ${fmtV(zoneA.avg_velocity_after)} efter flyttarna. ` : '') +
        (data.pick?.moves?.length ? `Vill du börja smått: de ${fmt(data.pick.moves.length)} platsbytena under Plockrutter (samma som på startsidan) kortar gångvägen mest.` : '') };
  }

  const views = [
    ...(placementKnown ? [['top', `Gör först (${fmt(lists.top.length)})`], ['all', `Alla flyttar (${fmt(moves.length)})`]] : []),
    ...(changes.length ? [['changes', `Klassbyten (${fmt(changes.length)})`]] : []),
    ...((placementKnown ? unplaced.length : noLocList.length) ? [['unplaced', placementKnown ? `Saknar plats (${fmt(unplaced.length)})` : `Föreslagen zon (${fmt(noLocList.length)})`]] : []),
  ];
  const activeView = views.some(([k]) => k === view) ? view : (views[0]?.[0] || 'top');
  // v3.2: tabellen läser den lista som fliken faktiskt visar (tidigare var den tom när fliken byttes automatiskt)
  const rows = rowsFor(activeView);

  return (
    <div className="tab-content lt-overview">
      <TabLead
        eyebrow="Slotting" tone="good" basis={pk ? { basis: pk.basis, why: pk.basis_note } : null}
        title={pk?.walk_hours_saved_per_year != null
          ? `Plockarna kan gå ${nf(pk.walk_hours_saved_per_year, 1)} timmar mindre per år`
          : brief.title}
        lead={pk?.walk_hours_saved_per_year != null ? brief.title + '.' : null}
        kpis={pk?.meters_per_day ? [
          { label: 'Gångtid att spara', tone: 'hours', value: nf(pk.walk_hours_saved_per_year, 1), unit: 'h/år',
            sub: 'med smartare plockrundor och flyttar', basis: { basis: pk.basis, why: pk.basis_note } },
          { label: 'Gångväg per dag', tone: 'neutral', value: fmt(pk.meters_per_day.moved_m), unit: 'm',
            sub: `i dag ${fmt(pk.meters_per_day.base_m)} m · ${nf(pk.saving_pct?.routes_and_moves, 1)} % kortare` },
        ] : []}
        actions={slotActions}
        aside={(moves.length > 0 || noLocList.length > 0) && (
          <button className="lt-btn lt-btn-primary lt-btn-lg" onClick={() => slotCsv(placementKnown ? moves : noLocList)}>
            Exportera flyttlista
          </button>
        )}
        details={brief.text}
      />

      {summary.slot_unit_measured_count > 0 && (
        <p className="lt-hint" style={{ margin: '0 0 12px' }}>
          {fmt(summary.slot_unit_measured_count)} artiklar har enhet som liter, meter eller kg. Förbrukningen säger inte hur ofta de plockas, så de har ingen plockklass och flyttas inte. Placera dem efter bedömning.{measuredNoDemand > 0 ? ` ${fmt(measuredNoDemand)} av dem saknar förbrukning.` : ''}
        </p>
      )}
      <div className="lt-kpi-row">
        {['A', 'B', 'C', 'D'].map(c => (
          <KpiTile key={c} label={`${pickLabel(c)} plock`} value={fmt(counts[c] || 0)}
            sub={{ A: 'de första 80 % av plocken', B: 'nästa 15 %', C: 'sista 5 %',
              D: noPickMissing > 0 ? `${fmt((counts.D || 0) - noPickMissing)} utan förbrukning · ${fmt(noPickMissing)} saknar förbrukning i filen` : 'ingen förbrukning' }[c]}
            tooltip={"Plockklassen (Snabb, Medel, Långsam, Ingen) bygger på förbrukning per dag, alltså hur ofta artikeln plockas. Den är inte samma sak som ABC-klassen under ABC/XYZ, som bygger på värde och styr inköp."} />
        ))}
        <KpiTile label="Rätt zon" value={placementKnown ? `${fmt(summary.correct_zone_count)}` : '—'}
          unit={placementKnown ? ` av ${fmt(summary.placed_articles)}` : null}
          sub={placementKnown ? (summary.special_zone_articles ? `${fmt(summary.special_zone_articles)} i specialzoner räknas inte` : 'utifrån plockfrekvens och utrymme') : 'Kräver lagerplats i filen'}
          tooltip={"Zonerna fylls i ordning med de artiklar som plockas oftast, upp till det antal platser zonen har i dag.\nArtiklar inom 3 % från en zongräns står kvar för att undvika onödiga flyttar."} />
      </div>

      <PickPanel pick={data.pick} scene={data.scene3d} heatmap={data.start?.heatmap} />

      {placementKnown && zones.length > 0 && (
        <section className="lt-panel lt-panel-pad">
          <div className="lt-panel-head flat">
            <h3>Zoner</h3>
            <span className="lt-hint">plock per artikel och dag, i dag och efter flyttarna</span>
          </div>
          <div className="lt-slot-zones">
            {zones.map(z => {
              const pct = z.capacity ? Math.round(z.correct / z.capacity * 100) : 0;
              return (
                <div className="lt-slot-zone" key={z.zone}>
                  <span className="lt-abc-key kA">{z.zone}</span>
                  <div className="lt-slot-zone-main">
                    <div className="lt-slot-zone-top">
                      <b className="lt-num">{fmt(z.capacity)} platser</b>
                      <span className="lt-hint lt-num">{fmt(z.correct)} rätt · {fmt(z.move_in)} in · {fmt(z.move_out)} ut</span>
                    </div>
                    <div className="lt-abc-track" title={`${pct} % står rätt`}><i style={{ width: `${Math.max(2, pct)}%` }} /></div>
                  </div>
                  <div className="lt-slot-zone-v lt-num">
                    <span>{fmtV(z.avg_velocity)}</span><span className="lt-subtle">→</span><b>{fmtV(z.avg_velocity_after)}</b>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {summary.slot_prev_source && (
        <div className="lt-datacheck">
          <div className="lt-datacheck-row">
            <span className="lt-eyebrow">Klassbyten</span>
            <span className="lt-datacheck-text">
              Jämfört med {summary.slot_prev_source === 'fil' ? 'klasserna i er fil' : summary.slot_prev_source}:{' '}
              <b>{fmt(summary.slot_changes_up)}</b> upp, <b>{fmt(summary.slot_changes_down)}</b> ned
              {summary.slot_held_by_margin > 0 ? `, ${fmt(summary.slot_held_by_margin)} behåller sin klass eftersom de ligger nära gränsen` : ''}.
            </span>
          </div>
        </div>
      )}

      {views.length > 0 && (
        <section className="lt-panel">
          <div className="lt-panel-head">
            <div className="lt-seg" role="tablist">
              {views.map(([k, label]) => (
                <button key={k} role="tab" aria-selected={activeView === k} className={activeView === k ? 'is-active' : ''}
                  onClick={() => { setView(k); setLimit(50); }}>{label}</button>
              ))}
            </div>
            <input className="lt-input lt-slot-search" placeholder="Sök artikel" value={query} onChange={e => setQuery(e.target.value)} aria-label="Sök artikel" />
          </div>
          <div className="lt-slot-table-wrap">
            <table className="lt-slot-table">
              <thead>
                <tr>
                  {activeView !== 'changes' && activeView !== 'unplaced' && <th>#</th>}
                  <th>Artikel</th>
                  <th>Plockklass</th>
                  <th className="num">Plock/dag</th>
                  {activeView === 'changes' ? <th>Tidigare → nu</th> : <th>Zon</th>}
                  <th>Skäl</th>
                  {(activeView === 'top' || activeView === 'all') && <th>Klar</th>}
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, limit).map(a => (
                  <tr key={a.article} className={done[a.article] ? 'is-done' : ''}>
                    {activeView !== 'changes' && activeView !== 'unplaced' && <td className="lt-mono lt-subtle">{a.move_rank}</td>}
                    <td>
                      <div className="lt-slot-art">{a.name || a.article}</div>
                      <div className="lt-mono lt-subtle lt-slot-id">{a.article}{a.loc_original && a.loc_original !== 'nan' && a.loc_original !== 'Okänd' ? ` · ${a.loc_original}` : ''}</div>
                    </td>
                    <td><PickChip c={a.slot_class} /></td>
                    <td className="num lt-num">{fmtV(a.pick_velocity || 0)}</td>
                    {activeView === 'changes' ? (
                      <td><span>{pickLabel(a.slot_class_prev)} → {pickLabel(a.slot_class)}</span>{' '}
                        <span className={`lt-action-type ${a.slot_class_change === 'UPP' ? 'info' : 'muted'}`}>{CHG_LABEL[a.slot_class_change]}</span></td>
                    ) : (
                      <td className="lt-slot-zone-cell">
                        {a.suggest_move && <span className={`lt-action-type ${SLOT_DIR[a.move_direction]?.tone || 'muted'}`}>{SLOT_DIR[a.move_direction]?.label}</span>}
                        <span className="lt-num">{a.suggest_move ? `${a.loc} → ${a.recommended_zone}` : a.recommended_zone ? `Zon ${a.recommended_zone}` : 'Efter bedömning'}</span>
                      </td>
                    )}
                    <td className="lt-slot-reason">{a.move_reason || (activeView === 'changes' ? `Plockas ${fmtRate(a.pick_velocity || 0)}` : '')}</td>
                    {(activeView === 'top' || activeView === 'all') && (
                      <td><input type="checkbox" checked={!!done[a.article]} aria-label={`Markera ${a.article} som flyttad`}
                        onChange={() => toggleDone(a.article)} /></td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rows.length > limit && (
            <div className="lt-slot-more">
              <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => setLimit(l => l + 100)}>Visa fler ({fmt(rows.length - limit)} kvar)</button>
            </div>
          )}
          {rows.length === 0 && <p className="lt-hint" style={{ padding: '16px 20px', margin: 0 }}>Inga artiklar matchar.</p>}
        </section>
      )}

      <p className="lt-hint lt-slot-method">
        Så räknar vi: artiklarna sorteras efter förbrukning per dag. Plockklass Snabb är de som står för de första 80 % av plocken, Medel nästa 15 %, Långsam resten och Ingen saknar förbrukning. Plockklassen är inte samma sak som värde-ABC.
        Zonerna fylls i ordning med de snabbaste artiklarna upp till det antal platser zonen har i dag. En artikel byter klass eller zon först när den är mer än 3 % från gränsen, så att små svängningar inte ger nya flyttar.
        {summary.special_zone_articles > 0 ? ' Specialzoner som kyl och extern flyttas aldrig.' : ''}
      </p>
    </div>
  );
}


// ─── Datakontroll: avvikelser att känna till innan resultatet visas ───────
const ALERT_STYLE = {
  stopp:   { label: 'Kontrollera först', color: 'var(--red)',    bg: 'var(--red-soft, rgba(239,68,68,.12))' },
  varning: { label: 'Varning',           color: 'var(--orange)', bg: 'var(--orange-soft)' },
  info:    { label: 'Bra att veta',      color: 'var(--text3)',  bg: 'transparent' },
};
function DataAlertsPanel({ alerts }) {
  const [open, setOpen] = useState(false);
  if (!alerts?.length) return null;
  const main = alerts.filter(a => a.level !== 'info');
  const shown = open ? alerts : (main.length ? main : alerts.slice(0, 1));
  const hasStop = alerts.some(a => a.level === 'stopp');
  return (
    <section className="lt-panel lt-panel-pad" style={{ marginBottom: 16, borderLeft: `4px solid ${hasStop ? 'var(--red)' : 'var(--orange)'}` }}>
      <div className="lt-panel-head flat">
        <div>
          <div className="lt-eyebrow">Datakontroll</div>
          <h3 style={{ margin: 0 }}>{hasStop ? 'Kontrollera detta med kunden innan du visar resultatet' : `${alerts.length} saker att känna till om datan`}</h3>
        </div>
        {(alerts.length > shown.length || open) && (
          <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => setOpen(v => !v)} aria-expanded={open}>
            {open ? 'Visa färre' : `Visa alla ${alerts.length}`}
          </button>
        )}
      </div>
      <div style={{ display: 'grid', gap: 10, marginTop: 10 }}>
        {shown.map(a => {
          const st = ALERT_STYLE[a.level] || ALERT_STYLE.info;
          return (
            <div key={a.key} style={{ display: 'grid', gridTemplateColumns: '140px 1fr', gap: 12, alignItems: 'start' }}>
              <span className="lt-chip" style={{ color: st.color, background: st.bg, borderColor: 'transparent', justifySelf: 'start' }}>
                <span className="dot" />{st.label}
              </span>
              <div>
                <b>{a.title}</b>
                <div className="lt-hint" style={{ margin: '2px 0 0' }}>{a.text} <b style={{ color: 'var(--text)' }}>Gör så här:</b> {a.action}</div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

// ─── Orderprofil: toppar, veckodag och timme, Pareto, samplock, bemanning ─
function BarRows({ rows, label, value, fmtV = (v) => nf(v, 1), color = 'var(--blue)', highlight }) {
  const max = Math.max(...rows.map(value), 1);
  return (
    <div className="lt-ord-bars">
      {rows.map((r, i) => (
        <div key={i} className="lt-ord-bar">
          <span>{label(r)}</span>
          <div><i style={{ width: `${Math.max(1, value(r) / max * 100)}%`, background: highlight && highlight(r) ? 'var(--red)' : color }} /></div>
          <b>{fmtV(value(r))}</b>
        </div>
      ))}
    </div>
  );
}

function OrdersTab({ data }) {
  const o = data.orders;
  if (!o) return null;
  const v = o.volume, d = o.daily, s = o.staffing, p = o.pareto;
  const peakWd = Math.max(...o.weekday.map(x => x.avg_lines));
  const peakH = o.hour ? Math.max(...o.hour.map(x => x.avg_lines)) : null;
  const peakDay = o.weekday.find(x => x.avg_lines === peakWd);
  return (
    <div className="tab-content lt-overview">
      <TabLead
        eyebrow="Orderprofil" tone="good" basis={o.basis}
        title={`${nf(p.share_articles_for_80pct, 0)} % av artiklarna står för 80 % av plocken`}
        lead={`Toppdagarna har ${nf(d.p95, 0)} rader, ${nf((d.peak_factor - 1) * 100, 0)} % mer än en vanlig dag.${s.peak_hour != null ? ` Mest plockas kl ${s.peak_hour}.` : ''}`}
        kpis={[
          { label: 'Rader per dag', tone: 'neutral', value: nf(d.avg, 0), unit: 'rader',
            sub: `${nf(o.per_order.avg_lines, 1)} rader per order · ${fmt(v.orders)} ordrar` },
          { label: 'Toppdag (P95)', tone: 'warn', value: nf(d.p95, 0), unit: 'rader',
            sub: `${nf(d.peak_factor, 2)} gånger snittet · max ${fmt(d.max)}` },
          { label: 'Plockare en toppdag', tone: 'hours', value: nf(s.pickers_p95_day, 1), unit: 'plockare',
            sub: `vid ${nf(s.lines_per_hour, 0)} rader/timme, ${nf(s.hours_per_day, 0)} h`, basis: s.basis },
        ]}
        actions={peakDay ? [{ key: 'peak', kind: 'time',
          title: `Planera bemanningen efter ${peakDay.day.toLowerCase()}${s.peak_hour != null ? ` och kl ${s.peak_hour}` : ''}`,
          why: `${peakDay.day} är veckans tyngsta dag med ${nf(peakDay.avg_lines, 0)} rader i snitt.`,
          value_text: nf(d.p95, 0), value_unit: 'rader', value_label: 'en toppdag' }] : []}
        details={`Underlaget är ${fmt(v.lines)} orderrader på ${fmt(v.active_days)} dagar, från ${v.first} till ${v.last}. Toppdag = den 95:e percentilen av raderna per dag. Plockare = rader en toppdag delat med ${nf(s.lines_per_hour, 0)} rader per timme och ${nf(s.hours_per_day, 0)} timmar.`}
      />

      <div className="lt-ord-grid">
        <section className="lt-panel lt-panel-pad">
          <h3 className="lt-start-h3">Per veckodag</h3>
          <p className="lt-hint" style={{ margin: '0 0 10px' }}>Snitt rader per dag. Rött är den tyngsta dagen.</p>
          <BarRows rows={o.weekday.filter(x => x.avg_lines > 0 || ['Lördag', 'Söndag'].indexOf(x.day) < 0)} label={r => r.day} value={r => r.avg_lines}
            fmtV={x => nf(x, 0)} highlight={r => r.avg_lines === peakWd} />
        </section>
        {o.hour && (
          <section className="lt-panel lt-panel-pad">
            <h3 className="lt-start-h3">Per timme</h3>
            <p className="lt-hint" style={{ margin: '0 0 10px' }}>Snitt rader per timme en arbetsdag, och plockare som behövs.</p>
            <BarRows rows={o.hour} label={r => `kl ${String(r.hour).padStart(2, '0')}`} value={r => r.avg_lines}
              fmtV={x => `${nf(x, 0)} · ${Math.ceil(x / s.lines_per_hour)} pl.`} highlight={r => r.avg_lines === peakH} />
          </section>
        )}
        <section className="lt-panel lt-panel-pad">
          <h3 className="lt-start-h3">Per månad</h3>
          <BarRows rows={o.monthly} label={r => r.month} value={r => r.lines} fmtV={x => fmt(x)} color="var(--purple)" />
        </section>
        <section className="lt-panel lt-panel-pad">
          <h3 className="lt-start-h3">Ordrarnas storlek</h3>
          <p className="lt-hint" style={{ margin: '0 0 10px' }}>Antal ordrar efter antal rader.</p>
          <BarRows rows={o.per_order.distribution} label={r => `${r.label} ${r.label === '1' ? 'rad' : 'rader'}`} value={r => r.orders} fmtV={x => fmt(x)} color="var(--green)" />
        </section>
      </div>

      <div className="lt-ord-grid">
        <section className="lt-panel lt-panel-pad">
          <h3 className="lt-start-h3">Plockklass efter orderrader</h3>
          <p className="lt-hint" style={{ margin: '0 0 10px' }}>Det här styr var artiklarna ska stå. Värde-ABC under ABC/XYZ styr inköp.</p>
          <div className="lt-ord-abc">
            {['A', 'B', 'C'].map(k => (
              <div key={k}><b>{fmt(p.abc_by_lines[k])}</b><span>{k === 'A' ? '80 % av raderna' : k === 'B' ? 'nästa 15 %' : 'sista 5 %'}</span><em>{k}</em></div>
            ))}
          </div>
          <table className="lt-slot-table" style={{ marginTop: 12 }}>
            <thead><tr><th>Mest plockade</th><th className="num">Rader</th></tr></thead>
            <tbody>{p.top.slice(0, 6).map(t => <tr key={t.article}><td className="lt-mono">{t.article}</td><td className="num lt-num">{fmt(t.lines)}</td></tr>)}</tbody>
          </table>
        </section>
        <section className="lt-panel lt-panel-pad">
          <h3 className="lt-start-h3">Plockas ofta tillsammans</h3>
          <p className="lt-hint" style={{ margin: '0 0 10px' }}>Par som bör stå nära varandra. Lyft 10 betyder tio gånger oftare än slumpen.</p>
          {o.copick.pairs.length === 0 ? <p className="lt-hint">Inga par förekommer i minst tre ordrar.</p> : (
            <table className="lt-slot-table">
              <thead><tr><th>Artikel</th><th>och</th><th className="num">Ordrar</th><th className="num">Lyft</th></tr></thead>
              <tbody>{o.copick.pairs.slice(0, 10).map(x => (
                <tr key={x.a + x.b}><td className="lt-mono">{x.a}</td><td className="lt-mono">{x.b}</td><td className="num lt-num">{fmt(x.orders)}</td><td className="num lt-num">{nf(x.lift, 1)}</td></tr>
              ))}</tbody>
            </table>
          )}
        </section>
      </div>
    </div>
  );
}

// ─── Kategorisering som styr: policy, kurva och uppspelning ───────────────
const DT_COLORS = { 'jämn': 'var(--green)', 'oregelbunden': 'var(--blue)', 'sporadisk': 'var(--orange)', 'klumpig': 'var(--red)', 'för lite data': 'var(--text3)' };

function ServiceCurve({ curve }) {
  const ref = React.useRef(null);
  const [w, setW] = useState(560);
  React.useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, e.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  const pts = curve?.points || [];
  if (pts.length < 2) return null;
  const h = 220, pl = 64, pr = 16, pt = 14, pb = 34;
  const xs = pts.map(p => p.service_pct), ys = pts.map(p => p.ss_value_sek);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y1 = Math.max(...ys, curve.current_ss_value_sek || 0) * 1.08;
  const X = v => pl + (v - x0) / (x1 - x0) * (w - pl - pr);
  const Y = v => pt + (1 - v / y1) * (h - pt - pb);
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.service_pct).toFixed(1)},${Y(p.ss_value_sek).toFixed(1)}`).join(' ');
  const cur = curve.current_ss_value_sek;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map(t => t * y1);
  const p95 = pts.find(p => p.service_pct === 95), p98 = pts.find(p => p.service_pct === 98);
  return (
    <div ref={ref} style={{ width: '100%' }}>
      <svg width={w} height={h} role="img" aria-label="Säkerhetslagrets värde i kronor mot servicenivå">
        {ticks.map((t, i) => (
          <g key={i}>
            <line x1={pl} x2={w - pr} y1={Y(t)} y2={Y(t)} stroke="var(--border)" strokeWidth="1" />
            <text x={pl - 8} y={Y(t) + 4} textAnchor="end" fontSize="11" fill="var(--text2)">{fmtMoney(t).v} {fmtMoney(t).u}</text>
          </g>
        ))}
        {pts.filter((p, i) => i === 0 || i === pts.length - 1 || (X(p.service_pct) - X(pts[i - 1].service_pct) > 26 && X(pts[pts.length - 1].service_pct) - X(p.service_pct) > 26))
          .map(p => <text key={p.service_pct} x={X(p.service_pct)} y={h - 12} textAnchor="middle" fontSize="11" fill="var(--text2)">{nf(p.service_pct, 1).replace(',0', '')}</text>)}
        <path d={path} fill="none" stroke="var(--blue)" strokeWidth="2.5" />
        {pts.map(p => <circle key={p.service_pct} cx={X(p.service_pct)} cy={Y(p.ss_value_sek)} r="3.5" fill="var(--blue)"><title>{`${nf(p.service_pct, 1)} %: ${fmtKr(p.ss_value_sek)}`}</title></circle>)}
        {cur > 0 && (
          <g>
            <line x1={pl} x2={w - pr} y1={Y(cur)} y2={Y(cur)} stroke="var(--text)" strokeDasharray="4 4" strokeWidth="1" />
            <text x={pl + 8} y={Y(cur) - 6} textAnchor="start" fontSize="11" fill="var(--text)">Säkerhetslager i dag {fmtMoney(cur).v} {fmtMoney(cur).u}</text>
          </g>
        )}
        <text x={(pl + w - pr) / 2} y={h} textAnchor="middle" fontSize="11" fill="var(--text3)">Servicenivå, % (cykelservice)</text>
      </svg>
      {p95 && p98 && (
        <p className="lt-hint" style={{ margin: '6px 0 0' }}>
          Att gå från 95 % till 98 % kostar <b>{fmtKr(p98.ss_value_sek - p95.ss_value_sek)}</b> mer i säkerhetslager.
        </p>
      )}
    </div>
  );
}

function CategoryPanel({ category }) {
  if (!category?.matrix) return null;
  const m = category.matrix, rp = category.replay;
  const types = Object.entries(m.demand_types || {}).sort((a, b) => b[1] - a[1]);
  const total = types.reduce((s, [, n]) => s + n, 0) || 1;
  const cell = (a, x) => m.cells.find(c => c.abc === a && c.xyz === x) || {};
  const methodTxt = (ms) => Object.entries(ms || {}).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${fmt(n)}`).join(' · ');
  const delta = m.ss_policy_delta_sek || 0;
  return (
    <section className="lt-panel lt-panel-pad lt-cat" style={{ marginBottom: 16 }}>
      <div className="lt-eyebrow">Kategorisering</div>
      <h2 className="lt-cat-h2">Varje ruta får sin servicenivå och sin metod</h2>
      <p className="lt-hint" style={{ margin: '0 0 14px', maxWidth: 760 }}>
        ABC efter värde gånger XYZ efter variation. Jämna artiklar räknas med normalfördelning. Sporadiska och klumpiga får säkerhetslager ur sina faktiska uttag, eftersom normalfördelningen ger fel svar för dem. Utgående artiklar får inget säkerhetslager.
      </p>

      <div className="lt-cat-types" role="img" aria-label="Fördelning av efterfrågetyper">
        {types.map(([t, n]) => <i key={t} style={{ width: `${n / total * 100}%`, background: DT_COLORS[t] || 'var(--text3)' }} title={`${t}: ${fmt(n)}`} />)}
      </div>
      <div className="lt-cat-legend">
        {types.map(([t, n]) => <span key={t}><span className="lt-cat-dot" style={{ background: DT_COLORS[t] }} />{t[0].toUpperCase() + t.slice(1)} <b>{fmt(n)}</b></span>)}
        {m.lifecycle?.['utgående'] ? <span>Utgående <b>{fmt(m.lifecycle['utgående'])}</b></span> : null}
        {m.lifecycle?.ny ? <span>Nya <b>{fmt(m.lifecycle.ny)}</b></span> : null}
      </div>

      <div className="lt-cat-grid">
        <div className="lt-cat-matrix">
          <span />
          {['X', 'Y', 'Z'].map(x => <span key={x} className="lt-cat-axis">{x} {x === 'X' ? 'jämn' : x === 'Y' ? 'varierar' : 'oförutsägbar'}</span>)}
          {['A', 'B', 'C'].map(a => (
            <React.Fragment key={a}>
              <span className="lt-cat-axis">{a}</span>
              {['X', 'Y', 'Z'].map(x => {
                const c = cell(a, x);
                return (
                  <div key={x} className={`lt-cat-cell${c.count ? '' : ' is-empty'}`} title={methodTxt(c.methods)}>
                    <b>{fmt(c.count || 0)}</b><span>artiklar</span>
                    {c.count ? <>
                      <span className="lt-cat-val">{fmtMoney(c.stock_value_sek).v} {fmtMoney(c.stock_value_sek).u}</span>
                      {c.service_target_pct != null && <span className="lt-cat-tgt">Mål {nf(c.service_target_pct, 1)} %</span>}
                    </> : null}
                  </div>
                );
              })}
            </React.Fragment>
          ))}
        </div>
        <div>
          <h3 className="lt-start-h3">Vad kostar servicenivån?</h3>
          <ServiceCurve curve={category.curve} />
        </div>
      </div>

      <div className="lt-cat-foot">
        <div>
          <div className="lt-eyebrow">Policyn mot motorn</div>
          <p style={{ margin: '4px 0 0' }}>
            {delta === 0 ? 'Policyn ger samma säkerhetslager som i dag för den här filen.'
              : <>Med metod per kategori blir säkerhetslagret <b>{fmtKr(Math.abs(delta))} {delta < 0 ? 'lägre' : 'högre'}</b>.</>}
          </p>
          <p className="lt-hint" style={{ margin: '2px 0 0' }}>{methodTxt(m.methods)}</p>
        </div>
        {rp && (
          <div>
            <div className="lt-eyebrow" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>Uppspelning av {rp.months} månader <BasisChip basis={rp.basis?.basis} note={rp.basis?.why} /></div>
            <p style={{ margin: '4px 0 0' }}>
              Med föreslagna beställningspunkter hade <b>{nf(rp.fill_rate_pct, rp.fill_rate_pct >= 99.5 ? 2 : 1)} %</b> av efterfrågan levererats direkt.
            </p>
            <p className="lt-hint" style={{ margin: '2px 0 0' }}>
              Uppspelningen kontrollerar servicen, inte kronorna. Vad som kan frigöras, nu och med ny styrning, visas steg för steg under Kapital.
            </p>
            <p className="lt-hint" style={{ margin: '2px 0 0' }}>{fmt(rp.articles_with_stockout)} av {fmt(rp.articles)} artiklar hade minst en dag med brist.</p>
          </div>
        )}
      </div>
    </section>
  );
}

// ─── Startsida: tre nyckeltal, värmekarta, åtgärder med värde ─────────────
// Färg efter rang bland sektioner med plock (samma klasser som 3D-vyn), så att de hetaste syns direkt.
function StartHeatmap({ h }) {
  const hot = new Set((h.hot_far || []).map(c => `${c.gang}-${c.sektion}`));
  const th = heatThresholds(h.grid.flat());
  const fq = freqInfo(h.frequency);
  const label = (v) => HEAT_BANDS.find(b => b.band === heatBand(v, th))?.label.toLowerCase();
  return (
    <div className="lt-start-heat">
      <div className="lt-start-heat-grid" style={{ gridTemplateColumns: `64px repeat(${h.sektioner}, minmax(0, 1fr))` }}
        role="img" aria-label={`Värmekarta: ${h.gangar.length} gångar och ${h.sektioner} sektioner, rött betyder de 10 % sektioner med mest plock`}>
        {h.gangar.map((g, gi) => (
          <React.Fragment key={g}>
            <span className="lt-start-heat-lbl">Gång {g}</span>
            {h.grid[gi].map((v, si) => {
              const k = `${g}-${si + 1}`;
              return <i key={k} className={hot.has(k) ? 'is-hot' : ''} style={{ background: `var(--heat-${heatBand(v, th)})` }}
                title={`Gång ${g}, sektion ${si + 1}: ${nf(v, 1)} ${fq.unit} · ${label(v)}${hot.has(k) ? ' · het men långt från packningen' : ''}`} />;
            })}
          </React.Fragment>
        ))}
      </div>
      <div className="lt-start-heat-foot">
        <span>Packning vid {h.depot?.toLowerCase()}</span>
        <span className="lt-start-heat-bands">
          {HEAT_BANDS.filter(b => b.band > 0).map(b => (
            <span key={b.band} title={`${bandRange(b.band, th)} ${fq.unit}`}><i style={{ background: `var(--heat-${b.band})` }} />{b.label}</span>
          ))}
        </span>
        {h.hot_far_count > 0 && <span><span className="lt-start-ring" /> {fmt(h.hot_far_count)} heta rutor långt bort</span>}
      </div>
    </div>
  );
}

// NVIDIA Omniverse: ladda ned lagret som 3D-modell (OpenUSD). Färgerna är samma som i lagerkartan.
function ModelExport({ heatmap, scene, pick }) {
  const customer = useCustomer();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [engine, setEngine] = useState(null);
  const [open3d, setOpen3d] = useState(false);
  useEffect(() => {
    let alive = true;
    fetch(`${API}/engine`).then(r => (r.ok ? r.json() : null)).then(d => { if (alive) setEngine(d); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const download = async () => {
    setBusy(true); setErr('');
    try {
      const res = await fetch(`${API}/export/usd`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ heatmap, customer: customer?.name || '' }),
      });
      if (!res.ok) throw new Error(await readError(res, 'Det gick inte att skapa 3D-modellen.'));
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const el = document.createElement('a');
      el.href = url; el.download = `logitide_lager_3d_${new Date().toISOString().slice(0, 10)}.usda`;
      document.body.appendChild(el); el.click(); el.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setErr(e.message || 'Det gick inte att skapa 3D-modellen.');
    }
    setBusy(false);
  };
  return (
    <div className="lt-model">
      <div className="lt-model-text">
        <b>Se lagret i 3D</b>
        <span className="lt-hint">
          {scene
            ? 'Snurra och zooma, klicka på en hylla, växla mellan i dag och förslaget och se plockrundan. Samma färgskala som kartan.'
            : 'En hylla per sektion med samma färgskala som kartan. Öppnas i NVIDIA Omniverse eller annan USD-visare.'}
        </span>
        {engine && (
          <span className="lt-hint lt-model-engine">
            Ruttberäkning: processorn{engine.cuopt && engine.gpu ? ` · NVIDIA cuOpt finns på ${engine.gpu}` : ' · NVIDIA cuOpt kan kopplas in när servern har grafikkort'}
          </span>
        )}
        {!scene && heatmap && (
          <span className="lt-hint lt-model-engine">Analysen gjordes innan 3D-vyn fanns. Gör om analysen för att öppna lagret i 3D direkt här.</span>
        )}
        {err && <span className="lt-model-err">{err}</span>}
      </div>
      <div className="lt-model-btns">
        {scene && (
          <button type="button" className="lt-btn lt-btn-primary" onClick={() => setOpen3d(true)}>
            <Icon name="package" size={14} /> Öppna 3D-vyn
          </button>
        )}
        {heatmap && (
          <button type="button" className={`lt-btn${scene ? ' lt-btn-secondary' : ''}`} onClick={download} disabled={busy} title="OpenUSD-fil för NVIDIA Omniverse, Blender m.fl.">
            <Icon name="download" size={14} /> {busy ? 'Skapar…' : (scene ? 'USD-fil' : 'Ladda ned 3D-modell')}
          </button>
        )}
      </div>
      {open3d && (
        <Suspense fallback={<div className="l3d-loading">Laddar 3D-vyn…</div>}>
          <Lager3D scene={scene} pick={pick} customer={customer?.name || ''} onClose={() => setOpen3d(false)}
            onDownloadUsd={heatmap ? download : null} />
        </Suspense>
      )}
    </div>
  );
}

function StartPanel({ start, scene, pick, onNavigate }) {
  if (!start?.kpis) return null;
  const h = start.heatmap;
  const actions = start.actions || [];
  const kpiVal = (k) => {
    if (k.value == null) return { v: '—', u: '' };
    if (k.unit === 'kr') return fmtMoney(k.value);
    if (k.unit === 'h/år') return { v: nf(k.value, k.value < 100 ? 1 : 0), u: 'h/år' };
    return { v: fmt(k.value), u: k.unit };
  };
  const top = actions[0];
  return (
    <section className="lt-panel lt-start">
      <div className="lt-start-head">
        <div className="lt-eyebrow">Läget</div>
        <h2>{top ? top.title : 'Inga akuta åtgärder'}</h2>
        {top && <p className="lt-hint" style={{ margin: 0 }}>{top.why}</p>}
      </div>
      <div className="lt-start-kpis">
        {start.kpis.map(k => {
          const v = kpiVal(k);
          return (
            <button key={k.key} type="button" className={`lt-start-kpi ${k.key}`} onClick={() => onNavigate(k.tab)} disabled={k.value == null}>
              <span className="lt-start-kpi-label">{k.label}</span>
              <span className="lt-start-kpi-value">{v.v}<small>{v.u}</small></span>
              <span className="lt-start-kpi-sub">{k.sub}</span>
              {k.potential_sek != null && (
                <span className="lt-start-kpi-sub" title={k.potential_basis?.why}>
                  Upp till <b>{fmtMoney(k.potential_sek).v} {fmtMoney(k.potential_sek).u}</b> med ny styrning (uppskattat)
                </span>
              )}
              {k.value != null && k.basis && <BasisChip basis={k.basis.basis} note={k.basis.why} />}
            </button>
          );
        })}
      </div>
      <div className={`lt-start-body${h ? '' : ' no-heat'}`}>
        {h && (
          <div>
            <h3 className="lt-start-h3" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              Var plockas det? <BasisChip basis={freqInfo(h.frequency).chip} note={`Plockfrekvens: ${freqInfo(h.frequency).long}`} />
            </h3>
            <p className="lt-hint" style={{ margin: '0 0 10px' }}>
              Varje ruta är en sektion. {h.near_quarter_share_pct != null ? <>Bara <b>{nf(h.near_quarter_share_pct, 0)} %</b> av plocken ligger i den närmaste fjärdedelen av lagret.</> : null}
            </p>
            <StartHeatmap h={h} />
            <ModelExport heatmap={h} scene={scene} pick={pick} />
          </div>
        )}
        <div>
          {!h && (
            <p className="lt-hint lt-start-noheat">
              Värmekartan och 3D-vyn av lagret visas när filen har lagerplatser i formen gång-sektion-hylla, till exempel 3-12-2 eller A-12-3.
            </p>
          )}
          <h3 className="lt-start-h3">Gör detta först</h3>
          {actions.length === 0 && <p className="lt-hint">Inget att åtgärda just nu.</p>}
          <ol className="lt-start-actions">
            {actions.map((a, i) => {
              const val = a.value_sek != null ? fmtMoney(a.value_sek) : a.value_hours != null ? { v: nf(a.value_hours, 1), u: 'h/år' } : null;
              return (
                <li key={a.key}>
                  <button type="button" onClick={() => onNavigate(a.tab)}>
                    <span className={`lt-start-num ${a.kind}`}>{i + 1}</span>
                    <span className="lt-start-act">
                      <b>{a.title}</b>
                      <span className="lt-hint">{a.why}</span>
                      {a.basis && <BasisChip basis={a.basis.basis} note={a.basis.why} />}
                    </span>
                    {val && <span className="lt-start-val"><b>{val.v} <small>{val.u}</small></b><span className="lt-hint">{a.value_label}</span></span>}
                  </button>
                </li>
              );
            })}
          </ol>
        </div>
      </div>
    </section>
  );
}

// ─── Översta raden i varje flik ────────────────────────────────────────────
// Samma upplägg som startsidan: en mening om läget, två eller tre nyckeltal i kronor eller timmar,
// och vad man bör göra först med värdet. Talen kommer oförändrade från motorn; inget räknas här.
// details = den längre förklaringen, som ligger kvar bakom "Så räknas det".
const actionValue = (a) => (a.value_sek != null ? fmtMoney(a.value_sek)
  : a.value_hours != null ? { v: nf(a.value_hours, 1), u: 'h/år' }
  : a.value_text != null ? { v: a.value_text, u: a.value_unit || '' } : null);

function TabLead({ eyebrow, basis, title, lead, kpis = [], actions = [], aside, details, tone = 'neutral' }) {
  const shown = kpis.filter(Boolean);
  return (
    <section className={`lt-panel lt-start lt-lead is-${tone}`}>
      <div className="lt-lead-top">
        <div className="lt-start-head">
          <div className="lt-lead-eyebrow"><span className="lt-eyebrow">{eyebrow}</span>{basis && <BasisChip basis={basis.basis} note={basis.why} />}</div>
          <h2>{title}</h2>
          {lead && <p className="lt-hint" style={{ margin: 0 }}>{lead}</p>}
        </div>
        {aside && <div className="lt-lead-aside">{aside}</div>}
      </div>
      {shown.length > 0 && (
        <div className={`lt-start-kpis lt-lead-kpis n${shown.length}`}>
          {shown.map(k => (
            <div key={k.label} className={`lt-start-kpi ${k.tone || 'neutral'}`} title={k.tooltip || ''}>
              <span className="lt-start-kpi-label">{k.label}</span>
              <span className="lt-start-kpi-value">{k.value}{k.unit && <small>{k.unit}</small>}</span>
              {k.sub && <span className="lt-start-kpi-sub">{k.sub}</span>}
              {k.basis && <BasisChip basis={k.basis.basis} note={k.basis.why} />}
            </div>
          ))}
        </div>
      )}
      {actions.length > 0 && (
        <div className="lt-lead-actions">
          <h3 className="lt-start-h3">Gör detta först</h3>
          <ol className="lt-start-actions">
            {actions.map((a, i) => {
              const val = actionValue(a);
              const Tag = a.onClick ? 'button' : 'div';
              return (
                <li key={a.key || a.title}>
                  <Tag type={a.onClick ? 'button' : undefined} onClick={a.onClick} className={a.onClick ? '' : 'lt-start-act-static'}>
                    <span className={`lt-start-num ${a.kind || ''}`}>{i + 1}</span>
                    <span className="lt-start-act">
                      <b>{a.title}</b>
                      {a.why && <span className="lt-hint">{a.why}</span>}
                      {a.basis && <BasisChip basis={a.basis.basis} note={a.basis.why} />}
                    </span>
                    {val && <span className="lt-start-val"><b>{val.v} <small>{val.u}</small></b><span className="lt-hint">{a.value_label}</span></span>}
                  </Tag>
                </li>
              );
            })}
          </ol>
        </div>
      )}
      {details && (
        <details className="lt-lead-details">
          <summary>Så räknas det</summary>
          <div>{details}</div>
        </details>
      )}
    </section>
  );
}

// ─── Plockrutter och gångväg (från API:ts plockmodul) ──────────────────────
// Märkt Uppskattad: plockdagar simuleras från förbrukningen tills orderrader finns.
function BasisChip({ basis, note }) {
  const tone = /^(Beräknad|Mätt)/.test(basis || '') ? 'lt-chip-ok' : 'lt-chip-warn';
  return <span className={`lt-chip ${tone}`} title={note || ''}><span className="dot" />{basis}</span>;
}

function PickPanel({ pick, scene, heatmap }) {
  const [showMoves, setShowMoves] = useState(false);
  if (!pick) return null;
  const m = pick.meters_per_day || {};
  const sp = pick.saving_pct || {};
  const lay = pick.layout || {};
  const max = Math.max(m.base_m || 0, 1);
  const bars = [
    ['I dag', m.base_m, 'var(--text3)'],
    ['Smartare rutter', m.opt_m, 'var(--accent)'],
    ['Rutter + flyttar', m.moved_m, 'var(--green)'],
  ];
  const moves = pick.moves || [];
  return (
    <section className="lt-panel lt-panel-pad" style={{ margin: '16px 0' }}>
      <div className="lt-panel-head flat" style={{ alignItems: 'center', gap: 10 }}>
        <h3 style={{ margin: 0 }}>Plockrutter och gångväg</h3>
        <BasisChip basis={pick.basis} note={pick.basis_note} />
      </div>
      <p style={{ margin: '6px 0 14px' }}>
        Plockarna går cirka <b>{fmt(m.base_m)} m per dag</b>. Med smartare rutter och {fmt(moves.length)} flyttar blir det{' '}
        <b>{fmt(m.moved_m)} m</b>, alltså <b>{nf(sp.routes_and_moves, 1)} % kortare</b>
        {pick.walk_hours_saved_per_year != null ? <> och <b>{nf(pick.walk_hours_saved_per_year, 1)} timmar per år</b> i sparad gångtid</> : null}
        {pick.sek_saved_per_year ? <> (≈ {fmt(pick.sek_saved_per_year)} kr/år)</> : null}.
      </p>
      <div style={{ display: 'grid', gap: 8, maxWidth: 560 }}>
        {bars.map(([label, v, color]) => (
          <div key={label} style={{ display: 'grid', gridTemplateColumns: '130px 1fr 80px', alignItems: 'center', gap: 10 }}>
            <span className="lt-hint" style={{ margin: 0 }}>{label}</span>
            <div style={{ background: 'var(--bg2, rgba(127,127,127,.12))', borderRadius: 4, height: 14 }}>
              <div style={{ width: `${Math.max(2, Math.round((v || 0) / max * 100))}%`, height: '100%', background: color, borderRadius: 4 }} />
            </div>
            <span className="lt-num" style={{ textAlign: 'right' }}>{fmt(v)} m</span>
          </div>
        ))}
      </div>
      <p className="lt-hint" style={{ marginTop: 12 }}>
        {pick.basis || 'Uppskattad'}: {pick.basis_note}. Lagret läses som {fmt(lay.gangar)} gångar med {fmt(lay.sektioner)} sektioner
        ({nf(lay.gang_m, 1)} m mellan gångar, {nf(lay.sektion_m, 1)} m per sektion) utifrån {fmt(pick.articles_with_location)} lagerpositioner.
        {pick.frequency?.source === 'orderrader' ? ''
          : pick.frequency?.order_lines_ignored ? ` Orderraderna användes inte: ${pick.frequency.order_lines_ignored}.`
          : ' Med orderrader från affärssystemet räknas flyttarna på hur ofta artiklarna plockas och gångvägen på verkliga dagar.'}
      </p>
      {scene && <ModelExport heatmap={heatmap} scene={scene} pick={pick} />}
      {moves.length > 0 && (
        <>
          <button className="lt-btn lt-btn-secondary lt-btn-sm" style={{ marginTop: 12 }} onClick={() => setShowMoves(v => !v)} aria-expanded={showMoves}>
            {showMoves ? 'Dölj byten' : `Visa ${fmt(moves.length)} föreslagna platsbyten`}
          </button>
          {showMoves && (
            <div className="lt-slot-table-wrap" style={{ marginTop: 10 }}>
              <table className="lt-slot-table">
                <thead><tr><th>#</th><th>Flytta närmare</th><th>Från → till</th><th>Byter med</th></tr></thead>
                <tbody>
                  {moves.map((mv, i) => (
                    <tr key={i}>
                      <td className="lt-mono lt-subtle">{i + 1}</td>
                      <td><span className="lt-mono">{mv.article_fast}</span> <span className="lt-subtle">({nf(mv.per_day_fast, 2)} {freqInfo(pick.frequency).unit})</span></td>
                      <td className="lt-num">{mv.from} → {mv.to}</td>
                      <td><span className="lt-mono">{mv.article_slow}</span> <span className="lt-subtle">({nf(mv.per_day_slow, 2)} {freqInfo(pick.frequency).unit})</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}

// ─── Nästa nivå: modeller som mer data låser upp ──────────────────────────
function NextModelsPanel({ models }) {
  if (!models?.length) return null;
  return (
    <details className="lt-panel lt-more">
      <summary>
        <span className="lt-panel-title" style={{ margin: 0 }}>Nästa nivå: det här kan vi räkna med mer data</span>
        <span className="lt-hint">{models.length} modeller</span>
      </summary>
      {models.map(m => (
        <div className="lt-unlock-row" key={m.key}>
          <span className="lt-unlock-plus"><LtIcon name={m.missing?.length ? 'plus' : 'check'} size={14} /></span>
          <div>
            <b>{m.name}</b>
            <p>{m.desc}.</p>
            <p className="lt-hint" style={{ margin: 0 }}>
              {m.missing?.length ? <>Behöver: {m.missing.join(' · ')}</> : 'Datan finns'}
            </p>
          </div>
        </div>
      ))}
    </details>
  );
}

// ─── CAPITAL TAB ────────────────────────────────────────────────────────
function CapitalTab({ data }) {
  const { summary, articles } = data;
  const hasCost = summary.has_cost_data;
  const overstock = articles?.filter(a => a.status === 'OVERSTOCK').sort((a, b) => b.overstock_value - a.overstock_value) || [];
  const deadStock = articles?.filter(a => a.status === 'DEAD_STOCK').sort((a, b) => b.dead_stock_value - a.dead_stock_value) || [];
  const defaultTab = overstock.length > 0 || deadStock.length === 0 ? 'overstock' : 'dead';
  const [tab, setTab] = useState(defaultTab);
  if (!hasCost) {
    return (
      <div className="tab-content">
        <div className="empty-state">
          <div className="empty-icon">💰</div>
          <h3>Kapitalanalys kräver inköpspriser</h3>
          <p>För att beräkna bundet kapital, överlager och inköpsvärden behövs en kolumn med inköpspris per artikel.</p>
          <p className="empty-tip">Lägg till kolumnen i er exportfil — Logitide känner automatiskt igen: <code>cost, kostnad, inköpspris, pris, styckpris, a_pris</code></p>
          <div className="empty-available">
            <h4>Vad som finns utan priser:</h4>
            <div className="kpi-grid-3" style={{marginTop: '16px'}}>
              <KpiCard label="ÖVERLAGER (antal)" value={fmt(summary.overstock)} sub="artiklar" color="#a855f7"
                tooltip={"Artiklar med täcktid > 365 dagar — mer än ett års förbrukning i lager.\n\nÖverlager binder onödigt kapital och ökar risk för inkurans.\n\nRekommendation: pausa inköp och prioritera förbrukning av befintligt lager."} />
              <KpiCard label="DÖTT LAGER (antal)" value={fmt(summary.dead_stock)} sub="artiklar utan förbrukning" color="#6b7280"
                tooltip={"Artiklar med saldo > 0 men ingen registrerad förbrukning.\n\nKan vara felregistrerat, utgånget eller skrotat gods som ej bokförts.\n\nÖverväg utförsäljning, skrotning eller flytt till annan enhet."} />
              <KpiCard label="ATT BESTÄLLA" value={fmt(summary.articles_to_order)} sub="artiklar" color="#3b82f6" />
            </div>
          </div>
        </div>
      </div>
    );
  }
  return <CapitalView summary={summary} overstock={overstock} deadStock={deadStock} tab={tab} setTab={setTab}
    bridge={data.start?.capital_bridge} start={data.start} />;
}

// Från dagens lager till målnivån, steg för steg (vattenfall). Talen kommer från motorn (start.capital_bridge):
// dött lager och överlager är samma kronor som överallt annars; stegen efter är uppskattade och nettot räknas.
function CapitalBridge({ b }) {
  const steps = [
    { label: 'Lager i dag', kind: 'total', v: b.today_sek },
    { label: 'Dött lager', kind: 'down', v: b.dead_sek, sure: true },
    { label: 'Överlager över målet', kind: 'down', v: b.overstock_sek, sure: true },
    { label: 'Över målnivån', kind: 'down', v: b.above_target_sek },
    { label: 'Påfyllnad där det fattas', kind: 'up', v: b.below_target_sek },
    { label: 'Målnivå', kind: 'total', v: b.target_sek },
  ];
  let level = 0;
  const bars = steps.map(st => {
    if (st.kind === 'total') { level = st.v; return { ...st, from: 0, to: st.v }; }
    const from = level; level = st.kind === 'down' ? level - st.v : level + st.v;
    return { ...st, from, to: level };
  });
  const max = Math.max(...bars.map(x => Math.max(x.from, x.to)), 1);
  const W = 760, H = 250, top = 28, bottom = 56, colW = W / bars.length, bw = colW * 0.56;
  const y = (v) => top + (1 - v / max) * (H - top - bottom);
  const color = (x) => x.kind === 'total' ? 'var(--text-muted, #8a8f98)'
    : x.kind === 'up' ? '#e5484d' : x.sure ? '#30a46c' : 'rgba(48,164,108,.18)';
  const m = (v) => `${fmtMoney(v).v} ${fmtMoney(v).u}`;
  return (
    <section className="lt-panel" style={{ marginBottom: 16, padding: 20 }}>
      <div className="lt-eyebrow" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        Från dagens lager till målnivån <BasisChip basis={b.basis?.basis} note={b.basis?.why} />
      </div>
      <h3 style={{ margin: '4px 0 2px' }}>
        <b>{m(b.sure_sek)}</b> kan frigöras nu · upp till <b>{m(b.potential_sek)}</b> med ny styrning
      </h3>
      <p className="lt-hint" style={{ margin: '0 0 8px' }}>
        De heldragna gröna stegen är beräknade direkt ur filen. Det streckade steget förutsätter att ni beställer enligt föreslagna
        beställningspunkter. Där lagret i dag är under målnivån behövs {m(b.below_target_sek)} mer, och det är redan avdraget.
      </p>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="Vattenfall från dagens lager till målnivån">
        {bars.map((x, i) => {
          const x0 = i * colW + (colW - bw) / 2;
          const y1 = y(Math.max(x.from, x.to)), y2 = y(Math.min(x.from, x.to));
          return (
            <g key={x.label}>
              <rect x={x0} y={y1} width={bw} height={Math.max(1, y2 - y1)} fill={color(x)} rx="2"
                stroke={x.kind === 'down' && !x.sure ? '#30a46c' : 'none'} strokeDasharray="5 3" strokeWidth="1.5" />
              <text x={x0 + bw / 2} y={y1 - 6} textAnchor="middle" fontSize="12" fill="currentColor">
                {x.kind === 'down' ? '−' : x.kind === 'up' ? '+' : ''}{m(x.v)}
              </text>
              <text x={i * colW + colW / 2} y={H - bottom + 18} textAnchor="middle" fontSize="11" fill="currentColor" opacity=".75">
                {x.label}
              </text>
              {i < bars.length - 1 && (
                <line x1={x0 + bw} x2={(i + 1) * colW + (colW - bw) / 2} y1={y(x.to)} y2={y(x.to)}
                  stroke="currentColor" opacity=".25" strokeDasharray="3 3" />
              )}
            </g>
          );
        })}
      </svg>
    </section>
  );
}

// Kapital i samma stil som Inköp: rubrikmening, nyckeltal, tabell med export.
// Alla kronor kommer från analysen (saldo × pris, överskott över målet i dagar).
function capitalCsv(rows, kind, targetDays) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const num = (v, d = 0) => (v == null || Number.isNaN(Number(v)) ? '' : Number(v).toLocaleString('sv-SE', { maximumFractionDigits: d, useGrouping: false }));
  const head = kind === 'dead'
    ? ['Artikel', 'Benämning', 'ABC', 'Saldo (st)', 'Inköpspris (kr)', 'Lagervärde (kr)']
    : ['Artikel', 'Benämning', 'ABC', 'Saldo (st)', 'Förbrukning (st/dag)', 'Täcktid (dagar)', `Överskott över ${targetDays} dagar (st)`, 'Över målet (kr)'];
  const lines = [head.join(';'), ...rows.map(a => (kind === 'dead'
    ? [esc(a.article), esc(a.name), esc(a.abc), num(a.stock), num(a.cost, 2), num(a.dead_stock_value)]
    : [esc(a.article), esc(a.name), esc(a.abc), num(a.stock), num(a.demand_per_day, 2), num(a.coverage_days, 1),
       num(Math.max(0, (a.stock || 0) - (a.demand_per_day || 0) * targetDays)), num(a.overstock_value)]).join(';'))];
  const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = kind === 'dead' ? 'dott-lager.csv' : 'overlager.csv'; link.click();
  URL.revokeObjectURL(url);
}

function CapitalView({ summary, overstock, deadStock, tab, setTab, bridge, start }) {
  const capKpi = (start?.kpis || []).find(k => k.key === 'capital');
  const capActions = (start?.actions || []).filter(x => x.tab === 'capital');
  const [query, setQuery] = useState('');
  const [abc, setAbc] = useState('Alla');
  const [showAll, setShowAll] = useState(false);
  const target = summary.overstock_target_days || 180;
  const total = summary.total_stock_value_sek || 0;
  const overV = summary.overstock_value_sek || 0, deadV = summary.dead_stock_value_sek || 0;
  const badPct = total > 0 ? (overV + deadV) / total * 100 : null;
  const noPrice = overstock.filter(a => !(a.cost > 0)).length;
  // Överlager som bara kommer av en öppen order: saldot i hyllan är under målet, så 0 kr bundet än
  const orderOnly = overstock.filter(a => a.cost > 0 && !(a.overstock_value > 0) && (a.ordered_qty || 0) > 0).length;
  const list = (tab === 'dead' ? deadStock : overstock).filter(a =>
    (abc === 'Alla' || a.abc === abc) &&
    (!query || `${a.article} ${a.name || ''}`.toLowerCase().includes(query.toLowerCase())));
  const shown = showAll ? list : list.slice(0, 100);
  const listValue = list.reduce((sum, a) => sum + ((tab === 'dead' ? a.dead_stock_value : a.overstock_value) || 0), 0);
  const empty = overstock.length === 0 && deadStock.length === 0;
  return (
    <div className="tab-content lt-overview">
      <TabLead
        eyebrow="Kapital" tone={empty ? 'good' : 'over'} basis={capKpi?.basis}
        title={empty ? 'Inget kapital ligger över målet'
          : `${fmtMoney(overV + deadV).v} ${fmtMoney(overV + deadV).u} kan frigöras nu${bridge?.potential_sek != null ? `, upp till ${fmtMoney(bridge.potential_sek).v} ${fmtMoney(bridge.potential_sek).u} med ny styrning` : ''}`}
        lead={empty ? 'Inget överlager över målet och inget dött lager.' : `Överlager över ${fmt(target)} dagars förbrukning och dött lager, av ett lagervärde på ${fmtMoney(total).v} ${fmtMoney(total).u}.`}
        kpis={empty ? [] : [
          { label: 'Kan frigöras nu', tone: 'capital', value: fmtMoney(overV + deadV).v, unit: fmtMoney(overV + deadV).u,
            sub: `överlager ${fmtKr(overV)} · dött lager ${fmtKr(deadV)}`, basis: capKpi?.basis,
            tooltip: `Överlager över ${target} dagars förbrukning + dött lager. Samma tal som på startsidan.` },
          bridge?.potential_sek != null ? { label: 'Upp till med ny styrning', tone: 'neutral', value: fmtMoney(bridge.potential_sek).v, unit: fmtMoney(bridge.potential_sek).u,
            sub: 'netto ner till målnivån, påfyllnad avdragen', basis: capKpi?.potential_basis,
            tooltip: capKpi?.potential_basis?.why || '' } : null,
          { label: 'Lagervärde i dag', tone: LEVEL_TONE[healthLevel(badPct, healthTargets(summary).capital)] === 'crit' ? 'risk' : 'neutral',
            value: fmtMoney(total).v, unit: fmtMoney(total).u,
            sub: badPct != null ? `${fmtPct(badPct)} ligger över målet` : null,
            tooltip: 'Saldo × inköpspris för alla artiklar med pris.' },
        ]}
        actions={capActions.map(x => ({ ...x, onClick: () => setTab(x.key === 'dead' ? 'dead' : 'overstock') }))}
        aside={!empty && (
          <>
            <button className="lt-btn lt-btn-primary lt-btn-lg" onClick={() => capitalCsv(list, tab, target)}>
              Exportera {tab === 'dead' ? 'dött lager' : 'överlager'}
            </button>
            <span className="lt-hint">Excel-fil (CSV) med listan som visas</span>
          </>
        )}
        details={empty ? null : <>
          {[
            overstock.length ? `${fmtKr(overV)} i överlager på ${fmt(overstock.length)} artiklar${noPrice ? ` (${fmt(noPrice)} utan pris)` : ''}${orderOnly ? ` (${fmt(orderOnly)} där överlagret är en öppen order, 0 kr i hyllan än)` : ''}` : null,
            deadStock.length ? `${fmtKr(deadV)} i dött lager på ${fmt(deadStock.length)} artiklar` : null,
          ].filter(Boolean).join(' och ')}.{' '}
          Lagervärdet är {fmtKr(total)}{badPct != null ? `, så ${fmtPct(badPct)} ligger över målet` : ''}.
          {' '}Överlager = lager som räcker mer än ett år. Kronorna är det som ligger över {fmt(target)} dagars förbrukning. Dött lager = saldo utan förbrukning.
          {' '}Klicka på Överlager eller Dött lager i listan nedan för att se artiklarna.
        </>}
      />

      {bridge && <CapitalBridge b={bridge} />}

      <section className="lt-panel">
        <div className="lt-panel-head lt-po-head">
          <div className="lt-seg" role="tablist">
            <button role="tab" aria-selected={tab === 'overstock'} className={tab === 'overstock' ? 'is-active' : ''} onClick={() => { setTab('overstock'); setShowAll(false); }}>Överlager ({fmt(overstock.length)})</button>
            <button role="tab" aria-selected={tab === 'dead'} className={tab === 'dead' ? 'is-active' : ''} onClick={() => { setTab('dead'); setShowAll(false); }}>Dött lager ({fmt(deadStock.length)})</button>
          </div>
          <div className="lt-po-filters">
            <div className="lt-seg" aria-label="ABC-klass">
              {['Alla', 'A', 'B', 'C'].map(c => (
                <button key={c} className={abc === c ? 'is-active' : ''} onClick={() => setAbc(c)}>{c}</button>
              ))}
            </div>
            <input className="lt-input lt-slot-search" placeholder="Sök artikel" value={query} onChange={e => setQuery(e.target.value)} aria-label="Sök" />
          </div>
        </div>
        <div className="lt-po-group-head">
          <span className="lt-hint lt-num">{fmt(list.length)} artiklar · {fmtKr(listValue)} {tab === 'dead' ? 'i dött lager' : 'över målet'} · störst först</span>
        </div>
        {list.length === 0 ? <p className="lt-hint" style={{ padding: '16px 20px', margin: 0 }}>Inga artiklar matchar.</p> : (
          <div className="lt-slot-table-wrap">
            <table className="lt-slot-table">
              <thead>
                {tab === 'dead'
                  ? <tr><th>Artikel</th><th className="num">Saldo</th><th className="num">Inköpspris</th><th className="num">Lagervärde</th><th>Varför</th></tr>
                  : <tr><th>Artikel</th><th className="num">Saldo</th><th className="num">Förbrukning</th><th className="num">Räcker</th><th className="num">Överskott</th><th className="num">Över målet</th></tr>}
              </thead>
              <tbody>
                {shown.map(a => (
                  <tr key={a.article}>
                    <td className="lt-po-art"><b>{a.name || a.article}</b><div className="lt-mono lt-subtle lt-po-id">{a.article}{a.abc ? ` · ${a.abc}` : ''}</div></td>
                    <td className="num lt-num">{fmt(a.stock)} st</td>
                    {tab === 'dead' ? (<>
                      <td className="num lt-num">{a.cost > 0 ? fmtKr(a.cost) : '—'}</td>
                      <td className="num lt-num"><b>{fmtKr(a.dead_stock_value)}</b></td>
                      <td className="lt-hint">{a.capital_explanation || 'Ingen förbrukning i filen'}</td>
                    </>) : (<>
                      <td className="num lt-num">{svNum(a.demand_per_day, 1)} st/dag</td>
                      <td className="num lt-num">{fmt(Math.round(a.coverage_days || 0))} dagar</td>
                      <td className="num lt-num">{fmt(Math.max(0, Math.round((a.stock || 0) - (a.demand_per_day || 0) * target)))} st</td>
                      <td className="num lt-num"><b>{a.overstock_value > 0 ? fmtKr(a.overstock_value) : '—'}</b></td>
                    </>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {list.length > shown.length && (
          <div className="lt-slot-more"><button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => setShowAll(true)}>Visa alla {fmt(list.length)}</button></div>
        )}
      </section>
    </div>
  );
}

// ─── ABC/XYZ TAB — KOMPAKT NETSTOCK-STIL ─────────────────────────────────

// ─── ABC utan historik ────────────────────────────────────────────────────
// Visas när filen saknar månadshistorik: bara det som går att räkna (ABC efter värde).
const ABC_DEF = { A: 'de första 80 % av årsförbrukningens värde', B: 'nästa 15 %', C: 'sista 5 % och artiklar utan förbrukning' };
function AbcOnlyView({ articles, summary }) {
  const [open, setOpen] = useState(null);
  const hasCost = summary.has_cost_data;
  const targets = summary.service_targets || {};
  const totalStock = articles.reduce((s, a) => s + (a.stock_value || 0), 0);
  const totalAnnual = articles.reduce((s, a) => s + (a.annual_value || 0), 0);
  const groups = ['A', 'B', 'C'].map(c => {
    const arts = articles.filter(a => a.abc === c);
    return {
      c, arts, count: arts.length,
      stock: arts.reduce((s, a) => s + (a.stock_value || 0), 0),
      annual: arts.reduce((s, a) => s + (a.annual_value || 0), 0),
      crit: arts.filter(a => a.status === 'CRITICAL').length,
      watch: arts.filter(a => a.status === 'WATCH').length,
      over: arts.filter(a => a.status === 'OVERSTOCK').length,
      dead: arts.filter(a => a.status === 'DEAD_STOCK').length,
    };
  });
  const pct = (v, t) => (t > 0 ? Math.round(v / t * 100) : 0);
  const sel = groups.find(g => g.c === open);
  const selRows = sel ? [...sel.arts].sort((x, y) => (y.annual_value || 0) - (x.annual_value || 0) || (y.stock_value || 0) - (x.stock_value || 0)) : [];
  const A = groups[0];
  return (
    <div className="tab-content lt-overview">
      <div className="lt-datacheck">
        <div className="lt-datacheck-row">
          <span className="lt-eyebrow">XYZ</span>
          <span className="lt-datacheck-text">
            XYZ visar hur jämn förbrukningen är och kräver minst 3 månaders förbrukningshistorik. Filen saknar historik, så här visas bara ABC.
            Lägg till en kolumn per månad i exporten för att få XYZ.
          </span>
        </div>
      </div>

      <section className="lt-panel">
        <div className="lt-panel-head">
          <h3>ABC-klassning</h3>
          <span className="lt-hint">{hasCost ? 'klass efter årsförbrukningens värde (pris × förbrukning)' : 'klass efter förbrukning — inköpspris saknas'}</span>
        </div>
        <div className="lt-table-wrap">
          <table className="lt-table lt-abconly">
            <thead>
              <tr>
                <th>Klass</th>
                <th className="num">Artiklar</th>
                {hasCost && <th className="num">Årsförbrukning</th>}
                {hasCost && <th className="num">Lagervärde</th>}
                <th className="num">Servicemål</th>
                <th>Läge</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {groups.map(g => (
                <tr key={g.c} className={open === g.c ? 'is-open' : ''}>
                  <td>
                    <div className="lt-abconly-class">
                      <span className={`lt-abc-key k${g.c}`}>{g.c}</span>
                      <span className="lt-hint">{ABC_DEF[g.c]}</span>
                    </div>
                  </td>
                  <td className="num lt-num">{fmt(g.count)}<div className="lt-hint">{pct(g.count, articles.length)} %</div></td>
                  {hasCost && <td className="num lt-num">{fmtKr(g.annual)}<div className="lt-hint">{pct(g.annual, totalAnnual)} %</div></td>}
                  {hasCost && <td className="num lt-num">{fmtKr(g.stock)}<div className="lt-hint">{pct(g.stock, totalStock)} %</div></td>}
                  <td className="num lt-num">{targets[g.c] != null ? `${String(targets[g.c]).replace('.', ',')} %` : '—'}</td>
                  <td>
                    <div className="lt-abconly-state">
                      {g.crit > 0 && <span><i className="lt-tone-dot crit" aria-hidden="true" /> {fmt(g.crit)} {g.crit === 1 ? 'kritisk' : 'kritiska'}</span>}
                      {g.watch > 0 && <span><i className="lt-tone-dot warn" aria-hidden="true" /> {fmt(g.watch)} bevaka</span>}
                      {g.over > 0 && <span><i className="lt-tone-dot over" aria-hidden="true" /> {fmt(g.over)} överlager</span>}
                      {g.dead > 0 && <span><i className="lt-tone-dot dead" aria-hidden="true" /> {fmt(g.dead)} dött</span>}
                      {!g.crit && !g.watch && !g.over && !g.dead && <span className="lt-hint">Inget att åtgärda</span>}
                    </div>
                  </td>
                  <td className="num">
                    {g.count > 0 && <button className="lt-link-btn" aria-expanded={open === g.c} onClick={() => setOpen(open === g.c ? null : g.c)}>{open === g.c ? 'Dölj' : 'Visa artiklar'}</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {hasCost && A.count > 0 && (
          <p className="lt-hint lt-abconly-note">
            {fmt(A.count)} A-artiklar ({pct(A.count, articles.length)} % av artiklarna) står för {pct(A.annual, totalAnnual)} % av årsförbrukningens värde
            och {pct(A.stock, totalStock)} % av lagervärdet. Där gör brister och överlager störst skillnad.
          </p>
        )}
      </section>

      {sel && (
        <section className="lt-panel">
          <div className="lt-panel-head">
            <h3>{sel.c}-artiklar · {fmt(sel.count)} st</h3>
            <span className="lt-hint">sorterade efter årsförbrukningens värde{selRows.length > 100 ? ' · de 100 första visas' : ''}</span>
          </div>
          <div className="lt-table-wrap">
            <table className="lt-table">
              <thead>
                <tr><th>Artikel</th>{hasCost && <th className="num">Årsförbrukning</th>}<th className="num">Saldo</th>{hasCost && <th className="num">Lagervärde</th>}<th className="num">Täcktid</th><th>Status</th></tr>
              </thead>
              <tbody>
                {selRows.slice(0, 100).map(a => (
                  <tr key={a.article}>
                    <td><div>{a.name || a.article}</div><div className="lt-mono lt-subtle">{a.article}</div></td>
                    {hasCost && <td className="num lt-num">{fmtKr(a.annual_value || 0)}</td>}
                    <td className="num lt-num">{fmt(a.stock)}</td>
                    {hasCost && <td className="num lt-num">{fmtKr(a.stock_value || 0)}</td>}
                    <td className="num lt-num">{a.coverage_days >= 999 ? '—' : `${fmt(Math.round(a.coverage_days))} d`}</td>
                    <td>{STATUS_SV[a.status] || a.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

// Översta raden i ABC/XYZ: värdet i A, tillgängligheten och vad servicenivån kostar. Talen är motorns.
function AbcLead({ data }) {
  const s = data.summary || {};
  const A = data.abc_distribution?.A;
  const curve = data.category?.curve, rp = data.category?.replay;
  const pts = curve?.points || [];
  const p95 = pts.find(x => x.service_pct === 95), p98 = pts.find(x => x.service_pct === 98);
  if (!A) return null;
  const hasCost = s.has_cost_data && A.value_sek > 0;
  return (
    <TabLead
      eyebrow="ABC/XYZ" tone="over"
      title={hasCost ? `A-artiklarna binder ${fmtMoney(A.value_sek).v} ${fmtMoney(A.value_sek).u}, ${nf(A.pct, 0)} % av lagervärdet` : `${fmt(A.count)} A-artiklar styr det mesta av lagret`}
      lead={`${fmt(A.count)} A-artiklar ska ha högst servicenivå${s.service_targets?.A ? ` (${s.service_targets.A} %)` : ''}. B och C kan hållas med mindre säkerhetslager.`}
      kpis={[
        s.a_service_level_pct != null ? { label: 'A-artiklar utan bristrisk', tone: s.a_at_risk > 0 ? 'warn' : 'good',
          value: nf(s.a_service_level_pct, 1), unit: '%',
          sub: s.a_at_risk > 0 ? `${fmt(s.a_at_risk)} av ${fmt(s.a_articles_with_demand)} A-artiklar riskerar brist` : 'inga A-artiklar riskerar brist',
          basis: s.basis?.a_service_level_pct } : null,
        curve?.current_ss_value_sek != null ? { label: 'Säkerhetslager i dag', tone: 'neutral',
          value: fmtMoney(curve.current_ss_value_sek).v, unit: fmtMoney(curve.current_ss_value_sek).u,
          sub: p95 && p98 ? `95 % → 98 % service kostar ${fmtKr(p98.ss_value_sek - p95.ss_value_sek)} mer` : null } : null,
        rp?.fill_rate_pct != null ? { label: 'Levererat direkt, förra året', tone: 'good',
          value: nf(rp.fill_rate_pct, 2), unit: '%',
          sub: `uppspelning av ${fmt(rp.months)} månader med föreslagna beställningspunkter`, basis: rp.basis } : null,
      ]}
    />
  );
}

function AbcXyzTab({ data }) {
  const { articles, summary } = data;
  const hasCost = summary.has_cost_data;
  const xyzAvailable = summary.xyz_available === true;
  const [selectedCell, setSelectedCell] = React.useState(null);

  // XYZ visas bara när filen har månadshistorik. Utan den finns ingen variation att mäta,
  // så sidan visar enbart ABC (v3.2 — tidigare gissades XYZ utifrån status).
  const enrichedArticles = articles || [];
  if (!xyzAvailable) return <AbcOnlyView articles={enrichedArticles} summary={summary} />;

  // ── Matrisdata ──
  const matrix = {};
  ['A','B','C'].forEach(abc => {
    ['X','Y','Z'].forEach(xyz => {
      const key = abc + xyz;
      const arts = enrichedArticles.filter(a => a.abc === abc && a.xyz === xyz);
      const value = arts.reduce((s, a) => s + (a.stock_value ?? 0), 0);
      const critical = arts.filter(a => a.status === 'CRITICAL').length;
      matrix[key] = { arts, count: arts.length, value, critical };
    });
  });

  // ── ABC summering ──
  const abcGroups = {};
  ['A','B','C'].forEach(abc => {
    const arts = enrichedArticles.filter(a => a.abc === abc);
    const value = arts.reduce((s, a) => s + (a.stock_value ?? 0), 0);
    const critical = arts.filter(a => a.status === 'CRITICAL').length;
    abcGroups[abc] = { arts, count: arts.length, value, critical };
  });

  const totalArticles = enrichedArticles.length || 1;
  const totalValue = enrichedArticles.reduce((s, a) => s + (a.stock_value ?? 0), 0) || 1;

  const abcColor2 = { A: '#22c55e', B: '#f59e0b', C: '#6b7280' };
  const xyzColor  = { X: '#22c55e', Y: '#f59e0b', Z: '#ef4444' };
  const xyzLabel  = { X: 'Stabil', Y: 'Varierande', Z: 'Oregelbunden' };

  // Cell-strategi
  const strategy = {
    AX: 'Fasta beställningspunkter, kan automatiseras', AY: 'Följ upp månadsvis',          AZ: 'Bevaka noga, beställ manuellt',
    BX: 'Fasta beställningspunkter',                     BY: 'Följ upp kvartalsvis',        BZ: 'Beställ efter behov',
    CX: 'Större order mer sällan',                       CY: 'Granska årligen',             CZ: 'Beställ mot behov, granska om de ska lagerföras',
  };

  // Artiklar för vald cell
  const selectedArts = selectedCell ? (matrix[selectedCell]?.arts || []) : [];

  // Insights
  const insights = [];
  const ax = matrix['AX'] || {};
  const az = matrix['AZ'] || {};
  const cz = matrix['CZ'] || {};
  const bz = matrix['BZ'] || {};
  if (ax.count > 0) insights.push({ tone: 'good', text: `${fmt(ax.count)} AX — högt värde och jämn förbrukning. Fasta beställningspunkter fungerar bra och kan automatiseras.` });
  if (az.count > 0) insights.push({ tone: 'warn', text: `${fmt(az.count)} AZ — högt värde men ojämn förbrukning. Bevaka noga; säkerhetslagret blir stort, så kontrollera förslagen innan beställning.` });
  if (bz.count > 0) insights.push({ tone: 'warn', text: `${fmt(bz.count)} BZ — ojämn förbrukning. Beställ efter faktiskt behov snarare än fasta intervall.` });
  if (cz.count > 0) insights.push({ tone: 'muted', text: `${fmt(cz.count)} CZ — lågt värde och ojämn förbrukning. Granska om de behöver lagerföras eller kan beställas mot order.` });

  return (
    <div className="tab-content">
      <AbcLead data={data} />
      <CategoryPanel category={data.category} />
      <style>{`
        .abcxyz-grid { display: grid; grid-template-columns: 1fr 280px; gap: 16px; align-items: start; }
        @media (max-width: 900px) { .abcxyz-grid { grid-template-columns: 1fr; } }
        .abc-matrix-table { width: 100%; border-collapse: separate; border-spacing: 4px; }
        .abc-matrix-table th { font-size: 11px; font-weight: 700; letter-spacing: 0.08em; padding: 6px 10px; text-align: center; }
        .abc-matrix-cell {
          padding: 10px 12px; border-radius: 8px; cursor: pointer;
          transition: all 0.12s; border: 1.5px solid transparent;
          text-align: center; min-width: 90px;
        }
        .abc-matrix-cell:hover { filter: brightness(1.15); transform: translateY(-1px); }
        .abc-matrix-cell.selected { border-color: currentColor !important; box-shadow: 0 0 0 2px rgba(255,255,255,0.08); }
        .abc-matrix-cell.empty { opacity: 0.25; cursor: default; }
        .abc-matrix-cell.empty:hover { filter: none; transform: none; }
        .abc-only-card { border-radius: 10px; padding: 12px 16px; cursor: pointer; transition: all 0.12s; border: 1.5px solid transparent; display: flex; align-items: center; gap: 14px; margin-bottom: 4px; }
        .abc-only-card:hover { filter: brightness(1.1); }
        .abc-only-card.selected { border-color: currentColor !important; }
        .art-chip-sm { display: inline-flex; align-items: center; gap: 4px; background: var(--bg2); border: 1px solid var(--border); border-radius: 5px; padding: 3px 8px; font-size: 11px; color: var(--text); margin: 2px; }
      `}</style>

      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, padding: '12px 0 16px' }}>
        <h3 style={{ margin: 0, fontSize: 16, fontWeight: 800, color: 'var(--text)' }}>ABC/XYZ-matris</h3>
        <span style={{ fontSize: 12, color: 'var(--text3)' }}>Klicka cell för artiklar och strategi</span>
      </div>

      <div className="abcxyz-grid">
        {/* ── VÄNSTER: Matris + artikellista ── */}
        <div>

          {/* ── MATRIS ── */}
          <table className="abc-matrix-table">
            <thead>
              <tr>
                <th style={{ color: 'var(--text3)', textAlign: 'left', width: 32 }}></th>
                {['X','Y','Z'].map(xyz => (
                  <th key={xyz} style={{ color: xyzColor[xyz] }}>
                    {xyz} <span style={{ color: 'var(--text3)', fontWeight: 400 }}>— {xyzLabel[xyz]}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {['A','B','C'].map(abc => (
                <tr key={abc}>
                  <td style={{ fontSize: 13, fontWeight: 800, color: abcColor2[abc], padding: '4px 8px 4px 0', verticalAlign: 'middle' }}>{abc}</td>
                  {['X','Y','Z'].map(xyz => {
                    const key = abc + xyz;
                    const cell = matrix[key] || { count: 0, value: 0, critical: 0 };
                    const isSelected = selectedCell === key;
                    const hasData = cell.count > 0;
                    const bg = abcColor2[abc];
                    return (
                      <td key={xyz}>
                        <div
                          className={`abc-matrix-cell${isSelected ? ' selected' : ''}${!hasData ? ' empty' : ''}`}
                          style={{
                            background: `${bg}${isSelected ? '22' : '11'}`,
                            color: abcColor2[abc],
                            borderColor: isSelected ? abcColor2[abc] : 'transparent',
                          }}
                          onClick={() => hasData && setSelectedCell(isSelected ? null : key)}
                        >
                          <div style={{ fontSize: 22, fontWeight: 900, lineHeight: 1 }}>{fmt(cell.count)}</div>
                          <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 2 }}>
                            {hasData ? `${Math.round((cell.count/totalArticles)*100)} % av art.` : '—'}
                          </div>
                          {hasCost && cell.value > 0 && (
                            <div style={{ fontSize: 11, fontWeight: 600, marginTop: 3 }}>{fmtKr(cell.value)}</div>
                          )}
                          {cell.critical > 0 && (
                            <div style={{ fontSize: 10, color: '#ef4444', marginTop: 2, fontWeight: 700 }}>⚠ {fmt(cell.critical)} krit.</div>
                          )}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>

          {/* ── ARTIKELLISTA (inline, direkt under matrisen) ── */}
          {selectedCell && selectedArts.length > 0 && (
            <div style={{
              marginTop: 12,
              background: 'var(--bg2)',
              border: '1px solid var(--border)',
              borderRadius: 10,
              overflow: 'hidden',
              animation: 'fadeSlideIn 0.15s ease',
            }}>
              <style>{`@keyframes fadeSlideIn { from { opacity:0; transform:translateY(3px); } to { opacity:1; transform:translateY(0); } }`}</style>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 14px', borderBottom: '1px solid var(--border)' }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>
                  {selectedCell} — {fmt(selectedArts.length)} artiklar
                  {strategy[selectedCell] && (
                    <span style={{ marginLeft: 10, fontWeight: 400, color: 'var(--text3)', fontSize: 11 }}>
                      Strategi: {strategy[selectedCell]}
                    </span>
                  )}
                </span>
                <button onClick={() => setSelectedCell(null)} style={{ background: 'none', border: 'none', color: 'var(--text3)', cursor: 'pointer', fontSize: 14, lineHeight: 1 }}>✕</button>
              </div>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid var(--border)' }}>
                    <th style={{ padding: '6px 14px', textAlign: 'left', color: 'var(--text3)', fontWeight: 700, fontSize: 10, letterSpacing: '0.07em' }}>ART.NR</th>
                    <th style={{ padding: '6px 14px', textAlign: 'left', color: 'var(--text3)', fontWeight: 700, fontSize: 10 }}>NAMN</th>
                    <th style={{ padding: '6px 14px', textAlign: 'right', color: 'var(--text3)', fontWeight: 700, fontSize: 10 }}>SALDO</th>
                    <th style={{ padding: '6px 14px', textAlign: 'right', color: 'var(--text3)', fontWeight: 700, fontSize: 10 }}>TÄCKTID</th>
                    <th style={{ padding: '6px 14px', textAlign: 'center', color: 'var(--text3)', fontWeight: 700, fontSize: 10 }}>STATUS</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedArts.slice(0, 30).map((a, i) => (
                    <tr key={i} style={{ borderBottom: '1px solid var(--border)' }}>
                      <td style={{ padding: '7px 14px', color: 'var(--text3)', fontFamily: 'monospace', fontSize: 11 }}>{a.article}</td>
                      <td style={{ padding: '7px 14px', color: 'var(--text)', maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name || '—'}</td>
                      <td style={{ padding: '7px 14px', textAlign: 'right', color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>{fmt(a.stock)}</td>
                      <td style={{ padding: '7px 14px', textAlign: 'right', color: a.status === 'CRITICAL' ? '#ef4444' : a.status === 'WATCH' ? '#f97316' : 'var(--text3)', fontWeight: a.status === 'CRITICAL' ? 700 : 400 }}>{fmtDays(a.coverage_days)}</td>
                      <td style={{ padding: '7px 14px', textAlign: 'center' }}>
                        <span style={{ fontSize: 10, fontWeight: 700, color: statusColor(a.status) }}>{statusLabel(a.status)}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {selectedArts.length > 30 && (
                <div style={{ padding: '8px 14px', fontSize: 11, color: 'var(--text3)', borderTop: '1px solid var(--border)' }}>
                  … och {fmt(selectedArts.length - 30)} till
                </div>
              )}
            </div>
          )}
        </div>

        {/* ── HÖGER: Insiktskort ── */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {/* Sammanfattning */}
          <div style={{ background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 10, padding: '14px 16px' }}>
            <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.08em', color: 'var(--text3)', marginBottom: 10 }}>SAMMANFATTNING</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {['A','B','C'].map(abc => {
                const g = { count: ['X','Y','Z'].reduce((s,xyz) => s + (matrix[abc+xyz]?.count||0), 0),
                            value: ['X','Y','Z'].reduce((s,xyz) => s + (matrix[abc+xyz]?.value||0), 0) };
                const pct = Math.round((g.count / totalArticles) * 100);
                return (
                  <div key={abc} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontSize: 13, fontWeight: 800, color: abcColor2[abc], width: 14 }}>{abc}</span>
                    <div style={{ flex: 1, height: 6, background: 'var(--bg3)', borderRadius: 3, overflow: 'hidden' }}>
                      <div style={{ width: `${pct}%`, height: '100%', background: abcColor2[abc], borderRadius: 3, transition: 'width 0.5s' }} />
                    </div>
                    <span style={{ fontSize: 12, color: 'var(--text)', fontVariantNumeric: 'tabular-nums', minWidth: 24, textAlign: 'right' }}>{fmt(g.count)}</span>
                    {hasCost && g.value > 0 && (
                      <span style={{ fontSize: 11, color: 'var(--text3)', minWidth: 56, textAlign: 'right' }}>{fmtKr(g.value)}</span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Insikter */}
          {insights.length > 0 && (
            <div style={{ background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 10, padding: '14px 16px' }}>
              <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.08em', color: 'var(--text3)', marginBottom: 10 }}>INSIKTER</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {insights.map((ins, i) => (
                  <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                    <span className={`lt-tone-dot ${ins.tone}`} style={{ marginTop: 5 }} aria-hidden="true" />
                    <span style={{ fontSize: 12, color: 'var(--text3)', lineHeight: 1.5 }}>
                      {ins.text}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* XYZ-förklaring (kompakt) */}
          {(
            <div style={{ background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: 10, padding: '14px 16px' }}>
              <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.08em', color: 'var(--text3)', marginBottom: 8 }}>KLASSIFICERING</div>
              {[
                { key: 'X', label: 'Stabil', desc: 'Låg variationskoefficient', color: '#22c55e' },
                { key: 'Y', label: 'Varierande', desc: 'Medel variabilitet', color: '#f59e0b' },
                { key: 'Z', label: 'Oregelbunden', desc: 'Hög variabilitet', color: '#ef4444' },
              ].map(r => (
                <div key={r.key} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 800, color: r.color, width: 14 }}>{r.key}</span>
                  <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text)' }}>{r.label}</span>
                  <span style={{ fontSize: 11, color: 'var(--text3)' }}>— {r.desc}</span>
                </div>
              ))}
              <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border)', fontSize: 10, color: 'var(--text3)', lineHeight: 1.5 }}>
                A = topp 80 % av årsvolymsvärde · B = 80–95 % · C = 95–100 %
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}


// ─── PDF RAPPORT ───────────────────────────────────────────────────────
async function openPDFReport() {
  // Prioritet 1: Använd analysdata direkt (fungerar efter Import Wizard OCH vanlig uppladdning)
  if (window._lastAnalysisData) {
    try {
      let res;
      try {
        res = await fetch(`${API_URL}/monthly-report-from-json`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // Rapporten får kundens egna mål för riktvisaren och kundens namn, så att den visar samma som appen
          body: JSON.stringify({
            ...window._lastAnalysisData,
            health_targets: healthTargets(window._lastAnalysisData?.summary),
            customer_name: currentCustomer()?.name || null,
          })
        });
      } catch (networkErr) {
        alert('Kunde inte nå servern. Kontrollera din internetanslutning och försök igen.');
        return;
      }
      if (!res.ok) {
        alert('Rapporten kunde inte genereras. Försök igen om en stund.');
        return;
      }
      const html = await res.text();
      const blob = new Blob([html], { type: 'text/html' });
      const url = URL.createObjectURL(blob);
      window.open(url, '_blank');
    } catch (e) {
      alert('Kunde inte generera rapport. Försök igen.');
    }
    return;
  }
  // Prioritet 2: Fallback till filbaserad rapport (äldre flöde)
  if (window._lastUploadedFile) {
    try {
      const formData = new FormData();
      formData.append('file', window._lastUploadedFile);
      let res;
      try {
        res = await fetch(`${API_URL}/monthly-report`, { method: 'POST', body: formData });
      } catch (networkErr) {
        alert('Kunde inte nå servern. Kontrollera din internetanslutning och försök igen.');
        return;
      }
      if (!res.ok) {
        alert('Rapporten kunde inte genereras. Försök igen om en stund.');
        return;
      }
      const html = await res.text();
      const blob = new Blob([html], { type: 'text/html' });
      const url = URL.createObjectURL(blob);
      window.open(url, '_blank');
    } catch (e) {
      alert('Kunde inte generera rapport. Försök ladda upp filen igen.');
    }
    return;
  }
  // Ingen data tillgänglig
  alert('Ladda upp och analysera data först för att generera rapporten.');
}

// ─── CSV EXPORT ────────────────────────────────────────────────────────
function exportCSV(rows) {
  const headers = ['article', 'name', 'abc', 'xyz', 'loc', 'recommended_zone', 'move_priority'];
  const csv = [headers.join(','), ...rows.map(r => headers.map(h => r[h] ?? '').join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'logitide-slotting.csv'; a.click();
}



// ─── SETTINGS TAB ─────────────────────────────────────────────────────────
// ─── Byt lösenord ─────────────────────────────────────────────────────────
function ChangePasswordCard() {
  const [open, setOpen] = useState(false);
  const [cur, setCur] = useState('');
  const [pw1, setPw1] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null); // {tone, text}
  let email = '';
  try { email = localStorage.getItem('logitide_email') || ''; } catch {}
  const problem = pw1 && pw1.length < 10 ? 'Minst 10 tecken.'
    : pw2 && pw1 !== pw2 ? 'Lösenorden är inte lika.' : null;
  const submit = async (e) => {
    e.preventDefault();
    if (problem || !cur || !pw1 || !pw2) return;
    setBusy(true); setMsg(null);
    try {
      const res = await fetch(`${API_URL}/auth/change-password`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current_password: cur, new_password: pw1 }),
      });
      if (!res.ok) throw new Error(await readError(res, 'Lösenordet kunde inte bytas.'));
      setMsg({ tone: 'info', text: 'Lösenordet är bytt. Använd det nya nästa gång du loggar in.' });
      setCur(''); setPw1(''); setPw2('');
    } catch (err) {
      setMsg({ tone: 'error', text: err instanceof TypeError ? 'Kunde inte nå servern. Försök igen.' : err.message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="lt-panel lt-account">
      <div className="lt-account-head">
        <div>
          <h3>Konto</h3>
          <p>{email ? `Inloggad som ${email}` : 'Inloggad'}</p>
        </div>
        <button type="button" className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => { setOpen(o => !o); setMsg(null); }} aria-expanded={open}>
          {open ? 'Avbryt' : 'Byt lösenord'}
        </button>
      </div>
      {open && (
        <form className="lt-account-form" onSubmit={submit} noValidate>
          <label className="lt-field">
            <span>Nuvarande lösenord</span>
            <input id="lt-pw-current" className="lt-input" type="password" autoComplete="current-password" value={cur} onChange={e => setCur(e.target.value)} />
          </label>
          <label className="lt-field">
            <span>Nytt lösenord (minst 10 tecken)</span>
            <input id="lt-pw-new" className="lt-input" type="password" autoComplete="new-password" value={pw1} onChange={e => setPw1(e.target.value)} />
          </label>
          <label className="lt-field">
            <span>Upprepa nytt lösenord</span>
            <input id="lt-pw-new2" className="lt-input" type="password" autoComplete="new-password" value={pw2} onChange={e => setPw2(e.target.value)} />
          </label>
          {problem && <div className="lt-account-hint">{problem}</div>}
          {msg && <div className={`lt-alert ${msg.tone === 'error' ? 'lt-alert-error' : 'lt-alert-info'}`} role="status">
            <LtIcon name={msg.tone === 'error' ? 'alert' : 'check'} /><span>{msg.text}</span></div>}
          <div className="lt-account-actions">
            <button type="submit" className="lt-btn lt-btn-primary" disabled={busy || !!problem || !cur || !pw1 || !pw2}>
              {busy ? 'Sparar…' : 'Spara nytt lösenord'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

function SettingsTab({ data }) {
  // Inställningarna gäller vald kund (se KUNDER högst upp)
  const loadLS = (key, def) => lsGetJSON(ck(key), def);
  const saveLS = (key, val) => { lsSetJSON(ck(key), val); syncCustomerSettings(); };

  const [globalSettings, setGlobalSettings] = useState(() => loadLS('logitide-globalSettings', {
    defaultLeadTime: 14, serviceLevelA: 98, serviceLevelB: 95, serviceLevelC: 90,
  }));
  const [supplierSettings, setSupplierSettings] = useState(() => loadLS('logitide-supplierSettings', {}));
  const [slottingConfig, setSlottingConfig] = useState(() => loadLS('logitide-slottingConfig', {
    zoneA: { from: '1', to: '3' }, zoneB: { from: '4', to: '7' }, zoneC: { from: '8', to: '12' },
  }));
  const [articleOverrides, setArticleOverrides] = useState(() => loadLS('logitide-articleOverrides', {}));
  const [articleMoq, setArticleMoq] = useState(() => loadLS('logitide-articleMoq', {}));
  const [newArt, setNewArt] = useState({ art: '', lt: '', moq: '' });
  const [healthT, setHealthT] = useState(() => loadLS('logitide-healthTargets', {}));

  // Sparstatus per sektion
  const [savedSection, setSavedSection] = useState(null);
  // Vilka sektioner är öppna (accordion)
  const [open, setOpen] = useState({ global: true, supplier: true, article: true, zone: true });

  const suppliers = React.useMemo(() => {
    const s = new Set();
    (data?.articles || []).forEach(a => { if (a.supplier && a.supplier !== 'nan' && a.supplier !== '') s.add(a.supplier); });
    return [...s].sort();
  }, [data]);

  const uniqueLocs = React.useMemo(() => {
    const locs = new Set();
    (data?.articles || []).forEach(a => { if (a.loc && a.loc !== 'Okänd') locs.add(a.loc); });
    return [...locs].slice(0, 30);
  }, [data]);

  // Spara en sektion och visa bekräftelse
  const saveSection = (section) => {
    saveLS('logitide-globalSettings', globalSettings);
    saveLS('logitide-supplierSettings', supplierSettings);
    saveLS('logitide-slottingConfig', slottingConfig);
    saveLS('logitide-articleOverrides', articleOverrides);
    saveLS('logitide-articleMoq', articleMoq);
    saveLS('logitide-healthTargets', healthT);
    setSavedSection(section);
    setTimeout(() => setSavedSection(null), 2000);
  };

  // Spara allt
  const saveAll = () => saveSection('all');

  const toggleSection = (key) => setOpen(s => ({ ...s, [key]: !s[key] }));
  const artKeys = [...new Set([...Object.keys(articleOverrides), ...Object.keys(articleMoq)])].sort();

  // ── Stilar ──────────────────────────────────────────────────────────────
  const cardStyle = {
    background: 'var(--bg2)',
    border: '1px solid var(--border)',
    borderRadius: 12,
    marginBottom: 12,
    overflow: 'hidden',
  };

  const headerStyle = (isOpen) => ({
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    padding: '14px 20px', cursor: 'pointer',
    borderBottom: isOpen ? '1px solid var(--border)' : 'none',
    userSelect: 'none',
  });

  const inputStyle = {
    background: 'var(--bg3)',
    border: '1.5px solid var(--border)',
    borderRadius: 8, padding: '9px 12px',
    color: 'var(--text)', fontSize: 13,
    fontFamily: 'inherit', width: '100%',
    transition: 'border-color 0.15s',
    outline: 'none',
  };

  const labelStyle = {
    fontSize: 11, fontWeight: 600,
    color: 'var(--text3)',
    textTransform: 'uppercase',
    letterSpacing: '0.07em',
    display: 'block', marginBottom: 5,
  };

  const SavedBadge = ({ section }) => savedSection === section || savedSection === 'all' ? (
    <span style={{ fontSize: 11, color: '#22c55e', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
      ✓ Sparat
    </span>
  ) : null;

  const SectionSaveBtn = ({ section }) => (
    <button
      onClick={(e) => { e.stopPropagation(); saveSection(section); }}
      style={{
        fontSize: 12, fontWeight: 600,
        background: savedSection === section ? '#16a34a22' : '#6366f122',
        color: savedSection === section ? '#22c55e' : '#818cf8',
        border: `1px solid ${savedSection === section ? '#22c55e44' : '#6366f144'}`,
        borderRadius: 6, padding: '4px 12px',
        cursor: 'pointer', fontFamily: 'inherit',
        transition: 'all 0.15s',
      }}
    >
      {savedSection === section ? '✓ Sparat' : 'Spara'}
    </button>
  );

  return (
    <div className="tab-content" style={{ maxWidth: 760 }}>

      <ChangePasswordCard />

      {/* ═══ SEKTION 1: Globala standardvärden ═══════════════════════════ */}
      <div style={cardStyle}>
        <div style={headerStyle(open.global)} onClick={() => toggleSection('global')}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 16 }}>⚙️</span>
            <div>
              <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>Globala standardvärden</div>
              <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 1 }}>Används när leverantörs- eller artikelspecifik inställning saknas</div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <SavedBadge section="global" />
            <span style={{ color: 'var(--text3)', fontSize: 16, transition: 'transform 0.2s', transform: open.global ? 'rotate(180deg)' : 'rotate(0deg)' }}>▾</span>
          </div>
        </div>

        {open.global && (
          <div style={{ padding: '16px 20px 20px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, marginBottom: 16 }}>
              <div>
                <label style={labelStyle}>Standard ledtid (dagar)</label>
                <input style={inputStyle} type="number" min="1" max="365"
                  value={globalSettings.defaultLeadTime ?? 14}
                  onChange={e => setGlobalSettings(s => ({ ...s, defaultLeadTime: parseInt(e.target.value) || 14 }))}
                  onFocus={e => e.target.style.borderColor = '#6366f1'}
                  onBlur={e => e.target.style.borderColor = 'var(--border)'} />
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>Används om filen saknar ledtidskolumn</div>
              </div>
              <div>
                <label style={labelStyle}>Servicenivå A-artiklar (%)</label>
                <input style={inputStyle} type="number" min="80" max="99"
                  value={globalSettings.serviceLevelA ?? 98}
                  onChange={e => setGlobalSettings(s => ({ ...s, serviceLevelA: parseInt(e.target.value) || 98 }))}
                  onFocus={e => e.target.style.borderColor = '#6366f1'}
                  onBlur={e => e.target.style.borderColor = 'var(--border)'} />
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>Rekommenderat: 95–99 %</div>
              </div>
              <div>
                <label style={labelStyle}>Servicenivå B-artiklar (%)</label>
                <input style={inputStyle} type="number" min="70" max="99"
                  value={globalSettings.serviceLevelB ?? 95}
                  onChange={e => setGlobalSettings(s => ({ ...s, serviceLevelB: parseInt(e.target.value) || 95 }))}
                  onFocus={e => e.target.style.borderColor = '#6366f1'}
                  onBlur={e => e.target.style.borderColor = 'var(--border)'} />
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>Rekommenderat: 90–95 %</div>
              </div>
              <div>
                <label style={labelStyle}>Servicenivå C-artiklar (%)</label>
                <input style={inputStyle} type="number" min="60" max="99"
                  value={globalSettings.serviceLevelC ?? 90}
                  onChange={e => setGlobalSettings(s => ({ ...s, serviceLevelC: parseInt(e.target.value) || 90 }))}
                  onFocus={e => e.target.style.borderColor = '#6366f1'}
                  onBlur={e => e.target.style.borderColor = 'var(--border)'} />
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>Rekommenderat: 85–92 %</div>
              </div>
              <div>
                <label style={labelStyle}>Förbrukning från månader</label>
                <select style={inputStyle}
                  value={globalSettings.demandMethod === 'trend' ? 'trend' : 'snitt'}
                  onChange={e => setGlobalSettings(s => ({ ...s, demandMethod: e.target.value }))}>
                  <option value="snitt">Snitt av månaderna, toppar kapade (rekommenderas)</option>
                  <option value="trend">Trendprognos</option>
                </select>
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>Gäller när filen har månadskolumner. En egen kolumn för förbrukning per dag används alltid som den är. Gäller från nästa analys.</div>
              </div>
              <div>
                <label style={labelStyle}>Förbrukning från årskolumner</label>
                <select style={inputStyle}
                  value={['latest', 'average', 'forecast'].includes(globalSettings.demandBasis) ? globalSettings.demandBasis : 'auto'}
                  onChange={e => setGlobalSettings(s => ({ ...s, demandBasis: e.target.value }))}>
                  <option value="auto">Automatiskt: senaste året, men åren före om det ser fel ut (rekommenderas)</option>
                  <option value="latest">Alltid senaste året</option>
                  <option value="average">Snitt av alla år</option>
                  <option value="forecast">Affärssystemets prognos</option>
                </select>
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>Gäller när filen har förbrukning per år, till exempel "Förbrukat 2024". Om senaste året är mer än 3 gånger året före för de flesta artiklar räknar appen automatiskt på åren före och säger det i Datakontrollen.</div>
              </div>
              <div>
                <label style={labelStyle}>MOQ-varning efter (månader)</label>
                <input style={inputStyle} type="number" min="1" max="120"
                  value={globalSettings.moqMaxMonths ?? 12}
                  onChange={e => setGlobalSettings(s => ({ ...s, moqMaxMonths: parseInt(e.target.value) || 12 }))}
                  onFocus={e => e.target.style.borderColor = '#6366f1'}
                  onBlur={e => e.target.style.borderColor = 'var(--border)'} />
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>Varnar när MOQ gör att ett köp räcker längre än så. De förslagen räknas inte in i ordervärdet förrän du godkänt dem.</div>
              </div>
              <div>
                <label style={labelStyle}>MOQ-varning bara över (kr)</label>
                <input style={inputStyle} type="number" min="0" step="500"
                  value={globalSettings.moqMinSek ?? 5000}
                  onChange={e => setGlobalSettings(s => ({ ...s, moqMinSek: e.target.value === '' ? '' : Math.max(0, parseInt(e.target.value) || 0) }))}
                  onFocus={e => e.target.style.borderColor = '#6366f1'}
                  onBlur={e => e.target.style.borderColor = 'var(--border)'} />
                <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>Det MOQ lägger till utöver behovet måste vara värt minst så här mycket för att varna. Mindre belopp beställs som vanligt. 0 = varna för alla.</div>
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <SectionSaveBtn section="global" />
            </div>
          </div>
        )}
      </div>

      {/* ═══ SEKTION 2: Ledtid per leverantör ═══════════════════════════ */}
      <div style={cardStyle}>
        <div style={headerStyle(open.supplier)} onClick={() => toggleSection('supplier')}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 16 }}>🚚</span>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>Ledtid per leverantör</span>
                {suppliers.length > 0 && (
                  <span style={{ fontSize: 11, background: '#6366f122', color: '#818cf8', borderRadius: 5, padding: '1px 7px', fontWeight: 600 }}>
                    {suppliers.length} leverantörer
                  </span>
                )}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 1 }}>Åsidosätter global standard per leverantör</div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <SavedBadge section="supplier" />
            <span style={{ color: 'var(--text3)', fontSize: 16, transition: 'transform 0.2s', transform: open.supplier ? 'rotate(180deg)' : 'rotate(0deg)' }}>▾</span>
          </div>
        </div>

        {open.supplier && (
          <div style={{ padding: '16px 20px 20px' }}>
            {suppliers.length === 0 ? (
              <div style={{ background: 'var(--bg3)', borderRadius: 8, padding: '14px 16px', fontSize: 13, color: 'var(--text3)', border: '1px dashed var(--border)' }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>Ingen leverantörsdata i filen</div>
                <div>Lägg till kolumnen "Leverantör" i din Excel-fil för att konfigurera ledtider per leverantör.</div>
              </div>
            ) : (
              <>
                <div style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 14 }}>
                  Ange specifik ledtid per leverantör. Tomt fält = global standard ({globalSettings.defaultLeadTime ?? 14} dagar).
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 16 }}>
                  {suppliers.map(sup => {
                    const val = supplierSettings[sup];
                    const isCustom = val != null && val !== '';
                    return (
                      <div key={sup} style={{
                        display: 'flex', alignItems: 'center',
                        background: isCustom ? '#6366f108' : 'var(--bg3)',
                        border: `1.5px solid ${isCustom ? '#6366f144' : 'var(--border)'}`,
                        borderRadius: 8, padding: '10px 12px', gap: 10,
                      }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 12, fontWeight: 600, color: isCustom ? '#818cf8' : 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {sup}
                          </div>
                          {isCustom && (
                            <div style={{ fontSize: 10, color: '#818cf8', marginTop: 1 }}>Anpassad ledtid</div>
                          )}
                          {!isCustom && (
                            <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 1 }}>Standard: {globalSettings.defaultLeadTime ?? 14} dagar</div>
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <input
                            type="number" min="1" max="365"
                            placeholder={globalSettings.defaultLeadTime ?? 14}
                            value={val ?? ''}
                            onChange={e => {
                              const v = e.target.value;
                              setSupplierSettings(s => ({ ...s, [sup]: v === '' ? undefined : parseInt(v) || undefined }));
                            }}
                            onFocus={e => e.target.style.borderColor = '#6366f1'}
                            onBlur={e => e.target.style.borderColor = isCustom ? '#6366f144' : 'var(--border)'}
                            style={{
                              width: 64, textAlign: 'center',
                              background: 'var(--bg2)',
                              border: `1.5px solid ${isCustom ? '#6366f166' : 'var(--border)'}`,
                              borderRadius: 6, padding: '6px 8px',
                              color: isCustom ? '#818cf8' : 'var(--text)',
                              fontSize: 14, fontWeight: 700,
                              fontFamily: 'inherit', outline: 'none',
                            }}
                          />
                          <span style={{ fontSize: 11, color: 'var(--text3)', minWidth: 28 }}>dagar</span>
                          {isCustom && (
                            <button
                              onClick={() => setSupplierSettings(s => { const n = { ...s }; delete n[sup]; return n; })}
                              title="Återställ till standard"
                              style={{ background: 'none', border: 'none', color: '#ef444488', cursor: 'pointer', fontSize: 14, padding: '0 2px', lineHeight: 1 }}>
                              ×
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <SectionSaveBtn section="supplier" />
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* ═══ SEKTION 3: Artikelspecifika ledtider ════════════════════════ */}
      <div style={cardStyle}>
        <div style={headerStyle(open.article)} onClick={() => toggleSection('article')}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 16 }}>📌</span>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>Ledtid och MOQ per artikel</span>
                {artKeys.length > 0 && (
                  <span style={{ fontSize: 11, background: '#6366f122', color: '#818cf8', borderRadius: 5, padding: '1px 7px', fontWeight: 600 }}>
                    {artKeys.length} satta
                  </span>
                )}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 1 }}>Går före leverantör och fil. Gäller från nästa analys.</div>
            </div>
          </div>
          <span style={{ color: 'var(--text3)', fontSize: 16, transition: 'transform 0.2s', transform: open.article ? 'rotate(180deg)' : 'rotate(0deg)' }}>▾</span>
        </div>

        {open.article && (
          <div style={{ padding: '16px 20px 20px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr auto', gap: 8, alignItems: 'end', marginBottom: 14 }}>
              <div><label style={labelStyle}>Artikelnummer</label>
                <input style={inputStyle} value={newArt.art} onChange={e => setNewArt(n => ({ ...n, art: e.target.value }))} placeholder="t.ex. 100123" /></div>
              <div><label style={labelStyle}>Ledtid (dagar)</label>
                <input style={inputStyle} type="number" min="1" value={newArt.lt} onChange={e => setNewArt(n => ({ ...n, lt: e.target.value }))} placeholder="–" /></div>
              <div><label style={labelStyle}>MOQ (st)</label>
                <input style={inputStyle} type="number" min="1" value={newArt.moq} onChange={e => setNewArt(n => ({ ...n, moq: e.target.value }))} placeholder="–" /></div>
              <button className="lt-btn lt-btn-secondary"
                disabled={!newArt.art.trim() || !(Number(newArt.lt) > 0 || Number(newArt.moq) > 0)}
                onClick={() => {
                  const k = newArt.art.trim();
                  if (Number(newArt.lt) > 0) setArticleOverrides(s => ({ ...s, [k]: parseInt(newArt.lt) }));
                  if (Number(newArt.moq) > 0) setArticleMoq(s => ({ ...s, [k]: Number(newArt.moq) }));
                  setNewArt({ art: '', lt: '', moq: '' });
                }}>Lägg till</button>
            </div>
            {artKeys.length === 0 ? (
              <div style={{ background: 'var(--bg3)', borderRadius: 8, padding: '14px 16px', fontSize: 13, color: 'var(--text3)', border: '1px dashed var(--border)' }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>Inga artikelinställningar ännu</div>
                <div>Lägg in kundens exakta ledtid eller MOQ här, eller ändra ledtiden direkt i artikelpanelen. Värdena används i nästa analys och märks "din inställning".</div>
              </div>
            ) : (
              <>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
                  {artKeys.map(art => (
                    <div key={art} style={{
                      display: 'flex', alignItems: 'center', gap: 8,
                      background: '#6366f110', border: '1px solid #6366f133',
                      borderRadius: 8, padding: '8px 12px',
                    }}>
                      <div>
                        <div style={{ fontSize: 12, fontWeight: 700, color: '#818cf8' }}>{art}</div>
                        <div style={{ fontSize: 11, color: 'var(--text3)' }}>
                          {[articleOverrides[art] != null ? `${articleOverrides[art]} dagar` : null,
                            articleMoq[art] != null ? `MOQ ${articleMoq[art]}` : null].filter(Boolean).join(' · ')}
                        </div>
                      </div>
                      <button
                        title="Ta bort"
                        onClick={() => {
                          setArticleOverrides(s => { const n = { ...s }; delete n[art]; return n; });
                          setArticleMoq(s => { const n = { ...s }; delete n[art]; return n; });
                        }}
                        style={{ background: 'none', border: 'none', color: '#ef444488', cursor: 'pointer', fontSize: 16, padding: 0, lineHeight: 1, marginLeft: 4 }}>
                        ×
                      </button>
                    </div>
                  ))}
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <button
                    onClick={() => { setArticleOverrides({}); setArticleMoq({}); }}
                    style={{ fontSize: 12, color: '#ef4444', background: 'none', border: '1px solid #ef444433', borderRadius: 6, padding: '5px 12px', cursor: 'pointer' }}>
                    Rensa alla
                  </button>
                  <SectionSaveBtn section="article" />
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* ═══ SEKTION 4: Lagerkarta — Zonkonfiguration ═══════════════════ */}
      <div style={cardStyle}>
        <div style={headerStyle(open.zone)} onClick={() => toggleSection('zone')}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 16 }}>🗺️</span>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>Lagerkarta — Zonkonfiguration</span>
                {slottingConfig.zoneA?.from && (
                  <span style={{ fontSize: 11, background: '#16a34a22', color: '#4ade80', borderRadius: 5, padding: '1px 7px', fontWeight: 600 }}>Aktiv</span>
                )}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 1 }}>Mappar lagerplatser till zoner för slottinganalys</div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <SavedBadge section="zone" />
            <span style={{ color: 'var(--text3)', fontSize: 16, transition: 'transform 0.2s', transform: open.zone ? 'rotate(180deg)' : 'rotate(0deg)' }}>▾</span>
          </div>
        </div>

        {open.zone && (
          <div style={{ padding: '16px 20px 20px' }}>
            {uniqueLocs.length > 0 && (
              <div style={{ marginBottom: 16 }}>
                <div style={{ fontSize: 11, color: 'var(--text3)', fontWeight: 600, marginBottom: 6 }}>
                  POSITIONER I ER DATA ({uniqueLocs.length > 29 ? '30+' : uniqueLocs.length} UNIKA)
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {uniqueLocs.map(loc => (
                    <span key={loc} style={{ background: 'var(--bg3)', border: '1px solid var(--border)', borderRadius: 4, padding: '2px 7px', fontSize: 11, color: 'var(--text3)' }}>{loc}</span>
                  ))}
                </div>
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 10, marginBottom: 16 }}>
              {[
                ['zoneA', 'Zon A — Guldzon', '#22c55e', 'Nära plockytan'],
                ['zoneB', 'Zon B — Silverzon', '#f59e0b', 'Mittenlagret'],
                ['zoneC', 'Zon C — Bronszon', '#94a3b8', 'Bakre lagret'],
              ].map(([key, label, color, sub]) => (
                <div key={key} style={{
                  display: 'grid', gridTemplateColumns: '1fr 120px 120px',
                  alignItems: 'center', gap: 12,
                  background: 'var(--bg3)', borderRadius: 8,
                  padding: '12px 14px',
                  border: `1.5px solid ${color}33`,
                }}>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 700, color }}>{label}</div>
                    <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 2 }}>{sub}</div>
                  </div>
                  <div>
                    <label style={{ ...labelStyle, marginBottom: 4 }}>Från stallage</label>
                    <input
                      style={{ ...inputStyle, textAlign: 'center', borderColor: `${color}44` }}
                      placeholder="1"
                      value={slottingConfig[key]?.from ?? ''}
                      onChange={e => setSlottingConfig(s => ({ ...s, [key]: { ...s[key], from: e.target.value } }))}
                      onFocus={e => e.target.style.borderColor = color}
                      onBlur={e => e.target.style.borderColor = `${color}44`}
                    />
                  </div>
                  <div>
                    <label style={{ ...labelStyle, marginBottom: 4 }}>Till stallage</label>
                    <input
                      style={{ ...inputStyle, textAlign: 'center', borderColor: `${color}44` }}
                      placeholder="12"
                      value={slottingConfig[key]?.to ?? ''}
                      onChange={e => setSlottingConfig(s => ({ ...s, [key]: { ...s[key], to: e.target.value } }))}
                      onFocus={e => e.target.style.borderColor = color}
                      onBlur={e => e.target.style.borderColor = `${color}44`}
                    />
                  </div>
                </div>
              ))}
            </div>

            <div style={{ fontSize: 11, color: 'var(--text3)', lineHeight: 1.7, marginBottom: 14, padding: '10px 12px', background: 'var(--bg3)', borderRadius: 6 }}>
              <strong>Numeriska positioner</strong> (ex: "1-12-5"): ange första segmentet, ex. 1 till 3 för Zon A.<br/>
              <strong>Koordinater</strong> (ex: "A-12-3"): ingen konfiguration behövs — känns igen automatiskt.
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <button onClick={() => setSlottingConfig({ zoneA: { from: '1', to: '3' }, zoneB: { from: '4', to: '7' }, zoneC: { from: '8', to: '12' } })}
                style={{ fontSize: 12, color: 'var(--text3)', background: 'none', border: '1px solid var(--border)', borderRadius: 6, padding: '5px 12px', cursor: 'pointer' }}>
                Återställ standard
              </button>
              <SectionSaveBtn section="zone" />
            </div>
          </div>
        )}
      </div>

      {/* ═══ SEKTION 5: Mål för riktvisaren ══════════════════════════════ */}
      <div style={cardStyle}>
        <div style={headerStyle(open.health !== false)} onClick={() => setOpen(o => ({ ...o, health: o.health === false }))}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 16 }}>🎯</span>
            <div>
              <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>Mål för riktvisaren</span>
              <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 1 }}>Gränser för grönt och gult i Översiktens riktvisare. Gäller vald kund. Tomt = standard.</div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <SavedBadge section="health" />
            <span style={{ color: 'var(--text3)', fontSize: 16 }}>▾</span>
          </div>
        </div>
        {open.health !== false && (
          <div style={{ padding: '16px 20px 20px' }}>
            {[
              ['availability', 'Tillgänglighet', '% A-artiklar utan bristrisk', true],
              ['capital', 'Kapital', '% av lagervärdet i överlager eller dött lager', false],
              ['turnover', 'Lageromsättning', 'gånger per år', true],
              ['data', 'Datakvalitet', '% av underlaget som finns', true],
            ].map(([key, label, unit, higher]) => (
              <div key={key} style={{ display: 'grid', gridTemplateColumns: '1fr 130px 130px', alignItems: 'end', gap: 12, padding: '10px 0', borderTop: '1px solid var(--border)' }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>{label}</div>
                  <div style={{ fontSize: 11, color: 'var(--text3)' }}>{unit} · {higher ? 'högre är bättre' : 'lägre är bättre'}</div>
                </div>
                {['good', 'warn'].map(lvl => (
                  <div key={lvl}>
                    <label style={{ ...labelStyle, marginBottom: 4 }}>{lvl === 'good' ? (higher ? 'Grönt från' : 'Grönt upp till') : (higher ? 'Gult från' : 'Gult upp till')}</label>
                    <input style={{ ...inputStyle, textAlign: 'center' }} inputMode="decimal"
                      placeholder={String(HEALTH_DEFAULT_TARGETS[key][lvl]).replace('.', ',')}
                      value={healthT[key]?.[lvl] ?? ''}
                      onChange={e => setHealthT(t => {
                        const v = e.target.value.trim();
                        const next = { ...t, [key]: { ...(t[key] || {}) } };
                        if (v === '') delete next[key][lvl]; else next[key][lvl] = v;
                        return next;
                      })} />
                  </div>
                ))}
              </div>
            ))}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 }}>
              <button onClick={() => setHealthT({})}
                style={{ fontSize: 12, color: 'var(--text3)', background: 'none', border: '1px solid var(--border)', borderRadius: 6, padding: '5px 12px', cursor: 'pointer' }}>
                Återställ standard
              </button>
              <SectionSaveBtn section="health" />
            </div>
          </div>
        )}
      </div>

      {/* ═══ SPARA ALLT ══════════════════════════════════════════════════ */}
      <button onClick={saveAll} style={{
        width: '100%', padding: '13px 0', borderRadius: 10,
        background: savedSection === 'all' ? '#16a34a' : '#6366f1',
        color: '#fff', border: 'none', fontWeight: 700,
        fontSize: 14, cursor: 'pointer', fontFamily: 'inherit',
        transition: 'background 0.3s', marginTop: 4,
        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
      }}>
        {savedSection === 'all' ? '✓ Alla inställningar sparade' : '💾 Spara alla inställningar'}
      </button>
    </div>
  );
}

// ─── DASHBOARD ────────────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
// DASHBOARD v3 — skal och Översikt
// Principer: värden i neutral text, färg bara som statusmarkör + etikett,
// inga simulerade trender, allt klickbart leder till rätt flik.
// ═══════════════════════════════════════════════════════════════════════════

const fixReason = (t) => String(t || '')
  .replace(/Brist om 0\.0 dagar/g, 'Slut i lager')
  .replace(/brist om 0\.0 dagar/g, 'slut i lager');

const fmtMoney = (n) => {
  if (n == null) return { v: '—', u: '' };
  const a = Math.abs(n);
  if (a >= 1e6) return { v: (n / 1e6).toLocaleString('sv-SE', { maximumFractionDigits: 1, minimumFractionDigits: 1 }), u: 'Mkr' };
  if (a >= 1e4) return { v: Math.round(n / 1e3).toLocaleString('sv-SE'), u: 'tkr' };
  return { v: Math.round(n).toLocaleString('sv-SE'), u: 'kr' };
};

// ─── Uträkning och säkerhet per artikel (motor v2.11) ─────────────────────
const nf = (n, d = 1) => (n == null || Number.isNaN(Number(n)) ? '—'
  : Number(n).toLocaleString('sv-SE', { maximumFractionDigits: d }));
const LT_SOURCE = { fil: 'från filen', 'leverantör': 'din inställning för leverantören', artikel: 'din inställning för artikeln', standard: 'standardvärde – saknas i filen' };
const MOQ_SOURCE = { fil: 'från filen', artikel: 'din inställning för artikeln', standard: 'saknas i filen' };
const STATUS_SV = { CRITICAL: 'Kritisk', WATCH: 'Bevaka', OK: 'OK', OVERSTOCK: 'Överlager', DEAD_STOCK: 'Dött lager', NO_DATA: 'Saknar data' };
const CONF_LABEL = { 'HÖG': 'Hög', MEDEL: 'Medel', 'LÅG': 'Låg' };
const CONF_TONE = { 'HÖG': 'good', MEDEL: 'warn', 'LÅG': 'crit' };

function ConfidenceChip({ a }) {
  if (!a?.confidence) return null;
  const reasons = a.confidence_reasons || [];
  return (
    <span className={`lt-conf ${CONF_TONE[a.confidence] || ''}`}
      title={reasons.length ? `Säkerhet ${CONF_LABEL[a.confidence].toLowerCase()}:\n${reasons.join('\n')}` : 'Säkerhet hög: komplett underlag'}>
      <span className={`lt-tone-dot ${CONF_TONE[a.confidence] || ''}`} />Säkerhet {CONF_LABEL[a.confidence]?.toLowerCase()}
    </span>
  );
}

function CalcBreakdown({ a, cycleDays = 30 }) {
  if (!a) return null;
  if (a.reorder_point == null) {
    return <p className="lt-calc-note">Uträkningen visas för analyser som körts efter uppdateringen. Kör analysen igen för att se den.</p>;
  }
  const d = Number(a.demand_per_day) || 0;
  if (d <= 0) {
    return (
      <div className="lt-calc">
        <p className="lt-calc-note">
          Ingen förbrukning registrerad{a.stock > 0 ? `, men ${nf(a.stock, 0)} st i lager (${fmtKr(a.stock_value)}). Därför räknas artikeln som dött lager.` : '.'}
        </p>
      </div>
    );
  }
  const dd = d < 0.1 ? 4 : d < 1 ? 3 : 2;
  const lt = Number(a.lead_time_days) || 0;
  const ss = Number(a.safety_stock_units) || 0;
  const rop = Number(a.reorder_point);
  const pos = Number(a.effective_stock ?? a.stock) || 0;
  const upto = Number(a.order_up_to ?? rop + d * cycleDays);
  const moq = Number(a.moq) || 1;
  const rows = [
    { k: 'Förbrukning', v: fmtRate(d),
      s: [a.demand_source, a.demand_method === 'trendnivå' ? `tydlig ${a.demand_trend === 'MINSKANDE' ? 'minskning' : 'ökning'} – nivån senaste månaden används` : null,
          d < 0.95 ? `${nf(d, dd)} st/dag` : null].filter(Boolean).join(' · ') },
    { k: 'Ledtid', v: `${nf(lt, 0)} dagar`, s: LT_SOURCE[a.lead_time_source] || '' },
    { k: 'Säkerhetslager', v: `${nf(ss)} st`,
      s: [`${nf(a.safety_stock_days)} dagars förbrukning · servicenivåmål ${nf(a.service_target_pct)} %${a.service_target_source === 'inställning' ? ' (din inställning)' : ''}`,
          a.demand_cv_used != null ? `variation ${nf(a.demand_cv_used, 2)}${a.demand_cv_source === 'antagen' ? ' (antagen – historik saknas)' : ''}` : null,
          a.lead_time_std_source === 'antagen' ? 'ledtidsvariation antagen 10 %' : null,
          a.safety_stock_erp != null ? `affärssystemet har ${nf(a.safety_stock_erp, 0)} st` : null].filter(Boolean).join(' · ') },
    { k: 'Beställningspunkt', v: `${nf(rop)} st`, s: `${nf(d, dd)} × ${nf(lt, 0)} + ${nf(ss)}`, strong: true },
    { k: 'Lagerposition', v: `${nf(pos, 0)} st`,
      s: a.ordered_qty > 0 ? `saldo ${nf(a.stock, 0)} + beställt ${nf(a.ordered_qty, 0)}` : 'saldo, inget beställt' },
  ];
  if (a.order_qty > 0) {
    rows.push({ k: 'Beställ upp till', v: `${nf(upto)} st`, s: `beställningspunkt + ${cycleDays} dagars förbrukning` });
    rows.push({ k: 'Förslag', v: `${nf(a.order_qty, 0)} st`, strong: true,
      s: `${nf(upto)} − ${nf(pos, 0)} = ${nf(Math.max(0, upto - pos))}, ${moq > 1 ? `avrundat uppåt till hela ${nf(moq, 0)}-tal (MOQ ${MOQ_SOURCE[a.moq_source] || 'från filen'})` : 'avrundat uppåt'}` });
  }
  let rule;
  if (a.order_qty > 0 && a.moq_warning) rule = `MOQ ${nf(moq, 0)} st gör att lagret räcker ${fmtDuration(a.moq_warning_days)}. Kontrollera med leverantören om mindre antal går, eller om artikeln ska beställas mot order.`;
  else if (a.order_confirm_eta) rule = `Saldot räcker ${nf(a.raw_coverage_days)} dagar och ledtiden är ${nf(lt, 0)} dagar. ${nf(a.ordered_qty, 0)} st är beställda men saknar leveransdatum – bekräfta datumet med leverantören.`;
  else if (a.order_qty > 0) rule = `Förslaget gäller så länge lagerpositionen är högst ${nf(rop, 0)} st. Ändras förbrukning eller ledtid räknas det om.`;
  else if (a.status === 'CRITICAL' && a.ordered_qty > 0) rule = 'Lagerpositionen räcker, men saldot tar slut innan leveransen kommer. Det som hjälper är en tidigare leverans.';
  else if (a.status === 'OVERSTOCK') rule = `Lagret räcker ${nf(a.coverage_days, 0)} dagar. Målet är högst 180 dagar – inget behöver köpas in.`;
  else rule = `Beställ när lagerpositionen når ${nf(rop, 0)} st${a.reorder_date && a.reorder_date !== 'Idag' ? `, omkring ${a.reorder_date}` : ''}.`;
  const reasons = a.confidence_reasons || [];
  return (
    <div className="lt-calc">
      <dl>
        {rows.map(r => (
          <div key={r.k} className={r.strong ? 'strong' : ''}>
            <dt>{r.k}</dt>
            <dd><b className="lt-num">{r.v}</b>{r.s && <span>{r.s}</span>}</dd>
          </div>
        ))}
      </dl>
      <p className="lt-calc-rule">{rule}</p>
      {a.confidence && (
        <div className="lt-calc-conf">
          <ConfidenceChip a={a} />
          <span>{reasons.length ? reasons.join(' · ') : 'Komplett underlag: historik, ledtid och pris finns.'}</span>
        </div>
      )}
    </div>
  );
}

// ─── Artikelpanel ─────────────────────────────────────────────────────────
function ArticleDetailPanel({ article, onClose, onLedtidChange, ledtidOverride }) {
  const [explanation, setExplanation] = useState(null);
  const [loadingAI, setLoadingAI] = useState(false);
  const [aiFailed, setAiFailed] = useState(false);
  const [editingLedtid, setEditingLedtid] = useState(false);
  const [ledtidInput, setLedtidInput] = useState('');
  const a = article;

  useEffect(() => { setExplanation(null); setAiFailed(false); }, [a?.article]);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!a) return null;

  const askAI = () => {
    setLoadingAI(true); setAiFailed(false);
    fetch(`${API}/explain-article`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        article: a.article, name: a.name || '', abc: a.abc || '', xyz: a.xyz || null, status: a.status || '',
        stock: a.stock ?? 0, demand_per_day: a.demand_per_day ?? 0, coverage_days: a.coverage_days ?? 0,
        lead_time_days: a.lead_time_days ?? 14, order_qty: a.order_qty ?? 0, cost: a.cost ?? 0, loc: a.loc || '',
        ordered_qty: a.ordered_qty ?? 0, eta_date: a.eta_date || null, annual_value: a.annual_value ?? 0,
        demand_trend: a.demand_trend || '', forecast_next_30d: a.forecast_next_30d ?? 0,
        safety_stock_days: a.safety_stock_days ?? 0,
      }),
    })
      .then(r => r.json())
      .then(d => (d.explanation ? setExplanation(d.explanation) : setAiFailed(true)))
      .catch(() => setAiFailed(true))
      .finally(() => setLoadingAI(false));
  };

  const saveLedtid = () => {
    const days = parseInt(ledtidInput, 10);
    if (days > 0 && onLedtidChange) onLedtidChange(a.article, days);
    setEditingLedtid(false);
  };

  const cov = Number(a.coverage_days ?? 0);
  const raw = Number(a.raw_coverage_days ?? cov);
  const lt = Number(a.lead_time_days ?? 14);
  const hasDemand = (a.demand_per_day || 0) > 0;
  const scale = Math.max(lt * 2, Math.min(cov, 400), 30);
  const pct = (v) => `${Math.max(0, Math.min(100, v / scale * 100))}%`;
  const tone = { CRITICAL: 'crit', WATCH: 'warn', OVERSTOCK: 'over', DEAD_STOCK: 'dead', NO_DATA: 'nodata' }[a.status] || 'good';
  const eta = a.eta_date && !['NaT', 'nat', 'null', 'None', 'undefined', ''].includes(String(a.eta_date).trim()) ? String(a.eta_date).slice(0, 10) : null;
  const kv = [
    ['Saldo', a.stock_missing ? 'saknas i filen' : `${fmt(a.stock)} ${a.unit || 'st'}`],
    ['Beställt', a.ordered_qty > 0 ? `${fmt(a.ordered_qty)} ${a.unit || 'st'}${a.production_qty > 0 ? ` (varav ${fmt(a.production_qty)} i produktion)` : ''}${eta ? ` · ${eta}` : ''}${a.order_late ? ' · försenad' : ''}` : '—'],
    ['Förbrukning', a.demand_missing ? 'saknas i filen' : (hasDemand ? fmtRate(a.demand_per_day) : '—')],
    ['Inköpspris', a.cost > 0 ? `${nf(a.cost, 2)} kr` : (a.cost_missing ? 'saknas i filen' : '—')],
    ['Lagervärde', a.cost > 0 ? fmtKr(a.stock_value ?? a.stock * a.cost) : '—'],
    ['Plats', a.loc_original && a.loc_original !== 'nan' ? `${a.loc_original}${a.suggest_move ? ` → zon ${a.recommended_zone}` : ''}` : (a.loc || '—')],
    ...(a.product_group ? [['Varugrupp', a.product_group]] : []),
    ...(a.last_receipt_date ? [['Senaste inleverans', String(a.last_receipt_date).slice(0, 10)]] : []),
  ];

  return (
    <div className="lt-drawer-wrap" onClick={onClose}>
      <aside className="lt-drawer" role="dialog" aria-modal="true" aria-label={`Artikel ${a.article}`} onClick={e => e.stopPropagation()}>
        <header className="lt-drawer-head">
          <div>
            <div className="lt-drawer-tags">
              <span className={`lt-status-pill ${tone}`}><span className={`lt-tone-dot ${tone}`} />{STATUS_SV[a.status] || a.status}</span>
              {a.abc && <span className={`lt-abc-key k${a.abc} sm`}>{a.abc}</span>}
              {a.xyz && <span className="lt-chip lt-mono">{a.xyz}</span>}
              {a.new_article && <span className="lt-chip" title={`Ny artikel: ${a.history_months} månaders historik. Förbrukningen räknas från första månaden med data.`}>Ny · {a.history_months} mån</span>}
              <ConfidenceChip a={a} />
            </div>
            <h2>{a.name || a.article}</h2>
            <div className="lt-mono lt-subtle">{a.article}{a.supplier ? ` · ${a.supplier}` : ''}</div>
          </div>
          <button className="lt-icon-btn" onClick={onClose} aria-label="Stäng"><LtIcon name="x" /></button>
        </header>

        {(a.data_flags || []).length > 0 && (
          <section className="lt-drawer-sec">
            <div className="lt-drawer-label">Saknas i filen</div>
            <ul className="lt-notes">{a.data_flags.map(f => <li key={f}>{f}</li>)}</ul>
          </section>
        )}

        {hasDemand && a.status !== 'NO_DATA' && (
          <section className="lt-drawer-sec">
            <div className="lt-drawer-label">Täcktid mot ledtid</div>
            <div className="lt-cov" role="img" aria-label={`Lagret räcker ${nf(cov)} dagar, ledtid ${nf(lt, 0)} dagar`}>
              <i className={tone} style={{ width: pct(cov) }} />
              {raw < cov && <i className="raw" style={{ width: pct(raw) }} />}
              <b style={{ left: pct(lt) }} />
            </div>
            <div className="lt-cov-legend">
              <span><b className="lt-num">{cov >= 999 ? '—' : nf(cov)}</b> dagar{raw < cov ? ` (saldo ${nf(raw)} + inkommande)` : ''}</span>
              {editingLedtid ? (
                <span className="lt-cov-edit">
                  <input type="number" min="1" max="365" value={ledtidInput} autoFocus aria-label="Ny ledtid i dagar"
                    onChange={e => setLedtidInput(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') saveLedtid(); if (e.key === 'Escape') setEditingLedtid(false); }} />
                  <button className="lt-btn lt-btn-primary lt-btn-sm" onClick={saveLedtid}>Spara</button>
                  <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => setEditingLedtid(false)}>Avbryt</button>
                </span>
              ) : (
                <button className="lt-link-btn" onClick={() => { setLedtidInput(String(Math.round(lt))); setEditingLedtid(true); }}
                  disabled={!onLedtidChange}>
                  Ledtid {nf(lt, 0)} dagar{ledtidOverride ? ' (ändrad)' : ''}{onLedtidChange ? ' · ändra' : ''}
                </button>
              )}
            </div>
          </section>
        )}

        {a.explanation && (
          <section className="lt-drawer-sec">
            <div className="lt-drawer-label">Rekommendation</div>
            <p className="lt-drawer-rec">{a.explanation}</p>
          </section>
        )}

        <section className="lt-drawer-sec">
          <div className="lt-drawer-label">Nyckeltal</div>
          <dl className="lt-kv">
            {kv.map(([k, v]) => <div key={k}><dt>{k}</dt><dd className="lt-num">{v}</dd></div>)}
          </dl>
        </section>

        <section className="lt-drawer-sec">
          <div className="lt-drawer-label">Så räknade vi</div>
          <CalcBreakdown a={a} />
        </section>

        <section className="lt-drawer-sec">
          {!explanation && (
            <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={askAI} disabled={loadingAI}>
              {loadingAI ? <span className="lt-spinner" style={{ width: 12, height: 12 }} /> : <LtIcon name="sparkle" size={13} />}
              Förklara med AI
            </button>
          )}
          {explanation && <div className="lt-action-ai" style={{ margin: 0 }}><span className="lt-chip lt-chip-ai">AI</span><p>{explanation}</p></div>}
          {aiFailed && <p className="lt-subtle" style={{ fontSize: 12.5 }}>Förklaringen kunde inte hämtas just nu.</p>}
        </section>
      </aside>
    </div>
  );
}

const ACTION_TYPES = {
  OUT_OF_STOCK:   { label: 'Slut i lager', tone: 'crit' },
  ORDER_CRITICAL: { label: 'Beställ nu', tone: 'crit' },
  ORDER_URGENT:   { label: 'Beställ', tone: 'warn' },
  EXPEDITE:       { label: 'Påskynda', tone: 'warn' },
  CONFIRM_ETA:    { label: 'Bekräfta datum', tone: 'warn' },
  MOVE:           { label: 'Flytta', tone: 'info' },
  REDUCE_STOCK:   { label: 'Kapital', tone: 'muted' },
};

// ─── KPI-kort ─────────────────────────────────────────────────────────────
function KpiTile({ label, value, unit, sub, tone, tooltip, onClick, missing, children, basis }) {
  const Tag = onClick ? 'button' : 'div';
  if (missing) {
    return (
      <div className="lt-kpi-tile is-missing">
        <div className="lt-kpi-tile-label">{label}</div>
        <div className="lt-kpi-tile-value lt-subtle">—</div>
        <div className="lt-kpi-tile-sub">{missing}</div>
      </div>
    );
  }
  return (
    <Tag className={`lt-kpi-tile${onClick ? ' is-link' : ''}`} onClick={onClick} type={onClick ? 'button' : undefined}>
      <div className="lt-kpi-tile-label">
        {tone && <span className={`lt-tone-dot ${tone}`} />}
        {label}
        {tooltip && <InfoTooltip text={tooltip} />}
      </div>
      <div className="lt-kpi-tile-value">{value}{unit && <span className="lt-unit">{unit}</span>}</div>
      {sub && <div className="lt-kpi-tile-sub">{sub}</div>}
      {basis && <div style={{ marginTop: 6 }}><BasisChip basis={basis.basis} note={basis.why} /></div>}
      {children}
    </Tag>
  );
}

// ─── Lagerstatus som en stapel ────────────────────────────────────────────
const STATUS_SEGMENTS = [
  { key: 'critical', label: 'Kritisk', cls: 'crit' },
  { key: 'watch', label: 'Bevaka', cls: 'warn' },
  { key: 'ok', label: 'OK', cls: 'good' },
  { key: 'overstock', label: 'Överlager', cls: 'over' },
  { key: 'dead_stock', label: 'Dött lager', cls: 'dead' },
  { key: 'no_data', label: 'Saknar data', cls: 'nodata' },
];
function StatusBar({ summary }) {
  const total = Math.max(1, summary.total_articles || 0);
  const segs = STATUS_SEGMENTS.map(s => ({ ...s, n: summary[s.key] || 0 })).filter(s => s.n > 0);
  return (
    <div>
      <div className="lt-statusbar" role="img"
        aria-label={segs.map(s => `${s.label} ${s.n}`).join(', ')}>
        {segs.map(s => (
          <span key={s.key} className={`seg ${s.cls}`} style={{ flexGrow: s.n }}
            title={`${s.label}: ${s.n} artiklar (${Math.round(s.n / total * 100)} %)`} />
        ))}
      </div>
      <div className="lt-statuslegend">
        {STATUS_SEGMENTS.filter(s => s.key !== 'no_data' || summary.no_data > 0).map(s => (
          <div key={s.key}>
            <span className={`lt-tone-dot ${s.cls}`} />
            <span>{s.label}</span>
            <b className="lt-num">{fmt(summary[s.key] || 0)}</b>
            <span className="lt-subtle lt-num">{Math.round((summary[s.key] || 0) / total * 100)} %</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── ABC-fördelning ───────────────────────────────────────────────────────
function AbcBars({ dist, hasCost, total }) {
  const maxPct = Math.max(1, ...['A', 'B', 'C'].map(c => dist?.[c]?.pct || 0));
  return (
    <div className="lt-abc">
      {['A', 'B', 'C'].map(c => {
        const d = dist?.[c] || {};
        const share = hasCost ? (d.pct || 0) : Math.round((d.count || 0) / Math.max(1, total) * 100);
        return (
          <div className="lt-abc-row" key={c}>
            <span className={`lt-abc-key k${c}`}>{c}</span>
            <div className="lt-abc-track" title={`${c}: ${fmt(d.count)} artiklar · ${share} %`}>
              <i style={{ width: `${Math.max(2, (hasCost ? share / maxPct : share / 100) * 100)}%` }} />
            </div>
            <span className="lt-abc-n lt-num">{fmt(d.count)} art.</span>
            <span className="lt-abc-v lt-num">{hasCost ? fmtKr(d.value_sek) : `${share} %`}</span>
            <span className="lt-abc-p lt-num lt-subtle">{hasCost ? `${share} %` : ''}</span>
          </div>
        );
      })}
    </div>
  );
}

// ─── Åtgärdsrad ───────────────────────────────────────────────────────────
function ActionItem({ a, rank, hasCost, articles }) {
  const [explanation, setExplanation] = useState(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [showCalc, setShowCalc] = useState(false);
  const t = ACTION_TYPES[a.type] || { label: 'Åtgärd', tone: 'muted' };
  const art = React.useMemo(() => articles?.find(r => r.article === a.article), [articles, a.article]);

  const explain = async () => {
    if (explanation) { setOpen(o => !o); return; }
    setLoading(true); setFailed(false);
    try {
      const art = articles?.find(r => r.article === a.article) || {};
      const res = await fetch(`${API}/explain-article`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          article: a.article, name: a.name || art.name || '', abc: a.abc || art.abc || '', xyz: art.xyz || null,
          status: art.status || '', stock: art.stock ?? 0, demand_per_day: art.demand_per_day ?? 0,
          coverage_days: art.coverage_days ?? 0, lead_time_days: art.lead_time_days ?? 14,
          order_qty: art.order_qty ?? 0, cost: art.cost ?? 0, loc: art.loc || '',
          ordered_qty: art.ordered_qty ?? 0, eta_date: art.eta_date || null, annual_value: art.annual_value ?? 0,
          demand_trend: art.demand_trend || '', forecast_next_30d: art.forecast_next_30d ?? 0,
          safety_stock_days: art.safety_stock_days ?? 0,
        })
      });
      const data = await res.json();
      if (data.explanation) { setExplanation(data.explanation); setOpen(true); } else setFailed(true);
    } catch { setFailed(true); }
    setLoading(false);
  };

  return (
    <li className="lt-action">
      <div className="lt-action-main">
        <span className="lt-action-rank lt-mono">{String(rank).padStart(2, '0')}</span>
        <span className={`lt-action-type ${t.tone}`}>{t.label}</span>
        <div className="lt-action-body">
          <div className="lt-action-title">
            <b>{a.name || a.article}</b>
            {a.name && <span className="lt-mono lt-subtle">{a.article}</span>}
            {a.abc && <span className={`lt-abc-key k${a.abc} sm`}>{a.abc}</span>}
            {a.new_article && <span className="lt-chip" title={`Ny artikel: ${a.history_months} månaders historik`}>Ny</span>}
          </div>
          <div className="lt-action-desc">
            <span className="lt-action-do">{a.action}</span> · {fixReason(a.reason)}
            {hasCost && a.risk_sek > 0 && <> · <span className="lt-action-risk">{fmtKr(a.risk_sek)} i risk</span></>}
          </div>
        </div>
        <span className="lt-action-value lt-num">
          {hasCost && a.value_sek > 0 && (
            <span className="lt-action-vwrap">{fmtKr(a.value_sek)}
              <span className="lt-action-vlabel">{a.type === 'REDUCE_STOCK' ? 'över målet' : 'ordervärde'}</span>
            </span>
          )}
          {art?.confidence && art.confidence !== 'HÖG' && <ConfidenceChip a={art} />}
        </span>
        <div className="lt-action-btns">
          {art && art.reorder_point != null && (
            <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => setShowCalc(v => !v)} aria-expanded={showCalc}>
              {showCalc ? 'Dölj uträkning' : 'Uträkning'}
            </button>
          )}
          <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={explain} disabled={loading} aria-expanded={open}>
            {loading ? <span className="lt-spinner" style={{ width: 12, height: 12 }} /> : <LtIcon name="sparkle" size={13} />}
            {open ? 'Dölj' : 'Förklara'}
          </button>
        </div>
      </div>
      {showCalc && art && <div className="lt-action-calc"><CalcBreakdown a={art} /></div>}
      {open && explanation && <div className="lt-action-ai"><span className="lt-chip lt-chip-ai">AI</span><p>{explanation}</p></div>}
      {failed && <div className="lt-action-ai"><p className="lt-subtle">Förklaringen kunde inte hämtas just nu.</p></div>}
    </li>
  );
}

const cleanAiText = (t) => String(t || '')
  .replace(/^#+[^\n]*\n+/, '')   // rubrikrad från AI
  .replace(/[#*_`]+/g, '')
  .replace(/\s+/g, ' ')
  .trim();

// Datakontrollens AI-text som högst 3 korta punkter. Äldre analyser har bara löptext: dela den i meningar.
function aiPoints(validation) {
  const pts = (validation?.points || []).map(cleanAiText).filter(Boolean);
  if (pts.length) return pts.slice(0, 3);
  const t = cleanAiText(validation?.summary);
  if (!t) return [];
  return t.split(/(?<=[.!?])\s+(?=[A-ZÅÄÖ0-9])/).map(x => x.trim()).filter(Boolean).slice(0, 3);
}

// ─── Datakontroll (ersätter två banners) ──────────────────────────────────
// Platskontroll: artiklar på en plats där saldot kan vara fel (bara en varning — beräkningen ändras inte)
function locationCheckCsv(rows, location) {
  const head = ['Artikelnummer', 'Benämning', 'Plats', 'Saldo', 'Förbrukning per år', 'Status i analysen', 'Föreslaget antal', 'Ordervärde (kr)'];
  const esc = (x) => { const t = String(x ?? ''); return /[;"\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const lines = rows.map(a => [a.article, a.name, a.loc_original, a.stock ?? 0,
    String(Math.round((Number(a.demand_per_day) || 0) * 365 * 10) / 10).replace('.', ','),
    STATUS_SV[a.status] || a.status, a.order_qty || 0, Math.round(a.order_value || 0)].map(esc).join(';'));
  const blob = new Blob(['\ufeff' + [head.join(';'), ...lines].join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const el = document.createElement('a');
  el.href = url; el.download = `logitide-kontrollera-saldo-${String(location).replace(/[^a-z0-9åäö]+/gi, '-').toLowerCase()}.csv`; el.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function missingDataCsv(rows) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Artikel', 'Benämning', 'Saknas'].join(';'),
    ...rows.map(a => [esc(a.article), esc(a.name), esc((a.data_flags || []).join(', '))].join(';'))];
  const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = 'saknade-varden.csv'; link.click();
  URL.revokeObjectURL(url);
}

function fileErrorCsv(neg, dup) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [['Artikel', 'Benämning', 'Fel'].join(';'),
    ...neg.map(a => [esc(a.article), esc(a.name), esc(`Minussaldo ${a.stock_in_file ?? ''} st`)].join(';')),
    ...dup.map(a => [esc(a.article), esc(a.name), esc(`Samma artikelnummer på ${a.dup_name_rows} rader med olika benämning`)].join(';'))];
  const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = 'fel-i-filen.csv'; link.click();
  URL.revokeObjectURL(url);
}

// Datakontrollens anmärkningar grupperade efter vad de påverkar
const NOTE_GROUPS = [
  { key: 'inkop', label: 'Påverkar inköp', hint: 'beställningsförslag, ledtid och säkerhetslager' },
  { key: 'kapital', label: 'Påverkar kapital och ABC', hint: 'lagervärde, dött lager och ABC-klass' },
  { key: 'slotting', label: 'Påverkar slotting', hint: 'lagerplats och plockklass' },
  { key: 'ovrigt', label: 'Övrigt', hint: 'artikelnummer och inställningar' },
];
function noteGroup(text) {
  const t = String(text || '').toLowerCase();
  if (/^[\d\s]+artiklar saknar förbrukning \(/.test(t)) return 'kapital';
  if (/lagerplats|lagerposition|liter, meter eller kg|slotting|plockklass|^platsen/.test(t)) return 'slotting';
  if (/artikelnummer/.test(t)) return 'ovrigt';
  if (/inköpspris|dött lager|döda artiklar|negativ förbrukning|uttag senaste året|lagervärde|kapital/.test(t)) return 'kapital';
  if (/ledtid|order|leverans|säkerhetslager|beställningsförslag|moq|reserverat|förbrukning|månadshistorik|förslag|prognos|trend|kommatecken|beordrat|saldo/.test(t)) return 'inkop';
  return 'ovrigt';
}

function DataCheck({ validation, summary, articles = [], defaultOpen = false }) {
  const [open, setOpen] = useState(defaultOpen);
  const suspect = summary.suspect_locations || [];
  const warnings = validation?.warnings || [];
  const missing = [];
  if (!summary.has_cost_data) missing.push('Inköpspris saknas — kapital och ordervärde kan inte räknas');
  if (!summary.has_location_data) missing.push(summary.has_raw_location
    ? 'Lagerplatserna kunde inte kopplas till zoner — ställ in zoner under Inställningar för att få en flyttlista'
    : 'Lagerplats saknas — slotting ger plockklass och föreslagen zon, men ingen flyttlista');
  if (!summary.has_lead_time_data) missing.push('Ledtid saknas — standard 14 dagar används');
  else if (summary.lead_time_default_count > 0) missing.push(`Ledtid saknas för ${fmt(summary.lead_time_default_count)} artiklar — standardvärde används för dem`);
  if (summary.orders_late > 0) missing.push(`${fmt(summary.orders_late)} öppna order har passerat leveransdatum — de räknas som på väg`);
  if (summary.orders_no_eta > 0) missing.push(`${fmt(summary.orders_no_eta)} öppna order saknar leveransdatum — de räknas som på väg`);
  if (summary.history_age_months >= 3 && summary.history_last_period) {
    const [hy, hm] = summary.history_last_period.split('-');
    missing.push(`Förbrukningshistoriken slutar ${LT_MONTHS[Number(hm) - 1]} ${hy}, ${summary.history_age_months} månader sedan — prognosen bygger på den`);
  }
  if (summary.orders_confirm_eta > 0) missing.push(`${fmt(summary.orders_confirm_eta)} artiklar har order utan leveransdatum och saldo som inte räcker ledtiden — bekräfta datum`);
  if (summary.safety_stock_fallback > 0 && summary.xyz_available === false) missing.push(`Månadshistorik saknas — säkerhetslagret bygger på en antagen variation (${String(summary.safety_stock_assumed_cv ?? 0.5).replace('.', ',')}). Med 12 månaders historik blir det exaktare`);
  if (summary.confidence_low > 0) missing.push(`${fmt(summary.confidence_low)} förslag har låg säkerhet — se skälen under Uträkning`);
  const items = [...missing, ...warnings];
  const gaps = [
    ['saldo', summary.missing_stock_count, 'visas som Saknar data, inte som brist'],
    ['förbrukning', summary.missing_demand_count, 'visas som Saknar data, inte som dött lager'],
    ['inköpspris', summary.missing_price_count, 'inte med i kronorna'],
  ].filter(g => g[1] > 0);
  const gapArticles = articles.filter(a => (a.data_flags || []).length > 0);
  // Fel i filen som ger fel siffror visas alltid, inte bara bland anmärkningarna
  const negArts = articles.filter(a => a.stock_negative);
  const dupArts = articles.filter(a => Number(a.dup_name_rows) > 1);
  const fileErrors = [
    negArts.length > 0 && `${fmt(negArts.length)} artiklar har minussaldo (räknas som 0 st)`,
    dupArts.length > 0 && `${fmt(dupArts.length)} artikelnummer används för flera olika artiklar (raderna har slagits ihop)`,
  ].filter(Boolean);
  const locItems = suspect.map(l => ({
    l,
    text: `Platsen ”${l.location}”: ${fmt(l.articles_zero_stock)} artiklar har förbrukning men saldo 0 (${l.share_pct} % av platsens artiklar). ` +
      `Kontrollera om saldot stämmer — om varorna finns på plats är de inte slut. ` +
      `Det gäller ${fmt(l.critical)} av de kritiska${l.order_value_sek > 0 ? ` och ${fmtKr(l.order_value_sek)} av inköpsförslaget` : ''}.`,
  }));
  if (!validation?.summary && !aiPoints(validation).length && !items.length && !locItems.length && !gaps.length && !fileErrors.length) return null;
  const total = items.length + locItems.length;
  return (
    <div className="lt-datacheck">
      <div className="lt-datacheck-row">
        <span className="lt-eyebrow">Datakontroll</span>
        {validation?.ai_generated && <span className="lt-chip lt-chip-ai"><LtIcon name="sparkle" size={11} /> AI</span>}
        <span className="lt-datacheck-text">
          {aiPoints(validation).length > 1
            ? <ul className="lt-datacheck-points">{aiPoints(validation).map((p, i) => <li key={i}>{p}</li>)}</ul>
            : (aiPoints(validation)[0] || `${items.length} saker att känna till om datan.`)}
        </span>
        {total > 0 && (
          <button className="lt-link-btn" onClick={() => setOpen(o => !o)} aria-expanded={open}>
            {open ? 'Dölj' : `${total} ${total === 1 ? 'anmärkning' : 'anmärkningar'}`}
          </button>
        )}
      </div>
      {fileErrors.length > 0 && (
        <div className="lt-loccheck">
          <div className="lt-loccheck-row">
            <span className="lt-tone-dot crit" aria-hidden="true" />
            <span className="lt-loccheck-text">
              <b>Fel i filen:</b> {fileErrors.join(' · ')}. Rätta i affärssystemet och kör en ny export. Artiklarna står i listan.
            </span>
            <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => fileErrorCsv(negArts, dupArts)}>
              Exportera lista
            </button>
          </div>
        </div>
      )}
      {gaps.length > 0 && (
        <div className="lt-loccheck">
          <div className="lt-loccheck-row">
            <span className="lt-tone-dot warn" aria-hidden="true" />
            <span className="lt-loccheck-text">
              <b>Saknas i filen:</b> {gaps.map(([what, n, how]) => `${fmt(n)} artiklar utan ${what} (${how})`).join(' · ')}.
              {' '}Tomma celler räknas inte som 0. Fyll i dem i affärssystemet och kör en ny export för en komplett bild.
            </span>
            <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => missingDataCsv(gapArticles)}>
              Exportera lista
            </button>
          </div>
        </div>
      )}
      {locItems.length > 0 && (
        <div className="lt-loccheck">
          {locItems.map(({ l, text }) => (
            <div key={l.location} className="lt-loccheck-row">
              <span className="lt-tone-dot warn" aria-hidden="true" />
              <span className="lt-loccheck-text">{text}</span>
              <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => locationCheckCsv(articles.filter(a => a.location_check && String(a.loc_original).toLowerCase() === String(l.location).toLowerCase()), l.location)}>
                Exportera lista
              </button>
            </div>
          ))}
        </div>
      )}
      {open && (
        <div className="lt-note-groups">
          {NOTE_GROUPS.map(g => {
            const list = items.filter(w => noteGroup(w) === g.key);
            if (!list.length) return null;
            return (
              <div key={g.key} className="lt-note-group">
                <div className="lt-note-group-head"><b>{g.label}</b> <span className="lt-hint">({fmt(list.length)}) · {g.hint}</span></div>
                <ul className="lt-notes">{list.map((w, i) => <li key={i}>{w}</li>)}</ul>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Riktvisare: lagrets hälsa i fyra områden ─────────────────────────────
// Värdena räknas i backend (health_*). Färgen räknas här mot målen, så att Marko kan sätta egna mål per kund
// i Inställningar utan att köra om analysen. Jämförelsen hämtar samma kunds tidigare analyser från Historik.
const HEALTH_DEFAULT_TARGETS = {
  availability: { good: 95, warn: 85, higher_is_better: true },
  capital: { good: 15, warn: 30, higher_is_better: false },
  turnover: { good: 5, warn: 3, higher_is_better: true },
  data: { good: 80, warn: 60, higher_is_better: true },
};
const HEALTH_TARGETS_KEY = 'logitide-healthTargets';
function healthTargets(summary) {
  const base = summary?.health_targets || HEALTH_DEFAULT_TARGETS;
  const own = lsGetJSON(ck(HEALTH_TARGETS_KEY), {}) || {};
  const out = {};
  Object.keys(HEALTH_DEFAULT_TARGETS).forEach(k => {
    const d = { ...HEALTH_DEFAULT_TARGETS[k], ...(base[k] || {}) };
    const o = own[k] || {};
    const num = (v, def) => (v === '' || v == null || Number.isNaN(Number(String(v).replace(',', '.'))) ? def : Number(String(v).replace(',', '.')));
    out[k] = { ...d, good: num(o.good, d.good), warn: num(o.warn, d.warn), own: o.good != null || o.warn != null };
  });
  return out;
}
function healthLevel(v, t) {
  if (v == null || !t) return null;
  if (t.higher_is_better) return v >= t.good ? 'good' : v >= t.warn ? 'warn' : 'bad';
  return v <= t.good ? 'good' : v <= t.warn ? 'warn' : 'bad';
}
// Talen för de fyra områdena. Äldre analyser saknar en del: då räknas det som går ur summeringen.
function healthValues(s) {
  if (!s) return {};
  const total = s.total_stock_value_sek || 0;
  const capital = s.health_capital_bad_pct != null ? s.health_capital_bad_pct
    : (s.has_cost_data && total > 0 ? Math.round(((s.overstock_value_sek || 0) + (s.dead_stock_value_sek || 0)) / total * 1000) / 10 : null);
  const availability = s.health_availability_pct !== undefined ? s.health_availability_pct
    : (s.a_articles_with_demand ? s.a_service_level_pct : null);
  return { availability, capital, turnover: s.turnover ?? null, data: s.data_quality_pct ?? null };
}
const LEVEL_SV = { good: 'Bra', warn: 'Bevaka', bad: 'Åtgärda' };
const LEVEL_TONE = { good: 'good', warn: 'warn', bad: 'crit' };
const fmtDec = (v, d = 1) => (v == null ? '—' : Number(v).toLocaleString('sv-SE', { minimumFractionDigits: d, maximumFractionDigits: d }));
const fmtShortDate = (iso) => { try { return new Date(iso).toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' }); } catch { return ''; } };

function useCustomerHistory(auth, customerId) {
  const [list, setList] = useState(null);
  useEffect(() => {
    if (!auth?.token || !customerId) { setList(null); return; }
    let alive = true;
    fetch(`${API_URL}/history?customer_id=${customerId}`, { headers: { Authorization: `Bearer ${auth.token}` } })
      .then(r => (r.ok ? r.json() : { analyses: [] }))
      .then(d => { if (alive) setList(d.analyses || []); })
      .catch(() => { if (alive) setList([]); });
    return () => { alive = false; };
  }, [auth?.token, customerId]);
  return list;
}

function HealthTile({ area, label, value, display, unit, sub, target, prev, prevDate, series, missing, tooltip, onClick, basis }) {
  const level = healthLevel(value, target);
  const tone = level ? LEVEL_TONE[level] : null;
  const better = target?.higher_is_better;
  const delta = value != null && prev != null ? Math.round((value - prev) * 10) / 10 : null;
  const improved = delta == null || delta === 0 ? null : (better ? delta > 0 : delta < 0);
  const tgtTxt = target ? `Mål ${better ? '≥' : '≤'} ${fmtDec(target.good, area === 'turnover' ? 1 : 0)}${unit ? ` ${unit.trim()}` : ''}` : '';
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag className={`lt-health-tile ${tone || 'none'}${onClick ? ' is-link' : ''}`} onClick={onClick} type={onClick ? 'button' : undefined}>
      <div className="lt-health-top">
        <span className="lt-kpi-tile-label">{label}{tooltip && <InfoTooltip text={tooltip} />}</span>
        {level && <span className={`lt-health-badge ${tone}`}><span className={`lt-tone-dot ${tone}`} />{LEVEL_SV[level]}</span>}
      </div>
      {basis && !missing && <div style={{ margin: '2px 0 4px' }}><BasisChip basis={basis.basis} note={basis.why} /></div>}
      {missing ? (
        <>
          <div className="lt-kpi-tile-value lt-subtle">—</div>
          <div className="lt-kpi-tile-sub">{missing}</div>
        </>
      ) : (
        <>
          <div className="lt-kpi-tile-value">{display}{unit && <span className="lt-unit">{unit}</span>}</div>
          <div className="lt-kpi-tile-sub">{sub}</div>
          <div className="lt-health-foot">
            <span className="lt-subtle">{tgtTxt}{target?.own ? ' (ert mål)' : ''}</span>
            {delta != null && (
              <span className={`lt-health-delta ${improved == null ? '' : improved ? 'up' : 'down'}`}
                title={`Förra analysen ${prevDate ? fmtShortDate(prevDate) : ''}: ${fmtDec(prev, area === 'turnover' ? 2 : 1)}`}>
                {delta === 0 ? '±0' : `${delta > 0 ? '▲' : '▼'} ${fmtDec(Math.abs(delta), area === 'turnover' ? 2 : 1)}`}
                <span className="lt-subtle"> mot {prevDate ? fmtShortDate(prevDate) : 'förra'}</span>
              </span>
            )}
          </div>
          {series && series.length >= 2 && (
            <div className="lt-health-spark" title={series.map(p => `${fmtShortDate(p.at)}: ${fmtDec(p.v, area === 'turnover' ? 2 : 1)}`).join('\n')}>
              <Sparkline points={series.map(p => p.v)} color={`var(--${tone === 'crit' ? 'red' : tone === 'warn' ? 'orange' : tone === 'good' ? 'green' : 'text3'})`} />
            </div>
          )}
        </>
      )}
    </Tag>
  );
}

// Kapitalet i en stapel: inom målet, över målet, dött lager — och det som saknas upp till säkerhetslagret
function CapitalBar({ summary }) {
  const inT = summary.capital_in_target_sek ?? Math.max(0, (summary.total_stock_value_sek || 0) - (summary.overstock_value_sek || 0) - (summary.dead_stock_value_sek || 0));
  const over = summary.capital_over_sek ?? summary.overstock_value_sek ?? 0;
  const dead = summary.capital_dead_sek ?? summary.dead_stock_value_sek ?? 0;
  const gap = summary.below_safety_value_sek || 0;
  const total = Math.max(1, inT + over + dead);
  const pct = (v) => Math.round(v / total * 100);
  const segs = [
    { k: 'good', label: 'Inom målet', v: inT, note: `lager för högst ${summary.overstock_target_days || 180} dagar` },
    { k: 'over', label: 'Över målet', v: over, note: 'den del av överlagret som ligger över målet' },
    { k: 'dead', label: 'Dött lager', v: dead, note: 'saldo utan förbrukning' },
  ];
  const scale = total + gap;
  return (
    <div>
      <div className="lt-capbar" role="img" aria-label={segs.map(s => `${s.label} ${fmtKr(s.v)}`).join(', ') + (gap ? `, saknas till säkerhetslager ${fmtKr(gap)}` : '')}>
        {segs.filter(s => s.v > 0).map(s => (
          <span key={s.k} className={`seg ${s.k}`} style={{ flexGrow: s.v / scale }} title={`${s.label}: ${fmtKr(s.v)} (${pct(s.v)} %)`} />
        ))}
        {gap > 0 && <span className="seg gap" style={{ flexGrow: gap / scale }} title={`Saknas upp till säkerhetslager: ${fmtKr(gap)}`} />}
      </div>
      <div className="lt-statuslegend">
        {segs.map(s => (
          <div key={s.k} title={s.note}>
            <span className={`lt-tone-dot ${s.k}`} />
            <span>{s.label}</span>
            <b className="lt-num">{fmtKr(s.v)}</b>
            <span className="lt-subtle lt-num">{pct(s.v)} %</span>
          </div>
        ))}
        {summary.below_safety_count > 0 && (
          <div title="Värdet som saknas för att artiklar med förbrukning ska nå sitt säkerhetslager. Det är inte kapital som finns i lagret i dag.">
            <span className="lt-tone-dot nodata" />
            <span>Saknas till säkerhetslager <span className="lt-subtle">({fmt(summary.below_safety_count)} art.)</span></span>
            <b className="lt-num">{fmtKr(gap)}</b>
            <span className="lt-subtle lt-num" />
          </div>
        )}
      </div>
    </div>
  );
}

function HealthCheck({ data, auth, onNavigate }) {
  const { summary, abc_distribution } = data;
  const hasCost = summary.has_cost_data;
  const history = useCustomerHistory(auth, data.customer_id);
  const targets = healthTargets(summary);
  const now = healthValues(summary);

  // Tidigare analyser för samma kund, äldst först (högst 12). Den aktuella analysen räknas inte som "förra".
  const { prev, series } = React.useMemo(() => {
    const list = (history || []).filter(h => h.summary && h.id !== data.analysis_id);
    const older = data.analysis_id ? list.filter(h => h.id < data.analysis_id) : list;
    const chron = [...older].reverse().slice(-11);
    const s = {};
    Object.keys(HEALTH_DEFAULT_TARGETS).forEach(k => {
      const pts = chron.map(h => ({ at: h.created_at, v: healthValues(h.summary)[k] })).filter(p => p.v != null);
      if (now[k] != null) pts.push({ at: summary.analysis_date || new Date().toISOString(), v: now[k] });
      s[k] = pts;
    });
    return { prev: older[0] || null, series: s };
  }, [history, data.analysis_id]);
  const pv = healthValues(prev?.summary);

  const lowChecks = (summary.data_checks || []).filter(c => c.share < 0.9).map(c => c.label.toLowerCase());
  const turnA = summary.turnover_by_abc?.A;

  return (
    <section className="lt-panel lt-panel-pad lt-health">
      <div className="lt-panel-head flat">
        <div>
          <div className="lt-eyebrow">Riktvisare</div>
          <h3 className="lt-health-title">Lagrets hälsa</h3>
        </div>
        <span className="lt-hint">
          {prev ? `Jämfört med förra analysen ${fmtShortDate(prev.created_at)}`
            : data.customer_id ? (history == null ? 'Hämtar tidigare analyser …' : 'Första analysen för kunden, jämförelse visas nästa gång')
            : 'Välj en kund för att jämföra med förra mätningen'}
          <span className="lt-health-noprint">{' · '}<button className="lt-link-btn" onClick={() => onNavigate('settings')}>Ändra mål</button>
          {' · '}<button className="lt-link-btn" onClick={() => window.print()} title="Skriv ut eller spara som PDF. Utskriften blir alltid ljus och utan meny, även i mörkt läge.">Skriv ut / PDF</button></span>
        </span>
      </div>
      <div className="lt-health-row">
        <HealthTile area="availability" basis={summary.basis?.a_service_level_pct} label="Tillgänglighet" value={now.availability} display={fmtDec(now.availability)} unit=" %"
          sub={summary.health_availability_all_pct != null ? `A-artiklar utan bristrisk · alla artiklar ${fmtDec(summary.health_availability_all_pct)} %` : 'A-artiklar utan bristrisk'}
          target={targets.availability} prev={pv.availability} prevDate={prev?.created_at} series={series.availability}
          missing={now.availability == null ? 'Inga A-artiklar med förbrukning' : null}
          onClick={() => onNavigate('purchasing')}
          tooltip={"Andel A-artiklar med förbrukning vars lager räcker över ledtiden: inte slut, tar inte slut före leverans.\nA = de artiklar som står för 80 % av förbrukningsvärdet."} />
        <HealthTile area="capital" basis={summary.basis?.overstock_value_sek} label="Kapital" value={now.capital} display={fmtDec(now.capital)} unit=" %"
          sub={hasCost ? `av lagervärdet ${fmtKr(summary.total_stock_value_sek)} är överlager eller dött` : null}
          target={targets.capital} prev={pv.capital} prevDate={prev?.created_at} series={series.capital}
          missing={!hasCost ? 'Kräver inköpspris i filen' : null}
          onClick={hasCost ? () => onNavigate('capital') : undefined}
          tooltip={`Andel av lagervärdet som är kapital över målet (lager för mer än ${summary.overstock_target_days || 180} dagar) eller dött lager (ingen förbrukning). Lägre är bättre.`} />
        <HealthTile area="turnover" basis={summary.basis?.overstock_value_sek} label="Lageromsättning" value={now.turnover} display={fmtDec(now.turnover)} unit=" ggr/år"
          sub={summary.turnover_days ? `≈ ${fmt(summary.turnover_days)} dagars lager${turnA != null ? ` · A-artiklar ${fmtDec(turnA)} ggr` : ''}` : null}
          target={targets.turnover} prev={pv.turnover} prevDate={prev?.created_at} series={series.turnover}
          missing={!hasCost ? 'Kräver inköpspris i filen' : summary.turnover === undefined ? 'Kör analysen igen för att räkna omsättningen' : now.turnover == null ? 'Inget lagervärde att räkna på' : null}
          tooltip={"Hur många gånger per år lagret omsätts: årets förbrukning i kronor (förbrukning × 365 × inköpspris) delat med lagervärdet nu.\nArtiklar som saknar saldo, förbrukning eller pris räknas inte. Dagars lager = 365 / omsättningen."} />
        <HealthTile area="data" label="Datakvalitet" value={now.data} display={fmtDec(now.data, 0)} unit=" %"
          sub={lowChecks.length ? `Brister: ${lowChecks.slice(0, 2).join(', ')}${lowChecks.length > 2 ? ' m.fl.' : ''}` : 'Allt underlag finns'}
          target={targets.data} prev={pv.data} prevDate={prev?.created_at} series={series.data}
          missing={now.data == null ? 'Kör analysen igen för att se datakvaliteten' : null}
          tooltip={"Snitt av fem delar, var och en som andel av artiklarna:\n" + ((summary.data_checks || []).map(c => `${c.label}: ${Math.round(c.share * 100)} %`).join('\n') || 'saldo och förbrukning, inköpspris, ledtid, lagerplats, månadshistorik')} />
      </div>

      <div className="lt-health-charts">
        <div>
          <div className="lt-health-chart-head">Lagervärde {hasCost && <span className="lt-subtle lt-num">{fmtKr(summary.total_stock_value_sek)}</span>}</div>
          {hasCost ? <CapitalBar summary={summary} /> : <p className="lt-hint">Kräver inköpspris i filen.</p>}
        </div>
        <div>
          <div className="lt-health-chart-head">Lagerstatus <span className="lt-subtle lt-num">{fmt(summary.total_articles)} artiklar</span></div>
          <StatusBar summary={summary} />
        </div>
        <div>
          <div className="lt-health-chart-head">ABC efter värde <InfoTooltip text="Klassen sätts efter årsförbrukningens värde: A = de första 80 % av värdet, B = nästa 15 %, C = resten. Staplarna visar lagervärdet per klass." /></div>
          <AbcBars dist={abc_distribution} hasCost={hasCost} total={summary.total_articles} />
        </div>
      </div>
    </section>
  );
}

// ─── Fokus: Beställ nu / Justera beställningspunkt / Minska inköp ─────────
// Tre listor och "Börja här" från backend (focus). På skärmen visas en lista i taget,
// i utskrift/PDF alla tre (högst 10 rader var).
const FOCUS_SHOW = 10;

function FocusRows({ rows, cols, showAll, colSpan }) {
  const [open, setOpen] = useState(null);
  const list = showAll ? rows : rows.slice(0, FOCUS_SHOW);
  return (
    <tbody>
      {list.map((r, i) => (
        <React.Fragment key={`${r.article}-${i}`}>
          <tr className={i >= FOCUS_SHOW ? 'lt-focus-extra' : undefined}>
            <td>
              <div className="lt-focus-art">
                <b>{r.name || r.article}</b>
                {r.abc && <span className={`lt-abc-key k${r.abc} sm`}>{r.abc}</span>}
                {r.new_article && <span className="lt-chip" title={`Ny artikel: ${r.history_months} månaders historik`}>Ny</span>}
              </div>
              {r.name && <div className="lt-mono lt-subtle lt-focus-artno">{r.article}</div>}
            </td>
            <td className="lt-focus-why">
              {r.reason}
              {r.check && <div className="lt-focus-check">{r.check_reason || 'Kontrollera innan beställning'}</div>}
            </td>
            {cols.map(c => <td key={c.k} className={`lt-num ${c.cls || ''}`}>{c.render(r)}</td>)}
            <td className="lt-focus-calcbtn">
              {r.calc && (
                <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => setOpen(open === i ? null : i)} aria-expanded={open === i}>
                  {open === i ? 'Dölj' : 'Uträkning'}
                </button>
              )}
            </td>
          </tr>
          {open === i && (
            <tr className="lt-focus-calcrow"><td colSpan={colSpan}>{r.calc}</td></tr>
          )}
        </React.Fragment>
      ))}
    </tbody>
  );
}

function FocusTable({ id, title, rows, head, cols, empty, active, note }) {
  const [all, setAll] = useState(false);
  const colSpan = 3 + cols.length;
  return (
    <div className={`lt-focus-list${active ? '' : ' lt-focus-hidden'}`} id={`fokus-${id}`}>
      <div className="lt-focus-printtitle">{title}</div>
      {note}
      {rows.length === 0 ? <p className="lt-hint lt-focus-empty">{empty}</p> : (
        <div className="lt-focus-tablewrap">
          <table className="lt-focus-table">
            <thead><tr>
              <th>Artikel</th><th>Varför</th>
              {head.map((h, i) => <th key={i} className="r">{h}</th>)}
              <th />
            </tr></thead>
            <FocusRows rows={rows} cols={cols} showAll={all} colSpan={colSpan} />
          </table>
          {rows.length > FOCUS_SHOW && (
            <button className="lt-link-btn lt-focus-more" onClick={() => setAll(v => !v)}>
              {all ? 'Visa färre' : `Visa alla ${fmt(rows.length)}`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function FocusPanel({ focus, summary, onNavigate }) {
  const [tab, setTab] = useState('order');
  if (!focus) return null;
  const hasCost = summary.has_cost_data;
  const kr = (v) => (hasCost ? fmtKr(v) : '—');
  const signed = (v) => (!hasCost ? '—' : v > 0 ? `+${fmtKr(v)}` : fmtKr(v));
  const o = focus.order_now, a = focus.adjust_rop, r = focus.reduce;
  const whatNow = a.basis === 'säkerhetslager' ? 'säkerhetslager' : 'beställningspunkt';
  const cards = [
    // Samma huvudsiffror som Inköp och sidhuvudet: att beställa + MOQ att kontrollera + påskynda
    { k: 'order', tone: 'crit', n: '1', title: 'Beställ nu', tag: 'annars tar den slut', count: o.order_ok ?? o.count,
      line: o.count === 0 ? 'Inget behöver beställas nu'
        : <>
            {[o.moq_count > 0 ? `+ ${fmt(o.moq_count)} MOQ att kontrollera` : null,
              o.expedite > 0 ? `${fmt(o.expedite)} att påskynda` : null].filter(Boolean).join(' · ')}
            {(o.moq_count > 0 || o.expedite > 0) && <br />}
            {hasCost
              ? <>{(o.critical_risk_sek ?? o.risk_sek) > 0 && <><b className="lt-focus-red">{fmtKr(o.critical_risk_sek ?? o.risk_sek)}</b> i risk · </>}ordervärde {fmtKr(o.order_value_sek)}</>
              : `${fmt(o.critical_total ?? o.critical)} kritiska`}
          </> },
    { k: 'adjust', tone: 'warn', n: '2', title: 'Justera beställningspunkt', tag: a.basis === 'säkerhetslager' ? 'jämfört med ert säkerhetslager' : 'jämfört med ert system', count: a.basis === 'saknas' ? null : a.count,
      line: a.basis === 'saknas' ? 'Saknas i filen: se appens förslag'
        : a.count === 0 ? `Alla ${fmt(a.compared)} jämförda ligger rätt`
        : <>{fmt(a.too_low)} för låg · {fmt(a.too_high)} för hög{hasCost && <> · netto <b>{signed(a.net_sek)}</b> i lager</>}</> },
    { k: 'reduce', tone: 'over', n: '3', title: 'Minska inköp', tag: 'binder kapital', count: r.count,
      line: r.count === 0 ? 'Inga artiklar köps för mycket'
        : hasCost ? <><b className="lt-focus-green">{fmtKr(r.free_sek)}</b> i överlager och dött lager{r.overstock != null ? ` · ${fmt(r.overstock)} i överlager` : ''}{r.order_size > 0 ? ` · ${fmt(r.order_size)} för stora ordrar` : ''}</> : `${fmt(r.count)} artiklar` },
  ];
  const months = r.order_months || { A: 1, B: 2, C: 4 };

  return (
    <section className="lt-panel lt-panel-pad lt-focus">
      <div className="lt-panel-head flat">
        <div>
          <div className="lt-eyebrow">Fokus</div>
          <h3 className="lt-health-title">Var ska vi börja?</h3>
        </div>
        <span className="lt-hint">Sorterat efter kronor · bara artiklar med förbrukning</span>
      </div>

      {focus.start_here?.length > 0 && (
        <div className="lt-focus-start">
          <div className="lt-focus-start-label">Börja här</div>
          <ol>{focus.start_here.map((t, i) => <li key={i}>{t}</li>)}</ol>
        </div>
      )}

      <div className="lt-focus-cards" role="tablist">
        {cards.map(c => (
          <button key={c.k} role="tab" aria-selected={tab === c.k} className={`lt-focus-card ${c.tone}${tab === c.k ? ' on' : ''}`} onClick={() => setTab(c.k)}>
            <div className="lt-focus-card-head"><span>{c.n}. {c.title}</span><span className="lt-subtle">{c.tag}</span></div>
            <div className="lt-focus-card-n lt-num">{c.count == null ? '—' : fmt(c.count)} {c.count != null && <small>{c.count === 1 ? 'artikel' : 'artiklar'}</small>}</div>
            <div className="lt-focus-card-line">{c.line}</div>
          </button>
        ))}
      </div>

      <FocusTable id="bestall" title="1. Beställ nu" active={tab === 'order'} rows={o.items}
        empty="Ingen artikel har nått beställningspunkten."
        head={['Gör så här', 'Ordervärde', 'I risk']}
        cols={[
          { k: 'do', cls: 'r lt-focus-do', render: x => x.action },
          { k: 'v', cls: 'r', render: x => (x.value_sek > 0 ? kr(x.value_sek) : '—') },
          { k: 'risk', cls: 'r lt-focus-red', render: x => (x.risk_sek > 0 ? kr(x.risk_sek) : '') },
        ]}
        note={o.count > o.items.length ? <p className="lt-hint">Visar de {fmt(o.items.length)} viktigaste av {fmt(o.count)} (att beställa, MOQ att kontrollera och påskynda). Hela listan finns under <button className="lt-link-btn" onClick={() => onNavigate('purchasing')}>Inköp</button>.</p> : null} />

      {a.basis === 'saknas' ? (
        <FocusTable id="justera" title="2. Justera beställningspunkt" active={tab === 'adjust'} rows={a.suggestions || []}
          empty="Inga A- eller B-artiklar med förbrukning."
          head={['Säkerhetslager', 'Appens beställningspunkt']}
          cols={[
            { k: 'ss', cls: 'r', render: x => `${fmt(x.safety_stock)} st` },
            { k: 'rop', cls: 'r lt-focus-do', render: x => `${fmt(x.suggested)} st` },
          ]}
          note={<div className="lt-focus-note">Filen saknar kundens beställningspunkt och säkerhetslager, så appen kan inte säga vad som ska ändras. Här är appens förslag för de viktigaste A- och B-artiklarna att jämföra med affärssystemet. Ta med kolumnen <b>Beställningspunkt</b> (eller <b>Säkerhetslager</b>) i nästa export, så jämför appen automatiskt.</div>} />
      ) : (
        <FocusTable id="justera" title="2. Justera beställningspunkt" active={tab === 'adjust'} rows={a.items}
          empty={`Kundens ${whatNow} ligger inom 20 % från appens förslag för alla ${fmt(a.compared)} jämförda artiklar.`}
          head={['Ert system', 'Appens förslag', 'Lager i kr']}
          cols={[
            { k: 'now', cls: 'r', render: x => `${fmt(x.now)} st` },
            { k: 'new', cls: 'r lt-focus-do', render: x => `${x.direction === 'höj' ? '↑' : '↓'} ${fmt(x.suggested)} st` },
            { k: 'v', cls: 'r', render: x => <span className={x.value_sek < 0 ? 'lt-focus-green' : ''}>{signed(x.value_sek)}</span> },
          ]}
          note={a.basis === 'säkerhetslager' ? <p className="lt-hint">Filen har säkerhetslager men ingen beställningspunkt, så säkerhetslagret jämförs. Plus = mer i lager (färre brister), minus = frigör kapital.</p>
            : <p className="lt-hint">Visar artiklar där appens förslag skiljer mer än 20 %. Plus = mer i lager (färre brister), minus = frigör kapital.</p>} />
      )}

      <FocusTable id="minska" title="3. Minska inköp" active={tab === 'reduce'} rows={r.items}
        empty="Inga artiklar i överlager och inga order som räcker för länge."
        head={['Köps / finns nu', 'Förslag', 'Över målet']}
        cols={[
          { k: 'now', cls: 'r', render: x => x.now },
          { k: 'sug', cls: 'r lt-focus-do', render: x => x.suggested },
          { k: 'v', cls: 'r lt-focus-green', render: x => (x.value_sek != null ? kr(x.value_sek) : '—') },
        ]}
        note={<p className="lt-hint">Över målet = överlager + dött lager ({fmtKr(r.overstock_sek ?? r.free_sek)} + {fmtKr(r.dead_sek ?? 0)}), räknat direkt ur saldo, förbrukning och pris i filen. Överlager = lager för mer än {summary.overstock_target_days || 180} dagar; kronorna är det som ligger över. För stora ordrar visas utan kronor: filen visar hur länge ordern räcker, inte vad som går att frigöra. En order bör räcka högst {months.A} mån för A-artiklar, {months.B} för B och {months.C} för C{r.has_order_qty ? '' : '. Filen saknar orderkvantitet, så bara MOQ och överlager kontrolleras'}.</p>} />
    </section>
  );
}

// ─── Översikt ─────────────────────────────────────────────────────────────
function OverviewTab({ data, auth, onLedtidChange, ledtidOverrides, onResetLedtider, onNavigate = () => {} }) {
  const { summary, top_actions, abc_distribution, articles, validation } = data;
  const hasCost = summary.has_cost_data;
  const hasLoc = summary.has_location_data;

  const facts = React.useMemo(() => {
    const crit = (articles || []).filter(a => a.status === 'CRITICAL');
    return {
      critA: crit.filter(a => a.abc === 'A').length,
      outOfStock: summary.out_of_stock ?? crit.filter(a => (a.stock || 0) <= 0).length,
      outNoOrder: summary.out_of_stock_no_order ?? null,
      incoming: (articles || []).filter(a => (a.ordered_qty || 0) > 0).length,
    };
  }, [articles]);

  const share = (v) => (hasCost && summary.total_stock_value_sek > 0 ? (v || 0) / summary.total_stock_value_sek * 100 : null);
  const pctLabel = (x) => (x == null ? '—' : x > 0 && x < 1 ? '<1' : String(Math.round(x)));
  const overRaw = share(summary.overstock_value_sek), deadRaw = share(summary.dead_stock_value_sek);
  const overPct = overRaw == null ? null : Math.round(overRaw);
  const deadPct = deadRaw == null ? null : Math.round(deadRaw);
  const cap = fmtMoney(summary.total_stock_value_sek);

  // Läget i en mening
  let brief;
  if (summary.critical > 0) {
    brief = {
      tone: 'crit',
      title: summary.articles_with_demand != null
        ? `${fmt(summary.critical)} av ${fmt(summary.articles_with_demand)} artiklar med förbrukning riskerar brist`
        : `${fmt(summary.critical)} av ${fmt(summary.total_articles)} artiklar riskerar brist`,
      text: [
        facts.outOfStock > 0 ? `${fmt(facts.outOfStock)} är redan slut i lager${facts.outNoOrder ? ` (${fmt(facts.outNoOrder)} utan order)` : ''}` : null,
        facts.critA > 0 ? `${fmt(facts.critA)} är A-artiklar` : null,
      ].filter(Boolean).join(' och ') + (facts.outOfStock || facts.critA ? '. ' : '') +
        (hasCost && summary.total_risk_sek > 0 ? `Förbrukning för ${fmtKr(summary.total_risk_sek)} hinner inte täckas om inget görs. ` : '') +
        (hasCost && summary.total_order_value_sek > 0 ? `Inköpsförslaget: ${fmt(ordersOk(summary))} artiklar för ${fmtKr(orderValueOk(summary))}${moqHeldCount(summary) > 0 ? `. Dessutom ${fmt(summary.moq_excess_count)} förslag för ${fmtKr(summary.moq_warning_value_sek)} som blir stora på grund av MOQ och väntar på din kontroll` : ''}.` : 'Se inköpsförslaget för kvantiteter.'),
      cta: 'Öppna inköpslistan', tab: 'purchasing',
    };
  } else if (summary.articles_to_order > 0) {
    brief = { tone: 'warn', title: `${fmt(ordersOk(summary))} artiklar bör beställas snart${moqHeldCount(summary) > 0 ? ` + ${fmt(moqHeldCount(summary))} MOQ att kontrollera` : ''}`,
      text: 'Ingen akut brist, men lagerpositionen har nått beställningspunkten för dessa artiklar.', cta: 'Öppna inköpslistan', tab: 'purchasing' };
  } else {
    brief = { tone: 'good', title: 'Lagret är i balans', text: `${fmt(summary.total_articles)} artiklar utan akut brist.`, cta: null };
  }

  return (
    <div className="tab-content lt-overview">
      <DataAlertsPanel alerts={data.data_alerts} />
      <StartPanel start={data.start} scene={data.scene3d} pick={data.pick} onNavigate={onNavigate} />
      <HealthCheck data={data} auth={auth} onNavigate={onNavigate} />

      {/* Fokus ersätter "Läget just nu" och åtgärdslistan. Äldre analyser utan fokus visar dem som förut. */}
      {data.focus && <FocusPanel focus={data.focus} summary={summary} onNavigate={onNavigate} />}

      {!data.focus && <section className={`lt-brief ${brief.tone}`}>
        <div className="lt-brief-main">
          <div className="lt-eyebrow">Läget just nu</div>
          <h2>{brief.title}</h2>
          <p>{brief.text}</p>
          {overPct != null && overPct >= 10 && (
            <p className="lt-brief-second">
              {fmtKr(summary.overstock_value_sek)} ({overPct} % av lagervärdet) är bundet i överlager.{' '}
              <button className="lt-link-btn" onClick={() => onNavigate('capital')}>Se kapital</button>
            </p>
          )}
        </div>
        {brief.cta && (
          <button className="lt-btn lt-btn-primary lt-btn-lg" onClick={() => onNavigate(brief.tab)}>
            {brief.cta} <LtIcon name="arrow" />
          </button>
        )}
      </section>}

      {/* Datakontroll och Alla artiklar har egna flikar. Översikten visar bara en rad om datan. */}
      {data.focus && <DataCheckBanner summary={summary} articles={articles} validation={validation} onNavigate={onNavigate} />}

      {!data.focus && <DataCheck validation={validation} summary={summary} articles={articles} />}

      {!data.focus && <div className="lt-kpi-row">
        <KpiTile label="Kritiska brister" basis={summary.basis?.critical} tone="crit" value={fmt(summary.critical)}
          sub={`${fmt(summary.watch)} bevakas${facts.outOfStock ? ` · ${fmt(facts.outOfStock)} slut i lager` : ''}`}
          onClick={() => onNavigate('purchasing')}
          tooltip={"Kritisk = slut i lager, tar slut innan inkommande leverans, eller saldo + inkommande räcker kortare än ledtiden.\nBevaka = lagerpositionen har nått beställningspunkten, eller täcktiden är under 2× (A), 1,5× (B), 1,2× (C) ledtiden."} />
        <KpiTile label="Att beställa" basis={summary.basis?.total_order_value_sek} tone="warn" value={moqHeldCount(summary) > 0 ? `${fmt(ordersOk(summary))} + ${fmt(moqHeldCount(summary))}` : fmt(ordersOk(summary))}
          sub={hasCost ? `Ordervärde ${fmtKr(orderValueOk(summary))}${moqHeldCount(summary) > 0 ? ` + ${fmt(moqHeldCount(summary))} MOQ att kontrollera (${fmtKr(summary.moq_warning_value_sek)})` : ''}` : (moqHeldCount(summary) > 0 ? `+ ${fmt(moqHeldCount(summary))} MOQ att kontrollera` : 'Lägg till inköpspris för ordervärde')}
          onClick={() => onNavigate('purchasing')}
          tooltip={"Lagerpositionen (saldo + alla öppna order) är nere på beställningspunkten: förbrukning × ledtid + säkerhetslager.\nKvantiteten fyller upp till beställningspunkten + 30 dagars förbrukning, avrundat uppåt till MOQ."} />
        <KpiTile label="Lagervärde" basis={summary.basis?.total_stock_value_sek} value={hasCost ? cap.v : null} unit={hasCost ? cap.u : null}
          missing={!hasCost ? 'Kräver inköpspris i filen' : null}
          sub={hasCost ? `${fmtKr(summary.total_stock_value_sek)}` : null}
          onClick={hasCost ? () => onNavigate('capital') : undefined}
          tooltip={`Saldo × inköpspris för alla artiklar.\nÖverlager = täcktid över ${summary.overstock_target_days || 180} dagar. Dött lager = saldo utan förbrukning.`}>
          {hasCost && (
            <div className="lt-mini">
              <div className="lt-minibar" role="img" aria-label={`Överlager ${overPct} %, dött lager ${deadPct} %`}>
                <span className="seg over" style={{ width: `${overPct}%` }} />
                <span className="seg dead" style={{ width: `${deadRaw > 0 ? Math.max(1, deadRaw) : 0}%` }} />
              </div>
              <div className="lt-mini-legend">
                <span><span className="lt-tone-dot over" />Överlager {pctLabel(overRaw)} %</span>
                <span><span className="lt-tone-dot dead" />Dött {pctLabel(deadRaw)} %</span>
              </div>
            </div>
          )}
        </KpiTile>
        <KpiTile label="Att flytta" basis={summary.basis?.slotting} value={hasLoc ? fmt(summary.moves_top_closer ?? summary.articles_to_move) : null}
          missing={!hasLoc ? 'Kräver lagerplats i filen' : null}
          sub={summary.moves_top_closer != null ? `ger 80 % av vinsten · ${fmt(summary.articles_to_move)} totalt` : 'A-artiklar långt från plock'} onClick={hasLoc ? () => onNavigate('slotting') : undefined}
          tooltip={"Flyttar närmare plock för artiklar som plockas ofta. Antalet är de flyttar som tillsammans ger 80 % av vinsten i kortare plockväg."} />
        <KpiTile label="Dött lager" basis={summary.basis?.dead_stock_value_sek} tone="dead" value={fmt(summary.dead_stock)}
          sub={hasCost ? `${fmtKr(summary.dead_stock_value_sek)} utan förbrukning` : 'artiklar utan förbrukning'}
          onClick={() => onNavigate('capital')}
          tooltip={"Saldo > 0 men ingen registrerad förbrukning. Binder kapital utan att bidra till servicenivån."} />
      </div>}

      {!data.focus && top_actions?.length > 0 && (
        <section className="lt-panel lt-actionpanel">
          <div className="lt-panel-head">
            <div>
              <h3>Åtgärder i prioritetsordning</h3>
              <div className="lt-hint">Leveransrisk först, sorterad efter kronor i risk. Sedan kapital och flyttar.</div>
            </div>
            <span className="lt-chip lt-mono">{top_actions.length}</span>
          </div>
          <ol className="lt-action-list">
            {top_actions.map((a, i) => <ActionItem key={`${a.article}-${i}`} a={a} rank={i + 1} hasCost={hasCost} articles={articles} />)}
          </ol>
        </section>
      )}

    </div>
  );
}

// ─── Alla artiklar (egen flik) ────────────────────────────────────────────
function ArticlesTab({ data, onLedtidChange, ledtidOverrides, onResetLedtider }) {
  const { summary, articles } = data;
  return (
    <div className="tab-content lt-overview">
      <section className="section">
        <div className="section-header">
          <h3>Alla artiklar</h3>
          <span className="badge">{fmt(summary.total_articles)} st</span>
        </div>
        <ArticleTable articles={articles} hasCost={summary.has_cost_data} hasLoc={summary.has_location_data}
          onLedtidChange={onLedtidChange} ledtidOverrides={ledtidOverrides} onResetLedtider={onResetLedtider} />
      </section>
    </div>
  );
}

// ─── Datakontroll (egen flik) ─────────────────────────────────────────────
function DataCheckTab({ data }) {
  const { summary, articles, validation } = data;
  return (
    <div className="tab-content lt-overview">
      <DataCheck validation={validation} summary={summary} articles={articles} defaultOpen />
    </div>
  );
}

// Fel i filen + saknade värden: samma tal som Datakontroll-fliken
function dataIssueCounts(summary, articles = []) {
  const errors = articles.filter(a => a.stock_negative).length + articles.filter(a => Number(a.dup_name_rows) > 1).length;
  const missing = (summary.missing_stock_count || 0) + (summary.missing_demand_count || 0) + (summary.missing_price_count || 0);
  return { errors, missing };
}

// En rad på Översikten som pekar till Datakontroll-fliken
function DataCheckBanner({ summary, articles, onNavigate }) {
  const { errors, missing } = dataIssueCounts(summary, articles);
  const parts = [
    errors > 0 ? `${fmt(errors)} fel i filen` : null,
    missing > 0 ? `${fmt(missing)} tomma värden` : null,
    summary.lead_time_default_count > 0 ? `ledtid saknas för ${fmt(summary.lead_time_default_count)} artiklar` : null,
  ].filter(Boolean);
  if (!parts.length) return null;
  return (
    <div className="lt-datacheck">
      <div className="lt-datacheck-row">
        <span className={`lt-tone-dot ${errors > 0 ? 'crit' : 'warn'}`} aria-hidden="true" />
        <span className="lt-eyebrow">Datakontroll</span>
        <span className="lt-datacheck-text">{parts.join(' · ')}. Siffrorna gäller det som finns i filen.</span>
        <button className="lt-link-btn" onClick={() => onNavigate('datacheck')}>Visa datakontrollen →</button>
      </div>
    </div>
  );
}

// ─── Sidomenyns servicenivå + datakvalitet ────────────────────────────────
function ServiceLevelCard({ summary }) {
  // Visar andelen A-artiklar som klarar ledtiden som antal — inte mot servicenivåmålet, som är en annan sak
  // (målet styr säkerhetslagret per artikel; andelen här är hur många som just nu riskerar brist).
  const v = summary?.a_service_level_pct;
  const nA = summary?.a_articles_with_demand;
  const risk = summary?.a_at_risk;
  const hasCounts = nA != null && risk != null;
  const okA = hasCounts ? nA - risk : null;
  const tone = hasCounts ? (risk === 0 ? 'good' : (v ?? 100) >= 90 ? 'warn' : 'crit') : ((v ?? 0) >= 95 ? 'good' : (v ?? 0) >= 85 ? 'warn' : 'crit');
  return (
    <div className="lt-sl">
      <div className="lt-sl-head">
        <span>A-artiklar utan bristrisk</span>
        <InfoTooltip text="Andel A-artiklar med förbrukning vars lager räcker över ledtiden: inte slut i lager, tar inte slut innan leverans och saldo + inkommande räcker längre än ledtiden. Servicenivåmålen i Inställningar styr säkerhetslagret per artikel och jämförs inte med den här siffran." />
      </div>
      <div className="lt-sl-value lt-num">{v != null ? String(v).replace('.', ',') : '—'}<span className="lt-unit">%</span></div>
      <div className="lt-sl-track" role="img" aria-label={`${v} procent av A-artiklarna utan bristrisk`}>
        <i className={tone} style={{ width: `${Math.min(100, v || 0)}%` }} />
      </div>
      <div className="lt-sl-foot">
        <span className={`lt-tone-dot ${tone}`} />
        {hasCounts
          ? (risk === 0 ? `Alla ${fmt(nA)} A-artiklar klarar ledtiden` : `${fmt(risk)} av ${fmt(nA)} A-artiklar med data riskerar brist`)
          : 'Kör analysen igen för att se antal'}
      </div>
      <div className="lt-sl-all lt-num">Alla artiklar: <b>{summary?.service_level_pct != null ? String(summary.service_level_pct).replace('.', ',') : '—'} %</b>
        {summary?.a_in_stock_pct != null && <> · A i lager nu: <b>{String(summary.a_in_stock_pct).replace('.', ',')} %</b></>}</div>
    </div>
  );
}

function QualityChecks({ summary, dataQuality }) {
  const checks = [
    { ok: summary.has_cost_data, label: 'Inköpspris' },
    { ok: summary.has_location_data, label: 'Lagerplats' },
    { ok: summary.has_lead_time_data, label: summary.lead_time_default_count > 0 && summary.has_lead_time_data ? 'Ledtid (delvis)' : 'Ledtid',
      partial: summary.lead_time_default_count > 0 && summary.has_lead_time_data,
      title: summary.lead_time_default_count > 0 ? `Standardledtid används för ${fmt(summary.lead_time_default_count)} artiklar` : undefined },
    { ok: !!summary.xyz_available, label: 'Månadshistorik' },
  ];
  const ok = checks.filter(c => c.ok && !c.partial).length;
  return (
    <div className="lt-qc">
      <div className="lt-sl-head"><span>Dataunderlag</span><span className="lt-mono">{ok}/{checks.length}</span></div>
      {summary.confidence_high != null && (
        <div className="lt-qc-conf lt-num" title="Hur säkra förslagen är, baserat på historik, ledtid, pris och öppna order.">
          Säkerhet: <b>{fmt(summary.confidence_high)}</b> hög · <b>{fmt(summary.confidence_medium)}</b> medel · <b>{fmt(summary.confidence_low)}</b> låg
        </div>
      )}
      <ul>
        {checks.map(c => (
          <li key={c.label} className={c.ok && !c.partial ? '' : 'miss'} title={c.title}>
            <span className="mark">{c.ok && !c.partial ? <LtIcon name="check" size={12} stroke={2.4} /> : '–'}</span>{c.label}
          </li>
        ))}
      </ul>
    </div>
  );
}

const DASH_ICONS = { orders: 'clock', overview: 'home', articles: 'package', datacheck: 'check', abcxyz: 'grid', purchasing: 'trending', slotting: 'move', capital: 'money', history: 'refresh', settings: 'info' };

function Dashboard({ data, onReset, auth, onLogout, theme, onToggleTheme, onLoadAnalysis }) {
  const [activeTab, setActiveTab] = useState('overview');
  const [ledtidOverrides, setLedtidOverrides] = useState({});
  const mainRef = React.useRef(null);

  const handleLedtidChange = (articleId, newDays) => {
    setLedtidOverrides(prev => ({ ...prev, [articleId]: newDays }));
    try {
      const saved = JSON.parse(localStorage.getItem(ck('logitide-articleOverrides')) || '{}');
      localStorage.setItem(ck('logitide-articleOverrides'), JSON.stringify({ ...saved, [articleId]: newDays }));
    } catch {}
    syncCustomerSettings();
  };
  const handleResetLedtider = () => {
    if (window.confirm('Återställ alla manuella ledtider till originalvärden?')) setLedtidOverrides({});
  };

  // Ledtids-overrides räknas om lokalt; övrig logik (zoner, slotting) görs i backend
  const effectiveData = React.useMemo(() => {
    if (Object.keys(ledtidOverrides).length === 0) return data;
    const articles = (data.articles || []).map(a => {
      const override = ledtidOverrides[a.article];
      return override != null ? recalcArticle(a, override) : a;
    });
    return { ...data, articles };
  }, [data, ledtidOverrides]);

  const go = (tab) => {
    setActiveTab(tab);
    try { window.scrollTo({ top: 0 }); } catch {}
  };

  const { summary } = effectiveData;
  const tabs = [
    { id: 'overview', label: 'Översikt' },
    { id: 'articles', label: 'Alla artiklar' },
    { id: 'abcxyz', label: 'ABC/XYZ' },
    { id: 'purchasing', label: 'Inköp', badge: ordersOk(summary), tone: summary?.critical > 0 ? 'crit' : '' },
    ...(data?.orders ? [{ id: 'orders', label: 'Orderprofil' }] : []),
    { id: 'slotting', label: 'Slotting', badge: summary?.has_location_data ? (summary?.moves_top_closer ?? summary?.articles_to_move) : null },
    { id: 'capital', label: 'Kapital', badge: summary?.has_cost_data ? ((summary?.dead_stock || 0) + (summary?.overstock || 0)) : null },
    { id: 'datacheck', label: 'Datakontroll', badge: dataIssueCounts(summary || {}, effectiveData.articles || []).errors || null, tone: 'crit' },
    ...(auth ? [{ id: 'history', label: 'Historik' }] : []),
    { id: 'settings', label: 'Inställningar' },
  ];
  const current = tabs.find(t => t.id === activeTab);
  const meta = effectiveData?.import_meta;
  const sourceName = meta?.filenames?.length ? (meta.filenames.length === 1 ? meta.filenames[0] : `${meta.filenames[0]} + ${meta.filenames.length - 1}`) : null;
  const dashCustomer = useCustomer();
  // Analysen väljer sin kund när den öppnas, så vald kund = analysens kund
  const customerName = dashCustomer?.id ? dashCustomer.name : null;

  return (
    <div className="lt-dash">
      <aside className="lt-side">
        <div className="lt-side-top">
          <Brand size={26} />
          <button className="lt-btn lt-btn-secondary lt-btn-block lt-side-new" onClick={onReset}>
            <LtIcon name="plus" size={14} /> Ny analys
          </button>
        </div>
        <nav className="lt-side-nav" aria-label="Flikar">
          {tabs.map(t => (
            <button key={t.id} className={`lt-nav${activeTab === t.id ? ' is-active' : ''}`} onClick={() => go(t.id)}
              aria-current={activeTab === t.id ? 'page' : undefined}>
              <Icon name={DASH_ICONS[t.id]} size={15} />
              <span>{t.label}</span>
              {t.badge > 0 && <span className={`lt-nav-badge ${t.tone || ''}`}>{fmt(t.badge)}</span>}
            </button>
          ))}
        </nav>
        <div className="lt-side-foot">
          {summary && <ServiceLevelCard summary={summary} />}
          {summary && <QualityChecks summary={summary} dataQuality={data?.data_quality} />}
          {summary && (
            <button className="lt-btn lt-btn-secondary lt-btn-block" onClick={() => openPDFReport()} title="Generera månadsrapport som PDF">
              <Icon name="download" size={13} /> Månadsrapport
            </button>
          )}
          {auth && (
            <div className="lt-side-user">
              <span title={auth.email}>{auth.email}</span>
              <button className="lt-link-btn" onClick={onLogout}>Logga ut</button>
            </div>
          )}
        </div>
      </aside>

      <main className="lt-main main-content" ref={mainRef}>
        <header className="lt-main-top">
          <div style={{ minWidth: 0 }}>
            <h1>{current?.label}</h1>
            <div className="lt-main-meta">
              {customerName
                ? <span className="lt-chip lt-chip-customer" title="Analysen hör till kunden. Inställningar, beslut och historik gäller kunden.">Kund: <b>{customerName}</b></span>
                : <span className="lt-chip lt-chip-warn" title="Analysen är inte sparad på någon kund. Välj kund under Ny analys innan du laddar upp kundens fil.">Ingen kund vald (test)</span>}
              {sourceName && <span className="lt-mono" title={sourceName}>{sourceName}</span>}
              <span className="lt-num">{fmt(summary?.total_articles)} artiklar</span>
              {summary?.analysis_timestamp && <span>Analyserad {summary.analysis_timestamp}</span>}
              {summary?.settings_applied?.length > 0 && <span className="lt-warn-text" title={summary.settings_applied.join('\n')}>Dina inställningar används ({summary.settings_applied.length})</span>}
              {summary?.demand_basis && <span title="Så räknas förbrukningen. Ändras under Inställningar.">Förbrukning: {summary.demand_basis.charAt(0).toLowerCase() + summary.demand_basis.slice(1)}</span>}
            </div>
          </div>
          <div className="lt-main-actions">
            {summary?.critical > 0 && (
              <button className="lt-chip lt-chip-err lt-chip-btn" onClick={() => go('purchasing')}><span className="dot" />{fmt(summary.critical)} kritiska</button>
            )}
            {summary?.articles_to_order > 0 && (
              <button className="lt-chip lt-chip-warn lt-chip-btn" onClick={() => go('purchasing')}>{fmt(ordersOk(summary))} att beställa{moqHeldCount(summary) > 0 ? ` + ${fmt(moqHeldCount(summary))} MOQ` : ''}</button>
            )}
            {summary?.overstock > 0 && summary?.has_cost_data && (
              <button className="lt-chip lt-chip-btn" onClick={() => go('capital')}>{fmt(summary.overstock)} överlager</button>
            )}
            <ThemeToggle theme={theme} onToggle={onToggleTheme} />
          </div>
        </header>
        {activeTab === 'overview' && <OverviewTab data={effectiveData} auth={auth} onNavigate={go} onLedtidChange={handleLedtidChange} ledtidOverrides={ledtidOverrides} onResetLedtider={Object.keys(ledtidOverrides).length > 0 ? handleResetLedtider : null} />}
        {activeTab === 'articles' && <ArticlesTab data={effectiveData} onLedtidChange={handleLedtidChange} ledtidOverrides={ledtidOverrides} onResetLedtider={Object.keys(ledtidOverrides).length > 0 ? handleResetLedtider : null} />}
        {activeTab === 'datacheck' && <DataCheckTab data={effectiveData} />}
        {activeTab === 'abcxyz' && <AbcXyzTab data={effectiveData} />}
        {activeTab === 'purchasing' && <PurchasingTab data={effectiveData} />}
        {activeTab === 'slotting' && <SlottingTab data={effectiveData} />}
        {activeTab === 'orders' && <OrdersTab data={effectiveData} />}
        {activeTab === 'capital' && <CapitalTab data={effectiveData} />}
        {activeTab === 'history' && auth && <HistoryTab token={auth.token} onLoadAnalysis={onLoadAnalysis} />}
        {activeTab === 'settings' && <SettingsTab data={effectiveData} />}
      </main>
    </div>
  );
}

// ─── DASHBOARD HOME (startsida efter inloggning) ─────────────────────────
// ─── DASHBOARD HOME ───────────────────────────────────────────────────────

// KPI-fält som behövs — visas visuellt på startsidan
const KPI_FIELDS = [
  { key: 'artikel',    label: 'Artikelnummer',    icon: '🔖', required: true,  desc: 'Unikt ID per artikel' },
  { key: 'saldo',     label: 'Lagersaldo',        icon: '📦', required: true,  desc: 'Aktuellt lagerantal' },
  { key: 'forbruk',   label: 'Förbrukning',       icon: '📈', required: true,  desc: 'Försäljning/uttag' },
  { key: 'pris',      label: 'Inköpspris',        icon: '💰', required: false, desc: 'Aktiverar kapital-KPI:er' },
  { key: 'ledtid',    label: 'Ledtid (dagar)',    icon: '🚚', required: false, desc: 'Förbättrar beställningsanalys' },
  { key: 'position',  label: 'Lagerplats',        icon: '📍', required: false, desc: 'Aktiverar slotting-analys' },
  { key: 'moq',       label: 'MOQ',               icon: '📋', required: false, desc: 'Minsta orderkvantitet' },
  { key: 'inkommande',label: 'Inkommande order',  icon: '🔄', required: false, desc: 'Förbättrar servicenivå' },
];

// ═══════════════════════════════════════════════════════════════════════════
// LOGITIDE V3 — inloggning, startsida och importstudio
// Stilar: logitide-v3.css (lt-*-klasser). All text på svenska.
// ═══════════════════════════════════════════════════════════════════════════

// Logotyp: tre staplar A/B/C — Pareto som varumärke
function LogoMark({ size = 28 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect x="0.5" y="0.5" width="31" height="31" rx="8" fill="var(--bg3)" stroke="var(--border-strong)" />
      <path d="M8.5 11h15" stroke="var(--accent)" strokeWidth="2.6" strokeLinecap="round" />
      <path d="M8.5 16h10" stroke="var(--text)" strokeOpacity=".8" strokeWidth="2.6" strokeLinecap="round" />
      <path d="M8.5 21h5" stroke="var(--text)" strokeOpacity=".4" strokeWidth="2.6" strokeLinecap="round" />
    </svg>
  );
}

function Brand({ size = 28 }) {
  return (
    <div className="lt-brand">
      <LogoMark size={size} />
      <div>
        <div className="lt-brand-name">Logitide</div>
        <div className="lt-brand-sub">OPTIMIZER</div>
      </div>
    </div>
  );
}

const LT_ICONS = {
  upload: <><path d="M12 15V3" /><path d="m7 8 5-5 5 5" /><path d="M20 15v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-4" /></>,
  x: <><path d="M18 6 6 18" /><path d="m6 6 12 12" /></>,
  check: <path d="M20 6 9 17l-5-5" />,
  alert: <><circle cx="12" cy="12" r="9" /><path d="M12 8v4" /><path d="M12 16h.01" /></>,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></>,
  arrow: <><path d="M5 12h14" /><path d="m13 6 6 6-6 6" /></>,
  back: <><path d="M19 12H5" /><path d="m11 18-6-6 6-6" /></>,
  plus: <><path d="M12 5v14" /><path d="M5 12h14" /></>,
  sparkle: <path d="M12 3l1.8 4.9L19 9.7l-5.2 1.8L12 16.4l-1.8-4.9L5 9.7l5.2-1.8zM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" />,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>,
  moon: <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />,
  lock: <><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></>,
  link: <><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></>,
};
function LtIcon({ name, size = 16, stroke = 1.8 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {LT_ICONS[name]}
    </svg>
  );
}

// ─── Hjälpare för importflödet ────────────────────────────────────────────
const LT_MONTHS = ['jan', 'feb', 'mar', 'apr', 'maj', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
const isPeriodField = (f) => !!f && (/^Period_\d{4}_\d{2}$/.test(f) || /^Månad_\d+$/.test(f));
function fieldLabel(f) {
  if (!f) return 'Ignorera';
  if (f === 'Lagerposition') return 'Lagerplats'; // visningsnamn — fältets nyckel är oförändrad
  if (f === '__date__') return 'Transaktionsdatum';
  if (f === '__qty__') return 'Transaktionsantal';
  let m = f.match(/^Period_(\d{4})_(\d{2})$/);
  if (m) return `Förbrukning ${LT_MONTHS[+m[2] - 1]} ${m[1]}`;
  m = f.match(/^Månad_(\d+)$/);
  if (m) return `Förbrukning ${LT_MONTHS[+m[1] - 1]}`;
  return f;
}
const fmtBytes = (b) => b > 1048576 ? `${(b / 1048576).toLocaleString('sv-SE', { maximumFractionDigits: 1 })} MB` : `${Math.max(1, Math.round(b / 1024))} kB`;
const fmtInt = (n) => (n == null ? '—' : Math.round(n).toLocaleString('sv-SE'));
const LT_MAX_FILES = 5;
const LT_MAX_BYTES = 20 * 1024 * 1024;

function collectSettingsInto(form) {
  try { const cfg = localStorage.getItem(ck('logitide-slottingConfig')); if (cfg) form.append('zone_config', cfg); } catch {}
  try {
    const sup = JSON.parse(localStorage.getItem(ck('logitide-supplierSettings')) || '{}');
    const valid = Object.fromEntries(Object.entries(sup).filter(([, v]) => v != null && v !== ''));
    if (Object.keys(valid).length) form.append('supplier_lead_times', JSON.stringify(valid));
    const gs = JSON.parse(localStorage.getItem(ck('logitide-globalSettings')) || '{}');
    if (gs.defaultLeadTime) form.append('global_lead_time', String(gs.defaultLeadTime));
    form.append('demand_method', gs.demandMethod === 'trend' ? 'trend' : 'snitt');
    if (['latest', 'average', 'forecast'].includes(gs.demandBasis)) form.append('demand_basis', gs.demandBasis);
    if (gs.moqMaxMonths) form.append('moq_max_months', String(gs.moqMaxMonths));
    if (gs.moqMinSek != null && gs.moqMinSek !== '') form.append('moq_min_sek', String(gs.moqMinSek));
    // Artikel i Inställningar går före leverantör och fil (ledtid och MOQ)
    const lt = JSON.parse(localStorage.getItem(ck('logitide-articleOverrides')) || '{}');
    const mq = JSON.parse(localStorage.getItem(ck('logitide-articleMoq')) || '{}');
    const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Number(v)]));
    if (Object.keys(clean(lt)).length || Object.keys(clean(mq)).length)
      form.append('article_overrides', JSON.stringify({ lead_time: clean(lt), moq: clean(mq) }));
    const sl = { A: gs.serviceLevelA, B: gs.serviceLevelB, C: gs.serviceLevelC };
    if (Object.values(sl).some(v => v != null && v !== '')) form.append('service_levels', JSON.stringify(sl));
  } catch {}
  const c = currentCustomer();
  if (c?.id) form.append('customer_id', String(c.id));
}

async function readError(res, fallback) {
  try { const e = await res.json(); return e.detail || fallback; } catch { return fallback; }
}

// Status för en kolumnrad
function rowStatus(sugg, value) {
  const changed = (sugg?.field || '') !== (value || '');
  if (changed) return value ? { cls: 'lt-chip', label: 'Manuell' } : { cls: 'lt-chip lt-chip-muted', label: 'Ignoreras' };
  if (!value) {
    if (sugg?.method === 'ignore') return { cls: 'lt-chip lt-chip-muted', label: 'Ignoreras' };
    if (sugg?.method === 'conflict') return { cls: 'lt-chip lt-chip-warn', label: 'Konflikt', review: true };
    if ((sugg?.samples || []).length === 0) return { cls: 'lt-chip lt-chip-muted', label: 'Tom' };
    return { cls: 'lt-chip lt-chip-muted', label: 'Ej mappad' };
  }
  if (sugg?.confidence === 'auto') return { cls: 'lt-chip lt-chip-ok', label: 'Säker' };
  if (sugg?.method === 'ai') return { cls: 'lt-chip lt-chip-ai', label: 'AI-förslag', review: true };
  return { cls: 'lt-chip lt-chip-warn', label: sugg?.ai_confirmed ? 'Kontrollera · AI håller med' : 'Kontrollera', review: true };
}

// ─── Poängring ────────────────────────────────────────────────────────────
function ScoreRing({ value = 0, size = 64, stroke = 5 }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const v = Math.max(0, Math.min(100, value || 0));
  const color = v >= 80 ? 'var(--green)' : v >= 50 ? 'var(--accent)' : 'var(--orange)';
  return (
    <div className="lt-ring" style={{ width: size, height: size }} role="img" aria-label={`Analysgrad ${v} procent`}>
      <svg width={size} height={size}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--bg4)" strokeWidth={stroke} />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke}
          strokeDasharray={c} strokeDashoffset={c * (1 - v / 100)} strokeLinecap="round"
          style={{ transition: 'stroke-dashoffset .5s ease' }} />
      </svg>
      <div className="lt-ring-label" style={{ fontSize: size > 80 ? 22 : 15 }}>{fmtPct(v)}</div>
    </div>
  );
}

// ─── Tema-knapp (ersätter emoji-varianten) ────────────────────────────────
function ThemeToggle({ theme, onToggle }) {
  return (
    <button className="lt-theme" onClick={onToggle} title={theme === 'dark' ? 'Byt till ljust läge' : 'Byt till mörkt läge'}
      aria-label={theme === 'dark' ? 'Byt till ljust läge' : 'Byt till mörkt läge'}>
      <LtIcon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
    </button>
  );
}

// ─── Inloggning ───────────────────────────────────────────────────────────
// Förhandsvisning av startsidan på inloggningen: visar vad kunden får, i kundens språk.
// Talen kommer från demolagret och märks som exempel.
function LoginPreview() {
  const kpis = [
    { label: 'Kapital att frigöra', value: '23,6', unit: 'Mkr', basis: 'Beräknad', tone: 'accent' },
    { label: 'Gångtid att spara', value: '18,3', unit: 'h/år', basis: 'Uppskattad', tone: 'green' },
    { label: 'Riskerar brist', value: '43', unit: 'artiklar', basis: 'Beräknad', tone: 'red' },
  ];
  const todo = [
    ['Beställ eller påskynda 43 kritiska artiklar', '529 tkr'],
    ['Minska överlager i 72 artiklar', '23,3 Mkr'],
    ['Avveckla dött lager, 20 artiklar', '330 tkr'],
  ];
  return (
    <figure className="lt-preview" aria-label="Exempel på startsidan">
      <div className="lt-preview-bar">
        <span className="lt-preview-dots"><i /><i /><i /></span>
        <span>Startsida · Demolager</span>
        <span className="lt-preview-tag">Exempel</span>
      </div>
      <div className="lt-preview-body">
        <div className="lt-preview-eyebrow">Läget</div>
        <div className="lt-preview-title">Beställ eller påskynda 43 kritiska artiklar</div>
        <div className="lt-preview-kpis">
          {kpis.map(k => (
            <div key={k.label} className={`lt-preview-kpi is-${k.tone}`}>
              <span className="lt-preview-kpi-label">{k.label}</span>
              <span className="lt-preview-kpi-value">{k.value}<small>{k.unit}</small></span>
              <span className={`lt-chip ${k.basis === 'Beräknad' ? 'lt-chip-ok' : 'lt-chip-warn'}`}><span className="dot" />{k.basis}</span>
            </div>
          ))}
        </div>
        <div className="lt-preview-eyebrow">Gör detta först</div>
        <ol className="lt-preview-todo">
          {todo.map(([t, v], i) => (
            <li key={t}><span className="n">{i + 1}</span><span className="t">{t}</span><span className="v">{v}</span></li>
          ))}
        </ol>
      </div>
    </figure>
  );
}

function LoginPage({ onLogin, notice, theme, onToggleTheme }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const handleLogin = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${API_URL}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password })
      });
      if (!res.ok) throw new Error(await readError(res, 'Felaktig e-post eller lösenord'));
      const data = await res.json();
      localStorage.setItem('logitide_token', data.token);
      localStorage.setItem('logitide_email', data.email);
      localStorage.setItem('logitide_company', data.company || '');
      onLogin({ token: data.token, email: data.email, company: data.company });
    } catch (err) {
      setError(err instanceof TypeError
        ? 'Kunde inte nå servern. Kontrollera internetanslutningen och försök igen.'
        : err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="lt-auth">
      <aside className="lt-auth-brand">
        <Brand size={30} />
        <div className="lt-auth-pitch">
          <div className="lt-eyebrow">Lageroptimering för supply chain</div>
          <h1>Varje artikel på rätt nivå. <span>Varje krona i arbete.</span></h1>
          <p>Ladda upp exporten från ert affärssystem. Logitide visar vad som binder kapital,
            vad som riskerar brist och vad ni ska göra först, i kronor och timmar.</p>
        </div>
        <LoginPreview />
        <ul className="lt-auth-points">
          <li><b>Åtgärder i ordning</b>Varje fynd med åtgärd och värde i kronor</li>
          <li><b>Märkta tal</b>Beräknad eller Uppskattad, så ni vet vad som håller</li>
          <li><b>Förstår er fil</b>Kolumnerna känns igen, ni behöver inte städa</li>
        </ul>
        <div className="lt-auth-foot"><span>Logitide Optimizer</span><span>Byggd för svenska lager</span></div>
      </aside>

      <main className="lt-auth-main">
        {onToggleTheme && <ThemeToggle theme={theme} onToggle={onToggleTheme} />}
        <form className="lt-auth-card" onSubmit={handleLogin} noValidate>
          <div className="lt-auth-mark"><LogoMark size={40} /></div>
          <h2>Välkommen tillbaka</h2>
          <p>Logga in för att fortsätta till dina kunder och analyser.</p>
          {notice && !error && <div className="lt-alert lt-alert-info" role="status"><LtIcon name="info" /><span>{notice}</span></div>}
          <label className="lt-field">
            <span>E-post</span>
            <input id="lt-email" className="lt-input" type="email" autoComplete="email" autoFocus
              placeholder="namn@foretag.se" value={email} onChange={e => setEmail(e.target.value)} required />
          </label>
          <label className="lt-field">
            <span>Lösenord</span>
            <div className="lt-input-wrap">
              <input id="lt-password" className="lt-input" type={showPw ? 'text' : 'password'} autoComplete="current-password"
                value={password} onChange={e => setPassword(e.target.value)} required />
              <button type="button" className="lt-input-btn" onClick={() => setShowPw(v => !v)}
                aria-label={showPw ? 'Dölj lösenord' : 'Visa lösenord'}>{showPw ? 'Dölj' : 'Visa'}</button>
            </div>
          </label>
          {error && <div className="lt-alert lt-alert-error" role="alert"><LtIcon name="alert" /><span>{error}</span></div>}
          <button type="submit" className="lt-btn lt-btn-primary lt-btn-lg lt-btn-block"
            disabled={loading || !email || !password}>
            {loading ? <><span className="lt-spinner" /> Loggar in…</> : 'Logga in'}
          </button>
          <p className="lt-auth-help">Saknar du konto eller har glömt lösenordet? Kontakta din Logitide-kontakt så hjälper vi dig.</p>
        </form>
        <div className="lt-auth-legal">
          <span><LtIcon name="lock" size={12} stroke={2} /> Krypterad anslutning</span>
          <span>© {new Date().getFullYear()} Logitide</span>
        </div>
      </main>
    </div>
  );
}

// ─── Stegindikator (3 steg) ───────────────────────────────────────────────
const LT_STEPS = [['files', 'Ladda upp'], ['review', 'Granska'], ['run', 'Analys']];
function StepRail({ step }) {
  const idx = LT_STEPS.findIndex(([k]) => k === step);
  return (
    <nav className="lt-steps" aria-label="Steg">
      {LT_STEPS.map(([k, label], i) => (
        <React.Fragment key={k}>
          {i > 0 && <span className="lt-step-sep" />}
          <div className={`lt-step${i < idx ? ' is-done' : ''}${i === idx ? ' is-active' : ''}`} aria-current={i === idx ? 'step' : undefined}>
            <span className="lt-step-n">{i < idx ? <LtIcon name="check" size={12} stroke={2.4} /> : i + 1}</span>
            {label}
          </div>
        </React.Fragment>
      ))}
    </nav>
  );
}

// ─── Framsteg under inläsning ─────────────────────────────────────────────
function ProgressList({ stages, active }) {
  return (
    <ul className="lt-progress" aria-live="polite">
      {stages.map((s, i) => (
        <li key={s} className={i < active ? 'is-done' : i === active ? 'is-active' : ''}>
          <span className="mark">
            {i < active ? <LtIcon name="check" size={14} stroke={2.4} /> : i === active ? <span className="lt-spinner" style={{ width: 12, height: 12 }} /> : null}
          </span>
          {s}
        </li>
      ))}
    </ul>
  );
}
function useStagedProgress(running, count, ms = 1400) {
  const [i, setI] = useState(0);
  useEffect(() => {
    if (!running) { setI(0); return; }
    const t = setInterval(() => setI(v => Math.min(v + 1, count - 1)), ms);
    return () => clearInterval(t);
  }, [running, count, ms]);
  return i;
}

// ─── Mappningstabell för en fil ───────────────────────────────────────────
function MappingTable({ file, fileKey, values, onChange, fields, filter }) {
  const cols = Object.entries(file.columns || {});
  const counts = {};
  Object.values(values).forEach(v => { if (v && !v.startsWith('__') && !isPeriodField(v)) counts[v] = (counts[v] || 0) + 1; });
  const groups = [];
  fields.forEach(f => { let g = groups.find(x => x.name === f.group); if (!g) groups.push(g = { name: f.group, items: [] }); g.items.push(f); });

  const rows = cols.map(([col, s]) => {
    const v = values[col] || '';
    const st = rowStatus(s, v);
    const dup = v && counts[v] > 1;
    return { col, s, v, st, dup };
  }).filter(r => filter === 'all' || r.st.review || r.dup);

  if (!rows.length) return <div className="lt-empty">Inga kolumner behöver granskas i den här filen.</div>;

  return (
    <div className="lt-table-wrap">
      <table className="lt-table">
        <thead>
          <tr><th>Kolumn i filen</th><th>Exempelvärden</th><th>Ifyllt</th><th>Logitide-fält</th><th>Status</th></tr>
        </thead>
        <tbody>
          {rows.map(({ col, s, v, st, dup }) => {
            const inCatalog = (x) => fields.some(f => f.key === x);
            const extras = [...new Set([v, s.field, s.suggested].filter(x => x && !inCatalog(x)))];
            const why = dup ? `${fieldLabel(v)} används av flera kolumner — välj en` : s.explanation;
            return (
              <tr key={col} className={dup ? 'is-error' : st.review ? 'is-review' : ''}>
                <td>
                  <div className="lt-col-name">{col}</div>
                  {why && <div className="lt-col-why">{why}</div>}
                </td>
                <td>
                  <div className="lt-samples">
                    {(s.samples || []).slice(0, 3).map((x, i) => <span key={i} className="lt-sample" title={x}>{x}</span>)}
                    {!(s.samples || []).length && <span className="lt-subtle" style={{ fontSize: 12 }}>tom</span>}
                  </div>
                </td>
                <td>
                  <div className="lt-fill"><span className="lt-fill-bar"><i className={s.fill_pct < 70 ? 'low' : ''} style={{ width: `${s.fill_pct}%` }} /></span>{s.fill_pct}%</div>
                </td>
                <td className="lt-map-cell">
                  <label className="lt-sr" htmlFor={`map-${fileKey}-${col}`}>Logitide-fält för {col}</label>
                  <select id={`map-${fileKey}-${col}`} className={`lt-select${!v ? ' is-empty' : ''}${dup ? ' is-error' : ''}`}
                    value={v} onChange={e => onChange(col, e.target.value)}>
                    <option value="">Ignorera</option>
                    {extras.map(x => <option key={x} value={x}>{fieldLabel(x)}</option>)}
                    {groups.map(g => (
                      <optgroup key={g.name} label={g.name}>
                        {g.items.map(f => <option key={f.key} value={f.key}>{f.key}</option>)}
                      </optgroup>
                    ))}
                    {file.is_transaction_file && (
                      <optgroup label="Transaktioner">
                        {['__date__', '__qty__'].filter(x => !extras.includes(x)).map(x =>
                          <option key={x} value={x}>{fieldLabel(x)}</option>)}
                      </optgroup>
                    )}
                  </select>
                </td>
                <td><span className={dup ? 'lt-chip lt-chip-err' : st.cls}>{dup ? 'Dubblett' : st.label}</span></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ─── Konsultens bedömning — deterministisk text från täckningen ───────────
function adviceFor(cov, meta) {
  if (!cov) return [];
  const out = [];
  const byKey = Object.fromEntries(cov.analyses.map(a => [a.key, a]));
  if (!cov.base_ok) {
    out.push('Grunddata saknas: analysen kräver artikelnummer, lagersaldo och någon form av förbrukning.');
    return out;
  }
  if (cov.level === 3) out.push('Datan räcker för en fullständig analys — statistiskt säkerhetslager, trend och prognos, kapitalbindning och slotting kan räknas fram.');
  else if (cov.level === 2) out.push('Datan räcker för inköpsstyrning och kapitalanalys. Några analyser blir begränsade tills fler fält finns med.');
  else out.push('Datan räcker för en grundanalys: lagerstatus, täcktid och inköpsförslag. Värdebaserade analyser kräver inköpspris.');
  if (byKey.status?.notes?.length) out.push(`${byKey.status.notes[0]} — brist- och beställningsdatum blir därför ungefärliga.`);
  const top = (cov.suggestions || []).find(s => s.unlocks.length) || (cov.suggestions || [])[0];
  if (top) {
    const what = top.unlocks.length ? `låser upp ${top.unlocks.join(', ')}` : `förbättrar ${top.improves.slice(0, 3).join(', ')}`;
    out.push(`Viktigast att komplettera: ${top.label.toLowerCase()} — ${what}.`);
  }
  if (meta?.lowJoin) out.push(`Obs: ${meta.lowJoin}`);
  return out;
}

// ─── Importstudion v2 — släpp fil → granska → kör ─────────────────────────
const LOAD_STAGES = ['Läser filerna och hittar rubrikraden', 'Profilerar varje kolumns innehåll', 'Matchar mot Logitides datamodell', 'Beräknar analysförmåga'];
const RUN_STAGES = ['Slår ihop filerna per artikelnummer', 'Beräknar förbrukning och variation', 'ABC × XYZ och säkerhetslager', 'Inköpsförslag, kapital och slotting'];

function ImportStudio({ auth, onAnalysis, latest, analysisCount, onOpenLatest }) {
  const [step, setStep] = useState('files'); // files | review
  const [files, setFiles] = useState([]);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(null); // 'suggest' | 'run'
  const [error, setError] = useState(null);
  const [sugg, setSugg] = useState(null);
  const [mapping, setMapping] = useState({});
  const [active, setActive] = useState('file_0');
  const [showAll, setShowAll] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [coverage, setCoverage] = useState(null);
  const [covLoading, setCovLoading] = useState(false);
  const inputRef = React.useRef(null);
  const addRef = React.useRef(null);
  const firstRun = React.useRef(true);
  const authHeaders = auth?.token ? { Authorization: `Bearer ${auth.token}` } : {};

  const loadStage = useStagedProgress(busy === 'suggest', LOAD_STAGES.length, 900);
  const runStage = useStagedProgress(busy === 'run', RUN_STAGES.length, 1800);

  const validate = (list) => {
    const bad = list.find(f => !/\.(xlsx|xls|xlsm|csv)$/i.test(f.name));
    if (bad) return `${bad.name}: bara Excel (.xlsx, .xls) och CSV stöds.`;
    const big = list.find(f => f.size > LT_MAX_BYTES);
    if (big) return `${big.name} är ${fmtBytes(big.size)} — max 20 MB per fil.`;
    return null;
  };

  // Läs filerna direkt när de släpps — ingen extra knapp
  const readFiles = async (list) => {
    if (!list.length) return;
    setBusy('suggest'); setError(null);
    try {
      const form = new FormData();
      list.forEach(f => form.append('files', f));
      const res = await fetch(`${API_URL}/import/suggest-mappings`, { method: 'POST', body: form, headers: authHeaders });
      if (!res.ok) throw new Error(await readError(res, 'Kunde inte läsa filerna.'));
      const data = await res.json();
      const m = {};
      Object.entries(data.files || {}).forEach(([fk, fd]) => {
        m[fk] = {};
        Object.entries(fd.columns || {}).forEach(([col, s]) => { m[fk][col] = s.field || ''; });
      });
      firstRun.current = true;
      setSugg(data);
      setMapping(m);
      setCoverage(data.coverage || null);
      const firstReview = Object.entries(data.files || {}).find(([, fd]) =>
        Object.values(fd.columns).some(s => rowStatus(s, s.field || '').review));
      setActive(firstReview ? firstReview[0] : 'file_0');
      setShowAll(false);
      setStep('review');
    } catch (e) {
      setError(e instanceof TypeError ? 'Kunde inte nå servern. Försök igen om en stund.' : e.message);
    } finally {
      setBusy(null);
    }
  };

  const addFiles = (incomingList, { replace = false } = {}) => {
    setError(null);
    const incoming = Array.from(incomingList || []);
    if (!incoming.length) return;
    const err = validate(incoming);
    if (err) { setError(err); return; }
    const base = replace ? [] : files;
    const names = new Set(base.map(f => f.name));
    let merged = [...base, ...incoming.filter(f => !names.has(f.name))];
    if (merged.length > LT_MAX_FILES) {
      setError(`Max ${LT_MAX_FILES} filer per analys — de första ${LT_MAX_FILES} används.`);
      merged = merged.slice(0, LT_MAX_FILES);
    }
    setFiles(merged);
    readFiles(merged);
  };

  // Levande täckning när mappningen ändras
  const mappedFields = React.useMemo(() => {
    const set = new Set();
    let hasTrans = false;
    Object.values(mapping).forEach(fm => Object.values(fm).forEach(v => {
      if (!v) return;
      if (v === '__date__') hasTrans = true;
      if (!v.startsWith('__')) set.add(v);
    }));
    const periods = [...set].filter(isPeriodField).length;
    return { fields: [...set].sort(), periods: hasTrans ? Math.max(periods, 12) : periods };
  }, [mapping]);

  useEffect(() => {
    if (step !== 'review') return;
    if (firstRun.current) { firstRun.current = false; return; }
    const t = setTimeout(async () => {
      setCovLoading(true);
      try {
        const res = await fetch(`${API_URL}/import/coverage`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify(mappedFields)
        });
        if (res.ok) setCoverage(await res.json());
      } catch {} finally { setCovLoading(false); }
    }, 350);
    return () => clearTimeout(t);
  }, [mappedFields]);

  const setField = (fk, col, val) => setMapping(prev => ({ ...prev, [fk]: { ...prev[fk], [col]: val } }));

  const dupIssues = React.useMemo(() => {
    const out = [];
    Object.entries(mapping).forEach(([fk, fm]) => {
      const seen = {};
      Object.entries(fm).forEach(([col, v]) => {
        if (!v || v.startsWith('__') || isPeriodField(v)) return;
        if (seen[v]) out.push(`${fieldLabel(v)} i ${sugg?.files?.[fk]?.filename}`); else seen[v] = col;
      });
    });
    return out;
  }, [mapping, sugg]);

  const reviewCount = (fk) => {
    const fd = sugg?.files?.[fk];
    if (!fd) return 0;
    return Object.entries(fd.columns).filter(([col, s]) => rowStatus(s, mapping[fk]?.[col] || '').review).length;
  };

  const runAnalysis = async () => {
    setBusy('run'); setError(null);
    try {
      const form = new FormData();
      files.forEach(f => form.append('files', f));
      form.append('mapping', JSON.stringify(mapping));
      collectSettingsInto(form);
      const res = await fetch(`${API_URL}/import/run`, { method: 'POST', body: form, headers: authHeaders });
      if (!res.ok) throw new Error(await readError(res, 'Analysen misslyckades.'));
      const data = await res.json();
      window._lastAnalysisData = data;
      window._lastUploadedFile = files.length === 1 ? files[0] : null;
      onAnalysis(data);
    } catch (e) {
      setError(e instanceof TypeError ? 'Kunde inte nå servern. Försök igen om en stund.' : e.message);
      setBusy(null);
    }
  };

  const reset = () => { setStep('files'); setFiles([]); setSugg(null); setMapping({}); setCoverage(null); setError(null); };

  const dropProps = {
    onDragOver: e => { e.preventDefault(); setOver(true); },
    onDragLeave: () => setOver(false),
    onDrop: e => { e.preventDefault(); setOver(false); addFiles(e.dataTransfer.files, { replace: step === 'files' }); },
  };

  // ════════ Steg 1: ladda upp ════════
  if (step === 'files') {
    return (
      <div className="lt-studio">
        <StepRail step="files" />
        <div className="lt-hero-center">
          <CustomerPicker />
          <div className="lt-eyebrow">Ny analys</div>
          <h1>Släpp er lagerfil. Resten sköter Logitide.</h1>
          <p>Excel eller CSV direkt från affärssystemet — en eller flera filer. Kolumnerna tolkas automatiskt och ni ser direkt vad datan räcker till.</p>
        </div>

        <div className={`lt-drop lt-drop-xl${over ? ' is-over' : ''}${busy ? ' is-busy' : ''}`}
          role="button" tabIndex={0} aria-label="Välj filer att analysera"
          onClick={() => !busy && inputRef.current?.click()}
          onKeyDown={e => { if (!busy && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); inputRef.current?.click(); } }}
          {...(busy ? {} : dropProps)}>
          {busy === 'suggest' ? (
            <>
              <div className="lt-drop-files">
                {files.map(f => <span key={f.name} className="lt-chip lt-mono">{f.name}</span>)}
              </div>
              <ProgressList stages={LOAD_STAGES} active={loadStage} />
            </>
          ) : (
            <>
              <div className="lt-drop-icon"><LtIcon name="upload" size={22} /></div>
              <h3>Släpp filer här</h3>
              <p>eller <span className="lt-link">välj från datorn</span> · .xlsx .xls .csv · upp till {LT_MAX_FILES} filer</p>
            </>
          )}
          <input ref={inputRef} type="file" multiple accept=".xlsx,.xls,.xlsm,.csv" hidden
            onChange={e => { addFiles(e.target.files, { replace: true }); e.target.value = ''; }} />
        </div>

        {error && <div className="lt-alert lt-alert-error" role="alert" style={{ marginTop: 12 }}><LtIcon name="alert" /><span>{error}</span></div>}

        <div className="lt-needs">
          <span className="lt-subtle">Behövs:</span>
          <span className="lt-need req">Artikelnummer</span>
          <span className="lt-need req">Lagersaldo</span>
          <span className="lt-need req">Förbrukning</span>
          <span className="lt-sep">·</span>
          <button className="lt-link-btn" onClick={() => setShowGuide(v => !v)} aria-expanded={showGuide}>
            {showGuide ? 'Dölj' : 'Vad låser upp mer?'}
          </button>
        </div>
        {showGuide && (
          <div className="lt-guide-grid">
            {[['Inköpspris', 'Kapitalbindning och värdebaserad ABC'], ['Ledtid', 'Exakta brist- och beställningsdatum'],
              ['6–12 månaders historik', 'XYZ, trend och statistiskt säkerhetslager'], ['Lagerplats', 'Slotting'],
              ['MOQ · Beställt · ETA', 'Exakta orderförslag'], ['Leverantör', 'Ledtid per leverantör']].map(([k, v]) => (
              <div key={k}><b>{k}</b><span>{v}</span></div>
            ))}
          </div>
        )}

        {latest?.summary && (
          <section className="lt-latest-row" aria-label="Senaste analys">
            <div className="lt-latest-meta">
              <div className="lt-eyebrow">Senaste analys</div>
              <div className="lt-latest-name">{latest.filename || 'Analys'}</div>
              <div className="lt-hint">
                {latest.created_at ? new Date(latest.created_at).toLocaleDateString('sv-SE', { day: 'numeric', month: 'long' }) : ''}
                {analysisCount > 1 ? ` · ${analysisCount} sparade` : ''}
              </div>
            </div>
            <div className="lt-latest-kpis">
              {[
                ['Artiklar', fmtInt(latest.summary.total_articles), ''],
                ['Kritiska', fmtInt(latest.summary.critical), latest.summary.critical > 0 ? 'crit' : 'good'],
                ['Att beställa', `${fmtInt(ordersOk(latest.summary))}${moqHeldCount(latest.summary) > 0 ? ` + ${fmtInt(moqHeldCount(latest.summary))} MOQ` : ''}`, ordersOk(latest.summary) > 0 ? 'warn' : ''],
                ['A utan bristrisk', latest.summary.a_service_level_pct != null ? fmtPct(latest.summary.a_service_level_pct) : '—', latest.summary.a_service_level_pct >= 95 ? 'good' : 'warn'],
                ['Lagervärde', latest.summary.has_cost_data ? `${fmtInt(latest.summary.total_stock_value_sek / 1000)} tkr` : '—', ''],
              ].map(([l, v, c]) => (
                <div key={l}><div className="lt-kpi-label">{l}</div><div className={`lt-kpi-value ${c}`}>{v}</div></div>
              ))}
            </div>
            <button className="lt-btn lt-btn-secondary" onClick={onOpenLatest} disabled={!latest.full_data?.articles}>
              Öppna <LtIcon name="arrow" />
            </button>
          </section>
        )}
      </div>
    );
  }

  // ════════ Steg 2: granska och kör — allt på en sida ════════
  const fileEntries = Object.entries(sugg?.files || {});
  const cur = sugg?.files?.[active];
  const allCols = fileEntries.reduce((n, [, fd]) => n + Object.keys(fd.columns).length, 0);
  const totalReview = fileEntries.reduce((n, [fk]) => n + reviewCount(fk), 0);
  const primary = fileEntries.map(([, fd]) => fd).find(fd => fd.join?.primary) || fileEntries[0]?.[1];
  const articleCount = primary?.join?.total ?? primary?.rows;
  const hasTrans = fileEntries.some(([, fd]) => fd.is_transaction_file);
  const lowJoin = fileEntries.map(([, fd]) => fd).find(fd => fd.join?.matched_pct != null && fd.join.matched_pct < 80);
  const advice = adviceFor(coverage, { lowJoin: lowJoin ? `bara ${lowJoin.join.matched_pct} % av artiklarna i ${lowJoin.filename} finns i huvudfilen — kontrollera att artikelnumren har samma format.` : null });
  const blockReason = !coverage?.base_ok
    ? 'Artikelnummer, lagersaldo och förbrukning behövs. Välj rätt fält för kolumnerna nedan.'
    : dupIssues.length ? `Samma fält är valt för flera kolumner: ${dupIssues.join(', ')}.` : null;
  const canRun = !!coverage?.base_ok && !dupIssues.length && !busy;
  const nFields = mappedFields.fields.filter(f => !isPeriodField(f)).length;
  const needsAttention = totalReview > 0 || !!blockReason;

  return (
    <div className={`lt-studio${over ? ' is-over' : ''}`} {...dropProps}>
      <StepRail step={busy === 'run' ? 'run' : 'review'} />

      {/* Filrad */}
      <div className="lt-filebar">
        {fileEntries.map(([fk, fd]) => (
          <div key={fk} className="lt-filepill">
            <span className={`lt-file-ico ${/\.csv$/i.test(fd.filename) ? 'csv' : 'xls'}`}>{(fd.filename.split('.').pop() || '').toUpperCase().slice(0, 4)}</span>
            <div style={{ minWidth: 0 }}>
              <div className="lt-file-name" title={fd.filename}>{fd.filename}</div>
              <div className="lt-file-meta">{fd.role_label} · {fmtInt(fd.rows)} rader{fd.join?.matched_pct != null ? ` · ${fd.join.matched_pct} % matchar` : ''}</div>
            </div>
          </div>
        ))}
        <div className="lt-filebar-actions">
          {files.length < LT_MAX_FILES && (
            <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={() => addRef.current?.click()} disabled={!!busy}>
              <LtIcon name="plus" size={14} /> Lägg till fil
            </button>
          )}
          <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={reset} disabled={!!busy}>Börja om</button>
          <input ref={addRef} type="file" multiple accept=".xlsx,.xls,.xlsm,.csv" hidden
            onChange={e => { addFiles(e.target.files); e.target.value = ''; }} />
        </div>
      </div>

      {busy === 'suggest' && (
        <div className="lt-panel lt-panel-pad" style={{ textAlign: 'center', marginBottom: 16 }}>
          <ProgressList stages={LOAD_STAGES} active={loadStage} />
        </div>
      )}

      {/* Beslutspanel */}
      {coverage && busy !== 'suggest' && (
        <section className="lt-panel lt-decision">
          <div className="lt-decision-main">
            <ScoreRing value={coverage.score} size={88} stroke={7} />
            <div className="lt-decision-text">
              <div className="lt-eyebrow">{covLoading ? 'Räknar om…' : 'Analysförmåga'}</div>
              <h2>{coverage.base_ok ? coverage.level_label : 'Grunddata saknas'}</h2>
              <p className="lt-muted">
                {coverage.ready_count} av {coverage.total} analyser fullt tillgängliga
                {coverage.partial_count ? ` · ${coverage.partial_count} begränsade` : ''}
                {coverage.locked_count ? ` · ${coverage.locked_count} låsta` : ''}
              </p>
              <div className="lt-cap-facts">
                <span><b>{fmtInt(articleCount)}</b> artiklar</span>
                <span><b>{allCols}</b> kolumner tolkade</span>
                <span><b>{nFields}</b> datafält</span>
                {hasTrans ? <span><b>Transaktioner</b> → historik</span> : <span><b>{mappedFields.periods}</b> mån historik</span>}
              </div>
            </div>
            <div className="lt-decision-cta">
              <button className="lt-btn lt-btn-primary lt-btn-xl" onClick={runAnalysis} disabled={!canRun}>
                {busy === 'run' ? <><span className="lt-spinner" /> Analyserar…</> : <>Kör analysen <LtIcon name="arrow" /></>}
              </button>
              {busy === 'run' ? <ProgressList stages={RUN_STAGES} active={runStage} />
                : blockReason ? <div className="lt-hint lt-hint-warn">{blockReason}</div>
                : <div className="lt-hint">{totalReview ? `${totalReview} ${totalReview === 1 ? 'kolumn' : 'kolumner'} har förslag att bekräfta — analysen kan köras ändå.` : 'Alla kolumner är tolkade.'}</div>}
            </div>
          </div>

          {advice.length > 0 && (
            <div className="lt-advice">{advice.map((t, i) => <p key={i}>{t}</p>)}</div>
          )}

          <div className="lt-analysis-strip">
            {coverage.analyses.map(a => (
              <div key={a.key} className={`lt-an ${a.status}`}
                title={a.status === 'locked' ? `Kräver ${a.missing_required.join(', ')}` : a.status === 'partial' ? (a.notes[0] || `Blir bättre med ${a.missing_recommended.join(', ')}`) : a.description}>
                <span className={`lt-status-dot ${a.status}`} />{a.name}
              </div>
            ))}
          </div>
        </section>
      )}

      {error && <div className="lt-alert lt-alert-error" role="alert" style={{ marginTop: 12 }}><LtIcon name="alert" /><span>{error}</span></div>}

      {/* Kolumner — bara det som behöver uppmärksamhet visas direkt */}
      {cur && busy !== 'suggest' && (
        <section className="lt-panel" style={{ marginTop: 16, overflow: 'hidden' }}>
          <div className="lt-colhead">
            <div>
              <div className="lt-panel-title" style={{ margin: 0 }}>
                {needsAttention && !showAll ? `${totalReview} ${totalReview === 1 ? 'kolumn' : 'kolumner'} att bekräfta` : 'Kolumner'}
              </div>
              <div className="lt-hint">
                {needsAttention && !showAll ? 'Logitide har gissat — ändra om något är fel.' : `${allCols} kolumner i ${fileEntries.length} ${fileEntries.length === 1 ? 'fil' : 'filer'}. Ändra ett fält så räknas analysförmågan om.`}
                {sugg?.ai?.enabled ? ' AI har granskat osäkra kolumner.' : ''}
              </div>
            </div>
            <button className="lt-btn lt-btn-secondary lt-btn-sm" onClick={() => setShowAll(v => !v)} aria-expanded={showAll}>
              {showAll ? 'Visa bara det som behöver granskas' : `Visa alla ${allCols} kolumner`}
            </button>
          </div>

          {(showAll || needsAttention) && (
            <>
              {fileEntries.length > 1 && (
                <div className="lt-tabs" role="tablist">
                  {fileEntries.map(([fk, fd]) => {
                    const n = reviewCount(fk);
                    return (
                      <button key={fk} role="tab" aria-selected={active === fk} className={`lt-tab${active === fk ? ' is-active' : ''}`} onClick={() => setActive(fk)}>
                        {fd.filename}
                        <span className={`lt-count${n ? '' : ' ok'}`}>{n ? n : <LtIcon name="check" size={10} stroke={3} />}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              {(cur.ai_summary || cur.notes?.length > 0 || cur.header_row > 0) && (
                <div className="lt-filehead">
                  {cur.ai_summary && <div className="lt-ai-note"><span className="lt-chip lt-chip-ai"><LtIcon name="sparkle" size={11} /> AI</span><span>{cur.ai_summary}</span></div>}
                  {(cur.notes?.length > 0 || cur.header_row > 0) && (
                    <ul className="lt-notes">
                      {cur.header_row > 0 && <li>Rubrikerna hittades på rad {cur.header_row + 1}</li>}
                      {(cur.notes || []).map((n, i) => <li key={i}>{n}</li>)}
                    </ul>
                  )}
                </div>
              )}
              <MappingTable file={cur} fileKey={active} values={mapping[active] || {}} fields={sugg.fields || []}
                filter={showAll ? 'all' : 'review'} onChange={(col, v) => setField(active, col, v)} />
            </>
          )}
        </section>
      )}

      {/* Så får ni ut mer */}
      {coverage?.suggestions?.length > 0 && busy !== 'suggest' && (
        <details className="lt-panel lt-more">
          <summary>
            <span className="lt-panel-title" style={{ margin: 0 }}>Så får ni ut mer nästa gång</span>
            <span className="lt-hint">{coverage.suggestions.length} förslag</span>
          </summary>
          {coverage.suggestions.slice(0, 4).map(s => (
            <div className="lt-unlock-row" key={s.field}>
              <span className="lt-unlock-plus"><LtIcon name="plus" size={14} /></span>
              <div>
                <b>{s.label}</b>
                <p>
                  {s.unlocks.length > 0 && <>Låser upp {s.unlocks.join(', ')}. </>}
                  {s.improves.length > 0 && <>Förbättrar {s.improves.join(', ')}.</>}
                </p>
              </div>
            </div>
          ))}
        </details>
      )}

      {busy !== 'suggest' && <NextModelsPanel models={coverage?.next_models} />}

    </div>
  );
}

// ─── Startsida ────────────────────────────────────────────────────────────
function DashboardHome({ onAnalysis, onOpenAnalysis, existingData, auth, onLogout, theme, onToggleTheme }) {
  const [latest, setLatest] = useState(null);
  const [analysisCount, setAnalysisCount] = useState(0);
  const customer = useCustomer();

  useEffect(() => {
    if (!auth?.token) return;
    let alive = true;
    setLatest(null); setAnalysisCount(0);
    const headers = { Authorization: `Bearer ${auth.token}` };
    fetch(`${API_URL}/history${customer?.id ? `?customer_id=${customer.id}` : ''}`, { headers })
      .then(r => (r.ok ? r.json() : { analyses: [] }))
      .then(async d => {
        const list = d.analyses || [];
        if (!alive) return;
        setAnalysisCount(list.length);
        if (!list.length) return;
        const detail = await fetch(`${API_URL}/history/${list[0].id}`, { headers }).then(r => (r.ok ? r.json() : null));
        if (alive && detail) setLatest(detail);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [auth, customer?.id]);

  const openLatest = () => {
    const d = latest?.full_data;
    if (d?.articles) (onOpenAnalysis || onAnalysis)({ ...d, customer_id: latest.customer_id ?? null, analysis_id: d.analysis_id ?? latest.id });
  };

  return (
    <div className="lt-app">
      <header className="lt-topbar">
        <Brand />
        <div className="lt-topbar-right">
          {auth?.company && <span className="lt-chip">{auth.company}</span>}
          {auth?.email && <span className="lt-user">{auth.email}</span>}
          {existingData && (
            <button className="lt-btn lt-btn-secondary lt-btn-sm" onClick={() => (onOpenAnalysis || onAnalysis)(existingData)}>
              Tillbaka till analysen
            </button>
          )}
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
          <button className="lt-btn lt-btn-ghost lt-btn-sm" onClick={onLogout}>Logga ut</button>
        </div>
      </header>
      <main className="lt-page">
        <ImportStudio auth={auth} onAnalysis={onAnalysis} latest={latest} analysisCount={analysisCount} onOpenLatest={openLatest} />
      </main>
    </div>
  );
}

// ─── SPARKLINE (legacy — used in KapitalTab) ──────────────────────────────
function SparklineLegacy({ values, color = '#6366f1', width = 120, height = 36, inverted = false }) {
  if (!values || values.length < 2) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const pts = values.map((v, i) => {
    const x = (i / (values.length - 1)) * width;
    const y = inverted
      ? ((v - min) / range) * (height - 6) + 3
      : height - ((v - min) / range) * (height - 6) - 3;
    return `${x},${y}`;
  }).join(' ');
  return (
    <svg width={width} height={height} style={{ display: 'block' }}>
      <polyline points={pts} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={pts.split(' ').pop().split(',')[0]} cy={pts.split(' ').pop().split(',')[1]} r="3" fill={color} />
    </svg>
  );
}

// ─── IMPROVEMENT CARDS ────────────────────────────────────────────────────
function ImprovementCards({ cards, totalSaved }) {
  if (!cards || cards.length === 0) return null;
  return (
    <div style={{ marginBottom: 24 }}>
      <div style={{ fontSize: 11, color: '#64748b', fontWeight: 700, letterSpacing: 1, marginBottom: 12 }}>VÄRDE SKAPAT SEDAN FÖREGÅENDE ANALYS</div>
      {totalSaved > 0 && (
        <div style={{ background: 'linear-gradient(135deg, #1e3a5f 0%, #1e293b 100%)', border: '1px solid #3b82f6', borderRadius: 12, padding: '14px 20px', marginBottom: 14, display: 'flex', alignItems: 'center', gap: 14 }}>
          <span style={{ fontSize: 28 }}>💰</span>
          <div>
            <div style={{ fontSize: 11, color: '#93c5fd', fontWeight: 600 }}>TOTALT FRIGJORT KAPITAL</div>
            <div style={{ fontSize: 26, fontWeight: 800, color: '#60a5fa' }}>{fmt(Math.round(totalSaved / 1000))} tkr</div>
          </div>
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 10 }}>
        {cards.map((c, i) => (
          <div key={i} style={{
            background: '#1e293b', borderRadius: 10, padding: '12px 14px',
            borderLeft: `3px solid ${c.improved ? '#22c55e' : '#ef4444'}`
          }}>
            <div style={{ fontSize: 10, color: '#64748b', fontWeight: 700, marginBottom: 4 }}>{c.label}</div>
            <div style={{ fontSize: 20, fontWeight: 700, color: c.improved ? '#22c55e' : '#ef4444' }}>{c.value}</div>
            {c.description && <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 4 }}>{c.description}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── HISTORY DETAIL MODAL ─────────────────────────────────────────────────
function HistoryDetailModal({ analysisId, token, onClose }) {
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch(`${API_URL}/history/${analysisId}`, {
      headers: { Authorization: `Bearer ${token}` }
    })
      .then(r => r.json())
      .then(d => setDetail(d))
      .catch(() => setDetail(null))
      .finally(() => setLoading(false));
  }, [analysisId, token]);

  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 1000,
      display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24
    }} onClick={onClose}>
      <div style={{
        background: '#0f172a', border: '1px solid #1e293b', borderRadius: 16,
        width: '100%', maxWidth: 780, maxHeight: '85vh', overflow: 'auto', padding: 28
      }} onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
          <h3 style={{ color: '#f1f5f9', margin: 0 }}>Analysdetaljer</h3>
          <button onClick={onClose} style={{ background: 'none', border: 'none', color: '#64748b', fontSize: 20, cursor: 'pointer' }}>✕</button>
        </div>
        {loading && <p style={{ color: '#94a3b8' }}>Laddar…</p>}
        {!loading && !detail && <p style={{ color: '#ef4444' }}>Kunde inte ladda detaljer.</p>}
        {!loading && detail && (() => {
          const s = detail.summary || {};
          const articles = detail.articles || [];
          const topActions = detail.top_actions || [];
          return (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: 10, marginBottom: 20 }}>
                {[
                  { label: 'Artiklar', value: fmt(s.total_articles), color: '#f1f5f9' },
                  { label: 'Kritiska', value: fmt(s.critical), color: s.critical > 0 ? '#ef4444' : '#22c55e' },
                  { label: 'A utan bristrisk', value: fmtPct(s.a_service_level_pct), color: (s.a_service_level_pct ?? 0) >= 95 ? '#22c55e' : '#f97316' },
                  { label: 'Att beställa', value: s.articles_to_order ?? '—', color: '#f97316' },
                  { label: 'Dött lager', value: s.dead_stock ?? '—', color: '#6b7280' },
                  { label: 'Överlager', value: s.overstock ?? '—', color: '#a855f7' },
                  { label: 'Lagervärde', value: fmtKr(s.total_stock_value_sek) || '—', color: '#a78bfa' },
                ].map((kpi, i) => (
                  <div key={i} style={{ background: '#1e293b', borderRadius: 8, padding: '10px 12px' }}>
                    <div style={{ fontSize: 10, color: '#64748b', marginBottom: 4 }}>{kpi.label}</div>
                    <div style={{ fontSize: 18, fontWeight: 700, color: kpi.color }}>{kpi.value}</div>
                  </div>
                ))}
              </div>
              {topActions.length > 0 && (
                <>
                  <div style={{ fontSize: 11, color: '#64748b', fontWeight: 700, letterSpacing: 1, marginBottom: 10 }}>PRIORITERADE ÅTGÄRDER</div>
                  <div style={{ marginBottom: 20 }}>
                    {topActions.slice(0, 5).map((a, i) => (
                      <div key={i} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '8px 0', borderBottom: '1px solid #1e293b' }}>
                        <span style={{ fontSize: 16 }}>{a.action === 'ORDER' ? '🛒' : a.action === 'MOVE' ? '📦' : a.action === 'REVIEW_DEAD' ? '🗑️' : '⚠️'}</span>
                        <div>
                          <div style={{ color: '#f1f5f9', fontSize: 13 }}>{a.article} — {a.name}</div>
                          <div style={{ color: '#94a3b8', fontSize: 11 }}>{a.reason}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
              {articles.length > 0 && (
                <>
                  <div style={{ fontSize: 11, color: '#64748b', fontWeight: 700, letterSpacing: 1, marginBottom: 10 }}>ARTIKLAR ({articles.length})</div>
                  <div style={{ overflowX: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                      <thead>
                        <tr style={{ color: 'var(--text3)', textAlign: 'left', borderBottom: '1px solid var(--border)' }}>
                          <th style={{ padding: '6px 10px' }}>ART.NR</th>
                          <th style={{ padding: '6px 10px' }}>NAMN</th>
                          <th style={{ padding: '6px 10px' }}>ABC</th>
                          <th style={{ padding: '6px 10px' }}>STATUS</th>
                          <th style={{ padding: '6px 10px' }}>LAGER</th>
                          <th style={{ padding: '6px 10px' }}>TÄCKDAGAR</th>
                        </tr>
                      </thead>
                      <tbody>
                        {articles.slice(0, 30).map((a, i) => (
                          <tr key={i} style={{ borderBottom: '1px solid #0f172a' }}>
                            <td style={{ padding: '6px 10px', color: '#94a3b8' }}>{a.article}</td>
                            <td style={{ padding: '6px 10px', color: '#f1f5f9', maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</td>
                            <td style={{ padding: '6px 10px', fontWeight: 700, color: abcColor(a.abc) }}>{a.abc}</td>
                            <td style={{ padding: '6px 10px', color: statusColor(a.status), fontWeight: 600 }}>{statusLabel(a.status)}</td>
                            <td style={{ padding: '6px 10px', color: '#f1f5f9' }}>{fmt(a.stock)}</td>
                            <td style={{ padding: '6px 10px', color: '#94a3b8' }}>{a.coverage_days != null ? fmtDays(a.coverage_days) : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {articles.length > 30 && <p style={{ color: '#64748b', fontSize: 12, marginTop: 8 }}>… och {fmt(articles.length - 30)} till</p>}
                  </div>
                </>
              )}
            </>
          );
        })()}
      </div>
    </div>
  );
}

// ─── COMPARE PANEL ────────────────────────────────────────────────────────
function ComparePanel({ idA, idB, token, labelA, labelB, onClose }) {
  const [diff, setDiff] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch(`${API_URL}/history/compare/${idA}/${idB}`, {
      headers: { Authorization: `Bearer ${token}` }
    })
      .then(r => r.json())
      .then(d => setDiff(d))
      .catch(() => setDiff(null))
      .finally(() => setLoading(false));
  }, [idA, idB, token]);

  const deltaCard = (label, valA, valB, unit = '', lowerIsBetter = false) => {
    if (valA == null || valB == null) return null;
    const delta = valB - valA;
    const improved = lowerIsBetter ? delta < 0 : delta > 0;
    const neutral = delta === 0;
    const color = neutral ? '#64748b' : improved ? '#22c55e' : '#ef4444';
    const arrow = neutral ? '→' : delta > 0 ? '▲' : '▼';
    const absVal = Math.abs(delta);
    const fmtVal = (v) => unit === 'kr' ? `${Math.round(v).toLocaleString('sv-SE')} kr` : unit === '%' ? fmtPct(v) : Math.round(v).toLocaleString('sv-SE');
    return (
      <div style={{ background: '#1e293b', borderRadius: 12, padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 10, color: '#64748b', fontWeight: 700, letterSpacing: 0.5 }}>{label}</div>
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8 }}>
          <div style={{ fontSize: 22, fontWeight: 800, color: color }}>
            {arrow} {fmtVal(absVal)}{unit !== 'kr' ? unit : ''}
          </div>
        </div>
        <div style={{ fontSize: 11, color: '#475569' }}>
          <span style={{ color: '#64748b' }}>{fmtVal(valA)}{unit !== 'kr' ? unit : ''}</span>
          <span style={{ color: '#334155' }}> → </span>
          <span style={{ color: '#94a3b8' }}>{fmtVal(valB)}{unit !== 'kr' ? unit : ''}</span>
        </div>
        {!neutral && (
          <div style={{ fontSize: 10, fontWeight: 600, color }}>
            {improved ? '✓ Förbättring' : '✕ Försämring'}
          </div>
        )}
      </div>
    );
  };

  return (
    <div style={{
      background: '#0f172a',
      border: '1px solid #334155',
      borderRadius: 14,
      padding: 24,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <div>
          <div style={{ fontSize: 13, fontWeight: 700, color: '#f1f5f9', marginBottom: 4 }}>Jämförelse</div>
          <div style={{ fontSize: 11, color: '#475569' }}>
            <span style={{ color: '#64748b' }}>{labelA}</span>
            <span style={{ color: '#334155' }}> → </span>
            <span style={{ color: '#60a5fa' }}>{labelB}</span>
          </div>
        </div>
        <button onClick={onClose} style={{ background: 'none', border: 'none', color: '#475569', fontSize: 18, cursor: 'pointer', lineHeight: 1 }}>✕</button>
      </div>

      {loading && (
        <div style={{ padding: '20px 0', color: '#64748b', fontSize: 13 }}>Beräknar delta…</div>
      )}
      {!loading && !diff && (
        <div style={{ padding: '20px 0', color: '#ef4444', fontSize: 13 }}>Kunde inte jämföra analyserna.</div>
      )}
      {!loading && diff && (() => {
        // Backend returns diff.cards OR we build from diff.summary_a / diff.summary_b
        const sA = diff.summary_a || {};
        const sB = diff.summary_b || {};
        const cards = diff.cards;

        if (cards && cards.length) {
          // Use backend-computed cards if available
          return (
            <div>
              <ImprovementCards cards={cards} totalSaved={diff.total_saved_sek} />
            </div>
          );
        }

        // Fallback: build delta cards from summary objects
        return (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 10 }}>
            {deltaCard('A utan bristrisk', sA.a_service_level_pct, sB.a_service_level_pct, '%', false)}
            {deltaCard('Kritiska artiklar', sA.critical, sB.critical, '', true)}
            {deltaCard('Att beställa', sA.articles_to_order, sB.articles_to_order, '', true)}
            {deltaCard('Dött lager', sA.dead_stock, sB.dead_stock, '', true)}
            {deltaCard('Överlager', sA.overstock, sB.overstock, '', true)}
            {deltaCard('Lagervärde', sA.total_stock_value_sek, sB.total_stock_value_sek, 'kr', true)}
          </div>
        );
      })()}
    </div>
  );
}

// ─── HISTORY TAB ──────────────────────────────────────────────────────────
function HistoryTab({ token, onLoadAnalysis }) {
  const customer = useCustomer();
  // Visa: vald kund (standard), "Utan kund" (test och gamla analyser) eller alla
  const [scope, setScope] = useState(customer?.id ? 'customer' : 'none');
  useEffect(() => { setScope(customer?.id ? 'customer' : 'none'); }, [customer?.id]);
  const byCustomer = scope === 'customer' && !!customer?.id;
  const noCustomer = scope === 'none' || (scope === 'customer' && !customer?.id);
  const scopeQuery = byCustomer ? `?customer_id=${customer.id}` : noCustomer ? '?customer_id=none' : '';
  const [history, setHistory] = useState(null);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState(null);
  const [compareIds, setCompareIds] = useState(null); // {idA, idB, labelA, labelB}
  const [compareSelected, setCompareSelected] = useState(null); // id of row selected for compare
  const [clearing, setClearing] = useState(false);
  const [openingId, setOpeningId] = useState(null); // which row is loading

  useEffect(() => {
    setLoading(true);
    fetch(`${API_URL}/history${scopeQuery}`, {
      headers: { Authorization: `Bearer ${token}` }
    })
      .then(r => r.json())
      .then(d => setHistory(d.analyses || []))
      .catch(() => setHistory([]))
      .finally(() => setLoading(false));
  }, [token, scopeQuery]);

  const scopeBar = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
      <div className="lt-seg" role="group" aria-label="Visa historik för">
        {customer?.id && <button className={byCustomer ? 'is-active' : ''} onClick={() => setScope('customer')}>{customer.name}</button>}
        <button className={noCustomer ? 'is-active' : ''} onClick={() => setScope('none')}>Utan kund</button>
        <button className={scope === 'all' ? 'is-active' : ''} onClick={() => setScope('all')}>Alla</button>
      </div>
      {noCustomer && <span className="lt-hint">Test och äldre analyser som inte hör till någon kund. Välj kund under Ny analys så sparas analyserna på kunden.</span>}
    </div>
  );

  const handleClearHistory = async () => {
    if (!window.confirm(byCustomer ? `Ta bort all historik för ${customer.name}? Detta kan inte ångras.`
      : noCustomer ? 'Ta bort alla analyser utan kund? Kundernas analyser ligger kvar. Detta kan inte ångras.'
      : 'Nollställ all historik för alla kunder? Detta kan inte ångras.')) return;
    setClearing(true);
    try {
      await fetch(`${API_URL}/history${scopeQuery}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` }
      });
      setHistory([]);
      setSelectedId(null);
      setCompareIds(null);
      setCompareSelected(null);
    } catch (e) {
      alert('Kunde inte rensa historik. Försök igen.');
    } finally {
      setClearing(false);
    }
  };

  const handleOpenAnalysis = async (h) => {
    if (!onLoadAnalysis) return;
    setOpeningId(h.id);
    try {
      const res = await fetch(`${API_URL}/history/${h.id}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const detail = await res.json();
      const analysisData = detail.full_data || detail;
      if (analysisData && analysisData.articles) {
        onLoadAnalysis({ ...analysisData, customer_id: detail.customer_id ?? null, analysis_id: analysisData.analysis_id ?? detail.id });
      } else {
        alert('Kunde inte ladda analysen — analysen saknar fullständig data.');
      }
    } catch (e) {
      alert('Nätverksfel — försök igen.');
    } finally {
      setOpeningId(null);
    }
  };

  if (loading) return <div className="tab-content">{scopeBar}<p className="lt-hint">Hämtar historik…</p></div>;
  if (!history || !history.length) return (
    <div className="tab-content">
      {scopeBar}
      <p className="lt-hint">{byCustomer ? `Ingen historik för ${customer.name} ännu — analyser som körs med kunden vald sparas här.` : noCustomer ? 'Inga analyser utan kund.' : 'Ingen historik ännu — kör din första analys så sparas den här automatiskt.'}</p>
    </div>
  );

  const latest = history[0];
  const prev = history[1];

  // Trend sparkline data (oldest first for chart, newest first in array)
  // Servicenivå och kritiska räknas annorlunda från motor 2.11 — jämför bara inom samma version
  // Jämförelser görs bara mellan analyser av SAMMA fil (samma lager). Servicenivå och kritiska dessutom bara
  // inom samma motorversion, eftersom de räknas annorlunda från motor 2.11 och 3.0.
  const engineOf = (h) => h?.summary?.engine_version || '2.10';
  const fileKey = (h) => String(h?.filename || '').trim().toLowerCase();
  // Med kund vald är alla analyser samma lager, även om filnamnet ändras varje månad
  const fileHist = byCustomer ? history : history.filter(h => fileKey(h) === fileKey(latest));
  const prevFile = fileHist[1] || null;
  const sameEngine = fileHist.filter(h => engineOf(h) === engineOf(latest));
  const prevSame = prevFile && engineOf(prevFile) === engineOf(latest) ? prevFile : null;
  const otherFileNote = !prevFile && prev ? (byCustomer ? 'Ingen tidigare analys av kunden att jämföra med' : 'Ingen tidigare analys av samma fil att jämföra med') : null;
  const slValues = [...sameEngine].reverse().map(h => h.summary?.a_service_level_pct ?? 0);
  const critValues = [...sameEngine].reverse().map(h => h.summary?.critical ?? 0);
  const capValues = [...fileHist].reverse().map(h => Math.round((h.summary?.total_stock_value_sek ?? 0) / 1000));

  const fmtDate = (d) => {
    const dt = new Date(d);
    return dt.toLocaleDateString('sv-SE', { day: 'numeric', month: 'short' });
  };

  const handleCompare = (h) => {
    if (!compareSelected) {
      setCompareSelected(h.id);
    } else if (compareSelected === h.id) {
      setCompareSelected(null);
    } else {
      // Compare compareSelected (older) vs h (could be newer or older) — always compare vs latest
      const idOlder = Math.min(compareSelected, h.id); // äldre = lägre id
      const idNewer = Math.max(compareSelected, h.id); // nyare = högre id
      const hOlder = history.find(x => x.id === idOlder);
      const hNewer = history.find(x => x.id === idNewer);
      setCompareIds({
        idA: idOlder, // backend: id_a = äldre
        idB: idNewer, // backend: id_b = nyare
        labelA: `${fmtDate(hOlder.created_at)} · ${hOlder.filename}`,
        labelB: `${fmtDate(hNewer.created_at)} · ${hNewer.filename}`,
      });
      setCompareSelected(null);
    }
  };

  const targets = healthTargets(latest.summary);
  const slTone = (v) => LEVEL_TONE[healthLevel(v, targets.availability)] || null;
  const diffText = (d, unit, dec = 0) => {
    if (Math.abs(d) < (dec ? 0.05 : 0.5)) return `± 0${unit} sedan förra mätningen`;
    return `${d > 0 ? '▲' : '▼'} ${dec ? svNum(Math.abs(d), dec) : fmt(Math.abs(d))}${unit} sedan förra mätningen`;
  };
  const DiffLine = ({ text, improved, note }) => text
    ? <div className={`lt-kpi-tile-sub ${text.startsWith('±') ? '' : improved ? 'lt-good-text' : 'lt-crit-text'}`}>{text}</div>
    : (note ? <div className="lt-kpi-tile-sub">{note}</div> : null);
  const newCalcNote = prevFile && !prevSame ? 'Ny beräkning, jämförs inte med äldre analyser' : otherFileNote;
  const slNow = latest.summary?.a_service_level_pct, slPrev = prevSame?.summary?.a_service_level_pct;
  const critNow = latest.summary?.critical ?? 0, critPrev = prevSame?.summary?.critical;
  const valNow = latest.summary?.total_stock_value_sek, valPrev = prevFile?.summary?.total_stock_value_sek;

  return (
    <div className="tab-content lt-overview">
      {scopeBar}
      {selectedId && (
        <HistoryDetailModal analysisId={selectedId} token={token} onClose={() => setSelectedId(null)} />
      )}
      {compareIds && (
        <ComparePanel {...compareIds} token={token} onClose={() => { setCompareIds(null); setCompareSelected(null); }} />
      )}

      <div className="lt-kpi-row lt-kpi-row-3">
        <KpiTile label="A-artiklar utan bristrisk" tone={slTone(slNow)} value={slNow == null ? '—' : fmtDec(slNow)} unit={slNow == null ? null : '%'}
          tooltip="Andel A-artiklar med förbrukning som inte riskerar brist. Färgen följer målet för tillgänglighet i riktvisaren.">
          <DiffLine text={prevSame && slPrev != null ? diffText((slNow ?? 0) - slPrev, ' procentenheter', 1) : null}
            improved={(slNow ?? 0) >= (slPrev ?? 0)} note={newCalcNote} />
          {slValues.length >= 2 && <div className="lt-hist-spark"><Sparkline points={slValues} color="var(--green)" /></div>}
        </KpiTile>
        <KpiTile label="Kritiska artiklar" tone={critNow > 0 ? 'crit' : 'good'} value={fmt(critNow)}
          tooltip="Artiklar som riskerar brist innan nästa leverans hinner komma.">
          <DiffLine text={prevSame && critPrev != null ? diffText(critNow - critPrev, ' st') : null}
            improved={critNow <= (critPrev ?? 0)} note={newCalcNote} />
          {critValues.length >= 2 && <div className="lt-hist-spark"><Sparkline points={critValues} color="var(--red)" /></div>}
        </KpiTile>
        <KpiTile label="Lagervärde" value={valNow == null ? '—' : fmtMoney(valNow).v} unit={valNow == null ? null : fmtMoney(valNow).u}
          tooltip="Saldo × inköpspris för alla artiklar med pris.">
          <DiffLine text={prevFile && valPrev != null ? diffText(Math.round(((valNow ?? 0) - valPrev) / 1000), ' tkr') : null}
            improved={(valNow ?? 0) <= (valPrev ?? 0)} note={otherFileNote} />
          {capValues.length >= 2 && <div className="lt-hist-spark"><Sparkline points={capValues} color="var(--purple)" /></div>}
        </KpiTile>
      </div>

      <section className="lt-panel">
        <div className="lt-panel-head lt-po-head">
          <h3>Analyser</h3>
          <div className="lt-po-filters">
            {compareSelected
              ? <span className="lt-chip lt-chip-ai">Välj en andra rad att jämföra med</span>
              : history.length >= 2 && <span className="lt-hint">Öppna laddar analysen. Jämför visar skillnaden mellan två analyser.</span>}
            <button className="lt-btn lt-btn-ghost lt-btn-sm lt-crit-text" onClick={handleClearHistory} disabled={clearing}>
              {clearing ? 'Rensar…' : 'Rensa historik'}
            </button>
          </div>
        </div>
        <div className="lt-slot-table-wrap">
          <table className="lt-slot-table">
            <thead>
              <tr>
                <th>Datum</th>
                <th>Fil</th>
                <th className="num">Artiklar</th>
                <th className="num">Kritiska</th>
                <th className="num">A utan bristrisk</th>
                <th className="num">Lagervärde</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {history.map((h, i) => {
                const isSelected = compareSelected === h.id;
                const isOpening = openingId === h.id;
                const sl = h.summary?.a_service_level_pct;
                const tone = slTone(sl);
                return (
                  <tr key={h.id} className={isSelected ? 'is-selected' : ''}>
                    <td className="lt-num" style={{ whiteSpace: 'nowrap' }}>
                      {fmtDate(h.created_at)}
                      {i === 0 && <span className="lt-chip lt-chip-ai" style={{ marginLeft: 6 }}>Senaste</span>}
                    </td>
                    <td style={{ maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={h.filename || ''}>
                      {h.filename || '—'}{scope === 'all' && h.customer_name ? <span className="lt-chip" style={{ marginLeft: 6 }}>{h.customer_name}</span> : null}
                    </td>
                    <td className="num lt-num">{fmt(h.summary?.total_articles)}</td>
                    <td className={`num lt-num ${h.summary?.critical > 0 ? 'lt-crit-text' : ''}`}><b>{fmt(h.summary?.critical)}</b></td>
                    <td className="num lt-num">{tone && <span className={`lt-tone-dot ${tone}`} style={{ marginRight: 6 }} />}{fmtPct(sl)}</td>
                    <td className="num lt-num">{fmtKr(h.summary?.total_stock_value_sek) || '—'}</td>
                    <td className="num">
                      <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                        {onLoadAnalysis && (
                          <button className="lt-btn lt-btn-secondary lt-btn-sm" onClick={() => handleOpenAnalysis(h)} disabled={isOpening}>
                            {isOpening ? 'Öppnar…' : 'Öppna'}
                          </button>
                        )}
                        <button className={`lt-btn lt-btn-sm ${isSelected ? 'lt-btn-primary' : 'lt-btn-ghost'}`} onClick={() => handleCompare(h)}>
                          {isSelected ? 'Vald' : 'Jämför'}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

// ─── APP ──────────────────────────────────────────────────────────────────
export default function App() {
  const [theme, toggleTheme] = useTheme();
  const [analysisData, setAnalysisData] = useState(null);
  const [showHome, setShowHome] = useState(true);
  const [auth, setAuth] = useState(() => {
    const token = localStorage.getItem('logitide_token');
    const email = localStorage.getItem('logitide_email');
    const company = localStorage.getItem('logitide_company');
    return token ? { token, email, company } : null;
  });

  const [authNotice, setAuthNotice] = useState(null);

  const handleLogout = useCallback((notice = null) => {
    try {
      localStorage.removeItem('logitide_token');
      localStorage.removeItem('logitide_email');
      localStorage.removeItem('logitide_company');
    } catch {}
    setAuth(null);
    setAnalysisData(null);
    setShowHome(true);
    setAuthNotice(typeof notice === 'string' ? notice : null);
  }, []);

  useEffect(() => {
    const onExpired = () => handleLogout('Inloggningen har gått ut. Logga in igen för att fortsätta – inget av det som är sparat har försvunnit.');
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
  }, [handleLogout]);

  const handleAnalysis = async (data) => {
    await ensureCustomerFor(data);
    setAnalysisData(data);
    setShowHome(false);
  };

  const handleGoHome = () => {
    setShowHome(true);
  };

  const handleOpenFullAnalysis = handleAnalysis;
  const handleLoadHistoryAnalysis = handleAnalysis;

  if (!auth) return <LoginPage onLogin={(a) => { setAuthNotice(null); setAuth(a); }} notice={authNotice} theme={theme} onToggleTheme={toggleTheme} />;
  if (!showHome && analysisData) return <Dashboard data={analysisData} auth={auth} onReset={handleGoHome} onLogout={handleLogout} theme={theme} onToggleTheme={toggleTheme} onLoadAnalysis={handleLoadHistoryAnalysis} />;
  return <DashboardHome onAnalysis={handleAnalysis} onOpenAnalysis={handleOpenFullAnalysis} existingData={analysisData} auth={auth} onLogout={handleLogout} theme={theme} onToggleTheme={toggleTheme} />;
}
