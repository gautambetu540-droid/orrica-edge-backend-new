export type AudioType = { mime: string; extension: string; seconds: number };

function vint(bytes: Buffer, offset: number, end: number, keepMarker = false) {
  const first = bytes[offset];
  if (!first || offset >= end) throw new Error('Invalid EBML integer');
  const width = 8 - Math.floor(Math.log2(first));
  if (offset + width > end) throw new Error('Truncated EBML integer');
  let value = keepMarker ? first : first & (0xff >> width);
  let unknown = !keepMarker && value === 0xff >> width;
  for (let index = 1; index < width; index++) {
    const next = bytes[offset + index];
    value = value * 256 + next;
    unknown &&= next === 255;
  }
  if (!unknown && !Number.isSafeInteger(value)) throw new Error('Oversized EBML integer');
  return { value, width, unknown };
}

const segmentElements = new Set([0x114d9b74, 0x1549a966, 0x1654ae6b, 0x1f43b675, 0x1c53bb6b, 0x1941a469, 0x1043a770, 0x1254c367]);

function endOfLiveCluster(bytes: Buffer, start: number, end: number) {
  let offset = start;
  // Chrome writes streaming clusters without a size. Walk element boundaries
  // until the next segment-level element, without searching inside audio bytes.
  while (offset < end) {
    const id = vint(bytes, offset, end, true);
    if (segmentElements.has(id.value)) return offset;
    const size = vint(bytes, offset + id.width, end);
    if (size.unknown) throw new Error('Invalid live EBML cluster');
    offset += id.width + size.width + size.value;
  }
  return offset;
}

function* elements(bytes: Buffer, start: number, end: number, insideSegment = false) {
  for (let offset = start; offset < end;) {
    const id = vint(bytes, offset, end, true);
    const size = vint(bytes, offset + id.width, end);
    const data = offset + id.width + size.width;
    let next = data + size.value;
    if (size.unknown) {
      if (id.value === 0x18538067 && !insideSegment) next = end;
      else if (id.value === 0x1f43b675 && insideSegment) next = endOfLiveCluster(bytes, data, end);
      else throw new Error('Invalid unbounded EBML element');
    }
    if (next > end) throw new Error('Invalid EBML element');
    yield { id: id.value, start: data, end: next };
    offset = next;
  }
}

function unsigned(bytes: Buffer, start: number, end: number) {
  if (end - start < 1 || end - start > 6) throw new Error('Invalid timestamp');
  return bytes.readUIntBE(start, end - start);
}

function webmDuration(bytes: Buffer) {
  let timeScale = 1_000_000;
  let lastBlock = -1;
  let audioTrack = 0;
  const blockTracks = new Set<number>();
  for (const root of elements(bytes, 0, bytes.length)) {
    if (root.id === 0x1a45dfa3) {
      if (![...elements(bytes, root.start, root.end)].some(e => e.id === 0x4282 && bytes.toString('ascii', e.start, e.end) === 'webm')) return null;
    }
    if (root.id !== 0x18538067) continue;
    for (const part of elements(bytes, root.start, root.end, true)) {
      if (part.id === 0x1549a966) {
        for (const info of elements(bytes, part.start, part.end)) {
          if (info.id === 0x2ad7b1) timeScale = unsigned(bytes, info.start, info.end);
        }
      }
      if (part.id === 0x1654ae6b) {
        for (const entry of elements(bytes, part.start, part.end)) {
          if (entry.id !== 0xae) continue;
          let kind = 0;
          let track = 0;
          let codec = '';
          for (const field of elements(bytes, entry.start, entry.end)) {
            if (field.id === 0x83) kind = unsigned(bytes, field.start, field.end);
            if (field.id === 0xd7) track = unsigned(bytes, field.start, field.end);
            if (field.id === 0x86) codec = bytes.toString('ascii', field.start, field.end);
          }
          if (kind !== 2 || codec !== 'A_OPUS' || !track || audioTrack) return null;
          audioTrack = track;
        }
      }
      if (part.id === 0x1f43b675) {
        let time = 0;
        let lastRelativeTime = -Infinity;
        const readBlock = ({ start, end }: { start: number; end: number }) => {
          const track = vint(bytes, start, end);
          if (track.unknown || start + track.width + 4 > end) throw new Error('Invalid audio block');
          blockTracks.add(track.value);
          lastRelativeTime = Math.max(lastRelativeTime, bytes.readInt16BE(start + track.width));
        };
        for (const entry of elements(bytes, part.start, part.end)) {
          if (entry.id === 0xe7) time = unsigned(bytes, entry.start, entry.end);
          if (entry.id === 0xa3) readBlock(entry);
          if (entry.id === 0xa0) {
            for (const block of elements(bytes, entry.start, entry.end)) if (block.id === 0xa1) readBlock(block);
          }
        }
        lastBlock = Math.max(lastBlock, time + lastRelativeTime);
      }
    }
  }
  return audioTrack && blockTracks.size === 1 && blockTracks.has(audioTrack) && lastBlock > 0 && timeScale > 0
    ? lastBlock * timeScale / 1_000_000_000 : null;
}

