"""Studio de doublage : n'importe quelle vidéo, sans les voix d'origine, avec une bande rythmo par personne.

1. La vidéo est séparée : les voix d'un côté, l'ambiance (musique, bruits) de l'autre (Demucs).
2. Les voix sont transcrites mot à mot avec leur minutage.
3. Le nombre de personnes qui parlent est détecté, et chaque mot est attribué à sa personne.
4. Dans le navigateur, chacun enregistre ses répliques en suivant sa bande ; les prises arrivent ici.
5. Les prises sont mixées avec l'ambiance sur l'image d'origine.
"""
from __future__ import annotations

import base64
import io
import json
import os
import re
import shutil
import threading
import time
import urllib.request
import uuid
from importlib import import_module
from importlib.util import find_spec
from pathlib import Path

from fastapi import APIRouter, Body, HTTPException, Request
from fastapi.responses import FileResponse, Response

import api as engine
import films
import studio_core as core
from core.utils.config_utils import load_key_or, update_key
from core.utils.models import _2_CLEANED_CHUNKS, _BACKGROUND_AUDIO_FILE, _VOCAL_AUDIO_FILE

ROOT = Path(__file__).resolve().parent
STUDIO = ROOT / "studio"
UPLOADS = ROOT / "uploads"
PROJECT_ID = re.compile(r"^[\w .()'-]{1,120}$")
TAKE_TYPES = {"webm", "ogg", "mp4", "m4a", "wav", "mp3"}
STEP_LABELS = ("Prepare input", "Studio: separation", "Studio: build", "Studio: speakers")

router = APIRouter(prefix="/api/studio")
clear_output = None  # donné par web.py : range le travail précédent avant d'en commencer un nouveau
jobs: dict[str, dict] = {}  # détection des personnes relancée à la main, par projet
lock = threading.Lock()


def project(project_id: str) -> Path:
    if not PROJECT_ID.match(project_id) or project_id.startswith("."):
        raise HTTPException(422, "Projet invalide")
    path = STUDIO / project_id
    if not (path / "meta.json").is_file():
        raise HTTPException(404, "Projet introuvable")
    return path


def read(path: Path, name: str, default):
    file = path / name
    return json.loads(file.read_text(encoding="utf-8")) if file.exists() else default


def write(path: Path, name: str, data):
    tmp = path / f".{name}.tmp"
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path / name)


# ------------------------------------------------------------------ préparation

def _demucs_transcribe():
    """Secours : la transcription du moteur avec sa propre séparation des voix (Demucs), qui produit aussi l'ambiance."""
    if find_spec("demucs") is None:
        raise RuntimeError("La séparation voix / ambiance n'a pas pu se faire, et son secours (Demucs) n'est pas installé. "
                           "Relance Studio Rythmo : l'installation se répare automatiquement.")
    before = load_key_or("demucs", False)
    update_key("demucs", True)
    try:
        import_module("core._2_asr").transcribe()
    finally:
        update_key("demucs", before)
    if not Path(_BACKGROUND_AUDIO_FILE).exists():
        raise RuntimeError("L'ambiance n'a pas pu être séparée des voix.")


def _separate_and_transcribe(project_dir: Path):
    """Une seule séparation des voix : Mel-RoFormer en pleine qualité sur le son d'origine, et la transcription lit
    directement ces voix (avant, Demucs refaisait une séparation pour elle). Demucs ne sert plus qu'en secours."""
    from core._1_ytdlp import find_media_file
    media = Path(find_media_file()[0])
    project_dir.mkdir(parents=True, exist_ok=True)
    hq_ambiance, hq_vocals = project_dir / "_ambiance.wav", project_dir / "_vocals.wav"
    error_file = project_dir / "_separation_error.txt"
    error_file.unlink(missing_ok=True)
    try:
        core.separate_voices(media, hq_ambiance, hq_vocals)
    except Exception as exc:
        error = f"{type(exc).__name__}: {exc}"[:300]   # affiché dans Mixage : le repli ne doit pas passer inaperçu
        print(f"Séparation haute qualité impossible, repli sur Demucs : {error}")
        error_file.write_text(error, encoding="utf-8")
        for f in (hq_ambiance, hq_vocals):
            f.unlink(missing_ok=True)
        _demucs_transcribe()
        return
    import_module("core._2_asr").transcribe(vocals=hq_vocals)


