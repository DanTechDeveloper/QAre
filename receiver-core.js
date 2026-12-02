/* Pure frame parsing/reassembly shared with main.py's META/DATA grammar. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.QRCore = api;
})(typeof globalThis !== "undefined" ? globalThis : (typeof self !== "undefined" ? self : null), function () {
  "use strict";

  function parseFrame(text) {
    if (typeof text !== "string") return null;
    const parts = text.split("|");
    const tag = parts[0];
    if (tag === "META" && parts.length >= 6) {
      const rest = parts.slice(2);
      // Optional compression flag is the very last field if it's a known flag token.
      // Known flags: "z" (zlib). If present, pop it before parsing the rest.
      let compressed = false;
      if (rest[rest.length - 1] === "z") {
        compressed = true;
        rest.pop();
      }
      const sha = rest.pop();
      const total = Number(rest.pop());
      const size = Number(rest.pop());
      const name = rest.join("|");
      const id = parts[1];
      if (!id || !name || !Number.isInteger(total) || total < 1 ||
          !Number.isInteger(size) || size < 0 || !/^[0-9a-f]{64}$/i.test(sha)) return null;
      return { type: "meta", id, name, size, total, sha, compressed };
    }
    if (tag === "DATA" && parts.length >= 5) {
      const id = parts[1];
      const idx = Number(parts[2]);
      const total = Number(parts[3]);
      const payload = parts.slice(4).join("|");
      if (!id || !Number.isInteger(idx) || idx < 1 || !Number.isInteger(total) ||
          total < 1 || idx > total || !payload) return null;
      return { type: "data", id, idx, total, payload };
    }
    return null;
  }

  const MAX_PENDING_SESSIONS = 4;

  function createSession() {
    return { meta: null, chunks: new Map(), pending: new Map() };
  }

  function bufferPending(state, frame) {
    if (!state.pending) state.pending = new Map();
    let bucket = state.pending.get(frame.id);
    if (!bucket || bucket.total !== frame.total) {
      if (!bucket && state.pending.size >= MAX_PENDING_SESSIONS) {
        state.pending.delete(state.pending.keys().next().value);
      }
      bucket = { total: frame.total, chunks: new Map() };
      state.pending.set(frame.id, bucket);
    }
    if (bucket.chunks.has(frame.idx)) return { kind: "duplicate" };
    bucket.chunks.set(frame.idx, frame.payload);
    return { kind: "buffered", id: frame.id, have: bucket.chunks.size, total: frame.total };
  }

  function accept(state, text) {
    const frame = parseFrame(text);
    if (!frame) return { kind: "invalid" };

    if (frame.type === "meta") {
      const sameSession = Boolean(
        state.meta &&
        state.meta.id === frame.id &&
        state.meta.total === frame.total &&
        state.meta.sha === frame.sha
      );
      const reset = Boolean(state.meta && state.meta.id !== frame.id);
      const pending = !state.meta && state.pending ? state.pending.get(frame.id) : null;
      state.meta = frame;
      if (!sameSession) {
        state.chunks = pending && pending.total === frame.total ? pending.chunks : new Map();
      }
      if (state.pending) state.pending.clear();
      const have = state.chunks.size;
      return { kind: "meta", meta: frame, reset, have, complete: have >= frame.total };
    }

    if (!state.meta) return bufferPending(state, frame);
    if (state.meta.id !== frame.id || state.meta.total !== frame.total) {
      return { kind: "mismatch" };
    }
    if (state.chunks.has(frame.idx)) return { kind: "duplicate" };
    state.chunks.set(frame.idx, frame.payload);
    if (state.chunks.size >= state.meta.total) return { kind: "complete", meta: state.meta };
    return { kind: "data", have: state.chunks.size, total: state.meta.total };
  }

  function decodeBase64(text) {
    if (typeof Uint8Array.fromBase64 === "function") {
      return Uint8Array.fromBase64(text);
    }
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function assemble(state) {
    const meta = state.meta;
    if (!meta) throw new Error("no metadata scanned yet");
    const parts = [];
    for (let i = 1; i <= meta.total; i++) {
      if (!state.chunks.has(i)) throw new Error("missing chunk " + i);
      parts.push(state.chunks.get(i));
    }
    const bytes = decodeBase64(parts.join(""));
    // For uncompressed transfers, verify size immediately.
    // For compressed transfers the size check happens after decompression in the caller.
    if (!meta.compressed && bytes.length !== meta.size) throw new Error("size mismatch");
    return { name: meta.name, bytes, compressed: Boolean(meta.compressed) };
  }

  // Decompress a zlib-wrapped Uint8Array using the browser's DecompressionStream.
  // Returns a Promise<Uint8Array>. Must only be called in browser context.
  async function zlibDecompress(data) {
    // zlib format: 2-byte header + deflate stream + 4-byte adler32 checksum.
    // DecompressionStream("deflate-raw") inflates bare deflate; strip the wrapper.
    const raw = data.slice(2, data.length - 4);
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    const reader = ds.readable.getReader();
    const chunks = [];
    writer.write(raw);
    writer.close();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) { out.set(c, offset); offset += c.length; }
    return out;
  }

  async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  function computeScanRoi(vw, vh, trackedRoi) {
    if (!vw || !vh) return null;
    if (trackedRoi) {
      const sSize = Math.max(1, Math.min(trackedRoi.sSize, vw, vh));
      const sx = Math.max(0, Math.min(vw - sSize, Math.round(trackedRoi.sx)));
      const sy = Math.max(0, Math.min(vh - sSize, Math.round(trackedRoi.sy)));
      return { sx, sy, sSize, dstSize: Math.min(560, sSize), tracked: true };
    }
    const vis = Math.min(vw, vh);
    const sSize = Math.max(1, Math.round(vis * 0.9));
    const sx = Math.floor((vw - sSize) / 2);
    const sy = Math.floor((vh - sSize) / 2);
    return { sx, sy, sSize, dstSize: Math.min(600, sSize), tracked: false };
  }

  function nextTrackedRoi(box, srcRoi, decW, decH, vw, vh) {
    if (!box || !srcRoi || !decW || !decH || !vw || !vh || box.width <= 0 || box.height <= 0) {
      return null;
    }
    const scaleX = srcRoi.sw / decW;
    const scaleY = srcRoi.sh / decH;
    const bw = box.width * scaleX;
    const bh = box.height * scaleY;
    const cx = srcRoi.sx + (box.x + box.width / 2) * scaleX;
    const cy = srcRoi.sy + (box.y + box.height / 2) * scaleY;
    const maxSide = Math.min(vw, vh);
    const minSide = Math.min(180, maxSide);
    const sSize = Math.max(minSide, Math.min(maxSide, Math.round(Math.max(bw, bh) * 1.4)));
    const sx = Math.max(0, Math.min(vw - sSize, Math.round(cx - sSize / 2)));
    const sy = Math.max(0, Math.min(vh - sSize, Math.round(cy - sSize / 2)));
    return { sx, sy, sSize };
  }

  function boxFromLocation(loc) {
    if (!loc) return null;
    const pts = [
      loc.topLeftCorner,
      loc.topRightCorner,
      loc.bottomRightCorner,
      loc.bottomLeftCorner,
    ];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (!p) return null;
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  }

  const RESOLUTION_PRESETS = [
    { width: 640, height: 480, tag: "480p" },
    { width: 1280, height: 720, tag: "720p" },
    { width: 1920, height: 1080, tag: "1080p" },
    { width: 2560, height: 1440, tag: "1440p" },
    { width: 3840, height: 2160, tag: "4K" },
  ];

  function buildResolutionOptions(caps, activeW, activeH) {
    const hasCaps = Boolean(
      caps && caps.width && caps.height &&
      Number.isFinite(caps.width.max) && Number.isFinite(caps.height.max)
    );
    const options = [];
    if (hasCaps) {
      const maxLong = Math.max(caps.width.max, caps.height.max);
      const maxShort = Math.min(caps.width.max, caps.height.max);
      const minLong = Math.max(caps.width.min || 0, caps.height.min || 0);
      const minShort = Math.min(caps.width.min || 0, caps.height.min || 0);
      for (let i = 0; i < RESOLUTION_PRESETS.length; i++) {
        const p = RESOLUTION_PRESETS[i];
        if (p.width <= maxLong && p.height <= maxShort &&
            p.width >= minLong && p.height >= minShort) {
          options.push({
            key: `${p.width}x${p.height}`,
            label: `${p.tag} (${p.width}x${p.height})`,
            width: p.width,
            height: p.height,
          });
        }
      }
      const maxKey = `${maxLong}x${maxShort}`;
      if (maxLong > 0 && maxShort > 0 && !options.some((o) => o.key === maxKey)) {
        options.push({
          key: maxKey,
          label: `Max (${maxLong}x${maxShort})`,
          width: maxLong,
          height: maxShort,
        });
      }
    }
    if (!options.length) {
      for (let i = 0; i < 3; i++) {
        const p = RESOLUTION_PRESETS[i];
        options.push({
          key: `${p.width}x${p.height}`,
          label: `${p.tag} (${p.width}x${p.height})`,
          width: p.width,
          height: p.height,
        });
      }
    }
    let activeKey = "";
    if (activeW > 0 && activeH > 0) {
      const longSide = Math.max(activeW, activeH);
      const shortSide = Math.min(activeW, activeH);
      activeKey = `${longSide}x${shortSide}`;
      if (!options.some((o) => o.key === activeKey)) {
        options.unshift({
          key: activeKey,
          label: `Current (${activeW}x${activeH})`,
          width: activeW,
          height: activeH,
        });
      }
    }
    return { options, activeKey };
  }

  function cameraSortRank(label) {
    if (/\b(back|rear|environment)\b/i.test(label)) return 0;
    if (/\b(front|user)\b/i.test(label)) return 2;
    return 1;
  }

  function normalizeCameraList(devices) {
    const cams = [];
    const seen = new Map();
    let idx = 0;
    for (let i = 0; i < (devices || []).length; i++) {
      const d = devices[i];
      if (!d || d.kind !== "videoinput") continue;
      idx++;
      const base = (d.label || "").trim() || `Camera ${idx}`;
      const count = (seen.get(base) || 0) + 1;
      seen.set(base, count);
      cams.push({
        deviceId: d.deviceId || "",
        label: count > 1 ? `${base} #${count}` : base,
        rank: cameraSortRank(base),
        order: idx,
      });
    }
    cams.sort((a, b) => (a.rank - b.rank) || (a.order - b.order));
    return cams.map(({ deviceId, label }) => ({ deviceId, label }));
  }

  function safeFilename(name, ext) {
    let base = String(name == null ? "" : name).trim().split(/[\\/]/).pop() || "";
    base = base.replace(/[\x00-\x1f<>:"|?*]/g, "_").replace(/^\.+|\.+$/g, "");
    if (!base) return "scratch." + ext;
    return /\.[^.]+$/.test(base) ? base : base + "." + ext;
  }

  function createDraftStore(starters, names) {
    const code = {};
    const file = {};
    for (const lang of Object.keys(starters)) {
      code[lang] = starters[lang];
      file[lang] = names[lang] || "";
    }
    const known = (lang) => Object.prototype.hasOwnProperty.call(code, lang);
    return {
      save(lang, value) { if (known(lang)) code[lang] = value; },
      codeFor(lang) { return code[lang] || ""; },
      nameFor(lang) { return file[lang] || ""; },
      setName(lang, value) { if (known(lang)) file[lang] = value; },
      isEdited(lang) {
        const value = code[lang] || "";
        return Boolean(value.trim() && !Object.values(starters).includes(value));
      },
    };
  }

  function pyodideProbeError(kind) {
    if (kind === "unreachable") {
      return "⚠ Can't reach the Python runtime on the receiver server.\n" +
        "Make sure the sender has Start Receiver / Hotspot ON, then reload this page.";
    }
    return "⚠ Python runtime not found.\n" +
      "Run on the laptop:\n\n    python setup_pyodide.py\n\nThen restart the sender.";
  }

  return {
    parseFrame, createSession, accept, assemble, decodeBase64, sha256Hex,
    zlibDecompress, safeFilename, createDraftStore, pyodideProbeError,
    computeScanRoi, nextTrackedRoi, boxFromLocation,
    buildResolutionOptions, normalizeCameraList,
  };
});
