"""Logique du Studio sans serveur web : qui parle quand, prises, mixage. Testable seule."""
from __future__ import annotations

import os
import shutil
import subprocess
import tarfile
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MODELS = ROOT / "_model_cache" / "diarization"
RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
SEGMENTATION_URL = RELEASES + "speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2"
EMBEDDING_URL = RELEASES + "speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"
COLORS = ["#3fa9ff", "#ff7a35", "#3ddc84", "#ffd23f", "#c77dff", "#2ee6d6", "#ff5fa2", "#a3e635"]


# ------------------------------------------------------------------ outils

def ffmpeg(*args):
    result = subprocess.run(["ffmpeg", "-hide_banner", "-nostdin", "-y", *args], capture_output=True, text=True,
                            encoding="utf-8", errors="replace")
    if result.returncode:
        lines = [l for l in result.stderr.strip().splitlines() if l.strip()]
        raise RuntimeError("ffmpeg : " + (lines[-1] if lines else "échec"))


def probe(path: Path, stream: str, entry: str) -> str:
    result = subprocess.run(["ffprobe", "-v", "error", "-select_streams", stream, "-show_entries", entry,
                             "-of", "default=nw=1:nk=1", str(path)], capture_output=True, text=True)
    out = result.stdout.strip().splitlines()
    return out[0] if out else ""


def speakers_meta(count: int, previous: list | None = None) -> list:
    previous = previous or []
    return [{"id": i, "name": previous[i]["name"] if i < len(previous) else f"Personne {i + 1}",
             "color": COLORS[i % len(COLORS)]} for i in range(max(1, count))]


# ------------------------------------------------------------------ retrait des voix (ambiance seule)

SEPARATION_MODEL = "mel_band_roformer_instrumental_bleedless_v3_gabox.ckpt"   # Mel-RoFormer « Bleedless » (Gabox)
# Mesuré sur une vraie scène (Scary Movie, voix au téléphone) en repassant un détecteur de voix sur l'ambiance :
# -64 dB de voix restante, aucun passage audible ; MDX-Net Inst HQ 4 -41 dB avec une phrase audible, Demucs -9 dB.
# Sur processeur : 37 s pour 42 s de vidéo (BS-RoFormer : 65 s pour -68 dB). Modèle de 913 Mo, téléchargé une fois.
OLD_SEPARATION_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"   # BS-RoFormer (viperx) : mesuré sur un dialogue
# mêlé à de la musique, il reste -28 dB de dialogue dans l'ambiance en moyenne (-11 dB au pire passage),
# contre -21 dB (-4 dB au pire, les « ah » qu'on entend) avec Demucs htdemucs.


