"""Fiche du film d'une scène (titre, année, résumé, affiche), pour l'accueil façon Netflix de l'onglet Jouer.

Source : Wikipédia (gratuit, sans clé). Le résumé vient de Wikipédia en français ; l'affiche de Wikipédia en anglais
(les affiches de films n'y sont souvent que là), sinon l'image de la page française. L'affiche est enregistrée dans le
dossier de la scène (poster.jpg) : l'accueil s'affiche ensuite sans internet.
"""
from __future__ import annotations

import json
import re
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

UA = {"User-Agent": "StudioRythmo/1.5 (https://github.com/Zayyknn/Doublage)"}   # Wikimedia exige un contact, sinon 429
FICHE_VERSION = 4   # 4 : images HD de Cinemeta/Metahub (fond 1920×1080, affiche, logo) ; 2 : logo du titre (Wikidata/Commons) ; 3 : affiche en 960 px (image de fond nette) ; une fiche plus ancienne est refaite
# mots des noms de fichiers qui ne font pas partie du titre du film
NOISE = {"bande", "rythmo", "scene", "scenes", "extrait", "vf", "vostfr", "hd", "fhd", "1080p", "720p", "mp4", "doublage",
         "monologue", "dialogue", "le", "la", "les", "de", "du", "des", "d", "l", "un", "une", "et"}


def _get(url: str, timeout: float = 8) -> dict:
    for attempt in range(4):   # Wikipédia / Wikidata limitent le débit (429) : on patiente un peu et on réessaie
        try:
            return json.load(urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout))
        except urllib.error.HTTPError as exc:
            if exc.code != 429 or attempt == 3:
                raise
            time.sleep(1.5 * (attempt + 1))


def _norm(text: str) -> list[str]:
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    return re.findall(r"[a-z0-9]+", text)


def clean_title(name: str) -> str:
    name = re.sub(r"\s+\d{1,2}-\d{1,2}\s+\d{1,2}h\d{2}.*$", "", name)          # date ajoutée par l'appli
    name = re.sub(r"[_\-–—|:]+", " ", name)
    name = re.sub(r"(?<=[A-Za-z])(?=\d{2,})|(?<=\d)(?=[A-Za-z]{2,})", " ", name)   # « oss117 » -> « oss 117 »
    name = re.sub(r"\b(bande\s+rythmo|sc[eè]ne\s+[aà]\s+doubler)\b", " ", name, flags=re.I)
    return re.sub(r"\s+", " ", name).strip()


def kind_of(description: str) -> str | None:
    """« film », « série » (séries télé, mini-séries, dessins animés en épisodes) ou None (personne, saga, livre…)."""
    d = description.lower()
    if d.startswith(("saga", "franchise")) or re.search(r"\bs[ée]ries? de (films|romans|livres|jeux|bandes)", d):
        return None
    if re.search(r"bande dessin|roman|manga|jeu vid[ée]o|album|livre|comics", d) and not re.search(r"t[ée]l[ée]|anim|film", d):
        return None
    if re.match(r"\s*(mini-)?s[ée]rie|\s*feuilleton|\s*sitcom", d):
        return "série"
    if re.search(r"\b(t[ée]l[ée])?film\b", d):
        return "film"
    if re.search(r"\b(s[ée]rie|mini-s[ée]rie|feuilleton|sitcom)\b", d):
        return "série"
    return None


