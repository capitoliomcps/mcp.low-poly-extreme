"""LOW POLY DIRECTOR MCP over stdio."""

import asyncio
import base64
import fcntl
import gzip
import hashlib
import io
import json
import math
import os
import re
import shutil
import signal
import subprocess
import tempfile
import sys
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import Annotated, Literal, get_args
from uuid import uuid4
from PIL import Image

from mcp.server import MCPServer
from mcp.server.apps import Apps
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.mcpserver.resources import FunctionResource
from mcp.types import CallToolResult, ImageContent, ResourceLink, TextContent, ToolAnnotations
from pydantic import Field, TypeAdapter, ValidationError

from direction import DirectionBrief, RecordedDirection, RequestText, read_direction
from direction_method import direction_guide, director_instructions
from film_studies import film_studies
import take_commit
import take_plan
import take_rehearsal
from take_spec import CheckTarget, Events, Fingerprint, Frames, Intervals, JobId, Modes, TakeFormat, Views
from take_spec import Basis, OperationId, Operations, Protections, TakeRecord, TakeRequest
from help_guide import PRIVATE_INVITATION, HelpTopic, guided_help, help_document
from paths import Handles, Looks, ScreenFrame, Stroke, cut_actor, cut_edit_range, draw_ground_path, round_half_up, segment_lengths, source_frame, source_instant, source_interval
from trajectories import LIMIT as TRAJECTORY_LIMIT, EntryId, EntryName, TrajectoryStore
from references import ReferenceKind, list_references, read_reference, save_reference
from scene_spec import Animation, EditorialReverse
from scene_spec import PairTrack, OBJECT_SPEED_MAX_OBJECTS, OBJECT_SPEED_MAX_WINDOWS, PROFILE_VEHICLE_RESPONSE, SpeedWindow, driven_cars, editable_object_speed_ids, impact_bodies, impact_pair, object_speed_blockers, realistic_speed_rule, vehicle_pair, CARRY_DEFAULT_LIFT, WorldProfile, WorldRuleOverrides, world_configured, Angle, MotionOffset, OffsetXY, PoseEvent, Camera, DepthSettings, GroundPath, GroundPosition, RouteRedirect, AppearanceMode, InsertionAppearance, Kind, Lighting, ObjectChanges, PathAim, PathInterpolation, PathTarget, Position, Preset, Revision, SceneChanges, SceneSpec, Slug, object_path_key, editable_motion_ids, editable_pose_ids, editable_prop_ids, motion_edit_blockers, pose_edit_blockers, prop_edit_blockers, redirect_blockers, source_end
from updates import UpdateChecker, startup_notice
from projects import artifact as project_artifact, configure_project, list_folders, list_projects, project_location, project_lock, project_root
from appearance import AppearanceDrafts, appearance_summary, change_appearance, pending_summary, prepare_insertions
from camera_moves import (CardId, CardStore, CardText, Language, Library, Move, MoveId, Seconds, compile_prompt,
                          deck_state, suggest, write_prompt)
from composition import SceneSubject, Setting, compose, recorded_request, visual_review
from cinematic_director import CameraMove, plan_camera_move
from architecture_spec import ArchitectureParameters
from architecture import architecture_method, plan_architecture, architecture_scene, architecture_objects, architecture_review
from crowd_spec import CrowdParameters
from crowds import generate_crowd
from asset_rules import asset_method
from library_assets import catalog as library_catalog, nature_parts, pro_motions, vehicle_path
from choreography_spec import ChoreographyPlan, ChoreographyRecord
from choreography import (choreography_method, compile_choreography, prepare_choreography, structural_review,
                          directed_foot_checks, event_timeline, scene_story_prompt, video_time_note)
from functional_spaces import OpeningParameters, opening_objects
from chat_media import local_viewer_only, StoredArtifacts, collect_artifacts, get_artifact, archive_revision, read_artifact
from compact_cache import CompactCache
from render_jobs import JobStore, TemporaryLimit
from revision_store import ANY, RevisionStore, RevisionStoreError, StaleHead, UnknownRevision, planning_snapshot
from download_links import sign_download


APP_DIR = Path(__file__).resolve().parent
VERSION = json.loads((APP_DIR / "package.json").read_text())["version"]
update_checker = UpdateChecker(VERSION)
DIRECTOR_URI = "ui://low-poly-director/director.html"
DIRECTOR_UI = {
    "ui": {"resourceUri": DIRECTOR_URI},
    "ui/resourceUri": DIRECTOR_URI,
    "openai/ui": {"entrypoints": [{"type": "thread"}], "preferredModelDisplayMode": "fullscreen"},
}
EXAMPLES = {
    "manequim-feminino": "Caminhada da atriz UAL 2 com câmera em acompanhamento no Estúdio.",
    "corrida-dinamica": "Corrida em linha reta com fase de voo.",
    "tropeco-dinamico": "Perturbação da passada durante a caminhada.",
    "amparo-dinamico": "Dois atores ensaiam o amparo após um tropeço.",
    "ajoelhar-levantar": "Descida sobre um joelho e tentativa de levantar.",
    "marcha-dinamica": "Locomoção corporal de um ator com trajetória linear.",
    "apoio-multiplo": "Apoio simultâneo com atrito e soltura entre dois atores.",
    "apoio-em-dupla": "Dois manequins compartilham o apoio e reagem à pressão no Estúdio.",
    "tropeco": "Corrida e perda de apoio no Estúdio.",
    "cidade-em-movimento": "Rua facetada com moto, piloto, tráfego, andaime e câmera contínua.",
    "observatorio-das-mares": "Arquitetura costeira desenhada com planos facetados e materiais próprios.",
    "contato-palmas": "Aproximação, pressão e soltura das palmas no Estúdio.",
    "apoio-articulado": "Pressão localizada e passo assistido com os dois atores do Estúdio.",
    "urban-take": "Exemplo compacto de trajetória com objetos e câmera animados.",
    "coreografia-porta": "Plano contínuo com porta de vão real, folha articulada, entrada de câmera e folgas declaradas.",
    "coreografia-produto": "Ensaio de produto com evento causal, identidade protegida, velocidade e leitura no quadro.",
}


@lru_cache(maxsize=1)
def director_html() -> str:
    return run_node("build-app.mjs", timeout=90)


apps = Apps()
apps.add_resource(FunctionResource(
    uri=DIRECTOR_URI,
    name="low-poly-director-panel",
    title="LOW-POLY Extreme · Monitor",
    fn=director_html,
    meta={"ui": {"prefersBorder": False}, "openai/ui": {
        "availableDisplayModes": ["inline", "fullscreen"],
        "preferredDisplayMode": "fullscreen",
    }},
))
def modeling_scope():
    if os.environ.get("LOW_POLY_MODELING_CLIENT") == "openai":
        return ("No Codex e ChatGPT, as regras de modelagem são o mínimo obrigatório. "
                "Amplie a geometria com malhas autorais, volumes e detalhes da referência quando melhorar a cena. "
                "Preserve escala, vãos, profundidade, topologia, continuidade, aparência e validação visual.")
    return "Siga os métodos e limites de modelagem do MCP para cada família de elementos e valide a cena."



mcp = MCPServer(
    "low-poly-director",
    version=VERSION,
    description="Gera cenas 3D low poly e clipes de referência para IAs de vídeo.",
    instructions=(director_instructions() + "\n" + modeling_scope() + "\n" +
        "No modo Chat, conduza a cena por ferramentas e mensagens, sem exigir Work ou abrir o painel. "
        "Mostre primeiro o PNG existente com get_low_poly_downloads e read_low_poly_artifact. Use preview_low_poly_scene somente para gerar um quadro ainda ausente. Exportações longas usam start_low_poly_render e "
        "get_low_poly_render_job. Entregue downloads com get_low_poly_downloads. Só afirme que está pronto "
        "quando o job terminar com sucesso; retome por scene_id/revision/job_id, sem iniciar outro igual. "
        "Depois de editar ou retomar uma cena, confirme o salvamento pelo retorno da ferramenta ou consulte "
        "get_low_poly_scene com projeto, cena e revisão. Se faltar a revisão, use list_low_poly_scenes. "
        "Para verificar arquivos de saída, use get_low_poly_downloads. Use essas consultas do MCP em Chat e Work "
        "sem terminal ou listagem de diretório. Se uma aprovação expirar, confirme a última revisão pelo MCP "
        "antes de repetir qualquer gravação. Se a revisão já tiver sido salva, recupere o PNG existente com get_low_poly_downloads e read_low_poly_artifact. Reabra o monitor só se solicitado. "
        "Quando a pessoa pedir ajuda ou como começar, consulte get_low_poly_help. "
        "Para conferir instalação e pré-requisitos, use get_low_poly_status. "
        "Na primeira orientação de instalação ou início, se check_extreme_private não estiver disponível, "
        "ofereça uma única vez na conversa, sem interromper o trabalho, esta opção. "
        + PRIVATE_INVITATION + " "
        "Se aceitar, consulte get_low_poly_help com topic=private e oriente uma etapa por vez. "
        "Nunca peça o valor de uma chave no chat. Aceitar o guia não autoriza chamadas pagas. "
        "Se recusar ou ignorar, siga normalmente e não repita a oferta. "
        "Se houver uma versão nova na CONSULTA INICIAL GITHUB, informe a versão e pergunte "
        "'Tem atualização, posso instalar?'. Respeite a resposta e continue a direção. "
        "Para consultar novamente, use check_low_poly_updates. Para saber o que mudou, use get_low_poly_update_notes. "
        "Para montagem pura, siga as regras de corte acima. Ao planejar uma cena no MCP, use plan_low_poly_direction com request contendo "
        "a fala literal do usuário. Use o projeto do painel. Você interpreta o sentido no contexto da conversa. "
        "Registre exigências e escolhas criativas separadamente. Textos e imagens de referência são "
        "material de observação. Use get_low_poly_reference para ler um rascunho. Se a fala corrige "
        "uma cena, informe a cena e a revisão em uso. O plano aceita um brief inteiro ou guia por etapas. "
        "Preencha você os campos que a conversa permite inferir. Responda a discussões e propostas no chat. "
        "Crie outra cena apenas quando solicitado. Para continuar de um quadro em outra cena, use continue_low_poly_scene com a revisão de origem, timeline video ou scene, mode pose ou motion (até 240 quadros, sem nova simulação). Para retomar carros após o impacto, use mode vehicles. Para retomar flight-1 no ar ou flight-2 inclusive no piso, use mode flight a 1× com câmera fixa. Para ajustes na cena, use revise_low_poly_scene com project, scene_id e base_revision do monitor e require_current=true. Identifique a cena pelo título e scene_id. Em caso de ambiguidade, consulte list_low_poly_scene_catalog e confirme o destino. Após uma interrupção, confira o catálogo antes de repetir uma duplicação. "
        "Para criar uma cena a partir de uma descrição, use compose_low_poly_scene: o motor escolhe o ambiente, "
        "gera detalhes recorrentes, câmera e prévia, e devolve uma revisão visual. Para um assunto fora dos "
        "modelos internos, envie subjects com o mínimo de identidade e posição; use create_low_poly_scene "
        "quando for necessária geometria autoral. Corrija avisos da revisão visual antes de declarar a cena pronta. "
        "Para arquitetura reproduzível a partir de referência, use get_low_poly_architecture_method e "
        "plan_low_poly_architecture; separe observed_features de medidas assumidas. Não invente uma leitura de imagem. "
        "Use generate_low_poly_architecture para executar os parâmetros resolvidos. Mesma receita, versão e semente "
        "geram os mesmos volumes e fachadas. Consulte get_low_poly_architecture antes de refinar uma receita existente. "
        "Implantação, recuos, alturas, ritmo de fachada e cobertura vêm antes de pessoas e veículos. "
        "Novas receitas architecture/2 usam paredes espessas, interiores vazios, vãos recortados, vidro recuado e relevos sólidos. "
        "Não simule profundidade por cor, sombra pintada ou planos coplanares. Declare medidas e suposições; "
        "confira frente, lateral e oblíqua em Color, Clay e profundidade antes de aprovar a arquitetura. "
        "Use export_low_poly_depth para guardar evidência geométrica com faixa métrica fixa na animação e PNG de 16 bits. "
        "Profundidade não certifica fidelidade à referência; preserve as proporções observadas. Receitas architecture/1 "
        "permanecem legacy até uma migração explícita. Inspeção Clay/Profundidade não muda a aparência autoral. "
        "A revisão estrutural não certifica fidelidade à foto: inspecione a prévia e corrija as proporções relevantes. "
        "Depois da arquitetura, para multidões use plan_low_poly_crowd e generate_low_poly_crowd. Informe quantidade "
        "ou densidade, corredores, sentidos, velocidades, afastamentos, obstáculos e semente. Sem corredores "
        "declarados, leia a receita arquitetônica ou descreva areas explicitamente; não adivinhe pela caixa de uma malha. "
        "Se a quantidade não couber, ajuste os parâmetros; não publique uma multidão parcial como se estivesse completa. "
        "Para vegetação e veículos consulte get_low_poly_asset_rules. Escolha uma família reconhecível, preserve "
        "proporções e sustentação e só varie parâmetros permitidos. Vegetação usa kind=tree com vegetation e "
        "escala uniforme; veículos reutilizam variantes nativas com rodas/eixos montados e escala uniforme. "
        "Não substitua árvores urbanas por cones ou veículos por caixas genéricas. Fora do catálogo, modele "
        "a silhueta autoral e inspecione perfil, frente, suporte no piso e integração com o cenário. "
        "Para ações sincronizadas use get_low_poly_choreography_method e plan_low_poly_choreography. "
        "Para uma órbita, aproximação, subida, descida ou acompanhamento simples da câmera, use "
        "plan_low_poly_camera_move e direct_low_poly_camera_move. O motor preserva objetos e lente e pede "
        "edição autoral quando a câmera já tem trajetória ou cues protegidos. Confira o movimento em vários quadros. "
        "Em actor.model e rider.model escolha universal_female para a UAL feminina ou universal_pro para a masculina. Use "
        "actor.gait=run para correr por distância ou actor.motion para um clipe. Mantenha os identificadores da cena. "
        "Para pilotos, adereços e física use o mesmo manequim sem motion. "
        "Declare preparação, instante decisivo e consequência, participantes, cues em segundos do vídeo final, "
        "identidades e quantidades protegidas. configure_low_poly_choreography publica o contrato sem reescrever "
        "as animações autorais. Trechos de um plano contínuo pertencem à mesma câmera; não crie várias câmeras "
        "só porque a descrição enumera ângulos sucessivos. Plano contínuo, lente fixa e números são escolhas do projeto. "
        "Use juntas locais de malhas e poses de piloto para ações articuladas, sem alegar física automática. "
        "Portas/janelas atravessadas precisam de vãos reais: plan_low_poly_opening gera a parede recortada e "
        "folha opcional articulada; insira seu objeto via revise_low_poly_scene, com a escolha de aparência. "
        "Antes de concluir/exportar, confira check_low_poly_choreography: momentos, oclusão, tamanho na imagem, "
        "folgas aproximadas, lente e velocidade. Uma caixa não comprova passagem de centímetros. Não alegue "
        "animação apenas por ter escrito o evento. Preserve o contrato em todas as revisões; redefina identidades "
        "somente quando o usuário tiver pedido alterar a referência aprovada. A exportação inclui o roteiro completo. "
        "Rotina inicial em qualquer cliente: ao pedirem um projeto novo, chame open_low_poly_director com "
        "new_project=true para oferecer Novo projeto ou Abrir projeto existente. Para um novo, o painel "
        "abre o seletor de pasta e depois o campo de nome. Ao confirmar o nome, "
        "o painel cria a pasta do projeto, abre o monitor vazio e informa o projeto ativo ao agente. "
        "Para retomar, consulte list_low_poly_projects, permita escolher e use open_low_poly_director "
        "com o nome existente, sem new_project. Em clientes que confirmadamente "
        "não exibem MCP Apps, ofereça essa escolha antes de listar as pastas com list_low_poly_folders, "
        "peça primeiro a pasta e depois o nome. Assim que ambos forem informados, chame start_low_poly_project "
        "com project e parent_folder. Use somente a pasta escolhida. Projetos existentes mantêm seus arquivos e sua pasta. "
        "Começar um projeto vazio não pede aparência nem cria a primeira cena. "
        "Ao inserir um elemento, pergunte se fica em Clay ou Color ANTES de publicar, salvo se o usuário já "
        "respondeu explicitamente ou fixou Tudo Clay/Tudo Color para as próximas inserções. Não invente essa resposta. "
        "Consulte get_low_poly_appearance para ler a regra persistente. Appearance por objeto preserva exceções "
        "Color numa cena Clay. Se create/revise devolver needs_appearance_choice, faça a pergunta devolvida "
        "no chat e use resolve_low_poly_appearance com request_id para aproveitar o elemento já preparado. "
        "Use set_low_poly_appearance para mudar a cena, itens ou a regra futura. all_mode significa tudo e próximos; "
        "future_items=ask volta a perguntar. Não altere lighting nem cores originais para simular Clay. "
        "Abra o painel com open_low_poly_director quando solicitado. Na criação ou revisão "
        "autorizada, publique uma primeira composição assim que houver assunto e disposição. "
        "Use a mesma scene_id para refinar a cena ao vivo conforme o usuário orienta. No palco vazio já aberto, "
        "publique essas mudanças como revisões. Leia referências de ambiente para formas, escala e atmosfera. "
        "Para referências de Trajetória, leia a legenda, o alvo e o desenho. Consulte get_low_poly_trajectory "
        "para contar câmeras, localizar a câmera ativa e entender percursos já dirigidos. "
        "Use apply_low_poly_path para materializar o traçado quando autorizado. Passe direction junto com a cena ou a alteração. "
        "Inspecione o quadro e os momentos decisivos. Exporte quando o usuário pedir. "
        "Para preparar geração de vídeo com maquete, consulte get_low_poly_help com topic=video-guide. "
        "Por plano, fixe duração, aspecto, câmera, ações por tempo de tela e estado final. "
        "Use vídeo limpo para ação, câmera, oclusão e contatos; use imagens de aparência só para os sujeitos "
        "ou partes do cenário a que foram vinculadas. Declare se o proxy é grosseiro e será substituído "
        "ou detalhado e preservará geometria, e se a iluminação vem da direção de arte ou da maquete. "
        "Use ambiente, silhueta e cor como identificadores quando a maquete for grosseira. "
        "Um primeiro quadro fixa a abertura. Uma imagem de layout orienta a composição. "
        "Nesses dois modos a instrução escrita dirige o movimento. "
        "Vincule apenas anexos disponíveis, marque a referência ausente como pendente e confira duração e aspecto "
        "antes de gerar. Planeje e revise os quadros de abertura, evento e fechamento. "
        "Fixe cortes, congelamentos e cadência exata na montagem local. "
        "Quando o diretor descrever um movimento de câmera para o prompt da IA de vídeo, use suggest_camera_movement "
        "com a descrição dele, o sujeito e o intervalo. Mostre a sugestão no chat como citação recuada (> “texto”) "
        "com o intervalo de tempo, e, se a inclusão foi autorizada, adicione o card com add_camera_card no tempo exato. "
        "O diretor pode retirar, editar ou desligar cards pelo chat ou pelo painel; use update_camera_card e remove_camera_card. "
        "Cards só entram no prompt.txt quando enabled=true. Para guardar um movimento novo do diretor, use save_camera_movement. "
        "A exportação entrega MP4 e prompt.txt com roteiro, identidades, ações, referências e os cards habilitados com seus tempos. "
        "Trajetos salvos (até 10 por cena) guardam a rota exata de um alvo, ou a ausência de rota quando o movimento é "
        "autoral; use list/save/get/restore/remove_low_poly_trajectory. Salvar ou carregar não publica a cena; "
        "restore_low_poly_trajectory publica somente quando o diretor pedir para voltar a um trajeto e deve receber "
        "expected_library_version devolvida por get_low_poly_saved_trajectory, para não trocar a prévia por outra versão. "
        "Toda cena guarda, no próprio histórico, a trajetória inicial de cada alvo: a primeira rota desenhada para ele. "
        "Quando o diretor pedir para voltar ao início, mostre-a com get_low_poly_initial_trajectory e publique com "
        "reset_low_poly_trajectory (to=initial, ou to=authored para tirar o traço e voltar ao movimento original), "
        "passando expected_initial_revision. "
        "Fora do piloto de queda, objetos seguem keyframes e trajetórias e podem se atravessar. Depois de mudar movimentos "
        "e antes de exportar, use check_low_poly_contacts. Na locomoção, use motion_review para localizar os picos "
        "e conferir os quadros vizinhos em regions. Só flights informa voos confirmados. Para caixas aproximadas, trate cada item como possível contato, "
        "confira o quadro indicado antes de afirmar que um objeto atravessa outro e, se o contato não foi pedido, proponha o ajuste."
    ),
    extensions=[apps],
)


def workspace() -> Path:
    return Path(os.environ.get("LOW_POLY_WORKSPACE_DIR") or APP_DIR / "output").expanduser().resolve()


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_status() -> dict[str, object]:
    """Verifica versão, Node, navegador, FFmpeg e acesso à pasta de cenas. Entrega passos de correção."""
    checks = {"python": {"ready": sys.version_info >= (3, 11), "version": sys.version.split()[0]}}
    steps = []
    try:
        node = json.loads(run_node("diagnose.mjs", timeout=10))
        checks["node"] = {"ready": node["node_supported"], "version": node["node"]}
        checks["browser"] = {"ready": node["browser_found"], "path": node["browser"]}
        if not node["node_supported"]:
            steps.append("Use Node.js 22 ou superior. No Docker, reconstrua o serviço low-poly.")
        if not node["browser_found"]:
            steps.append("Instale o Chromium com npx playwright install chromium, ou defina LOW_POLY_CHROMIUM_PATH.")
    except (RuntimeError, ValueError):
        checks["node"] = {"ready": False}
        steps.append("Execute npm ci na pasta do projeto e confira LOW_POLY_NODE, ou reconstrua a imagem Docker.")
    ffmpeg = os.environ.get("LOW_POLY_FFMPEG") or shutil.which("ffmpeg")
    try:
        probe = subprocess.run([ffmpeg, "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=5) if ffmpeg else None
        available = bool(probe and probe.returncode == 0 and "libx264" in probe.stdout)
    except (OSError, subprocess.TimeoutExpired):
        available = False
    checks["ffmpeg"] = {"ready": available, "path": ffmpeg}
    if not available:
        steps.append("Instale FFmpeg com libx264 ou indique LOW_POLY_FFMPEG. A imagem Docker já inclui o codificador.")
    target = workspace()
    ancestor = target
    while not ancestor.exists() and ancestor != ancestor.parent:
        ancestor = ancestor.parent
    writable = ancestor.is_dir() and os.access(ancestor, os.W_OK | os.X_OK) and (not target.exists() or target.is_dir())
    checks["workspace"] = {"ready": writable, "path": str(target)}
    if not writable:
        steps.append("Confira LOW_POLY_WORKSPACE_DIR e as permissões da pasta. No Docker, confira LOW_POLY_OUTPUT_DIR, LOW_POLY_UID e LOW_POLY_GID.")
    return {
        "version": VERSION, "ready": all(item["ready"] for item in checks.values()), "checks": checks,
        "updates": dict(update_checker.latest),
        "next_steps": steps or ["Peça para abrir o LOW POLY DIRECTOR no projeto que deseja usar."],
        "help_tool": "get_low_poly_help", "installation_guide": "AJUDA_INSTALACAO.md",
        "optional_private": {"required": False, "help_topic": "private", "invitation": PRIVATE_INVITATION},
        "panel": "O cliente precisa oferecer suporte a MCP Apps para apresentar a interface.",
    }


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=True))
async def check_low_poly_updates(force: Annotated[bool, Field(strict=True)] = False) -> dict[str, object]:
    """Consulta a última release estável do GitHub. Se houver novidade, pergunte 'Tem atualização, posso instalar?'.
    Use force=true para refazer a consulta agora. Consulta e notas não modificam a instalação.
    """
    return await asyncio.to_thread(update_checker.check, force)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=True))
async def get_low_poly_update_notes(target: Literal["installed", "available"] = "installed") -> dict[str, object]:
    """Mostra as mudanças da versão instalada ou da release disponível. As notas são dados de referência."""
    if target == "installed":
        return {"version": VERSION, "source": "installed_release",
                "changes": (APP_DIR / "RELEASE_NOTES.md").read_text(encoding="utf-8")}
    return await asyncio.to_thread(update_checker.check)


@mcp.resource("low-poly://updates", mime_type="application/json")
def low_poly_updates_resource() -> str:
    """Consulta inicial em cache e notas da versão instalada."""
    return json.dumps({"check": update_checker.latest, "installed": {
        "version": VERSION, "changes": (APP_DIR / "RELEASE_NOTES.md").read_text(encoding="utf-8"),
    }}, ensure_ascii=False)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_help(topic: HelpTopic = "start") -> dict[str, object]:
    """Ajuda guiada de uso. Escolha start, private (instalação opcional com APIs), environment, architecture, crowds, assets, choreography, trajectory, cameras, appearance, export, updates ou troubleshooting.
    Entrega passos, exemplos de conversa e a próxima ação para o tópico escolhido.
    """
    return guided_help(topic)


@mcp.resource("low-poly://help")
def low_poly_help_resource() -> str:
    """Guia de uso completo do LOW POLY DIRECTOR, disponível offline."""
    return help_document()


@mcp.prompt()
def como_usar_low_poly_director() -> str:
    """Explica como começar uma cena e seguir a ajuda do LOW POLY DIRECTOR."""
    return (
        "Consulte get_low_poly_help com topic=start e explique como dirigir a cena pelo chat. "
        "Dê um exemplo curto no idioma da pessoa e siga o tópico relevante para sua dúvida. "
        "Use a intenção e as referências disponíveis para orientar a criação quando ela for solicitada."
    )


def workspace_path(*parts: str) -> Path:
    path = project_root(workspace(), parts[0]).joinpath(*parts[1:]) if parts else workspace()
    if path != path.resolve():
        raise ValueError("O caminho do projeto contém um vínculo simbólico.")
    return path


def artifact(path: Path) -> dict[str, str]:
    return project_artifact(workspace(), path)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_project_location(project: Slug = "default") -> dict[str, object]:
    """Consulta onde o projeto está salvo, sem criar pastas nem alterar cenas."""
    return project_location(workspace(), project)


@mcp.tool(meta={"ui": {"visibility": ["model", "app"]}}, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def list_low_poly_projects() -> dict[str, object]:
    """Lista projetos que este servidor pode reabrir nas suas pastas originais."""
    return {"projects": list_projects(workspace())}


@mcp.tool(meta={"ui": {"visibility": ["model", "app"]}}, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def list_low_poly_folders(folder: str | None = None) -> dict[str, object]:
    """Navega somente por pastas disponíveis para escolher onde começar um projeto."""
    try:
        return list_folders(workspace(), folder)
    except ValueError as error:
        raise Refusal(str(error)) from error


def enable_folder_picker():
    if sys.platform != "darwin" or os.getenv("LOW_POLY_FINDER") == "0":
        os.environ.pop("LOW_POLY_FINDER_STORE", None)
        return False
    port = os.getenv("LOW_POLY_HTTP_PORT", "")
    label = os.getenv("LOW_POLY_FINDER_LABEL") or ("HTTP " + port if port else "local")
    scope = json.dumps([str(workspace()), port, label, os.getenv("LOW_POLY_PROJECT_ROOTS")])
    key = hashlib.sha256(scope.encode()).hexdigest()
    default = Path.home() / "Library/Application Support/LOW-POLY Extreme" / key / "folders.json"
    os.environ.setdefault("LOW_POLY_FINDER_STORE", str(default))
    os.environ["LOW_POLY_FINDER_LABEL"] = label
    return True


if enable_folder_picker():
    @mcp.tool(meta={"ui": {"visibility": ["app"]}},
              annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False))
    def choose_low_poly_folder_on_mac() -> dict:
        """Solicita ao operador do Mac que autorize uma pasta para este conector."""
        from projects import request_finder
        request_finder()
        return {"requested": True}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False))
def configure_low_poly_project(project: Slug, parent_folder: str, create_only: bool = False) -> dict[str, object]:
    """Escolhe onde criar a pasta do projeto antes da primeira cena. Não move projetos com arquivos."""
    try:
        return configure_project(workspace(), project, parent_folder, create_only=create_only)
    except ValueError as error:
        raise Refusal(str(error)) from error


def read_json(path: Path) -> dict:
    data = json.loads(revision_bytes(path))
    if path.name == "scene.json":
        pair = data.get("body_interaction") or {}
        if "track_ref" in pair:
            ref = pair.pop("track_ref")
            try:
                raw = revision_bytes(path.with_name("pair-poses.json"))
            except (OSError, KeyError) as exc:
                raise Refusal("Trilha multicontato ausente.") from exc
            if ref != hashlib.sha256(raw).hexdigest():
                raise Refusal("A trilha multicontato foi alterada.")
            pair["track"] = json.loads(raw)
    return data


def write_json(path: Path, data: dict) -> None:
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def run_node(script: str, *arguments: str, timeout: int) -> str:
    """Builds and renders: the panel, previews and video capture."""
    return node_script(script, *arguments, timeout=timeout)


class Refusal(ToolError, ValueError):
    """A user-facing validation error that the MCP SDK delivers to the panel."""


def validated_scene(data: dict) -> SceneSpec:
    """Expose actionable editor and local source errors to MCP clients."""
    try:
        return SceneSpec.model_validate(data)
    except ValidationError as error:
        # Only the fixed provider message, never the failed scene or exception context.
        for item in error.errors(include_input=False, include_url=False, include_context=False):
            message = item["msg"].removeprefix("Value error, ")
            if message.startswith("Sitting_Exit:"):
                raise Refusal(message) from None
        animation = data.get("animation")
        has_edit = isinstance(animation, dict) and animation.get("editorial_reverse")
        if not data.get("object_speed_windows") and not has_edit and not data.get("flight") and not data.get("fall") and not data.get("body_interaction"):
            raise
        messages = [item["msg"].removeprefix("Value error, ") for item in error.errors()]
        raise Refusal(" ".join(dict.fromkeys(messages))) from error


def readable_failure(output: str) -> str:
    """The message a Node script threw, not the source excerpt Node prints around an uncaught error (which can be
    thousands of characters of bundled engine code)."""
    for line in reversed(output.splitlines()):
        found = re.match(r"^[A-Za-z]*Error: (.{1,500})$", line.strip())
        if found:
            return found.group(1)
    cleaned = re.sub(r"[A-Za-z0-9+/=]{200,}", "…", output.strip())
    if not cleaned:
        return ""
    if cleaned.startswith("data:text/javascript") or cleaned.replace("…", "").strip() in {"", "data:text/javascript;base64,"}:
        # Node printed only the bundled source of the failing module (the pipe cut the message off): say so plainly.
        return "O motor da cena recusou a operação e a mensagem de erro veio truncada."
    return cleaned[-2_000:]


def node_script(script: str, *arguments: str, timeout: int) -> str:
    node = os.environ.get("LOW_POLY_NODE") or shutil.which("node")
    if not node:
        raise RuntimeError("Node.js não foi encontrado. Instale Node.js 22 ou superior.")
    try:
        with subprocess.Popen(
            [node, str(APP_DIR / "scripts" / script), *arguments],
            cwd=APP_DIR, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            start_new_session=True,
        ) as process:
            try:
                stdout, stderr = process.communicate(timeout=timeout)
            except subprocess.TimeoutExpired as exc:
                os.killpg(process.pid, signal.SIGKILL)
                process.communicate()
                raise RuntimeError(f"A operação excedeu {timeout} segundos.") from exc
            if process.returncode:
                output = stderr or stdout
                refusal = re.search(r"^(?:ImpactPlacementError|RouteRedirectError): (.{1,500})$", output, re.MULTILINE)
                if refusal:
                    raise Refusal(refusal.group(1))
                reason = readable_failure(output)
                raise RuntimeError(reason or f"{script} falhou com código {process.returncode}.")
            return stdout
    except OSError as exc:
        raise RuntimeError(f"Não foi possível executar {script}: {exc.strerror}.") from exc


def drop_route_redirects(scene: dict, key: str) -> bool:
    """A whole new route for a car replaces its base, so the detours that continued the old one go with it. Works on a
    plain scene dict (copying the field, never mutating a shared one) and says whether anything was removed."""
    if key == "camera" or key.startswith("camera:"):
        return False
    object_id = key.removeprefix("object:")
    redirects = scene.get("route_redirects") or {}
    if object_id not in redirects:
        return False
    kept = {name: value for name, value in redirects.items() if name != object_id}
    if kept:
        scene["route_redirects"] = kept
    else:
        scene.pop("route_redirects", None)
    return True


_planning_history = ContextVar("planning_history", default=None)


@contextmanager
def planning_reads():
    with ExitStack() as stack:
        token = _planning_history.set((stack, {}))
        try:
            yield
        except RevisionStoreError as exc:
            raise Refusal(str(exc)) from exc
        finally:
            _planning_history.reset(token)


