// pumptrack — a tiny-wings-style prototype. Canvas 2D, no deps.
import { initAudio, updateAudio, playYay, playSheep, setMuted } from './audio';

const canvas = document.getElementById('c') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;
// Nearest-neighbor sampling — keep pixel art crisp under rotation/scaling.
ctx.imageSmoothingEnabled = false;

let W = 0, H = 0;
const resize = (): void => {
  W = canvas.width = innerWidth; H = canvas.height = innerHeight;
  // Resizing the canvas resets context state — re-disable smoothing.
  ctx.imageSmoothingEnabled = false;
};
resize();
addEventListener('resize', resize);

// --- Levels ------------------------------------------------------------------
// A level's terrain is a sum of sines. Each component: [amplitude, freq, phase].
// Launch threshold at a crest: s² > gAir / (A·f²).
// `endX` is the farmhouse — reach it to win the level. Terrain flattens to
// FLAT_TARGET_Y in a smooth plateau around endX so the house sits on level
// ground rather than perched on whatever hill the sines happen to produce.
type Sine = readonly [amplitude: number, frequency: number, phase: number];
interface Level {
  readonly name: string;
  readonly terrain: readonly Sine[];
  readonly endX: number;
  // Wolves chase at a constant world-X speed. Bigger number = harder level.
  readonly wolfSpeed: number;
}

const LEVELS: readonly Level[] = [
  { name: 'Pump basics',  terrain: [[95, 0.0060, 1.70]],                     endX: 20500, wolfSpeed: 700 },
  // Two incommensurate frequencies — crests vary in height and steepness
  // because the sines drift in and out of phase along x.
  { name: 'Varied waves', terrain: [[95, 0.0060, 1.70], [28, 0.0105, 1.90]], endX: 34000, wolfSpeed: 850 },
];
let currentLevel = 0;
const BASELINE = 260;

// Plateau around endX. Wide enough to cover the whole barn+silo footprint;
// blend zone smooths the sine→flat transition so there's no kink under the bike.
const FLAT_HALF_WIDTH = 430;
const FLAT_BLEND = 180;
const FLAT_TARGET_Y = BASELINE;

// Returns the plateau blend weight w(x) (1 inside plateau, 0 outside) plus
// its first/second derivatives. Slope and curvature both depend on these —
// without them, the physics would ride a different ground than what's drawn.
function flatBlend(x: number): { w: number; wp: number; wpp: number } {
  const dx = x - LEVELS[currentLevel].endX;
  const adx = Math.abs(dx);
  if (adx <= FLAT_HALF_WIDTH)              return { w: 1, wp: 0, wpp: 0 };
  if (adx >= FLAT_HALF_WIDTH + FLAT_BLEND) return { w: 0, wp: 0, wpp: 0 };
  const sg = dx < 0 ? -1 : 1;
  const t   = (adx - FLAT_HALF_WIDTH) / FLAT_BLEND;  // 0 inner, 1 outer
  const tp  = sg / FLAT_BLEND;                       // dt/dx (locally constant)
  const ss   = t * t * (3 - 2 * t);                  // smoothstep(t)
  const ssp  = 6 * t * (1 - t);                      // ds/dt
  const sspp = 6 - 12 * t;                           // d²s/dt²
  // w(x) = 1 − smoothstep(t(x))
  return { w: 1 - ss, wp: -ssp * tp, wpp: -sspp * tp * tp };
}

const terrainY = (x: number): number => {
  let s = BASELINE;
  for (const [A, f, p] of LEVELS[currentLevel].terrain) s += A * Math.sin(f * x + p);
  const { w } = flatBlend(x);
  return s * (1 - w) + FLAT_TARGET_Y * w;
};
// y = s·(1−w) + T·w   ⇒   y' = s'·(1−w) + (T − s)·w'
const terrainSlope = (x: number): number => {
  let s = BASELINE, sp = 0;
  for (const [A, f, p] of LEVELS[currentLevel].terrain) {
    s += A * Math.sin(f * x + p);
    sp += A * f * Math.cos(f * x + p);
  }
  const { w, wp } = flatBlend(x);
  return sp * (1 - w) + (FLAT_TARGET_Y - s) * wp;
};
// y'' = s''·(1−w) − 2·s'·w' + (T − s)·w''
const terrainYpp = (x: number): number => {
  let s = BASELINE, sp = 0, spp = 0;
  for (const [A, f, p] of LEVELS[currentLevel].terrain) {
    s += A * Math.sin(f * x + p);
    sp += A * f * Math.cos(f * x + p);
    spp -= A * f * f * Math.sin(f * x + p);
  }
  const { w, wp, wpp } = flatBlend(x);
  return spp * (1 - w) - 2 * sp * wp + (FLAT_TARGET_Y - s) * wpp;
};
const terrainCurvature = (x: number): number => {
  const yp = terrainSlope(x), ypp = terrainYpp(x);
  return ypp / Math.pow(1 + yp * yp, 1.5);
};

// --- Farmhouse + spike ceiling -----------------------------------------------
// Barn height at module scope: the win test ("did you clear the roof apex?")
// keys off BARN_TOTAL_H. The barn's drawn size lives in the renderer; this
// stays the physics source of truth for flying "into" vs "over" the house.
const BARN_BODY_H = 280;
const BARN_ROOF_H = 180;
const BARN_TOTAL_H = BARN_BODY_H + BARN_ROOF_H;  // roof apex above plateau ground

// Wall of spikes — stands WALL_OFFSET past the farmhouse with spikes on its
// left face, pointing back at the rider. You must "fly down into the house
// directly": cross endX with ball.y at or below the roof apex. Sail over the
// barn at altitude and you'll fly straight into the wall and splatter.
const WALL_OFFSET = 1800;           // wall is this many units past endX
const WALL_W = 56;                  // visual thickness of the wall
const WALL_HEIGHT = 6000;           // taller than anything the bike can reach
const WALL_SPIKE_COUNT = 120;       // spikes distributed along the wall
const WALL_SPIKE_LEN = 42;          // how far each spike protrudes leftward

// Max ball.y at which entering the barn counts as a win.
const WIN_MAX_Y_OFFSET = BARN_TOTAL_H;

// --- Wolves ------------------------------------------------------------------
// A pack chases from behind at a constant world-X speed (LEVEL.wolfSpeed).
// Catch detection is X-only: if the lead wolf reaches the bike, you die —
// flying high doesn't save you. The pack visualizes the lead with two extra
// wolves trailing slightly. They tint red as they close in ("anger").
const WOLF_INITIAL_GAP = 800;        // wolves spawn this far behind on reset()
const WOLF_PACK_OFFSETS = [0, -95, -185] as const;  // lead + two trailing (world X)
const WOLF_COLOR = '#33303a';        // dark slate; used by the off-screen indicator

