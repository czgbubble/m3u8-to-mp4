/**
 * Pure JavaScript streaming fMP4 -> Standard Non-Fragmented MP4 (faststart) converter
 * with full tfdt-based A/V synchronization and HLS discontinuity support.
 *
 * Converts fragmented MP4 (ftyp + moov[mvex] + moof/mdat...) emitted by mux.js or
 * fMP4 HLS streams into a standard single-mdat MP4 (ftyp + moov[stbl] + mdat) with:
 *  - Complete stts/stss/ctts/stsc/stsz/stco tables and valid durations (iOS Photos compatible)
 *  - Per-fragment tfdt (baseMediaDecodeTime) reconciliation so video & audio never drift
 *    out of sync across hundreds of HLS segments
 *  - Silent AAC-LC frame insertion on audio gaps & overlap trimming on duplicate audio frames
 *  - ISO edts/elst edit list when initial audio/video start times differ
 *  - Seamless timeline stitching across #EXT-X-DISCONTINUITY boundaries
 */

const DEFAULT_BLOB_BATCH_BYTES = 4 * 1024 * 1024;
const MOVIE_TIMESCALE = 1000;
const UINT32_MAX = 0xffffffff;
const MAX_SILENT_AAC_FRAMES_PER_GAP = 500; // ~11s safety cap per gap

// ISO/IEC 14496-3 minimal valid silent AAC-LC raw frames (max_sfb = 0, sample-rate agnostic)
const SILENT_AAC_MONO = new Uint8Array([0x00, 0x00, 0x00, 0x07]);
const SILENT_AAC_STEREO = new Uint8Array([0x21, 0x00, 0x00, 0x00, 0x00, 0x1c]);

