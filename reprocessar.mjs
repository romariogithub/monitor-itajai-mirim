/**
 * Teste do modelo nos últimos 90 dias ("voltando no tempo"), publicado no portal.
 *
 * A cada 3 h do período, roda o modelo (modelo.js, o mesmo do site) só com o que se sabia naquele momento
 * e compara com o que os sensores mediram. O resultado vai para reprocessamento.json, no mesmo formato
 * do acerto que o coletor calcula ao vivo. Detalhes das fontes em teste-modelo.mjs.
 *
 * Diferenças em relação à previsão ao vivo (por isso o resultado é uma aproximação):
 *  - pluviômetros só da Defesa Civil de SC (os do CEMADEN não têm histórico público);
 *  - sem o represamento pelo Itajaí-Açu no canal (não há histórico dos sensores do Açu em Itajaí);
 *  - Limoeiro (DC10) fica de fora (não há histórico público dele);
 *  - os tempos de deslocamento são os de hoje (acervo de cheias), não os que se conheciam em cada data.
 *
 * Uso: node reprocessar.mjs
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIR, log } from './fontes-historicas.mjs';
import { carregar, rodar, avaliar } from './teste-modelo.mjs';

const D = await carregar();
const lista = rodar(D);
log(lista.length, 'previsões refeitas');
const { porEstacao, eventos } = avaliar(D, lista);
const out = {
  gerado: new Date().toISOString(), desde: lista[0]?.t, ate: lista.at(-1)?.t, previsoes: lista.length, porEstacao, eventos,
  notas: 'Previsões refeitas com o que se sabia em cada momento. Chuva: previsões anteriores do ECMWF, GFS e ICON. Pluviômetros só da Defesa Civil de SC, sem o represamento pelo Itajaí-Açu; no canal, o nível medido é o da captação da SEMASA.',
};
await fs.writeFile(path.join(DIR, 'reprocessamento.json'), JSON.stringify(out));
for (const [id, r] of Object.entries(porEstacao)) log(id.padEnd(3), [6, 12, 24, 48].map(L => `${L}h: ±${r[L].mae} cm (viés ${r[L].vies}, repetir ${r[L].persistencia})`).join(' | '));
log('Gravado em reprocessamento.json');
