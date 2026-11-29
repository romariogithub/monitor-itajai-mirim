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
import { DIR, INICIO_SEMASA, log, anaSerie, semasaSerie, sdcSerie, porHora, semMare, picos, medir, resumo } from './fontes-historicas.mjs';

const SAIDA = path.join(DIR, 'acervo-cheias.json');
const SALSEIRO_ATRASO = 1;   // horas entre o sensor DCSC-00024 e o Salseiro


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
