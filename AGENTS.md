# Agent guide — pumptrack

A single-file Canvas 2D game (Tiny Wings-style). TypeScript, Vite, zero runtime deps. Keep it that way.

## Files
- `src/main.ts` — everything: physics, rendering, input, level data, level picker UI.
- `src/audio.ts` — synthesized pedal click loop + recorded "yay" playback. Gesture-gated.
- `index.html` — minimal HTML shell + CSS.
- `public/` — runtime assets: `biker.png` sprite strip, `terrain.png` tile, `bg-far.png` / `bg-near.png` parallax, `yay*.m4a` clips.
- `scripts/gen-placeholders.py` — regenerate placeholder PNGs. Non-destructive by default; `--force` overwrites real art.
- `dist/` — build output. Don't edit by hand.

## Commands
- `npm run dev` — Vite dev server.
- `npm run build` — production bundle to `dist/`.
- `npm run typecheck` — `tsc --noEmit`. Run this before declaring work done.

No tests, no linter. Strict TS + manual playtest is the bar.

## Coordinate system
World **Y is up**. `terrainY(x)` returns a larger number for a higher hill. Camera transform in `draw()`:

```
sx = (wx - camX) * zoom + W/2
sy = (camY - wy) * zoom + H/2
```

Ball is **above** the ground when `ball.y > terrainY(ball.x)`; landing test is `ball.y <= gy`. Don't flip these.

## Terrain
Each level is a sum of sines:

```ts
{ name: '...', terrain: [[amplitude, frequency, phase], ...] }
```

- `terrainY(x)` — height.
- `terrainSlope(x)` — `dy/dx`.
- `terrainYpp(x)` — `d²y/dx²`.
- `terrainCurvature(x)` — signed κ. Negative at a crest (concave-down) — used by the launch test.

If you change the terrain function shape, update **all three** derivatives — the ground-tangent physics and the launch test both depend on them. Adding levels: append to `LEVELS`; the picker UI rebuilds from the array. Two incommensurate sines produce visibly varying crest heights — pairs like `(f, 1.75·f)` work well.

## Physics
Fixed timestep `FIXED_DT = 1/240`. Don't accumulate per-frame state outside `step(dt)`.

- **Grounded.** Velocity is projected onto the slope tangent each step; gravity acts along the tangent so downhills accelerate and uphills decelerate. Dive switches `G_GROUND → G_GROUND_DIVE`. Pressing on a downhill = pump (more speed); pressing on an uphill = cost.
- **Airborne.** Standard ballistic. Dive switches `G_AIR_FLOAT → G_AIR_DIVE`; the big ratio (≈5.7×) is what produces the floaty-up / snap-down feel — don't compress it without retuning the launch test.
- **Launch (at a crest).** Required centripetal `s²·|κ| > g_air / L`. Tested against airborne gravity on purpose so takeoff feel matches airtime gravity.
- **Landing.** Project velocity onto slope tangent; **no bounce**. Discards the normal component, keeps tangential. Don't add bounce without redesigning the next ridge or every dip launches the bike.
- **Stall.** Speed < `STALL_SPD` for `STALL_TIME` seconds → `gameOver`.

Tuning constants live near the top of the physics section (`G_*`, `FRICTION`, `STALL_*`). Tune in small steps and playtest both levels.

## Rendering
- Pixel-art aesthetic. `ctx.imageSmoothingEnabled = false` is set on init and **re-set on resize** (the context resets state when `canvas.width/height` is reassigned). Don't drop the resize line.
- Parallax layers draw with integer `PIXEL_SCALE = 2` and tile on X. Anchored to a fixed screen Y so they don't bob with vertical camera movement.
- Terrain interior uses a `CanvasPattern` with `setTransform(DOMMatrix)` so the tile is anchored to world (0,0) and scales+scrolls with the camera. Without that anchoring the pattern crawls under the terrain as the camera moves.
- Camera Y: `camY = max(camYGround, camYBall)` — pinned to the terrain midline while grounded, follows the ball when airborne. Zoom eases out at altitude so you can see where you'll land.
- Biker sprite: horizontal strip of `BIKER_FRAMES × BIKER_VB_W` px. Wheels are **baked into each frame**; animation is `frame = floor(animMs / BIKER_FRAME_MS) % BIKER_FRAMES`. The wheel-anim clock only advances while speed > `ANIM_MIN_SPEED`. Sprite rotates with velocity direction (works for both grounded and airborne — on ground `vy = slope·vx` so the same `atan2(-vy, vx)` gives the slope angle). Replace `/public/biker.png` to re-skin; keep the strip layout.

## Audio
- `initAudio()` is idempotent and **must be called from a user gesture** — currently wired into the input listeners via `ensureAudio()`. Don't add audio code that runs before first input.
- Pedalling is synthesized (click-train buffer, looped, rate + gain modulated by ground speed).
- "Yay" clips are decoded `AudioBuffer`s loaded from `/public/yay*.m4a`, fired on real jumps only.
- Real-jump detection: `airborneT >= YAY_MIN_AIR` (0.35 s of continuous air), fires once per jump. Tiny hop-skips intentionally don't trigger.

## Assets
Replace files in `/public` to re-skin. If files go missing, `python3 scripts/gen-placeholders.py` regenerates placeholders (use `--force` to overwrite real art — be careful). The biker strip width must equal `BIKER_FRAMES × BIKER_VB_W` (default 4 × 64 = 256 px) or the frame slicing breaks.

## Conventions
- **No runtime deps.** Don't pull in a game engine, physics lib, asset pipeline, or framework.
- **Single-file game logic.** Keep it in `src/main.ts` unless something earns its own module the way `audio.ts` did.
- **Comments explain why, not what.** Existing comments are the bar — match that density.
- **Pixel art only.** No smooth gradients on sprites or terrain fills. The sky gradient is the exception.
- **Determinism.** All physics in `step(dt)` with fixed `FIXED_DT`. Render-side state (zoom easing, sprite angle easing, anim clock) is separate and may use wall-clock deltas — keep it that way.

## Deploy
Auto-deploys to Vercel on push to `main`. Live at https://pumptrack.wiwacloud.com/. Manual: `npx vercel@latest --prod`.

## Open work (also in README)
- Supabase + leaderboard on ESC.
- Biker redesign — more realistic, posture changes on dive.
- Better sounds + soundtrack.
- Define win/lose beyond stall.
- Shadow-rider bots; possibly multiplayer.
