/**
 * Video conditioning modes shared by `/vid` command parsing, request planning
 * and MiniMax H3 storyboard prompt building (L0).
 *
 * `auto` is resolved once both the workflow and the reference images are known.
 * `l2va` (a last frame with no first frame) is absent because the API requires
 * `last_frame` to come with `first_frame`.
 */
export type VidMode = 'auto' | 't2va' | 'i2va' | 'fl2va' | 'ref2va';

/** Conditioning mode after `auto` has been resolved for a concrete plan. */
export type ResolvedVidMode = Exclude<VidMode, 'auto'>;