class _Bar:
    """Remplace les barres tqdm du séparateur pour suivre l'avancement réel (téléchargement, puis morceaux)."""
    hook = None

    def __init__(self, iterable=None, total=None, **_):
        self.iterable, self.n = iterable, 0
        self.total = total if total is not None else (len(iterable) if hasattr(iterable, "__len__") else 0)

    def __iter__(self):
        for item in self.iterable:
            yield item
            self.update(1)

    def update(self, k=1):
        self.n += k
        if _Bar.hook and self.total:
            _Bar.hook(min(1.0, self.n / self.total))

    def close(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass


# Pendant une file de vidéos, le modèle de séparation reste chargé (keep_warm), puis il est libéré (release_warm).
_WARM_SEP = {"on": False, "sep": None}


def keep_warm():
    _WARM_SEP["on"] = True


def release_warm():
    _WARM_SEP.update(on=False, sep=None)
    import gc
    gc.collect()
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except ImportError:
        pass


def separate_voices(media: Path, ambiance_wav: Path, vocals_wav: Path, progress=None):
    """Sépare voix et ambiance sur le son d'origine en pleine qualité (stéréo 44,1 kHz).
    progress(part 0-1, étape) : avancement réel, pour la barre de l'appli."""
    import sys
    os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")  # Mac : une opération absente du GPU Apple passe au processeur au lieu d'échouer
    from audio_separator.separator import Separator
    report = progress or (lambda *_: None)
    modules = [m for name, m in list(sys.modules.items()) if name.startswith("audio_separator") and hasattr(m, "tqdm")]
    saved = {m: m.tqdm for m in modules}
    work = ambiance_wav.parent / "_separation"
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True)
    try:
        report(0.02, "Extraction du son")
        source = work / "source.wav"
        ffmpeg("-i", str(media), "-map", "0:a:0", "-vn", "-ac", "2", "-ar", "44100", "-c:a", "pcm_f32le", str(source))
        warm = _WARM_SEP["sep"] if _WARM_SEP["on"] else None
        cls = Separator
        if sys.platform == "darwin":
            # Sur le GPU des Mac (MPS), BS-RoFormer ne traitait aucun morceau en plusieurs minutes. Le processeur
            # va à coup sûr : environ 1,5 fois la durée de la vidéo, même qualité (mesuré).
            class CpuSeparator(Separator):
                def setup_torch_device(self, system_info):
                    import torch
                    self.torch_device_cpu = self.torch_device = torch.device("cpu")
                    self.onnx_execution_provider = ["CPUExecutionProvider"]
            cls = CpuSeparator
        if warm is not None:   # modèle déjà chargé par la vidéo précédente de la file
            sep = warm
            sep.output_dir = str(work)
            if getattr(sep, "model_instance", None) is not None:
                sep.model_instance.output_dir = str(work)
        else:
            sep = cls(output_dir=str(work), output_format="WAV", model_file_dir=str(ROOT / "_model_cache" / "separation"),
                      log_level=30)
        for m in [m for name, m in list(sys.modules.items()) if name.startswith("audio_separator") and hasattr(m, "tqdm")]:
            saved.setdefault(m, m.tqdm)
            m.tqdm = _Bar
        report(0.05, "Préparation du moteur")
        _Bar.hook = lambda p: report(0.05 + 0.15 * p, f"Téléchargement du moteur (une seule fois) {round(p * 100)} %")
        if warm is None:
            try:
                sep.load_model(model_filename=SEPARATION_MODEL)
            except Exception:  # modèle à moitié téléchargé (appli fermée pendant le téléchargement) : on le reprend
                for f in (ROOT / "_model_cache" / "separation").glob(SEPARATION_MODEL.rsplit(".", 1)[0] + "*"):
                    f.unlink(missing_ok=True)
                sep.load_model(model_filename=SEPARATION_MODEL)
            if _WARM_SEP["on"]:
                _WARM_SEP["sep"] = sep
        for m in [m for name, m in list(sys.modules.items()) if name.startswith("audio_separator") and hasattr(m, "tqdm")]:
            saved.setdefault(m, m.tqdm)  # modules chargés avec le modèle
            m.tqdm = _Bar
        report(0.2, "Retrait des voix 0 %")
        _Bar.hook = lambda p: report(0.2 + 0.75 * p, f"Retrait des voix {round(p * 100)} %")
        files = [work / Path(f).name for f in sep.separate(str(source))]
        report(0.96, "Finition")
        inst = next(f for f in files if "(instrumental)" in f.name.lower())
        voc = next(f for f in files if "(vocals)" in f.name.lower())
        shutil.move(str(inst), ambiance_wav)
        shutil.move(str(voc), vocals_wav)
    finally:
        _Bar.hook = None
        for m, original in saved.items():
            m.tqdm = original
        shutil.rmtree(work, ignore_errors=True)


# ------------------------------------------------------------------ qui parle quand (diarisation)

def _download(url: str, target: Path, progress=None):
    import requests
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(target.suffix + ".part")
    with requests.get(url, stream=True, timeout=60) as r:
        r.raise_for_status()
        total = int(r.headers.get("content-length") or 0)
        done = 0
        with open(tmp, "wb") as f:
            for chunk in r.iter_content(1 << 20):
                f.write(chunk)
                done += len(chunk)
                if progress and total:
                    progress(done / total)
    tmp.replace(target)


def ensure_models(progress=None) -> tuple[Path, Path]:
    """Modèles libres (pyannote segmentation 3.0, MIT ; 3D-Speaker, Apache 2.0), sans compte ni clé."""
    segmentation = MODELS / "segmentation.onnx"
    embedding = MODELS / "embedding.onnx"
    if not segmentation.exists():
        archive = MODELS / "segmentation.tar.bz2"
        _download(SEGMENTATION_URL, archive, progress)
        with tarfile.open(archive) as tar:
            member = next(m for m in tar.getmembers() if m.name.endswith("/model.onnx") or m.name == "model.onnx")
            with tar.extractfile(member) as src, open(segmentation, "wb") as dst:
                shutil.copyfileobj(src, dst)
        archive.unlink()
    if not embedding.exists():
        _download(EMBEDDING_URL, embedding, progress)
    return segmentation, embedding


