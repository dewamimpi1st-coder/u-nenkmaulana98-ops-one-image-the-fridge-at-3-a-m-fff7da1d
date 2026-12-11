// One Image: The Fridge at 3 A.M.
// A deterministic, standard-library-only cartoon renderer.
// It draws one 1024x1024 frame: the fridge light catches the cake
// with a slice missing and frosting all over its mouth, while the
// milk carton shines a flashlight and the cheese points. The cake,
// caught red-handed at poker night, insists: "I CAME LIKE THIS."
//
// No external assets, no fonts, no randomness without a fixed seed,
// no network. The same bytes come out on every run.

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const W = 1024;
const H = 1024;
const SS = 2; // supersampling factor for anti-aliased edges
const SW = W * SS;
const SH = H * SS;

// ---------------------------------------------------------------- canvas
const buf = new Float32Array(SW * SH * 3);

type RGB = [number, number, number];

function hex(s: string): RGB {
  return [
    parseInt(s.slice(1, 3), 16),
    parseInt(s.slice(3, 5), 16),
    parseInt(s.slice(5, 7), 16),
  ];
}

function blendPx(x: number, y: number, c: RGB, a: number): void {
  if (x < 0 || y < 0 || x >= SW || y >= SH || a <= 0) return;
  const i = (y * SW + x) * 3;
  const ia = 1 - a;
  buf[i] = buf[i] * ia + c[0] * a;
  buf[i + 1] = buf[i + 1] * ia + c[1] * a;
  buf[i + 2] = buf[i + 2] * ia + c[2] * a;
}

// Iterate the supersampled bounding box of a logical-coordinate shape;
// fn receives logical coordinates and returns coverage alpha 0..1.
function paint(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  c: RGB,
  alpha: number,
  fn: (lx: number, ly: number) => boolean,
): void {
  const sx0 = Math.max(0, Math.floor(x0 * SS));
  const sy0 = Math.max(0, Math.floor(y0 * SS));
  const sx1 = Math.min(SW - 1, Math.ceil(x1 * SS));
  const sy1 = Math.min(SH - 1, Math.ceil(y1 * SS));
  for (let y = sy0; y <= sy1; y++) {
    const ly = (y + 0.5) / SS;
    for (let x = sx0; x <= sx1; x++) {
      const lx = (x + 0.5) / SS;
      if (fn(lx, ly)) blendPx(x, y, c, alpha);
    }
  }
}

function rect(x: number, y: number, w: number, h: number, c: RGB, a = 1): void {
  paint(x, y, x + w, y + h, c, a, (lx, ly) => lx >= x && lx < x + w && ly >= y && ly < y + h);
}

function rrect(x: number, y: number, w: number, h: number, r: number, c: RGB, a = 1): void {
  paint(x, y, x + w, y + h, c, a, (lx, ly) => {
    const cx = Math.max(x + r, Math.min(lx, x + w - r));
    const cy = Math.max(y + r, Math.min(ly, y + h - r));
    const dx = lx - cx;
    const dy = ly - cy;
    return dx * dx + dy * dy <= r * r;
  });
}

function ellipse(cx: number, cy: number, rx: number, ry: number, c: RGB, a = 1): void {
  paint(cx - rx, cy - ry, cx + rx, cy + ry, c, a, (lx, ly) => {
    const dx = (lx - cx) / rx;
    const dy = (ly - cy) / ry;
    return dx * dx + dy * dy <= 1;
  });
}

function ring(cx: number, cy: number, rx: number, ry: number, t: number, c: RGB, a = 1): void {
  paint(cx - rx, cy - ry, cx + rx, cy + ry, c, a, (lx, ly) => {
    const dx = (lx - cx) / rx;
    const dy = (ly - cy) / ry;
    const d = dx * dx + dy * dy;
    const inner = 1 - t / Math.min(rx, ry);
    return d <= 1 && d >= inner * inner;
  });
}

function circle(cx: number, cy: number, r: number, c: RGB, a = 1): void {
  ellipse(cx, cy, r, r, c, a);
}

type Pt = [number, number];

