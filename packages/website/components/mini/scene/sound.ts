/**
 * Sound, all synthesised (no files): a glassy aluminium clack scaled by impact force, a soft click when a tile
 * seats on the Mac mini, and a faint rain bed (filtered noise). On by default (owner decision); browsers keep audio
 * suspended until the first pointer or key gesture, so the context resumes on that gesture. The speaker turns it off.
 */

export interface Sound {
  setOn(on: boolean): void;
  clack(force: number): void;
  seat(): void;
  boot(): void;
}

const gestures = ["pointerdown", "keydown", "touchend"] as const;

export function createSound(): Sound {
  let ctx: AudioContext | null = null;
  let master: GainNode | null = null;
  let rain: AudioBufferSourceNode | null = null;
  let on = false;
  let noise: AudioBuffer | null = null;

  const ensure = () => {
    if (ctx) return ctx;
    ctx = new AudioContext();
    master = ctx.createGain();
    master.gain.value = 0;
    master.connect(ctx.destination);
    noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const d = noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    return ctx;
  };

  function startRain() {
    if (!ctx || !master || !noise || rain) return;
    rain = ctx.createBufferSource();
    rain.buffer = noise;
    rain.loop = true;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 1800;
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 300;
    const g = ctx.createGain();
    g.gain.value = 0.045;
    rain.connect(hp).connect(lp).connect(g).connect(master);
    rain.start();
  }

  function hit(freqs: number[], level: number, decay: number) {
    if (!on || !ctx || !master || !noise) return;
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

  function apply(next: boolean) {
    const c = ensure();
    if (next) {
      void c.resume();
      startRain();
      if (c.state !== "running") {
        const unlock = () => {
          void c.resume();
          if (c.state === "running") for (const e of gestures) removeEventListener(e, unlock, true);
        };
        for (const e of gestures) addEventListener(e, unlock, { capture: true, passive: true });
      }
    }
    master?.gain.setTargetAtTime(next ? 0.9 : 0, c.currentTime, 0.08);
  }

  // Building the context and its noise buffer costs a few frames on a phone: before any user gesture nothing could
  // play anyway, so it waits for the first one instead of landing in the middle of the opening.
  let armed = false;
  return {
    setOn(next) {
      on = next;
      const nav = navigator as Navigator & { userActivation?: { hasBeenActive: boolean } };
      if (!ctx && !nav.userActivation?.hasBeenActive) {
        if (!next || armed) return;
        armed = true;
        const first = () => {
          for (const e of gestures) removeEventListener(e, first, true);
          if (on) apply(true);
        };
        for (const e of gestures) addEventListener(e, first, { capture: true, passive: true });
        return;
      }
      if (!ctx && !next) return;
      apply(next);
    },
    clack(force) {
      const level = Math.min(1.4, 0.12 + force / 40);
      hit([2300, 4100, 6900], level, 0.09 + Math.min(0.08, force / 600));
    },
    seat() {
      hit([1400, 3200], 0.9, 0.12);
    },
    boot() {
      if (!on || !ctx || !master) return;
      const t = ctx.currentTime;
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = "sine";
      o.frequency.setValueAtTime(523.25, t);
      o.frequency.setValueAtTime(784, t + 0.09);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.08, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
      o.connect(g).connect(master);
      o.start(t);
      o.stop(t + 0.55);
    },
  };
}