def _build(project_dir: Path, title: str):
    from core._1_ytdlp import find_media_file
    import pandas as pd
    media = Path(find_media_file()[0])
    project_dir.mkdir(parents=True, exist_ok=True)
    (project_dir / "clips").mkdir(exist_ok=True)

    # Lisible par tous les navigateurs, téléphones compris : H.264 + AAC dans du MP4
    h264 = core.probe(media, "v:0", "stream=codec_name") == "h264"
    video = ["-c:v", "copy"] if h264 else ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"]
    core.ffmpeg("-i", str(media), "-map", "0:v:0", "-map", "0:a:0", *video, "-c:a", "aac", "-b:a", "160k",
                "-movflags", "+faststart", str(project_dir / "original.mp4"))
    # Ambiance sans les voix : celle de la séparation RoFormer faite pour la transcription, ou celle de Demucs (secours)
    hq_ambiance, hq_vocals = project_dir / "_ambiance.wav", project_dir / "_vocals.wav"
    error_file = project_dir / "_separation_error.txt"
    if hq_ambiance.exists() and hq_vocals.exists():
        ambiance, vocals, separation, separation_error = hq_ambiance, hq_vocals, "roformer", None
    else:
        ambiance, vocals, separation = Path(_BACKGROUND_AUDIO_FILE), Path(_VOCAL_AUDIO_FILE), "demucs"
        separation_error = error_file.read_text(encoding="utf-8") if error_file.exists() else "séparation haute qualité absente"
    error_file.unlink(missing_ok=True)
    core.ffmpeg("-i", str(project_dir / "original.mp4"), "-i", str(ambiance), "-map", "0:v:0", "-map", "1:a:0",
                "-c:v", "copy", "-c:a", "aac", "-b:a", "256k", "-shortest", "-movflags", "+faststart",
                str(project_dir / "ambiance.mp4"))
    core.ffmpeg("-i", str(vocals), "-c:a", "aac", "-b:a", "160k", str(project_dir / "vocals.m4a"))
    for tmp in (project_dir / "_ambiance.wav", project_dir / "_vocals.wav"):
        tmp.unlink(missing_ok=True)

    words = []
    for _, row in pd.read_excel(_2_CLEANED_CHUNKS).iterrows():
        text = str(row["text"]).strip().strip('"').strip()
        if text and row["start"] == row["start"] and row["end"] == row["end"]:  # pas de valeur vide
            words.append({"w": text, "s": round(float(row["start"]), 3), "e": round(float(row["end"]), 3), "sp": 0})
    write(project_dir, "words.json", words)
    write(project_dir, "clips.json", [])
    duration = float(core.probe(project_dir / "original.mp4", "v:0", "format=duration") or 0) or None
    write(project_dir, "meta.json", {"title": title, "created": time.time(), "duration": duration, "separation": separation,
                                     **({"separation_error": separation_error} if separation_error else {}),
                                     "speakers": core.speakers_meta(1), "latency_ms": 0, "published": False,
                                     "mix": {"voice": 1.2, "ambience": 1.0, "keep_original": True, "original": 1.0}})


def _speakers(project_dir: Path, num: int = -1, progress=None):
    """Compte les personnes et attribue chaque mot. Si la détection échoue, tout reste à une personne."""
    words = read(project_dir, "words.json", [])
    meta = read(project_dir, "meta.json", {})
    try:
        core.fix_punctuation(words)  # « quoi » « ? Ou » -> « quoi ? » « Ou » : aussi pour les vidéos déjà préparées
        segments = core.diarize(project_dir / "vocals.m4a", num, progress, words)
        count = core.assign_speakers(words, segments)
        meta.pop("speakers_error", None)
    except Exception as exc:
        for w in words:
            w["sp"] = 0
        count = 1
        meta["speakers_error"] = f"Détection des personnes impossible ({exc}). Tu peux les attribuer à la main."
    meta["speakers"] = core.speakers_meta(count, meta.get("speakers"))
    write(project_dir, "words.json", words)
    write(project_dir, "meta.json", meta)


def _start_prep(data: dict) -> str:
    """Lance la préparation d'une vidéo envoyée (4 étapes) ; renvoie l'identifiant de la future scène."""
    with engine.operation_lock:
        if engine.runner.is_active:
            raise HTTPException(409, "Un traitement est déjà en cours.")
        source = Path(str(data.get("source", ""))).resolve()
        if not source.is_file() or source.parent != UPLOADS.resolve():
            raise HTTPException(422, "Vidéo introuvable : renvoie-la.")
        if data.get("source_language"):
            update_key("whisper.language", str(data["source_language"]))
        count = int(data.get("speakers", -1) or -1)
        title = re.sub(r"[^\w .()'-]", "", source.stem).strip() or "Projet"
        project_id = f"{title[:80]} {time.strftime('%d-%m %Hh%M')}"
        if (STUDIO / project_id).exists():   # deux vidéos du même nom dans la même minute
            project_id = f"{title[:76]} {time.strftime('%d-%m %Hh%M')} {uuid.uuid4().hex[:3]}"
        project_dir = STUDIO / project_id

        def prepare():
            clear_output()
            engine.prepare_input(str(source), "replace")
            source.unlink(missing_ok=True)

        engine.runner.start([
            (STEP_LABELS[0], prepare),
            (STEP_LABELS[1], lambda: _separate_and_transcribe(project_dir)),
            (STEP_LABELS[2], lambda: _build(project_dir, title)),
            (STEP_LABELS[3], lambda: _speakers(project_dir, count)),
        ])
        return project_id


@router.post("", status_code=202)
def create(data: dict = Body(...)):
    return {"id": _start_prep(data)}


# File de préparation tenue par le serveur : elle continue même si la page est fermée ou rechargée, et les
# modèles d'IA restent chargés d'une vidéo à l'autre (libérés à la fin de la file).
QUEUE = {"waiting": [], "current": None, "done": [], "failed": [], "running": False, "total": 0}
queue_lock = threading.Lock()


def _queue_state():
    with queue_lock:
        return {"running": QUEUE["running"], "current": QUEUE["current"], "total": QUEUE["total"],
                "waiting": [item["name"] for item in QUEUE["waiting"]],
                "done": list(QUEUE["done"]), "failed": list(QUEUE["failed"]),
                "position": len(QUEUE["done"]) + len(QUEUE["failed"]) + (1 if QUEUE["current"] else 0)}


def _warm(on: bool):
    try:
        from core.asr_backend import qwen_asr_local
        (qwen_asr_local.keep_warm if on else qwen_asr_local.release_warm)()
    except Exception as exc:
        print(f"Modèles de transcription : {exc}")
    (core.keep_warm if on else core.release_warm)()


