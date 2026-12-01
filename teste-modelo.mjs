/**
 * Teste do modelo "voltando no tempo": carrega os dados dos últimos 90 dias, refaz a previsão
 * a cada 3 h só com o que se sabia em cada momento e compara com o medido.
 * Usado por reprocessar.mjs (resultado publicado no portal) e calibrar.mjs (ajuste dos parâmetros).
 *
 * O que se sabia em cada momento T:
 *  - níveis medidos até T (Defesa Civil de SC; no canal, a captação da SEMASA no lugar do DC03);
 *  - chuva: para horas antes de T, a melhor estimativa do modelo meteorológico; para horas depois de T,
 *    a previsão feita pelo menos (t − T) horas antes (execuções de 1 a 5 dias antes; Open-Meteo);
 *  - maré: Open-Meteo Marine.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { DIR, log, comCache, baixar, sdcSerie, semasaSerie, porHora, semMare, picos } from './fontes-historicas.mjs';

export const H = 3600e3, DIA = 86400e3;
export const SENSORES = { VR: 'DCSC-00024', BT: 'DCSC-00018', BQ: 'DCSC-00019', IC: 'DC03' };   // pontos avaliados
const ACU_SDC = ['DCSC-00013', 'DCSC-00005', 'DCSC-00030'];  // Itajaí-Açu com histórico (Rio do Sul, Gaspar, Ilhota)
const MODELOS = ['ecmwf_ifs025', 'gfs_seamless', 'icon_seamless'];
const NOME_MODELO = { ecmwf_ifs025: 'ECMWF', gfs_seamless: 'GFS', icon_seamless: 'ICON' };
const DIAS_ANTES = 5;
const ymdUTC = ms => new Date(ms).toISOString().slice(0, 10);

export async function carregar() {
  const FIM = Math.floor((Date.now() - 6 * H) / H) * H;      // última previsão testada
  const INI = FIM - 86 * DIA;                                  // os 4 dias anteriores servem de histórico para a primeira
  log('níveis: Defesa Civil de SC e SEMASA…');
  const series = {};
  for (const c of [...Object.values(SENSORES).filter(c => c.startsWith('DCSC')), ...ACU_SDC]) {
    try { series[c] = await sdcSerie(c, INI - 35 * DIA, Date.now()); } catch (e) { log('  ', c, 'falhou:', e.message); }
  }
  series.DC03 = await semasaSerie(INI - 35 * DIA, Date.now());
  for (const k in series) series[k] = series[k].filter(p => p[1] > -3 && p[1] < 30);
  log('chuva: previsões anteriores do ECMWF, GFS e ICON (Open-Meteo)…');
  const modeloSrc = await fs.readFile(path.join(DIR, 'modelo.js'), 'utf8');
  const RAIN_PTS = vm.runInNewContext(modeloSrc + ';RAIN_PTS', { structuredClone, console });
  const vars = ['precipitation', ...Array.from({ length: DIAS_ANTES }, (_, k) => `precipitation_previous_day${k + 1}`)];
  const chuva = await comCache(`openmeteo-anteriores-${ymdUTC(INI)}-${ymdUTC(FIM)}`, false, async () => {
    let j = JSON.parse(await baixar(`https://previous-runs-api.open-meteo.com/v1/forecast?latitude=${RAIN_PTS.map(p => p.lat).join(',')}&longitude=${RAIN_PTS.map(p => p.lon).join(',')}` +
      `&hourly=${vars.join(',')}&models=${MODELOS.join(',')}&start_date=${ymdUTC(INI - 4 * DIA)}&end_date=${ymdUTC(FIM + 5 * DIA)}&timezone=GMT`));
    if (!Array.isArray(j)) j = [j];
    return j.map(x => x.hourly);
  });
  log('maré: Open-Meteo Marine…');
  const mare = await comCache(`mare-${ymdUTC(INI)}-${ymdUTC(FIM)}`, false, async () =>
    JSON.parse(await baixar(`https://marine-api.open-meteo.com/v1/marine?latitude=-26.91&longitude=-48.60&hourly=sea_level_height_msl&start_date=${ymdUTC(INI - 4 * DIA)}&end_date=${ymdUTC(FIM + 5 * DIA)}&timezone=GMT`)));
  log('umidade do solo: Open-Meteo (mesma série do ERA5)…');
  const solo = await comCache(`solo-${ymdUTC(INI)}-${ymdUTC(FIM)}`, false, async () => {
    let j = JSON.parse(await baixar(`https://historical-forecast-api.open-meteo.com/v1/forecast?latitude=${RAIN_PTS.map(p => p.lat).join(',')}&longitude=${RAIN_PTS.map(p => p.lon).join(',')}` +
      `&hourly=${CAMADAS_SOLO.join(',')}&start_date=${ymdUTC(INI - 4 * DIA)}&end_date=${ymdUTC(FIM + 1 * DIA)}&timezone=GMT`));
    if (!Array.isArray(j)) j = [j];
    return j.map(x => x.hourly);
  });
  const acervo = JSON.parse(await fs.readFile(path.join(DIR, 'acervo-cheias.json'), 'utf8')).trechos;
  const propagacao = Object.fromEntries(Object.entries(acervo).map(([k, t]) => [k, { ...t, eventos: t.eventos.slice(-10) }]));
  const iChuva = new Map(chuva[0].time.map((t, i) => [Date.parse(t + 'Z'), i]));
  const iSolo = new Map(solo[0].time.map((t, i) => [Date.parse(t + 'Z'), i]));
  const obs = Object.fromEntries(Object.entries(SENSORES).map(([id, sid]) => [id, porHora(series[sid])]));
  return { INI, FIM, series, chuva, iChuva, solo, iSolo, mare, propagacao, modeloSrc, RAIN_PTS, obs };
}
// camadas de umidade do solo testadas (nomes da API de previsão do Open-Meteo; equivalem a 0–7, 7–28 e 28–100 cm do ERA5)
export const CAMADAS_SOLO = ['soil_moisture_3_to_9cm', 'soil_moisture_9_to_27cm', 'soil_moisture_27_to_81cm'];
const ERA5_CAMADA = { soil_moisture_3_to_9cm: 'soil_moisture_0_to_7cm', soil_moisture_9_to_27cm: 'soil_moisture_7_to_28cm', soil_moisture_27_to_81cm: 'soil_moisture_28_to_100cm' };
// percentis 10 e 90 da umidade de cada ponto de chuva, de 2016 a 2025 (ERA5), para cada camada
export async function climaSolo(RAIN_PTS) {
  const j0 = await comCache('solo-clima-2016-2025', true, async () => {
    let j = JSON.parse(await baixar(`https://archive-api.open-meteo.com/v1/archive?latitude=${RAIN_PTS.map(p => p.lat).join(',')}&longitude=${RAIN_PTS.map(p => p.lon).join(',')}` +
      `&daily=soil_moisture_0_to_7cm_mean,soil_moisture_7_to_28cm_mean,soil_moisture_28_to_100cm_mean&start_date=2016-01-01&end_date=2025-12-31&timezone=GMT`));
    if (!Array.isArray(j)) j = [j];
    return j.map(x => x.daily);
  });
  const pct = (a, q) => { const s = a.filter(x => x != null).sort((x, y) => x - y); return +s[Math.floor(q * (s.length - 1))].toFixed(3); };
  return Object.fromEntries(CAMADAS_SOLO.map(c => [c, Object.fromEntries(RAIN_PTS.map((p, i) => [p.id, [pct(j0[i][ERA5_CAMADA[c] + '_mean'], 0.1), pct(j0[i][ERA5_CAMADA[c] + '_mean'], 0.9)]]))]));
}

// chuva que se conhecia em T (formato da previsão salva pelo coletor)
export function previsaoEm(D, T, fator = 1, camadaSolo = null) {
  const t0 = T - 72 * H, n = 72 + 96 + 1, pontos = {};
  D.RAIN_PTS.forEach((p, i) => {
    const iS = D.iSolo?.get(t0), solo = camadaSolo && iS != null ? D.solo[i][camadaSolo]?.[iS] ?? null : null;   // umidade no início da janela
    const h = D.chuva[i], media = [], min = [], max = [];
    for (let k = 0; k < n; k++) {
      const t = t0 + k * H, idx = D.iChuva.get(t), L = (t - T) / H;
      const v = L <= 0 ? 'precipitation' : `precipitation_previous_day${Math.min(DIAS_ANTES, Math.floor((L - 1) / 24) + 1)}`;
      const vs = idx == null ? [] : MODELOS.map(m => h[`${v}_${m}`]?.[idx]).filter(x => x != null);
      const f = L > 0 ? fator : 1;
      media.push(vs.length ? f * vs.reduce((a, b) => a + b, 0) / vs.length : 0); min.push(vs.length ? f * Math.min(...vs) : 0); max.push(vs.length ? f * Math.max(...vs) : 0);
    }
    pontos[p.id] = { media, min, max, prob: null, solo };
  });
  return { fonte: 'Open-Meteo (execuções anteriores)', modelos: MODELOS.map(m => NOME_MODELO[m]), t0: new Date(t0).toISOString(), n, pontos };
}
// sensores como estavam em T: série das últimas 96 h, a última leitura e o nível de base (30 dias)
function liveEm(D, T) {
  const estacoes = [];
  for (const [id, s] of Object.entries(D.series)) {
    const serie = [], base = [];
    for (const p of s) { const t = Date.parse(p[0]); if (t > T) break; if (t > T - 96 * H) serie.push(p); if (t > T - 30 * DIA) base.push(p[1]); }
    if (!serie.length) continue;
    const u = serie.at(-1); base.sort((a, b) => a - b);
    estacoes.push({ id, nivel: u[1], hora: u[0], serie, cotas: {}, nivelBase: base.length > 48 ? base[Math.floor(base.length * 0.1)] : null });
  }
  return { estacoes, propagacao: D.propagacao, chuva: null };
}

// refaz as previsões. opc.parametros: {VR: {cn, k, ...}, ...} sobrescreve a cadeia; opc.fatorChuva multiplica a chuva prevista
export function rodar(D, opc = {}) {
  let agora = 0;
  class DataFixa extends Date { constructor(...a) { if (a.length) super(...a); else super(agora); } static now() { return agora; } }
  const ctx = vm.createContext({ console, structuredClone, Date: DataFixa });
  vm.runInContext(opc.modeloSrc || D.modeloSrc, ctx);
  if (opc.parametros) { ctx.__par = opc.parametros; vm.runInContext('for (const s of CH) Object.assign(s, __par[s.id] || {});', ctx); }
  // umidade do solo: por padrão, a camada e os percentis que estão em modelo.js; opc.soloCamada/opc.soloClim testam outros
  if (opc.soloCamada) { ctx.__sc = opc.soloCamada; ctx.__clim = opc.soloClim; ctx.__ref = opc.soloRef ?? 0.5; vm.runInContext('SOLO_CAMADA=__sc; SOLO_CLIM=__clim; SOLO_REF=__ref;', ctx); }
  const camada = vm.runInContext('SOLO_CAMADA', ctx);
  const lista = [], passo = opc.passo || 3;
  for (let T = D.INI; T <= D.FIM; T += passo * H) {
    agora = T; ctx.__live = liveEm(D, T); ctx.__P = previsaoEm(D, T, opc.fatorChuva ?? 1, camada); ctx.__mare = D.mare;
    try {
      vm.runInContext(`setLive(__live); rainFromPrevisao(__P); tideFromMarine(__mare); runModel();
        __out = { t: rain.times[rain.i0].toISOString(), chuva48: Object.fromEntries(CH.map(s => [s.id, basinRain(s).slice(rain.i0 + 1, rain.i0 + 49).reduce((a, b) => a + b, 0)])),
          v: Object.fromEntries(CH.map(s => [s.id, model[s.id].slice(rain.i0, rain.i0 + 73).map(x => Math.round(x * 100))])) };`, ctx);
      lista.push(ctx.__out);
    } catch (e) { if (!opc.silencioso) log('previsão de', new Date(T).toISOString(), 'falhou:', e.message); }
  }
  return lista;
}

// erro por antecedência (com a referência "repetir o nível") e picos de cheia. filtro(t) escolhe quais previsões entram
export function avaliar(D, lista, filtro = () => true) {
  const porEstacao = {}, eventos = [];
  const mae = a => a.length ? Math.round(a.reduce((x, y) => x + Math.abs(y), 0) / a.length * 100) : null;
  for (const id of Object.keys(SENSORES)) {
    const obs = D.obs[id]; if (!obs?.size) continue;
    const r = {};
    for (const L of [6, 12, 24, 48]) {
      const e = [], p0 = [];
      for (const p of lista) {
        const t = Date.parse(p.t) / H; if (!filtro(t * H, p)) continue;
        const o = obs.get(t + L), f = p.v[id]?.[L], o0 = obs.get(t) ?? obs.get(t - 1);
        if (o == null || f == null) continue;
        e.push(f / 100 - o); if (o0 != null) p0.push(o0 - o);
      }
      r[L] = { n: e.length, mae: mae(e), vies: e.length ? Math.round(e.reduce((a, b) => a + b, 0) / e.length * 100) : null, persistencia: mae(p0) };
    }
    porEstacao[id] = r;
    const mare = id === 'IC', serie = mare ? semMare(obs) : obs;
    for (const pk of picos(serie, mare ? 0.3 : 0.5)) {
      if (!filtro(pk.t * H)) continue;
      let ov = -Infinity, ot = pk.t;
      for (let j = pk.t - (mare ? 6 : 0); j <= pk.t + (mare ? 6 : 0); j++) { const x = obs.get(j); if (x != null && x > ov) { ov = x; ot = j; } }
      for (const A of [6, 12, 24]) {
        const snap = [...lista].reverse().find(p => { const t = Date.parse(p.t) / H; return t <= ot - A && t >= ot - A - 3; });
        if (!snap) continue;
        const t0 = Date.parse(snap.t) / H, v = snap.v[id]; if (!v) continue;
        let bi = -1; for (let k = Math.max(0, ot - 12 - t0); k <= Math.min(72, ot + 12 - t0); k++) if (bi < 0 || v[k] > v[bi]) bi = k;
        if (bi < 0) continue;
        eventos.push({ est: id, pico: new Date(ot * H).toISOString(), antecedencia: A, medido: +ov.toFixed(2), previsto: v[bi] / 100,
          horaPrevista: new Date((t0 + bi) * H).toISOString(), erroCm: Math.round(v[bi] - ov * 100), erroH: t0 + bi - ot, subida: +pk.subida.toFixed(2) });
      }
    }
  }
  eventos.sort((a, b) => a.pico < b.pico ? -1 : 1);
  return { porEstacao, eventos };
}
