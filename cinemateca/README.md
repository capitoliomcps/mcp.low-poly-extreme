# Cinemateca do Extreme

Cinco filmes, 35 fichas. O acervo investiga como tornar visíveis uma intenção, uma diferença de informação ou uma consequência física. Os estudos são interpretações para experimentar. A aprovação do diretor fica separada. Os textos contêm spoilers.

- [Yojimbo · 1961 · Akira Kurosawa](estudos/yojimbo-1961.md) acompanha a passagem do observador à intervenção, à exposição e ao custo.
- [Metropolis · 2001 · Rintaro](estudos/metropolis-2001.md) acompanha a passagem da escala monumental ao reconhecimento íntimo e à perda.
- [Bastardos Inglórios · 2009 · Quentin Tarantino](estudos/bastardos-inglorios-2009.md) investiga quem entende um sinal, quando o corpo abandona a cortesia e como a sala revela o perigo.
- [Memento · 2000 · Christopher Nolan](estudos/memento-2000.md) separa a ordem dos fatos da ordem de exibição e rastreia quem produziu cada prova.
- [Era uma Vez no Oeste · 1968 · Sergio Leone](estudos/era-uma-vez-no-oeste-1968.md) trabalha a escuta, a duração, a geografia e o futuro de um lugar.
- [Entre andares · aplicação proposta](entre-andares.md) cruza duas fichas e confronta o resultado com a leitura anterior do diretor.

## Por problema de cena

| Pergunta | Rever em Yojimbo | Rever em Metropolis |
|---|---|---|
| Como sugerir perigo antes de explicá-lo? | Y01 · o que os moradores evitam | M01 · para onde todos olham |
| Quem dirige a atenção de uma sala? | Y02 · a reação das testemunhas | M02 · a distância até quem decide |
| Quando a distância vira ação? | Y03 · avanço e recuo | M05 · o espaço claro entre duas figuras |
| Quem assume a iniciativa? | Y04 · a travessia imprevista | M04 · quem possui uma informação |
| Como alguém tenta acalmar outra pessoa? | Y05 · o benefício concreto | M03 · a tentativa de acompanhar |
| O que se ganha quando um gesto volta? | Y06 · uma capacidade preparada | M06 · uma lembrança sob pressão |

## Três perguntas para o próximo ensaio

| Problema | Comparar | O que testar |
|---|---|---|
| Alguém percebeu o sinal? | B05 · o pedido, N04 · a corrida, O03 · a corda | Marcar em separado a informação, o primeiro olhar e o apoio que muda. O receptor precisa poder responder. |
| Como dar duas leituras ao mesmo fato? | B02 · piso, N05 · entrada, O07 · arco | Guardar na história um evento com posições e causas fixas. Em cada passagem anotar o que cada pessoa sabe e qual informação o público acaba de ganhar. |
| Como unir filmagem e extensão digital? | B07 · projeção, N08 · fotografia, O04 · telhado | Escolher um elemento que exista dos dois lados da transição. Registrar altura e eixo da câmera, luz incidente, ambiente sonoro e uma imagem do espaço vazio. Ver a emenda sem som e sem correção de cor. |

**Entre andares, depois da quarta leitura.** O diretor preferiu a versão sem postes, com a falha da luz, o impacto contra as paredes, os dois closes e as palmas abertas em dois tempos. Essa preferência se refere ao conjunto. A [proposta anterior](entre-andares.md) documenta outro estágio. Para estudar o que funcionou, observar o que Rui podia ver quando Lia levantou as mãos (B05), separar o impulso do esforço de recuperar o apoio (N04) e verificar se o som da cabine explica a reação antes do gesto (O03). Uma comparação útil manteria tudo fixo e variaria apenas o momento em que Rui volta a olhar para Lia. A pergunta para o público seria “o que ela tentou fazer e o que mudou nele?”. Esse ensaio ainda não foi realizado.

## Ensaio de atuação sem rosto