def search(query: str, limit: int = 5, series: bool = True) -> list[dict]:
    """Pages Wikipédia (fr) de films ET de séries qui correspondent : [{title, description, kind}]. Le titre exact
    passe devant (« La Flamme » : la série de 2020 avant « Flame », film de 1975)."""
    titles: list[str] = []
    for suffix in ((" film", " série") if series else (" film",)):
        url = ("https://fr.wikipedia.org/w/api.php?action=query&format=json&list=search&srlimit=%d&srsearch=%s"
               % (limit, urllib.parse.quote(query + suffix)))
        for r in _get(url).get("query", {}).get("search", []):
            if r["title"] not in titles:
                titles.append(r["title"])
    if not titles:
        return []
    url = ("https://fr.wikipedia.org/w/api.php?action=query&format=json&prop=description&titles="
           + urllib.parse.quote("|".join(titles)))
    pages = _get(url).get("query", {}).get("pages", {}).values()
    desc = {p["title"]: p.get("description", "") for p in pages}
    hits = [{"title": t, "description": desc.get(t, ""), "kind": kind_of(desc.get(t, ""))} for t in titles]
    hits = [h for h in hits if h["kind"]]
    want = _norm(query)
    base = lambda t: _norm(re.sub(r"\s*\([^)]*\)\s*$", "", t))
    exact = [h["title"] for h in hits if base(h["title"]) == want]
    views: dict[str, int] = {}
    if len(exact) > 1:   # plusieurs « La Flamme » : la plus consultée d'abord (la série de 2020, pas le film de 1926)
        try:
            url = ("https://fr.wikipedia.org/w/api.php?action=query&format=json&prop=pageviews&pvipdays=30&titles="
                   + urllib.parse.quote("|".join(exact)))
            views = {pg["title"]: sum(v or 0 for v in (pg.get("pageviews") or {}).values())
                     for pg in _get(url).get("query", {}).get("pages", {}).values()}
        except Exception:
            views = {}
    hits.sort(key=lambda h: (0, -views.get(h["title"], 0)) if h["title"] in exact else (1, 0))   # tri stable sinon
    return hits[:max(limit, 8)]


def search_with_posters(query: str, limit: int = 8) -> list[dict]:
    """Comme search, avec la jaquette de chaque film (Wikipédia anglais, où sont les affiches) pour choisir à l'œil."""
    hits = search(query, limit)
    if not hits:
        return []
    try:
        q = _get("https://fr.wikipedia.org/w/api.php?action=query&format=json&prop=langlinks&lllang=en&lllimit=max&titles="
                 + urllib.parse.quote("|".join(h["title"] for h in hits)))
        en = {p["title"]: (p.get("langlinks") or [{}])[0].get("*") for p in q.get("query", {}).get("pages", {}).values()}
        for h in hits:   # le résumé de la page anglaise donne l'affiche (la recherche groupée ne renvoie pas les affiches)
            name = en.get(h["title"])
            h["poster"] = None
            if name:
                try:
                    sm = _get("https://en.wikipedia.org/api/rest_v1/page/summary/" + urllib.parse.quote(name.replace(" ", "_")))
                    h["poster"] = (sm.get("thumbnail") or {}).get("source")
                except Exception:
                    pass
    except Exception:
        pass
    return hits


ROMAN = {"i": 1, "ii": 2, "iii": 3, "iv": 4, "v": 5, "vi": 6, "vii": 7, "viii": 8, "ix": 9, "x": 10}


def _nth_film(words: list[str]) -> str | None:
    """Nom qui finit par un numéro (« Harry Potter 4 », « Toy Story III ») : on retrouve la saga (Wikidata), on range
    ses films par numéro dans la saga, sinon par date de sortie, et on garde le n-ième."""
    if len(words) < 2:
        return None
    last = words[-1].lower()
    n = int(last) if last.isdigit() else ROMAN.get(last)
    if not n or n > 12:
        return None
    saga = " ".join(words[:-1])
    need = [w for w in _norm(saga) if w not in NOISE]
    if not need:
        return None
    for hit in search(saga, 6):   # un film de la saga, pour remonter à la saga elle-même
        if not all(w in set(_norm(hit["title"])) for w in need):
            continue
        qid = _get("https://fr.wikipedia.org/api/rest_v1/page/summary/" + urllib.parse.quote(hit["title"].replace(" ", "_"))).get("wikibase_item")
        if not qid:
            continue
        claims = _get(f"https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&props=claims&ids={qid}")["entities"][qid]["claims"]
        for c in claims.get("P179", []):
            series = (c["mainsnak"].get("datavalue") or {}).get("value", {}).get("id")
            if not series:
                continue
            query = ("SELECT ?film ?ord ?date ?page WHERE { ?film p:P179 ?st . ?st ps:P179 wd:%s . OPTIONAL { ?st pq:P1545 ?ord } "
                     "VALUES ?type { wd:Q11424 wd:Q29168811 wd:Q24869 wd:Q202866 } ?film wdt:P31 ?type . OPTIONAL { ?film wdt:P577 ?date } "
                     "?page schema:about ?film ; schema:isPartOf <https://fr.wikipedia.org/> . }" % series)
            rows = _get("https://query.wikidata.org/sparql?format=json&query=" + urllib.parse.quote(query), timeout=20)["results"]["bindings"]
            items = {}
            for r in rows:
                title = urllib.parse.unquote(r["page"]["value"].rsplit("/", 1)[-1]).replace("_", " ")
                ordv = r.get("ord", {}).get("value", "")
                key = (float(ordv) if re.fullmatch(r"\d+(\.\d+)?", ordv) else 999, r.get("date", {}).get("value", "9999"))
                items[title] = min(items.get(title, key), key)
            ranked = [t for t, _ in sorted(items.items(), key=lambda kv: kv[1])]
            if len(ranked) >= n:
                return ranked[n - 1]
        break
    return None


