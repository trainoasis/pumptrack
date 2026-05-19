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
// Barn dimensions live at module scope because the spike collision logic
// needs them. If you re-tune any of these, both render and physics update.
const BARN_BODY_W = 540;
const BARN_BODY_H = 280;
const BARN_ROOF_H = 180;
const BARN_ROOF_OH = 22;
const BARN_DOOR_W = 88;
const BARN_DOOR_H = 144;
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
const WOLF_PACK_OFFSETS = [0, -62, -120] as const;  // lead + two trailing
const WOLF_COLOR = '#33303a';        // dark slate; eyes are the only red bit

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

// Terrain fill tile (tileable both axes). Scrolls + zooms with the world.
// Replace /public/terrain.png to re-skin.
const terrainTile = new Image();
let terrainPattern: CanvasPattern | null = null;
terrainTile.addEventListener('load', () => {
  terrainPattern = ctx.createPattern(terrainTile, 'repeat');
});
terrainTile.src = '/terrain.png';
// Each tile pixel = TERRAIN_TILE_SCALE world units (matches bg parallax 2× scale).
const TERRAIN_TILE_SCALE = 2;

// Parallax background layers (tileable on X). Replace PNGs in /public to re-skin.
const bgFar = new Image();
let bgFarReady = false;
bgFar.addEventListener('load', () => { bgFarReady = true; });
bgFar.src = '/bg-far.png';

