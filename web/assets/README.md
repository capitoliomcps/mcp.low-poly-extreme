# Personagens no visor do Extreme

## Manequim original da UAL Pro

`universal-mannequin.glb` preserva a malha, as duas partes com seus materiais, os pesos e os 65 ossos do arquivo `Unreal-Godot/UAL1.glb` da [biblioteca Quaternius](QUATERNIUS-LICENSE.md). O visor aplica diretamente os 24 clipes de `universal-animation-1.glb`. O painel pede os arquivos quando a cena precisa deles. A prévia HTML incorpora os modelos necessários para a cena e os clipes quando há animação livre.

Para extrair novamente a malha na raiz do projeto, defina `UAL` como a pasta local da biblioteca Pro e execute

```sh
python3 scripts/select-universal-motions.py --mannequin "$UAL/Unreal-Godot/UAL1.glb" web/assets/universal-mannequin.glb
```

Na [aterrissagem](../../examples/manequim-pro.json), a posição da pelve e os ossos dos pés vêm do clipe. Nas rotas com passada automática, o visor usa os comprimentos de ciclo de `UAL1_RM.glb` como referência. São 1,30 m para `Walk_Loop` e 5,50 m para `Sprint_Loop` na escala original. A trajetória da cena desloca o ator uma única vez.

## Manequim feminino da UAL 2 Standard

`universal-mannequin-female.glb` é uma cópia integral do arquivo [Quaternius CC0](QUATERNIUS-LICENSE.md) em `Female Mannequin/Unreal-Godot/Mannequin_F.glb`. Para verificar a origem, use o SHA-256 `2ee6cc3fe888d9b144afa8cc4b2ab7bfc5d13a0d5b7548df777f61f64ad65fa6`.

Os dois esqueletos têm 65 ossos com os mesmos nomes. A atriz tem ombros mais estreitos e cerca de 22,1 cm entre ombro e cotovelo, contra 27,4 cm no modelo Pro. Para os 24 clipes, `web/universal-characters.js` preserva as posições locais da clavícula até o punho e converte as rotações entre as poses de referência. A pelve e os pés continuam seguindo o clipe. Veja a [caminhada com câmera em acompanhamento](../../examples/manequim-feminino.json).

## Gestos da UAL 2 Standard

O arquivo `universal-animation-2-pilot.glb` acompanha o repositório. Para reproduzir o pacote a partir da edição Standard original, defina `LOW_POLY_LIBRARY_DIR` e execute na raiz do projeto. O extrator confere a licença e os hashes do [manifesto](ual-pilot.json).

```sh
destino=$(mktemp -d)
python3 scripts/select-universal-motions.py --pilot "$LOW_POLY_LIBRARY_DIR/Universal Animation Library 2[Standard]" "$destino"
cmp "$destino/universal-animation-2-pilot.glb" web/assets/universal-animation-2-pilot.glb
```

## Uso no Extreme

Em `actor.model` ou `rider.model`, use `universal_female` ou `universal_pro`. O nome anterior `female` seleciona o feminino e `male` ou `universal_male` selecionam o masculino. O painel carrega as malhas conforme os modelos em cena. Os controles em `web/ual-rig.js` usam os ossos de cada modelo. Os 17 segmentos incluem também as pontas dos dedos que deformam a malha feminina.