// --- Ball --------------------------------------------------------------------
interface Ball { x: number; y: number; vx: number; vy: number; r: number; grounded: boolean; }
const ball: Ball = { x: 40, y: 0, vx: 340, vy: 0, r: 12, grounded: false };

let bestSpeed = 0, maxDist = 0, gameOver = false, won = false;
let paused = false;
let dieReason: 'spiked' | 'caught' | null = null;
let splatterPos: { x: number; y: number } | null = null;
// prevX is the ball's x at the previous fixed step — used to detect the
// instant of crossing endX so a high-altitude overshoot can't get retried.
let prevX = 40;
// X-coord of the lead wolf. Pack members are drawn at WOLF_PACK_OFFSETS.
let wolfLeadX = 40 - WOLF_INITIAL_GAP;
// Track continuous airborne time so we only "yay" real jumps, not hop-skips.
let airborneT = 0;
let yayPlayed = false;
const YAY_MIN_AIR = 0.35;  // seconds of continuous air before we count it a "real" jump

const reset = (): void => {
  ball.x = 40; ball.vx = 340; ball.vy = 0;
  ball.y = terrainY(ball.x) + 60;
  ball.grounded = false;
  bestSpeed = 0; maxDist = 0;
  gameOver = false; won = false;
  paused = false;
  dieReason = null;
  splatterPos = null;
  prevX = ball.x;
  wolfLeadX = ball.x - WOLF_INITIAL_GAP;
  airborneT = 0;
  yayPlayed = false;
};
reset();

// Picker UI repaint hook — assigned by the level-picker IIFE below. Used by
// input handlers when they switch level (e.g. SPACE after winning).
let repaintPicker: () => void = () => {};
// After a win or game-over, SPACE/click/tap either advances to the next level
// (if there is one) and resets, or just resets the current level.
const advanceOrReset = (): void => {
  if (won && currentLevel < LEVELS.length - 1) {
    currentLevel++;
    repaintPicker();
  }
  reset();
};

// --- Input -------------------------------------------------------------------
let diving = false;
const setDive = (v: boolean): void => { diving = v; };
// Clicks/taps on UI controls (e.g. the level picker) must not trigger dive.
const isUiTarget = (t: EventTarget | null): boolean =>
  !!(t && (t as HTMLElement).tagName === 'BUTTON');
// Audio needs a user gesture to start; initAudio() is idempotent + resumes.
const ensureAudio = (): void => { initAudio(); };

addEventListener('keydown', (e: KeyboardEvent) => {
  if (e.code === 'Escape') {
    e.preventDefault();
    if (!gameOver && !won) paused = !paused;
    return;
  }
  if (e.code === 'Space') {
    e.preventDefault();
    ensureAudio();
    if (gameOver || won) { advanceOrReset(); return; }
    if (paused) return;
    setDive(true);
  }
  if (e.code === 'KeyR') reset();
});
addEventListener('keyup', (e: KeyboardEvent) => {
  if (e.code === 'Space') { e.preventDefault(); setDive(false); }
});
addEventListener('mousedown', (e: MouseEvent) => {
  if (isUiTarget(e.target)) return;
  ensureAudio();
  if (gameOver || won) { advanceOrReset(); return; }
  setDive(true);
});
addEventListener('mouseup', () => setDive(false));
addEventListener('touchstart', (e: TouchEvent) => {
  if (isUiTarget(e.target)) return;
  e.preventDefault();
  ensureAudio();
  if (gameOver || won) { advanceOrReset(); return; }
  setDive(true);
}, { passive: false });
addEventListener('touchend', (e: TouchEvent) => {
  e.preventDefault();
  setDive(false);
}, { passive: false });

// --- Physics constants -------------------------------------------------------
// Tiny-Wings-style gravity: gentle default so the ball FLOATS when you're
// not pressing, strong dive when you are. Grounded also responds to dive —
// pressing on a downhill pumps extra speed; pressing on an uphill costs you.
const G_AIR_FLOAT   = 420;
const G_AIR_DIVE    = 2400;
const G_GROUND      = 900;
const G_GROUND_DIVE = 1700;
const FRICTION      = 0.004;

// Fixed timestep keeps physics deterministic across framerates.
const FIXED_DT = 1 / 240;
let acc = 0, lastT = performance.now() / 1000;

// Smoothed camera zoom. Zooms out while airborne so you can see where you'll land.
let currentZoom = 1;

// Biker sprite — single horizontal strip of BIKER_FRAMES frames, wheels baked
// in. Frames step the wheels through 90° of rotation (one full visual cycle
// for a 4-spoke wheel due to rotational symmetry). Replace the PNG in /public
// to re-skin; the strip's width must equal BIKER_FRAMES × BIKER_VB_W.
const bikerImg = new Image();
let bikerImgReady = false;
bikerImg.addEventListener('load', () => { bikerImgReady = true; });
bikerImg.src = '/biker.png';

// --- Cartoon scenery ---------------------------------------------------------
// Everything below the biker sprite is drawn as flat cartoon vector art (no
// photos): a soft sky, fluffy clouds, layered rolling hills with little trees,
// and a flat-green grass ground. Hand-illustrated storybook look.
const GRASS_BODY = '#74c14e';   // main ground fill
const GRASS_TOP  = '#8ed863';   // sunlit band under the crest
const GRASS_LINE = '#3f7d2b';   // crest outline
const GRASS_LIP  = '#c4f08a';   // bright highlight on the very lip

// A rolling-hill band: flat fill + matching darker edge, its own gently-rolling
// profile, a parallax factor (slower = further) and a fixed screen anchor so it
// never bobs with the vertical camera. `trees` dots cartoon trees on the ridge.
interface HillLayer {
  fill: string; edge: string; factor: number; baseY: number;
  amp: number; len: number; seed: number; trees?: string; treeStep?: number;
}
const HILL_LAYERS: readonly HillLayer[] = [
  { fill: '#bfe3b3', edge: '#aed8a1', factor: 0.08, baseY: 0.52, amp: 30, len: 560, seed: 0.0 },
  { fill: '#9fd58c', edge: '#8bc977', factor: 0.16, baseY: 0.64, amp: 44, len: 440, seed: 1.7,
    trees: '#5fa256', treeStep: 520 },
  { fill: '#83c86e', edge: '#6eb95a', factor: 0.30, baseY: 0.78, amp: 58, len: 360, seed: 3.1,
    trees: '#4f9149', treeStep: 360 },
];