def guess(name: str) -> str | None:
    """Titre Wikipédia du film d'après le nom de la scène, ou None. On essaie le nom entier, puis en retirant les
    premiers mots (« Je suis Iron Man » -> « Iron Man ») ; un résultat n'est gardé que si tous les mots de son titre
    sont dans le nom de la scène (pas de film au hasard)."""
    words = clean_title(name).split()
    if words and (words[-1].isdigit() or words[-1].lower() in ROMAN):
        # d'abord un film dont le titre contient ce numéro (« Toy Story 3 »)…
        have = set(_norm(" ".join(words)))
        for hit in search(" ".join(words), 6):
            tw = _norm(re.sub(r"\s*\(.*?\)\s*", " ", hit["title"]))
            if words[-1].lower() in tw and all(w in have for w in tw if w not in NOISE):
                return hit["title"]
    try:   # … sinon le n-ième film de la saga (« Harry Potter 4 » -> la Coupe de feu)
        numbered = _nth_film(words)
    except Exception:
        numbered = None
    if numbered:
        return numbered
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
    # nom de la saga seul (« OSS 117 ») : le premier film dont le titre commence par ces mots
    key = [w for w in _norm(" ".join(words)) if w not in NOISE]
    if len(key) >= 2:
        hits = [h["title"] for h in search(" ".join(key), 8, series=False) if _norm(h["title"])[:len(key)] == key]
        if len(hits) > 1:   # plusieurs films de la saga : le plus consulté (« OSS 117 » -> Le Caire, pas celui de 1963)
            try:
                url = ("https://fr.wikipedia.org/w/api.php?action=query&format=json&prop=pageviews&pvipdays=30&titles="
                       + urllib.parse.quote("|".join(hits)))
                views = {p["title"]: sum(v or 0 for v in (p.get("pageviews") or {}).values())
                         for p in _get(url).get("query", {}).get("pages", {}).values()}
                hits.sort(key=lambda t: -views.get(t, 0))
            except Exception:
                pass
        if hits:
            return hits[0]
    return None


# catégories façon Netflix, d'après Wikidata (genres P136, studios P272, saga P179, pays P495)
CATS = [  # (nom, où chercher, mots)
    ("Marvel", "studio saga", ["marvel"]),
    ("DC", "studio saga", ["dc comics", "dc films", "dc extended", "dc studios"]),
    ("Disney", "studio", ["walt disney pictures", "walt disney animation", "pixar", "walt disney productions", "disneytoon"]),
    ("Super-héros", "genre", ["super-heros", "super heros"]),
    ("Animation", "genre", ["animation", "anime"]),
    ("Comédie", "genre", ["comedie", "parodi", "humour", "burlesque"]),
    ("Action", "genre", ["action"]),
    ("Aventure", "genre", ["aventure"]),
    ("Science-fiction", "genre", ["science-fiction", "science fiction"]),
    ("Horreur", "genre", ["horreur", "slasher", "epouvante"]),
    ("Drame", "genre", ["drame", "dramatique"]),
    ("Famille", "genre", ["familial", "pour enfants", "jeunesse"]),
    ("Films français", "pays", ["france"]),
]


