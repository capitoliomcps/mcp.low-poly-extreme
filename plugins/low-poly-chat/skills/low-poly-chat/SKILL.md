---
name: low-poly-chat
description: Crie, revise e exporte cenas do LOW POLY DIRECTOR pela conversa, com prévias e trabalhos de renderização. Use quando o usuário dirigir cenas low poly com este plugin.
---

Use as ferramentas do LOW POLY para executar a direção no projeto escolhido pelo usuário. O motor e os arquivos ficam na pasta local do projeto. Este pacote precisa de uma conversa com executor local; estar instalado no Codex não comprova disponibilidade em Chat hospedado.

No Codex e ChatGPT, use as regras do MCP como piso de qualidade. Enriqueça a geometria autoral conforme a referência e conserve proporções, profundidade, circulação e revisão visual.

Ao começar, confira get_low_poly_status e get_low_poly_help. Para criar, interprete a fala literal com plan_low_poly_direction e siga a ferramenta indicada. Pergunte Clay ou Color quando a conversa ainda não resolver a aparência; preserve exceções já escolhidas. Uma foto fornece referência, não medidas métricas: registre observações e suposições separadamente.

Para iniciar do zero, chame open_low_poly_director com new_project=true. O painel oferece Novo projeto ou Abrir projeto existente. Ao criar, pede a pasta e depois o nome. Ao confirmar o nome, cria o projeto e abre o monitor vazio. Ao retomar um projeto, abre a pasta original e a revisão mais recente. Em um cliente sem MCP Apps, use list_low_poly_projects para oferecer os projetos existentes. Para um novo, liste as pastas com list_low_poly_folders e só depois pergunte o nome. Com as duas escolhas, chame start_low_poly_project com project e parent_folder. Abrir o seletor apenas consulta o servidor.

Crie outra cena apenas quando solicitado. Para ajustes, use revise_low_poly_scene com project, scene_id e base_revision do monitor e require_current=true. Identifique a cena pelo título e scene_id. Em caso de ambiguidade, consulte list_low_poly_scene_catalog e confirme o destino. Após uma interrupção, confira o catálogo antes de repetir uma duplicação.

Depois de criar ou revisar uma cena, consulte `get_low_poly_downloads` e mostre o PNG existente com `read_low_poly_artifact`. Use `preview_low_poly_scene` se o quadro ou modo pedido ainda não tiver sido renderizado. Informe projeto, cena e revisão que estão sendo discutidos. O modo color preserva as escolhas autorais; clay e depth são inspeções temporárias. Corrija problemas visíveis antes de declarar a cena aprovada.

Confirme o salvamento pelo retorno do MCP ou consulte `get_low_poly_scene` com projeto, cena e revisão. Se faltar a revisão, use `list_low_poly_scenes`. Para conferir arquivos de saída, use `get_low_poly_downloads`. Faça essas verificações pelo MCP em Chat e Work, sem terminal ou listagem de diretório. Se uma aprovação expirar, consulte a última revisão antes de repetir a gravação. Quando a revisão já estiver salva, recupere a prévia pelo identificador recebido do MCP. Se a pasta for recusada, liste os locais autorizados e peça uma escolha válida antes de tentar criar de novo.

Para um movimento simples de câmera, consulte plan_low_poly_camera_move com o assunto existente e aplique direct_low_poly_camera_move na revisão devolvida. A ferramenta conserva objetos, lente e a mesma câmera; percursos desenhados e cues protegidos precisam de edição autoral. Ao correr, use actor.gait=run no Body-kun original. Confira vários quadros: a orientação e o ritmo não ficam comprovados apenas pelo primeiro quadro.

Para exportações demoradas, use start_low_poly_render. Guarde job_id, projeto, cena e revisão; consulte get_low_poly_render_job até o estado final, sem iniciar outro trabalho idêntico enquanto o anterior estiver ativo. Mostre progresso apenas quando mudar. Se houver erro ou interrupção, explique o estado; não invente conclusão nem reinicie indefinidamente. A execução pertence ao servidor; o chat só comanda e consulta.

Quando o trabalho terminar, consulte get_low_poly_downloads e entregue os arquivos disponíveis. Use read_low_poly_artifact para obter a mídia autorizada quando necessário; um caminho de disco não é uma URL pública. Não afirme download ou exibição sem a confirmação do cliente. PNG de profundidade de 16 bits é dado; MP4 de profundidade é prévia comprimida de 8 bits.

Se estas ferramentas não aparecerem no modo Chat, informe a limitação da superfície. Não trate a troca para Work como parte de uma implementação sem Work. Chat hospedado exige uma conexão MCP remota/túnel registrada e disponibilizada ao usuário; este pacote não inventa esse cadastro.
