#!/bin/sh
set -eu

cd "$(dirname "$0")"
python="${IMG2TEXT_PYTHON:-/opt/venv/bin/python}"
deps="${IMG2TEXT_DEPS_DIR:-/opt/img2text-deps}"

case "${1-}" in
    --install-deps)
        exec "$python" -m pip install --no-index --no-deps --upgrade \
            --find-links "$PWD/wheels" --target "$deps" \
            rapidocr-onnxruntime==1.4.4 pypdfium2==5.16.0 \
            pyclipper==1.4.0 shapely==2.1.2 opencv-python-headless==4.12.0.88 \
            onnxruntime-gpu==1.23.2
        ;;
    --check-deps|--run-bundle|"")
        ;;
    *)
        printf '%s\n' "Usage: sh start.sh [--install-deps | --check-deps | --run-bundle PATH]" >&2
        exit 2
        ;;
esac

# Reuse the CUDA and cuDNN libraries installed alongside PyTorch in the image.
site_dir="$("$python" -c 'import sysconfig; print(sysconfig.get_path("platlib"))')"
for lib_dir in "$site_dir"/nvidia/*/lib; do
    if [ -d "$lib_dir" ]; then
        export LD_LIBRARY_PATH="$lib_dir${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    fi
done

if [ "${1-}" = "--run-bundle" ]; then
    exec "${2:-./dist/img2text/img2text}"
fi

if [ ! -f "$deps/cv2/__init__.py" ]; then
    printf '%s\n' "Run sh start.sh --install-deps to install the OCR wheels." >&2
    exit 1
fi

export PYTHONPATH="$deps${PYTHONPATH:+:$PYTHONPATH}"

if [ "${1-}" = "--check-deps" ]; then
    exec "$python" - "$deps" <<'PYTHON'
import sys
from importlib.util import find_spec
from pathlib import Path

spec = find_spec("cv2")
if not spec or not spec.origin or not Path(spec.origin).resolve().is_relative_to(Path(sys.argv[1]).resolve()):
    raise SystemExit("cv2 must resolve to the OCR dependency directory.")

import cv2
import onnxruntime as ort
import pypdfium2
from rapidocr_onnxruntime import RapidOCR

print(f"OpenCV {cv2.__version__} loaded from {cv2.__file__}. RapidOCR and PDFium imports succeeded.")
print(f"ONNX Runtime {ort.__version__} loaded from {ort.__file__}; providers: {', '.join(ort.get_available_providers())}")
PYTHON
fi

exec "$python" -m app.main
