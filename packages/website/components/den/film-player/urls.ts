/** Film file URLs (`public/den/film/`, made by `scripts/encode-film.ts`). Tiny on purpose: the route imports it. */
export type Cut = "landscape" | "portrait";
export type FilmKind = "av1" | "h264" | "intra";

export const filmUrl = (cut: Cut, kind: FilmKind) => `/den/film/${cut}-${kind}.mp4`;
export const posterUrl = (cut: Cut) => `/den/film/poster-${cut}.avif`;