// Hill silhouette height (screen Y) at parallax-world coordinate u. Two sines
// of incommensurate frequency so crests don't repeat obviously.
const hillProfile = (u: number, L: HillLayer): number =>
  L.amp * (0.62 * Math.sin(u / L.len + L.seed) + 0.38 * Math.sin(2.3 * u / L.len + L.seed * 2));

// A fluffy cartoon cloud: overlapping white lobes with a faint cool underside.
function drawCloud(g: CanvasRenderingContext2D, cx: number, cy: number, s: number): void {
  const lobes = [[-1.9, 0.15, 0.95], [-0.95, -0.35, 1.2], [0.1, -0.5, 1.35],
                 [1.1, -0.25, 1.1], [1.95, 0.15, 0.9], [0, 0.2, 1.4]];
  g.fillStyle = '#cfe0ea';
  for (const [dx, dy, r] of lobes) {
    g.beginPath(); g.arc(cx + dx * 22 * s, cy + dy * 22 * s + 5 * s, r * 18 * s, 0, Math.PI * 2); g.fill();
  }
  g.fillStyle = '#ffffff';
  for (const [dx, dy, r] of lobes) {
    g.beginPath(); g.arc(cx + dx * 22 * s, cy + dy * 22 * s, r * 18 * s, 0, Math.PI * 2); g.fill();
  }
}

// A round cartoon tree standing on a hill: trunk + two stacked canopy blobs,
// shaded a touch darker on the lower-right.
function drawTree(g: CanvasRenderingContext2D, x: number, baseY: number, h: number, leaf: string): void {
  const tw = h * 0.16;
  g.fillStyle = '#7a5230';
  g.fillRect(x - tw / 2, baseY - h * 0.42, tw, h * 0.42);
  const shade = '#000000';
  for (const [dx, dy, r] of [[0, -0.62, 0.46], [-0.28, -0.4, 0.38], [0.28, -0.4, 0.38]] as const) {
    g.fillStyle = leaf;
    g.beginPath(); g.arc(x + dx * h, baseY + dy * h, r * h, 0, Math.PI * 2); g.fill();
    g.save(); g.globalAlpha = 0.12; g.fillStyle = shade;
    g.beginPath(); g.arc(x + dx * h + r * h * 0.3, baseY + dy * h + r * h * 0.3, r * h * 0.7, 0, Math.PI * 2); g.fill();
    g.restore();
  }
}

// Per-frame native size; sheet is BIKER_FRAMES × BIKER_VB_W wide.
const BIKER_VB_W = 64;
const BIKER_VB_H = 48;
const BIKER_FRAMES = 4;
// Wheel animation: each frame shows for BIKER_FRAME_MS, regardless of speed.
const BIKER_FRAME_MS = 120;

const BIKER_W = 120;
const BIKER_H = 90;
let currentBikerAngle = 0;
// Wheel-anim clock: only advances while the bike is moving.
let bikerAnimMs = 0;
let lastBikerAnimT = performance.now();
const ANIM_MIN_SPEED = 5;

function step(dt: number): void {
  if (gameOver || won || paused) return;
  const gAir    = diving ? G_AIR_DIVE    : G_AIR_FLOAT;
  const gGround = diving ? G_GROUND_DIVE : G_GROUND;

  if (ball.grounded) {
    const g = gGround;
    const slope = terrainSlope(ball.x);
    const L  = Math.sqrt(1 + slope * slope);
    const tx = 1 / L, ty = slope / L;

    // Speed along tangent (+x forward)
    let s = ball.vx * tx + ball.vy * ty;
    // Gravity projected onto tangent: (0,-g) · (tx,ty) = -g*ty
    s += (-g * ty) * dt;
    s -= FRICTION * s * dt;
    if (s < 0) s = 0;

    ball.x += s * tx * dt;
    ball.y  = terrainY(ball.x);
    const slope2 = terrainSlope(ball.x);
    const L2 = Math.sqrt(1 + slope2 * slope2);
    ball.vx = s / L2;
    ball.vy = s * slope2 / L2;

    // Launch: at a crest (concave-down) the ball leaves the ground when
    // required centripetal s²·|κ| exceeds gravity's normal component g·cosθ = g/L.
    // Test against airborne gravity — matches the floaty airtime feel.
    const k = terrainCurvature(ball.x);
    if (k < 0 && s * s * (-k) > gAir / L2) {
      ball.grounded = false;
    }
  } else {
    ball.vy -= gAir * dt;
    ball.x  += ball.vx * dt;
    ball.y  += ball.vy * dt;

    const gy = terrainY(ball.x);
    if (ball.y <= gy) {
      // Landing: project velocity onto slope tangent (no bounce). Matching
      // the slope preserves speed; mismatched sheds the normal component.
      ball.y = gy;
      ball.grounded = true;

      const slope = terrainSlope(ball.x);
      const L  = Math.sqrt(1 + slope * slope);
      const tx = 1 / L, ty = slope / L;
      let s = ball.vx * tx + ball.vy * ty;
      if (s < 0) s = 0;
      ball.vx = s * tx;
      ball.vy = s * ty;
    }
  }

  const spd = Math.hypot(ball.vx, ball.vy);
  if (spd > bestSpeed) bestSpeed = spd;
  if (ball.x > maxDist) maxDist = ball.x;

  // Wolves close the gap at a constant world-X speed. Pure X-comparison
  // catch — flying high doesn't save you, only outpacing them does.
  wolfLeadX += LEVELS[currentLevel].wolfSpeed * dt;
  if (wolfLeadX >= ball.x) {
    gameOver = true;
    dieReason = 'caught';
    splatterPos = { x: ball.x, y: ball.y };
    playSheep();
    return;
  }

  const ex = LEVELS[currentLevel].endX;
  const winMaxY = FLAT_TARGET_Y + WIN_MAX_Y_OFFSET;
  const wallX = ex + WALL_OFFSET;

  // Win check: fires the instant ball.x crosses endX, and only if the rider
  // is at or below the roof apex. Cross too high and you sail right over —
  // no second chances, the wall past the house will catch you.
  if (prevX < ex && ball.x >= ex && ball.y <= winMaxY) {
    won = true;
    prevX = ball.x;
    return;
  }

  // Wall of spikes past the house — terminal. Splatter lands at the wall.
  if (ball.x >= wallX) {
    gameOver = true;
    dieReason = 'spiked';
    splatterPos = { x: wallX, y: ball.y };
    playSheep();
    prevX = ball.x;
    return;
  }


  prevX = ball.x;

  // Real-jump detection: only fire yay after YAY_MIN_AIR of continuous airtime,
  // and only once per jump. Tiny hop-skips never cross the threshold.
  if (!ball.grounded) {
    airborneT += dt;
    if (!yayPlayed && airborneT >= YAY_MIN_AIR) {
      playYay();
      yayPlayed = true;
    }
  } else {
    airborneT = 0;
    yayPlayed = false;
  }
}

