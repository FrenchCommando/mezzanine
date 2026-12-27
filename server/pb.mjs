// Minimal protobuf wire-format reader: just enough for GTFS-realtime.
// Varints are read with Number arithmetic (not 32-bit bitwise ops) so 64-bit
// fields such as POSIX times stay exact up to 2^53.

const VARINT = 0, FIXED64 = 1, BYTES = 2, FIXED32 = 5;

function readVarint(buf, state) {
  let result = 0, scale = 1;
  for (;;) {
    if (state.pos >= buf.length) throw new Error('pb: truncated varint');
    const byte = buf[state.pos++];
    result += (byte & 0x7f) * scale;
    if (byte < 0x80) return result;
    scale *= 128;
    if (scale > 2 ** 70) throw new Error('pb: varint too long');
  }
}

// Yields [fieldNumber, value] for every field of one message. BYTES fields
// yield a subarray (a nested message or a UTF-8 string); fixed-width fields
// are skipped because GTFS-realtime uses none that we read.
export function* fields(buf) {
  const state = { pos: 0 };
  while (state.pos < buf.length) {
    const key = readVarint(buf, state);
    const field = Math.floor(key / 8), wire = key % 8;
    if (wire === VARINT) yield [field, readVarint(buf, state)];
    else if (wire === BYTES) {
      const len = readVarint(buf, state), end = state.pos + len;
      if (end > buf.length) throw new Error('pb: truncated bytes');
      yield [field, buf.subarray(state.pos, end)];
      state.pos = end;
    } else if (wire === FIXED64) state.pos += 8;
    else if (wire === FIXED32) state.pos += 4;
    else throw new Error(`pb: unsupported wire type ${wire}`);
  }
}

const utf8 = new TextDecoder();
export const str = (bytes) => utf8.decode(bytes);
