/**
 * The score of the desk's rainy lofi, as plain data (no Web Audio here): tempo and swing, the chord progressions,
 * and a per-bar plan with fresh voicings, keys rhythm, bass line and a dusty boom-bap beat with random ghost notes,
 * so the four-bar loop never repeats exactly. `lofi.ts` turns a plan into scheduled notes.
 */

export const BPM = 76;
/** Swing of the off-beat sixteenths: 0.5 is straight, 0.58 lays them back. */
export const SWING = 0.58;
export const STEPS = 16;

export type Rng = () => number;

/** Seconds per sixteenth note. */
export const sixteenth = (bpm = BPM): number => 60 / bpm / 4;

/** Seconds from the bar start to a sixteenth step, with the off-beat sixteenths pushed late by the swing. */
export function stepOffset(step: number, s16: number, swing = SWING): number {
  const pair = Math.floor(step / 2);
  return pair * 2 * s16 + (step % 2 === 1 ? swing * 2 * s16 : 0);
}

export const mtof = (midi: number): number => 440 * 2 ** ((midi - 69) / 12);

export interface Chord {
  name: string;
  /** Bass root (MIDI, around the second octave). */
  root: number;
  /** Rootless voicings around middle C; one is picked per bar. */
  voicings: number[][];
}

const Gm9: Chord = {
  name: "Gm9",
  root: 43,
  voicings: [
    [58, 62, 65, 69],
    [53, 57, 58, 62],
    [57, 58, 62, 65],
  ],
};
const C13: Chord = {
  name: "C13",
  root: 36,
  voicings: [
    [58, 62, 64, 69],
    [52, 58, 62, 69],
    [55, 58, 64, 69],
  ],
};
const Fmaj9: Chord = {
  name: "Fmaj9",
  root: 41,
  voicings: [
    [57, 60, 64, 67],
    [52, 57, 60, 67],
    [55, 57, 60, 64],
  ],
};
const Dm9: Chord = {
  name: "Dm9",
  root: 38,
  voicings: [
    [53, 57, 60, 64],
    [60, 64, 65, 69],
    [57, 60, 64, 65],
  ],
};
const Bbmaj9: Chord = {
  name: "Bbmaj9",
  root: 46,
  voicings: [
    [57, 62, 65, 72],
    [53, 57, 60, 62],
    [57, 60, 62, 65],
  ],
};
const Am7: Chord = {
  name: "Am7",
  root: 45,
  voicings: [
    [55, 60, 64, 67],
    [52, 55, 60, 64],
    [60, 64, 67, 71],
  ],
};
const C9sus: Chord = {
  name: "C9sus4",
  root: 36,
  voicings: [
    [58, 62, 65, 67],
    [53, 58, 62, 67],
    [55, 58, 62, 65],
  ],
};

/** ii-V-I-vi in F, and a IV-iii-ii-V answer that comes round now and then. */
export const PHRASES: Chord[][] = [
  [Gm9, C13, Fmaj9, Dm9],
  [Bbmaj9, Am7, Gm9, C9sus],
];

/** Which progression a four-bar phrase plays: mostly the home one, the answer about one phrase in three (never twice). */
export function pickPhrase(previous: number, rng: Rng): number {
  if (previous === 1) return 0;
  return rng() < 0.34 ? 1 : 0;
}

export interface Hit {
  step: number;
  vel: number;
}
export interface Note extends Hit {
  midi: number;
  /** Length in sixteenths. */
  len: number;
}

export interface BarPlan {
  chord: Chord;
  keys: Note[];
  melody: Note[];
  bass: Note[];
  kick: Hit[];
  snare: Hit[];
  hat: Hit[];
}

const pick = <T>(list: readonly T[], rng: Rng): T => list[Math.floor(rng() * list.length) % list.length] as T;
const vary = (v: number, rng: Rng, spread = 0.12) => Math.max(0.05, Math.min(1, v + (rng() - 0.5) * 2 * spread));

/** One bar: `index` is the bar within its phrase (0-3), `next` the chord after this one. */
export function planBar(chord: Chord, next: Chord, index: number, rng: Rng): BarPlan {
  const voicing = pick(chord.voicings, rng);
  const keys: Note[] = voicing.map((midi) => ({ step: 0, midi, vel: vary(0.72, rng), len: 15 }));
  if (rng() < 0.4) for (const midi of voicing.slice(1)) keys.push({ step: 10, midi, vel: vary(0.42, rng), len: 6 });

  // A few chord tones an octave up, stepping rather than leaping.
  const melody: Note[] = [];
  const tones = voicing.map((n) => n + 12);
  let at = Math.floor(rng() * tones.length);
  for (const step of [3, 6, 8, 11, 14]) {
    if (rng() > 0.28) continue;
    at = Math.max(0, Math.min(tones.length - 1, at + pick([-1, 0, 1], rng)));
    melody.push({ step, midi: tones[at] as number, vel: vary(0.34, rng, 0.08), len: 3 });
  }

  const bass: Note[] = [{ step: 0, midi: chord.root, vel: vary(0.85, rng, 0.06), len: 7 }];
  if (rng() < 0.6) bass.push({ step: 10, midi: chord.root + pick([0, 7, 12], rng), vel: vary(0.6, rng), len: 4 });
  if (rng() < 0.45) {
    const below = next.root - 1;
    bass.push({ step: 14, midi: rng() < 0.5 ? below : next.root + 1, vel: vary(0.45, rng), len: 2 });
  }

  const last = index === 3;
  const kick: Hit[] = [{ step: 0, vel: vary(0.9, rng, 0.05) }];
  if (!(last && rng() < 0.4)) kick.push({ step: 10, vel: vary(0.72, rng, 0.08) });
  if (rng() < 0.35) kick.push({ step: 7, vel: vary(0.45, rng) });
  if (rng() < 0.12) kick.push({ step: 3, vel: vary(0.35, rng) });

  const snare: Hit[] = [
    { step: 4, vel: vary(0.8, rng, 0.06) },
    { step: 12, vel: vary(0.82, rng, 0.06) },
  ];
  for (const step of [7, 9, 14, 15]) if (rng() < (last ? 0.4 : 0.2)) snare.push({ step, vel: vary(0.2, rng, 0.07) });

  const hat: Hit[] = [];
  for (let step = 0; step < STEPS; step++) {
    if (step % 2 === 0) {
      if (rng() < 0.08) continue;
      hat.push({ step, vel: vary(step % 4 === 0 ? 0.55 : 0.4, rng, 0.1) });
    } else if (rng() < 0.18) hat.push({ step, vel: vary(0.18, rng, 0.06) });
  }

  return { chord, keys, melody, bass, kick, snare, hat };
}
