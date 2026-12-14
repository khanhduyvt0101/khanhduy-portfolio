import { makeCrackle, makeImpulse, makeNoise } from "./audio-buffers.ts";
import type { Lofi } from "./lofi.ts";

/**
 * The desk's sound, all synthesised (no files): a glassy clack scaled by impact force, a soft click when a tile seats,
 * a boot chime, a rain bed (two noise layers and the odd drip) and a generative rainy lofi (`lofi.ts`, loaded on
 * demand). On by default (owner decision); browsers only allow audio after a user gesture, so the context is created
 * and resumed inside the first pointer, touch, key or click event, and everything heavier is built after it in small
 * slices. The page owns this object; the 3D scene only triggers effects through `SoundFx`.
 */

export interface SoundFx {
  clack(force: number): void;
  seat(): void;
  boot(): void;
}

export interface Sound extends SoundFx {
  /** The visitor's choice: fades the whole mix in or out over about 0.6 s. */
  setOn(on: boolean): void;
  /** A subtle lift (brighter music) while LofiHood is docked. */
  setLift(on: boolean): void;
  /** Called with `true` once audio is actually playing, `false` while it waits for a gesture or is off. */
  subscribe(listener: (audible: boolean) => void): () => void;
  /** Debug only (`?debug`): the context state, and a recording of the page's own output. */
  state(): AudioContextState | "none";
  record(seconds: number): Promise<Blob>;
  dispose(): void;
}

// Not `pointerdown`/`touchstart`: a touch only unlocks audio on iOS when it ends, and building the context at the start
// of the first drag cost that drag its first frames. Mouse presses still count (`mousedown`).
const GESTURES = ["pointerup", "mousedown", "touchend", "keydown", "click"] as const;
const MASTER = 0.9;
const BED = 0.45;
const LOOKAHEAD = 0.9;
const TICK_MS = 250;