def _queue_worker():
    _warm(True)
    try:
        while True:
            with queue_lock:
                if not QUEUE["waiting"]:
                    QUEUE["current"] = None
                    break
                item = QUEUE["waiting"].pop(0)
                QUEUE["current"] = item["name"]
            while engine.runner.is_active:   # une préparation lancée autrement : on attend qu'elle finisse
                time.sleep(1)
            try:
                project_id = _start_prep(item)
            except HTTPException as exc:
                with queue_lock:
                    QUEUE["failed"].append({"name": item["name"], "error": exc.detail})
                continue
            while engine.runner.is_active:
                time.sleep(1)
            if engine.runner.state != "completed":
                with queue_lock:
                    QUEUE["failed"].append({"name": item["name"], "error": engine.runner.error_msg or "Préparation arrêtée."})
                if engine.runner.state == "stopped":   # arrêt demandé : le reste de la file est abandonné
                    with queue_lock:
                        QUEUE["waiting"].clear()
                continue
            film = None
            try:   # la fiche du film tout de suite (affiche, image HD, logo, catégories)
                film = (film_auto(project_id) or {}).get("film")
            except Exception as exc:
                print(f"Fiche du film de {project_id} : {exc}")
            with queue_lock:
                QUEUE["done"].append({"name": item["name"], "id": project_id, "film": (film or {}).get("title")})
    finally:
        _warm(False)
        with queue_lock:
            QUEUE["running"] = False


@router.post("/queue", status_code=202)
def queue_add(data: dict = Body(...)):
    """Ajoute des vidéos envoyées à la file : [{source, name, source_language, speakers}]."""
    items = []
    for item in data.get("items") or []:
        source = Path(str(item.get("source", ""))).resolve()
        if not source.is_file() or source.parent != UPLOADS.resolve():
            raise HTTPException(422, f"Vidéo introuvable : {item.get('name') or source.name}")
        items.append({"source": str(source), "name": str(item.get("name") or source.name)[:120],
                      "source_language": item.get("source_language"), "speakers": item.get("speakers", -1)})
    if not items:
        raise HTTPException(422, "Aucune vidéo à préparer.")
    with queue_lock:
        if not QUEUE["running"]:   # nouvelle file : on repart de zéro
            QUEUE.update(done=[], failed=[], total=0)
        QUEUE["waiting"].extend(items)
        QUEUE["total"] += len(items)
        start = not QUEUE["running"]
        QUEUE["running"] = True
    if start:
        threading.Thread(target=_queue_worker, daemon=True, name="file-studio").start()
    return _queue_state()


@router.get("/queue")
def queue_get():
    return _queue_state()


@router.delete("/queue")
def queue_clear():
    """Retire les vidéos pas encore commencées (celle en cours continue)."""
    with queue_lock:
        dropped = QUEUE["waiting"][:]
        QUEUE["waiting"].clear()
        QUEUE["total"] -= len(dropped)
    for item in dropped:
        Path(item["source"]).unlink(missing_ok=True)
    return _queue_state()


# ------------------------------------------------------------------ projets

def _finals(project_dir: Path):
    return sorted((p.name for p in project_dir.glob("final_*.mp4")), reverse=True)


@router.get("")
def projects():
    items = []
    if STUDIO.exists():
        for path in STUDIO.iterdir():
            if path.is_dir() and (path / "meta.json").exists():
                meta = read(path, "meta.json", {})
                items.append({"id": path.name, "title": meta.get("title", path.name), "created": meta.get("created", 0),
                              "duration": meta.get("duration"), "speakers": len([s for s in meta.get("speakers", []) if not s.get("vo")]) or 1,
                              "finals": _finals(path), "clips": len(read(path, "clips.json", [])),
                              "film": meta.get("film"),
                              "players": meta.get("players"),   # nombre de personnes pour jouer la scène (tag), sinon None
                              # dans la Bibliothèque (et Jouer) seulement une fois validée dans Préparer ;
                              # les vidéos d'avant ce réglage y restent si elles sont prêtes
                              "published": bool(meta.get("published", (path / "ambiance.mp4").exists())),
                              "film_checked": _film_done(meta)})
    return sorted(items, key=lambda item: item["created"], reverse=True)


# ------------------------------------------------------------------ film de la scène (accueil façon Netflix)

def _film_done(meta: dict) -> bool:
    """Fiche à jour ? Sinon l'accueil la (re)demande : fiche jamais cherchée, sans catégories, ou sans TMDB alors qu'une clé existe."""
    if not meta.get("film_checked") or meta.get("film_refresh") or _recheck(meta):
        return False
    film = meta.get("film")
    if not film or film.get("source") == "manual":   # fiche remplie à la main : jamais refaite toute seule
        return True
    if "cats" not in film or film.get("v", 0) < films.FICHE_VERSION:
        return False
    return film.get("source") == "tmdb" or bool(film.get("tmdb_error")) or not str(load_key_or("tmdb.api_key", "") or "").strip()


@router.get("/film/search")
def film_search(q: str):
    try:
        return films.search_with_posters(q.strip(), 8) if q.strip() else []
    except Exception as exc:
        raise HTTPException(502, f"Wikipédia injoignable : {exc}") from exc


def _recheck(meta: dict) -> bool:
    """Aucun film trouvé par une recherche plus ancienne (« oss117 ») : on recherche avec la version actuelle."""
    return not meta.get("film") and not meta.get("film_manual") and int(meta.get("film_checked") or 0) < films.FICHE_VERSION


def _set_film(path: Path, wiki: str | None, manual: bool):
    film = films.fetch(wiki, path, str(load_key_or("tmdb.api_key", "") or "").strip()) if wiki else None
    with lock:
        meta = read(path, "meta.json", {})
        old = meta.get("film") or {}
        if film and old.get("title_in_art") and old.get("wiki") == film.get("wiki"):
            film["title_in_art"] = True   # réglage fait à la main sur la fiche : gardé quand la fiche est refaite
        meta["film"], meta["film_checked"] = film, films.FICHE_VERSION
        meta.pop("film_refresh", None)
        if manual:
            meta["film_manual"] = True
        write(path, "meta.json", meta)
    if not film:
        for name in ("poster.jpg", "logo.png", "backdrop.jpg"):
            (path / name).unlink(missing_ok=True)
    return film


