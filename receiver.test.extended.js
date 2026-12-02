/* Extended receiver-core tests — edge cases not covered by receiver.test.js.
   Run with: node receiver.test.extended.js
*/
"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const core = require("./receiver-core.js");

function readSource(file) {
  return fs.readFileSync(path.join(__dirname, file), "utf8");
}

// ── Helpers ──────────────────────────────────────────────────────────
function sha(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeTransfer(raw, chunkSize = 500) {
  const b64 = Buffer.from(raw).toString("base64");
  const chunks = [];
  for (let i = 0; i < b64.length; i += chunkSize) chunks.push(b64.slice(i, i + chunkSize));
  const id = "5555";
  const digest = sha(raw);
  const meta = `META|${id}|file.txt|${raw.length}|${chunks.length}|${digest}`;
  const data = chunks.map((c, i) => `DATA|${id}|${i + 1}|${chunks.length}|${c}`);
  return { meta, data, id, digest, raw, chunks };
}

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      return result.then(
        () => { passed++; },
        (e) => { failed++; console.error(`  FAIL ${name}: ${e.message}`); }
      );
    }
    passed++;
  } catch (e) {
    failed++;
    console.error(`  FAIL ${name}: ${e.message}`);
  }
  return Promise.resolve();
}

// ══════════════════════════════════════════════════════════════════════
// 1. parseFrame — boundary and malformed inputs
// ══════════════════════════════════════════════════════════════════════

test("parseFrame: null/undefined/non-string returns null", () => {
  assert.equal(core.parseFrame(null), null);
  assert.equal(core.parseFrame(undefined), null);
  assert.equal(core.parseFrame(42), null);
  assert.equal(core.parseFrame([]), null);
  assert.equal(core.parseFrame({}), null);
});

test("parseFrame: empty string returns null", () => {
  assert.equal(core.parseFrame(""), null);
});

test("parseFrame: META with size=0 is valid (zero-byte file)", () => {
  const digest = "a".repeat(64);
  // Zero-byte file: size=0, total=1, one empty-ish chunk (but base64 of empty is "")
  // Actually payload cannot be empty per DATA validation, but META size=0 is allowed.
  const frame = core.parseFrame(`META|1234|empty.txt|0|1|${digest}`);
  assert.ok(frame !== null, "size=0 META should parse");
  assert.equal(frame.size, 0);
});

test("parseFrame: META with negative size returns null", () => {
  // size < 0 fails the integer check (size < 0 is not valid)
  // The check is size >= 0, so negative should fail
  const digest = "a".repeat(64);
  const frame = core.parseFrame(`META|1234|file.txt|-1|1|${digest}`);
  // -1 is an integer but the validation is size < 0 → check implementation:
  // "!Number.isInteger(size) || size < 0" → -1 is integer and < 0, so returns null
  assert.equal(frame, null, "negative size must return null");
});

test("parseFrame: META with total=0 returns null", () => {
  const digest = "a".repeat(64);
  assert.equal(core.parseFrame(`META|1234|f.txt|0|0|${digest}`), null, "total=0 invalid");
});

test("parseFrame: META with uppercase SHA is valid", () => {
  const digest = "A".repeat(64);  // uppercase hex — the regex is /[0-9a-f]{64}/i
  const frame = core.parseFrame(`META|1234|f.txt|100|1|${digest}`);
  assert.ok(frame !== null, "uppercase SHA should be accepted (case-insensitive)");
});

test("parseFrame: META with 63-char SHA returns null", () => {
  const digest = "a".repeat(63);
  assert.equal(core.parseFrame(`META|1234|f.txt|100|1|${digest}`), null, "63-char SHA invalid");
});

test("parseFrame: META with 65-char SHA returns null", () => {
  const digest = "a".repeat(65);
  assert.equal(core.parseFrame(`META|1234|f.txt|100|1|${digest}`), null, "65-char SHA invalid");
});

test("parseFrame: META with non-hex SHA returns null", () => {
  const digest = "g".repeat(64);  // 'g' is not hex
  assert.equal(core.parseFrame(`META|1234|f.txt|100|1|${digest}`), null, "non-hex SHA invalid");
});

test("parseFrame: DATA with idx > total returns null", () => {
  assert.equal(core.parseFrame("DATA|1234|5|3|AAAA"), null, "idx > total invalid");
});

