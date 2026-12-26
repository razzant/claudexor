/** One RIFF chunk; an odd-sized body is followed by its pad byte. */
export function chunk(id: string, body: Buffer, size = body.length): Buffer {
  const header = Buffer.alloc(8);
  header.write(id, 0, "latin1");
  header.writeUInt32LE(size, 4);
  return Buffer.concat([header, body, Buffer.alloc(body.length % 2)]);
}

/** A `fmt ` body, 16-bit integer PCM unless stated; `extensible` writes the
 * 40-byte WAVE_FORMAT_EXTENSIBLE form with `tag` as its subtype. */
export function fmt({ channels = 1, rate = 16000, bits = 16, tag = 1, extensible = false } = {}) {
  const align = (channels * bits) / 8;
  const body = Buffer.alloc(extensible ? 40 : 16);
  body.writeUInt16LE(extensible ? 0xfffe : tag, 0);
  body.writeUInt16LE(channels, 2);
  body.writeUInt32LE(rate, 4);
  body.writeUInt32LE(rate * align, 8);
  body.writeUInt16LE(align, 12);
  body.writeUInt16LE(bits, 14);
  if (extensible) {
    body.writeUInt16LE(22, 16);
    body.writeUInt16LE(bits, 18);
    body.writeUInt32LE(0, 20); // no speaker assignment
    body.writeUInt16LE(tag, 24);
    Buffer.from("000000001000800000aa00389b71", "hex").copy(body, 26);
  }
  return body;
}

/** RIFF/WAVE around the given chunks; `streamed` writes the unknown size of a
 * writer that cannot seek back, as FFmpeg does on a pipe. */
export function riff(chunks: Buffer[], { streamed = false } = {}): Buffer {
  const body = Buffer.concat([Buffer.from("WAVE", "latin1"), ...chunks]);
  const header = Buffer.alloc(8);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(streamed ? 0xffff_ffff : body.length, 4);
  return Buffer.concat([header, body]);
}

/** Canonical 44-byte-header PCM16 WAV, mono 16 kHz unless stated, whose first
 * and last samples differ. */
export function wav(frames = 2, { rate = 16000, channels = 1 } = {}): Buffer {
  const data = Buffer.alloc(frames * channels * 2);
  if (data.length > 0) {
    data.writeInt16LE(1000, 0);
    data.writeInt16LE(-1000, data.length - 2);
  }
  return riff([chunk("fmt ", fmt({ channels, rate })), chunk("data", data)]);
}
