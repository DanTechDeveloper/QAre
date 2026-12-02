# AGENTS.md

QAre sends a file offline: a Tkinter desktop app (`main.py`) loops the file as QR frames, and a phone browser served over a self-signed HTTPS hotspot reassembles it. No build step, no package manager beyond pip.

## Run and verify

- Run the sender: `.venv/bin/python main.py` (needs a display; auto-hotspot needs Linux + NetworkManager).
- Python self-check: `.venv/bin/python main.py --selfcheck`
- JS self-check: `node receiver.test.js`
- Both are plain assert scripts — no pytest/jest, no lint, typecheck, or build. Run both after touching the frame format, QR rendering, or receiver logic.

## First-time Pyodide setup (one-time, needs internet)

The receiver can run `.py` files via Pyodide (Python compiled to WebAssembly).
Pyodide is vendored locally so the phone never needs internet after setup.

```bash
python setup_pyodide.py
```

This downloads ~25 MB into `./pyodide/` (gitignored). Re-run to repair or upgrade.
After running, restart the sender — the HTTPS server will serve `/pyodide/` to the phone.

## Files

- `main.py` — entry point only; launches GUI or runs selfcheck.
- `app.py` — Tkinter UI, hotspot, HTTPS asset server, QR rendering, frame generation.
  Serves `/pyodide/` as a directory for Pyodide files in addition to static receiver assets.
- `selfcheck.py` — Python regression tests.
- `setup_pyodide.py` — one-time download of Pyodide into `./pyodide/`.
- `receiver-core.js` — pure frame parsing/reassembly, shared by the page and the Node test. Keep it DOM-free.
- `receiver.html` — markup and styles only.
- `receiver-ui.js` — camera loop, scan state, history, cancel modal.
- `runner.js` — Compiler tab: offline code runner (Python via Pyodide, JS/HTML via iframe sandbox).
- `receiver-worker.js` — off-thread QR decoder.
- `jsqr.min.js` — vendored minified library, do not edit.
- `pyodide/` — vendored Pyodide runtime (~25 MB, gitignored). Created by `setup_pyodide.py`.
- `requirements.txt` — only `segno`; tkinter/PIL come from the system Python.

## Runner — supported languages and sandbox limits

### Python (.py) — Pyodide (WebAssembly)
Works: pure logic, math, string/list/dict, `print()`, `json`, `re`, `datetime`, `math`.
Does NOT work: `tkinter`/GUI, `subprocess`/`os.system`, `socket`, `sys.exit()`, `multiprocessing`, `ctypes`, file writes.

### JavaScript (.js, .mjs) — sandboxed iframe
Works: all ES6+, `console.log` (captured), `Math`, `JSON`, `Date`, algorithms.
Does NOT work: `fetch`/`XMLHttpRequest`, `localStorage`, `alert`/`confirm`/`prompt`, `window.location`.

### HTML (.html) — srcdoc iframe preview
Works: full HTML + CSS rendering, inline `<script>`.
Does NOT work: external `src=` URLs, external scripts.

`runner.js` validates code before running and shows yellow warnings for known unsupported patterns. Warnings are non-blocking — the user can still run.

## Wire format — three files must stay in sync

`META|<session>|<filename>|<size>|<total>|<sha256>` and `DATA|<session>|<idx>|<total>|<base64 chunk>`, 500 base64 chars per chunk. Parsing is right-to-left so filenames and payloads may contain `|` (asserted in `receiver.test.js`). Changing the grammar or chunk size means updating `app.py`, `receiver-core.js`, and both self-checks together.

## Non-obvious invariants (all covered by self-checks)

- QR modules stay whole pixels: `qr_image()` picks an integer scale and never resamples. A resized 500-char frame silently drops modules while META still scans.
- The receiver serves only `RECEIVER_FILES` plus files under `pyodide/`; unknown paths fall back to `receiver.html`. Never add a route for the payload file — the file must never travel over HTTP.
- Camera needs a secure context, hence HTTPS with a throwaway cert whose SAN includes the hotspot IP. Plain HTTP means no camera; the phone must accept the certificate warning.
- The receiver URL must use the AP interface IP from `nmcli IP4.ADDRESS` (polled ~4s, NetworkManager applies it asynchronously), not the LAN/default-route IP. Auto-hotspot is Linux-only; other OSes open the settings panel.
- `stream_loop` schedules `fps_delay - render_ms`, and the default 100 ms is deliberately >= the receiver scan interval. Lower delays lose frames.
- Pyodide files under `/pyodide/` are served with long-lived cache headers (`max-age=31536000`) since they are content-addressed by version. Receiver app assets use `no-store`.

## Repo state

Git has no commits yet; the whole `.venv/` is staged and `__pycache__/` is untracked. Do not `git add -A`; add only source files and never commit `.venv`, `__pycache__`, or `pyodide/`.

`.opencode/commands/pm.md` defines `/pm`: it plans, then stops at an approval gate. Do not implement until the user explicitly approves.
