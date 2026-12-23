# Instalar e começar

O LOW-POLY Extreme usa um modelo de IA conectado por MCP para criar cenas 3D, acompanhar a direção no painel e exportar referências para IAs de vídeo.

## Instalação local em macOS e Linux

Na pasta clonada, com Python 3.11+, Node.js 22+ e FFmpeg com libx264:

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
npm ci
npx playwright install chromium
sh scripts/run-local.sh --doctor
```

Use [mcp.local.example.json](mcp.local.example.json) no cliente MCP ou cadastre no Codex.

```sh
codex mcp add low-poly-extreme -- /bin/sh '/CAMINHO/ABSOLUTO/mcp.low-poly-extreme/scripts/run-local.sh'
```

O servidor usa `.venv` por padrão. Se necessário, indique os binários com `LOW_POLY_PYTHON`, `LOW_POLY_NODE`, `LOW_POLY_CHROMIUM_PATH` e `LOW_POLY_FFMPEG`. Use `LOW_POLY_WORKSPACE_DIR` para escolher onde salvar. O lançamento local funciona sem Docker ou Colima.

## Complemento local opcional

O Extreme padrão funciona sem chaves. Para experimentar a interpretação de fatos e a escrita de cenas com OpenAI ou Gemini, peça **“Guie a instalação do -private”** ou consulte `get_low_poly_help(topic="private")`. O MCP orienta a instalação do pacote separado `mcp.low-poly-extreme-private.zip`, disponível com o responsável pela distribuição. O servidor público não inclui o conector.

O complemento requer um cliente local com stdio e confirmação por formulário. As regras são calculadas localmente. As consultas enviam o texto mostrado ao provedor selecionado e podem gerar cobrança. Crie a chave na [OpenAI](https://platform.openai.com/api-keys) ou no [Google AI Studio](https://aistudio.google.com/apikey). Configure os segredos exclusivamente no processo privado. Nunca forneça chaves no chat, no servidor público ou no projeto. Para remover o complemento, desconecte apenas `low-poly-extreme-private` e retire os segredos dessa conexão.

## Instalação opcional com Docker

Instale o [Docker](https://docs.docker.com/get-started/get-docker/) e o [Git](https://git-scm.com/downloads). Abra um terminal e execute.

```sh
git clone https://github.com/capitoliomcps/mcp.low-poly-extreme.git
cd mcp.low-poly-extreme
cp .env.example .env
mkdir -p output
docker compose --env-file .env build low-poly
```

Se já existir um `.env`, mantenha seus valores. Para usar a configuração compartilhada da pasta MCPS, substitua `--env-file .env` por `--env-file ../.env`.

No `.env`, informe `LOW_POLY_OUTPUT_DIR` com o caminho absoluto da pasta que receberá as cenas. No Linux, informe também `LOW_POLY_UID` e `LOW_POLY_GID` com os resultados de `id -u` e `id -g`. Esses valores permitem gravar os arquivos com as permissões do seu usuário.

Antes de iniciar um projeto no painel, clique no nome dele e em **Escolher pasta**. Confirme o local e então clique em **Começar projeto**. Para oferecer outro local do computador dentro do Docker, preencha `LOW_POLY_PROJECTS_DIR` no `.env` com o caminho absoluto de uma pasta existente. O seletor permite navegar dentro das pastas disponibilizadas ao serviço; projetos existentes mantêm seu local.

A instalação baixa as dependências. Depois de construir a imagem, o serviço de cenas pode funcionar localmente sem rede.

Para usar sua biblioteca de natureza, veículos e movimentos Pro, coloque os pacotes em `LOW_POLY_LIBRARIES` na raiz do projeto. Outra pasta pode ser indicada por `LOW_POLY_LIBRARY_DIR` no `.env`. A pasta entra no contêiner somente para leitura, não vai para o Git nem para a imagem Docker. Os manequins masculino da UAL Pro e feminino da UAL 2 Standard e os 24 movimentos Pro CC0 selecionados já acompanham o MCP. A pasta local oferece o catálogo completo do pacote Pro e os 150 modelos do Ultimate Nature Pack. Os veículos do pacote Awbmecreations podem ser inseridos por ID na instalação do proprietário. O visualizador HTML que incorpora esses GLB é somente local; downloads e ZIPs excluem esse HTML e os GLB, mas oferecem a descrição da cena e os resultados renderizados, como PNG e MP4.

### Movimentos incluídos e opcionais

Além dos 24 clipes de `actor.motion`, o Extreme inclui quatro gestos da UAL 2 Standard para `universal_pro` e `universal_female`. A instalação pelo repositório e a imagem Docker construída a partir dele já contêm esses gestos.

Consulte `list_low_poly_character_motions(library="ual2", state="packaged")`. Em `plan_low_poly_take`, use a operação `perform` com o ID completo em `clip` e o canal correspondente em `channel`.

- `upper_body` para `ual2/Idle_No_Loop` e `ual2/Yes`
- `body` para `ual2/Idle_Rail_Call` e `ual2/Idle_Rail_Loop`. Mantenha o ator em posição fixa e cubra a cena do primeiro ao último quadro, sem lacunas entre os trechos de corpo inteiro.

Cada clipe dura 2,5 segundos. Para testar um gesto completo, use uma cena de 60 quadros a 24 fps, um evento de 0 a 2,5 segundos e o intervalo de 1 a 60. Apenas `ual2/Idle_Rail_Loop` admite `repeat="loop"` entre esses quatro gestos.

Para atualizar uma instalação existente, atualize o código, reconstrua a imagem se usar Docker e reinicie o serviço. Reconecte o cliente MCP.

A saída da poltrona continua opcional. Para ativá-la, configure `LOW_POLY_LIBRARY_DIR` com a pasta que contém `Universal Animation Library[Pro]`. Mantenha as bibliotecas completas fora do Git.

### Conectar ao cliente usando Docker

Abra [mcp.docker.example.json](mcp.docker.example.json), substitua `/CAMINHO/ABSOLUTO/mcp.low-poly-extreme` pelo caminho da pasta clonada e adicione a configuração ao cliente que oferece suporte a servidores MCP por stdio. No Windows, use o caminho absoluto aceito pelo Docker e barras escapadas no JSON.

No Codex, também pode cadastrar pelo terminal.

```sh
codex mcp add low-poly-extreme -- docker compose --project-directory '/CAMINHO/ABSOLUTO/mcp.low-poly-extreme' --env-file '/CAMINHO/ABSOLUTO/mcp.low-poly-extreme/.env' run --rm --no-deps -T low-poly
```

O Docker CLI respeita o contexto ativo. Confira-o com `docker context show` e verifique a conexão com o daemon com `docker info`.

## Conferir a conexão

No Claude Desktop, adicione a entrada do JSON pelo mecanismo de configuração MCP da instalação. No Claude Code, use o cadastro de servidores MCP do cliente. O painel visual depende do suporte do cliente a MCP Apps. A direção por ferramentas, os arquivos HTML e as exportações também podem ser usados em clientes por stdio.

Depois de cadastrar, abra uma conversa e peça.

> Confira a instalação do LOW-POLY Extreme e me mostre como começar.

O agente consulta `get_low_poly_status` e `get_low_poly_help`. O diagnóstico verifica os componentes locais e apresenta os passos para corrigir uma dependência ausente.

## Primeiro trabalho

> Comece um projeto novo no LOW-POLY Extreme.

Em **Novo projeto**, escolha a pasta de trabalho e depois informe o nome. Clique em **Começar projeto** ou pressione Enter. O MCP cria uma subpasta com o nome escolhido e abre o monitor vazio. Se já existe um projeto em andamento, selecione-o em **Abrir projeto existente**. O monitor volta à pasta original e à revisão mais recente.

Se o cliente só oferece ferramentas de chat, o agente lista os projetos existentes ou, para criação, lista as pastas e pede o nome após a escolha. O cliente precisa suportar MCP Apps para exibir o monitor integrado.

> Crie uma loja pequena de cerâmica com uma janela lateral e uma bancada curva. Quero acompanhar a composição enquanto oriento.

Envie uma imagem no chat ou em **Referências → Ambiente** e diga qual aspecto deve orientar o cenário. Continue corrigindo a cena com frases como “afaste a bancada da parede” ou “deixe a luz mais rasante”.

Para dirigir o movimento, abra **Trajetória** no monitor e escolha a câmera ou personagem. Arraste para desenhar sobre a vista de cima e clique em **Aplicar percurso**. Reproduza o plano para conferir. O desenho controla o deslocamento no chão. Ajustes de altura e de olhar podem ser pedidos pelo chat.

Também pode anexar um esboço em **Referências → Trajetória**, com uma legenda explicando as setas e as câmeras. Peça ajuda sobre trajetórias, câmeras ou exportação quando precisar.

> Exporte cinco segundos em 1280 por 720 para usar como referência de movimento.

## Resolver problemas

O MCP verifica atualizações ao conectar. Quando uma versão nova estiver disponível, o agente informa as versões e pergunta **“Tem atualização, posso instalar?”**. Peça **“O que mudou?”** para ver as notas antes de decidir. Para consultar a qualquer momento, peça **“Confira se há atualização do LOW-POLY Extreme”**.

A consulta pública ao GitHub usa um tempo curto de espera e cache de 15 minutos. Se a rede estiver indisponível, o trabalho continua com a versão instalada. Use `LOW_POLY_UPDATE_CHECK=0` no `.env` para desativar essa consulta.

| Situação | Como conferir |
| --- | --- |
| O Docker não responde | Abra o Docker Desktop ou inicie o serviço Docker instalado. Execute novamente o diagnóstico. |
| O servidor não aparece no cliente | Confira o caminho absoluto da pasta, o nome do serviço `low-poly` e a configuração de stdio. |
| O painel não aparece | Confira o suporte a MCP Apps no cliente. Peça o arquivo HTML da revisão para abrir a cena no navegador. |
| A pasta de saída não recebe arquivos | Confira `LOW_POLY_OUTPUT_DIR` e as permissões. No Linux, confira UID e GID. |
| Uma edição informa conflito | Atualize a cena no painel, confira o percurso e aplique a edição sobre a revisão atual. |
| A exportação excede o tempo | Confira a duração e a resolução. Ajuste `LOW_POLY_RENDER_TIMEOUT_SECONDS` no `.env` para um limite adequado. |

## Desenvolvimento local

Em macOS ou Linux, use Python 3.11+, Node.js 22+ e FFmpeg com libx264.

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
npm ci
npx playwright install chromium
.venv/bin/python server.py
```

