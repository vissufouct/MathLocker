# Road Companion V4: relatório de implementação

Data: 30 de Dezembro de 2026. Referência auditada: `78a9318`. Ponto de partida deste trabalho: `7e9e143`.

## Resumo

- O Atlas V4 está integrado: posição, sentido e quilometragem na N1 completa, nos dois sentidos.
- **Nenhum limite de estrada aparece em número**, no sinal ou na voz. O atlas tem 0 placas verificadas.
- Isto substitui o comportamento anterior («100 km/h» sempre visível). O sinal mostra agora «—» e «Limite não confirmado».
- Integração técnica não é validação em estrada. Nada foi testado em viagem real.

## Dados

| Ficheiro | Bytes | SHA-256 |
|---|---:|---|
| Original `N1_Mocambique_Atlas_V4.json` | 35 441 932 | `69bb415d315c132b47163b21ef8bca7e8a068ce8c0e47636528b04f57dc8dfa5` |
| `…_northbound.json` | 17 734 559 | `7e9364cfaca74c7f946f9cd9207161d463faf0e33b61eba8ec5eb7a40d4ced93` |
| `…_southbound.json` | 17 714 334 | `d2b0431db5868911bf2fe73326b2e3d0c8ad063f19f4d7c1bd4d0bfb0b7851f7` |

As duas partes conferem com o manifesto e, juntas, reproduzem o original byte a byte. Os metadados globais são idênticos nas duas e contam uma só vez.

| | Norte | Sul |
|---|---:|---:|
| Extensão | 2 591,046 km | 2 591,281 km |
| Segmentos | 883 | 872 |
| Células | 26 793 | 26 784 |
| Células com número OSM | 3 804 | 3 322 |
| Com número OSM | 361,614 km | 317,421 km |
| Sem número OSM | 2 229,432 km | 2 273,860 km |
| Maior troço seguido sem número | 650,8 km (km 1 509,8 a 2 160,7) | 733,1 km (km 1 083,6 a 1 816,7) |

Os dois sentidos não se somam: são a mesma estrada. Cerca de 205 km por sentido não têm a referência N1 no OSM (N200, N8, N4 ou sem referência) e mantêm a referência original.

Fontes: OSM/Geofabrik `2026-12-29T21:22:51Z` (© OpenStreetMap contributors, ODbL). ANE/MozGIS 2019 e 2020 só como contexto.

## Percurso dos dados

```
data/source/ (2 partes + manifesto, fora do Git)
   │  scripts/build-atlas.mjs: hashes, reconstrução, validação, um sentido de cada vez
   ▼
data/atlas-v4/ (manifest.json + 106 blocos, 2,68 MB)
   │  src/atlas-loader.js: descarga pedida pelo utilizador, SHA-256, troca atómica
   ▼
IndexedDB ──► AtlasIndex: só os blocos próximos e do sentido actual ──► AtlasTracker
                                                                           │
data/evidence/road-evidence.json (vazio) ──► resolveSpeedContext ◄─────────┘
                                                   │
                      sinal, voz, avisos, estado manual, simulação
```

- **Preservado em execução:** coordenadas, velocidades OSM (valor e texto original), etiquetas OSM, endereço da fonte, identificadores e estados.
- **Só no original:** campos ANE por célula, lugares e contexto próximos, `index_1km` e metadados globais. O importador valida-os, mas não os publica, porque as condições de redistribuição da ANE estão por confirmar e a aplicação não os usa.

## Decisões de segurança

1. Só uma prova aprovada, em vigor, do mesmo sentido, troço, veículo e versão do atlas dá um número. Uma marca, uma data ou uma preferência antiga não chegam.
2. Não há valores por omissão. Sem prova, o limite é `null`.
3. A referência OSM aparece numa linha à parte, «não confirmado». Não se diz em voz nem serve para acusar excesso.
4. O máximo legal da categoria gera um aviso próprio, sem número, que não fala do limite da estrada.
5. Onde o atlas não tem valor, as fontes antigas não o preenchem.
6. GPS fraco, posição antiga, salto ou saída da estrada retiram logo o valor e as frases em espera. Voltar a confiar exige 3 posições coerentes. Ao fim de 15 s sem GPS, a posição deixa de valer.
7. Blocos corrompidos ficam de fora: o troço passa a «sem dados».

V3 e N5: mantidos. Na Lindela, o atlas larga a N5 e a aplicação continua com os dados V3, ETA, serviços e praias.

## Alterações por ficheiro