function poly(pts: Pt[], c: RGB, a = 1): void {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) {
    x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]);
    x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]);
  }
  paint(x0, y0, x1, y1, c, a, (lx, ly) => {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i][0], yi = pts[i][1];
      const xj = pts[j][0], yj = pts[j][1];
      if (yi > ly !== yj > ly && lx < ((xj - xi) * (ly - yi)) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
    return inside;
  });
}

// Thick line segment with round caps.
function capsule(x0: number, y0: number, x1: number, y1: number, t: number, c: RGB, a = 1): void {
  const r = t / 2;
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len2 = dx * dx + dy * dy || 1;
  paint(
    Math.min(x0, x1) - r, Math.min(y0, y1) - r,
    Math.max(x0, x1) + r, Math.max(y0, y1) + r,
    c, a,
    (lx, ly) => {
      let u = ((lx - x0) * dx + (ly - y0) * dy) / len2;
      u = Math.max(0, Math.min(1, u));
      const px = x0 + u * dx - lx;
      const py = y0 + u * dy - ly;
      return px * px + py * py <= r * r;
    },
  );
}

// Arc stroke, angles in radians.
function arc(cx: number, cy: number, r: number, a0: number, a1: number, t: number, c: RGB, alpha = 1): void {
  const steps = Math.max(8, Math.floor(Math.abs(a1 - a0) * r / 4));
  let px = cx + r * Math.cos(a0);
  let py = cy + r * Math.sin(a0);
  for (let i = 1; i <= steps; i++) {
    const ang = a0 + ((a1 - a0) * i) / steps;
    const nx = cx + r * Math.cos(ang);
    const ny = cy + r * Math.sin(ang);
    capsule(px, py, nx, ny, t, c, alpha);
    px = nx; py = ny;
  }
}

// Sector (pie slice) of a circle.
function sector(cx: number, cy: number, r: number, a0: number, a1: number, c: RGB, alpha = 1): void {
  const pts: Pt[] = [[cx, cy]];
  const steps = 40;
  for (let i = 0; i <= steps; i++) {
    const ang = a0 + ((a1 - a0) * i) / steps;
    pts.push([cx + r * Math.cos(ang), cy + r * Math.sin(ang)]);
  }
  poly(pts, c, alpha);
}

// Rotated rectangle centred at (cx, cy).
function rotRect(cx: number, cy: number, w: number, h: number, ang: number, c: RGB, a = 1): void {
  const cos = Math.cos(ang);
  const sin = Math.sin(ang);
  const pts: Pt[] = [];
  for (const [ox, oy] of [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]] as Pt[]) {
    pts.push([cx + ox * cos - oy * sin, cy + ox * sin + oy * cos]);
  }
  poly(pts, c, a);
}

// ------------------------------------------------------------- tiny font
// Hand-drawn 5x7 bitmap glyphs, only the characters the scene needs.
const GLYPHS: Record<string, string[]> = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

function textWidth(s: string, scale: number): number {
  return s.length * 6 * scale - scale;
}

function drawText(s: string, cx: number, y: number, scale: number, c: RGB): void {
  let x = cx - textWidth(s, scale) / 2;
  for (const ch of s) {
    const g = GLYPHS[ch] || GLYPHS[" "];
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (g[row][col] === "1") {
          // Slightly rounded pixels read friendlier at thumbnail size.
          rrect(x + col * scale, y + row * scale, scale, scale, scale * 0.32, c);
        }
      }
    }
    x += 6 * scale;
  }
}

// ------------------------------------------------------------ seeded rng
let seed = 0x3a11ce;
function rnd(): number {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}

// ---------------------------------------------------------------- palette
const INK = hex("#17233b");
const WALL_TOP = hex("#123a52");
const WALL_BOT = hex("#081c2e");
const SHELF = hex("#9fd8e8");
const SHELF_DARK = hex("#4d87a3");
const CREAM = hex("#fff6e3");
const PINK = hex("#ff7fa5");
const PINK_DARK = hex("#e14e7e");
const SPONGE = hex("#ffd98a");
const SPONGE_DARK = hex("#e8a94e");
const CHOC = hex("#6b3a24");
const MILK_BLUE = hex("#2f7fd0");
const CHEESE = hex("#ffc93c");
const CHEESE_DARK = hex("#e09a1f");
const GLOW = hex("#ffe9a8");

