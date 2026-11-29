/**
 * Acervo de cheias passadas do Itajaí-Mirim.
 *
 * Busca séries antigas em fontes públicas, encontra as cheias e mede quantas horas o pico
 * levou de um ponto a outro. O resultado fica em acervo-cheias.json. O coletor junta esses
 * tempos aos que ele mede ao vivo (dados/propagacao.json), e assim a previsão não precisa
 * esperar novas cheias para ter tempos medidos.
 *
 * Fontes:
 *  - ANA, telemetria (estação Salseiro, Vidal Ramos, cód. 83892990, operada pela EPAGRI):
 *    nível desde 2011. A hora vem em horário de Brasília. O Salseiro fica cerca de 1 h rio abaixo
 *    do sensor DCSC-00024 que o portal usa em Vidal Ramos (medido em set/2026, quando os dois funcionavam).
 *  - SEMASA, água bruta: nível na captação, no canal retificado (mesmo ponto do sensor DC03),
 *    de hora em hora desde nov/2022.
 *  - Defesa Civil de SC: Vidal Ramos, Botuverá e Brusque. A API só libera os últimos 90 dias.
 *
 * Uso: node acervo-cheias.mjs      (leva alguns minutos; os downloads ficam em dados/acervo-cache)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(DIR, 'dados', 'acervo-cache');
const SAIDA = path.join(DIR, 'acervo-cheias.json');
const UA = 'Mozilla/5.0 (monitor-itajai-mirim; coletor publico)';
const INICIO_SEMASA = Date.parse('2022-11-01T03:00:00Z');   // antes disso a SEMASA não publica o nível
const SALSEIRO_ATRASO = 1;   // horas entre o sensor DCSC-00024 e o Salseiro
const espera = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toLocaleTimeString('pt-BR'), ...a);

async function baixar(url, opts = {}, tentativas = 3) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { ...opts, headers: { 'User-Agent': UA, ...(opts.headers || {}) }, signal: AbortSignal.timeout(120000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) { if (i >= tentativas) throw e; await espera(5000 * i); }
  }
}
// guarda cada download; períodos já encerrados não mudam, então não precisam ser baixados de novo
async function comCache(nome, fechado, fn) {
  const arq = path.join(CACHE, nome + '.json');
  if (fechado) { try { return JSON.parse(await fs.readFile(arq, 'utf8')); } catch {} }
  const v = await fn(); await fs.mkdir(CACHE, { recursive: true }); await fs.writeFile(arq, JSON.stringify(v)); return v;
}
const dmy = ms => { const d = new Date(ms - 3 * 3600e3); return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`; };
const ymd = ms => new Date(ms - 3 * 3600e3).toISOString().slice(0, 10);

// ---------- ANA: telemetria (horário de Brasília) ----------
async function anaMes(cod, ano, mes) {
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
async function anaSerie(cod, desde, ate) {
  const out = []; const d = new Date(desde);
  for (let a = d.getUTCFullYear(), m = d.getUTCMonth(); Date.UTC(a, m, 1) <= ate; m++) {
    if (m > 11) { m = 0; a++; }
    if (Date.UTC(a, m, 1) > ate) break;
    try { out.push(...await anaMes(cod, a, m)); } catch (e) { log('ANA', cod, a, m + 1, 'falhou:', e.message); }
  }
  return out;
}

// ---------- SEMASA: nível na captação (até 14 dias por consulta vem de hora em hora) ----------
async function semasaJanela(ini, fim) {
  return comCache(`semasa-${ymd(ini)}-${ymd(fim)}`, fim < Date.now() - 2 * 86400e3, async () => {
    const h = await baixar(`https://semasaitajai.com.br/qualidade/agua-bruta?dataInicio=${ymd(ini)}&dataFim=${ymd(fim)}`);
    const i = h.indexOf('const salinidade = '); if (i < 0) return [];
    const a = JSON.parse(h.slice(i + 'const salinidade = '.length, h.indexOf('];', i) + 1));
    await espera(800);
    return a.filter(p => p.nivelDigitalMontante != null).map(p => [new Date(p.dataHoraMedicao).toISOString(), p.nivelDigitalMontante]);
  });
}
async function semasaSerie(ini, fim) {
  const out = [];
  for (let t = Math.max(ini, INICIO_SEMASA); t < fim; t += 14 * 86400e3) out.push(...await semasaJanela(t, Math.min(fim, t + 13 * 86400e3)));
  const m = new Map(out); return [...m].sort((a, b) => a[0] < b[0] ? -1 : 1);
}

// ---------- Defesa Civil de SC: últimos 90 dias ----------
const SDC_GQL = 'https://monitoramento.defesacivil.sc.gov.br/graphql';
const isoParaSdc = ms => new Date(ms - 3 * 3600e3).toISOString().replace('Z', '');
const sdcParaISO = ts => new Date(ts.replace(/Z$/, '') + '-03:00').toISOString();
async function sdcSerie(cod) {
  const Q = JSON.parse(await fs.readFile(path.join(DIR, 'consultas-sdcsc.json'), 'utf8'));
  const out = [], fim = Date.now(), ini = fim - 89 * 86400e3;
  for (let t = ini; t < fim; t += 30 * 86400e3) {
    await espera(6000);   // a API aceita 15 consultas por minuto
    const r = await fetch(SDC_GQL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ query: Q.historic.query || Q.historic, variables: { stationCode: cod, startDate: isoParaSdc(t), endDate: isoParaSdc(Math.min(fim, t + 30 * 86400e3)) } }), signal: AbortSignal.timeout(90000) });
    const j = await r.json(); if (j.errors) { log('SDC', cod, j.errors[0]?.message); continue; }
    for (const p of j.data?.historic?.items || []) if (p.rio_nivel_arbitrario != null) out.push([sdcParaISO(p.ts), p.rio_nivel_arbitrario]);
  }
  return out;
}

// ---------- detecção de cheias (mesmo método do coletor) ----------
function porHora(h, deslocar = 0) {
  const m = new Map();
  for (const [t, val] of h || []) { if (val == null || val < -3 || val > 30) continue; /* descarta leituras impossíveis do sensor */ const k = Math.floor(Date.parse(t) / 3600e3) + deslocar; const a = m.get(k) || [0, 0]; a[0] += val; a[1]++; m.set(k, a); }
  const s = new Map(); for (const [k, [a, n]] of m) s.set(k, a / n); return s;
}
function semMare(s) {   // média móvel de 13 h, um ciclo de maré
  const o = new Map();
  for (const k of s.keys()) { let a = 0, n = 0; for (let j = k - 6; j <= k + 6; j++) if (s.has(j)) { a += s.get(j); n++; } if (n >= 9) o.set(k, a / n); }
  return o;
}
function picos(up, minSubida) {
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
function medir(up, dn, minSubida, janela, minJusante, fonte) {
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
const resumo = ev => { const hs = ev.map(e => e.horas).sort((a, b) => a - b); return { n: hs.length, mediana: hs.length ? hs[Math.floor((hs.length - 1) / 2)] : null, min: hs[0] ?? null, max: hs.at(-1) ?? null }; };

// ---------- principal ----------
log('ANA: Salseiro (Vidal Ramos) desde nov/2022…');
const salseiro = await anaSerie('83892990', INICIO_SEMASA, Date.now());
log('  ', salseiro.length, 'leituras');
const upSal = porHora(salseiro, SALSEIRO_ATRASO * -1);   // leva para o horário equivalente do sensor DCSC-00024
// janelas da SEMASA só em volta das cheias do Salseiro (menos consultas ao site deles)
const cheiasSal = picos(upSal, 0.5);
log('  ', cheiasSal.length, 'cheias no Salseiro');
const semasa = new Map();
for (const p of cheiasSal) {
  const ini = p.t * 3600e3 - 2 * 86400e3, fim = p.t * 3600e3 + 4 * 86400e3;
  if (fim < INICIO_SEMASA) continue;
  for (const [t, v] of await semasaSerie(ini, fim)) semasa.set(t, v);
}
log('Defesa Civil de SC: últimos 90 dias…');
const sdc = {};
for (const c of ['DCSC-00024', 'DCSC-00018', 'DCSC-00019']) { sdc[c] = await sdcSerie(c); log('  ', c, sdc[c].length, 'leituras'); }
log('SEMASA: últimos 90 dias…');
for (const [t, v] of await semasaSerie(Date.now() - 89 * 86400e3, Date.now())) semasa.set(t, v);
const capt = semMare(porHora([...semasa].sort((a, b) => a[0] < b[0] ? -1 : 1)));
log('  captação:', semasa.size, 'leituras');

const junta = (...listas) => { const m = new Map(); for (const l of listas) for (const e of l) { const k = Math.round(Date.parse(e.pico) / 3600e3 / 12); if (!m.has(k)) m.set(k, e); } return [...m.values()].sort((a, b) => a.pico < b.pico ? -1 : 1); };
const vr = porHora(sdc['DCSC-00024']), bt = porHora(sdc['DCSC-00018']), bq = porHora(sdc['DCSC-00019']);
const trechos = {
  BT: { de: 'DCSC-00024', para: 'DCSC-00018', nome: 'Vidal Ramos → Botuverá', eventos: medir(vr, bt, 0.5, 30, 0.15, 'Defesa Civil de SC') },
  BQ: { de: 'DCSC-00018', para: 'DCSC-00019', nome: 'Botuverá → Brusque', eventos: medir(bt, bq, 0.5, 30, 0.15, 'Defesa Civil de SC') },
  // No canal, a maré, o Itajaí-Açu e a chuva local também mexem no nível. Por isso os trechos até o canal
  // só usam cheias grandes a montante (1,5 m ou mais), em que a onda do Itajaí-Mirim domina.
  'VR>IC': { de: 'DCSC-00024', para: 'DC03', nome: 'Vidal Ramos → canal retificado (captação SEMASA)', trechos: ['BT', 'BQ', 'LM', 'IC'],
    eventos: junta(medir(upSal, capt, 1.5, 48, 0.4, 'ANA (Salseiro) + SEMASA'), medir(vr, capt, 1.5, 48, 0.4, 'Defesa Civil de SC + SEMASA')) },
  'BQ>IC': { de: 'DCSC-00019', para: 'DC03', nome: 'Brusque → canal retificado (captação SEMASA)', trechos: ['LM', 'IC'],
    eventos: medir(bq, capt, 1.5, 24, 0.4, 'Defesa Civil de SC + SEMASA') },
};
for (const t of Object.values(trechos)) Object.assign(t, resumo(t.eventos));
const acervo = {
  gerado: new Date().toISOString(),
  fontes: {
    'ANA (Salseiro, 83892990)': salseiro.length ? `${salseiro[0][0].slice(0, 10)} a ${salseiro.at(-1)[0].slice(0, 10)}` : 'sem dados',
    'SEMASA (captação)': semasa.size ? `${[...semasa.keys()].sort()[0].slice(0, 10)} a ${[...semasa.keys()].sort().at(-1).slice(0, 10)}` : 'sem dados',
    'Defesa Civil de SC': 'últimos 90 dias',
  },
  trechos,
};
await fs.writeFile(SAIDA, JSON.stringify(acervo, null, 1));
for (const [id, t] of Object.entries(trechos)) log(id.padEnd(6), t.nome, '·', t.n, 'cheias · mediana', t.mediana, 'h', t.n ? `(${t.min}–${t.max} h)` : '');
log('Gravado em', path.relative(DIR, SAIDA));
