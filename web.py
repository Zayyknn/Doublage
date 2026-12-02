"""Studio Rythmo — application web (PC et smartphone) au-dessus du moteur VideoLingo.

Lancement : uv run start.py --web   (ou double-clic sur Lancer-JoueTaReplique.bat sous Windows)
Ouvre ensuite http://localhost:8765 sur le PC, ou l'adresse affichée dans la console sur le téléphone.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
import shutil
import socket
import sys
import subprocess
import threading
import time
import webbrowser
from pathlib import Path

from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parent
os.chdir(ROOT)  # le moteur travaille avec des chemins relatifs (config.yaml, output/)

import requests  # noqa: E402
import api as engine  # noqa: E402  (le moteur : file de traitement, import de la vidéo, état)
from core.utils.config_utils import load_key, load_key_or, update_key  # noqa: E402

PORT = int(os.environ.get("DOUBLAGE_PORT", "8765"))
HOST = os.environ.get("DOUBLAGE_HOST", "0.0.0.0")
UPLOADS = ROOT / "uploads"
OUTPUT = ROOT / "output"
WEB = ROOT / "web"
PASSWORD_FILE = ROOT / ".doublage_password"
COOKIE = "doublage_session"
PUBLIC = {"/login", "/manifest.webmanifest", "/icon.svg", "/icon-small.svg", "/app.css", "/login.js", "/favicon.ico"}

# ------------------------------------------------------------------ mot de passe

WORDS = [   # 256 mots : 4 mots tirés au hasard = environ 4 milliards de mots de passe possibles
    "abeille", "abricot", "acier", "agate", "aigle", "album", "algue", "amande", "ambre", "ananas", "ancre", "anis",
    "arbre", "arche", "argile", "atlas", "aube", "aurore", "avion", "azur", "badge", "baie", "balcon", "baleine",
    "bambou", "banane", "barque", "basalte", "bateau", "baume", "berger", "biche", "bijou", "bison", "blason", "bocal",
    "bois", "bonbon", "bouleau", "boussole", "brise", "brume", "bulle", "cabane", "cactus", "cadre", "cafe", "caillou",
    "calme", "camion", "canard", "canyon", "cape", "carafe", "castor", "cedre", "cerise", "chalet", "chamois", "chant",
    "chardon", "chat", "chene", "cheval", "cidre", "cigale", "citron", "clairon", "clef", "cloche", "cobalt", "colibri",
    "comete", "conque", "corail", "corde", "coton", "courge", "crabe", "craie", "crayon", "cristal", "cuivre", "cygne",
    "dahlia", "dauphin", "delta", "desert", "diamant", "domino", "dragon", "dune", "eclair", "ecorce", "ecume", "edelweiss",
    "encre", "epice", "erable", "escale", "etoile", "falaise", "faucon", "fenouil", "fjord", "flamant", "flocon", "foret",
    "fougere", "fraise", "frene", "galet", "gazelle", "geyser", "girafe", "givre", "glacier", "glycine", "gorille", "goyave",
    "granit", "grenade", "griffon", "grotte", "guepard", "guitare", "hamac", "hamster", "harpe", "hermine", "heron", "hibou",
    "horizon", "houblon", "iceberg", "igloo", "indigo", "iris", "ivoire", "jade", "jaguar", "jardin", "jasmin", "jonque",
    "kayak", "kiwi", "koala", "lagune", "lama", "lampion", "lanterne", "laurier", "lavande", "lemurien", "lichen", "lierre",
    "lilas", "limace", "lion", "loutre", "lune", "lynx", "magnolia", "mangue", "marbre", "marmotte", "melon", "menthe",
    "meteore", "miel", "mimosa", "minerai", "moineau", "morse", "mousse", "muguet", "myrtille", "narval", "nectar", "neige",
    "nenuphar", "noisette", "nuage", "oasis", "ocean", "ocre", "olive", "ombre", "onyx", "orage", "orchidee", "origan",
    "orme", "ours", "paille", "palmier", "panda", "papaye", "papillon", "paprika", "pastel", "pavot", "pelican", "perle",
    "phare", "piano", "pigeon", "piment", "pingouin", "pinson", "pivoine", "planete", "plume", "poivre", "pollen", "pomme",
    "prairie", "prisme", "puma", "quartz", "quokka", "racine", "radis", "raisin", "rameau", "rapace", "recif", "renard",
    "requin", "riviere", "rocher", "rose", "rubis", "ruche", "safran", "saphir", "sardine", "saule", "sequoia", "serpent",
    "sirop", "sorbet", "source", "sureau", "tamarin", "tapir", "thym", "tigre", "tilleul", "tortue", "toucan", "tournesol",
    "trefle", "tulipe", "turquoise", "vague",
]


def new_password() -> str:
    return "-".join(secrets.choice(WORDS) for _ in range(4))


def password() -> str:
    env = os.environ.get("DOUBLAGE_MOT_DE_PASSE", "").strip()
    if env:
        return env
    current = PASSWORD_FILE.read_text(encoding="utf-8").strip() if PASSWORD_FILE.exists() else ""
    # ancien format (2 mots + un nombre, environ 230 000 possibilités) : remplacé par 4 mots
    if not current or re.fullmatch(r"[a-z]+-[a-z]+-\d{3}", current):
        PASSWORD_FILE.write_text(new_password(), encoding="utf-8")
    return PASSWORD_FILE.read_text(encoding="utf-8").strip()


# Essais ratés par adresse : au 5e, l'adresse est bloquée 10 minutes (tous les essais, même lancés en parallèle)
FAILS: dict[str, list[float]] = {}
FAIL_LIMIT, FAIL_WINDOW, FAIL_BLOCK = 5, 15 * 60, 10 * 60
fails_lock = threading.Lock()


def client_address(request: Request) -> str:
    """Adresse réelle du visiteur (derrière le tunnel Cloudflare, celle qu'il transmet)."""
    return (request.headers.get("cf-connecting-ip") or request.headers.get("x-forwarded-for", "").split(",")[0].strip()
            or (request.client.host if request.client else "?"))


def blocked_for(address: str) -> int:
    """Secondes de blocage restantes pour cette adresse (0 = autorisée)."""
    now = time.time()
    with fails_lock:
        recent = [t for t in FAILS.get(address, []) if now - t < FAIL_WINDOW]
        FAILS[address] = recent
        if len(recent) >= FAIL_LIMIT:
            return max(0, int(recent[-1] + FAIL_BLOCK - now))
    return 0


def note_fail(address: str):
    with fails_lock:
        FAILS.setdefault(address, []).append(time.time())


def session_token() -> str:
    return hmac.new(password().encode(), b"doublage-session-v1", hashlib.sha256).hexdigest()


app = FastAPI(title="Studio Rythmo", docs_url=None, redoc_url=None)


def is_local(request: Request) -> bool:
    """Ouvert sur le PC lui-même : pas de mot de passe. Le tunnel arrive aussi en local,
    mais avec les en-têtes de Cloudflare, donc il demande le mot de passe."""
    host = request.client.host if request.client else ""
    proxied = any(h in request.headers for h in ("cf-connecting-ip", "x-forwarded-for", "cf-ray"))
    return host in {"127.0.0.1", "::1", "localhost"} and not proxied


@app.middleware("http")
async def require_login(request: Request, call_next):
    path = request.url.path
    ok = is_local(request) or hmac.compare_digest(request.cookies.get(COOKIE, ""), session_token())
    if ok or path in PUBLIC or path.startswith("/fonts/"):   # la page de connexion a besoin des polices
        return await call_next(request)
    if path.startswith("/api/"):
        return JSONResponse({"detail": "Connexion requise"}, status_code=401)
    return RedirectResponse("/login")


@app.get("/login")
def login_page():
    return FileResponse(WEB / "login.html")


@app.post("/login")
def login(request: Request, data: dict = Body(...)):
    address = client_address(request)
    wait = blocked_for(address)
    if wait:
        raise HTTPException(429, f"Trop d'essais ratés : réessaie dans {wait // 60 + 1} min.")
    time.sleep(0.4)  # freine les essais à la chaîne
    if not hmac.compare_digest(str(data.get("password", "")).strip().lower(), password()):
        note_fail(address)
        left = FAIL_LIMIT - len(FAILS.get(address, []))
        raise HTTPException(401, "Mot de passe incorrect" + (f" ({left} essai{'s' if left > 1 else ''} restant{'s' if left > 1 else ''})" if 0 < left < 3 else ""))
    with fails_lock:
        FAILS.pop(address, None)
    response = JSONResponse({"ok": True})
    secure = request.headers.get("x-forwarded-proto") == "https" or "cf-ray" in request.headers   # via le tunnel HTTPS
    response.set_cookie(COOKIE, session_token(), max_age=60 * 60 * 24 * 90, httponly=True, samesite="lax", secure=secure)
    return response


@app.post("/logout")
def logout():
    response = JSONResponse({"ok": True})
    response.delete_cookie(COOKIE)
    return response


# ------------------------------------------------------------------ réglages

SECRETS = {"tmdb.api_key"}
SETTINGS = [
    "whisper.language",   # langue parlée dans la vidéo (Préparer)
    "tmdb.api_key",       # fiches des films (option) : clé gratuite de themoviedb.org
]


def _is_set(value) -> bool:
    return bool(value) and not str(value).startswith(("YOUR_", "your_"))


@app.get("/api/settings")
def get_settings():
    values = {}
    for key in SETTINGS:
        value = load_key_or(key, None)
        if key in SECRETS:
            values[key] = {"set": _is_set(value), "end": str(value)[-4:] if _is_set(value) else ""}
        else:
            values[key] = value
    return values


@app.post("/api/settings")
def save_settings(data: dict = Body(...)):
    if engine.runner.is_active:
        raise HTTPException(409, "Une préparation est en cours : attends la fin pour changer les réglages.")
    for key, value in data.items():
        if key not in SETTINGS:
            continue
        if key in SECRETS and (value is None or value == ""):
            continue  # champ laissé vide : on garde la clé déjà enregistrée
        update_key(key, value, add_missing=True)
    return get_settings()


@app.get("/api/system")
def system():
    gpu = None
    try:
        import torch
        if torch.cuda.is_available():
            gpu = torch.cuda.get_device_name(0)
        elif getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
            gpu = "Apple Silicon"
    except Exception:
        pass
    return {"gpu": gpu}


# ------------------------------------------------------------------ envoi de vidéo par morceaux
# Les tunnels Cloudflare gratuits refusent les envois de plus de 100 Mo : le navigateur envoie
# la vidéo par morceaux de 32 Mo, recollés ici.

UPLOAD_ID = re.compile(r"^[a-zA-Z0-9_-]{8,64}$")


def _partial(upload_id: str) -> Path:
    if not UPLOAD_ID.match(upload_id):
        raise HTTPException(422, "Identifiant d'envoi invalide")
    UPLOADS.mkdir(exist_ok=True)
    return UPLOADS / f".partial_{upload_id}"


@app.post("/api/upload/{upload_id}")
async def upload_chunk(upload_id: str, request: Request, offset: int = 0):
    path = _partial(upload_id)
    size = path.stat().st_size if path.exists() else 0
    if offset != size:
        return JSONResponse({"size": size}, status_code=409)  # le navigateur reprend au bon endroit
    with open(path, "ab") as file:
        async for chunk in request.stream():
            file.write(chunk)
    return {"size": path.stat().st_size}


@app.post("/api/upload/{upload_id}/finish")
def upload_finish(upload_id: str, name: str):
    path = _partial(upload_id)
    if not path.exists():
        raise HTTPException(404, "Envoi introuvable")
    stem, suffix = os.path.splitext(os.path.basename(name))
    suffix = suffix.lower()
    allowed = {"." + f for f in load_key("allowed_video_formats") + load_key("allowed_audio_formats")} | {".srt"}
    if suffix not in allowed:
        path.unlink(missing_ok=True)
        raise HTTPException(422, f"Format non pris en charge : {suffix or 'inconnu'}")
    stem = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", stem).strip(". ") or "video"
    final = UPLOADS / f"{stem[:80]}{suffix}"
    if final.exists():
        final.unlink()
    path.rename(final)
    return {"path": str(final)}


# ------------------------------------------------------------------ préparation en cours

def _clear_output():
    """Vide output/ avant une nouvelle préparation (fichiers de travail du moteur)."""
    shutil.rmtree(OUTPUT, ignore_errors=True)


@app.post("/api/stop")
def stop_job():
    engine.runner.stop()
    return {"state": engine.runner.state}


@app.post("/api/resume")
def resume_job():
    engine.runner.resume()
    return {"state": engine.runner.state}


@app.get("/api/status")
def status():
    return engine.status()


# ------------------------------------------------------------------ bibliothèque


# ------------------------------------------------------------------ écouter une voix


# ------------------------------------------------------------------ assistant de configuration
# Tout ce qui demandait des commandes se fait ici, par des boutons : modèle Ollama, voix locales,
# accès depuis le téléphone.

TOOLS = ROOT / "tools"
jobs = {
    "tunnel": {"running": False, "url": None, "error": None, "status": ""},
}


@app.get("/api/setup")
def setup_state(request: Request):
    local = is_local(request)
    return {
        "done": bool(load_key_or("doublage_setup_done", False)),
        "local": local,
        "password": password() if local else None,
        "lan": [f"http://{a}:{PORT}" for a in local_addresses()],
        "jobs": jobs,
        "remote_access": bool(load_key_or("remote_access", False)),
        "platform": sys.platform,
    }


@app.post("/api/setup/finish")
def setup_finish():
    update_key("doublage_setup_done", True, add_missing=True)
    return {"ok": True}


def cloudflared_path():
    found = shutil.which("cloudflared")
    if found:
        return found
    name = "cloudflared.exe" if os.name == "nt" else "cloudflared"
    return str(TOOLS / name) if (TOOLS / name).exists() else None


def download_cloudflared(job):
    """Télécharge cloudflared (un seul fichier) dans tools/, depuis les versions officielles de Cloudflare."""
    import platform
    import tarfile
    machine = platform.machine().lower()
    arch = "arm64" if machine in {"arm64", "aarch64"} else "amd64"
    base = "https://github.com/cloudflare/cloudflared/releases/latest/download/"
    TOOLS.mkdir(exist_ok=True)
    job["status"] = "Téléchargement de cloudflared…"
    if os.name == "nt":
        target, url = TOOLS / "cloudflared.exe", base + "cloudflared-windows-amd64.exe"
    elif sys.platform == "darwin":
        target, url = TOOLS / "cloudflared", base + f"cloudflared-darwin-{arch}.tgz"
    else:
        target, url = TOOLS / "cloudflared", base + f"cloudflared-linux-{arch}"
    tmp = target.with_suffix(".download")
    with requests.get(url, stream=True, timeout=120) as r:
        r.raise_for_status()
        with open(tmp, "wb") as f:
            for chunk in r.iter_content(1 << 20):
                f.write(chunk)
    if url.endswith(".tgz"):
        with tarfile.open(tmp) as archive:
            member = next(m for m in archive.getmembers() if m.name.endswith("cloudflared"))
            with archive.extractfile(member) as src, open(target, "wb") as dst:
                shutil.copyfileobj(src, dst)
        tmp.unlink()
    else:
        tmp.replace(target)
    target.chmod(0o755)
    return str(target)


tunnel_process = None


def start_tunnel():
    global tunnel_process
    job = jobs["tunnel"]
    if job["running"]:
        return
    job.update(running=True, url=None, error=None, status="Préparation…")

    def run():
        global tunnel_process
        try:
            exe = cloudflared_path() or download_cloudflared(job)
            job["status"] = "Ouverture du tunnel…"
            tunnel_process = subprocess.Popen([exe, "tunnel", "--no-autoupdate", "--url", f"http://localhost:{PORT}"],
                                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                              encoding="utf-8", errors="replace")
            for line in tunnel_process.stdout:
                found = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", line)
                if found and not job["url"]:
                    job.update(url=found.group(), status="Actif")
                    print(f"  Accès depuis partout : {job['url']}")
            job["error"] = job["error"] or "Le tunnel s'est arrêté."
        except Exception as exc:
            job["error"] = f"Impossible d'ouvrir l'accès à distance : {exc}"
        finally:
            job.update(running=False, url=None, status="")

    threading.Thread(target=run, daemon=True).start()


@app.post("/api/tunnel")
def tunnel_toggle(data: dict = Body(...)):
    enable = bool(data.get("enable"))
    update_key("remote_access", enable, add_missing=True)
    if enable:
        start_tunnel()
    elif tunnel_process and tunnel_process.poll() is None:
        tunnel_process.terminate()
    return jobs["tunnel"]


# ------------------------------------------------------------------ fond d'écran choisi par l'utilisateur

# Sa photo reste sur son ordinateur, dans un dossier que les mises à jour ne touchent pas (jamais dans le dépôt public).
BACKGROUND_DIR = ROOT / "fond"
BACKGROUND_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}