// ------------------------------------------------------------------- eyes
function eye(cx: number, cy: number, r: number, lookX: number, lookY: number, wide = false): void {
  ellipse(cx, cy, r * (wide ? 0.92 : 0.82), r, hex("#ffffff"));
  ring(cx, cy, r * (wide ? 0.92 : 0.82), r, 3, INK, 0.55);
  circle(cx + lookX * r * 0.42, cy + lookY * r * 0.42, r * 0.46, INK);
  circle(cx + lookX * r * 0.42 + r * 0.16, cy + lookY * r * 0.42 - r * 0.18, r * 0.15, hex("#ffffff"));
}

function brow(x0: number, y0: number, x1: number, y1: number): void {
  capsule(x0, y0, x1, y1, 9, INK);
}

function sweat(cx: number, cy: number, s: number): void {
  const pts: Pt[] = [];
  for (let i = 0; i <= 24; i++) {
    const t = (i / 24) * Math.PI * 2;
    const rr = s * (0.55 + 0.45 * Math.sin(t));
    pts.push([cx + rr * Math.cos(t) * 0.72, cy - rr * Math.sin(t) - s * 0.35 * Math.max(0, Math.sin(t))]);
  }
  poly(pts, hex("#7fd4ff"), 0.95);
  circle(cx - s * 0.18, cy + s * 0.12, s * 0.16, hex("#ffffff"), 0.9);
}

// ------------------------------------------------------------------ scene
function background(): void {
  // Fridge interior wall, vertical gradient.
  for (let y = 0; y < H; y += 4) {
    const t = y / H;
    const c: RGB = [
      WALL_TOP[0] + (WALL_BOT[0] - WALL_TOP[0]) * t,
      WALL_TOP[1] + (WALL_BOT[1] - WALL_TOP[1]) * t,
      WALL_TOP[2] + (WALL_BOT[2] - WALL_TOP[2]) * t,
    ];
    rect(0, y, W, 4, c);
  }
  // Inner walls of the fridge box.
  rect(0, 0, 34, H, hex("#0a2a40"));
  rect(W - 34, 0, 34, H, hex("#0a2a40"));
  rect(0, 0, W, 30, hex("#0e3550"));
  capsule(34, 30, 34, H, 4, hex("#2b6a8c"), 0.8);
  capsule(W - 34, 30, W - 34, H, 4, hex("#2b6a8c"), 0.8);

  // Fridge light, top-left, with a soft halo.
  for (let r = 190; r > 30; r -= 16) {
    circle(128, 92, r, GLOW, 0.045);
  }
  rrect(84, 44, 88, 26, 10, hex("#37415c"));
  circle(128, 96, 34, hex("#fff3c4"));
  circle(116, 84, 12, hex("#ffffff"), 0.9);
  ring(128, 96, 34, 34, 5, hex("#d9b45c"), 0.9);

  // Top shelf with sleepy jars in silhouette.
  shelf(268);
  jar(120, 268, 62, 104, hex("#1d5a74"));
  jar(206, 268, 50, 82, hex("#276b84"));
  jar(828, 268, 58, 96, hex("#1d5a74"));
  jar(904, 268, 46, 76, hex("#276b84"));
  // One jar lid askew, as if it was just rummaged.
  rotRect(151, 158, 66, 16, -0.32, hex("#d9536a"));

  // Main shelf the cast stands on, plus the crisper below.
  shelf(806);
  rrect(70, 856, 884, 128, 22, hex("#0d3049"));
  rrect(70, 856, 884, 128, 22, hex("#ffffff"), 0.05);
  capsule(70, 884, 954, 884, 5, hex("#2b6a8c"), 0.7);
  // Sleepy vegetables behind crisper glass.
  circle(180, 946, 34, hex("#3f9e4d"), 0.55);
  circle(252, 958, 26, hex("#e2703a"), 0.55);
  circle(760, 950, 30, hex("#3f9e4d"), 0.5);
  circle(838, 942, 24, hex("#c94f6d"), 0.5);
}