@router.post("/films/refresh")
def films_refresh():
    """Après l'ajout (ou le changement) de la clé TMDB : toutes les fiches seront refaites à la prochaine visite de Jouer."""
    n = 0
    if STUDIO.exists():
        for path in STUDIO.iterdir():
            if (path / "meta.json").exists():
                with lock:
                    meta = read(path, "meta.json", {})
                    if meta.get("film"):
                        meta["film_refresh"] = True
                        write(path, "meta.json", meta)
                        n += 1
    return {"films": n}


@router.post("/films/rescan")
def films_rescan():
    """Réglages → « Rechercher les fiches de toutes les scènes » : chaque fiche sera refaite (film choisi à la main
    gardé), et les scènes sans film cherchées à nouveau. Renvoie les scènes, à passer une par une à /film/auto."""
    ids = []
    if STUDIO.exists():
        for path in sorted(STUDIO.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
            if not (path / "meta.json").exists():
                continue
            with lock:
                meta = read(path, "meta.json", {})
                if (meta.get("film") or {}).get("source") == "manual":
                    continue   # fiche remplie à la main : on n'y touche pas
                if meta.get("film"):
                    meta["film_refresh"] = True
                elif meta.get("film_manual"):
                    continue   # « aucun film » choisi à la main : on n'y touche pas
                else:
                    meta["film_checked"] = 0
                write(path, "meta.json", meta)
            ids.append(path.name)
    return {"ids": ids}


@router.post("/{project_id}/film/auto")
def film_auto(project_id: str):
    """Devine le film d'après le nom de la scène (une seule fois par scène, sauf si on l'a choisi à la main)."""
    path = project(project_id)
    meta = read(path, "meta.json", {})
    film = meta.get("film")
    if film and film.get("source") == "manual":
        return {"film": film}
    has_tmdb = bool(str(load_key_or("tmdb.api_key", "") or "").strip())
    if film and ("cats" not in film or meta.get("film_refresh") or film.get("v", 0) < films.FICHE_VERSION
                 or (has_tmdb and film.get("source") != "tmdb" and not film.get("tmdb_error"))):
        # fiche d'avant les catégories, ou clé TMDB ajoutée depuis : on la complète (logo, image de fond…)
        try:
            return {"film": _set_film(path, film["wiki"], manual=bool(meta.get("film_manual")))}
        except Exception as exc:
            return {"film": film, "error": str(exc)}
    if (meta.get("film_checked") and not _recheck(meta)) or meta.get("film_manual"):
        return {"film": film}
    try:
        wiki = films.guess(meta.get("title") or project_id)
        return {"film": _set_film(path, wiki, manual=False)}
    except Exception as exc:   # pas d'internet : on réessaiera plus tard
        return {"film": None, "error": str(exc)}


@router.put("/{project_id}/film")
def film_set(project_id: str, data: dict = Body(...)):
    """Film choisi à la main dans Préparer (titre de la page Wikipédia), ou aucun."""
    path = project(project_id)
    try:
        return {"film": _set_film(path, (data.get("wiki") or "").strip() or None, manual=True)}
    except Exception as exc:
        raise HTTPException(502, f"Wikipédia injoignable : {exc}") from exc


def _image_in(value: str, target: Path, max_bytes: int = 15_000_000) -> bool:
    """Image donnée à la main : « data:image/…;base64,… » (fichier choisi ou collé) ou adresse http(s)."""
    value = (value or "").strip()
    try:
        if value.startswith("data:image/"):
            data = base64.b64decode(value.split(",", 1)[1])
        elif value.startswith(("http://", "https://")):
            req = urllib.request.Request(value, headers=films.UA)
            data = urllib.request.urlopen(req, timeout=20).read(max_bytes + 1)
        else:
            return False
        if not 2000 < len(data) <= max_bytes:
            return False
        from PIL import Image
        img = Image.open(io.BytesIO(data))
        img.load()
        if target.suffix == ".png":
            img.convert("RGBA").save(target, "PNG")
        else:
            img.convert("RGB").save(target, "JPEG", quality=92)
        return True
    except Exception:
        return False


@router.put("/{project_id}/film/manual")
def film_manual(project_id: str, data: dict = Body(...)):
    """Fiche remplie à la main (film ou série introuvable) : titre, année, résumé et images (fichier ou adresse).
    Une image laissée vide garde celle déjà là ; « remove_<nom> » l'enlève."""
    path = project(project_id)
    title = str(data.get("title") or "").strip()[:120]
    if not title:
        raise HTTPException(400, "Il faut au moins un titre")
    with lock:
        meta = read(path, "meta.json", {})
    old = meta.get("film") or {}
    film = {"title": title, "wiki": None, "year": str(data.get("year") or "").strip()[:4],
            "about": str(data.get("about") or "").strip()[:200], "synopsis": str(data.get("synopsis") or "").strip()[:3000],
            "kind": "série" if data.get("kind") == "série" else "film", "tagline": "", "genres": [], "studios": [], "saga": "",
            "minutes": None, "rating": None, "cats": list(old.get("cats") or []), "source": "manual", "v": films.FICHE_VERSION,
            "poster": bool(old.get("poster")) and (path / "poster.jpg").exists(),
            "backdrop": bool(old.get("backdrop")) and (path / "backdrop.jpg").exists(),
            "logo": bool(old.get("logo")) and (path / "logo.png").exists(), "logo_dark": bool(old.get("logo_dark"))}
    for key, name in (("poster", "poster.jpg"), ("backdrop", "backdrop.jpg"), ("logo", "logo.png")):
        if data.get(f"remove_{key}"):
            (path / name).unlink(missing_ok=True)
            film[key] = False
        elif data.get(key):
            if not _image_in(str(data[key]), path / name):
                raise HTTPException(400, f"Image illisible pour « {dict(poster='affiche', backdrop='image de fond', logo='logo')[key]} »")
            film[key] = True
            if key == "logo":
                film["logo"], film["logo_dark"] = films.check_logo(path / name)
                film["logo"] = True
    film["title_in_art"] = bool(old.get("title_in_art"))
    film["rev"] = int(time.time())   # nouvelle adresse des images : pas de vieille affiche gardée par le navigateur
    with lock:
        meta = read(path, "meta.json", {})
        meta["film"], meta["film_checked"], meta["film_manual"] = film, films.FICHE_VERSION, True
        meta.pop("film_refresh", None)
        write(path, "meta.json", meta)
    return {"film": film}


@router.get("/cult/{imdb}")
def cult_poster(imdb: str):
    """Visuel sans texte (full art 1920×1080) d'un film culte pour les jaquettes « Nombre de personnes »
    (catalogue public Metahub, gardé sur le PC)."""
    if not re.fullmatch(r"tt\d{6,9}", imdb):
        raise HTTPException(404, "Affiche inconnue")
    cache = STUDIO.parent / "cache" / "cult"
    cache.mkdir(parents=True, exist_ok=True)
    path = cache / f"{imdb}-art.jpg"
    if not path.exists() and not films._save(films.METAHUB % ("background", imdb), path):
        raise HTTPException(404, "Affiche introuvable")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "max-age=604800"})


