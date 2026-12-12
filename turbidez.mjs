/**
 * Previsão de turbidez na captação da SEMASA (experimental): o cálculo, usado pelo teste (turbidez-modelo.mjs)
 * e pelo coletor. O modelo treinado fica em turbidez-modelo.json.
 *
 * A previsão é a média de dois modelos, no logaritmo da turbidez:
 *  - uma regressão linear;
 *  - árvores de decisão em sequência (gradient boosting), que pegam melhor os saltos quando a chuva passa de um certo tanto.
 * As variáveis são as mesmas nos dois: turbidez de agora e como ela vem mudando, chuva das últimas 72 h e a prevista,
 * umidade do solo (solo encharcado vira mais enxurrada e barro) e quanto o rio subiu em Vidal Ramos.
 */
export const HORIZ = [6, 12, 24, 48];
export const SOLO_FAIXA = [0.30, 0.50];   // m³/m³: abaixo de 0,30 a bacia está seca; acima de 0,50, encharcada
export const soloIdx = s => s == null ? null : Math.max(0, Math.min(1, (s - SOLO_FAIXA[0]) / (SOLO_FAIXA[1] - SOLO_FAIXA[0])));
const lg = v => Math.log(Math.max(1, v));

// entrada: T0, T3, T12 (turbidez agora, 3 h e 12 h antes), mx24 (maior turbidez nas últimas 24 h), chuva média da bacia (mm)
// nas últimas 0–6 h, 6–24 h, 24–72 h e a prevista até a hora alvo (cf), solo (m³/m³), sub (quanto o rio em Vidal Ramos
// está acima do mínimo das últimas 72 h, m) e sub6 (quanto subiu nas últimas 6 h, m)
export function variaveis({ T0, T3, T12, mx24, c6, c24, c72, cf, solo, sub, sub6 }) {
  const s = soloIdx(solo) ?? 0.5, q = Math.sqrt, l0 = lg(T0), d3 = l0 - lg(T3 ?? T0), d12 = l0 - lg(T12 ?? T0);
  return {
    lin: [1, l0, d3, d12, q(c6), q(c24), q(c72), q(cf), s, s * q(cf), s * q(c6 + c24), sub ?? 0, sub6 ?? 0],
    arv: [l0, d3, d12, c6, c24, c72, cf, s, sub ?? 0, sub6 ?? 0, lg(mx24 ?? T0)],
  };
}

// ---------- regressão linear com penalidade pequena (ridge) ----------
export function ajustarLinear(X, y, lambda = 1) {
  const p = X[0].length, A = Array.from({ length: p }, () => new Array(p).fill(0)), b = new Array(p).fill(0);
  X.forEach((x, n) => { for (let i = 0; i < p; i++) { b[i] += x[i] * y[n]; for (let j = 0; j < p; j++) A[i][j] += x[i] * x[j]; } });
  for (let i = 1; i < p; i++) A[i][i] += lambda;
  for (let c = 0; c < p; c++) { let m = c; for (let r = c + 1; r < p; r++) if (Math.abs(A[r][c]) > Math.abs(A[m][c])) m = r;
    [A[c], A[m]] = [A[m], A[c]]; [b[c], b[m]] = [b[m], b[c]];
    for (let r = 0; r < p; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let j = c; j < p; j++) A[r][j] -= f * A[c][j]; b[r] -= f * b[c]; } }
  return b.map((v, i) => +(v / A[i][i]).toFixed(5));
}
const linear = (w, x) => x.reduce((s, v, i) => s + v * w[i], 0);