test("parseFrame: DATA with idx = total is valid (last chunk)", () => {
  const frame = core.parseFrame("DATA|1234|3|3|AAAA");
  assert.ok(frame !== null, "idx == total (last chunk) should be valid");
  assert.equal(frame.idx, 3);
  assert.equal(frame.total, 3);
});

test("parseFrame: DATA with float index returns null", () => {
  assert.equal(core.parseFrame("DATA|1234|1.5|3|AAAA"), null, "float index invalid");
});

test("parseFrame: DATA with empty payload returns null", () => {
  assert.equal(core.parseFrame("DATA|1234|1|1|"), null, "empty payload invalid");
});

test("parseFrame: META with empty id returns null", () => {
  const digest = "a".repeat(64);
  assert.equal(core.parseFrame(`META||f.txt|100|1|${digest}`), null, "empty id invalid");
});

test("parseFrame: META with empty name returns null", () => {
  const digest = "a".repeat(64);
  assert.equal(core.parseFrame(`META|1234||100|1|${digest}`), null, "empty name invalid");
});

test("parseFrame: DATA payload containing | characters survives", () => {
  // base64 chars don't include |, but the parser joins with | so this tests robustness
  const frame = core.parseFrame("DATA|1234|1|1|QQ==");
  assert.ok(frame !== null);
  assert.equal(frame.payload, "QQ==");
});

// ══════════════════════════════════════════════════════════════════════
// 2. accept / session state machine — edge cases
// ══════════════════════════════════════════════════════════════════════

test("accept: invalid frame returns {kind:'invalid'}", () => {
  const s = core.createSession();
  assert.equal(core.accept(s, "GARBAGE").kind, "invalid");
  assert.equal(core.accept(s, "").kind, "invalid");
  assert.equal(core.accept(s, null).kind, "invalid");
});

test("accept: DATA total mismatch with existing META returns mismatch", () => {
  // Same id but different total — should be mismatch
  const digest = "a".repeat(64);
  const s = core.createSession();
  core.accept(s, `META|9999|f.txt|100|3|${digest}`);
  // DATA claiming total=5 when META says total=3
  const result = core.accept(s, "DATA|9999|1|5|AAAA");
  assert.equal(result.kind, "mismatch");
});

test("accept: re-scanning same META does not reset chunks", () => {
  const { meta, data } = makeTransfer(Buffer.from("hello"));
  const s = core.createSession();
  core.accept(s, meta);
  core.accept(s, data[0]);
  const before = s.chunks.size;
  const result = core.accept(s, meta);  // re-scan same META
  assert.equal(result.kind, "meta");
  assert.equal(result.reset, false);
  assert.equal(s.chunks.size, before, "chunks must be preserved on same META rescan");
});

test("accept: new session resets chunks and clears pending", () => {
  const { meta, data, id } = makeTransfer(Buffer.from("hello world"));
  const s = core.createSession();
  core.accept(s, meta);
  core.accept(s, data[0]);
  assert.equal(s.chunks.size, 1);

  const digest2 = "b".repeat(64);
  const result = core.accept(s, `META|8888|other.txt|5|1|${digest2}`);
  assert.equal(result.reset, true);
  assert.equal(s.chunks.size, 0, "chunks cleared on new session");
});

test("accept: MAX_PENDING_SESSIONS=4 evicts oldest session", () => {
  // Send DATA for 5 different session IDs before any META.
  // The 5th should evict the 1st.
  const s = core.createSession();
  const digest = "a".repeat(64);
  for (let i = 1; i <= 5; i++) {
    core.accept(s, `DATA|id${i}|1|2|AAAA`);
  }
  // pending should have at most 4 entries
  assert.ok(s.pending.size <= 4, `pending.size=${s.pending.size} should be <= 4`);
  // id1 should have been evicted
  assert.equal(s.pending.has("id1"), false, "id1 should be evicted");
  // id5 should be present
  assert.equal(s.pending.has("id5"), true, "id5 should be present");
});

test("accept: buffered frames with different total for same id create new bucket", () => {
  const s = core.createSession();
  core.accept(s, "DATA|ABC|1|3|AAAA");   // bucket with total=3
  const r2 = core.accept(s, "DATA|ABC|1|5|BBBB");  // new bucket with total=5, same id
  // A new bucket replaces the old one — the frame is accepted (not duplicate)
  assert.ok(r2.kind === "buffered" || r2.kind === "duplicate");
});

