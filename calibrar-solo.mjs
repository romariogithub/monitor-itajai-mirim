/**
 * Mede, com o teste dos últimos 90 dias (teste-modelo.mjs), se corrigir o CN pela umidade do solo melhora a previsão.
 *
 * Testa cada camada de solo (0–7, 7–28 e 28–100 cm) e a força da correção (0 = sem correção; 1 = vai até as
 * condições seca e úmida do método SCS). A correção é zero na umidade mediana do período, em que os CN foram calibrados. Ajusta nas semanas pares e confere nas ímpares, como calibrar.mjs.
 * Nota de cada combinação: erro médio a 12, 24 e 48 h + metade do erro do pico das cheias (12 e 24 h antes).
 *
 * Uso: node calibrar-solo.mjs   (só mostra o resultado; a camada, os percentis e a força vão à mão para modelo.js)
 */
import { log } from './fontes-historicas.mjs';
import { carregar, rodar, avaliar, climaSolo, CAMADAS_SOLO } from './teste-modelo.mjs';

const D = await carregar();
const CLIM = await climaSolo(D.RAIN_PTS);
const IDS = ['VR', 'BT', 'BQ', 'IC'];
const semana = t => Math.floor(t / (7 * 86400e3)) % 2;
const ajuste = t => semana(t) === 0, confere = t => semana(t) === 1;

// quanto a umidade variou no período (se ficou sempre igual, o teste não consegue medir o efeito).
// A mediana do período é a umidade em que os CN atuais foram calibrados (nov/2026): a correção é zero nela.
const REF = {};
for (const c of CAMADAS_SOLO) {
  const w = []; D.solo.forEach((h, i) => { const [a, b] = CLIM[c][D.RAIN_PTS[i].id]; h[c].forEach(v => v != null && w.push(Math.max(0, Math.min(1, (v - a) / (b - a))))); });
  w.sort((x, y) => x - y); REF[c] = +w[w.length >> 1].toFixed(2);
  log(`${c}: percentis ${JSON.stringify(CLIM[c])} · índice no período: mín ${w[0].toFixed(2)}, mediana ${w[w.length >> 1].toFixed(2)}, máx ${w.at(-1).toFixed(2)}`);
}

function nota(res, id) {
  const r = res.porEstacao[id]; if (!r) return Infinity;
  const m = (r[12].mae + r[24].mae + r[48].mae) / 3;
  const pk = res.eventos.filter(e => e.est === id && e.antecedencia !== 6);
  const ep = pk.length ? pk.reduce((a, e) => a + Math.abs(e.erroCm), 0) / pk.length : 0;
  return m + 0.5 * ep;
}
const picoTxt = (res, id) => { const pk = res.eventos.filter(e => e.est === id && e.antecedencia !== 6);
  return pk.length ? `picos ±${Math.round(pk.reduce((a, e) => a + Math.abs(e.erroCm), 0) / pk.length)} cm (${pk.length})` : 'sem picos'; };
const linha = (res, id) => { const r = res.porEstacao[id]; return `12h ±${r[12].mae} · 24h ±${r[24].mae} · 48h ±${r[48].mae} (repetir ${r[24].persistencia}) · ${picoTxt(res, id)}`; };
function testar(camada, forca, passo = 6) {
  const par = Object.fromEntries(IDS.concat('LM').map(id => [id, { solo: forca }]));
  const lista = rodar(D, { parametros: par, soloCamada: camada, soloClim: CLIM[camada], soloRef: REF[camada], passo, silencioso: true });
  return { aj: avaliar(D, lista, ajuste), cf: avaliar(D, lista, confere) };
}
const soma = (res) => IDS.reduce((a, id) => a + nota(res, id), 0);

const base = testar(CAMADAS_SOLO[1], 0);
log(`sem correção: nota ajuste ${soma(base.aj).toFixed(1)} · confere ${soma(base.cf).toFixed(1)}`);
let melhor = { n: soma(base.aj), camada: null, forca: 0, r: base };
for (const c of CAMADAS_SOLO) for (const f of [0.25, 0.5, 1, 1.5]) {
  const r = testar(c, f), n = soma(r.aj);
  log(`${c} força ${f}: nota ajuste ${n.toFixed(1)} · confere ${soma(r.cf).toFixed(1)}`);
  if (n < melhor.n) melhor = { n, camada: c, forca: f, r };
}
log('escolhido:', melhor.camada || 'sem correção', 'força', melhor.forca);

// conferência detalhada nas semanas que não entraram no ajuste, com o passo de 3 h do coletor
const antes = testar(CAMADAS_SOLO[1], 0, 3), depois = melhor.camada ? testar(melhor.camada, melhor.forca, 3) : antes;
for (const id of IDS) {
  log(`${id} antes : ${linha(antes.cf, id)} · nota ${nota(antes.cf, id).toFixed(1)}`);
  log(`${id} depois: ${linha(depois.cf, id)} · nota ${nota(depois.cf, id).toFixed(1)}`);
}
console.log(JSON.stringify({ camada: melhor.camada, forca: melhor.forca, ref: melhor.camada ? REF[melhor.camada] : null, clima: melhor.camada ? CLIM[melhor.camada] : null }));