// ---------- árvores de decisão em sequência (gradient boosting), profundidade 3 ----------
// sorteio com semente fixa: o mesmo treino dá sempre as mesmas árvores
const sorteio = semente => () => { semente |= 0; semente = semente + 0x6D2B79F5 | 0; let t = Math.imul(semente ^ semente >>> 15, 1 | semente);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
export function ajustarArvores(X, y, { arvores = 250, taxa = 0.05, prof = 3, faixas = 24, minFolha = 40, semente = 7 } = {}) {
  const n = X.length, p = X[0].length, rnd = sorteio(semente), arred = v => +v.toFixed(4);
  const cortes = []; for (let j = 0; j < p; j++) { const v = X.map(r => r[j]).sort((a, b) => a - b), c = new Set();
    for (let q = 1; q < faixas; q++) c.add(arred(v[Math.floor(q / faixas * n)])); cortes.push([...c].sort((a, b) => a - b)); }
  const base = arred(y.reduce((a, b) => a + b, 0) / n), F = new Array(n).fill(base), T = [];
  for (let m = 0; m < arvores; m++) {
    const r = y.map((v, i) => v - F[i]);
    const no = (idx, d) => {
      const tot = idx.reduce((s, i) => s + r[i], 0), folha = { v: arred(tot / idx.length * taxa) };
      if (d === prof || idx.length < 2 * minFolha) return folha;
      let melhor = null;
      for (let j = 0; j < p; j++) for (const c of cortes[j]) {
        let sl = 0, nl = 0; for (const i of idx) if (X[i][j] <= c) { sl += r[i]; nl++; }
        const nr = idx.length - nl; if (nl < minFolha || nr < minFolha) continue;
        const g = sl * sl / nl + (tot - sl) * (tot - sl) / nr; if (!melhor || g > melhor.g) melhor = { g, j, c };
      }
      if (!melhor) return folha;
      return { j: melhor.j, c: melhor.c, e: no(idx.filter(i => X[i][melhor.j] <= melhor.c), d + 1), d: no(idx.filter(i => X[i][melhor.j] > melhor.c), d + 1) };
    };
    const idx = []; for (let i = 0; i < n; i++) if (rnd() < 0.5) idx.push(i);   // metade das linhas em cada árvore
    const t = no(idx, 0); T.push(t);
    for (let i = 0; i < n; i++) F[i] += folhaDe(t, X[i]);
  }
  return { base, T };
}
const folhaDe = (t, x) => t.v != null ? t.v : folhaDe(x[t.j] <= t.c ? t.e : t.d, x);
const arvores = (g, x) => g.T.reduce((s, t) => s + folhaDe(t, x), g.base);

// previsão no logaritmo (média dos dois modelos)
export const preverLog = (m, v) => (linear(m.lin, v.lin) + arvores(m.arv, v.arv)) / 2;
// previsão em NTU com a faixa provável (8 em cada 10 casos no teste ficaram dentro dela)
export function prever(m, v) {
  const p = preverLog(m, v);
  return { v: Math.round(Math.exp(p)), lo: Math.round(Math.exp(p + m.faixa[0])), hi: Math.round(Math.exp(p + m.faixa[1])) };
}

// ---------- previsão ao vivo, usada pelo coletor ----------
// semasa: saida.semasa (turbidez de hora em hora das últimas 48 h); previsao: saida.previsao (chuva média dos modelos por
// ponto, de hora em hora, 72 h para trás e 96 h para frente); nivelVR: [[iso, m], …] do sensor de Vidal Ramos
export function preverAoVivo(modelo, { semasa, previsao, nivelVR }) {
  const H = 3600e3, turb = new Map((semasa?.turbidez || []).map(([t, v]) => [Math.round(Date.parse(t) / H), v]));
  if (!turb.size) return { erro: 'sem leituras de turbidez' };
  const k0 = Math.max(...turb.keys());
  if (Date.now() - k0 * H > 4 * H) return { erro: 'leitura de turbidez atrasada' };
  if (!previsao?.pontos || !previsao.t0) return { erro: 'sem previsão de chuva' };
  // a reserva (MET Norway) não traz a chuva das últimas 72 h nem a umidade do solo, que o modelo usa
  if (previsao.fonte !== 'Open-Meteo') return { erro: 'previsão de chuva na reserva' };
  // chuva média da bacia por hora (a hora marca o fim do intervalo, como no Open-Meteo)
  const i0 = Math.round(Date.parse(previsao.t0) / H), P = Object.values(previsao.pontos), chuva = new Map();
  for (let i = 0; i < previsao.n; i++) { const vs = P.map(p => p.media?.[i]).filter(x => x != null); if (vs.length) chuva.set(i0 + i, vs.reduce((a, b) => a + b, 0) / vs.length); }
  const soma = (a, b) => { let s = 0, n = 0; for (let j = k0 + a; j < k0 + b; j++) { const v = chuva.get(j); if (v != null) { s += v; n++; } } return n >= (b - a) * 0.8 ? s : null; };
  const solos = P.map(p => p.soloAgora?.soil_moisture_9_to_27cm).filter(x => x != null);
  const solo = solos.length ? solos.reduce((a, b) => a + b, 0) / solos.length : null;
  const nv = new Map(); for (const [t, v] of nivelVR || []) { const k = Math.round(Date.parse(t) / H); (nv.get(k) || nv.set(k, []).get(k)).push(v); }
  const nivel = k => { const a = nv.get(k); return a ? a.reduce((x, y) => x + y, 0) / a.length : null; };
  let mn = Infinity; for (let j = k0 - 72; j <= k0; j++) { const v = nivel(j); if (v != null) mn = Math.min(mn, v); }
  const nAg = nivel(k0) ?? nivel(k0 - 1), n6 = nivel(k0 - 6);
  const c6 = soma(-5, 1), c24 = soma(-23, -5), c72 = soma(-71, -23);
  if ([c6, c24, c72].some(v => v == null)) return { erro: 'chuva das últimas 72 h incompleta' };
  let mx24 = 0; for (let j = 0; j < 24; j++) mx24 = Math.max(mx24, turb.get(k0 - j) ?? 0);
  const base = { T0: turb.get(k0), T3: turb.get(k0 - 3), T12: turb.get(k0 - 12), mx24, c6, c24, c72, solo,
    sub: nAg != null && isFinite(mn) ? nAg - mn : 0, sub6: nAg != null && n6 != null ? nAg - n6 : 0 };
  const pontos = [];
  for (const h of HORIZ) { const m = modelo.horizontes?.[h]; if (!m) continue; const cf = soma(1, h + 1); if (cf == null) continue;
    pontos.push({ h, t: new Date((k0 + h) * H).toISOString(), ...prever(m, variaveis({ ...base, cf })), chuvaPrevista: Math.round(cf) }); }
  return { base: { t: new Date(k0 * H).toISOString(), ntu: base.T0, solo: soloIdx(solo) == null ? null : +soloIdx(solo).toFixed(2), chuva72: Math.round(c6 + c24 + c72) },
    pontos, treinado: modelo.gerado,
    // resultado do teste (semanas que o modelo não viu): erro médio da previsão e de "fica igual", em NTU
    teste: Object.fromEntries(HORIZ.map(h => [h, modelo.horizontes?.[h]?.teste]).filter(x => x[1]).map(([h, t]) =>
      [h, { erro: t.modelo.erroMedioNTU, erroFicaIgual: t.ficaIgual.erroMedioNTU, dentroDaFaixa: t.dentroDaFaixa }])) };
}
