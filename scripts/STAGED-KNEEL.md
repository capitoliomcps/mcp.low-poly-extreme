# Ajoelhar e levantar em etapas

Experimento local da versão 0.20 para um ator parado e sem ajudante. O comando
`--staged-kneel` seleciona o controlador apenas na suíte abaixo. As cenas normais
e o servidor continuam usando `assistance.mjs`.

Execute na raiz do projeto.

```sh
node --test tests/contact-window.test.mjs tests/staged-kneel.test.mjs
for hz in 960 1920; do
  for duration in 5 8; do
    node scripts/stress-locomotion.mjs --suite hold --hold-seconds "$duration" --control hybrid --staged-kneel --hz "$hz"
  done
  node scripts/stress-locomotion.mjs --suite kneel-rise --control hybrid --staged-kneel --hz "$hz"
done
```

A matriz cobre dois modelos, cada pé dianteiro e duas frequências. A descida
começa em 1,1 s. A subida é solicitada em 4,6 ou 5,2 s em cenas de 13 s.
O relógio dos eventos no motor parte de `body_interaction.at`.

- `foot_release` registra a soltura intencional do pé traseiro. Uma perda
  involuntária de âncora continua sendo `let_go`.
- `rise_transfer` inicia a transferência de peso e registra se o pé traseiro
  já tem carga. A extensão exige 150 ms contínuos de carga nos dois pés e
  velocidade lateral abaixo de 0,18 m/s.
- A suíte exige ao menos 1 s contínuo com 10% do peso no joelho e limita a
  penetração no piso a 3 mm. Na subida verifica também a estabilidade final.
- `loadedSlipM` acumula em metros o deslize dos contatos dinâmicos de cada pé
  com carga total de pelo menos 5% do peso. As velocidades tangenciais são
  ponderadas pelos impulsos. Pés ancorados ficam fora dessa medição.
  O deslize e os picos de impacto são diagnósticos separados da aprovação.
- `kneeHold` mede a região do joelho na canela. `thighShinFloor` inclui a
  coxa e toda a canela para revelar impactos fora dessa região. Compare o
  impulso máximo em 10 ms entre frequências, além do pico por passo.

## Monitor e MP4

Para reproduzir o teste visual com Chrome, FFmpeg e FFprobe instalados, defina
`LOW_POLY_CHROMIUM_PATH` para o executável local ou use o Chromium do Playwright.

```sh
STAGED_REVIEW="$(mktemp -d)"
export STAGED_REVIEW
node --test --test-name-pattern='staged kneel in MCP' tests/project-assets.test.mjs
```

O teste usa uma instância isolada do servidor com o gerador de trilha de
`tests/bake-staged-kneel.mjs`. Grava os MP4, capturas, eventos e a sobreposição
das silhuetas em `$STAGED_REVIEW/{male,female}`. A cena tem 12 s, o limite do
MCP, com o comando de subida aos 4,6 s. O exemplo masculino usa o pé esquerdo
à frente e o feminino usa o direito. A comparação usa o ator laranja do
exemplo e avalia oito quadros por vídeo, incluindo uma busca para trás.

A suíte de 13 s também registra `finish.yawDeltaDeg`, o ângulo em graus
entre a orientação horizontal da pelve no início da descida e no fim da
simulação. Esse diagnóstico complementa a inclinação vertical e a velocidade.
O teste de estabilidade pode passar mesmo que o corpo termine virado.

Para variar apenas o instante de subida, use `--rise-at` em segundos de cena.
O comando abaixo isola o modelo feminino com o pé esquerdo à frente.
A matriz padrão continua a usar 4,6 e 5,2 s. Com um único horário há quatro
casos por frequência.

```sh
node scripts/stress-locomotion.mjs --suite kneel-rise --control hybrid --staged-kneel --hz 1920 --rise-at 4.9 --shard 2/4
```

## Direção após a subida

Depois de `rise_complete`, o controlador em etapas mantém o equilíbrio pelos
tornozelos, usando a carga medida e a posição dos pés plantados. O ator volta
à postura em pé com as regras normais de ancoragem e queda. Reaplicar o alvo
de centro de massa anterior à descida provocava um giro de até 53,7°.

Nas 16 subidas da matriz, o maior desvio final absoluto foi 5,51° (arredondado
para cima). O teste de regressão verifica os últimos 60 quadros a 60 Hz do
modelo feminino com o pé direito à frente, subida aos 4,6 s e física a 960 Hz.
O limite de 10° vale apenas para esse teste.

