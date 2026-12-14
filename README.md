# Monitor Hidrológico · Bacia do Rio Itajaí-Mirim

Portal de monitoramento do Rio Itajaí-Mirim (Vidal Ramos → Botuverá → Brusque → Limoeiro → canal retificado em Itajaí), com influência do Itajaí-Açu e da maré. Usa somente dados públicos, coletados automaticamente.

**Site: https://mirim.app.br**

Idealizado por **Dennis Mantau**.

**A fonte oficial de alertas é a Defesa Civil (199). A previsão deste portal é experimental.**

## Fontes

| Dado | Fonte |
|---|---|
| Nível: Vidal Ramos, Botuverá, Guabiruba, Gaspar, Ilhota | Defesa Civil de SC (rede estadual) |
| Nível: DC01–DC11 em Itajaí, Brusque, Blumenau, Rio do Sul (com cotas oficiais) | Defesa Civil de Itajaí |
| Cotas de Vidal Ramos e Botuverá (sem cota oficial publicada) | Derivadas das cotas oficiais de Brusque pelas cheias medidas: Botuverá 4,9 / 6,1 / 6,9 m e Vidal Ramos 3,5 / 4,25 / 4,75 m (ver `SDC_NIVEL` em `coletor.mjs`) |
| Chuva medida | CEMADEN e Defesa Civil de SC |
| Chuva prevista | Open-Meteo: média dos modelos ECMWF, GFS e ICON, com faixa mín–máx. Reserva: MET Norway |
| Maré medida e astronômica (marégrafo de Cabeçudas), boletim e alertas oficiais, chuva DC00–DC11 | Defesa Civil de Itajaí |
| Avisos meteorológicos (tempestade, chuvas intensas, vendaval…), só os que pegam municípios das bacias do Itajaí-Mirim e do Itajaí-Açu (lista em `REGIAO_IBGE`, no `coletor.mjs`) | INMET (`apiprevmet3.inmet.gov.br/avisos/ativos`, lida pelo coletor porque a API não libera acesso direto do navegador) |
| Maré modelada (reserva, e usada no modelo) | Open-Meteo Marine |
| Cheias passadas (acervo) | ANA / EPAGRI (Salseiro), SEMASA (captação), Defesa Civil de SC |
| Turbidez, cloreto e nível da água bruta na captação | SEMASA Itajaí (semasaitajai.com.br, página "Água bruta") |
| Previsão do tempo por ponto e chuva prevista em cada estação (próximas 6 h e 24 h, amanhã e depois) | Open-Meteo |
| Mapa de chuva prevista acumulada (próximas 24, 48, 72 e 96 h), no estilo dos mapas do INMET | Open-Meteo: média do ECMWF, GFS e ICON numa grade de 0,1° (~11 km) sobre a bacia, consultada pelo navegador só quando a camada é ligada |
| Radar de chuva (últimas 2 h, desligado até a pessoa ligar) | Defesa Civil de SC: radares de Joinville e Lontras, imagens GeoTIFF lidas direto no navegador. Reserva: RainViewer, que não mostra bem a chuva fraca da região |
| Nuvens (satélite) | GOES-East, NASA GIBS |
| Áreas suscetíveis a inundação e setores de risco | Serviço Geológico do Brasil (SGB/CPRM) |
| Traçado dos rios | © OpenStreetMap |

## Como funciona online

O GitHub Actions (`.github/workflows/coletar.yml`) roda `node coletor.mjs --uma-vez` a cada 15 minutos. O histórico dos sensores (até 60 dias) fica no ramo `dados`, e o site é publicado no GitHub Pages. Cada execução agenda a próxima, porque o cron do GitHub é pouco confiável.

O ramo `dados` também guarda um arquivo permanente em `arquivo/`, que nunca expira. Há um arquivo por mês: `nivel-AAAA-MM.json`, com a leitura bruta de cada sensor a cada 15 min, e `chuva-AAAA-MM.json`, com a chuva de 1 h e de 24 h de cada pluviômetro, de hora em hora. A CEMADEN e a Defesa Civil não deixam buscar a chuva medida no passado, então esse arquivo é a única forma de ter esse histórico para calibrar o modelo.

As cheias encontradas no histórico ficam guardadas em `dados/propagacao.json`, que não expira. Esse arquivo registra quantas horas o pico leva de um ponto ao próximo, e a previsão usa esses tempos medidos.

Para não depender só das cheias que acontecerem daqui em diante, `node acervo-cheias.mjs` monta um acervo de cheias passadas (`acervo-cheias.json`) a partir destas fontes:

- ANA: estação Salseiro, em Vidal Ramos, operada pela EPAGRI, com nível desde 2011;
- SEMASA: nível na captação do canal retificado, de hora em hora desde nov/2022;
- Defesa Civil de SC: últimos 90 dias.

O coletor soma essas cheias às que ele mede. Nos trechos que ainda não têm cheias suficientes, o modelo usa o tempo total medido de Brusque ou de Vidal Ramos até o canal e reparte esse tempo entre os trechos. Rode o script de novo de tempos em tempos para incluir as cheias novas.

`node reprocessar.mjs` testa o modelo nos últimos 90 dias. A cada 3 h do período, refaz a previsão só com o que se sabia naquele momento:

- os níveis medidos até ali;
- a chuva medida até ali nos pluviômetros da Defesa Civil de SC (como no site ao vivo);
- a chuva que o ECMWF, o GFS e o ICON tinham previsto antes (execuções anteriores, Open-Meteo);
- a maré.

Nesse teste, os modelos de tempo subestimaram muito a chuva forte (na cheia de 5/11 previram 26 mm em 48 h, e os pluviômetros mediram de 62 a 92 mm). Por isso o pico das cheias tende a ficar acima da previsão. Os cartões principais mostram também "Com mais chuva: até X m", a previsão com o modelo mais chuvoso em cada hora: nas cheias dos 90 dias, o pico real ficou abaixo desse valor em 37 de 38 previsões feitas 12 e 24 h antes.

