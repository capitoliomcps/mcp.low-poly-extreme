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
            "construction": "Reutilize a biblioteca nativa: carroceria, cabine, vidros, rodas e eixos já montados. Motorcycle pode usar pilotos UAL dos dois modelos.",
            "variation": "Varie cor, variante e escala uniforme. Não alongue apenas um eixo para inventar outro modelo; modele a categoria ausente de forma autoral e confira perfil, frente e vista de cima.",
            "placement": "Oriente o veículo pela pista. Planeje velocidade e distância de seguimento; verifique rodas no piso, sentido da carroceria e conflitos com pedestres antes de exportar.",
            "execution": "Use kind=car/bus/truck/motorcycle e uma variant válida, com escala uniforme. Para um modelo Awbmecreations comprado e instalado localmente, consulte list_low_poly_library_assets(category=vehicles) e insira o ID com add_low_poly_vehicle_asset. O visualizador HTML com GLB fica no computador do proprietário; compartilhe PNG/MP4 renderizados.",
            "example": {"id":"carro-01","kind":"car","variant":"sedan","location":[0,0,0],"scale":[1,1,1],"rotation_z":0},
        },
        "characters":{
            "reference": "Use universal_female para o manequim feminino da UAL 2 Standard ou universal_pro para o masculino da UAL Pro. Os dois modelos Quaternius têm 65 ossos.",
            "construction": "Use escala uniforme e actor.color para a cor do corpo. As juntas dos manequins UAL são azul-acinzentadas no modo Color. Cenas antigas também usam o manequim UAL.",
            "placement": "Use corredores e obstáculos declarados; uma multidão não ocupa automaticamente toda a caixa de uma malha arquitetônica.",
            "execution": "Defina o modelo em actor.model ou rider.model. Escolha actor.motion em list_low_poly_character_motions ou deixe motion vazio para caminhada e corrida por distância. Para pilotos, atuação com adereço, transporte e física corporal omita motion. Confira os apoios e o ritmo na tomada.",
            "example": {"id":"ator","kind":"actor","actor":{"model":"universal_pro","motion":"Jump_Land"}},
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