Para validar, ative o ambiente Python e execute `npm run validate`. O comando confere os arquivos JavaScript, empacota o painel e roda os testes, inclusive chamadas MCP por stdio.

O teste de instalação usa uma pasta temporária com espaços, abre o recurso do monitor por stdio, salva uma revisão e confere o PNG e o MP4. Com o histórico compacto habilitado, também verifica o ZIP e uma renderização em segundo plano.

```sh
LOW_POLY_COMPACT_HISTORY=1 .venv/bin/python -m unittest discover -s tests -p test_local_launch.py
```

Em Linux ou no terminal WSL 2, o mesmo teste pode rodar dentro da imagem construída pelo projeto.

```sh
docker build --tag low-poly-extreme:teste-local .
docker run --rm --network none -e LOW_POLY_COMPACT_HISTORY=1 \
  --mount "type=bind,src=$PWD/tests/test_local_launch.py,dst=/app/tests/test_local_launch.py,readonly" \
  --entrypoint python3 low-poly-extreme:teste-local -m unittest discover -s tests -p test_local_launch.py
```

## Publicar uma atualização

A publicação usa o serviço opcional `github`, que recebe a credencial do `.env` apenas ao executar. Preencha `GITHUB_TOKEN` com um [token de acesso do GitHub](https://github.com/settings/personal-access-tokens) autorizado para o repositório e com permissão **Contents → Read and write**. Configure `LOW_POLY_GITHUB_REPOSITORY` quando o destino for outro. A documentação de [permissões de tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) descreve os acessos de cada operação.

Depois de revisar os arquivos, criar o commit e a tag, publique a branch e a tag com o mesmo nome da versão.

```sh
docker compose --env-file ../.env --profile tools build github
docker compose --env-file ../.env --profile tools run --rm -T github status
docker compose --env-file ../.env --profile tools run --rm -T github push --branch main --tag v0.21.0
```

Para criar a página da versão, use `github release --tag v0.21.0 --notes RELEASE_NOTES.md` no mesmo comando Compose. O token fica no `.env`, fora do Git e do contexto de construção.

## Autorizar uma pasta de projetos

No monitor, use **Novo projeto → Adicionar pasta pelo Finder…**. Confirme a pasta no Mac que executa o servidor. Clique em **Usar esta pasta** e informe o nome. Para uma instalação já conectada, reinicie o servidor e abra o monitor novamente. Se o cliente mantém uma lista antiga de ferramentas, atualize o conector.

O Finder requer uma sessão gráfica no macOS. Todos que usam o mesmo conector podem navegar pela pasta autorizada e suas subpastas. Escolha uma pasta de projetos. A lista local padrão é separada por usuário do Mac, workspace, porta, rótulo e configuração de raízes. Configure LOW_POLY_FINDER_LABEL para distinguir conectores. LOW_POLY_FINDER=0 desativa o recurso e ignora permissões adicionais. As pastas previamente configuradas continuam disponíveis.

Em Docker, defina LOW_POLY_PROJECTS_DIR no .env com o caminho absoluto da pasta do host e recrie o contêiner para atualizar a montagem. Em servidores sem Finder, use o navegador de pastas do monitor nos locais disponíveis.