function shelf(y: number): void {
  rect(34, y, W - 68, 16, SHELF);
  rect(34, y + 16, W - 68, 10, SHELF_DARK);
  rect(34, y, W - 68, 4, hex("#e8fbff"), 0.9);
  for (let x = 70; x < W - 60; x += 56) {
    capsule(x, y + 5, x + 30, y + 5, 3, hex("#ffffff"), 0.35);
  }
}

function jar(cx: number, shelfY: number, w: number, h: number, c: RGB): void {
  rrect(cx - w / 2, shelfY - h, w, h, 12, c);
  rrect(cx - w / 2 + 7, shelfY - h + 12, 10, h - 30, 5, hex("#ffffff"), 0.22);
  rect(cx - w / 2 - 3, shelfY - h - 14, w + 6, 16, hex("#123f57"));
}

function clock(): void {
  const cx = 888;
  const cy = 142;
  circle(cx, cy, 66, hex("#0a2438"));
  circle(cx, cy, 60, CREAM);
  ring(cx, cy, 60, 60, 7, hex("#d9536a"));
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const big = i % 3 === 0;
    capsule(
      cx + Math.cos(a) * (big ? 42 : 48), cy + Math.sin(a) * (big ? 42 : 48),
      cx + Math.cos(a) * 53, cy + Math.sin(a) * 53,
      big ? 6 : 3, INK,
    );
  }
  // 3:00 sharp. Minute hand up, hour hand right.
  capsule(cx, cy, cx, cy - 44, 8, INK);
  capsule(cx, cy, cx + 34, cy, 10, INK);
  circle(cx, cy, 8, hex("#d9536a"));
}

// ------------------------------------------------------------- milk guard
function milkCarton(): void {
  const x = 84;
  const w = 178;
  const top = 392;
  const bot = 806;
  // Soft shadow on the shelf.
  ellipse(x + w / 2, bot + 6, 104, 16, hex("#04121f"), 0.45);
  // Gabled top.
  poly([[x, top], [x + w / 2, top - 88], [x + w, top]], hex("#e8f2fb"));
  poly([[x + w / 2, top - 88], [x + w, top], [x + w / 2, top]], hex("#cfe3f5"));
  capsule(x, top, x + w / 2, top - 88, 7, INK, 0.75);
  capsule(x + w / 2, top - 88, x + w, top, 7, INK, 0.75);
  // Body.
  rrect(x, top, w, bot - top, 14, hex("#f4f9ff"));
  rect(x + w - 34, top + 6, 28, bot - top - 12, hex("#d7e8f7"));
  capsule(x + 3, top + 8, x + 3, bot - 8, 6, INK, 0.65);
  capsule(x + w - 3, top + 8, x + w - 3, bot - 8, 6, INK, 0.65);
  // Blue label band with the word MILK.
  rect(x + 8, 618, w - 16, 108, MILK_BLUE);
  rect(x + 8, 618, w - 16, 14, hex("#7cc0f2"));
  drawText("MILK", x + w / 2, 652, 6, hex("#ffffff"));
  // Suspicious eyes, locked on the cake.
  brow(x + 34, 452, x + 76, 470);
  brow(x + 142, 452, x + 104, 470);
  eye(x + 58, 506, 27, 1, 0.1);
  eye(x + 122, 506, 27, 1, 0.1);
  // Flat, unimpressed mouth.
  capsule(x + 66, 574, x + 116, 574, 8, INK);
  // Rosy cheek, because even the night guard is cute.
  ellipse(x + 38, 552, 17, 11, PINK, 0.55);
  // Pointing arm (left) and flashlight arm (right).
  capsule(x + 10, 640, x - 34, 572, 20, hex("#f4f9ff"));
  capsule(x + 10, 640, x - 34, 572, 20, INK, 0.18);
  circle(x - 38, 566, 15, CREAM);
  capsule(x + w - 6, 656, 306, 600, 21, hex("#f4f9ff"));
  circle(310, 598, 16, CREAM);
  // Little shoes.
  ellipse(x + 46, bot + 4, 34, 13, hex("#d9536a"));
  ellipse(x + w - 46, bot + 4, 34, 13, hex("#d9536a"));
}