Depois compara com o que foi medido e grava o resultado em `reprocessamento.json`. O portal mostra, junto da previsão de cada ponto, a "precisão típica em 24 h": usa este teste até o acerto ao vivo ter 100 previsões avaliadas e, a partir daí, o próprio acerto ao vivo. As funções de busca de séries antigas ficam em `fontes-historicas.mjs`. O teste em si fica em `teste-modelo.mjs`.

`node calibrar.mjs` usa o mesmo teste para procurar os parâmetros de cada ponto (CN e k). Ele ajusta nas semanas pares e confere nas ímpares, e só mostra o resultado: os valores escolhidos são aplicados à mão em `modelo.js`, e só quando melhoram a conferência sem piorar o pico das cheias. Na calibração de nov/2026:

- só Brusque mudou;
- reduzir a chuva prevista diminuía o erro do dia a dia, mas piorava os picos de cheia, por isso ficou de fora.

`node calibrar-solo.mjs` testa, da mesma forma, corrigir o CN pela umidade do solo (Open-Meteo, a mesma série do ERA5), que mostra quanto choveu nas semanas anteriores. No teste de dez/2026 a correção não melhorou a previsão, porque o período inteiro teve solo úmido e os CN já foram calibrados nele. Por isso ela está desligada (`SOLO_FORCA = 0` em `modelo.js`), e o site só mostra a umidade, como informação. Vale refazer o teste depois de um período seco.

O coletor também roda o modelo de previsão (`modelo.js`, o mesmo arquivo que o site usa) e guarda a previsão de 3 em 3 h em `dados/previsoes.json`. Depois compara com o que os sensores mediram: o erro por antecedência e o pico previsto em cada cheia ficam em `dados/acerto.json`, que não expira.

### Previsão de turbidez na captação (experimental)

O gráfico do cartão da turbidez mostra, em linha pontilhada marcada "previsão", uma estimativa para as próximas 48 h (pontos em 6, 12, 24 e 48 h). Ela **não é medição nem informação da SEMASA**: é calculada por este site a partir de:

- a turbidez de agora e como ela vem mudando;
- a chuva na bacia nas últimas 72 h e a chuva prevista;
- a umidade do solo, porque solo encharcado vira mais enxurrada e barro;
- quanto o rio subiu em Vidal Ramos.

O cálculo está em `turbidez.mjs`. É a média de uma regressão linear e de árvores de decisão em sequência, feita sobre o logaritmo da turbidez.

`node turbidez-modelo.mjs` treina e testa o modelo com os dados de hora em hora desde set/2023:

- turbidez: SEMASA;
- chuva e solo: Open-Meteo;
- nível: ANA, estação Salseiro.

O teste ajusta nas semanas pares e confere nas ímpares. O modelo treinado fica em `turbidez-modelo.json`, e vale rodar de novo a cada alguns meses.

No teste de dez/2026, a previsão errou menos que supor que "a turbidez fica igual":

| Antecedência | Erro médio da previsão | Erro médio de "fica igual" |
|---|---|---|
| 6 h | 54 NTU | 64 NTU |
| 12 h | 74 NTU | 101 NTU |
| 24 h | 92 NTU | 138 NTU |
| 48 h | 103 NTU | 179 NTU |

Ela também deu muito menos alarmes falsos de passar de 1.000 NTU. A faixa provável (calculada, mas não mostrada no cartão) contém o valor real em 8 de cada 10 casos.

Limites conhecidos:

- Picos muito altos, acima de 1.000 NTU, com 48 h de antecedência ainda escapam na maioria das vezes.
- O teste usou a chuva que o modelo de tempo previu para aquelas horas, então chuva errada piora a previsão.

**Para tirar do site:** `PREVER_TURBIDEZ = false` em `coletor.mjs` e `MOSTRAR_PREV_TURBIDEZ = false` em `index.html`. Para tirar de vez, apague também `turbidez.mjs`, `turbidez-modelo.mjs`, `turbidez-modelo.json` e o bloco "previsão de turbidez" do `index.html`.

## Páginas e arquivos publicados

- `index.html`: o portal. Pode ser instalado como app (`manifest.webmanifest`, ícones em `icons/`) e abre sem internet com os últimos dados salvos (`sw.js`).
- `emergencia.html`: página leve com telefones, o que fazer em cada situação e o nível dos rios agora.
- `dados/resumo.json`: níveis e situação de cada sensor (arquivo pequeno).
- `dados/atual.json`: tudo o que o portal usa.
- `dados/abertos/`: histórico de cada sensor em CSV e JSON (até 60 dias), além de `estacoes.json`, `propagacao.json` e `acerto.json`.

Primeira configuração no GitHub: **Settings → Pages → Source: GitHub Actions**.

Domínio próprio: **Custom domain** `mirim.app.br`, com **Enforce HTTPS** marcado. O DNS fica no Registro.br, em modo avançado, com estes registros:

- quatro registros A, de `185.199.108.153` a `185.199.111.153`;
- quatro registros AAAA, de `2606:50c0:8000::153` a `2606:50c0:8003::153`;
- um CNAME `www` → `romariogithub.github.io`.

O endereço antigo (`romariogithub.github.io/monitor-itajai-mirim`) redireciona sozinho para o novo. Como a publicação é feita pelo GitHub Actions, o repositório não precisa de arquivo `CNAME`.

## Rodar no próprio computador

```
node coletor.mjs
```

Depois, abra http://localhost:8000. É preciso ter o Node.js 18 ou mais novo, e nenhuma outra dependência.
