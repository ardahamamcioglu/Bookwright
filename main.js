/* ============================================================================
 * Bookwright — an Obsidian plugin.
 *
 * Exports notes and canvases to EPUB via Pandoc, rasterising Mermaid diagrams
 * (and other SVGs) to PNG images so they render on e-readers like Kindle. Also
 * handles footnotes, wiki-links, embedded images, and cover images.
 * ----------------------------------------------------------------------------
 */

"use strict";

const {
  Plugin,
  PluginSettingTab,
  Setting,
  Notice,
  Modal,
  AbstractInputSuggest,
  MarkdownRenderer,
  Component,
  FileSystemAdapter,
  TFile,
} = require("obsidian");

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const os = require("os");
const { Buffer } = require("buffer");
const zlib = require("zlib");
const { spawn } = require("child_process");

const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_CANVAS_DIM = 16384; // browser hard limit for a canvas dimension

/* ----------------------------------------------------------------------------
 * Theme palettes used to re-colour Mermaid SVG for export.
 *
 * Obsidian's Mermaid integration themes diagrams through CSS custom
 * properties. Older Obsidian used `--background-primary`, `--text-normal`, …
 * and 1.15+ uses a `--pele-*` palette. We inject both sets so the diagrams
 * render standalone, and we do it in the theme the reader actually wants
 * (light for a Kindle/paper page by default).
 * ----------------------------------------------------------------------------
 */

const PELE_LIGHT = {
  "--pele-bg": "#ffffff",
  "--pele-fg": "#1f1f1f",
  "--pele-fg-on-light": "#1f1f1f",
  "--pele-fg-on-dark": "#ffffff",
  "--pele-muted": "#6e6e6e",
  "--pele-line": "#1f1f1f",
  "--pele-surface": "#f3f3f3",
  "--pele-surface-alt": "#e6e6e6",
  "--pele-border": "#8a8a8a",
  "--pele-accent": "#5b7bd5",
  "--pele-critical": "#e45756",
};

const PELE_DARK = {
  "--pele-bg": "#1e1e1e",
  "--pele-fg": "#e6e6e6",
  "--pele-fg-on-light": "#1f1f1f",
  "--pele-fg-on-dark": "#f5f5f5",
  "--pele-muted": "#9a9a9a",
  "--pele-line": "#c8c8c8",
  "--pele-surface": "#2b2b2b",
  "--pele-surface-alt": "#363636",
  "--pele-border": "#6f6f6f",
  "--pele-accent": "#7aa2f7",
  "--pele-critical": "#e45756",
};

const LEGACY_LIGHT = {
  "--default-font": "sans-serif",
  "--font-monospace": "monospace",
  "--background-primary": "#ffffff",
  "--background-secondary": "#f2f3f5",
  "--background-secondary-alt": "#e3e5e8",
  "--background-modifier-border": "#dddddd",
  "--text-normal": "#2e3338",
  "--text-muted": "#888888",
  "--text-accent": "#705dcf",
  "--text-accent-hover": "#7a6ae6",
};

const LEGACY_DARK = {
  "--background-primary": "#202020",
  "--background-secondary": "#161616",
  "--background-secondary-alt": "#000000",
  "--background-modifier-border": "#333333",
  "--text-normal": "#dcddde",
  "--text-muted": "#999999",
  "--text-accent": "#7f6df2",
  "--text-accent-hover": "#8875ff",
};

// Everything black on white: outlines, lines and text all #000, fills #fff.
const HIGH_CONTRAST_PALETTE = {
  "--pele-bg": "#ffffff",
  "--pele-fg": "#000000",
  "--pele-fg-on-light": "#000000",
  "--pele-fg-on-dark": "#000000",
  "--pele-muted": "#000000",
  "--pele-line": "#000000",
  "--pele-surface": "#ffffff",
  "--pele-surface-alt": "#ffffff",
  "--pele-border": "#000000",
  "--pele-accent": "#000000",
  "--pele-critical": "#000000",
  "--default-font": "sans-serif",
  "--font-monospace": "monospace",
  "--background-primary": "#ffffff",
  "--background-secondary": "#ffffff",
  "--background-secondary-alt": "#ffffff",
  "--background-modifier-border": "#000000",
  "--text-normal": "#000000",
  "--text-muted": "#000000",
  "--text-accent": "#000000",
  "--text-accent-hover": "#000000",
};

const ALL_VAR_NAMES = Object.keys(
  Object.assign({}, PELE_LIGHT, LEGACY_LIGHT)
);

function paletteFor(theme) {
  if (theme === "light") return Object.assign({}, PELE_LIGHT, LEGACY_LIGHT);
  if (theme === "dark") return Object.assign({}, PELE_DARK, LEGACY_DARK);
  return null; // "follow" -> read the live computed palette instead
}

function readComputedPalette(originalSvg) {
  const out = {};
  for (const name of ALL_VAR_NAMES) {
    let v = "";
    try {
      v = getComputedStyle(originalSvg).getPropertyValue(name).trim();
    } catch (_e) {}
    if (v && !v.includes("var(")) out[name] = v;
  }
  return out;
}

/* ----------------------------------------------------------------------------
 * Small utilities.
 * ----------------------------------------------------------------------------
 */

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
  }[c]));
}

function tokenizeArgs(str) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(str))) out.push(m[1] != null ? m[1] : m[2] != null ? m[2] : m[3]);
  return out;
}

let _measureCtx = null;
function measureCtx() {
  if (!_measureCtx) {
    _measureCtx = document.createElement("canvas").getContext("2d");
  }
  return _measureCtx;
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to load SVG as an image"));
    img.src = src;
  });
}

/* ----------------------------------------------------------------------------
 * Indexed (palette) PNG encoder — much smaller than the RGBA PNGs a canvas
 * produces, at no visual loss for flat-colour diagrams.
 * ----------------------------------------------------------------------------
 */

let CRC_TABLE = null;
function crc32Table() {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c;
    }
  }
  return CRC_TABLE;
}

function crc32(bytes) {
  const t = crc32Table();
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

/** Reduce RGBA pixels to an indexed palette (≤ 256 colours) via median cut. */
function quantizeIndexed(rgba, w, h, maxColors) {
  const n = w * h;
  const counts = new Map();
  for (let i = 0; i < n; i++) {
    const k = (rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2];
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const colors = Array.from(counts.keys());

  let boxes;
  if (colors.length <= maxColors) {
    boxes = colors.map((c) => [c]); // lossless: one palette entry per colour
  } else {
    boxes = [colors];
    while (boxes.length < maxColors) {
      let best = -1;
      let bestRange = -1;
      let bestCh = 0;
      for (let bi = 0; bi < boxes.length; bi++) {
        const box = boxes[bi];
        if (box.length < 2) continue;
        let rMin = 255, rMax = 0, gMin = 255, gMax = 0, bMin = 255, bMax = 0;
        for (const c of box) {
          const r = (c >> 16) & 255, g = (c >> 8) & 255, b = c & 255;
          if (r < rMin) rMin = r;
          if (r > rMax) rMax = r;
          if (g < gMin) gMin = g;
          if (g > gMax) gMax = g;
          if (b < bMin) bMin = b;
          if (b > bMax) bMax = b;
        }
        let range = rMax - rMin, ch = 0;
        if (gMax - gMin > range) { range = gMax - gMin; ch = 1; }
        if (bMax - bMin > range) { range = bMax - bMin; ch = 2; }
        if (range > bestRange) { bestRange = range; best = bi; bestCh = ch; }
      }
      if (best < 0) break;
      const box = boxes[best];
      const shift = 16 - bestCh * 8;
      box.sort((a, b) => ((a >> shift) & 0xff) - ((b >> shift) & 0xff));
      const mid = box.length >> 1;
      boxes[best] = box.slice(0, mid);
      boxes.push(box.slice(mid));
    }
  }

  const palette = new Uint8Array(boxes.length * 3);
  const indexOf = new Map();
  for (let bi = 0; bi < boxes.length; bi++) {
    let rs = 0, gs = 0, bs = 0, cnt = 0;
    for (const c of boxes[bi]) {
      const wgt = counts.get(c);
      rs += ((c >> 16) & 255) * wgt;
      gs += ((c >> 8) & 255) * wgt;
      bs += (c & 255) * wgt;
      cnt += wgt;
    }
    palette[bi * 3] = Math.round(rs / cnt);
    palette[bi * 3 + 1] = Math.round(gs / cnt);
    palette[bi * 3 + 2] = Math.round(bs / cnt);
    for (const c of boxes[bi]) indexOf.set(c, bi);
  }

  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    indices[i] = indexOf.get((rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2]);
  }
  return { palette, indices };
}

/** Encode RGBA pixels as an 8-bit indexed-colour PNG. */
function encodeIndexedPng(rgba, w, h) {
  const { palette, indices } = quantizeIndexed(rgba, w, h, 256);
  const rowBytes = 1 + w;
  const raw = new Uint8Array(rowBytes * h);
  for (let y = 0; y < h; y++) {
    raw[y * rowBytes] = 0;
    raw.set(indices.subarray(y * w, (y + 1) * w), y * rowBytes + 1);
  }
  const idat = zlib.deflateSync(raw);

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w, false);
  dv.setUint32(4, h, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 3; // colour type: indexed

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("PLTE", palette),
    pngChunk("IDAT", idat),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  let total = 8;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/* ----------------------------------------------------------------------------
 * SVG -> PNG rasterisation.
 * ----------------------------------------------------------------------------
 */

function walkParallel(clone, original, cb) {
  cb(clone, original);
  const ck = Array.from(clone.children);
  const ok = Array.from(original.children);
  const n = Math.min(ck.length, ok.length);
  for (let i = 0; i < n; i++) walkParallel(ck[i], ok[i], cb);
}

/**
 * Replace `var(--x)` (optionally with a fallback) in an attribute value,
 * reading the live computed value from the original element, with the theme
 * palette taking precedence when a fixed light/dark theme was requested.
 */
function makeVarResolver(palette) {
  return (name, el, fallback) => {
    if (palette && palette[name]) return palette[name];
    let v = "";
    try {
      v = getComputedStyle(el).getPropertyValue(name).trim();
    } catch (_e) {}
    if (!v || v.includes("var(")) {
      if (palette && palette[name]) return palette[name];
      return (fallback || "").trim();
    }
    return v;
  };
}

function resolveVariables(clone, original, palette) {
  const resolver = makeVarResolver(palette);
  const resolveString = (str, el) =>
    str.replace(
      /var\(\s*(--[\w-]+)\s*(?:,\s*([^)]*))?\)/g,
      (_m, name, fallback) => resolver(name, el, fallback)
    );

  walkParallel(clone, original, (c, o) => {
    for (const attr of Array.from(c.attributes)) {
      if (attr.value.includes("var(")) {
        c.setAttribute(attr.name, resolveString(attr.value, o));
      }
    }
  });
}

/**
 * Mermaid draws text labels inside <foreignObject> elements. Those are NOT
 * rendered when an SVG is loaded through an <img>/canvas, so the text would
 * vanish. We convert them to plain SVG <text>/<tspan> before rasterising.
 */
function extractTextLines(fo) {
  const lines = [];
  let buf = "";
  const flush = () => {
    const t = buf.replace(/\s+/g, " ").trim();
    if (t) lines.push(t);
    buf = "";
  };
  const visit = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      buf += node.textContent || "";
    } else if (node instanceof Element) {
      if (node.tagName.toLowerCase() === "br") flush();
      else node.childNodes.forEach(visit);
    }
  };
  fo.childNodes.forEach(visit);
  flush();
  return lines;
}

