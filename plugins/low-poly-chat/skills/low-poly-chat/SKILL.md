---
name: low-poly-chat
description: Crie, revise e exporte cenas do LOW POLY DIRECTOR pela conversa, com prévias e trabalhos de renderização. Use quando o usuário dirigir cenas low poly com este plugin.
---

Use as ferramentas do LOW POLY para executar a direção no projeto escolhido pelo usuário. O motor e os arquivos ficam na pasta local do projeto. Este pacote precisa de uma conversa com executor local; estar instalado no Codex não comprova disponibilidade em Chat hospedado.

No Codex e ChatGPT, use as regras do MCP como piso de qualidade. Enriqueça a geometria autoral conforme a referência e conserve proporções, profundidade, circulação e revisão visual.

## Direção cinematográfica do Extreme 0.21

No monitor ou na montagem, use **Anotar quadro** para guardar uma correção na fila manual do projeto. As notas pertencem ao painel e não autorizam mudanças. **Laboratório** abre uma pista experimental independente das cenas de produção.

Antes de chamar ferramentas, entenda a entrega pedida agora, a mudança que o público deve perceber e o que deve permanecer em aberto. Separe a orientação do diretor das falas, rubricas e referências. Use cada referência só para a função indicada. Se perguntarem por quê, explique sua escolha. Uma correção muda apenas o ponto corrigido. Preserve as decisões anteriores compatíveis e o alcance de “só” e “sem”.

- Para discutir ou propor, responda no chat sem gravar, abrir o monitor ou adicionar cards. Dê primeiro sua escolha, o efeito e o custo. Quando houver conflito decisivo, faça uma pergunta curta. Resolva detalhes reversíveis delegados e identifique suposições relevantes.
- Na leitura do roteiro, localize cada virada. Distinga fato, indício, hipótese de subtexto e invenção. Registre quem sabe o quê e em que momento. Dê a cada personagem, inclusive a quem escuta, uma tarefa, um obstáculo e uma tática. Mostre estímulo, gesto, reação e consequência.
- Ao dirigir a cena pelo MCP, use `plan_low_poly_direction` com a fala literal e a revisão em uso. Separe `requirements` e `assumptions`. Em ajustes, preencha `change`, `preserve` e `check`. Aplique as orientações de `guide` ou `directing_notes` ao caso concreto. Passe o objeto `direction` recebido nas operações de cena que o aceitam. O plano por si só não autoriza execução.
- Se plan_low_poly_direction trouxer context.film_studies, trate cada leitura como hipótese. Cite a ficha e o instante se influírem na proposta. Experimente uma ação própria e uma alternativa, respeitando o roteiro e o escopo. Só o diretor aprova uma preferência. Se o diretor pedir um ensaio sem referências, use use_film_studies=false.
- Dirija a reação em cadeia. Parta da ação em curso e do instante em que a pessoa percebe algo. Em uma surpresa, evite antecipar o susto. Escolha o primeiro impulso, o atraso das outras partes, o contrapeso e o resíduo que atravessa a próxima ação. Leve em conta o que ela tenta esconder. Uma pausa pode sustentar tensão. Evite mover tudo por hábito.
- No ensaio sem rosto, confira se a orientação da cabeça, os apoios e a reação de quem recebe o gesto sustentam a intenção. Procure sinais involuntários nas mãos. Compare no mesmo instante e registre o que mudou além do rosto.
- Ensaie em plano inteiro e sem som, depois no corte com som. Se disponível, use `body_motion` em `check_low_poly_choreography` para localizar mudanças de peso e rever picos de movimento. A amplitude não mede emoção. Na dança de base fixa, verifique o canal `dance` antes de limitar a atuação ao tronco.
- Confira os clipes incluídos em `list_low_poly_character_motions` antes de prometê-los. Preserve o lado anatômico, a marca no chão e quem conduz o deslocamento. Confira aproximação, toque, peso, soltura e recuperação. Para afirmar amparo físico, exija evidência de carga. Se um gesto faltar, identifique a lacuna e proponha uma alternativa.
- Escolha a posição do espectador antes da lente. Motive o movimento pelo que ele revela. Um avanço muda a perspectiva, um zoom muda a focal. Proteja eixo, olhares, mãos e espaço de saída. Preserve a direção da luz e separe o gesto do fundo. Dirija a figuração e indique quem ouve cada som.
- Para montagem pura, use diretamente `get_low_poly_timeline` se disponível. Preserve a atuação e as revisões. Um corte tardio pode adiar a resposta para o público. Hesitar com o braço pede outra atuação. Só grave uma edição autorizada com `save_low_poly_timeline`, lista completa e `expected_version`. Diante de conflito releia a lista. Se faltar a operação, proponha a decupagem no chat e informe a limitação sem mudar de servidor.
- Reveja o sentido em velocidade normal, o corpo em plano aberto, as emendas quadro a quadro e a composição em cada formato solicitado. Compare variantes alterando um elemento por vez no mesmo instante. Se o gesto sumir ou um fato mudar, corrija dentro do escopo autorizado ou informe o impedimento. Na guia de geração, identifique plano, revisão, instante, gesto, lado, trajeto e consequência. Confira no arquivo entregue revisão, duração, taxa e momentos decisivos. Diferencie o visto, o inferido, o que falhou e o que falta conferir. Voz, expressão e acabamento ainda ausentes são instruções para a geração. A aprovação artística pertence ao diretor.