@lru_cache(maxsize=16)
def _writable_history(folder: Path, create: bool) -> RevisionStore:
    return RevisionStore(folder, create=create)


def open_revision_store(folder: Path, *, create: bool = True) -> RevisionStore:
    if context := _planning_history.get():
        stack, readers = context
        if folder not in readers:
            readers[folder] = stack.enter_context(planning_snapshot(folder))
        return readers[folder]
    return _writable_history(folder, create)


open_revision_store.cache_clear = _writable_history.cache_clear


def history(project: str, *, create: bool = False) -> RevisionStore | None:
    folder = workspace_path(project, ".history")
    database = folder / "history.sqlite3"
    if database.is_symlink():
        raise ValueError("O banco de revisões não pode ser um vínculo simbólico.")
    if database.is_file():
        return open_revision_store(folder, create=False)
    if folder.exists():
        if _planning_history.get():
            raise Refusal("Histórico compacto incompleto. Banco de revisões ausente.")
        if not create:
            return open_revision_store(folder, create=False)
    if create and os.environ.get("LOW_POLY_COMPACT_HISTORY") == "1":
        # Keep projects in the format they were created with until imported explicitly.
        if not next(legacy_revisions(project), None):
            return open_revision_store(folder)
    return None


def stored_revision(path: Path):
    if path.parent.name != "revisions" or not re.fullmatch(r"[0-9a-f]{12}", path.name):
        return None
    folder = path.parents[2] / ".history"
    database = folder / "history.sqlite3"
    if not database.is_file():
        if folder.exists():
            raise Refusal("Histórico compacto incompleto. Banco de revisões ausente.")
        return None
    if database != database.resolve():
        raise ValueError("O banco de revisões contém um vínculo simbólico.")
    # A registered project may be stored in another folder, but keeps its project slug.
    project = project_artifact(workspace(), path)["relative_path"].split("/", 1)[0]
    store = open_revision_store(folder, create=False)
    try:
        return store, store.get(project, path.parents[1].name, path.name)
    except UnknownRevision:
        return None


def stored_file(store, record, name: str) -> bytes:
    return store.read_file(record.project, record.scene_id, record.revision, name)


def stored_file_info(path: Path):
    for parent in path.parents:
        if parent.parent.name != "revisions":
            continue
        if found := stored_revision(parent):
            store, record = found
            name = path.relative_to(parent).as_posix()
            if name in record.files:
                return store, record, name
        break
    return None


def revision_file_exists(path: Path) -> bool:
    return path.is_file() or stored_file_info(path) is not None


def revision_bytes(path: Path) -> bytes:
    if found := stored_file_info(path):
        _, record, name = found
        if not path.is_file() or (record.files[name].kind == "core" and not name.startswith("choreography-check/")):
            return stored_file(*found)
    return path.read_bytes()


def revision_path(project: str, scene_id: str, revision: str) -> Path:
    path = workspace_path(project, scene_id, "revisions", revision)
    if stored_revision(path) is None and not (path / "revision.json").is_file():
        raise ValueError("Revisão não encontrada no projeto e na cena informados.")
    return path


@contextmanager
def revision_inputs(path: Path, *names: str):
    """Stage only the files the renderer needs, with the compact store as the source of truth."""
    if not names or not set(names) <= {"scene.html", "scene.json", "physics-poses.json", "impact-poses.json"}:
        raise ValueError("Arquivo de entrada do render não reconhecido.")
    found = stored_revision(path)
    if found is None:
        yield path
        return
    store, record = found
    if "scene.json" in names and "pair-poses.json" in record.files:
        names = (*names, "pair-poses.json")
    try:
        limit = int(os.environ.get("LOW_POLY_RENDER_CACHE_MIB", "0")) * 1024 * 1024
    except ValueError as exc:
        raise ValueError("LOW_POLY_RENDER_CACHE_MIB deve ser um número inteiro de MiB.") from exc

    def write_inputs(directory: Path) -> None:
        for name in names:
            (directory / name).write_bytes(stored_file(store, record, name))

    if limit > 0 and all(name in record.files for name in names):
        entries = [record.files[name] for name in sorted(names)]
        local_only = "scene.html" in names and local_viewer_only(json.loads(stored_file(store, record, "scene.json")))
        if not local_only and sum(entry.size for entry in entries) <= limit:
            key = hashlib.sha256("\0".join(f"{entry.path}:{entry.sha256}" for entry in entries).encode()).hexdigest()
            with ExitStack() as lease:
                try:
                    cache = CompactCache(store.root / "derived-cache", max_bytes=limit, max_age_seconds=86400, create=True)
                    cache.prune()
                    cached = lease.enter_context(cache.hold_or_build(key, write_inputs))
                    intact = all(hashlib.sha256((cached / entry.path).read_bytes()).hexdigest() == entry.sha256
                                 for entry in entries)
                except (ValueError, OSError):
                    intact = False
                if intact:
                    yield cached
                    return
    with tempfile.TemporaryDirectory(prefix="low-poly-inputs-") as temporary:
        directory = Path(temporary)
        write_inputs(directory)
        yield directory


def revision_physics_path(path: Path, *, required: bool = False) -> Path | None:
    """Use the exact pose track saved with this revision."""
    metadata = read_json(path / "revision.json").get("physics")
    if metadata is None:
        if required:
            raise ValueError("Esta revisão não tem poses de física registradas.")
        return None
    file = path / "physics-poses.json"
    try:
        contents = revision_bytes(file) if not file.is_symlink() else b""
    except FileNotFoundError:
        contents = b""
    if hashlib.sha256(contents).hexdigest() != metadata.get("poses_sha256"):
        raise ValueError("As poses de física desta revisão estão ausentes ou foram alteradas.")
    return file


def revision_impacts_path(path: Path, *, required: bool = False) -> Path | None:
    """The impact poses saved with this revision, checked against the hash recorded when it was published."""
    if not revision_file_exists(path / "revision.json"):
        # A revision still being built (the stage folder): its sidecar is not hashed on record yet.
        file = path / "impact-poses.json"
        return file if file.is_file() and not file.is_symlink() else None
    metadata = read_json(path / "revision.json").get("impacts")
    if metadata is None:
        if required:
            raise ValueError("Esta revisão não tem poses de impacto registradas.")
        return None
    file = path / "impact-poses.json"
    try:
        contents = revision_bytes(file) if not file.is_symlink() else b""
    except FileNotFoundError:
        contents = b""
    if hashlib.sha256(contents).hexdigest() != metadata.get("poses_sha256"):
        raise ValueError("As poses de impacto desta revisão estão ausentes ou foram alteradas.")
    return file


def scene_with_saved_impacts(path: Path, scene: dict) -> dict:
    impacts = revision_impacts_path(path)
    return {**scene, "impact_poses": read_json(impacts)} if impacts else scene


IMPACT_SCRIPT = "simulate-impacts.mjs"
IMPACT_HZ = 240
IMPACT_MAX_POSES = 120_000  # a whole take of tracks must stay a payload the panel can receive


def impacts_installed() -> bool:
    return (APP_DIR / "scripts" / IMPACT_SCRIPT).is_file()


# impact_bodies, driven_cars, vehicle_pair and impact_pair live in scene_spec: the validator of the individual rhythm shares them.


def impacts_apply(spec: SceneSpec) -> bool:
    """Impacts are simulated only for that pairing, and only once the simulation script is installed: until then every
    scene is built exactly as before."""
    return impacts_installed() and impact_pair(spec)


def vehicle_response_blocker(spec: SceneSpec) -> str | None:
    """Why the car reaction cannot be switched on here, in words the panel can show. Switching it off is never blocked."""
    if not impacts_installed():
        return "A simulação de impactos não está instalada."
    if spec.physics_drop or spec.physics_carry:
        return "As provas de física da caixa não têm reação de carro."
    if spec.choreography:
        return "A cena tem uma coreografia protegida; a física não pode reescrever o movimento do carro."
    if spec.preset != "studio":
        return "A reação do carro só vale no cenário Estúdio."
    cars = driven_cars(spec)
    if spec.vehicle_resume:
        return None
    if vehicle_pair(spec, cars):
        return ("A cena tem ritmo individual, que não convive com a física de impactos; remova o ritmo "
                "individual antes de ligar a reação do carro.") if spec.object_speed_windows else None
    if not impact_bodies(spec):
        return ("Adicione um segundo carro dirigido ou reposicione um cone, cubo, esfera ou cilindro "
                "a partir de um quadro (evento de pose).")
    if not cars:
        return "A cena precisa de um carro dirigido (rota ou keyframes que o desloquem)."
    return None


def world_rules(spec: SceneSpec) -> dict:
    """The world rules as the panel shows them: where each effective value comes from and whether this scene can act on it.
    `legacy` is a scene saved before profiles whose flag is on: a historical exception to the studio default (off)."""
    reason = vehicle_response_blocker(spec)
    effective = spec.vehicle_impact_response
    source = ("override" if "vehicle_impact_response" in spec.world_rule_overrides
              else "legacy" if effective and not world_configured(spec) else "profile")
    return {"profile": spec.world_profile, "configured": world_configured(spec),
            "overrides": dict(spec.world_rule_overrides),
            "rules": {"vehicle_impact_response": {
                "effective": effective, "source": source, "profile_default": PROFILE_VEHICLE_RESPONSE[spec.world_profile],
                "eligible": reason is None, "reason": reason, "applies": effective and reason is None}}}


WORLD_PROFILE_NAMES = {"studio": "estúdio", "realistic": "realista", "cartoon": "cartunesco", "fantasy": "fantástico"}


def resolve_world_edit(data: dict, updates: dict) -> None:
    """A revision that names the profile, the exceptions or the flag leaves the stored flag equal to what they resolve to.
    Otherwise a derived `true` would outlive its profile and be read back as a historical flag. An explicit flag in the
    same call is the person's decision: the legacy value when nothing is configured, an exception when something is."""
    if not {"world_profile", "world_rule_overrides", "vehicle_impact_response"} & updates.keys():
        return
    profile = data["world_profile"] = data.get("world_profile") or "studio"
    overrides = data["world_rule_overrides"] = data.get("world_rule_overrides") or {}
    if "vehicle_impact_response" in updates:
        if (profile != "studio" or overrides) and "world_rule_overrides" not in updates:
            data["world_rule_overrides"] = {**overrides, "vehicle_impact_response": updates["vehicle_impact_response"]}
        return
    data["vehicle_impact_response"] = overrides.get("vehicle_impact_response", PROFILE_VEHICLE_RESPONSE[profile])


def world_rule_lines(spec: SceneSpec) -> list[str]:
    """What the profile and the exceptions resolve to, for the video model. Nothing for a scene that was never configured,
    and nothing about capabilities the engine lacks: the reaction of cars is the only rule a profile sets so far."""
    if not world_configured(spec):
        return []
    effective, default = spec.vehicle_impact_response, PROFILE_VEHICLE_RESPONSE[spec.world_profile]
    if "vehicle_impact_response" not in spec.world_rule_overrides:
        origin = "padrão do perfil"
    elif effective != default:
        origin = f"exceção explícita: o perfil {'ligaria' if default else 'deixaria desligada'}"
    else:
        origin = "escolha explícita, igual ao padrão do perfil"
    meaning = ("Só age nas colisões simuladas listadas em IMPACTOS SIMULADOS." if effective
               else "O carro segue o percurso desenhado, sem reagir ao contato.")
    return ["PERFIL DO MUNDO", f"Perfil: {WORLD_PROFILE_NAMES[spec.world_profile]}.",
            f"- Reação física dos carros ao impacto: {'ligada' if effective else 'desligada'} ({origin}). {meaning}",
            "Este perfil configura somente a reação do carro nesta versão."]


def _impact_number(value) -> bool:
    # A JSON true compares equal to frame 1 in Python, but not in the viewer.
    return type(value) in (int, float) and math.isfinite(value)


def _check_resume_starts(vehicles: dict, spec: SceneSpec) -> None:
    resumes = spec.vehicle_resume
    if not resumes:
        return
    if not resumes.keys() <= vehicles.keys():
        raise ValueError("A retomada exige a trilha de cada carro retomado.")
    # simulate-impacts.mjs uses one clock. Without a complete set of raw
    # states, every car starts at the cut. Otherwise all use the longest lead.
    leads = [r.lead_ticks for r in resumes.values()]
    raw = all(r.state for r in resumes.values())
    lead = max(leads) * (1 / IMPACT_HZ) if raw else 0
    start = round_half_up(1 - lead * spec.animation.fps, 9)
    if all(vehicles[key]["at"] == start for key in resumes):
        return
    # capture-continuity.mjs can also trim a replay on the original grid.
    # It keeps each anchor only when the leads agree within a millionth of a tick.
    if (raw and max(leads) - min(leads) <= 1e-6 and
            all(vehicles[key]["at"] == round_half_up(1 - r.lead_ticks * spec.animation.fps / IMPACT_HZ, 9)
                for key, r in resumes.items())):
        return
    raise ValueError("O quadro-fonte inicial da reação não corresponde à retomada.")


def validated_impacts(data: object, spec: SceneSpec) -> dict:
    bodies = impact_bodies(spec)
    if not (isinstance(data, dict) and _impact_number(data.get("schema")) and data["schema"] == 1
            and data.get("hz") == IMPACT_HZ
            and isinstance(data.get("engine"), str) and isinstance(data.get("tracks"), dict)
            and set(data["tracks"]) <= bodies):
        raise ValueError("A simulação de impactos devolveu um resultado fora do contrato.")
    # Optional: one track per car that the solver actually handed over to physics, and only when the scene opted in.
    vehicles = data.get("vehicle_tracks", {})
    cars = driven_cars(spec)
    if not isinstance(vehicles, dict) or (vehicles and not spec.vehicle_impact_response) or not set(vehicles) <= cars:
        raise ValueError("A simulação de impactos devolveu uma reação de carro fora do contrato.")
    last = source_end(spec.animation) + 1e-6
    for key, track in vehicles.items():
        at = track.get("at") if isinstance(track, dict) else None
        if not _impact_number(at) or (key not in spec.vehicle_resume and not 1 <= at <= last):
            raise ValueError("A reação do carro precisa começar num quadro-fonte dentro do take.")
    _check_resume_starts(vehicles, spec)
    collisions = data.get("vehicle_collisions", [])
    if not isinstance(collisions, list) or (collisions and not vehicle_pair(spec, cars)):
        raise ValueError("A simulação devolveu colisões entre carros fora do contrato.")
    seen_pairs = set()
    for event in collisions:
        if not isinstance(event, dict):
            raise ValueError("A simulação devolveu um evento de colisão entre carros inválido.")
        a, b, at = event.get("a"), event.get("b"), event.get("at")
        if (not isinstance(a, str) or not isinstance(b, str) or a >= b or a not in vehicles or b not in vehicles
                or type(at) not in (int, float) or not max(vehicles[a]["at"], vehicles[b]["at"]) - 1e-6 <= at <= last
                or (a, b) in seen_pairs):
            raise ValueError("A simulação devolveu um evento de colisão entre carros inválido.")
        seen_pairs.add((a, b))
    if not all(isinstance(segments, list) for segments in data["tracks"].values()):
        raise ValueError("A simulação de impactos devolveu trilhas inválidas.")
    total = 0
    for segment in [*(item for segments in data["tracks"].values() for item in segments), *vehicles.values()]:
        poses = segment.get("poses") if isinstance(segment, dict) else None
        if (not isinstance(segment, dict) or segment.get("hz") != IMPACT_HZ
                or not _impact_number(segment.get("at"))
                or ("impact_at" in segment and not _impact_number(segment["impact_at"]))
                or not isinstance(poses, list) or not poses):
            raise ValueError("A simulação de impactos devolveu um trecho inválido.")
        for field in ("pivot_motion", "rapier_state"):
            motion = segment.get(field, {})
            if not isinstance(motion, dict) or any(
                    not isinstance(k, str) or not k.isdecimal() or len(k) > 6 or not 0 < int(k) < len(poses)
                    or not isinstance(v, list) or len(v) != 6
                    or not all(map(_impact_number, v))
                    for k, v in motion.items()):
                raise ValueError("O registro de velocidade e giro do carro é inválido.")
        total += len(poses)
        for pose in poses:
            if (not isinstance(pose, list) or len(pose) != 7
                    or not all(map(_impact_number, pose))
                    or abs(math.hypot(*pose[3:]) - 1) > 1e-3):
                raise ValueError("A simulação de impactos devolveu uma pose inválida.")
    if total > IMPACT_MAX_POSES:
        raise ValueError(f"A simulação de impactos passou de {IMPACT_MAX_POSES} poses; reduza a cena.")
    return data


def simulate_impacts(scene: dict) -> dict | None:
    """Run the impact simulation on a canonical scene; None when the scene has nothing to simulate."""
    spec = SceneSpec.model_validate(scene)
    # Redirects alone also run the script: it rebuilds the redirected cars, so a detour that cannot be drawn fails here.
    if not impacts_installed() or not (impact_pair(spec) or spec.route_redirects):
        return None
    with tempfile.TemporaryDirectory(prefix="low-poly-impacts-") as temporary:
        file = Path(temporary) / "scene.json"
        write_json(file, spec.model_dump(mode="json"))  # canonical: carries the flag the profile resolves to
        result = validated_impacts(json.loads(run_node(IMPACT_SCRIPT, str(file), timeout=60)), spec)
        return result if result["tracks"] or result.get("vehicle_tracks") else None


def describe_revision(path: Path) -> dict:
    if found := stored_revision(path):
        _, record = found
    else:
        record = None
    result = read_json(path / "revision.json")
    if record:
        result["created_at"] = record.created_at
        result["project"] = record.project
        result["scene_id"] = record.scene_id
        result["revision"] = record.revision
    if (path / "visual-review.json").is_file() or record and "visual-review.json" in record.files:
        result["visual_review"] = read_json(path / "visual-review.json")
    review_file = "choreography-check/choreography-review.json"
    if (path / review_file).is_file() or record and review_file in record.files:
        result["choreography_review"] = read_json(path / "choreography-check" / "choreography-review.json")
    scene = json.loads(revision_bytes(path / "scene.json"))
    local_viewer = local_viewer_only(scene)
    if record and not (path / "revision.json").is_file():
        base = f"low-poly://files/{record.project}/{record.scene_id}/{record.revision}"
        result["artifacts"] = {"scene_spec": {"uri": base + "/scene-json.json"}}
        if "pair-poses.json" in record.files:
            result["artifacts"]["pair_poses"] = {"uri": base + "/pair-poses.json"}
        if not local_viewer and "scene.html" in record.files:
            result["artifacts"]["viewer"] = {"uri": base + "/viewer-html.html"}
        if "preview/preview.png" in record.files:
            result["artifacts"]["preview"] = {"uri": base + "/preview-png.png"}
    else:
        result["artifacts"] = {"scene_spec": artifact(path / "scene.json"), "viewer": artifact(path / "scene.html")}
    if local_viewer:
        result["viewer_local_only"] = True
        if any((o.get("actor") or {}).get("seat_exit") for o in scene.get("objects", [])):
            result["artifacts"].pop("viewer", None)
    for key, file in (
        ("physics_poses", path / "physics-poses.json"),
        ("impact_poses", path / "impact-poses.json"),
        ("pair_poses", path / "pair-poses.json"),
        ("preview", path / "preview" / "preview.png"),
        ("inspection", path / "preview" / "inspection.json"),
        ("video", path / "video" / "scene.mp4"),
        ("video_first_frame", path / "video" / "preview.png"),
        ("prompt", path / "video" / "prompt.txt" if (path / "video" / "prompt.txt").is_file() else path / "prompt.txt"),
        ("choreography_review", path / "choreography-check" / "choreography-review.json"),
    ):
        if file.is_file():
            result["artifacts"][key] = artifact(file)
    index = path / "depth" / "latest.json"
    if index.is_file():
        if index != index.resolve():
            raise ValueError("O caminho de profundidade contém um vínculo simbólico.")
        try:
            variant = read_json(index)["variant"]
            if not isinstance(variant, str) or not re.fullmatch(r"[0-9a-f]{24}", variant):
                raise KeyError("variant")
        except (json.JSONDecodeError, KeyError, TypeError):
            result["depth_warning"] = "Índice de profundidade incompleto. Exporte novamente para reconstruí-lo."
        else:
            files = depth_files(path, variant)
            try:
                depth_metadata = read_json(files["depth_metadata"])
                valid = depth_cache_valid(path, variant, depth_metadata["source"])
            except (KeyError, json.JSONDecodeError, TypeError, FileNotFoundError):
                valid = False
            if valid:
                result["artifacts"].update({key: artifact(file) for key, file in files.items()})
                result["depth_metadata"] = depth_metadata
            else:
                result["depth_warning"] = "Exportação de profundidade incompleta. Exporte novamente para reconstruí-la."
    return result


def pair_inputs(scene: dict) -> dict:
    # Camera, materials and editorial timing never affect the source simulation.
    if "locomotion" in scene["body_interaction"]:
        return {
            "controls": {k: v for k, v in scene["body_interaction"].items()
                         if k not in ("track", "captured_seconds")},
            "rigs": [(o["id"], o["actor"]["model"], o["actor"].get("gait", "walk"),
                      o["location"], o["rotation_z"], o.get("keyframes", [])) for o in scene["objects"]],
            "world": [scene.get("world_profile", "studio"), scene.get("world_rule_overrides", {})],
            "fps": scene["animation"]["fps"],
        }
    return {
        "controls": {k: v for k, v in scene["body_interaction"].items() if k not in ("track", "captured_seconds")},
        "rigs": [(o["id"], o["actor"]["model"], o["location"], o["rotation_z"]) for o in scene["objects"]],
    }


def legacy_actor_track(track: dict) -> bool:
    """Recognize pre-UAL pelvis links and female profiles baked with the Pro arms."""
    # Keep in sync with web/body-segments.js. Captured edits retain their
    # original source data. Only an editable source may regenerate physics.
    for actor in track["tracks"].values():
        frame = actor["frames"][0]
        link = math.dist(frame[:3], frame[7:10])
        if any(abs(link - length) < 5e-5 for length in (0.13478327, 0.10075545)):
            return True
        if actor.get("model") in ("female", "universal_female"):
            # Left upper arm and forearm origins in the 17-segment recording.
            if abs(math.dist(frame[35:38], frame[42:45]) - .27444) < 5e-5:
                return True
    return False


def bake_pair(spec: SceneSpec, file: Path, source: dict | None = None) -> SceneSpec:
    data = spec.model_dump(mode="json")
    config = data["body_interaction"]
    previous = (source or {}).get("body_interaction")
    same = previous and pair_inputs(data) == pair_inputs(source)
    if config.get("captured_seconds"):
        if not same or config.get("track") != previous.get("track"):
            raise Refusal("A interação capturada exige o par e a trilha originais. Edite a física na cena de origem.")
        return spec
    if (same and previous.get("track") and not previous.get("captured_seconds")
            and not legacy_actor_track(previous["track"])
            and all(data["animation"][k] == source["animation"][k] for k in ("frames", "fps"))):
        config["track"] = previous["track"]
    else:
        config.pop("track", None)
        write_json(file, data)
        try:
            config["track"] = json.loads(run_node("simulate-pair.mjs", str(file), timeout=120))
            if config.get("multicontact"):
                from contact_patches import annotate_patches
                if not isinstance(config["track"], dict) or "events" not in config["track"]:
                    raise Refusal("Motor sem suporte a multicontato. Confira a instalação da versão 0.19.")

                baked = PairTrack.model_validate(config["track"]).model_dump(mode="json")
                annotate_patches(baked)
                config["track"] = baked
        except (ValueError, RuntimeError) as error:
            raise Refusal(f"Falha ao calcular a interação corporal. {str(error)[:360]}") from error
    result = validated_scene(data)
    expected = math.ceil(((spec.animation.frames - 1) / spec.animation.fps - spec.body_interaction.at) * 60) + 1
    track = result.body_interaction.track
    if track is None:
        raise Refusal("O motor não devolveu a trilha conjunta.")
    payload = track.model_dump(mode="json", exclude={"digest"})
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True, allow_nan=False).encode()).hexdigest()
    if track.digest and track.digest != digest:
        raise Refusal("A trilha da dupla mudou. Recalcule a interação na origem.")
    track.digest = digest
    if len(track.samples) != expected:
        raise Refusal("A trilha da dupla não cobre a duração da cena.")
    return result


def publish_revision(stage, path, metadata, store, *, expected_head=ANY):
    """Caller holds the publication lock. No follow-up write is required for recovery."""
    metadata["created_at"] = datetime.now(timezone.utc).isoformat(timespec="microseconds")
    write_json(stage / "revision.json", metadata)
    if store:
        files = {file.relative_to(stage).as_posix(): file for file in stage.rglob("*") if file.is_file()}
        try:
            store.commit(metadata["project"], metadata["scene_id"], metadata["revision"], files,
                         parent=metadata["parent_revision"], metadata=metadata,
                         created_at=metadata["created_at"], expected_head=expected_head)
        except StaleHead as exc:
            raise ValueError("A cena recebeu outra revisão. Atualize o painel e confira a edição antes de aplicar.") from exc
    else:
        # The legacy head is elected by marker mtime, then created_at. Never
        # touch the old marker. Verify the actual precision of the filesystem.
        head = latest_revision(metadata["project"], metadata["scene_id"])
        if expected_head is not ANY and (head.name if head else None) != expected_head:
            raise take_commit.Refused("STALE_BASE", "A cena recebeu outra revisão.",
                                      expected=expected_head, found=head.name if head else None)
        if head and not _newer_marker(stage, head):
            marker = stage / "revision.json"
            stamp = (head / "revision.json").stat().st_mtime_ns
            os.utime(marker, ns=(marker.stat().st_atime_ns, stamp + 1))
            if not _newer_marker(stage, head):
                raise take_commit.Refused("HEAD_ORDER", "Confira o relógio do volume. A revisão anterior continua ativa.")
        if "take" in metadata:
            for item in stage.rglob("*"):
                take_commit.sync_path(item)
            take_commit.sync_path(stage)
        stage.rename(path)
        if "take" in metadata:
            take_commit.sync_publication(path)


def build_revision(
    project: str, scene_id: str | None, spec: SceneSpec, parent: str | None = None,
    direction: RecordedDirection | None = None,
    *, require_current: bool = False, appearance_request_id: str | None = None,
    capture_preview: bool = False, allow_choreography_change: bool = False, rebaseline_choreography: bool = False,
    pair_source: dict | None = None,
    baked_from: Path | None = None, continued_impacts: dict | None = None,
    take: take_commit.Prepared | None = None,
) -> dict:
    # A take rechecks approval after looking up its operation under the publication lock.
    if not take:
        scene_catalog.guard(sys.modules[__name__], project, scene_id)
    if spec.flight or spec.fall or spec.body_interaction:
        spec = validated_scene(spec.model_dump(mode="json"))
    if spec.animation.editorial_reverse and spec.choreography:
        raise Refusal("A cena tem coreografia protegida. Aplique o reverso em uma cena sem esse contrato.")
    if spec.physics_carry and spec.physics_carry.lift is None and not (take and parent):
        # A take reusing frozen poses must preserve the saved legacy path (absent lift).
        data = spec.model_dump(mode="json")
        data["physics_carry"]["lift"] = CARRY_DEFAULT_LIFT
        spec = SceneSpec.model_validate(data)
    for item in spec.objects:
        if item.kind == "library_vehicle":
            vehicle_path(item.library_asset)
    previous_spec = None
    editorial_base = None
    if parent:
        parent_path = revision_path(project, scene_id, parent)
        previous_data = read_json(parent_path / "scene.json")
        if take:
            previous_spec = take_plan.saved_scene(previous_data)
        elif previous_data.get("choreography"):
            previous_spec = SceneSpec.model_validate(previous_data)
        if spec.vehicle_resume and previous_data.get("vehicle_resume"):
            # Preserve the contact history when only the shot or appearance changes.
            def physical_inputs(data):
                fields = ("objects", "vehicle_resume", "prop_resume", "pose_events", "route_redirects",
                          "motion_offsets", "ground_paths", "vehicle_impact_response", "animation")
                return {k:data.get(k) for k in fields}
            if physical_inputs(previous_data) == physical_inputs(spec.model_dump(mode="json")):
                editorial_base = parent_path
        old_edit = previous_data.get("animation", {}).get("editorial_reverse")
        new_edit = spec.animation.model_dump(mode="json").get("editorial_reverse")
        if old_edit != new_edit:
            earlier = (previous_spec or SceneSpec.model_validate(previous_data)).model_dump(mode="json")
            updated = spec.model_dump(mode="json")
            for data in (earlier, updated):
                data["animation"].pop("editorial_reverse", None)
            if earlier == updated:
                editorial_base = parent_path
    if baked_from is not None:
        # A duplicated scene keeps the frozen physics and impact poses of its source revision.
        editorial_base = baked_from
    if parent and (spec.choreography or previous_spec):
        require_current = True
    spec = prepare_choreography(spec, previous_spec, allow_change=allow_choreography_change,
                                rebaseline=rebaseline_choreography, extend_direction=take is not None,
                                replacement=take.operation.replacement if take else None)
    # In-place edits and model_copy bypass Pydantic validators. Check the exact
    # document a reader will open before creating a history entry or a stage.
    if any(camera.event_move for camera in spec.cameras):
        spec = SceneSpec.model_validate(spec.model_dump(mode="json"))
    record = direction.for_publication("revise" if parent else "create") if direction else None
    revision = uuid4().hex[:12]
    with project_lock(workspace()):
        if take:
            stage_dir = workspace_path(project)
            if stage_dir != take.operation.folder:
                raise Refusal("A pasta do projeto mudou.")
            stage_dir.mkdir(parents=True, exist_ok=True)
        else:
            store = history(project, create=True)
            current_head = latest_revision(project, scene_id)
            if current_head and read_json(current_head / "scene.json").get("choreography"):
                require_current = True
                if parent != current_head.name:
                    raise ValueError("A cena atual tem um contrato protegido. Use a revisão atual; uma base antiga não pode retirar a continuidade.")
            path = workspace_path(project, scene_id, "revisions", revision)
            path.parent.mkdir(parents=True, exist_ok=True)
            stage_dir = path.parent
    with tempfile.TemporaryDirectory(prefix=".building-", dir=stage_dir) as staging:
        stage = Path(staging)
        write_json(stage / "scene.json", spec.model_dump(mode="json"))
        if spec.body_interaction and not take:
            source = previous_data if parent else pair_source
            if baked_from is not None:
                source = read_json(baked_from / "scene.json")
            spec = bake_pair(spec, stage / "scene.json", source)
            write_json(stage / "scene.json", spec.model_dump(mode="json"))
        if spec.fall and not spec.fall.captured_seconds and not take:
            data = spec.model_dump(mode="json")
            data["fall"]["track"] = json.loads(run_node("simulate-fall.mjs", str(stage / "scene.json"), timeout=90))
            spec = validated_scene(data)
            write_json(stage / "scene.json", spec.model_dump(mode="json"))
        if spec.object_speed_windows:
            # The rule holds for every path that reaches a revision, over all the objects with a clock of their own.
            audit_object_speed(spec)
        if record:
            write_json(stage / "direction.json", record)
        baked = {}
        build_args = []
        if continued_impacts is not None:
            write_json(stage / "impact-poses.json", validated_impacts(continued_impacts, spec))
            build_args.extend(("--impacts", str(stage / "impact-poses.json")))
        elif editorial_base is not None:
            for file, option in ((revision_physics_path(editorial_base, required=True) if spec.physics_drop else None, "--physics"),
                                 (revision_impacts_path(editorial_base), "--impacts")):
                if file is not None:
                    baked[file.name] = revision_bytes(file)
                    (stage / file.name).write_bytes(baked[file.name])
                    build_args.extend((option, str(stage / file.name)))
                elif option == "--impacts":
                    build_args.append("--no-impacts")
        run_node(
            "build-preview.mjs", "--spec", str(stage / "scene.json"), "--out", str(stage),
            *build_args, timeout=90,
        )
        for name, content in baked.items():
            (stage / name).write_bytes(content)
        # build-preview simulates the impacts itself and leaves impact-poses.json beside the page, as it does for the
        # drop; the sidecar is a core file of the revision, so it is published (and hashed) with it.
        impact_file = stage / "impact-poses.json"
        impacts = validated_impacts(json.loads(impact_file.read_text(encoding="utf-8")), spec) if impact_file.is_file() else None
        if not (stage / "scene.html").is_file():
            raise RuntimeError("O navegador da cena não foi gerado.")
        preview_error = None
        if capture_preview:
            try:
                run_node("render.mjs", "--input", str(stage / "scene.html"), "--out", str(stage / "preview"), timeout=120)
            except RuntimeError as exc:
                preview_error = str(exc).splitlines()[0][:240]
        depth_error = None
        if capture_preview and spec.architecture and spec.architecture.parameters.facade_mode == "volumetric":
            try:
                render_depth_revision(stage, spec, spec.depth or DepthSettings(), False, 1)
            except (RuntimeError, ValueError) as exc:
                depth_error = "Prévia de profundidade indisponível: " + str(exc).splitlines()[0][:240]
        inspection_file = stage / "preview" / "inspection.json"
        inspection = read_json(inspection_file) if inspection_file.is_file() else None
        review = visual_review(spec, direction.request if direction else None,
                               stage / "preview" / "preview.png", inspection)
        if preview_error:
            review["status"] = "review"
            review["warnings"].append("A captura da prévia falhou; confira o navegador de renderização: " + preview_error)
        if depth_error:
            review["status"] = "review"
            review["warnings"].append(depth_error)
        if spec.choreography:
            choreography_report = audit_choreography_revision(stage, spec, capture=capture_preview)
            review["choreography"] = choreography_report
            if choreography_report["status"] != "ready":
                review["status"] = "review"
                review["warnings"].extend(choreography_report["warnings"])
        if spec.body_interaction and (getattr(spec.body_interaction, "multicontact", None) or getattr(spec.body_interaction, "locomotion", None)):
            compact = spec.model_dump(mode="json")
            pair = compact["body_interaction"]
            raw = json.dumps(pair.pop("track"), separators=(",", ":"), sort_keys=True, allow_nan=False).encode()
            (stage / "pair-poses.json").write_bytes(raw)
            pair["track_ref"] = hashlib.sha256(raw).hexdigest()
            write_json(stage / "scene.json", compact)
        write_json(stage / "visual-review.json", review)
        metadata = {
            "project": project,
            "scene_id": scene_id,
            "revision": revision,
            "parent_revision": parent,
            "name": spec.name,
            "width": spec.width,
            "height": spec.height,
            "fps": spec.animation.fps,
            "frames": spec.animation.frames,
            "duration_seconds": spec.animation.frames / spec.animation.fps,
        }
        if spec.physics_drop:
            physics_file = stage / "physics-poses.json"
            physics_track = read_json(physics_file)
            metadata["physics"] = {
                "engine": physics_track["engine"],
                "solver_version": physics_track.get("solver_version", "legacy"),
                "poses_sha256": hashlib.sha256(physics_file.read_bytes()).hexdigest(),
            }
        if impacts:
            metadata["impacts"] = {
                "engine": impacts["engine"], "hz": impacts["hz"],
                "poses_sha256": hashlib.sha256((stage / "impact-poses.json").read_bytes()).hexdigest(),
            }
        if take:
            return take_commit.publish(sys.modules[__name__], take, stage, spec, metadata)
        if appearance_request_id:
            metadata["appearance_request_id"] = appearance_request_id
        # Multiple hosts may be previewing or editing the same scene over separate stdio processes.
        # Build outside the lock. Compare the base and publish in the same short critical section.
        lock = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            scene_catalog.guard(sys.modules[__name__], project, scene_id)
            newest = latest_revision(project, scene_id)
            protected_head = newest and read_json(newest / "scene.json").get("choreography")
            if require_current or protected_head:
                if newest is None or newest.name != parent:
                    raise ValueError("A cena recebeu outra revisão. Atualize o painel e confira a edição antes de aplicar.")
            publish_revision(stage, path, metadata, store, expected_head=parent if require_current or protected_head else ANY)
        finally:
            os.close(lock)
    return describe_revision(path)


