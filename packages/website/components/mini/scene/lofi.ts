import {
  BPM,
  type BarPlan,
  type Chord,
  mtof,
  PHRASES,
  pickPhrase,
  planBar,
  type Rng,
  STEPS,
  sixteenth,
  stepOffset,
} from "./lofi-score.ts";

/**
 * The desk's rainy lofi, synthesised and scheduled in Web Audio (no recordings): FM electric-piano chords with tremolo
 * and chorus, a round sub bass, a dusty swung beat (muffled kick, filtered-noise snare and hats), vinyl crackle, tape
 * wow and flutter (a modulated delay on the whole bus), soft saturation, a bus low-pass, a small generated room and
 * kick ducking. Notes are scheduled a bar at a time on the AudioContext clock (`scheduleUntil`), never with a
 * ScriptProcessor; one bar costs a few dozen short-lived nodes. Works on an OfflineAudioContext too.
 */

export interface LofiKit {
  noise: AudioBuffer;
  crackle: AudioBuffer;
  impulse: AudioBuffer;
}

export interface Lofi {
  /** The music's own level (fades, lift). */
  output: GainNode;
  /** Schedules every bar that starts before `time`. */
  scheduleUntil(time: number): void;
  /** After a pause: the next bar starts no earlier than `time`. */
  resync(time: number): void;
  /** A slightly brighter mix while LofiHood is docked. */
  setLift(on: boolean): void;
}

const BAR = sixteenth(BPM) * STEPS;
const DARK = 3400;
const BRIGHT = 5600;