def diarize(audio: Path, num_speakers: int = -1, progress=None, words: list[dict] | None = None) -> list[tuple[float, float, int]]:
    """Segments (début, fin, personne) de la piste de voix. num_speakers = -1 : compte automatique."""
    import numpy as np
    import sherpa_onnx
    import soundfile as sf

    segmentation, embedding = ensure_models()
    threads = max(1, min(8, (os.cpu_count() or 2) // 2))
    config = sherpa_onnx.OfflineSpeakerDiarizationConfig(
        segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
            pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(model=str(segmentation)),
            num_threads=threads,
        ),
        embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(embedding), num_threads=threads),
        clustering=sherpa_onnx.FastClusteringConfig(num_clusters=int(num_speakers), threshold=0.6),
        min_duration_on=0.3,
        min_duration_off=0.5,
    )
    if not config.validate():
        raise RuntimeError("Configuration de la détection des voix invalide")
    sd = sherpa_onnx.OfflineSpeakerDiarization(config)

    with tempfile.TemporaryDirectory() as tmp:
        wav = Path(tmp) / "voix16k.wav"
        ffmpeg("-i", str(audio), "-ac", "1", "-ar", str(sd.sample_rate), "-c:a", "pcm_s16le", str(wav))
        samples, rate = sf.read(str(wav), dtype="float32", always_2d=False)
    if samples.ndim > 1:
        samples = samples[:, 0]
    samples = np.ascontiguousarray(samples)

    def callback(done, total):
        if progress and total:
            progress(done / total)
        return 0

    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config.embedding)
    if words:  # une empreinte de voix par phrase : une phrase = une seule personne
        if progress:
            progress(0.5)
        return voices_by_sentence(words, samples, sd.sample_rate, extractor, int(num_speakers))
    result = sd.process(samples, callback=callback).sort_by_start_time()
    segments = [(float(r.start), float(r.end), int(r.speaker)) for r in result]
    if num_speakers <= 0:
        segments = regroup_voices(segments, samples, sd.sample_rate, extractor)
    return segments


def fix_punctuation(words: list[dict]) -> bool:
    """La transcription colle la ponctuation française au mot suivant (« quoi », « ? Ou »). On la rend au mot
    d'avant : sinon deux répliques de deux personnes forment une seule phrase. Renvoie True si quelque chose a changé."""
    import re
    changed = False
    for i in range(1, len(words)):
        m = re.match(r"^\s*([?!.…:;,]+)\s+(\S.*)$", words[i]["w"])
        if m:
            words[i - 1]["w"] = words[i - 1]["w"].rstrip() + ("" if m.group(1)[0] in ".,…" else " ") + m.group(1)
            words[i]["w"] = m.group(2)
            changed = True
    return changed


def sentences(words: list[dict], max_len: float = 6.0) -> list[tuple[float, float]]:
    """Découpe le texte en phrases (ponctuation de fin ou silence) : les personnes changent entre deux phrases.
    Dans « Oh vraiment ? Ouais. », chaque phrase a sa voix, alors qu'un morceau de 8 s en mélangerait deux."""
    spans, cur = [], []
    ends = lambda x: x["w"].rstrip()[-1:] in ".?!…"
    for i, w in enumerate(words):
        # Un silence ne coupe la phrase que si elle était finie, ou s'il est long : « C'est un black et il …
        # va te niquer la tête » reste une seule phrase (et une seule personne).
        if cur and (w["w"].lstrip()[:1] in ".?!…" or w["s"] - cur[-1]["e"] > (0.35 if ends(cur[-1]) else 1.5)):
            spans.append(cur); cur = []
        cur.append(w)
        if ends(w) or i == len(words) - 1:
            spans.append(cur); cur = []
    if cur:
        spans.append(cur)
    out = []
    for span in spans:                       # une phrase très longue : coupée au plus grand silence
        stack = [span]
        while stack:
            part = stack.pop()
            if part[-1]["e"] - part[0]["s"] > max_len and len(part) > 1:
                k = max(range(1, len(part)), key=lambda j: part[j]["s"] - part[j - 1]["e"])
                stack += [part[k:], part[:k]]
            else:
                out.append((part[0]["s"], part[-1]["e"]))
                QUESTIONS[(part[0]["s"], part[-1]["e"])] = part[-1]["w"].rstrip().endswith("?")
    return sorted(out)


QUESTIONS: dict = {}  # (début, fin) d'une phrase -> elle se termine par une question (rempli par sentences)
DEBUG = None    # banc d'essai : liste où noter les groupes avant le rattachement des petits
TURN = 1        # deux moitiés d'une « phrase » qui se ressemblent moins que ça : deux personnes (1 = jamais coupé).
                # Coupé : +4 points de mots justes quand la ponctuation se perd, mais un mauvais compte plus souvent.
TURN_SIDE = 0.8  # chaque moitié dure au moins ça (en dessous, l'empreinte ne veut rien dire)