@router.post("/{project_id}/players")
def set_players(project_id: str, data: dict = Body(...)):
    """Tag « nombre de personnes » de la scène (1 à 5, 5 = cinq et plus) ; 0 ou rien = retiré (on reprend le nombre de
    personnages détectés)."""
    path = project(project_id)
    n = int(data.get("n") or 0)
    with lock:
        meta = read(path, "meta.json", {})
        if 1 <= n <= 5:
            meta["players"] = n
        else:
            meta.pop("players", None)
        write(path, "meta.json", meta)
    return {"players": meta.get("players")}


@router.post("/{project_id}/film/title-in-art")
def film_title_in_art(project_id: str, data: dict = Body(...)):
    """L'image de fond du film porte déjà son titre : l'accueil ne pose pas le logo par-dessus."""
    path = project(project_id)
    with lock:
        meta = read(path, "meta.json", {})
        if meta.get("film"):
            meta["film"]["title_in_art"] = bool(data.get("on"))
            write(path, "meta.json", meta)
    return {"ok": True}


@router.get("/{project_id}")
def get_project(project_id: str):
    path = project(project_id)
    meta = read(path, "meta.json", {})
    meta.setdefault("speakers", core.speakers_meta(1))
    words = read(path, "words.json", [])
    for w in words:
        w.setdefault("sp", 0)
    meta.setdefault("published", (path / "ambiance.mp4").exists())
    return {"id": project_id, **meta, "words": words, "clips": read(path, "clips.json", []),
            "finals": _finals(path), "job": jobs.get(project_id)}


def _speaker_extra(s: dict) -> dict:
    """Réglages de présentation d'une personne : image choisie à la main (seconde de la vidéo), et « pas dans la
    présentation » (intro: False ; absent = elle y est)."""
    extra = {}
    if isinstance(s.get("portrait"), (int, float)) and not isinstance(s.get("portrait"), bool):
        extra["portrait"] = round(float(s["portrait"]), 2)
    if s.get("intro") is False:
        extra["intro"] = False
    if s.get("vo") is True:   # « voix d'origine » : on ne le double pas, sa vraie voix reste dans la scène
        extra["vo"] = True
    return extra


@router.put("/{project_id}")
def update_project(project_id: str, data: dict = Body(...)):
    """Texte corrigé, réplique donnée à une autre personne, noms, réglages du mixage."""
    path = project(project_id)
    with lock:
        meta = read(path, "meta.json", {})
        if "words" in data:
            ids = {s["id"] for s in data.get("speakers") or meta.get("speakers", [])}
            words = [{"w": str(w["w"]).strip()[:40], "s": float(w["s"]), "e": float(w["e"]),
                      "sp": int(w.get("sp", 0)) if int(w.get("sp", 0)) in ids else 0,
                      **({"nl": 1} if w.get("nl") else {})}   # bulle coupée à la main dans Préparer
                     for w in data["words"] if str(w.get("w", "")).strip()]
            write(path, "words.json", sorted(words, key=lambda w: w["s"]))
        if "speakers" in data:
            meta["speakers"] = [{"id": int(s["id"]), "name": str(s["name"]).strip()[:30] or f"Personne {int(s['id']) + 1}",
                                 "color": core.COLORS[int(s["id"]) % len(core.COLORS)],
                                 **_speaker_extra(s)}
                                for s in data["speakers"]]
        if "latency_ms" in data:
            meta["latency_ms"] = max(-1000, min(1000, int(data["latency_ms"])))
        if "published" in data:
            meta["published"] = bool(data["published"])
        if "mix" in data:
            meta["mix"] = {**meta.get("mix", {}), **{k: data["mix"][k] for k in ("voice", "ambience", "keep_original", "original")
                                                    if k in data["mix"]}}
        write(path, "meta.json", meta)
    return {"ok": True}


@router.post("/{project_id}/speakers", status_code=202)
def recount(project_id: str, data: dict = Body(...)):
    """Relance la détection avec un nombre de personnes imposé (ou automatique)."""
    path = project(project_id)
    if jobs.get(project_id, {}).get("running"):
        return jobs[project_id]
    num = int(data.get("count", -1) or -1)
    job = jobs[project_id] = {"running": True, "progress": 0.0, "error": None}

    def run():
        try:
            _speakers(path, num, lambda p: job.update(progress=round(p, 3)))
            job["error"] = read(path, "meta.json", {}).get("speakers_error")
        except Exception as exc:
            job["error"] = str(exc)
        finally:
            job["running"] = False

    threading.Thread(target=run, daemon=True).start()
    return job


