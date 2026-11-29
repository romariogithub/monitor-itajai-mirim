# Monitor Hidrológico · Bacia do Rio Itajaí-Mirim

Portal de monitoramento do Rio Itajaí-Mirim (Vidal Ramos → Botuverá → Brusque → Limoeiro → canal retificado em Itajaí), com influência do Itajaí-Açu e da maré. Usa somente dados públicos, coletados automaticamente.

**A fonte oficial de alertas é a Defesa Civil (199). A previsão deste portal é experimental.**

## Fontes

| Dado | Fonte |
|---|---|
| Nível: Vidal Ramos, Botuverá, Guabiruba, Gaspar, Ilhota | Defesa Civil de SC (rede estadual) |
| Nível: DC01–DC11 em Itajaí, Brusque, Blumenau, Rio do Sul (com cotas oficiais) | Defesa Civil de Itajaí |
| Chuva medida | CEMADEN e Defesa Civil de SC |
| Chuva prevista | Open-Meteo: média dos modelos ECMWF, GFS e ICON, com faixa mín–máx. Reserva: MET Norway |
| Maré modelada | Open-Meteo Marine |
| Turbidez, cloreto e nível da água bruta na captação | SEMASA Itajaí (semasaitajai.com.br, página "Água bruta") |
| Previsão do tempo por ponto | Open-Meteo |
| Radar de chuva (últimas 2 h) | RainViewer |
| Nuvens (satélite) | GOES-East, NASA GIBS |
| Áreas suscetíveis a inundação e setores de risco | Serviço Geológico do Brasil (SGB/CPRM) |
| Traçado dos rios | © OpenStreetMap |

## Como funciona online

O GitHub Actions (`.github/workflows/coletar.yml`) roda `node coletor.mjs --uma-vez` a cada 15 minutos. O histórico dos sensores (até 60 dias) fica no ramo `dados`, e o site é publicado no GitHub Pages. Cada execução agenda a próxima, porque o cron do GitHub é pouco confiável.

As cheias encontradas no histórico ficam guardadas em `dados/propagacao.json`, que não expira. Esse arquivo registra quantas horas o pico leva de um ponto ao próximo, e a previsão usa esses tempos medidos.

O coletor também roda o modelo de previsão (`modelo.js`, o mesmo arquivo que o site usa) e guarda a previsão de 3 em 3 h em `dados/previsoes.json`. Depois compara com o que os sensores mediram: o erro por antecedência e o pico previsto em cada cheia ficam em `dados/acerto.json`, que não expira.

## Páginas e arquivos publicados

- `index.html`: o portal. Pode ser instalado como app (`manifest.webmanifest`, ícones em `icons/`) e abre sem internet com os últimos dados salvos (`sw.js`).
- `emergencia.html`: página leve com telefones, o que fazer em cada situação e o nível dos rios agora.
- `dados/resumo.json`: níveis e situação de cada sensor (arquivo pequeno).
- `dados/atual.json`: tudo o que o portal usa.
- `dados/abertos/`: histórico de cada sensor em CSV e JSON (até 60 dias), além de `estacoes.json`, `propagacao.json` e `acerto.json`.

Primeira configuração no GitHub: **Settings → Pages → Source: GitHub Actions**.

## Rodar no próprio computador

```
node coletor.mjs
```

Depois, abra http://localhost:8000. É preciso ter o Node.js 18 ou mais novo, e nenhuma outra dependência.