def split_turns(spans, words, embed):
    """Une transcription qui oublie un point colle deux répliques de deux personnes en une « phrase » : on la coupe
    entre deux mots là où les deux moitiés ont le moins la même voix, si elles se ressemblent vraiment peu."""
    out = []
    stack = list(spans)
    while stack:
        s, e = stack.pop()
        inside = [w for w in words if s - 0.01 <= w["s"] and w["e"] <= e + 0.01]
        cuts = [(inside[k - 1]["e"], inside[k]["s"]) for k in range(1, len(inside))
                if inside[k - 1]["e"] - s >= TURN_SIDE and e - inside[k]["s"] >= TURN_SIDE]
        best = None
        for a, b in cuts:
            sim = float(embed(s, a) @ embed(b, e))
            if best is None or sim < best[0]:
                best = (sim, a, b)
        if best and best[0] < TURN:
            q = QUESTIONS.pop((s, e), False)
            QUESTIONS[(s, best[1])] = False
            QUESTIONS[(best[2], e)] = q
            stack += [(s, best[1]), (best[2], e)]
        else:
            out.append((s, e))
    return sorted(out)


def voices_by_sentence(words, samples, rate, extractor, num: int = -1) -> list[tuple[float, float, int]]:
    """Regroupe les phrases par voix. num > 0 : exactement num personnes ; sinon le compte est automatique."""
    import numpy as np

    def embed(s, e):
        a, b = max(0, int((s - 0.05) * rate)), min(len(samples), int((e + 0.05) * rate))
        stream = extractor.create_stream()
        stream.accept_waveform(rate, np.ascontiguousarray(samples[a:b]))
        stream.input_finished()
        v = np.array(extractor.compute(stream), dtype=np.float32)
        return v / (np.linalg.norm(v) or 1)

    spans = sentences(words)
    if not spans:
        return []
    if TURN < 1:
        spans = split_turns(spans, words, embed)
    vecs = [embed(s, e) if e - s >= 0.25 else None for s, e in spans]
    solid = [i for i, (s, e) in enumerate(spans) if e - s >= SOLID and vecs[i] is not None]
    if len(solid) < 2:
        solid = [i for i, v in enumerate(vecs) if v is not None]
    if not solid:
        return [(s, e, 0) for s, e in spans]
    # 1. Empreintes recentrées sur l'extrait : on compare les voix entre elles plutôt qu'à un seuil absolu,
    #    qui ne marche jamais partout (deux hommes à la voix proche dans OSS 117, voix très différentes ailleurs).
    #    Ce premier regroupement découpe large (une même voix peut y être coupée en plusieurs morceaux).
    mu = np.mean([vecs[i] for i in solid], axis=0)
    centered = {i: (lambda u: u / (np.linalg.norm(u) or 1))(vecs[i] - mu) for i in solid}
    clusters = [[i] for i in solid]
    vec = np.stack([centered[i] for i in solid])
    sim = vec @ vec.T
    np.fill_diagonal(sim, -1)
    size = [1] * len(clusters)
    alive = list(range(len(clusters)))
    while len(alive) > 1:                     # regroupement hiérarchique, lien moyen
        if num > 0 and len(alive) <= num:
            break
        sub = sim[np.ix_(alive, alive)]
        i, j = np.unravel_index(np.argmax(sub), sub.shape)
        if num <= 0 and sub[i, j] < SPLIT:
            break
        a, b = alive[i], alive[j]
        sim[a, :] = (sim[a, :] * size[a] + sim[b, :] * size[b]) / (size[a] + size[b])
        sim[:, a] = sim[a, :]
        sim[a, a] = -1
        size[a] += size[b]
        clusters[a] += clusters[b]
        alive.remove(b)
    groups = [clusters[k] for k in alive]

    # 2. Deux morceaux sont la même voix s'ils se ressemblent entre eux presque autant qu'à l'intérieur de chacun
    #    (rapport ≥ SAME_RATIO). C'est relatif à chaque extrait : une voix seule n'est plus coupée en plusieurs.
    def within(g):
        if len(g) < 2:
            return None
        m = np.stack([vecs[i] for i in g]); s = m @ m.T
        return float((s.sum() - len(g)) / (len(g) * (len(g) - 1)))

    def ratio(a, b):
        wa, wb = within(a), within(b)
        ref = [w for w in (wa, wb) if w is not None]
        if not ref:
            return 0.0
        cross = float(np.mean([vecs[i] @ vecs[j] for i in a for j in b]))
        return cross / (sum(ref) / len(ref))

    while num <= 0 and len(groups) > 1:
        r, a, b = max((ratio(groups[a], groups[b]), a, b) for a in range(len(groups)) for b in range(a + 1, len(groups)))
        if r < SAME_RATIO:
            break
        groups[a] += groups.pop(b)

    def centroid(g):
        v = np.mean([vecs[i] for i in g], axis=0)
        return v / (np.linalg.norm(v) or 1)

    if DEBUG is not None:
        talk = [sum(spans[i][1] - spans[i][0] for i in g) for g in groups]
        for k, g in enumerate(groups):
            others = [float(centroid(g) @ centroid(h)) for o, h in enumerate(groups) if o != k]
            DEBUG.append((round(talk[k], 1), len(g), round(max(others), 3) if others else None,
                          [spans[i] for i in g]))
    if num <= 0:  # une « personne » qui parle moins de MIN_SPEECH s en tout : rattachée à la voix la plus proche.
        while len(groups) > 1:  # Une seule phrase peut être un vrai personnage (Scary Movie : le copain qui crie « À l'aide ! »)
            talk = [sum(spans[i][1] - spans[i][0] for i in g) for g in groups]
            # Un petit rôle qui ne ressemble à aucune autre voix reste un personnage (OSS 117 : l'homme à favoris,
            # 2 s en tout) ; un petit morceau qui ressemble à une voix déjà là n'est qu'un bout de celle-ci.
            near = [max((float(centroid(g) @ centroid(h)) for o, h in enumerate(groups) if o != k), default=0)
                    for k, g in enumerate(groups)]
            weak = [k for k, g in enumerate(groups)
                    if talk[k] < MIN_SPEECH or (talk[k] < SMALL and near[k] >= SMALL_SIM)]
            if not weak:
                break
            k = min(weak, key=lambda k: talk[k])
            small = groups.pop(k)
            c = centroid(small)
            best = max(range(len(groups)), key=lambda o: float(centroid(groups[o]) @ c))
            groups[best] += small
    label = {}
    for n, g in enumerate(groups):
        for i in g:
            label[i] = n
    cents = [centroid(g) for g in groups]
    def asks(j):                              # la phrase j se termine par une question
        return QUESTIONS.get(spans[j], False)

    for i, (s, e) in enumerate(spans):        # phrases courtes : la voix la plus ressemblante
        if i in label:
            continue
        if len(groups) >= 2 and i > 0 and (i - 1) in label and asks(i - 1) and e - s < SOLID:
            # « Oh vraiment ? » « Ouais. » : la réponse courte vient d'une autre personne que celle qui demande —
            # la plus ressemblante, ou à défaut celle qui a parlé juste avant la question
            others = [k for k in range(len(groups)) if k != label[i - 1]]
            if vecs[i] is not None:
                label[i] = max(others, key=lambda k: float(cents[k] @ vecs[i]))
            else:
                before = [label[j] for j in range(i - 2, -1, -1) if j in label and label[j] != label[i - 1]]
                label[i] = before[0] if before else others[0]
        elif vecs[i] is not None:
            label[i] = int(np.argmax([float(c @ vecs[i]) for c in cents]))
        else:
            near = min(label, key=lambda j: min(abs(spans[j][0] - e), abs(s - spans[j][1])))
            label[i] = label[near]
    return [(s, e, label[i]) for i, (s, e) in enumerate(spans)]