@router.post("/{project_id}/voices")
def rebuild_voices(project_id: str):
    """« Mettre à jour les voix » : remet la voix d'origine des personnages réglés ainsi, sans refaire la séparation."""
    path = project(project_id)
    if not (path / "vocals.m4a").exists():
        raise HTTPException(409, "Cette scène n'a pas de piste des voix (scène importée) : impossible d'y remettre une voix d'origine.")
    if jobs.get(project_id, {}).get("running"):
        raise HTTPException(409, "Un traitement est déjà en cours sur cette scène.")
    meta = read(path, "meta.json", {})
    try:
        sig = core.build_vo_ambiance(path, read(path, "words.json", []), meta.get("speakers", []))
    except RuntimeError as exc:
        raise HTTPException(500, f"Mise à jour des voix impossible : {exc}") from exc
    with lock:
        meta = read(path, "meta.json", {})
        meta["voices_sig"] = sig
        write(path, "meta.json", meta)
    return {"voices_sig": sig}


@router.post("/{project_id}/separate", status_code=202)
def reseparate(project_id: str):
    """Refait l'ambiance d'un projet existant avec la séparation haute qualité."""
    path = project(project_id)
    if jobs.get(project_id, {}).get("running"):
        return jobs[project_id]
    job = jobs[project_id] = {"running": True, "progress": 0.0, "error": None, "kind": "separate"}

    def run():
        hq_ambiance, hq_vocals = path / "_ambiance.wav", path / "_vocals.wav"
        try:
            def progress(part, step):
                job["progress"], job["step"] = round(part, 3), step
            core.separate_voices(path / "original.mp4", hq_ambiance, hq_vocals, progress)
            job["progress"], job["step"] = 0.97, "Création des pistes"
            core.ffmpeg("-i", str(path / "original.mp4"), "-i", str(hq_ambiance), "-map", "0:v:0", "-map", "1:a:0",
                        "-c:v", "copy", "-c:a", "aac", "-b:a", "256k", "-shortest", "-movflags", "+faststart",
                        str(path / "ambiance.new.mp4"))
            core.ffmpeg("-i", str(hq_vocals), "-c:a", "aac", "-b:a", "160k", str(path / "vocals.new.m4a"))
            os.replace(path / "ambiance.new.mp4", path / "ambiance.mp4")
            os.replace(path / "vocals.new.m4a", path / "vocals.m4a")
            (path / "ambiance.base.m4a").unlink(missing_ok=True)   # nouvelle ambiance sans voix : les voix d'origine sont à remettre
            with lock:
                meta = read(path, "meta.json", {})
                meta.pop("voices_sig", None)
                meta["separation"] = "roformer"
                meta.pop("separation_error", None)
                write(path, "meta.json", meta)
        except Exception as exc:
            job["error"] = f"Retrait des voix impossible : {type(exc).__name__}: {exc}"[:400]
            with lock:
                meta = read(path, "meta.json", {})
                meta["separation_error"] = job["error"]
                write(path, "meta.json", meta)
        finally:
            for tmp in (hq_ambiance, hq_vocals, path / "ambiance.new.mp4", path / "vocals.new.m4a"):
                tmp.unlink(missing_ok=True)
            job["running"] = False

    threading.Thread(target=run, daemon=True).start()
    return job


# ------------------------------------------------------------------ scène prête à doubler (onglet Doubler)
# Le Studio exporte un MP4 sans les voix ; la bande rythmo (mots, personnages) voyage dans ses métadonnées.
# L'onglet Doubler importe ce MP4 (ou n'importe quel MP4 déjà sans voix) et en fait une scène à doubler.
SCENE_TAG = "studio_rythmo"


def _ffmeta_escape(text: str) -> str:
    return re.sub(r"([=;#\\\n])", r"\\\1", text)


@router.get("/{project_id}/export")
def export_scene(project_id: str):
    path = project(project_id)
    meta = read(path, "meta.json", {})
    # personnages « voix d'origine » : déjà dans le son de la scène, ils ne sont pas à doubler — ni bande ni personnage
    vo = {s["id"] for s in meta.get("speakers", []) if s.get("vo")}
    scene = {"v": 1, "title": meta.get("title", project_id),
             "words": [w for w in read(path, "words.json", []) if w.get("sp", 0) not in vo],
             "speakers": [{k: s[k] for k in ("id", "name", "portrait", "intro") if k in s} for s in meta.get("speakers", []) if s["id"] not in vo],
             "latency_ms": meta.get("latency_ms", 0)}
    title = re.sub(r"[^\w .()'-]", "", str(scene["title"])).strip() or "scene"
    out = path / ".export.mp4"
    ffmeta = path / ".export.ffmeta"
    ffmeta.write_text(";FFMETADATA1\n" + f"{SCENE_TAG}=" + _ffmeta_escape(json.dumps(scene, ensure_ascii=False)) + "\n"
                      + "title=" + _ffmeta_escape(str(scene["title"])) + "\n", encoding="utf-8")
    try:
        core.ffmpeg("-i", str(path / "ambiance.mp4"), "-f", "ffmetadata", "-i", str(ffmeta), "-map", "0", "-map_metadata", "1",
                    "-c", "copy", "-movflags", "+faststart+use_metadata_tags", str(out))
    except RuntimeError as exc:
        raise HTTPException(500, f"Export impossible : {exc}") from exc
    finally:
        ffmeta.unlink(missing_ok=True)
    from starlette.background import BackgroundTask
    return FileResponse(out, media_type="video/mp4", filename=f"{title} - scène à doubler.mp4",
                        background=BackgroundTask(out.unlink, missing_ok=True))  # copie temporaire, effacée une fois envoyée