function wrapLine(text, maxWidth, fontSize, fontFamily, ctx) {
  if (maxWidth <= 0) return [text];
  ctx.font = `${fontSize}px ${fontFamily}`;
  const fits = (s) => ctx.measureText(s).width <= maxWidth;
  if (fits(text)) return [text];

  const words = text.split(" ");
  const lines = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (fits(candidate)) {
      current = candidate;
      continue;
    }
    if (current) {
      lines.push(current);
      current = "";
    }
    if (!fits(word)) {
      let chunk = "";
      for (const ch of word) {
        if (fits(chunk + ch)) chunk += ch;
        else {
          lines.push(chunk);
          chunk = ch;
        }
      }
      current = chunk;
    } else {
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [text];
}

function replaceForeignObjects(clone, original) {
  const fos = Array.from(clone.querySelectorAll("foreignObject"));
  const origFos = Array.from(original.querySelectorAll("foreignObject"));

  fos.forEach((fo, idx) => {
    const origFo = origFos[idx];
    const x = parseFloat(fo.getAttribute("x") || "0");
    const y = parseFloat(fo.getAttribute("y") || "0");
    const width = parseFloat(fo.getAttribute("width") || "100");
    const height = parseFloat(fo.getAttribute("height") || "50");

    const lines = extractTextLines(fo);
    if (lines.length === 0) {
      fo.remove();
      return;
    }

    const inner = origFo ? origFo.querySelector("div, span, p") : null;
    const cs = inner ? getComputedStyle(inner) : null;
    const fontFamily = (cs && cs.fontFamily) || "sans-serif";
    const color = (cs && cs.color) || "#333333";
    const fontSize = parseFloat((cs && cs.fontSize) || "14");

    const textEl = document.createElementNS(SVG_NS, "text");
    textEl.setAttribute("text-anchor", "middle");
    textEl.setAttribute("font-size", String(fontSize));
    textEl.setAttribute("font-family", fontFamily);
    textEl.setAttribute("fill", color);

    const wrapped = lines.flatMap((line) =>
      wrapLine(line, width, fontSize, fontFamily, measureCtx())
    );

    const cx = x + width / 2;
    if (wrapped.length === 1) {
      textEl.setAttribute("x", String(cx));
      textEl.setAttribute("y", String(y + height / 2));
      textEl.setAttribute("dominant-baseline", "middle");
      textEl.textContent = wrapped[0];
    } else {
      const lineHeight = fontSize * 1.2;
      const totalH = lineHeight * wrapped.length;
      let lineY = y + (height - totalH) / 2 + fontSize;
      wrapped.forEach((line) => {
        const tspan = document.createElementNS(SVG_NS, "tspan");
        tspan.setAttribute("x", String(cx));
        tspan.setAttribute("y", String(lineY));
        tspan.textContent = line;
        textEl.appendChild(tspan);
        lineY += lineHeight;
      });
    }

    if (fo.parentNode) fo.parentNode.replaceChild(textEl, fo);
  });

  // <switch> holds foreignObject alternatives; flatten its children.
  clone.querySelectorAll("switch").forEach((sw) => {
    while (sw.firstChild) {
      if (sw.parentNode) sw.parentNode.insertBefore(sw.firstChild, sw);
    }
    sw.remove();
  });
}

function ensureSize(svg) {
  const isNum = (v) =>
    v != null && parseFloat(v) > 0 && /^\d+(\.\d+)?(px)?$/.test(String(v).trim());
  const vb = (svg.getAttribute("viewBox") || "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);

  if (!isNum(svg.getAttribute("width")) || !isNum(svg.getAttribute("height"))) {
    if (vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0) {
      svg.setAttribute("width", String(vb[2]));
      svg.setAttribute("height", String(vb[3]));
    } else {
      svg.setAttribute("width", "1200");
      svg.setAttribute("height", "800");
    }
  }
}

function fixStyles(clone, original, palette) {
  // Remove existing :root {} blocks so they can't pin a stale theme.
  clone.querySelectorAll("style").forEach((s) => {
    s.textContent = (s.textContent || "").replace(/:root\s*\{[^}]*\}/g, "");
  });

  const vars = palette || readComputedPalette(original);
  const entries = Object.entries(vars);
  if (!entries.length) return;

  const css = entries.map(([k, v]) => `${k}:${v};`).join("");
  const styleEl = document.createElementNS(SVG_NS, "style");
  styleEl.textContent = `:root{${css}}`;
  clone.insertBefore(styleEl, clone.firstChild);
}

/**
 * Force a Mermaid SVG to pure black-on-white: black outlines, black connection
 * lines and black text, with white fills and background. Inline styles are used
 * so they win over Mermaid's own CSS and any hardcoded attributes.
 */
function applyHighContrast(svg) {
  svg.querySelectorAll("text, tspan").forEach((el) => {
    el.style.fill = "#000000";
    el.style.stroke = "none";
  });

  svg
    .querySelectorAll("rect, circle, ellipse, polygon, path, line, polyline")
    .forEach((el) => {
      if (el.closest("marker")) {
        // Arrowheads stay solid black.
        el.style.fill = "#000000";
        el.style.stroke = "none";
      } else if (isEdgeElement(el)) {
        // Connection lines: black, no fill.
        el.style.stroke = "#000000";
        el.style.fill = "none";
      } else {
        // Node shapes / subgraph boundaries: black outline, white fill.
        el.style.stroke = "#000000";
        el.style.fill = "#ffffff";
      }
    });
}

function computeBackground(original, theme) {
  const palette = paletteFor(theme);
  const names = ["--pele-bg", "--_bg", "--background-primary"];
  for (const name of names) {
    let v = null;
    if (palette && palette[name]) v = palette[name];
    else {
      try {
        v = getComputedStyle(original).getPropertyValue(name).trim();
      } catch (_e) {}
    }
    if (
      v &&
      !v.includes("var(") &&
      !/^(transparent|none)$/i.test(v) &&
      !/^rgba?\([^)]*,\s*0(\.0+)?\s*\)$/i.test(v)
    ) {
      return v;
    }
  }
  return theme === "dark" ? "#1e1e1e" : "#ffffff";
}

/** True for the path/line elements that Mermaid uses to draw connections. */
function isEdgeElement(el) {
  const tag = el.tagName.toLowerCase();
  if (tag !== "path" && tag !== "line" && tag !== "polyline") return false;
  if (el.hasAttribute("marker-end") || el.hasAttribute("marker-start")) {
    return true;
  }
  return !!el.closest(".edgePath, .edge, .edges");
}

/** Effective stroke width of a live (attached) SVG element, in px. */
function computedStrokeWidth(el) {
  try {
    const n = parseFloat(getComputedStyle(el).strokeWidth);
    if (Number.isFinite(n) && n > 0) return n;
  } catch (_e) {}
  const attr = el.getAttribute("stroke-width");
  if (attr) {
    const n = parseFloat(attr);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 1;
}

/**
 * Thicken Mermaid connection lines by `multiplier` (> 1). Node borders are left
 * alone; only edge paths/lines are touched. Inline style is used so it wins over
 * Mermaid's own CSS, and arrowheads scale with the stroke because Mermaid's
 * markers use `markerUnits="strokeWidth"`.
 */
function thickenEdges(clone, original, multiplier) {
  if (!(multiplier > 1)) return;
  walkParallel(clone, original, (c, o) => {
    if (!isEdgeElement(c)) return;
    const width = computedStrokeWidth(o);
    c.style.strokeWidth = `${width * multiplier}px`;
  });
}

/**
 * Rasterise an SVG element to a PNG data URL. Returns { dataUrl, width, height }
 * where width/height are the *unscaled* natural size (used for display size).
 */
async function svgToPng(svgEl, opts) {
  const {
    scale = 1,
    theme = "light",
    edgeMultiplier = 1,
    highContrast = false,
    palettePng = false,
    maxImageWidth = 0,
  } = opts || {};

  if (!(svgEl instanceof SVGSVGElement)) {
    throw new Error("Expected an <svg> element");
  }

  const clone = svgEl.cloneNode(true);
  const palette = highContrast ? HIGH_CONTRAST_PALETTE : paletteFor(theme);

  resolveVariables(clone, svgEl, palette);
  thickenEdges(clone, svgEl, edgeMultiplier);
  replaceForeignObjects(clone, svgEl);
  if (highContrast) applyHighContrast(clone);
  fixStyles(clone, svgEl, palette);
  ensureSize(clone);

  const background = highContrast ? "#ffffff" : computeBackground(svgEl, theme);
  const naturalWidth = parseFloat(clone.getAttribute("width")) || 1200;
  const naturalHeight = parseFloat(clone.getAttribute("height")) || 800;

  let svgStr = new XMLSerializer().serializeToString(clone);
  svgStr = svgStr.replace(
    /url\((['"]?)app:\/\/obsidian\.md\/index\.html#([\w-]+)\1\)/g,
    "url(#$2)"
  );

  const url = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgStr);
  const img = await loadImage(url);

  let w = Math.round(img.naturalWidth * scale);
  let h = Math.round(img.naturalHeight * scale);
  if (maxImageWidth > 0 && w > maxImageWidth) {
    h = Math.max(1, Math.round((h * maxImageWidth) / w));
    w = maxImageWidth;
  }
  if (w > MAX_CANVAS_DIM || h > MAX_CANVAS_DIM) {
    const ratio = Math.min(MAX_CANVAS_DIM / w, MAX_CANVAS_DIM / h);
    w = Math.floor(w * ratio);
    h = Math.floor(h * ratio);
  }

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not get a 2D canvas context");

  ctx.fillStyle = background;
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);

  let dataUrl;
  if (palettePng) {
    try {
      const imageData = ctx.getImageData(0, 0, w, h);
      const bytes = encodeIndexedPng(imageData.data, w, h);
      dataUrl = "data:image/png;base64," + Buffer.from(bytes).toString("base64");
    } catch (e) {
      console.error("Bookwright: palette PNG failed, falling back to RGBA", e);
      dataUrl = canvas.toDataURL("image/png");
    }
  } else {
    dataUrl = canvas.toDataURL("image/png");
  }

  return {
    dataUrl,
    width: Math.round(naturalWidth),
    height: Math.round(naturalHeight),
  };
}

/* ----------------------------------------------------------------------------
 * Minimal base CSS for the exported HTML.
 * ----------------------------------------------------------------------------
 */

const BASE_CSS = `
img { max-width: 100%; height: auto; }
svg { max-width: 100%; }
.callout {
  border: 1px solid #dddddd;
  border-radius: 6px;
  padding: 0.75em 1em;
  margin: 1em 0;
  background: #f7f7f7;
}
.callout-title { font-weight: 700; margin-bottom: 0.25em; }
.callout-content p:last-child { margin-bottom: 0; }
pre { white-space: pre-wrap; word-break: break-word; }
`;

/* ----------------------------------------------------------------------------
 * Export engine.
 * ----------------------------------------------------------------------------
 */

async function waitForMermaid(wrapper) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const containers = wrapper.querySelectorAll(".mermaid, .block-language-mermaid");
    const rawCode = wrapper.querySelectorAll("code.language-mermaid").length;

    if (containers.length > 0) {
      let pending = 0;
      containers.forEach((c) => {
        if (!c.querySelector("svg")) pending++;
      });
      if (pending === 0) break;
    } else if (rawCode === 0) {
      break;
    }
    await sleep(120);
  }
}

