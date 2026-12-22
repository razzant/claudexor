/**
 * Synthetic recordings that begin with each container's real signature. A marker
 * byte keeps sibling fixtures distinct; no stream inside is meant to decode.
 */
const ascii = (text: string) => Buffer.from(text, "latin1");

function u32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

/** An ISO base media file: an `ftyp` box with the M4A brand, then a one-byte `mdat`. */
export function m4a(marker = 0): Buffer {
  return Buffer.concat([
    u32(24),
    ascii("ftypM4A "),
    u32(0x200),
    ascii("M4A isom"),
    u32(9),
    ascii("mdat"),
    Buffer.from([marker]),
  ]);
}

/** One Ogg page (stream structure version 0, beginning of stream) with an Opus ID header. */
export function ogg(marker = 0): Buffer {
  const page = Buffer.alloc(27);
  ascii("OggS").copy(page);
  page[5] = 2;
  page[26] = 1;
  const head = Buffer.concat([ascii("OpusHead"), Buffer.from([1, 1, 0x38, 1, 0x80, 0xbb, 0, 0])]);
  const packet = Buffer.concat([head, Buffer.from([0, 0, 0, marker])]);
  return Buffer.concat([page, Buffer.from([packet.length]), packet]);
}

/** One MPEG-1 Layer III frame (128 kbit/s, 44.1 kHz), optionally behind an empty ID3v2.4 tag. */
export function mp3(marker = 0, { id3 = false }: { id3?: boolean } = {}): Buffer {
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0x64, marker]);
  return id3 ? Buffer.concat([ascii("ID3"), Buffer.from([4, 0, 0, 0, 0, 0, 0]), frame]) : frame;
}

/** One EBML element with a known size, or the 8-byte unknown size a live recorder writes. */
function ebml(id: number[], payload: Buffer | Buffer[], unknownSize = false): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.concat(payload);
  if (!unknownSize && body.length >= 0x3fff) throw new Error("fixture element too large");
  const size = unknownSize
    ? Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    : body.length < 0x7f
      ? Buffer.from([0x80 | body.length])
      : Buffer.from([0x40 | (body.length >> 8), body.length & 0xff]);
  return Buffer.concat([Buffer.from(id), size, body]);
}

/** A live-recorded WebM: its Tracks declare `tracks` (TrackType 1 video, 2 audio) ahead of
 * an unknown-size cluster, inside an unknown-size segment. */
export function webm(marker = 0, tracks: number[] = [2]): Buffer {
  const entries = tracks.map((type, index) =>
    ebml([0xae], [ebml([0xd7], Buffer.from([index + 1])), ebml([0x83], Buffer.from([type]))]),
  );
  return Buffer.concat([
    ebml([0x1a, 0x45, 0xdf, 0xa3], ebml([0x42, 0x82], ascii("webm"))),
    ebml(
      [0x18, 0x53, 0x80, 0x67],
      [
        ebml([0x15, 0x49, 0xa9, 0x66], ebml([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40]))),
        ebml([0x16, 0x54, 0xae, 0x6b], entries),
        ebml(
          [0x1f, 0x43, 0xb6, 0x75],
          [ebml([0xe7], Buffer.from([0])), ebml([0xa3], Buffer.from([0x81, 0, 0, 0x80, marker]))],
          true,
        ),
      ],
      true,
    ),
  ]);
}
