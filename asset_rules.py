"""Shared, inspectable quality rules for vegetation, vehicles and reusable characters."""


def asset_method(category="all"):
    rules={
        "vegetation":{
            "reference": "Identifique a família de silhueta: broadleaf (copa larga), conifer (conífera) ou palm (palmeira). Não represente toda vegetação por cones genéricos.",
            "construction": "Tronco sustentando ramificação e copa, com espessuras coerentes. As folhas/frondes precisam se conectar à estrutura. Altura, largura de copa, raio do tronco e semente são parâmetros.",
            "variation": "Varie alturas, distribuição de ramos e tons dentro da mesma família; mantenha as relações entre tronco, copa e espécie.",
            "placement": "Informe solo, escala e afastamento de fachadas, calçadas e pistas. Agrupe por ambiente e preserve os vazios de circulação.",
            "execution": "Use kind=tree com vegetation para formas paramétricas. Para uma silhueta autoral padronizada, consulte list_low_poly_library_assets e insira nature:<nome> com add_low_poly_nature_asset; os 150 OBJ CC0 viram malha da cena sem Blender.",
            "proportions": {"crown_width_over_height": {"broadleaf":[.3,1.6],"conifer":[.2,.85],"palm":[.3,1.25]},
                            "trunk_radius": "Entre 0,8% da altura e o menor valor entre 10% da altura e 15% da largura de copa."},
            "example": {"id":"arvore-01","kind":"tree","location":[6,12,0],"scale":[1,1,1],
                        "vegetation":{"species":"broadleaf","height":6,"crown_width":4,"trunk_radius":.2,"seed":41}},
        },
        "vehicles":{
            "reference": "Escolha a categoria e a silhueta antes de mudar dimensões: sedan, taxi, utility, bus, truck/flatbed ou motorcycle/amber.",
            "construction": "Reutilize a biblioteca nativa: carroceria, cabine, vidros, rodas e eixos já montados. Motorcycle pode usar o piloto Body-kun original.",
            "variation": "Varie cor, variante e escala uniforme. Não alongue apenas um eixo para inventar outro modelo; modele a categoria ausente de forma autoral e confira perfil, frente e vista de cima.",
            "placement": "Oriente o veículo pela pista. Planeje velocidade e distância de seguimento; verifique rodas no piso, sentido da carroceria e conflitos com pedestres antes de exportar.",
            "execution": "Use kind=car/bus/truck/motorcycle e uma variant válida, com escala uniforme. Para um modelo Awbmecreations comprado e instalado localmente, consulte list_low_poly_library_assets(category=vehicles) e insira o ID com add_low_poly_vehicle_asset. O visualizador HTML com GLB fica no computador do proprietário; compartilhe PNG/MP4 renderizados.",
            "example": {"id":"carro-01","kind":"car","variant":"sedan","location":[0,0,0],"scale":[1,1,1],"rotation_z":0},
        },
        "characters":{
            "reference": "A malha visível é sempre o Body-kun original masculino ou feminino, com seus 63 ossos. Os clipes Quaternius Pro transferem movimento ao rig, sem substituir a aparência do personagem.",
            "construction": "Escala uniforme e rig preservado. Defina actor.motion num Body-kun male/female para usar um clipe incluído, consultado em list_low_poly_character_motions. Os aliases universal_male/female aplicam caminhada/corrida Pro por distância. Cenas antigas continuam com animação procedural.",
            "placement": "Use corredores e obstáculos declarados; uma multidão não ocupa automaticamente toda a caixa de uma malha arquitetônica.",
            "execution": "Use model=male/female e motion=<clipe Pro>, ou universal_male/female para gait Pro automático. O pacote Pro local fornece 120 clipes; 24 movimentos úteis estão embutidos. Pilotos de moto e seated_action usam animação original. Confira contato dos pés e ritmo; não há cinemática inversa de terreno nesta versão.",
        },
    }
    selected=rules if category=="all" else {category:rules[category]}
    return {"version":"asset-quality/1","rules":selected,
            "acceptance":["Silhueta reconhecível na escala do plano", "Proporções e sustentação coerentes", "Materiais e variação compatíveis com a categoria", "Posição, orientação e movimento conferidos na cena"],
            "limits":"Validação estrutural não certifica beleza ou fidelidade por si só. Inspecione a prévia; formas fora das famílias disponíveis exigem modelagem autoral, sem alegar que a biblioteca já as reproduz."}


def asset_warnings(spec):
    warnings=[]
    for item in spec.objects:
        if item.kind in {"car","bus","truck","motorcycle","library_vehicle"}:
            if max(item.scale)/min(item.scale)>1.25:
                warnings.append(f"{item.id}: escala não uniforme deforma carroceria, rodas e proporções; use escala uniforme ou modele uma variante própria.")
            if abs(item.pitch)>25 or abs(item.roll)>25:
                warnings.append(f"{item.id}: inclinação acentuada; confirme se a manobra foi intencional e se as rodas devem tocar o piso.")
    return warnings