function mermaidUnrendered(wrapper) {
  let pending = 0;
  wrapper
    .querySelectorAll(".mermaid, .block-language-mermaid")
    .forEach((c) => {
      if (!c.querySelector("svg")) pending++;
    });
  pending += wrapper.querySelectorAll("code.language-mermaid").length;
  return pending;
}

function fixLocalImages(plugin, wrapper) {
  const adapter = plugin.app.vault.adapter;
  wrapper.querySelectorAll("img").forEach((img) => {
    if (img.getAttribute("data-touched") === "true") return;
    const m = img.src.match(/^app:\/\/[^/]+\/(.*)$/);
    if (m) {
      try {
        img.src = adapter.getFullPath(decodeURIComponent(m[1]));
      } catch (_e) {}
      img.setAttribute("data-touched", "true");
    }
  });
}

/**
 * Stable, collision-free anchor id for a note's content block. Paths are unique
 * in a vault, so we use the path slug plus a short hash of the full path.
 */
function noteId(filePath) {
  let h = 0;
  for (let i = 0; i < filePath.length; i++) {
    h = (h * 31 + filePath.charCodeAt(i)) >>> 0;
  }
  const slug =
    filePath
      .replace(/\.md$/i, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "note";
  return `note-${slug}-${h.toString(36)}`;
}

/** Deterministic heading slug used both when assigning ids and when linking. */
function headingSlug(text) {
  return (
    (text || "")
      .toLowerCase()
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "") || "section"
  );
}

/** Splits an Obsidian linktext into its note-path and heading parts. */
function parseLinktext(linktext) {
  const noAlias = (linktext || "").split("|")[0].trim();
  const hash = noAlias.indexOf("#");
  if (hash === -1) return { path: noAlias, heading: "" };
  return {
    path: noAlias.slice(0, hash).trim(),
    heading: noAlias.slice(hash + 1).trim(),
  };
}

/** Reconstructs the literal `[[...]]` text for the "keep brackets" option. */
function bracketText(a) {
  const href = a.getAttribute("data-href") || "";
  const text = (a.textContent || "").trim();
  if (!href) return `[[${text}]]`;
  const base = href.split("#")[0].split("|")[0].split("/").pop();
  if (text && text !== base) return `[[${href}|${text}]]`;
  return `[[${href}]]`;
}

/* ----------------------------------------------------------------------------
 * Emoji / symbol rasterisation for e-readers that lack those glyphs.
 * ----------------------------------------------------------------------------
 */

/** Code points Kindle's built-in fonts typically can't render. */
function isUnsupportedCodePoint(cp) {
  return (
    (cp >= 0x2600 && cp <= 0x27bf) || // Misc Symbols, Dingbats (⚠ ✓ ❌ ✅ …)
    (cp >= 0x2b00 && cp <= 0x2bff) || // Misc Symbols and Arrows (⬅ ⭐ …)
    (cp >= 0x1f000 && cp <= 0x1faff) || // Emoji
    (cp >= 0x1fb00 && cp <= 0x1fbff) // Symbols for Legacy Computing
  );
}

function hasUnsupportedGlyph(text) {
  for (const ch of text) {
    if (isUnsupportedCodePoint(ch.codePointAt(0))) return true;
  }
  return false;
}

function graphemeClusters(text) {
  if (typeof Intl !== "undefined" && Intl.Segmenter) {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    return Array.from(seg.segment(text), (s) => s.segment);
  }
  return Array.from(text); // code-point fallback (surrogate-aware)
}

function clusterHasUnsupported(cluster) {
  for (const ch of cluster) {
    if (isUnsupportedCodePoint(ch.codePointAt(0))) return true;
  }
  return false;
}

/** Draw a single glyph/cluster onto a canvas and return a PNG data URL. */
function renderGlyphToPng(cluster, fontSize) {
  const scale = 2;
  const size = Math.max(8, Math.round(fontSize * scale));
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const font = `${size}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji","Noto Emoji",sans-serif`;
  ctx.font = font;
  const width = Math.max(Math.ceil(ctx.measureText(cluster).width) + 8, size);
  const height = Math.ceil(size * 1.3);
  canvas.width = width;
  canvas.height = height;

  ctx.font = font;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.fillText(cluster, width / 2, height / 2);
  return canvas.toDataURL("image/png");
}

/**
 * Normalize Obsidian's footnote HTML into the shape Pandoc's HTML reader
 * recognises, so they become real EPUB footnotes instead of a trailing list.
 *
 * Obsidian puts the reference id on the <sup> and uses `footnote-link` /
 * `footnote-backref` classes; Pandoc wants the id on the <a> (href="#fn-…",
 * id="fnref-…") and the definitions inside a <section class="footnotes">.
 */
function normalizeFootnotes(wrapper) {
  // 1. References: move the id from <sup> onto the inner <a>.
  const refs = wrapper.querySelectorAll(
    "sup.footnote-ref, sup[data-footnote-id^='fnref-'], sup[id^='fnref-']"
  );
  refs.forEach((sup) => {
    const a = sup.querySelector("a[href^='#fn']") || sup.querySelector("a");
    if (!a) return;
    const href = a.getAttribute("href") || "";
    const refId =
      sup.getAttribute("id") || sup.getAttribute("data-footnote-id") || "";
    if (!href.startsWith("#fn") || !refId.startsWith("fnref")) return;

    a.setAttribute("href", href);
    a.setAttribute("id", refId);
    a.removeAttribute("target");
    a.removeAttribute("rel");
    a.classList.remove("footnote-link");
    a.classList.add("footnote-ref");
    a.textContent = (a.textContent || "").replace(/^\[|\]$/g, "");

    sup.removeAttribute("id");
    sup.removeAttribute("data-footnote-id");
  });

  // 2. Definitions: ensure the id sits on the <li>, fix back-ref classes, and
  //    wrap the list in a <section class="footnotes">.
  const defs = wrapper.querySelectorAll(
    "li[id^='fn-'], li[data-footnote-id^='fn-']"
  );
  const ols = new Set();
  defs.forEach((li) => {
    const id =
      li.getAttribute("id") || li.getAttribute("data-footnote-id") || "";
    if (!id) return;
    li.setAttribute("id", id);
    li.querySelectorAll("a[href^='#fnref']").forEach((a) => {
      a.classList.remove("footnote-backref", "footnote-link");
      a.classList.add("footnote-back");
    });
    const ol = li.closest("ol");
    if (ol) ols.add(ol);
  });

  ols.forEach((ol) => {
    const parent = ol.parentElement;
    if (parent && parent.matches("section.footnotes, div.footnotes")) return;
    const section = document.createElement("section");
    section.className = "footnotes";
    if (ol.parentNode) {
      ol.parentNode.insertBefore(section, ol);
      section.appendChild(ol);
    }
  });
}

/* ----------------------------------------------------------------------------
 * Obsidian Canvas rendering (groups → headings, images in reading order).
 * ----------------------------------------------------------------------------
 */

function canvasNodeBox(n) {
  return { x: n.x || 0, y: n.y || 0, w: n.width || 0, h: n.height || 0 };
}

function canvasContains(outer, inner) {
  const tol = 6;
  return (
    inner.x >= outer.x - tol &&
    inner.y >= outer.y - tol &&
    inner.x + inner.w <= outer.x + outer.w + tol &&
    inner.y + inner.h <= outer.y + outer.h + tol
  );
}

function canvasClose(a, b, threshold) {
  const ax1 = a.x - threshold;
  const ay1 = a.y - threshold;
  const ax2 = a.x + a.w + threshold;
  const ay2 = a.y + a.h + threshold;
  const bx1 = b.x;
  const by1 = b.y;
  const bx2 = b.x + b.w;
  const by2 = b.y + b.h;
  return ax1 < bx2 && ax2 > bx1 && ay1 < by2 && ay2 > by1;
}

/**
 * Reading-order comparator. "vertical" sorts top-down first (y, then x);
 * "horizontal" sorts left-to-right first (x, then y).
 */
function canvasReadOrder(a, b, sortPriority) {
  if (sortPriority === "horizontal") {
    if (a.x !== b.x) return a.x - b.x;
    if (a.y !== b.y) return a.y - b.y;
  } else {
    if (a.y !== b.y) return a.y - b.y;
    if (a.x !== b.x) return a.x - b.x;
  }
  return (a.id || "").localeCompare(b.id || "");
}

