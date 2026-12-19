"""Read curated director's notes only. No media access, user-supplied paths or model calls."""
import hashlib
from pathlib import Path
import re
import unicodedata


_ROOT = Path(__file__).resolve().parent / "cinemateca" / "estudos"
_FILMS = ("yojimbo-1961", "metropolis-2001", "bastardos-inglorios-2009",
          "memento-2000", "era-uma-vez-no-oeste-1968")
_ALIASES = {
    "bastardos-inglorios-2009": ("Inglourious Basterds", "Inglorious Bastards"),
    "memento-2000": ("Amnésia 2000", "Amnésia de Nolan", "Amnésia de Christopher Nolan"),
    "era-uma-vez-no-oeste-1968": ("Once Upon a Time in the West",),
}
_FIELDS = {"Tempo": "time", "Busca": "terms", "Observação": "observation",
           "Leitura": "interpretation", "Ensaio": "exercise", "Risco": "risk"}


def _words(text):
    folded = unicodedata.normalize("NFD", text.casefold())
    plain = "".join(c for c in folded if not unicodedata.combining(c))
    return " " + " ".join(re.findall(r"[a-z0-9]+", plain)) + " "


def _read(film):
    source = (_ROOT / f"{film}.md").read_text(encoding="utf-8")
    intro, *sections = source.split("\n## ")
    title = intro.splitlines()[0].removeprefix("# ")
    version = hashlib.sha256(source.encode()).hexdigest()
    for section in sections:
        heading, _, body = section.partition("\n")
        key, name = heading.split(" · ", 1)
        fields = {_FIELDS[label]: value for label, value in
                  re.findall(r"^\*\*(\w+)\*\* (.+)$", body, re.M) if label in _FIELDS}
        if set(fields) != set(_FIELDS.values()):
            raise ValueError(f"Ficha incompleta em {film}: {key}")
        terms = fields.pop("terms").split(", ")
        yield terms, {"id": key, "title": name, "film": title, "study_sha256": version, **fields}


def film_studies(request, brief):
    """Choose one note per matching film. An explicit study ID takes priority."""
    if brief.action not in (None, "discuss", "plan", "create", "revise") or brief.question:
        return []
    query = _words(request)
    if re.search(r" sem (?:a |o )?(?:cinemateca|referencias?|repertorio) ", query):
        return []
    # Never infer a topic from protected details, history, attachments or previous recommendations.
    topics = [query] + [_words(t) for t in (brief.intent, brief.staging, brief.cinematography, brief.change) if t]
    named = [film for film in _FILMS
             if any(_words(title) in query for title in (film.rsplit("-", 1)[0], *_ALIASES.get(film, ())))]
    if query == _words("Amnésia"):
        named = ["memento-2000"]
    selected = []
    for film in named or _FILMS:
        best = None
        score = -1 if named else 0
        for terms, note in _read(film):
            if _words(note["id"]) in query:
                return [note]
            hits = [term for term in terms if any(_words(term) in text for text in topics)]
            weight = sum(len(term.split()) for term in hits)
            if weight > score:
                score, best = weight, {**note, "matched": hits}
        if best is not None:
            selected.append(best)
    return selected
