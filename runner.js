/* Offline code runner panel for QAre receiver.
   Supports: .py (Pyodide — served locally from /pyodide/, fully offline),
             .js  (sandboxed iframe, instant, no dependencies),
             .html (preview iframe, instant, no dependencies),
             .mjs  (same as .js).
   Public API:
     Runner.open(filename, bytes)  — open/populate the compiler tab
     Runner.isSupported(filename)  — true if the extension is runnable
*/
const Runner = (function () {
  "use strict";

  const SUPPORTED = {
    py:   "python",
    js:   "javascript",
    mjs:  "javascript",
    html: "html",
  };

  const EXT = { python: "py", javascript: "js", html: "html" };

  const STARTER = {
    python: 'print("hello from QAre")\n',
    javascript: 'console.log("hello from QAre");\n',
    html: '<!doctype html>\n<h1>Hello from QAre</h1>\n',
  };

  const NAMES = {
    python: "scratch.py",
    javascript: "scratch.js",
    html: "scratch.html",
  };

  const drafts = QRCore.createDraftStore(STARTER, NAMES);

  // Served locally by app.py from the ./pyodide/ directory — fully offline.
  const PYODIDE_LOCAL_JS    = "/pyodide/pyodide.js";
  const PYODIDE_LOCAL_INDEX = "/pyodide/";

  /* ── Validation rules ───────────────────────────────────────────── */
  // Each rule: { pattern: RegExp, message: string }
  const PYTHON_WARNINGS = [
    { pattern: /\bimport\s+tkinter\b|from\s+tkinter\b/,      message: "tkinter — GUI libraries have no display in the browser sandbox." },
    { pattern: /\bimport\s+(wx|PyQt5|PyQt6|PySide2|PySide6|kivy)\b/, message: "GUI framework — not supported in the browser sandbox." },
    { pattern: /\bimport\s+subprocess\b|os\.system\s*\(|os\.popen\s*\(/, message: "subprocess / os.system — no shell access in the browser sandbox." },
    { pattern: /\bimport\s+socket\b/,                         message: "socket — raw network access is blocked in the browser sandbox." },
    { pattern: /\bsys\.exit\s*\(/,                            message: "sys.exit() — this will crash the Python runtime context." },
    { pattern: /\bopen\s*\([^)]*[\"'][wa][\"']/,              message: "open() in write mode — no real filesystem writes in the browser sandbox." },
    { pattern: /\bimport\s+multiprocessing\b/,                message: "multiprocessing — not supported in Pyodide." },
    { pattern: /\bimport\s+ctypes\b/,                         message: "ctypes — not available in Pyodide." },
  ];

  const JS_WARNINGS = [
    { pattern: /\bfetch\s*\(|new\s+XMLHttpRequest\b/,         message: "fetch / XMLHttpRequest — network is blocked in the sandboxed iframe." },
    { pattern: /\blocalStorage\b|\bsessionStorage\b/,         message: "localStorage / sessionStorage — storage is blocked in the sandboxed iframe." },
    { pattern: /\balert\s*\(|\bconfirm\s*\(|\bprompt\s*\(/,  message: "alert / confirm / prompt — dialogs are blocked in the sandboxed iframe." },
    { pattern: /\bwindow\.location\b/,                        message: "window.location — navigation is blocked in the sandboxed iframe." },
  ];

  const HTML_WARNINGS = [
    { pattern: /\bsrc\s*=\s*["']https?:\/\//i,               message: "External src= URL — blocked by the sandbox, resource will not load." },
    { pattern: /<script[^>]+src\s*=\s*["']https?:\/\//i,     message: "External <script src=> — blocked by the sandbox." },
  ];

  function collectWarnings(code, lang) {
    const rules = lang === "python" ? PYTHON_WARNINGS
                : lang === "javascript" ? JS_WARNINGS
                : lang === "html" ? HTML_WARNINGS : [];
    return rules
      .filter((r) => r.pattern.test(code))
      .map((r) => r.message);
  }

  /* ── DOM refs (created once on first open) ──────────────────────── */
  let panelEl       = null;
  let editorEl      = null;
  let warningEl     = null;
  let outputEl      = null;
  let runBtn        = null;
  let dlBtn         = null;
  let langSelect    = null;
  let filenameLabel = null;
  let previewFrame  = null;

  function buildPanel() {
    const style = document.createElement("style");
    style.textContent = `
      #runner-panel {
        width: min(92vw, 420px); margin: 0 auto 24px;
        border: 1px solid #00ffcc; border-radius: 4px;
        background: #1a1a1a; text-align: left; overflow: hidden;
      }
      #runner-panel[hidden] { display: none; }
      #runner-header {
        display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
        background: #111; padding: 6px 10px;
      }
      #runner-lang-select {
        background: #222; color: #00ffcc; border: 1px solid #444;
        font-size: 11px; text-transform: uppercase; padding: 3px 4px;
      }
      #runner-filename {
        flex: 1; font-size: 11px; color: #888;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      #runner-run {
        font-size: 13px; padding: 4px 14px;
        background: #28a745; color: #fff; border: 0; cursor: pointer;
      }
      #runner-run:disabled { background: #555; cursor: default; }
      #runner-dl {
        font-size: 13px; padding: 4px 10px;
        background: #007acc; color: #fff; border: 0; cursor: pointer;
        white-space: nowrap;
      }
      #runner-editor {
        width: 100%; box-sizing: border-box;
        min-height: 45vh; max-height: 60vh;
        background: #111; color: #ddd;
        font-family: monospace; font-size: 13px;
        border: none; border-top: 1px solid #333; border-bottom: 1px solid #333;
        padding: 8px; resize: vertical; outline: none;
      }
      #runner-warnings {
        background: #2a1f00; border-top: 1px solid #554400;
        padding: 7px 10px; font-size: 12px; color: #ffcc44;
        white-space: pre-wrap;
      }
      #runner-warnings[hidden] { display: none; }
      #runner-output {
        min-height: 60px; max-height: 240px; overflow-y: auto;
        font-family: monospace; font-size: 12px;
        background: #0d0d0d; color: #ccc;
        padding: 8px; white-space: pre-wrap; word-break: break-all;
        border-top: 1px solid #222;
      }
      #runner-output.has-error { color: #ff6b6b; }
      #runner-preview {
        width: 100%; height: 300px; border: none;
        border-top: 1px solid #333; background: #fff; display: block;
      }
      #runner-preview[hidden] { display: none; }
    `;
    document.head.appendChild(style);

    panelEl = document.createElement("div");
    panelEl.id = "runner-panel";
    panelEl.innerHTML = `
      <div id="runner-header">
        <select id="runner-lang-select" aria-label="Language">
          <option value="python">Python</option>
          <option value="javascript">JavaScript</option>
          <option value="html">HTML</option>
        </select>
        <span id="runner-filename"></span>
        <button id="runner-dl" title="Download code">↓ Download</button>
        <button id="runner-run">▶ Run</button>
      </div>
      <textarea id="runner-editor" spellcheck="false" autocorrect="off" autocapitalize="off"></textarea>
      <div id="runner-warnings" hidden></div>
      <iframe id="runner-preview" hidden sandbox="allow-scripts"></iframe>
      <div id="runner-output">Output will appear here.</div>
    `;

    const host = document.getElementById("tab-compiler");
    (host || document.body).appendChild(panelEl);

    editorEl      = document.getElementById("runner-editor");
    warningEl     = document.getElementById("runner-warnings");
    outputEl      = document.getElementById("runner-output");
    runBtn        = document.getElementById("runner-run");
    dlBtn         = document.getElementById("runner-dl");
    langSelect    = document.getElementById("runner-lang-select");
    filenameLabel = document.getElementById("runner-filename");
    previewFrame  = document.getElementById("runner-preview");

    runBtn.addEventListener("click", onRunClick);
    dlBtn.addEventListener("click", downloadEdited);
    langSelect.addEventListener("change", () => setLanguage(langSelect.value));

    // Keep the active language's draft and warnings in sync as the user types
    editorEl.addEventListener("input", () => {
      drafts.save(currentLang, editorEl.value);
      showWarnings(currentLang, editorEl.value);
    });
  }

  /* ── State ──────────────────────────────────────────────────────── */
  let currentLang     = null;
  let currentFilename = "";
  let pyodide         = null;
  let pyodideLoading  = false;
  let pyodideReady    = false;
  let pyodideStatus   = null; // null | 'ok' | 'missing' | 'unreachable'

  /* ── Public API ─────────────────────────────────────────────────── */
  function isSupported(filename) {
    const ext = (filename.split(".").pop() || "").toLowerCase();
    return Boolean(SUPPORTED[ext]);
  }

  function open(filename, bytes) {
    const ext  = (filename.split(".").pop() || "").toLowerCase();
    const lang = SUPPORTED[ext];
    if (!lang) return false;

    if (!panelEl) buildPanel();
    if (drafts.isEdited(lang) && !confirm("Replace the code in the editor?")) return false;

    // Decode bytes → text
    let text = "";
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (_) {
      text = new TextDecoder("latin1").decode(bytes);
    }

    currentLang = lang;
    drafts.save(lang, text);
    drafts.setName(lang, filename);
    currentFilename = filename;
    langSelect.value          = lang;
    filenameLabel.textContent = filename;
    editorEl.value = text;
    showWarnings(lang, text);
    setOutput("Output will appear here.", false);
    previewFrame.hidden = true;
    previewFrame.srcdoc = "";
    runBtn.disabled = false;
    if (window.QAreTabs) window.QAreTabs.switchTab("compiler");

    // Pre-warm Pyodide immediately in background.
    // JS and HTML need nothing — they run instantly.
    if (lang === "python" && !pyodideReady && !pyodideLoading) {
      checkPyodideAvailable().then((status) => {
        if (status !== "ok") {
          setOutput(QRCore.pyodideProbeError(status), true);
          runBtn.disabled = (status === "missing");
          return;
        }
        setOutput("Pre-loading Python runtime…", false);
        loadPyodideRuntime().then(() => {
          setOutput("Python runtime ready. Click ▶ Run.", false);
        }).catch((e) => {
          setOutput("Failed to load Python runtime: " + e.message, true);
        });
      });
    }

    return true;
  }

  function setLanguage(lang) {
    if (currentLang) drafts.save(currentLang, editorEl.value);
    currentLang = lang;
    langSelect.value = lang;
    editorEl.value = drafts.codeFor(lang);
    currentFilename = drafts.nameFor(lang) || ("scratch." + (EXT[lang] || "txt"));
    filenameLabel.textContent = currentFilename;
    showWarnings(lang, editorEl.value);
    setOutput("Output will appear here.", false);
    previewFrame.hidden = true;
    previewFrame.srcdoc = "";
  }

  /* ── Warnings ───────────────────────────────────────────────────── */
  function showWarnings(lang, code) {
    if (!warningEl || !lang || !code) return;
    const warnings = collectWarnings(code, lang);
    if (warnings.length) {
      warningEl.textContent = "⚠ Sandbox limitations detected:\n• " + warnings.join("\n• ");
      warningEl.hidden = false;
    } else {
      warningEl.hidden = true;
    }
  }

  /* ── Download edited ────────────────────────────────────────────── */
  function downloadEdited() {
    const ext = EXT[currentLang] || "txt";
    const input = prompt("Save as", currentFilename || ("scratch." + ext));
    if (input === null) return;
    const name = QRCore.safeFilename(input, ext);
    drafts.save(currentLang, editorEl.value);
    drafts.setName(currentLang, name);
    currentFilename = name;
    filenameLabel.textContent = name;
    const blob = new Blob([editorEl.value], { type: "text/plain; charset=utf-8" });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement("a");
    a.href = url; a.download = name; a.click();
    URL.revokeObjectURL(url);
  }

  /* ── Helpers ────────────────────────────────────────────────────── */
  function setOutput(text, isError) {
    outputEl.textContent = text;
    outputEl.classList.toggle("has-error", Boolean(isError));
  }

  /* ── Run dispatcher ─────────────────────────────────────────────── */
  function onRunClick() {
    if (!currentLang) return;
    // Refresh warnings from current editor content before running
    showWarnings(currentLang, editorEl.value);
    setOutput("", false);
    previewFrame.hidden = true;
    runBtn.disabled = true;

    if      (currentLang === "python")     runPython();
    else if (currentLang === "javascript") runJavaScript();
    else if (currentLang === "html")       runHtml();
  }

  /* ── Python (Pyodide — local, fully offline) ────────────────────── */
  async function checkPyodideAvailable() {
    if (pyodideStatus === "ok" || pyodideStatus === "missing") return pyodideStatus;
    try {
      const res = await fetch(PYODIDE_LOCAL_JS, { method: "HEAD" });
      pyodideStatus = res.ok ? "ok" : "missing";
    } catch (_) {
      return "unreachable"; // transient; don't cache so Run can retry after server starts
    }
    return pyodideStatus;
  }

  async function runPython() {
    const code = editorEl.value;
    try {
      if (!pyodideReady) {
        const status = await checkPyodideAvailable();
        if (status !== "ok") {
          setOutput(QRCore.pyodideProbeError(status), true);
          runBtn.disabled = false;
          return;
        }
        setOutput("Loading Python runtime…", false);
        await loadPyodideRuntime();
      }

      // Capture stdout + stderr
      await pyodide.runPythonAsync(
        "import sys, io\n" +
        "_qare_buf = io.StringIO()\n" +
        "sys.stdout = _qare_buf\n" +
        "sys.stderr = _qare_buf\n"
      );

      let runError = null;
      try {
        await pyodide.runPythonAsync(code);
      } catch (e) {
        runError = e;
      }

      const out = await pyodide.runPythonAsync("_qare_buf.getvalue()");
      await pyodide.runPythonAsync(
        "sys.stdout = sys.__stdout__\n" +
        "sys.stderr = sys.__stderr__\n"
      );

      if (runError) {
        setOutput((out || "") + "\n[Error] " + String(runError), true);
      } else {
        setOutput(out || "(no output)", false);
      }
    } catch (e) {
      setOutput("[Runner error] " + String(e), true);
    } finally {
      runBtn.disabled = false;
    }
  }

  async function loadPyodideRuntime() {
    if (pyodideReady) return;
    if (pyodideLoading) {
      await new Promise((resolve) => {
        const t = setInterval(() => { if (!pyodideLoading) { clearInterval(t); resolve(); } }, 200);
      });
      return;
    }
    pyodideLoading = true;
    try {
      if (typeof globalThis.loadPyodide !== "function") {
        await new Promise((resolve, reject) => {
          const s   = document.createElement("script");
          s.src     = PYODIDE_LOCAL_JS;
          s.onload  = resolve;
          s.onerror = () => reject(new Error(
            "Could not load /pyodide/pyodide.js — run setup_pyodide.py on the laptop."
          ));
          document.head.appendChild(s);
        });
      }
      pyodide      = await globalThis.loadPyodide({ indexURL: PYODIDE_LOCAL_INDEX });
      pyodideReady = true;
    } finally {
      pyodideLoading = false;
    }
  }

  /* ── JavaScript (sandboxed iframe, instant) ─────────────────────── */
  function runJavaScript() {
    const code = editorEl.value;
    const iframeHtml = `<!doctype html><html><head></head><body><script>
      (function () {
        var lines = [];
        function post(level, args) {
          var text = Array.from(args).map(function (a) {
            try { return typeof a === "object" ? JSON.stringify(a, null, 2) : String(a); }
            catch (_) { return String(a); }
          }).join(" ");
          lines.push(text);
          parent.postMessage({ type: "qare-out", line: (level === "error" ? "[error] " : level === "warn" ? "[warn]  " : "") + text }, "*");
        }
        ["log", "info", "warn", "error"].forEach(function (m) {
          console[m] = function () { post(m, arguments); };
        });
        window.onerror = function (msg, _src, ln) {
          parent.postMessage({ type: "qare-out", line: "[error] " + msg + " (line " + ln + ")" }, "*");
          parent.postMessage({ type: "qare-done" }, "*");
        };
        try {
          ${code.replace(/<\/script>/gi, "<\\/script>")}
        } catch (e) {
          parent.postMessage({ type: "qare-out", line: "[error] " + e }, "*");
        }
        parent.postMessage({ type: "qare-done", count: lines.length }, "*");
      })();
    <\/script></body></html>`;

    const lines = [];
    let done = false;

    function onMsg(e) {
      if (!e.data) return;
      if (e.data.type === "qare-out") {
        lines.push(e.data.line);
        setOutput(lines.join("\n"), lines.some((l) => l.startsWith("[error]")));
      }
      if (e.data.type === "qare-done") {
        done = true;
        window.removeEventListener("message", onMsg);
        if (!lines.length) setOutput("(no output)", false);
        runBtn.disabled = false;
      }
    }

    window.addEventListener("message", onMsg);
    previewFrame.hidden = true;  // JS runs invisibly; only HTML needs the white preview
    previewFrame.srcdoc = iframeHtml;
    setTimeout(() => { if (!done) { window.removeEventListener("message", onMsg); runBtn.disabled = false; } }, 8000);
  }

  /* ── HTML preview (instant) ─────────────────────────────────────── */
  function runHtml() {
    previewFrame.hidden = false;
    previewFrame.srcdoc = editorEl.value;
    setOutput("(HTML preview rendered above)", false);
    runBtn.disabled = false;
  }

  function init() {
    buildPanel();
    setLanguage("python");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  return { open, isSupported };
})();
