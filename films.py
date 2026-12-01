"""Fiche du film d'une scène (titre, année, résumé, affiche), pour l'accueil façon Netflix de l'onglet Jouer.

Source : Wikipédia (gratuit, sans clé). Le résumé vient de Wikipédia en français ; l'affiche de Wikipédia en anglais
(les affiches de films n'y sont souvent que là), sinon l'image de la page française. L'affiche est enregistrée dans le
dossier de la scène (poster.jpg) : l'accueil s'affiche ensuite sans internet.
"""
from __future__ import annotations

import json
import re
import unicodedata
import urllib.parse
import urllib.request
from pathlib import Path

UA = {"User-Agent": "StudioRythmo/1.5 (application de doublage)"}
# mots des noms de fichiers qui ne font pas partie du titre du film
NOISE = {"bande", "rythmo", "scene", "scenes", "extrait", "vf", "vostfr", "hd", "fhd", "1080p", "720p", "mp4", "doublage",
         "monologue", "dialogue", "le", "la", "les", "de", "du", "des", "d", "l", "un", "une", "et"}


def _get(url: str, timeout: float = 8) -> dict:
    return json.load(urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout))


def _norm(text: str) -> list[str]:
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    return re.findall(r"[a-z0-9]+", text)


def clean_title(name: str) -> str:
    name = re.sub(r"\s+\d{1,2}-\d{1,2}\s+\d{1,2}h\d{2}.*$", "", name)          # date ajoutée par l'appli
    name = re.sub(r"[_\-–—|:]+", " ", name)
    name = re.sub(r"\b(bande\s+rythmo|sc[eè]ne\s+[aà]\s+doubler)\b", " ", name, flags=re.I)
    return re.sub(r"\s+", " ", name).strip()


def search(query: str, limit: int = 5) -> list[dict]:
    """Pages Wikipédia (fr) de films qui correspondent : [{title, description}]."""
    url = ("https://fr.wikipedia.org/w/api.php?action=query&format=json&list=search&srlimit=%d&srsearch=%s"
           % (limit, urllib.parse.quote(query + " film")))
    titles = [r["title"] for r in _get(url).get("query", {}).get("search", [])]
    if not titles:
        return []
    url = ("https://fr.wikipedia.org/w/api.php?action=query&format=json&prop=description&titles="
           + urllib.parse.quote("|".join(titles)))
    pages = _get(url).get("query", {}).get("pages", {}).values()
    desc = {p["title"]: p.get("description", "") for p in pages}
    return [{"title": t, "description": desc.get(t, "")} for t in titles if "film" in desc.get(t, "").lower()]


def guess(name: str) -> str | None:
    """Titre Wikipédia du film d'après le nom de la scène, ou None. On essaie le nom entier, puis en retirant les
    premiers mots (« Je suis Iron Man » -> « Iron Man ») ; un résultat n'est gardé que si tous les mots de son titre
    sont dans le nom de la scène (pas de film au hasard)."""
    words = clean_title(name).split()
    seen = set()
    for i in range(len(words)):
        query = " ".join(words[i:])
        key = " ".join(_norm(query))
        if not key or key in seen or all(w in NOISE for w in _norm(query)):
            continue
        seen.add(key)
        have = set(_norm(query))
        for hit in search(query, 5):
            core = re.sub(r"\s*\(.*?\)\s*", " ", hit["title"])               # « Iron Man (film, 2008) » -> « Iron Man »
            need = [w for w in _norm(core) if w not in NOISE]
            if need and all(w in have for w in need):
                return hit["title"]
        if len(have - NOISE) <= 1:
            break
    return None


def fetch(title: str, folder: Path) -> dict:
    """Fiche complète d'une page Wikipédia (fr) ; l'affiche est enregistrée dans folder/poster.jpg."""
    summary = _get("https://fr.wikipedia.org/api/rest_v1/page/summary/" + urllib.parse.quote(title.replace(" ", "_")))
    description = summary.get("description", "")
    year = (re.search(r"\b(19|20)\d{2}\b", description) or re.search(r"\b(19|20)\d{2}\b", summary.get("extract", "")))
    poster = None
    try:   # affiche : Wikipédia en anglais d'abord
        q = _get("https://fr.wikipedia.org/w/api.php?action=query&format=json&prop=langlinks&lllang=en&titles="
                 + urllib.parse.quote(title))
        page = next(iter(q["query"]["pages"].values()))
        en = (page.get("langlinks") or [{}])[0].get("*")
        if en:
            poster = (_get("https://en.wikipedia.org/api/rest_v1/page/summary/"
                           + urllib.parse.quote(en.replace(" ", "_"))).get("originalimage") or {}).get("source")
    except Exception:
        poster = None
    poster = poster or (summary.get("originalimage") or {}).get("source")
    saved = False
    if poster:
        try:   # vignette de 500 px de large (taille standard de Wikimedia) (l'original fait souvent plusieurs Mo)
            poster = poster.split("?")[0]
            m = re.match(r"(https://upload\.wikimedia\.org/wikipedia/[^/]+)/(\w/\w\w)/([^/]+)$", poster)
            urls = ([f"{m.group(1)}/thumb/{m.group(2)}/{m.group(3)}/500px-{m.group(3)}"] if m else []) + [poster]
            data = b""
            for u in urls:
                try:
                    data = urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=15).read()
                    break
                except Exception:
                    continue
            if len(data) > 2000:
                (folder / "poster.jpg").write_bytes(data)
                saved = True
        except Exception:
            saved = False
    name = re.sub(r"\s*\((film|téléfilm)[^)]*\)\s*$", "", summary.get("title", title))
    return {"title": name, "wiki": title, "year": year.group(0) if year else "", "about": description,
            "synopsis": summary.get("extract", ""), "poster": saved}