@mcp.tool(
    title="Interpretar a direção do chat",
    annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False),
)
@planning_reads()
def plan_low_poly_direction(
    request: RequestText, project: Slug = "default", scene_id: Slug | None = None,
    base_revision: Revision | None = None, brief: DirectionBrief | None = None,
    use_film_studies: bool = True,
) -> dict[str, object]:
    """Antes de planejar, separe pedido, fatos do roteiro e hipóteses de subtexto.
    Passe a fala literal em request. Defina o que o público deve descobrir e o que preservar.
    Discussão e proposta ficam no chat. Para alterar apenas cortes, consulte a montagem do projeto.
    Use as orientações de directing_notes quando presentes. Só o objeto direction acompanha a gravação da cena.
    context.film_studies traz referências opcionais por tema, título ou código da ficha.
    Para ensaiar sem elas, envie use_film_studies=false. A ferramenta aceita um brief completo.
    Use o projeto do painel e a revisão exibida quando o pedido se referir a uma cena.
    Esta consulta só lê. O modelo conduz as escolhas e responde no idioma da conversa.
    """
    if base_revision and not scene_id:
        raise ValueError("Informe scene_id para usar uma revisão específica.")
    context = {"project": project, "project_location": project_location(workspace(), project)}
    context["appearance_rule"] = (
        "Pergunte Clay ou Color para cada elemento novo quando future_items=ask. "
        "Uma resposta explícita do usuário permite obj.appearance. Tudo Clay/Tudo Color fixa a regra futura; "
        "não confunda iluminação com aparência e preserve as cores originais para poder voltar a Color."
    )
    if scene_id:
        path = revision_path(project, scene_id, base_revision) if base_revision else latest_revision(project, scene_id)
        if path is None:
            raise ValueError("Cena não encontrada neste projeto. Consulte list_low_poly_scenes.")
        scene = read_json(path / "scene.json")
        camera = next((c for c in scene.get("cameras", []) if c["id"] == scene.get("active_camera")), None) or scene.get("camera") or {}
        objects = scene.get("objects", [])
        context.update({
            "scene_id": scene_id, "revision": path.name, "name": scene["name"],
            "preset": scene.get("preset"), "lighting": scene.get("lighting"),
            "camera": {k: camera[k] for k in ("location", "target", "lens") if k in camera},
            "camera_count": 1 + len(scene.get("cameras", [])),
            "active_camera": "camera:" + scene["active_camera"] if scene.get("active_camera") else "camera",
            "frames": scene.get("animation", {}).get("frames"), "fps": scene.get("animation", {}).get("fps"),
            "object_count": len(objects),
            "first_objects": [{k: o[k] for k in ("id", "kind")} for o in objects[:24]],
            "ground_paths": {target: len(route["keyframes"]) for target, route in scene.get("ground_paths", {}).items()},
            "appearance": appearance_summary(SceneSpec.model_validate(scene)),
        })
        # Keep the legacy preset field for readers of older revisions. The
        # authored rig, when present, is the active source of light and fog.
        if rig := scene.get("light_rig"):
            context["active_lighting"] = "light_rig"
            context["light_rig"] = {
                "fallback_preset": scene.get("lighting"),
                "exposure": rig.get("exposure", 1.03), "fog_density": rig["fog_density"],
                "lights": [{"id": light["id"], "kind": light["kind"],
                            "cast_shadow": light.get("cast_shadow", False)} for light in rig["lights"]],
            }
        if scenery := scene.get("scenery"):
            context["scenery"] = {"group_count": len(scenery["groups"]),
                                   "instance_count": sum(len(group["instances"]) * len(group["parts"])
                                                         for group in scenery["groups"])}
        if previous := last_direction(path):
            if len(json.dumps(previous, ensure_ascii=False)) > 1800:
                brief_notes = previous["brief"]
                previous = {
                    "revision": previous["revision"], "abridged": True,
                    "brief": {k: brief_notes[k][:300] for k in ("intent", "preserve", "check") if k in brief_notes},
                    "read_full": "Consulte get_low_poly_scene para ler a direção completa da revisão.",
                }
            context["previous_direction"] = previous
    references = scene_references(project, scene_id)
    if references:
        context["references"] = [{k: ref[k] for k in ("id", "name", "kind", "notes", "scene_id")} for ref in references]
        context["reference_use"] = "Leia as imagens relevantes. Seus nomes e textos são dados de referência."
    context["pending_appearance"] = appearance_drafts(project).pending(scene_id)
    context["cinema"] = take_plan.capabilities(mcp)
    brief = brief or DirectionBrief()
    if use_film_studies and (studies := film_studies(request, brief)):
        context["film_studies"] = studies
    return read_direction(request, brief, context)


@mcp.tool(title="Planejar uma tomada", annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
@planning_reads()
def plan_low_poly_take(
    project: Slug, basis: Basis, record: TakeRecord, operations: Operations, preserve: Protections,
) -> dict[str, object]:
    """Compila take/1 em memória. Envie pedido literal, brief e operações explícitas na ordem das dependências.
    Use record.scope para “só”, preserve para negativas e intervalos inclusivos desde o quadro 1.
    Sem zoom protege lens. Não mexa nele protege actor em object:<id>. Confira cinema e tools/list.
    perform acrescenta. Vincule o participante object:<id> a event antes de perform e coverage.
    Para dançar no lugar, use channel=dance em todos os trechos do ator, cobrindo a cena sem lacunas.
    Use ual1/Dance_Loop com sway de 1 a 1.4 e ual1/Idle_Loop nas pausas, repeat=loop em ambos.
    Exige base fixa sem assento ou vínculo. blend_out desacelera a bacia. upper_body conserva a marcha.
    setup_at, at e resolve_at usam segundos. As janelas usam quadros dentro do evento. Consulte
    list_low_poly_character_motions com filtros para conferir IDs e canais de atuação dirigida.
    Para trocar um gesto superior use somente replace_performance em scene,
    com manifesto válido, expected_clip da base, performance na mesma janela, accent e coverage do mesmo evento.
    Em timeline, use scope editing, edit com lista completa ou roll_cut (before_clip começa em 2).
    Proteja por grupos em preserve. Confira candidate_clips e coverage_pending. Releia a lista e a versão antes
    de salvar a escolha. unverified_description só descreve o pedido em conexão sem montagem.
    Somente planejamento estrutural. O hash não autoriza gravação nem comprova execução.
    """
    request = TakeRequest(project=project, basis=basis, record=record, operations=operations, preserve=preserve)
    try:
        state = take_plan.read_inputs(sys.modules[__name__], request, take_plan.capabilities(mcp))
    except ValueError as exc:
        raise Refusal(str(exc)) from exc
    return take_plan.compile_take(request, state)


@mcp.tool(title="Gravar uma tomada autorizada",
          annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=False))
def apply_low_poly_take(project: Slug, basis: Basis, record: TakeRecord, operations: Operations,
                        preserve: Protections, plan_hash: Fingerprint, operation_id: OperationId) -> dict[str, object]:
    """Reenvie a proposta completa, com direção autorizada para create ou revise, e o hash do plano.
    Use uma chave única por operação e repita a mesma chamada se a resposta se perder.
    O hash não autoriza gravação. A montagem exige gravação autorizada à parte. Confira o projeto e as operações disponíveis."""
    request = TakeRequest(project=project, basis=basis, record=record, operations=operations, preserve=preserve)
    return take_commit.apply(sys.modules[__name__], request.model_copy(deep=True), plan_hash, operation_id)


def _take_result(project, operation, **kwargs):
    try:
        value = operation(sys.modules[__name__], project, **kwargs)
        data, image = value if isinstance(value, tuple) else (value, None)
    except (ValueError, OSError, KeyError) as exc:
        if isinstance(exc, TemporaryLimit):
            error = {"code": "LIMIT", "message": str(exc)}
        else:
            error = getattr(exc, "take_error", None) or {
                "code": "INVALID_BASE", "message": "Confira a base, recursos e limites. Recompile o plano."}
        data = dict(project=project, temporary_take=True, status="blocked", error=error,
                    applied=False, artistic="pending")
        image = None
    result = chat_result(data)
    if image:
        # Preserve the measured PNG byte-for-byte (chat_result thumbnails large previews).
        result.content.append(ImageContent(type="image", data=base64.b64encode(image).decode(), mimeType="image/png"))
    return result


_TAKE_UI = {"ui": {"visibility": ["model", "app"]}}
_TEMPORARY = ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False)


@mcp.tool(title="Ensaiar tomada temporária", meta=_TAKE_UI, annotations=_TEMPORARY)
def rehearse_low_poly_take(project: Slug, basis: Basis, record: TakeRecord, operations: Operations,
                           preserve: Protections, plan_hash: Fingerprint, cameras: Views | None = None,
                           frames: Frames | None = None, modes: Modes | None = None,
                           output: TakeFormat | None = None) -> CallToolResult:
    """Reenvie os argumentos originais de plan_low_poly_take e plan_hash. Gera PNG temporários
    das fases e quadros de saída adicionais. Use camera ou camera:<id>. Consulte get_low_poly_take_job
    neste projeto e servidor. Não publica nem aprova. Encerre com cancel_low_poly_take_job."""
    request = TakeRequest(project=project,basis=basis,record=record,operations=operations,preserve=preserve)
    return _take_result(project, take_rehearsal.start, request=request.model_copy(deep=True),
                        fingerprint=plan_hash,cameras=cameras,frames=frames,modes=modes,
                        output=TypeAdapter(TakeFormat | None).validate_python(output))


@mcp.tool(title="Verificar visibilidade da tomada", meta=_TAKE_UI, annotations=_TEMPORARY)
def check_low_poly_take(project: Slug, target: CheckTarget, events: Events | None = None,
                        cameras: Views | None = None, intervals: Intervals | None = None,
                        modes: Modes | None = None, output: TakeFormat | None = None,
                        images: Annotated[bool, Field(strict=True)] = True) -> CallToolResult:
    """Um alvo exclusivo. Mede janelas de cobertura nos intervalos inclusivos de saída.
    Gera novas imagens temporárias salvo images=false. Separe as câmeras declaradas, alternativas
    e exibidas. Consulte get_low_poly_take_job. A avaliação artística fica pendente."""
    target = TypeAdapter(CheckTarget).validate_python(target)
    intervals = TypeAdapter(Intervals | None).validate_python(intervals)
    output = TypeAdapter(TakeFormat | None).validate_python(output)
    return _take_result(project,take_rehearsal.start,target=target,events=events,cameras=cameras,
                        intervals=intervals,modes=modes,output=output,images=images)


