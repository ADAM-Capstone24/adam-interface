"""Puts the online simulator together from the files the Pi also uses.

    python tools/build_site.py [folder]      (default: build/site)

Only what is listed here is published. Try it with
`python -m http.server -d build/site`.
"""
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PARTS = {
    "site/index.html": "index.html",
    "site/online.js": "online.js",
    "adam/web/style.css": "style.css",
    "adam/web/ui.js": "ui.js",
    "adam/web/sim": "sim",
    "adam/web/vendor": "vendor",
    "adam/homing": "homing",
    "LICENSE": "LICENSE.txt",
}


def build(out: Path) -> Path:
    if out.exists():
        if not (out / "online.js").exists() and any(out.iterdir()):
            raise SystemExit(f"{out} holds something else, so it was left alone")
        shutil.rmtree(out)
    out.mkdir(parents=True)
    for source, target in PARTS.items():
        source = ROOT / source
        (shutil.copytree if source.is_dir() else shutil.copyfile)(source, out / target)
    return out


if __name__ == "__main__":
    print(build(Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "build" / "site"))
