/* Camera, scan loop, and UI logic for the QAre receiver page. */
(function () {
  "use strict";
  const video = document.getElementById("video");
  const canvas = document.getElementById("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const bar = document.getElementById("bar");
  const status = document.getElementById("status");
  const diag = document.getElementById("diag");
  const metaLabel = document.getElementById("meta");
  const saveButton = document.getElementById("save");
  const openCompilerButton = document.getElementById("open-compiler");
  const cancelButton = document.getElementById("cancel");
  const tabReceive = document.getElementById("tab-receive");
  const tabCompiler = document.getElementById("tab-compiler");
  const tabHistory = document.getElementById("tab-history");
  const tabReceiveBtn = document.getElementById("tab-btn-receive");
  const tabCompilerBtn = document.getElementById("tab-btn-compiler");
  const tabHistoryBtn = document.getElementById("tab-btn-history");
  const camSelect = document.getElementById("cam");
  const resSelect = document.getElementById("res");
  const refocusBtn = document.getElementById("refocus");
  const focusRow = document.getElementById("focusRow");
  const focusSlider = document.getElementById("focusSlider");
  const focusModeLabel = document.getElementById("focusModeLabel");
  const viewBox = document.getElementById("view");
  const modalBackdrop = document.getElementById("modal-backdrop");
  const modalConfirm = document.getElementById("modal-confirm");
  const modalCancelBtn = document.getElementById("modal-cancel-btn");
  const historyList = document.getElementById("history-list");
  const historyEmpty = document.getElementById("history-empty");

  function switchTab(which) {
    const panes = { receive: tabReceive, compiler: tabCompiler, history: tabHistory };
    const buttons = { receive: tabReceiveBtn, compiler: tabCompilerBtn, history: tabHistoryBtn };
    for (const name of Object.keys(panes)) {
      panes[name].hidden = name !== which;
      buttons[name].classList.toggle("active", name === which);
      buttons[name].setAttribute("aria-selected", String(name === which));
    }
    if (which === "history") tabHistoryBtn.classList.remove("has-new");
  }
  window.QAreTabs = { switchTab };
  tabReceiveBtn.addEventListener("click", () => switchTab("receive"));
  tabCompilerBtn.addEventListener("click", () => switchTab("compiler"));
  tabHistoryBtn.addEventListener("click", () => switchTab("history"));

  const state = QRCore.createSession();
  const useRvfc = typeof video.requestVideoFrameCallback === "function";
  const history = [];
  let result = null;
  let lastText = "";
  let detector = null;
  let canDetectorBitmap = typeof createImageBitmap === "function";
  let worker = null;
  let workerDisabled = false;
  let canWorkerBitmap = typeof createImageBitmap === "function";
  let workerResolve = null;
  let workerReject = null;
  let workerSeq = 0;
  let jsQrMainPromise = null;
  let decoding = false;
  let lastVideoTime = -1;
  let trackedRoi = null;
  let roiMisses = 0;
  let decodeMode = "init";
  let scans = 0;
  let uniques = 0;
  let diagStarted = performance.now();
  let activeStream = null;
  let currentDeviceId = "";
  let desiredWidth = 1280;
  let desiredHeight = 720;
  let resOptions = [];
  let loopStarted = false;
  let switching = false;
  let refocusTimer = null;
  let focusBusy = false;
  let pendingFocusDist = null;

  function schedule() {
    if (useRvfc) {
      video.requestVideoFrameCallback(onFrame);
    } else {
      requestAnimationFrame(onFrame);
    }
  }

  function updateDiag() {
    const now = performance.now();
    const elapsed = (now - diagStarted) / 1000;
    if (elapsed < 1) return;
    const dims = video.videoWidth ? ` ${video.videoWidth}x${video.videoHeight}` : "";
    const lock = trackedRoi ? " [ROI]" : "";
    diag.textContent = `${(scans / elapsed).toFixed(1)} scan/s | ${(uniques / elapsed).toFixed(1)} new chunk/s | ${decodeMode}${dims}${lock}`;
    scans = 0;
    uniques = 0;
    diagStarted = now;
  }

  function initWorker() {
    if (workerDisabled || typeof Worker === "undefined") return null;
    try {
      const w = new Worker("/receiver-worker.js");
      w.onmessage = (event) => {
        const resolve = workerResolve;
        workerResolve = null;
        workerReject = null;
        if (resolve) resolve(event.data);
      };
      w.onerror = () => {
        worker = null;
        workerDisabled = true;
        const reject = workerReject;
        workerResolve = null;
        workerReject = null;
        if (reject) reject(new Error("worker error"));
      };
      return w;
    } catch (error) {
      workerDisabled = true;
      return null;
    }
  }

  function ensureJsQrMain() {
    if (typeof jsQR === "function") return Promise.resolve();
    if (!jsQrMainPromise) {
      jsQrMainPromise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "/jsqr.min.js";
        script.onload = resolve;
        script.onerror = () => reject(new Error("failed to load jsQR"));
        document.head.appendChild(script);
      });
    }
    return jsQrMainPromise;
  }

  function captureRoiPixels(roi) {
    const size = roi.dstSize;
    if (canvas.width !== size || canvas.height !== size) {
      canvas.width = size;
      canvas.height = size;
    }
    ctx.drawImage(video, roi.sx, roi.sy, roi.sSize, roi.sSize, 0, 0, size, size);
    return ctx.getImageData(0, 0, size, size);
  }

  function postWorkerTask(payload, transfer) {
    return new Promise((resolve, reject) => {
      workerResolve = resolve;
      workerReject = reject;
      try {
        worker.postMessage(payload, transfer);
      } catch (error) {
        workerResolve = null;
        workerReject = null;
        reject(error);
      }
    });
  }

  async function decodeWithDetector(roi, vw, vh) {
    if (canDetectorBitmap) {
      let bitmap = null;
      try {
        bitmap = await createImageBitmap(video, roi.sx, roi.sy, roi.sSize, roi.sSize);
        const codes = await detector.detect(bitmap);
        const code = codes.length ? codes[0] : null;
        return {
          text: code && code.rawValue ? code.rawValue : null,
          box: code ? code.boundingBox : null,
          srcRoi: { sx: roi.sx, sy: roi.sy, sw: roi.sSize, sh: roi.sSize },
          decW: roi.sSize,
          decH: roi.sSize,
          mode: "native-roi",
        };
      } catch (error) {
        canDetectorBitmap = false;
      } finally {
        if (bitmap && typeof bitmap.close === "function") bitmap.close();
      }
    }
    try {
      const codes = await detector.detect(video);
      const code = codes.length ? codes[0] : null;
      return {
        text: code && code.rawValue ? code.rawValue : null,
        box: code ? code.boundingBox : null,
        srcRoi: { sx: 0, sy: 0, sw: vw, sh: vh },
        decW: vw,
        decH: vh,
        mode: "native",
      };
    } catch (error) {
      detector = null; // Fall back to jsQR for the rest of the session.
      return null;
    }
  }

  async function decodeWithWorker(roi) {
    if (canWorkerBitmap) {
      let bitmap = null;
      try {
        bitmap = await createImageBitmap(video, roi.sx, roi.sy, roi.sSize, roi.sSize);
        const task = postWorkerTask(
          { id: ++workerSeq, bitmap, size: roi.dstSize },
          [bitmap]
        );
        bitmap = null;
        const res = await task;
        if (!res || res.error !== "no-offscreen") {
          return {
            text: res ? res.text : null,
            box: res ? res.box : null,
            srcRoi: { sx: roi.sx, sy: roi.sy, sw: roi.sSize, sh: roi.sSize },
            decW: roi.dstSize,
            decH: roi.dstSize,
            mode: "worker-gpu",
          };
        }
        canWorkerBitmap = false;
      } catch (error) {
        if (bitmap && typeof bitmap.close === "function") bitmap.close();
        if (!worker) return null;
        canWorkerBitmap = false;
      }
    }

    if (!worker) return null;
    try {
      const image = captureRoiPixels(roi);
      const res = await postWorkerTask(
        { id: ++workerSeq, buffer: image.data.buffer, width: roi.dstSize, height: roi.dstSize },
        [image.data.buffer]
      );
      return {
        text: res ? res.text : null,
        box: res ? res.box : null,
        srcRoi: { sx: roi.sx, sy: roi.sy, sw: roi.sSize, sh: roi.sSize },
        decW: roi.dstSize,
        decH: roi.dstSize,
        mode: "worker",
      };
    } catch (error) {
      worker = null;
      return null;
    }
  }

  async function decodeWithJsQrMain(roi) {
    await ensureJsQrMain();
    const image = captureRoiPixels(roi);
    const code = jsQR(image.data, roi.dstSize, roi.dstSize, { inversionAttempts: "dontInvert" });
    return {
      text: code && code.data ? code.data : null,
      box: QRCore.boxFromLocation(code && code.location),
      srcRoi: { sx: roi.sx, sy: roi.sy, sw: roi.sSize, sh: roi.sSize },
      decW: roi.dstSize,
      decH: roi.dstSize,
      mode: "js",
    };
  }

  async function processFrame() {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const roi = QRCore.computeScanRoi(vw, vh, trackedRoi);
    if (!roi) return;

    let res = null;
    if (detector) {
      res = await decodeWithDetector(roi, vw, vh);
    }
    if (!res) {
      if (!worker) worker = initWorker();
      if (worker) res = await decodeWithWorker(roi);
    }
    if (!res) {
      res = await decodeWithJsQrMain(roi);
    }

    decodeMode = res.mode;
    scans++;
    updateDiag();

    let locked = false;
    if (res.text) {
      if (res.text !== lastText) {
        if (handle(res.text)) {
          lastText = res.text;
          locked = true;
        }
      } else {
        locked = true;
      }
    }

    if (locked) {
      roiMisses = 0;
      const next = QRCore.nextTrackedRoi(res.box, res.srcRoi, res.decW, res.decH, vw, vh);
      if (next) trackedRoi = next;
    } else {
      roiMisses++;
      if (roiMisses >= 2) trackedRoi = null;
    }
  }

  function onFrame() {
    schedule();
    if (video.readyState < 2 || decoding) return;
    if (!useRvfc) {
      const vt = video.currentTime;
      if (vt > 0 && vt === lastVideoTime) return;
      lastVideoTime = vt;
    }
    decoding = true;
    processFrame()
      .catch(() => {})
      .finally(() => {
        decoding = false;
      });
  }

  function handle(text) {
    const outcome = QRCore.accept(state, text);
    if (outcome.kind === "invalid" || outcome.kind === "mismatch") return false;

    if (outcome.kind === "buffered") {
      uniques++;
      bar.max = outcome.total;
      bar.value = outcome.have;
      cancelButton.disabled = false;
      status.textContent = `Buffered ${outcome.have} / ${outcome.total} frames — scan META QR to complete.`;
      return true;
    }
    if (outcome.kind === "meta") {
      const m = outcome.meta;
      metaLabel.textContent = `${m.name} — ${m.size.toLocaleString()} bytes — ${m.total} frames`;
      bar.max = m.total;
      bar.value = outcome.have || 0;
      result = null;
      saveButton.disabled = true;
      cancelButton.disabled = false;
      if (outcome.complete) {
        status.textContent = "All frames received. Verifying…";
        finish();
      } else if (outcome.have > 0) {
        status.textContent = `Metadata received (${outcome.have} / ${m.total} buffered). Keep scanning…`;
      } else {
        status.textContent = "Metadata received. Now scan the DATA stream.";
      }
      return true;
    }
    if (outcome.kind === "data" || outcome.kind === "duplicate") {
      if (outcome.kind === "data") uniques++;
      if (outcome.have !== undefined) {
        bar.value = outcome.have;
        status.textContent = `Received ${outcome.have} / ${outcome.total} frames`;
      }
      return true;
    }
    if (outcome.kind === "complete") {
      uniques++;
      bar.value = bar.max;
      status.textContent = "All frames received. Verifying…";
      finish();
      return true;
    }
    return false;
  }

  async function finish() {
    try {
      const assembled = QRCore.assemble(state);
      let bytes = assembled.bytes;
      const wasCompressed = assembled.compressed;

      // Decompress if the sender flagged zlib compression
      if (wasCompressed) {
        try {
          bytes = await QRCore.zlibDecompress(bytes);
        } catch (e) {
          status.textContent = "FAILED: decompression error — " + e.message;
          return;
        }
      }

      // Size check against original (uncompressed) size from META
      if (bytes.length !== state.meta.size) {
        status.textContent = "FAILED: size mismatch after decompression — rescan the stream.";
        return;
      }

      if ((await QRCore.sha256Hex(bytes)).toLowerCase() !== state.meta.sha.toLowerCase()) {
        status.textContent = "FAILED: SHA-256 mismatch — rescan the stream.";
        return;
      }
      result = { name: assembled.name, bytes };
      const note = wasCompressed ? ", compressed transfer" : "";
      status.textContent = `Verified (${bytes.length.toLocaleString()} B${note}). Ready to save ${result.name}.`;
      saveButton.disabled = false;
      cancelButton.disabled = false;
      openCompilerButton.hidden = !Runner.isSupported(result.name);
    } catch (error) {
      status.textContent = "FAILED: " + error.message + " — rescan the stream.";
    }
  }

  saveButton.addEventListener("click", () => {
    if (!result) return;
    downloadFile(result);
    addHistory(result);
    resetTransfer();
  });

  openCompilerButton.addEventListener("click", () => {
    if (!result) return;
    Runner.open(result.name, result.bytes);
  });

  cancelButton.addEventListener("click", () => {
    if (!state.meta && !state.chunks.size) return;
    document.getElementById("modal-msg").textContent =
      "Cancel the current transfer? All received chunks will be cleared.";
    modalConfirm.dataset.mode = "";
    modalBackdrop.classList.add("open");
  });

  modalConfirm.addEventListener("click", () => {
    modalBackdrop.classList.remove("open");
    if (modalConfirm.dataset.mode === "delete") {
      modalConfirm.dataset.mode = "";
      if (pendingDeleteIndex !== null) {
        history.splice(pendingDeleteIndex, 1);
        pendingDeleteIndex = null;
        renderHistory();
      }
    } else {
      resetTransfer();
    }
  });

  modalCancelBtn.addEventListener("click", () => {
    modalBackdrop.classList.remove("open");
    modalConfirm.dataset.mode = "";
    pendingDeleteIndex = null;
  });

  modalBackdrop.addEventListener("click", (e) => {
    if (e.target === modalBackdrop) {
      modalBackdrop.classList.remove("open");
      modalConfirm.dataset.mode = "";
      pendingDeleteIndex = null;
    }
  });

  function downloadFile(file) {
    const url = URL.createObjectURL(new Blob([file.bytes], { type: "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    link.click();
    URL.revokeObjectURL(url);
  }

  function resetTransfer() {
    // Clear session state by resetting all mutable properties in-place.
    state.meta = null;
    state.chunks = new Map();
    if (state.pending) state.pending.clear();
    result = null;
    lastText = "";
    trackedRoi = null;
    roiMisses = 0;
    bar.value = 0;
    bar.max = 1;
    metaLabel.textContent = "No metadata scanned";
    saveButton.disabled = true;
    openCompilerButton.hidden = true;
    cancelButton.disabled = true;
    status.textContent = "Ready. Scan the META QR to start a new transfer.";
  }

  function addHistory(file) {
    const entry = { name: file.name, size: file.bytes.length, bytes: file.bytes, time: new Date() };
    history.unshift(entry);
    renderHistory();
    if (tabHistory.hidden) tabHistoryBtn.classList.add("has-new");
  }

  function renderHistory() {
    historyEmpty.hidden = history.length > 0;
    historyList.textContent = "";
    for (let i = 0; i < history.length; i++) {
      const e = history[i];
      const li = document.createElement("li");
      const nameSpan = document.createElement("span");
      nameSpan.className = "hist-name";
      nameSpan.textContent = e.name;
      nameSpan.title = e.name;
      const metaSpan = document.createElement("span");
      metaSpan.className = "hist-meta";
      metaSpan.textContent = `${(e.size / 1024).toFixed(1)} KB · ${e.time.toLocaleTimeString()}`;
      const dlBtn = document.createElement("button");
      dlBtn.className = "hist-dl";
      dlBtn.textContent = "↓";
      dlBtn.title = "Download again";
      dlBtn.addEventListener("click", () => downloadFile(e));
      li.appendChild(nameSpan);
      li.appendChild(metaSpan);
      li.appendChild(dlBtn);
      if (Runner.isSupported(e.name)) {
        const runBtn = document.createElement("button");
        runBtn.className = "hist-dl";
        runBtn.style.background = "#007acc";
        runBtn.textContent = "▶";
        runBtn.title = "Run";
        runBtn.addEventListener("click", () => Runner.open(e.name, e.bytes));
        li.appendChild(runBtn);
      }
      const delBtn = document.createElement("button");
      delBtn.className = "hist-dl";
      delBtn.style.background = "#dc3545";
      delBtn.textContent = "✕";
      delBtn.title = "Delete from history";
      delBtn.addEventListener("click", () => confirmDeleteHistory(i));
      li.appendChild(delBtn);
      historyList.appendChild(li);
    }
  }

  let pendingDeleteIndex = null;

  function confirmDeleteHistory(index) {
    pendingDeleteIndex = index;
    document.getElementById("modal-msg").textContent =
      `Remove "${history[index].name}" from history?`;
    modalBackdrop.classList.add("open");
    // Swap the confirm handler temporarily
    modalConfirm.dataset.mode = "delete";
  }


  status.textContent = "Waiting for camera permission…";

  function activeTrack() {
    return activeStream ? activeStream.getVideoTracks()[0] || null : null;
  }

  function trackCaps(track) {
    if (!track || typeof track.getCapabilities !== "function") return null;
    try {
      return track.getCapabilities();
    } catch (error) {
      return null;
    }
  }

  function trackSettings(track) {
    if (!track || typeof track.getSettings !== "function") return {};
    try {
      return track.getSettings() || {};
    } catch (error) {
      return {};
    }
  }

  async function refreshCameras(track) {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== "function") {
      camSelect.disabled = true;
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = QRCore.normalizeCameraList(devices);
      const settings = trackSettings(track);
      const activeId = settings.deviceId || currentDeviceId;
      camSelect.textContent = "";
      if (!cams.length) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "No camera found";
        camSelect.appendChild(opt);
        camSelect.disabled = true;
        return;
      }
      for (let i = 0; i < cams.length; i++) {
        const cam = cams[i];
        const opt = document.createElement("option");
        opt.value = cam.deviceId;
        opt.textContent = cam.label;
        if (activeId && cam.deviceId === activeId) opt.selected = true;
        camSelect.appendChild(opt);
      }
      if (activeId) currentDeviceId = activeId;
      camSelect.disabled = cams.length <= 1;
    } catch (error) {
      camSelect.disabled = true;
    }
  }

  function refreshResolutions(track) {
    const caps = trackCaps(track);
    const settings = trackSettings(track);
    const activeW = video.videoWidth || settings.width || desiredWidth;
    const activeH = video.videoHeight || settings.height || desiredHeight;
    const built = QRCore.buildResolutionOptions(caps, activeW, activeH);
    resOptions = built.options;
    resSelect.textContent = "";
    for (let i = 0; i < resOptions.length; i++) {
      const item = resOptions[i];
      const opt = document.createElement("option");
      opt.value = item.key;
      opt.textContent = item.label;
      if (item.key === built.activeKey) opt.selected = true;
      resSelect.appendChild(opt);
    }
    resSelect.disabled = resOptions.length <= 1;
  }

  function refreshFocusControls(track) {
    const caps = trackCaps(track);
    const settings = trackSettings(track);
    const modes = caps && Array.isArray(caps.focusMode) ? caps.focusMode : [];
    const hasAf = modes.includes("continuous") || modes.includes("single-shot");
    refocusBtn.hidden = !hasAf;

    const fd = caps && caps.focusDistance;
    if (fd && Number.isFinite(fd.min) && Number.isFinite(fd.max) && fd.max > fd.min && modes.includes("manual")) {
      focusSlider.min = String(fd.min);
      focusSlider.max = String(fd.max);
      focusSlider.step = String(fd.step > 0 ? fd.step : (fd.max - fd.min) / 100);
      if (Number.isFinite(settings.focusDistance)) {
        focusSlider.value = String(settings.focusDistance);
      } else {
        focusSlider.value = String((fd.min + fd.max) / 2);
      }
      focusModeLabel.textContent = settings.focusMode === "manual" ? "Manual" : "Auto";
      focusRow.hidden = false;
    } else {
      focusRow.hidden = true;
    }
  }

  async function setAutoFocus(kickSingleShot) {
    const track = activeTrack();
    if (!track || typeof track.applyConstraints !== "function") return;
    const caps = trackCaps(track);
    const modes = caps && Array.isArray(caps.focusMode) ? caps.focusMode : [];
    if (refocusTimer) {
      clearTimeout(refocusTimer);
      refocusTimer = null;
    }
    try {
      if (kickSingleShot && modes.includes("single-shot")) {
        await track.applyConstraints({ advanced: [{ focusMode: "single-shot" }] });
        focusModeLabel.textContent = "Focusing…";
        if (modes.includes("continuous")) {
          refocusTimer = setTimeout(() => {
            refocusTimer = null;
            const t = activeTrack();
            if (!t) return;
            t.applyConstraints({ advanced: [{ focusMode: "continuous" }] })
              .then(() => { focusModeLabel.textContent = "Auto"; })
              .catch(() => {});
          }, 800);
        }
        return;
      }
      if (modes.includes("continuous")) {
        await track.applyConstraints({ advanced: [{ focusMode: "continuous" }] });
        focusModeLabel.textContent = "Auto";
      }
    } catch (error) {
      // Ignore unsupported focusMode constraints.
    }
  }

  async function flushManualFocus() {
    if (focusBusy || pendingFocusDist === null) return;
    const track = activeTrack();
    if (!track || typeof track.applyConstraints !== "function") {
      pendingFocusDist = null;
      return;
    }
    focusBusy = true;
    const dist = pendingFocusDist;
    pendingFocusDist = null;
    if (refocusTimer) {
      clearTimeout(refocusTimer);
      refocusTimer = null;
    }
    try {
      await track.applyConstraints({ advanced: [{ focusMode: "manual", focusDistance: dist }] });
      focusModeLabel.textContent = "Manual";
    } catch (error) {
      // Ignore unsupported manual focusDistance.
    } finally {
      focusBusy = false;
      if (pendingFocusDist !== null) flushManualFocus();
    }
  }

  function orientationAdjustedSize(track, width, height) {
    const caps = trackCaps(track);
    if (caps && caps.width && caps.height && caps.width.max < width && caps.height.max >= width) {
      return { width: height, height: width };
    }
    return { width, height };
  }

  async function openCamera(deviceId, width, height) {
    switching = true;
    camSelect.disabled = true;
    resSelect.disabled = true;
    if (refocusTimer) {
      clearTimeout(refocusTimer);
      refocusTimer = null;
    }
    if (activeStream) {
      activeStream.getTracks().forEach((t) => t.stop());
      activeStream = null;
    }
    trackedRoi = null;
    roiMisses = 0;
    lastVideoTime = -1;

    const videoConstraints = {
      width: { ideal: width },
      height: { ideal: height },
      frameRate: { ideal: 60 },
    };
    if (deviceId) {
      videoConstraints.deviceId = { exact: deviceId };
    } else {
      videoConstraints.facingMode = "environment";
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false,
      });
      activeStream = stream;
      const track = activeTrack();
      video.srcObject = stream;
      await video.play();
      await setAutoFocus(false);
      await refreshCameras(track);
      refreshResolutions(track);
      refreshFocusControls(track);
      // Preserve progress status if a transfer is already underway.
      if (state.meta && state.chunks.size > 0 && !result) {
        status.textContent = `Resumed — ${state.chunks.size} / ${state.meta.total} frames received. Keep scanning…`;
      } else if (!state.meta) {
        status.textContent = "Camera ready. Scanning…";
      }
      // If result is already assembled, leave the "Ready to save" message untouched.
      diagStarted = performance.now();
      scans = 0;
      uniques = 0;
      if (!loopStarted) {
        loopStarted = true;
        schedule();
      }
    } catch (error) {
      if (deviceId && error && error.name === "OverconstrainedError") {
        await openCamera("", width, height);
        return;
      }
      status.textContent = "Camera error: " + error.name + " — allow camera access and reload.";
      camSelect.disabled = camSelect.options.length <= 1;
      resSelect.disabled = resSelect.options.length <= 1;
    } finally {
      switching = false;
    }
  }

  camSelect.addEventListener("change", () => {
    if (switching || !camSelect.value) return;
    currentDeviceId = camSelect.value;
    openCamera(currentDeviceId, desiredWidth, desiredHeight);
  });

  resSelect.addEventListener("change", () => {
    if (switching) return;
    const picked = resOptions.find((o) => o.key === resSelect.value);
    if (!picked) return;
    desiredWidth = picked.width;
    desiredHeight = picked.height;
    const req = orientationAdjustedSize(activeTrack(), picked.width, picked.height);
    openCamera(currentDeviceId, req.width, req.height);
  });

  refocusBtn.addEventListener("click", () => setAutoFocus(true));
  viewBox.addEventListener("click", () => setAutoFocus(true));
  focusSlider.addEventListener("input", () => {
    pendingFocusDist = Number(focusSlider.value);
    flushManualFocus();
  });

  video.addEventListener("resize", () => {
    trackedRoi = null;
    roiMisses = 0;
    const track = activeTrack();
    if (track) refreshResolutions(track);
  });

  if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === "function") {
    navigator.mediaDevices.addEventListener("devicechange", () => {
      const track = activeTrack();
      if (track) refreshCameras(track);
    });
  }

  async function start() {
    if (!window.isSecureContext) {
      status.textContent = "Camera blocked: open this page over the sender's HTTPS URL (not plain HTTP), accept the certificate warning, then reload.";
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      status.textContent = "This browser has no camera API. Use a current Chrome or Safari.";
      return;
    }
    if ("BarcodeDetector" in window) {
      try {
        const formats = await BarcodeDetector.getSupportedFormats();
        if (formats.includes("qr_code")) {
          detector = new BarcodeDetector({ formats: ["qr_code"] });
        }
      } catch (error) {
        detector = null;
      }
    }
    if (!detector) {
      worker = initWorker();
      if (!worker) ensureJsQrMain().catch(() => {});
    }
    await openCamera("", desiredWidth, desiredHeight);
  }

  start();
})();