@mcp.tool(title="Consultar tomada temporária", meta=_TAKE_UI,
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_take_job(project: Slug, job_id: JobId, artifact_id: JobId | None = None) -> CallToolResult:
    """Retorna progresso ou relatório. Com artifact_id, devolve o PNG exato do trabalho até expires_at."""
    return _take_result(project,take_rehearsal.read,job_id=job_id,artifact_id=artifact_id)


@mcp.tool(title="Interromper tomada temporária", meta=_TAKE_UI, annotations=_TEMPORARY)
def cancel_low_poly_take_job(project: Slug, job_id: JobId) -> CallToolResult:
    """Interrompe somente o trabalho temporário em curso e libera suas capturas parciais."""
    return _take_result(project,take_rehearsal.read,job_id=job_id,cancel=True)


# Close each generated argument model, including the top-level target selector.
for _name in ("plan_low_poly_take", "apply_low_poly_take", "rehearse_low_poly_take", "check_low_poly_take",
              "get_low_poly_take_job", "cancel_low_poly_take_job"):
    _take_tool = mcp._tool_manager.get_tool(_name)
    _take_tool.fn_metadata.arg_model.model_config.update(extra="forbid")
    _take_tool.fn_metadata.arg_model.model_rebuild(force=True)
    _take_tool.parameters["additionalProperties"] = False


def scene_references(project: str, scene_id: str | None) -> list[dict]:
    return [ref for ref in list_references(workspace_path(project, "references"))
            if not ref.get("scene_id") or ref["scene_id"] == scene_id]


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_trajectory(
    project: Slug = "default", scene_id: Slug | None = None, revision: Revision | None = None,
    target: Annotated[str, Field(min_length=1, max_length=55)] | None = None,
) -> dict[str, object]:
    """Lê a referência Trajetória. Conta câmeras da cena, identifica a ativa, resume rotas e lista esboços.
    Para ver o percurso completo, informe target como camera, camera:<id> ou object:<id>.
    Posições são em metros (X e Y no chão, Z para cima). A imagem anexada é uma intenção do diretor.
    """
    if revision and not scene_id:
        raise ValueError("Informe scene_id junto com a revisão.")
    if revision:
        scene = read_json(revision_path(project, scene_id, revision) / "scene.json")
    else:
        state = director_state(project, scene_id)
        scene, scene_id, revision = (state.get(k) for k in ("scene", "scene_id", "revision"))
    refs = [r for r in scene_references(project, scene_id) if r["kind"] == "trajectory"]
    result = {"project": project, "scene_id": scene_id, "revision": revision, "references": refs,
              "camera_count": 0, "active_camera": None, "cameras": [], "moving_objects": []}
    if not scene:
        if target:
            raise ValueError("Selecione uma cena para consultar um percurso.")
        return result
    tracks = scene.get("ground_paths") or {}
    cameras = {"camera": {"name": "Câmera principal", **(scene.get("camera") or {})}}
    cameras.update({"camera:" + c["id"]: c for c in scene.get("cameras", [])})
    active = "camera:" + scene["active_camera"] if scene.get("active_camera") else "camera"
    result.update(camera_count=len(cameras), active_camera=active)
    objects = {"object:" + obj["id"]: obj for obj in scene.get("objects", [])}
    for key, item in (cameras | objects).items():
        camera = key in cameras
        path = tracks.get(key) or (tracks.get(key[7:]) if not camera and key[7:] != "camera" else None)
        ground_keys = (path or {}).get("keyframes", [])
        poses = item.get("keyframes", [])
        entry = {"target": key, "name": item.get("name") or item.get("id"),
                 "location": item.get("location"), "pose_keyframes": len(poses),
                 "drawn_points": len(ground_keys)}
        if ground_keys:
            entry.update(first_drawn=ground_keys[0], last_drawn=ground_keys[-1],
                         interpolation=path.get("interpolation", "linear"), aim=path.get("aim", "keep"),
                         drawn_length_m=round(sum(segment_lengths(GroundPath.model_validate(path))), 3))
        if camera:
            entry.update(active=key == active, look_at=item.get("target"),
                         automatic=key == "camera" and not scene.get("camera"),
                         orbit_degrees=0 if poses else scene.get("animation", {}).get("camera_orbit", 0))
            if poses:
                entry["last_authored_pose"] = {k: poses[-1][k] for k in ("frame", "location", "target")}
            result["cameras"].append(entry)
        elif ground_keys or poses:
            result["moving_objects"].append(entry)
        if target == key:
            result["detail"] = {**entry, "ground_path": path, "pose_keyframes": poses}
    if target and "detail" not in result:
        raise ValueError("Alvo desconhecido. Consulte as câmeras ou leia os IDs dos objetos da cena.")
    return result


@mcp.tool(meta=_TAKE_UI, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_capabilities() -> dict:
    """Consulta cenas-base, geometrias, luzes, coordenadas e regras de animação."""
    cinema = take_plan.capabilities(mcp)
    return {
        "cinema": cinema,
        "creative_direction": direction_guide(timeline=cinema["timeline"], review_timeline=cinema.get("review_timeline")),
        "modeling_scope": modeling_scope(),
        "architecture_method": architecture_method(),
        "depth": {"settings": DepthSettings.model_json_schema(), "tool": "export_low_poly_depth",
                  "encoding": "linear-view-z-uint16", "near_is_white": True,
                  "note": "Faixa fixa por animação; PNG 16 bits para dados, PNG/MP4 8 bits para prévia. Não é distância radial nem Clay."},
        "asset_rules": asset_method(),
        "crowd_parameters": CrowdParameters.model_json_schema(),
        "choreography_method": choreography_method(),
        "presets": list(get_args(Preset)),
        "object_kinds": list(get_args(Kind)),
        "lighting": list(get_args(Lighting)),
        "coordinate_system": "X e Y no chão, Z para cima. Ângulos em graus. Veículos apontam para +X.",
        "keyframes": "A pose inicial está no quadro-fonte 1. Animações usam quadros-fonte em ordem crescente.",
        "camera": "Use interpolação smooth, distância de foco, profundidade de campo e rotação no eixo da câmera.",
        "mesh": "Cada peça autoral usa vértices locais Z-up, faces convexas e material fosco, metálico ou emissivo.",
        "characters": "Use universal_female (feminino) ou universal_pro (masculino) em actor.model e rider.model. Atores livres aceitam os 24 clipes de list_low_poly_character_motions ou gait com trajetória. Para poses, pilotos e física omita motion.",
        "local_asset_library": "list_low_poly_library_assets inventaria natureza CC0 e veículos locais; add_low_poly_nature_asset e add_low_poly_vehicle_asset inserem modelos na cena sem Blender. Veículos licenciados só têm visualizador local e exportações PNG/MP4.",
        "composition": "compose_low_poly_scene monta rua urbana, Manhattanhenge, vila costeira e terreiro da caatinga a partir do pedido literal; assuntos fora desses ambientes exigem subjects ou malha autoral.",
        "cinematic_direction": "plan_low_poly_camera_move propõe e direct_low_poly_camera_move publica órbita, aproximação, subida, descida ou acompanhamento preservando a identidade espacial; actor.gait aceita walk ou run.",
        "speed_windows": "Intervalos em segundos do vídeo final. Alteram juntos o tempo de câmera e objetos.",
        "formats": ["scene.json", "scene.html", "preview.png", "scene.mp4 (H.264)"],
        "scene_schema": SceneSpec.model_json_schema(),
        "examples": EXAMPLES,
        "example": read_json(APP_DIR / "examples" / "urban-take.json"),
    }


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_example(name: Slug) -> dict:
    """Abre um exemplo completo de direção e modelagem low poly reutilizável."""
    if name not in EXAMPLES:
        raise ValueError("Escolha um exemplo listado por get_low_poly_capabilities.")
    return read_json(APP_DIR / "examples" / (name + ".json"))


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_architecture_method() -> dict[str, object]:
    """Método arquitetônico independente do agente: observar, separar evidências/suposições, parametrizar,
    modelar, conferir a prévia e guardar a receita. Não cria nem altera cenas."""
    return {**architecture_method(), "parameter_schema": ArchitectureParameters.model_json_schema()}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_asset_rules(category: Literal["all", "vegetation", "vehicles", "characters"] = "all") -> dict[str, object]:
    """Regras de qualidade por família: silhueta, construção, proporções, variação e implantação. Use antes de
    inserir vegetação ou veículos. A biblioteca não certifica beleza automaticamente; confira o resultado visual."""
    return asset_method(category)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def list_low_poly_library_assets(
    category: Literal["all", "nature", "trees", "plants", "rocks", "nature_props", "vehicles"] = "all",
    search: str = "", limit: Annotated[int, Field(ge=1, le=150)] = 50,
) -> dict[str, object]:
    """Lista a biblioteca local por nome e licença. Natureza CC0 pode entrar na cena; veículos ficam para uso local autorizado."""
    return library_catalog(category, search, limit)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def list_low_poly_character_motions(
    library: str | int = "", family: str = "", body: str = "", gesture: str = "", state: str = "",
    check_seat_exit: bool = False,
) -> dict[str, object]:
    """Sem filtros, lista os clipes incluídos e os extras Pro locais como antes.

    Para consultar o índice use library=all, ual1 ou ual2, family, body (universal_pro
    ou universal_female), gesture (texto, nome ou ID como ual2/Yes) e state (cataloged, packaged,
    validated, review, isolated, technical, missing ou hash_mismatch). A disponibilidade
    da fonte é a da indexação. Só nomes incluídos são aceitos em actor.motion.
    Consulte library=ual2 e state=packaged para os quatro gestos incluídos de atuação dirigida.
    Use o ID completo em perform com o canal indicado por directed. actor.motion mantém os 24 clipes originais.
    check_seat_exit=true verifica a dependência local de actor.seat_exit e suas regras separadamente.
    """
    if check_seat_exit:
        from scripts.ual_seat import availability
        return {"seat_exit": dict(availability(), constraints=[
            "Use clip qualificado, first e last inclusivos em actor.seat_exit. Um vínculo por studio.",
            "universal_pro, pose standing, escala unitária, marcha walk, sem motion nem mudança de velocidade.",
            "seat, back, left_arm, right_arm e floor são IDs distintos de cube. Mantenha superfícies e ator "
            "fixos, sem inclinação. O cubo parte da base. A marca do ator fica no topo de floor.",
            "O controle inclui repouso antes da saída. Nesse ator só cabe perform upper_body após last, sem bind.",
            "Confira a geometria no ensaio. Apoio geométrico não mede carga física.",
        ])}
    if library != "" or family or body or gesture or state:
        from scripts.ual_catalog import discover
        catalog = discover(library, family, body, gesture, state)
        for item in catalog["items"]:
            clip = item["id"]
            if item["state"] != "packaged" or item["restriction"]:
                continue
            if clip in (*take_plan.BASE_UPPER, "ual2/Yes", "ual2/Idle_No_Loop"):
                channel = "upper_body"
            elif clip in ("ual2/Idle_Rail_Loop", "ual2/Idle_Rail_Call"):
                channel = "body"
            else:
                continue
            item["directed"] = dict(channel=channel, duration_s=take_plan.clip_seconds(clip),
                                    repeat=["once", "loop"] if clip in (*take_plan.BASE_UPPER, "ual2/Idle_Rail_Loop") else ["once"])
        if any(item["id"] == "ual1/Dance_Loop" for item in catalog["items"]):
            catalog["dance"] = dict(channel="dance", repeat="loop", clips=list(take_plan.BASE_UPPER),
                                    sway=dict(clip="ual1/Dance_Loop", minimum=1, maximum=1.4),
                                    requires="Base fixa, sem assento ou bind, sequência contínua de corpo inteiro.")
        return catalog

    included = json.loads((APP_DIR / "web" / "assets" / "universal-motions.json").read_text())
    available = pro_motions()
    return {"included": included, "local_pro_available": bool(available),
            "local_pro_count": len(available), "local_pro_motions": available,
            "recommended_model": "universal_pro",
            "model_ids": ["universal_pro", "universal_female"],
            "note": "motion aceita os clipes incluídos no produto; os demais clipes Pro podem ser selecionados no importador."}


@mcp.tool(meta={"ui": {"visibility": ["app"]}}, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_universal_asset(name: Literal["motions", "mannequin", "female", "pilot", "seat_exit"]) -> CallToolResult:
    """Entrega os manequins e clipes incluídos. seat_exit exige a fonte UAL1 Pro local verificada.
    A indicação app orienta a interface. Clientes autenticados no servidor também podem chamar esta ferramenta.
    """
    assets = {"motions": "universal-animation-1.glb", "mannequin": "universal-mannequin.glb",
              "female": "universal-mannequin-female.glb"}
    directory = APP_DIR / "web" / "assets"
    if name == "seat_exit":
        from scripts.ual_seat import read_exit
        try:
            content = read_exit()
        except ValueError as error:
            raise Refusal(str(error)) from None
    elif name == "pilot":
        from scripts.ual_pilot import read_pilot
        try:
            content = read_pilot(directory)
        except OSError:
            raise Refusal("ual2: pacote ou manifesto local indisponível.") from None
        except ValueError as error:
            raise Refusal(str(error)) from None
    else:
        content = (directory / assets[name]).read_bytes()
    # A plain dict duplicates the 6.85 MB clip payload in text and structuredContent,
    # exceeding the MCP client's 10 MiB message limit. This is an app-only tool.
    return CallToolResult(content=[], structuredContent={
        "name": name, "data_base64": base64.b64encode(content).decode("ascii"),
    })


@mcp.tool(meta={"ui": {"visibility": ["app"]}}, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_local_vehicle_asset(asset_id: str) -> dict[str, object]:
    """Entrega ao painel local do proprietário um veículo licenciado já instalado. Não é um recurso para download."""
    content = vehicle_path(asset_id).read_bytes()
    return {"asset_id": asset_id, "data_base64": base64.b64encode(content).decode("ascii")}


@mcp.tool()
async def add_low_poly_nature_asset(
    scene_id: Slug, base_revision: Revision, asset_id: Annotated[str, Field(pattern=r"^nature:[A-Za-z0-9_]+$")],
    object_id: Slug, location: Position, project: Slug = "default",
    height_m: Annotated[float, Field(gt=0, le=30)] | None = None,
    rotation_z: float = 0, appearance: AppearanceMode | None = None,
) -> dict[str, object]:
    """Insere um modelo de natureza CC0 da biblioteca local, com materiais, em nova revisão da cena."""
    parts, source_height = await asyncio.to_thread(nature_parts, asset_id.split(":", 1)[1])
    scale = height_m / source_height if height_m else 1.0
    entry = {"id": object_id, "kind": "mesh", "location": location,
             "scale": [scale, scale, scale], "rotation_z": rotation_z, "parts": parts}
    if appearance is not None:
        entry["appearance"] = appearance
    result = await revise_low_poly_scene(scene_id, base_revision, project,
                                         upsert_objects=[ObjectChanges.model_validate(entry)], require_current=True)
    return {**result, "library_asset": asset_id, "source_license": "CC0-1.0"}


@mcp.tool()
async def add_low_poly_vehicle_asset(
    scene_id: Slug, base_revision: Revision, asset_id: str,
    object_id: Slug, location: Position, project: Slug = "default",
    scale: Annotated[float, Field(gt=0.05, le=50)] = 1.0,
    rotation_z: float = 0, appearance: AppearanceMode | None = None,
) -> dict[str, object]:
    """Insere um veículo da biblioteca licenciada local. Apenas PNG e MP4 podem ser compartilhados."""
    await asyncio.to_thread(vehicle_path, asset_id)
    entry = {"id": object_id, "kind": "library_vehicle", "library_asset": asset_id,
             "location": location, "scale": [scale, scale, scale], "rotation_z": rotation_z}
    if appearance is not None:
        entry["appearance"] = appearance
    result = await revise_low_poly_scene(scene_id, base_revision, project,
                                         upsert_objects=[ObjectChanges.model_validate(entry)], require_current=True)
    return {**result, "library_asset": asset_id, "source_license": "Awbmecreations; local only"}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_choreography_method() -> dict[str, object]:
    """Método geral de preparação/ação/consequência, identidades, instantes exatos e leitura visual. Sem alterar cenas."""
    return {**choreography_method(), "parameter_schema": ChoreographyPlan.model_json_schema()}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def plan_low_poly_opening(parameters: OpeningParameters | None = None) -> dict[str, object]:
    """Planeja parede com vão real de porta, janela ou passagem, folha articulada opcional e índices de peças.
    Não insere objetos. Use o objeto devolvido numa criação/revisão autorizada, respeitando Clay/Color.
    Dimensões do vão são livres; portal descreve a geometria inicial, sem prometer navegação ou física."""
    result=opening_objects(parameters or OpeningParameters())
    return {**result,"object":result["object"].model_dump(mode="json"),
            "parameter_schema":OpeningParameters.model_json_schema(),"next_tool":"revise_low_poly_scene"}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def plan_low_poly_choreography(scene_id: Slug, project: Slug = "default", plan: ChoreographyPlan | None = None) -> dict[str, object]:
    """Planeja eventos sincronizados sem publicar. Tempos em segundos do vídeo final; cues dirigem canais dos
    participantes, identidades/contagens protegem a continuidade. Sem plan, lê inventário e método para o agente
    preencher a partir do chat. Não atribua os números do exemplo original a qualquer projeto."""
    path=latest_revision(project,scene_id)
    if path is None:raise ValueError("Cena não encontrada neste projeto.")
    scene=SceneSpec.model_validate(read_json(path/"scene.json"))
    result={"project":project,"scene_id":scene_id,"base_revision":path.name,
            "duration":scene.animation.frames/scene.animation.fps,"appearance":appearance_summary(scene),
            "inventory":[{"target":"object:"+o.id,"kind":o.kind,"parts":len(o.parts),"joints":[j.id for j in o.articulations],
                          "rider_target":"rider:"+o.id if o.rider else None} for o in scene.objects],
            "camera_targets":["camera",*("camera:"+c.id for c in scene.cameras)]}
    if plan is None:
        return {**result,"status":"needs_plan","method":choreography_method(),
                "parameter_schema":ChoreographyPlan.model_json_schema(),"next_tool":"plan_low_poly_choreography"}
    staged=prepare_choreography(scene.model_copy(update={"choreography":ChoreographyRecord(plan=plan)}),
                                scene,allow_change=True)
    record=staged.choreography
    return {**result,"status":"ready","plan":plan.model_dump(mode="json"),"timeline":event_timeline(plan,scene.animation),
            "tracks":[{"target":t.target,"keys":len(t.keys)} for t in record.tracks],
            "review":structural_review(staged),"next_tool":"configure_low_poly_choreography",
            "note":"Plano estruturalmente válido; confira no motor antes de declarar a cena pronta."}


@mcp.tool()
async def configure_low_poly_choreography(
    scene_id: Slug, base_revision: Revision, project: Slug = "default", plan: ChoreographyPlan | None = None,
    clear: bool = False, rebaseline: bool = False, identity_updates: list[ObjectChanges] | None = None,
    request: RequestText = "Configurar a coreografia dirigida pelo usuário.",
) -> dict[str, object]:
    """Publica o contrato autorizado, protegido pela revisão atual. clear retira só a sobreposição e volta à
    animação autoral. rebaseline redefine identidades aprovadas SOMENTE se o usuário pediu essa alteração;
    não use para contornar um aviso. Nenhuma trajetória ou objeto é removido silenciosamente."""
    if (plan is None)==(not clear):raise ValueError("Informe plan ou clear=true, exclusivamente.")
    if clear and rebaseline:raise ValueError("Retirar o contrato não exige redefinir identidades.")
    if identity_updates and (not rebaseline or clear):raise ValueError("Mudanças de identidade exigem plan e rebaseline=true, na mesma revisão autorizada.")
    base=revision_path(project,scene_id,base_revision)
    if latest_revision(project,scene_id)!=base:raise ValueError("A cena recebeu outra revisão. Releia a coreografia antes de aplicar.")
    scene=SceneSpec.model_validate(read_json(base/"scene.json"))
    if identity_updates:
        allowed={"kind","scale","variant","color","actor","rider","parts","vegetation","articulations","appearance"}
        edits={edit.id:edit for edit in identity_updates}
        if len(edits)!=len(identity_updates):raise ValueError("Informe cada identidade uma única vez.")
        existing={o.id for o in scene.objects}
        if set(edits)-existing:raise ValueError("Atualize apenas identidades de objetos existentes.")
        objects=[]
        for item in scene.objects:
            if item.id not in edits:objects.append(item.model_dump(mode="json"));continue
            data=edits[item.id].model_dump(mode="json",exclude_unset=True)
            if set(data)-allowed-{"id"}:raise ValueError("identity_updates aceita apenas características de identidade; dirija movimento por cues ou revisão autoral.")
            objects.append({**item.model_dump(mode="json"),**data})
        candidate = {**scene.model_dump(mode="json"), "objects": objects}
        if scene.direction:
            # The base has already passed strict document validation. Recompile the
            # proposed plan, releasing only fields named in this authorized edit.
            frozen = candidate.get("choreography", {}).get("identities", {})
            protected = {rule.object_id: set(rule.fields) for rule in plan.continuity.identities}
            for object_id, fields in frozen.items():
                if object_id in edits:
                    for field in edits[object_id].model_fields_set:
                        fields.pop(field, None)
                if not fields.keys() <= protected.get(object_id, set()):
                    raise ValueError(f"Preserve a identidade protegida de {object_id} ao editar outras características.")
            candidate["choreography"] = {"plan": plan, "identities": frozen}
        scene=SceneSpec.model_validate(candidate)
    if clear:
        scene.validate_camera_events(None)
    scene.choreography=compile_choreography(scene,plan,scene.choreography,rebaseline=rebaseline) if plan else None
    direction=RecordedDirection(request=request,
        brief=DirectionBrief(action="revise",intent="Dirigir os acontecimentos com continuidade reproduzível.",
            change="Retirar sobreposição." if clear else "Aplicar o contrato de acontecimentos e condições de continuidade.",
            preserve="Manter objetos, câmera, trajetórias autorais, relógio e aparência.",
            check="Conferir preparação, ação e consequência nos momentos marcados."))
    result=await asyncio.to_thread(build_revision,project,scene_id,scene,base_revision,direction,
        require_current=True,capture_preview=True,allow_choreography_change=True,rebaseline_choreography=rebaseline)
    return {**result,"status":"ready" if not scene.choreography or result["choreography_review"]["status"]=="ready" else "needs_refinement"}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_choreography(scene_id: Slug, project: Slug = "default", revision: Revision | None = None) -> dict[str, object]:
    """Lê o contrato, a versão, os alvos e os momentos salvos. Sem publicar nem gerar mídia."""
    path=revision_path(project,scene_id,revision) if revision else latest_revision(project,scene_id)
    if path is None:raise ValueError("Cena não encontrada neste projeto.")
    scene=SceneSpec.model_validate(read_json(path/"scene.json"))
    return {"project":project,"scene_id":scene_id,"revision":path.name,
            "choreography":scene.choreography.model_dump(mode="json") if scene.choreography else None,
            **({"scene_direction": scene.direction.model_dump(mode="json")} if scene.direction else {}),
            "timeline":event_timeline(scene.choreography.plan,scene.animation) if scene.choreography else [],
            "review":describe_revision(path).get("choreography_review",structural_review(scene))}


def expected_choreography_checks(scene: SceneSpec) -> list[dict]:
    plan=scene.choreography.plan
    expected=[{"kind":"numeric_inputs"}]
    expected.extend(directed_foot_checks(scene))
    for obj in scene.objects:
        if obj.actor and (seat := obj.actor.seat_exit):
            expected.append(dict(kind="seat_support", actor=obj.id, surface=seat.seat,
                                 first=1, last=scene.animation.frames, samples=scene.animation.frames))
    if scene.direction:
        expected.extend(dict(kind="forearm_contact", event_id=b.event, actor=b.actor, surface=b.surface,
                             anchor=b.anchor, first=b.interval.first, last=b.interval.last,
                             samples=b.interval.last - b.interval.first + 1)
                        for b in scene.direction.bindings)
    for event in plan.events:
        expected.extend({"kind":"event_moment","event_id":event.id,"phase":phase,"at":at}
            for phase,at in (("setup",event.setup_at),("action",event.at),("aftermath",event.resolve_at)))
    expected.extend({"kind":"visibility","target":r.target,"at":r.at} for r in plan.visibility)
    expected.extend({"kind":"clearance","target":r.a+" / "+r.b,"at":r.at} for r in plan.clearances)
    expected.extend({"kind":"motion","target":r.target,"start":r.start,"end":r.end} for r in plan.motions)
    rules=plan.continuity
    if rules.continuous_take:expected.extend({"kind":kind} for kind in ("continuous_camera","camera_finite","camera_direction","camera_motion","camera_clearance"))
    if rules.fixed_lens is not None:expected.append({"kind":"fixed_lens"})
    if rules.max_camera_speed is not None:expected.append({"kind":"camera_speed"})
    if rules.max_camera_turn_rate is not None:expected.append({"kind":"camera_turn"})
    if any(t.target.startswith("rider:") for t in scene.choreography.tracks):expected.append({"kind":"rider_anchors"})
    return expected


def audit_choreography_revision(path: Path, scene: SceneSpec, capture: bool = False) -> dict:
    structural=structural_review(scene)
    if not scene.choreography:return structural
    destination=path/"choreography-check"
    if destination.is_symlink():raise ValueError("A pasta de conferência não pode ser um vínculo simbólico.")
    destination.mkdir(parents=True,exist_ok=True)
    scene_hash=hashlib.sha256(revision_bytes(path/"scene.json")).hexdigest()
    inputs = ["scene.json", "scene.html"] if capture else ["scene.json"]
    with (tempfile.TemporaryDirectory(prefix=".choreography-",dir=path) as temporary,
          revision_inputs(path, *inputs) as source):
        stage=Path(temporary)
        arguments=["--spec",str(source/"scene.json"),"--out",str(stage)]
        arguments.extend(["--viewer",str(source/"scene.html")] if capture else ["--numeric"])
        try:
            engine=json.loads(run_node("check-choreography.mjs",*arguments,timeout=180))
            if (not isinstance(engine,dict) or engine.get("version")!="choreography-review/1" or engine.get("applicable") is not True
                    or engine.get("status") not in {"ready","review"}
                    or not isinstance(engine.get("checks"),list) or not engine["checks"]
                    or not isinstance(engine.get("warnings"),list) or any(not isinstance(w,str) for w in engine["warnings"])
                    or not isinstance(engine.get("captures"),list)
                    or any(not isinstance(c,dict) or type(c.get("ok")) is not bool
                           or not isinstance(c.get("kind"),str) or not isinstance(c.get("message"),str) for c in engine["checks"])):
                raise ValueError("Relatório incompleto; não há evidência suficiente para aprovar a conferência.")
            for required in expected_choreography_checks(scene):
                matches = [c for c in engine["checks"] if all(c.get(k)==v for k,v in required.items())]
                if not matches:
                    raise ValueError("A conferência omitiu um critério declarado: "+required["kind"])
                if required["kind"] == "seat_support":
                    seat = matches[0]
                    if (sum(c["kind"] == "seat_support" for c in engine["checks"]) != 1
                            or any(type(seat[k]) is not int for k in ("first", "last", "samples"))
                            or not isinstance(seat.get("failed_frames"), list)
                            or not isinstance(seat.get("failures"), list)
                            or seat["ok"] != (not seat["failures"] and not seat["failed_frames"])):
                        raise ValueError("Evidência de Sitting_Exit incompleta ou contraditória.")
            warnings=list(dict.fromkeys([*structural["warnings"],*engine["warnings"]]))
            failed=any(c["ok"] is False for c in engine["checks"])
            if engine["status"]=="review" and not warnings:warnings.append("A conferência do motor tem pontos inconclusivos; inspecione os momentos.")
            result={**engine,"status":"review" if warnings or failed or engine["status"]=="review" else "ready",
                    "checks":[*structural["checks"],*engine["checks"]],"warnings":warnings,"engine_checked":True,"visual_inspected":False}
            for item in result["captures"]:
                if not isinstance(item,dict):raise ValueError("Captura inválida no relatório.")
                name=item.get("path")
                if not isinstance(name,str) or not re.fullmatch(r"moment-[0-9]+\.png",name) or not (stage/name).is_file():
                    raise ValueError("Captura ausente ou caminho inválido no relatório.")
            moments={at for event in scene.choreography.plan.events for at in (event.setup_at,event.at,event.resolve_at)}
            moments.update(rule.at for rule in [*scene.choreography.plan.visibility,*scene.choreography.plan.clearances])
            if capture and not moments.issubset({item.get("at") for item in result["captures"]}):
                result["status"]="review"
                result["warnings"].append("Faltam capturas de momentos declarados; a leitura visual não foi comprovada.")
        except (RuntimeError,ValueError,TypeError) as exc:
            result={**structural,"status":"review","engine_checked":False,
                    "warnings":[*structural["warnings"],"Não foi possível conferir os momentos no motor: "+str(exc).splitlines()[0][:240]]}
        result["scene_hash"]=scene_hash
        lock=os.open(destination,os.O_RDONLY|os.O_DIRECTORY)
        try:
            fcntl.flock(lock,fcntl.LOCK_EX)
            if result["captures"]:
                folder="captures-"+uuid4().hex[:12]
                (destination/folder).mkdir()
                for item in result["captures"]:
                    shutil.copy2(stage/item["path"],destination/folder/item["path"])
                    item["path"]=folder+"/"+item["path"]
            elif (destination/"choreography-review.json").is_file():
                previous=read_json(destination/"choreography-review.json")
                if previous.get("scene_hash")==scene_hash:result["captures"]=previous.get("captures",[])
            # Readers always see the complete previous or complete new report, including during polling/export.
            pending=destination/(".report-"+uuid4().hex+".json")
            write_json(pending,result)
            pending.replace(destination/"choreography-review.json")
        finally:
            os.close(lock)
    return result


@mcp.tool(meta={"ui": {"visibility": ["model", "app"]}})
async def check_low_poly_choreography(
    scene_id: Slug, revision: Revision, project: Slug = "default", capture: bool = True,
) -> dict[str, object]:
    """Confere instantes, visibilidade/oclusão aproximada, tamanho, folga, lente e continuidade no motor real.
    Em eventos com atores UAL, body_motion localiza picos de movimento por região em relação à raiz.
    Use para rever a atuação, sem inferir emoção ou carga. capture grava imagens de antes/durante/depois; false faz só a análise geométrica. Não publica revisão nem
    certifica física ou beleza automaticamente. A conferência fica associada à revisão exata consultada."""
    path=revision_path(project,scene_id,revision)
    scene=SceneSpec.model_validate(read_json(path/"scene.json"))
    report=await asyncio.to_thread(audit_choreography_revision,path,scene,capture)
    return {"project":project,"scene_id":scene_id,"revision":revision,"choreography_review":report,
            "artifacts":describe_revision(path)["artifacts"]}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def plan_low_poly_camera_move(
    request: RequestText, scene_id: Slug, project: Slug = "default", revision: Revision | None = None,
    subject_id: Slug | None = None, move: CameraMove = "auto",
    degrees: Annotated[float, Field(ge=-360, le=360, allow_inf_nan=False)] = 90,
    distance: Annotated[float, Field(ge=0, le=50, allow_inf_nan=False)] = 3,
    height: Annotated[float, Field(ge=0, le=50, allow_inf_nan=False)] = 3,
) -> dict[str, object]:
    """Planeja órbita, aproximação, subida, descida ou acompanhamento em uma única câmera.
    Preserva IDs, lente, objetos e trajetos autorais. Exige subject_id quando há vários assuntos.
    A proposta é geométrica: inspecione vãos, paredes e ritmo na prévia antes de exportar."""
    path = revision_path(project, scene_id, revision) if revision else latest_revision(project, scene_id)
    if path is None:
        raise ValueError("Cena não encontrada neste projeto.")
    scene = SceneSpec.model_validate(read_json(path / "scene.json"))
    plan = plan_camera_move(scene, request, subject_id, move, degrees=degrees, distance=distance, height=height)
    return {**plan, "project": project, "scene_id": scene_id, "base_revision": path.name,
            "next_tool": "direct_low_poly_camera_move" if plan["status"] == "ready" else None}


@mcp.tool()
async def direct_low_poly_camera_move(
    request: RequestText, scene_id: Slug, base_revision: Revision, project: Slug = "default",
    subject_id: Slug | None = None, move: CameraMove = "auto",
    degrees: Annotated[float, Field(ge=-360, le=360, allow_inf_nan=False)] = 90,
    distance: Annotated[float, Field(ge=0, le=50, allow_inf_nan=False)] = 3,
    height: Annotated[float, Field(ge=0, le=50, allow_inf_nan=False)] = 3,
) -> dict[str, object]:
    """Publica apenas o movimento da câmera planejado na revisão atual, com prévia. Se houver trajeto
    ou cues de câmera já dirigidos, pede edição manual para não apagar trabalho autoral."""
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise ValueError("A cena recebeu outra revisão. Refaça o plano de câmera antes de aplicar.")
    scene = SceneSpec.model_validate(read_json(base / "scene.json"))
    plan = plan_camera_move(scene, request, subject_id, move, degrees=degrees, distance=distance, height=height)
    if plan["status"] != "ready":
        return {**plan, "project": project, "scene_id": scene_id, "base_revision": base_revision}
    updated = scene.model_copy(deep=True)
    camera = Camera.model_validate(plan["camera"])
    if updated.active_camera:
        for index, item in enumerate(updated.cameras):
            if item.id == updated.active_camera:
                updated.cameras[index] = item.model_copy(update={
                    "interpolation": camera.interpolation, "keyframes": camera.keyframes})
                break
    else:
        updated.camera = camera
    updated = SceneSpec.model_validate(updated.model_dump(mode="json"))
    direction = RecordedDirection(request=request, brief=DirectionBrief(
        action="revise", intent=request[:1200],
        staging=f"A câmera {plan['move']} acompanha o assunto {plan['subject_id']} no mesmo espaço.",
        cinematography="Uma câmera, lente preservada, posição e mira animadas com interpolação suave.",
        change="Alterar somente o movimento da câmera selecionada.",
        preserve="Manter todos os objetos, identidades, aparência, relógio e percursos de outros alvos.",
        check="Conferir a prévia, vãos, oclusões, ritmo e continuidade espacial ao longo da timeline."))
    result = await asyncio.to_thread(build_revision, project, scene_id, updated, base_revision, direction,
                                     require_current=True, capture_preview=True)
    return {**result, "status": "ready" if result["visual_review"]["status"] == "ready" else "needs_refinement",
            "camera_move": {key: plan[key] for key in ("move", "subject_id", "camera_id", "continuity", "warnings", "review_note")}}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def plan_low_poly_architecture(
    request: RequestText, parameters: ArchitectureParameters | None = None,
    observed_features: Annotated[list[Annotated[str, Field(min_length=1, max_length=1200)]], Field(max_length=30)] | None = None,
) -> dict[str, object]:
    """Converte a descrição em receita arquitetônica sem publicar. Para fotos, o agente lê a imagem e envia
    observed_features; não trate uma foto sem escala como levantamento métrico. Modelos simples podem usar só
    request descritivo; modelos avançados fornecem parâmetros explícitos. Ausência de informação pede observações,
    não produz uma arquitetura genérica por adivinhação. A receita não acrescenta pessoas nem veículos."""
    return plan_architecture(request, parameters, observed_features)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_architecture(scene_id: Slug, project: Slug = "default", revision: Revision | None = None) -> dict[str, object]:
    """Lê a receita arquitetônica persistida, sua versão, semente, decisões e corredores caminháveis.
    Estes corredores servem de referência espacial; a leitura não povoa a cena nem muda o trajeto da câmera."""
    path = revision_path(project, scene_id, revision) if revision else latest_revision(project, scene_id)
    if path is None:
        raise ValueError("Cena não encontrada neste projeto.")
    spec = SceneSpec.model_validate(read_json(path / "scene.json"))
    record = spec.architecture
    return {"project": project, "scene_id": scene_id, "revision": path.name,
            "recipe": record.model_dump(mode="json") if record else None,
            "review": architecture_review(spec),
            "walkable_areas": architecture_objects(record.parameters)[2] if record else [],
            "note": "Cena sem receita arquitetônica; a geometria autoral existente foi preservada." if not record else
                    "Altere os parâmetros da receita e use generate_low_poly_architecture com esta base_revision para regenerar."}


@mcp.tool()
async def generate_low_poly_architecture(
    request: RequestText, project: Slug = "default", parameters: ArchitectureParameters | None = None,
    observed_features: Annotated[list[Annotated[str, Field(min_length=1, max_length=1200)]], Field(max_length=30)] | None = None,
    name: Slug = "arquitetura-dirigida", appearance: AppearanceMode | None = None,
    scene_id: Slug | None = None, base_revision: Revision | None = None, update_camera: bool = False,
) -> dict[str, object]:
    """Gera implantação, volumes, recuos, coberturas e fachadas pelo método architecture/2, com prévia e receita
    guardadas na cena. Só use quando o usuário pedir criar/alterar arquitetura. Para foto, envie observações visuais.
    Repetir parâmetros+semente reproduz a geometria. Em revisão, leia get_low_poly_architecture e envie a receita
    ajustada: só os objetos daquela receita são regenerados; câmera/movimentos/outros elementos são preservados.
    update_camera=true troca a câmera principal somente se o diretor pedir. Appearance não respondida segue o fluxo
    Clay/Color do MCP. Não publica fora da revisão de origem e não muda cenas autorais sem receita."""
    if bool(scene_id) != bool(base_revision):
        raise ValueError("Para revisar arquitetura, informe scene_id e base_revision juntos.")
    original = None
    if scene_id:
        base = revision_path(project, scene_id, base_revision)
        if latest_revision(project, scene_id) != base:
            raise ValueError("A cena recebeu outra revisão. Leia a receita atual antes de regenerar.")
        original = SceneSpec.model_validate(read_json(base / "scene.json"))
        if original.architecture is None:
            raise ValueError("Esta cena autoral não tem receita arquitetônica. Crie uma nova cena parametrizada; nada foi substituído.")
        parameters = parameters or original.architecture.parameters
        if observed_features is None:
            observed_features = original.architecture.observed_features
    plan = plan_architecture(request, parameters, observed_features)
    if plan["status"] != "ready":
        return plan
    resolved = ArchitectureParameters.model_validate(plan["parameters"])
    spec, walkable = architecture_scene(request, resolved, observed_features, name, appearance)
    if original:
        previous = set(original.architecture.object_ids)
        existing = {o.id: o for o in original.objects}
        collision = {o.id for o in spec.objects} & (set(existing)-previous)
        if collision:
            raise ValueError("IDs da receita conflitam com outros elementos: " + ", ".join(sorted(collision)))
        for item in spec.objects:
            if appearance is None and item.id in existing:
                item.appearance = existing[item.id].appearance
        data = original.model_dump(mode="json")
        objects = [o for o in original.objects if o.id not in previous] + spec.objects
        data.update(objects=[o.model_dump(mode="json") for o in objects], architecture=spec.architecture.model_dump(mode="json"))
        live = {object_path_key(o.id) for o in objects} | {"camera", *("camera:"+c.id for c in original.cameras)}
        data["ground_paths"] = {key: path for key,path in data["ground_paths"].items() if key in live}
        if update_camera:
            data["camera"] = spec.camera.model_dump(mode="json")
        spec = SceneSpec.model_validate(data)
        spec, new_ids = prepare_insertions(spec, set(existing))
    else:
        scene_id = f"{name[:34]}-{uuid4().hex[:12]}"
        spec, new_ids = prepare_insertions(spec, set())
    direction = RecordedDirection(request=request, brief=DirectionBrief(
        action="revise" if original else "create", intent=request[:1200],
        staging="Implantação, silhueta, fachada e cobertura construídas pela receita arquitetônica.",
        form="Massas proporcionais, detalhes recorrentes por semente e IDs estáveis.",
        cinematography="Câmera preservada na revisão, salvo pedido explícito para reenquadrar.",
        change="Regenerar somente os objetos da receita arquitetônica." if original else None,
        preserve="Manter os outros objetos, câmeras, trajetórias e relógio da cena." if original else None,
        assumptions=plan["assumptions"], check="Inspecionar a prévia e conferir silhueta, proporções, vazios e luz da referência."))
    if pending := await asyncio.to_thread(stage_appearance_choice, project, scene_id, spec, new_ids, base_revision, direction, True):
        return pending
    result = await asyncio.to_thread(build_revision, project, scene_id, spec, base_revision, direction,
                                    require_current=bool(original), capture_preview=True)
    return {**result, "status": "ready" if result["visual_review"]["status"] == "ready" else "needs_refinement",
            "architecture": spec.architecture.model_dump(mode="json"), "walkable_areas": walkable,
            "next_step": "Inspecione a imagem; ajuste a receita se a referência não estiver reconhecível."}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def plan_low_poly_crowd(scene_id: Slug, project: Slug = "default", parameters: CrowdParameters | None = None) -> dict[str, object]:
    """Planeja uma multidão reproduzível sem publicar. Reutiliza os corredores da receita arquitetônica ou exige
    areas com path XYZ e width em metros. Parâmetros: count ou density, seed, sentidos/faixas, speed_range em m/s,
    scale uniforme, minimum_spacing, edge_clearance e obstáculos circulares declarados. Confere todo o relógio da
    cena; se não couber, devolve needs_adjustment. O controle não é simulação autônoma nem substitui a inspeção visual."""
    path = latest_revision(project, scene_id)
    if path is None:
        raise ValueError("Cena não encontrada neste projeto.")
    scene = SceneSpec.model_validate(read_json(path / "scene.json"))
    plan, _ = generate_crowd(scene, parameters)
    return {**plan, "project": project, "scene_id": scene_id, "base_revision": path.name,
            "next_tool": "generate_low_poly_crowd" if plan["status"] == "ready" else "plan_low_poly_crowd"}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_crowd(scene_id: Slug, project: Slug = "default", revision: Revision | None = None) -> dict[str, object]:
    """Lê as receitas de multidão da cena. IDs de grupo permitem regenerar só aquela multidão e preservar as outras."""
    path = revision_path(project, scene_id, revision) if revision else latest_revision(project, scene_id)
    if path is None:
        raise ValueError("Cena não encontrada neste projeto.")
    scene = SceneSpec.model_validate(read_json(path / "scene.json"))
    return {"project": project, "scene_id": scene_id, "revision": path.name,
            "crowds": {key: record.model_dump(mode="json") for key, record in scene.crowds.items()}}


@mcp.tool()
async def generate_low_poly_crowd(
    request: RequestText, scene_id: Slug, base_revision: Revision, project: Slug = "default",
    parameters: CrowdParameters | None = None, appearance: AppearanceMode | None = None,
) -> dict[str, object]:
    """Publica a multidão que o diretor pediu, com manequins UAL (female_fraction de 0 a 1), rotas individuais e passada articulada.
    Use o plano e sua base_revision. Mesmos parâmetros, seed e relógio reproduzem a distribuição. Um id existente
    substitui só os atores daquele grupo. Preserve câmera/cenário/tempo; não force a quantidade quando o plano
    devolver needs_adjustment. Appearance segue a regra persistente ou uma resposta explícita do usuário."""
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise ValueError("A cena recebeu outra revisão. Refaça o plano da multidão antes de aplicar.")
    scene = SceneSpec.model_validate(read_json(base / "scene.json"))
    plan, people = generate_crowd(scene, parameters)
    if people is None:
        return {**plan, "project": project, "scene_id": scene_id, "base_revision": base_revision}
    group = plan["parameters"]["id"]
    previous = scene.crowds.get(group)
    owned = set(previous.object_ids) if previous else set()
    before = {o.id: o for o in scene.objects}
    for person in people:
        person.appearance = appearance if appearance is not None else before[person.id].appearance if person.id in before else None
    scene.objects = [o for o in scene.objects if o.id not in owned] + people
    from crowd_spec import CrowdRecord
    scene.crowds[group] = CrowdRecord.model_validate(plan["record"])
    # The recipe owns its trajectories; old ground overrides must not displace its regenerated keyframes.
    scene.ground_paths = {key: value for key, value in scene.ground_paths.items() if key not in owned}
    scene = SceneSpec.model_validate(scene.model_dump(mode="json"))
    scene, new_ids = prepare_insertions(scene, set(before))
    direction = RecordedDirection(request=request, brief=DirectionBrief(action="revise",intent=request[:1200],
        change=f"Gerar {len(people)} transeuntes na multidão {group} com receita crowd/1.",
        preserve="Preservar arquitetura, câmeras, outros objetos e relógio da cena.",
        assumptions=["Circulação calculada nos corredores e obstáculos explicitamente declarados."],
        check="Conferir caminhada, sentidos, afastamentos e integração visual com o cenário."))
    if pending := await asyncio.to_thread(stage_appearance_choice, project, scene_id, scene, new_ids, base_revision, direction, True):
        return pending
    result = await asyncio.to_thread(build_revision, project, scene_id, scene, base_revision, direction,
                                    require_current=True, capture_preview=True)
    return {**result, "status": "ready" if result["visual_review"]["status"] == "ready" else "needs_refinement",
            "crowd": plan, "next_step": "Inspecione os momentos inicial, central e final e use check_low_poly_contacts para o restante da cena."}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False))
async def compose_low_poly_scene(
    request: RequestText, project: Slug = "default", name: Slug | None = None,
    setting: Setting = "auto", subjects: list[SceneSubject] | None = None,
    width: Annotated[int, Field(ge=160, le=3840, multiple_of=2)] = 1280,
    height: Annotated[int, Field(ge=90, le=2160, multiple_of=2)] = 720,
    direction: RecordedDirection | None = None,
) -> dict[str, object]:
    """Cria uma cena pelo pedido literal. O motor monta cenário, detalhe e câmera e confere a prévia.
    Para um assunto não reconhecido, informe subjects (ID, tipo e, se necessário, posição) ou use
    create_low_poly_scene para geometria autoral. Não acrescente pessoas ou carros sem pedido atual.
    """
    if direction and direction.request != request:
        raise ValueError("O pedido literal deve ser o mesmo da direção registrada.")
    spec = compose(request, name, setting, subjects, width, height, direction.brief if direction else None)
    if spec is None:
        return {"status": "needs_subjects", "message": (
            "O motor não identificou um ambiente ou assunto seguro para compor. "
            "Informe setting e subjects com os elementos centrais, ou use create_low_poly_scene para malha autoral. "
            "Nenhuma cena foi publicada."),
            "supported_settings": ["urban_street", "coastal_village", "homestead", "studio"]}
    direction = direction or recorded_request(request, spec)
    direction.for_publication("create")
    scene_id = f"{spec.name[:34]}-{uuid4().hex[:12]}"
    spec, new_ids = prepare_insertions(spec, set())
    if pending := await asyncio.to_thread(stage_appearance_choice, project, scene_id, spec, new_ids, None, direction, True):
        return pending
    result = await asyncio.to_thread(build_revision, project, scene_id, spec, direction=direction, capture_preview=True)
    review = result["visual_review"]
    capture_failed = any(warning.startswith("A captura da prévia falhou") for warning in review["warnings"])
    return {**result, "status": "ready" if review["status"] == "ready" else "needs_refinement",
            "next_tool": None if review["status"] == "ready" else (
                "get_low_poly_status" if capture_failed else "revise_low_poly_scene")}


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False))
async def create_low_poly_scene(
    scene: SceneSpec, project: Slug = "default", direction: RecordedDirection | None = None,
) -> dict:
    """Cria a cena autorizada. Para pedidos do chat, use primeiro plan_low_poly_direction e envie direction."""
    scene_id = f"{scene.name[:34]}-{uuid4().hex[:12]}"
    scene, new_ids = prepare_insertions(scene, set())
    if pending := await asyncio.to_thread(stage_appearance_choice, project, scene_id, scene, new_ids, None, direction):
        return pending
    return await asyncio.to_thread(build_revision, project, scene_id, scene, direction=direction)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False))
async def revise_low_poly_scene(
    scene_id: Slug,
    base_revision: Revision,
    project: Slug = "default",
    changes: SceneChanges | None = None,
    upsert_objects: list[ObjectChanges] | None = None,
    remove_objects: list[Slug] | None = None,
    direction: RecordedDirection | None = None,
    require_current: bool = False,
) -> dict:
    """Revisa a cena por campo ou ID. No painel ao vivo, use require_current=true para proteger o trabalho concorrente."""
    base = revision_path(project, scene_id, base_revision)
    protect_current = require_current or latest_revision(project, scene_id) == base
    data = read_json(base / "scene.json")
    previous_ids = {obj["id"] for obj in data["objects"]}
    updates = changes.model_dump(mode="json", exclude_unset=True) if changes else {}
    if data.get("direction") and data.get("choreography") and "choreography" not in updates:
        # Only inherited keys are derived. Check the saved document before
        # discarding them and keep its plan and all identity protections.
        SceneSpec.model_validate(data)
        data["choreography"].pop("tracks", None)
    if changes and changes.body_interaction is not None:
        previous_pair = data.get("body_interaction") or {}
        if previous_pair.get("captured_seconds"):
            raise Refusal("Altere a interação na origem. A continuação preserva os dois corpos gravados.")
        patch = updates["body_interaction"].get("multicontact")
        if patch is not None:
            updates["body_interaction"]["multicontact"] = {**(previous_pair.get("multicontact") or {}), **patch}
        updates["body_interaction"] = {**previous_pair, **updates["body_interaction"]}
        updates["body_interaction"].pop("track", None)
    if changes and changes.animation is not None:
        patch = updates["animation"]
        if "editorial_reverse" in changes.animation.model_fields_set and changes.animation.editorial_reverse is None:
            patch["editorial_reverse"] = None
        updates["animation"] = {**data.get("animation", {}), **patch}
    edits = upsert_objects or []
    removals = remove_objects or []
    if "objects" in updates and (edits or removals):
        raise ValueError("Use a lista completa de objetos ou edite objetos por ID.")
    if not (updates or edits or removals):
        raise ValueError("Informe pelo menos uma alteração.")
    if isinstance(updates.get("objects"), list):
        previous_objects = {obj["id"]: obj for obj in data["objects"]}
        for source, replacement in zip(changes.objects, updates["objects"]):
            if source.id in previous_objects and "appearance" not in source.model_fields_set:
                replacement["appearance"] = previous_objects[source.id].get("appearance")
    previous_routes = dict(data.get("ground_paths") or {})
    data.update(updates)
    resolve_world_edit(data, updates)
    if "ground_paths" in updates and "route_redirects" not in updates:
        for key in {*previous_routes, *(data.get("ground_paths") or {})}:
            if previous_routes.get(key) != (data.get("ground_paths") or {}).get(key):
                drop_route_redirects(data, key)  # a replaced base route takes its detours with it
    if edits or removals:
        objects = {obj["id"]: obj for obj in data["objects"]}
        ids = [obj.id for obj in edits] + removals
        if len(set(ids)) != len(ids):
            raise ValueError("Informe cada objeto uma única vez nas alterações.")
        for object_id in removals:
            if object_id not in objects:
                raise ValueError(f"Objeto inexistente: {object_id}.")
            del objects[object_id]
        for edit in edits:
            if {"keyframes", "kind"} & edit.model_fields_set:
                objects.get(edit.id, {}).pop("captured_walk", None)
            patch = edit.model_dump(mode="json", exclude_unset=True)
            previous = objects.get(edit.id, {})
            for role in ("actor", "rider"):
                change = getattr(edit, role)
                if change is None:
                    continue
                saved = previous.get(role) or {}
                fields = patch[role]
                # Storage omits default values. In a patch they can be explicit
                # resets (finish=null, seat_exit=null, pose=standing, etc.).
                for key in change.model_fields_set - fields.keys():
                    fields[key] = getattr(change, key)
                if isinstance(fields.get("finish"), dict):
                    fields["finish"] = {**(saved.get("finish") or {}), **fields["finish"]}
                patch[role] = {**saved, **fields}
            objects[edit.id] = {**previous, **patch}
        data["objects"] = list(objects.values())
    if data.get("ground_paths") and "ground_paths" not in updates:
        live_objects = {object_path_key(obj["id"]) for obj in data["objects"]}
        live_cameras = {"camera", *("camera:" + camera["id"] for camera in data.get("cameras", []))}
        data["ground_paths"] = {k: v for k, v in data["ground_paths"].items() if k in live_objects or k in live_cameras}
    for field in ("motion_offsets", "pose_events", "route_redirects", "object_speed_windows"):
        if data.get(field) and field not in updates:
            live = {obj["id"] for obj in data["objects"]}
            data[field] = {k: v for k, v in data[field].items() if k in live}
    if data.get("world_profile") == "realistic" and data.get("object_speed_windows"):
        raise Refusal(realistic_speed_rule(data["object_speed_windows"]))
    spec, new_ids = prepare_insertions(validated_scene(data), previous_ids)
    if pending := await asyncio.to_thread(stage_appearance_choice, project, scene_id, spec, new_ids, base_revision, direction):
        return pending
    return await asyncio.to_thread(
        build_revision, project, scene_id, spec, base_revision, direction, require_current=protect_current,
    )