type Box = { type: string; start: number; end: number };
function* boxes(bytes: Buffer, start: number, end: number): Generator<Box> {
  for (let offset = start; offset < end;) {
    if (offset + 8 > end) throw new Error('Truncated MP4 box');
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    let size = bytes.readUInt32BE(offset);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) throw new Error('Truncated MP4 box');
      size = Number(bytes.readBigUInt64BE(offset + 8));
      header = 16;
    }
    if (size === 0) size = end - offset;
    if (size < header || size > end - offset) throw new Error('Invalid MP4 box');
    yield { type, start: offset + header, end: offset + size };
    offset += size;
  }
}

function mp4Duration(bytes: Buffer) {
  const children = (box: Box) => [...boxes(bytes, box.start, box.end)];
  const top = [...boxes(bytes, 0, bytes.length)];
  if (!top.some(box => box.type === 'mdat' && box.end > box.start)) return null;
  const movie = top.find(box => box.type === 'moov');
  if (!movie) return null;
  const track = children(movie).filter(box => box.type === 'trak');
  if (track.length !== 1) return null;
  const media = children(track[0]).find(box => box.type === 'mdia');
  if (!media) return null;
  const metadata = children(media);
  const handler = metadata.find(box => box.type === 'hdlr');
  const timing = metadata.find(box => box.type === 'mdhd');
  if (!handler || handler.end - handler.start < 12 ||
      bytes.toString('ascii', handler.start + 8, handler.start + 12) !== 'soun' || !timing) return null;
  const version = bytes[timing.start];
  const scaleOffset = timing.start + (version === 1 ? 20 : 12);
  const u32 = (box: Box, offset: number) => {
    if (offset + 4 > box.end) throw new Error('Truncated MP4 timing');
    return bytes.readUInt32BE(offset);
  };
  const u64 = (box: Box, offset: number) => {
    if (offset + 8 > box.end) throw new Error('Truncated MP4 timing');
    return Number(bytes.readBigUInt64BE(offset));
  };
  const scale = u32(timing, scaleOffset);
  if (!scale) return null;
  const mediaLength = version === 1 ? u64(timing, scaleOffset + 4) : u32(timing, scaleOffset + 4);
  const fragments = top.filter(box => box.type === 'moof');
  if (!fragments.length) return mediaLength / scale;
  const mvex = children(movie).find(box => box.type === 'mvex');
  const trex = mvex && children(mvex).find(box => box.type === 'trex');
  let fragmentEnd = 0;
  for (const fragment of fragments) {
    const tracks = children(fragment).filter(box => box.type === 'traf');
    if (tracks.length !== 1) return null;
    const properties = children(tracks[0]);
    const header = properties.find(box => box.type === 'tfhd');
    const time = properties.find(box => box.type === 'tfdt');
    if (!header) return null;
    const flags = u32(header, header.start) & 0xffffff;
    const defaultOffset = header.start + 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
    const defaultDuration = flags & 8 ? u32(header, defaultOffset) : trex ? u32(trex, trex.start + 12) : 0;
    let timestamp = time ? (bytes[time.start] === 1 ? u64(time, time.start + 4) : u32(time, time.start + 4)) : fragmentEnd;
    for (const run of properties.filter(box => box.type === 'trun')) {
      const runFlags = u32(run, run.start) & 0xffffff;
      const count = u32(run, run.start + 4);
      if (count > 500_000) return null;
      if (!(runFlags & 0x100)) {
        if (!defaultDuration) return null;
        timestamp += count * defaultDuration;
        continue;
      }
      const stride = 4 + (runFlags & 0x200 ? 4 : 0) + (runFlags & 0x400 ? 4 : 0) + (runFlags & 0x800 ? 4 : 0);
      const start = run.start + 8 + (runFlags & 1 ? 4 : 0) + (runFlags & 4 ? 4 : 0);
      for (let index = 0; index < count; index++) timestamp += u32(run, start + index * stride);
    }
    fragmentEnd = Math.max(timestamp, fragmentEnd);
  }
  return fragmentEnd / scale;
}