SAME_VOICE = 0.5       # ressemblance moyenne (cosinus) entre passages au-delà de laquelle c'est la même voix
                       # mesuré sur des passages de 1 à 4 s : même voix 0,5-0,9, voix différentes 0,1-0,35
MIN_SPEECH = 1.5       # en dessous, en secondes, ce n'est pas une personne de plus : on la rattache à la plus proche
SMALL = 4.0            # en dessous, une voix qui ressemble à une autre (≥ SMALL_SIM) n'en est qu'un morceau
SMALL_SIM = 0.38
PIECE = 8.0            # longueur des morceaux analysés, en secondes (repli sans texte)
# Compte automatique des personnes, réglé sur un banc de 23 scènes (1 à 4 voix, voix proches, téléphone, écho,
# bruit, Scary Movie réel) : 1. regroupement des empreintes recentrées jusqu'à SPLIT, 2. fusion des morceaux dont
# le rapport « ressemblance entre eux / ressemblance à l'intérieur » dépasse SAME_RATIO.
# Mesuré : voix différentes 0,70 au plus, même voix coupée 0,73 au moins.
SPLIT = 0.15         # parfait de 0,10 à 0,20 sur le banc : on prend le milieu
SAME_RATIO = 0.72
SOLID = 0.8            # phrases assez longues pour une empreinte fiable ; les autres rejoignent la voix la plus proche


