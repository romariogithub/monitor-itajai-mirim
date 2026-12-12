/**
 * Fontes de séries antigas (ANA, SEMASA, Defesa Civil de SC) e detecção de cheias.
 * Usado por acervo-cheias.mjs e reprocessar.mjs. Os downloads ficam em dados/acervo-cache.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIR = path.dirname(fileURLToPath(import.meta.url));
export const CACHE = path.join(DIR, 'dados', 'acervo-cache');
export const UA = 'Mozilla/5.0 (monitor-itajai-mirim; coletor publico)';
export const INICIO_SEMASA = Date.parse('2022-11-01T03:00:00Z');   // antes disso a SEMASA não publica o nível
export const espera = ms => new Promise(r => setTimeout(r, ms));
export const log = (...a) => console.log(new Date().toLocaleTimeString('pt-BR'), ...a);

export async function baixar(url, opts = {}, tentativas = 3) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { ...opts, headers: { 'User-Agent': UA, ...(opts.headers || {}) }, signal: AbortSignal.timeout(120000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) { if (i >= tentativas) throw e; await espera(5000 * i); }
  }
}
// guarda cada download; períodos já encerrados não mudam, então não precisam ser baixados de novo
export async function comCache(nome, fechado, fn) {
  const arq = path.join(CACHE, nome + '.json');
  if (fechado) { try { return JSON.parse(await fs.readFile(arq, 'utf8')); } catch {} }
  const v = await fn(); await fs.mkdir(CACHE, { recursive: true }); await fs.writeFile(arq, JSON.stringify(v)); return v;
}
export const dmy = ms => { const d = new Date(ms - 3 * 3600e3); return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`; };
export const ymd = ms => new Date(ms - 3 * 3600e3).toISOString().slice(0, 10);

// ---------- ANA: telemetria (horário de Brasília) ----------
export async function anaMes(cod, ano, mes) {
  const ini = Date.UTC(ano, mes, 1, 3), fim = Date.UTC(ano, mes + 1, 1, 3) - 3600e3;
  return comCache(`ana-${cod}-${ano}-${String(mes + 1).padStart(2, '0')}`, fim < Date.now() - 2 * 86400e3, async () => {
    const x = await baixar(`http://telemetriaws1.ana.gov.br/ServiceANA.asmx/DadosHidrometeorologicos?codEstacao=${cod}&DataInicio=${dmy(ini)}&DataFim=${dmy(fim)}`);
    const out = [];
    for (const t of x.split('<DadosHidrometereologicos ').slice(1)) {
      const d = (t.match(/<DataHora>([^<]*)/) || [])[1]?.trim(), n = (t.match(/<Nivel>([^<]*)/) || [])[1];
      if (d && n && !isNaN(+n)) out.push([new Date(d.replace(' ', 'T') + '-03:00').toISOString(), +n / 100]);
    }
    return out.sort((a, b) => a[0] < b[0] ? -1 : 1);
  });
}
export async function anaSerie(cod, desde, ate) {
  const out = []; const d = new Date(desde);
  for (let a = d.getUTCFullYear(), m = d.getUTCMonth(); Date.UTC(a, m, 1) <= ate; m++) {
    if (m > 11) { m = 0; a++; }
    if (Date.UTC(a, m, 1) > ate) break;
    try { out.push(...await anaMes(cod, a, m)); } catch (e) { log('ANA', cod, a, m + 1, 'falhou:', e.message); }
  }
  return out;
}

// ---------- SEMASA: nível na captação (até 14 dias por consulta vem de hora em hora) ----------
export async function semasaJanela(ini, fim) {
  return comCache(`semasa-${ymd(ini)}-${ymd(fim)}`, fim < Date.now() - 2 * 86400e3, async () => {
    const h = await baixar(`https://semasaitajai.com.br/qualidade/agua-bruta?dataInicio=${ymd(ini)}&dataFim=${ymd(fim)}`);
    const i = h.indexOf('const salinidade = '); if (i < 0) return [];
    const a = JSON.parse(h.slice(i + 'const salinidade = '.length, h.indexOf('];', i) + 1));
    await espera(800);
    return a.filter(p => p.nivelDigitalMontante != null).map(p => [new Date(p.dataHoraMedicao).toISOString(), p.nivelDigitalMontante]);
  });
}
// turbidez da água bruta (NTU), de hora em hora; 0 quer dizer sem leitura (água de rio nunca tem turbidez zero)
export async function semasaTurbJanela(ini, fim) {
  return comCache(`semasaturb-${ymd(ini)}-${ymd(fim)}`, fim < Date.now() - 2 * 86400e3, async () => {
    const h = await baixar(`https://semasaitajai.com.br/qualidade/agua-bruta?dataInicio=${ymd(ini)}&dataFim=${ymd(fim)}`);
    const i = h.indexOf('const turbidez = '); if (i < 0) return [];
    const a = JSON.parse(h.slice(i + 'const turbidez = '.length, h.indexOf('];', i) + 1));
    await espera(800);
    return a.filter(p => p.turbidezBruta != null && +p.turbidezBruta > 0).map(p => [new Date(p.dataHora).toISOString(), +p.turbidezBruta]);
  });
}
export async function semasaTurbSerie(ini, fim) {
  const out = [], P = 14 * 86400e3, t0 = INICIO_SEMASA + Math.floor((Math.max(ini, INICIO_SEMASA) - INICIO_SEMASA) / P) * P;
  for (let t = t0; t < fim; t += P) { try { out.push(...await semasaTurbJanela(t, Math.min(t + P - 86400e3, Math.max(fim, t)))); } catch (e) { log('SEMASA turbidez', ymd(t), 'falhou:', e.message); } }
  const m = new Map(out); return [...m].filter(p => Date.parse(p[0]) >= ini && Date.parse(p[0]) <= fim).sort((a, b) => a[0] < b[0] ? -1 : 1);
}
export async function semasaSerie(ini, fim) {
  const out = [];
  // janelas fixas de 14 dias a partir de nov/2022, para o cache servir de um dia para o outro
  const P = 14 * 86400e3, t0 = INICIO_SEMASA + Math.floor((Math.max(ini, INICIO_SEMASA) - INICIO_SEMASA) / P) * P;
  for (let t = t0; t < fim; t += P) out.push(...await semasaJanela(t, Math.min(t + P - 86400e3, Math.max(fim, t))));
  const m = new Map(out); return [...m].filter(p => Date.parse(p[0]) >= ini && Date.parse(p[0]) <= fim).sort((a, b) => a[0] < b[0] ? -1 : 1);
}

// ---------- Defesa Civil de SC: últimos 90 dias ----------
export const SDC_GQL = 'https://monitoramento.defesacivil.sc.gov.br/graphql';
export const isoParaSdc = ms => new Date(ms - 3 * 3600e3).toISOString().replace('Z', '');
export const sdcParaISO = ts => new Date(ts.replace(/Z$/, '') + '-03:00').toISOString();
export async function sdcSerie(cod, ini = Date.now() - 89 * 86400e3, fim = Date.now()) {
  const Q = JSON.parse(await fs.readFile(path.join(DIR, 'consultas-sdcsc.json'), 'utf8'));
  ini = Math.max(ini, Date.now() - 89 * 86400e3);   // a API só libera os últimos 90 dias
  const out = [];
  for (let t = Math.floor(ini / 86400e3) * 86400e3; t < fim; t += 30 * 86400e3) {
    const f = Math.min(fim, t + 30 * 86400e3);
    out.push(...await comCache(`sdc-${cod}-${ymd(t)}-${ymd(f)}`, f < Date.now() - 2 * 86400e3, async () => { let tentou = false; const consulta = async () => {
      await espera(6000);   // limite da API: 15 consultas por minuto; se passar, espera 1 min e tenta de novo
      const r = await fetch(SDC_GQL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
        body: JSON.stringify({ query: Q.historic.query || Q.historic, variables: { stationCode: cod, startDate: isoParaSdc(Math.max(t, Date.now() - 89 * 86400e3)), endDate: isoParaSdc(f) } }), signal: AbortSignal.timeout(90000) });
      const j = await r.json(); if (j.errors) { if (/Limite de/.test(j.errors[0]?.message) && !tentou) { tentou = true; await espera(62000); return consulta(); } throw new Error(j.errors[0]?.message); }
      return (j.data?.historic?.items || []).filter(p => p.rio_nivel_arbitrario != null).map(p => [sdcParaISO(p.ts), p.rio_nivel_arbitrario]);
    }; return consulta(); }));
  }
  return [...new Map(out)].sort((a, b) => a[0] < b[0] ? -1 : 1);
}

// chuva medida no pluviômetro da estação (mm a cada 5 min), mesmo histórico e mesmo limite de 90 dias
export async function sdcChuva(cod, ini = Date.now() - 89 * 86400e3, fim = Date.now()) {
  const Q = JSON.parse(await fs.readFile(path.join(DIR, 'consultas-sdcsc.json'), 'utf8'));
  ini = Math.max(ini, Date.now() - 89 * 86400e3);
  const out = [];
  for (let t = Math.floor(ini / 86400e3) * 86400e3; t < fim; t += 30 * 86400e3) {
    const f = Math.min(fim, t + 30 * 86400e3);
    out.push(...await comCache(`sdcchuva-${cod}-${ymd(t)}-${ymd(f)}`, f < Date.now() - 2 * 86400e3, async () => { let tentou = false; const consulta = async () => {
      await espera(6000);
      const r = await fetch(SDC_GQL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
        body: JSON.stringify({ query: Q.historic.query || Q.historic, variables: { stationCode: cod, startDate: isoParaSdc(Math.max(t, Date.now() - 89 * 86400e3)), endDate: isoParaSdc(f) } }), signal: AbortSignal.timeout(90000) });
      const j = await r.json(); if (j.errors) { if (/Limite de/.test(j.errors[0]?.message) && !tentou) { tentou = true; await espera(62000); return consulta(); } throw new Error(j.errors[0]?.message); }
      return (j.data?.historic?.items || []).filter(p => p.chuva_mm != null && p.chuva_mm >= 0 && p.chuva_mm < 100).map(p => [sdcParaISO(p.ts), p.chuva_mm]);
    }; return consulta(); }));
  }
  return [...new Map(out)].sort((a, b) => a[0] < b[0] ? -1 : 1);
}

// ---------- detecção de cheias (mesmo método do coletor) ----------
export function porHora(h, deslocar = 0) {
  const m = new Map();
  for (const [t, val] of h || []) { if (val == null || val < -3 || val > 30) continue; /* descarta leituras impossíveis do sensor */ const k = Math.floor(Date.parse(t) / 3600e3) + deslocar; const a = m.get(k) || [0, 0]; a[0] += val; a[1]++; m.set(k, a); }
  const s = new Map(); for (const [k, [a, n]] of m) s.set(k, a / n); return s;
}
export function semMare(s) {   // média móvel de 13 h, um ciclo de maré
  const o = new Map();
  for (const k of s.keys()) { let a = 0, n = 0; for (let j = k - 6; j <= k + 6; j++) if (s.has(j)) { a += s.get(j); n++; } if (n >= 9) o.set(k, a / n); }
  return o;
}
export function picos(up, minSubida) {
  const ks = [...up.keys()].sort((a, b) => a - b); if (!ks.length) return [];
  const fim = ks.at(-1), out = [];
  for (const t of ks) {
    if (t + 12 > fim) break;
    const v = up.get(t); let ok = true, min = v;
    for (let j = t - 24; j <= t + 12 && ok; j++) { const x = up.get(j); if (x == null || j === t) continue;
      if ((j < t && j >= t - 12 && x >= v) || (j > t && x > v)) ok = false; if (j < t) min = Math.min(min, x); }
    if (ok && v - min >= minSubida) out.push({ t, v, subida: v - min });
  }
  // picos muito próximos são a mesma cheia: fica o maior
  return out.filter(p => !out.some(q => q !== p && Math.abs(q.t - p.t) <= 24 && q.v > p.v));
}
export function medir(up, dn, minSubida, janela, minJusante, fonte) {
  const fimDn = Math.max(-Infinity, ...dn.keys()), ev = [];
  for (const p of picos(up, minSubida)) {
    if (p.t + janela > fimDn) continue;
    let best = null, min = Infinity, n = 0;
    for (let j = p.t - 12; j <= p.t + janela; j++) { const x = dn.get(j); if (x == null) continue; n++;
      if (j <= p.t) min = Math.min(min, x); if (j >= p.t && (!best || x > best.v)) best = { j, v: x }; }
    if (n < janela * 0.7 || !best || best.j >= p.t + janela || !isFinite(min) || best.v - min < minJusante) continue;
    ev.push({ pico: new Date(p.t * 3600e3).toISOString(), horas: best.j - p.t, subidaMontante: +p.subida.toFixed(2), subidaJusante: +(best.v - min).toFixed(2),
      nivelMontante: +p.v.toFixed(2), nivelJusante: +best.v.toFixed(2), fonte });
  }
  return ev;
}
export const resumo = ev => { const hs = ev.map(e => e.horas).sort((a, b) => a - b); return { n: hs.length, mediana: hs.length ? hs[Math.floor((hs.length - 1) / 2)] : null, min: hs[0] ?? null, max: hs.at(-1) ?? null }; };