def _background_file():
    return next((p for p in BACKGROUND_DIR.glob("fond.*")), None) if BACKGROUND_DIR.exists() else None


@app.api_route("/api/background", methods=["GET", "HEAD"])
def background_get():
    path = _background_file()
    if not path:
        raise HTTPException(404, "Pas de photo de fond")
    return FileResponse(path, headers={"Cache-Control": "no-cache"})


@app.post("/api/background")
async def background_set(request: Request):
    kind = request.headers.get("content-type", "").split(";")[0].strip().lower()
    if kind not in BACKGROUND_TYPES:
        raise HTTPException(415, "Choisis une image JPEG, PNG ou WebP.")
    data = await request.body()
    if not data or len(data) > 25 * 1024 * 1024:
        raise HTTPException(413, "Image trop lourde (25 Mo au plus).")
    BACKGROUND_DIR.mkdir(exist_ok=True)
    for old in BACKGROUND_DIR.glob("fond.*"):
        old.unlink(missing_ok=True)
    (BACKGROUND_DIR / ("fond" + BACKGROUND_TYPES[kind])).write_bytes(data)
    return {"ok": True}


@app.delete("/api/background")
def background_delete():
    for old in BACKGROUND_DIR.glob("fond.*") if BACKGROUND_DIR.exists() else []:
        old.unlink(missing_ok=True)
    return {"ok": True}