Sem planejamento, dois horários adicionais falham com o pé esquerdo à frente no modelo
feminino a 1920 Hz. Aos 4,3 s há perda de apoio e queda. Aos 4,9 s a
penetração chega a 5,16 mm. A correção atua após a subida e preserva os
critérios de contato durante a transição.

## Planejamento opcional da subida

`--plan-rise` testa a transferência de peso em 0,90 s, 1,00 s, 0,85 s e
1,10 s, nessa ordem. Cada tentativa parte da cena original, preserva o
instante de subida e usa um mundo físico novo. O custo pode chegar a sete
simulações. Se o joelho já tocou o piso, mas sustentou 10% do peso por
menos de 1 s contínuo, o planejador repete a subida com outra curva de flexão.
A curva padrão vai de 0,16 a 1,15 s após soltar o pé traseiro. A alternativa
começa na soltura e termina após 1,03 s. A flexão começa mais cedo e dura
mais que os 0,79 s da alternativa anterior. Os campos `drop_start_s` e
`drop_end_s` usam a soltura como origem.
Os horários dos dois comandos ficam fixos. Se o apoio ainda for curto,
a busca termina. Cada tentativa registra a duração contínua do apoio e o
maior impulso do joelho numa janela de 10 ms. A primeira opção viável exige subida concluída sem queda nem
perda de âncora, com piso até 3 mm e desvio de juntas inferior a 2 mm.
Se o pé traseiro deslizar mais de 20 mm sob carga durante a descida
da primeira opção viável, o planejador compara também uma soltura gradual.
Nos primeiros 60 ms, cada articulação da perna parte da rotação medida em
relação ao segmento pai e converge para o alvo. Se o apoio ficar curto,
a descida antecipada ainda pode ser tentada. A alternativa precisa cumprir
os mesmos limites, reduzir o deslize do pé traseiro na descida e não
aumentá-lo na subida. Os 20 mm acionam a comparação e não constituem
um limite de aprovação. A auditoria registra as distâncias em metros em
`down_slip_m` e `up_slip_m`, além da duração em `release_blend_s`.

Se nenhuma servir, o planejador devolve a primeira. Um joelho sem apoio
confirmado interrompe a busca. O campo `attempts` registra a seleção e as
medidas das trajetórias avaliadas. A suíte ainda aplica todos os critérios
ao resultado escolhido, inclusive duração do apoio e estabilidade final.

```sh
node scripts/stress-locomotion.mjs --suite kneel-rise --control hybrid --staged-kneel --plan-rise --hz 1920 --rise-at 4.3 --shard 2/4
node scripts/stress-locomotion.mjs --suite kneel-rise --control hybrid --staged-kneel --plan-rise --hz 1920 --rise-at 4.9 --shard 2/4
```

O gerador experimental `tests/bake-staged-kneel.mjs cena.json --plan-rise`
escreve a trilha em stdout e as tentativas em stderr. O servidor padrão
continua inalterado.

### Descida antecipada com subida aos 4,3 s

O impulso é o maior valor integrado numa janela móvel de 10 ms até o
comando de subida. A comparação usa a alternativa anterior de 0,16 a 0,95 s.

| Modelo e pé dianteiro | Hz | Apoio contínuo | Impulso anterior | Impulso atual |
|---|---:|---:|---:|---:|
| Masculino, direito | 960 | 1,023 s | 57,38 N·s | 35,87 N·s |
| Masculino, direito | 1920 | 1,015 s | 58,38 N·s | 36,10 N·s |
| Feminino, esquerdo | 960 | 1,110 s | 11,80 N·s | 8,65 N·s |

Nos três casos o impulso somado da coxa e da canela também caiu. A menor
margem de apoio é de 29 passos de simulação a 1920 Hz. O pico instantâneo
ainda chega a 17,13 kN nesse caso. Os resultados são específicos das cenas
ensaiadas. Pequenas mudanças de duração podem alterar o contato com o piso.

### Soltura do pé traseiro

Na matriz de 32 subidas, a mistura de 60 ms foi escolhida em quatro cenas
do modelo feminino com o pé esquerdo à frente a 1920 Hz. As outras 28
mantiveram as trilhas anteriores. O maior deslize durante a descida caiu
de 48,51 para 22,30 mm e o máximo durante a subida permaneceu em 33,46 mm.
Em três cenas, o impulso de coxa e canela em 10 ms subiu de 28,69 para
31,61 N·s. A escolha não minimiza esse impulso.

Para reproduzir a comparação de aceitação e rejeição, execute na raiz.

```sh
for i in 2 3; do
  node scripts/stress-locomotion.mjs --suite kneel-rise --control hybrid --staged-kneel --plan-rise --hz 1920 --rise-at 4.6 --shard "$i/4"
done
```