def _read_scene(media: Path) -> dict | None:
    """La bande rythmo glissée dans un MP4 exporté par le Studio (None pour un MP4 ordinaire)."""
    import subprocess
    try:
        out = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                              f"format_tags={SCENE_TAG}", "-of", "json", str(media)],
                             capture_output=True, text=True, encoding="utf-8", timeout=60).stdout
        tags = json.loads(out or "{}").get("format", {}).get("tags", {})
        raw = next((v for k, v in tags.items() if k.lower() == SCENE_TAG), None)
        scene = json.loads(raw) if raw else None
        return scene if isinstance(scene, dict) and isinstance(scene.get("words"), list) else None
    except Exception:
        return None


@router.post("/import")
def import_scene(data: dict = Body(...)):
    source = Path(str(data.get("source", ""))).resolve()
    if not source.is_file() or source.parent != UPLOADS.resolve():
        raise HTTPException(422, "Vidéo introuvable : renvoie-la.")
    scene = _read_scene(source)
    name = str(data.get("name") or source.stem)
    title = (scene or {}).get("title") or re.sub(r"\s*-\s*scène à doubler$", "", Path(name).stem)
    title = re.sub(r"[^\w .()'-]", "", str(title)).strip()[:80] or "Scène"
    project_id = f"{title} {time.strftime('%d-%m %Hh%M')}"
    project_dir = STUDIO / project_id
    if project_dir.exists():
        project_id += f" {uuid.uuid4().hex[:4]}"
        project_dir = STUDIO / project_id
    project_dir.mkdir(parents=True)
    (project_dir / "clips").mkdir()
    try:
        h264 = core.probe(source, "v:0", "stream=codec_name") == "h264"
        has_audio = bool(core.probe(source, "a:0", "stream=codec_name"))
        video = ["-c:v", "copy"] if h264 else ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"]
        # sans piste son, une piste muette : le montage final mixe les prises sur l'ambiance
        silent = [] if has_audio else ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
        audio = ["-map", "0:a:0" if has_audio else "1:a:0", "-c:a", "aac", "-b:a", "256k"] + ([] if has_audio else ["-shortest"])
        core.ffmpeg("-i", str(source), *silent, "-map", "0:v:0", *audio, *video, "-map_metadata", "-1",
                    "-movflags", "+faststart", str(project_dir / "ambiance.mp4"))
    except Exception as exc:
        shutil.rmtree(project_dir, ignore_errors=True)
        raise HTTPException(422, f"Cette vidéo ne peut pas être lue : {exc}"[:400]) from exc
    finally:
        source.unlink(missing_ok=True)
    words, speakers = [], core.speakers_meta(1)
    if scene:
        words = [{"w": str(w["w"])[:40], "s": float(w["s"]), "e": float(w["e"]), "sp": int(w.get("sp", 0)),
                  **({"nl": 1} if w.get("nl") else {})}
                 for w in scene["words"] if str(w.get("w", "")).strip()]
        if scene.get("speakers"):
            speakers = [{"id": int(s["id"]), "name": str(s.get("name") or f"Personne {int(s['id']) + 1}")[:30],
                         "color": core.COLORS[int(s["id"]) % len(core.COLORS)],
                         **_speaker_extra(s)}
                        for s in scene["speakers"]]
    write(project_dir, "words.json", words)
    write(project_dir, "clips.json", [])
    duration = float(core.probe(project_dir / "ambiance.mp4", "v:0", "format=duration") or 0) or None
    write(project_dir, "meta.json", {"title": title, "created": time.time(), "duration": duration, "imported": True,
                                     "published": True,   # scène déjà prête (exportée de Préparer) : directement dans la Bibliothèque
                                     "separation": "import", "speakers": speakers,
                                     "latency_ms": int((scene or {}).get("latency_ms", 0) or 0),
                                     "mix": {"voice": 1.2, "ambience": 1.0, "keep_original": False, "original": 1.0}})
    return {"id": project_id, "rythmo": bool(words)}


def _frame(path: Path) -> dict:
    """Où est l'image dans la vidéo : beaucoup de vidéos ont des bandes noires incrustées (une scène 16:9 dans un
    cadre 4:3…). Mesuré une fois (cropdetect de ffmpeg sur l'extrait de l'accueil), gardé dans meta.json."""
    meta = read(path, "meta.json", {})
    if meta.get("frame"):
        return meta["frame"]
    src = path / "ambiance.mp4"
    W = int(core.probe(src, "v:0", "stream=width") or 0)
    H = int(core.probe(src, "v:0", "stream=height") or 0)
    duration = float(core.probe(src, "v:0", "format=duration") or 0)
    at = min(duration * 0.3, 20.0)
    frame = {"W": W, "H": H, "w": W, "h": H, "x": 0, "y": 0, "at": round(at, 2)}
    try:
        import subprocess
        res = subprocess.run(["ffmpeg", "-hide_banner", "-ss", f"{max(0.0, at - 2):.2f}", "-i", str(src), "-t", "12",
                              "-vf", "cropdetect=24:2:0", "-f", "null", "-"], capture_output=True, text=True, timeout=60)
        crops = re.findall(r"crop=(\d+):(\d+):(\d+):(\d+)", res.stderr)
        if crops:
            w, h, x, y = (int(v) for v in max(set(crops), key=crops.count))   # la découpe la plus fréquente
            if w >= W * 0.5 and h >= H * 0.4 and (w < W - 4 or h < H - 4):
                frame.update(w=w, h=h, x=x, y=y)
    except Exception:
        pass
    with lock:
        meta = read(path, "meta.json", {})
        meta["frame"] = frame
        write(path, "meta.json", meta)
    return frame


@router.get("/{project_id}/frame")
def project_frame(project_id: str):
    path = project(project_id)
    if not (path / "ambiance.mp4").exists():
        raise HTTPException(404, "Pas encore de vidéo")
    return _frame(path)


