/**
 * The first `units` UTF-16 code units of `text`, one fewer when that cut would
 * split a surrogate pair (its lone half reads as U+FFFD). Shorter text and a
 * lone surrogate already in the source are kept exactly.
 */
export function wholeCharPrefix(text: string, units: number): string {
  return text.slice(0, (text.codePointAt(units - 1) ?? 0) > 0xffff ? units - 1 : units);
}

/**
 * A display label of at most `max` UTF-16 code units: the text itself when it
 * fits, otherwise a whole-character prefix ending in a visible "…". Only a
 * label: the complete text stays beside it, and an answer key, option label or
 * any other working content never comes from it (INV-146).
 */
export function displayPreview(text: string, max: number): string {
  return text.length <= max ? text : `${wholeCharPrefix(text, max - 1)}…`;
}

/**
 * The longest start of `text` within `maxBytes` UTF-8 bytes, ending on a whole
 * character and followed by `mark` when anything was cut; the mark is not counted
 * in `maxBytes`. Text that fits is returned unchanged (#577).
 */
export function bytePreview(text: string, maxBytes: number, mark = "…"): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  // encodeInto writes whole characters only and reports the UTF-16 code units
  // it consumed, so `read` ends an exact, unsplit prefix of the source text.
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(maxBytes));
  return read === text.length ? text : `${text.slice(0, read)}${mark}`;
}

/** `bytePreview` with the cut in the middle, so that the end of `text` stays too. */
export function byteEndsPreview(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  let end = bytes.length - Math.floor(maxBytes / 2);
  // A continuation byte (10xxxxxx) lies inside a character: the end starts after it.
  while ((bytes[end]! & 0xc0) === 0x80) end += 1;
  return bytePreview(text, Math.ceil(maxBytes / 2)) + bytes.toString("utf8", end);
}
