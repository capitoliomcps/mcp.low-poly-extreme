# Revisão por quadro e laboratório cinematográfico

No Extreme 0.21.0, o monitor permite anotar cenas e montagens. O laboratório abre uma pista independente para comparar movimentos de câmera e de veículo.

## Anotar e voltar ao quadro

1. No monitor de uma cena salva ou em **Montagem**, abra **Anotar quadro**. O painel pausa e captura o quadro. Durante uma dissolução, escolha o trecho em **Origem da nota**. A imagem é a composição das duas camadas. Se o áudio ainda avançar até outro quadro durante a pausa, aguarde a imagem final e clique em **Anotar quadro** de novo.
2. Clique para indicar um ponto, arraste para uma caixa ou deixe o quadro inteiro. No teclado, use as setas para o ponto e Shift com as setas nos dois eixos para a área. Informe o intervalo inclusivo, começando em Q1. Ele deve conter o quadro marcado e caber no trecho escolhido.
3. Escreva a correção. Registre opcionalmente o que preservar e o responsável. Use **Adicionar à fila**.
4. Abra a nota na fila do projeto para consultar a imagem, o histórico, a câmera e a revisão. Use **Ir para Q…** na mesma origem. Uma montagem pode saltar entre trechos da mesma versão. Em outra revisão, a nota original permanece legível e a navegação fica bloqueada.
5. Para começar, concluir ou reabrir o trabalho, escolha **Em revisão**, **Resolvida** ou **Aberta** e grave a alteração. Resolver uma nota mantém a cena intacta. Para proteger uma cena, confira a revisão atual no monitor e abra **Gerir cenas**. Se a revisão avançar, é necessário conferir de novo. Para retirar uma proteção, use **Desproteger** na linha da cena em **Gerir cenas**. O catálogo mostra a revisão protegida e verifica a versão da lista, mesmo quando a cena não abre no monitor.

O monitor suspende atualizações durante a revisão. Fechar com mudanças pendentes pede confirmação em **Descartar e fechar**. Pressionar Esc repetidamente preserva o rascunho. Durante a gravação, o painel aguarda a resposta do servidor. Um conflito de versão conserva o rascunho da nova nota. Atualize a fila e confira os dados antes de repetir. Quando o conflito envolver o estado ou o responsável, confira os valores pendentes e use **Desfazer edição da nota** e **Atualizar**. O texto de uma nova nota permanece no formulário. Rascunhos ainda sem salvar ficam apenas na memória do painel.

### Persistência e privacidade

As ferramentas de painel `list_low_poly_review_notes` e `save_low_poly_review_note` leem e gravam a fila no servidor do projeto. A fila manual funciona sem provedor de IA. Nenhuma nota alimenta o contexto do modelo, dispara um agente, aplica uma tomada ou inicia uma exportação. A visibilidade declarada é `app`. Quem tem acesso à pasta do projeto pode ler os arquivos.

O JSON `.review-notes.json` contém as notas, revisões, âncoras de origem, histórico e identificadores de operações. A pasta `.review-images/` guarda miniaturas JPEG recodificadas no servidor. Inclua ambos no backup local. O ZIP de uma revisão não inclui a fila. A miniatura registra o que o cliente exibiu. O servidor confere revisão, câmera, trecho e intervalo, mas não renderiza de novo para autenticar os pixels.

A escrita usa a trava do catálogo, versão esperada e troca atômica de arquivo. Uma repetição com a mesma identidade, operação e conteúdo recupera a confirmação. A origem do autor é o principal HTTP ou o usuário de execução do stdio, representado por um identificador curto. Várias pessoas que compartilham a mesma credencial terão a mesma identificação. Responsável é texto livre. A fila foi pensada para revisão local, com 20 itens por página e leitura integral do JSON no servidor.

## Laboratório cinematográfico

Abra **Laboratório** no monitor. A pista é isolada, com o sedã de `buildCar` do Extreme. Para uma demonstração independente, execute na raiz da cópia com as dependências de desenvolvimento instaladas.