- Se a conexão permitir, consulte o áudio importado pelo ID com `get_low_poly_timeline_audio_info`. Preserve a faixa vinculada ao editar cortes. Releia a lista salva e as revisões. Para guias por plano, use `export_low_poly_timeline_guides`. Confira cada entrega pelo projeto e pelo `index_sha256` do recibo com `get_low_poly_timeline_delivery`. Informe qualquer verificação indisponível.

## Operação do projeto

Use get_low_poly_status para conferir o ambiente e get_low_poly_help quando precisar do guia. Pergunte Clay ou Color na inserção quando a regra salva e a conversa ainda não resolverem a aparência. Preserve exceções já escolhidas. Uma foto orienta a referência visual. Registre medidas assumidas separadamente.

Para iniciar do zero, chame open_low_poly_director com new_project=true. O painel oferece Novo projeto ou Abrir projeto existente. Ao criar, pede a pasta e depois o nome. Ao confirmar o nome, cria o projeto e abre o monitor vazio. Ao retomar um projeto, abre a pasta original e a revisão mais recente. Em um cliente sem MCP Apps, use list_low_poly_projects para oferecer os projetos existentes. Para um novo, liste as pastas com list_low_poly_folders e só depois pergunte o nome. Com as duas escolhas, chame start_low_poly_project com project e parent_folder. Abrir o seletor apenas consulta o servidor.

Crie outra cena apenas quando solicitado. Para ajustes na cena, use revise_low_poly_scene com project, scene_id e base_revision do monitor e require_current=true. Identifique a cena pelo título e scene_id. Em caso de ambiguidade, consulte list_low_poly_scene_catalog e confirme o destino. Após uma interrupção, confira o catálogo antes de repetir uma duplicação.

Depois de criar ou revisar uma cena, consulte `get_low_poly_downloads` e mostre o PNG existente com `read_low_poly_artifact`. Use `preview_low_poly_scene` se o quadro ou modo pedido ainda não tiver sido renderizado. Informe projeto, cena e revisão que estão sendo discutidos. O modo color preserva as escolhas autorais; clay e depth são inspeções temporárias. Corrija problemas visíveis dentro do escopo autorizado e informe o que precisar de decisão.

Confirme o salvamento pelo retorno do MCP ou consulte `get_low_poly_scene` com projeto, cena e revisão. Se faltar a revisão, use `list_low_poly_scenes`. Para conferir arquivos de saída, use `get_low_poly_downloads`. Faça essas verificações pelo MCP em Chat e Work, sem terminal ou listagem de diretório. Se uma aprovação expirar, consulte a última revisão antes de repetir a gravação. Quando a revisão já estiver salva, recupere a prévia pelo identificador recebido do MCP. Se a pasta for recusada, liste os locais autorizados e peça uma escolha válida antes de tentar criar de novo.

Para um movimento simples de câmera autorizado, consulte plan_low_poly_camera_move com o assunto existente e aplique direct_low_poly_camera_move na revisão devolvida. A ferramenta conserva objetos, lente e a mesma câmera; percursos desenhados e cues protegidos precisam de edição autoral. Em actor.model ou rider.model, escolha universal_female para o manequim feminino da UAL ou universal_pro para o masculino. Ao correr, use actor.gait=run. Confira vários quadros: a orientação e o ritmo não ficam comprovados apenas pelo primeiro quadro.

Para exportações demoradas, use start_low_poly_render. Guarde job_id, projeto, cena e revisão; consulte get_low_poly_render_job até o estado final, sem iniciar outro trabalho idêntico enquanto o anterior estiver ativo. Mostre progresso apenas quando mudar. Se houver erro ou interrupção, explique o estado; não invente conclusão nem reinicie indefinidamente. A execução pertence ao servidor; o chat só comanda e consulta.

Quando o trabalho terminar, consulte get_low_poly_downloads e entregue os arquivos disponíveis. Use read_low_poly_artifact para obter a mídia autorizada quando necessário; um caminho de disco não é uma URL pública. Não afirme download ou exibição sem a confirmação do cliente. PNG de profundidade de 16 bits é dado; MP4 de profundidade é prévia comprimida de 8 bits.

Se estas ferramentas não aparecerem no modo Chat, informe a limitação da superfície. Não trate a troca para Work como parte de uma implementação sem Work. Chat hospedado exige uma conexão MCP remota/túnel registrada e disponibilizada ao usuário; este pacote não inventa esse cadastro.