function readFourCC(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

function readUint64(view, offset) {
  const high = view.getUint32(offset, false);
  const low = view.getUint32(offset + 4, false);
  return high * 0x100000000 + low;
}

function writeUint64(view, offset, value) {
  const high = Math.floor(value / 0x100000000);
  const low = value >>> 0;
  view.setUint32(offset, high >>> 0, false);
  view.setUint32(offset + 4, low, false);
}

/**
 * Iterate direct child ISO BMFF boxes inside [start, end).
 */
function iterBoxes(bytes, start, end) {
  const boxes = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = start;

  while (pos + 8 <= end) {
    let size = view.getUint32(pos, false);
    const type = readFourCC(bytes, pos + 4);
    let headerSize = 8;

    if (size === 1) {
      if (pos + 16 > end) break;
      size = readUint64(view, pos + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }

    if (size < headerSize || pos + size > end) {
      break;
    }

    boxes.push({
      type,
      start: pos,
      end: pos + size,
      dataStart: pos + headerSize,
      size,
      headerSize,
    });
    pos += size;
  }

  return boxes;
}

function findBox(bytes, start, end, targetType) {
  const boxes = iterBoxes(bytes, start, end);
  return boxes.find((b) => b.type === targetType) || null;
}

function makeBox(typeStr, ...payloads) {
  let payloadSize = 0;
  for (const p of payloads) {
    if (p) payloadSize += p.byteLength;
  }
  const totalSize = 8 + payloadSize;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  view.setUint32(0, totalSize, false);
  out[4] = typeStr.charCodeAt(0);
  out[5] = typeStr.charCodeAt(1);
  out[6] = typeStr.charCodeAt(2);
  out[7] = typeStr.charCodeAt(3);

  let offset = 8;
  for (const p of payloads) {
    if (!p || p.byteLength === 0) continue;
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function makeFullBox(typeStr, version, flags, payload) {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return makeBox(typeStr, header, payload);
}

/**
 * Fix known mux.js stsd quirks that cause strict decoders (like iOS Photos / QuickTime)
 * to reject the file:
 *  - VisualSampleEntry pre_defined set to 0x1111 instead of 0xFFFF (-1)
 *  - avcC numOfSequenceParameterSets missing the top 3 reserved bits (0xE0)
 */
function sanitizeStsdBox(rawStsd) {
  const stsd = new Uint8Array(rawStsd);
  if (stsd.byteLength < 24) return stsd;

  const entries = iterBoxes(stsd, 16, stsd.byteLength);
  for (const entry of entries) {
    if (entry.type === 'avc1' || entry.type === 'avc3') {
      const preDefOffset = entry.start + 84;
      if (
        preDefOffset + 2 <= entry.end &&
        stsd[preDefOffset] === 0x11 &&
        stsd[preDefOffset + 1] === 0x11
      ) {
        stsd[preDefOffset] = 0xff;
        stsd[preDefOffset + 1] = 0xff;
      }

      const childStart = entry.start + 86;
      if (childStart < entry.end) {
        const avcC = findBox(stsd, childStart, entry.end, 'avcC');
        if (avcC && avcC.dataStart + 6 <= avcC.end) {
          stsd[avcC.dataStart + 4] = 0xfc | (stsd[avcC.dataStart + 4] & 0x03);
          stsd[avcC.dataStart + 5] = 0xe0 | (stsd[avcC.dataStart + 5] & 0x1f);
        }
      }
    }
  }
  return stsd;
}

/**
 * Inspect stsd box for audio codec type ('mp4a' = AAC) and channel count.
 */
function inspectAudioStsd(stsdBytes) {
  let isAac = false;
  let channelCount = 2;
  if (!stsdBytes || stsdBytes.byteLength < 24) return { isAac, channelCount };

  const view = new DataView(stsdBytes.buffer, stsdBytes.byteOffset, stsdBytes.byteLength);
  const entries = iterBoxes(stsdBytes, 16, stsdBytes.byteLength);
  for (const entry of entries) {
    if (entry.type === 'mp4a') {
      isAac = true;
      if (entry.start + 26 <= entry.end) {
        const ch = view.getUint16(entry.start + 24, false);
        if (ch >= 1 && ch <= 8) channelCount = ch;
      }
      break;
    }
  }
  return { isAac, channelCount };
}

function buildFtypBox() {
  const payload = new Uint8Array(24);
  const writeStr = (off, s) => {
    for (let i = 0; i < 4; i++) payload[off + i] = s.charCodeAt(i);
  };
  writeStr(0, 'isom');
  payload[6] = 0x02; // minor_version = 512
  writeStr(8, 'isom');
  writeStr(12, 'iso2');
  writeStr(16, 'avc1');
  writeStr(20, 'mp41');
  return makeBox('ftyp', payload);
}

function buildMvhdBox(movieDurationMs, nextTrackId) {
  const useV1 = movieDurationMs > UINT32_MAX;
  if (!useV1) {
    const payload = new Uint8Array(96);
    const view = new DataView(payload.buffer);
    view.setUint32(0, 0, false);
    view.setUint32(4, 0, false);
    view.setUint32(8, MOVIE_TIMESCALE, false);
    view.setUint32(12, Math.max(0, Math.round(movieDurationMs)) >>> 0, false);
    view.setUint32(16, 0x00010000, false);
    view.setUint16(20, 0x0100, false);
    view.setUint32(32, 0x00010000, false);
    view.setUint32(48, 0x00010000, false);
    view.setUint32(64, 0x40000000, false);
    view.setUint32(92, nextTrackId >>> 0, false);
    return makeFullBox('mvhd', 0, 0, payload);
  }

  const payload = new Uint8Array(108);
  const view = new DataView(payload.buffer);
  writeUint64(view, 0, 0);
  writeUint64(view, 8, 0);
  view.setUint32(16, MOVIE_TIMESCALE, false);
  writeUint64(view, 20, Math.max(0, Math.round(movieDurationMs)));
  view.setUint32(28, 0x00010000, false);
  view.setUint16(32, 0x0100, false);
  view.setUint32(44, 0x00010000, false);
  view.setUint32(60, 0x00010000, false);
  view.setUint32(76, 0x40000000, false);
  view.setUint32(104, nextTrackId >>> 0, false);
  return makeFullBox('mvhd', 1, 0, payload);
}

function buildTkhdBox(track, trackMovieDurationMs) {
  const isAudio = track.handlerType === 'soun';
  const useV1 = trackMovieDurationMs > UINT32_MAX;
  const flags = 0x000003; // Track_enabled | Track_in_movie

  if (!useV1) {
    const payload = new Uint8Array(80);
    const view = new DataView(payload.buffer);
    view.setUint32(0, 0, false);
    view.setUint32(4, 0, false);
    view.setUint32(8, track.trackId >>> 0, false);
    view.setUint32(12, 0, false);
    view.setUint32(16, Math.max(0, Math.round(trackMovieDurationMs)) >>> 0, false);
    view.setUint16(28, 0, false);
    view.setUint16(30, isAudio ? 1 : 0, false);
    view.setUint16(32, isAudio ? 0x0100 : 0x0000, false);
    view.setUint16(34, 0, false);
    payload.set(track.matrix, 36);
    view.setUint32(72, isAudio ? 0 : track.widthFixed >>> 0, false);
    view.setUint32(76, isAudio ? 0 : track.heightFixed >>> 0, false);
    return makeFullBox('tkhd', 0, flags, payload);
  }

  const payload = new Uint8Array(92);
  const view = new DataView(payload.buffer);
  writeUint64(view, 0, 0);
  writeUint64(view, 8, 0);
  view.setUint32(16, track.trackId >>> 0, false);
  view.setUint32(20, 0, false);
  writeUint64(view, 24, Math.max(0, Math.round(trackMovieDurationMs)));
  view.setUint16(40, 0, false);
  view.setUint16(42, isAudio ? 1 : 0, false);
  view.setUint16(44, isAudio ? 0x0100 : 0x0000, false);
  view.setUint16(46, 0, false);
  payload.set(track.matrix, 48);
  view.setUint32(84, isAudio ? 0 : track.widthFixed >>> 0, false);
  view.setUint32(88, isAudio ? 0 : track.heightFixed >>> 0, false);
  return makeFullBox('tkhd', 1, flags, payload);
}

/**
 * Build an edts -> elst box to represent a leading empty delay when one track starts
 * slightly after another track (preserving initial A/V sync in QuickTime / iOS / VLC).
 */
function buildEdtsBox(delayMs, mediaDurationMs) {
  const safeDelay = Math.max(0, Math.round(delayMs));
  const safeMedia = Math.max(1, Math.round(mediaDurationMs));
  const payload = new Uint8Array(4 + 2 * 12);
  const view = new DataView(payload.buffer);
  view.setUint32(0, 2, false); // entry_count = 2

  // Entry 1: empty edit (delay)
  view.setUint32(4, safeDelay >>> 0, false); // segment_duration
  view.setInt32(8, -1, false); // media_time = -1 (empty)
  view.setUint16(12, 1, false); // media_rate_integer = 1
  view.setUint16(14, 0, false); // media_rate_fraction = 0

  // Entry 2: normal playback from media_time = 0
  view.setUint32(16, safeMedia >>> 0, false);
  view.setInt32(20, 0, false);
  view.setUint16(24, 1, false);
  view.setUint16(26, 0, false);

  return makeBox('edts', makeFullBox('elst', 0, 0, payload));
}

function buildMdhdBox(track) {
  const useV1 = track.totalDuration > UINT32_MAX;
  if (!useV1) {
    const payload = new Uint8Array(20);
    const view = new DataView(payload.buffer);
    view.setUint32(0, 0, false);
    view.setUint32(4, 0, false);
    view.setUint32(8, track.timescale >>> 0, false);
    view.setUint32(12, Math.max(0, Math.round(track.totalDuration)) >>> 0, false);
    view.setUint16(16, track.language & 0xffff, false);
    view.setUint16(18, 0, false);
    return makeFullBox('mdhd', 0, 0, payload);
  }

  const payload = new Uint8Array(32);
  const view = new DataView(payload.buffer);
  writeUint64(view, 0, 0);
  writeUint64(view, 8, 0);
  view.setUint32(16, track.timescale >>> 0, false);
  writeUint64(view, 20, Math.max(0, Math.round(track.totalDuration)));
  view.setUint16(28, track.language & 0xffff, false);
  view.setUint16(30, 0, false);
  return makeFullBox('mdhd', 1, 0, payload);
}

function buildSttsBox(sttsRuns) {
  const count = sttsRuns.length;
  const payload = new Uint8Array(4 + count * 8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, count, false);
  let off = 4;
  for (let i = 0; i < count; i++) {
    view.setUint32(off, sttsRuns[i].count >>> 0, false);
    view.setUint32(off + 4, sttsRuns[i].delta >>> 0, false);
    off += 8;
  }
  return makeFullBox('stts', 0, 0, payload);
}

function buildStssBox(syncSamples) {
  const count = syncSamples.length;
  const payload = new Uint8Array(4 + count * 4);
  const view = new DataView(payload.buffer);
  view.setUint32(0, count, false);
  let off = 4;
  for (let i = 0; i < count; i++) {
    view.setUint32(off, syncSamples[i] >>> 0, false);
    off += 4;
  }
  return makeFullBox('stss', 0, 0, payload);
}

function buildCttsBox(cttsRuns, hasNegativeCto) {
  const count = cttsRuns.length;
  const payload = new Uint8Array(4 + count * 8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, count, false);
  let off = 4;
  for (let i = 0; i < count; i++) {
    view.setUint32(off, cttsRuns[i].count >>> 0, false);
    if (hasNegativeCto) {
      view.setInt32(off + 4, cttsRuns[i].offset | 0, false);
    } else {
      view.setUint32(off + 4, cttsRuns[i].offset >>> 0, false);
    }
    off += 8;
  }
  return makeFullBox('ctts', hasNegativeCto ? 1 : 0, 0, payload);
}

function buildStscBox(chunkSampleCounts) {
  const entries = [];
  let prevCount = -1;
  for (let i = 0; i < chunkSampleCounts.length; i++) {
    const sc = chunkSampleCounts[i];
    if (sc !== prevCount) {
      entries.push({ firstChunk: i + 1, samplesPerChunk: sc });
      prevCount = sc;
    }
  }

  const payload = new Uint8Array(4 + entries.length * 12);
  const view = new DataView(payload.buffer);
  view.setUint32(0, entries.length, false);
  let off = 4;
  for (let i = 0; i < entries.length; i++) {
    view.setUint32(off, entries[i].firstChunk >>> 0, false);
    view.setUint32(off + 4, entries[i].samplesPerChunk >>> 0, false);
    view.setUint32(off + 8, 1, false);
    off += 12;
  }
  return makeFullBox('stsc', 0, 0, payload);
}

function buildStszBox(sampleSizes) {
  const count = sampleSizes.length;
  const payload = new Uint8Array(8 + count * 4);
  const view = new DataView(payload.buffer);
  view.setUint32(0, 0, false);
  view.setUint32(4, count >>> 0, false);
  let off = 8;
  for (let i = 0; i < count; i++) {
    view.setUint32(off, sampleSizes[i] >>> 0, false);
    off += 4;
  }
  return makeFullBox('stsz', 0, 0, payload);
}

function buildChunkOffsetBox(chunkOffsetsInMdat, mdatDataAbsOffset, useCo64) {
  const count = chunkOffsetsInMdat.length;
  if (!useCo64) {
    const payload = new Uint8Array(4 + count * 4);
    const view = new DataView(payload.buffer);
    view.setUint32(0, count >>> 0, false);
    let off = 4;
    for (let i = 0; i < count; i++) {
      view.setUint32(off, (mdatDataAbsOffset + chunkOffsetsInMdat[i]) >>> 0, false);
      off += 4;
    }
    return makeFullBox('stco', 0, 0, payload);
  }

  const payload = new Uint8Array(4 + count * 8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, count >>> 0, false);
  let off = 4;
  for (let i = 0; i < count; i++) {
    writeUint64(view, off, mdatDataAbsOffset + chunkOffsetsInMdat[i]);
    off += 8;
  }
  return makeFullBox('co64', 0, 0, payload);
}

function defaultUnityMatrix() {
  const m = new Uint8Array(36);
  const v = new DataView(m.buffer);
  v.setUint32(0, 0x00010000, false);
  v.setUint32(16, 0x00010000, false);
  v.setUint32(32, 0x40000000, false);
  return m;
}

function buildDefaultDinf() {
  const urlBox = makeFullBox('url ', 0, 0x000001, new Uint8Array(0));
  const drefPayload = new Uint8Array(4 + urlBox.byteLength);
  new DataView(drefPayload.buffer).setUint32(0, 1, false);
  drefPayload.set(urlBox, 4);
  return makeBox('dinf', makeFullBox('dref', 0, 0, drefPayload));
}

function buildDefaultMediaHeader(handlerType) {
  if (handlerType === 'vide') {
    return makeFullBox('vmhd', 0, 1, new Uint8Array(8));
  }
  return makeFullBox('smhd', 0, 0, new Uint8Array(4));
}

/**
 * Create a streaming fMP4 -> Standard MP4 (faststart) builder with full tfdt A/V sync.
 */
export function createStandardMp4Builder({
  blobBatchBytes = DEFAULT_BLOB_BATCH_BYTES,
  compactToBlobs = typeof Blob === 'function',
} = {}) {
  const tracks = new Map(); // trackId -> track state
  const tracksByHandler = new Map(); // 'vide' | 'soun' -> canonical track state (survives discontinuity trackId changes)
  const trexDefaults = new Map(); // trackId -> { duration, size, flags }

  let epochBaseSec = 0;
  let epochGeneration = 0;

  let mdatPayloadSize = 0;
  let pendingMdatChunks = [];
  let pendingMdatBytes = 0;
  let mdatParts = [];
  let disposed = false;

  const syncStats = {
    videoAdjustments: 0,
    audioSilentFramesAdded: 0,
    audioOverlapFramesSkipped: 0,
    discontinuities: 0,
  };

  function flushMdatChunks(force = false) {
    if (!compactToBlobs || pendingMdatChunks.length === 0) return;
    if (!force && pendingMdatBytes < blobBatchBytes) return;
    mdatParts.push(new Blob(pendingMdatChunks, { type: 'application/octet-stream' }));
    pendingMdatChunks = [];
    pendingMdatBytes = 0;
  }

  function appendMdatSlice(slice) {
    if (!slice || slice.byteLength === 0) return;
    mdatPayloadSize += slice.byteLength;
    if (compactToBlobs) {
      pendingMdatChunks.push(slice);
      pendingMdatBytes += slice.byteLength;
      if (pendingMdatBytes >= blobBatchBytes) {
        flushMdatChunks(true);
      }
    } else {
      mdatParts.push(slice);
    }
  }

  function getMaxTimelineSec() {
    let maxSec = epochBaseSec;
    for (const track of tracksByHandler.values()) {
      if (track.sampleCount === 0) continue;
      const startSec = track.firstStartSec ?? 0;
      const endSec = startSec + track.totalDuration / track.timescale;
      if (endSec > maxSec) maxSec = endSec;
    }
    return maxSec;
  }

  /**
   * Mark an explicit #EXT-X-DISCONTINUITY boundary: anchors the upcoming muxer
   * epoch cleanly at the end of the current unified timeline.
   */
  function beginDiscontinuity() {
    if (tracksByHandler.size === 0) return;
    epochBaseSec = getMaxTimelineSec();
    epochGeneration++;
    syncStats.discontinuities++;
    for (const track of tracksByHandler.values()) {
      track.epochGeneration = -1;
      track.epochShiftTicks = 0;
    }
  }

  function parseInitSegment(initBytes) {
    if (!initBytes || initBytes.byteLength < 16) return;
    const moov = findBox(initBytes, 0, initBytes.byteLength, 'moov');
    if (!moov) return;

    const view = new DataView(initBytes.buffer, initBytes.byteOffset, initBytes.byteLength);
    const moovChildren = iterBoxes(initBytes, moov.dataStart, moov.end);

    const mvex = moovChildren.find((b) => b.type === 'mvex');
    if (mvex) {
      const trexBoxes = iterBoxes(initBytes, mvex.dataStart, mvex.end).filter(
        (b) => b.type === 'trex'
      );
      for (const trex of trexBoxes) {
        if (trex.dataStart + 24 <= trex.end) {
          const trackId = view.getUint32(trex.dataStart + 4, false);
          trexDefaults.set(trackId, {
            duration: view.getUint32(trex.dataStart + 12, false),
            size: view.getUint32(trex.dataStart + 16, false),
            flags: view.getUint32(trex.dataStart + 20, false),
          });
        }
      }
    }

    const trakBoxes = moovChildren.filter((b) => b.type === 'trak');
    for (const trak of trakBoxes) {
      const tkhd = findBox(initBytes, trak.dataStart, trak.end, 'tkhd');
      const mdia = findBox(initBytes, trak.dataStart, trak.end, 'mdia');
      if (!tkhd || !mdia) continue;

      const tkhdVer = initBytes[tkhd.dataStart];
      let trackId;
      let widthFixed = 0;
      let heightFixed = 0;
      let matrix = defaultUnityMatrix();

      if (tkhdVer === 1) {
        trackId = view.getUint32(tkhd.dataStart + 20, false);
        if (tkhd.dataStart + 96 <= tkhd.end) {
          matrix = new Uint8Array(initBytes.subarray(tkhd.dataStart + 52, tkhd.dataStart + 88));
          widthFixed = view.getUint32(tkhd.dataStart + 88, false);
          heightFixed = view.getUint32(tkhd.dataStart + 92, false);
        }
      } else {
        trackId = view.getUint32(tkhd.dataStart + 12, false);
        if (tkhd.dataStart + 84 <= tkhd.end) {
          matrix = new Uint8Array(initBytes.subarray(tkhd.dataStart + 40, tkhd.dataStart + 76));
          widthFixed = view.getUint32(tkhd.dataStart + 76, false);
          heightFixed = view.getUint32(tkhd.dataStart + 80, false);
        }
      }

      const mdhd = findBox(initBytes, mdia.dataStart, mdia.end, 'mdhd');
      const hdlr = findBox(initBytes, mdia.dataStart, mdia.end, 'hdlr');
      const minf = findBox(initBytes, mdia.dataStart, mdia.end, 'minf');
      if (!mdhd || !hdlr || !minf) continue;

      const handlerType = readFourCC(initBytes, hdlr.dataStart + 8);
      if (handlerType !== 'vide' && handlerType !== 'soun') {
        continue;
      }

      // If we already have a canonical track for this handlerType (e.g. after a discontinuity
      // created a fresh mux.js Transmuxer with potentially a new trackId), alias trackId to it!
      if (tracksByHandler.has(handlerType)) {
        tracks.set(trackId, tracksByHandler.get(handlerType));
        continue;
      }

      const mdhdVer = initBytes[mdhd.dataStart];
      const timescale =
        mdhdVer === 1
          ? view.getUint32(mdhd.dataStart + 20, false)
          : view.getUint32(mdhd.dataStart + 12, false);
      const language =
        mdhdVer === 1
          ? view.getUint16(mdhd.dataStart + 32, false)
          : view.getUint16(mdhd.dataStart + 20, false);

      const stbl = findBox(initBytes, minf.dataStart, minf.end, 'stbl');
      if (!stbl) continue;
      const stsd = findBox(initBytes, stbl.dataStart, stbl.end, 'stsd');
      if (!stsd) continue;

      const rawStsd = initBytes.subarray(stsd.start, stsd.end);
      const cleanStsd = sanitizeStsdBox(rawStsd);
      const audioMeta =
        handlerType === 'soun' ? inspectAudioStsd(cleanStsd) : { isAac: false, channelCount: 0 };

      const rawHdlr = new Uint8Array(initBytes.subarray(hdlr.start, hdlr.end));
      const vmhdOrSmhd = findBox(
        initBytes,
        minf.dataStart,
        minf.end,
        handlerType === 'vide' ? 'vmhd' : 'smhd'
      );
      const dinf = findBox(initBytes, minf.dataStart, minf.end, 'dinf');

      const trackState = {
        trackId,
        handlerType,
        timescale: timescale || (handlerType === 'vide' ? 90000 : 48000),
        language: language || 0x55c4,
        matrix,
        widthFixed,
        heightFixed,
        isAac: audioMeta.isAac,
        channelCount: audioMeta.channelCount,
        hdlrBox: rawHdlr,
        mediaHeaderBox: vmhdOrSmhd
          ? new Uint8Array(initBytes.subarray(vmhdOrSmhd.start, vmhdOrSmhd.end))
          : buildDefaultMediaHeader(handlerType),
        dinfBox: dinf
          ? new Uint8Array(initBytes.subarray(dinf.start, dinf.end))
          : buildDefaultDinf(),
        stsdBox: cleanStsd,

        // Timeline / tfdt sync state
        firstStartTicks: null,
        firstStartSec: null,
        epochGeneration: -1,
        epochShiftTicks: 0,

        // Accumulated sample metadata
        sampleCount: 0,
        totalDuration: 0,
        sampleSizes: [],
        sttsRuns: [],
        cttsRuns: [],
        hasNonZeroCto: false,
        hasNegativeCto: false,
        syncSamples: [],
        chunkOffsetsInMdat: [],
        chunkSampleCounts: [],
      };

      tracks.set(trackId, trackState);
      tracksByHandler.set(handlerType, trackState);
    }
  }

  function recordSampleTiming(track, duration, cto) {
    const dur = Math.max(1, Math.round(duration));
    track.totalDuration += dur;

    const lastStts = track.sttsRuns[track.sttsRuns.length - 1];
    if (lastStts && lastStts.delta === dur) {
      lastStts.count++;
    } else {
      track.sttsRuns.push({ count: 1, delta: dur });
    }

    if (cto !== 0) track.hasNonZeroCto = true;
    if (cto < 0) track.hasNegativeCto = true;

    const lastCtts = track.cttsRuns[track.cttsRuns.length - 1];
    if (lastCtts && lastCtts.offset === cto) {
      lastCtts.count++;
    } else {
      track.cttsRuns.push({ count: 1, offset: cto });
    }
  }

  /**
   * Adjust the immediately preceding video sample's stts duration by `deltaTicks`
   * to keep every fragment locked to its exact tfdt decode timestamp.
   * Returns any unapplied residual negative ticks (when overlap exceeded 1 frame).
   */
  function adjustLastSampleDuration(track, deltaTicks) {
    if (deltaTicks === 0 || track.sttsRuns.length === 0) return 0;
    const lastRun = track.sttsRuns[track.sttsRuns.length - 1];
    const desired = lastRun.delta + deltaTicks;
    const clamped = Math.max(1, desired);
    const applied = clamped - lastRun.delta;
    const residual = deltaTicks - applied;

    if (applied === 0) return residual;

    if (lastRun.count === 1) {
      lastRun.delta = clamped;
      // Coalesce with previous run if deltas now match
      if (track.sttsRuns.length >= 2) {
        const prev = track.sttsRuns[track.sttsRuns.length - 2];
        if (prev.delta === clamped) {
          prev.count += 1;
          track.sttsRuns.pop();
        }
      }
    } else {
      lastRun.count--;
      track.sttsRuns.push({ count: 1, delta: clamped });
    }

    track.totalDuration += applied;
    syncStats.videoAdjustments++;
    return residual;
  }

  /**
   * Insert `frameCount` silent AAC-LC frames into mdat & sample tables to fill an audio gap.
   */
  function insertSilentAacFrames(track, frameCount, frameDuration) {
    const safeCount = Math.min(MAX_SILENT_AAC_FRAMES_PER_GAP, Math.max(0, frameCount));
    if (safeCount <= 0) return;

    const silentFrame = track.channelCount === 1 ? SILENT_AAC_MONO : SILENT_AAC_STEREO;
    const frameLen = silentFrame.byteLength;
    const batchBuf = new Uint8Array(safeCount * frameLen);
    for (let i = 0; i < safeCount; i++) {
      batchBuf.set(silentFrame, i * frameLen);
    }

    track.chunkOffsetsInMdat.push(mdatPayloadSize);
    track.chunkSampleCounts.push(safeCount);
    appendMdatSlice(batchBuf);

    for (let i = 0; i < safeCount; i++) {
      track.sampleCount++;
      track.sampleSizes.push(frameLen);
      recordSampleTiming(track, frameDuration, 0);
    }
    syncStats.audioSilentFramesAdded += safeCount;
  }

  function parseTfdt(bytes, traf, view) {
    const tfdt = findBox(bytes, traf.dataStart, traf.end, 'tfdt');
    if (!tfdt || tfdt.dataStart + 8 > tfdt.end) return null;
    const ver = bytes[tfdt.dataStart];
    if (ver === 1) {
      if (tfdt.dataStart + 12 > tfdt.end) return null;
      return readUint64(view, tfdt.dataStart + 4);
    }
    return view.getUint32(tfdt.dataStart + 4, false);
  }

  function feedFragment(fragmentBytes, { prependedVideoTicks = 0 } = {}) {
    if (disposed) throw new Error('Standard MP4 builder 已被释放。');
    if (!fragmentBytes || fragmentBytes.byteLength < 16) return;

    const topBoxes = iterBoxes(fragmentBytes, 0, fragmentBytes.byteLength);
    const view = new DataView(
      fragmentBytes.buffer,
      fragmentBytes.byteOffset,
      fragmentBytes.byteLength
    );

    if (tracks.size === 0) {
      const embeddedMoov = topBoxes.find((b) => b.type === 'moov');
      if (embeddedMoov) {
        parseInitSegment(fragmentBytes);
      }
    }

    for (let i = 0; i < topBoxes.length; i++) {
      const moof = topBoxes[i];
      if (moof.type !== 'moof') continue;

      let followingMdat = null;
      for (let j = i + 1; j < topBoxes.length; j++) {
        if (topBoxes[j].type === 'mdat') {
          followingMdat = topBoxes[j];
          break;
        }
        if (topBoxes[j].type === 'moof') break;
      }

      let implicitMdatCursor = followingMdat ? followingMdat.dataStart : -1;
      const trafBoxes = iterBoxes(fragmentBytes, moof.dataStart, moof.end).filter(
        (b) => b.type === 'traf'
      );

      for (const traf of trafBoxes) {
        const tfhd = findBox(fragmentBytes, traf.dataStart, traf.end, 'tfhd');
        if (!tfhd || tfhd.dataStart + 8 > tfhd.end) continue;

        const tfhdFlags =
          (fragmentBytes[tfhd.dataStart + 1] << 16) |
          (fragmentBytes[tfhd.dataStart + 2] << 8) |
          fragmentBytes[tfhd.dataStart + 3];
        const trackId = view.getUint32(tfhd.dataStart + 4, false);
        const track = tracks.get(trackId);
        if (!track) continue;

        const rawTfdt = parseTfdt(fragmentBytes, traf, view);

        const trexDef = trexDefaults.get(trackId) || { duration: 0, size: 0, flags: 0 };
        let tfhdPos = tfhd.dataStart + 8;

        let baseDataOffset = moof.start;
        if (tfhdFlags & 0x000001) tfhdPos += 8;
        if (tfhdFlags & 0x000002) tfhdPos += 4;
        let defaultDuration = trexDef.duration;
        if (tfhdFlags & 0x000008) {
          defaultDuration = view.getUint32(tfhdPos, false);
          tfhdPos += 4;
        }
        let defaultSize = trexDef.size;
        if (tfhdFlags & 0x000010) {
          defaultSize = view.getUint32(tfhdPos, false);
          tfhdPos += 4;
        }
        let defaultFlags = trexDef.flags;
        if (tfhdFlags & 0x000020) {
          defaultFlags = view.getUint32(tfhdPos, false);
          tfhdPos += 4;
        }

        const trunBoxes = iterBoxes(fragmentBytes, traf.dataStart, traf.end).filter(
          (b) => b.type === 'trun'
        );

        let tfdtAppliedToTraf = false;

        for (const trun of trunBoxes) {
          if (trun.dataStart + 8 > trun.end) continue;

          const trunFlags =
            (fragmentBytes[trun.dataStart + 1] << 16) |
            (fragmentBytes[trun.dataStart + 2] << 8) |
            fragmentBytes[trun.dataStart + 3];
          const sampleCount = view.getUint32(trun.dataStart + 4, false);
          if (sampleCount === 0) continue;

          let trunPos = trun.dataStart + 8;
          let dataOffset = null;
          if (trunFlags & 0x000001) {
            dataOffset = view.getInt32(trunPos, false);
            trunPos += 4;
          }

          let firstSampleFlags = null;
          if (trunFlags & 0x000004) {
            firstSampleFlags = view.getUint32(trunPos, false);
            trunPos += 4;
          }

          const hasDuration = Boolean(trunFlags & 0x000100);
          const hasSize = Boolean(trunFlags & 0x000200);
          const hasFlags = Boolean(trunFlags & 0x000400);
          const hasCto = Boolean(trunFlags & 0x000800);

          const sampleStartOffset =
            dataOffset !== null ? baseDataOffset + dataOffset : implicitMdatCursor;
          if (sampleStartOffset < 0 || sampleStartOffset >= fragmentBytes.byteLength) {
            continue;
          }

          // Parse trun sample metadata first so we can reconcile tfdt (e.g. skip overlapping audio
          // or mux.js GOP-fusion duplicate video frames)
          const parsedSamples = new Array(sampleCount);
          let totalTrunPayloadBytes = 0;

          for (let s = 0; s < sampleCount; s++) {
            let duration = defaultDuration;
            let size = defaultSize;
            let flags = s === 0 && firstSampleFlags !== null ? firstSampleFlags : defaultFlags;
            let cto = 0;

            if (hasDuration) {
              duration = view.getUint32(trunPos, false);
              trunPos += 4;
            }
            if (hasSize) {
              size = view.getUint32(trunPos, false);
              trunPos += 4;
            }
            if (hasFlags) {
              flags = view.getUint32(trunPos, false);
              trunPos += 4;
            }
            if (hasCto) {
              cto = view.getInt32(trunPos, false);
              trunPos += 4;
            }

            parsedSamples[s] = { duration, size, flags, cto };
            totalTrunPayloadBytes += size;
          }

          // Strip mux.js GOP-fusion duplicate leading video frames when present
          let skipLeadingSamples = 0;
          let effectiveRawTfdt = rawTfdt;
          if (
            !tfdtAppliedToTraf &&
            track.handlerType === 'vide' &&
            track.sampleCount > 0 &&
            prependedVideoTicks > 0 &&
            sampleCount > 1
          ) {
            let skippedDur = 0;
            while (
              skipLeadingSamples < sampleCount - 1 &&
              skippedDur + parsedSamples[skipLeadingSamples].duration <= prependedVideoTicks + 90
            ) {
              skippedDur += parsedSamples[skipLeadingSamples].duration;
              skipLeadingSamples++;
            }
            if (skippedDur > 0 && effectiveRawTfdt !== null) {
              effectiveRawTfdt += skippedDur;
              syncStats.videoAdjustments++;
            }
          }

          // Reconcile tfdt timeline alignment once per traf
          let pendingNegVideoTicks = 0;

          if (!tfdtAppliedToTraf && effectiveRawTfdt !== null) {
            tfdtAppliedToTraf = true;
            const epochOffsetTicks = Math.round(epochBaseSec * track.timescale);

            if (track.epochGeneration !== epochGeneration) {
              track.epochGeneration = epochGeneration;
              track.epochShiftTicks = 0;
            }

            const targetStartTicks = epochOffsetTicks + effectiveRawTfdt + track.epochShiftTicks;

            if (track.firstStartTicks === null) {
              track.firstStartTicks = targetStartTicks;
              track.firstStartSec = targetStartTicks / track.timescale;
            } else if (track.sampleCount > 0) {
              const currentEndTicks = track.firstStartTicks + track.totalDuration;
              let driftTicks = targetStartTicks - currentEndTicks;
              const driftSec = driftTicks / track.timescale;

              // Detect unmarked timestamp reset / large jump (e.g. missing #EXT-X-DISCONTINUITY)
              if (driftSec < -2.0 || driftSec > 30.0) {
                track.epochShiftTicks -= driftTicks;
                driftTicks = 0;
              }

              if (driftTicks !== 0) {
                if (track.handlerType === 'vide') {
                  pendingNegVideoTicks = adjustLastSampleDuration(track, driftTicks);
                } else if (track.handlerType === 'soun') {
                  const frameDur = parsedSamples[0]?.duration || 1024;
                  if (driftTicks >= frameDur && track.isAac) {
                    const missingFrames = Math.floor(driftTicks / frameDur);
                    insertSilentAacFrames(track, missingFrames, frameDur);
                  } else if (driftTicks <= -frameDur) {
                    const overlapFrames = Math.min(
                      sampleCount - 1,
                      Math.floor(-driftTicks / frameDur)
                    );
                    if (overlapFrames > 0) {
                      skipLeadingSamples = overlapFrames;
                      syncStats.audioOverlapFramesSkipped += overlapFrames;
                    }
                  }
                }
              }
            }
          }

          // Compute payload slice range (skipping any trimmed leading overlapping audio bytes)
          let skippedBytes = 0;
          for (let s = 0; s < skipLeadingSamples; s++) {
            skippedBytes += parsedSamples[s].size;
          }

          const keptCount = sampleCount - skipLeadingSamples;
          const keptPayloadBytes = totalTrunPayloadBytes - skippedBytes;
          const sliceStart = sampleStartOffset + skippedBytes;
          const sliceEnd = Math.min(fragmentBytes.byteLength, sliceStart + keptPayloadBytes);
          const actualLen = sliceEnd - sliceStart;

          if (keptCount > 0 && actualLen > 0) {
            track.chunkOffsetsInMdat.push(mdatPayloadSize);
            track.chunkSampleCounts.push(keptCount);

            for (let s = skipLeadingSamples; s < sampleCount; s++) {
              const sp = parsedSamples[s];
              let dur = sp.duration;
              if (pendingNegVideoTicks < 0 && dur > 1) {
                const shrink = Math.min(dur - 1, -pendingNegVideoTicks);
                dur -= shrink;
                pendingNegVideoTicks += shrink;
              }

              track.sampleCount++;
              track.sampleSizes.push(sp.size);
              recordSampleTiming(track, dur, sp.cto);

              if (track.handlerType === 'vide') {
                const isNonSync = ((sp.flags >>> 16) & 1) === 1;
                if (!isNonSync) {
                  track.syncSamples.push(track.sampleCount);
                }
              }
            }

            const payloadCopy = new Uint8Array(actualLen);
            payloadCopy.set(fragmentBytes.subarray(sliceStart, sliceEnd));
            appendMdatSlice(payloadCopy);
          }

          if (dataOffset === null && implicitMdatCursor >= 0) {
            implicitMdatCursor += totalTrunPayloadBytes;
          }
        }
      }
    }
  }

  function buildMoovBox(activeTracks, mdatDataAbsOffset, useCo64) {
    let minStartSec = Infinity;
    for (const track of activeTracks) {
      const startSec = track.firstStartSec ?? 0;
      if (startSec < minStartSec) minStartSec = startSec;
    }
    if (!Number.isFinite(minStartSec)) minStartSec = 0;

    let maxMovieDurationMs = 0;
    const trackTimings = activeTracks.map((track) => {
      const startSec = track.firstStartSec ?? 0;
      const delayMs = Math.max(0, Math.round((startSec - minStartSec) * MOVIE_TIMESCALE));
      const mediaDurMs = Math.round((track.totalDuration / track.timescale) * MOVIE_TIMESCALE);
      const totalTrackMs = delayMs + mediaDurMs;
      if (totalTrackMs > maxMovieDurationMs) maxMovieDurationMs = totalTrackMs;
      return { delayMs, mediaDurMs, totalTrackMs };
    });

    const mvhdBox = buildMvhdBox(maxMovieDurationMs, activeTracks.length + 1);
    const trakBoxes = [];

    for (let idx = 0; idx < activeTracks.length; idx++) {
      const track = activeTracks[idx];
      const { delayMs, mediaDurMs, totalTrackMs } = trackTimings[idx];
      const normalizedTrack = { ...track, trackId: idx + 1 };

      const stblChildren = [track.stsdBox, buildSttsBox(track.sttsRuns)];

      if (
        track.handlerType === 'vide' &&
        track.syncSamples.length > 0 &&
        track.syncSamples.length < track.sampleCount
      ) {
        stblChildren.push(buildStssBox(track.syncSamples));
      }

      if (track.hasNonZeroCto && track.cttsRuns.length > 0) {
        stblChildren.push(buildCttsBox(track.cttsRuns, track.hasNegativeCto));
      }

      stblChildren.push(
        buildStscBox(track.chunkSampleCounts),
        buildStszBox(track.sampleSizes),
        buildChunkOffsetBox(track.chunkOffsetsInMdat, mdatDataAbsOffset, useCo64)
      );

      const stblBox = makeBox('stbl', ...stblChildren);
      const minfBox = makeBox('minf', track.mediaHeaderBox, track.dinfBox, stblBox);
      const mdiaBox = makeBox('mdia', buildMdhdBox(track), track.hdlrBox, minfBox);

      const trakChildren = [buildTkhdBox(normalizedTrack, totalTrackMs)];
      if (delayMs >= 10) {
        trakChildren.push(buildEdtsBox(delayMs, mediaDurMs));
      }
      trakChildren.push(mdiaBox);

      trakBoxes.push(makeBox('trak', ...trakChildren));
    }

    return makeBox('moov', mvhdBox, ...trakBoxes);
  }

  function buildMdatHeader(payloadSize) {
    if (payloadSize + 8 <= UINT32_MAX) {
      const header = new Uint8Array(8);
      const view = new DataView(header.buffer);
      view.setUint32(0, (payloadSize + 8) >>> 0, false);
      header[4] = 0x6d;
      header[5] = 0x64;
      header[6] = 0x61;
      header[7] = 0x74;
      return header;
    }

    const header = new Uint8Array(16);
    const view = new DataView(header.buffer);
    view.setUint32(0, 1, false);
    header[4] = 0x6d;
    header[5] = 0x64;
    header[6] = 0x61;
    header[7] = 0x74;
    writeUint64(view, 8, payloadSize + 16);
    return header;
  }

  return {
    feedInitSegment: parseInitSegment,
    feedFragment,
    beginDiscontinuity,
    getMaxTimelineSec,

    hasSamples() {
      for (const track of tracksByHandler.values()) {
        if (track.sampleCount > 0) return true;
      }
      return false;
    },

    finish() {
      if (disposed) throw new Error('Standard MP4 builder 已被释放。');

      flushMdatChunks(true);

      const activeTracks = Array.from(tracksByHandler.values())
        .filter((t) => t.sampleCount > 0)
        .sort((a, b) => {
          if (a.handlerType !== b.handlerType) {
            return a.handlerType === 'vide' ? -1 : 1;
          }
          return a.trackId - b.trackId;
        });

      if (activeTracks.length === 0 || mdatPayloadSize === 0) {
        this.dispose();
        throw new Error('未能从媒体分片中提取有效的音视频帧数据。');
      }

      const ftypBox = buildFtypBox();
      const mdatHeader = buildMdatHeader(mdatPayloadSize);

      let useCo64 = mdatPayloadSize > UINT32_MAX - 1024 * 1024;
      let moovMeasure = buildMoovBox(activeTracks, 0, useCo64);
      let mdatDataAbsOffset = ftypBox.byteLength + moovMeasure.byteLength + mdatHeader.byteLength;

      if (!useCo64 && mdatDataAbsOffset + mdatPayloadSize > UINT32_MAX) {
        useCo64 = true;
        moovMeasure = buildMoovBox(activeTracks, 0, true);
        mdatDataAbsOffset = ftypBox.byteLength + moovMeasure.byteLength + mdatHeader.byteLength;
      }

      const moovBox = buildMoovBox(activeTracks, mdatDataAbsOffset, useCo64);
      const headerTotalBytes = ftypBox.byteLength + moovBox.byteLength + mdatHeader.byteLength;
      const totalBytes = headerTotalBytes + mdatPayloadSize;

      const finalParts = [ftypBox, moovBox, mdatHeader, ...mdatParts];

      mdatParts = [];
      pendingMdatChunks = [];
      tracks.clear();
      tracksByHandler.clear();
      trexDefaults.clear();
      disposed = true;

      const blob =
        typeof Blob === 'function' ? new Blob(finalParts, { type: 'video/mp4' }) : null;

      return {
        blob,
        parts: finalParts,
        totalBytes,
        trackCount: activeTracks.length,
        syncStats: { ...syncStats },
      };
    },

    dispose() {
      disposed = true;
      mdatParts = [];
      pendingMdatChunks = [];
      pendingMdatBytes = 0;
      tracks.clear();
      tracksByHandler.clear();
      trexDefaults.clear();
    },
  };
}
