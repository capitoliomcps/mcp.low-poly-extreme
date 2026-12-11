# Usar o LOW POLY pela conversa

O motor pode criar cenas, mostrar prévias e exportar arquivos sem abrir o painel. Este repositório inclui um plugin local chamado **LOW POLY — Chat local**, com as instruções desse fluxo e um iniciador nativo. O painel continua disponível quando você quiser desenhar a trajetória.

## O que a instalação confirma

O plugin local usa MCP por `stdio` e exige um executor local. A [documentação de plugins desktop](https://developers.openai.com/plugins/deploy/desktop-only) limita plugins desse tipo a conversas que executam localmente. Instalar no Codex ou vê-lo no catálogo do aplicativo **não comprova** que uma conversa no modo Chat hospedado possa utilizá-lo. Verifique essa disponibilidade numa conversa nova, com sua conta e versão do aplicativo.

Para Chat hospedado, é necessária uma conexão MCP por HTTP/túnel registrada no ChatGPT e autorizada para a conta. Essa conexão é separada do cadastro local; este pacote não cria um cadastro remoto nem declara um identificador fictício. As instruções atuais de conexão estão no [guia oficial de MCP](https://learn.chatgpt.com/docs/extend/mcp).

## Conexão para Chat hospedado, sem Work

**Escolha a conexão certa:** selecionar apenas **LOW POLY — Chat local** não liga o Chat ao túnel. Esse pacote inicia o motor por um processo local e exige executor local. Para Chat sem Work, crie e instale o plugin MCP pelo túnel conforme os passos abaixo; dê a ele um nome distinto, como **LOW POLY — Chat via túnel**, e selecione essa conexão com `@`.

Se a conversa reconhecer o nome do plugin, mas disser que `get_low_poly_status` e `open_low_poly_director` estão indisponíveis, confira primeiro qual plugin foi selecionado. Se foi apenas **Chat local**, habilitá-lo novamente ou reiniciar a conversa não substitui o cadastro da conexão remota. Um túnel saudável com zero solicitações é evidência de que nenhuma chamada chegou ao motor por esse caminho; não comprova uma falha das ferramentas. No plugin MCP criado pelo túnel, use a página de detalhes para atualizar a lista de ferramentas quando necessário.

Use o serviço HTTP nativo do motor e o [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels), mantendo o motor na máquina que contém os projetos. O túnel faz uma conexão de saída; ele não exige publicar a pasta de projetos na internet. A conta e o workspace precisam permitir a conexão MCP e as ações solicitadas.

Antes de ativar, crie ou reutilize um túnel em [Platform → organização → Tunnels](https://platform.openai.com/settings/organization/tunnels), associado ao workspace ChatGPT correto. Para criar/editar são necessárias as permissões Tunnels Read + Manage; para executar o cliente e usar o túnel, Read + Use. Preencha no `.env` usado pelo Docker os campos `LOW_POLY_TUNNEL_ID` e `CONTROL_PLANE_API_KEY`. O primeiro identifica o túnel real; o segundo é uma credencial de execução com acesso ao túnel. Não coloque valores literais no chat, Git, pacote do plugin ou argumentos de comando. Confira também a configuração de autenticação HTTP do motor no `.env.example`.

Na instalação nativa, mantenha os dois serviços do Mac em execução. O primeiro inicia o motor Python no disco local. O segundo inicia o cliente oficial do túnel para a plataforma do host. Ambos leem apenas os campos necessários do arquivo de configuração compartilhado. No macOS, podem ser iniciados pelo launchd ou em dois terminais a partir do repositório:

```sh
python3 scripts/native-chat.py http --env-file ../.env
python3 scripts/native-chat.py tunnel --env-file ../.env --tunnel-client /caminho/do/tunnel-client
```

Baixe o executável macOS para sua arquitetura na [release oficial](https://github.com/openai/tunnel-client/releases/latest) e confira o SHA-256 do ZIP. O motor escuta em loopback na porta de LOW_POLY_HTTP_PORT (57883 por padrão). A saúde do túnel fica em http://127.0.0.1:57884/readyz. Para migrar uma instalação antiga, encerre apenas os serviços chat-http e chat-tunnel do Compose antes de iniciar os equivalentes nativos. O disco externo com os projetos precisa estar montado. Para liberar outra pasta no seletor do Chat via túnel, indique LOW_POLY_PROJECTS_DIR ou LOW_POLY_PROJECT_ROOTS no .env. LOW_POLY_OUTPUT_DIR define a pasta local de saída e, quando ausente, o motor usa output/ no repositório.

No diretório de plugins do ChatGPT, selecione **+ → Add custom MCP server → Connection: Tunnel** e escolha o túnel configurado, por exemplo **Low Poly Director Tunnel**. Na configuração padrão do túnel, o cliente recebe o Bearer local em execução e a descoberta OAuth está desativada: não configure um fluxo OAuth adicional; escolha **No authentication** para a conexão quando essa opção for oferecida. A autorização do túnel pela organização/workspace continua valendo, e o motor HTTP continua protegido pelo Bearer fornecido internamente.

Instale a conexão, abra uma conversa em modo **Chat**, selecione o plugin com `@` e peça “Confira a instalação do LOW POLY e mostre a ajuda”. Depois teste uma prévia de cena temporária. Só esse teste confirma a operação sem Work; a existência do serviço HTTP, do túnel ou do plugin local, separadamente, não comprova o resultado completo. Se a opção Tunnel ou o plugin não aparecer no Chat, confira a associação do túnel ao workspace e as permissões da conta; não conclua que a prontidão local concedeu esse acesso.

O túnel tem limite padrão de 10 MiB para o envelope serializado de cada resposta e prazo de 120 segundos por requisição. Use trabalhos de renderização com início/consulta para vídeos longos; entregue mídias pelos recursos oferecidos pelo cliente, respeitando o limite reportado pela ferramenta. Um MP4 grande pode permanecer salvo localmente mesmo que o Chat não consiga recebê-lo pelo túnel; download remoto maior exige uma entrega acessível ao cliente, sem expor a pasta inteira. Secure MCP Tunnel atende conexões privadas e testes, não a submissão pública de um plugin no catálogo universal.

## Configurar o plugin local

Instale as dependências Python de requirements.txt, Node, Chromium e FFmpeg conforme o guia de instalação e execute `npm ci`. No Python dessa instalação, rode `python3 scripts/install-chat-plugin.py`. O iniciador executa server.py com esse Python. A configuração fica em ~/.config/low-poly-director/chat.json.

Depois da instalação, abra uma conversa nova no aplicativo e procure **LOW POLY — Chat local** no seletor `@`. Se a instalação ainda não aparecer, reinicie o aplicativo. Confira separadamente se ele fica disponível no modo **Chat**: o teste de instalação local não representa esse teste de superfície.

## Dirigir e conferir

Peça, por exemplo: “Crie um pátio com uma casa, em Color, e mostre uma prévia aqui na conversa.” Continue com correções como “afaste a árvore da porta” ou “mostre o quadro 24 em profundidade”. O modelo usa `preview_low_poly_scene` para entregar a imagem, com projeto, cena e revisão explícitos. Color preserva a aparência dirigida; Clay e Profundidade são inspeções temporárias.

Para uma exportação longa, o chat usa `start_low_poly_render`, acompanha o identificador com `get_low_poly_render_job` e entrega os arquivos disponíveis por `get_low_poly_downloads` / `read_low_poly_artifact`. Não é preciso manter uma chamada de renderização aberta na conversa. Uma falha ou interrupção deve aparecer como tal, sem inventar conclusão ou repetir trabalhos automaticamente.

Os arquivos permanecem na pasta escolhida para o projeto. A prévia de profundidade e o MP4 têm 8 bits; o PNG de dados de profundidade tem 16 bits reais. Um caminho local não se transforma automaticamente em link público. A forma de exibição/download depende dos recursos de mídia e MCP oferecidos pelo cliente.

As instruções do plugin estão em [SKILL.md](plugins/low-poly-chat/skills/low-poly-chat/SKILL.md). A receita, a revisão e a conferência visual permanecem no servidor: o modo de conversa não muda os critérios de qualidade da cena.