function flashlightAndBeam(): void {
  // Beam first (under the torch body, over the scene).
  poly([[338, 574], [688, 470], [716, 700], [338, 624]], GLOW, 0.12);
  poly([[338, 586], [664, 512], [684, 664], [338, 614]], hex("#fff6cf"), 0.10);
  ellipse(648, 588, 104, 116, GLOW, 0.07);
  // Torch body, angled at the cake.
  rotRect(316, 599, 62, 34, 0.10, hex("#37415c"));
  rotRect(316, 599, 62, 12, 0.10, hex("#59678a"));
  poly([[344, 576], [372, 584], [372, 618], [344, 626]], hex("#ffb43c"));
  ellipse(372, 601, 9, 18, hex("#fff3c4"));
}

// ------------------------------------------------------------------- cake
function cake(): void {
  const cx = 548;
  const cy = 588;
  const r = 196;
  // Plate.
  ellipse(cx, 800, 238, 34, hex("#04121f"), 0.4);
  ellipse(cx, 790, 238, 36, hex("#dceef7"));
  ellipse(cx, 784, 238, 34, hex("#ffffff"));
  ellipse(cx, 786, 178, 24, hex("#c3dde9"));

  // Arms up in a shrug, behind the body.
  capsule(cx - r + 26, cy + 66, cx - r - 52, cy - 6, 22, PINK_DARK);
  circle(cx - r - 58, cy - 14, 19, CREAM);
  capsule(cx + r - 30, cy + 92, cx + r + 44, cy + 26, 22, PINK_DARK);
  circle(cx + r + 50, cy + 20, 19, CREAM);

  // Body: pink frosting shell, cream face.
  circle(cx, cy, r, PINK);
  circle(cx, cy, r - 26, hex("#fff1dc"));
  // Frosting drips around the rim.
  for (let i = 0; i < 26; i++) {
    const a = (i / 26) * Math.PI * 2 + 0.1;
    const drip = 16 + ((i * 37) % 22);
    circle(cx + Math.cos(a) * (r - 30), cy + Math.sin(a) * (r - 30), drip, PINK);
  }
  circle(cx, cy, r - 52, hex("#fff7ea"));

  // Sprinkles, fixed seed so every run matches.
  const sprinkleCols = [hex("#ff5d8f"), hex("#2f7fd0"), hex("#ffc93c"), hex("#3fbf72"), hex("#9b5de5")];
  for (let i = 0; i < 56; i++) {
    const a = rnd() * Math.PI * 2;
    const rr = 62 + rnd() * (r - 118);
    const px = cx + Math.cos(a) * rr;
    const py = cy + Math.sin(a) * rr;
    if (px > cx + 30 && py < cy - 6) continue; // keep the missing wedge clear
    if (Math.abs(px - cx + 18) < 128 && Math.abs(py - cy + 6) < 104) continue; // keep the face clear
    const ang = rnd() * Math.PI;
    capsule(px, py, px + Math.cos(ang) * 17, py + Math.sin(ang) * 17, 6, sprinkleCols[i % sprinkleCols.length], 0.9);
  }

  // THE missing slice: a wedge cut out of the upper right, showing
  // sponge layers along both cut faces and the dark fridge behind.
  const a0 = -1.35;
  const a1 = -0.55;
  sector(cx, cy, r + 4, a0, a1, hex("#0e2f47"));
  for (const a of [a0, a1]) {
    const ex = cx + Math.cos(a) * r;
    const ey = cy + Math.sin(a) * r;
    capsule(cx, cy, ex, ey, 15, SPONGE);
    // Jam and cream stripes inside the cut face.
    for (const t of [0.34, 0.58, 0.82]) {
      const mx = cx + Math.cos(a) * r * t;
      const my = cy + Math.sin(a) * r * t;
      circle(mx, my, 7, hex("#d9536a"));
    }
    capsule(cx, cy, ex, ey, 5, SPONGE_DARK, 0.8);
  }
  // Crumbs escaping down the front.
  for (const [ox, oy, s] of [[150, 58, 9], [176, 104, 7], [128, 128, 6], [196, 152, 8]] as [number, number, number][]) {
    circle(cx + ox, cy + oy, s, SPONGE);
    circle(cx + ox - 3, cy + oy - 3, s * 0.4, SPONGE_DARK);
  }

  // Cherry and a bent birthday candle on top.
  capsule(cx - 118, cy - r + 34, cx - 104, cy - r - 26, 7, hex("#3f9e4d"));
  circle(cx - 126, cy - r + 30, 30, hex("#e63950"));
  circle(cx - 138, cy - r + 18, 10, hex("#ffffff"), 0.85);
  capsule(cx - 30, cy - r + 16, cx - 18, cy - r - 52, 15, hex("#7cc0f2"));
  capsule(cx - 30, cy - r + 16, cx - 18, cy - r - 52, 6, hex("#ffffff"), 0.8);
  ellipse(cx - 14, cy - r - 68, 12, 19, hex("#ffb43c"));
  ellipse(cx - 14, cy - r - 62, 6, 10, hex("#fff3c4"));

  // Guilty face: eyes sliding sideways, away from the evidence.
  brow(cx - 100, cy - 46, cx - 44, cy - 62);
  brow(cx - 2, cy - 62, cx + 48, cy - 44);
  eye(cx - 72, cy - 6, 31, -0.9, -0.25);
  eye(cx + 24, cy - 6, 31, -0.9, -0.25);
  ellipse(cx - 126, cy + 54, 24, 15, PINK, 0.75);
  ellipse(cx + 82, cy + 54, 24, 15, PINK, 0.75);
  // Frosting smeared all around the mouth. The smoking gun.
  for (let i = 0; i < 9; i++) {
    const a = (i / 9) * Math.PI * 2;
    circle(cx - 24 + Math.cos(a) * 38, cy + 72 + Math.sin(a) * 27, 10 + (i % 3) * 3, PINK, 0.9);
  }
  // Small wobbly mouth, drawn over the smear so it still reads.
  capsule(cx - 48, cy + 78, cx - 34, cy + 70, 8, INK);
  capsule(cx - 34, cy + 70, cx - 20, cy + 80, 8, INK);
  capsule(cx - 20, cy + 80, cx - 4, cy + 71, 8, INK);
  circle(cx - 64, cy + 104, 12, PINK);
  circle(cx + 20, cy + 110, 10, PINK);
  // Sweat of the obviously innocent.
  sweat(cx - 168, cy - 96, 26);
  sweat(cx + 118, cy - 150, 21);
  sweat(cx - 188, cy - 10, 19);

  // Feet shuffling on the plate.
  ellipse(cx - 84, 786, 38, 14, hex("#37415c"));
  ellipse(cx + 74, 786, 38, 14, hex("#37415c"));
}