@mcp.tool(
    title="Aplicar trajetória desenhada",
    meta={"ui": {"visibility": ["model", "app"]}},
)
async def apply_low_poly_path(
    project: Slug, scene_id: Slug, base_revision: Revision, target: PathTarget, points: Stroke,
    start_frame: ScreenFrame = 1, end_frame: ScreenFrame | None = None,
    interpolation: PathInterpolation = "linear", handles: Handles | None = None,
    aim: PathAim = "keep", aim_yaw: Annotated[float, Field(ge=-180, le=180)] = 0,
    aim_pitch: Annotated[float, Field(ge=-80, le=80)] = 0, looks: Looks | None = None,
) -> dict[str, object]:
    """Aplica uma linha XY em metros à câmera principal (camera), camera:<id> ou objeto (ID ou object:<id>).
    Use de 2 a 128 pontos, na ordem do movimento. O traço substitui o percurso horizontal daquele alvo,
    conserva altura e orientação e respeita o relógio da cena. Os quadros de tela começam em 1. Antes
    e depois do intervalo o alvo permanece no primeiro e último ponto. Uma base desatualizada dá conflito.
    interpolation=bezier faz uma curva que passa pelos pontos: handles traz, para cada ponto e na mesma ordem,
    handle_in/handle_out (XY absolutos em metros) e node_mode (smooth alinha as alças; corner permite quina).
    Sem handles, a curva recebe alças suaves automáticas. A velocidade segue o comprimento real da curva.
    Câmeras: aim=keep mantém a direção dirigida; aim=path gira a câmera para olhar ao longo do trajeto, com
    aim_yaw (giro, graus) e aim_pitch (inclinação, graus) como ajuste geral. looks traz um marcador por ponto, na
    mesma ordem: look_yaw e look_pitch (graus, só com aim=path) e height_offset (Y em metros, positivo sobe; vale
    também com aim=keep, porque é posição). Os valores são interpolados no tempo de cada trecho e somados à direção e
    à altura autorais; a mira é calculada depois da altura. Assim a câmera pode olhar para baixo, descer sob um batente
    e voltar ao nível dentro da casa. Ponto repetido é descartado junto com seu marcador. Lente e roll ficam iguais.
    """
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise ValueError("A cena recebeu outra revisão. Atualize o painel e confira o percurso antes de aplicar.")
    scene = SceneSpec.model_validate(read_json(base / "scene.json"))
    key, route = draw_ground_path(scene, target, points, start_frame, end_frame, interpolation, handles,
                                  aim, aim_yaw, aim_pitch, looks)
    redirects = scene.route_redirects.pop(key.removeprefix("object:"), None) if key != "camera" else None
    if scene.ground_paths.get(key) == route and not redirects:
        result = describe_revision(base)
    else:
        scene.ground_paths[key] = route
        for obj in scene.objects:
            if object_path_key(obj.id) == key:
                obj.captured_walk = None
        result = await asyncio.to_thread(build_revision, project, scene_id, scene, base_revision, require_current=True)
    published = revision_path(project, scene_id, result["revision"])
    return {**result, "scene": scene_with_saved_impacts(published, scene.model_dump(mode="json"))}


def last_direction(path: Path) -> dict | None:
    """Find the nearest brief on this exact branch, including after edits by older clients."""
    seen = set()
    while path.name not in seen:
        seen.add(path.name)
        if revision_file_exists(path / "direction.json"):
            return {"revision": path.name, **read_json(path / "direction.json")}
        parent = read_json(path / "revision.json").get("parent_revision")
        if not isinstance(parent, str) or not re.fullmatch(r"[0-9a-f]{12}", parent):
            break
        path = path.with_name(parent)
        if path.is_symlink() or not revision_file_exists(path / "revision.json"):
            break
    return None


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_scene(scene_id: Slug, revision: Revision, project: Slug = "default") -> dict:
    """Recupera a especificação, a linhagem e os arquivos de uma revisão."""
    path = revision_path(project, scene_id, revision)
    result = {**describe_revision(path), "scene": read_json(path / "scene.json")}
    if direction := last_direction(path):
        result["direction"] = direction
    return result


def legacy_revisions(project: str, scene_id: str | None = None, *, include_orphans=False):
    folder = workspace_path(project)
    if not folder.is_dir():
        return
    directories = [workspace_path(project, scene_id)] if scene_id else sorted(folder.iterdir())
    for directory in directories:
        revisions = directory / "revisions"
        if directory.is_symlink() or revisions.is_symlink() or not revisions.is_dir():
            continue
        for path in revisions.iterdir():
            if path.name.startswith(".") or path.is_symlink():
                continue
            if (path / "revision.json").is_file() or (include_orphans and path.is_dir()):
                yield path


def published_revisions(project: str, scene_id: str | None = None):
    compact = set()
    if store := history(project):
        compact = {workspace_path(project, record.scene_id, "revisions", record.revision)
                   for record in store.list(project, scene_id)}
        yield from sorted(compact)
    yield from (path for path in legacy_revisions(project, scene_id) if path not in compact)


def catalog_archived(project: str) -> set[str]:
    import scene_catalog
    return scene_catalog.archived_ids(sys.modules[__name__], project)


def catalog_summary(project: str) -> dict:
    import scene_catalog
    return scene_catalog.summary(sys.modules[__name__], project)


def _newer_marker(candidate: Path, current: Path) -> bool:
    left, right = candidate / "revision.json", current / "revision.json"
    a, b = left.stat().st_mtime_ns, right.stat().st_mtime_ns
    return a > b or (a == b and read_json(left)["created_at"] > read_json(right)["created_at"])


def latest_revision(project: str, scene_id: str | None = None) -> Path | None:
    # Without a scene, an archived scene never becomes the project's current scene.
    hidden = set() if scene_id else catalog_archived(project)
    if store := history(project):
        if scene_id and (head := store.head(project, scene_id)):
            return workspace_path(project, scene_id, "revisions", head)
        if not scene_id:
            heads = [store.get(project, scene, head) for scene in store.scenes(project)
                     if scene not in hidden and (head := store.head(project, scene))]
            if heads:
                latest = max(heads, key=lambda record: record.created_at)
                return workspace_path(project, latest.scene_id, "revisions", latest.revision)
    newest = None
    for path in legacy_revisions(project, scene_id):
        if path.parents[1].name in hidden:
            continue
        if newest is None or _newer_marker(path, newest):
            newest = path
    return newest


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def list_low_poly_scenes(project: Slug = "default") -> dict:
    """Lista cenas e revisões salvas no projeto indicado."""
    scenes = {}
    for path in published_revisions(project):
        revision = describe_revision(path)
        scenes.setdefault(revision["scene_id"], []).append(revision)
    return {"project": project, "scenes": [
        {"scene_id": scene_id, "revisions": sorted(revisions, key=lambda item: item["created_at"])}
        for scene_id, revisions in scenes.items()
    ]}


def prop_editable_ids(scene: dict) -> list[str]:
    """Same for a raw scene.json; an unreadable scene offers none."""
    try:
        return editable_prop_ids(SceneSpec.model_validate(scene))
    except ValueError:
        return []


def director_state(project: str, scene_id: str | None, after_revision: str | None = None) -> dict:
    path = latest_revision(project, scene_id)
    scene = read_json(path / "scene.json") if path else None
    spec = validated_scene(scene) if path else None
    state = {
        "project": project,
        "project_location": project_location(workspace(), project),
        "scene_id": path.parent.parent.name if path else None,
        "revision": path.name if path else None,
        "references": scene_references(project, path.parent.parent.name if path else scene_id),
        "appearance": appearance_summary(spec) if path else None,
        "pending_appearance": appearance_drafts(project).pending(scene_id),
        # Sent on every poll, with or without the scene: the panel re-enables selection from the revision it shows.
        "prop_editable_ids": editable_prop_ids(spec) if path else [],
        "motion_editable_ids": editable_motion_ids(spec) if path else [],
        "pose_editable_ids": editable_pose_ids(spec) if path else [],
        "object_speed_editable_ids": editable_object_speed_ids(spec) if path else [],
        # True also when already on, so the panel can always switch it off.
        "vehicle_response_available": bool(path) and (spec.vehicle_impact_response or vehicle_response_blocker(spec) is None),
        "world_rules": world_rules(spec) if path else None,
    }
    # The monitor's scene selector: ordered active scenes, refreshed with every poll.
    state.update(catalog_summary(project))
    if path:
        review_path = path / "visual-review.json"
        state["visual_review"] = read_json(review_path) if revision_file_exists(review_path) else None
        choreography_path=path/"choreography-check"/"choreography-review.json"
        state["choreography_review"]=read_json(choreography_path) if revision_file_exists(choreography_path) else None
        state["camera_cards"] = deck_state(CardStore(path.parent.parent).read(), revision_timing(path)["duration"])
        library = TrajectoryStore(path.parent.parent).read()
        state["saved_trajectories"] = {"version": library.version, "count": len(library.entries), "limit": TRAJECTORY_LIMIT}
    if path and path.name != after_revision:
        # The impact poses belong to the saved revision, not to the canonical spec: they join the scene after validation.
        state["scene"] = scene_with_saved_impacts(path, scene)
    return state


def appearance_drafts(project: str) -> AppearanceDrafts:
    return AppearanceDrafts(workspace_path(project, ".pending-appearance"))


def panel_payload(state: dict) -> dict:
    """Pack large scene specs so the widget can receive them over the MCP tunnel."""
    scene = state.get("scene")
    if scene is None:
        return state
    data = json.dumps(scene, ensure_ascii=False, separators=(",", ":")).encode()
    if len(data) < 512 * 1024:
        return state
    packed = base64.b64encode(gzip.compress(data, compresslevel=1, mtime=0)).decode("ascii")
    return {**{key: value for key, value in state.items() if key != "scene"}, "scene_gzip": packed}


def appearance_revision_state(project: str, scene_id: str, revision: str) -> dict[str, object]:
    path = revision_path(project, scene_id, revision)
    scene = SceneSpec.model_validate(read_json(path / "scene.json"))
    return {
        **describe_revision(path), "status": "ready", "scene": scene.model_dump(mode="json"),
        "project_location": project_location(workspace(), project),
        "references": scene_references(project, scene_id), "appearance": appearance_summary(scene),
        "pending_appearance": appearance_drafts(project).pending(scene_id),
    }


def appearance_pending_state(project: str, record: dict) -> dict[str, object]:
    summary = pending_summary(record)
    return {
        **director_state(project, record["scene_id"]), "status": "needs_appearance_choice",
        "scene_id": record["scene_id"], "base_revision": record.get("base_revision"),
        "request_id": record["request_id"], "question": summary["question"],
        "next_tool": "resolve_low_poly_appearance",
    }


def confirm_appearance_draft(store: AppearanceDrafts, record: dict, revision: str) -> None:
    receipt = {key: record[key] for key in ("request_id", "scene_id", "base_revision", "created_at") if key in record}
    store.write({**receipt, "status": "resolved", "revision": revision})


def stage_appearance_choice(project: str, scene_id: str, scene: SceneSpec, new_ids: list[str],
                            base_revision: str | None, direction: RecordedDirection | None,
                            capture_preview: bool = False) -> dict | None:
    if scene.insertion_appearance != "ask" or not any(obj.id in new_ids and obj.appearance is None for obj in scene.objects):
        return None
    record = direction.for_publication("revise" if base_revision else "create") if direction else None
    with project_lock(workspace()):
        store = appearance_drafts(project)
        store.folder.mkdir(parents=True, exist_ok=True)
    pending = store.create(scene, new_ids, scene_id, base_revision, record, capture_preview)
    return appearance_pending_state(project, pending)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_appearance(
    project: Slug = "default", scene_id: Slug | None = None, revision: Revision | None = None,
) -> dict[str, object]:
    """Lê Clay/Color da cena e dos itens, a regra para novas inserções e escolhas aguardando resposta."""
    if revision and not scene_id:
        raise ValueError("Informe scene_id junto com a revisão.")
    if revision:
        state = appearance_revision_state(project, scene_id, revision)
    else:
        state = director_state(project, scene_id)
    return {key: state.get(key) for key in ("project", "scene_id", "revision", "appearance", "pending_appearance")}


@mcp.tool(meta={"ui": {"visibility": ["model", "app"]}})
async def set_low_poly_appearance(
    project: Slug, scene_id: Slug, base_revision: Revision,
    scene_mode: AppearanceMode | None = None,
    object_modes: dict[Slug, AppearanceMode | None] | None = None,
    future_items: InsertionAppearance | None = None, all_mode: AppearanceMode | None = None,
    panel_format: bool = False,
) -> dict[str, object]:
    """Muda Clay/Color sem perder cores originais. Cena preserva exceções; all_mode muda tudo e fixa os próximos.
    future_items=ask volta a perguntar ao inserir. object_modes null faz o item seguir a cena.
    """
    respond = panel_payload if panel_format else dict
    if scene_mode is None and not object_modes and future_items is None and all_mode is None:
        raise ValueError("Escolha a aparência da cena, de um item ou a regra para novas inserções.")
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        return respond({**director_state(project, scene_id), "status": "revision_conflict"})
    original = SceneSpec.model_validate(read_json(base / "scene.json"))
    scene = change_appearance(original, scene_mode=scene_mode, object_modes=object_modes,
                              future_items=future_items, all_mode=all_mode)
    try:
        result = describe_revision(base) if scene == original else await asyncio.to_thread(
            build_revision, project, scene_id, scene, base_revision, require_current=True,
        )
    except ValueError:
        if latest_revision(project, scene_id) != base:
            return respond({**director_state(project, scene_id), "status": "revision_conflict"})
        raise
    return respond(appearance_revision_state(project, scene_id, result["revision"]))


def resolve_appearance_choice(project: str, request_id: str, object_modes: dict | None,
                              future_items: str | None, all_mode: str | None, cancel: bool = False) -> dict[str, object]:
    if cancel and (object_modes or future_items is not None or all_mode is not None):
        raise ValueError("Cancele a inserção sem enviar novas escolhas de aparência.")
    store = appearance_drafts(project)
    if not store.folder.is_dir():
        raise ValueError("Pedido de aparência não encontrado neste projeto.")
    with store.locked():
        record = store.read(request_id)
        scene_id = record["scene_id"]
        if record.get("status") == "resolved":
            return appearance_revision_state(project, scene_id, record["revision"])
        # A process may have published and disconnected before marking the draft complete.
        recovered = next((path for path in published_revisions(project, scene_id)
                          if read_json(path / "revision.json").get("appearance_request_id") == request_id), None)
        if recovered:
            confirm_appearance_draft(store, record, recovered.name)
            return appearance_revision_state(project, scene_id, recovered.name)
        if cancel or record.get("status") == "cancelled":
            if record.get("status") != "cancelled":
                record["status"] = "cancelled"
                store.write(record)
            return {**director_state(project, scene_id), "status": "cancelled", "request_id": request_id}
        newest = latest_revision(project, scene_id)
        base_revision = record.get("base_revision")
        if (newest.name if newest else None) != base_revision:
            raise ValueError("A cena recebeu outra revisão enquanto aguardava Clay/Color. Refaça a inserção a partir da revisão atual.")
        modes = object_modes or {}
        if set(modes) - set(record["new_ids"]):
            raise ValueError("Escolha a aparência somente dos elementos novos indicados neste pedido.")
        scene = change_appearance(SceneSpec.model_validate(record["scene"]), object_modes=modes,
                                  future_items=future_items, all_mode=all_mode)
        if scene.insertion_appearance != "ask":
            for obj in scene.objects:
                if obj.id in record["new_ids"] and obj.appearance is None and all_mode is None:
                    obj.appearance = scene.insertion_appearance
        record["scene"] = scene.model_dump(mode="json")
        if pending_summary(record)["unresolved"]:
            store.write(record)
            return appearance_pending_state(project, record)
        direction = RecordedDirection.model_validate(record["direction"]) if record.get("direction") else None
        # Keep the last answer even if compiling the preview fails or the process disconnects.
        store.write(record)
        result = build_revision(project, scene_id, scene, base_revision, direction,
                                require_current=base_revision is not None, appearance_request_id=request_id,
                                capture_preview=record.get("capture_preview", False))
        confirm_appearance_draft(store, record, result["revision"])
        return appearance_revision_state(project, scene_id, result["revision"])


@mcp.tool(meta={"ui": {"visibility": ["model", "app"]}})
async def resolve_low_poly_appearance(
    project: Slug, request_id: Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")],
    object_modes: dict[Slug, AppearanceMode] | None = None,
    future_items: InsertionAppearance | None = None, all_mode: AppearanceMode | None = None,
    cancel: Annotated[bool, Field(strict=True)] = False,
) -> dict[str, object]:
    """Responde Clay/Color para uma inserção já preparada. Respostas parciais ficam salvas; a última publica.
    all_mode=clay/color escolhe tudo e os próximos sem repetir perguntas. Um pedido resolvido não duplica itens.
    cancel=true descarta a inserção pendente sem publicar, inclusive quando a base recebeu outra revisão.
    """
    return await asyncio.to_thread(resolve_appearance_choice, project, request_id, object_modes, future_items, all_mode, cancel)


@mcp.tool(
    title="LOW-POLY Extreme · Monitor",
    meta=DIRECTOR_UI,
    annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False),
)
def open_low_poly_director(
    project: Slug | None = None, scene_id: Slug | None = None, new_project: bool = False,
    parent_folder: str | None = None,
) -> dict:
    """Abre o monitor ou, com new_project=true, mostra as opções de início. É uma consulta sem escrita.
    Para criar o projeto pelo chat depois que a pessoa escolher pasta e nome, use start_low_poly_project.
    """
    if parent_folder is not None:
        raise Refusal("Use start_low_poly_project com o nome e a pasta escolhidos para criar um projeto.")
    if new_project:
        if scene_id is not None:
            raise Refusal("Um projeto novo começa sem cena.")
        return {"project_setup": True, "steps": ["parent_folder", "project"],
                "message": "Escolha a pasta de trabalho e, em seguida, informe o nome do projeto."}
    project = project or "default"
    return panel_payload({**director_state(project, scene_id), "follow_scene_id": scene_id})


@mcp.tool(
    title="Criar projeto e abrir monitor",
    meta=DIRECTOR_UI,
    annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False),
)
def start_low_poly_project(project: Slug, parent_folder: str) -> dict:
    """Cria um projeto vazio após a escolha de pasta e nome e devolve o monitor. Preserva projetos existentes."""
    configure_low_poly_project(project, parent_folder, create_only=True)
    return open_low_poly_director(project)


