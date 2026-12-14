/**
 * Coletor — Monitor Hidrológico da Bacia do Rio Itajaí-Mirim
 * ------------------------------------------------------------
 * A cada 10 minutos:
 *   1. Lê os sensores de nível:
 *      - Defesa Civil de Itajaí (DC01–DC11: Itajaí-Mirim, canal retificado, curso antigo, Itajaí-Açu; e Brusque, Blumenau, Rio do Sul)
 *      - Defesa Civil de SC, rede estadual (Vidal Ramos, Botuverá, Guabiruba, Gaspar, Ilhota), com série de 5 em 5 min
 *   2. Lê os pluviômetros da CEMADEN e da Defesa Civil de SC na bacia.
 *   3. Guarda o histórico em dados/historico/<estacao>.json (até 60 dias) e, para sempre, em dados/arquivo/
 *      (nível a cada 15 min e chuva de hora em hora, um arquivo por mês).
 *   4. Grava dados/atual.json, que o portal (index.html) lê automaticamente.
 * E serve o portal em http://localhost:8000
 *
 * Uso:   node coletor.mjs              coleta a cada 10 min e serve o site em http://localhost:8000
 *        node coletor.mjs --uma-vez    coleta uma vez e sai (usado pelo GitHub Actions)
 * Requisitos: Node.js 18 ou mais novo. Nenhuma dependência.
 *
 * Variáveis de ambiente opcionais:
 *   PORT=8000                porta do site
 *   HOST=127.0.0.1           use 0.0.0.0 para abrir para a rede/internet (servidor)
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import vm from 'node:vm';
import { preverAoVivo } from './turbidez.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DADOS = path.join(DIR, 'dados');
const HIST = path.join(DADOS, 'historico');
const PORT = +(process.env.PORT || 8000);
const HOST = process.env.HOST || '127.0.0.1';
const INTERVALO_MS = 10 * 60 * 1000;
const UA = 'Mozilla/5.0 (monitor-itajai-mirim; coletor publico)';
// Previsão de turbidez na captação (experimental, ver turbidez.mjs). Para tirar do ar: false aqui e MOSTRAR_PREV_TURBIDEZ = false no index.html.
const PREVER_TURBIDEZ = true;
let modeloTurbidez = null;

// ---------- Fontes ----------
const PORTAL_ITJ = 'https://monitoramento.defesacivil.itajai.sc.gov.br/monitoramento/rios?municipio_id=';
const MUNICIPIOS = { 1: 'Itajaí', 2: 'Brusque', 3: 'Blumenau', 4: 'Rio do Sul' };
// coordenadas para sensores que a fonte publica sem lat/lon
const COORD_FALLBACK = {
  'DCSC-00019': [-27.0980, -48.9170],   // Brusque (centro)
  'PADKND': [-26.9190, -49.0660],       // Blumenau (centro)
  'DCSC-00013': [-27.2140, -49.6430],   // Rio do Sul
};
const RIO_POR_CODIGO = { 'DCSC-00019': 'Rio Itajaí-Mirim', 'PADKND': 'Rio Itajaí-Açu', 'DCSC-00013': 'Rio Itajaí-Açu' };
const NOME_POR_CODIGO = { 'DCSC-00019': 'Brusque (rede DCSC)', 'PADKND': 'Blumenau (AlertaBlu)', 'DCSC-00013': 'Rio do Sul (rede DCSC)' };

// Rede estadual (Secretaria de Defesa Civil de SC) — API GraphQL do portal monitoramento.defesacivil.sc.gov.br
const SDC_SITE = 'https://monitoramento.defesacivil.sc.gov.br';
const SDC_GQL = SDC_SITE + '/graphql';
const SDC_CONSULTAS = path.join(DIR, 'consultas-sdcsc.json');
// Vidal Ramos e Botuverá não têm cota oficial publicada (nem a Defesa Civil de SC, nem a de Itajaí/Brusque, nem a EPAGRI).
// As cotas abaixo são derivadas das oficiais de Brusque (3,5 / 5,0 / 6,0 m) pelas cheias medidas entre os pontos
// (acervo-cheias.json, set–nov/2026): Brusque = 1,23 × Botuverá − 2,46 (14 cheias, R² 0,95) e
// Botuverá = 1,63 × Vidal Ramos − 0,85 (11 cheias, R² 0,74). Ou seja: o nível que, rio acima, costuma levar Brusque a cada cota.
// sensores de nível da bacia que não vêm pelo portal de Itajaí
const SDC_NIVEL = {
  // Brusque também vem pelo portal de Itajaí (mesma régua), mas lá a leitura parou em 07/12/2026: fica a mais recente das duas
  'DCSC-00019': { nome: 'Brusque (rede DCSC)', rio: 'Rio Itajaí-Mirim', municipio: 'Brusque', cotas: { atencao: 3.5, alerta: 5, emergencia: 6 }, cotasEstimadas: false },
  'DCSC-00024': { nome: 'Vidal Ramos (SDC-SC)', rio: 'Rio Itajaí-Mirim', municipio: 'Vidal Ramos', cotas: { atencao: 3.5, alerta: 4.25, emergencia: 4.75 }, cotasEstimadas: true },
  'DCSC-00018': { nome: 'Botuverá 1 (SDC-SC)', rio: 'Rio Itajaí-Mirim', municipio: 'Botuverá', cotas: { atencao: 4.9, alerta: 6.1, emergencia: 6.9 }, cotasEstimadas: true },
  'DCSC-00027': { nome: 'Botuverá 2 (SDC-SC)', rio: 'Rio Itajaí-Mirim', municipio: 'Botuverá', cotas: {}, cotasEstimadas: true },
  'DCSC-00029': { nome: 'Guabiruba (SDC-SC)', rio: 'Rio Guabiruba', municipio: 'Guabiruba', cotas: {}, cotasEstimadas: true },
  'DCSC-00005': { nome: 'Gaspar (SDC-SC)', rio: 'Rio Itajaí-Açu', municipio: 'Gaspar', cotas: {}, cotasEstimadas: true },
  'DCSC-00030': { nome: 'Ilhota (SDC-SC)', rio: 'Rio Itajaí-Açu', municipio: 'Ilhota', cotas: {}, cotasEstimadas: true },
};
const BACIAS_SDC = /Itaja|Cambori/i;
// Demais sensores de nível da bacia do Itajaí na rede estadual: rio ou sub-bacia de cada um.
// Os marcados com (H) e alguns outros informam o nível em altitude (metros acima do mar), não a partir do fundo do rio.
const SDC_RIO = {
  'DCSC-00013': 'Rio Itajaí-Açu', 'DCSC-00032': 'Rio Itajaí-Açu', 'DCSC-00178': 'Rio Itajaí-Açu', 'DCSC-00003': 'Rio Itajaí-Açu',
  'DCSC-00006': 'Rio Itajaí-Açu', 'DCSC-00180': 'Rio Itajaí-Açu', 'DCSC-00026': 'Rio Itajaí-Açu', 'DCSC-00005': 'Rio Itajaí-Açu', 'DCSC-00030': 'Rio Itajaí-Açu',
  'DCSC-00039': 'Rio Itajaí do Sul', 'DCSC-00085': 'Rio Itajaí do Sul', 'DCSC-00008': 'Rio Itajaí do Sul', 'DCSC-00067': 'Rio Itajaí do Sul',
  'DCSC-00016': 'Rio Itajaí do Sul', 'DCSC-00087': 'Rio Itajaí do Sul', 'DCSC-00038': 'Rio Itajaí do Sul',
  'DCSC-00041': 'Rio Itajaí do Oeste', 'DCSC-00171': 'Rio Itajaí do Oeste', 'DCSC-00031': 'Rio Itajaí do Oeste', 'DCSC-00040': 'Rio Itajaí do Oeste',
  'DCSC-00020': 'Rio Itajaí do Norte (Hercílio)', 'DCSC-00021': 'Rio Itajaí do Norte (Hercílio)',
  'DCSC-00004': 'Rio Benedito', 'DCSC-00028': 'Rio Benedito', 'DCSC-00011': 'Rio dos Cedros', 'DCSC-00012': 'Rio dos Cedros',
  'DCSC-00007': 'Rio do Testo', 'DCSC-00062': 'Rio Luiz Alves', 'DCSC-00035': 'Rio Trombudo', 'DCSC-00014': 'Rio Trombudo',
};
const BARRAGENS = { 'DCSC-00038': 'Barragem Sul (Ituporanga)', 'DCSC-00040': 'Barragem Oeste (Taió)' };
const SDC_HIST_EXTRA_MAX = 12;         // estações fora da cadeia que buscam a série completa por coleta
const SDC_HIST_EXTRA_MS = 3 * 3600e3;  // de quanto em quanto tempo cada uma busca de novo
const CEMADEN_URL ='https://resources.cemaden.gov.br/graficos/interativo/getJson2.php?uf=SC';
const CIDADES_BACIA = /VIDAL RAMOS|BOTUVER|GUABIRUBA|BRUSQUE|ITAJA|GASPAR|ILHOTA|PRESIDENTE NEREU|BLUMENAU|NAVEGANTES/;

const decode = s => s.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const log = (...a) => console.log(new Date().toLocaleString('pt-BR'), ...a);

async function get(url, tipo = 'text') {
  const ctl = AbortSignal.timeout(45000);
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctl });
  if (!r.ok) throw new Error(`${r.status} em ${url}`);
  return tipo === 'json' ? r.json() : r.text();
}

async function coletarNiveis() {
  const out = [];
  for (const [mid, mun] of Object.entries(MUNICIPIOS)) {
    const html = await get(PORTAL_ITJ + mid);
    const m = html.match(/data-page="([^"]*)"/);
    if (!m) throw new Error('formato do portal mudou (data-page ausente)');
    const est = JSON.parse(decode(m[1])).props.estacoes || [];
    for (const s of est) {
      if (s.nivel_rio_m == null) continue;
      const c = COORD_FALLBACK[s.codigo] || [s.latitude, s.longitude];
      const nome = NOME_POR_CODIGO[s.codigo] || s.nome;
      const rio = RIO_POR_CODIGO[s.codigo] || (/(A[çc][uú])/i.test(s.nome) ? 'Rio Itajaí-Açu' : /Mirim/i.test(s.nome) ? 'Rio Itajaí-Mirim' : (s.nome.split(' - ')[0]));
      out.push({
        id: s.codigo, nome, rio, municipio: mun, lat: c[0], lon: c[1],
        fonte: s.fonte ? `${s.fonte} (via Defesa Civil de Itajaí)` : 'Defesa Civil de Itajaí',
        nivel: s.nivel_rio_m, hora: s.medido_em,
        cotas: { atencao: s.atencao_m, alerta: s.alerta_m, emergencia: s.emergencia_m },
        tendencia: s.tendencia, situacao_oficial: s.situacao,
        serie12h: (s.serie_12_h || []).map(p => [p.medido_em, p.nivel_rio_m]).filter(p => p[1] != null),
      });
    }
  }
  return out;
}

async function coletarChuva() {
  const j = await get(CEMADEN_URL, 'json');
  const num = v => (v === '-' || v == null || v === '' ? null : +v);
  return j.filter(e => CIDADES_BACIA.test(e.cidade)).map(e => {
    const [d, h] = (e.datahoraUltimovalor || '').split(' ');
    const [dd, mm, yy] = (d || '').split('/');
    const hora = dd ? new Date(`20${yy}-${mm}-${dd}T${h}:00Z`).toISOString() : null; // CEMADEN publica em UTC
    return { id: 'CEM' + e.idestacao, cidade: e.cidade, nome: e.nomeestacao, hora,
      h1: num(e.acc1hr), h3: num(e.acc3hr), h6: num(e.acc6hr), h12: num(e.acc12hr), h24: num(e.acc24hr),
      h48: num(e.acc48hr), h72: num(e.acc72hr), h96: num(e.acc96hr), fonte: 'CEMADEN' };
  });
}

// ---------- Defesa Civil de SC (GraphQL) ----------
let consultas = null;
async function carregarConsultas(forcar = false) {
  if (!forcar && consultas) return consultas;
  if (!forcar) { try { consultas = JSON.parse(await fs.readFile(SDC_CONSULTAS, 'utf8')); return consultas; } catch {} }
  // a API só aceita o texto exato das consultas do site: extrai do código publicado
  const html = await get(SDC_SITE + '/');
  const fila = [...html.matchAll(/\/assets\/[\w-]+\.js/g)].map(m => SDC_SITE + m[0]);
  const vistos = new Set(); const achado = {};
  while (fila.length && !(achado.tags && achado.historic)) {
    const u = fila.shift(); if (vistos.has(u)) continue; vistos.add(u);
    const js = await get(u);
    for (const [k, nome] of [['tags', 'query Tags_data'], ['historic', 'query Historic']]) {
      const i = js.indexOf(nome); if (i >= 0) achado[k] = js.slice(js.lastIndexOf('`', i) + 1, js.indexOf('`', i));
    }
    for (const m of js.matchAll(/import\("\.\/([\w-]+\.js)"\)/g)) fila.push(SDC_SITE + '/assets/' + m[1]);
  }
  if (!achado.tags || !achado.historic) throw new Error('não encontrei as consultas no site da SDC-SC');
  consultas = { _info: 'Consultas copiadas literalmente do site da SDC-SC (atualizado automaticamente).', ...achado };
  await fs.writeFile(SDC_CONSULTAS, JSON.stringify(consultas, null, 1));
  log('consultas SDC-SC atualizadas a partir do site');
  return consultas;
}
async function gql(chave, variables) {
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    const q = (await carregarConsultas(tentativa > 0))[chave];
    // falha de rede ("fetch failed") costuma ser passageira: tenta mais duas vezes antes de desistir
    let r;
    for (let rede = 0; ; rede++) {
      try { r = await fetch(SDC_GQL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': UA }, body: JSON.stringify({ query: q, variables }), signal: AbortSignal.timeout(60000) }); break; }
      catch (e) { if (rede >= 2) throw e; log(`Defesa Civil de SC (${chave}) sem resposta: ${e.message}; tentando de novo em 15 s`); await new Promise(ok => setTimeout(ok, 15000)); }
    }
    const j = await r.json();
    if (j.errors?.some(e => e.extensions?.code === 'QUERY_NOT_ALLOWED') && tentativa === 0) continue;
    if (!j.data) throw new Error(j.errors?.map(e => e.message).join('; ') || 'sem dados');
    return j.data;
  }
}
// horário local de SC (UTC−3, sem horário de verão) <-> ISO
const sdcParaISO = ts => ts ? new Date(ts.replace(/Z$/, '') + '-03:00').toISOString() : null;
const isoParaSdc = ms => new Date(ms - 3 * 3600e3).toISOString().replace('Z', '');
const v = o => o?.value ?? null;
const cidadeSdc = nome => nome.replace(/^SDC-SC\s*/i, '').replace(/\s*\((H|M)\)\s*$/i, '').replace(/\s+\d+$/, '').replace(/\s*-\s*.*$/, '').toUpperCase();

