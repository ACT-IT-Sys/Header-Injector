/**
 * PDF Header Stamper – application logic
 * Depends on config.js, pdf-lib, and pdf.js (loaded from CDN in index.html)
 *
 * Design: ONE layout function (computeLayout) decides the output page size, where the
 * original page goes, where the header goes and which background rectangles are painted.
 * Both the live preview and the PDF export use it, so the preview is exactly the result.
 *
 * Coordinates: PDF points, origin bottom-left (y up).
 * Header geometry (state.metrics) is stored in "reference" points (= width of page 1) and
 * scaled per page by k = pageWidth / refW, so documents with mixed page sizes work.
 */
(function () {
  "use strict";

  const CFG = window.APP_CONFIG || {};
  const UI = CFG.ui || {};
  const PAD = Number.isFinite(CFG.bandPadding) ? CFG.bandPadding : 6; // band padding (pt)
  const PREVIEW_SCALE = 1.5;
  const EPS = 0.5; // background rects reach this far under the page to avoid hairline seams
  const MIN_W = 20;

  // ---------- State ----------
  const state = {
    pdfBytes: null, // original PDF ArrayBuffer
    pdfJsDoc: null, // pdf.js document (preview)
    fileName: "document.pdf",
    totalPages: 0,
    currentPreviewPage: 1, // 1-based
    refW: 595, // width of page 1 (reference space for metrics)
    pageW: 595, // visual size of the previewed page (points)
    pageH: 842,
    pageBitmap: null, // rendered preview page (offscreen canvas)
    renderScale: PREVIEW_SCALE,
    header: null, // { image, bytes, type: "png"|"jpg", url }
    aspect: 0.3, // header height / width
    metrics: { x: 36, w: 200, gap: 0 }, // gap: distance from anchored edge (overlap mode, may be negative)
    fitFullWidth: false, // true when Fit width has set the header to full page width
    layout: null, // last preview layout
    dragging: false,
    resizing: null,
    dragStart: null,
    picking: false,
    // Marks (sign / stamp)
    marks: {
      sign: { image: null, aspect: 1, globalPos: null, local: {} },
      stamp: { image: null, aspect: 1, globalPos: null, local: {} },
    },
  };

  // ---------- DOM ----------
  const $ = (sel) => document.querySelector(sel);
  const pdfDrop = $("#pdfDrop");
  const pdfInput = $("#pdfInput");
  const imageDrop = $("#imageDrop");
  const imageInput = $("#imageInput");
  const styleSelect = $("#styleSelect");
  const pagesMode = $("#pagesMode");
  const specificPages = $("#specificPages");
  const overlapCb = $("#overlapCb");
  const fillBehindCb = $("#fillBehindCb");
  const bgColor = $("#bgColor");
  const bgHex = $("#bgHex");
  const eyedropBtn = $("#eyedropBtn");
  const eyedropHint = $("#eyedropHint");
  const maxHeightInput = $("#maxHeightInput");
  const positionSelect = $("#positionSelect");
  const fitWidthBtn = $("#fitWidthBtn");
  const horizontalLockCb = $("#horizontalLockCb");
  const previewCanvas = $("#previewCanvas");
  const canvasWrap = $("#canvasWrap");
  const stage = $("#stage");
  const headerOverlay = $("#headerOverlay");
  const headerImg = $("#headerImg");
  const signOverlay = $("#signOverlay");
  const signImg = $("#signImg");
  const stampOverlay = $("#stampOverlay");
  const stampImg = $("#stampImg");
  const signEnabledCb = $("#signEnabledCb");
  const signGlobalCb = $("#signGlobalCb");
  const stampEnabledCb = $("#stampEnabledCb");
  const stampGlobalCb = $("#stampGlobalCb");
  const pageInfo = $("#pageInfo");
  const prevPageBtn = $("#prevPageBtn");
  const nextPageBtn = $("#nextPageBtn");
  const statusEl = $("#status");
  const downloadBtn = $("#downloadBtn");
  const clearBtn = $("#clearBtn");

  const ctx = previewCanvas.getContext("2d");

  // ---------- Helpers ----------
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));

  function setStatus(msg, type = "") {
    statusEl.textContent = msg;
    statusEl.className = "status " + type;
  }

  function readFileAsArrayBuffer(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error || new Error("Could not read file"));
      r.readAsArrayBuffer(file);
    });
  }

  function loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Image could not be decoded"));
      img.src = url;
    });
  }

  function detectImageType(bytes) {
    if (
      bytes.length > 3 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e
    )
      return "png";
    if (bytes.length > 2 && bytes[0] === 0xff && bytes[1] === 0xd8)
      return "jpg";
    return null;
  }

  function sniffMime(bytes, hint) {
    if (hint && hint.startsWith("image/")) return hint.split(";")[0].trim();
    const head = new TextDecoder()
      .decode(bytes.subarray(0, 300))
      .trimStart()
      .toLowerCase();
    if (
      head.startsWith("<svg") ||
      (head.startsWith("<?xml") && head.includes("<svg"))
    )
      return "image/svg+xml";
    return "image/png";
  }

  /** Decode any browser-supported image (SVG, WebP, GIF…) and re-encode as PNG bytes. */
  async function rasterizeToPng(bytes, mimeHint) {
    const mime = sniffMime(bytes, mimeHint);
    const url = URL.createObjectURL(new Blob([bytes], { type: mime })); // correct MIME is essential for SVG
    try {
      const img = await loadImage(url);
      let w = img.naturalWidth || 800;
      let h = img.naturalHeight || 120;
      if (mime === "image/svg+xml") {
        // vector: render sharply
        const f = clamp(2000 / w, 1, 4);
        w = Math.round(w * f);
        h = Math.round(h * f);
      }
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      c.getContext("2d").drawImage(img, 0, 0, w, h);
      const bin = atob(c.toDataURL("image/png").split(",")[1]);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function normalizeHex(v) {
    let s = String(v || "").trim();
    if (!s.startsWith("#")) s = "#" + s;
    if (/^#[0-9a-f]{3}$/i.test(s))
      s =
        "#" +
        s
          .slice(1)
          .split("")
          .map((c) => c + c)
          .join("");
    return /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : null;
  }

  function hexToRgb01(hex) {
    const n = parseInt(hex.slice(1), 16);
    return {
      r: ((n >> 16) & 255) / 255,
      g: ((n >> 8) & 255) / 255,
      b: (n & 255) / 255,
    };
  }

  function parseSpecificPages(str, total) {
    const set = new Set();
    if (!str || !str.trim()) return set;
    str.split(/[,;\s]+/).forEach((part) => {
      const range = part.match(/^(\d+)-(\d+)$/);
      if (range) {
        const a = parseInt(range[1], 10),
          b = parseInt(range[2], 10);
        for (let n = Math.min(a, b); n <= Math.max(a, b); n++)
          if (n >= 1 && n <= total) set.add(n - 1);
        return;
      }
      const n = parseInt(part, 10);
      if (n >= 1 && n <= total) set.add(n - 1); // 0-based
    });
    return set;
  }

  function shouldStampPage(index, total, mode, specificSet) {
    if (mode === "first") return index === 0;
    if (mode === "last") return index === total - 1;
    if (mode === "specific") return specificSet.has(index);
    return true; // all
  }

  // ---------- Marks (sign / stamp) ----------
  const MARKS = ["sign", "stamp"];
  const markOverlay = { sign: signOverlay, stamp: stampOverlay };
  const markImg = { sign: signImg, stamp: stampImg };
  const markEnabled = { sign: signEnabledCb, stamp: stampEnabledCb };
  const markGlobal = { sign: signGlobalCb, stamp: stampGlobalCb };

  function defaultMarkPos(kind) {
    const c = CFG[kind] || {};
    const w = c.defaultW || 120;
    return { x: c.defaultX ?? 40, y: c.defaultY ?? 40, w };
  }

  function getMarkPos(kind, pageIndex) {
    const m = state.marks[kind];
    const global = markGlobal[kind] && markGlobal[kind].checked;
    if (global) return m.globalPos || defaultMarkPos(kind);
    return m.local[pageIndex] || m.globalPos || defaultMarkPos(kind);
  }

  function setMarkPos(kind, pageIndex, pos) {
    const m = state.marks[kind];
    const global = markGlobal[kind] && markGlobal[kind].checked;
    if (global) m.globalPos = pos;
    else m.local[pageIndex] = pos;
  }

  async function loadMark(kind) {
    const c = CFG[kind];
    if (!c || !c.imageUrl) return;
    try {
      const img = await loadImage(c.imageUrl);
      const bytes = await (await fetch(c.imageUrl)).arrayBuffer();
      state.marks[kind].image = {
        image: img,
        bytes: new Uint8Array(bytes),
        type: "png",
      };
      state.marks[kind].aspect = img.naturalHeight / img.naturalWidth;
      state.marks[kind].globalPos = defaultMarkPos(kind);
      markImg[kind].src = c.imageUrl;
    } catch (err) {
      console.warn("Failed to load " + kind, err);
    }
  }

  function updateMarkOverlays(L) {
    const pageIndex = state.currentPreviewPage - 1;
    MARKS.forEach((kind) => {
      const ov = markOverlay[kind];
      const enabled = markEnabled[kind] && markEnabled[kind].checked && state.marks[kind].image;
      if (!enabled || !L) {
        ov.style.display = "none";
        return;
      }
      const pos = getMarkPos(kind, pageIndex);
      const h = pos.w * state.marks[kind].aspect;
      ov.style.display = "block";
      ov.style.left = (pos.x / L.outW) * 100 + "%";
      ov.style.top = ((L.outH - pos.y - h) / L.outH) * 100 + "%";
      ov.style.width = (pos.w / L.outW) * 100 + "%";
      ov.style.height = (h / L.outH) * 100 + "%";
    });
  }

  function setupMarkDrag(kind) {
    const ov = markOverlay[kind];
    ov.addEventListener("pointerdown", (e) => {
      if (!state.layout) return;
      state.draggingMark = kind;
      const pos = getMarkPos(kind, state.currentPreviewPage - 1);
      state.dragStart = {
        mx: e.clientX,
        my: e.clientY,
        pos: { ...pos },
        scale: displayScale(),
      };
      ov.classList.add("active");
      try { ov.setPointerCapture(e.pointerId); } catch (_) {}
      e.preventDefault();
      e.stopPropagation();
    });
  }

  // ---------- Helpers (continued) ----------

  function getSettings() {
    return {
      overlap: overlapCb.checked,
      position: positionSelect.value === "bottom" ? "bottom" : "top",
      fillBehind: fillBehindCb.checked,
      bg: normalizeHex(bgHex.value) || "#ffffff",
      mode: pagesMode.value,
      specific: specificPages.value,
    };
  }

  function maxHeightValue() {
    return clamp(
      Number(maxHeightInput.value) || CFG.defaultMaxHeight || 90,
      10,
      2000,
    );
  }

  function getSelectedPaper() {
    const sizes = CFG.paperSizes || {};
    const key = (document.getElementById("paperSelect") || {}).value || CFG.defaultPaper || "F4";
    return sizes[key] || sizes.F4 || { width: 595.28, height: 935.43 };
  }

  /** Aspect-locked fit: prefer height, fall back to width if height-fit would overflow. Never crops. */
  function fitInside(origW, origH, targetW, targetH) {
    if (origW <= 0 || origH <= 0) return { scale: 1, w: origW, h: origH };
    const scaleH = targetH / origH;
    const scaleW = targetW / origW;
    const scale = Math.min(scaleH, scaleW); // height preferred; width fallback prevents crop
    return { scale, w: origW * scale, h: origH * scale };
  }

  // ---------- Layout engine (shared by preview and export) ----------
  /**
   * @param pw,ph   visual page size in points
   * @param apply   whether this page is stamped
   * @returns {outW,outH,pageX,pageY,stamp,rects,strip,k}
   *   pageY = y of the original page's bottom edge inside the output page
   *   rects = background rectangles for the added height (reach EPS under the page)
   *   strip = optional full-width background strip behind the header (overlap mode)
   */
  function computeLayout(pw, ph, apply, S) {
    const fitting = CFG.fitToPaper !== false;
    const paper = fitting ? getSelectedPaper() : null;
    const outW = paper ? paper.width : pw;
    const outH = paper ? paper.height : ph;
    const k = outW / (state.refW || outW);

    const none = {
      outW,
      outH,
      pageX: 0,
      pageY: 0,
      contentW: pw,
      contentH: ph,
      contentScale: 1,
      stamp: null,
      rects: [],
      strip: null,
      k,
    };
    if (!apply || !state.header) {
      if (fitting) {
        const fit = fitInside(pw, ph, outW, outH);
        none.contentScale = fit.scale;
        none.contentW = fit.w;
        none.contentH = fit.h;
        none.pageX = (outW - fit.w) / 2;
        none.pageY = (outH - fit.h) / 2;
      }
      return none;
    }

    const w = clamp(state.metrics.w * k, 1, outW);
    const h = w * state.aspect;
    const x = clamp(state.metrics.x * k, 0, outW - w);
    const top = S.position === "top";
    const pad = PAD * k;

    let pageX = 0,
      pageY = 0,
      contentW = pw,
      contentH = ph,
      contentScale = 1,
      stampY,
      band = 0;

    if (fitting) {
      // Paper is the minimum size. Content fits inside it.
      // Overlap: if the header hangs past an edge, the page grows (same as non-fit).
      const gap = state.metrics.gap * k;
      if (S.overlap) {
        const yBot = top ? outH - gap - h : gap;
        const extTop = Math.max(0, yBot + h - outH);
        const extBottom = Math.max(0, -yBot);
        stampY = yBot + extBottom;
        none.outH = outH + extTop + extBottom;
        none.extBottom = extBottom;
        none.extTop = extTop;
        const fit = fitInside(pw, ph, outW, outH);
        contentScale = fit.scale;
        contentW = fit.w;
        contentH = fit.h;
        pageX = (outW - contentW) / 2;
        pageY = extBottom + (outH - contentH) / 2;
      } else {
        band = h + 2 * pad;
        const usableH = Math.max(outH - band, 1);
        const fit = fitInside(pw, ph, outW, usableH);
        contentScale = fit.scale;
        contentW = fit.w;
        contentH = fit.h;
        pageX = (outW - contentW) / 2;
        pageY = top ? (usableH - contentH) / 2 : band + (usableH - contentH) / 2;
        const bandY = top ? outH - band : 0;
        stampY = clamp(bandY + (top ? band - pad - h - gap : pad + gap), bandY, bandY + band - h);
      }
    } else if (S.overlap) {
      const gap = clamp(state.metrics.gap * k, -h, ph);
      const yBot = top ? ph - gap - h : gap;
      const extTop = Math.max(0, yBot + h - ph);
      const extBottom = Math.max(0, -yBot);
      pageY = extBottom;
      stampY = yBot + extBottom;
      none.outH = ph + extTop + extBottom;
    } else {
      band = h + 2 * pad;
      if (top) {
        pageY = 0;
        stampY = ph + pad;
        none.outH = ph + band;
      } else {
        pageY = band;
        stampY = pad;
        none.outH = ph + band;
      }
    }

    const finalOutH = none.outH;
    const rects = [];
    if (fitting && S.overlap) {
      const eb = none.extBottom || 0;
      const et = none.extTop || 0;
      if (eb > 0) rects.push({ x: 0, y: 0, w: outW, h: eb + EPS });
      if (et > 0) rects.push({ x: 0, y: eb + outH - EPS, w: outW, h: et + EPS });
    } else if (!fitting) {
      if (pageY > 0) rects.push({ x: 0, y: 0, w: outW, h: pageY + EPS });
      const topExt = finalOutH - pageY - ph;
      if (topExt > 0) rects.push({ x: 0, y: pageY + ph - EPS, w: outW, h: topExt + EPS });
    } else if (band > 0) {
      const bandY = top ? outH - band : 0;
      rects.push({ x: 0, y: bandY, w: outW, h: band + EPS });
    }

    const strip = S.overlap && S.fillBehind ? { x: 0, y: stampY, w: outW, h } : null;

    return {
      outW,
      outH: finalOutH,
      pageX,
      pageY,
      contentW,
      contentH,
      contentScale,
      stamp: { x, y: stampY, w, h },
      rects,
      strip,
      k,
    };
  }

  // ---------- UI init ----------
  function initUI() {
    document.title = CFG.title || "PDF Header Stamper";
    $("#appTitle").textContent = CFG.title || "PDF Header Stamper";

    styleSelect.innerHTML = "";
    (CFG.headerStyles || []).forEach((s) => {
      const opt = document.createElement("option");
      opt.value = s.id;
      opt.textContent = s.name;
      styleSelect.appendChild(opt);
    });
    if (CFG.defaultStyleId) styleSelect.value = CFG.defaultStyleId;

    pagesMode.value = CFG.defaultPagesMode || "all";
    specificPages.value = CFG.defaultSpecificPages || "";
    overlapCb.checked = CFG.defaultOverlap !== false;
    fillBehindCb.checked = CFG.defaultFillBehind !== false;
    maxHeightInput.value = CFG.defaultMaxHeight || 90;
    positionSelect.value = CFG.defaultPosition || "top";
    const paperSelect = document.getElementById("paperSelect");
    if (paperSelect && CFG.defaultPaper) paperSelect.value = CFG.defaultPaper;
    // Sign / Stamp defaults from config
    if (signEnabledCb) signEnabledCb.checked = CFG.sign?.enabled !== false;
    if (signGlobalCb) signGlobalCb.checked = CFG.sign?.global !== false;
    if (stampEnabledCb) stampEnabledCb.checked = CFG.stamp?.enabled !== false;
    if (stampGlobalCb) stampGlobalCb.checked = CFG.stamp?.global !== false;
    setBackground(normalizeHex(CFG.defaultBackground) || "#ffffff", false);

    eyedropHint.textContent = window.EyeDropper
      ? "Click Eyedropper, then click any color on your screen."
      : "Your browser has no screen eyedropper: click Eyedropper, then click a color in the preview.";

    updateSpecificVisibility();
    updateModeControls();
    updateFitButtonLabel();
    setStatus(UI.statusNoPdf || "Drop or select a PDF to begin");
    updateButtons();
  }

  function updateSpecificVisibility() {
    specificPages.style.display =
      pagesMode.value === "specific" ? "block" : "none";
  }

  function updateModeControls() {
    fillBehindCb.disabled = !overlapCb.checked; // only meaningful when overlapping
  }

  function updateButtons() {
    const hasPdf = !!state.pdfBytes;
    const hasHeader = !!state.header;
    downloadBtn.disabled = !hasPdf || !hasHeader;
    fitWidthBtn.disabled = !hasHeader || !hasPdf;
    prevPageBtn.disabled = state.currentPreviewPage <= 1;
    nextPageBtn.disabled = state.currentPreviewPage >= state.totalPages;
  }

  // ---------- Background color ----------
  function setBackground(hex, redraw = true) {
    const h = normalizeHex(hex);
    if (!h) return;
    bgColor.value = h;
    bgHex.value = h.toUpperCase();
    if (redraw) compose();
  }

  bgColor.addEventListener("input", () => setBackground(bgColor.value));
  bgHex.addEventListener("input", () => {
    const h = normalizeHex(bgHex.value);
    if (h) {
      bgColor.value = h;
      compose();
    }
  });
  bgHex.addEventListener("blur", () =>
    setBackground(normalizeHex(bgHex.value) || bgColor.value, true),
  );

  function setPicking(on) {
    state.picking = on;
    stage.classList.toggle("picking", on);
    if (on) setStatus("Click a color in the preview…");
  }

  eyedropBtn.addEventListener("click", async () => {
    if (window.EyeDropper) {
      try {
        const res = await new window.EyeDropper().open();
        setBackground(res.sRGBHex);
      } catch (_) {
        /* cancelled */
      }
    } else {
      setPicking(!state.picking);
    }
  });

  previewCanvas.addEventListener("click", (e) => {
    if (!state.picking) return;
    const r = previewCanvas.getBoundingClientRect();
    const px = Math.floor(
      ((e.clientX - r.left) / r.width) * previewCanvas.width,
    );
    const py = Math.floor(
      ((e.clientY - r.top) / r.height) * previewCanvas.height,
    );
    try {
      const d = ctx.getImageData(
        clamp(px, 0, previewCanvas.width - 1),
        clamp(py, 0, previewCanvas.height - 1),
        1,
        1,
      ).data;
      if (d[3] > 0) {
        const hex =
          "#" +
          [d[0], d[1], d[2]]
            .map((v) => v.toString(16).padStart(2, "0"))
            .join("");
        setBackground(hex);
        setStatus("Background set to " + hex.toUpperCase(), "ok");
      }
    } catch (err) {
      setStatus("Could not read color: " + err.message, "error");
    }
    setPicking(false);
  });

  // ---------- PDF loading ----------
  async function loadPdf(arrayBuffer, name) {
    setStatus("Loading PDF…");
    const bytes = arrayBuffer.slice(0);
    const doc = await pdfjsLib.getDocument({
      data: new Uint8Array(arrayBuffer.slice(0)),
    }).promise;
    const first = await doc.getPage(1);

    state.pdfBytes = bytes;
    state.pdfJsDoc = doc;
    state.totalPages = doc.numPages;
    state.currentPreviewPage = 1;
    state.refW = first.getViewport({ scale: 1 }).width;
    if (name) state.fileName = name;

    if (state.header) applyDefaultPlacement(false);
    await renderPreview();
    setStatus(`Loaded ${state.totalPages} page(s)`, "ok");
    updateButtons();
  }

  let renderToken = 0;
  async function renderPreview() {
    if (!state.pdfJsDoc) return;
    const token = ++renderToken;
    const page = await state.pdfJsDoc.getPage(state.currentPreviewPage);
    const vp1 = page.getViewport({ scale: 1 }); // visual size (rotation/crop aware)
    const vp = page.getViewport({ scale: PREVIEW_SCALE });
    const c = document.createElement("canvas"); // fresh canvas per render: no render conflicts
    c.width = Math.ceil(vp.width);
    c.height = Math.ceil(vp.height);
    await page.render({ canvasContext: c.getContext("2d"), viewport: vp })
      .promise;
    if (token !== renderToken) return; // a newer render superseded this one

    state.pageBitmap = c;
    state.pageW = vp1.width;
    state.pageH = vp1.height;
    state.renderScale = c.width / vp1.width;
    compose();
    updateButtons();
  }

  // ---------- Preview compositing ----------
  function isCurrentPageStamped(S) {
    const total = state.totalPages;
    return shouldStampPage(
      state.currentPreviewPage - 1,
      total,
      S.mode,
      parseSpecificPages(S.specific, total),
    );
  }

  function compose() {
    if (!state.pageBitmap) {
      stage.style.width = "0px";
      return;
    }
    const S = getSettings();
    const stamped = !!state.header && isCurrentPageStamped(S);
    const L = computeLayout(state.pageW, state.pageH, stamped, S);
    state.layout = L;
    const rs = state.renderScale;

    previewCanvas.width = Math.max(1, Math.round(L.outW * rs));
    previewCanvas.height = Math.max(1, Math.round(L.outH * rs));
    const toC = (r) => ({
      x: r.x * rs,
      y: (L.outH - r.y - r.h) * rs,
      w: r.w * rs,
      h: r.h * rs,
    });
    const fill = (r, color) => {
      const c = toC(r);
      ctx.fillStyle = color;
      ctx.fillRect(c.x, c.y, c.w, c.h);
    };

    ctx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
    L.rects.forEach((r) => fill(r, S.bg));
    // Content area (white paper behind the scaled page)
    const contentTop = (L.outH - L.pageY - L.contentH) * rs;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(L.pageX * rs, contentTop, L.contentW * rs, L.contentH * rs);
    ctx.drawImage(
      state.pageBitmap,
      L.pageX * rs,
      contentTop,
      L.contentW * rs,
      L.contentH * rs,
    );
    if (L.strip) fill(L.strip, S.bg);

    // Responsive stage: CSS width follows the container, overlay uses % so it can never drift
    const avail = Math.max(200, canvasWrap.clientWidth - 34);
    stage.style.width = Math.min(previewCanvas.width, avail) + "px";

    if (L.stamp && state.header) {
      const s = L.stamp;
      headerOverlay.style.display = "block";
      headerOverlay.style.left = (s.x / L.outW) * 100 + "%";
      headerOverlay.style.top = ((L.outH - s.y - s.h) / L.outH) * 100 + "%";
      headerOverlay.style.width = (s.w / L.outW) * 100 + "%";
      headerOverlay.style.height = (s.h / L.outH) * 100 + "%";
      headerOverlay.style.setProperty(
        "--overlay-opacity",
        String(CFG.defaultOpacity ?? 1),
      );
    } else {
      headerOverlay.style.display = "none";
    }

    pageInfo.textContent =
      `Page ${state.currentPreviewPage} / ${state.totalPages}` +
      (state.header && !stamped ? " · not stamped" : "");
    updateMarkOverlays(L);
  }

  // ---------- Header loading ----------
  let headerLoadId = 0;

  async function loadHeaderFromUrl(url) {
    if (!url) {
      clearHeader();
      compose();
      return;
    }
    const id = ++headerLoadId;
    setStatus("Loading header…");
    let bytes,
      mime = "";
    if (url.startsWith("data:")) {
      const m = url.match(/^data:([^;,]*)((?:;[^;,]*)*?),([\s\S]*)$/);
      if (!m) throw new Error("Invalid data URL");
      mime = m[1];
      if (/;base64/i.test(m[2])) {
        const bin = atob(m[3]);
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } else {
        bytes = new TextEncoder().encode(decodeURIComponent(m[3]));
      }
    } else {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error("Failed to fetch header image");
      mime = resp.headers.get("content-type") || "";
      bytes = new Uint8Array(await resp.arrayBuffer());
    }
    if (id !== headerLoadId) return; // superseded by a newer selection
    await setHeaderBytes(bytes, mime);
  }

  async function setHeaderBytes(bytes, mime) {
    let type = detectImageType(bytes);
    let finalBytes = bytes;
    if (!type) {
      // SVG / WebP / GIF… → PNG
      finalBytes = await rasterizeToPng(bytes, mime);
      type = "png";
    }

    const url = URL.createObjectURL(
      new Blob([finalBytes], {
        type: type === "jpg" ? "image/jpeg" : "image/png",
      }),
    );
    let img;
    try {
      img = await loadImage(url);
    } catch (err) {
      URL.revokeObjectURL(url);
      throw err;
    }
    if (!img.naturalWidth || !img.naturalHeight) {
      URL.revokeObjectURL(url);
      throw new Error("Header image has no size");
    }

    if (state.header && state.header.url) URL.revokeObjectURL(state.header.url);
    state.header = { image: img, bytes: finalBytes, type, url };
    state.aspect = img.naturalHeight / img.naturalWidth;
    headerImg.src = url;

    applyDefaultPlacement(false);
    compose();
    setStatus("Header loaded", "ok");
    updateButtons();
  }

  function clearHeader() {
    headerLoadId++;
    if (state.header && state.header.url) URL.revokeObjectURL(state.header.url);
    state.header = null;
    state.fitFullWidth = false;
    updateFitButtonLabel();
    headerOverlay.style.display = "none";
    headerImg.removeAttribute("src");
    updateButtons();
  }

  /** Fit the header across the page width (minus margin), capped to the max height, centered. */
  function applyDefaultPlacement(redraw = true) {
    if (!state.header) return;
    const margin = CFG.defaultMarginX ?? 36;
    const maxH = maxHeightValue();
    let w = Math.max(MIN_W, state.refW - margin * 2);
    if (w * state.aspect > maxH) w = maxH / state.aspect;
    w = clamp(w, MIN_W, state.refW);
    state.metrics.w = w;
    state.metrics.x = (state.refW - w) / 2;
    state.metrics.gap = 0;
    state.fitFullWidth = false;
    updateFitButtonLabel();
    if (redraw) compose();
  }

  // ---------- Drag & resize ----------
  function displayScale() {
    const r = stage.getBoundingClientRect();
    return state.layout && state.layout.outW ? r.width / state.layout.outW : 1;
  }

  headerOverlay.addEventListener("pointerdown", (e) => {
    if (!state.layout || !state.layout.stamp) return;
    if (e.target.classList.contains("resize-handle"))
      state.resizing = e.target.dataset.handle;
    else state.dragging = true;
    state.dragStart = {
      mx: e.clientX,
      my: e.clientY,
      m: { ...state.metrics },
      overlap: overlapCb.checked,
      top: positionSelect.value !== "bottom",
      scale: displayScale(),
      k: state.layout.k,
      phRef: (CFG.fitToPaper !== false ? (getSelectedPaper().height || state.pageH) : state.pageH) / state.layout.k,
    };
    headerOverlay.classList.add("active");
    try {
      headerOverlay.setPointerCapture(e.pointerId);
    } catch (_) {}
    e.preventDefault();
  });

  window.addEventListener("pointermove", (e) => {
    if (state.draggingMark && state.dragStart) {
      const d = state.dragStart;
      const dx = (e.clientX - d.mx) / d.scale;
      const dy = -(e.clientY - d.my) / d.scale;
      const L = state.layout;
      const kind = state.draggingMark;
      const aspect = state.marks[kind].aspect;
      const w = d.pos.w;
      const h = w * aspect;
      const x = clamp(d.pos.x + dx, 0, (L ? L.outW : 595) - w);
      const y = clamp(d.pos.y + dy, 0, (L ? L.outH : 935) - h);
      setMarkPos(kind, state.currentPreviewPage - 1, { x, y, w });
      updateMarkOverlays(L);
      return;
    }
    if ((!state.dragging && !state.resizing) || !state.dragStart) return;
    const d = state.dragStart;
    const dx = (e.clientX - d.mx) / d.scale / d.k; // reference points, x right
    const dy = -(e.clientY - d.my) / d.scale / d.k; // reference points, y up
    const m0 = d.m;
    const h0 = m0.w * state.aspect;
    // Vertical position of the header in page space at drag start (bottom edge), reference points
    const yBot0 = d.top ? d.phRef - m0.gap - h0 : m0.gap;

    let w = m0.w,
      x = m0.x,
      yBot = yBot0;
    if (state.dragging) {
      const lockH = horizontalLockCb && horizontalLockCb.checked;
      // Horizontal lock: only allow vertical movement
      x = lockH ? m0.x : m0.x + dx;
      yBot = yBot0 + dy;
    } else {
      const h = state.resizing;
      const lockH = horizontalLockCb && horizontalLockCb.checked;
      w = clamp(m0.w + (h.includes("e") ? dx : -dx), MIN_W, state.refW); // aspect ratio is locked
      const newH = w * state.aspect;
      // Horizontal lock: expand/shrink from the center instead of one side
      if (lockH && (h.includes("e") || h.includes("w"))) {
        x = m0.x + (m0.w - w) / 2;
      } else {
        x = h.includes("w") ? m0.x + m0.w - w : m0.x;
      }
      // keep the opposite vertical edge fixed
      yBot = h.includes("n") ? yBot0 : yBot0 + h0 - newH;
    }

    state.metrics.w = w;
    state.metrics.x = clamp(x, 0, state.refW - w);
    // Vertical drag: update gap (used by both normal and paper-fit modes)
    if (d.overlap || (CFG.fitToPaper !== false)) {
      const h = w * state.aspect;
      const refH = d.phRef;
      const gap = d.top ? refH - yBot - h : yBot;
      state.metrics.gap = clamp(gap, -h, refH);
    }
    compose();
  });

  function endPointer() {
    state.dragging = false;
    state.resizing = null;
    state.draggingMark = null;
    state.dragStart = null;
    headerOverlay.classList.remove("active");
    MARKS.forEach((k) => markOverlay[k].classList.remove("active"));
  }
  window.addEventListener("pointerup", endPointer);
  window.addEventListener("pointercancel", endPointer);

  MARKS.forEach(setupMarkDrag);
  MARKS.forEach((kind) => {
    if (markEnabled[kind]) markEnabled[kind].addEventListener("change", compose);
    if (markGlobal[kind]) markGlobal[kind].addEventListener("change", compose);
  });

  new ResizeObserver(() => compose()).observe(canvasWrap);

  // ---------- Controls ----------
  function updateFitButtonLabel() {
    if (!fitWidthBtn) return;
    fitWidthBtn.textContent = state.fitFullWidth ? "Reset" : "Fit width";
  }

  function applyFitFullWidth() {
    if (!state.header) return;
    state.metrics.w = state.refW;
    state.metrics.x = 0;
    state.metrics.gap = 0;
    state.fitFullWidth = true;
    updateFitButtonLabel();
    compose();
  }

  function applyResetToMaxHeight() {
    if (!state.header) return;
    const maxH = maxHeightValue();
    let w = maxH / state.aspect;
    w = clamp(w, MIN_W, state.refW);
    state.metrics.w = w;
    state.metrics.x = (state.refW - w) / 2;
    state.metrics.gap = 0;
    state.fitFullWidth = false;
    updateFitButtonLabel();
    compose();
  }

  fitWidthBtn.addEventListener("click", () => {
    if (!state.header) return;
    if (state.fitFullWidth) applyResetToMaxHeight();
    else applyFitFullWidth();
  });

  maxHeightInput.addEventListener("change", () => {
    if (!state.header) return;
    const maxH = maxHeightValue();
    if (state.metrics.w * state.aspect > maxH) {
      const w = maxH / state.aspect;
      state.metrics.x += (state.metrics.w - w) / 2;
      state.metrics.w = clamp(w, MIN_W, state.refW);
      compose();
    }
  });

  positionSelect.addEventListener("change", () => {
    state.metrics.gap = 0;
    compose();
  });
  const paperSelectEl = document.getElementById("paperSelect");
  if (paperSelectEl) paperSelectEl.addEventListener("change", compose);
  overlapCb.addEventListener("change", () => {
    state.metrics.gap = 0;
    updateModeControls();
    compose();
  });
  fillBehindCb.addEventListener("change", compose);
  pagesMode.addEventListener("change", () => {
    updateSpecificVisibility();
    compose();
  });
  specificPages.addEventListener("input", compose);

  styleSelect.addEventListener("change", async () => {
    const style = (CFG.headerStyles || []).find(
      (s) => s.id === styleSelect.value,
    );
    if (!style || !style.imageUrl) {
      clearHeader();
      compose();
      setStatus("Select a style or upload a custom header image");
      return;
    }
    try {
      await loadHeaderFromUrl(style.imageUrl);
    } catch (err) {
      setStatus("Failed to load style: " + err.message, "error");
    }
  });

  // ---------- File drops ----------
  function setupDrop(zone, input, handler) {
    zone.addEventListener("click", () => input.click());
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      zone.classList.add("dragover");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("dragover"));
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      zone.classList.remove("dragover");
      const file = e.dataTransfer.files[0];
      if (file) handler(file);
    });
    input.addEventListener("change", () => {
      const file = input.files[0];
      if (file) handler(file);
      input.value = "";
    });
  }

  setupDrop(pdfDrop, pdfInput, async (file) => {
    if (
      !file.type.includes("pdf") &&
      !file.name.toLowerCase().endsWith(".pdf")
    ) {
      setStatus("Please drop a PDF file", "error");
      return;
    }
    if (file.size > (CFG.maxFileSizeMb || 80) * 1024 * 1024) {
      setStatus("File too large", "error");
      return;
    }
    try {
      await loadPdf(await readFileAsArrayBuffer(file), file.name);
    } catch (err) {
      setStatus("Failed to load PDF: " + (err.message || err), "error");
    }
  });

  setupDrop(imageDrop, imageInput, async (file) => {
    if (!file.type.startsWith("image/")) {
      setStatus("Please drop an image (PNG, JPEG or SVG)", "error");
      return;
    }
    try {
      const buf = await readFileAsArrayBuffer(file);
      headerLoadId++;
      await setHeaderBytes(new Uint8Array(buf), file.type);
      styleSelect.value = "custom";
    } catch (err) {
      setStatus("Failed to load image: " + (err.message || err), "error");
    }
  });

  // ---------- Page navigation ----------
  prevPageBtn.addEventListener("click", async () => {
    if (state.currentPreviewPage > 1) {
      state.currentPreviewPage--;
      updateButtons();
      await renderPreview();
    }
  });
  nextPageBtn.addEventListener("click", async () => {
    if (state.currentPreviewPage < state.totalPages) {
      state.currentPreviewPage++;
      updateButtons();
      await renderPreview();
    }
  });

  // ---------- Stamping & download ----------
  async function embedHeader(doc) {
    const { bytes, type } = state.header;
    try {
      return type === "jpg"
        ? await doc.embedJpg(bytes)
        : await doc.embedPng(bytes);
    } catch (_) {
      // Unusual PNG/JPEG variant: re-encode through the browser and retry
      const png = await rasterizeToPng(
        bytes,
        type === "jpg" ? "image/jpeg" : "image/png",
      );
      return doc.embedPng(png);
    }
  }

  async function stampAndDownload() {
    if (!state.pdfBytes || !state.header) return;
    setStatus(UI.statusProcessing || "Stamping PDF…");
    downloadBtn.disabled = true;

    try {
      const { PDFDocument, rgb, degrees } = PDFLib;
      const S = getSettings();
      const bg = hexToRgb01(S.bg);
      const bgRgb = rgb(bg.r, bg.g, bg.b);

      const srcDoc = await PDFDocument.load(state.pdfBytes.slice(0), {
        ignoreEncryption: true,
      });
      const outDoc = await PDFDocument.create();
      const stampImg = await embedHeader(outDoc);
      const markImages = {};
      for (const kind of MARKS) {
        const m = state.marks[kind];
        if (m.image && markEnabled[kind] && markEnabled[kind].checked) {
          try {
            markImages[kind] = await outDoc.embedPng(m.image.bytes);
          } catch (_) {
            const png = await rasterizeToPng(m.image.bytes, "image/png");
            markImages[kind] = await outDoc.embedPng(png);
          }
        }
      }
      const srcPages = srcDoc.getPages();
      const total = srcPages.length;
      const specificSet = parseSpecificPages(S.specific, total);
      const opacity = CFG.defaultOpacity ?? 1;

      for (let i = 0; i < total; i++) {
        const src = srcPages[i];
        const cb = src.getCropBox(); // what viewers show (defaults to MediaBox)
        const bw = cb.width,
          bh = cb.height;
        const rot = ((src.getRotation().angle % 360) + 360) % 360;
        const swap = rot === 90 || rot === 270;
        const pw = swap ? bh : bw; // visual page size
        const ph = swap ? bw : bh;

        const apply = shouldStampPage(i, total, S.mode, specificSet);
        const L = computeLayout(pw, ph, apply, S);

        const page = outDoc.addPage([L.outW, L.outH]);
        const emb = await outDoc.embedPage(src, {
          left: cb.x,
          bottom: cb.y,
          right: cb.x + cb.width,
          top: cb.y + cb.height,
        });

        // 1) background for the added height
        L.rects.forEach((r) =>
          page.drawRectangle({
            x: r.x,
            y: r.y,
            width: r.w,
            height: r.h,
            color: bgRgb,
            borderWidth: 0,
          }),
        );

        // 2) original page, scaled to fit and honouring /Rotate
        const dw = L.contentW;
        const dh = L.contentH;
        if (rot === 90)
          page.drawPage(emb, {
            x: L.pageX,
            y: L.pageY + dw,
            width: dh,
            height: dw,
            rotate: degrees(-90),
          });
        else if (rot === 180)
          page.drawPage(emb, {
            x: L.pageX + dw,
            y: L.pageY + dh,
            width: dw,
            height: dh,
            rotate: degrees(180),
          });
        else if (rot === 270)
          page.drawPage(emb, {
            x: L.pageX + dh,
            y: L.pageY,
            width: dh,
            height: dw,
            rotate: degrees(-270),
          });
        else
          page.drawPage(emb, {
            x: L.pageX,
            y: L.pageY,
            width: dw,
            height: dh,
          });

        // 3) optional strip behind the header, then 4) the header itself
        if (L.strip)
          page.drawRectangle({
            x: L.strip.x,
            y: L.strip.y,
            width: L.strip.w,
            height: L.strip.h,
            color: bgRgb,
            borderWidth: 0,
          });
        if (L.stamp)
          page.drawImage(stampImg, {
            x: L.stamp.x,
            y: L.stamp.y,
            width: L.stamp.w,
            height: L.stamp.h,
            opacity,
          });

        // Sign & Stamp marks
        for (const kind of MARKS) {
          const img = markImages[kind];
          if (!img) continue;
          const pos = getMarkPos(kind, i);
          const mh = pos.w * state.marks[kind].aspect;
          page.drawImage(img, {
            x: pos.x,
            y: pos.y,
            width: pos.w,
            height: mh,
            opacity,
          });
        }
      }

      const bytes = await outDoc.save();
      const url = URL.createObjectURL(
        new Blob([bytes], { type: "application/pdf" }),
      );
      const a = document.createElement("a");
      a.href = url;
      a.download = state.fileName.replace(/\.pdf$/i, "") + "-stamped.pdf";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 10000);

      setStatus(UI.statusDone || "Download started", "ok");
    } catch (err) {
      console.error(err);
      setStatus("Stamping failed: " + (err.message || err), "error");
    } finally {
      updateButtons();
    }
  }

  downloadBtn.addEventListener("click", stampAndDownload);

  clearBtn.addEventListener("click", () => {
    renderToken++;
    state.pdfBytes = null;
    state.pdfJsDoc = null;
    state.pageBitmap = null;
    state.totalPages = 0;
    state.currentPreviewPage = 1;
    state.fileName = "document.pdf";
    clearHeader();
    setPicking(false);
    previewCanvas.width = previewCanvas.height = 1;
    stage.style.width = "0px";
    pageInfo.textContent = "—";
    setStatus(UI.statusNoPdf || "Drop or select a PDF to begin");
    updateButtons();
  });

  // ---------- Boot ----------
  document.addEventListener("DOMContentLoaded", () => {
    initUI();
    // Load sign & stamp assets
    Promise.all(MARKS.map(loadMark)).then(() => compose());
    const def = (CFG.headerStyles || []).find(
      (s) => s.id === CFG.defaultStyleId,
    );
    if (def && def.imageUrl) {
      loadHeaderFromUrl(def.imageUrl).catch((err) =>
        setStatus("Failed to load default header: " + err.message, "error"),
      );
    }
  });
})();