@router.get("/{project_id}/still")
def project_still(project_id: str):
    """Image nette de la scène pour l'accueil de Jouer : la première image de l'extrait qui s'y joue ensuite
    (au tiers de la scène, 20 s au plus), en pleine définition et sans bandes noires. Gardée dans la scène (still.jpg)."""
    path = project(project_id)
    out = path / "still.jpg"
    if not out.exists():
        src = path / "ambiance.mp4"
        if not src.exists():
            raise HTTPException(404, "Pas encore de vidéo")
        f = _frame(path)
        try:
            core.ffmpeg("-ss", f"{f['at']:.2f}", "-i", str(src), "-frames:v", "1",
                        "-vf", f"crop={f['w']}:{f['h']}:{f['x']}:{f['y']},scale='min(1920,iw)':-2", "-q:v", "2", str(out))
        except RuntimeError as exc:
            raise HTTPException(500, f"Image impossible : {exc}") from exc
    return FileResponse(out)


MEDIA_TYPES = {".mp4": "video/mp4", ".m4a": "audio/mp4", ".webm": "video/webm", ".wav": "audio/wav"}
RANGE_CHUNK = 4 * 1024 * 1024


def _ranged(path: Path, header: str, media_type: str) -> Response:
    """Morceau demandé par le lecteur (« Range »), lu puis fichier refermé aussitôt. Un FileResponse garde la vidéo
    ouverte tant que le navigateur la lit, et Windows refuse alors de la remplacer (« Mettre à jour les voix »)."""
    size = path.stat().st_size
    first, _, last = header.split("=", 1)[1].split(",")[0].strip().partition("-")
    if first:
        start, end = int(first), int(last) if last else size - 1
    else:   # « bytes=-500 » : la fin du fichier
        start, end = max(0, size - int(last or 0)), size - 1
    if start >= size:
        return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
    end = min(end, start + RANGE_CHUNK - 1, size - 1)
    with open(path, "rb") as f:
        f.seek(start)
        data = f.read(end - start + 1)
    return Response(data, status_code=206, media_type=media_type,
                    headers={"Accept-Ranges": "bytes", "Content-Range": f"bytes {start}-{end}/{size}", "Cache-Control": "no-cache"})


@router.get("/{project_id}/file/{name:path}")
def project_file(project_id: str, name: str, request: Request):
    base = project(project_id).resolve()
    if name == "original.mp4" and not (base / name).is_file():  # scène importée : déjà sans les voix, pas d'original
        name = "ambiance.mp4"
    path = (base / name).resolve()
    if base not in path.parents or not path.is_file() or path.name.startswith("."):
        raise HTTPException(404, "Fichier introuvable")
    header = request.headers.get("range", "")
    if header.startswith("bytes=") and path.suffix.lower() in MEDIA_TYPES and not path.name.startswith("final_"):
        try:
            return _ranged(path, header, MEDIA_TYPES[path.suffix.lower()])
        except ValueError:
            pass   # en-tête Range bizarre : le fichier entier
    return FileResponse(path, filename=path.name if path.name.startswith("final_") else None)


@router.delete("/{project_id}")
def delete_project(project_id: str):
    shutil.rmtree(project(project_id))
    return {"ok": True}


# ------------------------------------------------------------------ prises

@router.post("/{project_id}/clips")
async def add_clip(project_id: str, request: Request, sp: int, start: float, end: float, at: float, ext: str = "webm",
                   cam: int = 0):
    """Une prise : la personne `sp`, enregistrée de `start` à `end` (temps de la vidéo).
    `at` : temps de la vidéo qui correspond au tout début du fichier audio."""
    path = project(project_id)
    ext = ext.lower().strip(".")
    if ext not in TAKE_TYPES:
        raise HTTPException(422, "Format d'enregistrement non pris en charge")
    if end - start < 0.2:
        raise HTTPException(422, "Prise trop courte")
    clip_id = uuid.uuid4().hex[:12]
    target = path / "clips" / f"{clip_id}.{ext}"
    target.parent.mkdir(exist_ok=True)
    with open(target, "wb") as file:
        async for chunk in request.stream():
            file.write(chunk)
    if target.stat().st_size < 1000:
        target.unlink()
        raise HTTPException(422, "L'enregistrement est vide : vérifie l'accès au micro.")
    clip = {"id": clip_id, "sp": int(sp), "file": target.name, "from": round(start, 3), "to": round(end, 3),
            "at": round(at, 3), "created": time.time(), **({"cam": True} if cam else {})}   # cam : la prise contient aussi l'image de la webcam
    with lock:
        clips = read(path, "clips.json", [])
        clips.append(clip)
        write(path, "clips.json", clips)
    return clip


@router.delete("/{project_id}/clips/{clip_id}")
def delete_clip(project_id: str, clip_id: str):
    path = project(project_id)
    with lock:
        clips = read(path, "clips.json", [])
        gone = [c for c in clips if c["id"] == clip_id]
        write(path, "clips.json", [c for c in clips if c["id"] != clip_id])
    for clip in gone:
        (path / "clips" / clip["file"]).unlink(missing_ok=True)
    return {"ok": True}


@router.post("/{project_id}/render")
def render(project_id: str):
    path = project(project_id)
    meta = read(path, "meta.json", {})
    mix = meta.get("mix", {})
    name = f"final_{time.strftime('%Y%m%d_%H%M%S')}.mp4"
    try:
        core.render(path, read(path, "words.json", []), read(path, "clips.json", []), meta.get("speakers", []),
                    path / name, latency_ms=meta.get("latency_ms", 0),
                    voice=float(mix.get("voice", 1.2)), ambience=float(mix.get("ambience", 1.0)),
                    keep_original=bool(mix.get("keep_original", True)), original=float(mix.get("original", 1.0)))
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(500, f"Le montage a échoué : {exc}") from exc
    return {"final": name}