/** Map each node to its innermost containing group (geometric nesting). */
function buildCanvasModel(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const groups = nodes.filter((n) => n.type === "group");
  const parent = new Map();
  for (const node of nodes) {
    let best = null;
    let bestArea = Infinity;
    for (const g of groups) {
      if (g.id === node.id) continue;
      if (canvasContains(canvasNodeBox(g), canvasNodeBox(node))) {
        const area = (g.width || 0) * (g.height || 0);
        if (area < bestArea) {
          best = g.id;
          bestArea = area;
        }
      }
    }
    parent.set(node.id, best);
  }
  const children = new Map();
  for (const node of nodes) {
    const p = parent.get(node.id);
    if (p) {
      if (!children.has(p)) children.set(p, []);
      children.get(p).push(node.id);
    }
  }
  return { byId, parent, children };
}

/** Cluster nearby ungrouped images into reading-order groups. */
function clusterUngroupedImages(imageNodes, threshold, sortPriority) {
  const compare = (a, b) => canvasReadOrder(a, b, sortPriority);
  const sorted = imageNodes.slice().sort(compare);
  const clusters = [];
  const visited = new Set();
  for (const node of sorted) {
    if (visited.has(node.id)) continue;
    const comp = [];
    const stack = [node];
    visited.add(node.id);
    while (stack.length) {
      const cur = stack.pop();
      comp.push(cur);
      for (const other of sorted) {
        if (visited.has(other.id)) continue;
        if (canvasClose(canvasNodeBox(cur), canvasNodeBox(other), threshold)) {
          visited.add(other.id);
          stack.push(other);
        }
      }
    }
    clusters.push(comp);
  }
  clusters.forEach((c) => c.sort(compare));
  clusters.sort((a, b) => {
    const ca = {
      y: Math.min(...a.map((n) => n.y)),
      x: Math.min(...a.map((n) => n.x)),
      id: "",
    };
    const cb = {
      y: Math.min(...b.map((n) => n.y)),
      x: Math.min(...b.map((n) => n.x)),
      id: "",
    };
    return canvasReadOrder(ca, cb, sortPriority);
  });
  return clusters;
}

function buildStandaloneHtml(bodyHtml, title) {
  return (
    "<!doctype html>\n" +
    "<html>\n<head>\n" +
    '<meta charset="utf-8"/>\n' +
    `<title>${escapeHtml(title)}</title>\n` +
    `<style>${BASE_CSS}</style>\n` +
    "</head>\n<body>\n" +
    bodyHtml +
    "\n</body>\n</html>\n"
  );
}

// Parse an HTML string into a detached `<body>` element without executing any
// scripts (unlike assigning to `innerHTML`). Used to re-parse already-rendered
// note HTML for link post-processing and embed inlining.
function parseHtml(html) {
  return new DOMParser().parseFromString(html, "text/html").body;
}