def regroup_voices(segments, samples, rate, extractor) -> list[tuple[float, float, int]]:
    """Compte automatique : le découpage de départ coupe souvent une même voix en plusieurs (téléphone, cri,
    autre ton) et se trompe de personne. On refait le regroupement nous-mêmes : une empreinte de voix par
    morceau de parole, puis on réunit les morceaux qui se ressemblent (moyenne des ressemblances)."""
    import numpy as np

    def embed(s, e):
        stream = extractor.create_stream()
        stream.accept_waveform(rate, np.ascontiguousarray(samples[int(s * rate):int(e * rate)]))
        stream.input_finished()
        v = np.array(extractor.compute(stream), dtype=np.float32)
        return v / (np.linalg.norm(v) or 1)

    pieces = []                                   # (début, fin, empreinte ou None si trop court)
    for s, e, _ in segments:
        n = max(1, round((e - s) / PIECE))
        step = (e - s) / n
        for i in range(n):
            a, b = s + i * step, s + (i + 1) * step
            pieces.append([a, b, embed(a, b) if b - a >= 0.8 else None])
    if not pieces:
        return segments
    clusters = [[i] for i, p in enumerate(pieces) if p[2] is not None]
    if not clusters:
        return [(s, e, 0) for s, e, _ in segments]
    vec = np.stack([pieces[c[0]][2] for c in clusters])
    sim = vec @ vec.T
    np.fill_diagonal(sim, -1)
    size = [1] * len(clusters)
    alive = list(range(len(clusters)))
    while len(alive) > 1:                         # regroupement hiérarchique, lien moyen
        sub = sim[np.ix_(alive, alive)]
        i, j = np.unravel_index(np.argmax(sub), sub.shape)
        if sub[i, j] < SAME_VOICE:
            break
        a, b = alive[i], alive[j]
        sim[a, :] = (sim[a, :] * size[a] + sim[b, :] * size[b]) / (size[a] + size[b])
        sim[:, a] = sim[a, :]
        sim[a, a] = -1
        size[a] += size[b]
        clusters[a] += clusters[b]
        alive.remove(b)
    groups = [clusters[k] for k in alive]

    def centroid(g):
        v = np.mean([pieces[i][2] for i in g], axis=0)
        return v / (np.linalg.norm(v) or 1)

    # Une « personne » qui parle moins de MIN_SPEECH secondes en tout est rattachée à la voix la plus proche
    while len(groups) > 1:
        talk = [sum(pieces[i][1] - pieces[i][0] for i in g) for g in groups]
        k = int(np.argmin(talk))
        if talk[k] >= MIN_SPEECH:
            break
        c = centroid(groups[k])
        others = [o for o in range(len(groups)) if o != k]
        best = max(others, key=lambda o: float(centroid(groups[o]) @ c))
        groups[best] += groups.pop(k)
    label = {}
    for n, g in enumerate(groups):
        for i in g:
            label[i] = n
    cents = [centroid(g) for g in groups]
    for i, p in enumerate(pieces):                # morceaux trop courts : la voix du morceau voisin le plus proche
        if i not in label:
            near = min((j for j in label), key=lambda j: min(abs(pieces[j][0] - p[1]), abs(p[0] - pieces[j][1])))
            label[i] = label[near]
    return [(p[0], p[1], label[i]) for i, p in enumerate(pieces)]


def assign_speakers(words: list[dict], segments: list[tuple[float, float, int]]) -> int:
    """Donne à chaque mot la personne qui parle à ce moment. Renvoie le nombre de personnes."""
    if not segments:
        for w in words:
            w["sp"] = 0
        return 1
    segments = sorted(segments)
    for w in words:
        if w["e"] - w["s"] < 0.02:  # mot sans durée (« Ouais. » collé à 0 s) : la phrase la plus précise qui le contient
            inside = [(e - s, sp) for s, e, sp in segments if s - 0.01 <= w["s"] <= e + 0.01]
            if inside:
                w["sp"] = min(inside)[1]
                continue
        best, best_overlap, best_gap = None, 0.0, 1e9
        for start, end, sp in segments:
            if start > w["e"] + 5:
                break
            overlap = min(end, w["e"]) - max(start, w["s"])
            gap = max(start - w["e"], w["s"] - end, 0)
            if overlap > best_overlap:
                best, best_overlap = sp, overlap
            elif best_overlap <= 0 and gap < best_gap:
                best, best_gap = sp, gap
        w["sp"] = best if best is not None else 0
    # Un mot isolé entre deux mots d'une autre personne, à moins d'une demi-seconde : on le lisse
    for i in range(1, len(words) - 1):
        a, w, b = words[i - 1], words[i], words[i + 1]
        ends = lambda x: x["w"].rstrip()[-1:] in ".?!…"  # « vraiment ? Ouais. Tu » : « Ouais. » est une phrase, on n'y touche pas
        if a["sp"] == b["sp"] != w["sp"] and w["s"] - a["e"] < 0.5 and b["s"] - w["e"] < 0.5 and not ends(a) and not ends(w):
            w["sp"] = a["sp"]
    # Numérotation dans l'ordre d'apparition : Personne 1 est la première qui parle
    order = {}
    for w in words:
        order.setdefault(w["sp"], len(order))
    for w in words:
        w["sp"] = order[w["sp"]]
    return max(1, len(order))