async function coletarSdc() {
  if (process.env.TESTAR_FALHA_SDC) throw new Error('teste de falha');   // TESTAR_FALHA_SDC=1 node coletor.mjs --uma-vez
  const d = await gql('tags', {});
  const est = d.tags_data?.qualle_meteorologia || [];
  const chuva = [], niveis = [];
  for (const s of est) {
    if (!BACIAS_SDC.test(s.position?.bacia || '')) continue;
    const hora = sdcParaISO(s.timestamp);
    const a = s.data?.chuva?.acumulado;
    if (a && v(a.h072) != null) chuva.push({ id: s.codigo, cidade: cidadeSdc(s.name.general), nome: s.name.general, hora,
      lat: s.position.latitude, lon: s.position.longitude,
      h1: v(a.h001), h3: v(a.h003), h6: v(a.h006), h12: v(a.h012), h24: v(a.h024), h48: v(a.h048), h72: v(a.h072), h96: v(a.h096), fonte: 'Defesa Civil SC' });
    if (v(s.data?.rio?.rio_nivel) == null || !/Itaja/i.test(s.position?.bacia || '')) continue;
    const fixo = SDC_NIVEL[s.codigo];
    if (!fixo && Date.now() - Date.parse(hora) > 2 * 86400e3) continue;   // sensor parado há dias
    // nome como a Defesa Civil publica, sem o prefixo; "(H)" = estação hidrológica, mantido para não confundir com a de mesmo nome
    const local = s.name.general.replace(/^SDC-SC\s*/i, '').trim();
    const cidade = local.replace(/\s*\((H|M)\)\s*$/i, '').replace(/\s+\d+$/, '').replace(/\s*-\s*.*$/, '');
    const meta = fixo || { nome: (BARRAGENS[s.codigo] || local) + ' (SDC-SC)', rio: SDC_RIO[s.codigo] || 'Bacia do Itajaí',
      municipio: cidade, cotas: {}, cotasEstimadas: true, extra: true, barragem: !!BARRAGENS[s.codigo] };
    niveis.push({ codigo: s.codigo, meta, hora, nivel: v(s.data.rio.rio_nivel), tend: v(s.data.rio.rio_nivel_tendencia), lat: s.position.latitude, lon: s.position.longitude });
  }
  const out = [];
  // A API aceita 15 consultas por minuto. Os sensores da cadeia do Itajaí-Mirim buscam a série a cada coleta;
  // os demais, no máximo SDC_HIST_EXTRA_MAX por coleta, cada um a cada 3 h. No intervalo, a série deles é
  // montada com a leitura de cada coleta.
  let buscaHist = {}; try { buscaHist = JSON.parse(await fs.readFile(path.join(HIST, '_busca-sdc.json'), 'utf8')); } catch {}
  let extras = 0; const feitas = [Date.now()];   // horários das consultas (a primeira foi a lista de estações)
  const ordem = [...niveis].sort((a, b) => (a.meta.extra ? 1 : 0) - (b.meta.extra ? 1 : 0) || (buscaHist[a.codigo] || 0) - (buscaHist[b.codigo] || 0));
  for (const n of ordem) {
    // série recente (5 em 5 min): 96 h na primeira vez, depois só as últimas 6 h
    // histórico curto (estação nova ou que ficou sem série): busca 96 h; senão, só o que falta (até 6 h)
    let ultimo = null, curto = true;
    try { const h = JSON.parse(await fs.readFile(path.join(HIST, n.codigo + '.json'), 'utf8')); ultimo = h.at(-1)?.[0];
      curto = h.filter(p => Date.parse(p[0]) > Date.now() - 24 * 3600e3).length < 60; } catch {}
    const ini = ultimo && !curto ? Math.max(Date.parse(ultimo) - 3600e3, Date.now() - 6 * 3600e3) : Date.now() - 96 * 3600e3;
    let serie = [];
    const buscar = !n.meta.extra || (extras < SDC_HIST_EXTRA_MAX && Date.now() - (buscaHist[n.codigo] || 0) > SDC_HIST_EXTRA_MS);
    if (buscar) try {
      // no máximo 14 consultas em qualquer janela de 60 s (a API recusa a 16ª)
      while (feitas.filter(t => Date.now() - t < 60e3).length >= 14) await new Promise(r => setTimeout(r, 1000));
      feitas.push(Date.now());
      if (n.meta.extra) extras++;
      const h = await gql('historic', { stationCode: n.codigo, startDate: isoParaSdc(n.meta.extra ? Math.min(ini, Date.now() - 6 * 3600e3) : ini), endDate: isoParaSdc(Date.now()) });
      serie = (h.historic?.items || []).filter(p => p.rio_nivel_arbitrario != null).map(p => [sdcParaISO(p.ts), p.rio_nivel_arbitrario]);
      buscaHist[n.codigo] = Date.now();
    } catch (e) { log(`histórico ${n.codigo} falhou:`, e.message); }
    const tend = n.tend > 0.005 ? 'subindo' : n.tend < -0.005 ? 'descendo' : 'estavel';
    out.push({ id: n.codigo, nome: n.meta.nome, rio: n.meta.rio, municipio: n.meta.municipio, lat: n.lat, lon: n.lon,
      fonte: 'Defesa Civil de SC (rede estadual)', nivel: n.nivel, hora: n.hora,
      cotas: n.meta.cotas, cotasEstimadas: n.meta.cotasEstimadas, tendencia: tend, serie12h: serie,
      ...(n.meta.barragem ? { barragem: true } : {}), ...(n.nivel > 30 ? { referencia: 'altitude' } : {}) });
  }
  await fs.mkdir(HIST, { recursive: true });
  await fs.writeFile(path.join(HIST, '_busca-sdc.json'), JSON.stringify(buscaHist));
  return { niveis: out, chuva };
}