def _plain(text: str) -> str:
    return unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()


def details(qid: str) -> dict:
    """Genres, studios, saga, durée, note et catégories d'un film (Wikidata)."""
    claims = _get(f"https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&props=claims&ids={qid}")["entities"][qid]["claims"]
    vals = lambda p: [c["mainsnak"].get("datavalue", {}).get("value") for c in claims.get(p, [])]
    ids = lambda p: [v["id"] for v in vals(p) if isinstance(v, dict) and "id" in v]
    want = {k: ids(k) for k in ("P136", "P272", "P179", "P495", "P31")}   # P31 : « long métrage d'animation »…
    every = sorted({i for v in want.values() for i in v})[:50]
    labels = {}
    if every:
        ents = _get("https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&props=labels&languages=fr|en&ids=" + "|".join(every))["entities"]
        for i, e in ents.items():
            lab = e.get("labels", {})
            labels[i] = (lab.get("fr") or lab.get("en") or {}).get("value", "")
    names = {k: [labels.get(i, "") for i in v if labels.get(i)] for k, v in want.items()}
    where = {"genre": names["P136"] + names["P31"], "studio": names["P272"], "saga": names["P179"], "pays": names["P495"]}
    cats = []
    for name, fields, words in CATS:
        hay = " | ".join(_plain(x) for f in fields.split() for x in where[f])
        if any(w in hay for w in words):
            cats.append(name)
    # genres lisibles : « film ou téléfilm d'aventure » -> « Aventure »
    genres = []
    for g in names["P136"]:
        g = re.sub(r"^(film|téléfilm|cinéma)( et téléfilm| ou téléfilm)?\s+(de |d'|d’)?", "", g, flags=re.I).strip()
        if g and g.lower() not in (x.lower() for x in genres):
            genres.append(g[:1].upper() + g[1:])
    minutes = None
    for v in vals("P2047"):
        try:
            minutes = int(float(v["amount"])); break
        except Exception:
            continue
    rating = None
    for v in vals("P444"):
        m = re.match(r"^\s*(\d+(?:[.,]\d)?)\s*/\s*10\s*$", str(v))
        if m:
            rating = m.group(1).replace(".", ","); break
    tmdb = next((str(v) for v in vals("P4947") if v), "")
    logo_file = next((str(v) for v in vals("P154") if v), "")   # logo du titre (Wikimedia Commons), sans clé
    imdb = next((str(v) for v in vals("P345") if str(v).startswith("tt")), "")
    return {"genres": genres[:4], "studios": names["P272"][:3], "saga": (names["P179"] or [""])[0], "minutes": minutes,
            "rating": rating, "cats": cats, "tmdb_id": tmdb, "logo_file": logo_file, "imdb": imdb}


# ------------------------------------------------------------------ images HD sans clé (Cinemeta / Metahub)
# Catalogue public de Stremio : par identifiant IMDb, image de fond 1920×1080 sans texte, affiche, logo transparent.
METAHUB = "https://images.metahub.space/%s/large/%s/img"


def _width(path: Path) -> int:
    try:
        from PIL import Image
        return Image.open(path).width
    except Exception:
        return 0


def _landscape(path: Path) -> bool:
    """Image plus large que haute : ce n'est pas une affiche (souvent le logo du titre pris sur Wikipédia)."""
    try:
        from PIL import Image
        w, h = Image.open(path).size
        return w > h
    except Exception:
        return False