# ------------------------------------------------------------------ prises et mixage

def kept_parts(clips: list[dict]) -> list[tuple[dict, float, float]]:
    """Ce qu'on garde de chaque prise : une prise plus récente de la même personne remplace l'ancienne là où elles se chevauchent."""
    parts = []
    for i, clip in enumerate(clips):
        pieces = [(clip["from"], clip["to"])]
        for later in clips[i + 1:]:
            if later["sp"] != clip["sp"]:
                continue
            cut = []
            for a, b in pieces:
                if later["to"] <= a or later["from"] >= b:
                    cut.append((a, b))
                    continue
                if later["from"] > a:
                    cut.append((a, later["from"]))
                if later["to"] < b:
                    cut.append((later["to"], b))
            pieces = cut
        parts.extend((clip, a, b) for a, b in pieces if b - a > 0.05)
    return parts


def speech_ranges(words: list[dict], speakers: set[int], gap=0.8, pad=0.12) -> list[tuple[float, float]]:
    ranges = []
    for w in sorted((w for w in words if w.get("sp", 0) in speakers), key=lambda w: w["s"]):
        s, e = max(0.0, w["s"] - pad), w["e"] + pad
        if ranges and s - ranges[-1][1] < gap:
            ranges[-1] = (ranges[-1][0], max(ranges[-1][1], e))
        else:
            ranges.append((s, e))
    return ranges


def vo_ranges(words: list[dict], speakers: list[dict]) -> list[tuple[float, float]]:
    """Moments où l'on garde la voix d'origine : les mots des personnages réglés sur « voix d'origine »."""
    return speech_ranges(words, {s["id"] for s in speakers if s.get("vo")}, gap=0.5, pad=0.15)


def vo_signature(words: list[dict], speakers: list[dict]) -> str:
    """Empreinte de ce qui est remis dans l'ambiance (même calcul côté page, pour savoir s'il faut la refaire)."""
    ids = ",".join(str(i) for i in sorted(s["id"] for s in speakers if s.get("vo")))
    return ids + "|" + ";".join(f"{a:.1f}-{b:.1f}" for a, b in vo_ranges(words, speakers))


def build_vo_ambiance(project_dir: Path, words: list[dict], speakers: list[dict]) -> str:
    """Refait ambiance.mp4 : l'ambiance sans voix (gardée une fois pour toutes dans ambiance.base.m4a) + la piste des
    voix, ouverte seulement pendant les répliques des personnages « voix d'origine ». Pas de nouvelle séparation :
    quelques secondes. Renvoie l'empreinte de ce qui a été fait."""
    amb, base, vocals = project_dir / "ambiance.mp4", project_dir / "ambiance.base.m4a", project_dir / "vocals.m4a"
    if not base.exists():   # première fois : l'ambiance actuelle est encore sans aucune voix
        ffmpeg("-i", str(amb), "-map", "0:a:0", "-vn", "-c:a", "copy", str(project_dir / "ambiance.base.tmp.m4a"))
        os.replace(project_dir / "ambiance.base.tmp.m4a", base)
    ranges = vo_ranges(words, speakers)
    tmp = project_dir / "ambiance.vo.mp4"
    try:
        if ranges:
            fade = 0.06   # petit fondu à chaque bord : pas de clic quand la voix s'ouvre ou se ferme
            gate = "+".join(f"clip((t-{a:.3f})/{fade},0,1)*clip(({b:.3f}-t)/{fade},0,1)" for a, b in ranges)
            graph = f"[2:a]volume='min(1,{gate})':eval=frame[v];[1:a][v]amix=inputs=2:duration=first:normalize=0[a]"
            ffmpeg("-i", str(amb), "-i", str(base), "-i", str(vocals), "-filter_complex", graph, "-map", "0:v:0", "-map", "[a]",
                   "-c:v", "copy", "-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart", str(tmp))
        else:   # plus personne en voix d'origine : l'ambiance sans voix revient telle quelle
            ffmpeg("-i", str(amb), "-i", str(base), "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-movflags", "+faststart", str(tmp))
        for attempt in range(40):   # Windows : la vidéo peut être encore ouverte par le lecteur de la page quelques instants
            try:
                os.replace(tmp, amb)
                break
            except PermissionError:
                if attempt == 39:
                    raise RuntimeError("la vidéo de la scène est encore ouverte ailleurs, réessaie dans un instant")
                time.sleep(0.25)
    finally:
        tmp.unlink(missing_ok=True)
    return vo_signature(words, speakers)


