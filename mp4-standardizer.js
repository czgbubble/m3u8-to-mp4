/**
 * Pure JavaScript streaming fMP4 -> Standard Non-Fragmented MP4 (faststart) converter.
 *
 * Converts fragmented MP4 (ftyp + moov[mvex] + moof/mdat...) emitted by mux.js or
 * fMP4 HLS streams into a standard single-mdat MP4 (ftyp + moov[stbl] + mdat) with
 * complete stts/stss/ctts/stsc/stsz/stco tables and valid durations so iOS Photos
 * ("Save Video"), QuickTime, Safari, and all desktop/mobile players accept it natively.
 */

const DEFAULT_BLOB_BATCH_BYTES = 4 * 1024 * 1024;
const MOVIE_TIMESCALE = 1000;
const UINT32_MAX = 0xffffffff;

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
          // ISO/IEC 14496-15: reserved(3 bits = '111') + numOfSequenceParameterSets(5 bits)
          stsd[avcC.dataStart + 4] = 0xfc | (stsd[avcC.dataStart + 4] & 0x03);
          stsd[avcC.dataStart + 5] = 0xe0 | (stsd[avcC.dataStart + 5] & 0x1f);
        }
      }
    }
  }
  return stsd;
}

function buildFtypBox() {
  const payload = new Uint8Array(24);
  const writeStr = (off, s) => {
    for (let i = 0; i < 4; i++) payload[off + i] = s.charCodeAt(i);
  };
  writeStr(0, 'isom');
  // minor_version = 512 (0x00000200), standard FFmpeg/ISOBMFF MP4
  payload[6] = 0x02;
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
    view.setUint32(0, 0, false); // creation_time
    view.setUint32(4, 0, false); // modification_time
    view.setUint32(8, MOVIE_TIMESCALE, false);
    view.setUint32(12, Math.max(0, Math.round(movieDurationMs)) >>> 0, false);
    view.setUint32(16, 0x00010000, false); // rate 1.0
    view.setUint16(20, 0x0100, false); // volume 1.0
    // unity matrix at offset 32..67
    view.setUint32(32, 0x00010000, false);
    view.setUint32(48, 0x00010000, false);
    view.setUint32(64, 0x40000000, false);
    // next_track_ID at offset 92..95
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

function buildTkhdBox(track, movieDurationMs) {
  const isAudio = track.handlerType === 'soun';
  const useV1 = movieDurationMs > UINT32_MAX;
  const flags = 0x000003; // Track_enabled | Track_in_movie

  if (!useV1) {
    const payload = new Uint8Array(80);
    const view = new DataView(payload.buffer);
    view.setUint32(0, 0, false); // creation_time
    view.setUint32(4, 0, false); // modification_time
    view.setUint32(8, track.trackId >>> 0, false);
    view.setUint32(12, 0, false); // reserved
    view.setUint32(16, Math.max(0, Math.round(movieDurationMs)) >>> 0, false);
    // reserved 8 bytes [20..27]
    view.setUint16(28, 0, false); // layer
    view.setUint16(30, isAudio ? 1 : 0, false); // alternate_group
    view.setUint16(32, isAudio ? 0x0100 : 0x0000, false); // volume
    view.setUint16(34, 0, false); // reserved
    payload.set(track.matrix, 36); // 36 bytes [36..71]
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
  writeUint64(view, 24, Math.max(0, Math.round(movieDurationMs)));
  view.setUint16(40, 0, false);
  view.setUint16(42, isAudio ? 1 : 0, false);
  view.setUint16(44, isAudio ? 0x0100 : 0x0000, false);
  view.setUint16(46, 0, false);
  payload.set(track.matrix, 48);
  view.setUint32(84, isAudio ? 0 : track.widthFixed >>> 0, false);
  view.setUint32(88, isAudio ? 0 : track.heightFixed >>> 0, false);
  return makeFullBox('tkhd', 1, flags, payload);
}

function buildMdhdBox(track) {
  const useV1 = track.totalDuration > UINT32_MAX;
  if (!useV1) {
    const payload = new Uint8Array(20);
    const view = new DataView(payload.buffer);
    view.setUint32(0, 0, false); // creation_time
    view.setUint32(4, 0, false); // modification_time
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
    view.setUint32(off + 8, 1, false); // sample_description_index
    off += 12;
  }
  return makeFullBox('stsc', 0, 0, payload);
}

function buildStszBox(sampleSizes) {
  const count = sampleSizes.length;
  const payload = new Uint8Array(8 + count * 4);
  const view = new DataView(payload.buffer);
  view.setUint32(0, 0, false); // variable sample size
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
 * Create a streaming fMP4 -> Standard MP4 (faststart) builder.
 * Feed the init segment once via `feedInitSegment()`, then feed each fMP4 media
 * fragment (`moof` + `mdat`) via `feedFragment()`, and finally call `finish()`.
 */
export function createStandardMp4Builder({
  blobBatchBytes = DEFAULT_BLOB_BATCH_BYTES,
  compactToBlobs = typeof Blob === 'function',
} = {}) {
  const tracks = new Map(); // trackId -> track state
  const trexDefaults = new Map(); // trackId -> { duration, size, flags }

  let initParsed = false;
  let mdatPayloadSize = 0;
  let pendingMdatChunks = [];
  let pendingMdatBytes = 0;
  let mdatParts = [];
  let disposed = false;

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

  function parseInitSegment(initBytes) {
    if (!initBytes || initBytes.byteLength < 16) return;
    const moov = findBox(initBytes, 0, initBytes.byteLength, 'moov');
    if (!moov) return;

    const view = new DataView(initBytes.buffer, initBytes.byteOffset, initBytes.byteLength);
    const moovChildren = iterBoxes(initBytes, moov.dataStart, moov.end);

    // Parse mvex -> trex defaults first
    const mvex = moovChildren.find((b) => b.type === 'mvex');
    if (mvex) {
      const trexBoxes = iterBoxes(initBytes, mvex.dataStart, mvex.end).filter(
        (b) => b.type === 'trex'
      );
      for (const trex of trexBoxes) {
        if (trex.dataStart + 24 <= trex.end) {
          const trackId = view.getUint32(trex.dataStart + 4, false);
          if (!trexDefaults.has(trackId)) {
            trexDefaults.set(trackId, {
              duration: view.getUint32(trex.dataStart + 12, false),
              size: view.getUint32(trex.dataStart + 16, false),
              flags: view.getUint32(trex.dataStart + 20, false),
            });
          }
        }
      }
    }

    // Parse each trak (skip already-registered trackIds)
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

      if (tracks.has(trackId)) continue;

      const mdhd = findBox(initBytes, mdia.dataStart, mdia.end, 'mdhd');
      const hdlr = findBox(initBytes, mdia.dataStart, mdia.end, 'hdlr');
      const minf = findBox(initBytes, mdia.dataStart, mdia.end, 'minf');
      if (!mdhd || !hdlr || !minf) continue;

      const mdhdVer = initBytes[mdhd.dataStart];
      const timescale =
        mdhdVer === 1
          ? view.getUint32(mdhd.dataStart + 20, false)
          : view.getUint32(mdhd.dataStart + 12, false);
      const language =
        mdhdVer === 1
          ? view.getUint16(mdhd.dataStart + 32, false)
          : view.getUint16(mdhd.dataStart + 20, false);

      const handlerType = readFourCC(initBytes, hdlr.dataStart + 8);
      if (handlerType !== 'vide' && handlerType !== 'soun') {
        continue;
      }

      const stbl = findBox(initBytes, minf.dataStart, minf.end, 'stbl');
      if (!stbl) continue;
      const stsd = findBox(initBytes, stbl.dataStart, stbl.end, 'stsd');
      if (!stsd) continue;

      const rawStsd = initBytes.subarray(stsd.start, stsd.end);
      const cleanStsd = sanitizeStsdBox(rawStsd);

      const rawHdlr = new Uint8Array(initBytes.subarray(hdlr.start, hdlr.end));
      const vmhdOrSmhd =
        findBox(initBytes, minf.dataStart, minf.end, handlerType === 'vide' ? 'vmhd' : 'smhd');
      const dinf = findBox(initBytes, minf.dataStart, minf.end, 'dinf');

      tracks.set(trackId, {
        trackId,
        handlerType,
        timescale: timescale || (handlerType === 'vide' ? 90000 : 48000),
        language: language || 0x55c4,
        matrix,
        widthFixed,
        heightFixed,
        hdlrBox: rawHdlr,
        mediaHeaderBox: vmhdOrSmhd
          ? new Uint8Array(initBytes.subarray(vmhdOrSmhd.start, vmhdOrSmhd.end))
          : buildDefaultMediaHeader(handlerType),
        dinfBox: dinf
          ? new Uint8Array(initBytes.subarray(dinf.start, dinf.end))
          : buildDefaultDinf(),
        stsdBox: cleanStsd,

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
      });
    }

    initParsed = tracks.size > 0;
  }

  function recordSampleTiming(track, duration, cto) {
    const dur = Math.max(0, duration | 0);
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

  function feedFragment(fragmentBytes) {
    if (disposed) throw new Error('Standard MP4 builder 已被释放。');
    if (!fragmentBytes || fragmentBytes.byteLength < 16) return;

    const topBoxes = iterBoxes(fragmentBytes, 0, fragmentBytes.byteLength);
    const view = new DataView(
      fragmentBytes.buffer,
      fragmentBytes.byteOffset,
      fragmentBytes.byteLength
    );

    // If an init moov happens to be bundled inside fragmentBytes, parse it once
    if (!initParsed) {
      const embeddedMoov = topBoxes.find((b) => b.type === 'moov');
      if (embeddedMoov) {
        parseInitSegment(fragmentBytes);
      }
    }

    for (let i = 0; i < topBoxes.length; i++) {
      const moof = topBoxes[i];
      if (moof.type !== 'moof') continue;

      // Find the mdat immediately following this moof (used as fallback when data_offset is absent)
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

        const trexDef = trexDefaults.get(trackId) || { duration: 0, size: 0, flags: 0 };
        let tfhdPos = tfhd.dataStart + 8;

        let baseDataOffset = moof.start;
        if (tfhdFlags & 0x000001) {
          // base-data-offset-present (rare in fMP4; relative to file, usually absent)
          tfhdPos += 8;
        }
        if (tfhdFlags & 0x000002) {
          tfhdPos += 4; // sample-description-index
        }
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

        for (const trun of trunBoxes) {
          if (trun.dataStart + 8 > trun.end) continue;

          const trunVer = fragmentBytes[trun.dataStart];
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

          // Record chunk metadata before appending samples
          track.chunkOffsetsInMdat.push(mdatPayloadSize);
          track.chunkSampleCounts.push(sampleCount);

          let trunPayloadBytes = 0;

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
              cto =
                trunVer === 1
                  ? view.getInt32(trunPos, false)
                  : view.getInt32(trunPos, false); // read signed to handle negative CTO safely
              trunPos += 4;
            }

            track.sampleCount++;
            track.sampleSizes.push(size);
            recordSampleTiming(track, duration, cto);

            if (track.handlerType === 'vide') {
              // ISO/IEC 14496-12: sample_is_non_sync_sample is bit 16 (0x00010000)
              const isNonSync = ((flags >>> 16) & 1) === 1;
              if (!isNonSync) {
                track.syncSamples.push(track.sampleCount);
              }
            }

            trunPayloadBytes += size;
          }

          const sliceEnd = Math.min(fragmentBytes.byteLength, sampleStartOffset + trunPayloadBytes);
          const actualLen = sliceEnd - sampleStartOffset;
          if (actualLen > 0) {
            // Copy ONLY the raw payload bytes so the fragment container + moof can be GC'd
            const payloadCopy = new Uint8Array(actualLen);
            payloadCopy.set(fragmentBytes.subarray(sampleStartOffset, sliceEnd));
            appendMdatSlice(payloadCopy);
            if (dataOffset === null && implicitMdatCursor >= 0) {
              implicitMdatCursor += actualLen;
            }
          }
        }
      }
    }
  }

  function buildMoovBox(activeTracks, mdatDataAbsOffset, useCo64) {
    let maxMovieDurationMs = 0;

    for (const track of activeTracks) {
      const durMs = Math.round((track.totalDuration / track.timescale) * MOVIE_TIMESCALE);
      if (durMs > maxMovieDurationMs) maxMovieDurationMs = durMs;
    }

    const mvhdBox = buildMvhdBox(maxMovieDurationMs, activeTracks.length + 1);
    const trakBoxes = [];

    for (let idx = 0; idx < activeTracks.length; idx++) {
      const track = activeTracks[idx];
      const normalizedTrack = { ...track, trackId: idx + 1 };
      const trackDurationMs = Math.round(
        (track.totalDuration / track.timescale) * MOVIE_TIMESCALE
      );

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
      const trakBox = makeBox('trak', buildTkhdBox(normalizedTrack, trackDurationMs), mdiaBox);
      trakBoxes.push(trakBox);
    }

    return makeBox('moov', mvhdBox, ...trakBoxes);
  }

  function buildMdatHeader(payloadSize) {
    if (payloadSize + 8 <= UINT32_MAX) {
      const header = new Uint8Array(8);
      const view = new DataView(header.buffer);
      view.setUint32(0, (payloadSize + 8) >>> 0, false);
      header[4] = 0x6d; // 'm'
      header[5] = 0x64; // 'd'
      header[6] = 0x61; // 'a'
      header[7] = 0x74; // 't'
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

    hasSamples() {
      for (const track of tracks.values()) {
        if (track.sampleCount > 0) return true;
      }
      return false;
    },

    finish() {
      if (disposed) throw new Error('Standard MP4 builder 已被释放。');

      flushMdatChunks(true);

      const activeTracks = Array.from(tracks.values())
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

      // Pass 1: measure moov size to compute exact faststart mdat absolute offset
      let useCo64 = mdatPayloadSize > UINT32_MAX - 1024 * 1024;
      let moovMeasure = buildMoovBox(activeTracks, 0, useCo64);
      let mdatDataAbsOffset = ftypBox.byteLength + moovMeasure.byteLength + mdatHeader.byteLength;

      if (!useCo64 && mdatDataAbsOffset + mdatPayloadSize > UINT32_MAX) {
        useCo64 = true;
        moovMeasure = buildMoovBox(activeTracks, 0, true);
        mdatDataAbsOffset = ftypBox.byteLength + moovMeasure.byteLength + mdatHeader.byteLength;
      }

      // Pass 2: build final moov with exact stco/co64 absolute file offsets
      const moovBox = buildMoovBox(activeTracks, mdatDataAbsOffset, useCo64);
      const headerTotalBytes = ftypBox.byteLength + moovBox.byteLength + mdatHeader.byteLength;
      const totalBytes = headerTotalBytes + mdatPayloadSize;

      const finalParts = [ftypBox, moovBox, mdatHeader, ...mdatParts];

      // Release internal references immediately
      mdatParts = [];
      pendingMdatChunks = [];
      tracks.clear();
      trexDefaults.clear();
      disposed = true;

      const blob =
        typeof Blob === 'function' ? new Blob(finalParts, { type: 'video/mp4' }) : null;

      return {
        blob,
        parts: finalParts,
        totalBytes,
        trackCount: activeTracks.length,
      };
    },

    dispose() {
      disposed = true;
      mdatParts = [];
      pendingMdatChunks = [];
      pendingMdatBytes = 0;
      tracks.clear();
      trexDefaults.clear();
    },
  };
}
