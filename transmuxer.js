/**
 * Client-side HLS segment transmuxer powered by mux.js + standard non-fragmented MP4 builder.
 * Converts MPEG-TS (.ts) / ADTS AAC and fMP4 (.m4s) HLS segments directly into a
 * standard faststart MP4 (ftyp + moov + mdat) compatible with iOS Photos ("Save Video"),
 * QuickTime, Safari, and desktop/mobile players, while keeping peak RAM minimal.
 */

import { createStandardMp4Builder } from './mp4-standardizer.js?v=1.6.0';

const DEFAULT_BLOB_BATCH_BYTES = 4 * 1024 * 1024;
const TS_PACKET_SIZE = 188;
const PTS_CLOCK = 90000;
const PTS_MOD = 8589934592; // 2^33
const HALF_PTS_MOD = PTS_MOD / 2;

/**
 * Inspect initial bytes of a segment to detect ISO BMFF (fMP4/MP4) boxes.
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function isIsoBmff(bytes) {
  if (!bytes || bytes.byteLength < 8) return false;
  const boxType = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  return boxType === 'ftyp' || boxType === 'styp' || boxType === 'moof' || boxType === 'moov';
}

/**
 * Check whether an init segment buffer contains a `moov` box.
 * @param {Uint8Array | null} bytes
 * @returns {boolean}
 */
function hasMoovBox(bytes) {
  if (!bytes || bytes.byteLength < 16) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  while (pos + 8 <= bytes.byteLength) {
    let size = view.getUint32(pos, false);
    const type = String.fromCharCode(
      bytes[pos + 4],
      bytes[pos + 5],
      bytes[pos + 6],
      bytes[pos + 7]
    );
    if (type === 'moov') return true;
    if (size === 0) break;
    if (size === 1) {
      if (pos + 16 > bytes.byteLength) break;
      size = view.getUint32(pos + 8, false) * 0x100000000 + view.getUint32(pos + 12, false);
    }
    if (size < 8) break;
    pos += size;
  }
  return false;
}

/**
 * Check if bytes look like MPEG-TS packets (sync byte 0x47 at byte 0 and 188).
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function isMpegTs(bytes) {
  if (!bytes || bytes.byteLength < TS_PACKET_SIZE) return false;
  if (bytes[0] === 0x47 && (bytes.byteLength < TS_PACKET_SIZE + 1 || bytes[TS_PACKET_SIZE] === 0x47)) {
    return true;
  }
  const scanLimit = Math.min(bytes.byteLength - (TS_PACKET_SIZE + 1), 1024);
  for (let i = 0; i <= scanLimit; i++) {
    if (bytes[i] === 0x47 && bytes[i + TS_PACKET_SIZE] === 0x47) {
      return true;
    }
  }
  return false;
}

/**
 * Peek the earliest PES PTS (in 90 kHz ticks) from an MPEG-TS segment without full demuxing.
 * Prefers the first video PES (0xe0..0xef) within the opening packets, falling back to audio (0xc0..0xdf).
 * Used to detect unmarked timestamp resets/jumps before feeding into mux.js.
 * @param {Uint8Array} bytes
 * @returns {number | null}
 */