// Replace characters that are unsafe in a file name.
function sanitizeFileName(name) {
  const cleaned = (name || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim();
  return cleaned || "Book";
}

function mimeTypeForImage(p) {
  switch (path.extname(p).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".svg":
      return "image/svg+xml";
    case ".bmp":
      return "image/bmp";
    default:
      return "";
  }
}

// Read the identifier (EXTH 113) and doc type (EXTH 501) that Calibre writes
// into a MOBI. The Kindle firmware names the library cover thumbnail
// `system/thumbnails/thumbnail_<113>_<501>_portrait.jpg` from these two.
function parseMobiExth(buf) {
  const idx = buf.indexOf(Buffer.from("EXTH", "ascii"));
  if (idx === -1) return { uuid: null, cdetype: null };
  let p = idx + 4;
  p += 4; // header length
  const count = buf.readUInt32BE(p);
  p += 4;
  let uuid = null;
  let cdetype = null;
  for (let i = 0; i < count; i++) {
    const type = buf.readUInt32BE(p);
    p += 4;
    const len = buf.readUInt32BE(p);
    p += 4;
    const data = buf.slice(p, p + len - 8);
    p += len - 8;
    if (type === 113) uuid = data.toString("utf8");
    else if (type === 501) cdetype = data.toString("utf8");
  }
  return { uuid, cdetype };
}

async function isDirectory(p) {
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch (_e) {
    return false;
  }
}

async function isExecutable(p) {
  try {
    await fsp.access(p, fs.constants.X_OK);
    return true;
  } catch (_e) {
    return false;
  }
}

async function listDir(dir) {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch (_e) {
    return [];
  }
}

// Candidate mount points to scan for a connected Kindle when the user hasn't
// configured a path.
async function detectKindleRoots() {
  const candidates = [];
  const platform = os.platform();
  if (platform === "darwin") {
    for (const e of await listDir("/Volumes")) {
      if (e.isDirectory()) candidates.push(path.join("/Volumes", e.name));
    }
  } else if (platform === "win32") {
    for (let c = 65; c <= 90; c++) {
      candidates.push(`${String.fromCharCode(c)}:\\`);
    }
  } else {
    const bases = ["/mnt", "/media"];
    try {
      const user = os.userInfo().username;
      if (user) bases.push(`/media/${user}`, `/run/media/${user}`);
    } catch (_e) {}
    for (const base of bases) {
      for (const e of await listDir(base)) {
        if (e.isDirectory()) candidates.push(path.join(base, e.name));
      }
    }
  }
  return candidates;
}

function getTitleFromFrontmatter(markdown) {
  const m = markdown.match(/^\s*---\s*\n([\s\S]*?)\n---/);
  if (!m) return null;
  const t = m[1].match(/^title:\s*(.+)$/m);
  if (!t) return null;
  return t[1].trim().replace(/^['"]|['"]$/g, "");
}

function getAuthorFromFrontmatter(markdown) {
  const m = markdown.match(/^\s*---\s*\n([\s\S]*?)\n---/);
  if (!m) return null;
  const a = m[1].match(/^author:\s*(.+)$/m);
  if (!a) return null;
  return a[1].trim().replace(/^['"]|['"]$/g, "");
}

/* ----------------------------------------------------------------------------
 * Auto-generated text cover.
 * ----------------------------------------------------------------------------
 */

function wrapCoverTitle(ctx, text, maxWidth) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const w of words) {
    const candidate = line ? `${line} ${w}` : w;
    if (ctx.measureText(candidate).width <= maxWidth) {
      line = candidate;
    } else {
      if (line) lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

/** Draw a simple centred-title cover and return a JPEG data URL. */
function generateTextCoverPng(title) {
  const outW = 900;
  const outH = 1200; // 3:4, matches the Kindle screen
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, outW, outH);
  ctx.fillStyle = "#000000";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const text = (title || "Untitled").trim();
  const family = "Georgia, 'Times New Roman', 'Bookerly', serif";
  const maxWidth = outW - 200;
  let fontSize = 120;
  let lines = [""];
  while (fontSize > 24) {
    ctx.font = `bold ${fontSize}px ${family}`;
    lines = wrapCoverTitle(ctx, text, maxWidth);
    const tooWide = lines.some((ln) => ctx.measureText(ln).width > maxWidth);
    if (!tooWide) break;
    fontSize -= 4;
  }

  ctx.font = `bold ${fontSize}px ${family}`;
  const lineHeight = fontSize * 1.3;
  const totalH = lineHeight * lines.length;
  let y = (outH - totalH) / 2 + lineHeight / 2;
  for (const ln of lines) {
    ctx.fillText(ln, outW / 2, y);
    y += lineHeight;
  }
  return canvas.toDataURL("image/jpeg", 0.95);
}

async function writeCoverTempFile(dataUrl, prefix = "bookwright-cover") {
  const base64 = dataUrl.split(",")[1];
  const tmp = path.join(
    os.tmpdir(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`
  );
  await fsp.writeFile(tmp, Buffer.from(base64, "base64"));
  return tmp;
}

/* ----------------------------------------------------------------------------
 * Cover image dialog.
 * ----------------------------------------------------------------------------
 */

const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "svg"];

/** Fuzzy-suggests image files from the vault for the cover input. */
class ImageFileSuggest extends AbstractInputSuggest {
  constructor(app, inputEl, onSelect) {
    super(app, inputEl);
    this.onSelect = onSelect;
  }

  getSuggestions(query) {
    const q = query.toLowerCase();
    return this.app.vault
      .getFiles()
      .filter((f) => IMAGE_EXTENSIONS.includes(f.extension.toLowerCase()))
      .filter((f) => !q || f.path.toLowerCase().includes(q))
      .slice(0, 20);
  }

  renderSuggestion(file, el) {
    el.textContent = file.path;
  }

  selectSuggestion(file) {
    this.onSelect(file.path);
    this.close();
  }
}

/**
 * Asks the user for an (optional) cover image before an EPUB export. Resolves
 * to `{ path }` where `path` is a cover path string (or `null` when skipped).
 * The cover is always fitted to the Kindle's 3:4 screen ratio on export.
 */
class CoverModal extends Modal {
  constructor(app, resolve, title) {
    super(app);
    this.resolve = resolve;
    this.settled = false;
    this.title = title || "Untitled";
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Cover image (optional)" });
    contentEl.createEl("p", {
      text: "Add a cover to the EPUB. Skip to export without one.",
      cls: "setting-item-description",
    });

    let textComponent = null;
    new Setting(contentEl)
      .setName("Cover image")
      .setDesc("Vault path or absolute path to a PNG/JPG image.")
      .addText((text) => {
        textComponent = text;
        text.setPlaceholder("covers/my-cover.png");
        text.inputEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter") this.finish(text.getValue());
        });
      });

    new ImageFileSuggest(this.app, textComponent.inputEl, (p) => {
      textComponent.setValue(p);
    });

    const btnRow = contentEl.createDiv();
    btnRow.style.marginTop = "1em";
    btnRow.style.display = "flex";
    btnRow.style.justifyContent = "flex-end";
    btnRow.style.gap = "0.5em";

    const skipBtn = btnRow.createEl("button", { text: "Skip (no cover)" });
    skipBtn.addEventListener("click", () => this.finish(null));

    const genBtn = btnRow.createEl("button", { text: "Generate cover" });
    genBtn.addEventListener("click", () => this.generateCover());

    const okBtn = btnRow.createEl("button", {
      text: "Export with cover",
      cls: "mod-cta",
    });
    okBtn.addEventListener("click", () =>
      this.finish(textComponent ? textComponent.getValue() : "")
    );
  }

  async generateCover() {
    if (this.settled) return;
    const dataUrl = generateTextCoverPng(this.title);
    if (!dataUrl) {
      this.finish(null);
      return;
    }
    try {
      const tmp = await writeCoverTempFile(dataUrl);
      if (this.settled) return; // modal was dismissed while writing
      this.settled = true;
      this.resolve({ path: tmp });
      this.close();
    } catch (e) {
      console.error("Bookwright: failed to generate cover", e);
      new Notice(`Bookwright: failed to generate cover: ${e && e.message ? e.message : e}`);
    }
  }

  finish(value) {
    if (this.settled) return;
    this.settled = true;
    this.resolve({
      path: (value || "").trim() || null,
    });
    this.close();
  }

  onClose() {
    // Esc / clicking the backdrop skips the cover too.
    if (!this.settled) {
      this.settled = true;
      this.resolve({ path: null });
    }
  }
}

/* ----------------------------------------------------------------------------
 * Plugin.
 * ----------------------------------------------------------------------------
 */

const DEFAULT_SETTINGS = {
  pandocPath: "",
  calibrePath: "",
  outputFolder: "",
  kindlePath: "",
  extraArguments: "",
  mermaidScale: 2,
  mermaidTheme: "light",
  mermaidLineWidth: 2.5,
  mermaidHighContrast: true,
  convertAllSvg: true,
  internalLinks: "strip",
  maxImageEdge: 1200,
  grayscaleDither: true,
  grayscaleCover: false,
  glyphsAsImages: true,
  canvasGroupThreshold: 200,
  canvasSortPriority: "vertical",
  palettePng: true,
  jpegQuality: 0.85,
  maxImageWidth: 1200,
};

class BookwrightPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.addSettingTab(new BookwrightSettingTab(this.app, this));

    const run = (fn) =>
      fn().catch((e) => {
        console.error("Bookwright export failed:", e);
        new Notice(`Export failed: ${e && e.message ? e.message : e}`, 15000);
      });

    this.addCommand({
      id: "export-epub-mermaid",
      name: "Export current note as EPUB (Mermaid → images)",
      checkCallback: (checking) => {
        if (!this.app.workspace.getActiveFile()) return false;
        if (checking) return true;
        run(() => this.exportNote());
      },
    });

    this.addCommand({
      id: "export-vault-epub-mermaid",
      name: "Export entire vault as EPUB (Mermaid → images)",
      callback: () => {
        run(() => this.exportVault());
      },
    });

    this.addCommand({
      id: "export-kindle",
      name: "Export current note to Kindle (USB)",
      checkCallback: (checking) => {
        if (!this.app.workspace.getActiveFile()) return false;
        if (checking) return true;
        run(() => this.exportNote(true));
      },
    });

    this.addCommand({
      id: "export-vault-kindle",
      name: "Export entire vault to Kindle (USB)",
      callback: () => {
        run(() => this.exportVault(true));
      },
    });
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  requireLocalVault() {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      new Notice("Bookwright only works with a local (desktop) vault.");
      return null;
    }
    return adapter;
  }

  // Resolve an external CLI tool to a runnable path. A configured path wins;
  // otherwise, on macOS (where the GUI app doesn't inherit a shell PATH with
  // Homebrew), check the Homebrew bin dirs plus any tool-specific locations
  // before falling back to the bare command name resolved from PATH.
  async resolveToolPath(configValue, name, macCandidates = []) {
    if (configValue && configValue.trim()) {
      return configValue.trim();
    }
    if (os.platform() === "darwin") {
      const candidates = [
        `/opt/homebrew/bin/${name}`,
        `/usr/local/bin/${name}`,
        ...macCandidates,
      ];
      for (const c of candidates) {
        if (await isExecutable(c)) return c;
      }
    }
    return name;
  }

  fileContext(file) {
    return {
      path: file.path,
      basename: file.basename,
      parentPath: file.parent ? file.parent.path : "",
    };
  }

  async exportNote(toKindle = false) {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice("No active note.");
      return;
    }
    const adapter = this.requireLocalVault();
    if (!adapter) return;

    new Notice(`Exporting "${file.basename}" to ${toKindle ? "Kindle" : "EPUB"}…`);

    const bodyHtml = await this.renderFileToHtml(file, [], 0);
    const processedBody = this.postProcessLinks(bodyHtml);

    const markdown = await this.app.vault.read(file);
    const title = getTitleFromFrontmatter(markdown) || file.basename;
    const author = getAuthorFromFrontmatter(markdown) || "Unknown";
    const html = buildStandaloneHtml(processedBody, title);

    const fullPath = adapter.getFullPath(file.path);
    let outputFile;
    if (toKindle) {
      outputFile = path.join(
        os.tmpdir(),
        `bookwright-${Date.now()}-${Math.random().toString(36).slice(2)}.epub`
      );
    } else {
      outputFile = fullPath.replace(/\.[^./\\]+$/, "") + ".epub";
      if (this.settings.outputFolder) {
        outputFile = path.join(this.settings.outputFolder, path.basename(outputFile));
      }
    }

    await this.finishExport({
      html,
      title,
      author,
      outputFile,
      cwd: path.dirname(fullPath),
      toKindle,
    });
  }

  async exportVault(toKindle = false) {
    const adapter = this.requireLocalVault();
    if (!adapter) return;

    const files = this.app.vault
      .getFiles()
      .filter((f) => f.extension === "md" || f.extension === "canvas")
      .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));

    if (files.length === 0) {
      new Notice("The vault has no notes or canvases to export.");
      return;
    }

    const vaultName = this.app.vault.getName();
    new Notice(`Exporting entire vault (${files.length} pages) to ${toKindle ? "Kindle" : "EPUB"}…`);

    // Build a synthetic "book" document: one `![[page]]` embed per note/canvas.
    // `renderMarkdownToHtml` then inlines each embed recursively.
    const embeds = files.map((f) => `![[${f.path}]]`).join("\n\n");
    const markdown = `# ${vaultName}\n\n${embeds}\n`;

    const ctx = { path: "__vault__/index.md", basename: vaultName, parentPath: "" };
    const bodyHtml = await this.renderMarkdownToHtml(markdown, ctx, [], 0);
    const html = buildStandaloneHtml(this.postProcessLinks(bodyHtml), vaultName);

    let outputFile;
    if (toKindle) {
      outputFile = path.join(
        os.tmpdir(),
        `bookwright-${Date.now()}-${Math.random().toString(36).slice(2)}.epub`
      );
    } else {
      outputFile = path.join(adapter.getBasePath(), `${vaultName}.epub`);
      if (this.settings.outputFolder) {
        outputFile = path.join(this.settings.outputFolder, `${vaultName}.epub`);
      }
    }

    await this.finishExport({
      html,
      title: vaultName,
      author: "Unknown",
      outputFile,
      cwd: adapter.getBasePath(),
      toKindle,
    });
  }

  async finishExport({ html, title, author, outputFile, cwd, toKindle }) {
    await fsp.mkdir(path.dirname(outputFile), { recursive: true });

    let cover = null;
    const res = await this.promptForCover(title);
    const coverPath = this.resolveCoverPath(res.path);
    if (coverPath) {
      cover = await this.rasterizeCover(
        coverPath,
        !!this.settings.grayscaleCover
      );
    }

    await this.runPandoc(html, outputFile, title, cwd, cover);

    if (toKindle) {
      try {
        await this.syncToKindle(outputFile, title, author, cover);
      } finally {
        // The EPUB is only an intermediate for Kindle sync; drop it.
        fsp.unlink(outputFile).catch(() => {});
      }
    } else {
      new Notice(`Exported to ${outputFile}`);
    }
  }

  promptForCover(title) {
    return new Promise((resolve) => {
      new CoverModal(this.app, resolve, title).open();
    });
  }

  resolveCoverPath(cover) {
    if (!cover) return null;
    const adapter = this.app.vault.adapter;
    if (path.isAbsolute(cover)) return cover;
    const link = this.app.metadataCache.getFirstLinkpathDest(cover, "");
    if (link) return adapter.getFullPath(link.path);
    return adapter.getFullPath(cover);
  }

  async renderFileToHtml(file, parentPaths, depth) {
    if (depth > 10) return "<p><em>(embed depth exceeded)</em></p>";
    const ctx = this.fileContext(file);
    let inner;
    if (file.extension === "canvas") {
      inner = await this.renderCanvasToHtml(file, ctx);
    } else {
      const markdown = await this.app.vault.read(file);
      inner = await this.renderMarkdownToHtml(markdown, ctx, parentPaths, depth);
    }
    return (
      `<div class="bookwright-note" id="${noteId(file.path)}" ` +
      `data-source-dir="${escapeHtml(ctx.parentPath)}">${inner}</div>`
    );
  }

  isCanvasImage(node) {
    return (
      node.type === "file" &&
      /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(node.file || "")
    );
  }

  canvasImageEl(node, ctx) {
    const pathText = node.file || "";
    const target = this.app.metadataCache.getFirstLinkpathDest(
      pathText,
      ctx.parentPath
    );
    const rel = target ? target.path : pathText;
    const img = document.createElement("img");
    img.setAttribute("src", `app://obsidian.md/${rel}`);
    img.setAttribute("alt", pathText);
    img.style.maxWidth = "100%";
    img.style.height = "auto";
    return img;
  }

  canvasTextEl(node) {
    const text = (node.text || "").trim();
    if (!text) return null;
    const div = document.createElement("div");
    div.className = "bookwright-canvas-text";
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (i > 0) div.appendChild(document.createElement("br"));
      div.appendChild(document.createTextNode(line));
    });
    return div;
  }

  appendCanvasGroup(parent, group, model, ctx, level, sortPriority) {
    const heading = Math.min(level, 6);
    const label = group.label || "Group";
    const h = document.createElement(`h${heading}`);
    h.textContent = label;
    parent.appendChild(h);

    const ids = model.children.get(group.id) || [];
    const nodes = ids.map((id) => model.byId.get(id)).filter(Boolean);

    const blocks = [];
    for (const n of nodes) {
      if (n.type === "group") {
        blocks.push({ kind: "group", node: n, y: n.y || 0, x: n.x || 0 });
      } else if (this.isCanvasImage(n)) {
        blocks.push({ kind: "image", node: n, y: n.y || 0, x: n.x || 0 });
      } else if (n.type === "text") {
        blocks.push({ kind: "text", node: n, y: n.y || 0, x: n.x || 0 });
      }
    }
    blocks.sort((a, b) => canvasReadOrder(a, b, sortPriority));

    for (const b of blocks) {
      if (b.kind === "group") {
        this.appendCanvasGroup(parent, b.node, model, ctx, level + 1, sortPriority);
      } else if (b.kind === "image") {
        parent.appendChild(this.canvasImageEl(b.node, ctx));
      } else if (b.kind === "text") {
        const el = this.canvasTextEl(b.node);
        if (el) parent.appendChild(el);
      }
    }
  }

  async renderCanvasToHtml(file, ctx) {
    let data;
    try {
      data = JSON.parse(await this.app.vault.read(file));
    } catch (e) {
      console.error("Bookwright: failed to parse canvas", file.path, e);
      return `<p><em>Could not render canvas: ${escapeHtml(file.basename)}</em></p>`;
    }
    const nodes = (data.nodes || []).filter((n) => n && n.id);
    const model = buildCanvasModel(nodes);
    const title = file.basename.replace(/\.canvas$/i, "");
    const sortPriority = this.settings.canvasSortPriority || "vertical";
    const groupThreshold = this.settings.canvasGroupThreshold || 200;

    const topLevel = nodes.filter((n) => !model.parent.get(n.id));
    const topGroups = topLevel.filter((n) => n.type === "group");
    const topImages = topLevel.filter((n) => this.isCanvasImage(n));
    const topText = topLevel.filter((n) => n.type === "text");

    const blocks = [];
    for (const g of topGroups) {
      blocks.push({ kind: "group", node: g, y: g.y || 0, x: g.x || 0 });
    }
    const clusters = clusterUngroupedImages(topImages, groupThreshold, sortPriority);
    clusters.forEach((cluster, i) => {
      blocks.push({
        kind: "cluster",
        nodes: cluster,
        index: i,
        y: Math.min(...cluster.map((n) => n.y)),
        x: Math.min(...cluster.map((n) => n.x)),
      });
    });
    for (const t of topText) {
      blocks.push({ kind: "text", node: t, y: t.y || 0, x: t.x || 0 });
    }
    blocks.sort((a, b) => canvasReadOrder(a, b, sortPriority));

    const wrapper = document.createElement("div");
    const h1 = document.createElement("h1");
    h1.textContent = title;
    wrapper.appendChild(h1);

    for (const b of blocks) {
      if (b.kind === "group") {
        this.appendCanvasGroup(wrapper, b.node, model, ctx, 2, sortPriority);
      } else if (b.kind === "cluster") {
        const label = `Ungrouped ${String(b.index + 1).padStart(2, "0")}`;
        const h2 = document.createElement("h2");
        h2.textContent = label;
        wrapper.appendChild(h2);
        for (const img of b.nodes) {
          wrapper.appendChild(this.canvasImageEl(img, ctx));
        }
      } else if (b.kind === "text") {
        const el = this.canvasTextEl(b.node);
        if (el) wrapper.appendChild(el);
      }
    }

    this.replaceUnsupportedGlyphs(wrapper);
    await this.processImages(wrapper, ctx);
    fixLocalImages(this, wrapper);
    return wrapper.innerHTML;
  }

  async renderMarkdownToHtml(markdown, ctx, parentPaths, depth) {
    const sourcePath = ctx.parentPath;
    const wrapper = document.createElement("div");
    wrapper.style.cssText =
      "position:absolute;left:-10000px;top:0;width:800px;";
    document.body.appendChild(wrapper);

    const component = new Component();
    try {
      await MarkdownRenderer.renderMarkdown(
        markdown,
        wrapper,
        sourcePath,
        component
      );

      normalizeFootnotes(wrapper);

      await waitForMermaid(wrapper);
      if (mermaidUnrendered(wrapper) > 0) {
        console.warn(
          "Bookwright: some Mermaid diagrams did not render; " +
            "they will appear as code blocks."
        );
      }

      // Assign heading anchors for this note before nested notes are inlined,
      // so ids are scoped to this note's own headings only.
      this.assignNoteHeadingIds(wrapper, noteId(ctx.path));

      this.replaceUnsupportedGlyphs(wrapper);

      await this.inlineEmbeds(wrapper, ctx, parentPaths, depth);
      await this.convertSvgs(wrapper);
      await this.processImages(wrapper, ctx);
      fixLocalImages(this, wrapper);

      wrapper
        .querySelectorAll(".frontmatter, .frontmatter-container")
        .forEach((el) => el.remove());

      return wrapper.innerHTML;
    } finally {
      document.body.removeChild(wrapper);
      component.unload();
    }
  }

  async inlineEmbeds(wrapper, ctx, parentPaths, depth) {
    const embeds = Array.from(
      wrapper.querySelectorAll("span.internal-embed[src]")
    );
    for (const span of embeds) {
      const src = span.getAttribute("src");
      if (!src) continue;
      const target = this.app.metadataCache.getFirstLinkpathDest(
        src,
        ctx.parentPath
      );
      if (!target) continue;
      try {
        if (parentPaths.includes(target.path)) {
          const p = document.createElement("p");
          const em = document.createElement("em");
          em.textContent = target.basename;
          p.appendChild(em);
          span.replaceWith(p);
        } else {
          const newParents = [...parentPaths, ctx.path];
          // renderFileToHtml returns a `<div class="bookwright-note" …>` wrapper.
          const html = await this.renderFileToHtml(
            target,
            newParents,
            depth + 1
          );
          const node = parseHtml(html).firstElementChild;
          if (node) span.replaceWith(document.importNode(node, true));
        }
      } catch (e) {
        console.error("Bookwright: failed to inline embed", e);
      }
    }
  }

  assignNoteHeadingIds(el, noteBase) {
    const seen = new Map();
    el.querySelectorAll("h1, h2, h3, h4, h5, h6").forEach((h) => {
      const slug = headingSlug(h.textContent);
      const n = seen.get(slug) || 0;
      seen.set(slug, n + 1);
      h.setAttribute(
        "id",
        n === 0 ? `${noteBase}-${slug}` : `${noteBase}-${slug}-${n + 1}`
      );
    });
  }

  postProcessLinks(bodyHtml) {
    const container = parseHtml(bodyHtml);
    const mode = this.settings.internalLinks;
    if (mode === "brackets") {
      this.bracketInternalLinks(container);
    } else if (mode === "link") {
      this.linkInternalLinks(container);
    } else {
      this.stripInternalLinks(container);
    }
    // `data-source-dir` is only used while resolving links; drop it from output.
    container
      .querySelectorAll("[data-source-dir]")
      .forEach((el) => el.removeAttribute("data-source-dir"));
    return container.innerHTML;
  }

  stripInternalLinks(container) {
    container.querySelectorAll("a.internal-link").forEach((a) => {
      const span = document.createElement("span");
      span.textContent = a.textContent;
      a.parentNode.replaceChild(span, a);
    });
  }

  bracketInternalLinks(container) {
    container.querySelectorAll("a.internal-link").forEach((a) => {
      const span = document.createElement("span");
      span.textContent = bracketText(a);
      a.parentNode.replaceChild(span, a);
    });
  }

  linkInternalLinks(container) {
    container.querySelectorAll("a.internal-link").forEach((a) => {
      const wrapper = a.closest(".bookwright-note");
      const sourceDir = wrapper
        ? wrapper.getAttribute("data-source-dir") || ""
        : "";
      const linktext =
        a.getAttribute("data-href") || (a.textContent || "").trim();
      const { path: pathPart, heading } = parseLinktext(linktext);

      let noteBase = null;
      if (pathPart) {
        const target = this.app.metadataCache.getFirstLinkpathDest(
          pathPart,
          sourceDir
        );
        if (target) noteBase = noteId(target.path);
      } else if (heading && wrapper) {
        // Same-note heading link such as [[#Introduction]].
        noteBase = wrapper.getAttribute("id") || null;
      }

      let href = null;
      if (noteBase && container.querySelector(`[id="${noteBase}"]`)) {
        if (heading) {
          const anchor = `${noteBase}-${headingSlug(heading)}`;
          href = container.querySelector(`[id="${anchor}"]`)
            ? `#${anchor}`
            : `#${noteBase}`;
        } else {
          href = `#${noteBase}`;
        }
      }

      if (href) {
        a.setAttribute("href", href);
        a.removeAttribute("target");
        a.removeAttribute("rel");
        a.classList.remove("internal-link");
        a.classList.add("bookwright-link");
      } else {
        // Unresolved, or target isn't part of this document: plain text.
        const span = document.createElement("span");
        span.textContent = a.textContent;
        a.parentNode.replaceChild(span, a);
      }
    });
  }

  async convertSvgs(wrapper) {
    let svgs;
    if (this.settings.convertAllSvg) {
      svgs = Array.from(wrapper.querySelectorAll("svg"));
    } else {
      const set = new Set();
      wrapper
        .querySelectorAll(".mermaid, .block-language-mermaid")
        .forEach((c) => {
          const s = c.querySelector("svg");
          if (s) set.add(s);
          else if (c instanceof SVGSVGElement) set.add(c);
        });
      svgs = Array.from(set);
    }

    for (const svg of svgs) {
      if (!svg.isConnected) continue;
      try {
        const { dataUrl, width, height } = await svgToPng(svg, {
          scale: this.settings.mermaidScale,
          theme: this.settings.mermaidTheme,
          edgeMultiplier: this.settings.mermaidLineWidth,
          highContrast: this.settings.mermaidHighContrast,
          palettePng: this.settings.palettePng,
          maxImageWidth: this.settings.maxImageWidth,
        });
        const img = document.createElement("img");
        img.src = dataUrl;
        img.width = width;
        img.height = height;
        img.setAttribute("style", "max-width:100%;height:auto;");
        img.setAttribute("data-bookwright-rendered", "true");
        if (svg.parentNode) svg.parentNode.replaceChild(img, svg);
      } catch (e) {
        console.error("Bookwright: failed to rasterize an SVG:", e);
      }
    }
  }

  loadImageFromBuffer(buf, mimeType) {
    const blob = mimeType ? new Blob([buf], { type: mimeType }) : new Blob([buf]);
    const url = URL.createObjectURL(blob);
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("Failed to decode image"));
      };
      img.src = url;
    });
  }

  applyGrayscaleDither(ctx, w, h) {
    const imageData = ctx.getImageData(0, 0, w, h);
    const data = imageData.data;
    const n = w * h;
    const gray = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const r = data[i * 4];
      const g = data[i * 4 + 1];
      const b = data[i * 4 + 2];
      const a = data[i * 4 + 3] / 255;
      // Composite over white so transparent PNGs dither onto a clean background.
      const R = r * a + 255 * (1 - a);
      const G = g * a + 255 * (1 - a);
      const B = b * a + 255 * (1 - a);
      gray[i] = 0.299 * R + 0.587 * G + 0.114 * B;
    }
    // Floyd–Steinberg error diffusion to 1-bit black & white.
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        const old = gray[idx];
        const nv = old < 128 ? 0 : 255;
        const err = old - nv;
        gray[idx] = nv;
        if (x + 1 < w) gray[idx + 1] += (err * 7) / 16;
        if (y + 1 < h) {
          if (x > 0) gray[idx + w - 1] += (err * 3) / 16;
          gray[idx + w] += (err * 5) / 16;
          if (x + 1 < w) gray[idx + w + 1] += err / 16;
        }
      }
    }
    for (let i = 0; i < n; i++) {
      const v = gray[i] < 128 ? 0 : 255;
      data[i * 4] = v;
      data[i * 4 + 1] = v;
      data[i * 4 + 2] = v;
      data[i * 4 + 3] = 255;
    }
    ctx.putImageData(imageData, 0, 0);
  }

  async processImageFile(file, maxEdge, grayscale) {
    const buf = await this.app.vault.adapter.readBinary(file.path);
    const img = await this.loadImageFromBuffer(buf);
    let w = img.naturalWidth || 1;
    let h = img.naturalHeight || 1;

    if (maxEdge > 0) {
      const longest = Math.max(w, h);
      if (longest > maxEdge) {
        const s = maxEdge / longest;
        w = Math.max(1, Math.round(w * s));
        h = Math.max(1, Math.round(h * s));
      }
    }
    const maxImageWidth = this.settings.maxImageWidth || 0;
    if (maxImageWidth > 0 && w > maxImageWidth) {
      h = Math.max(1, Math.round((h * maxImageWidth) / w));
      w = maxImageWidth;
    }

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not get a 2D canvas context");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    if (grayscale) {
      this.applyGrayscaleDither(ctx, w, h);
      return canvas.toDataURL("image/png");
    }
    return canvas.toDataURL("image/jpeg", this.settings.jpegQuality || 0.85);
  }

  async processImages(wrapper, ctx) {
    const maxEdge = this.settings.maxImageEdge || 0;
    const grayscale = !!this.settings.grayscaleDither;
    if (maxEdge <= 0 && !grayscale) return;

    for (const img of Array.from(wrapper.querySelectorAll("img"))) {
      if (img.getAttribute("data-bookwright-rendered") === "true") continue; // Mermaid/SVG render
      if (img.getAttribute("data-bookwright-image") === "true") continue; // already processed
      if (img.src.startsWith("data:")) continue;
      const m = img.src.match(/^app:\/\/[^/]+\/(.*)$/);
      if (!m) continue;

      let relPath;
      try {
        relPath = decodeURIComponent(m[1]);
      } catch (_e) {
        relPath = m[1];
      }
      let file = this.app.vault.getAbstractFileByPath(relPath);
      if (!(file instanceof TFile)) {
        file = this.app.metadataCache.getFirstLinkpathDest(relPath, ctx.parentPath);
      }
      if (!(file instanceof TFile)) continue;

      try {
        img.src = await this.processImageFile(file, maxEdge, grayscale);
        img.setAttribute("data-bookwright-image", "true");
      } catch (e) {
        console.error("Bookwright: failed to process image", file.path, e);
      }
    }
  }

  replaceUnsupportedGlyphs(container) {
    if (!this.settings.glyphsAsImages) return;
    const walker = document.createTreeWalker(
      container,
      NodeFilter.SHOW_TEXT,
      null
    );
    const textNodes = [];
    let node;
    while ((node = walker.nextNode())) textNodes.push(node);

    for (const node of textNodes) {
      const text = node.nodeValue || "";
      if (!hasUnsupportedGlyph(text)) continue;
      this.replaceGlyphsInTextNode(node, text);
    }
  }

  replaceGlyphsInTextNode(node, text) {
    let fontSize = 16;
    try {
      const cs = getComputedStyle(node.parentElement);
      if (cs && cs.fontSize) fontSize = parseFloat(cs.fontSize) || 16;
    } catch (_e) {}

    const frag = document.createDocumentFragment();
    let normal = "";
    for (const cluster of graphemeClusters(text)) {
      if (!clusterHasUnsupported(cluster)) {
        normal += cluster;
        continue;
      }
      if (normal) {
        frag.appendChild(document.createTextNode(normal));
        normal = "";
      }
      const dataUrl = renderGlyphToPng(cluster, fontSize);
      if (dataUrl) {
        const img = document.createElement("img");
        img.src = dataUrl;
        img.alt = cluster;
        img.setAttribute("class", "bookwright-glyph");
        img.setAttribute(
          "style",
          "height:1.15em;width:auto;vertical-align:-0.2em;"
        );
        // Intrinsic size fallback (1x) in case a reader drops inline styles.
        const s = Math.max(8, Math.round(fontSize));
        img.width = s;
        img.height = Math.round(s * 1.3);
        frag.appendChild(img);
      } else {
        frag.appendChild(document.createTextNode(cluster));
      }
    }
    if (normal) frag.appendChild(document.createTextNode(normal));
    if (node.parentNode) node.parentNode.replaceChild(frag, node);
  }

  async rasterizeCover(absPath, grayscale) {
    const buf = await fsp.readFile(absPath);
    const img = await this.loadImageFromBuffer(buf, mimeTypeForImage(absPath));
    const sw = img.naturalWidth || 1;
    const sh = img.naturalHeight || 1;

    // Always fit to the Kindle's 3:4 screen ratio.
    const target = 3 / 4;
    const srcRatio = sw / sh;
    let sx = 0;
    let sy = 0;
    let cw = sw;
    let ch = sh;
    if (srcRatio > target) {
      cw = sh * target; // too wide: crop the sides
      sx = (sw - cw) / 2;
    } else {
      ch = sw / target; // too tall: crop the top/bottom
      sy = (sh - ch) / 2;
    }

    const outW = 900;
    const outH = 1200;
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not get a 2D canvas context");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(img, sx, sy, cw, ch, 0, 0, outW, outH);

    let dataUrl;
    let ext;
    if (grayscale) {
      this.applyGrayscaleDither(ctx, outW, outH);
      dataUrl = canvas.toDataURL("image/png");
      ext = "png";
    } else {
      dataUrl = canvas.toDataURL("image/jpeg", 0.92);
      ext = "jpg";
    }

    const tmp = path.join(
      os.tmpdir(),
      `bookwright-cover-${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`
    );
    await fsp.writeFile(tmp, Buffer.from(dataUrl.split(",")[1], "base64"));
    return tmp;
  }

  async runPandoc(html, outputFile, title, cwd, cover) {
    const pandocPath = await this.resolveToolPath(
      this.settings.pandocPath,
      "pandoc"
    );

    const args = ["--from", "html", "--to", "epub"];
    args.push("-o", outputFile);
    args.push("--metadata", `title=${title}`);
    if (this.settings.extraArguments) {
      args.push(...tokenizeArgs(this.settings.extraArguments));
    }
    if (cover) {
      args.push("--epub-cover-image", cover);
    }

    // `spawn` with an argument array (never a shell string) keeps arguments
    // from being interpreted by a shell, and the HTML is piped over stdin so no
    // temporary input file is written to disk.
    await new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(pandocPath, args, { cwd });
      } catch (e) {
        reject(e);
        return;
      }
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d.toString()));
      child.on("error", (e) => {
        reject(
          new Error(
            e.code === "ENOENT"
              ? "Pandoc was not found. Install it (e.g. `brew install pandoc` on macOS) or set the Pandoc path in settings."
              : e.message
          )
        );
      });
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(stderr.trim() || `Pandoc exited with code ${code}`));
      });
      // Pandoc can exit before consuming all of stdin (e.g. on bad arguments);
      // that's already surfaced by the `close` handler above.
      child.stdin.on("error", (e) => {
        if (e.code !== "EPIPE") reject(e);
      });
      child.stdin.end(html);
    });
  }

  async syncToKindle(epubPath, title, author, cover) {
    const documentsDir = await this.findKindleDocuments();
    if (!documentsDir) {
      new Notice(
        "Bookwright: no connected Kindle found. Connect it over USB or set the Kindle path in settings.",
        12000
      );
      return false;
    }

    const mobiPath = await this.convertEpubToMobi(epubPath, cover);
    try {
      // Place the book in an author-named subfolder like Calibre does.
      const authorDir = path.join(
        documentsDir,
        sanitizeFileName(author || "Unknown")
      );
      await fsp.mkdir(authorDir, { recursive: true });
      const target = path.join(authorDir, `${sanitizeFileName(title)}.mobi`);
      await fsp.copyFile(mobiPath, target);

      if (cover) {
        try {
          await this.writeKindleThumbnail(mobiPath, cover, documentsDir);
        } catch (e) {
          console.error("Bookwright: failed to write Kindle cover thumbnail", e);
        }
      }

      new Notice(`Sent to Kindle: ${path.basename(target)}`);
      return true;
    } finally {
      fsp.unlink(mobiPath).catch(() => {});
    }
  }

  // Best-effort: write the cover into the Kindle's `system/thumbnails/` cache
  // (the library tile is drawn from that cache on USB-mass-storage Kindles),
  // using the same filename Calibre derives from the MOBI's EXTH 113 + 501.
  // Note: newer MTP Kindles (Paperwhite 11+, Oasis 3, Scribe) may not expose
  // this folder over a plain filesystem mount, so this silently does nothing
  // there; those devices use a `kindle:embed:` thumbnail instead.
  async writeKindleThumbnail(mobiPath, coverPath, documentsDir) {
    const { uuid, cdetype } = parseMobiExth(await fsp.readFile(mobiPath));
    if (!uuid || !cdetype) return;

    const root = path.dirname(documentsDir);
    const name = `thumbnail_${uuid}_${cdetype}_portrait.jpg`;
    const jpeg = await this.makeThumbnail(coverPath);

    const thumbDir = path.join(root, "system", "thumbnails");
    await fsp.mkdir(thumbDir, { recursive: true });
    await fsp.writeFile(path.join(thumbDir, name), jpeg);

    // Backup so Amazon's cover-destruction bug can be recovered from.
    const bugDir = path.join(root, "amazon-cover-bug");
    await fsp.mkdir(bugDir, { recursive: true });
    await fsp.writeFile(path.join(bugDir, name), jpeg);
  }

  // Rasterise the cover to a small JPEG thumbnail (Calibre uses ~500px tall).
  async makeThumbnail(coverPath) {
    const buf = await fsp.readFile(coverPath);
    const img = await this.loadImageFromBuffer(buf, mimeTypeForImage(coverPath));
    const sw = img.naturalWidth || 1;
    const sh = img.naturalHeight || 1;
    const outH = 500;
    const outW = Math.max(1, Math.round((sw * outH) / sh));

    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not get a 2D canvas context");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(img, 0, 0, outW, outH);

    const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    return Buffer.from(dataUrl.split(",")[1], "base64");
  }

  async findKindleDocuments() {
    const configured = (this.settings.kindlePath || "").trim();
    if (configured) {
      const docs = path.join(configured, "documents");
      if (await isDirectory(docs)) return docs;
      if (await isDirectory(configured)) return configured;
      return null;
    }
    for (const root of await detectKindleRoots()) {
      const docs = path.join(root, "documents");
      if (await isDirectory(docs)) return docs;
    }
    return null;
  }

  async convertEpubToMobi(epubPath, cover) {
    const converter = await this.resolveToolPath(
      this.settings.calibrePath,
      "ebook-convert",
      [
        "/Applications/calibre.app/Contents/MacOS/ebook-convert",
        path.join(
          os.homedir(),
          "Applications",
          "calibre.app",
          "Contents",
          "MacOS",
          "ebook-convert"
        ),
      ]
    );
    const outPath = path.join(
      os.tmpdir(),
      `bookwright-${Date.now()}-${Math.random().toString(36).slice(2)}.mobi`
    );
    // Dual-format (MOBI7 + KF8) with a `.mobi` extension: the Kindle only draws
    // the library thumbnail from the embedded cover for `.mobi` files, not for
    // KF8-only `.azw3` files, while `both` keeps the better KF8 rendering.
    const args = [epubPath, outPath, "--mobi-file-type", "both"];
    if (cover) args.push("--cover", cover);
    await this.runConverter(converter, args);
    return outPath;
  }

  async runConverter(converterPath, args) {
    await new Promise((resolve, reject) => {
      let child;
      try {
        // Discard ebook-convert's verbose progress on stdout; keep stderr for
        // error reporting (and avoid stdout backpressure blocking the process).
        child = spawn(converterPath, args, {
          stdio: ["ignore", "ignore", "pipe"],
        });
      } catch (e) {
        reject(e);
        return;
      }
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d.toString()));
      child.on("error", (e) => {
        reject(
          new Error(
            e.code === "ENOENT"
              ? "Calibre's ebook-convert was not found. Install Calibre (it includes ebook-convert) or set the Calibre ebook-convert path in settings."
              : e.message
          )
        );
      });
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(stderr.trim() || `ebook-convert exited with code ${code}`));
      });
    });
  }
}

