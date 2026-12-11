"""Camera movement library, suggestion cards and the timed prompt delivered with the MP4."""

from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import re
from string import Formatter
import tempfile
import unicodedata
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator


LIBRARY_FILE = Path(__file__).resolve().parent / "camera_library.json"
USER_LIBRARY = "camera-library.user.json"
CARDS_FILE = "camera-cards.json"
MAX_CARDS = 60
TIME_TOLERANCE = 0.005  # half a centisecond: what the timecode can show
TEMPLATE_FIELDS = frozenset({
    "subject", "de_subject", "a_subject", "subject_en", "lens", "lens_en", "duration",
    "reveal", "reveal_en", "destination", "destination_en",
})

Language = Literal["pt", "en"]
CardText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=600)]
Seconds = Annotated[float, Field(ge=0, le=7_200)]
MoveId = Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9-]{0,47}$")]
CardId = Annotated[str, Field(pattern=r"^[0-9a-f]{8}$")]
ShortText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=400)]


def plain(text: str) -> str:
    """Lowercase, without accents or punctuation, for matching PT and EN descriptions."""
    text = unicodedata.normalize("NFKD", text.lower())
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    return " ".join(re.findall(r"[a-z0-9]+", text))


# ---------------------------------------------------------------- library

def template_problem(text: str) -> str | None:
    """Why a prompt template would break str.format_map, or None when it is safe to fill."""
    try:
        parts = list(Formatter().parse(text))
    except ValueError:
        return "chaves sem par; feche cada { com }"
    for _, field, spec, conversion in parts:
        if field is None:
            continue
        if field not in TEMPLATE_FIELDS:
            return "campo {" + field + "} desconhecido; use " + ", ".join("{" + f + "}" for f in sorted(TEMPLATE_FIELDS))
        if spec or conversion:
            return "campo {" + field + "} com formatação extra; use só o nome entre chaves"
    return None

class PairRule(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: MoveId
    default: bool = False
    keywords: list[str] = Field(default_factory=list, max_length=40)
    connector_pt: str = "enquanto"
    connector_en: str = "while"


class Move(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: MoveId
    name: ShortText
    name_en: ShortText | None = None
    category: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40)] = "diretor"
    what: ShortText
    use_when: ShortText | None = None
    start_frame: ShortText | None = None
    lenses: list[Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=24)]] = Field(default_factory=list, max_length=4)
    prompt_pt: CardText
    prompt_en: CardText | None = None
    secondary_pt: CardText | None = None
    secondary_en: CardText | None = None
    keywords: list[Annotated[str, StringConstraints(strip_whitespace=True, min_length=2, max_length=60)]] = Field(min_length=1, max_length=60)
    pairs_with: list[PairRule] = Field(default_factory=list, max_length=6)
    source: dict[str, str] = Field(default_factory=lambda: {"kind": "diretor"})

    @model_validator(mode="after")
    def usable_templates(self):
        for name in ("prompt_pt", "prompt_en", "secondary_pt", "secondary_en"):
            text = getattr(self, name)
            if text and (problem := template_problem(text)):
                raise ValueError(f"Template {name} inválido: {problem}.")
        return self


def _read(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _write_atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, prefix=".tmp-", delete=False) as staged:
        temporary = Path(staged.name)
        try:
            json.dump(data, staged, ensure_ascii=False, indent=2)
            staged.write("\n")
            staged.flush()
            os.fsync(staged.fileno())
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
    os.replace(temporary, path)


@contextmanager
def _locked(folder: Path):
    folder.mkdir(parents=True, exist_ok=True)
    handle = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield
    finally:
        os.close(handle)