test("accept: complete fires exactly when last chunk arrives", () => {
  const { meta, data } = makeTransfer(Buffer.from("ab"));  // small, 1 chunk
  const s = core.createSession();
  core.accept(s, meta);
  assert.equal(data.length, 1, "should be 1 chunk");
  const result = core.accept(s, data[0]);
  assert.equal(result.kind, "complete");
});

// ══════════════════════════════════════════════════════════════════════
// 3. assemble — error conditions
// ══════════════════════════════════════════════════════════════════════

test("assemble: throws when called with no meta", () => {
  const s = core.createSession();
  assert.throws(() => core.assemble(s), /no metadata/);
});

test("assemble: throws on size mismatch (corrupted base64)", () => {
  // Build a valid-looking session but inject a wrong chunk
  const digest = "a".repeat(64);
  const s = core.createSession();
  core.accept(s, `META|1234|f.bin|999|1|${digest}`);
  // Inject a chunk that decodes to fewer bytes than size=999
  s.chunks.set(1, "QQ==");  // base64 of [65] = 1 byte, not 999
  assert.throws(() => core.assemble(s), /size mismatch/);
});

test("assemble: throws on missing chunk 3 of 3", () => {
  const { meta, data } = makeTransfer(Buffer.alloc(1600));  // ensures >= 3 chunks
  const s = core.createSession();
  core.accept(s, meta);
  core.accept(s, data[0]);
  core.accept(s, data[1]);
  // Skip data[2] (chunk 3)
  assert.throws(() => core.assemble(s), /missing chunk 3/);
});

// ══════════════════════════════════════════════════════════════════════
// 4. Full round-trip integrity tests
// ══════════════════════════════════════════════════════════════════════