// --- Rendering ---------------------------------------------------------------
function draw(): void {
  const spd = Math.hypot(ball.vx, ball.vy);

  // Zoom: grounded → 1.0, airborne → eases to 0.6 based on altitude above midline.
  let targetZoom = 1.0;
  if (!ball.grounded) {
    const h = Math.max(0, ball.y - BASELINE);
    const altN = Math.min(1, h / 350);
    targetZoom = 1.0 - altN * 0.40;
  }
  currentZoom += (targetZoom - currentZoom) * 0.05;
  const zoom = currentZoom;

  // Transform: sx = (wx - camX) * zoom + W/2 ; sy = (camY - wy) * zoom + H/2
  const camX = ball.x - (W * 0.30 - W / 2) / zoom;
  // Anchor vertically to the terrain midline so the view doesn't bob.
  const camYGround = BASELINE + (H * 0.78 - H / 2) / zoom;
  const camYBall   = ball.y - (H / 2 - H * 0.25) / zoom;
  const camY = Math.max(camYGround, camYBall);

  const toSX = (wx: number): number => (wx - camX) * zoom + W / 2;
  const toSY = (wy: number): number => (camY - wy) * zoom + H / 2;

  // Sky — soft storybook daylight: pale blue overhead to a warm pale horizon.
  const sky = ctx.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0.00, '#7ec6ef');
  sky.addColorStop(0.55, '#b6e2f2');
  sky.addColorStop(1.00, '#eaf6e2');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H);

  // Clouds — drift slowly (slowest parallax), wrap across a fixed world period
  // so they recycle as the camera moves. Fixed screen band, no vertical bob.
  {
    const period = 900;                     // world spacing between clouds
    const scroll = camX * 0.05;
    const first = Math.floor((scroll - 200) / period);
    for (let i = first; i * period - scroll < W + 200; i++) {
      const sx = i * period - scroll;
      // Deterministic per-cloud jitter so each looks a little different.
      const j = Math.sin(i * 12.9898) * 43758.5453;
      const jit = j - Math.floor(j);
      const cy = H * (0.12 + 0.16 * (Math.sin(i * 2.1) * 0.5 + 0.5));
      drawCloud(ctx, sx + jit * 120, cy, 0.7 + jit * 0.6);
    }
  }

  // Rolling hill layers — flat fills, each with its own profile + parallax,
  // anchored to a fixed screen Y. Drawn far → near so nearer hills overlap.
  for (const L of HILL_LAYERS) {
    const baseY = H * L.baseY;
    const scroll = camX * L.factor;
    ctx.fillStyle = L.fill;
    ctx.beginPath();
    ctx.moveTo(0, H);
    for (let sx = 0; sx <= W; sx += 8) {
      ctx.lineTo(sx, baseY - hillProfile(sx + scroll, L));
    }
    ctx.lineTo(W, H);
    ctx.closePath();
    ctx.fill();
    // A soft lighter rim along the ridge for a sunlit top.
    ctx.strokeStyle = L.edge;
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (let sx = 0; sx <= W; sx += 8) {
      const y = baseY - hillProfile(sx + scroll, L);
      if (sx === 0) ctx.moveTo(sx, y); else ctx.lineTo(sx, y);
    }
    ctx.stroke();
    // Little trees dotted along the ridge of the tree-bearing layers.
    if (L.trees && L.treeStep) {
      const step = L.treeStep;
      const f = Math.floor((scroll - 100) / step);
      for (let i = f; i * step - scroll < W + 100; i++) {
        const sx = i * step - scroll;
        const jr = Math.abs(Math.sin(i * 7.13));         // 0..1 deterministic
        const ty = baseY - hillProfile(sx + scroll, L);
        drawTree(ctx, sx + jr * 60, ty + 4, 30 + jr * 16, L.trees);
      }
    }
  }

  // Ground — flat cartoon grass following the playable terrain contour.
  const worldHalfW = (W / 2) / zoom;
  const xStart = camX - worldHalfW - 10;
  const xEnd   = camX + worldHalfW + 10;
  const STEP = Math.max(2, 4 / zoom);

  // Build the surface contour once; reuse for fill bands and the crest line.
  const surface: Array<[number, number]> = [];
  for (let x = xStart; x <= xEnd; x += STEP) surface.push([toSX(x), toSY(terrainY(x))]);

  const fillBelow = (color: string, drop: number): void => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(surface[0][0], surface[0][1] + drop);
    for (const [sx, sy] of surface) ctx.lineTo(sx, sy + drop);
    ctx.lineTo(surface[surface.length - 1][0], H);
    ctx.lineTo(surface[0][0], H);
    ctx.closePath();
    ctx.fill();
  };
  fillBelow(GRASS_TOP, 0);                       // sunlit band starts at the crest
  fillBelow(GRASS_BODY, 16 * zoom);              // darker body a touch lower

  // Crest: dark outline with a bright lip on top — the classic cartoon edge.
  const crest = new Path2D();
  surface.forEach(([sx, sy], i) => { if (i === 0) crest.moveTo(sx, sy); else crest.lineTo(sx, sy); });
  ctx.lineJoin = 'round';
  ctx.strokeStyle = GRASS_LINE; ctx.lineWidth = 5; ctx.stroke(crest);
  ctx.strokeStyle = GRASS_LIP;  ctx.lineWidth = 2; ctx.stroke(crest);

  // Farmhouse + cattle — anchored at the level's endX (door is at endX so the
  // bike arrives at the door, not at the wall). Drawn before the biker so the
  // biker passes in front on arrival. All dims in world units × zoom.
  // Sized ~5× biker height so it reads as a real building from a distance.
  {
    const fx = LEVELS[currentLevel].endX;
    const fy = terrainY(fx);
    const z = zoom;

    // --- Barn (cartoon red barn with a gambrel roof, the finish line) ---
    // The big door sits at endX so the rider arrives at the door. Bold dark
    // outlines + flat fills give the storybook look. Windows + door light up on
    // a win. All dims are world units; outline widths scale with zoom.
    const BODY_W = 520, BODY_H = 250, ROOF_H = 132, ROOF_OH = 34;
    const bodyLeft = fx - 150;                 // door (at fx) lands in the left third
    const cxBody = bodyLeft + BODY_W / 2;
    const barnLeftWX = bodyLeft - ROOF_OH;     // leftmost edge, for the off-screen cue
    const OUT = '#5a201a';
    const lit = won ? '#ffd23f' : '#f4e3b0';
    ctx.lineJoin = 'round';
    // Body
    ctx.fillStyle = '#d6483b'; ctx.strokeStyle = OUT; ctx.lineWidth = 4 * z;
    ctx.beginPath();
    ctx.rect(toSX(bodyLeft), toSY(fy + BODY_H), BODY_W * z, BODY_H * z);
    ctx.fill(); ctx.stroke();
    // Gambrel gable roof: steep lower slope to a knee, shallow upper to the ridge.
    const roofPt = (rx: number, ry: number): [number, number] => [toSX(rx), toSY(fy + ry)];
    const roof: Array<[number, number]> = [
      roofPt(bodyLeft - ROOF_OH, BODY_H),
      roofPt(bodyLeft + BODY_W * 0.18, BODY_H + ROOF_H * 0.60),
      roofPt(cxBody, BODY_H + ROOF_H),
      roofPt(bodyLeft + BODY_W * 0.82, BODY_H + ROOF_H * 0.60),
      roofPt(bodyLeft + BODY_W + ROOF_OH, BODY_H),
    ];
    ctx.fillStyle = '#9c352b';
    ctx.beginPath();
    roof.forEach(([sx, sy], i) => i === 0 ? ctx.moveTo(sx, sy) : ctx.lineTo(sx, sy));
    ctx.closePath(); ctx.fill(); ctx.stroke();
    // White-framed loft window in the gable.
    const win = (cx: number, by: number, w: number, h: number): void => {
      ctx.fillStyle = '#f7f2e6'; ctx.strokeStyle = OUT; ctx.lineWidth = 3 * z;
      ctx.beginPath(); ctx.rect(toSX(cx - w / 2), toSY(fy + by + h), w * z, h * z); ctx.fill(); ctx.stroke();
      ctx.fillStyle = lit;
      ctx.fillRect(toSX(cx - w / 2 + 5), toSY(fy + by + h - 5), (w - 10) * z, (h - 10) * z);
      ctx.strokeStyle = OUT; ctx.lineWidth = 2 * z;
      ctx.beginPath();
      ctx.moveTo(toSX(cx), toSY(fy + by + h - 5)); ctx.lineTo(toSX(cx), toSY(fy + by + 5));
      ctx.moveTo(toSX(cx - w / 2 + 5), toSY(fy + by + h / 2)); ctx.lineTo(toSX(cx + w / 2 - 5), toSY(fy + by + h / 2));
      ctx.stroke();
    };
    win(cxBody, BODY_H + ROOF_H * 0.40, 60, 56);
    // Side windows flanking the door.
    win(bodyLeft + BODY_W * 0.78, 120, 70, 70);
    // Big barn door with white X-braces, centered on endX.
    const DW = 120, DH = 188;
    ctx.fillStyle = '#b23a2f'; ctx.strokeStyle = OUT; ctx.lineWidth = 4 * z;
    ctx.beginPath(); ctx.rect(toSX(fx - DW / 2), toSY(fy + DH), DW * z, DH * z); ctx.fill(); ctx.stroke();
    ctx.strokeStyle = '#f7f2e6'; ctx.lineWidth = 5 * z;
    ctx.beginPath();
    ctx.moveTo(toSX(fx - DW / 2), toSY(fy + DH)); ctx.lineTo(toSX(fx + DW / 2), toSY(fy));
    ctx.moveTo(toSX(fx + DW / 2), toSY(fy + DH)); ctx.lineTo(toSX(fx - DW / 2), toSY(fy));
    ctx.moveTo(toSX(fx), toSY(fy + DH)); ctx.lineTo(toSX(fx), toSY(fy));
    ctx.stroke();
    // Won: warm glow from the doorway.
    if (won) {
      ctx.save(); ctx.globalAlpha = 0.55;
      const g = ctx.createRadialGradient(toSX(fx), toSY(fy + DH / 2), 4, toSX(fx), toSY(fy + DH / 2), 220 * z);
      g.addColorStop(0, '#ffe07a'); g.addColorStop(1, 'rgba(255,224,122,0)');
      ctx.fillStyle = g; ctx.fillRect(toSX(fx - 220), toSY(fy + 320), 440 * z, 320 * z);
      ctx.restore();
    }

    // --- Cattle: silhouettes facing back toward the player ---
    const drawCow = (cx: number): void => {
      const cy = terrainY(cx);
      ctx.fillStyle = '#1a1028';
      const BW = 60, BH = 24, LH = 18, LW = 7, HS = 20, TW = 5, TH = 14;
      ctx.fillRect(toSX(cx - BW / 2),     toSY(cy + LH + BH),  BW * z, BH * z); // body
      ctx.fillRect(toSX(cx - BW / 2 + 3), toSY(cy + LH),       LW * z, LH * z); // front leg
      ctx.fillRect(toSX(cx - 3),          toSY(cy + LH),       LW * z, LH * z); // mid leg
      ctx.fillRect(toSX(cx + BW / 2 - 10), toSY(cy + LH),      LW * z, LH * z); // back leg
      ctx.fillRect(toSX(cx - BW / 2 - HS + 4), toSY(cy + LH + BH + 3), HS * z, HS * z); // head (faces left)
      ctx.fillRect(toSX(cx + BW / 2),     toSY(cy + LH + BH + 6), TW * z, TH * z); // tail
    };
    for (const dx of [470, 560, 650]) drawCow(fx + dx);

    // --- Wall of spikes (the hazard past the barn) ---
    // A vertical stone wall stands WALL_OFFSET past the house, with leftward
    // spikes covering its house-facing edge. Fly over the barn and you'll
    // sail straight into it.
    {
      const wallX = fx + WALL_OFFSET;
      const wallTop = fy + WALL_HEIGHT;
      // Wall body (dark stone) + inner shadow on the back
      ctx.fillStyle = '#1f1330';
      ctx.fillRect(toSX(wallX), toSY(wallTop), WALL_W * z, WALL_HEIGHT * z);
      ctx.fillStyle = '#0f0820';
      ctx.fillRect(toSX(wallX + WALL_W - 12), toSY(wallTop), 12 * z, WALL_HEIGHT * z);
      // Leftward spikes distributed along the height
      const spikePitch = WALL_HEIGHT / WALL_SPIKE_COUNT;
      const spikeH = spikePitch * 0.78;
      for (let i = 0; i < WALL_SPIKE_COUNT; i++) {
        const baseBot = fy + i * spikePitch + (spikePitch - spikeH) / 2;
        const baseTop = baseBot + spikeH;
        const tipY   = baseBot + spikeH / 2;
        ctx.fillStyle = '#8a1a1a';
        ctx.beginPath();
        ctx.moveTo(toSX(wallX),                  toSY(baseBot));
        ctx.lineTo(toSX(wallX),                  toSY(baseTop));
        ctx.lineTo(toSX(wallX - WALL_SPIKE_LEN), toSY(tipY));
        ctx.closePath();
        ctx.fill();
        // Tip highlight
        ctx.fillStyle = '#c92e2e';
        ctx.beginPath();
        ctx.moveTo(toSX(wallX),                      toSY(tipY + 1));
        ctx.lineTo(toSX(wallX),                      toSY(tipY - 1));
        ctx.lineTo(toSX(wallX - WALL_SPIKE_LEN + 2), toSY(tipY));
        ctx.closePath();
        ctx.fill();
      }
    }

    // --- Off-screen indicator ---
    // While the farmhouse is too far right to render, paint a small silhouette
    // pinned to the right edge so the player can see where they're heading.
    // Threshold is the leftmost on-screen edge of the structure — once any
    // part of the barn would be visible, the indicator disappears.
    const barnLeftSX = toSX(barnLeftWX);
    const distToHome = LEVELS[currentLevel].endX - ball.x;
    if (barnLeftSX > W + 20 && !won) {
      const IX = W - 38, IY = H * 0.30;
      ctx.fillStyle = 'rgba(0,0,0,0.4)';
      ctx.fillRect(IX - 28, IY - 26, 60, 50);
      // Silo
      ctx.fillStyle = '#1f1330';
      ctx.fillRect(IX + 8, IY - 18, 4, 18);
      ctx.beginPath();
      ctx.arc(IX + 10, IY - 18, 2, Math.PI, 2 * Math.PI);
      ctx.closePath(); ctx.fill();
      // Barn body + roof
      ctx.fillRect(IX - 14, IY - 8, 22, 8);
      ctx.beginPath();
      ctx.moveTo(IX - 16, IY - 8);
      ctx.lineTo(IX + 10, IY - 8);
      ctx.lineTo(IX - 3,  IY - 18);
      ctx.closePath();
      ctx.fill();
      // Lit door + arrow
      ctx.fillStyle = '#ffd23f';
      ctx.fillRect(IX - 5, IY - 5, 5, 5);
      ctx.beginPath();
      ctx.moveTo(IX + 16, IY - 4);
      ctx.lineTo(IX + 24, IY);
      ctx.lineTo(IX + 16, IY + 4);
      ctx.closePath(); ctx.fill();
      // Distance
      ctx.fillStyle = '#fff';
      ctx.font = '11px ui-monospace, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(`${(distToHome / 10).toFixed(0)}m`, IX, IY + 18);
      ctx.textAlign = 'start';
    }
  }

  // --- Wolves: pack chasing from the left. Constant dark color; eyes glow red.
  //     All move together at LEVEL.wolfSpeed.
  {
    const gap = ball.x - wolfLeadX;
    // Anger ramps up as the pack closes the gap — the cartoon wolf's greys are
    // lerped toward an angry red and the eye glows brighter.
    const anger = Math.max(0, Math.min(1, 1 - gap / 1400));
    const hx = (h: string): number[] => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
    const mix = (a: string, b: string, t: number): string => {
      const A = hx(a), B = hx(b);
      return `rgb(${A.map((v, i) => Math.round(v + (B[i] - v) * t)).join(',')})`;
    };
    const COAT = mix('#8a909b', '#b23a2f', anger * 0.55);   // main fur
    const BELLY = mix('#b7bcc4', '#c8635a', anger * 0.5);    // lighter underside
    const DARK = mix('#5f6670', '#7a241c', anger * 0.55);   // shadow/ears
    const OUTW = '#33373f';
    const t = performance.now() / 1000;

    // One wolf, drawn in local units (origin at the paws, +x = forward/right,
    // +y measured up). A bounding body + swinging legs sell the run.
    const drawWolf = (cx: number, scale: number, i: number): void => {
      const cy = terrainY(cx);
      const p = t * 9 + i * 1.4;                 // stride phase
      ctx.save();
      ctx.translate(toSX(cx), toSY(cy));
      ctx.scale(zoom * scale, zoom * scale);
      const bob = 3 * Math.sin(2 * p) - 2;       // gallop bound (lifts off slightly)
      ctx.translate(0, -bob);
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';

      // Legs: thick rounded segments hip→paw; paw swings + lifts on the forward
      // half of its cycle. Back legs drawn first so the body overlaps them.
      const legAt = (hipX: number, ph: number): void => {
        const reach = 16, swing = Math.sin(p + ph);
        const px = hipX + reach * swing;
        const py = Math.max(0, 11 * Math.cos(p + ph));   // lift while swinging forward
        ctx.strokeStyle = OUTW; ctx.lineWidth = 9;
        ctx.beginPath(); ctx.moveTo(hipX, -32); ctx.lineTo(px, -py); ctx.stroke();
        ctx.strokeStyle = DARK; ctx.lineWidth = 6;
        ctx.beginPath(); ctx.moveTo(hipX, -32); ctx.lineTo(px, -py); ctx.stroke();
      };
      legAt(-30, Math.PI * 0.6); legAt(-36, Math.PI * 1.6);   // back pair
      legAt(30, 0);              legAt(24, Math.PI);          // front pair

      ctx.strokeStyle = OUTW; ctx.lineWidth = 3.5;
      // Bushy tail sweeping back and up.
      ctx.fillStyle = COAT;
      ctx.beginPath();
      ctx.moveTo(-40, -48);
      ctx.quadraticCurveTo(-66, -54, -70, -34);
      ctx.quadraticCurveTo(-58, -42, -42, -40);
      ctx.closePath(); ctx.fill(); ctx.stroke();
      // Body — rounded ellipse.
      ctx.fillStyle = COAT;
      ctx.beginPath(); ctx.ellipse(-4, -46, 42, 17, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Belly highlight.
      ctx.fillStyle = BELLY;
      ctx.beginPath(); ctx.ellipse(-2, -40, 34, 9, 0, 0, Math.PI * 2); ctx.fill();
      // Neck + head.
      ctx.fillStyle = COAT;
      ctx.beginPath();
      ctx.moveTo(26, -56); ctx.lineTo(40, -64); ctx.lineTo(46, -50); ctx.lineTo(30, -42);
      ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.ellipse(48, -54, 16, 13, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // Snout.
      ctx.beginPath();
      ctx.moveTo(58, -58); ctx.lineTo(72, -50); ctx.lineTo(70, -44); ctx.lineTo(56, -46);
      ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle = OUTW;
      ctx.beginPath(); ctx.arc(71, -49, 2.4, 0, Math.PI * 2); ctx.fill();   // nose
      // Ears.
      ctx.fillStyle = DARK;
      for (const ex of [40, 52]) {
        ctx.beginPath(); ctx.moveTo(ex, -64); ctx.lineTo(ex + 4, -76); ctx.lineTo(ex + 9, -64);
        ctx.closePath(); ctx.fill(); ctx.stroke();
      }
      // Eye — glares brighter red as anger climbs.
      ctx.fillStyle = mix('#3a2f12', '#ff2a2a', 0.3 + anger * 0.7);
      ctx.beginPath(); ctx.ellipse(50, -56, 3.2, 2.4, 0, 0, Math.PI * 2); ctx.fill();
      // Fang.
      ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.moveTo(64, -45); ctx.lineTo(67, -45); ctx.lineTo(65.5, -40); ctx.closePath(); ctx.fill();
      ctx.restore();
    };
    // Back-to-front: lead wolf (closest, biggest) on top.
    const packScale = [0.82, 0.9, 1.0];
    [...WOLF_PACK_OFFSETS].reverse().forEach((off, k) => {
      const i = WOLF_PACK_OFFSETS.length - 1 - k;
      drawWolf(wolfLeadX + off, packScale[i] ?? 0.82, i);
    });

    // --- Off-screen indicator (mirror of the house indicator, left edge) ---
    const wsx = toSX(wolfLeadX);
    if (wsx < -20 && !won && !gameOver) {
      const IX = 40, IY = H * 0.30;
      ctx.fillStyle = 'rgba(0,0,0,0.4)';
      ctx.fillRect(IX - 26, IY - 24, 60, 48);
      // Wolf silhouette
      ctx.fillStyle = WOLF_COLOR;
      ctx.fillRect(IX - 8, IY - 6, 18, 8);    // body
      ctx.fillRect(IX - 8, IY + 2, 3,  6);    // back leg
      ctx.fillRect(IX + 7, IY + 2, 3,  6);    // front leg
      ctx.fillRect(IX + 8, IY - 12, 8, 8);    // head
      ctx.beginPath();
      ctx.moveTo(IX + 9,  IY - 12);
      ctx.lineTo(IX + 12, IY - 12);
      ctx.lineTo(IX + 10, IY - 16);
      ctx.closePath(); ctx.fill();
      // Red eye
      ctx.fillStyle = '#ff3030';
      ctx.fillRect(IX + 13, IY - 9, 2, 2);
      // Arrow pointing left (where the wolves are)
      ctx.fillStyle = '#ff3030';
      ctx.beginPath();
      ctx.moveTo(IX - 14, IY);
      ctx.lineTo(IX - 22, IY - 5);
      ctx.lineTo(IX - 22, IY + 5);
      ctx.closePath(); ctx.fill();
      // Distance
      ctx.fillStyle = '#fff';
      ctx.font = '11px ui-monospace, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(`${(gap / 10).toFixed(0)}m`, IX, IY + 20);
      ctx.textAlign = 'start';
    }
  }

  // Biker — orientation follows slope while rolling, velocity while airborne.
  // atan2(-vy, vx) works for both cases: on the ground vy = slope·vx, so the
  // same formula gives -atan(slope).
  const bsx = toSX(ball.x), bsy = toSY(ball.y);
  const v = Math.hypot(ball.vx, ball.vy);
  const targetAngle = v > 5 ? Math.atan2(-ball.vy, ball.vx) : currentBikerAngle;
  currentBikerAngle += (targetAngle - currentBikerAngle) * 0.20;

  // Wheel-anim clock — keep ticking through `won` so the wall-clock dt stays
  // small, then on reset the animation resumes cleanly. The frame counter
  // itself only advances while moving AND still on the bike.
  const nowMs = performance.now();
  const dtMs = nowMs - lastBikerAnimT;
  lastBikerAnimT = nowMs;
  if (spd > ANIM_MIN_SPEED && !won && !paused) bikerAnimMs += dtMs;
  const frame = Math.floor(bikerAnimMs / BIKER_FRAME_MS) % BIKER_FRAMES;

  // Biker — hidden on win (entered the barn) or splatter (no more rider).
  // The sprite is pixel art: switch back to nearest-neighbor so the photographic
  // smoothing enabled for the backgrounds doesn't blur it under rotation/scale.
  ctx.imageSmoothingEnabled = false;
  if (!won && splatterPos === null) {
    if (bikerImgReady) {
      const w = BIKER_W * zoom;
      const h = BIKER_H * zoom;
      ctx.save();
      ctx.translate(bsx, bsy);
      ctx.rotate(currentBikerAngle);
      ctx.drawImage(
        bikerImg,
        frame * BIKER_VB_W, 0, BIKER_VB_W, BIKER_VB_H,
        -w / 2, -h, w, h
      );
      ctx.restore();
    } else {
      // Fallback while the sprite is loading.
      const br = ball.r * zoom;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(bsx, bsy, br, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Splatter — drawn at the impact point. Layered blobs + spray.
  if (splatterPos !== null) {
    const sx = toSX(splatterPos.x), sy = toSY(splatterPos.y);
    ctx.fillStyle = '#8a0e0e';
    ctx.beginPath(); ctx.arc(sx, sy, 20 * zoom, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#c92e2e';
    for (const [dx, dy] of [[-24, -10], [22, -14], [-14, 16], [26, 6], [0, -24], [-6, 20]]) {
      ctx.beginPath(); ctx.arc(sx + dx * zoom, sy + dy * zoom, 7 * zoom, 0, Math.PI * 2); ctx.fill();
    }
    ctx.fillStyle = '#5a0e0e';
    for (const [dx, dy] of [[-34, -22], [34, -20], [-30, 26], [32, 22], [-12, -34], [14, 32], [-44, 4], [40, -6]]) {
      ctx.beginPath(); ctx.arc(sx + dx * zoom, sy + dy * zoom, 3 * zoom, 0, Math.PI * 2); ctx.fill();
    }
  }

  if (gameOver) {
    const bloody = dieReason === 'spiked' || dieReason === 'caught';
    ctx.fillStyle = bloody ? 'rgba(60,0,0,0.55)' : 'rgba(0,0,0,0.55)';
    ctx.fillRect(0, 0, W, H);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = bloody ? '#ff6b6b' : '#fff';
    ctx.font = 'bold 56px ui-monospace, Menlo, monospace';
    ctx.fillText(bloody ? 'soo so dead' : 'GAME OVER', W / 2, H / 2 - 30);
    if (!bloody) {
      ctx.fillStyle = '#fff';
      ctx.font = '14px ui-monospace, Menlo, monospace';
      ctx.fillText(
        `distance ${(maxDist / 10).toFixed(0)}m   best speed ${bestSpeed.toFixed(0)}`,
        W / 2, H / 2 + 20
      );
    }
    ctx.fillStyle = '#ffd23f';
    ctx.font = '14px ui-monospace, Menlo, monospace';
    ctx.fillText('press SPACE to restart', W / 2, H / 2 + 50);
    ctx.textAlign = 'start';
    ctx.textBaseline = 'alphabetic';
  }

  if (won) {
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(0, 0, W, H);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#ffd23f';
    ctx.font = 'bold 56px ui-monospace, Menlo, monospace';
    ctx.fillText('SAFE!', W / 2, H / 2 - 30);
    ctx.fillStyle = '#fff';
    ctx.font = '14px ui-monospace, Menlo, monospace';
    ctx.fillText(
      `${LEVELS[currentLevel].name} cleared   best speed ${bestSpeed.toFixed(0)}`,
      W / 2, H / 2 + 20
    );
    ctx.fillStyle = '#ffd23f';
    const nextMsg = currentLevel < LEVELS.length - 1
      ? 'press SPACE for next level'
      : 'press SPACE to ride again';
    ctx.fillText(nextMsg, W / 2, H / 2 + 50);
    ctx.textAlign = 'start';
    ctx.textBaseline = 'alphabetic';
  }

  if (paused) {
    ctx.fillStyle = 'rgba(0,0,0,0.6)';
    ctx.fillRect(0, 0, W, H);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 56px ui-monospace, Menlo, monospace';
    ctx.fillText('PAUSED', W / 2, H / 2 - 80);
    ctx.fillStyle = '#ddd';
    ctx.font = '14px ui-monospace, Menlo, monospace';
    ctx.fillText('SPACE / click / tap — dive the downhills to gain speed', W / 2, H / 2 - 10);
    ctx.fillText('R — restart       ESC — resume', W / 2, H / 2 + 16);
    ctx.fillStyle = '#ffd23f';
    ctx.fillText('Will you reach the safety quick enough or die a bloody mess?', W / 2, H / 2 + 60);
    ctx.textAlign = 'start';
    ctx.textBaseline = 'alphabetic';
  }
}

// --- Mute toggle (standalone icon, top-right) --------------------------------
{
  const muteBtn = document.createElement('button');
  muteBtn.style.cssText =
    'position:fixed;top:8px;right:12px;padding:0;margin:0;' +
    'background:transparent;border:none;cursor:pointer;' +
    'font:inherit;font-size:22px;line-height:1;' +
    'text-shadow:0 1px 2px #000;';
  muteBtn.setAttribute('aria-label', 'mute');
  document.body.appendChild(muteBtn);

  let muted = localStorage.getItem('pumptrack-muted') === '1';
  setMuted(muted);
  const paintMute = (): void => { muteBtn.textContent = muted ? '🔇' : '🔊'; };
  paintMute();
  muteBtn.addEventListener('click', () => {
    ensureAudio();
    muted = !muted;
    setMuted(muted);
    try { localStorage.setItem('pumptrack-muted', muted ? '1' : '0'); } catch { /* ignore */ }
    paintMute();
    muteBtn.blur();
  });
}

// --- Level picker (transparent floating text, below the mute icon) ----------
{
  const picker = document.createElement('div');
  picker.style.cssText =
    'position:fixed;top:44px;right:12px;font-size:12px;color:#eee;' +
    'font-family:ui-monospace,Menlo,monospace;text-align:right;' +
    'text-shadow:0 1px 2px #000;';
  const btnStyle =
    'display:block;margin:0 0 0 auto;padding:2px 0;' +
    'background:transparent;color:#eee;border:none;cursor:pointer;' +
    'font:inherit;text-align:right;text-shadow:0 1px 2px #000;';
  picker.innerHTML =
    '<div style="opacity:0.5;margin-bottom:2px">LEVEL</div>' +
    LEVELS.map((l, i) =>
      `<button data-level="${i}" style="${btnStyle}">${i + 1}. ${l.name}</button>`
    ).join('');
  document.body.appendChild(picker);

  const levelButtons = picker.querySelectorAll<HTMLButtonElement>('button[data-level]');
  const paint = (): void => {
    levelButtons.forEach(b => {
      const active = Number(b.dataset.level) === currentLevel;
      b.style.opacity = active ? '1' : '0.5';
      b.style.fontWeight = active ? 'bold' : 'normal';
    });
  };
  picker.addEventListener('click', (e: MouseEvent) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!btn || btn.dataset.level === undefined) return;
    currentLevel = Number(btn.dataset.level);
    reset();
    paint();
    btn.blur();
  });
  repaintPicker = paint;
  paint();
}

// --- Main loop ---------------------------------------------------------------
function frame(): void {
  const now = performance.now() / 1000;
  let dt = now - lastT; lastT = now;
  if (dt > 0.1) dt = 0.1;
  acc += dt;
  while (acc >= FIXED_DT) { step(FIXED_DT); acc -= FIXED_DT; }
  draw();
  // Wolf "visibility" for snarl gain. Tied to camera, not a fixed world span:
  // audible band stretches one full screen-width (in world units) behind the
  // bike, so as you zoom out the wolves audibly bleed in from further back.
  // 0 = at/past that band's far edge, 1 = at the bike.
  const audibleSpanWorld = W / currentZoom;
  const wolfVis = 1 - (ball.x - wolfLeadX) / audibleSpanWorld;
  updateAudio(ball.grounded, Math.hypot(ball.vx, ball.vy), wolfVis);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
