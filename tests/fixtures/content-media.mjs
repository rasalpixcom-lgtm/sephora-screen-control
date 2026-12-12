export function uint32(...values) {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32BE(value, index * 4));
  return bytes;
}

export function box(type, ...parts) {
  const payload = Buffer.concat(parts);
  return Buffer.concat([uint32(payload.length + 8), Buffer.from(type), payload]);
}

export const fileType = box("ftyp", Buffer.from("isom"), uint32(0), Buffer.from("mp42"));
export const sample = Buffer.from([0, 0, 0, 4, 0x65, 0x88, 0x84, 0x21]);
export const media = box("mdat", sample);

export function movie({ width = 1920, height = 1080, rotate = false, offset, handler = "vide", sampleSize = sample.length } = {}) {
  const trackHeader = Buffer.alloc(84);
  trackHeader.writeUInt32BE(1, 12);
  trackHeader.writeInt32BE(rotate ? 0 : 65536, 40);
  trackHeader.writeInt32BE(rotate ? 65536 : 0, 44);
  trackHeader.writeInt32BE(rotate ? -65536 : 0, 52);
  trackHeader.writeInt32BE(rotate ? 0 : 65536, 56);
  const visual = Buffer.alloc(78);
  visual.writeUInt16BE(1, 6);
  visual.writeUInt16BE(width, 24);
  visual.writeUInt16BE(height, 26);
  const description = box("stsd", uint32(0, 1), box("avc1", visual));
  const samples = offset === undefined ? [] : [box("stsz", uint32(0, sampleSize, 1)), box("stco", uint32(0, 1, offset))];
  return box("moov", box("trak", box("tkhd", trackHeader),
    box("mdia", box("hdlr", uint32(0, 0), Buffer.from(handler)), box("minf", box("stbl", description, ...samples)))));
}

// Structural bytes for server validation tests, without a decoder dependency.
export function progressiveContentVideoFixture(options = {}) {
  return Buffer.concat([fileType, media, movie({ ...options, offset: fileType.length + 8 })]);
}