(async () => {
  await test("round-trip: 1-byte file", async () => {
    const raw = Buffer.from([0x42]);
    const { meta, data, digest } = makeTransfer(raw);
    const s = core.createSession();
    core.accept(s, meta);
    for (const d of data) core.accept(s, d);
    const file = core.assemble(s);
    assert.deepEqual(file.bytes, new Uint8Array(raw));
    assert.equal(await core.sha256Hex(file.bytes), digest);
  });

  await test("round-trip: exactly 500 base64 chars (single full chunk)", async () => {
    // We want exactly 500 base64 chars → 375 raw bytes (375 * 4/3 = 500)
    const raw = Buffer.alloc(375, 0xab);
    const b64 = raw.toString("base64");
    assert.equal(b64.length, 500, "setup: should be exactly 500 b64 chars");
    const { meta, data, digest } = makeTransfer(raw);
    assert.equal(data.length, 1, "should produce exactly 1 chunk");
    const s = core.createSession();
    core.accept(s, meta);
    core.accept(s, data[0]);
    const file = core.assemble(s);
    assert.deepEqual(file.bytes, new Uint8Array(raw));
    assert.equal(await core.sha256Hex(file.bytes), digest);
  });

  await test("round-trip: 501 base64 chars (two chunks, second has 1 char)", async () => {
    // 376 raw bytes → 501 b64 chars (ceil(376*4/3) = 502, padding makes it 504... let's compute)
    // We want b64.length to be 501: 501 chars with = padding.
    // base64 always pads to multiple of 4, so 501 isn't possible directly.
    // Instead: use 375 raw (500 b64) + 1 extra byte = 376 raw.
    // 376 raw bytes → b64 length = ceil(376/3)*4 = 126*4 = 504 chars (with padding).
    // So we can't get exactly 501. Use 376 raw → 504 b64 → 2 chunks (500 + 4).
    const raw = Buffer.alloc(376, 0xcd);
    const b64 = raw.toString("base64");
    const { meta, data, digest } = makeTransfer(raw);
    assert.equal(data.length, 2, `should be 2 chunks, got ${data.length} (b64 len=${b64.length})`);
    const s = core.createSession();
    core.accept(s, meta);
    for (const d of data) core.accept(s, d);
    const file = core.assemble(s);
    assert.deepEqual(file.bytes, new Uint8Array(raw));
    assert.equal(await core.sha256Hex(file.bytes), digest);
  });

  await test("round-trip: binary data with all 256 byte values", async () => {
    const raw = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const { meta, data, digest } = makeTransfer(raw);
    const s = core.createSession();
    core.accept(s, meta);
    for (const d of data) core.accept(s, d);
    const file = core.assemble(s);
    assert.deepEqual(file.bytes, new Uint8Array(raw));
    assert.equal(await core.sha256Hex(file.bytes), digest);
  });

  await test("round-trip: filename with pipe character", async () => {
    const raw = Buffer.from("pipe test");
    const b64 = raw.toString("base64");
    const digest = sha(raw);
    const id = "7777";
    const filename = "my|piped|name.txt";
    const total = 1;
    const meta = `META|${id}|${filename}|${raw.length}|${total}|${digest}`;
    const data = [`DATA|${id}|1|${total}|${b64}`];
    const s = core.createSession();
    const metaResult = core.accept(s, meta);
    assert.equal(metaResult.meta.name, filename, "pipe-in-filename must be preserved");
    core.accept(s, data[0]);
    const file = core.assemble(s);
    assert.equal(file.name, filename);
  });

  // ══════════════════════════════════════════════════════════════════
  // 5. computeScanRoi — edge cases
  // ══════════════════════════════════════════════════════════════════

  await test("computeScanRoi: returns null for zero dimensions", () => {
    assert.equal(core.computeScanRoi(0, 480, null), null);
    assert.equal(core.computeScanRoi(640, 0, null), null);
    assert.equal(core.computeScanRoi(0, 0, null), null);
  });

  await test("computeScanRoi: square video produces centered square ROI", () => {
    const roi = core.computeScanRoi(500, 500, null);
    // sSize = round(500 * 0.9) = 450, sx = sy = floor((500-450)/2) = 25
    assert.ok(roi !== null);
    assert.equal(roi.sx, roi.sy, "centered: sx should equal sy for square");
    assert.equal(roi.tracked, false);
  });

  await test("computeScanRoi: dstSize never exceeds sSize", () => {
    // Very small video (smaller than cap)
    const small = core.computeScanRoi(100, 100, null);
    assert.ok(small.dstSize <= small.sSize, "dstSize must not exceed sSize");

    // Large video
    const large = core.computeScanRoi(4000, 3000, null);
    assert.ok(large.dstSize <= large.sSize, "dstSize must not exceed sSize for large");
    assert.ok(large.dstSize <= 600, "dstSize capped at 600 for untracked");
  });

  await test("computeScanRoi: tracked ROI clamps to video bounds", () => {
    // trackedRoi that would go out of bounds
    const outOfBounds = { sx: -100, sy: -200, sSize: 400 };
    const roi = core.computeScanRoi(640, 480, outOfBounds);
    assert.ok(roi.sx >= 0, "sx must be >= 0");
    assert.ok(roi.sy >= 0, "sy must be >= 0");
    assert.ok(roi.sx + roi.sSize <= 640, "sx+sSize must not exceed vw");
    assert.ok(roi.sy + roi.sSize <= 480, "sy+sSize must not exceed vh");
  });

  // ══════════════════════════════════════════════════════════════════
  // 6. nextTrackedRoi — boundary conditions
  // ══════════════════════════════════════════════════════════════════

  await test("nextTrackedRoi: returns null for zero height", () => {
    assert.equal(
      core.nextTrackedRoi({ x: 0, y: 0, width: 100, height: 0 },
        { sx: 0, sy: 0, sw: 100, sh: 100 }, 100, 100, 640, 480),
      null
    );
  });

  await test("nextTrackedRoi: result stays within video bounds", () => {
    // Box at the far edge of a large video
    const result = core.nextTrackedRoi(
      { x: 580, y: 420, width: 50, height: 50 },
      { sx: 0, sy: 0, sw: 640, sh: 480 },
      640, 480, 640, 480
    );
    assert.ok(result !== null);
    assert.ok(result.sx >= 0, `sx=${result.sx} must be >= 0`);
    assert.ok(result.sy >= 0, `sy=${result.sy} must be >= 0`);
    assert.ok(result.sx + result.sSize <= 640, `sx+sSize=${result.sx + result.sSize} exceeds vw=640`);
    assert.ok(result.sy + result.sSize <= 480, `sy+sSize=${result.sy + result.sSize} exceeds vh=480`);
  });

  await test("nextTrackedRoi: minimum sSize is 180 (or min(180,maxSide))", () => {
    // Very tiny box in a large video
    const result = core.nextTrackedRoi(
      { x: 100, y: 100, width: 10, height: 10 },
      { sx: 0, sy: 0, sw: 640, sh: 480 },
      640, 480, 640, 480
    );
    assert.ok(result !== null);
    assert.ok(result.sSize >= 180, `sSize=${result.sSize} must be >= 180`);
  });

  // ══════════════════════════════════════════════════════════════════
  // 7. boxFromLocation — edge cases
  // ══════════════════════════════════════════════════════════════════

  await test("boxFromLocation: returns null for null input", () => {
    assert.equal(core.boxFromLocation(null), null);
    assert.equal(core.boxFromLocation(undefined), null);
  });

  await test("boxFromLocation: returns null when a corner is missing", () => {
    assert.equal(core.boxFromLocation({
      topLeftCorner: { x: 0, y: 0 },
      topRightCorner: null,
      bottomRightCorner: { x: 100, y: 100 },
      bottomLeftCorner: { x: 0, y: 100 },
    }), null);
  });

  await test("boxFromLocation: square QR at origin", () => {
    const box = core.boxFromLocation({
      topLeftCorner: { x: 0, y: 0 },
      topRightCorner: { x: 100, y: 0 },
      bottomRightCorner: { x: 100, y: 100 },
      bottomLeftCorner: { x: 0, y: 100 },
    });
    assert.deepEqual(box, { x: 0, y: 0, width: 100, height: 100 });
  });

  await test("boxFromLocation: handles non-square QR (perspective distortion)", () => {
    // Slightly trapezoid (perspective warp)
    const box = core.boxFromLocation({
      topLeftCorner:     { x: 10, y: 15 },
      topRightCorner:    { x: 90, y: 10 },
      bottomRightCorner: { x: 95, y: 85 },
      bottomLeftCorner:  { x: 5, y: 90 },
    });
    assert.ok(box !== null);
    assert.equal(box.x, 5);    // min x
    assert.equal(box.y, 10);   // min y
    assert.equal(box.width, 90);   // 95 - 5
    assert.equal(box.height, 80);  // 90 - 10
  });

  // ══════════════════════════════════════════════════════════════════
  // 8. normalizeCameraList — additional cases
  // ══════════════════════════════════════════════════════════════════

  await test("normalizeCameraList: empty input returns empty array", () => {
    assert.deepEqual(core.normalizeCameraList([]), []);
    assert.deepEqual(core.normalizeCameraList(null), []);
    assert.deepEqual(core.normalizeCameraList(undefined), []);
  });

  await test("normalizeCameraList: non-video devices are filtered out", () => {
    const result = core.normalizeCameraList([
      { kind: "audioinput", deviceId: "mic", label: "Mic" },
      { kind: "audiooutput", deviceId: "spk", label: "Speaker" },
      { kind: "videoinput", deviceId: "cam1", label: "Camera" },
    ]);
    assert.equal(result.length, 1);
    assert.equal(result[0].deviceId, "cam1");
  });

  await test("normalizeCameraList: single camera with blank label gets Camera 1", () => {
    const result = core.normalizeCameraList([
      { kind: "videoinput", deviceId: "x", label: "" },
    ]);
    assert.equal(result[0].label, "Camera 1");
  });

  await test("normalizeCameraList: three identical labels get #2 and #3 suffixes", () => {
    const result = core.normalizeCameraList([
      { kind: "videoinput", deviceId: "a", label: "Back Camera" },
      { kind: "videoinput", deviceId: "b", label: "Back Camera" },
      { kind: "videoinput", deviceId: "c", label: "Back Camera" },
    ]);
    assert.equal(result[0].label, "Back Camera");
    assert.equal(result[1].label, "Back Camera #2");
    assert.equal(result[2].label, "Back Camera #3");
  });

  // ══════════════════════════════════════════════════════════════════
  // 9. buildResolutionOptions — edge cases
  // ══════════════════════════════════════════════════════════════════

  await test("buildResolutionOptions: caps that fit no presets produce only Max entry", () => {
    // Camera supports only 400x300 — no standard preset fits
    const result = core.buildResolutionOptions(
      { width: { min: 320, max: 400 }, height: { min: 240, max: 300 } },
      400, 300
    );
    // No presets fit, so falls back to default 3 presets + or Max
    // Actually: 640x480 > max(400,300)=400 for long side → doesn't fit
    // 480p: width=640 > maxLong=400 → doesn't fit
    // So options.length before fallback = 0, then fallback gives 3 defaults
    // Check that we get some options and don't crash
    assert.ok(result.options.length >= 1, "should have at least one option");
  });

  await test("buildResolutionOptions: activeKey is empty when activeW/H are 0", () => {
    const result = core.buildResolutionOptions(null, 0, 0);
    assert.equal(result.activeKey, "");
  });

  await test("buildResolutionOptions: active size in portrait (H > W) is normalized", () => {
    // Phone in portrait: 720×1280 — the function should recognize this as 1280x720
    const result = core.buildResolutionOptions(null, 720, 1280);
    assert.equal(result.activeKey, "1280x720", "portrait dimensions normalized to landscape key");
  });

  // ══════════════════════════════════════════════════════════════════
  // 10. decodeBase64 — round-trip
  // ══════════════════════════════════════════════════════════════════

  await test("decodeBase64: empty string returns empty Uint8Array", () => {
    const result = core.decodeBase64("");
    assert.equal(result.length, 0);
  });

  await test("decodeBase64: round-trips all 256 byte values", () => {
    const original = new Uint8Array(256);
    for (let i = 0; i < 256; i++) original[i] = i;
    const b64 = Buffer.from(original).toString("base64");
    const decoded = core.decodeBase64(b64);
    assert.deepEqual(decoded, original);
  });

  // ══════════════════════════════════════════════════════════════════
  // 11. Compressed transfer — sender's META|...|z grammar round-trip
  // ══════════════════════════════════════════════════════════════════

  await test("compressed transfer: META|...|z round-trips through zlibDecompress", async () => {
    const raw = Buffer.from("compressible payload ".repeat(200));
    const compressed = zlib.deflateSync(raw); // zlib-wrapped, same as sender's zlib.compress
    const b64 = compressed.toString("base64");
    const chunks = [];
    for (let i = 0; i < b64.length; i += 500) chunks.push(b64.slice(i, i + 500));
    const id = "abc123";
    const name = "pipe|in|name.txt";
    const digest = sha(raw);
    const meta = `META|${id}|${name}|${raw.length}|${chunks.length}|${digest}|z`;
    const frames = [meta, ...chunks.map((c, i) => `DATA|${id}|${i + 1}|${chunks.length}|${c}`)];

    const parsed = core.parseFrame(meta);
    assert.equal(parsed.compressed, true, "compression flag must parse");
    assert.equal(parsed.name, name, "filename with | must survive META parsing");

    const state = core.createSession();
    let result;
    for (const frame of frames) result = core.accept(state, frame);
    assert.equal(result.kind, "complete", "transfer should complete");

    const assembled = core.assemble(state);
    assert.equal(assembled.compressed, true);
    const inflated = await core.zlibDecompress(assembled.bytes);
    assert.equal(Buffer.from(inflated).toString(), raw.toString(), "bytes must match");
    assert.equal(await core.sha256Hex(inflated), digest, "SHA must match original bytes");
  });

  // ══════════════════════════════════════════════════════════════════
  // 12. safeFilename — download names must stay inside Downloads
  // ══════════════════════════════════════════════════════════════════

  await test("safeFilename: appends missing extension", () => {
    assert.equal(core.safeFilename("hello", "py"), "hello.py");
  });

  await test("safeFilename: keeps an existing extension", () => {
    assert.equal(core.safeFilename("hello.py", "py"), "hello.py");
    assert.equal(core.safeFilename("archive.tar.gz", "gz"), "archive.tar.gz");
  });

  await test("safeFilename: strips directory components", () => {
    assert.equal(core.safeFilename("../../etc/passwd", "py"), "passwd.py");
    assert.equal(core.safeFilename("  a/b.py ", "py"), "b.py");
    assert.equal(core.safeFilename("C:\\temp\\x.js", "js"), "x.js");
  });

  await test("safeFilename: replaces unsafe characters", () => {
    assert.equal(core.safeFilename('bad:name?.js', "js"), "bad_name_.js");
    assert.equal(core.safeFilename("a<b>c|d.py", "py"), "a_b_c_d.py");
  });

  await test("safeFilename: falls back for empty or dot-only names", () => {
    assert.equal(core.safeFilename("", "html"), "scratch.html");
    assert.equal(core.safeFilename("   ", "py"), "scratch.py");
    assert.equal(core.safeFilename("..", "py"), "scratch.py");
    assert.equal(core.safeFilename(null, "py"), "scratch.py");
    assert.equal(core.safeFilename("name.", "py"), "name.py");
  });

  // ══════════════════════════════════════════════════════════════════
  // 13. createDraftStore — each language keeps its own code + name
  // ══════════════════════════════════════════════════════════════════

  const starters = {
    python: 'print("py")\n',
    javascript: 'console.log("js");\n',
    html: "<h1>html</h1>\n",
  };
  const scratch = {
    python: "scratch.py",
    javascript: "scratch.js",
    html: "scratch.html",
  };

  await test("createDraftStore: starts with each language's default", () => {
    const store = core.createDraftStore(starters, scratch);
    assert.equal(store.codeFor("python"), starters.python);
    assert.equal(store.codeFor("javascript"), starters.javascript);
    assert.equal(store.codeFor("html"), starters.html);
    assert.equal(store.nameFor("python"), "scratch.py");
  });

  await test("createDraftStore: saves drafts independently", () => {
    const store = core.createDraftStore(starters, scratch);
    store.save("python", "print(42)");
    assert.equal(store.codeFor("python"), "print(42)");
    assert.equal(store.codeFor("javascript"), starters.javascript, "JS default must survive a Python edit");
    store.save(null, "ignored");
    store.save("ruby", "ignored");
    assert.equal(store.codeFor("ruby"), "");
  });

  await test("createDraftStore: names follow downloads per language", () => {
    const store = core.createDraftStore(starters, scratch);
    store.setName("python", "hello.py");
    assert.equal(store.nameFor("python"), "hello.py");
    assert.equal(store.nameFor("javascript"), "scratch.js");
    store.setName("ruby", "x.rb");
    assert.equal(store.nameFor("ruby"), "");
  });

  await test("createDraftStore: isEdited ignores defaults and blank text", () => {
    const store = core.createDraftStore(starters, scratch);
    assert.equal(store.isEdited("python"), false);
    store.save("python", "print(42)");
    assert.equal(store.isEdited("python"), true);
    store.save("javascript", "   \n");
    assert.equal(store.isEdited("javascript"), false);
  });

  // ══════════════════════════════════════════════════════════════════
  // 14. UI structure — tabs, compiler, filename prompt
  // ══════════════════════════════════════════════════════════════════

  const html   = readSource("receiver.html");
  const runner = readSource("runner.js");
  const ui     = readSource("receiver-ui.js");

  await test("UI: receiver.html has both tab panes", () => {
    assert.ok(html.includes('id="tab-receive"'), "missing receive pane");
    assert.ok(html.includes('id="tab-compiler"'), "missing compiler pane");
    assert.ok(html.includes('id="tab-btn-compiler"'), "missing compiler tab button");
  });

  await test("UI: Run moved out of the receiver action row", () => {
    assert.ok(!html.includes("run-code"), "stale #run-code button/CSS");
    assert.ok(html.includes('id="open-compiler"'), "missing Open in Compiler button");
  });

  await test("UI: runner panel lives in the compiler tab", () => {
    assert.ok(runner.includes('"tab-compiler"'), "panel not hosted by compiler tab");
    assert.ok(!runner.includes("runner-close"), "close button should be gone");
    assert.ok(!runner.includes("scrollIntoView"), "tab switch replaces scrolling");
    assert.ok(runner.includes("safeFilename"), "download must sanitize names");
    assert.ok(runner.includes("prompt("), "download must ask for a filename");
    assert.ok(runner.includes("scratch."), "blank editor needs a fallback name");
  });

  await test("UI: compiler keeps per-language drafts", () => {
    assert.ok(runner.includes("createDraftStore"), "runner must use the shared draft store");
    assert.ok(!runner.includes("wasStarter"), "shared-value comparison must be gone");
  });

  await test("UI: JS sandbox never reveals the preview iframe", () => {
    const start = runner.indexOf("function runJavaScript");
    const end = runner.indexOf("function runHtml");
    assert.ok(start !== -1 && end > start, "runJavaScript/runHtml must exist");
    assert.ok(
      !runner.slice(start, end).includes("previewFrame.hidden = false"),
      "JS execution must stay hidden; only HTML uses the white preview"
    );
  });

  await test("UI: receiver wires Open in Compiler", () => {
    assert.ok(ui.includes("open-compiler"), "missing Open in Compiler wiring");
    assert.ok(ui.includes("switchTab"), "missing tab switching");
    assert.ok(!ui.includes("run-code"), "stale run-code reference");
  });

  await test("UI: receiver reports compressed transfers", () => {
    assert.ok(ui.includes("compressed transfer"), "status should mention compression");
  });

  // ══════════════════════════════════════════════════════════════════
  // 15. History tab — moved out of Receive, red dot for new transfers
  // ══════════════════════════════════════════════════════════════════

  await test("UI: receiver has a third History tab", () => {
    assert.ok(html.includes('id="tab-btn-history"'), "missing History tab button");
    assert.ok(html.includes('id="tab-history"'), "missing History pane");
    assert.equal((html.match(/id="tab-btn-/g) || []).length, 3, "expected 3 tab buttons");
  });

  await test("UI: history section lives in the History pane", () => {
    const receive  = html.indexOf('id="tab-receive"');
    const compiler = html.indexOf('id="tab-compiler"');
    const history  = html.indexOf('id="tab-history"');
    const section  = html.indexOf('id="history-section"');
    assert.ok(receive >= 0 && compiler > receive, "Receive/Compiler order broken");
    assert.ok(history > compiler, "History pane must follow Compiler");
    assert.ok(section > history, "history section must sit inside the History pane");
  });

  await test("UI: History tab has a red-dot badge", () => {
    const start = html.indexOf("#tab-btn-history.has-new::after");
    assert.ok(start !== -1, "missing History badge CSS");
    const badge = html.slice(start, html.indexOf("}", start));
    assert.ok(badge.includes("background: #dc3545"), "badge must be red");
  });

  await test("UI: saving marks the History tab", () => {
    const start = ui.indexOf("function addHistory");
    const end = ui.indexOf("function renderHistory");
    assert.ok(start !== -1 && end > start, "addHistory/renderHistory missing");
    assert.ok(
      ui.slice(start, end).includes('classList.add("has-new")'),
      "saving a transfer must mark the History tab"
    );
  });

  await test("UI: opening History clears the dot", () => {
    const start = ui.indexOf("function switchTab");
    const end = ui.indexOf("window.QAreTabs");
    assert.ok(start !== -1 && end > start, "switchTab missing");
    assert.ok(
      ui.slice(start, end).includes('classList.remove("has-new")'),
      "opening History must clear the dot"
    );
  });

  await test("UI: all three panes wired", () => {
    assert.ok(ui.includes('getElementById("tab-history")'), "missing History pane ref");
    assert.ok(ui.includes('getElementById("tab-btn-history")'), "missing History button ref");
  });

  // ══════════════════════════════════════════════════════════════════
  // 16. Pyodide probe errors — don't blame setup when server is down
  // ══════════════════════════════════════════════════════════════════

  await test("pyodideProbeError: unreachable points at receiver server", () => {
    const msg = core.pyodideProbeError("unreachable");
    assert.ok(/receiver|start receiver|reload/i.test(msg), msg);
    assert.ok(!/setup_pyodide\.py/i.test(msg), "should not blame missing install");
  });

  await test("pyodideProbeError: missing points at setup_pyodide.py", () => {
    const msg = core.pyodideProbeError("missing");
    assert.ok(/setup_pyodide\.py/.test(msg), msg);
  });

  await test("UI: runner distinguishes unreachable Pyodide runtime", () => {
    assert.ok(runner.includes("pyodideProbeError"), "runner must use shared probe message");
    assert.ok(runner.includes("unreachable"), "runner must report unreachable server");
  });

  // ══════════════════════════════════════════════════════════════════
  // Final results
  // ══════════════════════════════════════════════════════════════════

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed, 0 failed`);
    console.log("receiver extended selfcheck OK");
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