Para testar se a intenção chega pelo corpo, reveja primeiro o manequim sem áudio. Pergunte a quem assiste “o que uma pessoa tentou fazer a outra entender?” antes de revelar a intenção. Repita com áudio e compare as versões no mesmo instante. Mantenha a duração e os cortes. Anote diferenças de lente, silhueta, figurino e apoio que também possam influir.

- **Espera** · O01, 00:05:00–00:08:50. Deixe uma tarefa pequena estabelecer um ritmo. Experimente interrompê-la um tempo antes do esperado.
- **Sinal** · B05, 01:28:54–01:29:22. Confira se a forma da mão sugere outro significado, como um polegar levantado. Verifique se o interlocutor podia ver o gesto.
- **Resposta** · Y02, 00:18:18–00:19:30. Observe o que muda em quem recebe a ação. Compare a inclinação da cabeça com a linha dos ombros e o deslocamento do peso.

O ensaio com UAL Pro usou uma extensão local para dirigir as articulações. As fichas oferecem critérios de revisão. A leitura emocional continua a depender de quem assiste.

## Uso pelo assistente

Em um servidor desta revisão, envie a fala original a `plan_low_poly_direction`. Para discutir, use `brief.action="discuss"`. O campo opcional `context.film_studies` traz origem, SHA-256 do estudo Markdown em UTF-8 com LF, intervalo, observação, interpretação, ensaio e risco. Uma busca por termos também inclui `matched`. Nada disso faz parte de `direction`. Uma escolha criativa só entra na tomada se o assistente a formular para o caso atual, respeitando as decisões protegidas e a autorização do diretor.

Exemplos de pedidos para sessões novas

- “Ela tenta acalmá-lo, mas esconde o medo. Como perceber o efeito nele?”
- “Estude a relação entre escala e autoridade em Metropolis.”
- “Quero discutir Y06. A solução do último ato foi preparada?”
- “Bastardos Inglórios, gesto ambíguo e reação do outro.” → B05
- “Quero o mesmo acontecimento em duas linhas do tempo de Memento.” → N05
- “Como usar uma grua em Era uma Vez no Oeste?” → O04

O leitor busca expressões inteiras em português, ignorando acentos e caixa, em `request`, `intent`, `staging`, `cinematography` e `change`. Usa o maior número de palavras das expressões encontradas por filme. Empate favorece a ordem do estudo. O título explícito restringe as fontes e, sozinho, traz a ficha de abertura. Os títulos em inglês também funcionam. Para o título brasileiro de Memento, use “Amnésia” sozinho, “Amnésia (2000)” ou “Amnésia de Nolan”. Para consultar uma ficha específica, cite um código por vez. A seleção é lexical e pode errar a intenção. Se o tema for irrelevante, descarte a sugestão. Para excluir a consulta de forma inequívoca, envie `use_film_studies=false` em cada chamada do ensaio. Perguntas de esclarecimento, abertura, inspeção e exportação não buscam fichas.

Para crescer, acrescente fichas sob títulos de segundo nível no formato dos estudos. Use códigos estáveis e exclusivos, tempos da edição, palavras de busca e os quatro campos editoriais. Registre novos filmes em `_FILMS` de `film_studies.py`, inclua seus controles em `tests/test_film_studies.py` e confira o pacote antes da distribuição. O leitor usa apenas Markdown selecionado pela aplicação. Nenhuma consulta abre o disco de filmes. Outras semelhanças entre cenas, correções e preferências exigem curadoria. Os pesos do modelo permanecem iguais.

## Alcance desta análise

Decodificação integral das primeiras faixas de imagem e som. Inspeção visual por amostragem ao longo dos filmes, com trechos revistos em maior frequência, até uma imagem por segundo. Leitura de passagens das legendas disponíveis e contagem dos blocos SRT. A análise sonora mede energia da mistura. Nos três estudos mais recentes houve também escuta de trechos curtos na redução mono. Não houve sessão perceptiva contínua em velocidade normal, identificação de instrumentos ou transcrição do áudio. Tempos aproximados relativos às cópias abaixo. Edições e legendas diferentes podem deslocá-los.