// ---------- Histórico ----------
// Leituras que o sensor manda com erro. O histórico bruto continua guardado; o site e o modelo usam a série limpa.
//  1. valores impossíveis (abaixo de −3 m ou acima de 30 m, exceto nos sensores que medem em altitude);
//  2. quedas bruscas (mais de 0,8 m em até 30 min) que depois voltam ao nível anterior, ou que ficam paradas
//     num mesmo valor: é o sensor fora d'água ou mandando o valor de erro (ex.: DC02 caindo para −1,17 m);
//  3. ponto isolado fora da curva (mais de 0,5 m acima ou abaixo dos dois vizinhos, que concordam entre si).
function limparSerie(h) {
  const T = p => Date.parse(p[0]), vals = h.map(p => p[1]).filter(v => v != null).sort((a, b) => a - b);
  const alt = vals.length && vals[vals.length >> 1] > 30;
  const fora = new Set(), motivo = new Set();
  h.forEach((p, i) => { if (p[1] == null || (!alt && (p[1] < -3 || p[1] > 30))) { fora.add(i); motivo.add('valor impossível'); } });
  const idx = h.map((_, i) => i).filter(i => !fora.has(i));
  let ult = -1;   // última leitura válida
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k]; if (ult < 0) { ult = i; continue; }
    const d = h[i][1] - h[ult][1], dt = (T(h[i]) - T(h[ult])) / 60e3;
    if (d < -0.8 && dt <= 30) {
      const ref = h[ult][1]; let m = k;
      while (m < idx.length && T(h[idx[m]]) - T(h[i]) <= 24 * 3600e3 && h[idx[m]][1] < ref - 0.5) m++;
      const voltou = m < idx.length && h[idx[m]][1] >= ref - 0.5, seg = idx.slice(k, m).map(j => h[j][1]);
      if (voltou || (seg.length >= 3 && Math.max(...seg) - Math.min(...seg) < 0.05)) {
        for (let q = k; q < m; q++) fora.add(idx[q]);
        motivo.add('queda brusca com valor de erro'); k = m - 1; continue;
      }
    }
    const nx = idx[k + 1];
    if (nx != null && Math.abs(d) > 0.5 && Math.abs(h[nx][1] - h[i][1]) > 0.5 && Math.abs(h[nx][1] - h[ult][1]) < 0.3 && dt <= 30 && (T(h[nx]) - T(h[i])) / 60e3 <= 30) {
      fora.add(i); motivo.add('ponto isolado fora da curva'); continue;
    }
    ult = i;
  }
  const corte = Date.now() - 24 * 3600e3;
  return { serie: h.filter((_, i) => !fora.has(i)), removidas24: [...fora].filter(i => T(h[i]) >= corte).length,
    atualInvalida: h.length > 0 && fora.has(h.length - 1), motivo: [...motivo].join(', ') };
}

async function atualizarHistorico(est) {
  await fs.mkdir(HIST, { recursive: true });
  const f = path.join(HIST, est.id.replace(/[^\w-]/g, '_') + '.json');
  let h = [];
  try { h = JSON.parse(await fs.readFile(f, 'utf8')); } catch {}
  const mapa = new Map(h.map(p => [p[0], p[1]]));
  for (const p of est.serie12h) mapa.set(new Date(p[0]).toISOString(), p[1]);
  mapa.set(new Date(est.hora).toISOString(), est.nivel);
  const limite = Date.now() - 60 * 86400e3;
  h = [...mapa.entries()].filter(p => Date.parse(p[0]) >= limite).sort((a, b) => a[0] < b[0] ? -1 : 1);
  await fs.writeFile(f, JSON.stringify(h));
  return h;
}

