/**
 * Calibração do modelo com o teste dos últimos 90 dias (teste-modelo.mjs).
 *
 * Procura, de montante para jusante (Vidal Ramos → Botuverá → Brusque), o CN (quanto da chuva vira
 * escoamento) e o k (quanto o escoamento sobe o nível) que dão o menor erro, junto com um fator único
 * para a chuva prevista. Para não "decorar" o período, ajusta nas semanas pares e confere nas ímpares.
 * Nota de cada combinação: erro médio a 12, 24 e 48 h + erro do pico das cheias 12 e 24 h antes.
 *
 * Uso: node calibrar.mjs   (só mostra o resultado; os valores escolhidos vão à mão para modelo.js)
 */
import vm from 'node:vm';
import { log } from './fontes-historicas.mjs';
import { carregar, rodar, avaliar, H } from './teste-modelo.mjs';

const D = await carregar();
const semana = t => Math.floor(t / (7 * 86400e3)) % 2;
const ajuste = t => semana(t) === 0, confere = t => semana(t) === 1;
const base = vm.runInNewContext(D.modeloSrc + ';DEFAULT_CHAIN', { structuredClone, console });
const atual = Object.fromEntries(base.map(s => [s.id, { cn: s.cn, k: s.k }]));

function nota(res, id) {
  const r = res.porEstacao[id]; if (!r) return Infinity;
  const m = (r[12].mae + r[24].mae + r[48].mae) / 3;
  const pk = res.eventos.filter(e => e.est === id && e.antecedencia !== 6);
  const ep = pk.length ? pk.reduce((a, e) => a + Math.abs(e.erroCm), 0) / pk.length : 0;
  return m + 0.5 * ep;
}
const resumo = (res, id) => { const r = res.porEstacao[id]; return `12h ±${r[12].mae} (${r[12].vies > 0 ? '+' : ''}${r[12].vies}) · 24h ±${r[24].mae} (${r[24].vies > 0 ? '+' : ''}${r[24].vies}) · 48h ±${r[48].mae} (${r[48].vies > 0 ? '+' : ''}${r[48].vies})`; };
function testar(par, fator, passo = 6) {
  const lista = rodar(D, { parametros: par, fatorChuva: fator, passo, silencioso: true });
  return { aj: avaliar(D, lista, ajuste), cf: avaliar(D, lista, confere) };
}

// 1. fator da chuva prevista, com os parâmetros atuais
let melhorFator = 1, melhorNota = Infinity;
for (const f of [0.5, 0.65, 0.8, 1]) {
  const r = testar(atual, f), n = ['VR', 'BT', 'BQ'].reduce((a, id) => a + nota(r.aj, id), 0);
  log(`fator ${f}: nota ${n.toFixed(1)} · BQ ${resumo(r.aj, 'BQ')}`);
  if (n < melhorNota) { melhorNota = n; melhorFator = f; }
}
log('fator escolhido para a chuva prevista:', melhorFator);

// 2. CN e k de cada ponto, de montante para jusante
const par = structuredClone(atual);
for (const id of ['VR', 'BT', 'BQ']) {
  let melhor = null;
  for (const cn of [55, 60, 65, 70, 75, 80]) for (const fk of [0.6, 0.8, 1, 1.25]) {
    const p = structuredClone(par); p[id] = { cn, k: +(atual[id].k * fk).toFixed(2) };
    const r = testar(p, melhorFator), n = nota(r.aj, id);
    if (!melhor || n < melhor.n) melhor = { n, p, r, cn, k: p[id].k };
  }
  Object.assign(par, melhor.p);
  log(`${id}: CN ${atual[id].cn} → ${melhor.cn}, k ${atual[id].k} → ${melhor.k} · nota no ajuste ${melhor.n.toFixed(1)}`);
}

// 3. conferência nas semanas que não entraram no ajuste, com o passo de 3 h do coletor
const antes = testar(atual, 1, 3), depois = testar(par, melhorFator, 3);
for (const id of ['VR', 'BT', 'BQ', 'IC']) {
  log(`${id} antes : ${resumo(antes.cf, id)} · nota ${nota(antes.cf, id).toFixed(1)}`);
  log(`${id} depois: ${resumo(depois.cf, id)} · nota ${nota(depois.cf, id).toFixed(1)}`);
}
console.log(JSON.stringify({ fatorChuva: melhorFator, parametros: par }));
