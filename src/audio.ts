// Minimal in-browser audio. Pedalling synthesized (no assets), "yay" is a
// recorded clip decoded into an AudioBuffer and fired on takeoff.

let ac: AudioContext | null = null;
let master: GainNode;

let pedalSrc: AudioBufferSourceNode;
let pedalGain: GainNode;

// Mute state can be set before initAudio() runs (audio is gesture-gated).
// initAudio() reads it when setting the initial master gain; later toggles
// ramp the gain via setTargetAtTime so the change isn't a click.
let muted = false;
const UNMUTED_GAIN = 0.6;

export function setMuted(v: boolean): void {
  muted = v;
  if (ac) master.gain.setTargetAtTime(muted ? 0 : UNMUTED_GAIN, ac.currentTime, 0.02);
}

let yayBuffer: AudioBuffer | null = null;
let sheepBuffer: AudioBuffer | null = null;

// Snarl is a looping wolf sound; gain rises as the pack closes in.
// Set well above 1.0 — snarls are the headline sound; pedal/yay/sheep are
// duck-mixed below it via their own sub-gain nodes.
let snarlSrc: AudioBufferSourceNode | null = null;
let snarlGain: GainNode | null = null;
const SNARL_MAX_GAIN = 1.5;

// Sub-mix gains so the relative levels of one-shots and pedalling don't
// drown out the snarl. Tweak these, not master.
const PEDAL_MAX = 0.08;
const YAY_GAIN = 0.45;
const SHEEP_GAIN = 0.6;

function pedalLoop(): AudioBuffer {
  const sr = ac!.sampleRate;
  const dur = 1.0;
  const buf = ac!.createBuffer(1, sr * dur, sr);
  const d = buf.getChannelData(0);
  const clickRate = 6;
  for (let i = 0; i < d.length; i++) {
    const t = i / sr;
    const phase = (t * clickRate) % 1;
    const env = Math.max(0, 1 - phase * 30);
    d[i] = (Math.random() * 2 - 1) * env * 0.4;
  }
  return buf;
}

async function loadYay(): Promise<void> {
  try {
    const res = await fetch('/yay.mp3');
    const arr = await res.arrayBuffer();
    yayBuffer = await ac!.decodeAudioData(arr);
  } catch {
    // Missing — yays just won't play.
  }
}

async function loadSheep(): Promise<void> {
  try {
    const res = await fetch('/sheep.mp3');
    const arr = await res.arrayBuffer();
    sheepBuffer = await ac!.decodeAudioData(arr);
  } catch {
    // Missing — death is silent.
  }
}

async function loadSnarl(): Promise<void> {
  if (!ac) return;
  try {
    const res = await fetch('/snarl.mp3');
    const arr = await res.arrayBuffer();
    const buf = await ac.decodeAudioData(arr);
    // Loop the snarl through its own gain node so we can scale by proximity.
    snarlGain = ac.createGain();
    snarlGain.gain.value = 0;
    snarlGain.connect(master);
    snarlSrc = ac.createBufferSource();
    snarlSrc.buffer = buf;
    snarlSrc.loop = true;
    snarlSrc.connect(snarlGain);
    snarlSrc.start();
  } catch {
    // Skip if missing; wolves are still visible.
  }
}

export function initAudio(): void {
  if (ac) {
    if (ac.state === 'suspended') void ac.resume();
    return;
  }
  ac = new AudioContext();
  master = ac.createGain();
  master.gain.value = muted ? 0 : UNMUTED_GAIN;
  master.connect(ac.destination);

  // Pedalling: synthesized click-ticks, louder + faster with ground speed.
  pedalSrc = ac.createBufferSource();
  pedalSrc.buffer = pedalLoop();
  pedalSrc.loop = true;
  pedalGain = ac.createGain();
  pedalGain.gain.value = 0;
  pedalSrc.connect(pedalGain);
  pedalGain.connect(master);
  pedalSrc.start();

  void loadYay();
  void loadSheep();
  void loadSnarl();
}

export function updateAudio(grounded: boolean, speed: number, wolfVis: number): void {
  if (!ac) return;
  const t = ac.currentTime;
  // Pedalling only; yay is fired per-takeoff from main.ts.
  const pedalTarget = grounded ? Math.min(PEDAL_MAX, speed / 3000) : 0;
  pedalGain.gain.setTargetAtTime(pedalTarget, t, 0.04);
  const rate = 0.4 + Math.min(2.5, speed / 300);
  pedalSrc.playbackRate.setTargetAtTime(rate, t, 0.05);
  // Snarl scales with the wolf's camera-relative position: 0 = a full screen
  // behind, 1 = at the bike. Sqrt curve so they're already clearly audible
  // when on-screen, not just when they're about to catch you.
  if (snarlGain) {
    const v = Math.max(0, Math.min(1, wolfVis));
    snarlGain.gain.setTargetAtTime(Math.sqrt(v) * SNARL_MAX_GAIN, t, 0.1);
  }
}

// Fire once per real jump. If a previous yay is still playing, skip — no
// layering, no cut-off.
let yayPlaying = false;
export function playYay(): void {
  if (!ac || !yayBuffer || yayPlaying) return;
  const src = ac.createBufferSource();
  src.buffer = yayBuffer;
  const g = ac.createGain();
  g.gain.value = YAY_GAIN;
  src.connect(g).connect(master);
  src.onended = () => { yayPlaying = false; };
  src.start();
  yayPlaying = true;
}

export function playSheep(): void {
  if (!ac || !sheepBuffer) return;
  const src = ac.createBufferSource();
  src.buffer = sheepBuffer;
  const g = ac.createGain();
  g.gain.value = SHEEP_GAIN;
  src.connect(g).connect(master);
  src.start();
}
