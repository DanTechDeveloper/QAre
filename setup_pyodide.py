"""One-time setup: download Pyodide into ./pyodide/ so the receiver
can run Python files fully offline via the laptop's HTTPS hotspot.

Usage:
    python setup_pyodide.py

Re-run any time to upgrade or repair the local Pyodide install.
The pyodide/ directory is served by the existing HTTPS server in app.py.
"""

import hashlib
import os
import sys
import urllib.request

VERSION   = "0.26.1"
BASE_URL  = f"https://cdn.jsdelivr.net/pyodide/v{VERSION}/full/"
DEST_DIR  = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pyodide")

# Minimal file set required to boot Pyodide in a browser.
# pyodide.asm.wasm is the largest (~10 MB); everything else is small.
REQUIRED_FILES = [
    "pyodide.js",
    "pyodide.asm.js",
    "pyodide.asm.wasm",
    "python_stdlib.zip",
    "pyodide-lock.json",
]


def download(filename, dest_path):
    url = BASE_URL + filename
    print(f"  Downloading {filename} ...", end=" ", flush=True)
    try:
        urllib.request.urlretrieve(url, dest_path)
        size_mb = os.path.getsize(dest_path) / (1024 * 1024)
        print(f"done ({size_mb:.1f} MB)")
    except Exception as exc:
        print(f"FAILED: {exc}")
        raise


def already_exists(path):
    return os.path.isfile(path) and os.path.getsize(path) > 0


def main():
    os.makedirs(DEST_DIR, exist_ok=True)
    print(f"Pyodide v{VERSION} → {DEST_DIR}\n")

    any_downloaded = False
    for name in REQUIRED_FILES:
        dest = os.path.join(DEST_DIR, name)
        if already_exists(dest):
            size_mb = os.path.getsize(dest) / (1024 * 1024)
            print(f"  {name} already present ({size_mb:.1f} MB), skipping.")
        else:
            download(name, dest)
            any_downloaded = True

    print()
    if any_downloaded:
        total = sum(
            os.path.getsize(os.path.join(DEST_DIR, f))
            for f in REQUIRED_FILES
            if os.path.isfile(os.path.join(DEST_DIR, f))
        ) / (1024 * 1024)
        print(f"Setup complete. Total size: {total:.1f} MB")
    else:
        print("All files already present. Nothing to download.")

    print("\nPyodide will be served at https://<hotspot-ip>:8765/pyodide/")
    print("The receiver page loads it automatically when running .py files.")


if __name__ == "__main__":
    main()
