// Small synthesized sound set. No files to load, nothing to license.
let ctx: AudioContext | null = null;
let muted = (() => {
  try {
    return localStorage.getItem("brink.muted") === "1";
  } catch {
    return false;
  }
})();

export const isMuted = () => muted;
export function setMuted(m: boolean) {
  muted = m;
  try {
    localStorage.setItem("brink.muted", m ? "1" : "0");
  } catch {
    /* ignore */
  }
}

function ac() {
  if (!ctx) {
    const C = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    ctx = new C();
  }
  if (ctx.state === "suspended") void ctx.resume();
  return ctx;
}

function tone(freq: number, dur: number, type: OscillatorType = "sine", gain = 0.12, at = 0, slideTo?: number) {
  if (muted) return;
  const a = ac();
  const t = a.currentTime + at;
  const o = a.createOscillator();
  const g = a.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(a.destination);
  o.start(t);
  o.stop(t + dur + 0.02);
}

function noise(dur: number, gain = 0.15, at = 0, lowpass = 1800) {
  if (muted) return;
  const a = ac();
  const t = a.currentTime + at;
  const len = Math.floor(a.sampleRate * dur);
  const buf = a.createBuffer(1, len, a.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 2;
  const s = a.createBufferSource();
  s.buffer = buf;
  const f = a.createBiquadFilter();
  f.type = "lowpass";
  f.frequency.value = lowpass;
  const g = a.createGain();
  g.gain.value = gain;
  s.connect(f).connect(g).connect(a.destination);
  s.start(t);
}

export const sfx = {
  tick: () => tone(1320, 0.04, "square", 0.035),
  detent: () => tone(2400, 0.012, "square", 0.018),
  lock: () => {
    tone(140, 0.12, "triangle", 0.25, 0, 70);
    noise(0.05, 0.12, 0, 900);
  },
  scout: () => {
    tone(880, 0.09, "sine", 0.08);
    tone(1320, 0.12, "sine", 0.06, 0.08);
  },
  drop: () => {
    tone(90, 0.5, "sine", 0.35, 0, 38);
    noise(0.25, 0.2, 0.02, 600);
  },
  bust: () => noise(0.18, 0.14, 0, 2600),
  win: () => [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.28, "triangle", 0.12, i * 0.09)),
  rollover: () => [392, 330, 262].forEach((f, i) => tone(f, 0.22, "triangle", 0.09, i * 0.1)),
};

export function buzz(pattern: number | number[]) {
  try {
    if (!muted) navigator.vibrate?.(pattern);
  } catch {
    /* not supported */
  }
}