export function peekFirstTsPts(bytes) {
  if (!bytes || bytes.byteLength < TS_PACKET_SIZE) return null;

  let start = 0;
  if (bytes[0] !== 0x47) {
    const scanLimit = Math.min(bytes.byteLength - (TS_PACKET_SIZE + 1), 1024);
    let found = -1;
    for (let i = 0; i <= scanLimit; i++) {
      if (bytes[i] === 0x47 && bytes[i + TS_PACKET_SIZE] === 0x47) {
        found = i;
        break;
      }
    }
    if (found < 0) return null;
    start = found;
  }

  let fallbackAudioPts = null;
  const maxPackets = 256;
  let scanned = 0;

  for (let off = start; off + TS_PACKET_SIZE <= bytes.byteLength && scanned < maxPackets; off += TS_PACKET_SIZE) {
    scanned++;
    if (bytes[off] !== 0x47) continue;

    const pusi = (bytes[off + 1] & 0x40) !== 0;
    if (!pusi) continue;

    const afc = (bytes[off + 3] & 0x30) >>> 4;
    if ((afc & 0x01) === 0) continue; // no payload

    let payloadOff = off + 4;
    if ((afc & 0x02) !== 0) {
      const afLen = bytes[payloadOff];
      payloadOff += 1 + afLen;
    }

    const pktEnd = off + TS_PACKET_SIZE;
    if (payloadOff + 14 > pktEnd) continue;

    // PES start code prefix 0x00 0x00 0x01
    if (bytes[payloadOff] !== 0x00 || bytes[payloadOff + 1] !== 0x00 || bytes[payloadOff + 2] !== 0x01) {
      continue;
    }

    const streamId = bytes[payloadOff + 3];
    const isVideo = streamId >= 0xe0 && streamId <= 0xef;
    const isAudio = streamId >= 0xc0 && streamId <= 0xdf;
    if (!isVideo && !isAudio) continue;

    // PTS_DTS_flags in byte +7: bit 7 set means PTS is present
    const ptsDtsFlags = bytes[payloadOff + 7] & 0xc0;
    if ((ptsDtsFlags & 0x80) === 0) continue;

    const p = payloadOff + 9;
    const pts =
      (bytes[p] & 0x0e) * 536870912 + // (bits 32..30) * 2^30
      bytes[p + 1] * 4194304 + // (bits 29..22) * 2^22
      (bytes[p + 2] & 0xfe) * 16384 + // (bits 21..15) * 2^15
      bytes[p + 3] * 128 + // (bits 14..7) * 2^7
      ((bytes[p + 4] & 0xfe) >>> 1); // (bits 6..0)

    if (isVideo) {
      return pts;
    }
    if (fallbackAudioPts === null) {
      fallbackAudioPts = pts;
    }
  }

  return fallbackAudioPts;
}

/**
 * Resolve the mux.js Transmuxer constructor from either mux-mp4.min.js or full mux.min.js.
 * @param {any} muxLib
 */
function resolveTransmuxerCtor(muxLib) {
  const lib = muxLib || (typeof globalThis !== 'undefined' ? globalThis.muxjs : null);
  if (!lib) {
    throw new Error('mux.js 未加载，请刷新页面后重试。');
  }
  if (typeof lib.Transmuxer === 'function') {
    return lib.Transmuxer;
  }
  if (lib.mp4 && typeof lib.mp4.Transmuxer === 'function') {
    return lib.mp4.Transmuxer;
  }
  throw new Error('无法找到 mux.js Transmuxer 构造函数。');
}

/**
 * Create a streaming incremental transmuxer that consumes one segment at a time,
 * converts it into standard non-fragmented MP4 (compatible with iOS Photos), preserves
 * exact A/V sync via tfdt reconciliation + discontinuity resets, and periodically
 * compacts payload chunks into Blobs to minimize JS heap pressure.
 */
