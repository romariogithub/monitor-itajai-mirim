/**
 * Teste do modelo nos últimos 90 dias ("voltando no tempo").
 *
 * A cada 3 h do período, roda o modelo (modelo.js, o mesmo do site) só com o que se sabia naquele momento:
 *  - níveis medidos até aquela hora (Defesa Civil de SC; no canal, a captação da SEMASA);
 *  - chuva: a previsão que o ECMWF, o GFS e o ICON tinham feito antes daquela hora
 *    (Open-Meteo, execuções anteriores dos modelos);
 *  - maré: Open-Meteo Marine.
 * Depois compara cada previsão com o que os sensores mediram e grava reprocessamento.json,
 * no mesmo formato do acerto que o coletor calcula ao vivo.
 *
 * Diferenças em relação à previsão ao vivo (por isso o resultado é uma aproximação):
 *  - sem pluviômetros: a chuva das últimas 72 h é a do modelo meteorológico;
 *  - sem o represamento pelo Itajaí-Açu no canal (não há histórico dos sensores do Açu em Itajaí);
 *  - Limoeiro (DC10) fica de fora (não há histórico público dele);
 *  - os tempos de deslocamento são os de hoje (acervo de cheias), não os que se conheciam em cada data.
 *
 * Uso: node reprocessar.mjs
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { DIR, UA, log, comCache, baixar, sdcSerie, semasaSerie, porHora, semMare, picos } from './fontes-historicas.mjs';

const SAIDA = path.join(DIR, 'reprocessamento.json');
const H = 3600e3, DIA = 86400e3;
const FIM = Math.floor((Date.now() - 6 * H) / H) * H;      // última previsão testada
const INI = FIM - 86 * DIA;                                  // os 4 dias anteriores servem de histórico para a primeira
const PASSO = 3;                                             // h entre previsões (igual ao coletor)
const SENSORES = { VR: 'DCSC-00024', BT: 'DCSC-00018', BQ: 'DCSC-00019', IC: 'DC03' };   // pontos avaliados
const ACU_SDC = ['DCSC-00013', 'DCSC-00005', 'DCSC-00030'];  // Itajaí-Açu com histórico (Rio do Sul, Gaspar, Ilhota)
const MODELOS = ['ecmwf_ifs025', 'gfs_seamless', 'icon_seamless'];
const NOME_MODELO = { ecmwf_ifs025: 'ECMWF', gfs_seamless: 'GFS', icon_seamless: 'ICON' };
const DIAS_ANTES = 5;
const ymdUTC = ms => new Date(ms).toISOString().slice(0, 10);

// ---------- dados ----------
log('níveis: Defesa Civil de SC e SEMASA…');
const series = {};
for (const c of [...Object.values(SENSORES).filter(c => c.startsWith('DCSC')), ...ACU_SDC]) {
  try { series[c] = await sdcSerie(c, INI - 5 * DIA, Date.now()); log('  ', c, series[c].length, 'leituras'); } catch (e) { log('  ', c, 'falhou:', e.message); }
}
series.DC03 = await semasaSerie(INI - 5 * DIA, Date.now()); log('   captação SEMASA (no lugar do DC03)', series.DC03.length, 'leituras');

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
const tChuva = chuva[0].time.map(t => Date.parse(t + 'Z'));
const iChuva = new Map(tChuva.map((t, i) => [t, i]));

log('maré: Open-Meteo Marine…');
const mare = await comCache(`mare-${ymdUTC(INI)}-${ymdUTC(FIM)}`, false, async () =>
  JSON.parse(await baixar(`https://marine-api.open-meteo.com/v1/marine?latitude=-26.91&longitude=-48.60&hourly=sea_level_height_msl&start_date=${ymdUTC(INI - 4 * DIA)}&end_date=${ymdUTC(FIM + 5 * DIA)}&timezone=GMT`)));

// tempos de deslocamento: os do acervo de cheias, no formato que o coletor publica
const acervo = JSON.parse(await fs.readFile(path.join(DIR, 'acervo-cheias.json'), 'utf8')).trechos;
const propagacao = Object.fromEntries(Object.entries(acervo).map(([k, t]) => [k, { ...t, eventos: t.eventos.slice(-10) }]));

// ---------- previsão em cada momento ----------
// a chuva que se conhecia em T para a hora t: para t no passado, a melhor estimativa do modelo;
// para t no futuro, a previsão feita pelo menos (t − T) horas antes (execução de 1, 2, … dias antes)
function previsaoEm(T) {
  const t0 = T - 72 * H, n = 72 + 96 + 1, pontos = {};
  RAIN_PTS.forEach((p, i) => {
    const h = chuva[i], media = [], min = [], max = [];
    for (let k = 0; k < n; k++) {
      const t = t0 + k * H, idx = iChuva.get(t), L = (t - T) / H;
      const v = idx == null ? 'precipitation' : L <= 0 ? 'precipitation' : `precipitation_previous_day${Math.min(DIAS_ANTES, Math.floor((L - 1) / 24) + 1)}`;
      const vs = idx == null ? [] : MODELOS.map(m => h[`${v}_${m}`]?.[idx]).filter(x => x != null);
      media.push(vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : 0); min.push(vs.length ? Math.min(...vs) : 0); max.push(vs.length ? Math.max(...vs) : 0);
    }
    pontos[p.id] = { media, min, max, prob: null };
  });
  return { fonte: 'Open-Meteo (execuções anteriores)', modelos: MODELOS.map(m => NOME_MODELO[m]), t0: new Date(t0).toISOString(), n, pontos };
}
// sensores como estavam em T: série das últimas 96 h e a última leitura
function liveEm(T) {
  const estacoes = [];
  for (const [id, s] of Object.entries(series)) {
    const serie = s.filter(p => { const t = Date.parse(p[0]); return t <= T && t > T - 96 * H && p[1] > -3 && p[1] < 30; });
    if (!serie.length) continue;
    const u = serie.at(-1);
    estacoes.push({ id, nivel: u[1], hora: u[0], serie, cotas: {} });
  }
  return { estacoes, propagacao, chuva: null };
}
let agora = 0;
class DataFixa extends Date { constructor(...a) { if (a.length) super(...a); else super(agora); } static now() { return agora; } }
const ctx = vm.createContext({ console, structuredClone, Date: DataFixa });
vm.runInContext(modeloSrc, ctx);
const lista = [];
for (let T = INI; T <= FIM; T += PASSO * H) {
  agora = T; ctx.__live = liveEm(T); ctx.__P = previsaoEm(T); ctx.__mare = mare;
  try {
    vm.runInContext(`setLive(__live); rainFromPrevisao(__P); tideFromMarine(__mare); runModel();
      __out = { t: rain.times[rain.i0].toISOString(), v: Object.fromEntries(CH.map(s => [s.id, model[s.id].slice(rain.i0, rain.i0 + 73).map(x => Math.round(x * 100))])) };`, ctx);
    lista.push(ctx.__out);
  } catch (e) { log('previsão de', new Date(T).toISOString(), 'falhou:', e.message); }
}
log(lista.length, 'previsões refeitas');

// ---------- comparação com o medido (mesmo cálculo do coletor, no período inteiro) ----------
const porEstacao = {}, eventos = [];
for (const [id, sid] of Object.entries(SENSORES)) {
  const obs = porHora(series[sid]); if (!obs.size) continue;
  const r = {};
  for (const L of [6, 12, 24, 48]) {
    const e = [], p0 = [];   // p0: erro de quem só repetisse o nível do momento (referência)
    for (const p of lista) {
      const t = Date.parse(p.t) / H, o = obs.get(t + L), f = p.v[id]?.[L], o0 = obs.get(t) ?? obs.get(t - 1);
      if (o == null || f == null) continue;
      e.push(f / 100 - o); if (o0 != null) p0.push(o0 - o);
    }
    const mae = a => a.length ? Math.round(a.reduce((x, y) => x + Math.abs(y), 0) / a.length * 100) : null;
    r[L] = { n: e.length, mae: mae(e), vies: e.length ? Math.round(e.reduce((a, b) => a + b, 0) / e.length * 100) : null, persistencia: mae(p0) };
  }
  porEstacao[id] = r;
  const mare = id === 'IC', serie = mare ? semMare(obs) : obs;
  for (const pk of picos(serie, mare ? 0.3 : 0.5)) {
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
const out = {
  gerado: new Date().toISOString(), desde: lista[0]?.t, ate: lista.at(-1)?.t, previsoes: lista.length, porEstacao, eventos,
  notas: 'Previsões refeitas com o que se sabia em cada momento. Chuva: previsões anteriores do ECMWF, GFS e ICON. Sem pluviômetros e sem o represamento pelo Itajaí-Açu; no canal, o nível medido é o da captação da SEMASA.',
};
await fs.writeFile(SAIDA, JSON.stringify(out));
for (const [id, r] of Object.entries(porEstacao)) log(id.padEnd(3), [6, 12, 24, 48].map(L => `${L}h: ±${r[L].mae} cm (viés ${r[L].vies}, repetir ${r[L].persistencia}, n ${r[L].n})`).join(' | '));
const ev = {}; for (const e of eventos) (ev[e.est] ??= []).push(e);
for (const [id, l] of Object.entries(ev)) log(id, l.length / 3 | 0, 'cheias ·', l.filter(e => e.antecedencia === 12).map(e => `${e.pico.slice(5, 13)} medido ${e.medido} previsto ${e.previsto} (${e.erroCm > 0 ? '+' : ''}${e.erroCm} cm, ${e.erroH} h)`).join(' · '));
log('Gravado em', path.relative(DIR, SAIDA));
