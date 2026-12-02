"""Tests de Studio Rythmo : connexion à distance, sécurité des fichiers, scènes, file de préparation, fiches de films.
Tout se passe dans un dossier temporaire : aucune vraie scène n'est touchée."""
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import films
import studio
import web

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture()
def app(tmp_path, monkeypatch):
    """Le serveur avec un studio, des envois et un mot de passe temporaires ; essais ratés remis à zéro."""
    monkeypatch.setattr(studio, "STUDIO", tmp_path / "studio")
    monkeypatch.setattr(studio, "UPLOADS", tmp_path / "uploads")
    monkeypatch.setattr(web, "PASSWORD_FILE", tmp_path / ".doublage_password")
    monkeypatch.delenv("DOUBLAGE_MOT_DE_PASSE", raising=False)
    monkeypatch.setattr(web.time, "sleep", lambda s: None)   # la pause anti-essais ralentirait les tests
    (tmp_path / "studio").mkdir()
    (tmp_path / "uploads").mkdir()
    web.FAILS.clear()
    return TestClient(web.app)


def login(client):
    r = client.post("/login", json={"password": web.password()})
    assert r.status_code == 200
    return client


def make_scene(name="oss117 25-11 16h09", **meta):
    d = studio.STUDIO / name
    d.mkdir(parents=True)
    (d / "meta.json").write_text(json.dumps({"title": name.split(" ")[0], "created": 1, "duration": 12.0,
                                             "speakers": [{"id": 0}, {"id": 1}], **meta}), encoding="utf-8")
    (d / "ambiance.mp4").write_bytes(b"\0" * 64)
    return d


# ------------------------------------------------------------------ mot de passe et connexion

def test_new_password_is_four_known_words(app):
    pw = web.password()
    parts = pw.split("-")
    assert len(parts) == 4 and all(p in web.WORDS for p in parts)
    assert len(set(web.WORDS)) == 256


def test_old_short_password_is_replaced(app):
    web.PASSWORD_FILE.write_text("corail-sable-320", encoding="utf-8")
    assert web.password() != "corail-sable-320"
    assert len(web.password().split("-")) == 4


def test_api_needs_login_from_another_device(app):
    assert app.get("/api/studio").status_code == 401
    assert login(app).get("/api/studio").status_code == 200


def test_five_wrong_passwords_block_the_address(app):
    web.password()
    for _ in range(web.FAIL_LIMIT):
        assert app.post("/login", json={"password": "faux"}).status_code == 401
    r = app.post("/login", json={"password": web.password()})   # même le bon mot de passe attend la fin du blocage
    assert r.status_code == 429
    # une autre adresse (derrière le tunnel) n'est pas bloquée
    other = app.post("/login", json={"password": web.password()}, headers={"cf-connecting-ip": "203.0.113.9"})
    assert other.status_code == 200


def test_login_page_assets_are_public(app):
    for path in ("/login", "/icon-small.svg", "/app.css"):
        assert app.get(path).status_code == 200, path


# ------------------------------------------------------------------ sécurité des fichiers des scènes

def test_scene_ids_cannot_escape_the_studio(app):
    login(app)
    for bad in ("..", ".hidden", "a/b", "x" * 200):
        r = app.get(f"/api/studio/{bad}/file/meta.json")
        assert r.status_code in (404, 422), bad


def test_scene_files_stay_inside_their_scene(app):
    login(app)
    make_scene()
    ok = app.get("/api/studio/oss117 25-11 16h09/file/ambiance.mp4")
    assert ok.status_code == 200
    for bad in ("..\\..\\web.py", "../../web.py", ".secret"):
        assert app.get(f"/api/studio/oss117 25-11 16h09/file/{bad}").status_code == 404, bad


# ------------------------------------------------------------------ scènes, tag « nombre de personnes »

