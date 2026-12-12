import type { FileHandle } from "node:fs/promises";

type Box = { type: string; body: number; end: number };
type VideoTrack = { id: number; width: number; height: number; hasSamples: boolean };
const videoEntries = new Set(["avc1", "avc3", "hvc1", "hev1", "av01", "vp08", "vp09", "mp4v", "dvav", "dva1", "dvhe", "dvh1"]);
const mp4Brand = /^(?:isom|iso[2-9]|mp4[12]|avc1|dash|M4V |cmf[cs]|msd[hx])$/;
const invalid = () => new InvalidMp4Error();

export class InvalidMp4Error extends Error {}

export async function readMp4Dimensions(file: FileHandle, size: number) {
  let boxesRead = 0;

  async function read(position: number, length: number) {
    const bytes = Buffer.alloc(length);
    let readBytes = 0;
    while (readBytes < length) {
      const { bytesRead } = await file.read(bytes, readBytes, length - readBytes, position + readBytes);
      if (!bytesRead) throw invalid();
      readBytes += bytesRead;
    }
    return bytes;
  }

  async function boxes(start: number, end: number) {
    const result: Box[] = [];
    while (start < end) {
      if (++boxesRead > 16_384 || end - start < 8) throw invalid();
      const header = await read(start, 8);
      const type = header.toString("latin1", 4, 8);
      let length = header.readUInt32BE(0), headerLength = 8;
      if (length === 1) {
        if (end - start < 16) throw invalid();
        length = Number((await read(start + 8, 8)).readBigUInt64BE());
        headerLength = 16;
      } else if (length === 0) length = end - start;
      if (type === "uuid") headerLength += 16;
      if (!Number.isSafeInteger(length) || length < headerLength || length > end - start) throw invalid();
      result.push({ type, body: start + headerLength, end: start + length });
      start += length;
    }
    return result;
  }

  async function prefix(box: Box, length: number) {
    if (box.end - box.body < length) throw invalid();
    return read(box.body, length);
  }

  const top = await boxes(0, size);
  const fileType = top.find(box => box.type === "ftyp");
  const movie = top.find(box => box.type === "moov");
  const media = top.filter(box => box.type === "mdat" && box.end > box.body);
  if (!fileType || !movie || !media.length) throw invalid();
  const typeLength = fileType.end - fileType.body;
  if (typeLength < 8 || typeLength > 4096 || typeLength % 4) throw invalid();
  const fileTypes = await prefix(fileType, typeLength);
  let compatible = mp4Brand.test(fileTypes.toString("latin1", 0, 4));
  for (let position = 8; !compatible && position < typeLength; position += 4) {
    compatible = mp4Brand.test(fileTypes.toString("latin1", position, position + 4));
  }
  if (!compatible) throw invalid();

  async function firstSampleSize(box: Box) {
    const header = await prefix(box, 12);
    const count = header.readUInt32BE(8);
    if (!count) return 0;
    if (box.type === "stsz") {
      const fixed = header.readUInt32BE(4);
      if (fixed) return fixed;
      if (box.end - box.body < 12 + count * 4) throw invalid();
      return (await prefix(box, 16)).readUInt32BE(12);
    }
    const bits = header[7];
    if (![4, 8, 16].includes(bits) || box.end - box.body < 12 + Math.ceil(count * bits / 8)) throw invalid();
    const first = await prefix(box, bits === 16 ? 14 : 13);
    return bits === 16 ? first.readUInt16BE(12) : bits === 8 ? first[12] : first[12] >> 4;
  }

  async function videoTrack(track: Box): Promise<VideoTrack | undefined> {
    const trackBoxes = await boxes(track.body, track.end);
    const trackHeader = trackBoxes.find(box => box.type === "tkhd");
    const trackMedia = trackBoxes.find(box => box.type === "mdia");
    if (!trackHeader || !trackMedia) return;
    const mediaBoxes = await boxes(trackMedia.body, trackMedia.end);
    const handler = mediaBoxes.find(box => box.type === "hdlr");
    const mediaInfo = mediaBoxes.find(box => box.type === "minf");
    if (!handler || !mediaInfo || (await prefix(handler, 12)).toString("latin1", 8, 12) !== "vide") return;
    const table = (await boxes(mediaInfo.body, mediaInfo.end)).find(box => box.type === "stbl");
    if (!table) return;
    const tableBoxes = await boxes(table.body, table.end);
    const descriptions = tableBoxes.find(box => box.type === "stsd");
    if (!descriptions) return;
    const entries = await boxes(descriptions.body + 8, descriptions.end);
    if (entries.length !== (await prefix(descriptions, 8)).readUInt32BE(4)) throw invalid();
    const description = entries.find(box => videoEntries.has(box.type));
    if (!description) return;
    const sample = await prefix(description, 78);
    const width = sample.readUInt16BE(24), height = sample.readUInt16BE(26);
    if (!width || !height || !sample.readUInt16BE(6)) return;

    const version = (await prefix(trackHeader, 1))[0];
    if (version > 1) throw invalid();
    const header = await prefix(trackHeader, version === 0 ? 84 : 96);
    const id = header.readUInt32BE(version === 0 ? 12 : 20);
    const matrix = version === 0 ? 40 : 52;
    // The common 90/270 degree track matrix interchanges the display axes.
    const quarterTurn = header.readInt32BE(matrix) === 0 && header.readInt32BE(matrix + 16) === 0 &&
      Math.abs(header.readInt32BE(matrix + 4)) === 65536 && Math.abs(header.readInt32BE(matrix + 12)) === 65536;

    const sampleSizes = tableBoxes.find(box => box.type === "stsz" || box.type === "stz2");
    const chunkOffsets = tableBoxes.find(box => box.type === "stco" || box.type === "co64");
    let hasSamples = false;
    const firstSize = sampleSizes ? await firstSampleSize(sampleSizes) : 0;
    if (firstSize && chunkOffsets) {
      const word = chunkOffsets.type === "co64" ? 8 : 4;
      const count = (await prefix(chunkOffsets, 8)).readUInt32BE(4);
      if (chunkOffsets.end - chunkOffsets.body < 8 + count * word) throw invalid();
      if (count) {
        const offset = await prefix(chunkOffsets, 8 + word);
        const first = word === 8 ? Number(offset.readBigUInt64BE(8)) : offset.readUInt32BE(8);
        hasSamples = media.some(box => first >= box.body && first <= box.end - firstSize);
      }
    }
    return { id, width: quarterTurn ? height : width, height: quarterTurn ? width : height, hasSamples };
  }

  const tracks = new Map<number, VideoTrack>();
  for (const track of (await boxes(movie.body, movie.end)).filter(box => box.type === "trak")) {
    const video = await videoTrack(track);
    if (!video?.id) continue;
    if (video.hasSamples) return { width: video.width, height: video.height };
    tracks.set(video.id, video);
  }
  if (tracks.size) {
    for (const [index, fragment] of top.entries()) {
      if (fragment.type !== "moof") continue;
      const following = top.slice(index + 1).find(box => box.type === "moof" || box.type === "mdat");
      if (following?.type !== "mdat" || following.end === following.body) continue;
      for (const track of (await boxes(fragment.body, fragment.end)).filter(box => box.type === "traf")) {
        const trackBoxes = await boxes(track.body, track.end);
        const header = trackBoxes.find(box => box.type === "tfhd");
        if (!header) continue;
        const video = tracks.get((await prefix(header, 8)).readUInt32BE(4));
        if (!video) continue;
        for (const run of trackBoxes.filter(box => box.type === "trun")) {
          const header = await prefix(run, 8);
          const flags = header.readUIntBE(1, 3), count = header.readUInt32BE(4);
          const optional = Number(Boolean(flags & 1)) + Number(Boolean(flags & 4));
          const fields = [0x100, 0x200, 0x400, 0x800].filter(flag => (flags & flag) !== 0).length;
          if (run.end - run.body < 8 + 4 * (optional + fields * count)) throw invalid();
          if (count > 0) return { width: video.width, height: video.height };
        }
      }
    }
  }
  throw invalid();
}