// --------------------------------------------------------- cheese witness
function cheese(): void {
  const x = 772;
  const y = 806;
  ellipse(x + 96, y + 6, 112, 15, hex("#04121f"), 0.45);
  // Wedge body, tip pointing at the cake like an accusing finger.
  poly([[x, y - 44], [x + 196, y - 196], [x + 196, y]], CHEESE);
  poly([[x, y - 44], [x + 196, y - 196], [x + 196, y - 150], [x + 34, y - 26]], hex("#ffd968"));
  capsule(x, y - 44, x + 196, y - 196, 8, CHEESE_DARK);
  capsule(x + 196, y - 196, x + 196, y, 8, CHEESE_DARK);
  capsule(x, y - 44, x + 196, y, 8, CHEESE_DARK);
  // Holes.
  for (const [hx, hy, hr] of [[x + 150, y - 66, 24], [x + 104, y - 52, 16], [x + 168, y - 138, 17], [x + 76, y - 34, 11]] as [number, number, number][]) {
    circle(hx, hy, hr, CHEESE_DARK);
    circle(hx - 3, hy - 3, hr * 0.72, hex("#f2b63c"));
  }
  // Shocked face staring at the cake.
  brow(x + 118, y - 168, x + 150, y - 182);
  brow(x + 196, y - 182, x + 168, y - 168);
  eye(x + 136, y - 132, 24, -1, -0.1, true);
  eye(x + 180, y - 132, 24, -1, -0.1, true);
  ellipse(x + 158, y - 82, 15, 20, INK);
  ellipse(x + 158, y - 74, 8, 9, hex("#e2703a"));
  // Pointing arm.
  capsule(x + 84, y - 96, x + 6, y - 138, 19, CHEESE_DARK);
  circle(x + 2, y - 142, 15, CHEESE);
  capsule(x - 6, y - 146, x - 40, y - 154, 10, CHEESE);
  // Shoes.
  ellipse(x + 96, y + 4, 32, 12, hex("#37415c"));
  ellipse(x + 168, y + 4, 32, 12, hex("#37415c"));
}