// ---------- Previsão de chuva (vários modelos + reserva) ----------
// Principal: Open-Meteo com 3 modelos (ECMWF, GFS, ICON) → média e faixa (mín–máx) por hora.
// Reserva: MET Norway (instituto meteorológico da Noruega), se o Open-Meteo falhar.
// Se as duas falharem, o ciclo mantém a última previsão salva.
const PONTOS_CHUVA = [
  ['CAB', -27.45, -49.47], ['VR', -27.39, -49.36], ['BT', -27.20, -49.08],
  ['GB', -27.09, -48.98], ['BQ', -27.10, -48.92], ['IT', -26.95, -48.75],
];
const OM_MARE = 'https://marine-api.open-meteo.com/v1/marine?latitude=-26.91&longitude=-48.60&hourly=sea_level_height_msl&past_days=3&forecast_days=4&timezone=GMT';
const MODELOS = [['ecmwf_ifs025', 'ECMWF'], ['gfs_seamless', 'GFS'], ['icon_seamless', 'ICON']];
const CAMADAS_SOLO = ['soil_moisture_3_to_9cm', 'soil_moisture_9_to_27cm', 'soil_moisture_27_to_81cm'];   // umidade do solo (ver modelo.js)
const r1 = x => x == null ? null : Math.round(x * 10) / 10;
async function previsaoOpenMeteo() {
  if (process.env.TESTAR_RESERVA) throw new Error('teste da reserva');   // TESTAR_RESERVA=1 node coletor.mjs --uma-vez
  const lat = PONTOS_CHUVA.map(p => p[1]).join(','), lon = PONTOS_CHUVA.map(p => p[2]).join(',');
  const base = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&past_days=3&forecast_days=4&timezone=GMT`;
  let j = await get(`${base}&hourly=precipitation&models=${MODELOS.map(m => m[0]).join(',')}`, 'json'); if (!Array.isArray(j)) j = [j];
  // chance de chuva e umidade do solo (melhor modelo do Open-Meteo); a umidade usada é a do início da janela (72 h ou mais atrás)
  let pr = null; try { pr = await get(`${base}&hourly=precipitation_probability,${CAMADAS_SOLO.join(',')}`, 'json'); if (!Array.isArray(pr)) pr = [pr]; } catch {}
  const times = j[0].hourly.time, pontos = {}; const usados = new Set();
  PONTOS_CHUVA.forEach(([id], i) => {
    const h = j[i].hourly, series = MODELOS.map(([k, nome]) => [nome, h['precipitation_' + k]]).filter(([, s]) => s && s.some(x => x != null));
    series.forEach(([n]) => usados.add(n));
    const media = [], min = [], max = [];
    for (let t = 0; t < times.length; t++) {
      const vs = series.map(([, s]) => s[t]).filter(x => x != null);
      media.push(vs.length ? r1(vs.reduce((a, b) => a + b, 0) / vs.length) : null); min.push(vs.length ? r1(Math.min(...vs)) : null); max.push(vs.length ? r1(Math.max(...vs)) : null);
    }
    const hs = pr?.[i]?.hourly, iS = hs?.time?.indexOf(times[0]) ?? -1;
    const camadas = k => k >= 0 ? Object.fromEntries(CAMADAS_SOLO.map(c => [c, hs[c]?.[k] ?? null])) : null;
    const iA = hs?.time ? hs.time.findLastIndex(t => Date.parse(t + 'Z') <= Date.now()) : -1;
    // solo: no início da janela (usado pelo modelo); soloAgora: na última hora (mostrado no site)
    pontos[id] = { media, min, max, prob: hs?.precipitation_probability || null, solo: camadas(iS), soloAgora: camadas(iA) };
  });
  if (!usados.size) throw new Error('Open-Meteo sem dados de modelos');
  return { fonte: 'Open-Meteo', modelos: [...usados], t0: times[0] + ':00Z', n: times.length, pontos };
}
async function previsaoMetNorway() {
  const ini = Math.floor(Date.now() / 3600e3) - 72, n = 72 + 96, pontos = {};
  for (const [id, lat, lon] of PONTOS_CHUVA) {
    const j = await get(`https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${lat}&lon=${lon}`, 'json');
    const s = new Array(n).fill(null); for (let k = 0; k < 72; k++) s[k] = 0;   // passado: o site usa a chuva medida
    for (const t of j.properties.timeseries) {
      const k = Math.floor(Date.parse(t.time) / 3600e3) - ini; if (k < 0 || k >= n) continue;
      const a1 = t.data.next_1_hours?.details?.precipitation_amount, a6 = t.data.next_6_hours?.details?.precipitation_amount;
      if (a1 != null) s[k] = a1;
      else if (a6 != null) for (let q = 0; q < 6 && k + q < n; q++) if (s[k + q] == null) s[k + q] = r1(a6 / 6);
    }
    pontos[id] = { media: s, min: s, max: s, prob: null };
  }
  return { fonte: 'MET Norway (reserva)', modelos: ['MET Norway'], t0: new Date(ini * 3600e3).toISOString(), n, pontos };
}
async function coletarPrevisao(falhas) {
  // 429 = limite de consultas por IP; as máquinas do GitHub são compartilhadas, então às vezes ele aparece. Tenta de novo uma vez antes da reserva.
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    try { return { gerado: new Date().toISOString(), ...(await previsaoOpenMeteo()) }; }
    catch (e) {
      if (tentativa === 0 && /^429 /.test(e.message)) { await new Promise(r => setTimeout(r, 30000)); continue; }
      falhas.push('previsão Open-Meteo: ' + e.message.replace(/ em https?:\/\/\S+/, '')); break;
    }
  }
  try { return { gerado: new Date().toISOString(), ...(await previsaoMetNorway()) }; }
  catch (e) { falhas.push('previsão MET Norway: ' + e.message); }
  return null;
}

// ---------- Tempo de deslocamento da cheia ----------
// Para cada trecho (montante → jusante) procura picos de cheia no histórico de montante e mede
// quantas horas depois o pico chega a jusante. Os eventos ficam em dados/propagacao.json
// e nunca expiram, então a estimativa melhora a cada cheia registrada.
const TRECHOS = [
  // [id no portal, sensor montante, sensor jusante, subida mínima montante (m), jusante tem maré]
  ['BT', 'DCSC-00024', 'DCSC-00018', 0.5, false],  // Vidal Ramos → Botuverá
  ['BQ', 'DCSC-00018', 'DCSC-00019', 0.5, false],  // Botuverá → Brusque
  ['LM', 'DCSC-00019', 'DC10', 0.5, false],        // Brusque → Limoeiro
  ['IC', 'DC10', 'DC03', 0.4, true],               // Limoeiro → canal retificado
];
const PROP = path.join(DADOS, 'propagacao.json');
// cheias passadas medidas em fontes públicas (ANA, SEMASA, Defesa Civil de SC): ver acervo-cheias.mjs
const ACERVO = path.join(DIR, 'acervo-cheias.json');
function porHora(h) {
  const m = new Map();
  for (const [t, val] of h || []) { if (val == null) continue; const k = Math.floor(Date.parse(t) / 3600e3); const a = m.get(k) || [0, 0]; a[0] += val; a[1]++; m.set(k, a); }
  const s = new Map(); for (const [k, [a, n]] of m) s.set(k, a / n); return s;
}
// média móvel centrada de 13 h (um ciclo de maré), para tirar a oscilação da maré
function semMare(s) {
  const o = new Map();
  for (const k of s.keys()) { let a = 0, n = 0; for (let j = k - 6; j <= k + 6; j++) if (s.has(j)) { a += s.get(j); n++; } if (n >= 9) o.set(k, a / n); }
  return o;
}
function picos(up, minSubida) {
  const ks = [...up.keys()].sort((a, b) => a - b); if (!ks.length) return [];
  const fim = ks.at(-1), out = [];
  for (const t of ks) {
    if (t + 12 > fim) break;   // pico ainda não terminou
    const v = up.get(t); let ok = true, min = v;
    for (let j = t - 24; j <= t + 12 && ok; j++) { const x = up.get(j); if (x == null || j === t) continue;
      if ((j < t && j >= t - 12 && x >= v) || (j > t && x > v)) ok = false; if (j < t) min = Math.min(min, x); }
    if (ok && v - min >= minSubida) out.push({ t, subida: v - min });
  }
  return out;
}
async function calcularPropagacao(historicos) {
  let salvo = {}; try { salvo = JSON.parse(await fs.readFile(PROP, 'utf8')); } catch {}
  let acervo = {}; try { acervo = JSON.parse(await fs.readFile(ACERVO, 'utf8')).trechos || {}; } catch {}
  const res = {};
  for (const [id, de, para, minSubida, mare] of TRECHOS) {
    const ev = new Map((salvo[id] || []).map(e => [e.pico, e]));
    const up = porHora(historicos[de]); let dn = porHora(historicos[para]); if (mare) dn = semMare(dn);
    const fimDn = Math.max(-Infinity, ...dn.keys());
    for (const p of picos(up, minSubida)) {
      if (p.t + 30 > fimDn) continue;   // espera a cheia chegar a jusante
      let best = null, min = Infinity;
      for (let j = p.t - 12; j <= p.t + 30; j++) { const x = dn.get(j); if (x == null) continue; if (j <= p.t) min = Math.min(min, x); if (j >= p.t && (!best || x > best.v)) best = { j, v: x }; }
      if (!best || best.j >= p.t + 30 || !isFinite(min) || best.v - min < 0.15) continue;  // sem resposta clara a jusante
      const pico = new Date(p.t * 3600e3).toISOString();
      ev.set(pico, { pico, horas: best.j - p.t, subidaMontante: +p.subida.toFixed(2), subidaJusante: +(best.v - min).toFixed(2) });
    }
    // soma as cheias do acervo que ainda não estão na lista (a mesma cheia pode aparecer com poucas horas de diferença)
    for (const e of acervo[id]?.eventos || [])
      if (![...ev.keys()].some(k => Math.abs(Date.parse(k) - Date.parse(e.pico)) <= 12 * 3600e3)) ev.set(e.pico, e);
    const lista = [...ev.values()].sort((a, b) => a.pico < b.pico ? -1 : 1);
    salvo[id] = lista;
    const hs = lista.map(e => e.horas).sort((a, b) => a - b);
    res[id] = { de, para, eventos: lista.slice(-10), n: hs.length, mediana: hs.length ? hs[Math.floor((hs.length - 1) / 2)] : null };
  }
  // trechos longos do acervo (ex.: Brusque → canal): o modelo usa para ajustar os trechos sem cheia medida
  for (const [id, t] of Object.entries(acervo)) if (id.includes('>'))
    res[id] = { de: t.de, para: t.para, nome: t.nome, trechos: t.trechos, eventos: t.eventos.slice(-10), n: t.n, mediana: t.mediana };
  await fs.writeFile(PROP, JSON.stringify(salvo));
  return res;
}

// ---------- Previsão do nível e acerto ----------
// O coletor roda o mesmo modelo do site (modelo.js) a cada coleta e guarda a previsão de 3 em 3 h
// em dados/previsoes.json (20 dias). Depois compara com o que os sensores mediram:
//  - erro médio por antecedência (+6, +12, +24, +48 h) em cada ponto;
//  - em cada cheia, o pico previsto 6, 12 e 24 h antes contra o pico medido (dados/acerto.json, não expira).
const PREVS = path.join(DADOS, 'previsoes.json');
const ACERTO = path.join(DADOS, 'acerto.json');
const ESTACOES_MODELO = { VR: 'DCSC-00024', BT: 'DCSC-00018', BQ: 'DCSC-00019', LM: 'DC10', IC: 'DC03' };
async function rodarModelo(saida) {
  const src = await fs.readFile(path.join(DIR, 'modelo.js'), 'utf8');
  const ctx = vm.createContext({ console, structuredClone, __in: saida });
  vm.runInContext(src + `
    setLive(__in); rainFromPrevisao(__in.previsao); if (__in.mare) tideFromMarine(__in.mare);
    applyObsRain(); runModel();
    globalThis.__out = { t: rain.times[rain.i0].toISOString(),
      v: Object.fromEntries(CH.map(s => [s.id, model[s.id].slice(rain.i0, rain.i0 + 73).map(x => Math.round(x * 100))])) };`, ctx);
  return ctx.__out;
}
async function guardarPrevisao(saida) {
  let lista = []; try { lista = JSON.parse(await fs.readFile(PREVS, 'utf8')); } catch {}
  const p = await rodarModelo(saida);
  if (!lista.length || Date.parse(p.t) - Date.parse(lista.at(-1).t) >= 3 * 3600e3) lista.push(p);
  const limite = Date.now() - 20 * 86400e3;
  lista = lista.filter(x => Date.parse(x.t) >= limite);
  await fs.writeFile(PREVS, JSON.stringify(lista));
  return lista;
}
async function avaliarAcerto(lista, historicos) {
  let salvo = { eventos: [] }; try { salvo = JSON.parse(await fs.readFile(ACERTO, 'utf8')); } catch {}
  const ev = new Map(salvo.eventos.map(e => [e.est + e.pico + e.antecedencia, e]));
  const porEst = {}, H = 3600e3;
  for (const [id, sid] of Object.entries(ESTACOES_MODELO)) {
    const obs = porHora(historicos[sid]); if (!obs.size) continue;
    // erro por antecedência (últimos 14 dias)
    const r = {};
    for (const L of [6, 12, 24, 48]) {
      const erros = [];
      for (const p of lista) {
        const t = Date.parse(p.t) / H; if (t < Date.now() / H - 14 * 24) continue;
        const o = obs.get(t + L), f = p.v[id]?.[L];
        if (o != null && f != null) erros.push(f / 100 - o);
      }
      r[L] = { n: erros.length, mae: erros.length ? Math.round(erros.reduce((a, b) => a + Math.abs(b), 0) / erros.length * 100) : null,
        vies: erros.length ? Math.round(erros.reduce((a, b) => a + b, 0) / erros.length * 100) : null };
    }
    porEst[id] = r;
    // picos de cheia: compara o pico previsto antes com o medido
    const mare = id === 'IC', serie = mare ? semMare(obs) : obs;
    for (const pk of picos(serie, mare ? 0.3 : 0.5)) {
      let ov = -Infinity, ot = pk.t;   // valor medido no pico (no canal, o máximo real perto do pico suavizado)
      for (let j = pk.t - (mare ? 6 : 0); j <= pk.t + (mare ? 6 : 0); j++) { const x = obs.get(j); if (x != null && x > ov) { ov = x; ot = j; } }
      for (const A of [6, 12, 24]) {
        const snap = [...lista].reverse().find(p => { const t = Date.parse(p.t) / H; return t <= ot - A && t >= ot - A - 3; });
        if (!snap) continue;
        const t0 = Date.parse(snap.t) / H, v = snap.v[id]; if (!v) continue;
        let bi = -1; for (let k = Math.max(0, ot - 12 - t0); k <= Math.min(72, ot + 12 - t0); k++) if (bi < 0 || v[k] > v[bi]) bi = k;
        if (bi < 0) continue;
        const pico = new Date(ot * H).toISOString();
        ev.set(id + pico + A, { est: id, pico, antecedencia: A, medido: +ov.toFixed(2), previsto: v[bi] / 100,
          horaPrevista: new Date((t0 + bi) * H).toISOString(), erroCm: Math.round(v[bi] - ov * 100), erroH: t0 + bi - ot, subida: +pk.subida.toFixed(2) });
      }
    }
  }
  salvo.eventos = [...ev.values()].sort((a, b) => a.pico < b.pico ? -1 : 1);
  await fs.writeFile(ACERTO, JSON.stringify(salvo));
  return { desde: lista[0]?.t || null, previsoes: lista.length, porEstacao: porEst, eventos: salvo.eventos.slice(-24) };
}

// ---------- Resumo e dados abertos ----------
// resumo.json: arquivo pequeno (níveis e situação) para a página de emergência e para quem quiser consumir os dados.
// abertos/: histórico de cada sensor em CSV e JSON (fica fora do ramo "dados", é gerado a cada coleta).
function situacao(e) {
  const c = e.cotas || {}; if (c.atencao == null || e.nivel == null) return 'sem cota';
  return e.nivel >= c.emergencia ? 'emergência' : e.nivel >= c.alerta ? 'alerta' : e.nivel >= c.atencao ? 'atenção' : 'normal';
}
// ---------- Arquivo permanente ----------
// O histórico de dados/historico guarda 60 dias. Para calibrar o modelo no futuro, o arquivo guarda tudo, para sempre,
// em um arquivo por mês (dados/arquivo/):
//  - nivel-AAAA-MM.json: { sensor: [[hora, nível], …] }, uma leitura bruta a cada 15 min (sem a limpeza de erros,
//    para poder refazer a limpeza depois);
//  - chuva-AAAA-MM.json: { pluviômetro: { nome, cidade, lat, lon, fonte, h: [[hora, chuva 1 h, chuva 24 h], …] } },
//    a última leitura de cada hora. A CEMADEN e a Defesa Civil não deixam buscar a chuva medida no passado.
const ARQ = path.join(DADOS, 'arquivo');
const mesDe = t => new Date(t).toISOString().slice(0, 7);
async function lerArq(nome) { try { return JSON.parse(await fs.readFile(path.join(ARQ, nome), 'utf8')); } catch { return {}; } }
async function arquivar(saida, brutos) {
  await fs.mkdir(ARQ, { recursive: true });
  const porMes = {};   // mês → { nivel: {id: [...]}, chuva: {id: {...}} }
  const mes = t => (porMes[mesDe(t)] ??= { nivel: {}, chuva: {} });
  for (const [id, h] of Object.entries(brutos)) {
    const q = new Map(); for (const p of h) if (p[1] != null && Date.parse(p[0]) > Date.now() - 6 * 3600e3) q.set(Math.floor(Date.parse(p[0]) / 9e5), p);
    for (const p of q.values()) (mes(p[0]).nivel[id] ??= []).push([new Date(p[0]).toISOString(), p[1]]);
  }
  for (const g of saida.chuva || []) {
    if (!g.hora || (g.h1 == null && g.h24 == null)) continue;
    const c = (mes(g.hora).chuva[g.id] ??= { nome: g.nome, cidade: g.cidade, lat: g.lat ?? null, lon: g.lon ?? null, fonte: g.fonte, h: [] });
    c.h.push([new Date(g.hora).toISOString(), g.h1 ?? null, g.h24 ?? null]);
  }
  for (const [m, novo] of Object.entries(porMes)) {
    const nv = await lerArq(`nivel-${m}.json`);
    for (const [id, l] of Object.entries(novo.nivel)) {
      const q = new Map((nv[id] || []).map(p => [Math.floor(Date.parse(p[0]) / 9e5), p]));
      for (const p of l) q.set(Math.floor(Date.parse(p[0]) / 9e5), p);
      nv[id] = [...q.values()].sort((a, b) => a[0] < b[0] ? -1 : 1);
    }
    await fs.writeFile(path.join(ARQ, `nivel-${m}.json`), JSON.stringify(nv));
    const ch = await lerArq(`chuva-${m}.json`);
    for (const [id, c] of Object.entries(novo.chuva)) {
      const v = (ch[id] ??= { ...c, h: [] }); Object.assign(v, { ...c, h: v.h });
      const q = new Map(v.h.map(p => [Math.floor(Date.parse(p[0]) / 3600e3), p]));   // a última leitura de cada hora
      for (const p of c.h) q.set(Math.floor(Date.parse(p[0]) / 3600e3), p);
      v.h = [...q.values()].sort((a, b) => a[0] < b[0] ? -1 : 1);
    }
    await fs.writeFile(path.join(ARQ, `chuva-${m}.json`), JSON.stringify(ch));
  }
}

async function gravarResumoEAbertos(saida, historicos) {
  const estacoes = saida.estacoes.map(e => ({ id: e.id, nome: e.nome, rio: e.rio, municipio: e.municipio, lat: e.lat, lon: e.lon,
    nivel_m: e.nivel, hora: e.hora, tendencia: e.tendencia || null, situacao: situacao(e),
    cotas_m: e.cotas, cotas_estimadas: !!e.cotasEstimadas, fonte: e.fonte }));
  await fs.writeFile(path.join(DADOS, 'resumo.json'), JSON.stringify({ gerado: saida.gerado, aviso: 'Dados públicos, coletados automaticamente. A fonte oficial de alertas é a Defesa Civil (199).', oficial: saida.aviso || null,
    inmet: saida.inmet ? { consultado: saida.inmet.consultado, avisos: saida.inmet.avisos.map(({ instrucoes, ...a }) => a) } : null, estacoes }));
  const AB = path.join(DADOS, 'abertos'), AH = path.join(AB, 'historico');
  await fs.mkdir(AH, { recursive: true });
  await fs.writeFile(path.join(DADOS, '.gitignore'), 'abertos/\n');
  const indice = [];
  for (const e of estacoes) {
    const h = historicos[e.id]; if (!h?.length) continue;
    const arq = e.id.replace(/[^\w-]/g, '_');
    await fs.writeFile(path.join(AH, arq + '.csv'), 'data_hora_utc,nivel_m\n' + h.map(p => `${p[0]},${p[1]}`).join('\n') + '\n');
    await fs.writeFile(path.join(AH, arq + '.json'), JSON.stringify(h));
    indice.push({ ...e, leituras: h.length, desde: h[0][0], ate: h.at(-1)[0], csv: `historico/${arq}.csv`, json: `historico/${arq}.json` });
  }
  await fs.writeFile(path.join(AB, 'estacoes.json'), JSON.stringify({ gerado: saida.gerado,
    descricao: 'Nível dos rios da bacia do Itajaí-Mirim e do baixo Itajaí-Açu. Horários em UTC. Até 60 dias por sensor.',
    fontes: 'Defesa Civil de Itajaí, Defesa Civil de SC, AlertaBlu', estacoes: indice }, null, 1));
  for (const f of ['propagacao.json', 'acerto.json']) { try { await fs.copyFile(path.join(DADOS, f), path.join(AB, f)); } catch {} }
}

// ---------- SEMASA: água bruta na captação do Itajaí-Mirim (turbidez, cloreto e nível) ----------
// A página publica dois vetores em JavaScript com as leituras horárias dos últimos ~2 dias.
// Não tem CORS, por isso o coletor busca e publica no atual.json.
const SEMASA_URL = 'https://semasaitajai.com.br/qualidade/agua-bruta';
// ---------- Defesa Civil de Itajaí: aviso oficial, marégrafo e pluviômetros ----------
// Além dos níveis (coletarNiveis), o portal publica:
//  - situação atual (boletim do dia) e alerta ativo, pela API /api/v1;
//  - marégrafo de Cabeçudas (MRG01): nível do mar medido a cada 10 min, a maré astronômica prevista e as cotas;
//  - chuva medida nas estações DC00–DC11.
const ITJ = 'https://monitoramento.defesacivil.itajai.sc.gov.br';
const paginaItj = async secao => { const m = (await get(`${ITJ}/monitoramento/${secao}?municipio_id=1`)).match(/data-page="([^"]*)"/);
  if (!m) throw new Error('formato do portal mudou (data-page ausente)'); return JSON.parse(decode(m[1])).props; };
async function coletarAvisoItajai() {
  const api = async p => { const r = await fetch(ITJ + p, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(p + ' HTTP ' + r.status); return (await r.json()).data ?? null; };
  const [situacao, alerta] = await Promise.all([api('/api/v1/situacao-atual'), api('/api/v1/alertas/ativo')]);
  return { situacao, alerta, consultado: new Date().toISOString() };
}
// ---------- INMET: avisos meteorológicos ativos (hoje e próximos dias) ----------
// A API não tem CORS, por isso o coletor busca e publica só os avisos que pegam as bacias monitoradas.
// Municípios das bacias do Itajaí-Mirim e do Itajaí-Açu (com o Alto Vale, que forma o Itajaí-Açu) onde o portal tem estação,
// e Navegantes, na foz. Fora: o litoral que não drena para o Itajaí (Penha, Camboriú, Balneário Camboriú). Códigos do IBGE.
const INMET_AVISOS = 'https://apiprevmet3.inmet.gov.br/avisos/ativos';
const REGIAO_IBGE = { 4200200: 'Agrolândia', 4200309: 'Agronômica', 4200705: 'Alfredo Wagner', 4201257: 'Apiúna', 4201703: 'Ascurra', 4201802: 'Atalanta',
  4201901: 'Aurora', 4202206: 'Benedito Novo', 4202404: 'Blumenau', 4202701: 'Botuverá', 4202909: 'Brusque',
  4205159: 'Doutor Pedrinho', 4205902: 'Gaspar', 4206306: 'Guabiruba', 4206900: 'Ibirama', 4207106: 'Ilhota', 4207502: 'Indaial', 4208203: 'Itajaí',
  4208500: 'Ituporanga', 4209151: 'José Boiteux', 4209508: 'Laurentino', 4209904: 'Lontras', 4210001: 'Luiz Alves', 4210852: 'Mirim Doce', 4211306: 'Navegantes',
  4212700: 'Petrolândia', 4213203: 'Pomerode', 4213708: 'Pouso Redondo', 4214003: 'Presidente Getúlio', 4214102: 'Presidente Nereu',
  4214508: 'Rio do Campo', 4214607: 'Rio do Oeste', 4214805: 'Rio do Sul', 4214706: 'Rio dos Cedros', 4215307: 'Salete', 4215679: 'Santa Terezinha',
  4217808: 'Taió', 4218202: 'Timbó', 4218608: 'Trombudo Central', 4219200: 'Vidal Ramos' };
const INMET_GRAU = { 'Perigo Potencial': 1, 'Perigo': 2, 'Grande Perigo': 3 };
async function coletarInmet() {
  const j = await get(INMET_AVISOS, 'json');
  if (!Array.isArray(j?.hoje) || !Array.isArray(j?.futuro)) throw new Error('formato da API mudou');
  const iso = s => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s || '') ? s.replace(' ', 'T') + ':00-03:00' : null;   // horário de Brasília
  const txt = v => (Array.isArray(v) ? v : v ? [v] : []).map(x => String(x).trim()).filter(Boolean).slice(0, 12);
  const avisos = [];
  for (const a of [...j.hoje, ...j.futuro]) {
    if (a.encerrado) continue;
    const g = new Set(String(a.geocodes || '').split(',').map(x => x.trim()));
    const mun = Object.entries(REGIAO_IBGE).filter(([c]) => g.has(c)).map(([, n]) => n);
    if (!mun.length) continue;
    avisos.push({ id: a.id_aviso ?? a.id, tipo: String(a.descricao || 'Aviso').slice(0, 80), severidade: String(a.severidade || '').slice(0, 40),
      grau: INMET_GRAU[a.severidade] || 1, cor: /^#[0-9a-f]{6}$/i.test(a.aviso_cor || '') ? a.aviso_cor : null,
      inicio: iso(a.inicio), fim: iso(a.fim), riscos: txt(a.riscos), instrucoes: txt(a.instrucoes),
      municipios: mun, todaRegiao: mun.length === Object.keys(REGIAO_IBGE).length, alterado: !!a.alterado });
  }
  avisos.sort((a, b) => b.grau - a.grau || Date.parse(a.inicio) - Date.parse(b.inicio));
  return { avisos, consultado: new Date().toISOString() };
}
async function coletarMaregrafo() {
  const g = (await paginaItj('maregrafo')).maregrafo; if (!g?.leituras?.length) throw new Error('marégrafo sem leituras');
  const agora = Date.now();
  return { id: g.id, nome: g.nome, cotas: g.cotas?.dhn || null,
    medido: g.leituras.map(l => [new Date(l.datahora).toISOString(), l.nivel_dhn]).filter(p => p[1] != null),
    previsto: (g.previsoes || []).filter((_, i) => i % 2 === 0).map(p => [new Date(p.datahora).toISOString(), Math.round(p.nivel_dhn * 1000) / 1000])
      .filter(p => Date.parse(p[0]) > agora - 26 * 3600e3 && Date.parse(p[0]) < agora + 48 * 3600e3) };   // a cada 10 min
}
async function coletarChuvaItajai() {
  return ((await paginaItj('chuvas')).estacoes || []).filter(e => e.medido_em && e.chuva_24_h_mm != null).map(e => ({
    id: 'ITJ-' + e.codigo, cidade: 'ITAJAÍ', nome: e.nome, hora: new Date(e.medido_em).toISOString(), lat: e.latitude, lon: e.longitude,
    h1: e.chuva_1_h_mm ?? null, h3: null, h6: e.historico_monitoramento?.[0]?.chuva_6_h_mm ?? null, h12: e.chuva_12_h_mm ?? null,
    h24: e.chuva_24_h_mm, h48: e.chuva_48_h_mm ?? null, h72: null, h96: null, fonte: 'Defesa Civil de Itajaí' }));
}

async function coletarSemasa() {
  const html = await get(SEMASA_URL);
  const vetor = nome => {
    const k = `const ${nome} = `, a = html.indexOf(k); if (a < 0) throw new Error(`vetor ${nome} não encontrado`);
    return JSON.parse(html.slice(a + k.length, html.indexOf('];', a) + 1));
  };
  const corte = Date.now() - 48 * 3600e3, iso = t => new Date(t).toISOString(), num = v => v == null || isNaN(+v) ? null : +v;
  const turb = vetor('turbidez').filter(x => x.dataHora >= corte && num(x.turbidezBruta) != null).map(x => [iso(x.dataHora), num(x.turbidezBruta)]);
  const sal = vetor('salinidade').filter(x => x.dataHoraMedicao >= corte);
  const cloreto = sal.filter(x => num(x.cloretoMontante) != null || num(x.cloretoJusante) != null).map(x => [iso(x.dataHoraMedicao), num(x.cloretoMontante), num(x.cloretoJusante)]);
  const nivel = sal.filter(x => num(x.nivelDigitalMontante) != null).map(x => [iso(x.dataHoraMedicao), num(x.nivelDigitalMontante)]);
  if (!turb.length && !cloreto.length) throw new Error('sem leituras nas últimas 48 h');
  return { turbidez: turb, cloreto, nivel, limiteNTU: 100, limiteCloreto: 250, fonte: SEMASA_URL };
}

// ---------- Ciclo ----------
let ultimo = null;
// guarda, por fonte, a última vez que deu certo (para o painel "Saúde dos dados")
function marcarFonte(saida, nome, erro) {
  const ant = ultimo?.fontes?.[nome] || {};
  saida.fontes[nome] = erro ? { ok: ant.ok || null, erro: String(erro).slice(0, 200), falhaDesde: ant.erro ? ant.falhaDesde || saida.gerado : saida.gerado }
    : { ok: saida.gerado, erro: null };
}
// estações do ciclo anterior (de uma fonte que falhou agora), no formato que a coleta devolve
const DA_SDC = /^Defesa Civil de SC/;
const anteriores = filtro => (ultimo?.estacoes || []).filter(filtro).map(({ serie, qualidade, ...e }) => ({ ...e, serie12h: [] }));
async function ciclo() {
  const saida = { gerado: new Date().toISOString(), estacoes: [], chuva: [], falhas: [], fontes: {} };
  const historicos = {}, brutos = {};
  await fs.mkdir(DADOS, { recursive: true });
  if (!ultimo) { try { ultimo = JSON.parse(await fs.readFile(path.join(DADOS, 'atual.json'), 'utf8')); } catch {} }
  let sdc = { niveis: [], chuva: [] };
  try { sdc = await coletarSdc(); marcarFonte(saida, 'Defesa Civil de SC'); }
  catch (e) { saida.falhas.push('Defesa Civil SC: ' + e.message); marcarFonte(saida, 'Defesa Civil de SC', e.message);
    // a fonte falhou: repete as últimas leituras dela, em vez de sumir com os cards (o site mostra a hora e marca como atrasado)
    sdc = { niveis: anteriores(e => DA_SDC.test(e.fonte || '')), chuva: (ultimo?.chuva || []).filter(c => c.fonte === 'Defesa Civil SC') }; }
  try {
    let est = [];
    try { est = await coletarNiveis(); marcarFonte(saida, 'Defesa Civil de Itajaí'); }
    catch (e) { saida.falhas.push('Defesa Civil Itajaí: ' + e.message); marcarFonte(saida, 'Defesa Civil de Itajaí', e.message);
      est = anteriores(e => !DA_SDC.test(e.fonte || '')); }
    // o mesmo sensor nas duas fontes: fica a leitura mais recente (uma delas pode parar de atualizar)
    for (const n of sdc.niveis) {
      const i = est.findIndex(e => e.id === n.id);
      if (i < 0) est.push(n);
      else if (Date.parse(n.hora) > Date.parse(est[i].hora) + 30 * 60e3) { log(`${n.id}: leitura de Itajaí parada em ${est[i].hora}, usando a da Defesa Civil de SC`); est[i] = n; }
    }
    for (const e of est) {
      const bruto = await atualizarHistorico(e); brutos[e.id] = bruto;
      const L = limparSerie(bruto), h = L.serie;
      historicos[e.id] = h;
      const corte = Date.now() - 96 * 3600e3;
      const { serie12h, ...resto } = e;
      if (L.removidas24) resto.qualidade = { removidas24: L.removidas24, motivo: L.motivo };
      if (L.atualInvalida) {   // a leitura de agora é erro do sensor: mostra a última válida e avisa
        const u = h.at(-1);
        resto.qualidade = { ...resto.qualidade, atualInvalida: true, nivelBruto: e.nivel };
        resto.nivel = u ? u[1] : null; resto.hora = u ? u[0] : e.hora; resto.tendencia = null;
      }
      // para o site basta uma leitura a cada 15 min (o histórico completo fica em dados/historico)
      const porQuarto = new Map(); for (const p of h) if (Date.parse(p[0]) >= corte) porQuarto.set(Math.floor(Date.parse(p[0]) / 9e5), p);
      saida.estacoes.push({ ...resto, serie: [...porQuarto.values()] });
    }
  } catch (e) { saida.falhas.push('níveis: ' + e.message); }
  try { saida.propagacao = await calcularPropagacao(historicos); } catch (e) { log('propagação falhou:', e.message); }
  try { saida.chuva = await coletarChuva(); marcarFonte(saida, 'CEMADEN'); }
  catch (e) { saida.falhas.push('chuva CEMADEN: ' + e.message); marcarFonte(saida, 'CEMADEN', e.message); }
  saida.chuva = saida.chuva.concat(sdc.chuva);
  try { saida.chuva = saida.chuva.concat(await coletarChuvaItajai()); } catch (e) { log('chuva Defesa Civil de Itajaí falhou:', e.message); }
  // se uma fonte falhar, mantém os dados anteriores dela
  if (!saida.estacoes.length && ultimo?.estacoes) saida.estacoes = ultimo.estacoes;
  if (!saida.chuva.length && ultimo?.chuva) saida.chuva = ultimo.chuva;
  const nf = saida.falhas.length;
  saida.previsao = await coletarPrevisao(saida.falhas) || ultimo?.previsao || null;
  marcarFonte(saida, 'Previsão de chuva (Open-Meteo)', saida.falhas.length > nf ? saida.falhas.slice(nf).join('; ') : null);
  try { saida.mare = await get(OM_MARE, 'json'); marcarFonte(saida, 'Maré (Open-Meteo Marine)'); }
  catch (e) { saida.mare = ultimo?.mare || null; marcarFonte(saida, 'Maré (Open-Meteo Marine)', e.message); }
  try { saida.aviso = await coletarAvisoItajai(); marcarFonte(saida, 'Aviso oficial (Defesa Civil de Itajaí)'); }
  catch (e) { saida.aviso = ultimo?.aviso || null; marcarFonte(saida, 'Aviso oficial (Defesa Civil de Itajaí)', e.message); }
  try { saida.inmet = await coletarInmet(); marcarFonte(saida, 'Avisos do INMET'); }
  catch (e) { saida.inmet = ultimo?.inmet || null; marcarFonte(saida, 'Avisos do INMET', e.message); }
  try { saida.maregrafo = await coletarMaregrafo(); marcarFonte(saida, 'Marégrafo de Cabeçudas'); }
  catch (e) { saida.maregrafo = ultimo?.maregrafo || null; marcarFonte(saida, 'Marégrafo de Cabeçudas', e.message); }
  try { saida.semasa = await coletarSemasa(); marcarFonte(saida, 'SEMASA (água bruta)'); }
  catch (e) { saida.semasa = ultimo?.semasa || null; saida.falhas.push('SEMASA: ' + e.message); marcarFonte(saida, 'SEMASA (água bruta)', e.message); }
  if (PREVER_TURBIDEZ) try {
    modeloTurbidez ||= JSON.parse(await fs.readFile(path.join(DIR, 'turbidez-modelo.json'), 'utf8'));
    saida.turbidezPrev = preverAoVivo(modeloTurbidez, { semasa: saida.semasa, previsao: saida.previsao, nivelVR: historicos['DCSC-00024'] });
  } catch (e) { log('previsão de turbidez falhou:', e.message); saida.turbidezPrev = { erro: e.message }; }
  // previsão do nível pelo mesmo modelo do site, e o acerto das previsões anteriores
  try { if (saida.previsao) saida.acerto = await avaliarAcerto(await guardarPrevisao(saida), historicos); }
  catch (e) { log('acerto da previsão falhou:', e.message); saida.acerto = ultimo?.acerto || null; }
  // teste do modelo nos últimos 90 dias (reprocessar.mjs), mostrado no mesmo card do acerto
  try { saida.reprocessamento = JSON.parse(await fs.readFile(path.join(DIR, 'reprocessamento.json'), 'utf8')); } catch {}
  await fs.writeFile(path.join(DADOS, 'atual.json'), JSON.stringify(saida));
  try { await gravarResumoEAbertos(saida, historicos); } catch (e) { log('dados abertos falharam:', e.message); }
  try { await arquivar(saida, brutos); } catch (e) { log('arquivo permanente falhou:', e.message); }
  ultimo = saida;
  log(`coleta: ${saida.estacoes.length} sensores de nível, ${saida.chuva.length} pluviômetros` + (saida.falhas.length ? ` | falhas: ${saida.falhas.join('; ')}` : ''));
}

// ---------- Servidor do portal ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.csv': 'text/csv; charset=utf-8', '.ico': 'image/x-icon' };
const UMA_VEZ = process.argv.includes('--uma-vez');
if (UMA_VEZ) {
  await ciclo();
  const j = JSON.parse(await fs.readFile(path.join(DADOS, 'atual.json'), 'utf8'));
  if (!j.estacoes.length) { log('nenhum sensor coletado'); process.exit(1); }
  process.exit(0);
}

http.createServer(async (req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const f = path.normalize(path.join(DIR, p));
  if (!f.startsWith(DIR) || /coletor|alertas_estado|consultas|\.env/i.test(p) || !existsSync(f)) { res.writeHead(404); return res.end('404'); }
  try {
    const st = await fs.stat(f); if (!st.isFile()) { res.writeHead(404); return res.end('404'); }
    const corpo = await fs.readFile(f), gz = /gzip/.test(req.headers['accept-encoding'] || '') && /.(html|js|json|css|svg)$/.test(f);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', ...(gz ? { 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding' } : {}) });
    res.end(gz ? zlib.gzipSync(corpo) : corpo);
  } catch { res.writeHead(500); res.end(); }
}).listen(PORT, HOST, () => log(`Portal em http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`));

await ciclo().catch(e => log('erro na coleta:', e));
setInterval(() => ciclo().catch(e => log('erro na coleta:', e)), INTERVALO_MS);