def metahub_enrich(film: dict, folder: Path) -> dict:
    imdb = film.get("imdb")
    if not imdb:   # pas d'identifiant dans Wikidata : recherche par titre (et année) dans Cinemeta
        hits = _get("https://v3-cinemeta.strem.io/catalog/%s/top/search=%s.json"
                    % ("series" if film.get("kind") == "série" else "movie", urllib.parse.quote(film["title"])), timeout=10).get("metas", [])
        year = str(film.get("year") or "")
        hit = next((h for h in hits if year and str(h.get("releaseInfo", "")).startswith(year)), None) or (hits[:1] or [None])[0]
        imdb = (hit or {}).get("imdb_id") or (hit or {}).get("id", "")
        if not str(imdb).startswith("tt"):
            return film
        film["imdb"] = imdb
    tmp = folder / "poster.hd.jpg"
    if _save(METAHUB % ("poster", imdb), tmp) and (_width(tmp) > _width(folder / "poster.jpg") or _landscape(folder / "poster.jpg")):
        tmp.replace(folder / "poster.jpg"); film["poster"] = True
    tmp.unlink(missing_ok=True)
    if _save(METAHUB % ("background", imdb), folder / "backdrop.jpg"):
        if _width(folder / "backdrop.jpg") >= 1000:
            film["backdrop"] = True
        else:
            (folder / "backdrop.jpg").unlink(missing_ok=True)
    tmp = folder / "logo.hd.png"
    if _save(METAHUB % ("logo", imdb), tmp):
        ok, dark = check_logo(tmp)
        if ok:
            tmp.replace(folder / "logo.png"); film["logo"], film["logo_dark"] = True, dark
    tmp.unlink(missing_ok=True)
    return film


# ------------------------------------------------------------------ TMDB (logo du titre, image de fond, jaquette fr)
# Clé gratuite : themoviedb.org -> Paramètres -> API. Clé v3 (32 caractères) ou jeton v4 (commence par « eyJ »).
TMDB_GENRES = {"Animation": "Animation", "Comédie": "Comédie", "Action": "Action", "Aventure": "Aventure",
               "Science-Fiction": "Science-fiction", "Horreur": "Horreur", "Drame": "Drame", "Familial": "Famille"}
STUDIO_CATS = [("Marvel", ["marvel"]), ("DC", ["dc comics", "dc films", "dc entertainment", "dc studios"]),
               ("Disney", ["walt disney pictures", "walt disney animation", "pixar"])]


def _tmdb(key: str, path: str, **params) -> dict:
    headers = dict(UA)
    if key.startswith("eyJ"):
        headers["Authorization"] = "Bearer " + key
    else:
        params["api_key"] = key
    url = "https://api.themoviedb.org/3" + path + ("?" + urllib.parse.urlencode(params) if params else "")
    return json.load(urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=10))


def _save(url: str, target: Path) -> bool:
    try:
        data = urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=20).read()
        if len(data) > 1500:
            target.write_bytes(data)
            return True
    except Exception:
        pass
    return False


def check_logo(path: Path) -> tuple[bool, bool]:
    """(utilisable, foncé). Un logo doit avoir un fond transparent (sinon c'est un rectangle : on le jette) ;
    un logo foncé (souvent noir) sera affiché en blanc sur le fond sombre de l'accueil."""
    data = path.read_bytes() if path.exists() else b""
    if data[1:4] != b"PNG":   # signature des fichiers PNG
        path.unlink(missing_ok=True)
        return False, False
    try:
        from PIL import Image
        img = Image.open(path).convert("RGBA")
        img.thumbnail((200, 200))
        px = [p for p in img.getdata() if p[3] > 128]
        if len(px) > 0.97 * img.width * img.height or not px:   # pas de transparence : pas un vrai logo
            path.unlink(missing_ok=True)
            return False, False
        lum = sum(0.299 * r + 0.587 * g + 0.114 * b for r, g, b, _ in px) / (255 * len(px))
        return True, lum < 0.35
    except Exception:
        return True, True   # sans Pillow : on l'affiche en blanc, lisible quoi qu'il arrive