def test_scene_list_and_players_tag(app):
    login(app)
    make_scene()
    scenes = app.get("/api/studio").json()
    assert scenes[0]["speakers"] == 2 and scenes[0]["players"] is None
    assert scenes[0]["published"] is True   # ancienne scène prête : visible dans la Bibliothèque
    assert app.post("/api/studio/oss117 25-11 16h09/players", json={"n": 3}).json() == {"players": 3}
    assert app.get("/api/studio").json()[0]["players"] == 3
    assert app.post("/api/studio/oss117 25-11 16h09/players", json={"n": 0}).json() == {"players": None}
    assert app.post("/api/studio/oss117 25-11 16h09/players", json={"n": 9}).json() == {"players": None}


def test_title_in_art_is_kept_on_the_film(app):
    login(app)
    make_scene(film={"title": "OSS 117", "wiki": "OSS 117 : Le Caire, nid d'espions", "cats": [], "v": 99})
    app.post("/api/studio/oss117 25-11 16h09/film/title-in-art", json={"on": True})
    meta = json.loads((studio.STUDIO / "oss117 25-11 16h09" / "meta.json").read_text(encoding="utf-8"))
    assert meta["film"]["title_in_art"] is True


# ------------------------------------------------------------------ file de préparation

def test_queue_refuses_files_outside_uploads(app, tmp_path):
    login(app)
    outside = tmp_path / "ailleurs.mp4"
    outside.write_bytes(b"\0")
    assert app.post("/api/studio/queue", json={"items": [{"source": str(outside), "name": "x"}]}).status_code == 422
    assert app.post("/api/studio/queue", json={"items": []}).status_code == 422
    assert app.get("/api/studio/queue").json()["running"] is False


def test_queue_route_is_not_taken_for_a_scene(app):
    login(app)
    state = app.get("/api/studio/queue").json()
    assert set(state) >= {"running", "current", "total", "waiting", "done", "failed"}


# ------------------------------------------------------------------ fiches des films

@pytest.mark.parametrize("name, title", [
    ("oss117 25-11 16h09", "oss 117"),
    ("scary-movie 25-11 15h24", "scary movie"),
    ("Harry Potter 4", "Harry Potter 4"),
    ("Iron Man bande rythmo", "Iron Man"),
])
def test_scene_names_become_film_titles(name, title):
    assert films.clean_title(name) == title


def test_transcription_cache_tells_roformer_from_demucs(tmp_path):
    from core.asr_backend import transcription_cache as cache
    media = tmp_path / "v.mp4"
    media.write_bytes(b"video")
    whisper = {"runtime": "local", "model": "x", "language": "fr", "backend": "qwen", "qwen_model": "1.7b",
               "qwen_engine": "transformers"}
    keys = {cache.cache_key(media, whisper, d) for d in ("roformer", True, False)}
    assert len(keys) == 3


def test_warm_models_switch_on_and_off():
    from core.asr_backend import qwen_asr_local as q
    import studio_core
    q.keep_warm(); studio_core.keep_warm()
    assert q._WARM == {} and studio_core._WARM_SEP["on"] is True
    q.release_warm(); studio_core.release_warm()
    assert q._WARM is None and studio_core._WARM_SEP == {"on": False, "sep": None}


# ------------------------------------------------------------------ interface

@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js absent")
@pytest.mark.parametrize("script", ["web/app.js", "web/studio.js", "web/setup.js", "web/login.js"])
def test_scripts_have_no_syntax_error(script):
    r = subprocess.run(["node", "-e", f"new Function(require('fs').readFileSync({json.dumps(str(ROOT / script))},'utf8'))"],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr


def test_every_element_used_by_the_scripts_exists():
    html = (ROOT / "web" / "index.html").read_text(encoding="utf-8")
    ids = set(re.findall(r'id="([\w-]+)"', html))
    for script in ("app.js", "setup.js"):
        used = set(re.findall(r'\$\("#([\w-]+)"\)', (ROOT / "web" / script).read_text(encoding="utf-8")))
        dynamic = {"wiz-phone"}   # créé par le script lui-même
        assert used - ids - dynamic == set(), script
