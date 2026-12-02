"""Le moteur de Studio Rythmo : une seule préparation à la fois, dans output/.
web.py et studio.py s'en servent (file de traitement, import de la vidéo, état d'avancement)."""
from pathlib import Path
import shutil
import sys
from threading import Lock


def _configure_utf8_console():
    """Les étapes impriment de l'Unicode : la console Windows doit l'accepter."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


_configure_utf8_console()

from core.task_runner import TaskRunner  # noqa: E402
from core.utils.config_utils import load_key  # noqa: E402

runner = TaskRunner()
operation_lock = Lock()
OUTPUT = Path("output")


def prepare_input(source, existing="replace"):
    """Copie la vidéo choisie dans output/ (vidé avant), là où la transcription la cherche."""
    from core._1_ytdlp import write_input_manifest, sanitize_filename, GENERATED_AUDIO_NAMES, GENERATED_VIDEO_NAMES
    if OUTPUT.exists() and existing == "replace":
        shutil.rmtree(OUTPUT)
    OUTPUT.mkdir(exist_ok=True)
    source = Path(source)
    name = sanitize_filename(source.stem) + source.suffix.lower()
    if name.lower() in GENERATED_AUDIO_NAMES | GENERATED_VIDEO_NAMES:
        name = "input_" + name
    destination = OUTPUT / name
    shutil.copy2(source, destination)
    kind = "video" if source.suffix.lower()[1:] in load_key("allowed_video_formats") else "audio"
    write_input_manifest(str(destination), kind)


def status():
    """État de la préparation en cours (en mémoire) ; les fichiers d'output/ survivent au redémarrage."""
    files = sorted(p.name for p in OUTPUT.glob("*") if p.is_file() and not p.name.startswith('.'))
    return {
        "state": runner.state,
        "active": runner.is_active,
        "step": runner.current_label or None,
        "step_index": runner.current_step,
        "total_steps": runner.total_steps,
        "progress": runner.progress,
        "error": runner.error_msg or None,
        "pause_message": runner.pause_message or None,
        "files": files,
    }