# ------------------------------------------------------------------ mise à jour depuis l'appli

import updater  # noqa: E402


def _restart_engine():
    """Le lanceur (DOUBLAGE_LAUNCHER) relance le moteur quand il sort avec le code RESTART."""
    if not os.environ.get("DOUBLAGE_LAUNCHER"):
        updater.state["step"] = "manual"  # lancé à la main : il faut le relancer soi-même
        return

    def leave():
        if tunnel_process and tunnel_process.poll() is None:
            tunnel_process.terminate()
        os._exit(updater.RESTART)
    threading.Timer(1.5, leave).start()


@app.get("/api/update")
def update_check(force: bool = False):
    try:
        return updater.check(force)
    except Exception as exc:
        return {"current": updater.current(), "newer": False, "error": f"GitHub injoignable : {exc}",
                "step": updater.state["step"]}


@app.post("/api/update")
def update_apply():
    try:
        return updater.apply(_restart_engine)
    except Exception as exc:
        raise HTTPException(502, f"Mise à jour impossible : {exc}")


# ------------------------------------------------------------------ studio (ma voix à la place)

import studio  # noqa: E402
studio.clear_output = _clear_output
app.include_router(studio.router)

# ------------------------------------------------------------------ interface

# La fenêtre de l'appli Mac garde les pages en cache : chaque version porte son numéro dans les adresses
# des scripts et des styles, et rien n'est servi sans revalidation.
VERSION = (ROOT / "VERSION").read_text(encoding="utf-8").strip() if (ROOT / "VERSION").exists() else str(int(time.time()))