export function createSound(): Sound {
  let ctx: AudioContext | null = null;
  let master: GainNode | null = null;
  let limiter: DynamicsCompressorNode | null = null;
  let bed: GainNode | null = null;
  let rainBus: GainNode | null = null;
  let noise: AudioBuffer | null = null;
  let lofi: Lofi | null = null;
  let building = false;
  let on = false;
  let lift = false;
  let parked = false; // suspended on purpose (off or hidden tab), not waiting for a gesture
  let armed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let parkTimer: ReturnType<typeof setTimeout> | undefined;
  let nextDrip = 0;
  let disposed = false;
  const listeners = new Set<(audible: boolean) => void>();

  const audible = () => on && !!ctx && ctx.state === "running";
  const notify = () => {
    const a = audible();
    for (const l of listeners) l(a);
  };

  const ramp = (param: AudioParam, value: number, seconds: number) => {
    if (!ctx) return;
    const t = ctx.currentTime;
    param.cancelScheduledValues(t);
    param.setValueAtTime(param.value, t);
    param.linearRampToValueAtTime(value, t + seconds);
  };

  // --- gesture unlock -------------------------------------------------------------------------------------------
  const onGesture = () => {
    if (on && !disposed) unlock();
  };
  const arm = () => {
    if (armed) return;
    armed = true;
    for (const e of GESTURES) addEventListener(e, onGesture, { capture: true, passive: true });
  };
  const disarm = () => {
    if (!armed) return;
    armed = false;
    for (const e of GESTURES) removeEventListener(e, onGesture, true);
  };

  /** Runs inside the gesture: create, resume and prime the context synchronously; build the rest afterwards. */
  function unlock() {
    if (!ctx) {
      ctx = new AudioContext();
      limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -8;
      limiter.knee.value = 6;
      limiter.ratio.value = 12;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.2;
      limiter.connect(ctx.destination);
      master = ctx.createGain();
      master.gain.value = MASTER;
      master.connect(limiter);
      bed = ctx.createGain();
      bed.gain.value = BED;
      bed.connect(master);
      ctx.onstatechange = () => {
        if (ctx?.state === "running" && on) disarm();
        notify();
      };
      // Older Safari only unlocks after something plays inside the gesture: one silent sample.
      const prime = ctx.createBufferSource();
      prime.buffer = ctx.createBuffer(1, 1, 22050);
      prime.connect(ctx.destination);
      prime.start();
    }
    parked = false;
    ctx.resume().then(notify, () => undefined);
    if (!building) {
      building = true;
      void build();
    }
  }

  async function build() {
    if (!ctx || !bed) return;
    noise = await makeNoise(ctx);
    startRain();
    const [crackle, impulse, mod] = await Promise.all([makeCrackle(ctx), makeImpulse(ctx), import("./lofi.ts")]);
    if (disposed || !ctx) return;
    lofi = mod.createLofi(ctx, bed, { noise, crackle, impulse });
    lofi.setLift(lift);
    // The music arrives slowly: a 2 s fade from silence, starting on the next bar.
    lofi.output.gain.setValueAtTime(0, ctx.currentTime);
    lofi.output.gain.linearRampToValueAtTime(1, ctx.currentTime + 2);
    tick();
  }

  // --- rain -----------------------------------------------------------------------------------------------------
  function startRain() {
    if (!ctx || !bed || !noise) return;
    rainBus = ctx.createGain();
    rainBus.gain.setValueAtTime(0, ctx.currentTime);
    rainBus.gain.linearRampToValueAtTime(1, ctx.currentTime + 2);
    rainBus.connect(bed);
    const layer = (lo: number, hi: number, level: number, offset: number) => {
      if (!ctx || !noise || !rainBus) return null;
      const src = ctx.createBufferSource();
      src.buffer = noise;
      src.loop = true;
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = lo;
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = hi;
      const g = ctx.createGain();
      g.gain.value = level;
      src.connect(hp).connect(lp).connect(g).connect(rainBus);
      src.start(ctx.currentTime, offset);
      return g;
    };
    // The patter on the window (bright, wide) and the downpour outside (low and soft).
    const patter = layer(1200, 7000, 0.05, 0);
    layer(120, 650, 0.11, 1.3);
    if (patter) {
      // Slow gusts.
      const gust = ctx.createOscillator();
      gust.frequency.value = 0.07;
      const depth = ctx.createGain();
      depth.gain.value = 0.018;
      gust.connect(depth).connect(patter.gain);
      gust.start();
    }
    nextDrip = ctx.currentTime + 1;
  }

  function drip(t: number) {
    if (!ctx || !rainBus) return;
    const o = ctx.createOscillator();
    const f = 1500 + Math.random() * 1400;
    o.frequency.setValueAtTime(f, t);
    o.frequency.exponentialRampToValueAtTime(f * 0.55, t + 0.06);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.01 + Math.random() * 0.012, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
    const pan = ctx.createStereoPanner();
    pan.pan.value = Math.random() * 1.6 - 0.8;
    o.connect(g).connect(pan).connect(rainBus);
    o.start(t);
    o.stop(t + 0.1);
  }

  // --- look-ahead scheduler (setTimeout + the audio clock) ------------------------------------------------------
  function tick() {
    clearTimeout(timer);
    if (!ctx || !on || parked || document.hidden) return;
    const horizon = ctx.currentTime + LOOKAHEAD;
    lofi?.scheduleUntil(horizon);
    while (rainBus && nextDrip < horizon) {
      drip(Math.max(nextDrip, ctx.currentTime + 0.02));
      nextDrip += 0.35 + Math.random() * 2.2;
    }
    timer = setTimeout(tick, TICK_MS);
  }

  /** Fade the whole mix out, then suspend the context (no audio thread work while silent). */
  function park(seconds: number) {
    if (!ctx || !master) return;
    clearTimeout(timer);
    clearTimeout(parkTimer);
    ramp(master.gain, 0, seconds);
    parked = true;
    parkTimer = setTimeout(
      () => {
        if (parked && ctx?.state === "running") void ctx.suspend();
      },
      seconds * 1000 + 80,
    );
  }

  function wake(seconds: number) {
    if (!ctx || !master) return;
    clearTimeout(parkTimer);
    parked = false;
    ctx.resume().then(() => {
      if (!ctx || !master || !on || parked) return;
      ramp(master.gain, MASTER, seconds);
      lofi?.resync(ctx.currentTime + 0.15);
      nextDrip = Math.max(nextDrip, ctx.currentTime + 0.5);
      tick();
      notify();
    }, arm);
  }

  const onVisibility = () => {
    if (!ctx || !on) return;
    if (document.hidden) park(0.4);
    else wake(1);
  };
  addEventListener("visibilitychange", onVisibility);

  // --- effects --------------------------------------------------------------------------------------------------
  function hit(freqs: number[], level: number, decay: number) {
    if (!on || !ctx || !master || !noise || parked) return;
    const t = ctx.currentTime;
    // A noise transient through two resonances: the aluminium body and the glass top.
    const src = ctx.createBufferSource();
    src.buffer = noise;
    const env = ctx.createGain();
    env.gain.setValueAtTime(level, t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + decay);
    for (const f of freqs) {
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = f * (0.96 + Math.random() * 0.08);
      bp.Q.value = 14;
      src.connect(bp).connect(env);
    }
    env.connect(master);
    src.start(t, Math.random() * 1.5, decay + 0.05);
  }

  return {
    setOn(next) {
      if (next === on) return;
      on = next;
      if (!next) {
        disarm();
        park(0.6);
        notify();
        return;
      }
      if (ctx) {
        wake(0.6);
        if (ctx.state !== "running") arm();
        return;
      }
      // Already interacted (e.g. a tap before the page finished loading): the browser lets us start now.
      const nav = navigator as Navigator & { userActivation?: { hasBeenActive: boolean } };
      if (nav.userActivation?.hasBeenActive) unlock();
      arm();
    },
    setLift(next) {
      lift = next;
      lofi?.setLift(next);
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(audible());
      return () => listeners.delete(listener);
    },
    clack(force) {
      const level = Math.min(1.4, 0.12 + force / 40);
      hit([2300, 4100, 6900], level, 0.09 + Math.min(0.08, force / 600));
    },
    seat() {
      hit([1400, 3200], 0.9, 0.12);
    },
    boot() {
      if (!on || !ctx || !master || parked) return;
      const t = ctx.currentTime;
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.setValueAtTime(523.25, t);
      o.frequency.setValueAtTime(784, t + 0.09);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.08, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
      o.connect(g).connect(master);
      o.start(t);
      o.stop(t + 0.55);
    },
    state: () => ctx?.state ?? "none",
    record(seconds) {
      if (!ctx || !limiter) return Promise.reject(new Error("no audio yet"));
      const tap = ctx.createMediaStreamDestination();
      limiter.connect(tap);
      const rec = new MediaRecorder(tap.stream, { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 256_000 });
      const parts: Blob[] = [];
      rec.ondataavailable = (e) => parts.push(e.data);
      return new Promise((done) => {
        rec.onstop = () => {
          limiter?.disconnect(tap);
          done(new Blob(parts, { type: rec.mimeType }));
        };
        rec.start();
        setTimeout(() => rec.stop(), seconds * 1000);
      });
    },
    dispose() {
      disposed = true;
      disarm();
      clearTimeout(timer);
      clearTimeout(parkTimer);
      removeEventListener("visibilitychange", onVisibility);
      listeners.clear();
      void ctx?.close();
      ctx = null;
    },
  };
}