| Edição | Duração do arquivo | Imagens de base a 0,5 Hz | Marcações visuais | Blocos SRT |
|---|---|---:|---:|---:|
| Yojimbo | 01:50:28,106 | 3.314 | 308 | 838 |
| Metropolis | 01:47:31,816 | 3.226 | 1.080 | 865 |
| Bastardos Inglórios | 02:32:59,587 | 4.590 | 469 | indisponível |
| Memento | 01:53:26,634 | 3.403 | 1.840 | 1.228 |
| Era uma Vez no Oeste | 02:45:24,999 | 4.962 | 1.219 | 967 |

Os CSV descrevem janelas consecutivas de até 60 segundos. O fim é exclusivo e segue o comprimento do áudio decodificado. O último intervalo pode diferir da duração do contêiner. Os gráficos ou valores não atribuem emoção, qualidade nem significado a um plano.

- `visual_changes` soma os instantes em que o filtro de cena do FFmpeg 8.1 excede 0,22, após redimensionar com `fast_bilinear` e converter para YUV420p, a 192 × 74, 176 × 96, 212 × 116, 212 × 90 e 212 × 90, na ordem da tabela. Aplicado a todos os quadros antes da amostragem. Movimento, flashes e variação de brilho podem provocar detecções consecutivas. A escuridão pode ocultar cortes, como nos contracampos de B05. Comparar trechos dentro do mesmo filme.
- `rms_median_dbfs` é a mediana das energias em blocos completos de 100 ms. Decodificação PCM assinado de 16 bits, mono, 8 kHz. Para cada bloco, calcular `10 log10(10⁻¹² + média((amostra/32768)²))`. Os exemplos nas fichas usam a mesma conta nas janelas indicadas.
- `subtitle_starts` conta inícios de blocos no SRT, inclusive créditos e texto alheio ao diálogo. Um intervalo sem entradas pode ter voz, música ou uma legenda que começou antes.

Em Bastardos Inglórios existem legendas impressas na imagem. Sem SRT selecionável, a coluna de legendas fica vazia. O valor de brilho citado em O05 usa a mediana dos pixels RGB reduzidos a 0,5 Hz na faixa central entre 14% e 86% da altura, com pesos 0,2126, 0,7152 e 0,0722 nos canais R, G e B. É uma aproximação em código digital de 0 a 255, sem calibração fotométrica.

### Identificação das fontes

SHA-256 para localizar a edição correta sem armazenar caminhos pessoais ou copiar os filmes.

| Fonte | SHA-256 |
|---|---|
| Yojimbo MP4 | `e86f5b12c90eb13d2c7c2bbf720eed75fbf730dce5a2dffe1147439352c26582` |
| Yojimbo SRT inglês | `962b589045e2bcab38a1a865ed553a0747522ed4a8d3983d813fb2f4296f8943` |
| Metropolis MKV | `a26999096395e30beadd9f182cffc22bef77ce83f81409b311085a6dd3b9398d` |
| Metropolis SRT português | `cd1522def80478604057a6fd611e8fcad962bee742e44d3ee627ae52dc2ee64b` |
| Bastardos Inglórios MKV | `a0f632ffde1013a69d82bdfc2338b9c2dee7246932e892b216451b89b7e6e536` |
| Memento MP4 | `87abf036432f3e08bdacc2065a48c92a80dce13fec7b495e4030e8a6bd51457b` |
| Memento SRT inglês externo | `7dbed755084648795e327280f655a148ab2dfc8589cbe144176be778c8997475` |
| Era uma Vez no Oeste MKV | `5265cd0d6e29dc47da08399602e3313b8eef203f4f6621d968de8f0cdd8c5c8a` |
| Era uma Vez no Oeste SRT inglês exportado da primeira faixa pelo FFmpeg 8.1 | `cf16618c8b49796bc589675cb5451b557fb36f7bc4d253f8bff5e5395342827e` |