@app.middleware("http")
async def no_stale_pages(request: Request, call_next):
    response = await call_next(request)
    if not request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


@app.get("/")
@app.get("/index.html")
def index_page():
    html = (WEB / "index.html").read_text(encoding="utf-8")
    html = re.sub(r'((?:src|href)="/[\w.-]+\.(?:js|css))"', rf'\1?v={VERSION}"', html)
    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})


app.mount("/", StaticFiles(directory=WEB, html=True), name="web")


def local_addresses():
    addresses = set()
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.168.1.1", 80))
            addresses.add(s.getsockname()[0])
    except OSError:
        pass
    return sorted(a for a in addresses if not a.startswith("127."))


if __name__ == "__main__":
    import uvicorn
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    print("\n  Studio Rythmo est prêt — la page s'ouvre dans ton navigateur.")
    print(f"  Sur ce PC          : http://localhost:{PORT}")
    for address in local_addresses():
        print(f"  Téléphone (Wi-Fi)  : http://{address}:{PORT}")
    print(f"  Mot de passe       : {password()}  (demandé seulement depuis un autre appareil)")
    print("  Laisse cette fenêtre ouverte tant que tu utilises Studio Rythmo.\n")
    if load_key_or("remote_access", False):
        start_tunnel()
    if not os.environ.get("DOUBLAGE_NO_BROWSER"):
        threading.Timer(1.5, lambda: webbrowser.open(f"http://localhost:{PORT}")).start()
    uvicorn.run(app, host=HOST, port=PORT, log_level="warning")