def render(project_dir: Path, words: list[dict], clips: list[dict], speakers: list[dict], out: Path,
           latency_ms=0, voice=1.0, ambience=1.0, keep_original=True, original=1.0):
    """Ambiance + prises (+ voix d'origine des personnes qu'on n'a pas doublées), sur l'image d'origine."""
    parts = kept_parts(clips)
    dubbed = {c["sp"] for c in clips}
    others = {s["id"] for s in speakers if not s.get("vo")} - dubbed   # « voix d'origine » : déjà dans l'ambiance
    keep = speech_ranges(words, others) if keep_original and (project_dir / "vocals.m4a").exists() else []
    if not parts and not keep:
        raise ValueError("Enregistre au moins une réplique.")

    shift = float(latency_ms) / 1000
    inputs = ["-i", str(project_dir / "ambiance.mp4")]
    graph = [f"[0:a]volume={ambience:.3f}[amb]"]
    mix = ["[amb]"]
    n = 1
    if keep:
        inputs += ["-i", str(project_dir / "vocals.m4a")]
        expr = "+".join(f"between(t,{a:.2f},{b:.2f})" for a, b in keep)
        graph.append(f"[{n}:a]volume={original:.3f},volume=0:enable='not({expr})'[orig]")
        mix.append("[orig]")
        n += 1
    files = {}
    for clip, a, b in parts:
        if clip["file"] not in files:
            inputs += ["-i", str(project_dir / "clips" / clip["file"])]
            files[clip["file"]] = n
            n += 1
    cams = []   # prises filmées : leur image de webcam en incrustation, en haut à droite
    for k, (clip, a, b) in enumerate(parts):
        # temps vidéo t <-> temps de la prise t - at - décalage
        start, end = a - clip["at"] - shift, b - clip["at"] - shift
        place = a
        if start < 0:
            place, start = a - start, 0.0
        if end <= start:
            continue
        if clip.get("cam"):
            cams.append((files[clip["file"]], start + shift, end + shift, place))
        graph.append(f"[{files[clip['file']]}:a]atrim=start={start:.3f}:end={end:.3f},asetpts=PTS-STARTPTS,"
                     f"highpass=f=70,acompressor=threshold=-20dB:ratio=3:attack=5:release=120,volume={voice:.3f},"
                     f"afade=t=in:d=0.02,adelay={int(place * 1000)}:all=1[c{k}]")
        mix.append(f"[c{k}]")
    graph.append(f"{''.join(mix)}amix=inputs={len(mix)}:duration=first:normalize=0,alimiter=limit=0.95[out]")
    if cams:
        width = int(probe(project_dir / "ambiance.mp4", "v:0", "stream=width") or 1280)
        cw = max(160, int(width * 0.24) // 2 * 2)
        margin = max(12, width // 60)
        base = "[0:v]"
        for k, (i, s, e, place) in enumerate(cams):
            # l'image suit la voix : même fichier, donc même décalage que l'audio (sans le calage des voix)
            graph.append(f"[{i}:v]trim=start={s:.3f}:end={e:.3f},setpts=PTS-STARTPTS+{place:.3f}/TB,hflip,"
                         f"scale={cw}:-2,format=yuv420p[cam{k}]")
            graph.append(f"{base}[cam{k}]overlay=W-w-{margin}:{margin}:enable='between(t,{place:.3f},{place + e - s:.3f})'"
                         f":eof_action=pass[v{k}]")
            base = f"[v{k}]"
        graph.append(f"{base}null[vout]")

    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8") as f:
        f.write(";\n".join(graph))
        script = f.name
    try:
        video = (["-map", "[vout]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"]
                 if cams else ["-map", "0:v:0", "-c:v", "copy"])
        common = [*video, "-map", "[out]", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(out)]
        try:
            ffmpeg(*inputs, "-filter_complex_script", script, *common)
        except RuntimeError as exc:
            if "filter_complex_script" not in str(exc) and "Unrecognized option" not in str(exc):
                raise
            ffmpeg(*inputs, "-/filter_complex", script, *common)  # ffmpeg 8 et plus
    finally:
        os.unlink(script)