export function createStreamingTransmuxer({
  initMapData = null,
  isFmp4 = false,
  muxLib = null,
  onLog = null,
  blobBatchBytes = DEFAULT_BLOB_BATCH_BYTES,
  compactToBlobs = typeof Blob === 'function',
} = {}) {
  let mode = null; // 'muxjs-standard-mp4' | 'fmp4-standard-mp4' | 'fmp4-passthrough'
  let TransmuxerCtor = null;
  let transmuxer = null;
  let mp4Builder = null;
  let pendingInitMap = initMapData;
  let lastLoggedTrackKey = '';
  let prevSegPts = null;
  let pendingPrependedVideoTicks = 0;

  // Fallback passthrough state (only used if raw fMP4 lacks a moov init box)
  let pendingChunks = [];
  let pendingBytes = 0;
  let outputParts = [];
  let totalBytes = 0;
  let disposed = false;

  const trackInfo = { hasVideo: false, hasAudio: false };

  function flushPassthroughToBlob(force = false) {
    if (!compactToBlobs || pendingChunks.length === 0) return;
    if (!force && pendingBytes < blobBatchBytes) return;
    outputParts.push(new Blob(pendingChunks, { type: 'video/mp4' }));
    pendingChunks = [];
    pendingBytes = 0;
  }

  function appendPassthroughChunk(chunk) {
    if (!chunk || chunk.byteLength === 0) return;
    totalBytes += chunk.byteLength;
    if (compactToBlobs) {
      pendingChunks.push(chunk);
      pendingBytes += chunk.byteLength;
      if (pendingBytes >= blobBatchBytes) {
        flushPassthroughToBlob(true);
      }
    } else {
      outputParts.push(chunk);
    }
  }

  function createMuxjsPipeline() {
    pendingPrependedVideoTicks = 0;
    // remux: false emits video and audio tracks independently so segments missing
    // audio packets (despite PMT declaration) are never silently dropped;
    // mp4Builder merges all emitted tracks into one standard MP4 cleanly.
    const t = new TransmuxerCtor({
      remux: false,
      keepOriginalTimestamps: false,
    });

    t.on('trackinfo', (info) => {
      if (info) {
        trackInfo.hasVideo = Boolean(info.hasVideo);
        trackInfo.hasAudio = Boolean(info.hasAudio);
        const key = `${trackInfo.hasVideo}-${trackInfo.hasAudio}`;
        if (onLog && key !== lastLoggedTrackKey) {
          lastLoggedTrackKey = key;
          const tracks = [];
          if (trackInfo.hasVideo) tracks.push('视频(H.264)');
          if (trackInfo.hasAudio) tracks.push('音频(AAC)');
          onLog(`识别到媒体轨道：${tracks.join(' + ') || '未知'}`);
        }
      }
    });

    t.on('videoSegmentTimingInfo', (info) => {
      pendingPrependedVideoTicks = info?.prependedContentDuration || 0;
    });

    t.on('data', (segment) => {
      if (!mp4Builder) return;
      if (segment.initSegment && segment.initSegment.byteLength > 0) {
        mp4Builder.feedInitSegment(segment.initSegment);
      }
      if (segment.data && segment.data.byteLength > 0) {
        const isVideo = segment.type === 'video' || segment.type === 'combined';
        const prependedVideoTicks = isVideo ? pendingPrependedVideoTicks : 0;
        if (isVideo) {
          pendingPrependedVideoTicks = 0;
        }
        mp4Builder.feedFragment(segment.data, { prependedVideoTicks });
      }
    });

    return t;
  }

  function initMode(firstSegment) {
    const looksLikeFmp4 =
      Boolean(pendingInitMap) ||
      (isFmp4 && isIsoBmff(firstSegment)) ||
      (!isMpegTs(firstSegment) && isIsoBmff(firstSegment));

    if (looksLikeFmp4) {
      trackInfo.hasVideo = true;
      trackInfo.hasAudio = true;

      if (hasMoovBox(pendingInitMap) || hasMoovBox(firstSegment)) {
        mode = 'fmp4-standard-mp4';
        if (onLog) onLog('检测到 fMP4 分片流，启用流式转标准 MP4（含音画同步校准）...');
        mp4Builder = createStandardMp4Builder({ blobBatchBytes, compactToBlobs });
        if (pendingInitMap && pendingInitMap.byteLength > 0) {
          mp4Builder.feedInitSegment(pendingInitMap);
        }
        pendingInitMap = null;
        return;
      }

      mode = 'fmp4-passthrough';
      if (onLog) onLog('检测到 fMP4 分片格式，执行流式无损合并...');
      if (pendingInitMap && pendingInitMap.byteLength > 0) {
        appendPassthroughChunk(pendingInitMap);
      }
      pendingInitMap = null;
      return;
    }

    mode = 'muxjs-standard-mp4';
    TransmuxerCtor = resolveTransmuxerCtor(muxLib);
    if (onLog) onLog('启用 mux.js 边下边封装 → 标准 MP4 模式（含音画同步校准）...');

    mp4Builder = createStandardMp4Builder({ blobBatchBytes, compactToBlobs });
    transmuxer = createMuxjsPipeline();
  }

  return {
    pushSegment(segment, { discontinuity = false } = {}) {
      if (disposed) {
        throw new Error('Transmuxer 已被释放。');
      }
      if (!segment || segment.byteLength === 0) return;

      if (!mode) {
        initMode(segment);
      }

      if (mode === 'fmp4-passthrough') {
        appendPassthroughChunk(segment);
      } else if (mode === 'fmp4-standard-mp4') {
        if (discontinuity && mp4Builder.hasSamples()) {
          mp4Builder.beginDiscontinuity();
          if (onLog) onLog('检测到 #EXT-X-DISCONTINUITY 断点，已自动衔接时间轴以保持音画同步。');
        }
        mp4Builder.feedFragment(segment);
      } else {
        const segPts = peekFirstTsPts(segment);
        let unmarkedJump = false;

        if (!discontinuity && prevSegPts !== null && segPts !== null) {
          let delta = segPts - prevSegPts;
          if (delta < -HALF_PTS_MOD) delta += PTS_MOD;
          else if (delta > HALF_PTS_MOD) delta -= PTS_MOD;

          // Backward jump > 2s (excluding 33-bit wrap) or forward jump > 60s indicates an unmarked discontinuity
          if (delta < -2 * PTS_CLOCK || delta > 60 * PTS_CLOCK) {
            unmarkedJump = true;
          }
        }

        if ((discontinuity || unmarkedJump) && mp4Builder.hasSamples()) {
          mp4Builder.beginDiscontinuity();
          transmuxer = createMuxjsPipeline();
          if (onLog) {
            const reason = discontinuity
              ? '#EXT-X-DISCONTINUITY 断点'
              : '分片时间戳跳变（未标记断点）';
            onLog(`检测到 ${reason}，已重置封装时间轴以保持音画同步。`);
          }
        }

        if (segPts !== null) {
          prevSegPts = segPts;
        }

        transmuxer.push(segment);
        transmuxer.flush();
      }
    },

    finish() {
      if (disposed) {
        throw new Error('Transmuxer 已被释放。');
      }

      transmuxer = null;
      pendingInitMap = null;

      if (mode === 'muxjs-standard-mp4' || mode === 'fmp4-standard-mp4') {
        const builder = mp4Builder;
        mp4Builder = null;
        disposed = true;

        if (!builder || !builder.hasSamples()) {
          if (builder) builder.dispose();
          throw new Error(
            'mux.js 未能输出有效的 MP4 数据。可能原因：视频编码不是 H.264（例如 H.265/HEVC），或音频不是 AAC，或分片数据损坏。'
          );
        }

        const res = builder.finish();
        return {
          blob: res.blob,
          parts: res.parts,
          totalBytes: res.totalBytes,
          mode,
          trackInfo,
          syncStats: res.syncStats,
        };
      }

      flushPassthroughToBlob(true);
      pendingChunks = [];
      pendingBytes = 0;

      if (totalBytes === 0) {
        outputParts = [];
        throw new Error('未能输出有效的 MP4 数据。');
      }

      const parts = outputParts;
      outputParts = [];
      disposed = true;

      const blob =
        typeof Blob === 'function' ? new Blob(parts, { type: 'video/mp4' }) : null;

      return {
        blob,
        parts,
        totalBytes,
        mode,
        trackInfo,
        syncStats: null,
      };
    },

    dispose() {
      disposed = true;
      transmuxer = null;
      if (mp4Builder) {
        mp4Builder.dispose();
        mp4Builder = null;
      }
      pendingInitMap = null;
      pendingChunks = [];
      pendingBytes = 0;
      outputParts = [];
    },
  };
}

/**
 * Batch helper: transmux an ordered list of segment Uint8Arrays into MP4 parts.
 */
export async function transmuxToMp4Parts({
  segments,
  initMapData = null,
  isFmp4 = false,
  muxLib = null,
  signal = null,
  onProgress = null,
  onLog = null,
}) {
  if (!segments || segments.length === 0) {
    throw new Error('没有可封装的分片数据。');
  }

  const streamer = createStreamingTransmuxer({
    initMapData,
    isFmp4,
    muxLib,
    onLog,
    compactToBlobs: false,
  });

  try {
    for (let i = 0; i < segments.length; i++) {
      if (signal?.aborted) {
        throw new DOMException('用户取消了操作', 'AbortError');
      }

      const seg = segments[i];
      if (seg && seg.byteLength > 0) {
        streamer.pushSegment(seg);
      }

      if (onProgress) {
        onProgress(i + 1, segments.length);
      }

      if (i % 8 === 7) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }

    return streamer.finish();
  } catch (err) {
    streamer.dispose();
    throw err;
  }
}
