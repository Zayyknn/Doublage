"""Load processing modules only when used (API startup needs no models)."""
from importlib import import_module
from runtime_libraries import configure_ffmpeg

configure_ffmpeg()


def __getattr__(name):
    if name not in __all__:
        raise AttributeError(name)
    if name.startswith('_'):
        value = import_module(f'.{name}', __name__)
    else:
        value = getattr(import_module('.utils', __name__), name)
    globals()[name] = value
    return value


__all__ = [   # Studio Rythmo : import de la vidéo et transcription (séparation des voix comprise)
    'load_key',
    'update_key',
    '_1_ytdlp',
    '_2_asr',
]