export function createLofi(ctx: BaseAudioContext, dest: AudioNode, kit: LofiKit, rng: Rng = Math.random): Lofi {
  const s16 = sixteenth(BPM);
  const gain = (v: number) => {
    const g = ctx.createGain();
    g.gain.value = v;
    return g;
  };
  const filter = (type: BiquadFilterType, f: number, q = 0.7) => {
    const b = ctx.createBiquadFilter();
    b.type = type;
    b.frequency.value = f;
    b.Q.value = q;
    return b;
  };
  const lfo = (f: number, depth: number, target: AudioParam) => {
    const o = ctx.createOscillator();
    o.frequency.value = f;
    o.connect(gain(depth)).connect(target);
    o.start();
  };

  // --- the bus: wow/flutter delay -> saturation -> low-pass -> output --------------------------------------------
  const output = gain(1);
  output.connect(dest);
  const busLp = filter("lowpass", DARK, 0.5);
  // No inaudible sub rumble: it only eats headroom on small speakers.
  busLp.connect(filter("highpass", 38, 0.6)).connect(output);
  const shaper = ctx.createWaveShaper();
  const curve = new Float32Array(1024);
  for (let i = 0; i < curve.length; i++) {
    const x = (i / (curve.length - 1)) * 2 - 1;
    curve[i] = Math.tanh(2 * x) / Math.tanh(2);
  }
  shaper.curve = curve;
  shaper.oversample = "2x";
  shaper.connect(busLp);
  const wow = ctx.createDelay(0.05);
  wow.delayTime.value = 0.014;
  lfo(0.31, 0.0011, wow.delayTime); // slow tape wow, a few cents
  lfo(5.3, 0.00005, wow.delayTime); // flutter
  wow.connect(shaper);
  const musicIn = gain(1);
  musicIn.connect(wow);

  // Room: keys and snare send into a generated impulse; the return goes through the same tape bus.
  const verb = ctx.createConvolver();
  verb.buffer = kit.impulse;
  const send = gain(1);
  send.connect(verb).connect(gain(0.32)).connect(musicIn);

  // Ducking: keys and bass dip under each kick.
  const duck = gain(1);
  duck.connect(musicIn);

  // Keys: tremolo, then a chorus (a modulated short delay) panned against the dry signal.
  const keysIn = gain(1.15);
  const keysLp = filter("lowpass", 3200, 0.4);
  const keysHp = filter("highpass", 160, 0.5);
  const trem = gain(0.88);
  lfo(4.2, 0.1, trem.gain);
  keysIn.connect(keysHp).connect(keysLp).connect(trem);
  const dryPan = ctx.createStereoPanner();
  dryPan.pan.value = -0.22;
  const chorus = ctx.createDelay(0.05);
  chorus.delayTime.value = 0.013;
  lfo(0.7, 0.0025, chorus.delayTime);
  const wetPan = ctx.createStereoPanner();
  wetPan.pan.value = 0.28;
  trem.connect(dryPan).connect(duck);
  trem.connect(chorus).connect(gain(0.6)).connect(wetPan).connect(duck);
  trem.connect(gain(0.45)).connect(send);

  const bassLp = filter("lowpass", 520, 0.6);
  bassLp.connect(duck);

  // Drums: muffled, straight into the bus (not ducked).
  const drums = filter("lowpass", 4600, 0.5);
  drums.connect(musicIn);
  const snareBp = filter("bandpass", 1750, 0.8);
  snareBp.connect(drums);
  snareBp.connect(gain(0.3)).connect(send);
  const hatHp = filter("highpass", 6800, 0.6);
  const hatPan = ctx.createStereoPanner();
  hatPan.pan.value = 0.18;
  hatHp.connect(hatPan).connect(drums);

  // Vinyl: after the low-pass so it stays crisp, very low.
  const crackle = ctx.createBufferSource();
  crackle.buffer = kit.crackle;
  crackle.loop = true;
  crackle
    .connect(filter("highpass", 900, 0.5))
    .connect(gain(0.05))
    .connect(output);
  crackle.start();

  // --- voices ---------------------------------------------------------------------------------------------------
  function epiano(t: number, midi: number, vel: number, len: number, level: number) {
    const f = mtof(midi);
    const dur = len * s16;
    const car = ctx.createOscillator();
    car.frequency.value = f;
    car.detune.value = (rng() - 0.5) * 8;
    const mod = ctx.createOscillator();
    mod.frequency.value = f;
    const index = gain(0);
    // The bark of the tine at the attack, settling into a round sine.
    index.gain.setValueAtTime(f * (0.7 + vel * 1.3), t);
    index.gain.setTargetAtTime(f * 0.1, t, 0.16);
    mod.connect(index).connect(car.frequency);
    const env = gain(0);
    const a = level * vel * (midi < 60 ? 1.12 : 1);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(a, t + 0.016);
    env.gain.setTargetAtTime(a * 0.42, t + 0.016, 0.7);
    env.gain.setTargetAtTime(0.0001, t + dur, 0.24);
    car.connect(env).connect(keysIn);
    car.start(t);
    mod.start(t);
    car.stop(t + dur + 1.4);
    mod.stop(t + dur + 1.4);
  }

  function bass(t: number, midi: number, vel: number, len: number) {
    const f = mtof(midi);
    const dur = len * s16;
    const env = gain(0);
    const a = 0.11 * vel;
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(a, t + 0.02);
    env.gain.setTargetAtTime(a * 0.65, t + 0.02, 0.4);
    env.gain.setTargetAtTime(0.0001, t + dur, 0.08);
    env.connect(bassLp);
    const sub = ctx.createOscillator();
    sub.frequency.value = f;
    sub.connect(env);
    // A quiet octave so the line is heard on laptop and phone speakers too.
    const over = ctx.createOscillator();
    over.type = "triangle";
    over.frequency.value = f * 2;
    over.connect(gain(0.22)).connect(env);
    for (const o of [sub, over]) {
      o.start(t);
      o.stop(t + dur + 0.5);
    }
  }

  function kick(t: number, vel: number) {
    const o = ctx.createOscillator();
    o.frequency.setValueAtTime(118, t);
    o.frequency.exponentialRampToValueAtTime(52, t + 0.11);
    const env = gain(0);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(0.42 * vel, t + 0.004);
    env.gain.exponentialRampToValueAtTime(0.001, t + 0.42);
    o.connect(env).connect(drums);
    o.start(t);
    o.stop(t + 0.45);
    duck.gain.setTargetAtTime(1 - 0.32 * vel, t, 0.01);
    duck.gain.setTargetAtTime(1, t + 0.07, 0.14);
  }

  function noiseHit(t: number, into: AudioNode, level: number, decay: number) {
    const src = ctx.createBufferSource();
    src.buffer = kit.noise;
    const env = gain(0);
    env.gain.setValueAtTime(level, t);
    env.gain.exponentialRampToValueAtTime(0.0005, t + decay);
    src.connect(env).connect(into);
    src.start(t, rng() * (kit.noise.duration - 0.5), decay + 0.05);
  }

  function snare(t: number, vel: number) {
    const ghost = vel < 0.35;
    noiseHit(t, snareBp, 0.5 * vel, ghost ? 0.08 : 0.19);
    if (ghost) return;
    const body = ctx.createOscillator();
    body.frequency.setValueAtTime(196, t);
    body.frequency.exponentialRampToValueAtTime(160, t + 0.06);
    const env = gain(0);
    env.gain.setValueAtTime(0.12 * vel, t);
    env.gain.exponentialRampToValueAtTime(0.0005, t + 0.09);
    body.connect(env).connect(drums);
    body.start(t);
    body.stop(t + 0.1);
  }

  // --- the arrangement ------------------------------------------------------------------------------------------
  let nextBar = ctx.currentTime + 0.1;
  let bar = 0;
  let phrase = 0;
  let upcoming = 0;

  function scheduleBar(start: number) {
    const pos = bar % 4;
    if (pos === 0) {
      phrase = upcoming;
      upcoming = pickPhrase(phrase, rng);
    }
    const chords = PHRASES[phrase] as Chord[];
    const chord = chords[pos] as Chord;
    const next = (pos === 3 ? PHRASES[upcoming]?.[0] : chords[pos + 1]) ?? chord;
    const plan: BarPlan = planBar(chord, next, pos, rng);
    // Now and then a bar without drums, so the loop breathes (never in the first phrase).
    const drumless = bar >= 4 && bar % 8 === 0 && rng() < 0.15;
    const at = (step: number) => start + stepOffset(step, s16) + (rng() - 0.5) * 0.008;
    // Chords are rolled a little, bottom to top, like a hand on the keys.
    const rolled = new Map<number, { t: number; n: number }>();
    for (const n of plan.keys) {
      const roll = rolled.get(n.step) ?? { t: at(n.step), n: 0 };
      rolled.set(n.step, { t: roll.t, n: roll.n + 1 });
      epiano(roll.t + roll.n * (0.008 + rng() * 0.012), n.midi, n.vel, n.len, 0.11);
    }
    for (const n of plan.melody) epiano(at(n.step), n.midi, n.vel, n.len, 0.13);
    for (const n of plan.bass) bass(at(n.step), n.midi, n.vel, n.len);
    if (!drumless) {
      for (const h of plan.kick) kick(at(h.step), h.vel);
      for (const h of plan.snare) snare(at(h.step), h.vel);
      for (const h of plan.hat) noiseHit(at(h.step), hatHp, 0.16 * h.vel, h.step % 2 ? 0.025 : 0.04);
    }
    bar++;
  }

  return {
    output,
    scheduleUntil(time) {
      while (nextBar < time) {
        scheduleBar(nextBar);
        nextBar += BAR;
      }
    },
    resync(time) {
      nextBar = Math.max(nextBar, time);
    },
    setLift(on) {
      busLp.frequency.setTargetAtTime(on ? BRIGHT : DARK, ctx.currentTime, 0.8);
    },
  };
}

export const BAR_SECONDS = BAR;
