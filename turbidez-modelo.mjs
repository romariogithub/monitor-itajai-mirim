/**
 * Treina e testa a previsão de turbidez na captação da SEMASA (o cálculo fica em turbidez.mjs).
 *
 * Dados, de hora em hora, desde set/2023:
 *  - turbidez da água bruta: SEMASA;
 *  - chuva média da bacia e umidade do solo: Open-Meteo (previsão histórica; o site usa a mesma fonte ao vivo);
 *  - nível em Vidal Ramos: ANA (Salseiro). Ao vivo, o coletor usa o sensor da Defesa Civil no mesmo lugar;
 *    as variáveis são subidas do nível, então a diferença de régua não importa.
 *
 * Teste honesto: ajusta nas semanas pares e confere nas ímpares, comparando com "a turbidez continua igual".
 * Na conferência, a chuva "prevista" é a que o modelo de tempo deu para aquelas horas, então o teste é um pouco
 * otimista quanto à chuva. O modelo final é treinado com tudo e gravado em turbidez-modelo.json, que o coletor usa.
 *
 * Uso: node turbidez-modelo.mjs   (rode de novo de tempos em tempos para incluir os meses novos)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIR, INICIO_SEMASA, log, baixar, comCache, ymd, anaSerie, semasaTurbSerie, porHora } from './fontes-historicas.mjs';
import { HORIZ, variaveis, ajustarLinear, ajustarArvores, preverLog } from './turbidez.mjs';

const PTS = [[-27.45, -49.47], [-27.39, -49.36], [-27.20, -49.08], [-27.09, -48.98], [-27.10, -48.92], [-26.95, -48.75]];   // RAIN_PTS de modelo.js
const SOLO = 'soil_moisture_9_to_27cm', H = 3600e3, hk = t => Math.floor(Date.parse(t) / H);

async function chuvaSolo(ini, fim) {
  const chuva = new Map(), solo = new Map();
  for (let a = new Date(ini).getUTCFullYear(); a <= new Date(fim).getUTCFullYear(); a++) {
    const d0 = Math.max(ini, Date.UTC(a, 0, 1)), d1 = Math.min(fim, Date.UTC(a, 11, 31));
    const j = await comCache(`om-chuvasolo-${ymd(d0)}-${ymd(d1)}`, d1 < Date.now() - 5 * 86400e3, async () => {
      let r = JSON.parse(await baixar(`https://historical-forecast-api.open-meteo.com/v1/forecast?latitude=${PTS.map(p => p[0])}&longitude=${PTS.map(p => p[1])}` +
        `&hourly=precipitation,${SOLO}&start_date=${new Date(d0).toISOString().slice(0, 10)}&end_date=${new Date(d1).toISOString().slice(0, 10)}&timezone=GMT&timeformat=unixtime`));
      if (!Array.isArray(r)) r = [r];
      return r.map(p => ({ t: p.hourly.time, p: p.hourly.precipitation, s: p.hourly[SOLO] }));
    });
    j[0].t.forEach((t, i) => { const k = t / 3600;
      const ps = j.map(p => p.p[i]).filter(x => x != null), ss = j.map(p => p.s[i]).filter(x => x != null);
      if (ps.length) chuva.set(k, ps.reduce((x, y) => x + y, 0) / ps.length);
      if (ss.length) solo.set(k, ss.reduce((x, y) => x + y, 0) / ss.length); });
  }
  return { chuva, solo };
}

log('turbidez da SEMASA…'); const turb = new Map((await semasaTurbSerie(INICIO_SEMASA, Date.now())).map(([t, v]) => [hk(t), v]));
log('chuva e solo (Open-Meteo)…'); const { chuva, solo } = await chuvaSolo(Date.parse('2023-08-01'), Date.now());
log('nível em Vidal Ramos (ANA, Salseiro)…'); const nivel = porHora(await anaSerie('83892990', Date.parse('2023-08-01'), Date.now()));
log('horas com turbidez', turb.size, '· chuva', chuva.size, '· solo', solo.size, '· nível', nivel.size);

const soma = (k, a, b) => { let s = 0, n = 0; for (let j = k + a; j < k + b; j++) { const v = chuva.get(j); if (v != null) { s += v; n++; } } return n >= (b - a) * 0.9 ? s : null; };
function linha(k, h) {
  const T0 = turb.get(k), Th = turb.get(k + h); if (T0 == null || Th == null) return null;
  const c6 = soma(k, -5, 1), c24 = soma(k, -23, -5), c72 = soma(k, -71, -23), cf = soma(k, 1, h + 1);
  if ([c6, c24, c72, cf].some(v => v == null)) return null;
  let mn = Infinity; for (let j = k - 72; j <= k; j++) { const v = nivel.get(j); if (v != null) mn = Math.min(mn, v); }
  const nv = nivel.get(k), n6 = nivel.get(k - 6);
  let mx24 = 0; for (let j = 0; j < 24; j++) mx24 = Math.max(mx24, turb.get(k - j) ?? 0);
  const v = variaveis({ T0, T3: turb.get(k - 3), T12: turb.get(k - 12), mx24, c6, c24, c72, cf, solo: solo.get(k),
    sub: nv != null && isFinite(mn) ? nv - mn : 0, sub6: nv != null && n6 != null ? nv - n6 : 0 });
  return { v, y: Math.log(Math.max(1, Th)), T0, Th, k };
}
const treinar = L => ({ lin: ajustarLinear(L.map(r => r.v.lin), L.map(r => r.y)), arv: ajustarArvores(L.map(r => r.v.arv), L.map(r => r.y)) });
const semana = k => Math.floor(k / 168) % 2;
function avaliar(L, f) {
  const e = L.map(r => Math.abs(Math.log10(Math.max(1, f(r))) - Math.log10(Math.max(1, r.Th)))).sort((a, b) => a - b);
  const o = { n: L.length, fatorMediano: +Math.pow(10, e[e.length >> 1]).toFixed(2), erroMedioNTU: Math.round(L.reduce((s, r) => s + Math.abs(f(r) - r.Th), 0) / L.length) };
  // das horas em que ainda estava abaixo do limite e depois passou, em quantas a previsão chegou a 60% dele
  for (const c of [300, 1000]) { const sub = L.filter(r => r.T0 < c), pos = sub.filter(r => r.Th >= c);
    o['passou' + c] = { aconteceu: pos.length, avisou: pos.filter(r => f(r) >= c * 0.6).length, alarmeFalso: sub.filter(r => f(r) >= c * 0.6 && r.Th < c * 0.6).length }; }
  return o;
}

const res = { gerado: new Date().toISOString(), dados: { turbidezDesde: new Date(Math.min(...turb.keys()) * H).toISOString(), horas: turb.size }, horizontes: {} };
for (const h of HORIZ) {
  const L = []; for (const k of turb.keys()) { const r = linha(k, h); if (r) L.push(r); }
  const cal = L.filter(r => semana(r.k) === 0), conf = L.filter(r => semana(r.k) === 1);
  const mc = treinar(cal), p = r => Math.exp(preverLog(mc, r.v));
  const modelo = avaliar(conf, p), igual = avaliar(conf, r => r.T0);
  // faixa provável: entre os percentis 10 e 90 do erro na conferência (no logaritmo)
  const er = conf.map(r => r.y - preverLog(mc, r.v)).sort((a, b) => a - b), faixa = [+er[Math.floor(er.length * .1)].toFixed(3), +er[Math.floor(er.length * .9)].toFixed(3)];
  const dentro = conf.filter(r => { const q = preverLog(mc, r.v); return r.y >= q + faixa[0] && r.y <= q + faixa[1]; }).length / conf.length;
  log(`${h} h · modelo ${JSON.stringify(modelo)}`);
  log(`${h} h · fica igual ${JSON.stringify(igual)}`);
  log(`${h} h · faixa ×${Math.exp(faixa[0]).toFixed(2)} a ×${Math.exp(faixa[1]).toFixed(2)} (${Math.round(dentro * 100)}% dentro)`);
  const final = treinar(L);
  res.horizontes[h] = { ...final, faixa, teste: { modelo, ficaIgual: igual, dentroDaFaixa: +dentro.toFixed(2) } };
}
await fs.writeFile(path.join(DIR, 'turbidez-modelo.json'), JSON.stringify(res));
log('gravado turbidez-modelo.json', Math.round((await fs.stat(path.join(DIR, 'turbidez-modelo.json'))).size / 1024), 'KB');