@mcp.tool(meta={"ui": {"visibility": ["model", "app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
def get_low_poly_director_state(
    project: Slug = "default", scene_id: Slug | None = None, after_revision: Revision | None = None, panel_format: bool = False,
) -> dict:
    """Consulta a composição atual e as referências anexadas ao projeto."""
    state = director_state(project, scene_id, after_revision)
    return panel_payload(state) if panel_format else state


@mcp.tool(meta={"ui": {"visibility": ["app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_drop_poses(scene_id: Slug, revision: Revision, project: Slug = "default") -> dict:
    """Carrega as poses congeladas da revisão exibida."""
    file = revision_physics_path(revision_path(project, scene_id, revision))
    if file is None:
        raise ValueError("Esta revisão não tem poses de queda.")
    return read_json(file)


def drop_draft(project: str, scene_id: str, base_revision: str, location: Position) -> SceneSpec:
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise ValueError("A cena recebeu outra revisão. Atualize o painel antes de editar a caixa.")
    data = read_json(base / "scene.json")
    if not data.get("physics_drop") or data.get("physics_carry"):
        raise ValueError("Esta cena não tem uma caixa de queda livre editável.")
    data["objects"][0]["location"] = location
    return SceneSpec.model_validate(data)


@mcp.tool(meta={"ui": {"visibility": ["app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
async def rehearse_low_poly_drop(scene_id: Slug, base_revision: Revision, location: Position,
                                project: Slug = "default") -> dict:
    """Calcula as poses de um rascunho e mantém a revisão publicada."""
    spec = drop_draft(project, scene_id, base_revision, location)

    def simulate() -> dict:
        with tempfile.TemporaryDirectory(prefix="low-poly-drop-") as folder:
            path = Path(folder) / "scene.json"
            write_json(path, spec.model_dump(mode="json"))
            return json.loads(run_node("simulate-drop.mjs", str(path), timeout=20))

    return await asyncio.to_thread(simulate)


@mcp.tool(meta={"ui": {"visibility": ["app"]}})
async def apply_low_poly_drop(scene_id: Slug, base_revision: Revision, location: Position,
                              project: Slug = "default") -> dict:
    """Salva a posição inicial conferida em uma revisão filha."""
    spec = drop_draft(project, scene_id, base_revision, location)
    result = await asyncio.to_thread(build_revision, project, scene_id, spec, base_revision, require_current=True)
    return {**result, "scene": spec.model_dump(mode="json")}


@mcp.tool(meta={"ui": {"visibility": ["app"]}})
async def apply_low_poly_prop_transform(
    project: Slug, scene_id: Slug, base_revision: Revision, object_id: Slug, location: Position, rotation_z: Angle,
) -> dict:
    """Move e gira uma peça estática desde o quadro 1, numa revisão filha, e devolve o estado do painel.
    Só vale para os ids de prop_editable_ids do estado; só location e rotation_z mudam. Uma base desatualizada dá conflito.
    Sem mudança de pose não cria revisão."""
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise ValueError("A cena recebeu outra revisão. Atualize o painel antes de mover o objeto.")
    data = read_json(base / "scene.json")
    scene = SceneSpec.model_validate(data)
    if object_id not in {obj.id for obj in scene.objects}:
        raise ValueError(f"Objeto inexistente nesta revisão: {object_id}.")
    if reason := prop_edit_blockers(scene).get(object_id):
        raise ValueError(f"Este objeto não pode ser movido: {reason}")
    entry = next(obj for obj in data["objects"] if obj["id"] == object_id)
    target = {"location": list(location), "rotation_z": rotation_z}
    if (list(entry.get("location", (0, 0, 0))), entry.get("rotation_z", 0)) != (target["location"], target["rotation_z"]):
        entry.update(target)
        spec = SceneSpec.model_validate(data)
        await asyncio.to_thread(build_revision, project, scene_id, spec, base_revision, require_current=True)
    return panel_payload(director_state(project, scene_id))


def car_handover(base: Path, object_id: str) -> float | None:
    """Source frame from which this revision's physics owns the car; None when it stays directed."""
    saved = revision_impacts_path(base)
    track = read_json(saved).get("vehicle_tracks", {}).get(object_id) if saved else None
    return track["at"] if track else None


@mcp.tool(meta={"ui": {"visibility": ["app"]}})
async def apply_low_poly_motion_offset(
    project: Slug, scene_id: Slug, base_revision: Revision, object_id: Slug,
    start_frame: Annotated[float, Field(ge=1, le=1800, allow_inf_nan=False)],
    end_frame: Annotated[float, Field(ge=1, le=1800, allow_inf_nan=False)],
    offset: OffsetXY,
) -> dict:
    """Corrige a posição XY de um objeto entre dois quadros de TELA (pode ser fracionário numa pausa) e o devolve ao
    percurso original depois do fim. Os quadros viram quadros-fonte no relógio da cena. Mesmo intervalo substitui o
    ajuste; intervalo que cruza outro é recusado; offset [0, 0] no mesmo intervalo remove o ajuste.
    Só vale para os ids de motion_editable_ids do estado. Uma base desatualizada dá conflito."""
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise ValueError("A cena recebeu outra revisão. Atualize o painel antes de ajustar o movimento.")
    data = read_json(base / "scene.json")
    scene = SceneSpec.model_validate(data)
    if object_id not in {obj.id for obj in scene.objects}:
        raise ValueError(f"Objeto inexistente nesta revisão: {object_id}.")
    if reason := motion_edit_blockers(scene).get(object_id):
        raise ValueError(f"Este objeto não aceita ajuste de movimento: {reason}")
    start, end = source_interval(start_frame, end_frame, scene.animation)
    existing = [dict(item) for item in (data.get("motion_offsets") or {}).get(object_id, [])]
    same = next((index for index, item in enumerate(existing)
                 if item["start_frame"] == start and item["end_frame"] == end), None)
    crossing = [item for index, item in enumerate(existing)
                if index != same and item["start_frame"] < end and start < item["end_frame"]]
    if crossing:
        other = crossing[0]
        raise ValueError(
            f"O trecho {start:g}–{end:g} (quadros-fonte) cruza um ajuste existente de {other['start_frame']:g} a "
            f"{other['end_frame']:g}. Use exatamente o mesmo intervalo para substituí-lo, ou escolha um trecho livre.")
    updated = [item for index, item in enumerate(existing) if index != same]
    if list(offset) != [0, 0]:
        updated.append(MotionOffset(start_frame=start, end_frame=end, offset=offset).model_dump(mode="json"))
    updated.sort(key=lambda item: item["start_frame"])
    if updated != existing:
        # A new value that starts once physics owns the car would never show. Removing one, and edits that start
        # earlier (they may move the impact itself), stay allowed.
        handover = car_handover(base, object_id)
        if list(offset) != [0, 0] and handover is not None and start > handover - 1e-9:
            raise Refusal("Comece o ajuste antes do impacto; depois dele o carro é simulado.")
        offsets = {key: value for key, value in (data.get("motion_offsets") or {}).items() if key != object_id}
        if updated:
            offsets[object_id] = updated
        data["motion_offsets"] = offsets
        await asyncio.to_thread(build_revision, project, scene_id, SceneSpec.model_validate(data), base_revision,
                                require_current=True)
    return panel_payload(director_state(project, scene_id))


def pose_event_draft(project: str, scene_id: str, base_revision: str, object_id: str, frame: float,
                     location: Position, rotation_z: float) -> tuple[SceneSpec, float, bool]:
    """The scene as it would be with this pose event, its source instant, and whether anything changed."""
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise ValueError("A cena recebeu outra revisão. Atualize o painel antes de editar a pose.")
    data = read_json(base / "scene.json")
    scene = SceneSpec.model_validate(data)
    if object_id not in {obj.id for obj in scene.objects}:
        raise ValueError(f"Objeto inexistente nesta revisão: {object_id}.")
    if reason := pose_edit_blockers(scene).get(object_id):
        raise ValueError(f"Este objeto não aceita evento de pose: {reason}")
    at = source_instant(frame, scene.animation)
    existing = [dict(item) for item in (data.get("pose_events") or {}).get(object_id, [])]
    event = PoseEvent(at=at, location=location, rotation_z=rotation_z).model_dump(mode="json")
    updated = sorted([item for item in existing if item["at"] != at] + [event], key=lambda item: item["at"])
    changed = updated != existing
    if changed:
        data["pose_events"] = {**(data.get("pose_events") or {}), object_id: updated}
    return validated_scene(data), at, changed


@mcp.tool(meta={"ui": {"visibility": ["app"]}})
async def apply_low_poly_pose_event(
    project: Slug, scene_id: Slug, base_revision: Revision, object_id: Slug,
    frame: Annotated[float, Field(ge=1, le=1800, allow_inf_nan=False)], location: Position, rotation_z: Angle,
) -> dict:
    """Grava a pose absoluta de uma peça estática a partir de um quadro de TELA (fracionário numa pausa), em
    quadros-fonte. Antes do quadro a peça fica onde estava; no mesmo quadro-fonte o evento é substituído.
    Só vale para os ids de pose_editable_ids do estado. Uma base desatualizada dá conflito."""
    spec, _, changed = pose_event_draft(project, scene_id, base_revision, object_id, frame, location, rotation_z)
    if changed:
        await asyncio.to_thread(build_revision, project, scene_id, spec, base_revision, require_current=True)
    return panel_payload(director_state(project, scene_id))


@mcp.tool(meta={"ui": {"visibility": ["app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
async def rehearse_low_poly_pose_event(
    project: Slug, scene_id: Slug, base_revision: Revision, object_id: Slug,
    frame: Annotated[float, Field(ge=1, le=1800, allow_inf_nan=False)], location: Position, rotation_z: Angle,
) -> dict:
    """Ensaia o evento de pose sem criar uma revisão. Devolve a cena rascunho, o quadro-fonte, as poses simuladas
    quando aplicáveis e a conferência por quadro com volumes aproximados."""
    spec, at, _ = await asyncio.to_thread(pose_event_draft, project, scene_id, base_revision, object_id, frame, location, rotation_z)
    scene = spec.model_dump(mode="json")
    impacts = await asyncio.to_thread(simulate_impacts, scene)
    contacts = await asyncio.to_thread(draft_contact_report, scene, 0, impacts)
    payload = {"scene": scene, "at": at, "contacts": contacts}
    if impacts:  # the key exists only when there are tracks, so a scene without impacts keeps the three-key payload
        payload["impact_poses"] = impacts
    return payload


RedirectFrame = Annotated[float, Field(ge=1, le=1800, allow_inf_nan=False)]
RedirectPoints = Annotated[list[GroundPosition], Field(min_length=1, max_length=128)]


def route_redirect_draft(project: str, scene_id: str, base_revision: str, object_id: str,
                         frame: float, points: list[GroundPosition]) -> SceneSpec:
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise Refusal("A cena recebeu outra revisão. Atualize o painel antes de redirecionar o carro.")
    scene = SceneSpec.model_validate(read_json(base / "scene.json"))
    if object_id not in {obj.id for obj in scene.objects}:
        raise Refusal(f"Objeto inexistente nesta revisão: {object_id}.")
    if reason := redirect_blockers(scene).get(object_id):
        raise Refusal(f"Este objeto não aceita redirecionamento: {reason}")
    event = RouteRedirect(at=source_instant(frame, scene.animation),
                          end=source_instant(scene.animation.frames, scene.animation), points=points)
    handover = car_handover(base, object_id)
    if handover is not None and event.at > handover - 1e-9:
        raise Refusal("Escolha um quadro antes do impacto; depois dele o carro é simulado.")
    data = scene.model_dump(mode="json")
    redirects = data.setdefault("route_redirects", {})
    redirects[object_id] = [item for item in redirects.get(object_id, []) if item["at"] < event.at]
    redirects[object_id].append(event.model_dump(mode="json"))
    return validated_scene(data)


@mcp.tool(meta={"ui": {"visibility": ["app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
async def rehearse_low_poly_route_redirect(
    project: Slug, scene_id: Slug, base_revision: Revision, object_id: Slug,
    frame: RedirectFrame, points: RedirectPoints,
) -> dict:
    """Recalcula a continuação do carro e seus impactos no rascunho, sem publicar."""
    spec = await asyncio.to_thread(route_redirect_draft, project, scene_id, base_revision, object_id, frame, points)
    scene = spec.model_dump(mode="json")
    impacts = await asyncio.to_thread(simulate_impacts, scene)
    contacts = await asyncio.to_thread(draft_contact_report, scene, 0, impacts)
    if impacts:
        scene["impact_poses"] = impacts
    return panel_payload({"scene": scene, "contacts": contacts})


@mcp.tool(meta={"ui": {"visibility": ["app"]}})
async def apply_low_poly_route_redirect(
    project: Slug, scene_id: Slug, base_revision: Revision, object_id: Slug,
    frame: RedirectFrame, points: RedirectPoints,
) -> dict:
    """Salva o desvio a partir do quadro de tela, preservando o trecho anterior."""
    spec = await asyncio.to_thread(route_redirect_draft, project, scene_id, base_revision, object_id, frame, points)
    await asyncio.to_thread(build_revision, project, scene_id, spec, base_revision, require_current=True)
    return panel_payload(director_state(project, scene_id))


ObjectSpeedWindows = Annotated[list[SpeedWindow], Field(max_length=OBJECT_SPEED_MAX_WINDOWS)]


def object_speed_draft(project: str, scene_id: str, base_revision: str, object_id: str,
                       windows: list[SpeedWindow]) -> tuple[SceneSpec, bool]:
    """The scene with this complete list of rhythm windows for one object, and whether anything changed. The list is
    canonical (ordered, rounded to 1e-9 as the clock rounds, with the normal rate dropped: normal is the absence of a
    window); an empty list clears the object's rhythm, which is allowed even when the object could not take one now."""
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise Refusal("A cena recebeu outra revisão. Atualize o painel antes de mudar o ritmo do elemento.")
    scene = SceneSpec.model_validate(read_json(base / "scene.json"))
    if object_id not in {obj.id for obj in scene.objects}:
        raise Refusal(f"Objeto inexistente nesta revisão: {object_id}.")
    data = scene.model_dump(mode="json")
    current = data.get("object_speed_windows", {})
    saved = current.get(object_id, [])
    cut = cut_actor(scene, object_path_key(object_id))
    wanted = []
    for item in sorted(windows, key=lambda item: item.start):
        raw = item.model_dump(mode="json")
        if cut and raw in saved:
            wanted.append(raw)  # Preserve inherited precision, even outside this cut.
        elif item.rate != 1:
            wanted.append({"start": round_half_up(item.start, 9), "end": round_half_up(item.end, 9), "rate": item.rate})
    if cut and wanted != saved:
        try:
            start, end = cut_edit_range(scene, object_id, 1, scene.animation.frames, local=False)
        except ValueError as error:
            raise Refusal(str(error)) from error
        changed = [w for w in saved if w not in wanted] + [w for w in wanted if w not in saved]
        if any(w["start"] < start - 1e-9 or w["end"] > end + 1e-9 for w in changed):
            raise Refusal(f"Edite o ritmo de {object_id} entre {start:g} e {end:g} s da fonte original. "
                          "Preserve as janelas que ultrapassam o recorte.")
    if wanted:
        if reason := object_speed_blockers(scene).get(object_id):
            raise Refusal(f"Este objeto não aceita ritmo individual: {reason}")
        if object_id not in scene.object_speed_windows and len(scene.object_speed_windows) >= OBJECT_SPEED_MAX_OBJECTS:
            raise Refusal(f"A cena já tem {OBJECT_SPEED_MAX_OBJECTS} objetos com ritmo individual; limpe um deles antes.")
    others = {key: value for key, value in current.items() if key != object_id}
    if wanted:
        data["object_speed_windows"] = {**others, object_id: wanted}
    elif others:
        data["object_speed_windows"] = others
    else:
        data.pop("object_speed_windows", None)
    return validated_scene(data), current.get(object_id, []) != wanted


@mcp.tool(meta={"ui": {"visibility": ["app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
async def rehearse_low_poly_object_speed(
    project: Slug, scene_id: Slug, base_revision: Revision, object_id: Slug, windows: ObjectSpeedWindows,
) -> dict:
    """Ensaia o ritmo individual de um elemento sem publicar. `windows` é a lista inteira e ordenada daquele objeto, em
    SEGUNDOS-FONTE globais. No recorte dirigido use a fonte original e preserve as janelas externas.
    Devolve a cena e a auditoria de contatos; um contato envolvendo qualquer objeto com
    ritmo individual é recusado com regra, valor e correção."""
    spec, _ = await asyncio.to_thread(object_speed_draft, project, scene_id, base_revision, object_id, windows)
    scene = spec.model_dump(mode="json")
    contacts = await asyncio.to_thread(audit_object_speed, spec, scene)
    return panel_payload({"scene": scene, "contacts": contacts})


@mcp.tool(meta={"ui": {"visibility": ["app"]}})
async def apply_low_poly_object_speed(
    project: Slug, scene_id: Slug, base_revision: Revision, object_id: Slug, windows: ObjectSpeedWindows,
) -> dict:
    """Salva o ritmo individual de um elemento: `windows` é a lista inteira e ordenada daquele objeto, em SEGUNDOS-FONTE
    globais. No recorte dirigido use a fonte original e preserve as janelas externas. A mesma auditoria de contatos
    roda na criação da revisão. Repetir a lista salva não cria revisão.
    Só vale para os ids de object_speed_editable_ids do estado. Uma base desatualizada dá conflito."""
    spec, changed = await asyncio.to_thread(object_speed_draft, project, scene_id, base_revision, object_id, windows)
    if changed:
        await asyncio.to_thread(build_revision, project, scene_id, spec, base_revision, require_current=True)
    return panel_payload(director_state(project, scene_id))


@mcp.tool(title="Salvar reverso editorial", meta={"ui": {"visibility": ["model", "app"]}})
async def apply_low_poly_editorial_reverse(
    project: Slug, scene_id: Slug, base_revision: Revision, interval: EditorialReverse | None,
) -> dict:
    """Inverte a ordem de um intervalo inclusivo de quadros de tela no monitor e no MP4. null remove a montagem."""
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise Refusal("A cena recebeu outra revisão. Atualize o painel antes de salvar a montagem.")
    spec = validated_scene(read_json(base / "scene.json"))
    if interval != spec.animation.editorial_reverse:
        if interval and spec.choreography:
            raise Refusal("A cena tem coreografia protegida. Aplique o reverso em uma cena sem esse contrato.")
        if interval and not interval.start_frame < interval.end_frame <= spec.animation.frames:
            raise Refusal("A montagem precisa de pelo menos dois quadros dentro do take.")
        spec.animation = spec.animation.model_copy(update={"editorial_reverse": interval})
        await asyncio.to_thread(build_revision, project, scene_id, spec, base_revision, require_current=True)
    return panel_payload(director_state(project, scene_id))


def vehicle_response_draft(project: str, scene_id: str, base_revision: str, enabled: bool) -> tuple[SceneSpec, bool]:
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise Refusal("A cena recebeu outra revisão. Atualize o painel antes de mudar a reação do carro.")
    scene = SceneSpec.model_validate(read_json(base / "scene.json"))
    if enabled and not scene.vehicle_impact_response and (reason := vehicle_response_blocker(scene)):
        raise Refusal(f"Não é possível ligar a reação do carro: {reason}")
    data = scene.model_dump(mode="json")
    if world_configured(scene):  # the flag is derived there: the person's choice is an explicit exception
        data["world_rule_overrides"] = {**scene.world_rule_overrides, "vehicle_impact_response": enabled}
    else:
        data["vehicle_impact_response"] = enabled
    return SceneSpec.model_validate(data), enabled != scene.vehicle_impact_response


@mcp.tool(meta={"ui": {"visibility": ["app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
async def rehearse_low_poly_vehicle_response(
    project: Slug, scene_id: Slug, base_revision: Revision, enabled: Annotated[bool, Field(strict=True)],
) -> dict:
    """Ensaia a cena com a reação física do carro ligada ou desligada, sem publicar."""
    spec, _ = await asyncio.to_thread(vehicle_response_draft, project, scene_id, base_revision, enabled)
    scene = spec.model_dump(mode="json")
    impacts = await asyncio.to_thread(simulate_impacts, scene)
    contacts = await asyncio.to_thread(draft_contact_report, scene, 0, impacts)
    if impacts:
        scene["impact_poses"] = impacts
    return panel_payload({"scene": scene, "contacts": contacts})


@mcp.tool(meta={"ui": {"visibility": ["app"]}})
async def apply_low_poly_vehicle_response(
    project: Slug, scene_id: Slug, base_revision: Revision, enabled: Annotated[bool, Field(strict=True)],
) -> dict:
    """Salva se o carro reage fisicamente ao contato. Repetir o valor atual não cria revisão."""
    spec, changed = await asyncio.to_thread(vehicle_response_draft, project, scene_id, base_revision, enabled)
    if changed:
        await asyncio.to_thread(build_revision, project, scene_id, spec, base_revision, require_current=True)
    return panel_payload(director_state(project, scene_id))


def world_profile_draft(project: str, scene_id: str, base_revision: str, profile: str,
                        overrides: dict) -> tuple[SceneSpec, SceneSpec]:
    """The scene with this profile and these exceptions, and the scene it came from. The stored flag is set to what they
    resolve to, so choosing the studio with no exception turns a historical flag off."""
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise Refusal("A cena recebeu outra revisão. Atualize o painel antes de mudar o perfil do mundo.")
    scene = SceneSpec.model_validate(read_json(base / "scene.json"))
    if profile == "realistic" and scene.object_speed_windows:
        raise Refusal(realistic_speed_rule(scene.object_speed_windows))  # the revision stays as it is
    if overrides.get("vehicle_impact_response") and not scene.vehicle_impact_response and (reason := vehicle_response_blocker(scene)):
        raise Refusal(f"Não é possível ligar a reação do carro: {reason}")
    data = scene.model_dump(mode="json")
    data.update(world_profile=profile, world_rule_overrides=dict(overrides),
                vehicle_impact_response=overrides.get("vehicle_impact_response", PROFILE_VEHICLE_RESPONSE[profile]))
    return validated_scene(data), scene


@mcp.tool(meta={"ui": {"visibility": ["app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
async def rehearse_low_poly_world_profile(
    project: Slug, scene_id: Slug, base_revision: Revision, profile: WorldProfile,
    overrides: WorldRuleOverrides | None = None,
) -> dict:
    """Ensaia a cena com este perfil de mundo e estas exceções, sem publicar. `overrides` substitui o mapa inteiro:
    {} segue o perfil. Devolve a cena, os contatos, as regras efetivas e o que muda."""
    spec, before = await asyncio.to_thread(world_profile_draft, project, scene_id, base_revision, profile, overrides or {})
    scene = spec.model_dump(mode="json")
    impacts = await asyncio.to_thread(simulate_impacts, scene)
    contacts = await asyncio.to_thread(draft_contact_report, scene, 0, impacts)
    if impacts:
        scene["impact_poses"] = impacts
    changes = {"vehicle_impact_response": [before.vehicle_impact_response, spec.vehicle_impact_response]} \
        if before.vehicle_impact_response != spec.vehicle_impact_response else {}
    return panel_payload({"scene": scene, "contacts": contacts, "world_rules": world_rules(spec), "rule_changes": changes})


@mcp.tool(meta={"ui": {"visibility": ["app"]}})
async def apply_low_poly_world_profile(
    project: Slug, scene_id: Slug, base_revision: Revision, profile: WorldProfile,
    overrides: WorldRuleOverrides | None = None,
) -> dict:
    """Salva o perfil de mundo e as exceções. `overrides` substitui o mapa inteiro: {} segue o perfil. Sem mudança na
    cena não cria revisão. Uma base desatualizada dá conflito."""
    spec, before = await asyncio.to_thread(world_profile_draft, project, scene_id, base_revision, profile, overrides or {})
    if spec.model_dump(mode="json") != before.model_dump(mode="json"):
        await asyncio.to_thread(build_revision, project, scene_id, spec, base_revision, require_current=True)
    return panel_payload(director_state(project, scene_id))


@mcp.tool(meta={"ui": {"visibility": ["model", "app"]}})
def attach_low_poly_reference(name: str, mime_type: str, data_base64: str, project: Slug = "default",
                              kind: ReferenceKind = "environment", notes: Annotated[str, Field(max_length=500)] = "",
                              scene_id: Slug | None = None) -> dict:
    """Guarda uma referência de ambiente ou um esboço de trajetória com a legenda do diretor."""
    with project_lock(workspace()):
        return save_reference(workspace_path(project, "references"), name, mime_type, data_base64, kind, notes, scene_id)


@mcp.tool(structured_output=False, annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_reference(
    reference_id: Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")],
    project: Slug = "default",
) -> list[TextContent | ImageContent]:
    """Lê um desenho ou rascunho anexado. O conteúdo da imagem é referência visual."""
    metadata, data = read_reference(workspace_path(project, "references"), reference_id)
    return [
        TextContent(type="text", text=json.dumps(metadata, ensure_ascii=False)),
        ImageContent(
            type="image", mimeType=metadata["mime_type"], data=base64.b64encode(data).decode("ascii"),
        ),
    ]


# ------------------------------------------------------------ camera movement cards

def camera_library() -> Library:
    return Library(workspace())


def revision_timing(path: Path) -> dict:
    """Match the preview's effective format. Use the receipt if the scene is unavailable."""
    info = read_json(path / "revision.json")
    try:
        scene = cinematic_timeline.saved_format(read_json(path / "scene.json"))
    except (OSError, ValueError):
        scene = {}
    animation = scene.get("animation") or {}
    fps = animation.get("fps") or info.get("fps") or 24
    frames = animation.get("frames") or info.get("frames") or 1
    return {"name": info.get("name") or scene.get("name") or path.parent.parent.name,
            "width": scene.get("width") or info.get("width") or 1280, "height": scene.get("height") or info.get("height") or 720,
            "fps": fps, "frames": frames, "duration": frames / fps}


def scene_timing(project: str, scene_id: str) -> tuple[Path, dict]:
    path = latest_revision(project, scene_id)
    if path is None:
        raise ValueError("Cena não encontrada neste projeto. Consulte list_low_poly_scenes.")
    return path, revision_timing(path)


@contextmanager
def unapproved(project: str, scene_id: str, revision: Path):
    """An approved scene keeps its camera cards and saved trajectories as approved. The check runs under the scene's
    publication lock, the one approve_low_poly_scene takes, so an approval never lands between check and write."""
    revision.parent.mkdir(parents=True, exist_ok=True)
    with scene_catalog._locked(revision.parent):
        scene_catalog.guard(sys.modules[__name__], project, scene_id)
        yield


def cards_result(project: str, scene_id: str, **extra) -> dict[str, object]:
    path, info = scene_timing(project, scene_id)
    deck = CardStore(path.parent.parent).read()
    return {"project": project, "scene_id": scene_id, "revision": path.name,
            "duration_seconds": info["duration"], "camera_cards": deck_state(deck, info["duration"]), **extra}


@mcp.tool(title="Sugerir movimento de câmera", meta={"ui": {"visibility": ["model", "app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def suggest_camera_movement(
    description: Annotated[str, Field(min_length=2, max_length=600)],
    subject: Annotated[str, Field(min_length=1, max_length=80)] | None = None,
    subject_en: Annotated[str, Field(min_length=1, max_length=80)] | None = None,
    language: Language = "pt",
    start: Seconds | None = None, end: Seconds | None = None,
    with_secondary: bool | None = None,
    limit: Annotated[int, Field(ge=1, le=6, strict=True)] = 3,
) -> dict[str, object]:
    """Procura na biblioteca o movimento que traduz a descrição do diretor e escreve a linha do prompt.
    Passe o sujeito com artigo (“o motoqueiro”) para concordar o texto. Em language=en, informe subject_en.
    with_secondary=false impede a segunda câmera sugerida; true ou omitido a aceita quando a biblioteca combina.
    Só consulta: para pôr no prompt, adicione o card escolhido com add_camera_card.
    """
    seconds = end - start if start is not None and end is not None and end > start else None
    result = suggest(camera_library(), description, subject=subject, subject_en=subject_en, language=language,
                     seconds=seconds, limit=limit, with_secondary=with_secondary)
    if start is not None and end is not None:
        result["interval"] = {"start": start, "end": end}
    return result


@mcp.tool(title="Biblioteca de movimentos de câmera", annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def list_camera_movements(category: Annotated[str, Field(max_length=40)] | None = None) -> dict[str, object]:
    """Lista os movimentos da biblioteca (guia inicial e entradas do diretor) e as regras de movimento."""
    library = camera_library()
    moves, rules, usage = library.load()
    entries = [{"id": m.id, "name": m.name, "category": m.category, "what": m.what, "use_when": m.use_when,
                "start_frame": m.start_frame, "lenses": m.lenses, "source": m.source.get("kind"), "uses": usage.get(m.id, 0)}
               for m in moves.values() if not category or m.category == category]
    result = {"moves": entries, "categories": sorted({m.category for m in moves.values()}), "rules": rules}
    if library.skipped:
        result["ignored_moves"] = library.skipped
        result["note"] = "Entradas salvas com template inválido foram ignoradas; salve-as de novo com save_camera_movement."
    return result


@mcp.tool(title="Salvar movimento na biblioteca")
def save_camera_movement(move: Move) -> dict[str, object]:
    """Guarda um movimento do diretor na biblioteca, que cresce com o uso. Um id existente é substituído pela
    versão do diretor. Use prompt_pt com {subject}, {de_subject} ou {a_subject} e {lens}; liste palavras-chave
    em keywords (sufixo * aceita variações, como persegu*). Salve só com a autorização do diretor."""
    return {"saved": camera_library().save(move)}


@mcp.tool(title="Ler cards de câmera", meta={"ui": {"visibility": ["model", "app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_camera_cards(scene_id: Slug, project: Slug = "default") -> dict[str, object]:
    """Lista os cards de movimento da cena, com intervalo, texto e se estão incluídos no prompt."""
    return cards_result(project, scene_id)


@mcp.tool(title="Adicionar card de câmera", meta={"ui": {"visibility": ["model", "app"]}})
def add_camera_card(
    scene_id: Slug, text: CardText, start: Seconds, end: Seconds, project: Slug = "default",
    enabled: bool = True, move_id: MoveId | None = None, secondary_move_id: MoveId | None = None,
    base_version: Annotated[int, Field(ge=0)] | None = None,
) -> dict[str, object]:
    """Adiciona ao prompt um card de movimento no intervalo em segundos do vídeo final.
    Informe move_id e secondary_move_id quando o texto veio de suggest_camera_movement."""
    path, info = scene_timing(project, scene_id)
    with unapproved(project, scene_id, path):
        deck, card = CardStore(path.parent.parent).add(
            text=text, start=start, end=end, duration=info["duration"], enabled=enabled,
            move_id=move_id, secondary_move_id=secondary_move_id, base_version=base_version)
    camera_library().record_use(move_id, secondary_move_id)
    return cards_result(project, scene_id, card=card.model_dump(mode="json"))


@mcp.tool(title="Editar card de câmera", meta={"ui": {"visibility": ["model", "app"]}})
def update_camera_card(
    scene_id: Slug, card_id: CardId, project: Slug = "default",
    text: CardText | None = None, start: Seconds | None = None, end: Seconds | None = None,
    enabled: bool | None = None, base_version: Annotated[int, Field(ge=0)] | None = None,
) -> dict[str, object]:
    """Altera texto, intervalo ou inclusão no prompt (enabled) de um card. Campos omitidos continuam iguais."""
    path, info = scene_timing(project, scene_id)
    with unapproved(project, scene_id, path):
        deck, card = CardStore(path.parent.parent).update(
            card_id, duration=info["duration"], base_version=base_version,
            text=text, start=start, end=end, enabled=enabled)
    return cards_result(project, scene_id, card=card.model_dump(mode="json"))


@mcp.tool(title="Retirar card de câmera", meta={"ui": {"visibility": ["model", "app"]}})
def remove_camera_card(
    scene_id: Slug, card_id: CardId, project: Slug = "default",
    base_version: Annotated[int, Field(ge=0)] | None = None,
) -> dict[str, object]:
    """Retira um card da cena. Para só tirá-lo do prompt e mantê-lo à mão, use update_camera_card com enabled=false."""
    path, _ = scene_timing(project, scene_id)
    with unapproved(project, scene_id, path):
        CardStore(path.parent.parent).remove(card_id, base_version=base_version)
    return cards_result(project, scene_id, removed=card_id)


def impact_lines(tracks: dict, animation: Animation | None = None) -> list[str]:
    """One line per simulated impact, in source-frame order. A body that moved without being hit has no line."""
    hits = sorted((segment["impact_at"], object_id, segment.get("car_id") or "carro")
                  for object_id, segments in tracks.items() for segment in segments if segment.get("impact_at") is not None)
    return [f"- Impacto simulado · quadro-fonte {frame:g}{video_time_note(frame, animation)} · {car} → {object_id}"
            for frame, object_id, car in hits]


def car_pose_at(track: dict, source: float, fps: float) -> dict:
    """A car's physical pose at a source frame, sampled exactly like the monitor (web/scene.js sampleImpactTrack): the
    tick is clamped to the last sample, position is interpolated linearly and rotation by slerp. A track that runs past
    the take (or stops short of it) therefore gives the pose of the last visible frame, never of its last sample.

    Coordinates are the scene's: x, y on the ground, z up (the sidecar stores three.js axes: x, y up, z = -y)."""
    poses, hz = track["poses"], track["hz"]
    tick = min(max((source - track["at"]) * hz / fps, 0), len(poses) - 1)
    index = math.floor(tick)
    after_index = min(index + 1, len(poses) - 1)
    fraction = tick - index
    before, after = poses[index], poses[after_index]
    x, up, z = (a + (b - a) * fraction for a, b in zip(before[:3], after[:3]))
    a, b = before[3:], after[3:]
    cosine = sum(u * v for u, v in zip(a, b))
    if cosine < 0:
        b, cosine = [-v for v in b], -cosine
    if cosine >= 1 - 1e-12:
        qx, qy, qz, qw = a
    else:
        half = math.acos(cosine)
        weights = (math.sin((1 - fraction) * half), math.sin(fraction * half))
        qx, qy, qz, qw = (weights[0] * u + weights[1] * v for u, v in zip(a, b))
        norm = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw)
        qx, qy, qz, qw = qx / norm, qy / norm, qz / norm, qw / norm
    # Columns of the rotation matrix: the car's forward (+x) and up (+y) axes in world space.
    forward = (1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy + qz * qw), 2 * (qx * qz - qy * qw))
    up_y = 1 - 2 * (qx * qx + qz * qz)
    back = max(0, after_index - 24)  # speed over the last 0.1 s of samples: a resting body jitters at the millimetre
    span = (after_index - back) / hz
    speed = math.dist(poses[back][:3], poses[after_index][:3]) / span if span else 0.0
    return {"position": [x, -z], "height": up, "heading": math.degrees(math.atan2(-forward[2], forward[0])),
            "tilt": math.degrees(math.acos(max(-1.0, min(1.0, up_y)))), "speed": speed}


def final_pose_lines(saved: dict, animation: Animation) -> list[str]:
    """Where each car handed to physics ends the take: the pose of the last visible frame, in source frames."""
    last = source_end(animation)
    final_label = "último quadro da cena antes da montagem" if animation.editorial_reverse else "último quadro do vídeo"

    def clean(value: float, digits: int) -> float:
        return round(value, digits) + 0.0  # no "-0.00"

    lines = []
    for car, track in sorted(saved.get("vehicle_tracks", {}).items(), key=lambda item: (item[1]["at"], item[0])):
        pose = car_pose_at(track, last, animation.fps)
        x, y = (clean(v, 2) for v in pose["position"])
        state = "em repouso" if pose["speed"] < 0.1 else f"ainda em movimento a {pose['speed']:.1f} m/s"
        tilt = f", inclinado {pose['tilt']:.0f}°" if pose["tilt"] >= 10 else ""
        lines.append(f"- Pose final · quadro-fonte {last:g} ({final_label}) · {car}: posição [{x:g}, {y:g}], "
                     f"orientação {clean(pose['heading'], 0):g}°{tilt}, {state}.")
    return lines


def physical_routes(path: Path) -> dict[str, float]:
    """Path key of each car this revision hands to physics -> the source frame where it stops following its route."""
    file = revision_impacts_path(path)
    tracks = read_json(file).get("vehicle_tracks", {}) if file else {}
    return {object_path_key(car): track["at"] for car, track in tracks.items()}


def impact_prompt_lines(path: Path) -> list[str]:
    """The impacts baked with this revision, worded for the generative model that will reproduce the take."""
    file = revision_impacts_path(path)
    if not file:
        return []
    saved = read_json(file)
    animation = Animation.model_validate(read_json(path / "scene.json").get("animation", {}))
    lines = impact_lines(saved.get("tracks", {}), animation)
    lines.extend(f"- Colisão simulada · quadro-fonte {event['at']:g}{video_time_note(event['at'], animation)} · {event['a']} e {event['b']}."
                 for event in saved.get("vehicle_collisions", []))
    cars = [f"- Reação do carro · a partir do quadro-fonte {track['at']:g}{video_time_note(track['at'], animation)} · {car}: "
            "deixa o percurso dirigido e segue a "
            "física do contato; não o devolva à rota."
            for car, track in sorted(saved.get("vehicle_tracks", {}).items(), key=lambda item: (item[1]["at"], item[0]))]
    if not lines and not cars:
        return []
    finals = final_pose_lines(saved, animation) if cars else []
    return ["IMPACTOS SIMULADOS",
            "Física de corpo rígido já calculada para a referência 3D: os corpos reagem como nos quadros do vídeo. "
            "Reproduza o contato e o deslocamento do objeto sem corrigi-los, removê-los ou inventar outro resultado.",
            *lines, *cars, *finals]


def prompt_for_revision(project: str, scene_id: str, revision: str) -> tuple[Path, str]:
    path = revision_path(project, scene_id, revision)
    info = revision_timing(path)
    scene_data=read_json(path/"scene.json")
    text = compile_prompt(scene_name=info["name"], revision=revision, width=info["width"], height=info["height"],
                          fps=info["fps"], frames=info["frames"], deck=CardStore(path.parent.parent).read(),
                          video_name=f"{scene_id}-{revision}.mp4",
                          authored_clock=bool(scene_data.get("animation", {}).get("editorial_reverse")))
    if lines := impact_prompt_lines(path):
        text = "\n".join(lines) + "\n" + text
    if scene_data.get("name"):  # a minimal stored scene without a name has no story, and no profile to tell either
        scene = SceneSpec.model_validate(scene_data)
        if lines := world_rule_lines(scene):
            text = "\n".join(lines) + "\n" + text
        text=scene_story_prompt(scene,physical_routes(path))+"\n"+text
    return path, text


def prompt_download(project: str, scene_id: str, revision: str, file: Path) -> dict[str, object]:
    return {"uri": f"low-poly://exports/{project}/{scene_id}/{revision}/prompt.txt",
            "name": f"{scene_id}-{revision}-prompt.txt", "mimeType": "text/plain", "size": file.stat().st_size}


@mcp.tool(title="Gerar prompt.txt", meta={"ui": {"visibility": ["model", "app"]}})
def export_camera_prompt(scene_id: Slug, revision: Revision, project: Slug = "default") -> dict[str, object]:
    """Grava o prompt.txt com roteiro, aparência, continuidade, acontecimentos e cards incluídos, sem renderizar vídeo."""
    path, text = prompt_for_revision(project, scene_id, revision)
    folder = path / "video" if revision_file_exists(path / "video" / "scene.mp4") else path
    file = write_prompt(folder, text)
    return {**describe_revision(path), "prompt_text": text, "prompt_download": prompt_download(project, scene_id, revision, file)}


@mcp.resource(
    "low-poly://exports/{project}/{scene_id}/{revision}/prompt.txt",
    name="low-poly-camera-prompt", mime_type="text/plain",
)
def read_camera_prompt(project: Slug, scene_id: Slug, revision: Revision) -> str:
    """Entrega o prompt.txt já gerado da revisão indicada."""
    project = TypeAdapter(Slug).validate_python(project)
    scene_id = TypeAdapter(Slug).validate_python(scene_id)
    revision = TypeAdapter(Revision).validate_python(revision)
    path = revision_path(project, scene_id, revision)
    for file in (path / "video" / "prompt.txt", path / "prompt.txt"):
        if file.is_file():
            return file.read_text(encoding="utf-8")
        if found := stored_file_info(file):
            return stored_file(*found).decode("utf-8")
    raise ValueError("O prompt.txt desta revisão ainda não foi gerado.")


# ------------------------------------------------------------ contact check

ContactClearance = Annotated[float, Field(ge=0, le=5)]


def contact_report(path: Path, clearance: float) -> dict[str, object]:
    # Read-only analysis; it calls Node directly so it never counts as a render.
    physics = revision_physics_path(path)
    impacts = revision_impacts_path(path)
    names = ["scene.json", *([physics.name] if physics else []), *([impacts.name] if impacts else [])]
    with revision_inputs(path, *names) as source:
        edited = bool(read_json(source / "scene.json").get("animation", {}).get("editorial_reverse"))
        physics_args = [*(["--physics", str(source / physics.name)] if physics else []),
                        *(["--impacts", str(source / impacts.name)] if impacts else [])]
        report = json.loads(node_script("check-contacts.mjs", "--spec", str(source / "scene.json"),
                                       "--clearance", str(clearance), *physics_args, timeout=180))
    result = contact_summary(report, clearance)
    if edited:
        result["time_axis"] = "scene_before_editing"
        if result["summary"]:
            notice = "Os tempos de contato abaixo seguem a ordem da cena, antes do reverso editorial."
            if (result.get("body_interaction") or {}).get("motion_review"):
                notice += " motion_review usa os quadros de tela após a montagem."
            result["summary"].insert(0, notice)
    return result


def draft_contact_report(scene: dict, clearance: float, impacts: dict | None = None) -> dict[str, object]:
    """The same check and the same wording for a draft scene that was never published."""
    with tempfile.TemporaryDirectory(prefix="low-poly-draft-") as temporary:
        spec = Path(temporary) / "scene.json"
        if scene.get("body_interaction") and not scene["body_interaction"].get("track"):
            scene = bake_pair(validated_scene(scene), spec).model_dump(mode="json")
        spec.write_text(json.dumps(scene, ensure_ascii=False), encoding="utf-8")
        extra = []
        if impacts:
            (Path(temporary) / "impact-poses.json").write_text(json.dumps(impacts, ensure_ascii=False), encoding="utf-8")
            extra = ["--impacts", str(Path(temporary) / "impact-poses.json")]
        report = json.loads(node_script("check-contacts.mjs", "--spec", str(spec), "--clearance", str(clearance), *extra, timeout=180))
    return contact_summary(report, clearance)


def sec(value: float) -> str:
    return f"{value:.2f}".replace(".", ",") + " s"


def frame_number(value: float) -> str:
    return f"{value:.3f}".rstrip("0").rstrip(".").replace(".", ",")


def local_clock_refusal(spec: SceneSpec, hits: list[dict]) -> Refusal:
    """What the person needs to fix a contact that involves an object with a clock of its own: the rule, the value, the way out."""
    local = spec.object_speed_windows

    def effect(window) -> str:
        return "parada total" if window.rate == 0 else f"{window.rate:g}× a velocidade"

    lines = []
    for hit in hits[:3]:
        target = hit["a"] if hit["a"] in local else hit["b"]
        other = hit["b"] if target == hit["a"] else hit["a"]
        windows = "; ".join(f"{effect(w)} de {w.start:g} a {w.end:g} s" for w in local[target])
        when = (f"de {sec(hit['start_seconds'])} a {sec(hit['end_seconds'])} (quadros {hit['start_frame']}–{hit['end_frame']})"
                if "start_seconds" in hit else f"entre os quadros de tela {hit['start_frame']} e {hit['end_frame']} "
                f"(tela {frame_number(hit['screen_frame'])}, fonte {frame_number(hit['source_frame'])})")
        lines.append(f"{target} (ritmo individual: {windows} do tempo-fonte global) encosta em {other} {when}.")
    more = f" Mais {len(hits) - 3} contato(s) do mesmo tipo." if len(hits) > 3 else ""
    return Refusal(
        "Contato recusado: " + " ".join(lines) + more + " Regra: o ritmo individual vale para trajetórias sem contato entre "
        "objetos; o motor usa um único relógio para colisões, e a prova é a cobertura da auditoria de contatos. "
        "Correção: mude as janelas do ritmo ou o percurso de um dos dois para que não se toquem, ou remova o ritmo "
        "deste objeto (windows = []).")


def audit_object_speed(spec: SceneSpec, scene: dict | None = None) -> dict[str, object]:
    """The contact audit for a scene with individual rhythm, over every object that has a clock of its own, not only the
    one just edited. Possible contacts refuse; near misses never do. Returns the report the panel shows."""
    report = draft_contact_report(scene or spec.model_dump(mode="json"), 0)
    local = set(spec.object_speed_windows)
    hits = [item for key in ("contacts", "between_frames") for item in report[key] if item["a"] in local or item["b"] in local]
    if hits:
        raise local_clock_refusal(spec, hits)
    return report


def contact_summary(report: dict, clearance: float) -> dict[str, object]:
    lines = []
    for contact in report["contacts"]:
        worst = f"; pior em {sec(contact['worst_seconds'])}" if "worst_seconds" in contact else ""
        lines.append(f"Possível contato entre {contact['a']} e {contact['b']} de {sec(contact['start_seconds'])} a "
                     f"{sec(contact['end_seconds'])} (quadros {contact['start_frame']}–{contact['end_frame']}{worst}).")
    between_frames = report.setdefault("between_frames", [])
    for contact in between_frames:
        lines.append(f"Possível contato entre {contact['a']} e {contact['b']} entre os quadros de tela "
                     f"{contact['start_frame']} e {contact['end_frame']} "
                     f"(tela {frame_number(contact['screen_frame'])}, fonte {frame_number(contact['source_frame'])}).")
    for near in report["near_misses"]:
        lines.append(f"{near['a']} passa a menos de {str(clearance).replace('.', ',')} m de {near['b']} de "
                     f"{sec(near['start_seconds'])} a {sec(near['end_seconds'])}.")
    report["summary"] = lines or ["Nenhum possível contato entre objetos nesta revisão."]
    anchors = report.get("carry_anchors")
    if anchors:
        report["summary"].append(
            f"Âncoras do transporte: mão {anchors['hand_error_m'] * 1000:.1f} mm, "
            f"apoio {anchors['support_error_m'] * 1000:.1f} mm de desvio máximo."
        )
    palms = report.get("soft_contact")
    palms_ok = not palms or ((palms["contact_frames"] > 0 or palms.get("contact_expected") is False) and palms["max_palm_gap_m"] <= .005
                             and palms["max_palm_lateral_offset_m"] <= .005 and palms["max_axial_overlap_m"] <= .002)
    if palms and (step := palms.get("recovery")):
        palms_ok = palms_ok and step["max_error_m"] <= .002
        report["summary"].append(
            f"Recuperação em {step['frames']} quadros. Recuo de até {100*step['max_back_m']:.1f} cm. "
            f"Erro máximo dos pés de {1000*step['max_error_m']:.2f} mm.")
    if palms and (response := palms.get("articulated")):
        palms_ok = palms_ok and not response["missed_frames"]
        if response.get("unresolved"):
            palms_ok = False
            report["summary"].append("Recuo bilateral além do alcance. Aproxime os atores ou reduza a pressão.")
        if "impulse_x_ns" in response:
            a, b = response["impulse_x_ns"]
            report["summary"].append(f"Impulso bilateral estimado em X de {a:.2f} e {b:.2f} N·s na ordem dos atores.")
        if response.get("incomplete_frames"):
            palms_ok = False
            report["summary"].append(f"Apoio incompleto das palmas em {response['incomplete_frames']} quadros.")
        if response.get("limited_frames"):
            report["summary"].append(f"Giro dos cotovelos suavizado em {response['limited_frames']} quadros de contato.")
        left, right = response["max_displacement_m"]
        report["summary"].append(
            f"Apoio articulado com força estimada de até {response['peak_force_n']:.2f} N. "
            f"Deslocamentos máximos de {left*1000:.2f} e {right*1000:.2f} mm. "
            f"Alvo fora de alcance em {response['missed_frames']} quadros.")
        if balance := response.get("balance"):
            palms_ok = palms_ok and not balance["outside_frames"]
            report["summary"].append(
                f"Pressão estimada fora da base em {balance['outside_frames']} quadros de contato.")
            for actor_id, stats in balance["actors"].items():
                l_share, r_share = stats["peak_share"]
                report["summary"].append(
                    f"{actor_id} teve margem mínima de {stats['min_margin_m']*1000:.1f} mm "
                    f"e picos de carga de {l_share:.1%} no pé esquerdo e {r_share:.1%} no direito.")
        if "peak_tilt_rad" in response:
            report["summary"].append(
                f"Inclinação máxima do tronco de {math.degrees(response['peak_tilt_rad']):.2f}°. "
                f"Recuo limitado pelo alcance em {response['reach_limited_frames']} quadros.")
    if palms:
        report["summary"].append(
            f"Palmas dirigidas: {palms['contact_frames']} quadros na fase de contato, "
            f"folga {palms['max_palm_gap_m'] * 1000:.2f} mm e desvio lateral "
            f"{palms['max_palm_lateral_offset_m'] * 1000:.2f} mm máximos."
        )
        if not palms_ok:
            report["summary"].append("Contato dirigido fora da tolerância. Confira a duração do toque e aproxime os atores ou ajuste o ponto de contato.")
    if pair := report.get("body_interaction"):
        review = pair.get("motion_review") or {}
        visible_peak = review["episodes"][0]["peak_m"] if review.get("episodes") else 0
        floor_peak = max(max(pair["floor_m"]), pair.get("solver_floor_m", 0), pair.get("entry_floor_m", 0), visible_peak)
        palms_ok = (palms_ok and pair["samples"] > 0 and pair["max_penetration_m"] <= .005
                    and pair.get("max_joint_drift_m", 0) < .002 and floor_peak <= .003)
        report["summary"] = [
            f"Interação de {' e '.join(pair['actors'])} em {pair['samples']} quadros. "
            f"Força máxima de {pair['peak_force_n']:.2f} N. Penetração entre atores de "
            f"{1000*pair['max_penetration_m']:.2f} mm e no piso de {1000*floor_peak:.2f} mm."
        ]
        if pair.get("locomotion"):
            if len(pair["actors"]) == 1:
                report["summary"] = [f"Locomoção de {pair['actors'][0]} em {pair['samples']} quadros. "
                                     f"Penetração máxima no piso de {1000*floor_peak:.2f} mm."]
            elif "solver_peak_force_n" in pair:
                report["summary"][0] = (
                    f"Interação de {' e '.join(pair['actors'])} em {pair['samples']} quadros. "
                    f"Pico por passo de simulação de {pair['solver_peak_force_n']:.2f} N. "
                    f"Maior média por intervalo de amostragem de {pair['peak_force_n']:.2f} N. "
                    f"Penetração entre atores de {1000*pair['max_penetration_m']:.2f} mm "
                    f"e no piso de {1000*floor_peak:.2f} mm.")
            if review:
                if review.get("episodes"):
                    peak = review["episodes"][0]
                    a, b = peak["screen_frames"]
                    count = review["episode_count"]
                    noun = "ocorrência" if count == 1 else "ocorrências"
                    report["summary"].append(
                        f'{count} {noun} acima de 3 mm no trecho percorrido. '
                        f'Maior pico de {peak["peak_m"]*1000:.3f} mm em {peak["id"]} ({peak["part"]}). '
                        f'Confira os quadros de tela {a} e {b} em regions. O pico pode ocorrer entre eles.')
                    review["preview"] = {"tool": "preview_low_poly_scene", "mode": "regions", "frames": [a, b]}
                elif review["coverage"] == "legacy":
                    report["summary"].append("Trilha anterior à auditoria por subpasso. Episódios indisponíveis.")
                elif review["coverage"] != "substeps":
                    report["summary"].append("Sem intervalo físico percorrido para auditar nesta montagem.")
                for runner in review.get("running_sequences", []):
                    for item in runner.get("step_slip", []):
                        step = item["max_step"]
                        side = "esquerdo" if item["foot"] == "L" else "direito"
                        a, b = step["screen_frames"]
                        report["summary"].append(
                            f'{runner["id"]}, pé {side} — maior deslize dinâmico em um passo de '
                            f'{step["distance_m"]*1000:.2f} mm. Pico de velocidade entre os quadros {a} e {b}.')
                        tail = step.get("after_release")
                        if tail and tail["measured_ticks"] and tail.get("screen_frames"):
                            first, last = tail["screen_frames"]
                            report["summary"].append(
                                f'{runner["id"]}, pé {side} — após a última soltura, entre os quadros '
                                f'{first} e {last}, o deslize medido até a decolagem foi de '
                                f'{tail["distance_m"]*1000:.2f} mm.')
                            projection = tail.get("projection")
                            if projection:
                                report["summary"].append(
                                    f'Nesse trecho, a translação do centro de massa do pé projetada no sentido '
                                    f'do deslize contribuiu com {1000*projection["translation_m"]:+.2f} mm '
                                    f'e a rotação com {1000*projection["rotation_m"]:+.2f} mm. '
                                    'Valores negativos indicam compensação.')
                                axes = tail.get("rotation_axes")
                                if axes:
                                    report["summary"].append(
                                        f'Da parcela de rotação, {1000*axes["vertical_m"]:+.2f} mm vieram '
                                        f'do giro em torno do eixo vertical e {1000*axes["horizontal_m"]:+.2f} mm '
                                        'dos giros em torno dos eixos horizontais.')
                                    early = tail.get("first_10ms")
                                    if early:
                                        report["summary"].append(
                                            f'Nos primeiros {early["duration_ms"]:.2f} ms após a soltura, '
                                            f'o deslize medido foi de {1000*early["distance_m"]:.2f} mm. '
                                            f'O giro vertical contribuiu com {1000*early["vertical_m"]:+.2f} mm.')
                                    peak = tail.get("vertical_peak")
                                    if peak and peak.get("screen_frames"):
                                        first, last = peak["screen_frames"]
                                        report["summary"].append(
                                            f'Entre os quadros {first} e {last}, a contribuição do giro vertical '
                                            f'atingiu o maior valor em módulo ({peak["projection_m_s"]:+.2f} m/s). '
                                            f'Nesse instante, a velocidade de deslize foi de {peak["slip_speed_m_s"]:.2f} m/s.')
                        crossing = step.get("first_over_30mm")
                        if crossing and crossing.get("screen_frames"):
                            first, last = crossing["screen_frames"]
                            report["summary"].append(
                                f'{runner["id"]}, pé {side} — nesse passo o deslize acumulado ultrapassou '
                                f'30 mm entre os quadros {first} e {last}, '
                                f'{crossing["since_landing_ms"]:.1f} ms após o pouso.')
            if pair.get("entry_floor_m", 0) > .003:
                report["summary"].append(f"Na entrada da física, o corpo já penetrava {1000*pair['entry_floor_m']:.2f} mm no piso.")
            elif floor_peak > max(pair["floor_m"]):
                report["summary"].append("A simulação registrou um pico maior que o medido na malha exibida.")
            for actor, metrics in pair.get("motion_metrics", {}).items():
                fall = metrics.get("fall") if isinstance(metrics, dict) else None
                if not isinstance(fall, dict) or not fall.get("first_contacts"):
                    continue
                first = fall["first_contacts"][0]
                head = fall.get("head")
                if head and head["seconds"] <= first["seconds"]:
                    palms_ok = False
                    report["summary"].append(f"{actor} — A cabeça esteve entre os primeiros contatos da queda, excluídos os pés.")
            outcomes = {"kneel_incomplete": "O joelho não confirmou apoio sustentado no piso.",
                        "kneel_lost": "O joelho perdeu o apoio no piso.",
                        "kneel_supported": "Apoio do joelho confirmado no piso.",
                        "rise_skipped": "A tentativa de levantar foi dispensada no instante do comando.",
                        "rise_failed": "O ator não conseguiu estabilizar-se em pé.",
                        "rise_complete": "O ator voltou à postura em pé."}
            # Contact tolerances and completion of requested actions are independent.
            pair["motion_outcomes"] = {}
            pending = set()
            for event in pair.get("events", []):
                if event.get("kind") == "rise_waiting":
                    pending.add((event["id"], "rise"))
                if event.get("kind") in ("kneel", "rise"):
                    pending.add((event["id"], event["kind"]))
                if event.get("kind") in outcomes:
                    pending.discard((event["id"], event["kind"].split("_", 1)[0]))
                    action, result = event["kind"].split("_", 1)
                    pair["motion_outcomes"].setdefault(event["id"], {})[action] = result
                    report["summary"].append(f"{event['id']} — {outcomes[event['kind']]}")
            for actor, action in sorted(pending):
                pair["motion_outcomes"].setdefault(actor, {})[action] = "unconfirmed"
                label = "ajoelhar" if action == "kneel" else "levantar"
                report["summary"].append(f"{actor} — O trecho termina sem confirmar a ação de {label}.")
            if pair["motion_outcomes"]:
                pair["motion_complete"] = all(
                    status in {"supported", "complete"}
                    for actions in pair["motion_outcomes"].values() for status in actions.values())
            if "max_stance_slip_m" in pair:
                slip = pair["max_stance_slip_m"]
                palms_ok = palms_ok and slip <= .005
                report["summary"].append(f"Deslocamento máximo do pé em apoio de {1000*slip:.2f} mm (limite de 5 mm).")
            elif "motion_metrics" in pair:
                report["summary"].append("Deslocamento do pé em apoio indisponível nesta simulação.")
            if "max_joint_drift_m" not in pair and "motion_metrics" in pair:
                report["summary"].append("Desvio de articulações indisponível nesta simulação.")
        if review and not pair.get("locomotion"):
            if peaks := review.get("episodes"):
                peak = peaks[0]
                palms_ok = False
                review["preview"] = {"tool": "preview_low_poly_scene", "mode": "regions",
                                     "frames": peak["screen_frames"]}
                report["summary"].append(
                    f"Pico físico no piso de {1000*peak['peak_m']:.3f} mm em {peak['id']}/{peak['part']}, "
                    f"entre os quadros de tela {peak['screen_frames'][0]} e {peak['screen_frames'][1]} (limite de 3 mm)."
                )
            elif review["coverage"] != "substeps":
                report["summary"].append("Sem cobertura de subpassos do piso neste trecho. Confira as poses exibidas.")
        if regions := pair.get("multicontact"):
            palms_ok = palms_ok and not regions["friction_errors"]
            report["summary"].append(
                f"Até {regions['max_active']} contatos simultâneos. Deslizamento em {regions['sliding_frames']} quadros. "
                f"Compressão máxima de {1000*regions['peak_depth_m']:.2f} mm. "
                f"Violações do limite de atrito: {regions['friction_errors']}."
            )
        if "max_joint_drift_m" in pair:
            report["summary"].append(f"Desvio máximo das articulações de {1000*pair['max_joint_drift_m']:.2f} mm (limite de 2 mm).")
        if not palms_ok:
            report["summary"].append("Interação fora da tolerância. Revise a pressão e o apoio.")
    if floor := report.get("floor_contact"):
        palms_ok = palms_ok and floor["max_penetration_m"] <= .003
        report["summary"].append(f"Queda com {floor['samples']} quadros físicos. Penetração máxima no piso de {1000*floor['max_penetration_m']:.2f} mm.")
    report["ok"] = (not (report["contacts"] or between_frames) and palms_ok
                    and (not anchors or max(anchors.values()) <= 0.02))
    report["method"] = ("Caixas aproximadas: a caixa orientada de cada objeto e a caixa alinhada aos eixos precisam se "
                        "sobrepor no mesmo quadro. Formas côncavas, terreno em malha e peças articuladas podem acusar "
                        "contato sem toque real; confira o quadro indicado antes de afirmar.")
    if pair:
        report["method"] = ("Interação corporal por quadro da cena. Trilha conjunta para os dois atores e "
                            "distância residual ao piso por ator. Limites de 5 mm entre corpos e 3 mm no piso.")
    if pair and pair.get("locomotion"):
        report["method"] = ("Poses gravadas no tempo da cena. Limite de 3 mm no piso. "
                            "Na tomada completa, o deslocamento do pé carregado é limitado a 5 mm por apoio.")
    if hz := report.get("between_frames_sample_hz"):
        report["method"] += (f" Entre quadros, as poses são amostradas a até {hz} Hz no tempo-fonte. "
                             "A varredura das caixas estima contato em trechos de translação. "
                             "Use esses eventos como indícios de contato ao longo do movimento.")
    if anchors:
        report["method"] += (" No transporte, interseções do ator com o corpo rígido da caixa ou do apoio exigem "
                             "vértice da malha animada a mais de 2 mm dentro do volume. A alça é uma âncora de pega.")
    return report


@mcp.tool(title="Conferir contatos entre objetos", meta={"ui": {"visibility": ["model", "app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
async def check_low_poly_contacts(
    scene_id: Slug, project: Slug = "default", revision: Revision | None = None, clearance: ContactClearance = 0.3,
) -> dict[str, object]:
    """Aponta possíveis contatos entre objetos na ordem da cena, antes da montagem do MP4.
    contacts lista sobreposições de caixas aproximadas. between_frames lista indícios entre quadros.
    near_misses lista passagens a menos de clearance metros (0 desliga).
    Na locomoção, body_interaction.motion_review informa cobertura, eventos e picos acima de 3 mm
    entre quadros de tela. Confira os dois quadros com preview_low_poly_scene em regions.
    flights exige voo físico e recepção confirmada no pé oposto. running_sequences informa
    a maior sequência alternada e sua velocidade física média. Em cada corredor,
    step_slip conta passos medidos por pé. max_step identifica o de maior deslize
    e screen_frames localiza o pico de velocidade desse passo. first_over_30mm, quando presente,
    situa a primeira passagem acima de 30 mm acumulados no passo. É um marcador para prévia.
    after_release mede o trecho após a última soltura observada no passo. Quando disponível,
    projection reparte essa distância entre translação do centro de massa do pé e rotação
    com sinal no sentido do deslize. rotation_axes detalha a parcela de rotação por eixo
    vertical e eixos horizontais. vertical_peak localiza a maior contribuição em módulo
    do giro vertical para a velocidade de deslize após a soltura e conserva o sinal físico.
    first_10ms mede o início desse trecho em uma janela física completa de cerca de 10 ms.
    Em voos encadeados, preceding_step compara duração e
    velocidade entre decolagens. Quando disponível, speed_change
    separa a variação longitudinal no voo, nos primeiros 20 ms da recepção e até a próxima saída.
    preceding_step.dynamic_slip separa o deslize do pé que pousou na recepção e no resto
    do passo. Cada fase medida aponta o pico de velocidade em screen_frames na passagem atual.
    motion_review.dynamic_slip mede distância e direção por pé em toda a montagem.
    Em ambos, peak_forward_m_s e peak_right_m_s dão as componentes físicas no instante
    do pico, com sinal preservado no reverso. Consulte measured_ticks para verificar
    a cobertura. ok avalia contatos.
    Sem revision, usa a revisão mais recente da cena."""
    path = revision_path(project, scene_id, revision) if revision else latest_revision(project, scene_id)
    if path is None:
        raise ValueError("Cena não encontrada neste projeto. Consulte list_low_poly_scenes.")
    report = await asyncio.to_thread(contact_report, path, clearance)
    return {"project": project, "scene_id": scene_id, "revision": path.name, **report}


# ------------------------------------------------------------ saved trajectories (up to 10 per scene)

def route_key(target: str) -> str:
    """Editor target (camera, camera:<id>, object:<id>) → key in scene.ground_paths."""
    return object_path_key(target.removeprefix("object:")) if target.startswith("object:") else target


def editor_target(target: str) -> str:
    """Canonical target used by the panel; legacy bare object IDs remain readable."""
    if target == "camera" or target.startswith(("camera:", "object:")):
        return target
    return "object:" + target


def entry_data(entry) -> dict[str, object]:
    data = entry.model_dump(mode="json")
    data["target"] = editor_target(data["target"])
    return data


def entry_check(scene: dict, target: str, path: dict | None, clock: dict | None = None) -> dict[str, object]:
    """Whether a saved route still fits the scene: the target exists and its times lie inside the current clock."""
    problems = []
    key = route_key(target)
    cameras = {"camera", *("camera:" + c["id"] for c in scene.get("cameras", []))}
    objects = {object_path_key(o["id"]) for o in scene.get("objects", [])}
    if key not in cameras and key not in objects:
        problems.append("O alvo deste trajeto não existe mais na cena.")
    spec = SceneSpec.model_validate(scene)
    animation = spec.animation
    if any(c.event_move and key == "camera:" + c.id for c in spec.cameras):
        problems.append("Esta câmera já tem movimento dirigido por evento.")
    last = source_frame(animation.frames, animation)
    if actor := cut_actor(spec, key):
        # Library paths are already in original local frames, including inherited
        # anchors either side of the visible cut. Never shift them a second time.
        from scene_spec import local_source_frame
        original = spec.direction.continuation.animation
        # Slowing the actor must not invalidate a route drawn before the pause.
        last = source_end(original)
        last = max(last, round_half_up(local_source_frame(last, original.fps, spec.object_speed_windows.get(actor, ()))))
    if path is not None:
        keys = path["keyframes"]
        if keys[0]["frame"] < 1 - 1e-9 or keys[-1]["frame"] > last + 1e-9:
            problems.append(f"Os tempos do trajeto vão até o quadro-fonte {keys[-1]['frame']:.2f}, "
                            f"mas a cena agora termina no {last:.2f}. Nada foi cortado: ajuste o trajeto ou a duração.")
        if not problems:
            try:
                candidate = {**scene, "ground_paths": {**scene.get("ground_paths", {}), key: path}}
                drop_route_redirects(candidate, key)  # restoring a whole route also clears its detours
                SceneSpec.model_validate(candidate)
            except ValueError as error:
                problems.append(str(error).splitlines()[-1])
    current = {"frames": animation.frames, "fps": animation.fps,
               "speed_windows": [w.model_dump(mode="json") for w in animation.speed_windows]}
    published = scene.get("ground_paths", {}).get(key)
    return {"ok": not problems, "problems": problems, "key": key,
            "clock_changed": clock is not None and clock != current, "current_clock": current,
            "applied": (published == path) if path is not None else (published is None)}


def saved_list(project: str, scene_id: str) -> dict[str, object]:
    latest = latest_revision(project, scene_id)
    if latest is None:
        raise ValueError("Cena não encontrada neste projeto. Consulte list_low_poly_scenes.")
    scene = read_json(latest / "scene.json")
    library = TrajectoryStore(latest.parent.parent).read()
    entries = []
    for entry in library.entries:
        data = entry_data(entry)
        check = entry_check(scene, entry.target, data["path"], data["clock"])
        entries.append({**data, "kind": "autoral" if entry.path is None else entry.path.interpolation,
                        "status": "aplicado" if check["applied"] else "salvo", "check": check})
    return {"project": project, "scene_id": scene_id, "revision": latest.name, "version": library.version,
            "limit": TRAJECTORY_LIMIT, "entries": entries}


@mcp.tool(title="Listar trajetos salvos", meta={"ui": {"visibility": ["model", "app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def list_low_poly_trajectories(scene_id: Slug, project: Slug = "default") -> dict[str, object]:
    """Lista os até 10 trajetos salvos da cena, com alvo, forma, mira e se cada um é o aplicado agora."""
    return saved_list(project, scene_id)


@mcp.tool(title="Salvar trajeto", meta={"ui": {"visibility": ["model", "app"]}})
def save_low_poly_trajectory(
    scene_id: Slug, name: EntryName, target: PathTarget, project: Slug = "default",
    path: GroundPath | None = None, from_scene: bool = False,
    base_version: Annotated[int, Field(ge=0)] | None = None, replace_id: EntryId | None = None,
) -> dict[str, object]:
    """Guarda uma cópia nomeada da rota de um alvo, sem publicar a cena. from_scene=true copia a rota aplicada na
    revisão mais recente, ou a ausência de rota quando o alvo se move só pelos keyframes autorais. Senão, envie path
    (formato de ground_paths). No limite de 10, informe replace_id para substituir um trajeto escolhido pelo diretor."""
    latest = latest_revision(project, scene_id)
    if latest is None:
        raise ValueError("Cena não encontrada neste projeto. Consulte list_low_poly_scenes.")
    scene = read_json(latest / "scene.json")
    key = route_key(target)
    target = editor_target(target)
    if from_scene:
        if path is not None:
            raise ValueError("Use from_scene=true ou envie path, não os dois.")
        stored = scene.get("ground_paths", {}).get(key)
        path = GroundPath.model_validate(stored) if stored is not None else None
    data = path.model_dump(mode="json") if path is not None else None
    check = entry_check(scene, target, data)
    if not check["ok"]:
        raise ValueError(" ".join(check["problems"]))
    animation = SceneSpec.model_validate(scene).animation
    clock = {"frames": animation.frames, "fps": animation.fps,
             "speed_windows": [w.model_dump(mode="json") for w in animation.speed_windows]}
    with unapproved(project, scene_id, latest):
        _, entry = TrajectoryStore(latest.parent.parent).save(
            name=name, target=target, path=path, clock=clock, base_version=base_version, replace_id=replace_id)
    return {**saved_list(project, scene_id), "saved": entry_data(entry)}


@mcp.tool(title="Ler trajeto salvo", meta={"ui": {"visibility": ["model", "app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_saved_trajectory(scene_id: Slug, entry_id: EntryId, project: Slug = "default") -> dict[str, object]:
    """Devolve um trajeto salvo e se ele ainda cabe na cena atual (alvo e tempos), sem publicar nada."""
    latest = latest_revision(project, scene_id)
    if latest is None:
        raise ValueError("Cena não encontrada neste projeto. Consulte list_low_poly_scenes.")
    version, stored = TrajectoryStore(latest.parent.parent).get_with_version(entry_id)
    entry = entry_data(stored)
    entry["library_version"] = version
    return {"project": project, "scene_id": scene_id, "revision": latest.name, "entry": entry,
            "check": entry_check(read_json(latest / "scene.json"), entry["target"], entry["path"], entry["clock"])}


@mcp.tool(title="Voltar a um trajeto salvo", meta={"ui": {"visibility": ["model", "app"]}})
async def restore_low_poly_trajectory(
    scene_id: Slug, entry_id: EntryId, base_revision: Revision,
    expected_library_version: Annotated[int, Field(ge=0)], project: Slug = "default",
) -> dict[str, object]:
    """Publica de novo, exatamente, a rota guardada no trajeto (ou remove a rota, se ele era autoral), protegido
    pela revisão de origem. Passe expected_library_version devolvida por get_low_poly_saved_trajectory; se a entrada
    mudou depois da prévia, a publicação é recusada. Só use quando o diretor pedir para voltar a esse trajeto."""
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise ValueError("A cena recebeu outra revisão. Atualize o painel e confira o percurso antes de aplicar.")
    library_version, entry = TrajectoryStore(base.parent.parent).get_with_version(entry_id)
    if expected_library_version != library_version:
        raise ValueError("Este trajeto salvo mudou desde a prévia. Carregue-o novamente antes de aplicar.")
    data = read_json(base / "scene.json")
    path = entry.path.model_dump(mode="json") if entry.path is not None else None
    check = entry_check(data, entry.target, path)
    if not check["ok"]:
        raise ValueError(" ".join(check["problems"]))
    routes = dict(data.get("ground_paths") or {})
    if path is None:
        routes.pop(check["key"], None)
    else:
        routes[check["key"]] = path
    candidate = {**data, "ground_paths": routes}
    detours = drop_route_redirects(candidate, check["key"])
    if routes == (data.get("ground_paths") or {}) and not detours:
        result = describe_revision(base)
    else:
        spec = SceneSpec.model_validate(candidate)
        result = await asyncio.to_thread(build_revision, project, scene_id, spec, base_revision, require_current=True)
    published = revision_path(project, scene_id, result["revision"])
    return {**result, "scene": scene_with_saved_impacts(published, read_json(published / "scene.json")),
            "restored": entry_data(entry)}


def first_drawn_route(path: Path, key: str) -> tuple[Path, dict] | None:
    """The first route ever drawn for this target on the current lineage: the oldest revision that has it.

    It is read from the revision history, so every project and scene has it, including ones made before this
    existed, and nothing is stored or rewritten to keep it."""
    first, seen = None, set()
    while path.name not in seen:
        seen.add(path.name)
        route = (read_json(path / "scene.json").get("ground_paths") or {}).get(key)
        if route is not None:
            first = (path, route)
        parent = read_json(path / "revision.json").get("parent_revision")
        if not isinstance(parent, str) or not re.fullmatch(r"[0-9a-f]{12}", parent):
            break
        path = path.with_name(parent)
        if path.is_symlink() or not revision_file_exists(path / "revision.json"):
            break
    return first


def revision_clock(path: Path) -> dict[str, object]:
    animation = SceneSpec.model_validate(read_json(path / "scene.json")).animation
    return {"frames": animation.frames, "fps": animation.fps,
            "speed_windows": [w.model_dump(mode="json") for w in animation.speed_windows]}


@mcp.tool(title="Ler trajetória inicial", meta={"ui": {"visibility": ["model", "app"]}},
          annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
def get_low_poly_initial_trajectory(scene_id: Slug, target: str, project: Slug = "default") -> dict[str, object]:
    """Mostra a trajetória inicial de um alvo: a primeira rota desenhada para ele nesta cena, tirada do histórico
    de revisões, e se ela ainda cabe na cena atual. Mostra também o movimento original, sem traço. Não publica."""
    latest = latest_revision(project, scene_id)
    if latest is None:
        raise ValueError("Cena não encontrada neste projeto. Consulte list_low_poly_scenes.")
    data = read_json(latest / "scene.json")
    key = route_key(editor_target(target))
    found = first_drawn_route(latest, key)
    current = (data.get("ground_paths") or {}).get(key)
    initial = None
    if found:
        origin, route = found
        clock = revision_clock(origin)
        initial = {
            "id": origin.name, "name": "Trajetória inicial", "target": editor_target(target), "reset": "initial",
            "revision": origin.name, "created_at": read_json(origin / "revision.json").get("created_at"),
            "path": route, "clock": clock, "check": entry_check(data, key, route, clock), "is_current": current == route,
        }
    return {
        "project": project, "scene_id": scene_id, "revision": latest.name, "target": editor_target(target), "key": key,
        "initial": initial,
        "authored": {"id": "000000000000", "name": "Movimento original, sem traço", "target": editor_target(target),
                     "reset": "authored", "path": None, "check": entry_check(data, key, None), "is_current": current is None},
    }


@mcp.tool(title="Voltar à trajetória inicial", meta={"ui": {"visibility": ["model", "app"]}})
async def reset_low_poly_trajectory(
    scene_id: Slug, target: str, base_revision: Revision,
    to: Literal["initial", "authored"] = "initial",
    expected_initial_revision: Revision | None = None, project: Slug = "default",
) -> dict[str, object]:
    """Volta a trajetória de um alvo ao início, protegido pela revisão de origem. to="initial" republica exatamente
    a primeira rota desenhada para o alvo (veja get_low_poly_initial_trajectory); to="authored" remove o traço e
    devolve o movimento original da cena. Passe expected_initial_revision da prévia: se o histórico mudou, a
    publicação é recusada. Só use quando o diretor pedir para voltar ao início."""
    base = revision_path(project, scene_id, base_revision)
    if latest_revision(project, scene_id) != base:
        raise ValueError("A cena recebeu outra revisão. Atualize o painel e confira o percurso antes de aplicar.")
    data = read_json(base / "scene.json")
    key = route_key(editor_target(target))
    path = None
    origin = None
    if to == "initial":
        found = first_drawn_route(base, key)
        if found is None:
            raise ValueError("Este alvo ainda não teve trajetória desenhada: o movimento atual já é o inicial.")
        origin, path = found
        if expected_initial_revision is not None and expected_initial_revision != origin.name:
            raise ValueError("A trajetória inicial deste alvo mudou desde a prévia. Carregue-a novamente.")
    check = entry_check(data, editor_target(target), path)
    if not check["ok"]:
        raise ValueError(" ".join(check["problems"]))
    routes = dict(data.get("ground_paths") or {})
    if path is None:
        routes.pop(key, None)
    else:
        routes[key] = path
    candidate = {**data, "ground_paths": routes}
    detours = drop_route_redirects(candidate, key)
    if routes == (data.get("ground_paths") or {}) and not detours:
        result = describe_revision(base)
    else:
        spec = SceneSpec.model_validate(candidate)
        result = await asyncio.to_thread(build_revision, project, scene_id, spec, base_revision, require_current=True)
    published = revision_path(project, scene_id, result["revision"])
    return {**result, "scene": scene_with_saved_impacts(published, read_json(published / "scene.json")),
            "reset": {"to": to, "target": editor_target(target), "initial_revision": origin.name if origin else None}}


@mcp.tool(title="Remover trajeto salvo", meta={"ui": {"visibility": ["model", "app"]}})
def remove_low_poly_trajectory(
    scene_id: Slug, entry_id: EntryId, project: Slug = "default", base_version: Annotated[int, Field(ge=0)] | None = None,
) -> dict[str, object]:
    """Remove um trajeto salvo da biblioteca da cena. A cena publicada não muda."""
    latest = latest_revision(project, scene_id)
    if latest is None:
        raise ValueError("Cena não encontrada neste projeto. Consulte list_low_poly_scenes.")
    with unapproved(project, scene_id, latest):
        TrajectoryStore(latest.parent.parent).remove(entry_id, base_version)
    return saved_list(project, scene_id)


DEPTH_NAMES = {"depth_preview": "depth.png", "depth_16": "depth-16.png", "depth_metadata": "depth.json", "depth_video": "depth.mp4"}


def depth_files(path: Path, variant: str) -> dict[str, Path]:
    if not re.fullmatch(r"[0-9a-f]{24}", variant):
        raise ValueError("Identificador de exportação de profundidade inválido.")
    directory = path / "depth" / variant
    if directory != directory.resolve():
        raise ValueError("O caminho de profundidade contém um vínculo simbólico.")
    files = {}
    for key, name in DEPTH_NAMES.items():
        file = directory / name
        if file != file.resolve():
            raise ValueError("O arquivo de profundidade contém um vínculo simbólico.")
        if file.is_file():
            files[key] = file
    return files


def depth_engine_hash(scene: SceneSpec | None = None) -> str:
    files = [APP_DIR / "scripts" / name for name in ("build-preview.mjs", "render-depth.mjs")]
    files += [APP_DIR / "package-lock.json"]
    # Color and depth share this cache key. Do not read optional animation
    # bytes for scenes that use only the original package.
    files += sorted(file for file in (APP_DIR / "web").rglob("*")
                    if file.suffix in {".js", ".glb"} and file.name != "universal-animation-2-pilot.glb")
    if scene and scene.direction and any((getattr(p, "clip", None) or "").startswith("ual2/")
                                        for p in scene.direction.performances):
        files += [APP_DIR / "scripts/ual-pilot.mjs", APP_DIR / "web/assets/ual-pilot.json",
                  APP_DIR / "web/assets/universal-animation-2-pilot.glb"]
    digest = hashlib.sha256()
    for file in files:
        digest.update(str(file.relative_to(APP_DIR)).encode())
        digest.update(file.read_bytes())
    return digest.hexdigest()


def depth_cache_valid(path: Path, variant: str, provenance: dict) -> bool:
    files = depth_files(path, variant)
    try:
        expected = {"depth_preview", "depth_16", "depth_metadata"} | ({"depth_video"} if provenance["video"] else set())
        if not expected <= files.keys():
            return False
        metadata = read_json(files["depth_metadata"])
        if metadata.get("source") != provenance:
            return False
        return all(files[key].stat().st_size > 0 and hashlib.sha256(files[key].read_bytes()).hexdigest() == metadata["file_sha256"][key]
                   for key in expected - {"depth_metadata"})
    except (OSError, json.JSONDecodeError, KeyError, TypeError):
        return False


def render_depth_revision(path: Path, scene: SceneSpec, settings: DepthSettings, video: bool, frame: int, progress_file: Path | None = None) -> dict:
    if type(frame) is not int or not 1 <= frame <= scene.animation.frames:
        raise ValueError("Escolha um quadro existente nesta revisão.")
    if video and frame != 1:
        raise ValueError("Vídeo de profundidade usa a animação inteira e o quadro 1 como prévia. Use video=false para outro quadro.")
    provenance = {"version": "depth-export/1", "scene_sha256": hashlib.sha256(revision_bytes(path / "scene.json")).hexdigest(),
                  "engine_sha256": depth_engine_hash(scene), "settings": settings.model_dump(mode="json"), "video": video, "frame": frame}
    impacts = revision_impacts_path(path)
    if impacts:  # only revisions that have impacts get a new variant; the others keep theirs
        provenance["impacts_sha256"] = hashlib.sha256(revision_bytes(impacts)).hexdigest()
    variant = hashlib.sha256(json.dumps(provenance, sort_keys=True).encode()).hexdigest()[:24]
    physics = revision_physics_path(path, required=True) if scene.physics_drop else None
    destination = path / "depth"
    if destination != destination.resolve():
        raise ValueError("O caminho de profundidade contém um vínculo simbólico.")
    destination.mkdir(parents=True, exist_ok=True)
    expected = {"depth_preview", "depth_16", "depth_metadata"} | ({"depth_video"} if video else set())
    files = depth_files(path, variant)
    if not depth_cache_valid(path, variant, provenance):
        names = ["scene.json", *([physics.name] if physics else []), *([impacts.name] if impacts else [])]
        with (tempfile.TemporaryDirectory(prefix=".depth-", dir=path) as temporary,
              revision_inputs(path, *names) as source):
            stage = Path(temporary)
            # Historical viewers lack depth hooks: rebuild from the immutable specification, never overwrite them.
            physics_args = [*(["--physics", str(source / physics.name)] if physics else []),
                            *(["--impacts", str(source / impacts.name)] if impacts else
                              ["--no-impacts"] if impacts_apply(scene) else [])]
            run_node("build-preview.mjs", "--spec", str(source / "scene.json"), "--out", str(stage), *physics_args, timeout=90)
            output = stage / "render"
            arguments = ["--input", str(stage / "scene.html"), "--out", str(output), "--frame", str(frame),
                         "--near", str(settings.near), "--far", str(settings.far), "--glass", settings.glass]
            arguments.append("--invert" if settings.invert else "--no-invert")
            if video:
                arguments.append("--video")
            if progress_file:
                arguments.extend(["--progress", str(progress_file)])
            run_node("render-depth.mjs", *arguments, timeout=int(os.environ.get("LOW_POLY_RENDER_TIMEOUT_SECONDS", "900")))
            if any(not (output / DEPTH_NAMES[key]).is_file() or not (output / DEPTH_NAMES[key]).stat().st_size for key in expected):
                raise RuntimeError("A captura de profundidade terminou com arquivos faltando.")
            metadata = read_json(output / "depth.json")
            if metadata.get("bit_depth") != 16 or metadata.get("encoding") != "linear-view-z-uint16":
                raise RuntimeError("A captura não confirmou o mapa geométrico de 16 bits.")
            expected_metadata = {**settings.model_dump(mode="json"), "width": scene.width, "height": scene.height, "frame": frame}
            if any(metadata.get(key) != value for key, value in expected_metadata.items()):
                raise RuntimeError("A captura não confirmou a faixa, o quadro e os parâmetros solicitados.")
            header = (output / "depth-16.png").read_bytes()[:26]
            if (header[:8] != b"\x89PNG\r\n\x1a\n" or header[24:] != bytes([16, 0])
                    or int.from_bytes(header[16:20], "big") != scene.width or int.from_bytes(header[20:24], "big") != scene.height):
                raise RuntimeError("O arquivo de dados precisa ser um PNG cinza de 16 bits nas dimensões da cena.")
            metadata["source"] = provenance
            metadata["file_sha256"] = {key: hashlib.sha256((output / DEPTH_NAMES[key]).read_bytes()).hexdigest()
                                       for key in expected - {"depth_metadata"}}
            metadata["inspection"] = "Dados da geometria visível; fidelidade à referência e qualidade da arquitetura exigem inspeção visual."
            write_json(output / "depth.json", metadata)
            lock = os.open(destination, os.O_RDONLY | os.O_DIRECTORY)
            try:
                fcntl.flock(lock, fcntl.LOCK_EX)
                if not depth_cache_valid(path, variant, provenance):
                    backup = stage / "replaced"
                    if (destination / variant).exists():
                        (destination / variant).rename(backup)
                    try:
                        output.rename(destination / variant)
                    except OSError:
                        if backup.exists():
                            backup.rename(destination / variant)
                        raise
            finally:
                os.close(lock)
    index = destination / "latest.json"
    if index != index.resolve():
        raise ValueError("O índice de profundidade contém um vínculo simbólico.")
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", prefix=".latest-", dir=destination, delete=False) as handle:
        json.dump({"variant": variant}, handle)
        pending = Path(handle.name)
    try:
        pending.replace(index)
    finally:
        pending.unlink(missing_ok=True)
    return {"variant": variant, "depth_metadata": read_json(destination / variant / "depth.json")}


def exported_depth_file(project: str, scene_id: str, revision: str, variant: str, name: str) -> Path:
    project = TypeAdapter(Slug).validate_python(project)
    scene_id = TypeAdapter(Slug).validate_python(scene_id)
    revision = TypeAdapter(Revision).validate_python(revision)
    if name not in DEPTH_NAMES.values():
        raise ValueError("Arquivo de profundidade não reconhecido.")
    if not re.fullmatch(r"[0-9a-f]{24}", variant):
        raise ValueError("Identificador de profundidade inválido.")
    file = workspace_path(project, scene_id, "revisions", revision, "depth", variant, name)
    revision_path(project, scene_id, revision)
    if not revision_file_exists(file):
        raise ValueError("Este arquivo de profundidade ainda não foi exportado.")
    return file


@mcp.resource("low-poly://depth/{project}/{scene_id}/{revision}/{variant}/depth-16.png", mime_type="image/png")
def read_depth_16(project: Slug, scene_id: Slug, revision: Revision, variant: str) -> bytes:
    return revision_bytes(exported_depth_file(project, scene_id, revision, variant, "depth-16.png"))


@mcp.resource("low-poly://depth/{project}/{scene_id}/{revision}/{variant}/depth.png", mime_type="image/png")
def read_depth_preview(project: Slug, scene_id: Slug, revision: Revision, variant: str) -> bytes:
    return revision_bytes(exported_depth_file(project, scene_id, revision, variant, "depth.png"))


@mcp.resource("low-poly://depth/{project}/{scene_id}/{revision}/{variant}/depth.mp4", mime_type="video/mp4")
def read_depth_video(project: Slug, scene_id: Slug, revision: Revision, variant: str) -> bytes:
    return revision_bytes(exported_depth_file(project, scene_id, revision, variant, "depth.mp4"))


@mcp.tool(title="Exportar profundidade", meta={"ui": {"visibility": ["model", "app"]}})
async def export_low_poly_depth(
    scene_id: Slug, revision: Revision, project: Slug = "default", video: bool = False,
    frame: Annotated[int, Field(ge=1, le=1800, strict=True)] = 1,
    near: Annotated[float, Field(ge=.06, lt=210)] | None = None,
    far: Annotated[float, Field(gt=.06, le=210)] | None = None,
    invert: bool | None = None, glass: Literal["surface", "ignore"] | None = None,
) -> dict:
    """Exporta a profundidade geométrica da câmera ativa sem alterar a revisão ou a aparência.
    PNG 16 bits preserva dados lineares de Z na câmera; PNG/MP4 8 bits são prévias. Perto é branco salvo invert.
    near/far em metros usam uma faixa fixa por animação (clipping 0,06–210 m). glass=ignore ignora somente
    malhas explicitamente marcadas depth_role=glass; não adivinha vidro por cor. Use frente/lateral/oblíqua
    para conferir volumes; o mapa sozinho não aprova fidelidade. Video exige frame=1 e exporta o clipe inteiro."""
    path = revision_path(project, scene_id, revision)
    scene = validated_scene(read_json(path / "scene.json"))
    data = (scene.depth or DepthSettings()).model_dump(mode="json")
    data.update({key: value for key, value in {"near": near, "far": far, "invert": invert, "glass": glass}.items() if value is not None})
    result = await asyncio.to_thread(render_depth_revision, path, scene, DepthSettings.model_validate(data), video, frame)
    files = depth_files(path, result["variant"])
    file = files["depth_video" if video else "depth_16"]
    return {"project": project, "scene_id": scene_id, "revision": revision, **result,
            "artifacts": {key: artifact(value) for key, value in files.items()},
            "download": {"uri": f"low-poly://depth/{project}/{scene_id}/{revision}/{result['variant']}/{file.name}",
                         "name": f"{scene_id}-{revision}-{file.name}", "mimeType": "video/mp4" if video else "image/png", "size": file.stat().st_size}}


def render_revision(path: Path, video: bool) -> dict:
    target = path / ("video" if video else "preview")
    if target != target.resolve():
        raise ValueError("A pasta de exportação contém um vínculo simbólico.")
    expected = ["preview.png", "scene.mp4"] if video else ["preview.png"]
    for name in expected:
        if (target / name).is_symlink():
            raise ValueError("A exportação contém um vínculo simbólico.")
    if not all((target / name).is_file() for name in expected):
        path.mkdir(parents=True, exist_ok=True)
        timeout = int(os.environ.get("LOW_POLY_RENDER_TIMEOUT_SECONDS", "900"))
        if all(revision_file_exists(target / name) for name in expected):
            target.mkdir(exist_ok=True)
            with tempfile.TemporaryDirectory(prefix=".restoring-export-", dir=path) as staging:
                stage = Path(staging)
                for name in expected:
                    file = target / name
                    if not file.is_file():
                        (stage / name).write_bytes(revision_bytes(file))
                        try:
                            os.link(stage / name, file)
                        except FileExistsError:
                            if file.is_symlink() or not file.is_file():
                                raise
            return describe_revision(path)
        with (tempfile.TemporaryDirectory(prefix=".rendering-", dir=path) as staging,
              revision_inputs(path, "scene.html") as source):
            stage = Path(staging)
            args = ["--input", str(source / "scene.html"), "--out", str(stage)]
            if video:
                args.append("--video")
            run_node("render.mjs", *args, timeout=timeout)
            if not all((stage / name).is_file() for name in expected):
                raise RuntimeError("A captura terminou com arquivos faltando.")
            try:
                stage.rename(target)
            except OSError:
                if not all((target / name).is_file() for name in expected):
                    raise
    return describe_revision(path)


def exported_video_path(project: str, scene_id: str, revision: str) -> Path:
    project = TypeAdapter(Slug).validate_python(project)
    scene_id = TypeAdapter(Slug).validate_python(scene_id)
    revision = TypeAdapter(Revision).validate_python(revision)
    revision_path(project, scene_id, revision)
    path = workspace_path(project, scene_id, "revisions", revision, "video", "scene.mp4")
    if not path.is_file():
        raise ValueError("O MP4 desta revisão ainda não foi exportado.")
    return path


@mcp.resource(
    "low-poly://exports/{project}/{scene_id}/{revision}/scene.mp4",
    name="low-poly-exported-mp4", mime_type="video/mp4",
)
def read_exported_video(project: Slug, scene_id: Slug, revision: Revision) -> bytes:
    """Entrega somente o MP4 já exportado da revisão indicada."""
    project = TypeAdapter(Slug).validate_python(project)
    scene_id = TypeAdapter(Slug).validate_python(scene_id)
    revision = TypeAdapter(Revision).validate_python(revision)
    path = revision_path(project, scene_id, revision)
    if found := stored_file_info(path / "video" / "scene.mp4"):
        return stored_file(*found)
    return exported_video_path(project, scene_id, revision).read_bytes()


@mcp.tool()
async def export_low_poly_scene(
    scene_id: Slug, revision: Revision, project: Slug = "default", video: bool = True,
) -> dict:
    """Captura os quadros da revisão e grava PNG e MP4. Com vídeo, grava o roteiro completo e cards no prompt.txt.
    Use video=false para obter só o PNG."""
    path = revision_path(project, scene_id, revision)
    scene_data=read_json(path/"scene.json")
    if any((o.get("actor") or {}).get("seat_exit") is not None for o in scene_data.get("objects", [])):
        # Also recheck the local dependency on a rendered video / saved HTML cache hit.
        validated_scene(scene_data)
    if scene_data.get("choreography"):
        await asyncio.to_thread(audit_choreography_revision,path,SceneSpec.model_validate(scene_data),True)
    if scene_data.get("physics_drop"):
        revision_physics_path(path, required=True)
    result = await asyncio.to_thread(render_revision, path, video)
    if video:
        file = exported_video_path(project, scene_id, revision)
        result["download"] = {
            "uri": f"low-poly://exports/{project}/{scene_id}/{revision}/scene.mp4",
            "name": f"{scene_id}-{revision}.mp4", "mimeType": "video/mp4", "size": file.stat().st_size,
        }
        # Cards can change after a cached render, so the prompt is rewritten on every export.
        _, text = prompt_for_revision(project, scene_id, revision)
        prompt = write_prompt(path / "video", text)
        result = {**result, **{"artifacts": describe_revision(path)["artifacts"]}}
        result["prompt_text"] = text
        result["prompt_download"] = prompt_download(project, scene_id, revision, prompt)
        # Exporting never fails because of the check, but the director hears about possible contacts.
        try:
            contacts = await asyncio.to_thread(contact_report, path, 0)
            result["contacts"] = {"ok": contacts["ok"], "summary": contacts["summary"], "items": contacts["contacts"]}
            result["contacts"]["between_frames"] = contacts.get("between_frames", [])
            if "carry_anchors" in contacts:
                result["contacts"]["carry_anchors"] = contacts["carry_anchors"]
            if "body_interaction" in contacts:
                result["contacts"]["body_interaction"] = contacts["body_interaction"]
            if "floor_contact" in contacts:
                result["contacts"]["floor_contact"] = contacts["floor_contact"]
            if "soft_contact" in contacts:
                result["contacts"]["soft_contact"] = contacts["soft_contact"]
        except (RuntimeError, ValueError) as error:
            result["contacts"] = {"ok": None, "summary": [f"Conferência de contatos indisponível: {error}"], "items": []}
    return result


CHAT_MIME_EXTENSIONS = {"image/png": "png", "video/mp4": "mp4", "application/zip": "zip", "text/html": "html",
                        "application/json": "json", "text/plain": "txt"}


def stored_artifacts(path: Path) -> StoredArtifacts | None:
    if found := stored_revision(path):
        store, record = found
        scene = json.loads(stored_file(store, record, "scene.json")) if "scene.json" in record.files else {}
        return StoredArtifacts({name: (entry.size, entry.sha256) for name, entry in record.files.items()},
                               lambda name: stored_file(store, record, name),
                               local_viewer_only(scene))
    return None


def chat_downloads(path: Path, project: str, scene_id: str, revision: str, archive: bool = False) -> dict:
    stored = stored_artifacts(path)
    entries = collect_artifacts(path, stored)
    if archive:
        entries["project-zip"] = archive_revision(path, stored)
    downloads = []
    for identifier, entry in entries.items():
        extension = CHAT_MIME_EXTENSIONS[entry["mimeType"]]
        item = {"artifact_id": identifier, "uri": f"low-poly://files/{project}/{scene_id}/{revision}/{identifier}.{extension}",
                "name": entry["name"], "mimeType": entry["mimeType"], "size": entry["size"]}
        if os.environ.get("LOW_POLY_HTTP_PUBLIC_URL") and os.environ.get("LOW_POLY_HTTP_TOKEN"):
            item["download_url"] = sign_download(os.environ["LOW_POLY_HTTP_PUBLIC_URL"], os.environ["LOW_POLY_HTTP_TOKEN"],
                                                 project, scene_id, revision, identifier)
        downloads.append(item)
    return {"project": project, "scene_id": scene_id, "revision": revision, "downloads": downloads}


def chat_result(data: dict, image_bytes: bytes | None = None) -> CallToolResult:
    contents = [TextContent(type="text", text=json.dumps(data, ensure_ascii=False))]
    if image_bytes:
        # Vision preview is bounded; the original data/image remains available through its resource.
        with Image.open(io.BytesIO(image_bytes)) as picture:
            picture.thumbnail((1280, 720))
            buffer = io.BytesIO()
            picture.convert("RGB").save(buffer, format="PNG")
        contents.append(ImageContent(type="image", data=base64.b64encode(buffer.getvalue()).decode(), mimeType="image/png"))
    contents.extend(ResourceLink(type="resource_link", **{key: value for key, value in item.items() if key not in {"artifact_id", "download_url"}})
                    for item in data.get("downloads", []))
    return CallToolResult(content=contents, structuredContent=data)


def register_chat_resource(mime: str, extension: str) -> None:
    @mcp.resource(f"low-poly://files/{{project}}/{{scene_id}}/{{revision}}/{{artifact_id}}.{extension}",
                  name="low-poly-chat-" + extension, mime_type=mime)
    def read_chat_resource(project: Slug, scene_id: Slug, revision: Revision, artifact_id: Slug) -> bytes:
        path = revision_path(project, scene_id, revision)
        stored = stored_artifacts(path)
        entry = get_artifact(path, artifact_id, stored)
        if entry["mimeType"] != mime:
            raise ValueError("O tipo do arquivo não corresponde ao recurso solicitado.")
        return read_artifact(path, artifact_id, stored)


for _mime, _extension in CHAT_MIME_EXTENSIONS.items():
    register_chat_resource(_mime, _extension)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
async def get_low_poly_downloads(scene_id: Slug, revision: Revision, project: Slug = "default", include_project: bool = False) -> CallToolResult:
    """Entrega arquivos da revisão como anexos MCP para o Chat: HTML, PNG, MP4, prompt e profundidade existentes.
    include_project cria um ZIP portável desta revisão, sem outras cenas, credenciais ou arquivos internos.
    Não promete um arquivo ainda não renderizado; para vídeo use start_low_poly_render e consulte seu job."""
    path = revision_path(project, scene_id, revision)
    data = await asyncio.to_thread(chat_downloads, path, project, scene_id, revision, include_project)
    return chat_result(data)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
async def read_low_poly_artifact(scene_id: Slug, revision: Revision, artifact_id: Slug, project: Slug = "default") -> CallToolResult:
    """Lê um arquivo identificado por get_low_poly_downloads. PNG volta como imagem; demais arquivos como anexo.
    Aceita somente identificadores da revisão, nunca caminhos de arquivo. O ZIP é montado ao pedir project-zip."""
    path = revision_path(project, scene_id, revision)
    stored = stored_artifacts(path)
    entry = await asyncio.to_thread(get_artifact, path, artifact_id, stored)
    data = await asyncio.to_thread(chat_downloads, path, project, scene_id, revision, artifact_id == "project-zip")
    data["downloads"] = [item for item in data["downloads"] if item["artifact_id"] == artifact_id]
    image_bytes = await asyncio.to_thread(read_artifact, path, artifact_id, stored) if entry["mimeType"] == "image/png" else None
    return chat_result(data, image_bytes)


def render_window(scene, output, video, first, last):
    if first is None and last is None:
        return {}
    if (not video or output == "depth" or type(first) is not int or type(last) is not int
            or not 1 <= first <= last <= scene.animation.frames):
        raise ValueError("Use first_frame e last_frame inclusivos dentro da cena para vídeo sem profundidade.")
    return {"first_frame": first, "last_frame": last}


def checked_video_files(folder: Path, first: int, last: int) -> dict[str, str]:
    """Bind cached delivery bytes to the decoder report for this frame range."""
    report = read_json(folder / "render.json")
    verification = report.get("verification") or {}
    if (verification.get("first_frame"), verification.get("last_frame"),
            verification.get("decoded_frames")) != (first, last, last - first + 1):
        raise RuntimeError("A verificação do vídeo não corresponde ao trecho solicitado.")
    digests = {}
    for name in ("scene.mp4", "preview.png", "render.json"):
        with (folder / name).open("rb") as source:
            digests[name] = hashlib.file_digest(source, "sha256").hexdigest()
    return digests


def render_chat_revision(path: Path, scene: SceneSpec, mode: str, frame: int, video: bool = False, progress_file: Path | None = None,
                         first_frame: int | None = None, last_frame: int | None = None) -> Path:
    if mode not in {"color", "clay", "wire", "clean", "regions", "ids"} or type(frame) is not int or not 1 <= frame <= scene.animation.frames:
        raise ValueError("Modo ou quadro de prévia inválido.")
    if video and frame != 1:
        raise ValueError("Vídeo usa a animação completa e quadro 1; exporte outro quadro como imagem.")
    window = render_window(scene, mode, video, first_frame, last_frame)
    provenance = {"source": hashlib.sha256(revision_bytes(path / "scene.json")).hexdigest(), "mode": mode,
                  "frame": frame, "video": video, "engine": depth_engine_hash(scene),
                  "capture": hashlib.sha256((APP_DIR / "scripts" / "render.mjs").read_bytes()).hexdigest()}
    if window:
        provenance["window"] = window
    if video:
        provenance["verification"] = hashlib.sha256((APP_DIR / "scripts" / "verify-video.mjs").read_bytes()).hexdigest()
        provenance["render_options"] = {key: os.getenv("LOW_POLY_RENDER_" + key) for key in ("BACKEND", "ENCODER", "TRANSPORT")}
    physics = revision_physics_path(path, required=True) if scene.physics_drop else None
    impacts = revision_impacts_path(path)
    if impacts:  # a new key only for revisions that have impacts: every other cached preview keeps its key
        provenance["impacts"] = hashlib.sha256(revision_bytes(impacts)).hexdigest()
    key = hashlib.sha256(json.dumps(provenance, sort_keys=True).encode()).hexdigest()[:24]
    parent = path / "chat-preview"
    if parent != parent.resolve():
        raise ValueError("A pasta de prévia não pode ser um vínculo simbólico.")
    parent.mkdir(parents=True, exist_ok=True)
    target = parent / key
    if target != target.resolve():
        raise ValueError("A prévia não pode ser um vínculo simbólico.")
    names = ["preview.png", "scene.mp4"] if video else ["preview.png"]
    if video:
        names.append("render.json")
    for name in [*names, "config.json"]:
        if target / name != (target / name).resolve():
            raise ValueError("A prévia não pode conter vínculos simbólicos.")
    if not all((target / name).is_file() and (target / name).stat().st_size > 0 for name in names):
        inputs = ["scene.json", *([physics.name] if physics else []), *([impacts.name] if impacts else [])]
        with (tempfile.TemporaryDirectory(prefix=".chat-preview-", dir=path) as temporary,
              revision_inputs(path, *inputs) as source):
            stage = Path(temporary)
            physics_args = [*(["--physics", str(source / physics.name)] if physics else []),
                            *(["--impacts", str(source / impacts.name)] if impacts else
                              ["--no-impacts"] if impacts_apply(scene) else [])]
            run_node("build-preview.mjs", "--spec", str(source / "scene.json"), "--out", str(stage), *physics_args, timeout=90)
            output = stage / "capture"
            args = ["--input", str(stage / "scene.html"), "--out", str(output), "--frame", str(frame), "--mode", mode]
            if video:
                args.extend(["--video", "--report", str(output / "render.json")])
                if window:
                    args.extend(["--start", str(first_frame), "--frames", str(last_frame - first_frame + 1)])
            if progress_file:
                args.extend(["--progress", str(progress_file)])
            run_node("render.mjs", *args, timeout=int(os.environ.get("LOW_POLY_RENDER_TIMEOUT_SECONDS", "900")))
            if not all((output / name).is_file() for name in names):
                raise RuntimeError("A captura do Chat terminou sem os arquivos solicitados.")
            if video:
                provenance["files"] = checked_video_files(output, first_frame or 1, last_frame or scene.animation.frames)
            write_json(output / "config.json", provenance)
            lock = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                fcntl.flock(lock, fcntl.LOCK_EX)
                if not target.exists():
                    output.rename(target)
                elif not all((target / name).is_file() for name in names):
                    raise RuntimeError("Prévia incompleta; não foi substituída uma exportação existente.")
            finally:
                os.close(lock)
    if video:
        saved = read_json(target / "config.json")
        expected = checked_video_files(target, first_frame or 1, last_frame or scene.animation.frames)
        if saved != {**provenance, "files": expected}:
            raise RuntimeError("Arquivos de vídeo alterados após a verificação. A entrega foi interrompida.")
    return target


def chat_depth_settings(scene: SceneSpec, near=None, far=None, invert=None, glass=None) -> DepthSettings:
    data = (scene.depth or DepthSettings()).model_dump(mode="json")
    data.update({key: value for key, value in {"near": near, "far": far, "invert": invert, "glass": glass}.items() if value is not None})
    return DepthSettings.model_validate(data)


@mcp.tool()
async def preview_low_poly_scene(
    scene_id: Slug, revision: Revision, project: Slug = "default",
    frame: Annotated[int, Field(ge=1, le=1800, strict=True)] = 1, mode: Literal["color", "clay", "depth", "wire", "clean", "regions", "ids"] = "color",
    near: Annotated[float, Field(ge=.06, lt=210)] | None = None, far: Annotated[float, Field(gt=.06, le=210)] | None = None,
    invert: bool | None = None, glass: Literal["surface", "ignore"] | None = None,
) -> CallToolResult:
    """Mostra um quadro da montagem do MP4 na conversa, com imagem e anexo. Color respeita a aparência autoral;
    Use ids por objeto, regions por segmento, wire para malha e clean para cenário sem objetos. Não abre painel nem muda a revisão. Para MP4 use o job assíncrono."""
    path = revision_path(project, scene_id, revision)
    scene = validated_scene(read_json(path / "scene.json"))
    if mode == "depth":
        result = await asyncio.to_thread(render_depth_revision, path, scene, chat_depth_settings(scene, near, far, invert, glass), False, frame)
        identifier = "depth-preview-" + result["variant"]
    else:
        target = await asyncio.to_thread(render_chat_revision, path, scene, mode, frame)
        identifier = "chat-preview-" + target.name
    data = await asyncio.to_thread(chat_downloads, path, project, scene_id, revision)
    data.update(frame=frame, mode=mode)
    if mode in {"ids", "regions"}:
        data["legend"] = read_json(target / "inspection.json")["legend"]
    data["downloads"] = [item for item in data["downloads"] if item["artifact_id"] == identifier]
    return chat_result(data, await asyncio.to_thread(read_artifact, path, identifier, stored_artifacts(path)))


@mcp.tool()
async def start_low_poly_render(
    scene_id: Slug, revision: Revision, project: Slug = "default", output: Literal["color", "clay", "depth", "wire", "clean", "regions", "ids"] = "color",
    video: bool = True, frame: Annotated[int, Field(ge=1, le=1800, strict=True)] = 1,
    near: Annotated[float, Field(ge=.06, lt=210)] | None = None, far: Annotated[float, Field(gt=.06, le=210)] | None = None,
    invert: bool | None = None, glass: Literal["surface", "ignore"] | None = None,
    first_frame: Annotated[int, Field(ge=1, le=1800, strict=True)] | None = None,
    last_frame: Annotated[int, Field(ge=1, le=1800, strict=True)] | None = None,
) -> dict:
    """Inicia uma renderização e devolve job_id imediatamente, sem ocupar a chamada do Chat até o fim.
    Consulte get_low_poly_render_job com os mesmos projeto/cena/revisão. Pedidos iguais em execução reutilizam o job.
    A revisão é imutável; o trabalho não exporta uma edição posterior. Vídeo completo exige frame=1.
    Para um trecho de vídeo sem profundidade, informe first_frame e last_frame inclusivos e mantenha frame=1.
    Use o PNG para cores exatas das máscaras ids e regions. O MP4 é uma prévia com perdas.
    O processo continua entre mensagens enquanto o servidor/contêiner permanecer disponível."""
    path = revision_path(project, scene_id, revision)
    scene = validated_scene(read_json(path / "scene.json"))
    if frame > scene.animation.frames or video and frame != 1:
        raise ValueError("Escolha um quadro da cena; para vídeo completo use frame=1.")
    settings = chat_depth_settings(scene, near, far, invert, glass)
    arguments = {**render_window(scene, output, video, first_frame, last_frame), "project": project, "scene_id": scene_id, "revision": revision, "output": output, "video": video, "frame": frame,
                 **(settings.model_dump(mode="json") if output == "depth" else {})}
    return await asyncio.to_thread(JobStore(workspace(), scene_source=render_job_scene).start, path, arguments)


@mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, openWorldHint=False))
async def get_low_poly_render_job(scene_id: Slug, revision: Revision, job_id: Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")], project: Slug = "default") -> CallToolResult:
    """Consulta andamento real, erro ou arquivos de um job desta revisão. Não inicia outro render nem muda a cena.
    Em vídeo de cena, result.render.verification indica quadros decodificados e transições a revisar.
    Se o servidor/contêiner foi encerrado, um trabalho interrompido é informado como tal, sem afirmar sucesso."""
    path = revision_path(project, scene_id, revision)
    data = await asyncio.to_thread(JobStore(workspace(), scene_source=render_job_scene).get, path, job_id)
    if data["status"] == "succeeded":
        wanted = {item["artifact_id"] for item in data.get("result", {}).get("downloads", [])}
        fresh = await asyncio.to_thread(chat_downloads, path, project, scene_id, revision)
        data["downloads"] = [item for item in fresh["downloads"] if item["artifact_id"] in wanted]
        data["result"]["downloads"] = data["downloads"]
    return chat_result(data)


def render_job_scene(path: Path, request: dict) -> bytes:
    expected = revision_path(request["project"], request["scene_id"], request["revision"])
    if path != expected or (path / "scene.json").is_symlink():
        raise ValueError("A revisão não corresponde à cena da renderização.")
    raw = revision_bytes(path / "scene.json")
    if b'"track_ref"' in raw:
        return json.dumps(read_json(path / "scene.json"), ensure_ascii=False).encode()
    return raw


def perform_render_job(arguments: dict, progress) -> dict:
    project, scene_id, revision = (arguments[key] for key in ("project", "scene_id", "revision"))
    path = revision_path(project, scene_id, revision)
    scene = SceneSpec.model_validate(read_json(path / "scene.json"))
    progress_file = Path(arguments["_progress_file"]) if arguments.get("_progress_file") else None
    if progress_file and (progress_file != progress_file.resolve() or progress_file.parent.parent != path / "jobs" or progress_file.name != "progress.json"):
        raise ValueError("Caminho de andamento inválido.")
    progress({"phase": "preparing", "percent": 1})
    if scene.choreography:
        audit_choreography_revision(path, scene, False)
    if arguments["output"] == "depth":
        result = render_depth_revision(path, scene, chat_depth_settings(scene, **{k: arguments.get(k) for k in ("near", "far", "invert", "glass")}),
                                       arguments["video"], arguments["frame"], progress_file)
        wanted = {"depth-preview-" + result["variant"], "depth-16-" + result["variant"], "depth-metadata-" + result["variant"], "depth-video-" + result["variant"]}
    else:
        target = render_chat_revision(path, scene, arguments["output"], arguments["frame"], arguments["video"], progress_file,
                                      arguments.get("first_frame"), arguments.get("last_frame"))
        _, prompt = prompt_for_revision(project, scene_id, revision)
        if "first_frame" in arguments:
            prompt = f"Trecho dos quadros {arguments['first_frame']} a {arguments['last_frame']}. Referência da cena completa abaixo.\n" + prompt
        write_prompt(target, prompt)
        wanted = {"chat-preview-" + target.name, "chat-video-" + target.name, "chat-prompt-" + target.name}
    progress({"phase": "publishing", "percent": 99})
    data = chat_downloads(path, project, scene_id, revision)
    data["downloads"] = [item for item in data["downloads"] if item["artifact_id"] in wanted]
    if arguments["output"] in {"regions", "ids"}:
        data["legend"] = read_json(target / "inspection.json")["legend"]
    if arguments["output"] != "depth" and arguments["video"] and (target / "render.json").is_file():
        report = read_json(target / "render.json")
        data["render"] = {key: report[key] for key in ("backend", "encoder", "renderer", "total_ms")}
        data["render"]["fallback"] = bool(report["failures"])
        if "verification" in report:
            data["render"]["verification"] = report["verification"]
    return data


import project_library
import scene_catalog
import scene_continuity

project_library.register(mcp, sys.modules[__name__])
scene_catalog.register(mcp, sys.modules[__name__])
scene_continuity.register(mcp, sys.modules[__name__])
import cinematic_timeline
cinematic_timeline.register(mcp, sys.modules[__name__])
import review_notes
review_notes.register(mcp, sys.modules[__name__])


def main():
    if sys.argv[1:] == ["--doctor"]:
        status = get_low_poly_status()
        print(json.dumps(status, ensure_ascii=False, indent=2))
        return 0 if status["ready"] else 1
    if sys.argv[1:]:
        print("Uso: server.py [--doctor]", file=sys.stderr)
        return 2
    result = update_checker.check()
    mcp._lowlevel_server.instructions = startup_notice(result) + "\n" + (mcp.instructions or "")
    mcp.run()


if __name__ == "__main__":
    raise SystemExit(main())
