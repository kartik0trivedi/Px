(() => {
  "use strict";

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const DEFAULT_COLOR = {
    exposure: 0,
    brightness: 0,
    contrast: 0,
    highlights: 0,
    shadows: 0,
    gamma: 1,
    temp: 0,
    tint: 0,
    saturation: 0,
    vibrance: 0,
    hue: 0,
    redGain: 100,
    greenGain: 100,
    blueGain: 100,
    sharpness: 0,
    soften: 0,
    look: "none",
  };

  const state = {
    image: null,
    sourceName: "photo",
    frameWidth: 51,
    frameHeight: 51,
    frameUnit: "mm",
    dpi: 300,
    // Transform
    zoom: 100,        // % relative to cover-fit scale
    panX: 0,          // normalized fraction of frame width
    panY: 0,          // normalized fraction of frame height
    straighten: 0,    // degrees -45..45
    rotation90: 0,    // 0, 90, 180, 270
    flipH: false,
    flipV: false,
    bgColor: "#ffffff",
    // Guides
    guidePassport: true,
    guideGrid: false,
    // Color
    color: { ...DEFAULT_COLOR },
    // Export
    exportFormat: "image/jpeg",
    quality: 95,
    customFilename: false,
    // UI
    comparing: false,
    dragging: false,
    dragStartX: 0,
    dragStartY: 0,
    dragStartPanX: 0,
    dragStartPanY: 0,
  };

  // Offscreen working canvas for color pipeline
  const workCanvas = document.createElement("canvas");
  const workCtx = workCanvas.getContext("2d", { willReadFrequently: true });

  // DOM References
  const $ = (id) => document.getElementById(id);
  const previewCanvas = $("previewCanvas");
  const previewCtx = previewCanvas.getContext("2d");
  const histCanvas = $("histogramCanvas");
  const histCtx = histCanvas.getContext("2d");

  let renderQueued = false;
  let sizeEstimateTimer = null;
  let toastTimer = null;

  // ---------------------------------------------------------------------------
  // Physical Dimensions & DPI Helpers
  // ---------------------------------------------------------------------------
  function toInches(val, unit, dpi) {
    switch (unit) {
      case "mm": return val / 25.4;
      case "cm": return val / 2.54;
      case "in": return val;
      case "px": return val / dpi;
      default: return val / 25.4;
    }
  }

  function toMm(val, unit, dpi) {
    return toInches(val, unit, dpi) * 25.4;
  }

  function getOutputPixels() {
    const dpi = Math.max(72, Math.min(1200, Number(state.dpi) || 300));
    const wIn = toInches(Math.max(1, state.frameWidth), state.frameUnit, dpi);
    const hIn = toInches(Math.max(1, state.frameHeight), state.frameUnit, dpi);
    const width = Math.max(16, Math.min(8000, Math.round(wIn * dpi)));
    const height = Math.max(16, Math.min(8000, Math.round(hIn * dpi)));
    return { width, height, dpi };
  }

  function formatNumber(n) {
    return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(1)));
  }

  function buildSuggestedFilename() {
    const stem = state.sourceName.replace(/\.[^.]+$/, "") || "photo";
    const extMap = {
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
    };
    const ext = extMap[state.exportFormat] || "jpg";
    const dimTag = `${formatNumber(state.frameWidth)}x${formatNumber(state.frameHeight)}${state.frameUnit}`;
    return `${stem}_${dimTag}_${state.dpi}dpi.${ext}`;
  }

  function updateSpecDisplay() {
    const { width, height, dpi } = getOutputPixels();
    $("specPhysical").textContent = `${formatNumber(state.frameWidth)} × ${formatNumber(state.frameHeight)} ${state.frameUnit}`;
    $("specPixels").textContent = `${width} × ${height} px`;
    $("specDpi").textContent = `${dpi} DPI`;

    if (!state.customFilename) {
      $("exportFilename").value = buildSuggestedFilename();
    }
  }

  // ---------------------------------------------------------------------------
  // DPI Metadata Injection (JPEG JFIF APP0 & PNG pHYs)
  // ---------------------------------------------------------------------------
  function setJpegDpi(uint8, dpi) {
    if (uint8.length < 4 || uint8[0] !== 0xff || uint8[1] !== 0xd8) {
      return uint8;
    }
    const dpiClamped = Math.max(1, Math.min(65535, Math.round(dpi)));
    // Check if an APP0 JFIF segment immediately follows SOI
    if (
      uint8.length > 18 &&
      uint8[2] === 0xff &&
      uint8[3] === 0xe0 &&
      uint8[6] === 0x4a && // 'J'
      uint8[7] === 0x46 && // 'F'
      uint8[8] === 0x49 && // 'I'
      uint8[9] === 0x46 && // 'F'
      uint8[10] === 0x00
    ) {
      const out = new Uint8Array(uint8);
      out[13] = 1; // units: pixels per inch
      out[14] = (dpiClamped >> 8) & 0xff;
      out[15] = dpiClamped & 0xff;
      out[16] = (dpiClamped >> 8) & 0xff;
      out[17] = dpiClamped & 0xff;
      return out;
    }

    // Otherwise insert a JFIF APP0 segment right after SOI (FF D8)
    const app0 = new Uint8Array([
      0xff, 0xe0, 0x00, 0x10,
      0x4a, 0x46, 0x49, 0x46, 0x00,
      0x01, 0x01,
      0x01, // DPI
      (dpiClamped >> 8) & 0xff, dpiClamped & 0xff,
      (dpiClamped >> 8) & 0xff, dpiClamped & 0xff,
      0x00, 0x00,
    ]);
    const out = new Uint8Array(uint8.length + app0.length);
    out.set(uint8.subarray(0, 2), 0);
    out.set(app0, 2);
    out.set(uint8.subarray(2), 2 + app0.length);
    return out;
  }

  // CRC32 table for PNG pHYs chunk
  const CRC_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      tbl[n] = c >>> 0;
    }
    return tbl;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function setPngDpi(uint8, dpi) {
    // Verify PNG signature
    if (uint8.length < 33 || uint8[0] !== 0x89 || uint8[1] !== 0x50) {
      return uint8;
    }
    const ppm = Math.round(dpi / 0.0254); // pixels per meter
    const chunk = new Uint8Array(21);
    const dv = new DataView(chunk.buffer);
    dv.setUint32(0, 9); // length
    chunk[4] = 0x70; // 'p'
    chunk[5] = 0x48; // 'H'
    chunk[6] = 0x59; // 'Y'
    chunk[7] = 0x73; // 's'
    dv.setUint32(8, ppm);
    dv.setUint32(12, ppm);
    chunk[16] = 1; // unit: meter
    dv.setUint32(17, crc32(chunk.subarray(4, 17)));

    // Insert right after IHDR chunk (8 byte sig + 25 byte IHDR = 33)
    const insertPos = 33;
    const out = new Uint8Array(uint8.length + chunk.length);
    out.set(uint8.subarray(0, insertPos), 0);
    out.set(chunk, insertPos);
    out.set(uint8.subarray(insertPos), insertPos + chunk.length);
    return out;
  }

  // ---------------------------------------------------------------------------
  // Image Rendering & Color Pipeline
  // ---------------------------------------------------------------------------
  function getEffectiveSourceDims() {
    if (!state.image) return { w: 1, h: 1 };
    const swapped = state.rotation90 % 180 !== 0;
    return {
      w: swapped ? state.image.naturalHeight : state.image.naturalWidth,
      h: swapped ? state.image.naturalWidth : state.image.naturalHeight,
    };
  }

  function drawTransformedPhoto(ctx, targetW, targetH) {
    ctx.save();
    // Fill frame background
    if (state.bgColor && state.bgColor !== "transparent") {
      ctx.fillStyle = state.bgColor;
      ctx.fillRect(0, 0, targetW, targetH);
    } else {
      ctx.clearRect(0, 0, targetW, targetH);
    }

    if (!state.image) {
      ctx.restore();
      return;
    }

    const src = getEffectiveSourceDims();
    // Cover-fit base scale so zoom = 100% fills the frame cleanly
    const coverScale = Math.max(targetW / src.w, targetH / src.h);
    const scale = coverScale * (state.zoom / 100);

    const cx = targetW / 2 + state.panX * targetW;
    const cy = targetH / 2 + state.panY * targetH;

    ctx.translate(cx, cy);
    const totalRad = ((state.rotation90 + state.straighten) * Math.PI) / 180;
    ctx.rotate(totalRad);
    ctx.scale(state.flipH ? -scale : scale, state.flipV ? -scale : scale);

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(
      state.image,
      -state.image.naturalWidth / 2,
      -state.image.naturalHeight / 2
    );
    ctx.restore();
  }

  function hasColorEdits(c) {
    return (
      c.exposure !== 0 ||
      c.brightness !== 0 ||
      c.contrast !== 0 ||
      c.highlights !== 0 ||
      c.shadows !== 0 ||
      Math.abs(c.gamma - 1) > 0.001 ||
      c.temp !== 0 ||
      c.tint !== 0 ||
      c.saturation !== 0 ||
      c.vibrance !== 0 ||
      c.hue !== 0 ||
      c.redGain !== 100 ||
      c.greenGain !== 100 ||
      c.blueGain !== 100 ||
      c.sharpness !== 0 ||
      c.soften !== 0 ||
      c.look !== "none"
    );
  }

  function clamp255(v) {
    return v < 0 ? 0 : v > 255 ? 255 : v;
  }

  function applyConvolution3x3(data, w, h, kernel, amount) {
    if (amount <= 0) return;
    const copy = new Uint8ClampedArray(data);
    const inv = 1 - amount;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        let r = 0, g = 0, b = 0;
        let ki = 0;
        for (let ky = -1; ky <= 1; ky++) {
          const rowOffset = (y + ky) * w;
          for (let kx = -1; kx <= 1; kx++) {
            const idx = (rowOffset + (x + kx)) * 4;
            const wt = kernel[ki++];
            r += copy[idx] * wt;
            g += copy[idx + 1] * wt;
            b += copy[idx + 2] * wt;
          }
        }
        const dst = (y * w + x) * 4;
        data[dst] = clamp255(copy[dst] * inv + r * amount);
        data[dst + 1] = clamp255(copy[dst + 1] * inv + g * amount);
        data[dst + 2] = clamp255(copy[dst + 2] * inv + b * amount);
      }
    }
  }

  function applyColorCorrection(ctx, w, h, c) {
    if (!hasColorEdits(c)) return;

    const imgData = ctx.getImageData(0, 0, w, h);
    const data = imgData.data;

    // Precompute parameters
    const expMul = Math.pow(2, c.exposure);
    const brightAdd = c.brightness * 1.4;
    const contrastFactor = (259 * (c.contrast * 1.6 + 255)) / (255 * (259 - c.contrast * 1.6));
    const invGamma = 1 / Math.max(0.2, c.gamma);
    const highlightsAmt = c.highlights / 100;
    const shadowsAmt = c.shadows / 100;

    // White balance + RGB gains
    const tempShift = c.temp * 0.55;
    const tintShift = c.tint * 0.45;
    const rGain = (c.redGain / 100) * (1 + tempShift / 255 + tintShift / 510);
    const gGain = (c.greenGain / 100) * (1 - tintShift / 255);
    const bGain = (c.blueGain / 100) * (1 - tempShift / 255 + tintShift / 510);

    const satFactor = 1 + c.saturation / 100;
    const vibAmt = c.vibrance / 100;

    // Hue rotation matrix (exact Rodrigues rotation around (1,1,1)/sqrt(3))
    const doHue = c.hue !== 0;
    let h00 = 1, h01 = 0, h02 = 0, h10 = 0, h11 = 1, h12 = 0, h20 = 0, h21 = 0, h22 = 1;
    if (doHue) {
      const rad = (c.hue * Math.PI) / 180;
      const cosA = Math.cos(rad);
      const sinA = Math.sin(rad);
      const third = 1 / 3;
      const sqThird = Math.sqrt(third);
      h00 = cosA + (1 - cosA) * third;
      h01 = third * (1 - cosA) - sqThird * sinA;
      h02 = third * (1 - cosA) + sqThird * sinA;
      h10 = third * (1 - cosA) + sqThird * sinA;
      h11 = cosA + third * (1 - cosA);
      h12 = third * (1 - cosA) - sqThird * sinA;
      h20 = third * (1 - cosA) - sqThird * sinA;
      h21 = third * (1 - cosA) + sqThird * sinA;
      h22 = cosA + third * (1 - cosA);
    }

    const doGamma = Math.abs(invGamma - 1) > 0.002;
    const gammaLut = doGamma ? new Float32Array(256) : null;
    if (gammaLut) {
      for (let i = 0; i < 256; i++) {
        gammaLut[i] = Math.pow(i / 255, invGamma) * 255;
      }
    }

    const look = c.look;

    for (let i = 0; i < data.length; i += 4) {
      let r = data[i];
      let g = data[i + 1];
      let b = data[i + 2];

      // 1. White balance & RGB channel gains
      r *= rGain;
      g *= gGain;
      b *= bGain;

      // 2. Exposure & Brightness
      r = r * expMul + brightAdd;
      g = g * expMul + brightAdd;
      b = b * expMul + brightAdd;

      // 3. Highlights & Shadows (luminance weighted)
      if (highlightsAmt !== 0 || shadowsAmt !== 0) {
        const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
        const clampedLum = lum < 0 ? 0 : lum > 1 ? 1 : lum;
        if (shadowsAmt !== 0) {
          const shadowMask = Math.pow(1 - clampedLum, 2.2);
          const lift = shadowsAmt * 68 * shadowMask;
          r += lift;
          g += lift;
          b += lift;
        }
        if (highlightsAmt !== 0) {
          const highMask = Math.pow(clampedLum, 2.2);
          const pull = highlightsAmt * 68 * highMask;
          r += pull;
          g += pull;
          b += pull;
        }
      }

      // 4. Contrast
      if (c.contrast !== 0) {
        r = contrastFactor * (r - 128) + 128;
        g = contrastFactor * (g - 128) + 128;
        b = contrastFactor * (b - 128) + 128;
      }

      // 5. Gamma
      if (gammaLut) {
        r = gammaLut[clamp255(r) | 0];
        g = gammaLut[clamp255(g) | 0];
        b = gammaLut[clamp255(b) | 0];
      }

      // 6. Hue shift
      if (doHue) {
        const nr = h00 * r + h01 * g + h02 * b;
        const ng = h10 * r + h11 * g + h12 * b;
        const nb = h20 * r + h21 * g + h22 * b;
        r = nr;
        g = ng;
        b = nb;
      }

      // 7. Vibrance (skin-tone-safe selective saturation)
      if (vibAmt !== 0) {
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const avg = (r + g + b) / 3;
        const curSat = maxC > 0 ? (maxC - minC) / 255 : 0;
        // Protect warm skin-like hues where r > g > b
        const skinDamp = (r > g && g > b && (r - g) > 12) ? 0.45 : 1.0;
        const boost = vibAmt * (1 - curSat) * skinDamp;
        r += (r - avg) * boost;
        g += (g - avg) * boost;
        b += (b - avg) * boost;
      }

      // 8. Saturation
      if (c.saturation !== 0) {
        const gray = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = gray + (r - gray) * satFactor;
        g = gray + (g - gray) * satFactor;
        b = gray + (b - gray) * satFactor;
      }

      // 9. Look Modes
      if (look === "bw") {
        const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = g = b = l;
      } else if (look === "sepia") {
        const sr = 0.393 * r + 0.769 * g + 0.189 * b;
        const sg = 0.349 * r + 0.686 * g + 0.168 * b;
        const sb = 0.272 * r + 0.534 * g + 0.131 * b;
        r = sr;
        g = sg;
        b = sb;
      }

      data[i] = clamp255(r);
      data[i + 1] = clamp255(g);
      data[i + 2] = clamp255(b);
    }

    // 10. Detail: Soften / Denoise (Gaussian 3x3)
    if (c.soften > 0) {
      const gaussian = [
        1 / 16, 2 / 16, 1 / 16,
        2 / 16, 4 / 16, 2 / 16,
        1 / 16, 2 / 16, 1 / 16,
      ];
      applyConvolution3x3(data, w, h, gaussian, (c.soften / 100) * 0.85);
    }

    // 11. Detail: Sharpness (Unsharp Mask 3x3)
    if (c.sharpness > 0) {
      const sharpen = [
        0, -1, 0,
        -1, 5, -1,
        0, -1, 0,
      ];
      applyConvolution3x3(data, w, h, sharpen, (c.sharpness / 100) * 0.65);
    }

    ctx.putImageData(imgData, 0, 0);
  }

  // ---------------------------------------------------------------------------
  // Preview Rendering, Guides & Histogram
  // ---------------------------------------------------------------------------
  function computePreviewSize() {
    const wrap = $("canvasWrap");
    const maxW = Math.max(240, wrap.clientWidth - 48);
    const maxH = Math.max(240, wrap.clientHeight - 48);
    const { width: outW, height: outH } = getOutputPixels();
    const aspect = outW / outH;

    let w = maxW;
    let h = w / aspect;
    if (h > maxH) {
      h = maxH;
      w = h * aspect;
    }
    // Cap internal preview pixels for snappy real-time slider feedback
    const scaleCap = Math.min(1, 760 / Math.max(w, h));
    return {
      cssW: Math.round(w),
      cssH: Math.round(h),
      bufW: Math.max(64, Math.round(w * scaleCap)),
      bufH: Math.max(64, Math.round(h * scaleCap)),
    };
  }

  function drawAlignmentGuides(ctx, w, h) {
    ctx.save();

    if (state.guideGrid) {
      ctx.strokeStyle = "rgba(255, 255, 255, 0.35)";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      for (let i = 1; i <= 2; i++) {
        ctx.beginPath();
        ctx.moveTo((w * i) / 3, 0);
        ctx.lineTo((w * i) / 3, h);
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(0, (h * i) / 3);
        ctx.lineTo(w, (h * i) / 3);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }

    if (state.guidePassport) {
      // Center vertical axis
      ctx.strokeStyle = "rgba(76, 141, 255, 0.55)";
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 5]);
      ctx.beginPath();
      ctx.moveTo(w / 2, 0);
      ctx.lineTo(w / 2, h);
      ctx.stroke();

      // Eye line band (~40% from top)
      const eyeY = h * 0.42;
      ctx.strokeStyle = "rgba(52, 199, 123, 0.65)";
      ctx.beginPath();
      ctx.moveTo(w * 0.14, eyeY);
      ctx.lineTo(w * 0.86, eyeY);
      ctx.stroke();

      // Crown & chin markers (approx 72% head height)
      const topY = h * 0.10;
      const chinY = h * 0.82;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.48)";
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(w * 0.25, topY);
      ctx.lineTo(w * 0.75, topY);
      ctx.moveTo(w * 0.25, chinY);
      ctx.lineTo(w * 0.75, chinY);
      ctx.stroke();

      // Head oval guide
      ctx.setLineDash([]);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.58)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.ellipse(
        w / 2,
        (topY + chinY) / 2,
        Math.min(w * 0.27, (chinY - topY) * 0.38),
        (chinY - topY) / 2,
        0,
        0,
        Math.PI * 2
      );
      ctx.stroke();

      // Small label
      ctx.fillStyle = "rgba(52, 199, 123, 0.9)";
      ctx.font = "600 10px -apple-system, sans-serif";
      ctx.fillText("EYE LINE", w * 0.15, eyeY - 4);
    }

    ctx.restore();
  }

  function drawHistogram(sourceCtx, w, h) {
    const img = sourceCtx.getImageData(0, 0, w, h).data;
    const rBins = new Uint32Array(256);
    const gBins = new Uint32Array(256);
    const bBins = new Uint32Array(256);

    // Sample every 2nd pixel for speed
    for (let i = 0; i < img.length; i += 8) {
      rBins[img[i]]++;
      gBins[img[i + 1]]++;
      bBins[img[i + 2]]++;
    }

    let maxVal = 1;
    for (let i = 2; i < 254; i++) {
      if (rBins[i] > maxVal) maxVal = rBins[i];
      if (gBins[i] > maxVal) maxVal = gBins[i];
      if (bBins[i] > maxVal) maxVal = bBins[i];
    }

    const cw = histCanvas.width;
    const ch = histCanvas.height;
    histCtx.clearRect(0, 0, cw, ch);

    // Subtle gridlines
    histCtx.strokeStyle = "rgba(255,255,255,0.06)";
    histCtx.lineWidth = 1;
    for (let q = 1; q <= 3; q++) {
      const gx = (cw * q) / 4;
      histCtx.beginPath();
      histCtx.moveTo(gx, 0);
      histCtx.lineTo(gx, ch);
      histCtx.stroke();
    }

    const drawChannel = (bins, stroke, fill) => {
      histCtx.beginPath();
      histCtx.moveTo(0, ch);
      for (let i = 0; i < 256; i++) {
        const x = (i / 255) * cw;
        const norm = Math.min(1, bins[i] / maxVal);
        const y = ch - norm * (ch - 6);
        histCtx.lineTo(x, y);
      }
      histCtx.lineTo(cw, ch);
      histCtx.closePath();
      histCtx.fillStyle = fill;
      histCtx.fill();
      histCtx.strokeStyle = stroke;
      histCtx.lineWidth = 1;
      histCtx.stroke();
    };

    histCtx.globalCompositeOperation = "screen";
    drawChannel(rBins, "rgba(255,95,95,0.85)", "rgba(255,95,95,0.22)");
    drawChannel(gBins, "rgba(80,220,130,0.85)", "rgba(80,220,130,0.22)");
    drawChannel(bBins, "rgba(90,155,255,0.85)", "rgba(90,155,255,0.22)");
    histCtx.globalCompositeOperation = "source-over";
  }

  function renderPreviewNow() {
    renderQueued = false;
    const { cssW, cssH, bufW, bufH } = computePreviewSize();

    if (previewCanvas.width !== bufW || previewCanvas.height !== bufH) {
      previewCanvas.width = bufW;
      previewCanvas.height = bufH;
    }
    previewCanvas.style.width = `${cssW}px`;
    previewCanvas.style.height = `${cssH}px`;

    workCanvas.width = bufW;
    workCanvas.height = bufH;

    drawTransformedPhoto(workCtx, bufW, bufH);
    if (state.image && !state.comparing) {
      applyColorCorrection(workCtx, bufW, bufH, state.color);
    }

    previewCtx.clearRect(0, 0, bufW, bufH);
    previewCtx.drawImage(workCanvas, 0, 0);

    if (state.image) {
      drawHistogram(workCtx, bufW, bufH);
      drawAlignmentGuides(previewCtx, bufW, bufH);
    } else {
      histCtx.clearRect(0, 0, histCanvas.width, histCanvas.height);
    }

    $("compareBadge").hidden = !state.comparing;
    scheduleFileSizeEstimate();
  }

  function requestRender() {
    if (!renderQueued) {
      renderQueued = true;
      requestAnimationFrame(renderPreviewNow);
    }
  }

  // ---------------------------------------------------------------------------
  // Auto Color Correction Algorithms
  // ---------------------------------------------------------------------------
  function getUneditedFramedPixels() {
    if (!state.image) return null;
    const sampleW = 240;
    const { width, height } = getOutputPixels();
    const sampleH = Math.max(40, Math.round((sampleW * height) / width));
    const c = document.createElement("canvas");
    c.width = sampleW;
    c.height = sampleH;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    drawTransformedPhoto(ctx, sampleW, sampleH);
    return ctx.getImageData(0, 0, sampleW, sampleH).data;
  }

  function runAutoWhiteBalance() {
    const data = getUneditedFramedPixels();
    if (!data) return;
    let rSum = 0, gSum = 0, bSum = 0, count = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      // Exclude clipped highlights & crushed shadows
      if (r > 15 && g > 15 && b > 15 && r < 245 && g < 245 && b < 245) {
        rSum += r;
        gSum += g;
        bSum += b;
        count++;
      }
    }
    if (count < 20) return;
    const rAvg = rSum / count;
    const gAvg = gSum / count;
    const bAvg = bSum / count;
    const gray = (rAvg + gAvg + bAvg) / 3;

    // Gentle 65% strength Gray-World adaptation to keep natural skin tones
    const strength = 0.65;
    const rRatio = 1 + (gray / rAvg - 1) * strength;
    const gRatio = 1 + (gray / gAvg - 1) * strength;
    const bRatio = 1 + (gray / bAvg - 1) * strength;

    state.color.temp = 0;
    state.color.tint = 0;
    state.color.redGain = Math.round(Math.max(70, Math.min(130, rRatio * 100)));
    state.color.greenGain = Math.round(Math.max(70, Math.min(130, gRatio * 100)));
    state.color.blueGain = Math.round(Math.max(70, Math.min(130, bRatio * 100)));
    syncColorUI();
    requestRender();
    showToast("Auto White Balance applied");
  }

  function runAutoLevels() {
    const data = getUneditedFramedPixels();
    if (!data) return;
    const lumBins = new Uint32Array(256);
    const total = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      const l = Math.round(0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]);
      lumBins[clamp255(l)]++;
    }

    const lowTarget = total * 0.01;
    const highTarget = total * 0.99;
    let acc = 0, pLow = 0, pHigh = 255;
    for (let i = 0; i < 256; i++) {
      acc += lumBins[i];
      if (acc >= lowTarget) { pLow = i; break; }
    }
    acc = 0;
    for (let i = 0; i < 256; i++) {
      acc += lumBins[i];
      if (acc >= highTarget) { pHigh = i; break; }
    }

    const span = Math.max(40, pHigh - pLow);
    const mid = (pLow + pHigh) / 2;
    const contrastBoost = Math.round(Math.max(-20, Math.min(40, ((235 / span) - 1) * 42)));
    const brightShift = Math.round(Math.max(-35, Math.min(35, (132 - mid) * 0.45)));

    state.color.brightness = brightShift;
    state.color.contrast = contrastBoost;
    syncColorUI();
    requestRender();
    showToast("Auto Levels applied");
  }

  function runAutoEnhance() {
    if (!state.image) return;
    state.color = { ...DEFAULT_COLOR };
    runAutoWhiteBalance();
    runAutoLevels();
    state.color.vibrance = 10;
    state.color.sharpness = 15;
    state.color.shadows = 12;
    syncColorUI();
    requestRender();
    showToast("Auto Enhance applied");
  }

  // ---------------------------------------------------------------------------
  // Full-Resolution Export & Print Sheet Builder
  // ---------------------------------------------------------------------------
  function renderFullResSingle() {
    const { width, height, dpi } = getOutputPixels();
    const outCanvas = document.createElement("canvas");
    outCanvas.width = width;
    outCanvas.height = height;
    const ctx = outCanvas.getContext("2d", { willReadFrequently: true });
    drawTransformedPhoto(ctx, width, height);
    applyColorCorrection(ctx, width, height, state.color);
    return { canvas: outCanvas, dpi };
  }

  function renderExportCanvas() {
    return renderFullResSingle();
  }

  async function encodeExportBytes() {
    const { canvas, dpi } = renderExportCanvas();
    const mime = state.exportFormat;
    const quality = state.quality / 100;

    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, mime, mime === "image/png" ? undefined : quality)
    );
    const arr = new Uint8Array(await blob.arrayBuffer());

    let finalBytes = arr;
    if (mime === "image/jpeg") {
      finalBytes = setJpegDpi(arr, dpi);
    } else if (mime === "image/png") {
      finalBytes = setPngDpi(arr, dpi);
    }
    return {
      bytes: finalBytes,
      mime,
      width: canvas.width,
      height: canvas.height,
      dpi,
    };
  }

  function bytesToBase64(uint8) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < uint8.length; i += chunk) {
      binary += String.fromCharCode.apply(null, uint8.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function scheduleFileSizeEstimate() {
    clearTimeout(sizeEstimateTimer);
    if (!state.image) {
      $("specFileSize").textContent = "~— KB";
      return;
    }
    sizeEstimateTimer = setTimeout(async () => {
      try {
        const { bytes } = await encodeExportBytes();
        const kb = bytes.length / 1024;
        $("specFileSize").textContent = kb >= 1024
          ? `~${(kb / 1024).toFixed(2)} MB`
          : `~${Math.round(kb)} KB`;
      } catch {
        $("specFileSize").textContent = "~— KB";
      }
    }, 320);
  }

  async function saveToWorkspaceFolder() {
    if (!state.image) {
      showToast("Load a photo first", "error");
      return;
    }
    const btn = $("saveFolderBtn");
    btn.disabled = true;
    btn.textContent = "Saving…";
    try {
      const { bytes, width, height, dpi } = await encodeExportBytes();
      const filename = $("exportFilename").value.trim() || buildSuggestedFilename();
      const resp = await fetch("/api/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename,
          dataBase64: bytesToBase64(bytes),
          overwrite: false,
        }),
      });
      const result = await resp.json();
      if (!resp.ok || !result.ok) {
        throw new Error(result.error || "Save failed");
      }
      const kb = Math.round(result.size / 1024);
      const savedLabel = result.relativePath || result.filename;
      showToast(`Saved ${savedLabel} (${width}×${height}px @ ${dpi} DPI, ${kb} KB)`, "success");
      populateWorkspaceLists(result.photos, result.exports, state.sourceName);
    } catch (err) {
      showToast(`Save error: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Save Photo";
    }
  }

  async function downloadToBrowser() {
    if (!state.image) {
      showToast("Load a photo first", "error");
      return;
    }
    try {
      const { bytes, mime } = await encodeExportBytes();
      const filename = $("exportFilename").value.trim() || buildSuggestedFilename();
      const blob = new Blob([bytes], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast(`Downloaded ${filename}`, "success");
    } catch (err) {
      showToast(`Download error: ${err.message}`, "error");
    }
  }

  // ---------------------------------------------------------------------------
  // Image Loading & Workspace Files
  // ---------------------------------------------------------------------------
  function loadImageFromUrl(url, displayName) {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      state.image = img;
      state.sourceName = displayName;
      state.customFilename = false;
      resetTransform(false);
      $("emptyState").hidden = true;
      $("sourceMeta").textContent = `${displayName} · ${img.naturalWidth} × ${img.naturalHeight} px`;
      updateSpecDisplay();
      requestRender();
    };
    img.onerror = () => {
      showToast(`Could not load ${displayName}`, "error");
    };
    img.src = url;
  }

  async function loadImageFromFile(file) {
    if (!file) return;
    const isHeic = /\.(heic|heif)$/i.test(file.name);
    if (!isHeic && file.type && !file.type.startsWith("image/")) {
      showToast("Please select a valid image file", "error");
      return;
    }

    const tryServerConvert = async () => {
      try {
        showToast(`Converting ${file.name}…`);
        const resp = await fetch("/api/convert", {
          method: "POST",
          body: await file.arrayBuffer(),
        });
        if (!resp.ok) {
          let errMsg = `Could not load ${file.name}`;
          try {
            const errJson = await resp.json();
            if (errJson.error) errMsg = errJson.error;
          } catch {}
          throw new Error(errMsg);
        }
        const blob = await resp.blob();
        loadImageFromUrl(URL.createObjectURL(blob), file.name);
      } catch (err) {
        showToast(err.message || `Could not load ${file.name}`, "error");
      }
    };

    if (isHeic) {
      await tryServerConvert();
      return;
    }

    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      state.image = img;
      state.sourceName = file.name;
      state.customFilename = false;
      resetTransform(false);
      $("emptyState").hidden = true;
      $("sourceMeta").textContent = `${file.name} · ${img.naturalWidth} × ${img.naturalHeight} px`;
      updateSpecDisplay();
      requestRender();
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      tryServerConvert();
    };
    img.src = url;
  }

  let examplePhotoUrl = "/static/example_photo.jpg";

  function populateWorkspaceLists(photos, exportsList, selectedName) {
    const sel = $("workspaceSelect");
    const photoFiles = photos || [];
    sel.innerHTML = "";
    if (photoFiles.length === 0) {
      sel.hidden = true;
    } else {
      sel.hidden = false;
      photoFiles.forEach((f) => {
        const opt = document.createElement("option");
        opt.value = f.url;
        opt.textContent = f.name;
        if (selectedName && f.name === selectedName) {
          opt.selected = true;
        }
        sel.appendChild(opt);
      });
    }

    // Populate tray import selector with exports/ (first) + photos/
    const combined = [...(exportsList || []), ...photoFiles];
    populateFolderPhotoSelect(combined);
  }

  async function initWorkspaceFiles() {
    try {
      const resp = await fetch("/api/files");
      const data = await resp.json();
      if (data.exampleUrl) examplePhotoUrl = data.exampleUrl;
      const photos = data.photos || [];
      const exportsList = data.exports || [];
      populateWorkspaceLists(photos, exportsList, "");

      // Auto-load only if user placed source photos in photos/ folder;
      // otherwise show the clean first-run dropzone with Open Photo & Try Example Photo!
      if (photos.length > 0) {
        populateWorkspaceLists(photos, exportsList, photos[0].name);
        loadImageFromUrl(photos[0].url, photos[0].name);
      }
    } catch {
      populateWorkspaceLists([], [], "");
    }
  }

  // ---------------------------------------------------------------------------
  // UI Sync & Helpers
  // ---------------------------------------------------------------------------
  function showToast(msg, type = "") {
    const el = $("toast");
    el.textContent = msg;
    el.className = `toast ${type}`.trim();
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 3400);
  }

  function resetTransform(rerender = true) {
    state.zoom = 100;
    state.panX = 0;
    state.panY = 0;
    state.straighten = 0;
    state.rotation90 = 0;
    state.flipH = false;
    state.flipV = false;
    $("zoomSlider").value = "100";
    $("zoomVal").textContent = "100%";
    $("straightenSlider").value = "0";
    $("straightenVal").textContent = "0.0°";
    if (rerender) requestRender();
  }

  function fitInsideFrame() {
    if (!state.image) return;
    const { width: fW, height: fH } = getOutputPixels();
    const src = getEffectiveSourceDims();
    const coverScale = Math.max(fW / src.w, fH / src.h);
    const containScale = Math.min(fW / src.w, fH / src.h);
    const pct = Math.max(10, Math.min(400, Math.round((containScale / coverScale) * 100)));
    state.zoom = pct;
    state.panX = 0;
    state.panY = 0;
    $("zoomSlider").value = String(pct);
    $("zoomVal").textContent = `${pct}%`;
    requestRender();
  }

  function syncColorUI() {
    const c = state.color;
    $("exposureSlider").value = String(c.exposure);
    $("exposureVal").textContent = `${c.exposure >= 0 ? "+" : ""}${c.exposure.toFixed(2)} EV`;
    $("brightnessSlider").value = String(c.brightness);
    $("brightnessVal").textContent = String(c.brightness);
    $("contrastSlider").value = String(c.contrast);
    $("contrastVal").textContent = String(c.contrast);
    $("highlightsSlider").value = String(c.highlights);
    $("highlightsVal").textContent = String(c.highlights);
    $("shadowsSlider").value = String(c.shadows);
    $("shadowsVal").textContent = String(c.shadows);
    $("gammaSlider").value = String(c.gamma);
    $("gammaVal").textContent = c.gamma.toFixed(2);
    $("tempSlider").value = String(c.temp);
    $("tempVal").textContent = String(c.temp);
    $("tintSlider").value = String(c.tint);
    $("tintVal").textContent = String(c.tint);
    $("saturationSlider").value = String(c.saturation);
    $("saturationVal").textContent = String(c.saturation);
    $("vibranceSlider").value = String(c.vibrance);
    $("vibranceVal").textContent = String(c.vibrance);
    $("hueSlider").value = String(c.hue);
    $("hueVal").textContent = `${c.hue}°`;
    $("redGainSlider").value = String(c.redGain);
    $("redGainVal").textContent = `${c.redGain}%`;
    $("greenGainSlider").value = String(c.greenGain);
    $("greenGainVal").textContent = `${c.greenGain}%`;
    $("blueGainSlider").value = String(c.blueGain);
    $("blueGainVal").textContent = `${c.blueGain}%`;
    $("sharpnessSlider").value = String(c.sharpness);
    $("sharpnessVal").textContent = String(c.sharpness);
    $("softenSlider").value = String(c.soften);
    $("softenVal").textContent = String(c.soften);

    document.querySelectorAll("#colorPresets .pill-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.look === c.look);
    });
  }

  // ---------------------------------------------------------------------------
  // Event Wiring
  // ---------------------------------------------------------------------------
  function bindSlider(id, onChange) {
    const el = $(id);
    el.addEventListener("input", () => {
      onChange(parseFloat(el.value));
      requestRender();
    });
    el.addEventListener("dblclick", () => {
      const def = el.dataset.default;
      if (def !== undefined) {
        el.value = def;
        onChange(parseFloat(def));
        requestRender();
      }
    });
  }

  function wireEvents() {
    // Workspace dropdown & file upload
    $("workspaceSelect").addEventListener("change", (e) => {
      const url = e.target.value;
      const name = e.target.options[e.target.selectedIndex]?.textContent || "photo";
      if (url) loadImageFromUrl(url, name);
    });

    $("fileInput").addEventListener("change", (e) => {
      if (e.target.files && e.target.files[0]) {
        loadImageFromFile(e.target.files[0]);
        e.target.value = "";
      }
    });

    const loadExample = () => loadImageFromUrl(examplePhotoUrl, "example_photo.jpg");
    $("loadExampleBtn").addEventListener("click", loadExample);
    $("loadExampleTopBtn").addEventListener("click", loadExample);

    // Drag & Drop photo onto stage
    const stage = $("stageArea");
    const dropOverlay = $("dropOverlay");
    ["dragenter", "dragover"].forEach((evt) => {
      stage.addEventListener(evt, (e) => {
        e.preventDefault();
        dropOverlay.hidden = false;
      });
    });
    ["dragleave", "drop"].forEach((evt) => {
      stage.addEventListener(evt, (e) => {
        e.preventDefault();
        if (evt === "drop" || !stage.contains(e.relatedTarget)) {
          dropOverlay.hidden = true;
        }
      });
    });
    stage.addEventListener("drop", (e) => {
      const file = e.dataTransfer?.files?.[0];
      if (file) loadImageFromFile(file);
    });

    // Frame Presets
    $("framePresets").addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      state.frameWidth = parseFloat(chip.dataset.w);
      state.frameHeight = parseFloat(chip.dataset.h);
      state.frameUnit = chip.dataset.unit;
      $("frameWidth").value = String(state.frameWidth);
      $("frameHeight").value = String(state.frameHeight);
      $("frameUnit").value = state.frameUnit;
      document.querySelectorAll("#framePresets .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      updateSpecDisplay();
      requestRender();
    });

    // Custom Frame Inputs
    const onCustomFrameChange = () => {
      state.frameWidth = Math.max(1, parseFloat($("frameWidth").value) || 35);
      state.frameHeight = Math.max(1, parseFloat($("frameHeight").value) || 35);
      state.frameUnit = $("frameUnit").value;
      document.querySelectorAll("#framePresets .chip").forEach((c) => {
        const match =
          parseFloat(c.dataset.w) === state.frameWidth &&
          parseFloat(c.dataset.h) === state.frameHeight &&
          c.dataset.unit === state.frameUnit;
        c.classList.toggle("active", match);
      });
      updateSpecDisplay();
      requestRender();
    };
    $("frameWidth").addEventListener("input", onCustomFrameChange);
    $("frameHeight").addEventListener("input", onCustomFrameChange);
    $("frameUnit").addEventListener("change", onCustomFrameChange);

    $("swapDimsBtn").addEventListener("click", () => {
      const tmp = state.frameWidth;
      state.frameWidth = state.frameHeight;
      state.frameHeight = tmp;
      $("frameWidth").value = String(state.frameWidth);
      $("frameHeight").value = String(state.frameHeight);
      onCustomFrameChange();
    });

    // DPI Controls
    $("dpiSelect").addEventListener("change", (e) => {
      const val = e.target.value;
      const customEl = $("customDpi");
      if (val === "custom") {
        customEl.hidden = false;
        state.dpi = parseInt(customEl.value, 10) || 300;
      } else {
        customEl.hidden = true;
        state.dpi = parseInt(val, 10);
      }
      updateSpecDisplay();
      requestRender();
    });
    $("customDpi").addEventListener("input", (e) => {
      state.dpi = Math.max(72, Math.min(1200, parseInt(e.target.value, 10) || 300));
      updateSpecDisplay();
      requestRender();
    });

    // Transform Controls
    bindSlider("zoomSlider", (v) => {
      state.zoom = v;
      $("zoomVal").textContent = `${Math.round(v)}%`;
    });
    bindSlider("straightenSlider", (v) => {
      state.straighten = v;
      $("straightenVal").textContent = `${v.toFixed(1)}°`;
    });

    $("fitFillBtn").addEventListener("click", () => {
      state.zoom = 100;
      state.panX = 0;
      state.panY = 0;
      $("zoomSlider").value = "100";
      $("zoomVal").textContent = "100%";
      requestRender();
    });
    $("fitContainBtn").addEventListener("click", fitInsideFrame);
    $("centerBtn").addEventListener("click", () => {
      state.panX = 0;
      state.panY = 0;
      requestRender();
    });
    $("resetTransformBtn").addEventListener("click", () => resetTransform(true));
    $("rotLeftBtn").addEventListener("click", () => {
      state.rotation90 = (state.rotation90 + 270) % 360;
      requestRender();
    });
    $("rotRightBtn").addEventListener("click", () => {
      state.rotation90 = (state.rotation90 + 90) % 360;
      requestRender();
    });
    $("flipHBtn").addEventListener("click", () => {
      state.flipH = !state.flipH;
      requestRender();
    });
    $("flipVBtn").addEventListener("click", () => {
      state.flipV = !state.flipV;
      requestRender();
    });

    // Background Fill Swatches
    document.querySelectorAll(".swatch[data-bg]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.bgColor = btn.dataset.bg;
        $("bgColorPicker").value = state.bgColor;
        document.querySelectorAll(".swatch").forEach((s) => s.classList.remove("active"));
        btn.classList.add("active");
        requestRender();
      });
    });
    $("bgColorPicker").addEventListener("input", (e) => {
      state.bgColor = e.target.value;
      document.querySelectorAll(".swatch").forEach((s) => s.classList.remove("active"));
      requestRender();
    });

    // Guides
    $("guidePassport").addEventListener("change", (e) => {
      state.guidePassport = e.target.checked;
      requestRender();
    });
    $("guideGrid").addEventListener("change", (e) => {
      state.guideGrid = e.target.checked;
      requestRender();
    });

    // Canvas Interactive Pan & Scroll-Zoom
    previewCanvas.addEventListener("pointerdown", (e) => {
      if (!state.image) return;
      state.dragging = true;
      state.dragStartX = e.clientX;
      state.dragStartY = e.clientY;
      state.dragStartPanX = state.panX;
      state.dragStartPanY = state.panY;
      previewCanvas.setPointerCapture(e.pointerId);
    });
    previewCanvas.addEventListener("pointermove", (e) => {
      if (!state.dragging) return;
      const rect = previewCanvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      state.panX = state.dragStartPanX + (e.clientX - state.dragStartX) / rect.width;
      state.panY = state.dragStartPanY + (e.clientY - state.dragStartY) / rect.height;
      requestRender();
    });
    const endDrag = () => { state.dragging = false; };
    previewCanvas.addEventListener("pointerup", endDrag);
    previewCanvas.addEventListener("pointercancel", endDrag);

    previewCanvas.addEventListener("wheel", (e) => {
      if (!state.image) return;
      e.preventDefault();
      const delta = -Math.sign(e.deltaY) * 5;
      state.zoom = Math.max(10, Math.min(400, state.zoom + delta));
      $("zoomSlider").value = String(Math.round(state.zoom));
      $("zoomVal").textContent = `${Math.round(state.zoom)}%`;
      requestRender();
    }, { passive: false });

    // Color Sliders
    bindSlider("exposureSlider", (v) => {
      state.color.exposure = v;
      $("exposureVal").textContent = `${v >= 0 ? "+" : ""}${v.toFixed(2)} EV`;
    });
    bindSlider("brightnessSlider", (v) => {
      state.color.brightness = v;
      $("brightnessVal").textContent = String(v);
    });
    bindSlider("contrastSlider", (v) => {
      state.color.contrast = v;
      $("contrastVal").textContent = String(v);
    });
    bindSlider("highlightsSlider", (v) => {
      state.color.highlights = v;
      $("highlightsVal").textContent = String(v);
    });
    bindSlider("shadowsSlider", (v) => {
      state.color.shadows = v;
      $("shadowsVal").textContent = String(v);
    });
    bindSlider("gammaSlider", (v) => {
      state.color.gamma = v;
      $("gammaVal").textContent = v.toFixed(2);
    });
    bindSlider("tempSlider", (v) => {
      state.color.temp = v;
      $("tempVal").textContent = String(v);
    });
    bindSlider("tintSlider", (v) => {
      state.color.tint = v;
      $("tintVal").textContent = String(v);
    });
    bindSlider("saturationSlider", (v) => {
      state.color.saturation = v;
      $("saturationVal").textContent = String(v);
    });
    bindSlider("vibranceSlider", (v) => {
      state.color.vibrance = v;
      $("vibranceVal").textContent = String(v);
    });
    bindSlider("hueSlider", (v) => {
      state.color.hue = v;
      $("hueVal").textContent = `${v}°`;
    });
    bindSlider("redGainSlider", (v) => {
      state.color.redGain = v;
      $("redGainVal").textContent = `${v}%`;
    });
    bindSlider("greenGainSlider", (v) => {
      state.color.greenGain = v;
      $("greenGainVal").textContent = `${v}%`;
    });
    bindSlider("blueGainSlider", (v) => {
      state.color.blueGain = v;
      $("blueGainVal").textContent = `${v}%`;
    });
    bindSlider("sharpnessSlider", (v) => {
      state.color.sharpness = v;
      $("sharpnessVal").textContent = String(v);
    });
    bindSlider("softenSlider", (v) => {
      state.color.soften = v;
      $("softenVal").textContent = String(v);
    });

    // Auto & Color Presets
    $("autoEnhanceBtn").addEventListener("click", runAutoEnhance);
    $("autoWbBtn").addEventListener("click", runAutoWhiteBalance);
    $("autoLevelsBtn").addEventListener("click", runAutoLevels);
    $("resetColorBtn").addEventListener("click", () => {
      state.color = { ...DEFAULT_COLOR };
      syncColorUI();
      requestRender();
    });

    $("colorPresets").addEventListener("click", (e) => {
      const btn = e.target.closest(".pill-btn");
      if (!btn) return;
      const look = btn.dataset.look;
      state.color = { ...DEFAULT_COLOR, look };
      if (look === "passport") {
        state.color.exposure = 0.1;
        state.color.contrast = 10;
        state.color.shadows = 14;
        state.color.highlights = -8;
        state.color.sharpness = 18;
      } else if (look === "vivid") {
        state.color.contrast = 14;
        state.color.vibrance = 28;
        state.color.saturation = 10;
        state.color.sharpness = 12;
      } else if (look === "warm") {
        state.color.temp = 20;
        state.color.vibrance = 8;
      } else if (look === "cool") {
        state.color.temp = -20;
        state.color.contrast = 6;
      } else if (look === "bw") {
        state.color.contrast = 15;
      }
      syncColorUI();
      requestRender();
    });

    // Export Controls
    $("exportFormat").addEventListener("change", (e) => {
      state.exportFormat = e.target.value;
      $("qualityGroup").hidden = state.exportFormat === "image/png";
      updateSpecDisplay();
      scheduleFileSizeEstimate();
    });
    bindSlider("qualitySlider", (v) => {
      state.quality = v;
      $("qualityVal").textContent = `${v}%`;
      scheduleFileSizeEstimate();
    });
    $("exportFilename").addEventListener("input", () => {
      state.customFilename = true;
    });

    $("saveFolderBtn").addEventListener("click", saveToWorkspaceFolder);
    $("downloadBtn").addEventListener("click", downloadToBrowser);

    // Compare Hold Button & Keyboard Shortcuts
    const compareBtn = $("compareBtn");
    const startCompare = () => {
      if (!state.image) return;
      state.comparing = true;
      compareBtn.classList.add("active");
      requestRender();
    };
    const endCompare = () => {
      if (!state.comparing) return;
      state.comparing = false;
      compareBtn.classList.remove("active");
      requestRender();
    };
    compareBtn.addEventListener("pointerdown", startCompare);
    window.addEventListener("pointerup", endCompare);
    window.addEventListener("pointercancel", endCompare);

    window.addEventListener("keydown", (e) => {
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;

      if (e.code === "Space" && !e.repeat && sheet.activeTab === "edit") {
        e.preventDefault();
        startCompare();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (sheet.activeTab === "sheet") {
          saveSheetToFolder();
        } else {
          saveToWorkspaceFolder();
        }
      }
    });
    window.addEventListener("keyup", (e) => {
      if (e.code === "Space") endCompare();
    });

    window.addEventListener("resize", () => {
      if (sheet.activeTab === "sheet") {
        renderSheetPreview();
      } else {
        requestRender();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // PRINT SHEET COMPOSER ENGINE (No Typst / Zero External Dependencies)
  // ---------------------------------------------------------------------------
  const sheetCanvas = $("sheetCanvas");
  const sheetCtx = sheetCanvas.getContext("2d");

  const sheet = {
    activeTab: "edit",
    paperWmm: 152.4, // 6 in
    paperHmm: 101.6, // 4 in
    paperUnit: "mm",
    paperLabel: "4x6in",
    dpi: 300,
    algo: "guillotine", // "guillotine" | "bfdh" | "maxrects"
    allowRotate: true,
    marginMm: 5,
    gapMm: 5,
    cutMarks: true,
    dashedGuide: false,
    showLegend: true,
    markLenMm: 3,
    markGapMm: 0.6,
    exportFormat: "image/jpeg",
    customFilename: false,
    tray: [],       // { id, name, wMm, hMm, qty, canvas, thumbUrl }
    placements: [], // { uid, itemId, name, wMm, hMm, xMm, yMm, canvas }
    overflowCount: 0,
    nextId: 1,
    dragUid: null,
    dragOffXmm: 0,
    dragOffYmm: 0,
    manualLayout: false,
  };

  function setActiveTab(tab) {
    sheet.activeTab = tab;
    const isEdit = tab === "edit";
    $("editorView").hidden = !isEdit;
    $("sheetView").hidden = isEdit;
    $("tabEditBtn").classList.toggle("active", isEdit);
    $("tabEditBtn").setAttribute("aria-selected", String(isEdit));
    $("tabSheetBtn").classList.toggle("active", !isEdit);
    $("tabSheetBtn").setAttribute("aria-selected", String(!isEdit));

    document.querySelectorAll(".editor-only").forEach((el) => { el.hidden = !isEdit; });
    document.querySelectorAll(".sheet-only").forEach((el) => { el.hidden = isEdit; });

    if (isEdit) {
      requestRender();
    } else {
      updateSheetSpec();
      renderSheetPreview();
    }
  }

  function updateSheetBadge() {
    const onSheet = sheet.tray.reduce((sum, item) => sum + item.qty, 0);
    $("sheetCountBadge").textContent = String(onSheet);
    const trayCountEl = $("trayCountBadge");
    if (trayCountEl) trayCountEl.textContent = String(sheet.tray.length);
  }

  function buildSuggestedSheetFilename() {
    const extMap = {
      "image/jpeg": "jpg",
      "image/png": "png",
      "application/pdf": "pdf",
    };
    const ext = extMap[sheet.exportFormat] || "jpg";
    return `print_sheet_${sheet.paperLabel}_${sheet.dpi}dpi.${ext}`;
  }

  function updateSheetSpec() {
    const pxW = Math.round((sheet.paperWmm / 25.4) * sheet.dpi);
    const pxH = Math.round((sheet.paperHmm / 25.4) * sheet.dpi);
    const inW = (sheet.paperWmm / 25.4).toFixed(1).replace(/\.0$/, "");
    const inH = (sheet.paperHmm / 25.4).toFixed(1).replace(/\.0$/, "");
    $("sheetSpecPhysical").textContent = `${inW} × ${inH} in (${formatNumber(sheet.paperWmm)} × ${formatNumber(sheet.paperHmm)} mm)`;
    $("sheetSpecPixels").textContent = `${pxW} × ${pxH} px`;
    $("sheetSpecDpi").textContent = `${sheet.dpi} DPI`;
    if (!sheet.customFilename) {
      $("sheetFilename").value = buildSuggestedSheetFilename();
    }
  }

  function syncPaperInputs() {
    if (sheet.paperUnit === "in") {
      $("paperWidth").value = Number((sheet.paperWmm / 25.4).toFixed(2));
      $("paperHeight").value = Number((sheet.paperHmm / 25.4).toFixed(2));
    } else {
      $("paperWidth").value = Number(sheet.paperWmm.toFixed(1));
      $("paperHeight").value = Number(sheet.paperHmm.toFixed(1));
    }
  }

  async function persistTrayCanvas(canvas, name, wMm, hMm, initialQty = 1) {
    const dataUrl = canvas.toDataURL("image/jpeg", 0.96);
    let persistedId = `mem_${sheet.nextId++}`;
    let thumbUrl = dataUrl;
    try {
      const resp = await fetch("/api/tray/add", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, wMm, hMm, dataBase64: dataUrl }),
      });
      const res = await resp.json();
      if (resp.ok && res.ok && res.item) {
        persistedId = res.item.id;
        thumbUrl = res.item.url;
      }
    } catch {
      // Fall back gracefully to in-memory tray item if server unavailable
    }

    sheet.tray.push({
      id: persistedId,
      name,
      wMm,
      hMm,
      qty: initialQty,
      canvas,
      thumbUrl,
    });

    sheet.manualLayout = false;
    autoLayoutSheet();
    renderTrayList();
    updateSheetBadge();
    renderSheetPreview();
  }

  async function loadPersistedTray() {
    try {
      const resp = await fetch("/api/tray");
      if (!resp.ok) return;
      const data = await resp.json();
      const items = data.items || [];
      for (const it of items) {
        await new Promise((resolve) => {
          const img = new Image();
          img.crossOrigin = "anonymous";
          img.onload = () => {
            const c = document.createElement("canvas");
            c.width = img.naturalWidth;
            c.height = img.naturalHeight;
            c.getContext("2d").drawImage(img, 0, 0);
            sheet.tray.push({
              id: it.id,
              name: it.name,
              wMm: Number(it.wMm) || 51,
              hMm: Number(it.hMm) || 51,
              qty: 0, // Loaded into tray; user picks copies with +/-
              canvas: c,
              thumbUrl: it.url,
            });
            resolve();
          };
          img.onerror = resolve;
          img.src = it.url;
        });
      }
      autoLayoutSheet();
      renderTrayList();
      updateSheetBadge();
      renderSheetPreview();
    } catch {
      // Ignore if tray API is unavailable
    }
  }

  async function addCurrentPhotoToSheet(qty = 1) {
    if (!state.image) {
      showToast("Load a photo in the editor first", "error");
      return;
    }
    const { canvas } = renderFullResSingle();
    const wMm = Number(toMm(state.frameWidth, state.frameUnit, state.dpi).toFixed(2));
    const hMm = Number(toMm(state.frameHeight, state.frameUnit, state.dpi).toFixed(2));
    const dimLabel = `${formatNumber(wMm)}×${formatNumber(hMm)}mm`;
    const baseName = state.sourceName.replace(/\.[^.]+$/, "") || "photo";

    await persistTrayCanvas(canvas, `${baseName} (${dimLabel})`, wMm, hMm, qty);
    showToast(`Saved ${dimLabel} cutout to Photo Tray`, "success");
  }

  function populateFolderPhotoSelect(files) {
    const sel = $("folderPhotoSelect");
    const wrap = $("trayImportWrap");
    if (!sel) return;
    sel.innerHTML = "";
    if (!files || files.length === 0) {
      if (wrap) wrap.hidden = true;
      return;
    }
    if (wrap) wrap.hidden = false;
    files.forEach((f) => {
      const opt = document.createElement("option");
      opt.value = f.url;
      opt.textContent = f.name;
      sel.appendChild(opt);
    });
    detectDimsFromFilename(sel.options[sel.selectedIndex]?.textContent || "");
  }

  function detectDimsFromFilename(name) {
    const m = name.match(/(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)mm/i);
    if (m) {
      $("folderPhotoW").value = m[1];
      $("folderPhotoH").value = m[2];
    }
  }

  function addSavedFolderPhotoToSheet() {
    const sel = $("folderPhotoSelect");
    const url = sel.value;
    const name = sel.options[sel.selectedIndex]?.textContent || "photo";
    if (!url) {
      showToast("No workspace image selected", "error");
      return;
    }
    const wMm = Math.max(5, parseFloat($("folderPhotoW").value) || 51);
    const hMm = Math.max(5, parseFloat($("folderPhotoH").value) || 51);

    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = async () => {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext("2d").drawImage(img, 0, 0);

      await persistTrayCanvas(c, name, wMm, hMm, 1);
      showToast(`Imported ${formatNumber(wMm)}×${formatNumber(hMm)}mm into Photo Tray`, "success");
    };
    img.onerror = () => showToast(`Could not load ${name}`, "error");
    img.src = url;
  }

  function packGuillotine(instances, usableW, usableH, gap, allowRotate) {
    // Expand bin by +gap so each item reserves (w + gap) x (h + gap)
    const freeRects = [{ x: 0, y: 0, w: usableW + gap, h: usableH + gap }];
    const placed = [];
    let overflow = 0;

    for (const inst of instances) {
      const orientations = [{ w: inst.wMm, h: inst.hMm, rotated: false }];
      if (allowRotate && Math.abs(inst.wMm - inst.hMm) > 0.01) {
        orientations.push({ w: inst.hMm, h: inst.wMm, rotated: true });
      }

      let bestIdx = -1;
      let bestScore = Infinity;
      let bestOrient = null;

      for (let i = 0; i < freeRects.length; i++) {
        const r = freeRects[i];
        for (const o of orientations) {
          const rw = o.w + gap;
          const rh = o.h + gap;
          if (rw <= r.w + 1e-6 && rh <= r.h + 1e-6) {
            // Best Short Side Fit (with slight preference for unrotated on ties)
            const shortLeft = Math.min(r.w - rw, r.h - rh);
            const score = shortLeft * 1000 + (o.rotated ? 1 : 0);
            if (score < bestScore) {
              bestScore = score;
              bestIdx = i;
              bestOrient = o;
            }
          }
        }
      }

      if (bestIdx === -1) {
        overflow++;
        continue;
      }

      const r = freeRects.splice(bestIdx, 1)[0];
      const rw = bestOrient.w + gap;
      const rh = bestOrient.h + gap;
      placed.push({
        ...inst,
        wMm: bestOrient.w,
        hMm: bestOrient.h,
        rotated: bestOrient.rotated,
        xMm: r.x,
        yMm: r.y,
      });

      // Guillotine split (Shorter Axis Split Rule -> keeps larger contiguous free area)
      const remW = r.w - rw;
      const remH = r.h - rh;
      if (remW < remH) {
        // Horizontal cut first (full width bottom rect, right-side strip)
        if (remW > 0.5) freeRects.push({ x: r.x + rw, y: r.y, w: remW, h: rh });
        if (remH > 0.5) freeRects.push({ x: r.x, y: r.y + rh, w: r.w, h: remH });
      } else {
        // Vertical cut first (full height right rect, bottom strip)
        if (remH > 0.5) freeRects.push({ x: r.x, y: r.y + rh, w: rw, h: remH });
        if (remW > 0.5) freeRects.push({ x: r.x + rw, y: r.y, w: remW, h: r.h });
      }
    }

    return { placed, overflow };
  }

  function packBestFitShelf(instances, usableW, usableH, gap, allowRotate) {
    const shelves = []; // { y, height, usedW }
    let usedH = 0;
    const placed = [];
    let overflow = 0;

    for (const inst of instances) {
      const orientations = [{ w: inst.wMm, h: inst.hMm, rotated: false }];
      if (allowRotate && Math.abs(inst.wMm - inst.hMm) > 0.01) {
        orientations.push({ w: inst.hMm, h: inst.wMm, rotated: true });
      }

      // Check all existing shelves for Best-Fit remaining width
      let bestShelf = null;
      let bestOrient = null;
      let bestRemW = Infinity;

      for (const s of shelves) {
        for (const o of orientations) {
          const neededW = s.usedW === 0 ? o.w : s.usedW + gap + o.w;
          if (neededW <= usableW + 1e-6 && o.h <= s.height + 1e-6) {
            const remW = usableW - neededW;
            if (remW < bestRemW) {
              bestRemW = remW;
              bestShelf = s;
              bestOrient = o;
            }
          }
        }
      }

      if (bestShelf) {
        const x = bestShelf.usedW === 0 ? 0 : bestShelf.usedW + gap;
        placed.push({
          ...inst,
          wMm: bestOrient.w,
          hMm: bestOrient.h,
          rotated: bestOrient.rotated,
          xMm: x,
          yMm: bestShelf.y,
        });
        bestShelf.usedW = x + bestOrient.w;
        continue;
      }

      // Otherwise open a new shelf (prefer shortest height orientation that fits)
      let chosen = null;
      for (const o of orientations) {
        const nextY = shelves.length === 0 ? 0 : usedH + gap;
        if (o.w <= usableW + 1e-6 && nextY + o.h <= usableH + 1e-6) {
          if (!chosen || o.h < chosen.h) chosen = o;
        }
      }

      if (!chosen) {
        overflow++;
        continue;
      }

      const newY = shelves.length === 0 ? 0 : usedH + gap;
      const newShelf = { y: newY, height: chosen.h, usedW: chosen.w };
      shelves.push(newShelf);
      usedH = newY + chosen.h;
      placed.push({
        ...inst,
        wMm: chosen.w,
        hMm: chosen.h,
        rotated: chosen.rotated,
        xMm: 0,
        yMm: newY,
      });
    }

    return { placed, overflow };
  }

  function packMaxRects(instances, usableW, usableH, gap, allowRotate) {
    let freeRects = [{ x: 0, y: 0, w: usableW + gap, h: usableH + gap }];
    const placed = [];
    let overflow = 0;

    const rectsOverlap = (a, b) =>
      a.x < b.x + b.w - 1e-6 && a.x + a.w > b.x + 1e-6 &&
      a.y < b.y + b.h - 1e-6 && a.y + a.h > b.y + 1e-6;

    const isContained = (a, b) =>
      a.x >= b.x - 1e-6 && a.y >= b.y - 1e-6 &&
      a.x + a.w <= b.x + b.w + 1e-6 && a.y + a.h <= b.y + b.h + 1e-6;

    for (const inst of instances) {
      const orientations = [{ w: inst.wMm, h: inst.hMm, rotated: false }];
      if (allowRotate && Math.abs(inst.wMm - inst.hMm) > 0.01) {
        orientations.push({ w: inst.hMm, h: inst.wMm, rotated: true });
      }

      let bestNode = null;
      let bestShort = Infinity;
      let bestLong = Infinity;

      for (const r of freeRects) {
        for (const o of orientations) {
          const rw = o.w + gap;
          const rh = o.h + gap;
          if (rw <= r.w + 1e-6 && rh <= r.h + 1e-6) {
            const leftX = r.w - rw;
            const leftY = r.h - rh;
            const shortSide = Math.min(leftX, leftY);
            const longSide = Math.max(leftX, leftY);
            if (shortSide < bestShort - 1e-6 || (Math.abs(shortSide - bestShort) <= 1e-6 && longSide < bestLong)) {
              bestShort = shortSide;
              bestLong = longSide;
              bestNode = { x: r.x, y: r.y, w: o.w, h: o.h, rw, rh, rotated: o.rotated };
            }
          }
        }
      }

      if (!bestNode) {
        overflow++;
        continue;
      }

      placed.push({
        ...inst,
        wMm: bestNode.w,
        hMm: bestNode.h,
        rotated: bestNode.rotated,
        xMm: bestNode.x,
        yMm: bestNode.y,
      });

      const used = { x: bestNode.x, y: bestNode.y, w: bestNode.rw, h: bestNode.rh };
      const nextFree = [];
      for (const r of freeRects) {
        if (!rectsOverlap(r, used)) {
          nextFree.push(r);
          continue;
        }
        if (used.x > r.x + 1e-6) nextFree.push({ x: r.x, y: r.y, w: used.x - r.x, h: r.h });
        if (used.x + used.w < r.x + r.w - 1e-6) nextFree.push({ x: used.x + used.w, y: r.y, w: (r.x + r.w) - (used.x + used.w), h: r.h });
        if (used.y > r.y + 1e-6) nextFree.push({ x: r.x, y: r.y, w: r.w, h: used.y - r.y });
        if (used.y + used.h < r.y + r.h - 1e-6) nextFree.push({ x: r.x, y: used.y + used.h, w: r.w, h: (r.y + r.h) - (used.y + used.h) });
      }

      // Prune redundant contained free rectangles
      freeRects = nextFree.filter((a, i) => !nextFree.some((b, j) => i !== j && isContained(a, b)));
    }

    return { placed, overflow };
  }

  function autoLayoutSheet() {
    const instances = [];
    let uidCounter = 1;
    sheet.tray.forEach((item) => {
      for (let q = 0; q < item.qty; q++) {
        instances.push({
          uid: uidCounter++,
          itemId: item.id,
          name: item.name,
          wMm: item.wMm,
          hMm: item.hMm,
          canvas: item.canvas,
        });
      }
    });

    // Sort by largest side / area descending for best packing
    instances.sort((a, b) => (Math.max(b.hMm, b.wMm) - Math.max(a.hMm, a.wMm)) || ((b.wMm * b.hMm) - (a.wMm * a.hMm)));

    const margin = Math.max(0, sheet.marginMm);
    const gap = Math.max(0, sheet.gapMm);
    const usableW = Math.max(1, sheet.paperWmm - margin * 2);
    const usableH = Math.max(1, sheet.paperHmm - margin * 2);

    let result;
    if (sheet.algo === "bfdh") {
      result = packBestFitShelf(instances, usableW, usableH, gap, sheet.allowRotate);
    } else if (sheet.algo === "maxrects") {
      result = packMaxRects(instances, usableW, usableH, gap, sheet.allowRotate);
    } else {
      result = packGuillotine(instances, usableW, usableH, gap, sheet.allowRotate);
    }

    // Center the full packed bounding box on the page
    let maxX = 0;
    let maxY = 0;
    for (const p of result.placed) {
      if (p.xMm + p.wMm > maxX) maxX = p.xMm + p.wMm;
      if (p.yMm + p.hMm > maxY) maxY = p.yMm + p.hMm;
    }
    const offX = Math.max(margin, (sheet.paperWmm - maxX) / 2);
    const offY = Math.max(margin, (sheet.paperHmm - maxY) / 2);

    sheet.placements = result.placed.map((p) => ({
      ...p,
      xMm: p.xMm + offX,
      yMm: p.yMm + offY,
    }));
    sheet.overflowCount = result.overflow;
  }

  function fillSheetWithItem(itemId) {
    const item = sheet.tray.find((t) => t.id === itemId);
    if (!item) return;
    // Increment qty until overflow occurs, then step back by 1
    while (item.qty < 100) {
      item.qty++;
      autoLayoutSheet();
      if (sheet.overflowCount > 0) {
        item.qty--;
        autoLayoutSheet();
        break;
      }
    }
    sheet.manualLayout = false;
    renderTrayList();
    updateSheetBadge();
    renderSheetPreview();
  }

  function renderTrayList() {
    const list = $("trayList");
    list.innerHTML = "";
    if (sheet.tray.length === 0) {
      list.innerHTML = `<div class="tray-empty">Photo Tray is empty — click <strong>+ Save to Tray</strong> after sizing a photo, or import a saved cutout above.</div>`;
      return;
    }

    sheet.tray.forEach((item) => {
      const row = document.createElement("div");
      row.className = `tray-item${item.qty > 0 ? " on-sheet" : ""}`;
      row.innerHTML = `
        <img class="tray-thumb" src="${item.thumbUrl}" alt="" />
        <div class="tray-info">
          <strong title="${item.name}">${item.name}</strong>
          <small>${formatNumber(item.wMm)} × ${formatNumber(item.hMm)} mm</small>
        </div>
        <div class="tray-card-controls">
          <div class="tray-controls">
            <button type="button" class="qty-btn" data-act="dec" title="Decrease copies on sheet" aria-label="Decrease copies">−</button>
            <span class="qty-val" title="Copies on print sheet">${item.qty}</span>
            <button type="button" class="qty-btn" data-act="inc" title="Increase copies on sheet" aria-label="Increase copies">+</button>
          </div>
          <div class="tray-controls">
            <button type="button" class="qty-btn fill" data-act="fill" title="Fill remaining space on sheet">Fill</button>
            <button type="button" class="qty-btn del" data-act="del" title="Delete from Photo Tray" aria-label="Remove from tray">×</button>
          </div>
        </div>
      `;

      row.addEventListener("click", async (e) => {
        const btn = e.target.closest("button");
        if (!btn) return;
        const act = btn.dataset.act;
        if (act === "inc") {
          item.qty = Math.min(100, item.qty + 1);
        } else if (act === "dec") {
          item.qty = Math.max(0, item.qty - 1);
        } else if (act === "del") {
          sheet.tray = sheet.tray.filter((t) => t.id !== item.id);
          fetch("/api/tray/delete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: item.id }),
          }).catch(() => {});
        } else if (act === "fill") {
          fillSheetWithItem(item.id);
          return;
        }
        sheet.manualLayout = false;
        autoLayoutSheet();
        renderTrayList();
        updateSheetBadge();
        renderSheetPreview();
      });

      list.appendChild(row);
    });
  }

  function drawSheetToContext(ctx, canvasW, canvasH) {
    const pxPerMm = canvasW / sheet.paperWmm;

    // White paper background
    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvasW, canvasH);

    const markLen = sheet.markLenMm * pxPerMm;
    const markGap = sheet.markGapMm * pxPerMm;
    const strokeW = Math.max(0.75, 0.14 * pxPerMm); // ~0.4pt at 300dpi

    for (const p of sheet.placements) {
      const x = p.xMm * pxPerMm;
      const y = p.yMm * pxPerMm;
      const w = p.wMm * pxPerMm;
      const h = p.hMm * pxPerMm;

      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      if (p.rotated) {
        ctx.save();
        ctx.translate(x + w / 2, y + h / 2);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(p.canvas, -h / 2, -w / 2, h, w);
        ctx.restore();
      } else {
        ctx.drawImage(p.canvas, x, y, w, h);
      }

      if (sheet.dashedGuide) {
        ctx.save();
        ctx.strokeStyle = "rgba(120, 125, 135, 0.55)";
        ctx.lineWidth = Math.max(0.75, 0.12 * pxPerMm);
        ctx.setLineDash([1.6 * pxPerMm, 1.4 * pxPerMm]);
        ctx.strokeRect(x, y, w, h);
        ctx.restore();
      }

      if (sheet.cutMarks) {
        ctx.strokeStyle = "#333333";
        ctx.lineWidth = strokeW;
        ctx.beginPath();
        // Top-left
        ctx.moveTo(x - markGap - markLen, y);
        ctx.lineTo(x - markGap, y);
        ctx.moveTo(x, y - markGap - markLen);
        ctx.lineTo(x, y - markGap);
        // Top-right
        ctx.moveTo(x + w + markGap, y);
        ctx.lineTo(x + w + markGap + markLen, y);
        ctx.moveTo(x + w, y - markGap - markLen);
        ctx.lineTo(x + w, y - markGap);
        // Bottom-left
        ctx.moveTo(x - markGap - markLen, y + h);
        ctx.lineTo(x - markGap, y + h);
        ctx.moveTo(x, y + h + markGap);
        ctx.lineTo(x, y + h + markGap + markLen);
        // Bottom-right
        ctx.moveTo(x + w + markGap, y + h);
        ctx.lineTo(x + w + markGap + markLen, y + h);
        ctx.moveTo(x + w, y + h + markGap);
        ctx.lineTo(x + w, y + h + markGap + markLen);
        ctx.stroke();
      }
    }

    if (sheet.showLegend && sheet.placements.length > 0) {
      const fontSize = Math.max(8, 2.3 * pxPerMm);
      ctx.fillStyle = "#888888";
      ctx.font = `500 ${fontSize}px -apple-system, BlinkMacSystemFont, Helvetica, Arial, sans-serif`;
      const summary = `${sheet.paperLabel} (${formatNumber(sheet.paperWmm)}×${formatNumber(sheet.paperHmm)}mm) · Print at 100% / Actual Size · Cut along corner marks`;
      ctx.fillText(summary, 3.5 * pxPerMm, canvasH - 1.8 * pxPerMm);
    }

    ctx.restore();
  }

  function renderSheetPreview() {
    const wrap = $("sheetCanvasWrap");
    const maxW = Math.max(260, wrap.clientWidth - 48);
    const maxH = Math.max(220, wrap.clientHeight - 48);
    const aspect = sheet.paperWmm / sheet.paperHmm;

    let cssW = maxW;
    let cssH = cssW / aspect;
    if (cssH > maxH) {
      cssH = maxH;
      cssW = cssH * aspect;
    }

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const bufW = Math.max(100, Math.round(cssW * dpr));
    const bufH = Math.max(100, Math.round(cssH * dpr));

    if (sheetCanvas.width !== bufW || sheetCanvas.height !== bufH) {
      sheetCanvas.width = bufW;
      sheetCanvas.height = bufH;
    }
    sheetCanvas.style.width = `${Math.round(cssW)}px`;
    sheetCanvas.style.height = `${Math.round(cssH)}px`;

    drawSheetToContext(sheetCtx, bufW, bufH);

    $("sheetEmptyState").hidden = sheet.placements.length > 0;
    $("sheetOverflowBadge").hidden = sheet.overflowCount === 0;
    const overflowNote = sheet.overflowCount > 0 ? ` (${sheet.overflowCount} didn't fit)` : "";
    $("sheetStatusMeta").textContent = `${sheet.placements.length} photo${sheet.placements.length === 1 ? "" : "s"} placed${overflowNote}`;
  }

  // ---------------------------------------------------------------------------
  // Pure-JS Vector PDF 1.4 Generator (Zero External Libraries, Exact Scale)
  // ---------------------------------------------------------------------------
  async function buildPrintSheetPdfBytes() {
    const MM_TO_PT = 72 / 25.4;
    const pageW = sheet.paperWmm * MM_TO_PT;
    const pageH = sheet.paperHmm * MM_TO_PT;
    const fmt = (n) => n.toFixed(3);

    // Encode each unique tray canvas as JPEG bytes once
    const imageMap = new Map(); // itemId -> { name, width, height, bytes }
    let imgIdx = 0;
    for (const p of sheet.placements) {
      if (!imageMap.has(p.itemId)) {
        const blob = await new Promise((res) => p.canvas.toBlob(res, "image/jpeg", 0.96));
        const bytes = new Uint8Array(await blob.arrayBuffer());
        imageMap.set(p.itemId, {
          name: `Im${imgIdx++}`,
          width: p.canvas.width,
          height: p.canvas.height,
          bytes,
        });
      }
    }

    // Build PDF content stream
    const cmds = [];
    // Draw photos
    for (const p of sheet.placements) {
      const im = imageMap.get(p.itemId);
      const x = p.xMm * MM_TO_PT;
      const w = p.wMm * MM_TO_PT;
      const h = p.hMm * MM_TO_PT;
      const y = pageH - (p.yMm + p.hMm) * MM_TO_PT;
      if (p.rotated) {
        cmds.push(`q 0 ${fmt(-h)} ${fmt(w)} 0 ${fmt(x)} ${fmt(y + h)} cm /${im.name} Do Q`);
      } else {
        cmds.push(`q ${fmt(w)} 0 0 ${fmt(h)} ${fmt(x)} ${fmt(y)} cm /${im.name} Do Q`);
      }
    }

    // Draw subtle dashed outline if enabled
    if (sheet.dashedGuide) {
      cmds.push("q 0.35 w 0.55 G [2 2] 0 d");
      for (const p of sheet.placements) {
        const x = p.xMm * MM_TO_PT;
        const w = p.wMm * MM_TO_PT;
        const h = p.hMm * MM_TO_PT;
        const y = pageH - (p.yMm + p.hMm) * MM_TO_PT;
        cmds.push(`${fmt(x)} ${fmt(y)} ${fmt(w)} ${fmt(h)} re S`);
      }
      cmds.push("Q");
    }

    // Draw razor-sharp vector exterior corner cut marks
    if (sheet.cutMarks) {
      const ml = sheet.markLenMm * MM_TO_PT;
      const mg = sheet.markGapMm * MM_TO_PT;
      cmds.push("q 0.35 w 0.2 G");
      for (const p of sheet.placements) {
        const x1 = p.xMm * MM_TO_PT;
        const x2 = (p.xMm + p.wMm) * MM_TO_PT;
        const yTop = pageH - p.yMm * MM_TO_PT;
        const yBot = pageH - (p.yMm + p.hMm) * MM_TO_PT;

        // Top-left
        cmds.push(`${fmt(x1 - mg - ml)} ${fmt(yTop)} m ${fmt(x1 - mg)} ${fmt(yTop)} l S`);
        cmds.push(`${fmt(x1)} ${fmt(yTop + mg)} m ${fmt(x1)} ${fmt(yTop + mg + ml)} l S`);
        // Top-right
        cmds.push(`${fmt(x2 + mg)} ${fmt(yTop)} m ${fmt(x2 + mg + ml)} ${fmt(yTop)} l S`);
        cmds.push(`${fmt(x2)} ${fmt(yTop + mg)} m ${fmt(x2)} ${fmt(yTop + mg + ml)} l S`);
        // Bottom-left
        cmds.push(`${fmt(x1 - mg - ml)} ${fmt(yBot)} m ${fmt(x1 - mg)} ${fmt(yBot)} l S`);
        cmds.push(`${fmt(x1)} ${fmt(yBot - mg)} m ${fmt(x1)} ${fmt(yBot - mg - ml)} l S`);
        // Bottom-right
        cmds.push(`${fmt(x2 + mg)} ${fmt(yBot)} m ${fmt(x2 + mg + ml)} ${fmt(yBot)} l S`);
        cmds.push(`${fmt(x2)} ${fmt(yBot - mg)} m ${fmt(x2)} ${fmt(yBot - mg - ml)} l S`);
      }
      cmds.push("Q");
    }

    // Optional print legend using built-in Helvetica
    if (sheet.showLegend && sheet.placements.length > 0) {
      const textStr = `${sheet.paperLabel} (${formatNumber(sheet.paperWmm)}x${formatNumber(sheet.paperHmm)}mm) - Print at 100% / Actual Size - Cut along corner marks`;
      const esc = textStr.replace(/([()\\])/g, "\\$1");
      cmds.push(`q 0.55 g BT /F1 6.5 Tf ${fmt(3.5 * MM_TO_PT)} ${fmt(1.8 * MM_TO_PT)} Td (${esc}) Tj ET Q`);
    }

    const enc = new TextEncoder();
    const contentBytes = enc.encode(cmds.join("\n"));

    // Assemble PDF objects
    // 1: Catalog, 2: Pages, 3: Page, 4: Font (Helvetica), 5: Content, 6..N: Images
    const objects = [];
    const xobjRefs = [];
    let nextObjNum = 6;
    const imgObjects = [];
    for (const im of imageMap.values()) {
      const objNum = nextObjNum++;
      xobjRefs.push(`/${im.name} ${objNum} 0 R`);
      imgObjects.push({ objNum, im });
    }

    objects.push({ num: 1, parts: [enc.encode("<< /Type /Catalog /Pages 2 0 R >>")] });
    objects.push({ num: 2, parts: [enc.encode("<< /Type /Pages /Kids [3 0 R] /Count 1 >>")] });
    objects.push({
      num: 3,
      parts: [
        enc.encode(
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${fmt(pageW)} ${fmt(pageH)}] ` +
          `/Resources << /Font << /F1 4 0 R >> /XObject << ${xobjRefs.join(" ")} >> >> ` +
          `/Contents 5 0 R >>`
        ),
      ],
    });
    objects.push({
      num: 4,
      parts: [enc.encode("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")],
    });
    objects.push({
      num: 5,
      parts: [
        enc.encode(`<< /Length ${contentBytes.length} >>\nstream\n`),
        contentBytes,
        enc.encode("\nendstream"),
      ],
    });

    for (const { objNum, im } of imgObjects) {
      objects.push({
        num: objNum,
        parts: [
          enc.encode(
            `<< /Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} ` +
            `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${im.bytes.length} >>\nstream\n`
          ),
          im.bytes,
          enc.encode("\nendstream"),
        ],
      });
    }

    // Write binary PDF with exact xref byte offsets
    const chunks = [];
    let offset = 0;
    const pushBytes = (b) => { chunks.push(b); offset += b.length; };
    const pushStr = (s) => pushBytes(enc.encode(s));

    pushBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

    const offsets = [0];
    for (const obj of objects) {
      offsets[obj.num] = offset;
      pushStr(`${obj.num} 0 obj\n`);
      for (const part of obj.parts) pushBytes(part);
      pushStr("\nendobj\n");
    }

    const xrefStart = offset;
    pushStr(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
    for (let i = 1; i <= objects.length; i++) {
      pushStr(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
    }
    pushStr(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);

    const out = new Uint8Array(offset);
    let pos = 0;
    for (const ch of chunks) {
      out.set(ch, pos);
      pos += ch.length;
    }
    return out;
  }

  async function encodePrintSheetBytes() {
    if (sheet.exportFormat === "application/pdf") {
      const bytes = await buildPrintSheetPdfBytes();
      return {
        bytes,
        mime: "application/pdf",
        desc: `${formatNumber(sheet.paperWmm)}×${formatNumber(sheet.paperHmm)}mm PDF`,
      };
    }

    const pxW = Math.round((sheet.paperWmm / 25.4) * sheet.dpi);
    const pxH = Math.round((sheet.paperHmm / 25.4) * sheet.dpi);
    const outCanvas = document.createElement("canvas");
    outCanvas.width = pxW;
    outCanvas.height = pxH;
    const ctx = outCanvas.getContext("2d");
    drawSheetToContext(ctx, pxW, pxH);

    const mime = sheet.exportFormat;
    const blob = await new Promise((res) =>
      outCanvas.toBlob(res, mime, mime === "image/png" ? undefined : 0.96)
    );
    let arr = new Uint8Array(await blob.arrayBuffer());
    if (mime === "image/jpeg") {
      arr = setJpegDpi(arr, sheet.dpi);
    } else if (mime === "image/png") {
      arr = setPngDpi(arr, sheet.dpi);
    }
    return {
      bytes: arr,
      mime,
      desc: `${pxW}×${pxH}px @ ${sheet.dpi} DPI`,
    };
  }

  async function saveSheetToFolder() {
    if (sheet.placements.length === 0) {
      showToast("Add at least one photo to the sheet first", "error");
      return;
    }
    const btn = $("saveSheetFolderBtn");
    btn.disabled = true;
    btn.textContent = "Saving…";
    try {
      const { bytes, desc } = await encodePrintSheetBytes();
      const filename = $("sheetFilename").value.trim() || buildSuggestedSheetFilename();
      const resp = await fetch("/api/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename,
          dataBase64: bytesToBase64(bytes),
          overwrite: false,
        }),
      });
      const result = await resp.json();
      if (!resp.ok || !result.ok) throw new Error(result.error || "Save failed");
      const kb = Math.round(result.size / 1024);
      const savedLabel = result.relativePath || result.filename;
      showToast(`Saved ${savedLabel} (${desc}, ${kb} KB)`, "success");
      populateWorkspaceLists(result.photos, result.exports, state.sourceName);
    } catch (err) {
      showToast(`Save error: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Save Sheet";
    }
  }

  async function downloadSheet() {
    if (sheet.placements.length === 0) {
      showToast("Add at least one photo to the sheet first", "error");
      return;
    }
    try {
      const { bytes, mime } = await encodePrintSheetBytes();
      const filename = $("sheetFilename").value.trim() || buildSuggestedSheetFilename();
      const blob = new Blob([bytes], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast(`Downloaded ${filename}`, "success");
    } catch (err) {
      showToast(`Download error: ${err.message}`, "error");
    }
  }

  function wireSheetEvents() {
    $("tabEditBtn").addEventListener("click", () => setActiveTab("edit"));
    $("tabSheetBtn").addEventListener("click", () => setActiveTab("sheet"));
    $("addToSheetBtn").addEventListener("click", () => addCurrentPhotoToSheet(1));
    $("addCurrentToSheetBtn").addEventListener("click", () => addCurrentPhotoToSheet(1));
    $("addFolderPhotoBtn").addEventListener("click", addSavedFolderPhotoToSheet);
    $("folderPhotoSelect").addEventListener("change", (e) => {
      detectDimsFromFilename(e.target.options[e.target.selectedIndex]?.textContent || "");
    });

    $("toggleTrayBtn").addEventListener("click", () => {
      const dock = $("photoTrayDock");
      const collapsed = dock.classList.toggle("collapsed");
      $("toggleTrayBtn").setAttribute("aria-expanded", String(!collapsed));
      $("trayChevron").textContent = collapsed ? "▴" : "▾";
      // Resize active canvas to reclaim/adjust vertical space
      if (sheet.activeTab === "sheet") {
        renderSheetPreview();
      } else {
        requestRender();
      }
    });

    $("clearSheetQtyBtn").addEventListener("click", () => {
      sheet.tray.forEach((item) => { item.qty = 0; });
      sheet.placements = [];
      sheet.overflowCount = 0;
      renderTrayList();
      updateSheetBadge();
      renderSheetPreview();
    });

    $("clearSheetBtn").addEventListener("click", () => {
      sheet.tray = [];
      sheet.placements = [];
      sheet.overflowCount = 0;
      fetch("/api/tray/clear", { method: "POST" }).catch(() => {});
      renderTrayList();
      updateSheetBadge();
      renderSheetPreview();
    });

    $("reLayoutBtn").addEventListener("click", () => {
      sheet.manualLayout = false;
      autoLayoutSheet();
      renderSheetPreview();
      showToast("Sheet auto-arranged");
    });

    // Paper presets
    $("paperPresets").addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      sheet.paperWmm = parseFloat(chip.dataset.w);
      sheet.paperHmm = parseFloat(chip.dataset.h);
      sheet.paperLabel = chip.dataset.label;
      document.querySelectorAll("#paperPresets .chip").forEach((c) => c.classList.remove("active"));
      chip.classList.add("active");
      syncPaperInputs();
      updateSheetSpec();
      if (!sheet.manualLayout) autoLayoutSheet();
      renderSheetPreview();
    });

    $("sheetOrientBtn").addEventListener("click", () => {
      const tmp = sheet.paperWmm;
      sheet.paperWmm = sheet.paperHmm;
      sheet.paperHmm = tmp;
      syncPaperInputs();
      updateSheetSpec();
      if (!sheet.manualLayout) autoLayoutSheet();
      renderSheetPreview();
    });

    const onCustomPaper = () => {
      const wVal = Math.max(10, parseFloat($("paperWidth").value) || 152.4);
      const hVal = Math.max(10, parseFloat($("paperHeight").value) || 101.6);
      const unit = $("paperUnit").value;
      sheet.paperUnit = unit;
      sheet.paperWmm = unit === "in" ? wVal * 25.4 : wVal;
      sheet.paperHmm = unit === "in" ? hVal * 25.4 : hVal;
      sheet.paperLabel = `${formatNumber(wVal)}x${formatNumber(hVal)}${unit}`;
      document.querySelectorAll("#paperPresets .chip").forEach((c) => c.classList.remove("active"));
      updateSheetSpec();
      if (!sheet.manualLayout) autoLayoutSheet();
      renderSheetPreview();
    };
    $("paperWidth").addEventListener("input", onCustomPaper);
    $("paperHeight").addEventListener("input", onCustomPaper);
    $("paperUnit").addEventListener("change", () => {
      sheet.paperUnit = $("paperUnit").value;
      syncPaperInputs();
    });

    $("sheetDpiSelect").addEventListener("change", (e) => {
      sheet.dpi = parseInt(e.target.value, 10) || 300;
      updateSheetSpec();
    });

    $("sheetAlgoSelect").addEventListener("change", (e) => {
      sheet.algo = e.target.value;
      sheet.manualLayout = false;
      autoLayoutSheet();
      renderSheetPreview();
    });
    $("sheetAllowRotate").addEventListener("change", (e) => {
      sheet.allowRotate = e.target.checked;
      sheet.manualLayout = false;
      autoLayoutSheet();
      renderSheetPreview();
    });

    $("sheetMargin").addEventListener("input", (e) => {
      sheet.marginMm = Math.max(0, parseFloat(e.target.value) || 0);
      if (!sheet.manualLayout) autoLayoutSheet();
      renderSheetPreview();
    });
    $("sheetGap").addEventListener("input", (e) => {
      sheet.gapMm = Math.max(0, parseFloat(e.target.value) || 0);
      if (!sheet.manualLayout) autoLayoutSheet();
      renderSheetPreview();
    });

    $("sheetCutMarks").addEventListener("change", (e) => {
      sheet.cutMarks = e.target.checked;
      renderSheetPreview();
    });
    $("sheetDashedGuide").addEventListener("change", (e) => {
      sheet.dashedGuide = e.target.checked;
      renderSheetPreview();
    });
    $("sheetLegend").addEventListener("change", (e) => {
      sheet.showLegend = e.target.checked;
      renderSheetPreview();
    });
    $("markLen").addEventListener("input", (e) => {
      sheet.markLenMm = Math.max(0.5, parseFloat(e.target.value) || 3);
      renderSheetPreview();
    });
    $("markGap").addEventListener("input", (e) => {
      sheet.markGapMm = Math.max(0, parseFloat(e.target.value) || 0.6);
      renderSheetPreview();
    });

    $("sheetExportFormat").addEventListener("change", (e) => {
      sheet.exportFormat = e.target.value;
      updateSheetSpec();
    });
    $("sheetFilename").addEventListener("input", () => {
      sheet.customFilename = true;
    });

    $("saveSheetFolderBtn").addEventListener("click", saveSheetToFolder);
    $("downloadSheetBtn").addEventListener("click", downloadSheet);

    // Drag any placed photo on the print sheet to fine-tune position
    const clientToMm = (clientX, clientY) => {
      const rect = sheetCanvas.getBoundingClientRect();
      return {
        xMm: ((clientX - rect.left) / rect.width) * sheet.paperWmm,
        yMm: ((clientY - rect.top) / rect.height) * sheet.paperHmm,
      };
    };

    sheetCanvas.addEventListener("pointerdown", (e) => {
      if (sheet.placements.length === 0) return;
      const pt = clientToMm(e.clientX, e.clientY);
      // Hit-test topmost first
      for (let i = sheet.placements.length - 1; i >= 0; i--) {
        const p = sheet.placements[i];
        if (pt.xMm >= p.xMm && pt.xMm <= p.xMm + p.wMm && pt.yMm >= p.yMm && pt.yMm <= p.yMm + p.hMm) {
          sheet.dragUid = p.uid;
          sheet.dragOffXmm = pt.xMm - p.xMm;
          sheet.dragOffYmm = pt.yMm - p.yMm;
          sheet.manualLayout = true;
          sheetCanvas.setPointerCapture(e.pointerId);
          return;
        }
      }
    });

    sheetCanvas.addEventListener("pointermove", (e) => {
      if (sheet.dragUid == null) return;
      const p = sheet.placements.find((item) => item.uid === sheet.dragUid);
      if (!p) return;
      const pt = clientToMm(e.clientX, e.clientY);
      p.xMm = Math.max(0, Math.min(sheet.paperWmm - p.wMm, pt.xMm - sheet.dragOffXmm));
      p.yMm = Math.max(0, Math.min(sheet.paperHmm - p.hMm, pt.yMm - sheet.dragOffYmm));
      renderSheetPreview();
    });

    const endSheetDrag = () => { sheet.dragUid = null; };
    sheetCanvas.addEventListener("pointerup", endSheetDrag);
    sheetCanvas.addEventListener("pointercancel", endSheetDrag);

    renderTrayList();
    updateSheetBadge();
    updateSheetSpec();
    loadPersistedTray();
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  wireEvents();
  wireSheetEvents();
  syncColorUI();
  updateSpecDisplay();
  initWorkspaceFiles();
})();