// ------------------------------------------------------------ egg witness
function egg(): void {
  const cx = 322;
  const cy = 716;
  ellipse(cx, 806, 58, 11, hex("#04121f"), 0.4);
  // Egg cup.
  poly([[cx - 44, 762], [cx + 44, 762], [cx + 28, 806], [cx - 28, 806]], MILK_BLUE);
  rect(cx - 48, 750, 96, 16, hex("#7cc0f2"));
  // Shell body, wider at the bottom.
  for (let i = 0; i <= 40; i++) {
    const t = i / 40;
    const yy = cy - 74 + t * 134;
    const u = (t - 0.58) / 0.62;
    const rr = 52 * Math.sqrt(Math.max(0.02, 1 - u * u)) * (0.82 + 0.18 * t);
    ellipse(cx, yy, Math.max(4, rr), 5, hex("#fff8ec"));
  }
  // Crack across the top: it gasped too hard.
  capsule(cx - 34, cy - 52, cx - 12, cy - 38, 5, INK, 0.7);
  capsule(cx - 12, cy - 38, cx + 8, cy - 54, 5, INK, 0.7);
  capsule(cx + 8, cy - 54, cx + 32, cy - 40, 5, INK, 0.7);
  eye(cx - 20, cy - 8, 17, -0.7, -0.3, true);
  eye(cx + 22, cy - 8, 17, -0.7, -0.3, true);
  ellipse(cx + 1, cy + 34, 10, 14, INK);
  ellipse(cx - 36, cy + 22, 12, 8, PINK, 0.7);
  // Tiny arms thrown up.
  capsule(cx - 44, cy + 30, cx - 76, cy - 8, 13, hex("#f2e3c8"));
  capsule(cx + 44, cy + 30, cx + 76, cy - 8, 13, hex("#f2e3c8"));
}

// ------------------------------------------------------- poker-night props
function pokerProps(): void {
  // Fanned playing cards on the shelf in front of the cake:
  // the secret game the flashlight just interrupted.
  const cards: [number, number, number, string][] = [
    [392, 852, -0.34, "#e63950"],
    [452, 864, -0.12, "#17233b"],
    [514, 868, 0.10, "#e63950"],
    [576, 860, 0.32, "#17233b"],
  ];
  for (const [cx, cy, ang, col] of cards) {
    rotRect(cx, cy, 76, 108, ang, hex("#0a2438"), 0.5);
    rotRect(cx, cy - 5, 76, 108, ang, hex("#ffffff"));
    const c = hex(col);
    // Pip: a heart-ish blob or a diamond.
    if (col === "#e63950") {
      circle(cx - 11, cy - 14, 12, c);
      circle(cx + 11, cy - 14, 12, c);
      poly([[cx - 21, cy - 8], [cx + 21, cy - 8], [cx, cy + 22]], c);
    } else {
      poly([[cx, cy - 26], [cx + 17, cy], [cx, cy + 26], [cx - 17, cy]], c);
    }
    circle(cx - 26, cy - 40, 6, c);
    circle(cx + 26, cy + 32, 6, c);
  }
  // Chip stacks.
  chipStack(664, 880, hex("#e63950"));
  chipStack(716, 892, MILK_BLUE);
  chipStack(300, 888, hex("#3fbf72"));
  // A lone chip rolling away from the scene.
  circle(640, 824, 19, hex("#ffc93c"));
  ring(640, 824, 19, 19, 6, hex("#ffffff"), 0.9);
  arc(640, 824, 26, -0.6, 0.9, 4, hex("#ffffff"), 0.5);

  // The incriminating fork, frosting still on it, by the plate.
  capsule(742, 836, 816, 884, 11, hex("#b9c9d6"));
  capsule(742, 836, 816, 884, 4, hex("#e8f2fb"));
  for (let i = -1; i <= 1; i++) {
    capsule(742 + i * 9, 836 - Math.abs(i) * 2, 716 + i * 11, 812, 6, hex("#b9c9d6"));
  }
  circle(730, 822, 13, PINK);
  circle(716, 836, 9, PINK);
  circle(756, 852, 8, SPONGE);
}

