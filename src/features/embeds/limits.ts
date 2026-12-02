// What the embeds (NS-3D, MD-1 stage C) share with the rules that check a `.hmdoc` page: the most a code range or a
// gallery holds, the pictures a gallery takes and the slug of a system.
export const PICTURE_PATH = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
export const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The most lines and characters a code range keeps a copy of. */
export const MAX_RANGE_LINES = 200;
export const MAX_RANGE_CHARS = 20_000;
export const MAX_GALLERY = 60;
