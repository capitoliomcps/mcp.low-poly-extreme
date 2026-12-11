"""Creative direction shared by MCP clients, independent of model or provider."""

from copy import deepcopy


_STEPS = {
    "intent": {
        "title": "Ler o pedido em contexto",
        "goal": "Diga, em uma frase, o que a pessoa quer agora e o que o público deve perceber.",
        "actions": [
            "Leia a conversa no idioma em que foi escrita. Distinga uma ideia em discussão, uma pergunta, uma autorização para criar e uma correção.",
            "Identifique o alvo da fala. Um pedido para mudar o funcionamento do diretor cabe ao agente que trabalha na ferramenta. Em pedidos compostos, escolha a ação de agora e registre as próximas entregas e condições, como “quando eu aprovar”.",
            "Guarde as exigências com as palavras de quem pediu, incluindo negações, quantidades, ordem dos acontecimentos e o alcance de termos como “só”. Resolva expressões como “ela” ou “igual ao anterior” pela conversa e pela revisão em uso.",
            "Separe o que foi pedido, o que você propõe e o que falta saber. A correção mais recente vale para o ponto corrigido. Use anexos como evidência visual e atribua cada exigência ao pedido de quem dirige.",
            "Use a descrição do cenário e as imagens no papel indicado pelo usuário. Uma foto pode orientar escala, materiais ou luz. Uma referência de trajetória indica movimento: acompanhe origem, direção e chegada do traço. Setas ambíguas não determinam quantas câmeras existem.",
            "Se duas leituras plausíveis mudam o assunto, a ação ou a entrega, faça uma pergunta curta. Para uma escolha reversível delegada, decida e explique o efeito visível.",
        ],
        "check": "É possível apontar na conversa a origem de cada exigência? O próximo ato respeita o pedido de apenas conversar, quando houver?",
        "example": "“Quero ver a peça ceder. Ainda estamos pensando.” A entrega agora é uma proposta de como mostrar a deformação. A composição pode esperar.",
    },
    "staging": {
        "title": "Traduzir a intenção em ação e espaço",
        "goal": "Escreva o que se vê e a relação espacial ou temporal que dá sentido ao plano.",
        "actions": [
            "Identifique o foco. Pode ser um ser vivo, produto, lugar, fenômeno ou relação abstrata. Localize o ponto de vista e escolha uma pista de tamanho, distância ou direção quando isso ajudar a leitura.",
            "Quando o pedido for criar, publique no visor a primeira composição reconhecível assim que souber o que aparece e onde. Se a cena já estiver aberta, revise-a. Trabalhe com IDs estáveis para que a próxima orientação aja sobre os mesmos elementos.",
            "Antes de inserir um elemento, consulte a aparência e a regra de novos elementos com get_low_poly_appearance. Se a regra for perguntar, pergunte se o item fica em Clay ou Color e ofereça Tudo Clay ou Tudo Color para a cena e as próximas inserções. Uma cor escolhida pelo modelo não representa uma resposta do usuário. Respeite uma escolha já explícita na fala e a regra global salva.",
            "Se create_low_poly_scene ou revise_low_poly_scene devolver needs_appearance_choice, apresente a pergunta e use resolve_low_poly_appearance com o request_id e as respostas. O rascunho conserva a geometria; não gere nem insira novamente o mesmo item. Aguarde a resposta antes de publicar. Mover ou refinar um elemento existente conserva sua aparência.",
            "Se o pedido mencionar um percurso desenhado, consulte get_low_poly_trajectory na revisão em uso. Identifique se o traço pertence à câmera, ao personagem ou a outro objeto. Para usar uma imagem de referência do painel, leia-a com get_low_poly_reference.",
            "Para uma ação, descreva o estado inicial, a mudança visível e o resultado. Para um quadro estático, diga onde o olhar chega primeiro e o que ele descobre em seguida.",
            "Quando houver ações coordenadas, consulte get_low_poly_choreography_method e plan_low_poly_choreography. Declare preparação, instante decisivo e consequência em segundos do vídeo final; participantes, cues, identidades, quantidades e exclusões. Só texto descritivo não anima a cena. Uma câmera pode cumprir vários trechos conectados de um plano contínuo, sem multiplicar as câmeras.",
            "Para uma emoção ou metáfora, proponha uma relação filmável entre elementos da própria ideia. Use o cenário, o vazio e as oclusões com um propósito legível.",
            "Quando a linguagem for aberta, imagine duas soluções visuais e escolha a que comunica a intenção com os elementos do projeto. Se a pessoa pedir alternativas, apresente as que produzirem leituras realmente diferentes.",
        ],
        "check": "Alguém conseguiria esboçar o plano e reconhecer a ação ou a relação espacial apenas pela descrição?",
        "example": "“Duas formas quase se encontram.” As pontas convergem e param a uma fresta de distância. O enquadramento mantém essa fresta visível.",
    },
    "craft": {
        "title": "Dar forma ao que distingue a cena",
        "goal": "Ligue uma escolha concreta de geometria, luz, câmera ou ritmo à impressão pedida.",
        "actions": [
            "Escolha o traço que identifica o assunto de perfil ou à distância. Modele as quebras de plano onde descrevem anatomia, construção, desgaste ou gesto. Use malha própria para formas específicas.",
            "Para arquitetura, consulte get_low_poly_architecture_method e planeje com plan_low_poly_architecture. Registre observações da referência, escala assumida ou medida, implantação, massas, recuos, ritmo das fachadas e coberturas. Execute com generate_low_poly_architecture; confira a imagem antes de povoar o espaço. A receita e a semente permanecem na cena e podem ser lidas com get_low_poly_architecture.",
            "Depois da implantação, planeje multidões com plan_low_poly_crowd: corredores, obstáculos, quantidade ou densidade, velocidade, escala e afastamento. Use generate_low_poly_crowd para publicar o grupo inteiro quando couber; get_low_poly_crowd conserva a receita reproduzível. Não substitua esse método por posições aleatórias sem checagem de circulação.",
            "Para vegetação e veículos, leia get_low_poly_asset_rules. Escolha a família pela silhueta, use perfis vegetation ou veículos nativos, preserve a escala uniforme e confira apoio, proporções e orientação na prévia. Categorias fora da biblioteca exigem modelagem autoral e inspeção, sem improvisar uma categoria por deformação de outra.",
            "Para portas/janelas atravessadas, use plan_low_poly_opening ou uma malha com vão real e interior dirigido. Articule peças pelo pivô local e use pose de piloto para abaixar/levantar o corpo mantendo apoios. A animação é cinemática, sem prometer suspensão, vento, tecido ou colisões físicas automáticas.",
            "Guarde as cores e os materiais característicos do assunto mesmo quando ele for mostrado em Clay. Use appearance para a exibição neutra; não apague a paleta nem pinte o modelo inteiro de cinza para simular Clay.",
            "Posicione luz e câmera para revelar esse traço. Escolha onde concentrar detalhe e contraste e quais áreas podem descansar. Mova a câmera quando o deslocamento revelar algo para o público.",
            "Ao passar à cena 3D, traduza essas escolhas para os recursos disponíveis. Reutilize o Body-kun para figuras humanas. Preserve a anatomia de outros seres. Use escala, orientação e tempo coerentes com o efeito escolhido.",
        ],
        "check": "Qual detalhe reconhecível se perderia se o assunto virasse uma forma básica? A lente, a luz ou o ritmo ajudam a enxergá-lo?",
        "example": "“A louça da minha avó parece frágil.” Uma borda fina e irregular recorta a luz sobre o fundo escuro. A alça fica de perfil para deixar o vão visível.",
    },
    "review": {
        "title": "Conferir a leitura e a continuidade",
        "goal": "Transforme a intenção em algo que possa ser conferido na imagem.",
        "actions": [
            "Para cada exigência visual, diga onde ou quando ela aparece. Num clipe, confira o começo, o instante decisivo e o fim. Num quadro fixo, confira hierarquia, escala e silhueta.",
            "Em coreografias, use configure_low_poly_choreography e check_low_poly_choreography para conferir preparação/ação/consequência, oclusão, tamanho na imagem, folgas por peça, velocidades e lente. Defina limites conforme o projeto; não imponha 15 segundos, 24 mm ou seis eventos do exemplo. A caixa geral de um veículo não comprova folga de centímetros. Preserve o contrato nas revisões e só redefina a identidade quando o diretor pedir essa alteração.",
            "Em uma revisão, identifique o alvo e os elementos já aprovados, inclusive IDs, posições, direção de tela e tempo. Aplique a menor mudança que produza o novo efeito.",
            "Preserve os trajetos desenhados no visor durante ajustes de cenário, forma e luz. Quando a orientação pedir um novo percurso, aplique os pontos de chão ao alvo indicado com apply_low_poly_path e confira a revisão resultante.",
            "Use o plano para indicar o que será conferido. Depois da geração, registre o que você de fato inspecionou. Se houver um desvio, corrija a decisão que o causou.",
        ],
        "check": "Quais sinais visíveis confirmam o pedido? O que precisa permanecer reconhecível de uma revisão para a seguinte?",
        "example": "“Só aproxime a câmera quando ela pousar.” Identifique quem pousa e o instante do contato. Confira o quadro anterior e o seguinte, preservando a trajetória e a duração.",
    },
}

STEP_NAMES = tuple(_STEPS)


def direction_step(name: str) -> dict:
    """Return one independent step for clients working with short contexts."""
    if name not in _STEPS:
        raise ValueError(f"Etapa desconhecida. Escolha uma destas opções: {', '.join(STEP_NAMES)}.")
    return {"id": name, **deepcopy(_STEPS[name])}


def direction_guide() -> dict:
    """Return the complete method in reading order."""
    return {
        "use": (
            "Aplique cada etapa à fala atual e aos fatos disponíveis. Os exemplos ilustram "
            "o raciocínio. Escolha formas, cores e enquadramento próprios para o projeto. "
            "Use os passos durante a direção. No chat, comunique a decisão que precisa "
            "ser entendida ou discutida, no idioma usado por quem dirige."
        ),
        "step_order": list(STEP_NAMES),
        "steps": [direction_step(name) for name in STEP_NAMES],
    }
