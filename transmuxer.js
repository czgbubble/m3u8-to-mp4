/**
 * Client-side HLS segment transmuxer powered by mux.js + standard non-fragmented MP4 builder.
 * Converts MPEG-TS (.ts) / ADTS AAC and fMP4 (.m4s) HLS segments directly into a
 * standard faststart MP4 (ftyp + moov + mdat) compatible with iOS Photos ("Save Video"),
 * QuickTime, Safari, and desktop/mobile players, while keeping peak RAM minimal.
 */

import { createStandardMp4Builder } from './mp4-standardizer.js?v=1.3.0';

const DEFAULT_BLOB_BATCH_BYTES = 4 * 1024 * 1024;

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
  if (!bytes || bytes.byteLength < 188) return false;
  if (bytes[0] === 0x47 && (bytes.byteLength < 189 || bytes[188] === 0x47)) {
    return true;
  }
  const scanLimit = Math.min(bytes.byteLength - 189, 1024);
  for (let i = 0; i <= scanLimit; i++) {
    if (bytes[i] === 0x47 && bytes[i + 188] === 0x47) {
      return true;
    }
  }
  return false;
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
 * converts it into standard non-fragmented MP4 (compatible with iOS Photos), and
 * periodically compacts payload chunks into Blobs to minimize JS heap pressure.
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
  let transmuxer = null;
  let mp4Builder = null;
  let pendingInitMap = initMapData;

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
        if (onLog) onLog('检测到 fMP4 分片流，启用流式转标准 MP4（兼容 iOS 相册）...');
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
    const Transmuxer = resolveTransmuxerCtor(muxLib);
    if (onLog) onLog('启用 mux.js 边下边封装 → 标准 MP4 模式（兼容 iOS 相册）...');

    mp4Builder = createStandardMp4Builder({ blobBatchBytes, compactToBlobs });
    // remux: false emits video and audio tracks independently so segments missing
    // audio packets (despite PMT declaration) are never silently dropped;
    // mp4Builder merges all emitted tracks into one standard MP4 cleanly.
    transmuxer = new Transmuxer({
      remux: false,
      keepOriginalTimestamps: false,
    });

    let lastLoggedTrackKey = '';
    transmuxer.on('trackinfo', (info) => {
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

    transmuxer.on('data', (segment) => {
      if (!mp4Builder) return;
      if (segment.initSegment && segment.initSegment.byteLength > 0) {
        mp4Builder.feedInitSegment(segment.initSegment);
      }
      if (segment.data && segment.data.byteLength > 0) {
        mp4Builder.feedFragment(segment.data);
      }
    });
  }

  return {
    pushSegment(segment) {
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
        mp4Builder.feedFragment(segment);
      } else {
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