export function identifyAudio(bytes: Buffer): AudioType | null {
  if (bytes.length < 128) return null;
  const label = (offset: number, length: number) => bytes.toString('ascii', offset, offset + length);
  if (label(0, 4) === 'RIFF' && label(8, 4) === 'WAVE' && bytes.readUInt32LE(4) + 8 === bytes.length) {
    let bytesPerSecond = 0;
    let blockAlign = 0;
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const size = bytes.readUInt32LE(offset + 4);
      const start = offset + 8;
      if (size > bytes.length - start) return null;
      if (label(offset, 4) === 'fmt ' && size >= 16) {
        const codec = bytes.readUInt16LE(start);
        if (codec !== 1 && codec !== 3) return null;
        const channels = bytes.readUInt16LE(start + 2);
        const sampleRate = bytes.readUInt32LE(start + 4);
        bytesPerSecond = bytes.readUInt32LE(start + 8);
        blockAlign = bytes.readUInt16LE(start + 12);
        const bits = bytes.readUInt16LE(start + 14);
        if (channels < 1 || channels > 8 || sampleRate < 8000 || sampleRate > 192000 ||
            ![8, 16, 24, 32, 64].includes(bits) || (codec === 3 && bits !== 32 && bits !== 64) ||
            blockAlign !== channels * bits / 8 || bytesPerSecond !== sampleRate * blockAlign) return null;
      }
      if (label(offset, 4) === 'data' && bytesPerSecond > 0 && size > 0 && size % blockAlign === 0) {
        return { mime: 'audio/wav', extension: 'wav', seconds: size / bytesPerSecond };
      }
      offset = start + size + (size % 2);
    }
  }
  if (label(0, 4) === 'OggS' && bytes.includes('OpusHead', 0, 'ascii') && !bytes.includes('theora')) {
    let offset = 0;
    let granule = 0n;
    let serial: number | undefined;
    while (offset + 27 <= bytes.length && label(offset, 4) === 'OggS') {
      if (serial === undefined) serial = bytes.readUInt32LE(offset + 14);
      if (serial !== bytes.readUInt32LE(offset + 14)) return null;
      const count = bytes[offset + 26];
      if (offset + 27 + count > bytes.length) return null;
      const pageLength = bytes.subarray(offset + 27, offset + 27 + count).reduce((sum, n) => sum + n, 0);
      const position = bytes.readBigInt64LE(offset + 6);
      if (offset === 0 && label(offset + 27 + count, 8) !== 'OpusHead') return null;
      if (position > granule) granule = position;
      offset += 27 + count + pageLength;
    }
    if (offset === bytes.length && granule > 0n) return { mime: 'audio/ogg', extension: 'ogg', seconds: Number(granule) / 48000 };
  }
  try {
    if (bytes.readUInt32BE() === 0x1a45dfa3) {
      const seconds = webmDuration(bytes);
      if (seconds && Number.isFinite(seconds)) return { mime: 'audio/webm', extension: 'webm', seconds };
    }
    if (label(4, 4) === 'ftyp') {
      const seconds = mp4Duration(bytes);
      if (seconds && Number.isFinite(seconds)) return { mime: 'audio/mp4', extension: 'm4a', seconds };
    }
  } catch { return null; }
  return null;
}