class Library:
    """Built-in moves plus the director's own entries, which are stored in the workspace."""

    def __init__(self, workspace: Path, builtin: Path = LIBRARY_FILE):
        self.workspace = workspace
        self.builtin = builtin
        self.skipped: list[str] = []

    @property
    def user_path(self) -> Path:
        return self.workspace / USER_LIBRARY

    def _user(self) -> dict:
        if self.user_path.is_symlink() or not self.user_path.is_file():
            return {"version": 1, "moves": [], "usage": {}}
        data = _read(self.user_path)
        data.setdefault("moves", [])
        data.setdefault("usage", {})
        return data

    def load(self) -> tuple[dict[str, Move], list[dict], dict[str, int]]:
        base = _read(self.builtin)
        moves = {entry["id"]: Move.model_validate(entry) for entry in base["moves"]}
        user = self._user()
        self.skipped = []
        for entry in user["moves"]:
            try:
                move = Move.model_validate(entry)
            except ValueError:
                # An entry saved before validation existed must not take the other suggestions down.
                self.skipped.append(str(entry.get("id", "?")) if isinstance(entry, dict) else "?")
                continue
            moves[move.id] = move  # the director's version of a move wins over the built-in one
        usage = {k: int(v) for k, v in user["usage"].items() if isinstance(v, int)}
        return moves, base.get("rules", []), usage

    def save(self, move: Move) -> dict:
        with _locked(self.workspace):
            user = self._user()
            entry = move.model_dump(mode="json", exclude_none=True)
            entry["source"] = {**entry.get("source", {}), "kind": "diretor",
                               "saved_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
            user["moves"] = [m for m in user["moves"] if m.get("id") != move.id] + [entry]
            _write_atomic(self.user_path, user)
        return entry

    def remove(self, move_id: str) -> bool:
        with _locked(self.workspace):
            user = self._user()
            remaining = [m for m in user["moves"] if m.get("id") != move_id]
            if len(remaining) == len(user["moves"]):
                return False
            user["moves"] = remaining
            _write_atomic(self.user_path, user)
        return True

    def record_use(self, *move_ids: str | None) -> None:
        ids = [m for m in move_ids if m]
        if not ids:
            return
        with _locked(self.workspace):
            user = self._user()
            for move_id in ids:
                user["usage"][move_id] = int(user["usage"].get(move_id, 0)) + 1
            _write_atomic(self.user_path, user)


def _matches(keyword: str, text: str, tokens: list[str]) -> bool:
    key = plain(keyword.rstrip("*"))
    if not key:
        return False
    if keyword.endswith("*"):
        return any(token.startswith(key) for token in tokens)
    return re.search(r"(?:^| )" + re.escape(key) + r"(?:$| )", text) is not None


def score_move(move: Move, description: str) -> tuple[float, list[str]]:
    text = plain(description)
    tokens = text.split()
    hits = [k for k in move.keywords if _matches(k, text, tokens)]
    # Longer phrases are more specific: "pelas costas" says more than "atras".
    score = sum(1 + 0.6 * (len(plain(k.rstrip("*")).split()) - 1) for k in hits)
    if _matches(move.name, text, tokens) or (move.name_en and _matches(move.name_en, text, tokens)):
        score += 2
    return score, hits


# ------------------------------------------------------------- composition

def _with_article(subject: str, mapping: dict[str, str], fallback: str) -> str:
    lowered = subject.strip()
    for article, contraction in mapping.items():
        if lowered.lower().startswith(article + " "):
            return contraction + lowered[len(article):]
    return fallback + " " + lowered


def de(subject: str) -> str:
    return _with_article(subject, {"o": "do", "a": "da", "os": "dos", "as": "das", "um": "de um", "uma": "de uma"}, "de")


def a(subject: str) -> str:
    return _with_article(subject, {"o": "ao", "a": "à", "os": "aos", "as": "às"}, "a")


class _Blank(dict):
    def __missing__(self, key):
        return "{" + key + "}"


def fill(template: str, *, subject: str, subject_en: str, lens: str, duration: str,
         reveal: str = "o lugar ao redor", destination: str = "o próximo assunto") -> str:
    values = _Blank(
        subject=subject, de_subject=de(subject), a_subject=a(subject), subject_en=subject_en,
        lens=lens, lens_en=lens.replace(" ou ", " or ").replace(",", "."), duration=duration,
        reveal=reveal, reveal_en="the surroundings", destination=destination, destination_en="the next subject",
    )
    return template.format_map(values)


def lens_text(move: Move, language: Language) -> str:
    lenses = move.lenses or ["35 mm"]
    joiner = " ou " if language == "pt" else " or "
    return joiner.join(lenses[:2])


def compose(primary: Move, secondary: Move | None, rule: PairRule | None, *, language: Language,
            subject: str, subject_en: str, seconds: float | None) -> str:
    duration = (f"{seconds:.1f}".rstrip("0").rstrip(".") + (" segundos" if language == "pt" else " seconds")) if seconds else (
        "alguns segundos" if language == "pt" else "a few seconds")
    template = primary.prompt_pt if language == "pt" or not primary.prompt_en else primary.prompt_en
    text = fill(template, subject=subject, subject_en=subject_en, lens=lens_text(primary, language), duration=duration)
    if secondary:
        if language == "pt":
            second = secondary.secondary_pt or ("uma segunda câmera: " + secondary.prompt_pt)
            connector = rule.connector_pt if rule else "enquanto"
        else:
            second = secondary.secondary_en or ("a second camera: " + (secondary.prompt_en or secondary.prompt_pt))
            connector = rule.connector_en if rule else "while"
        second = fill(second, subject=subject, subject_en=subject_en, lens=lens_text(secondary, language), duration=duration)
        text = text.rstrip(". ") + ", " + connector + " " + second
    text = text.strip()
    if language == "en":
        text = text[0].upper() + text[1:]
        if not text.endswith("."):
            text += "."
    return text


def suggest(library: Library, description: str, *, subject: str | None = None, subject_en: str | None = None,
            language: Language = "pt", seconds: float | None = None, limit: int = 3, with_secondary: bool | None = None) -> dict:
    moves, rules, usage = library.load()
    ranked = []
    for move in moves.values():
        score, hits = score_move(move, description)
        if score > 0:
            # Accepted suggestions nudge the ranking without overriding the description.
            ranked.append((score + min(usage.get(move.id, 0), 10) * 0.05, move, hits))
    ranked.sort(key=lambda item: (-item[0], item[1].id))
    subject = (subject or "o assunto").strip()
    subject_en = (subject_en or "the subject").strip()
    text = plain(description)
    tokens = text.split()
    suggestions = []
    skipped = list(library.skipped)
    for score, move, hits in ranked:
        if len(suggestions) >= max(1, min(limit, 6)):
            break
        secondary = rule = None
        if with_secondary is not False:
            for pair in move.pairs_with:
                asked = any(_matches(k, text, tokens) for k in pair.keywords)
                if pair.id in moves and (asked or (pair.default and with_secondary is not False)):
                    secondary, rule = moves[pair.id], pair
                    break
        try:
            composed_text = compose(move, secondary, rule, language=language, subject=subject, subject_en=subject_en, seconds=seconds)
        except (ValueError, KeyError, IndexError):
            skipped.append(move.id)
            continue
        suggestions.append({
            "move_id": move.id, "name": move.name, "category": move.category,
            "secondary_move_id": secondary.id if secondary else None,
            "secondary_name": secondary.name if secondary else None,
            "text": composed_text,
            "what": move.what, "start_frame": move.start_frame, "lenses": move.lenses,
            "matched": hits, "score": round(score, 2), "source": move.source,
        })
    return {
        "description": description, "language": language, "suggestions": suggestions,
        "rules": rules, **({"ignored_moves": skipped} if skipped else {}),
        "note": None if suggestions else "Nenhum movimento da biblioteca combina com a descrição. Proponha um texto e, se o diretor gostar, salve-o com save_camera_movement.",
    }


# ------------------------------------------------------------------ cards

class Card(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: CardId
    text: CardText
    start: Seconds
    end: Seconds
    enabled: bool = True
    move_id: MoveId | None = None
    secondary_move_id: MoveId | None = None
    created_at: str
    updated_at: str

    @model_validator(mode="after")
    def ordered(self):
        if not self.start < self.end:
            raise ValueError("O card precisa terminar depois de começar.")
        return self


class CardDeck(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int = 0
    cards: list[Card] = Field(default_factory=list, max_length=MAX_CARDS)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class CardStore:
    """Cards belong to the scene, not to one revision: editing the scene keeps the director's prompt."""

    def __init__(self, scene_folder: Path):
        self.folder = scene_folder
        self.path = scene_folder / CARDS_FILE

    def read(self) -> CardDeck:
        if self.path.is_symlink() or not self.path.is_file():
            return CardDeck()
        return CardDeck.model_validate(_read(self.path))

    def _commit(self, base_version: int | None, change) -> CardDeck:
        if not self.folder.is_dir():
            raise ValueError("Cena não encontrada neste projeto.")
        with _locked(self.folder):
            current = self.read()
            if base_version is not None and base_version != current.version:
                raise ValueError("Os cards mudaram enquanto você editava. Confira a lista atual e tente de novo.")
            updated = change(current)
            updated.version = current.version + 1
            updated.cards.sort(key=lambda card: (card.start, card.end, card.created_at))
            _write_atomic(self.path, updated.model_dump(mode="json"))
            return updated

    def add(self, *, text: str, start: float, end: float, duration: float, enabled: bool = True,
            move_id: str | None = None, secondary_move_id: str | None = None, base_version: int | None = None) -> tuple[CardDeck, Card]:
        start, end = check_times(start, end, duration)
        stamp = _now()
        card = Card(id=uuid4().hex[:8], text=text, start=start, end=end, enabled=enabled, move_id=move_id,
                    secondary_move_id=secondary_move_id, created_at=stamp, updated_at=stamp)

        def change(deck: CardDeck) -> CardDeck:
            if len(deck.cards) >= MAX_CARDS:
                raise ValueError(f"A cena já tem {MAX_CARDS} cards. Retire algum antes de adicionar.")
            deck.cards.append(card)
            return deck
        return self._commit(base_version, change), card

    def update(self, card_id: str, *, duration: float, base_version: int | None = None, **fields) -> tuple[CardDeck, Card]:
        fields = {k: v for k, v in fields.items() if v is not None}
        if not fields:
            raise ValueError("Informe o que muda no card: texto, início, fim ou inclusão no prompt.")
        result = {}

        def change(deck: CardDeck) -> CardDeck:
            card = next((c for c in deck.cards if c.id == card_id), None)
            if card is None:
                raise ValueError("Card não encontrado nesta cena.")
            start = fields.get("start", card.start)
            end = fields.get("end", card.end)
            if "start" in fields or "end" in fields:
                start, end = check_times(start, end, duration)
            updated = Card.model_validate({**card.model_dump(), **fields, "start": start, "end": end, "updated_at": _now()})
            deck.cards = [updated if c.id == card_id else c for c in deck.cards]
            result["card"] = updated
            return deck
        deck = self._commit(base_version, change)
        return deck, result["card"]

    def remove(self, card_id: str, base_version: int | None = None) -> CardDeck:
        def change(deck: CardDeck) -> CardDeck:
            if not any(c.id == card_id for c in deck.cards):
                raise ValueError("Card não encontrado nesta cena.")
            deck.cards = [c for c in deck.cards if c.id != card_id]
            return deck
        return self._commit(base_version, change)


def check_times(start: float, end: float, duration: float) -> tuple[float, float]:
    """Centisecond times, never past the real duration. A scene of 124 frames at 24 fps lasts 5.1666… s:
    the panel shows and sends 5,17, which must mean “the end of the scene”, not an error."""
    start, end = float(start), float(end)
    if end > duration + TIME_TOLERANCE:
        raise ValueError(f"A cena dura {seconds_label(duration)}. Escolha um fim até esse tempo.")
    start, end = min(round(start, 2), duration), min(round(end, 2), duration)
    if not 0 <= start < end:
        raise ValueError("O card precisa começar em 0 s ou depois e terminar depois de começar.")
    return start, end


def seconds_label(value: float) -> str:
    return f"{value:.2f}".replace(".", ",") + " s"


def timecode(seconds: float) -> str:
    """Same mm:ss.cc as the panel timeline."""
    centiseconds = int(round(seconds * 100))
    return f"{centiseconds // 6000:02d}:{centiseconds // 100 % 60:02d}.{centiseconds % 100:02d}"


def deck_state(deck: CardDeck, duration: float | None) -> dict:
    cards = []
    for card in deck.cards:
        entry = card.model_dump(mode="json")
        entry["timecode"] = timecode(card.start) + " – " + timecode(card.end)
        if duration is not None and card.end > duration + 1e-6:
            entry["outside_duration"] = True
        cards.append(entry)
    return {"version": deck.version, "cards": cards,
            "in_prompt": sum(1 for card in deck.cards if card.enabled)}


def compile_prompt(*, scene_name: str, revision: str, width: int, height: int, fps: int, frames: int,
                   deck: CardDeck, video_name: str = "scene.mp4", authored_clock: bool = False) -> str:
    duration = frames / fps
    lines = [
        "LOW POLY DIRECTOR · prompt de movimento de câmera",
        f"Cena: {scene_name} · revisão {revision} · {seconds_label(duration)} · {fps} fps · {width}×{height}",
        f"Vídeo de referência: {video_name}",
        "Tempos em mm:ss.cc da cena antes do reverso editorial." if authored_clock else "Tempos em mm:ss.cc do vídeo final.",
        "",
    ]
    included = [card for card in deck.cards if card.enabled]
    if not included:
        lines.append("(Nenhum card de câmera incluído no prompt.)")
    for card in included:
        start, end = min(card.start, duration), min(card.end, duration)
        if start >= end:
            continue
        lines.append(f"[{timecode(start)} – {timecode(end)}] {card.text}")
    return "\n".join(lines).rstrip() + "\n"


def write_prompt(folder: Path, text: str) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / "prompt.txt"
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=folder, prefix=".prompt-", delete=False) as staged:
        temporary = Path(staged.name)
        staged.write(text)
    os.replace(temporary, target)
    return target
