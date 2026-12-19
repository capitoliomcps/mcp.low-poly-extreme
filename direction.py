"""Turn the connected model's reading of a chat message into a filmable brief."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from direction_method import directing_notes, direction_step


RequestText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=32000)]
Note = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1200)]
Action = Literal["discuss", "plan", "open", "inspect", "create", "revise", "export"]
ACTION_HELP = (
    "discuss (conversar), plan (propor a cena no chat), open (abrir o painel), inspect (consultar "
    "a cena existente), create (começar outra cena), revise (compor ou alterar a cena já aberta, exceto montagem pura), "
    "export (entregar o arquivo solicitado)."
)


class DirectionBrief(BaseModel):
    """Leitura feita pelo modelo conectado, no idioma da conversa."""

    model_config = ConfigDict(extra="forbid")
    action: Action | None = Field(None, description=ACTION_HELP)
    intent: Note | None = Field(None, description="Entrega atual, mudança percebida pelo público e o que deve ficar em aberto.")
    requirements: list[Note] = Field(default_factory=list, max_length=40, description="Fatos do roteiro e exigências explícitas, inclusive limites, ordem e negações.")
    assumptions: list[Note] = Field(default_factory=list, max_length=40, description="Hipóteses de subtexto e escolhas reversíveis, separadas dos fatos.")
    question: Note | None = Field(None, description="Pergunta ao usuário se o contexto não resolve uma ambiguidade decisiva.")
    staging: Note | None = Field(None, description="Ação visível no espaço e no tempo. Para atores, objetivo, obstáculo, tática, gesto e reação.")
    form: Note | None = Field(None, description="Silhueta, planos e material específicos do assunto.")
    cinematography: Note | None = Field(None, description="Ponto de vista e efeito de lente, movimento, luz, composição e ritmo do corte.")
    change: Note | None = Field(None, description="Mudança autorizada, camada afetada, alvo e instante. Distinguir atuação, imagem e montagem.")
    preserve: Note | None = Field(None, description="Identidades, relações, apoios, trajetos, tempos e escolhas que a revisão mantém.")
    check: Note | None = Field(None, description="Evidência observável a conferir no formato final, da preparação à consequência.")


class RecordedDirection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request: RequestText
    brief: DirectionBrief
    phase: Literal["blocking", "directed"] = Field("directed", description="blocking identifica um passe de composição no visor.")

    def for_publication(self, action: Action) -> dict:
        pending = pending_fields(self.brief)
        if self.brief.action != action or self.brief.question or (
            pending and not (self.phase == "blocking" and can_show_blocking(self.brief))
        ):
            raise ValueError(f"Use a direção para {action} devolvida por plan_low_poly_direction.")
        return self.model_dump(mode="json", exclude_unset=True, exclude_none=True)


def can_show_blocking(brief: DirectionBrief) -> bool:
    if not brief.intent or brief.question:
        return False
    if brief.action == "create":
        return bool(brief.staging)
    return brief.action == "revise" and bool(brief.change and brief.preserve)


def pending_fields(brief: DirectionBrief) -> tuple[str, list[str]] | None:
    stages = [("intent", ("action", "intent"))]
    if brief.action in ("create", "plan"):
        stages.extend([
            ("staging", ("staging",)), ("craft", ("form", "cinematography")), ("review", ("check",)),
        ])
    elif brief.action == "revise":
        stages.extend([("staging", ("change", "preserve")), ("review", ("check",))])
    for step, fields in stages:
        missing = [key for key in fields if not getattr(brief, key)]
        if missing:
            return step, missing
    return None


def read_direction(request: str, brief: DirectionBrief, context: dict) -> dict:
    """Pure decision flow. Only the chat model supplies semantic interpretations."""
    result = {
        "status": "ready", "step": None, "missing": [], "next_tool": None, "context": context,
    }
    interpretation = {"request": request, "brief": brief.model_dump(mode="json", exclude_none=True, exclude_unset=True)}
    if brief.question:
        return {**result, **interpretation, "status": "needs_clarification", "message": brief.question}

    cinema = context.get("cinema", {})
    timeline = cinema.get("timeline", True)
    review_timeline = cinema.get("review_timeline")
    pending = pending_fields(brief)
    if pending and not can_show_blocking(brief):
        step, missing = pending
        guide = direction_step(step, timeline=timeline, review_timeline=review_timeline)
        if "action" in missing:
            guide["actions_available"] = ACTION_HELP
        if brief.action == "revise" and step == "staging":
            guide["goal"] = "Localize o alvo da correção na revisão e identifique o que o usuário quer preservar."
        return {
            **result, **interpretation, "status": "needs_input", "step": step, "missing": missing,
            "next_tool": "plan_low_poly_direction", "guide": guide,
            "message": (
                "Você, modelo do chat, pode completar os campos indicados. Reenvie o mesmo pedido, "
                "projeto e brief com os campos acumulados. Para a cena exibida, use context.scene_id "
                "e passe context.revision como base_revision. Se já tiver a leitura "
                "completa, envie todas as decisões juntas. Reserve question para dúvidas decisivas."
            ),
        }

    action = brief.action
    # Reminders belong to the client response, never to RecordedDirection or the scene.
    if notes := directing_notes(action, timeline=timeline, review_timeline=review_timeline):
        result["directing_notes"] = notes
    if action in ("create", "revise"):
        if pending:
            interpretation["phase"] = "blocking"
            result["live_preview"] = {
                "refine_after_publication": [
                    field for field in ("form", "cinematography", "check") if not getattr(brief, field)
                ] if action == "create" else ["check"],
                "next_pass": (
                    "Com autorização e aparência resolvida, publique a composição que o pedido já define. Use sua silhueta e posição "
                    "características desde este passe. Continue com a scene_id e a revisão retornadas."
                    if action == "create" else
                    "Publique apenas o ajuste autorizado na cena e conserve o restante. Use a revisão retornada "
                    "como base para a orientação seguinte."
                ),
            }
        result["direction"] = interpretation
    else:
        result.update(interpretation)
    if action in ("discuss", "plan"):
        result["message"] = "Responda no idioma do usuário. Explique a escolha e seu efeito sem modificar a cena." if action == "discuss" else (
            "Apresente a proposta visual no chat, indicando o que se verá e como isso expressa a intenção."
        )
        return result

    args = {"project": context["project"]}
    target = context.get("scene_id")
    revision = context.get("revision")
    if target:
        args["scene_id"] = target
    if action == "open":
        return {**result, "next_tool": "open_low_poly_director", "arguments": args}
    if action == "create":
        return {
            **result, "next_tool": "compose_low_poly_scene", "arguments": {"project": args["project"], "request": request},
            "message": (
                "Envie direction para o motor compor cenário, detalhe, câmera e prévia a partir do pedido. "
                "Para um assunto fora dos ambientes prontos, informe subjects com IDs e tipos centrais; "
                "use create_low_poly_scene quando a geometria autoral for indispensável."
            ),
        }
    if not target or not revision:
        return {
            **result, "next_tool": "list_low_poly_scenes", "arguments": {"project": args["project"]},
            "message": "Localize a cena indicada na conversa. Reenvie o brief com scene_id e base_revision.",
        }
    if action == "revise":
        return {
            **result, "next_tool": "revise_low_poly_scene", "arguments": {**args, "base_revision": revision, "require_current": True},
            "message": "Para mudar a cena, consulte get_low_poly_scene e envie direction com as mudanças autorizadas. "
                       + ("Se o pedido for só de montagem, use a timeline sem revisar a cena."
                          if timeline else cinema["limit"]),
        }
    tool = "get_low_poly_scene" if action == "inspect" else "export_low_poly_scene"
    return {
        **result, "next_tool": tool, "arguments": {**args, "revision": revision},
        "message": "Para uma imagem, use video=false na exportação." if action == "export" else "Consulte a revisão indicada.",
    }