def tmdb_enrich(key: str, film: dict, folder: Path) -> dict:
    """Complète la fiche avec TMDB : résumé et genres en français, accroche, durée, note, logo, image de fond."""
    mid = film.get("tmdb_id")
    kind = "tv" if film.get("kind") == "série" else "movie"
    if not mid:
        year = {("first_air_date_year" if kind == "tv" else "year"): film["year"]} if film.get("year") else {}
        hits = _tmdb(key, f"/search/{kind}", query=film["title"], language="fr-FR", **year)
        mid = str(hits["results"][0]["id"]) if hits.get("results") else ""
    if not mid:
        return film
    m = _tmdb(key, f"/{kind}/{mid}", language="fr-FR")
    if kind == "tv" and not m.get("runtime"):
        m["runtime"] = (m.get("episode_run_time") or [None])[0]
    imgs = _tmdb(key, f"/{kind}/{mid}/images", include_image_language="fr,en,null")
    pick = lambda items, langs: next((i for lang in langs for i in sorted(items, key=lambda x: -x.get("vote_average", 0))
                                      if i.get("iso_639_1") == lang), None)
    base = "https://image.tmdb.org/t/p/"
    logo = pick(imgs.get("logos", []), ["fr", "en", None])
    back = pick(imgs.get("backdrops", []), [None, "fr", "en"])
    post = pick(imgs.get("posters", []), ["fr", "en", None])
    out = dict(film)
    if logo and _save(base + "w500" + logo["file_path"], folder / "logo.png"):
        out["logo"], out["logo_dark"] = check_logo(folder / "logo.png")
    out["backdrop"] = bool(back) and _save(base + "w1280" + back["file_path"], folder / "backdrop.jpg")
    if post and _save(base + "w500" + post["file_path"], folder / "poster.jpg"):
        out["poster"] = True
    if m.get("overview"):
        out["synopsis"] = m["overview"]
    out["tagline"] = m.get("tagline") or ""
    if m.get("runtime"):
        out["minutes"] = m["runtime"]
    if m.get("vote_average"):
        out["rating"] = ("%.1f" % m["vote_average"]).replace(".", ",")
    names = [g["name"] for g in m.get("genres", [])]
    if names:
        out["genres"] = names[:4]
    cats = list(out.get("cats") or [])
    for g in names:
        c = TMDB_GENRES.get(g)
        if c and c not in cats:
            cats.append(c)
    companies = " | ".join(_plain(c.get("name", "")) for c in m.get("production_companies", []))
    for name, words in STUDIO_CATS:
        if name not in cats and any(w in companies for w in words):
            cats.append(name)
    out["cats"] = cats
    out["tmdb_id"], out["source"] = mid, "tmdb"
    return out


def fetch(title: str, folder: Path, tmdb_key: str = "") -> dict:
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
            urls = ([f"{m.group(1)}/thumb/{m.group(2)}/{m.group(3)}/{w}px-{m.group(3)}" for w in (960, 500)] if m else []) + [poster]   # la plus grande qui existe : elle sert aussi d image de fond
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
    name = re.sub(r"\s*\(((télé)?film|(mini-)?série)[^)]*\)\s*$", "", summary.get("title", title))
    kind = kind_of(description) or ("série" if re.search(r"\((mini-)?série", title) else "film")
    extra = {"genres": [], "studios": [], "saga": "", "minutes": None, "rating": None, "cats": []}
    if summary.get("wikibase_item"):
        try:
            extra = details(summary["wikibase_item"])
        except Exception:
            pass
    film = {"title": name, "wiki": title, "year": year.group(0) if year else "", "about": description,
            "synopsis": summary.get("extract", ""), "poster": saved, "logo": False, "backdrop": False, "tagline": "", **extra,
            "kind": kind,
            "v": FICHE_VERSION}
    if film.get("logo_file"):   # logo du titre depuis Wikimedia Commons (converti en PNG de 800 px de large)
        if _save("https://commons.wikimedia.org/wiki/Special:FilePath/" + urllib.parse.quote(film["logo_file"])
                 + "?width=800", folder / "logo.png"):
            film["logo"], film["logo_dark"] = check_logo(folder / "logo.png")
    try:
        film = metahub_enrich(film, folder)
    except Exception:   # pas d'internet… : la fiche Wikipédia reste
        pass
    if tmdb_key:
        try:
            film = tmdb_enrich(tmdb_key, film, folder)
        except Exception as exc:   # mauvaise clé, pas d'internet… : la fiche Wikipédia reste
            film["tmdb_error"] = str(exc)[:200]
    return film