/* ----------------------------------------------------------------------------
 * Settings tab.
 * ----------------------------------------------------------------------------
 */

class BookwrightSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Pandoc path")
      .setDesc(
        'Leave blank to use "pandoc" on your PATH, or set an absolute path (e.g. /opt/homebrew/bin/pandoc).'
      )
      .addText((text) =>
        text
          .setPlaceholder("pandoc")
          .setValue(this.plugin.settings.pandocPath)
          .onChange(async (value) => {
            this.plugin.settings.pandocPath = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Calibre ebook-convert path")
      .setDesc(
        'Path to Calibre\'s "ebook-convert". Leave blank to use it from your PATH. Used for Kindle USB sync.'
      )
      .addText((text) =>
        text
          .setPlaceholder("ebook-convert")
          .setValue(this.plugin.settings.calibrePath)
          .onChange(async (value) => {
            this.plugin.settings.calibrePath = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Export folder")
      .setDesc(
        "Absolute path to save exports to. Leave blank to save next to the note."
      )
      .addText((text) =>
        text
          .setPlaceholder("same as note")
          .setValue(this.plugin.settings.outputFolder)
          .onChange(async (value) => {
            this.plugin.settings.outputFolder = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Kindle path")
      .setDesc(
        "Path to your Kindle (its mount point or documents folder). Leave blank to auto-detect it when connected over USB."
      )
      .addText((text) =>
        text
          .setPlaceholder("auto-detect")
          .setValue(this.plugin.settings.kindlePath)
          .onChange(async (value) => {
            this.plugin.settings.kindlePath = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Extra Pandoc arguments")
      .setDesc(
        'Extra CLI arguments, e.g. --epub-cover-image "/path/cover.jpg". Quotes are respected.'
      )
      .addTextArea((text) =>
        text
          .setPlaceholder("--epub-cover-image cover.jpg")
          .setValue(this.plugin.settings.extraArguments)
          .onChange(async (value) => {
            this.plugin.settings.extraArguments = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Mermaid image scale")
      .setDesc(
        "Resolution multiplier for the generated PNG images (1–4). Higher is sharper but larger."
      )
      .addSlider((slider) =>
        slider
          .setLimits(1, 4, 1)
          .setValue(this.plugin.settings.mermaidScale)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.mermaidScale = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Mermaid theme")
      .setDesc(
        'Light is best for Kindle/paper. "Match Obsidian" uses your current app theme.'
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption("light", "Light")
          .addOption("dark", "Dark")
          .addOption("follow", "Match Obsidian")
          .setValue(this.plugin.settings.mermaidTheme)
          .onChange(async (value) => {
            this.plugin.settings.mermaidTheme = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Mermaid line width")
      .setDesc(
        "Multiplier for Mermaid connection lines (edges). 1 = normal, 2 = double thickness. Node borders are unchanged."
      )
      .addSlider((slider) =>
        slider
          .setLimits(1, 3, 0.1)
          .setValue(this.plugin.settings.mermaidLineWidth)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.mermaidLineWidth = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Mermaid high contrast")
      .setDesc(
        "Force Mermaid diagrams to black outlines, black lines and black text on a white background."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.mermaidHighContrast)
          .onChange(async (value) => {
            this.plugin.settings.mermaidHighContrast = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Convert all SVG to images")
      .setDesc(
        "Rasterize every SVG diagram, not just Mermaid. Recommended for Kindle, which has poor SVG support."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.convertAllSvg)
          .onChange(async (value) => {
            this.plugin.settings.convertAllSvg = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Limit image edge")
      .setDesc(
        "Shrink embedded images (photos, screenshots) so their longest edge is at most this many pixels. 0 = no limit. Does not affect Mermaid diagrams."
      )
      .addText((text) =>
        text
          .setPlaceholder("0")
          .setValue(String(this.plugin.settings.maxImageEdge))
          .onChange(async (value) => {
            const n = parseInt(value, 10);
            this.plugin.settings.maxImageEdge =
              Number.isFinite(n) && n > 0 ? n : 0;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Black & white + dither images")
      .setDesc(
        "Convert embedded images to dithered 1-bit black & white for better compression and contrast on Kindle. Does not affect Mermaid diagrams."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.grayscaleDither)
          .onChange(async (value) => {
            this.plugin.settings.grayscaleDither = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Black & white cover")
      .setDesc(
        "Convert the cover to a dithered 1-bit black & white PNG for maximum contrast on Kindle."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.grayscaleCover)
          .onChange(async (value) => {
            this.plugin.settings.grayscaleCover = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Palette PNG for diagrams")
      .setDesc(
        "Encode Mermaid/SVG diagrams as indexed (palette) PNGs, which are much smaller than full-colour PNGs with no visible loss."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.palettePng)
          .onChange(async (value) => {
            this.plugin.settings.palettePng = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("JPEG quality")
      .setDesc(
        "Quality for resized photos (0.6–0.95). Lower is smaller; 0.85 is a good balance."
      )
      .addSlider((slider) =>
        slider
          .setLimits(0.6, 0.95, 0.05)
          .setValue(this.plugin.settings.jpegQuality)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.jpegQuality = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max image width")
      .setDesc(
        "Cap the width (px) of exported images. 0 = no cap. Set to ~1200 to match a Kindle screen without losing on-device sharpness."
      )
      .addText((text) =>
        text
          .setPlaceholder("0")
          .setValue(String(this.plugin.settings.maxImageWidth))
          .onChange(async (value) => {
            const n = parseInt(value, 10);
            this.plugin.settings.maxImageWidth =
              Number.isFinite(n) && n > 0 ? n : 0;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Emoji & symbols as images")
      .setDesc(
        "Rasterize emoji and special symbols (like ❌ ✅ ⚠) that Kindle's fonts can't render into inline images, so they show on every e-reader."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.glyphsAsImages)
          .onChange(async (value) => {
            this.plugin.settings.glyphsAsImages = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Internal links")
      .setDesc(
        "How [[wiki-links]] are handled in exports. \"Link them\" turns links to other exported notes into clickable EPUB links; links whose target isn't in the export are shown as plain text."
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption("strip", "Remove (plain text)")
          .addOption("brackets", "Keep [[brackets]]")
          .addOption("link", "Link them")
          .setValue(this.plugin.settings.internalLinks)
          .onChange(async (value) => {
            this.plugin.settings.internalLinks = value;
            await this.plugin.saveSettings();
          })
      );

    containerEl.createEl("h3", { text: "Canvas" });

    new Setting(containerEl)
      .setName("Canvas sort priority")
      .setDesc(
        "Order of images and groups inside a canvas: top-down first, or left-to-right first."
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption("vertical", "Vertical (top-down)")
          .addOption("horizontal", "Horizontal (left-to-right)")
          .setValue(this.plugin.settings.canvasSortPriority)
          .onChange(async (value) => {
            this.plugin.settings.canvasSortPriority = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Canvas grouping threshold")
      .setDesc(
        "Maximum gap (px) between ungrouped images for them to be clustered into an \"Ungrouped NN\" section."
      )
      .addSlider((slider) =>
        slider
          .setLimits(50, 1000, 25)
          .setValue(this.plugin.settings.canvasGroupThreshold)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.canvasGroupThreshold = value;
            await this.plugin.saveSettings();
          })
      );
  }
}

// Obsidian loads the plugin class from module.exports.default.
module.exports = { default: BookwrightPlugin };
