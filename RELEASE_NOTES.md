# LOW-POLY Extreme v0.21.0

## Revisão por quadro

- No monitor de uma cena salva ou da montagem, use **Anotar quadro**. Escolha um ponto, uma área ou o quadro inteiro e registre a correção, o que preservar e quem vai revisar. Em uma dissolução, escolha o trecho de origem.
- A fila do projeto guarda a miniatura, o intervalo e o histórico. **Ir para Q…** retorna ao quadro quando a origem corresponde. Se a revisão mudou, a nota continua legível sem apontar para outra imagem.
- A fila é manual. Salvar uma nota não envia seu texto a um modelo nem altera a cena. Inclua `.review-notes.json` e `.review-images/` ao fazer backup. A fila fica fora do ZIP de cada revisão.
- A proteção de cena confere a revisão vista no monitor. É possível desproteger pelo catálogo mesmo quando a cena não abre.

## Laboratório cinematográfico experimental

Compare dois enquadramentos na mesma curva. Em B, pause para examinar o efeito do obturador, do foco e do esterço de cada roda. A pista verifica a aderência quando a velocidade muda. A experiência fica separada das cenas de produção.

## Instalação

O Extreme público funciona sem chaves de IA. A ajuda `get_low_poly_help(topic="private")` explica como configurar o complemento local opcional, distribuído separadamente. A instalação pública não inicia consultas pagas.

[Guia de revisão e laboratório](REVISAO-E-LABORATORIO.md) · [Instalação](AJUDA_INSTALACAO.md)

# LOW-POLY Extreme v0.20.0

## Direção e revisão de atuação