| Ficheiro | Alteração |
|---|---|
| `src/speed-policy.js` | Novo. Única decisão sobre limites, provas, tectos legais e migração de definições. |
| `src/atlas-index.js` | Novo. Índice em grelha e correspondência direccional. |
| `src/atlas-loader.js` | Novo. Descarga, verificação, retoma, reposição e blocos em memória. |
| `scripts/build-atlas.mjs`, `scripts/replay-atlas.mjs` | Novos. Importação e simulação/medição. |
| `data/atlas-v4/`, `data/evidence/` | Novos. Blocos gerados; lista de provas vazia. |
| `src/road-engine.js` | Sem limites por omissão; usa atlas e política. |
| `src/app.js`, `index.html`, `styles.css` | Sinal, painel do atlas, perda de GPS. Removida a opção de voz numérica. |
| `src/storage.js` | Base local v1 para v2, sem apagar dados. |
| `sw.js` | Versão 3.0.0; atlas fora da cache; só limpa caches próprias. |
| `src/speech.js`, `src/simulator.js`, `src/downloader.js` | Frases obsoletas canceladas; textos corrigidos. |

## Testes

`node --test test/*.test.mjs`: **50 passam, 0 falham**. `atlas-v4-real.test.mjs` usa o atlas verdadeiro; `atlas-v4.test.mjs` usa dados sintéticos assinalados. O teste que compara com os ficheiros originais é saltado quando `data/source/` não existe.

Testes antigos alterados: os que exigiam número sempre visível, valor retido com GPS fraco, 60 ou 100 por omissão e voz numérica sem prova. Codificavam a política que este trabalho proíbe. Foram trocados por testes que exigem o contrário, incluindo viagens completas nos dois sentidos e em duas línguas.

### Simulação da N1 completa

`node scripts/replay-atlas.mjs`, Intel Xeon 2,30 GHz, Node 22.24. Geometria real, ruído de GPS simulado, cerca de 117 780 posições por sentido.

| Ruído | Confiante | Sentido errado | Erro p95 | Correspondência p95 | Blocos em memória (máx.) |
|---|---:|---:|---:|---:|---:|
| 0 m | 100 % | 0 | 0 m | 0,004 ms | 3 (181 KB) |
| 5 m | 100 % | 0 | 9,8 m | 0,003 ms | 3 (181 KB) |
| 12 m | 99,1 % | 0 | 23,6 m | 0,004 ms | 5 (314 KB) |

Motor completo entre Maputo e Maxixe: p95 de 0,20 ms (medido com a geometria do GeoJSON auxiliar). A meta era 50 ms, mas num telemóvel; falta medir aí. O erro mede o programa, não a precisão do GPS em estrada.

### Navegador (Chromium, ecrã de telemóvel)

- Actualização da versão publicada: base v1 para v2, definição antiga removida, cache antiga limpa.
- Descarga de Xai-Xai a Maxixe (334 KB) e da N1 completa (2,68 MB).
- Arranque a frio sem rede e viagem em Chidenguele: «—», referência 60 à parte, nenhum limite dito.
- 20 s sem GPS: referência retirada.
- **Ponto em aberto:** com o navegador controlado pelo Playwright, alguns recarregamentos depois de actualizar o service worker ficaram presos, tanto na versão antiga como na nova; a tentativa seguinte funcionou. Sem Playwright, 100 recarregamentos com actualizações repetidas não prenderam. Convém confirmar num telemóvel.

## Por validar

- Telemóvel Android real: velocidade, memória, bateria, voz, ecrã bloqueado, instalação e actualização.
- Viagem real: limiares de distância, rumo e confirmação (`MATCH_DEFAULTS`) são valores iniciais.
- Tectos legais das nove categorias e do recém-habilitado, contra o Código da Estrada em vigor.
- Condições de redistribuição dos dados ANE, se vierem a ser publicados.

## Operação

- **Importar:** pôr as duas partes e o manifesto em `data/source/`, com os nomes do manifesto, e correr `node scripts/build-atlas.mjs`.
- **Nova versão:** actualizar `EXPECTED_V4` com hashes e contagens da entrega. Cada telemóvel volta a descarregar a região escolhida e só depois apaga a versão antiga; não há actualização parcial. As provas têm de ser revistas para a nova versão.
- **Offline:** Dados offline › Atlas da N1 › escolher região › Descarregar. Pode cancelar e retomar.
- **Recuperar:** voltar a descarregar; os blocos íntegros são aproveitados. Se falhar, a versão anterior continua activa.
- **Reverter a aplicação:** reverter o commit e subir a versão da cache em `sw.js`. A versão anterior abre a base local como v1 e não consegue ler a v2, por isso `DB_VERSION` tem de ficar em 2.

## Confirmar uma placa

Formato em `road-evidence.schema.json`. É preciso:

1. Fotografia georreferenciada ou ordem oficial, com data e sentido.
2. Início **e** fim do troço. Uma fotografia só não prova o fim.
3. Veículos abrangidos.
4. Validade, ou data para voltar a confirmar.
5. Revisão humana identificada.

A recolha faz-se por passageiro ou equipa estacionada, nunca pelo condutor em marcha.