```sh
node scripts/build-cinema-lab.mjs > laboratorio.html
node scripts/compare-cinema-lab.mjs comparacao.mp4
```

O HTML pode ser aberto localmente. O vídeo exige Chromium, Playwright e FFmpeg com H.264. Se necessário, indique o executável em `LOW_POLY_CHROMIUM_PATH`. A comparação exige um nome de vídeo disponível e recusa sobrescrita.

Em Q1, observe o foco na placa. Em Q8, compare o movimento do quadro com obturador em 0° e 180°. Em Q20, confira a direção das rodas. Em **Velocidade do carro**, o fator multiplica os 8 m/s de referência. A câmera e a reprodução mantêm o mesmo relógio. A 1,5× o carro tentaria fazer a curva a 12 m/s e o cálculo de aderência recusa a manobra. O modo A reproduz uma referência simplificada com o carro tangente à trajetória, rodas paralelas, janela de 35 mm e foco amplo. B usa janela horizontal de 36 mm, esterço e rotação por roda e foco por profundidade no eixo óptico. O A/B combina diferenças e não estima o efeito isolado de cada recurso. Em B, para isolar o obturador, altere só o ângulo no mesmo quadro.

A prévia em movimento usa uma amostra por quadro. Pausar em B com obturador aberto ou gerar o MP4 integra oito subquadros em luz linear, com a janela limitada ao plano. A acumulação ocorre após a conversão para a tela de 8 bits. O desfoque usa o filtro de profundidade do Three.js. A câmera interpola por Hermite e controla o movimento do foco em dioptrias. A saída `focus` de `attentionAt` representa distância radial. Para o filtro de profundidade, a pista calcula a projeção de cada alvo com `focusDepth` e interpola as profundidades com `focusAt`. Há funções independentes testadas para desviar de caixas estáticas em planta. A pista usa um caminho já livre.

O veículo descreve uma curva uniforme de raio 10 m em piso plano. A geometria vem dos eixos e pneus visíveis. A inclinação da carroceria é visual, limitada a 0,6° de rolagem e 0,25° de arfagem por g. O ensaio verifica a demanda lateral por eixo. Frenagem, derrapagem, suspensão dinâmica e entrega ao motor de impactos ficam fora do protótipo. Nenhum arquivo C++ de cena é executado.

## Conferência

Use Python com as dependências do projeto e pytest, Node.js 22 ou superior e um Chromium com WebGL. Os ensaios usam projetos temporários e simulações do cliente MCP no navegador.

```sh
LOW_POLY_UPDATE_CHECK=0 LOW_POLY_FINDER=0 python3 -B -m pytest -q tests/test_docker_packaging.py tests/test_review_notes.py tests/test_scene_approval.py tests/test_scene_catalog.py tests/test_cinematic_timeline.py tests/test_timeline_history.py tests/test_timeline_review.py tests/test_chat_http.py
node --test --test-concurrency=3 tests/scene-manager.test.mjs tests/director-polling.test.mjs tests/review-notes.test.mjs tests/timeline-audio.test.mjs tests/optics-prototype.test.mjs tests/vehicle-prototype.test.mjs tests/cinema-lab.test.mjs
```

O teste de empacotamento confere os módulos locais importados pelo servidor contra o Dockerfile e a lista de arquivos permitidos. A imagem verifica a importação de `server` com o usuário `node` durante o build. O teste de reinício usa dois processos MCP reais por formato de histórico. A verificação HTTP roda em memória. A prova de pausa usa o áudio do Chromium. Apenas no teste da fronteira Q36–Q37 o relógio observado é fixado a 208 amostras do corte para verificar o avanço das 384 amostras agendadas. A comparação A/B da pista é uma demonstração de cinema. A aprovação artística de tomadas e o remapeamento automático de notas após remontagem seguem fora desta versão.