- O método orienta o assistente a considerar percepção, impulso, transferência de peso, contenção e consequência. A revisão localiza os quadros de maior deslocamento de nove regiões por participante UAL em eventos coreografados.
- Tomadas editáveis, ensaio, cobertura por câmera e comparação de montagens com áudio. O cliente local pode rever imagem e som de uma entrega verificada. O acesso depende das capacidades da conexão.
- Fotografia com luzes fixas no espaço, cenografia instanciada e acabamento dos manequins. O canal de dança em base fixa permite variar o balanço e manter o apoio durante as pausas.
- Novas leituras de locomoção, contato e continuidade. Foram mantidas a verificação de MP4 e a auditoria de subpassos do multicontato.
- O repositório inclui quatro gestos da UAL 2 Standard para os dois manequins. A [saída da poltrona](AJUDA_INSTALACAO.md#movimentos-incluídos-e-opcionais) continua opcional. Os diagnósticos orientam a revisão. A aprovação artística cabe ao diretor.

# LOW-POLY Extreme v0.19.4

## Diagnóstico de contato e verificação do MP4

- Em novas simulações de multicontato, a conferência localiza excessos de penetração no piso acima de 3 mm entre quadros, com ator, segmento e duração. O relatório indica os quadros de tela para revisar, inclusive em reverso.
- A exportação decodifica o MP4 antes de entregá-lo e confere a contagem de quadros. Nos vídeos de cena, o relatório indica repetições e mudanças de luminosidade para inspeção.
- As revisões existentes continuam legíveis. O diagnóstico identifica trilhas antigas sem medições por subpasso. A física de corrida em desenvolvimento fica fora desta versão.

## Versão anterior · v0.19.3

## Renderização e inspeção · H1 a H6

- No macOS, a exportação pode usar Metal e VideoToolbox. Se a aceleração falhar, a exportação recomeça em SwiftShader e libx264. O relatório identifica o caminho usado.
- A exportação de vídeo envia quadros ao FFmpeg por streaming e permite selecionar um intervalo de quadros.
- A CLI pode reutilizar resultados completos em cache. A leitura verifica a integridade dos arquivos.
- Os passes de inspeção mostram objetos por ID, regiões do corpo, malha e cenário limpo. Reconstrua visores antigos para usar os novos passes.
- O relatório de desempenho e o comparador de aceleração ajudam a conferir tempo, qualidade e contagem de quadros.

## Versão anterior · v0.19.2

- No multicontato, as mãos recuam antes de os braços baixarem. Isso evita um segundo empurrão ao soltar o apoio.
- A simulação inicializa a massa já no primeiro instante e desconta a sobreposição natural dos volumes de colisão dos braços em repouso. Durante a queda, a colisão rígida volta a atuar após a separação.
- Vídeos de cena em cores e Clay enviam os quadros diretamente ao FFmpeg, reduzindo o uso de disco. Para usar o fluxo anterior, defina `LOW_POLY_RENDER_TRANSPORT=disk`.
- As revisões gravadas conservam a simulação original. Montagens, imagens avulsas e exportações de profundidade mantêm o fluxo anterior.

## Versão anterior · v0.19.1

- O monitor pausa as consultas automáticas durante a escolha do projeto e interrompe as tentativas quando o ChatGPT informa que a aprovação expirou.
- O painel identifica o Extreme separadamente do Director. Se um painel antigo continuar aberto, recarregue a conversa.
- A composição de cenas mantém a classificação de escrita local sem destruição de dados. As permissões do ChatGPT continuam em vigor.

## Versão anterior · v0.19.0

- Experimente o multicontato no Estúdio com `apoio-multiplo`.
- Confira os contatos simultâneos e o deslizamento no monitor e na auditoria.
- Preserve as duas trajetórias em cortes, montagens e guias Clay. O ZIP da revisão inclui a trilha física verificada por SHA-256.

## Versão anterior · v0.18.0

- Experimente o apoio entre dois personagens no Estúdio com o exemplo `apoio-em-dupla`.
- Confira a resposta de cada ator no monitor e os contatos na auditoria.
- Continue as duas trilhas em conjunto e preserve a ação na montagem e nas guias Clay.

## Versão anterior · v0.17.2

- No monitor com servidor nativo macOS, use **Adicionar pasta pelo Finder…** ao criar projetos. A escolha acontece no Mac servidor e fica salva para o conector.
- Autorizar uma pasta permite que os usuários desse conector acessem suas subpastas pelo seletor. Cada instalação precisa autorizar seus próprios locais.
- No Docker, selecione os diretórios montados. Consulte LOW_POLY_PROJECTS_DIR na ajuda.

## Versão anterior · v0.17.1

- O contato bilateral agora limita o recuo de cada tronco conforme o alcance do braço. Isso evita que as palmas se separem perto do limite de extensão.

## Versão anterior · v0.17.0

- Experimente a queda articulada em `tropeco`, com 17 segmentos, pressão local no piso e continuidade de pose e movimento.
- Compare a ativação dos dois troncos no piloto de contato bilateral entre palmas.
- Confira na auditoria os impulsos estimados e a penetração residual no piso. A queda é experimental, com um único manequim e piso plano.

## Versão anterior · v0.16.0

- Abra o exemplo **apoio-articulado** no Estúdio. As palmas direitas se comprimem localmente, os braços cedem e o tronco reage.
- Escolha uma resposta com pés fixos ou recuperação assistida. Pressão suficiente permite um passo de recuo do pé direito após a soltura.
- Confira força estimada e apoio no monitor. A auditoria detecta alcance insuficiente, limites articulares, margem de apoio e erro dos pés.
- Continue o gesto em outra cena, inclusive durante a recuperação. As guias Clay acompanham o movimento visível.
- Os parâmetros são artísticos. O piloto cobre os dois modelos originais em pé, alinhados frente a frente em piso plano. Cenas anteriores preservam o comportamento original.

## Versão anterior · v0.15.0

- Use **Continuar do quadro** para retomar o voo livre ou controlado em outra cena, com velocidade, vento e comandos preservados.
- Retome carros após o impacto, inclusive em colisões em cadeia. A seleção parcial preserva o histórico até o corte e isola os corpos retirados.
- Confira no monitor a continuação, monte o MP4 e exporte a guia Clay com os eventos da nova sequência.
- O MCP informa `replayed` quando consegue reproduzir o histórico e `restart` quando precisa reiniciar a física. Em reinícios de impactos extremos, confira a trajetória após o corte. O movimento pode divergir, especialmente na aterrissagem.

## Versão anterior · v0.14.0

- Monte trechos de cenas com revisões fixas, ajuste os limites em quadros e reordene as miniaturas. A montagem aceita até 100 trechos e 1800 quadros com resolução e FPS comuns.
- Compare até quatro câmeras sincronizadas e corte no quadro exibido. Escolha corte seco, fusão ou passagem pelo preto ou branco.
- Exporte o MP4 da montagem ou guias Clay individuais e completas com instruções em inglês. Os arquivos ficam no projeto e nenhuma mídia é enviada a serviços externos.
- Cenas aprovadas também protegem cartões de câmera e trajetórias salvas.

## Versão anterior · v0.13.0

- Crie uma continuação independente em qualquer quadro, com pose fixa ou até 240 quadros de movimento da câmera ativa e dos objetos.
- Confira no catálogo a revisão usada e se a origem mudou. A continuação mantém os vínculos da biblioteca e a compressão dirigida das mãos.
- Escolha os objetos a levar ou conserve apenas ambiente e câmera. A auditoria compara a continuação com a captura inicial e verifica mudanças na origem.
- Aprove e proteja revisões em Gerir cenas. Crie variações por duplicação ou continuação sem desbloquear a original.
- A cópia de movimento preserva trajetórias amostradas e desativa a reação física dos carros. Consulte os limites da captura no README.

## Versão anterior · v0.12.0

- O monitor permite criar, alternar, duplicar, renomear, ordenar, arquivar e restaurar cenas de um projeto. Cada monitor acompanha a cena escolhida.
- Use **Biblioteca** em uma cena aberta para publicar um objeto, conferir a prévia 3D de uma versão e inserir uma cópia em outra cena. Cada instância mantém sua versão até uma atualização explícita.
- A troca de cena protege ensaios em andamento. O seletor de projetos oferece **Salvar e começar outro projeto** para quem quer trocar também de pasta.
- As revisões existentes continuam legíveis. A biblioteca é local ao projeto. As cópias não incluem exportações ou referências específicas da cena. Objetos com articulações vinculadas ainda não podem ser publicados.

## Versão anterior · v0.11.2

- O monitor pausa as consultas quando fica oculto, reduz a frequência quando está ocioso e avisa quando a sessão precisa ser reaberta.
- Ao retomar uma ação interrompida, o agente verifica a revisão salva e recupera a prévia existente pelo MCP antes de iniciar outra gravação ou renderização.
- Abrir o monitor e consultar cenas, exemplos e referências são operações de leitura. A criação de projetos fica em uma ação separada, e o seletor explica por que uma pasta foi recusada.

## Versão anterior: v0.11.1

- A revisão visual reconhece veículos locais como veículos completos e respeita pedidos como “sem carros”.
- O planejamento de multidões reserva um espaço conservador para veículos da biblioteca local, conforme a categoria sugerida pelo nome do modelo.
- As regras de qualidade descrevem a inserção local e o uso dos resultados renderizados.

## Versão anterior: v0.11.0

- Veículos do pacote Awbmecreations instalado pelo proprietário agora podem ser inseridos pelo ID do catálogo local, em Clay ou Color, com escala uniforme e animação de deslocamento.
- O painel e o visualizador local carregam somente os modelos usados na cena. O visualizador HTML com GLB permanece local; downloads e ZIPs da revisão oferecem os resultados renderizados, como PNG e MP4.
- Nenhum GLB licenciado foi incluído no repositório ou na imagem Docker.

## Versão anterior: v0.10.0

- Body-kun original masculino e feminino com 24 animações Pro transferidas para o rig existente. Nenhuma malha anatômica Quaternius substitui o personagem.
- 24 movimentos selecionados da Universal Animation Library Pro, incluindo caminhada, corrida, dança, sentar e dirigir. O catálogo local informa os 120 clipes Pro disponíveis para selecionar em futuras importações.
- Catálogo local de 150 modelos de natureza CC0 e inserção por ferramenta como malha autoral, com escolha Clay/Color. Veículos com licença restrita ficam fora do repositório.
- O painel carrega os movimentos Pro sob demanda; prévias HTML os incorporam apenas quando a cena os usa. Nenhum aplicativo 3D externo é necessário.
- A atuação sentada Body-kun com adereço e os testes de continuidade temporal foram integrados.

## Versão anterior: v0.9.0

- Direção de câmera em uma única revisão: órbita, aproximação, subida, descida e acompanhamento com mira no assunto em movimento.
- O movimento preserva objetos, identidades, lente e percursos autorais. Câmeras já dirigidas pedem edição explícita.
- Body-kun original com corrida dirigida pela distância, braços e tronco em contrarrotação, transferência lateral de peso e postura inclinada.
- A ajuda guiada explica as novas ferramentas e a diferença entre movimento reproduzível e checagem visual de vãos e oclusões.

## Versão anterior: v0.8.0

- O plugin local inicia o motor diretamente no computador e grava as cenas no disco escolhido. O ChatGPT pode acessar o mesmo motor pelo túnel privado configurado no workspace.
- A conversa oferece prévias de quadros, acompanhamento de renderizações em segundo plano e acesso às exportações por cena e revisão.
- No Codex e no ChatGPT, os métodos de modelagem definem a base obrigatória e permitem detalhamento adicional. Os demais agentes seguem os métodos e limites definidos pelo MCP.
- O painel carrega cenas grandes em formato compactado. Se a cena receber outra revisão durante uma troca de Clay ou Color, o painel mostra a revisão atual e permite reaplicar a escolha.

Consulte o [guia do Chat](CHAT.md) para instalar o plugin local ou conectar o túnel ao ChatGPT.

## Versão anterior: v0.7.0

- Arquitetura volumétrica reproduzível `architecture/2`: paredes com espessura, espaço interno, lajes e vãos reais; vidros recuados, molduras e peitoris sólidos.
- Medidas explícitas de parede, recuo e moldura, portas abertas/fechadas e vidro presente/ausente. Entradas voltadas às calçadas e janelas distribuídas pelos pavimentos.
- Modos temporários Color, Clay e Profundidade no monitor, com ajustes de faixa métrica, inversão e tratamento explícito de vidro; preservam cores, exceções e revisões.
- Exportação geométrica da câmera ativa em PNG cinza de 16 bits reais, com prévia PNG e MP4 opcional de 8 bits. Faixa fixa por animação e metadados de câmera, precisão, quadro e origem.
- Geometria animada acompanhada no passe de profundidade, incluindo articulações, ossos e instâncias. Luz, cor, neblina e profundidade de campo não alteram os dados.
- Captura automática de profundidade nas novas receitas volumétricas. Exportações por revisão e parâmetros, com verificação de integridade e recuperação de arquivos derivados incompletos.
- Regras e ajuda guiada para conferir frente, lateral e oblíqua, separando medidas observadas de suposições. Profundidade não substitui a inspeção de fidelidade à referência.
- Compatibilidade preservada: receitas `architecture/1` repetem a geometria anterior em modo legacy; migração volumétrica explícita em nova revisão.
- Validação: 196 testes Python e 73 JavaScript aprovados, sem testes ignorados, além de ensaio MCP real com PNG de 16 bits, recurso binário, câmera animada e MP4 em projeto temporário.

Reconecte o MCP após atualizar para carregar ferramentas e painel novos. Cenas pessoais existentes são preservadas. O MP4 é uma prévia comprimida de 8 bits; use o PNG de 16 bits para dados de profundidade.

## Versão anterior: v0.6.0

- Coreografia reproduzível com preparação, ação e consequência, participantes e movimentos no relógio global do vídeo.
- Identidades, contagens e lente protegidas entre revisões, incluindo proteção contra uma base antiga contornar o contrato.
- Painel Coreografia com acesso aos momentos e conferência sem publicar mudanças na cena.
- Juntas por pivô local, poses articuladas de piloto Body-kun e geração de paredes com vãos reais de portas, janelas e passagens.
- Auditoria no motor real de momentos, oclusão estimada, tamanho no quadro, folgas aproximadas, lente, velocidade e vínculos.
- Capturas antes/durante/depois preservadas ao refazer a análise numérica; relatórios publicados atomicamente.
- MP4 acompanhado de roteiro completo: identidades, aparência, referências, acontecimentos, continuidade, estado final e cards de câmera.
- Método arquitetônico parametrizado, com implantação, fachadas, coberturas, semente e receita salvas na cena.
- Multidões por corredores, sentidos, velocidade, densidade e afastamento, com passada individual dos Body-kuns originais.
- Regras de qualidade para vegetação e veículos; três famílias de árvores com proporções validadas e construção própria.
- Dois exemplos portáveis e guia de coreografia incluídos. Ajuda guiada ampliada para os métodos novos.
- Validação: 187 testes Python e 59 JavaScript aprovados, além de testes MCP reais com capturas e MP4 em cenas temporárias.

A animação é cinemática. Folgas e oclusão são aproximações; não há simulação física automática ou certificação de qualidade artística por relatório numérico. Cenas existentes são preservadas. Reconecte o MCP após atualizar para carregar ferramentas e painel novos.

## Versão anterior: v0.5.0

- Composição pelo pedido literal no servidor, com rua urbana, Manhattanhenge, vila costeira e terreiro da caatinga reutilizável.
- Multidão Body-kun, veículos e galinhas animadas entram apenas quando pedidos; exclusões explícitas são verificadas.
- Captura de prévia e revisão visual com legibilidade, visibilidade dos objetos e possíveis volumes suspensos.
- Assuntos fora dos ambientes conhecidos pedem identidade e forma antes de publicar uma cena genérica.
- Escolhas Clay/Color continuam valendo para cada inserção e para exceções na mesma cena.

## Versão anterior: v0.4.0

- Trajetórias retas ou Bézier com alças Suave/Canto, velocidade uniforme, Desfazer, Refazer, Mão e Centralizar.
- Ensaio ao vivo do rascunho em Planta ou Cena; nada é publicado antes de Aplicar.
- Marcadores C1, C2… para câmeras, com giro, inclinação e altura Y dirigidos por ponto.
- Altura Y funciona também em Manter direção e permite rasantes sob portas sem alterar a inclinação.
- Até dez trajetos nomeados por cena, preservados exatamente ao salvar, carregar e restaurar.
- Trajetória inicial recuperada do histórico e opção Sem traço para voltar ao movimento autoral.
- Biblioteca de movimentos de câmera, cards temporizados e prompt.txt entregue junto do MP4.
- Conferência quadro a quadro de possíveis contatos e passagens rentes entre objetos.
- Proteções contra revisão desatualizada, respostas tardias e substituições concorrentes.
- Painel escuro responsivo, com os controles de trajetória legíveis em desktop e telas estreitas.

A versão mantém Clay/Color por cena e elemento, escolha de pasta por projeto, referências visuais e compatibilidade
com cenas e trajetórias antigas.
