/* Assert-based self-check: node receiver.test.js */
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const core = require("./receiver-core.js");

const raw = Buffer.from("QAre optical transfer test payload ".repeat(60));
const sha = crypto.createHash("sha256").update(raw).digest("hex");
const b64 = raw.toString("base64");
const chunks = [];
for (let i = 0; i < b64.length; i += 500) chunks.push(b64.slice(i, i + 500));
const id = "4242";
const meta = `META|${id}|my file|name.txt|${raw.length}|${chunks.length}|${sha}`;
const data = chunks.map(
  (c, i) => `DATA|${id}|${i + 1}|${chunks.length}|${c}`
);

// parseFrame: metadata tolerates "|" inside the filename.
assert.deepEqual(core.parseFrame(meta), {
  type: "meta", id, name: "my file|name.txt", size: raw.length, total: chunks.length, sha,
  compressed: false,
});
assert.deepEqual(core.parseFrame(data[0]).idx, 1);
assert.equal(core.parseFrame("GARBAGE"), null);
assert.equal(core.parseFrame("DATA|x|0|2|QQ=="), null); // invalid index

(async () => {
  const state = core.createSession();

  // Frames are accepted out of order, duplicates ignored, foreign sessions ignored.
  assert.equal(core.accept(state, meta).kind, "meta");
  assert.equal(core.accept(state, data[1]).kind, "data");
  assert.equal(core.accept(state, `DATA|9999|1|${chunks.length}|QQ==`).kind, "mismatch");
  assert.equal(core.accept(state, data[0]).kind, "data");
  assert.equal(core.accept(state, data[0]).kind, "duplicate");
  for (let i = 2; i < chunks.length; i++) {
    const result = core.accept(state, data[i]);
    assert.equal(result.kind, i === chunks.length - 1 ? "complete" : "data");
  }

  const file = core.assemble(state);
  assert.equal(file.name, "my file|name.txt");
  assert.deepEqual(file.bytes, new Uint8Array(raw));
  assert.equal(await core.sha256Hex(file.bytes), sha);

  // A new META id resets the session.
  const other = core.createSession();
  core.accept(other, meta);
  core.accept(other, data[0]);
  assert.equal(core.accept(other, `META|7777|x|1|1|${sha}`).reset, true);
  assert.equal(other.chunks.size, 0);

  // Isolation: a decode that yields only META is never a complete transfer.
  const metaOnly = core.createSession();
  assert.equal(core.accept(metaOnly, meta).kind, "meta");
  assert.throws(() => core.assemble(metaOnly), /missing chunk 1/);

  // A truncated/garbled QR decode is invalid and must not create a chunk.
  const garbled = "DATA|4242|1";
  assert.equal(core.parseFrame(garbled), null);
  const badDecode = core.createSession();
  core.accept(badDecode, meta);
  assert.equal(core.accept(badDecode, garbled).kind, "invalid");
  assert.equal(badDecode.chunks.size, 0);

  // Partial chunks cannot be assembled.
  const partial = core.createSession();
  core.accept(partial, meta);
  core.accept(partial, data[0]);
  assert.throws(() => core.assemble(partial), /missing chunk 2/);

  // Early DATA frames buffered before META promote once matching META arrives.
  const buffered = core.createSession();
  assert.deepEqual(core.accept(buffered, data[1]), {
    kind: "buffered", id, have: 1, total: chunks.length,
  });
  assert.equal(core.accept(buffered, data[1]).kind, "duplicate");
  assert.equal(core.accept(buffered, data[0]).have, 2);
  const metaResult = core.accept(buffered, meta);
  assert.equal(metaResult.kind, "meta");
  assert.equal(metaResult.have, 2);
  assert.equal(metaResult.complete, false);
  for (let i = 2; i < chunks.length; i++) {
    const res = core.accept(buffered, data[i]);
    assert.equal(res.kind, i === chunks.length - 1 ? "complete" : "data");
  }
  assert.deepEqual(core.assemble(buffered).bytes, new Uint8Array(raw));

  // If every DATA frame arrived before META, META completes immediately.
  const fullBuffered = core.createSession();
  for (const frame of data) core.accept(fullBuffered, frame);
  const doneMeta = core.accept(fullBuffered, meta);
  assert.equal(doneMeta.kind, "meta");
  assert.equal(doneMeta.complete, true);
  assert.equal(doneMeta.have, chunks.length);
  assert.deepEqual(core.assemble(fullBuffered).bytes, new Uint8Array(raw));

  // ROI cropping and QR bounding-box tracking stay clamped inside video bounds.
  const basePortrait = core.computeScanRoi(720, 1280, null);
  assert.deepEqual(basePortrait, {
    sx: 36, sy: 316, sSize: 648, dstSize: 600, tracked: false,
  });
  const baseLandscape = core.computeScanRoi(1280, 720, null);
  assert.deepEqual(baseLandscape, {
    sx: 316, sy: 36, sSize: 648, dstSize: 600, tracked: false,
  });
  const tracked = core.nextTrackedRoi(
    { x: 150, y: 150, width: 300, height: 300 },
    { sx: 36, sy: 316, sw: 648, sh: 648 },
    600, 600, 720, 1280
  );
  assert.deepEqual(tracked, { sx: 133, sy: 413, sSize: 454 });
  assert.deepEqual(core.computeScanRoi(720, 1280, tracked), {
    sx: 133, sy: 413, sSize: 454, dstSize: 454, tracked: true,
  });  const edgeTracked = core.nextTrackedRoi(
    { x: 0, y: 0, width: 200, height: 200 },
    { sx: 0, sy: 0, sw: 720, sh: 720 },
    720, 720, 720, 1280
  );
  assert.ok(edgeTracked.sx >= 0 && edgeTracked.sy >= 0);
  assert.ok(edgeTracked.sx + edgeTracked.sSize <= 720 && edgeTracked.sy + edgeTracked.sSize <= 1280);
  assert.equal(core.nextTrackedRoi({ x: 0, y: 0, width: 0, height: 10 }, { sx: 0, sy: 0, sw: 100, sh: 100 }, 100, 100, 100, 100), null);
  assert.deepEqual(
    core.boxFromLocation({
      topLeftCorner: { x: 10, y: 20 },
      topRightCorner: { x: 110, y: 25 },
      bottomRightCorner: { x: 105, y: 120 },
      bottomLeftCorner: { x: 12, y: 115 },
    }),
    { x: 10, y: 20, width: 100, height: 100 }
  );

  // Re-scanning identical META preserves already-received chunks.
  const rescan = core.createSession();
  core.accept(rescan, meta);
  core.accept(rescan, data[0]);
  const rescanMeta = core.accept(rescan, meta);
  assert.equal(rescanMeta.reset, false);
  assert.equal(rescanMeta.have, 1);

  // Resolution options filter by device capability bounds and mark current non-preset size.
  const capRes = core.buildResolutionOptions(
    { width: { min: 320, max: 1920 }, height: { min: 240, max: 1080 } },
    720, 1280
  );
  assert.deepEqual(capRes.options.map((o) => o.key), ["640x480", "1280x720", "1920x1080"]);
  assert.equal(capRes.activeKey, "1280x720");

  const customMax = core.buildResolutionOptions(
    { width: { min: 320, max: 1600 }, height: { min: 240, max: 1200 } },
    800, 600
  );
  assert.deepEqual(customMax.options.map((o) => o.key), ["800x600", "640x480", "1280x720", "1600x1200"]);
  assert.equal(customMax.activeKey, "800x600");

  const noCaps = core.buildResolutionOptions(null, 0, 0);
  assert.deepEqual(noCaps.options.map((o) => o.key), ["640x480", "1280x720", "1920x1080"]);

  // Camera normalization keeps rear cameras first, deduplicates labels, and fills blanks.
  assert.deepEqual(
    core.normalizeCameraList([
      { kind: "audioinput", deviceId: "mic1", label: "Mic" },
      { kind: "videoinput", deviceId: "f1", label: "camera2 1, facing front" },
      { kind: "videoinput", deviceId: "b1", label: "camera2 0, facing back" },
      { kind: "videoinput", deviceId: "b2", label: "camera2 0, facing back" },
      { kind: "videoinput", deviceId: "x1", label: "" },
    ]),
    [
      { deviceId: "b1", label: "camera2 0, facing back" },
      { deviceId: "b2", label: "camera2 0, facing back #2" },
      { deviceId: "x1", label: "Camera 4" },
      { deviceId: "f1", label: "camera2 1, facing front" },
    ]
  );

  console.log("receiver selfcheck OK");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