const bgNear = new Image();
let bgNearReady = false;
bgNear.addEventListener('load', () => { bgNearReady = true; });
bgNear.src = '/bg-near.png';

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

  // Sky
  const sky = ctx.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, '#122a4d');
  sky.addColorStop(1, '#f4a259');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H);

  // Parallax — layers scroll slower than the camera (factor < 1) and tile on X.
  // Anchored to a fixed screen Y so they don't bob with vertical camera movement.
  // PIXEL_SCALE: integer upscale of native art so it stays crisp.
  const PIXEL_SCALE = 2;
  const drawParallax = (img: HTMLImageElement, factor: number, screenBottomY: number): void => {
    const dw = img.width  * PIXEL_SCALE;
    const dh = img.height * PIXEL_SCALE;
    const yTop = screenBottomY - dh;
    // Use modulo with positive result so scrolling works either direction.
    let offset = -((camX * factor) % dw);
    if (offset > 0) offset -= dw;
    for (let x = offset; x < W; x += dw) ctx.drawImage(img, x, yTop, dw, dh);
  };
  if (bgFarReady)  drawParallax(bgFar,  0.10, H * 0.78);
  if (bgNearReady) drawParallax(bgNear, 0.30, H * 0.92);

  // Terrain
  const worldHalfW = (W / 2) / zoom;
  const xStart = camX - worldHalfW - 10;
  const xEnd   = camX + worldHalfW + 10;
  const STEP = Math.max(2, 4 / zoom);

  if (terrainPattern) {
    // Map pattern (tile) coords to canvas coords so the tile is anchored to
    // world (0,0) and scales+scrolls with the camera.
    const s = TERRAIN_TILE_SCALE * zoom;
    terrainPattern.setTransform(new DOMMatrix([
      s, 0, 0, s,
      W / 2 - camX * zoom,
      H / 2 + camY * zoom,
    ]));
    ctx.fillStyle = terrainPattern;
  } else {
    ctx.fillStyle = '#2d1b3d';
  }
  ctx.beginPath();
  ctx.moveTo(toSX(xStart), H);
  for (let x = xStart; x <= xEnd; x += STEP) ctx.lineTo(toSX(x), toSY(terrainY(x)));
  ctx.lineTo(toSX(xEnd), H);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = '#ff6b6b';
  ctx.lineWidth = 3;
  ctx.beginPath();
  for (let x = xStart; x <= xEnd; x += STEP) {
    const sx = toSX(x), sy = toSY(terrainY(x));
    if (x === xStart) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
  }
  ctx.stroke();

  // Farmhouse + cattle — anchored at the level's endX (door is at endX so the
  // bike arrives at the door, not at the wall). Drawn before the biker so the
  // biker passes in front on arrival. All dims in world units × zoom.
  // Sized ~5× biker height so it reads as a real building from a distance.
  {
    const fx = LEVELS[currentLevel].endX;
    const fy = terrainY(fx);
    const z = zoom;
    // Windows + door are dim until the rider arrives; on win the lights snap on.
    const lightColor = won ? '#ffd23f' : '#3a2a4a';

    // --- Barn body (red planks) ---
    // Aliased to the module-level BARN_* constants so the spike-collision
    // physics and the renderer can't drift out of sync.
    const BODY_W = BARN_BODY_W, BODY_H = BARN_BODY_H, ROOF_H = BARN_ROOF_H, ROOF_OH = BARN_ROOF_OH;
    ctx.fillStyle = '#a83a3a';
    ctx.fillRect(toSX(fx - BODY_W / 2), toSY(fy + BODY_H), BODY_W * z, BODY_H * z);
    // Vertical plank shadow lines
    ctx.fillStyle = '#7a2828';
    for (let px = -BODY_W / 2 + 32; px < BODY_W / 2 - 24; px += 56) {
      ctx.fillRect(toSX(fx + px), toSY(fy + BODY_H - 6), 2 * z, (BODY_H - 12) * z);
    }
    // Steep gable roof with slight overhang
    ctx.fillStyle = '#1f1330';
    ctx.beginPath();
    ctx.moveTo(toSX(fx - BODY_W / 2 - ROOF_OH), toSY(fy + BODY_H));
    ctx.lineTo(toSX(fx + BODY_W / 2 + ROOF_OH), toSY(fy + BODY_H));
    ctx.lineTo(toSX(fx),                        toSY(fy + BODY_H + ROOF_H));
    ctx.closePath();
    ctx.fill();
    // Loft window (triangle in the gable) — dim until win, yellow on win
    ctx.fillStyle = lightColor;
    ctx.beginPath();
    ctx.moveTo(toSX(fx - 28), toSY(fy + BODY_H + ROOF_H * 0.35));
    ctx.lineTo(toSX(fx + 28), toSY(fy + BODY_H + ROOF_H * 0.35));
    ctx.lineTo(toSX(fx),      toSY(fy + BODY_H + ROOF_H * 0.78));
    ctx.closePath();
    ctx.fill();
    // Side windows with cross-frame
    const drawWindow = (cx: number, baseY: number, w: number, h: number): void => {
      ctx.fillStyle = lightColor;
      ctx.fillRect(toSX(cx - w / 2), toSY(baseY + h), w * z, h * z);
      ctx.fillStyle = '#1f1330';
      ctx.fillRect(toSX(cx - 1),         toSY(baseY + h),       2 * z, h * z);
      ctx.fillRect(toSX(cx - w / 2),     toSY(baseY + h / 2),   w * z, 2 * z);
    };
    drawWindow(fx - 170, fy + 150, 48, 56);
    drawWindow(fx + 170, fy + 150, 48, 56);
    // Door with frame + cross — door is centered at endX (the finish line)
    const DOOR_W = BARN_DOOR_W, DOOR_H = BARN_DOOR_H;
    ctx.fillStyle = '#1f1330';
    ctx.fillRect(toSX(fx - DOOR_W / 2 - 4), toSY(fy + DOOR_H + 4), (DOOR_W + 8) * z, (DOOR_H + 4) * z);
    ctx.fillStyle = lightColor;
    ctx.fillRect(toSX(fx - DOOR_W / 2), toSY(fy + DOOR_H), DOOR_W * z, DOOR_H * z);
    ctx.fillStyle = '#1f1330';
    ctx.fillRect(toSX(fx - 2),               toSY(fy + DOOR_H),        4 * z, DOOR_H * z);
    ctx.fillRect(toSX(fx - DOOR_W / 2), toSY(fy + DOOR_H * 0.55), DOOR_W * z, 4 * z);

    // --- Silo (tan cylinder + dark dome) ---
    const SILO_X = fx + BODY_W / 2 + 90, SILO_W = 110, SILO_H = 440;
    ctx.fillStyle = '#d6c8a3';
    ctx.fillRect(toSX(SILO_X - SILO_W / 2), toSY(fy + SILO_H), SILO_W * z, SILO_H * z);
    // Bands
    ctx.fillStyle = '#9c8e6a';
    for (let by = 60; by < SILO_H - 16; by += 80) {
      ctx.fillRect(toSX(SILO_X - SILO_W / 2), toSY(fy + by + 3), SILO_W * z, 3 * z);
    }
    // Dome + finial
    ctx.fillStyle = '#1f1330';
    ctx.beginPath();
    ctx.arc(toSX(SILO_X), toSY(fy + SILO_H), (SILO_W / 2) * z, Math.PI, 2 * Math.PI);
    ctx.closePath();
    ctx.fill();
    ctx.fillRect(toSX(SILO_X - 3), toSY(fy + SILO_H + 30), 6 * z, 22 * z);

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
    const barnLeftSX = toSX(fx - BODY_W / 2 - ROOF_OH);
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
    const drawWolf = (cx: number): void => {
      const cy = terrainY(cx);
      // Dims in world units — ~40% bigger than v1, with a snout + drooping tail.
      const BW = 56;   // body length
      const BH = 16;   // body height
      const LH = 18;   // leg length
      const LW = 4;    // leg width
      const NW = 16;   // neck/head block width
      const NH = 18;   // neck/head block height (rises above body)
      const SW = 16;   // snout length forward of head
      const SH = 8;    // snout height
      // Trot cycle: legs alternate every 110ms.
      const phase = Math.floor(performance.now() / 110) % 2;
      const liftA = phase === 0 ? 0 : 4;
      const liftB = phase === 0 ? 4 : 0;

      ctx.fillStyle = WOLF_COLOR;
      // Body
      ctx.fillRect(toSX(cx - BW / 2), toSY(cy + LH + BH), BW * zoom, BH * zoom);
      // Drooping tail — two stepped rects sloping back-and-down from rear-top.
      ctx.fillRect(toSX(cx - BW / 2 - 8),  toSY(cy + LH + BH - 2), 8 * zoom, 6 * zoom);
      ctx.fillRect(toSX(cx - BW / 2 - 16), toSY(cy + LH + BH - 8), 8 * zoom, 6 * zoom);
      ctx.fillRect(toSX(cx - BW / 2 - 22), toSY(cy + LH + BH - 13), 6 * zoom, 5 * zoom);
      // 4 legs — alternating lift heights for the trot animation
      ctx.fillRect(toSX(cx - BW / 2 + 4),    toSY(cy + LH - liftA), LW * zoom, (LH - liftA) * zoom);
      ctx.fillRect(toSX(cx - BW / 2 + 16),   toSY(cy + LH - liftB), LW * zoom, (LH - liftB) * zoom);
      ctx.fillRect(toSX(cx + BW / 2 - 20),   toSY(cy + LH - liftA), LW * zoom, (LH - liftA) * zoom);
      ctx.fillRect(toSX(cx + BW / 2 - 8),    toSY(cy + LH - liftB), LW * zoom, (LH - liftB) * zoom);
      // Neck/head — taller block rising above body, at the front (right)
      ctx.fillRect(toSX(cx + BW / 2 - 4), toSY(cy + LH + BH + NH - 2), NW * zoom, NH * zoom);
      // Snout — extends forward from lower half of head
      ctx.fillRect(toSX(cx + BW / 2 + NW - 4), toSY(cy + LH + BH + 6), SW * zoom, SH * zoom);
      // Pointy ears
      const earBaseY = cy + LH + BH + NH - 2;
      ctx.beginPath();
      ctx.moveTo(toSX(cx + BW / 2 - 2),  toSY(earBaseY));
      ctx.lineTo(toSX(cx + BW / 2 + 3),  toSY(earBaseY));
      ctx.lineTo(toSX(cx + BW / 2 + 0.5), toSY(earBaseY + 7));
      ctx.closePath(); ctx.fill();
      ctx.beginPath();
      ctx.moveTo(toSX(cx + BW / 2 + 6),  toSY(earBaseY));
      ctx.lineTo(toSX(cx + BW / 2 + 11), toSY(earBaseY));
      ctx.lineTo(toSX(cx + BW / 2 + 8.5), toSY(earBaseY + 7));
      ctx.closePath(); ctx.fill();
      // Red eye on the snout-side of the head
      ctx.fillStyle = '#ff2a2a';
      ctx.fillRect(toSX(cx + BW / 2 + NW - 6), toSY(cy + LH + BH + 16), 3 * zoom, 3 * zoom);
    };
    for (const off of WOLF_PACK_OFFSETS) drawWolf(wolfLeadX + off);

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