function chipStack(cx: number, baseY: number, c: RGB): void {
  for (let i = 0; i < 4; i++) {
    const y = baseY - i * 13;
    ellipse(cx, y, 34, 12, c);
    ellipse(cx, y - 4, 34, 12, c);
    ring(cx, y - 4, 34, 12, 5, hex("#ffffff"), 0.85);
    ellipse(cx, y - 4, 15, 6, hex("#ffffff"), 0.9);
  }
}

// ------------------------------------------------------------ speech bubble
function speechBubble(): void {
  const x = 252;
  const y = 58;
  const w = 528;
  const h = 196;
  // Tail down toward the cake.
  poly([[470, y + h - 8], [566, y + h - 8], [500, y + h + 92]], hex("#ffffff"));
  capsule(486, y + h + 6, 502, y + h + 88, 6, INK, 0.85);
  capsule(552, y + h + 2, 502, y + h + 88, 6, INK, 0.85);
  rrect(x + 8, y + 10, w, h, 44, hex("#04121f"), 0.45);
  rrect(x, y, w, h, 44, hex("#ffffff"));
  // Outline.
  capsule(x + 44, y + 3, x + w - 44, y + 3, 7, INK);
  capsule(x + 44, y + h - 3, x + w - 44, y + h - 3, 7, INK);
  capsule(x + 3, y + 44, x + 3, y + h - 44, 7, INK);
  capsule(x + w - 3, y + 44, x + w - 3, y + h - 44, 7, INK);
  arc(x + 44, y + 44, 41, Math.PI, Math.PI * 1.5, 7, INK);
  arc(x + w - 44, y + 44, 41, Math.PI * 1.5, Math.PI * 2, 7, INK);
  arc(x + w - 44, y + h - 44, 41, 0, Math.PI * 0.5, 7, INK);
  arc(x + 44, y + h - 44, 41, Math.PI * 0.5, Math.PI, 7, INK);
  drawText("I CAME", x + w / 2, y + 34, 9, INK);
  drawText("LIKE THIS.", x + w / 2, y + 118, 8, hex("#d9536a"));
}

function vignette(): void {
  // Darken the corners so the flashlight scene pops at thumbnail size.
  for (let r = 780; r > 600; r -= 12) {
    ring(512, 500, r, r * 0.94, 13, hex("#020d18"), 0.035);
  }
}

// ---------------------------------------------------------------- PNG out
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(): Buffer {
  // Downsample the supersampled buffer with a plain box filter.
  const raw = Buffer.alloc(H * (1 + W * 3));
  let p = 0;
  for (let y = 0; y < H; y++) {
    raw[p++] = 0; // filter: none, every row, always
    for (let x = 0; x < W; x++) {
      let r = 0, g = 0, b = 0;
      for (let dy = 0; dy < SS; dy++) {
        for (let dx = 0; dx < SS; dx++) {
          const i = ((y * SS + dy) * SW + (x * SS + dx)) * 3;
          r += buf[i]; g += buf[i + 1]; b += buf[i + 2];
        }
      }
      const n = SS * SS;
      raw[p++] = Math.max(0, Math.min(255, Math.round(r / n)));
      raw[p++] = Math.max(0, Math.min(255, Math.round(g / n)));
      raw[p++] = Math.max(0, Math.min(255, Math.round(b / n)));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// -------------------------------------------------------------------- main
background();
clock();
milkCarton();
cake();
cheese();
egg();
flashlightAndBeam();
pokerProps();
speechBubble();
vignette();

const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
mkdirSync(outDir, { recursive: true });
const png = encodePng();
writeFileSync(join(outDir, "entry.png"), png, { mode: 0o644 });
console.log(`wrote ${join(outDir, "entry.png")} (${png.length} bytes, ${W}x${H})`);
