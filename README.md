# QAre

## Quick Start

- **Prerequisites**: Python 3.12+, pip, a working virtual environment (`.venv`), Linux with a display and NetworkManager, and a self‑signed HTTPS certificate for the hotspot.  
- **Install**: ensure the virtual environment is active and run `pip install -r requirements.txt` (only `segno`).  
- **Run the sender**: `.venv/bin/python main.py` (requires a display; auto‑hotspot needs Linux + NetworkManager).  
- **Run checks**: 
  - Python self‑check: `.venv/bin/python main.py --selfcheck`  
  - JS self‑check: `node receiver.test.js`  
- **After any change** to frame format, QR rendering, or receiver logic, rerun both self‑checks.

**# Offline file transfer via Tkinter desktop app (`main.py`) looping QR frames, and a phone browser served over a self‑signed HTTPS hotspot that reassembles the frames. No build step, pip‑only dependencies.
## Run

- Start sender (needs display, Linux + NetworkManager): `.venv/bin/python main.py`  
- Python self‑check: `.venv/bin/python main.py --selfcheck`  
- JS self‑check: `node receiver.test.js`  
- Run after any change to frame format, QR rendering, or receiver logic.

## First‑time Pyodide setup

```bash
python setup_pyodide.py   # downloads ~25 MB to ./pyodide/ (git‑ignored)
```

Re‑run to repair/upgrade, then restart sender so HTTPS serves `/pyodide/`.

## Files

- `main.py` – entry point, launches GUI or runs self‑check.  
- `app.py` – Tkinter UI, hotspot, HTTPS asset server, QR frame generation; serves `/pyodide/`.  
- `selfcheck.py` – Python regression tests.  
- `setup_pyodide.py` – one‑time Pyodide download.  
- `receiver-core.js` – pure frame parsing/reassembly, DOM‑free.  
- `receiver.html`, `receiver-ui.js`, `receiver-worker.js`, `runner.js`, `jsqr.min.js` – supporting client files.  
- `pyodide/` – vendored Pyodide runtime (~25 MB, git‑ignored).  
- `requirements.txt` – only `segno`; tkinter/PIL from system Python.

## Constraints & invariants

- QR modules stay whole pixels; `qr_image()` uses integer scale, never resamples. Resized 500‑char frames silently drop modules while META still scans.  
- Receiver serves only `RECEIVER_FILES` plus files under `./pyodide/`; unknown paths fall back to `receiver.html`. **Never** add a route for the payload file – it must never travel over HTTP.  
- Camera requires HTTPS with a throwaway self‑signed cert whose SAN includes the hotspot IP; plain HTTP disables camera.  
- Receiver URL must use the AP interface IP from `nmcli IP4.ADDRESS` (polled ~4 s, NetworkManager async), not the LAN/default‑route IP. Auto‑hotspot is Linux‑only; other OSes open the settings panel.  
- `stream_loop` schedules `fps_delay - render_ms`; default 100 ms ≥ receiver scan interval; lower delays lose frames.  
- Pyodide files get `max‑age=31536000` cache; receiver assets use `no‑store`.  
- `.venv/`, `__pycache__/`, `pyodide/` must never be committed; add only source files.  
- Git has no commits; `.venv/` staged, `__pycache__/` untracked. Do not `git add -A`.

## Wire format

`META|<session>|<filename>|<size>|<total>|<sha256>` and `DATA|<session>|<idx>|<total>|<base64 chunk>` (500 chars per chunk). Parse right‑to‑left; filenames/payloads may contain `|`. Changing grammar or chunk size requires updates to `app.py`, `receiver-core.js`, and both self‑checks.

## Repo state

- No commits yet; worktree is staged. Do not commit `.venv`, `__pycache__`, or `pyodide/`.
