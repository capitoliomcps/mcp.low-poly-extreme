# LOW-POLY Extreme

**v0.21.0** · [Instalar e começar](AJUDA_INSTALACAO.md) · [Notas da versão](RELEASE_NOTES.md)

MCP local para dirigir cenas 3D low poly no chat, acompanhar a composição em um painel e exportar clipes de referência para IAs de vídeo. A cena é desenhada com Three.js e reproduzida em HTML. O FFmpeg codifica a captura do navegador em MP4.

## Revisão e laboratório

Use **Anotar quadro** em uma cena salva ou na montagem para registrar uma correção no tempo e na área exatos. A fila do projeto guarda a imagem e o histórico. Para testar câmera, foco, obturador e direção veicular, abra **Laboratório**. [Veja como usar a fila e comparar as duas versões da pista](REVISAO-E-LABORATORIO.md).

O Extreme funciona sem chaves de IA. Quem quiser usar OpenAI ou Gemini pode consultar o [guia do complemento local opcional](AJUDA_INSTALACAO.md#complemento-local-opcional) pelo chat com `get_low_poly_help(topic="private")`. O complemento é distribuído separadamente.

## Cinemateca de direção

[Consultar os estudos de Yojimbo, Metropolis, Bastardos Inglórios, Memento e Era uma Vez no Oeste](cinemateca/README.md) e [a proposta para Entre andares](cinemateca/entre-andares.md). O planejador `plan_low_poly_direction` pode devolver fichas por tema em `context.film_studies`. Para comparar sem as fichas, use `use_film_studies=false`. Elas não alteram o pedido, a cena ou as permissões. A consulta funciona sem os filmes originais. Veja também [como comparar a atuação com e sem rosto](cinemateca/README.md#ensaio-de-atuação-sem-rosto).

## Locomoção corporal · 0.20.0

Abra `marcha-dinamica` no Estúdio. Use um ou dois manequins UAL em tamanho natural sobre o piso, com orientação fixa. A trajetória inicial aceita um destino linear por ator. Em `body_interaction`, liste os IDs em `actors`, a ativação muscular em `activation` e a permissão de passo em `allow_step`, na mesma ordem. A cena pode ter até 12 segundos. Os tempos dos eventos são segundos da cena de origem, inclusive durante a câmera lenta.

Para ensaiar um tropeço, substitua `locomotion` no exemplo por este objeto.

```json
{
  "trip": {"actor": "ator", "foot": "R", "at": 1.35, "duration": 0.18, "force": 400},
  "resume_route": true
}
```

- Escolha `walk` ou `run` em `actor.gait`. O modo padrão `control: "dynamic"` assume o controle físico em `body_interaction.at`. No modo experimental `control: "hybrid"`, a marcha guiada prossegue até um evento exigir a simulação dos participantes. O monitor identifica a origem da pose como Guiada ou Física. A retomada mantém a trilha de poses até o fim da cena.
- Para ensaiar o ajoelhamento, use `kneel` no lugar de `trip`. Adicione `rise` com o mesmo `actor` e um instante posterior para solicitar a tentativa de levantar. Após tropeço, o comando de levantar pode aguardar o primeiro contato do corpo com o piso, excluídos os pés, e 100 ms com velocidade vertical da pelve abaixo de 0,25 m/s em módulo (`rise_waiting`). O tempo da manobra começa na entrada efetiva em `rise`. A auditoria separa o apoio do joelho no piso por pelo menos 50 ms (`kneel_supported`) da volta à postura em pé (`rise_complete`). Uma flexão parcial pode terminar com `kneel_incomplete` seguido de `rise_complete`. Em `check_low_poly_contacts`, `ok` avalia os contatos. Confira também `body_interaction.motion_outcomes` por ator e `motion_complete` para saber se as ações de ajoelhar e levantar observadas no trecho foram concluídas. Uma tentativa dispensada (`skipped`) ou sem desfecho visível (`unconfirmed`) não comprova recuperação.
- Com dois participantes, `assist` identifica `helper`, `target`, `gesture` e `delay` em segundos, com mínimo de 0,15. Os gestos são pressão frontal (`brace`), apoio inferior (`under`) e pega experimental do antebraço (`grip`). O gesto solicita a tentativa. O alcance e os contatos determinam se houve transferência de carga.
- Os cortes preservam a trilha original a 60 Hz em `pair-poses.json` e mantêm os participantes juntos. Para mudar o evento físico, edite a origem. As câmeras podem mudar sem recalcular a física.

### Revisão do movimento e do vídeo

Em `check_low_poly_contacts`, leia `body_interaction.motion_review` na mesma revisão usada para a prévia.

- `cues` relaciona eventos ao par de quadros de tela e à direção de reprodução. A contagem começa em 1. O relógio aplica o reverso editorial, a velocidade e o tempo capturado do corte, nessa ordem. Trechos congelados e saltos da montagem não disparam eventos. Cada travessia usa o intervalo aberto no menor tempo e fechado no maior.
- `episodes` começa pelos maiores picos acima de 3 mm. Cada sequência contínua de subpassos do mesmo ator e segmento conta uma vez. `peak_tick` é o índice do passo. A pose medida após esse passo tem `peak_seconds = at + (peak_tick + 1) / tick_hz`. Os eventos de comando continuam em `at + tick / tick_hz`. A âncora em `held_at_peak` indica uma restrição cinemática. Para revisar, peça um PNG por quadro de `preview.frames` com `preview_low_poly_scene` em `regions`. O contato pode durar menos de um quadro. Em cortes, o pico é recalculado com os subpassos percorridos. Na tomada original, os limites físicos globais continuam valendo.
- `flights` lista recepções na corrida antes da queda. Exige pelo menos 10 ms no ar com subida, descida e avanço, apoio unilateral por 10 ms nos 25 ms anteriores e carga no pé oposto por 10 ms com troca confirmada em até 40 ms. O limite é 5% do peso. A carga pode ser estimada em pé ancorado. A janela de evidência precisa caber em um trecho contínuo. `ok` confere tolerâncias de contato. A quantidade de voos isolados não atesta corrida sustentada.
- `running_sequences` resume cada corredor antes do corte de 64 itens. `unique_flights` conta decolagens distintas. `longest_chain` conta a maior sequência alternada em um trecho contínuo da montagem. Um retoque do pé livre ou um voo de pelo menos 10 ms sem confirmação interrompe a série. Repetir ou inverter o trecho não multiplica a contagem. Em empate vale a primeira série no tempo físico. Trilhas sem evidência de continuidade devolvem `null` quando há voos visíveis. A velocidade média longitudinal (`mean_speed_m_s`) cobre da primeira decolagem ao último pouso dessa série, incluindo os apoios intermediários. Com um único voo, cobre apenas o intervalo aéreo. Não mede a velocidade média da cena.
- `running_sequences[].step_slip` lista os pés com medições em passos encadeados, em ordem decrescente da maior distância de deslize. Para cada `foot`, `measured_steps` conta passos físicos distintos com ao menos um subpasso medido. `max_step` seleciona o passo de maior `distance_m` somando recepção e restante, do pouso (`landing_tick`) até antes da decolagem (`launch_tick`). `start_tick` é a decolagem anterior. As componentes `forward_m` e `right_m` mantêm o sinal físico. Nesse passo, `peak_phase` e `screen_frames` localizam o pico de velocidade para prévia em `regions`. Em empate vale o primeiro passo em ordem física e a primeira passagem completa na tela. O cálculo abrange todos os passos elegíveis antes do corte de 64 voos. Sem medições o campo fica ausente. Este diagnóstico não interfere no resultado de aprovação.
- Em `preceding_step.dynamic_slip` e `step_slip[].max_step`, `first_over_30mm` aparece no primeiro subpasso em que a distância dinâmica acumulada do pé desde o pouso supera 30 mm (tolerância numérica de 10⁻¹² m). Inclui a recepção e o restante do passo. Mudanças de direção somam distância. O marcador traz `tick`, `physical_seconds` pós-simulação do subpasso, `distance_m`, `phase`, `since_landing_ms`, `until_launch_ms`, `screen_frames` e `direction`. Os tempos medem intervalos físicos entre subpassos, incluindo lacunas de contato. Os quadros acompanham a passagem na montagem. Esse marcador serve para inspecionar o passo. O critério histórico por episódio e o resultado de aprovação permanecem independentes.
- `after_release` em `preceding_step.dynamic_slip` e `step_slip[].max_step` localiza o primeiro subpasso sem âncora após a última ancoragem do mesmo pé naquele passo. `first_free_tick`, `physical_seconds` e `screen_frames` apontam para a pose **após** esse subpasso. `until_launch_ms` mede o intervalo até a primeira pose em voo. `distance_m` soma o deslize desse subpasso inclusive até a decolagem exclusive. É uma parcela do total do passo, com possíveis lacunas entre contatos. Se `measured_ticks` for zero, faltam amostras para medir o arrasto nesse trecho. Sem transição observada antes do voo, inclusive em trilhas antigas sem esse registro, o campo fica ausente. A soltura da âncora pode anteceder a perda de contato com o chão.
- Em gravações novas, `after_release.projection` reparte `distance_m` em `translation_m` e `rotation_m`. A cada ponto de contato com o chão, o cálculo projeta a velocidade horizontal do centro de massa do pé e a contribuição do giro em torno dele na direção instantânea do deslize da sola. Um ponto parado contribui com zero. As projeções recebem os mesmos pesos de impulso normal que a distância antes da integração no tempo físico. Uma parcela negativa indica compensação e a outra pode exceder o total. Por exemplo, −4 mm e +17 mm resultam em 13 mm. A decomposição descreve o movimento do pé inteiro, sem isolar o torque de uma articulação. Se faltar a projeção de qualquer amostra do trecho ou o trecho estiver sem medições, o relatório omite `projection`.
- Quando há medições de giro em todos os subpassos medidos do trecho, `after_release.rotation_axes` detalha apenas a parcela `projection.rotation_m`. O giro em torno do eixo vertical Y do mundo contribui com `vertical_m` e os giros em torno dos eixos horizontais contribuem com `horizontal_m`. Os dois valores têm sinal e somam a parcela rotacional já contabilizada. A decomposição usa a velocidade angular do pé em relação ao mundo. O amortecimento articular depende também do movimento da canela. Gravações anteriores preservam a leitura original.
- Com essa mesma cobertura, `after_release.vertical_peak` marca o primeiro subpasso de maior contribuição em módulo do giro vertical ao deslize. `projection_m_s` guarda o sinal da projeção e `slip_speed_m_s` mede a velocidade de deslize simultânea. As demais componentes podem compensar o giro. Por isso, a projeção pode ser negativa ou superar a velocidade total em módulo. `tick`, `physical_seconds` e `screen_frames` localizam esse instante em cada passagem, inclusive no reverso. O pico de velocidade do passo pode ocorrer em outro instante.
- `after_release.first_10ms` mostra quanto do deslize já ocorreu no início da soltura. A janela começa em `first_free_tick` e cobre o número inteiro de subpassos mais próximo de 10 ms, inclusive lacunas sem carga. `duration_ms` informa a duração física real e `measured_ticks` conta apenas subpassos com contato elegível. `distance_m` e a parcela assinada do giro vertical `vertical_m` já integram os totais do trecho. O campo exige a mesma cobertura de `rotation_axes`, uma janela completa antes da decolagem e ao menos uma medição nessa janela. Pausas e reversos preservam a ordem física.
- Cada voo novo inclui `launch_speed_m_s` e os deslocamentos longitudinais do corpo rígido do pé em relação ao centro de massa no último subpasso antes do voo (`exit_foot_offset_m`) e no primeiro do pouso (`landing_foot_offset_m`). Valores negativos indicam posição atrás do corpo na direção da rota. Esses valores não representam o centro de pressão.
- Em dois voos encadeados no mesmo trecho, `flights[].preceding_step` compara a decolagem anterior (`start_tick`) à atual. Inclui duração (`duration_ms`), velocidade média longitudinal (`mean_speed_m_s`) e variação de velocidade entre as saídas (`launch_speed_delta_m_s`). Um valor negativo indica perda de velocidade ao longo da rota, inclusive no reverso editorial. `landing_to_launch_ms` mede o intervalo do pouso anterior até a saída atual e pode incluir instantes sem carga. O campo fica ausente na primeira saída, após interrupções ou sem dados suficientes.
- Em `preceding_step.speed_change`, `flight_m_s` mede a variação longitudinal do centro de massa entre a saída anterior e o último subpasso no ar. `reception_m_s` inclui o primeiro toque (`landing_tick`) e vai até `reception_end_tick`, inclusive. A janela de 20 ms usa o número inteiro de subpassos mais próximo e informa a duração real em `reception_ms`. `remaining_m_s` cobre o restante até a saída atual. A soma corresponde a `launch_speed_delta_m_s`. Os valores medem o movimento do corpo e podem incluir períodos sem carga ou com o pé ancorado. Não atribuem força a uma articulação. A divisão fica ausente em trilhas antigas e quando a janela não cabe antes da próxima saída.
- `preceding_step.dynamic_slip` separa o deslize do pé que pousou (`foot`) em duas partes. `reception` inclui do primeiro toque até `reception_end_tick`. `remaining` vai do subpasso seguinte até o último antes da decolagem. Cada parte traz `measured_ticks`, `distance_m`, `forward_m` e `right_m`. Com zero medições, os valores acumulados são zero e não demonstram aderência. O detalhe exige voos encadeados no mesmo trecho, janela de velocidade completa e registros de contato do pé. Se houver medição, cada parte aponta o pico de velocidade tangencial em `peak_speed_m_s`, `peak_tick` e `peak_seconds`. Use `screen_frames` para inspecionar o par de quadros da passagem atual, inclusive em reverso. Um replay repete o detalhe por passagem. Para totais sem duplicação, use o resumo por pé.
- `dynamic_slip` mede o deslize por pé de corredor antes da queda, nos subpassos visíveis. Entram pontos sem âncora, com impulso normal positivo e distância de contato inferior a 2 mm. A velocidade do ponto inclui a rotação do pé. Em cada subpasso, o impulso normal pondera a média das velocidades tangenciais. `distance_m` acumula os módulos, enquanto `forward_m` e `right_m` integram as componentes com sinal na direção da rota e à direita. Valores longitudinais negativos indicam deslizamento para trás, inclusive no reverso editorial. `peak_speed_m_s` localiza o pico instantâneo em `screen_frames`. No resumo por pé e nas fases do passo, `peak_forward_m_s` e `peak_right_m_s` são as componentes com sinal nesse mesmo subpasso. O sinal acompanha a rota física, mesmo na reprodução reversa. Pontos de contato que se movem em sentidos opostos podem se compensar na média das componentes. Por isso, o módulo do vetor médio pode ser menor que `peak_speed_m_s`. Em empate vale o primeiro subpasso em ordem física. Com `measured_ticks=0` não houve medição elegível. A ausência de `dynamic_slip` pode indicar uma trilha anterior ou sem corrida. Os totais acumulados não substituem `max_stance_slip_m`, que mantém seu critério por apoio.
- `coverage` indica se houve subpassos percorridos (`substeps`), trilha antiga (`legacy`), apenas referência guiada (`reference_only`) ou nenhum cruzamento da física (`no_crossing`). Cada lista mostra até 64 itens e declara as omissões. As trilhas antigas continuam legíveis. Para obter os novos diagnósticos, é preciso uma nova simulação da origem.

Nos vídeos de cena exportados pelo renderizador principal, `get_low_poly_render_job` devolve `result.render.verification`. O FFmpeg decodifica o MP4 antes da entrega e exige a contagem de quadros prevista. `largest_changes` destaca até três pares para inspeção pela diferença de luminância em nove regiões numeradas de 1 a 9 em ordem de leitura. `longest_identical_grid` registra a maior repetição exata na grade reduzida de 72 × 45. Cortes e pausas podem ser intencionais. A análise automática sempre informa `visual_inspected=false`. Vídeos de profundidade usam outro fluxo.

## Conferência de entrega · 0.19.4

- Em `examples/apoio-multiplo.json`, chame `check_low_poly_contacts` para a revisão desejada. Em `body_interaction.motion_review`, `cues` situa os eventos e `episodes` lista até 64 excessos no piso por profundidade. Cada pico acima de 3 mm nos subpassos percorridos reprova a conferência. Para verificar a malha, use `preview_low_poly_scene` em modo `regions` em cada quadro indicado por `screen_frames`, na mesma revisão. O pico nos colisores pode ocorrer entre as duas poses.
- Os quadros de tela começam em 1. O diagnóstico acompanha velocidade, captura e reverso editorial, ignora saltos de montagem e não soma tempo físico nas pausas. Eventos podem reaparecer no reverso. Cada subpasso conta uma vez. A cobertura `legacy` indica uma trilha sem essas medições, e `no_crossing` indica que o trecho não percorreu subpassos. A conferência das poses continua disponível.
- Para MP4 de cena, consulte `result.render.verification` em `get_low_poly_render_job`. O FFmpeg confere a contagem antes da entrega. `longest_identical_grid` indica a maior repetição da grade de luminância de 72 × 45. `largest_changes` aponta até três transições numa divisão 3 × 3 numerada de 1 a 9 por linha, a partir do alto à esquerda. Uma pausa ou um corte intencional pode aparecer aqui. A revisão visual cabe ao diretor.

## Multicontato · 0.19.0

Comece pelo exemplo `apoio-multiplo`. O bloco opcional `body_interaction.multicontact` seleciona o gesto (`palms` ou `brace`), a rigidez por ator (`stiffness`, 250 a 12.000 N/m), o amortecimento (`damping`, 0 a 1) e os coeficientes de atrito estático e dinâmico (0 a 2). Use `release` para programar a soltura em segundos da cena, após `at`. Sem esse bloco, o motor mantém o comportamento da 0.18.

Confira as superfícies e o deslizamento com `check_low_poly_contacts`. Uma continuação preserva os dois atores juntos. A câmera pode mudar sem repetir a simulação. Para transportar a revisão, mantenha `pair-poses.json` ao lado de `scene.json`. O ZIP inclui os dois e a abertura confere o SHA-256 da trilha.

O gesto `palms` começa com as palmas direitas em apoio. Em `brace`, a mão direita de cada ator encontra a esquerda do outro. Cada manequim tem oito regiões com compressão local. O curso chega a 4 mm nas palmas, 6 mm nos antebraços, 8 mm nos ombros e 5 mm nos pés. Os outros nove segmentos permanecem rígidos. A deformação do piso tem orçamento próprio de 3 mm.

Na 0.19.2, a soltura começa com um recuo das palmas antes de os punhos girarem e os braços baixarem. O gesto mantém a duração de meio segundo. A simulação desconta a sobreposição natural dos volumes de colisão quando o braço volta à pose de repouso. Ao cair, o personagem recupera a colisão rígida desse par assim que as superfícies se separam. A métrica `metrics.contacts.max_standing_overrun_m` mede o excesso acima do curso da almofada enquanto esse ajuste está ativo. As revisões já gravadas mantêm a física original.

Use **Marcar contatos** para ver as forças no monitor. Os marcadores ficam fora das capturas e do MP4. O detalhe do indicador identifica os dois segmentos, o estado de atrito e a compressão de cada lado. Uma mesma região pode participar de vários contatos no mesmo quadro. O desenho limita a soma dos deslocamentos ao curso da região.

A simulação identifica cada par de segmentos. A reprodução agrupa pontos próximos que compartilham uma região, registra a divisão e a fusão dessas áreas a 60 Hz e mantém o histórico de força nos pares originais. Os eventos físicos usam o relógio de 960 Hz. As guias Clay descrevem as mudanças visíveis na ordem da montagem.

## Apoio em dupla · 0.18.0

Carregue `apoio-em-dupla` com `get_low_poly_example`. Publique com `create_low_poly_scene` e abra a revisão no monitor. Os campos de `body_interaction` definem os dois atores em ordem, o início em segundos-fonte (`at`), a ativação individual (`activation`, de 0 a 1), a permissão de passo (`allow_step`), o esforço do primeiro ator em newtons (`push`, de 0 a 450) e o atrito (`friction`, de 0,1 a 2). Parta da disposição do exemplo no piso plano do Estúdio. A cena aceita até 12 segundos e apenas os dois manequins UAL.

Com a ativação do exemplo `[1, 0.5]` e atrito 0,8, use 100 N para apoio, 300 N para passo com `allow_step: [false, true]` ou 450 N para queda com `allow_step: [false, false]`. A força aplicada à pelve do primeiro ator dura 0,4 s e respeita o limite de atrito. Os pés ficam ancorados enquanto há apoio. O passo guia uma perna por cinemática inversa e pode alterar o momento total. A compressão local das palmas é visual e o impulso informado considera a componente normal do contato.

A publicação calcula as duas trilhas juntas a 960 Hz. O monitor lê as poses a 60 Hz. Para comparar a direção, altere um controle por vez na origem, publique outra revisão e consulte `check_low_poly_contacts`. A auditoria verifica os limites de 5 mm entre atores e 3 mm no piso por ator. Confira os quadros próximos do pico de esforço e da soltura.

Em `continue_low_poly_scene`, selecione os dois personagens. `pose` mantém o quadro e `motion` copia até 240 quadros do trecho escolhido. Alterações físicas exigem uma nova simulação na origem. As versões anteriores de `fall` e `soft_contact` continuam disponíveis separadamente.

## Queda articulada · 0.17.0

Carregue `tropeco` por nome e publique com `create_low_poly_scene`. O campo `fall` seleciona o ator, o instante em segundos-fonte (`at`), o pé temporariamente retido (`foot`, L ou R), a ativação global (0 a 1) e o atrito (0 a 2). Use um único manequim original no Estúdio em piso plano por até 12 s. O MCP gera a trilha na publicação. Prévia avulsa sem trilha mostra só a marcha. O monitor, o MP4 e a continuação de pose ou movimento leem a mesma trilha a 60 Hz calculada a 240 Hz. A retomada reproduz a tomada gravada. Para mudar a física, revise a origem.

Use `fall.drive` com campos `arms`, `legs` e `trunk` de 0 a 1 para substituir a ativação global. Com `allow_step: true`, se a estimativa indicar um passo possível e houver 0,6 s disponíveis, a marcha desacelera até a postura em pé. É uma resposta dirigida, sem planejamento de obstáculos.

O piloto usa 17 corpos com caixas, juntas esféricas com resistência angular e piso rígido. A retenção do tornozelo dura até 180 ms. A malha cede localmente até 3 mm no piso. A auditoria mede a penetração residual. Não há autocontato, garantia de apoio das mãos ou retorno automático à postura em pé.

Em `apoio-articulado`, escolha `body_response: supported` e adicione `activation: [1, 0.5]` em `soft_contact` para experimentar a resposta bilateral de troncos com pés fixos. O contato entre dois atores usa um modelo reduzido separado da queda. Para estimar o passo em uma cena de marcha, execute `node scripts/check-balance.mjs cena.json ator 20` com o ID e o quadro-fonte. O diagnóstico usa apoio virtual na caminhada e não modifica a animação.

## Contato articulado · 0.16.0

Abra [apoio-articulado](examples/apoio-articulado.json) pelo nome com `get_low_poly_example`. Consulte `get_low_poly_help(topic="contact")` para reproduzir e auditar o gesto.

No Estúdio, acrescente `"palm_stiffness": [2400, 1200]` ao bloco `soft_contact` de uma cena com os dois modelos originais em pé e as mãos direitas frente a frente. A ordem é a de `actors`. Se o campo estiver ausente, a cena mantém o comportamento da 0.15.0.

O piloto usa duas molas de 250 a 12.000 N/m e braços assistidos de 6.000 N/m. São parâmetros artísticos. Cada punho recebe um avanço dirigido de até `compression × 20 mm`. A resistência das superfícies reduz o avanço e ajusta a flexão dos cotovelos por cinemática inversa. O limite de deslocamento é 4 mm por lado. O contato é aproximado por um plano comum, com deformação local dos vértices que passam desse plano. O modelo é quase estático e não simula o equilíbrio do corpo inteiro.

Para ativar também a reação dos braços, acrescente `"arm_response": "spring"` junto com `palm_stiffness`. A força estimada alimenta uma mola angular amortecida a 240 Hz no tempo-fonte. O plano de flexão de cada cotovelo gira até 15° ao redor do eixo entre ombro e punho. A mão segue o alvo. O gesto admite até 120 segundos de pressão. O integrador recompõe o movimento pelo tempo original durante cortes e buscas. A auditoria registra a maior rotação em radianos e o impulso estimado por mão em N·s nos quadros de contato observados. O impulso é uma estimativa para inspeção. O tronco e os pés continuam fixos e não recebem esse impulso. A resposta suaviza o giro a partir de 12°. A auditoria conta esses quadros em `articulated.limited_frames` e lista em `short_phases` as aproximações e separações inferiores a 0,25 s. Restaurar apenas os ossos não restaura a superfície pressionada. Para recuperá-la, redesenhe o quadro com o tempo de contato original, como na continuação da cena.

Com `"arm_response": "spring"`, acrescente `"body_response": "supported"` para transmitir a carga ao tronco. A altura das mãos em relação ao quadril define o braço de alavanca. Uma mola angular amortecida distribui o giro pela pelve, coluna e tórax, com recuo limitado pelo alcance das mãos. As pernas compensam o giro para manter o apoio. Este modo simula inclinação e recuperação com base fixa. O braço de alavanca é zero para contatos abaixo do quadril. O teste inicial de alcance usa a postura ereta.

Para estimar a distribuição de peso, troque para `"body_response": "balanced"`. O motor estima o centro de massa pelos segmentos do rig e aplica uma correção proporcional na coluna antes de reposicionar a mão. A estimativa quase estática usa massa nominal de 70 kg por ator, força horizontal na altura da palma e solas aproximadas pelos 25 mm inferiores da malha em escala original. Os parâmetros são artísticos. A base conservadora considera a faixa longitudinal comum às duas solas e a distância lateral entre os centros dos pés.

Em cada quadro, `stance.foot_share` traz as frações de carga esquerda e direita. A auditoria resume os picos individuais, que podem ocorrer em instantes diferentes, e a menor margem de apoio. Margem negativa durante o contato reprova a auditoria. O modo balanced mantém os pés fixos.

Com `"body_response": "recovery"`, reserve ao menos 1,2 s entre `release` e `end`. Quando a carga de pico multiplicada pela altura e dividida pelo peso nominal indica deslocamento superior a 25 mm, o pé direito recua até 11 cm e volta. O esquerdo permanece apoiado. É um gesto assistido em piso plano, sem queda livre. A auditoria mede o erro dos pés durante a recuperação e os picos de braço e tronco durante o contato.

Cada palma recebe uma pequena superfície triangular na cópia da malha. A auditoria verifica seus três vértices acima de 0,12 N de carga estimada e sinaliza apoio incompleto em `incomplete_frames`.

A auditoria informa a força estimada, o maior deslocamento de cada lado e os quadros em que o alvo ficou fora de alcance. A continuidade de movimento reproduz o tempo das mãos. Os modelos GLB originais permanecem intactos.

## Continuidade física · 0.15.0

Em cenas com voo, abra **Continuar do quadro…** e escolha **Retomar voo**. Escolha o quadro de partida, inclusive o último, e mantenha o objeto em voo na seleção. Pelo MCP use `continue_low_poly_scene` com `mode="flight"`.

A nova cena parte da posição e da velocidade física do instante escolhido. Vento, gravidade, resistência e sustentação permanecem ativos. A câmera e os demais objetos ficam na pose capturada. A duração e os FPS são os da origem. Câmera lenta, congelamento e reverso determinam o instante de partida, e o novo voo avança a 1×. Para emendar sem repetir o quadro do corte, comece o segundo trecho no quadro 2.

O piloto aceita altura inicial de até 100 m e velocidade de até 40 m/s por eixo. Em `flight-1`, escolha um quadro antes do pouso. Em `flight-2`, a retomada preserva a fase, o rumo, a atitude e o relógio dos comandos, inclusive na corrida, frenagem e parada.

Em cenas com reação física de carros, escolha **Retomar carros** (`mode="vehicles"`) depois do impacto. A nova simulação começa a 1×, inclusive se o corte veio de uma montagem em reverso. Os carros selecionados que já têm uma trilha física retomam a velocidade, o giro e a rotação das rodas. Os outros carros seguem o restante das rotas. Peças físicas com eventos de pose mantêm forma, escala, massa e movimento. A câmera e o restante do cenário ficam fixos. A seleção deve incluir pelo menos um carro com um intervalo físico completo.

Confira `summary.contact_history` na resposta de **Retomar carros**. O valor `replayed` indica que o motor reproduziu o histórico de contatos e conferiu as poses na emenda. Na seleção parcial, o motor mantém a participação de todos até o corte. Depois desativa os corpos excluídos, inclusive as rodas, e grava apenas as trilhas selecionadas. Se um carro removido provocaria outra batida, a trajetória muda a partir desse encontro. Para carros que já passaram ao controle da física, a reprodução também aceita cortes fracionários com estado salvo, inclusive a 25 fps e em câmera lenta. Se ainda houver carros dirigidos ou peças físicas, prefira um corte alinhado aos passos da simulação. O valor `restart` indica que a física recomeçou do estado capturado, como pode ocorrer com uma trilha antiga ou um corte entre passos incompatíveis. Nesse caso, confira também a aterrissagem e os contatos seguintes na prévia. A pose inicial pode coincidir mesmo quando a trajetória posterior muda.

As novas trilhas registram velocidade e giro nos passos de 240 Hz que coincidem com quadros-fonte inteiros e no último passo. Nos cortes fracionários, os carros podem retomar do estado salvo do Rapier e simular os passos até o corte. Se as trilhas tiverem instantes de partida incompatíveis, houver peças com eventos de pose fora da grade ou faltar o estado salvo, o motor usa as velocidades do pivô ou estima o movimento pelo intervalo anterior. O limite de retomada é 150 m/s e 50 rad/s. Durante a colisão as forças podem mudar em poucos milissegundos. Aterrissagens após choques fortes são sensíveis ao ponto de corte. Para manter a sequência de quadros já simulados, prefira **Movimento e câmera**.

Trocar a câmera preserva as trilhas físicas da retomada. Rotas curvas e desvios são convertidos em até 240 keyframes. O primeiro quadro repete o instante do corte. Para manter a duração ao montar, entre no quadro 2 da continuação.

## Continuar uma cena

No monitor, selecione **Continuar do quadro…** e escolha um quadro da cena ou do vídeo montado. A segunda opção inclui o reverso editorial. Ambas respeitam as janelas de velocidade. A continuação entra no mesmo projeto, depois da origem, com histórico independente. O catálogo informa a revisão de origem e sinaliza quando ela muda.

- **Pose fixa** mantém a duração, os objetos e a câmera ativa no instante escolhido.
- **Movimento** transfere do quadro escolhido até o fim, limitado a 240 quadros incluindo o inicial. Para emendar sem repetir o corte na montagem, descarte um dos dois quadros coincidentes. A velocidade inicial informada em metros por segundo é a diferença entre as primeiras posições multiplicada pelo FPS.
- A câmera ativa e as transformações dos objetos são convertidas em keyframes. O contato dirigido entre palmas preserva a compressão. A reação de carros em movimento fica desativada na cópia para evitar recalcular impactos. Não são transferidos forças futuras, giro acumulado de rodas, câmeras alternativas ou cartões de direção. O piso especial de voo ou queda volta ao piso de estúdio.
- A passada de caminhada ou corrida dos atores originais é preservada. Para movimentos Pro, personagens universais, transporte, coreografia protegida, multidão, arquitetura procedural e articulações, use **Duplicar**. Revise o enquadramento antes de exportar.

No MCP, use `continue_low_poly_scene` com `project`, `scene_id`, `base_revision`, `frame` (a partir de 1), `timeline` (`scene` ou `video`) e `mode` (`pose` ou `motion`). Para retomar após uma interrupção, confira a origem no catálogo antes de criar outra cena.

Em **Levar para a continuação**, escolha todos, somente ambiente e câmera ou uma seleção de objetos. Pelo MCP, omita `object_ids` para todos, envie uma lista de IDs para selecionar ou uma lista vazia para conservar só o ambiente e a câmera. Os dois atores do contato entre palmas precisam ficar juntos.

Use `audit_low_poly_continuity` para comparar a continuação à sua primeira revisão. O relatório identifica mudanças na origem, objetos adicionados ou removidos e campos alterados. É uma comparação dos dados salvos. A avaliação artística de raccord continua com o diretor.

Em **Gerir cenas**, use **Aprovar e proteger** para bloquear novas revisões da cena. Para criar uma variação sem mexer na aprovação, duplique ou continue a cena. Use **Desproteger** para retomar a edição da original. Pelo MCP, chame `approve_low_poly_scene` com a revisão atual e `approved` ligado ou desligado.

## Direção no chat e painel lateral

Com o MCP cadastrado, peça **“Abra o LOW POLY DIRECTOR”** para ver o projeto na lateral. Você pode discutir uma ideia, pedir um plano ou mandar compor a cena. Ao autorizar a criação, o modelo publica a primeira composição assim que a intenção e a disposição dos elementos estiverem claras. Continue orientando pelo chat para ajustar ambiente, formas, câmera e ação na mesma cena. Cada revisão aparece no painel, que adapta a frequência das consultas à atividade no monitor. Use a barra de tempo para conferir o movimento enquanto trabalha.

Clique no nome do projeto para escolher o nome e **onde salvar** antes da primeira cena. Use **Escolher pasta**, navegue até o local desejado e confirme **Usar esta pasta**. O painel mostra o caminho completo da pasta que será criada. Cenas, referências e exportações ficam juntas nesse local. Projetos existentes conservam sua pasta.

Em **Aparência**, escolha **Clay** ou **Color** para a cena e para cada elemento. Uma cena em Clay pode manter objetos selecionados em Color. A regra inicial é **Perguntar ao inserir**: cada novo elemento aguarda sua escolha, pelo chat ou pelo painel, antes de aparecer. **Tudo Clay** ou **Tudo Color** aplica à cena inteira e mantém a regra nas próximas inserções. As cores originais ficam salvas para alternar os modos sem reconstruir a modelagem. A aparência funciona com qualquer iluminação e também é respeitada nos PNGs e MP4s.

O painel está registrado como aba da conversa nos clientes que oferecem a extensão de painéis MCP. Na instalação do Codex com o recurso experimental, `codex features enable enable_mcp_apps` habilita o suporte. O cliente decide como posicionar a tela e quando carregar uma configuração nova. A aba **LOW POLY DIRECTOR** pode ser aberta também no seletor de painéis da conversa, quando o cliente oferece esse acesso. [Documentação dos painéis da conversa](https://developers.openai.com/plugins/build/extensions).

Anexe PNG, JPEG ou WebP de até 5 MiB em **Referências**, pelo botão ou arrastando o arquivo. Escolha **Ambiente** para orientar a aparência do lugar ou **Trajetória** para indicar deslocamento, câmeras e direção do olhar. Em Trajetória, acrescente uma legenda, como “a câmera B segue a linha azul e olha para a porta”. O modelo recupera a imagem e a legenda para interpretar o desenho no contexto da conversa. Também é possível enviar a imagem no próprio chat. Assim que o agente criar ou ajustar a cena, a interpretação aparece no visor 3D.

No monitor, abra **Trajetória** para desenhar sobre uma vista de cima do próprio ambiente. Escolha a câmera, personagem ou objeto que vai percorrer o caminho e arraste ou marque pontos com cliques. Use a roda do mouse para aproximar a planta e **Shift + arrasto** para deslocá-la. Você pode arrastar pontos de uma rota existente, **Redesenhar**, **Cancelar** ou **Aplicar percurso**. Ao aplicar, a trajetória vira movimento na cena e pode ser conferida com a reprodução e a barra de tempo. O traço define o percurso no chão. A altura e os demais ajustes continuam disponíveis pelo chat.

**Fio na cena.** Em **Trajetória**, selecione um objeto e abra **Fio na cena** para ver o traçado pela câmera do take. Arraste uma âncora ou clique no chão para acrescentar um ponto no final. O tracejado claro indica o percurso dirigido, o laranja indica a edição e o pontilhado azul mostra a continuação já simulada. Use a linha do tempo para conferir o último trecho. A sobreposição pertence ao monitor. O PNG e o MP4 usam a imagem da cena.

Para repetir a prova, envie [examples/fio-de-ariadne.json](examples/fio-de-ariadne.json) como `scene` em `create_low_poly_scene` e abra o resultado em `open_low_poly_director`. Pause antes do impacto, escolha **azul**, clique em **Redirecionar daqui** e trace a continuação sobre o chão do monitor. **Ensaiar desvio** recalcula a reação dos dois carros. **Cancelar** volta ao estado salvo. **Aplicar percurso** guarda a revisão conferida. Em um projeto local, `sh scripts/run-local.sh --doctor` verifica as dependências antes de abrir o MCP.


O percurso pode ser **Reta** (os pontos ligados por segmentos, como antes) ou **Curva Bézier**. Na curva, cada ponto ganha alças que você arrasta na planta: **Suave** mantém as duas alças alinhadas, **Canto** permite uma quina. O objeto percorre a curva em velocidade constante, no mesmo relógio da cena, e começa e termina nos mesmos quadros. **Desfazer** e **Refazer** (ou Cmd/Ctrl+Z e Cmd/Ctrl+Shift+Z) voltam um gesto inteiro de cada vez. O atalho não age enquanto você digita em um campo.

Enquanto desenha, use **Planta** para editar e **Cena** para ensaiar: o monitor mostra o rascunho em 3D, com reprodução e barra de tempo, exatamente como ficará no vídeo. Nada é gravado durante o ensaio. **Cancelar** volta à cena publicada e **Aplicar** grava o rascunho ensaiado. Se outra revisão chegar enquanto você desenha, o rascunho fica marcado como desatualizado e o Aplicar é bloqueado, para que nada seja aplicado sobre uma cena diferente.

Para câmeras há **Manter direção** (padrão, a câmera desliza sem girar) e **Olhar para o trajeto**, em que ela gira acompanhando a curva. Os controles de giro e inclinação ajustam esse olhar. Lente, rolagem e altura não mudam.

Cada ponto da trajetória de uma câmera é um **marcador** numerado (C1, C2...) na planta, com o desenho da câmera apontando para onde ela olha e um resumo como `C2 ↓35° · Y−1,4 m`. Clique em um marcador para abrir o **Ponto de câmera**:

- **Giro local** e **Inclinação local** dirigem o olhar naquele momento e se somam ao ajuste geral. Pedem **Olhar para o trajeto**.
- **Altura Y**, em metros, sobe (positivo) ou desce (negativo) a câmera a partir da altura dirigida. Vale também em **Manter direção**, porque é posição, não olhar.
- **Nivelar ponto** zera só o giro e a inclinação daquele marcador. **Zerar Y** zera só a altura.

Entre um marcador e o seguinte, olhar e altura mudam aos poucos, no mesmo tempo do movimento. Assim um plano contínuo pode descer de drone olhando para baixo, passar sob a cabeceira de uma porta, nivelar dentro da casa e sair com um novo olhar. Arrastar um controle mostra o resultado ao vivo; soltar é um passo de Desfazer. Só selecionar um marcador não altera a rota publicada.

**Trajetória inicial.** O primeiro traço desenhado para cada câmera ou objeto fica guardado no histórico da cena, em todos os projetos, inclusive nos criados antes deste recurso. Se o percurso for mudando até perder o formato, **Voltar à inicial** põe esse primeiro traço em ensaio, exatamente como era (pontos, alças, tempos e olhar), e **Aplicar** volta a ele. **Sem traço** volta ao movimento original da cena, de antes de qualquer desenho. Nada é gravado até Aplicar, e a trajetória inicial continua disponível depois de qualquer volta.

Cada cena guarda até **10 trajetos com nome**. Salve o percurso atual ou o rascunho, teste outro e volte com **Carregar**: o trajeto carregado entra em ensaio e só é publicado ao Aplicar. Salvar a câmera com o movimento autoral guarda também a ausência de percurso, de modo que voltar a ele restaura a câmera original. Com a lista cheia, o painel pede qual trajeto substituir. Um trajeto que não cabe mais na cena (alvo removido ou duração menor) é recusado sem cortes.

A ficha mostra quantas câmeras existem e qual está ativa. Peça pelo chat para adicionar câmeras com nome ou escolher qual delas filma o plano. A cena guarda as alternativas em `cameras` e a escolha em `active_camera`; a câmera principal permanece disponível. Cada câmera pode ter seu próprio percurso.

> Abra o LOW POLY DIRECTOR no projeto “curta”. Use o meu rascunho para montar uma rua com dois carros e uma moto. Quero ver primeiro a composição. Depois faça a câmera sair de trás da moto e subir quando ela mudar de faixa. Exporte sete segundos de referência.

## Cenas e biblioteca do projeto

**Nova cena** mantém a pasta e abre um palco vazio. Descreva a nova composição no chat para gravar sua primeira revisão. Para variar uma cena existente, escolha **Duplicar**. A cópia recebe outra identidade e histórico, preserva as poses simuladas e usa os cartões e trajetórias salvos no momento da cópia. Exportações, instruções de direção e referências específicas da cena ficam na origem.

Em **Gerir cenas**, renomeie, ordene ou arquive. Para restaurar, inclua as arquivadas na lista. Um monitor aberto acompanha a cena selecionada. Aplique ou cancele ensaios antes de trocar. **Salvar e começar outro projeto** abre o seletor de pasta e nome. Só as revisões aplicadas ficam salvas.

### Reutilizar um elemento

1. Em uma cena salva, abra **Biblioteca**, selecione um objeto e dê um nome curto, como `carro-azul`. Use letras minúsculas sem acentos, números, hífen ou sublinhado, começando por letra ou número.
2. Publique a definição. O nome identifica o elemento no projeto. Reutilizar o nome com dados diferentes publica outra versão do mesmo tipo. O objeto de origem permanece independente.
3. Abra outra cena salva no projeto, escolha o elemento e a versão e confira a prévia. Informe um ID livre e as coordenadas em metros. Clique em **Inserir na cena**. Se o painel pedir a aparência, escolha Clay ou Color para concluir.
4. Para atualizar uma cópia, selecione a versão de destino e a instância. **Adotar versão selecionada** preserva a posição e a trajetória. Se o mesmo campo mudou na cena e na biblioteca, resolva o conflito antes de aplicar.

A biblioteca guarda definições de objetos individuais. Não inclui as trajetórias, a posição, a orientação nem a simulação da cena. Objetos articulados ainda não são aceitos. Veículos com arquivos locais continuam dependendo desses arquivos. Preserve também as entradas ocultas `.project-assets/` e `.scene-catalog.json` nos backups da pasta do projeto.

## Como o modelo interpreta a direção

### Direção cinematográfica do Extreme 0.21

O [método de direção](direction_method.py) faz parte da inicialização do servidor MCP tanto por stdio quanto por HTTP. Uma nova sessão recebe as instruções sem anexar a bíblia. A [habilidade do plugin local](plugins/low-poly-chat/skills/low-poly-chat/SKILL.md) traz o mesmo fluxo. Para uma instalação já aberta, reinicie o servidor da versão 0.20 e reconecte o cliente. Conexões que usam outra instalação conservam o método daquela versão.

O assistente distingue fatos de hipóteses de subtexto, identifica o que cada personagem e o público sabem e traduz emoção em tarefa. A partir daí escolhe posição, lente, luz, composição e ritmo. Deve conferir gesto e consequência no formato pedido, informar o que conseguiu observar e deixar a aprovação artística com quem dirige.

**Atuação em cadeia.** Parta da ação interrompida e de quem já percebeu o estímulo. O que recua primeiro? O que tenta continuar? Diante do mesmo inseto, uma pessoa sozinha pode afastar a cadeira. Em público, pode terminar de servir o café com o braço estendido enquanto já tira os pés do chão. Ensaie a mudança de apoio, o atraso entre regiões e o que permanece depois da pausa. Reveja primeiro em plano inteiro sem som e depois na montagem com som.

Para eventos com participantes UAL, `check_low_poly_choreography` inclui `body_motion`. Cada janela localiza o maior deslocamento entre quadros consecutivos para nove pontos do corpo, antes e a partir do acento do evento. A medida em milímetros desconta o percurso e a orientação da raiz. O quadro indicado encerra o deslocamento. Valores arredondados para zero ficam sem quadro. A primeira amostra não tem deslocamento anterior. São até 32 janelas com pelo menos dois quadros. `omitted` conta as curtas ou excedentes. Picos ajudam a escolher onde olhar. Não indicam percepção, intenção, pressão no apoio ou aprovação estética.

Para um manequim dançando no lugar, use `channel=dance`, `repeat=loop` e `root=inherit` em uma sequência contínua de `ual1/Dance_Loop` e pausas `ual1/Idle_Loop` durante toda a tomada. No trecho dançado, `sway` vai de 1 a 1,4. Comece em 1. Compare o balanço da bacia, os joelhos e o atraso dos ombros antes de ampliar. Mantenha a base fixa, sem vínculos de antebraço ou saída de poltrona nesse ator. As tomadas antigas preservam os canais escolhidos.

**“Só atrase o corte para ela.”** Em uma conexão com montagem, o assistente consulta `get_low_poly_timeline` e preserva a atuação. Para salvar uma mudança autorizada usa a lista completa com `expected_version`. Sem essa capacidade, pode propor a decupagem. **“Faça a mão dela hesitar.”** A mudança é de atuação e exige verificar se o movimento está disponível. Uma direção escrita não demonstra que o manequim executou o gesto.

**Fotografia de uma tomada nova.** Em `plan_low_poly_take`, use `basis.scene.light_rig` para posicionar fontes que permanecem no lugar ao trocar de câmera. A operação `light` remove esse conjunto e aplica o preset escolhido. Em `basis.scene.scenery.groups`, repita peças estáticas para criar profundidade e oclusão. Mantenha elementos de contato e animação em `objects`. No manequim, `actor.finish` ajusta o material e a cor das juntas sem mudar `actor.color`.

**Revisão local do corte.** Se `cinema.review_timeline` estiver ativo, chame `review_low_poly_timeline` com `project`, `index_sha256` do recibo e `first` e `last` dos dois lados do corte (quadros inclusivos desde 1, até 8 s). O modo `av` entrega quadros e áudio quando houver trilha. Use `images` ou `text` conforme o cliente. Para julgar o movimento com e sem som, abra `movie_uri` via `resources/read` em cliente com reprodução de vídeo (MP4 integral até 16 MiB).

### Planejamento por conversa

Consulte `get_low_poly_capabilities` em `creative_direction` para ler o método completo. No planejamento por etapas, `guide` orienta a etapa pendente. Nos planos prontos, `directing_notes` traz lembretes conforme a ação. Esses lembretes ficam fora do registro `direction`. As instruções orientam o modelo conectado e dependem do suporte do cliente. Elas não aprovam cenas, concedem acesso ou executam ferramentas por conta própria.

O modelo de IA conectado interpreta a fala à luz da conversa. A ferramenta `plan_low_poly_direction` guia essa leitura e funciona apenas como consulta. O único argumento obrigatório é `request`, que recebe a fala literal. Para trabalhar com o que está na tela, o modelo informa o mesmo `project` do painel e pode indicar `scene_id` e `base_revision`. O argumento opcional `brief` reúne a interpretação e aceita preenchimento parcial ou completo. Na criação, `compose_low_poly_scene` recebe o pedido literal e monta no servidor os ambientes conhecidos, os detalhes recorrentes, a câmera e uma prévia. Assim, um cliente com poucos recursos não precisa listar cada poste, janela ou personagem.

O modelo identifica o que você quer fazer agora. As opções são conversar (`discuss`), planejar (`plan`), abrir o painel (`open`), inspecionar (`inspect`), criar (`create`), revisar (`revise`) e exportar (`export`). Se o modelo começar só pela fala, a ferramenta indica os próximos campos a preencher. Ele pode seguir as orientações por etapas ou entregar a leitura completa em uma chamada. O método distingue exigências e escolhas criativas, relaciona cada escolha a um efeito visível e recupera o contexto relevante da revisão.

Por exemplo, **“Por enquanto só planeje como mostrar que uma semente é levada pelo vento”** pede uma proposta. Uma leitura possível usa um talo imóvel como referência e mantém a semente de perfil ao se desprender. Mais tarde, **“Crie essa cena”** autoriza a composição. Já **“Só atrase a rajada em um segundo”** pede uma revisão pontual da ação, preservando o desenho da semente e o enquadramento.

Ao criar ou revisar, o modelo pode passar o objeto `direction` devolvido pelo plano para `compose_low_poly_scene`, `create_low_poly_scene` ou `revise_low_poly_scene`. A direção fica registrada naquela revisão e pode ser consultada com `get_low_poly_scene`. A composição automática também grava uma revisão visual: exclusões explícitas, presença do assunto e variação básica da prévia. Uma referência visual ainda precisa ser comparada por uma pessoa ou por um agente capaz de ver a imagem.

Uma direção parcial já pode produzir a composição inicial no visor. O modelo registra esse passe e continua refinando a mesma cena com as orientações seguintes. Pedidos como “só planeje” terminam na proposta no chat.

## Cena e exportação

- **Geometria.** Monte o assunto de cada projeto em peças facetadas do tipo `mesh`. Cada peça usa vértices locais, faces convexas ordenadas e material próprio, com cor, rugosidade, metal e emissão. A cena também pode usar ambientes e objetos prontos como ponto de partida.
- **Composição por descrição.** `compose_low_poly_scene` reconhece rua urbana, Manhattanhenge, vila costeira e terreiro da caatinga. O terreiro reaproveita a casa, a cerca, o telhado e a vegetação já modelados; galinhas animadas entram quando pedidas. Preserva pedidos como “sem pessoas” e “sem carros”; pessoas e veículos entram apenas quando pedidos para a cena atual. Para outros assuntos, informe `setting` e `subjects` com ID e tipo básico ou use `create_low_poly_scene` com malha autoral. O retorno `needs_subjects` não publica uma cena genérica.
- **Figuras.** Ao criar ou inserir um ator livre sem modelo explícito, o Extreme escolhe `actor.model=universal_pro`, o manequim original da Universal Animation Library Pro com 65 ossos. Para o manequim feminino da UAL 2 Standard, use `actor.model=universal_female`, como na [cena de caminhada](examples/manequim-feminino.json). Os 24 clipes se adaptam às medidas dos ombros e dos braços desse modelo. A [cena de aterrissagem](examples/manequim-pro.json) usa `actor.motion=Jump_Land`. Consulte os 24 clipes incluídos em `list_low_poly_character_motions`. Clipes explícitos seguem o tempo da cena. Os que terminam em `_Loop` se repetem e os demais conservam a pose final.
- **Gestos dirigidos.** Os dois manequins já podem usar os quatro gestos da UAL 2 Standard sem biblioteca externa. Consulte `list_low_poly_character_motions(library="ual2", state="packaged")` e use o ID completo e o canal indicado em `perform`. Veja os [gestos e canais](AJUDA_INSTALACAO.md#movimentos-incluídos-e-opcionais).
- **Locomoção.** Para caminhar ou correr ao longo de uma trajetória, deixe `motion` vazio e escolha `actor.gait=walk` ou `run`. A passada acompanha a distância e a escala do ator. O diretor controla o deslocamento. Para personalizar o dourado do corpo, use `actor.color` no modo Color. As articulações mantêm o azul acinzentado.
- **Compatibilidade.** Pilotos, passageiros, figurantes e atores simulados usam o corpo escolhido em `rider.model` ou `actor.model`. O nome antigo `female` seleciona o mesmo manequim que `universal_female`. Os nomes `male` e `universal_male` selecionam `universal_pro`. Os clipes livres cedem lugar às poses dirigidas durante as tarefas com apoios. A reprodução de trilhas físicas antigas adapta a trajetória da pelve e as rotações à UAL de forma aproximada. Ao publicar uma nova revisão da cena de origem, o Extreme recalcula as trilhas antigas que reconhece. Cortes já capturados preservam os dados originais. Para obter os novos contatos nesses cortes, refaça o corte a partir da revisão recalculada.
- **Biblioteca local.** `list_low_poly_library_assets` mostra os 150 modelos CC0 de natureza e os veículos guardados em `LOW_POLY_LIBRARIES`. `add_low_poly_nature_asset` insere uma árvore, planta ou rocha; `add_low_poly_vehicle_asset` insere um veículo local pelo ID do catálogo. Ambas as ferramentas seguem a escolha Clay/Color. Os arquivos GLB licenciados ficam no computador do proprietário; cenas com esses veículos entregam PNG/MP4, mas não incluem o visualizador HTML no ZIP ou nos downloads.
- **Direção.** Posição, escala, inclinação (`pitch` e `roll`), sombra, luz, mira e lente. A câmera e os objetos aceitam interpolação suave. `plan_low_poly_camera_move` e `direct_low_poly_camera_move` orientam órbita, aproximação, subida, descida ou acompanhamento de um assunto sem trocar a câmera nem reconstruir a cena. Percursos e cues existentes exigem edição explícita. Confira o movimento em vários quadros, principalmente junto a paredes e vãos.
- **Tempo.** A pose inicial corresponde ao quadro-fonte 1. Os keyframes usam quadros-fonte crescentes. Cada janela de velocidade tem início e fim em segundos do clipe final e altera o relógio de todos os objetos e da câmera. O MP4 mantém a duração `frames / fps`.
- **Coordenadas.** X e Y ficam no chão. Z aponta para cima. A rotação é em graus em torno de Z. A frente dos veículos aponta para +X no ângulo zero.
- **Arquivos.** Cada mudança cria uma nova revisão com JSON de cena e HTML offline. A exportação gera PNG e MP4 H.264, com pixels `yuv420p` e sem áudio. O MP4 é o arquivo a fornecer como referência a uma IA de vídeo compatível.
- **Exportar pelo painel.** Clique em **Exportar MP4**, junto à reprodução. A exportação usa a revisão exibida no momento do clique e permite continuar trabalhando. Ao terminar, o painel informa o local salvo e oferece **Baixar MP4** nos aplicativos que permitem downloads.

Os rascunhos orientam o agente na composição e permanecem disponíveis para revisão. O exemplo urbano mostra uma carenagem facetada, rodas vazadas, piloto, tráfego e um andaime na lateral da rua. O observatório aplica o mesmo motor a uma arquitetura costeira feita com malhas próprias da cena.

[Análise dos textos exibidos no vídeo](VIDEO-REFERENCE.md) · [Cena urbana](examples/cidade-em-movimento.json) · [Observatório costeiro](examples/observatorio-das-mares.json)

## Método de arquitetura reproduzível

O MCP oferece um método executável para arquitetura, acessível a qualquer agente. **Observar → separar evidências e suposições → parametrizar → modelar → conferir → guardar a receita.** A imagem precisa ser lida pelo agente: `observed_features` registra o que ele observou; o motor não finge extrair medidas ou reconhecer uma foto que não leu.

- `get_low_poly_architecture_method`: etapas, limites e esquema dos parâmetros.
- `plan_low_poly_architecture`: planeja sem publicar. Uma descrição reconhecível permite começar com apenas `request`; modelos mais avançados enviam os parâmetros completos.
- `generate_low_poly_architecture`: gera ruas, pátios ou volumes customizados, com implantação, bases, recuos, coberturas, pilastras, cornijas e janelas. Não adiciona pessoas nem carros. A escolha Clay/Color continua obrigatória quando não estiver respondida.
- `get_low_poly_architecture`: lê receita, versão do algoritmo, semente, observações, suposições e corredores caminháveis em metros.

Os parâmetros incluem `layout`, `seed`, `origin`, `heading`, `scale`, `length`, `width`, `sidewalk_width`, `buildings_per_side`, `building_depth`, `height_range`, `floor_height`, `window_spacing`, `lit_window_fraction`, `setbacks`, `roof`, `style`, `camera_height`, `look_height`, `lens`, `volumes` e `landmarks`. Estilos: `masonry`, `modern`, `rural`; coberturas: `flat`, `gable`. A escala é estimada por padrão. `scale_basis="measured"` exige `scale_reference` com a referência informada pelo diretor.

Novas receitas usam `architecture/2`, com `facade_mode="volumetric"`: paredes com espessura, espaço interno, lajes, vãos recortados, molduras sólidas, peitoris e vidro recuado. Parâmetros em metros: `wall_thickness` (0,24), `reveal_depth` (0,16, menor que a parede) e `frame_width` (0,07). `door_state="closed"` mantém a folha; `"open"` permite a passagem. `window_glass="recessed"` inclui vidro recuado; `"absent"` deixa o vão aberto. Nos lotes da rua, a entrada fica voltada para a calçada. Volumes customizados aceitam `entrance_side` (`front` = −Y, `left` = −X, `back` = +Y ou `right` = +X locais, antes da rotação). O gerador limita a quantidade de detalhes por edifício e a cena admite até 64 mil vértices autorais.

Mesma receita, versão e semente geram os mesmos objetos. Receitas `architecture/1` continuam em `facade_mode="legacy"` e reproduzem a geometria anterior. Para migrar, leia a receita, escolha explicitamente `facade_mode="volumetric"` e regenere numa nova revisão. Só os objetos da receita são reconstruídos; outros objetos, movimentos e câmera são preservados. `update_camera=true` permite reenquadrar quando solicitado. Cenas autorais antigas não são substituídas por esse gerador.

A revisão mede a integridade e a repetibilidade da receita, **não certifica semelhança com a foto**. O agente precisa conferir silhueta, hierarquia, proporções, luz e geometria, usando frente, lateral e oblíqua em Color, Clay e Profundidade. Uma prévia de profundidade acompanha a captura das novas receitas volumétricas; se falhar, a revisão avisa que precisa de conferência. O interior básico tem piso, lajes e cobertura: mobiliário, divisórias e ambientes específicos precisam de modelagem adicional.

No Codex e no ChatGPT, as regras de modelagem definem o piso de qualidade. O agente pode acrescentar volumes, malhas próprias e detalhes específicos da referência, conservando as verificações de escala, circulação, profundidade, continuidade e aparência. Os demais agentes seguem o método prescrito para cada família. A configuração de cada conexão determina esse perfil. O plugin e o túnel nativos já selecionam o perfil OpenAI. Para o cadastro direto no Codex, use `LOW_POLY_MODELING_CLIENT = "openai"` no ambiente daquele servidor. As outras instalações usam o perfil estrito por padrão.

## Uso pelo Chat, com painel opcional

O motor aceita criação, revisão, escolha de aparência, referências e câmera por ferramentas MCP, sem exigir o painel. O [guia de Chat](CHAT.md) inclui instalação do plugin local, conexão HTTP opcional, limites do Chat hospedado e exemplos de pedidos. A instalação local não comprova disponibilidade no modo Chat hospedado: esse modo exige conexão registrada na conta e teste real.

- `preview_low_poly_scene`: mostra um quadro como imagem na conversa, em Color, Clay ou Profundidade, preservando a revisão.
- `start_low_poly_render`: inicia MP4/PNG em segundo plano e retorna um `job_id` rapidamente. `get_low_poly_render_job` consulta o mesmo trabalho, inclusive de outra conexão. O servidor precisa continuar disponível; encerramento do contêiner é informado como interrupção, sem sucesso falso.
- `get_low_poly_downloads` e `read_low_poly_artifact`: entregam arquivos por identificador da revisão como anexos MCP. `include_project=true` monta um ZIP portável da revisão, sem credenciais, tarefas internas ou outras cenas.
- Com o perfil Docker `chat`, o serviço autenticado permite baixar arquivos grandes por links temporários exclusivos de cada arquivo. A origem padrão `127.0.0.1:57883` funciona no computador que executa o Docker; acesso de outro dispositivo exige uma origem HTTPS configurada. O token real permanece no `.env`.

## Profundidade geométrica

No monitor, **Color · Clay · Profundidade** são modos temporários de inspeção. Preservam a aparência autoral e suas exceções e não publicam revisões. Perto é branco, longe é preto; ajuste a faixa em metros ou inverta a leitura. Luz, cor, neblina e profundidade de campo não alteram o passe geométrico. Nenhuma cor ou sombra pintada serve como substituto de relevo real: registre dimensões e recuos compatíveis com a referência e confira paralaxe e oclusão em vários ângulos.

`export_low_poly_depth(scene_id, revision, project, video=false, frame=1, near?, far?, invert?, glass?)` usa a câmera ativa e a geometria animada daquela revisão. `scene.depth` pode guardar os parâmetros padrão. A faixa é fixa durante toda a animação, dentro do clipping da câmera (0,06–210 m), e os valores fora dela saturam. É Z linear na câmera, **não distância radial**. O fundo usa o limite distante.

- `depth-16.png`: PNG cinza de 16 bits reais, sem gama; `q = round(65535 × (1 − clamp((Z − near)/(far − near), 0, 1)))`, salvo inversão. Passo métrico `(far − near)/65535`.
- `depth.png`: visualização de 8 bits derivada do mesmo mapa.
- `depth.json`: faixa, inversão, tratamento de vidro, quadro, câmera/clipping, precisão e identificação da cena/motor usados.
- `depth.mp4` opcional: prévia H.264 de 8 bits do clipe completo, com `video=true` e `frame=1`. Compressão e contornos podem reduzir a precisão; não substitui o PNG de dados. Para outro quadro, use `video=false`.

`glass="surface"` mede o vidro como superfície; `"ignore"` ignora somente malhas explicitamente marcadas `depth_role="glass"` no passe de profundidade. Novas fachadas e vidros dos veículos nativos têm essa marcação. Materiais antigos permanecem superfícies até serem marcados; a cor não determina o papel. Mapas novos são guardados por revisão, parâmetros, quadro e versão do motor. A exportação reconstrói seu visualizador a partir da especificação salva e preserva o HTML antigo e a cena. Consulte `get_low_poly_help(topic="depth")` para o fluxo guiado.

## Multidões depois da arquitetura

`plan_low_poly_crowd` planeja sem alterar a cena. `generate_low_poly_crowd` aplica o plano com a `base_revision` atual. `get_low_poly_crowd` recupera a receita por grupo. O método `crowd/1` guarda semente, parâmetros resolvidos e IDs; a mesma receita, relógio da cena e obstáculos reproduzem as posições e os movimentos.

Defina `count` ou `density` (pessoas/m²), `areas` (corredores com caminho XYZ, largura em metros, faixas e sentido), `speed_range` (m/s), escala uniforme, variação de altura, afastamento e obstáculos circulares adicionais. Sem áreas explícitas, uma receita arquitetônica pode fornecer as calçadas. Cenas autorais e volumes customizados exigem corredores declarados. A densidade é convertida para uma quantidade resolvida na receita salva.

O parâmetro `female_fraction` define a probabilidade de cada figurante usar o modelo feminino. O motor reutiliza manequins UAL, com alturas, cores, velocidades, partidas e fases de passada individuais. A passada acompanha a distância. O planejamento confere todos os quadros-fonte e reserva envelopes conservadores de atores, veículos e árvores nativos existentes. Malhas autorais e cenários de presets precisam de obstáculos declarados; não há percepção autônoma da geometria. Se a quantidade não couber, retorna `needs_adjustment` e **não publica um grupo parcial**. A regeneração altera apenas o grupo identificado, preservando arquitetura, câmera, outros elementos e relógio. Clay/Color segue a regra persistente.

## Vegetação e veículos com critérios de forma

`get_low_poly_asset_rules` expõe o método por família: referência e silhueta → construção → variação controlada → implantação → conferência visual. Também está na ajuda guiada, nos tópicos `assets` e `crowds`.

- **Vegetação:** `kind="tree"` com `vegetation` gera copa larga (`broadleaf`), conífera (`conifer`) ou palmeira (`palm`). Cada família tem construção própria de tronco, ramificação e copa/frondes. `height`, `crown_width`, `trunk_radius` e `seed` controlam a forma; a validação recusa proporções fora dos limites e escala não uniforme. O modelo apoia sua base no chão local. A implantação no terreno e os afastamentos são dirigidos pelo agente.
- **Veículos:** use os modelos nativos com carroceria, cabine, vidros, rodas e eixos: `car` (`sedan`, `taxi`, `utility`), `bus`, `truck` (baú padrão ou `flatbed`) e `motorcycle` (`amber`). Varie cor e escala uniforme; outra categoria exige uma modelagem própria. A frente aponta para +X no ângulo zero. A revisão sinaliza deformação relevante por escala não uniforme e inclinação acentuada.
- **Veículos da biblioteca local:** consulte `list_low_poly_library_assets(category="vehicles", search="...")` e insira o ID escolhido com `add_low_poly_vehicle_asset`. Use escala uniforme, posicione sobre a pista e confira a prévia em Color ou Clay. A cena pode animar o deslocamento com os keyframes normais. O pacote [Awbmecreations](https://awbmecreations.itch.io/low-poly-vehicles-optimized-package) é usado somente na instalação local; a exportação compartilhável é o resultado renderizado em PNG/MP4. O HTML gerado para o proprietário incorpora o modelo e não é oferecido no ZIP nem como download do MCP.
- **Conferência:** veja perfil, frente e enquadramento final. Confira silhueta, sustentação, proporções, rodas/raízes no chão, circulação e materiais. As verificações estruturais não certificam beleza ou fidelidade à referência; a prévia precisa ser inspecionada antes de aprovar.

Exemplo de árvore, em metros no sistema XYZ com Z para cima:

```json
{"id":"arvore-01","kind":"tree","location":[6,12,0],"scale":[1,1,1],"appearance":"color","vegetation":{"species":"broadleaf","height":6,"crown_width":4,"trunk_radius":0.2,"seed":41}}
```

## Acontecimentos, continuidade e vãos reais

O método `choreography/1` coordena **preparação → ação → consequência** no relógio global da cena. Eventos têm participantes e movimentos explícitos; identidades, quantidades, lente e exclusões podem ser protegidas entre revisões. Juntas locais animam peças autorais e poses do piloto preservam os apoios no manequim UAL. `plan_low_poly_opening` gera uma parede com vão real de porta, janela ou passagem, com folha articulada opcional.

O painel **Coreografia** leva aos momentos de cada acontecimento e permite conferi-los sem publicar mudanças. A auditoria usa o motor real para verificar tamanho/oclusão aproximada, folgas por peça, lentes, velocidades, vínculos e passagens da câmera. A exportação reúne o roteiro da cena e os cards de câmera no `prompt.txt`. Não há simulação física automática ou certificação de beleza por um relatório numérico.

[Fluxo completo, parâmetros e limites](CHOREOGRAPHY.md) · [Exemplo de porta](examples/coreografia-porta.json) · [Exemplo de produto](examples/coreografia-produto.json)

### Prova integrada LOW-POLY Extreme

Passe [examples/extreme-queda.json](examples/extreme-queda.json) como `scene` em `create_low_poly_scene` e abra a cena retornada com `open_low_poly_director`. Pause e arraste a caixa no monitor para alterar sua posição inicial. Ajuste a altura se necessário, selecione **Ensaiar** para conferir a queda e **Aplicar revisão** para salvar a versão conferida.

Rapier roda em Node e grava as poses no tempo-fonte. O monitor e o exportador offline leem as poses da revisão salva. Para usar a nova dependência, rode `npm ci` no ambiente local ou reconstrua a imagem Docker do MCP.

A [prova de transporte](examples/extreme-transporte.json) usa o manequim UAL Pro, uma caixa com alça e um apoio no estúdio. A sequência dirigida mantém a mão na alça e ancora os pés durante a caminhada. Ao soltar, a caixa conserva a pose e a velocidade de saída e reage ao piso. A auditoria informa os desvios de mão e de apoio. Abra a cena para reproduzir e conferir quadro a quadro. O editor de posição inicial permanece disponível na prova de queda livre.

### Mudar a posição de uma peça a partir do quadro pausado

Pause no quadro da edição, abra **Mover peças** e arraste uma peça estática livre com **A partir deste quadro** selecionado. A posição muda imediatamente naquele quadro. A peça fica no novo lugar até outra edição. Em uma parada do mundo (0×), todos os quadros de tela que exibem o mesmo instante da cena mostram a mesma posição.

**Ensaiar** reproduz desde um pouco antes da edição e confere possíveis contatos por quadro. **Cancelar** recupera a cena publicada. **Aplicar revisão** salva uma versão filha, desde que a revisão usada no ensaio ainda seja a atual. O MP4 e o roteiro exportado preservam o reposicionamento.

**Take inteiro** reposiciona peças elegíveis desde o primeiro quadro. **Desvio temporário** ainda permite marcar um intervalo em que um veículo se afasta e depois retorna ao trajeto. As cenas de física e coreografia mantêm seus controles próprios.

### Redirecionar o carro no quadro pausado

Pause antes do ponto que deseja mudar. Abra **Trajetória**, escolha um carro com percurso e clique em **Redirecionar daqui**. Na planta, marque os pontos da continuação na ordem da passagem. O primeiro ponto acompanha a posição do carro. O desvio preserva a pose e a velocidade na entrada e termina com o carro parado no último ponto.

Clique em **Ensaiar desvio** para recalcular os contatos e ver a reação das peças que participam da física em Studio. **Aplicar percurso** publica a revisão ensaiada. O MP4 usa a mesma trajetória e as poses de impacto dessa revisão.


## Contatos entre objetos

Em cenas **Studio**, reposicionar um cone, cubo, esfera ou cilindro com **A partir deste quadro** ativa sua simulação quando há um carro procedural dirigido na cena. A partir da edição, a peça pode cair, deslizar, girar e ser empurrada pelo carro. O Rapier calcula a reação a 240 Hz. O ensaio mostra o resultado e a revisão guarda as poses usadas no MP4. O carro segue a rota dirigida.

A ferramenta `check_low_poly_contacts` também roda a mesma cena quadro a quadro e compara volumes aproximados dos objetos, com os manequins UAL medidos na pose em que estão. Ela lista possíveis contatos e passagens rentes, abaixo da folga pedida (0,3 m por padrão). Essa checagem continua disponível para cenas e pares fora da simulação de impacto. Formas côncavas, terreno em malha e peças articuladas podem acusar contato sem toque real. Confira o quadro indicado.

### Perfis de mundo

Escolha **Estúdio**, **Realista**, **Cartunesco** ou **Fantástico** no monitor. Neste piloto, os perfis controlam a **reação do carro após o impacto** em cenas Studio que aceitam a simulação. Com **Do perfil**, Realista ativa a reação por padrão. **Ligado** e **Desligado** definem uma exceção para a cena.

Para conferir o efeito, abra o exemplo do Fio de Ariadne, selecione **Realista** e use **Ensaiar**. O carro segue a física após o impacto. Com **Desligado**, ele continua no percurso dirigido. **Aplicar revisão** salva a escolha e o roteiro exportado informa o perfil e a regra aplicada.

## Testar um vídeo-guia em geração por IA

Use o MP4 para dirigir trajetórias, contatos e reações. Escreva os cortes e a velocidade desejada no prompt. Declare a direção de arte separadamente e, se o destino aceitar, anexe uma imagem de aparência. O piloto em HappyWan 480p mostrou essa divisão em quatro saídas, com uma geração por condição. Em [Dois Impactos](examples/dois-impactos-video-guide.json), o manifesto registra os planos, os contatos esperados e a parada.

```sh
python3 scripts/video-guide.py prompt examples/dois-impactos-video-guide.json
python3 scripts/video-guide.py prompt examples/dois-impactos-video-guide.json --text-only
python3 scripts/video-guide.py prompt examples/dois-impactos-video-guide.json --freeze-in-edit
python3 scripts/video-guide.py freeze examples/dois-impactos-video-guide.json saida.mp4 saida-com-pausa.mp4
python3 scripts/video-guide.py compare examples/dois-impactos-video-guide.json guia.mp4 saida.mp4
```

Troque `--guide-label` pelo rótulo atribuído ao MP4 no destino. A comparação usa FFmpeg e FFprobe locais e informa duração, candidatos a corte e deriva de imagem na parada. Revise os impactos, a identidade e a aparência no vídeo. Para comparar condições, mantenha iguais configurações e direção de arte e guarde todas as tentativas.

Use `--layer motion` para exportar câmera, ação e ritmo separadamente de `--layer context`, que exporta a direção de arte. Em um ensaio com dois ritmos, `python3 scripts/video-guide.py clock manifesto-a.json manifesto-b.json anotacoes.json` compara tempos anotados em segundos. Por exemplo, `{"cut:1": 1.083, "event:car-impact": 2.428}` informa o primeiro corte e o contato entre carros. O índice das âncoras mais separadas vale 0 no tempo A e 1 no tempo B.

### Ficha de geração por modelo

`brief` entrega um JSON com a ficha do plano, o prompt em inglês, as camadas de movimento e contexto, os anexos em ordem e três perguntas de revisão. Os anexos incluem função, rótulo e SHA-256. Associe os rótulos às entradas reais da interface. A ferramenta prepara os arquivos localmente.

```sh
python3 scripts/video-guide.py brief manifesto.json \
  --model happywan --mode video --source proxy.mp4 --output-duration 6 \
  --subject-image A aparencia.png > ficha-happywan.json
```

Selecione `happywan`, `seedance-2.5` ou `magi-2`. Verifique o seletor de referências da interface e substitua os rótulos pelos que ela mostrar. `video` dirige câmera e ação. `layout` orienta a disposição inicial. `first-frame` informa o quadro inicial no campo dedicado. `text` prepara um controle sem anexos. A ficha marca a referência que falta como pendente e avisa quando a duração ou a proporção do guia divergem da ficha.

Use `--detail fine` quando a forma, as aberturas e a articulação do objeto já estiverem resolvidas e a tarefa for aplicar acabamento. `direction.lighting: "guide"` preserva mudanças de luz animadas no vídeo. Por padrão, a luz vem da direção de arte. `--look` associa uma imagem apenas ao acabamento do cenário, e `--subject-image ID ARQUIVO` associa uma imagem a um sujeito. No manifesto, preencha `direction.camera`, `direction.subjects` (cada item com `id`, `proxy` e `identity`), `direction.final_state`, `direction.audio` e três perguntas em `direction.checks`. Inclua tolerâncias mensuráveis quando fizerem parte da aprovação, como o desvio máximo de uma referência fixa ou a diferença de tempo tolerada para um contato. O bloco `attempt_record` serve para registrar a interface, a versão do modelo, a revisão do proxy e a seed quando ela estiver disponível.

Confira uma vez a abertura, a ação decisiva e o fechamento no MP4 limpo. Meça a aderência de câmera, ritmo e ação antes de avaliar os materiais e a identidade. Monte separadamente os cortes, congelamentos e a cadência que precisam ser exatos.

`freeze` usa o primeiro quadro de cada janela do manifesto para preencher o intervalo no MP4 de saída. Opera na cadência de 24 fps por padrão e conserva o áudio e os tempos fora da pausa, com o arredondamento da grade de quadros. A saída é um arquivo novo.

## Reverso editorial no MP4

No monitor, abra **Montagem do MP4**, marque o quadro inicial e o final e clique em **Aplicar reverso**. A revisão inverte um intervalo inclusivo. Por exemplo, os quadros 4 a 13 passam a aparecer como 13, 12, …, 4. O MP4 conserva a duração e os enquadramentos originais. **Ver montagem** alterna a ordem exibida no monitor. Para editar a cena e suas trajetórias, volte à ordem da cena. O botão **Reverso** do transporte continua controlando apenas a direção da reprodução local.

O selo do monitor indica os quadros invertidos na exportação. Encurtar o take só é permitido se o intervalo salvo continuar cabendo. Cenas com contrato de coreografia protegido preservam a ordem de autoria. Os cards e a auditoria de contatos também usam essa ordem.

## Queda livre e planeio

[extreme-planeio.json](examples/extreme-planeio.json) demonstra um corpo rígido lançado no Estúdio. O campo `flight` indica o objeto, a velocidade inicial XYZ em m/s, o vento horizontal XY em m/s, a gravidade em m/s² e os fatores de arrasto e sustentação por metro. Vento positivo em Y sopra para +Y. Use sustentação zero para queda com arrasto e zere também o arrasto para a queda livre ideal.

A trajetória integra as forças a 240 Hz em tempo-fonte. Câmera lenta, pausa global e reverso editorial alteram a reprodução. No modelo padrão `flight-1`, a atitude fica fixa e a peça para no primeiro toque no piso.

[extreme-voo-controlado.json](examples/extreme-voo-controlado.json) demonstra o modelo `flight-2`. A cena começa no piso em repouso para a corrida de decolagem. Em `flight.controls`, declare comandos em segundos-fonte (`at`), começando em zero, com potência de 0 a 1 (`throttle`), arfagem em graus (`pitch`) e inclinação em graus (`bank`). Os comandos interpolam entre pontos. `thrust` é a aceleração máxima do motor e `brake` é a desaceleração no solo, ambas em m/s². No toque, a componente horizontal da velocidade inicia a corrida de pouso até a parada. O monitor distingue corrida, voo, frenagem e repouso.

Ambos os modelos aceitam um corpo rígido no Estúdio. O contato físico é com o piso plano e os comandos são definidos no JSON da cena.

## Contato dirigido entre palmas

[contato-palmas.json](examples/contato-palmas.json) usa dois manequins UAL em pé no Estúdio. Em `soft_contact`, indique os IDs da esquerda e da direita em `actors`, um ponto XYZ entre eles e os instantes `start`, `touch`, `release` e `end` em segundos-fonte. A espessura da mão no eixo da palma diminui até a fração `compression` e volta ao normal antes da separação.

O monitor indica a fase, a compressão e se o contato saiu da tolerância. A auditoria mede a folga entre os planos amostrados das palmas, o desvio lateral dos centros e a sobreposição das projeções das mãos no eixo X. Essa sobreposição é uma estimativa unidimensional. O piloto é uma deformação dirigida pelos rigs, com pés fixos e configuração pelo JSON.

## Movimentos de câmera para o prompt

Descreva o movimento com suas palavras, no chat ou no painel (**Movimentos de câmera → Descreva o movimento**). O MCP procura na biblioteca e escreve a linha do prompt. Por exemplo, “uma câmera persegue o motoqueiro pelas costas” vira:

> “um tracking over the shoulder do motoqueiro com lente de 24 mm ou 35 mm, enquanto uma segunda câmera num drone acompanha o movimento de cima em god view”

- **Cards com tempo.** Cada sugestão aceita vira um card com início e fim em segundos do vídeo final. O card aparece sobre o monitor exatamente no seu intervalo, e a barra de tempo marca onde cada um começa e termina.
- **Incluir, retirar e editar.** Desmarque **No prompt** para tirar um card sem perdê-lo, use **Editar** para mudar o texto ou os tempos (o botão **agora** usa o tempo do monitor) e **Retirar** para apagá-lo. Tudo também funciona pelo chat.
- **Entrega.** **Exportar MP4** grava `scene.mp4` e `prompt.txt` lado a lado. O texto inclui o roteiro da cena e os cards habilitados, em ordem, com os tempos `[mm:ss.cc – mm:ss.cc]`. **Ver prompt.txt** gera o arquivo sem renderizar o vídeo.
- **Biblioteca.** A base inicial (`camera_library.json`) traz os nove movimentos do guia “Movimento de câmera” e movimentos extras, como drone em god view, drone em perseguição, tracking frontal baixo e câmera travada. Movimentos novos do diretor ficam em `camera-library.user.json`, na pasta de trabalho, e se somam à base. As sugestões aceitas também contam pontos e ganham prioridade com o uso.

## Instalação local

Use Python 3.11 ou superior, Node.js 22 ou superior e FFmpeg com H.264. Execute na pasta do projeto.

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
npm ci
npx playwright install chromium
```

Confira as dependências com `sh scripts/run-local.sh --doctor`. Cadastre uma vez no Codex com o caminho absoluto ou use [mcp.local.example.json](mcp.local.example.json) em outro cliente MCP. Se necessário, passe `LOW_POLY_PYTHON`, `LOW_POLY_NODE` ou `LOW_POLY_FFMPEG` no ambiente do servidor. No Codex, use `--env NOME=valor` antes de `--`.

```sh
codex mcp add low-poly-extreme -- /bin/sh '/CAMINHO/mcp.low-poly-extreme/scripts/run-local.sh'
```

Esse caminho funciona por stdio em macOS e Linux, sem Docker ou Colima. O exportador prefere o Chromium do Playwright. Também aceita o navegador indicado em `LOW_POLY_CHROMIUM_PATH`. Na instalação local, o servidor grava em `LOW-POLY/output`. Use `LOW_POLY_WORKSPACE_DIR` para escolher outro local.

## Docker opcional

Copie `.env.example` para `.env` se o arquivo ainda não existir. Crie a pasta de saídas antes de iniciar o serviço. Configure `LOW_POLY_OUTPUT_DIR` com o caminho absoluto dessa pasta para receber links do host. No Linux, use o UID e o GID do dono da pasta em `LOW_POLY_UID` e `LOW_POLY_GID`. [Modelo de configuração do MCP](mcp.docker.example.json).

Para disponibilizar outra pasta no seletor usando Docker, informe seu caminho absoluto em `LOW_POLY_PROJECTS_DIR` no `.env` e recrie a conexão. Essa pasta é montada em `/projects`. O painel apresenta o caminho correspondente no host. Na instalação local, o seletor oferece a pasta de trabalho, a pasta pessoal e os volumes disponíveis. `LOW_POLY_PROJECT_ROOTS` permite configurar uma lista JSON de locais adicionais, por exemplo `[{"path":"/projects","public_path":"/caminho/no/host"}]`; no Docker, esses locais também precisam estar montados.

```sh
mkdir -p output
docker compose --env-file .env build low-poly
```

O Docker CLI usa o contexto configurado no computador. Rode `docker context show` para identificá-lo e `docker info` para conferir a conexão com o daemon.

## Renderização acelerada no Mac

Para vídeos de uma cena, o padrão é SwiftShader com libx264 em fluxo. No macOS, escolha o desenho por ANGLE Metal e a codificação H.264 por VideoToolbox juntos ou separadamente. No servidor, use `LOW_POLY_RENDER_BACKEND=metal` e/ou `LOW_POLY_RENDER_ENCODER=videotoolbox`. Reinicie o processo depois de mudar o ambiente. O desenho continua no Three.js do Chromium. O servidor conserva os vídeos de revisões já exportadas. Para comparar configurações, use o job do Chat ou diretórios de saída distintos na CLI.

```sh
node scripts/render.mjs --input scene.html --out previa --video \
  --backend metal --encoder videotoolbox --transport stream \
  --start 20 --frames 7 --report previa/perfil.json

node scripts/render.mjs --input scene.html --out mascara --frame 21 --mode regions
node scripts/benchmark-acceleration.mjs scene.html 5 color
```

- `--backend swiftshader|metal` e `--encoder libx264|videotoolbox` têm prioridade sobre o ambiente. A captura confere o renderizador WebGL efetivo. O FFmpeg usa `h264_videotoolbox -allow_sw 0 -q:v 75` para exigir hardware. Se a tentativa acelerada falhar, a cena recomeça do primeiro quadro solicitado em SwiftShader e libx264. O relatório registra a tentativa, a causa e o caminho final. Se ambas falharem, os arquivos temporários são descartados.
- `--start` começa em 1 e `--frames` indica quantos quadros de tela exportar. Sem contagem, o trecho segue até o fim. A prévia e a inspeção correspondem ao primeiro quadro do trecho. No MCP, use `start_low_poly_render` com `first_frame=20` e `last_frame=26` inclusivos, mantendo `frame=1`. O resultado informa o renderizador e se houve recuperação.
- `--cache PASTA` reutiliza saídas completas mediante SHA-256 do HTML autocontido (inclui câmera, efeitos, revisão visual e relógio), código do exportador e parâmetros. A leitura confere os hashes dos arquivos. A pasta da CLI é administrada pelo usuário. Limpe-a depois de atualizar drivers ou substituir os executáveis no mesmo caminho.
- `preview_low_poly_scene` aceita `mode` e o job aceita `output` com os passes `ids` (uma cor por objeto), `regions` (17 segmentos nos manequins UAL, cor do objeto nos demais), `wire` (malha) e `clean` (ambiente sem objetos da cena). Na CLI, use `--mode`. Para máscaras, use o PNG sem suavização e a legenda RGB de `inspection.json` ou da resposta MCP. Preto identifica ambiente ou fundo. O MP4 com perdas serve apenas para inspeção visual. Reconstrua os visores antigos para usar os novos passes.
- `--report` grava JSON. Em fluxo, `open_ms` inclui o lançamento e a carga, `draw_ms` inclui `eval_ms` nos visores novos, `transfer_ms` inclui espera pela GPU, PNG e transporte, `write_ms` inclui a espera pelo FFmpeg e `drain_ms` mede a finalização. Esses tempos se sobrepõem à codificação. Em acertos de cache, as etapas descrevem a geração original e `total_ms` mede a consulta atual.
- O comparador requer FFmpeg e FFprobe. Ele alterna a ordem, conta os quadros decodificados e mede SSIM do Metal contra SwiftShader com libx264, depois do VideoToolbox contra libx264 com Metal. Interrompe se houver recuperação. O resultado varia por cena e equipamento. Para profundidade métrica, montagens e transições, permanece o caminho de referência.

## Histórico compacto em teste

Para criar um projeto novo com histórico SQLite, passe `LOW_POLY_COMPACT_HISTORY=1` no ambiente do servidor. A gravação mantém cenas e poses pequenas no banco e compartilha o código do visor. O projeto reconhece seu banco nas próximas sessões. Os MP4s, prompts e ZIPs solicitados mantêm seus caminhos no projeto. O render lê os arquivos de origem em uma área temporária e os downloads podem ler o conteúdo diretamente do banco.

Na exportação de uma cena em MP4 (cor ou Clay), o renderizador envia cada quadro PNG diretamente ao FFmpeg e salva o primeiro como prévia. Para comparar com o caminho anterior, defina `LOW_POLY_RENDER_TRANSPORT=disk` no processo do servidor ou use `--transport disk` em `scripts/render.mjs`. A opção de linha de comando tem prioridade. O padrão é `stream`. Montagens continuam usando quadros temporários em disco para compor transições. A exportação de profundidade e as imagens avulsas seguem o fluxo anterior.

Para comparar os dois modos, execute `node scripts/benchmark-render.mjs scene.html 3 color` com uma prévia local já construída. O teste alterna a ordem de execução, compara os hashes do MP4 e da inspeção e informa os tempos medianos, incluindo a inicialização do Chromium. Use `clay` no último argumento para medir a guia.

Para reutilizar entradas de render, passe `LOW_POLY_RENDER_CACHE_MIB=64` para reservar até 64 MiB por projeto. O padrão é `0`, que usa entradas temporárias. A limpeza do cache considera tamanho e idade e respeita arquivos em uso. A opção abrange somente as entradas regeneráveis em `.history/derived-cache`. O HTML com veículos da biblioteca local usa a pasta temporária.

Para verificar a migração de um projeto existente, indique a pasta atual e uma pasta nova de mesmo nome em outro workspace.

```sh
.venv/bin/python scripts/migrate-history.py '/ORIGEM/meu-projeto' '/OUTRO-WORKSPACE/meu-projeto' --dry-run
```

Com a origem fechada no MCP, retire `--dry-run` para criar a cópia verificada. Depois, aponte `LOW_POLY_WORKSPACE_DIR` para o novo workspace. Use um disco local para o SQLite. Para copiar ou fazer backup de um projeto compacto, feche o MCP e preserve a pasta inteira, incluindo `.history` e os arquivos exportados.

A conexão inicial consulta a última release estável do GitHub, publicamente. A composição e a captura usam as dependências de renderização e os arquivos do projeto. O `.env` e a pasta de saídas ficam fora do contexto de build.

## Verificar atualizações

Ao conectar o MCP, o agente recebe o resultado da consulta de versão. Se houver uma release mais recente, ele informa a versão disponível e pergunta **“Tem atualização, posso instalar?”**. A consulta fica em cache por 15 minutos. Uma falha de rede mantém o trabalho disponível e pode ser consultada novamente.

Peça **“Confira se há atualização do LOW POLY DIRECTOR”** para consultar manualmente, ou **“O que mudou na última atualização?”** para ler as notas instaladas. A consulta também está disponível no recurso `low-poly://updates`.

Use `LOW_POLY_UPDATE_CHECK=0` no `.env` para desativar as consultas. A instalação de uma atualização ocorre após autorização do usuário.

## Ferramentas MCP

| Ferramenta | Finalidade |
| --- | --- |
| `get_low_poly_help` | Oferece ajuda guiada sobre início, ambiente, trajetória, câmeras, Clay/Color, exportação e problemas. |
| `get_low_poly_status` | Confere versão, dependências e acesso à pasta de cenas e apresenta correções. |
| `check_low_poly_updates` | Compara a versão instalada com a última release estável. Use `force=true` para consultar novamente. |
| `get_low_poly_update_notes` | Entrega as notas da versão instalada ou da release disponível. |
| `plan_low_poly_direction` | Orienta a interpretação do pedido e a próxima ação, com preenchimento guiado ou completo. |
| `compose_low_poly_scene` | Compõe no servidor uma cena por descrição, gera prévia e devolve uma revisão visual. |
| `open_low_poly_director` | Abre a interface e acompanha o projeto ou a cena indicada. |
| `get_low_poly_project_location`, `configure_low_poly_project` | Consultam e escolhem a pasta de um projeto antes da primeira cena. |
| `get_low_poly_capabilities` | Consulta o esquema de cena e o exemplo pronto. |
| `get_low_poly_architecture_method`, `plan_low_poly_architecture` | Expõem o método e planejam a receita arquitetônica sem publicar. |
| `generate_low_poly_architecture`, `get_low_poly_architecture` | Geram ou regeneram a arquitetura e recuperam sua receita e corredores. |
| `plan_low_poly_crowd`, `generate_low_poly_crowd`, `get_low_poly_crowd` | Planejam, aplicam e leem grupos reproduzíveis de transeuntes. |
| `get_low_poly_asset_rules` | Consulta critérios de forma para vegetação, veículos e personagens. |
| `list_low_poly_library_assets`, `add_low_poly_vehicle_asset` | Localizam e inserem um veículo licenciado da biblioteca local; o MCP pergunta Clay/Color quando necessário. |
| `get_low_poly_choreography_method`, `plan_low_poly_choreography` | Expõem o método e planejam acontecimentos, movimentos e continuidade sem publicar. |
| `configure_low_poly_choreography`, `get_low_poly_choreography` | Aplicam ou leem o contrato da revisão; retirar a sobreposição volta à animação autoral. |
| `check_low_poly_choreography` | Confere momentos, leitura, folgas e movimento no motor real; pode capturar PNGs. |
| `plan_low_poly_camera_move`, `direct_low_poly_camera_move` | Planejam e aplicam uma manobra de câmera sobre a revisão atual, preservando objetos, lente e percursos autorais. |
| `plan_low_poly_opening` | Gera uma parede com vão real e folha articulada opcional, sem inserir na cena. |
| `get_low_poly_example` | Abre o roteiro 3D completo de um exemplo pelo nome. |
| `create_low_poly_scene` | Compõe uma cena inicial e salva uma revisão. |
| `revise_low_poly_scene` | Atualiza luz, câmera, tempo ou objetos de uma revisão identificada. |
| `get_low_poly_scene`, `list_low_poly_scenes` | Recuperam a cena editável e o histórico do projeto. |
| `get_low_poly_reference` | Entrega o rascunho como imagem para o agente inspecionar. |
| `get_low_poly_trajectory` | Consulta as câmeras, a câmera ativa, os percursos e as referências de Trajetória. |
| `apply_low_poly_path` | Aplica um percurso desenhado (reta ou Bézier com alças; para câmeras, o modo de olhar e, em `looks`, giro, inclinação e altura Y por ponto) à câmera, personagem ou objeto da revisão indicada. |
| `list_low_poly_trajectories`, `get_low_poly_saved_trajectory` | Listam e abrem os até 10 trajetos salvos da cena, sem publicar nada. |
| `save_low_poly_trajectory`, `remove_low_poly_trajectory` | Guardam (do percurso atual ou de um rascunho) e retiram trajetos salvos. Com a lista cheia, exigem `replace_id`. |
| `restore_low_poly_trajectory` | Publica exatamente um trajeto salvo na revisão indicada, ou devolve a câmera ao movimento autoral; exige a `library_version` lida junto do trajeto para impedir uma troca silenciosa. |
| `get_low_poly_initial_trajectory`, `reset_low_poly_trajectory` | Mostram e republicam a trajetória inicial de um alvo (o primeiro traço, tirado do histórico) ou tiram o traço para voltar ao movimento original. |
| `get_low_poly_appearance` | Consulta a aparência da cena, as escolhas individuais, a regra de novas inserções e os itens aguardando resposta. |
| `set_low_poly_appearance` | Altera a cena, elementos por ID ou a regra Clay/Color, protegendo a revisão atual. |
| `resolve_low_poly_appearance` | Responde às escolhas pendentes e publica o rascunho pronto sem gerar os objetos novamente. |
| `export_low_poly_scene` | Gera MP4, primeiro quadro e `prompt.txt` com roteiro e cards de câmera. Use `video=false` para apenas o PNG. |
| `suggest_camera_movement` | Procura na biblioteca o movimento que traduz a descrição e escreve a linha do prompt, com segunda câmera quando combina. |
| `list_camera_movements`, `save_camera_movement` | Consultam a biblioteca e guardam movimentos novos do diretor. |
| `get_camera_cards`, `add_camera_card`, `update_camera_card`, `remove_camera_card` | Leem, adicionam, editam (texto, tempos, inclusão no prompt) e retiram cards da cena. |
| `export_camera_prompt` | Grava o `prompt.txt` da revisão sem renderizar o vídeo. |
| `check_low_poly_contacts` | Aponta quadro a quadro possíveis contatos entre objetos (caixas aproximadas) e passagens rentes, com tempos e quadros. |

O projeto é um identificador informado na conversa e visto no painel. Cada revisão vive em `<pasta-do-projeto>/<cena>/revisions/<revisão>/`. O local padrão continua sendo `output/<projeto>`. O exportador reaproveita saídas concluídas da mesma revisão. O registro `.projects.json` na pasta de trabalho mantém a localização dos projetos entre conexões.

## Montagem cinematográfica · 0.14.0

Abra uma cena e clique em **Montagem**. Selecione a entrada e a saída no vídeo da cena e adicione o trecho. Ambos os quadros entram na montagem. Use **Ajustar** para mudar os limites, **Subir** e **Descer** para reordenar e **Retirar** para remover apenas o trecho. Cada operação salva a lista do projeto.

Em **Montagem**, clique numa miniatura para ir ao início do trecho ou arraste-a sobre outra para mudar a ordem. **Reproduzir** percorre os cortes e a barra permite procurar um quadro. A prévia usa as revisões e poses salvas em resolução reduzida. Em cenas pesadas pode haver espera na troca de câmera ou cena. Confira o ritmo final no MP4.

Abra **Multicâmera** para ver até quatro ângulos sincronizados. Use **Outras câmeras** para alternar o grupo. Com o vídeo pausado ou em reprodução, clique no ângulo desejado. O quadro exibido já entra na nova câmera e a mudança vale até o fim do trecho. O monitor salva a montagem e retoma a reprodução se ela estava em curso. Na entrada do trecho, a troca vale para o trecho inteiro.

Também é possível adicionar dois trechos da mesma revisão e escolher uma câmera por trecho. Se a saída do primeiro for 48, comece o segundo no quadro 49. Uma revisão posterior da origem gera um aviso e preserva o corte salvo. A aprovação da cena também protege seus cards de câmera e suas trajetórias.

A partir do segundo trecho, escolha **Fusão**, **Via preto** ou **Via branco**, informe a duração em quadros e clique em **Ajustar**. A prévia vai ao início da transição. Os dois trechos avançam simultaneamente durante a sobreposição, que reduz o total da montagem pelo número de quadros escolhido. Reserve pelo menos um quadro puro por trecho. Para atingir preto ou branco pleno no centro, use uma duração ímpar. A transição acompanha o trecho de entrada e é removida se ele passar à primeira posição. **Corte seco** restaura a duração sem sobreposição.

Para gerar referências locais, chame `export_low_poly_timeline_guides` com `project`, `expected_version`, `model` (happywan, seedance-2.5 ou magi-2) e a direção visual `look` em inglês. O padrão é HappyWan. O diretório em **montagens** contém `scene.mp4` em Clay com as transições e um `shot-NNN.mp4` limpo por trecho. Os textos em inglês separam movimento (`motion`), aparência (`context`) e instruções reunidas (`combined`). Vincule a etiqueta de vídeo ao MP4 correspondente na interface escolhida. O arquivo `index.json` registra revisões, câmeras, correspondência de quadros, hashes e avisos de duração. A exportação mantém resolução e FPS originais. Confira os limites do destino antes de enviar. A ferramenta não envia arquivos nem faz gerações pagas.

O MCP expõe `get_low_poly_timeline`, `save_low_poly_timeline` e `export_low_poly_timeline`. A gravação e a exportação exigem a versão lida em `expected_version`. A exportação local grava um MP4 em **montagens** dentro do projeto. Esta etapa admite uma montagem por projeto, até 100 trechos, 1800 quadros no total, resolução e FPS comuns.

Continuam em aberto a transferência de danos permanentes e a continuidade de atuações complexas.
