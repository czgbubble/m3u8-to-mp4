/**
 * Client-side HLS segment transmuxer powered by mux.js.
 * Supports low-memory incremental streaming transmuxing (download + transmux + release
 * per segment) as well as batch transmuxing for MPEG-TS (.ts) / ADTS AAC and fMP4 (.m4s).
 */

const DEFAULT_BLOB_BATCH_BYTES = 8 * 1024 * 1024; // Flush JS heap chunks into Blob every 8 MB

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
 * Create a streaming incremental transmuxer that consumes one segment at a time
 * and periodically compacts Uint8Array chunks into Blobs to minimize JS heap pressure
 * (critical for iOS Safari / WKWebView memory limits).
 *
 * @param {Object} [options]
 * @param {Uint8Array | null} [options.initMapData]
 * @param {boolean} [options.isFmp4]
 * @param {any} [options.muxLib]
 * @param {(msg: string) => void} [options.onLog]
 * @param {number} [options.blobBatchBytes]
 * @param {boolean} [options.compactToBlobs]
 */
export function createStreamingTransmuxer({
  initMapData = null,
  isFmp4 = false,
  muxLib = null,
  onLog = null,
  blobBatchBytes = DEFAULT_BLOB_BATCH_BYTES,
  compactToBlobs = typeof Blob === 'function',
} = {}) {
  let mode = null; // 'fmp4-passthrough' | 'muxjs-transmux'
  let transmuxer = null;
  let hasInitSegment = false;
  let pendingInitMap = initMapData;

  let pendingChunks = [];
  let pendingBytes = 0;
  let outputParts = [];
  let totalBytes = 0;
  let disposed = false;

  const trackInfo = { hasVideo: false, hasAudio: false };

  function flushPendingToBlob(force = false) {
    if (!compactToBlobs || pendingChunks.length === 0) return;
    if (!force && pendingBytes < blobBatchBytes) return;
    outputParts.push(new Blob(pendingChunks, { type: 'video/mp4' }));
    pendingChunks = [];
    pendingBytes = 0;
  }

  function appendOutputChunk(chunk) {
    if (!chunk || chunk.byteLength === 0) return;
    totalBytes += chunk.byteLength;
    if (compactToBlobs) {
      pendingChunks.push(chunk);
      pendingBytes += chunk.byteLength;
      if (pendingBytes >= blobBatchBytes) {
        flushPendingToBlob(true);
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
      mode = 'fmp4-passthrough';
      trackInfo.hasVideo = true;
      trackInfo.hasAudio = true;
      if (onLog) onLog('检测到 fMP4 分片格式，启用流式无损合并...');
      if (pendingInitMap && pendingInitMap.byteLength > 0) {
        appendOutputChunk(pendingInitMap);
        hasInitSegment = true;
      }
      pendingInitMap = null;
      return;
    }

    mode = 'muxjs-transmux';
    const Transmuxer = resolveTransmuxerCtor(muxLib);
    if (onLog) onLog('启用 mux.js 边下边封装模式（低内存占用）...');

    transmuxer = new Transmuxer({
      remux: true,
      keepOriginalTimestamps: false,
    });

    transmuxer.on('trackinfo', (info) => {
      if (info) {
        trackInfo.hasVideo = Boolean(info.hasVideo);
        trackInfo.hasAudio = Boolean(info.hasAudio);
        if (onLog) {
          const tracks = [];
          if (trackInfo.hasVideo) tracks.push('视频(H.264)');
          if (trackInfo.hasAudio) tracks.push('音频(AAC)');
          onLog(`识别到媒体轨道：${tracks.join(' + ') || '未知'}`);
        }
      }
    });

    transmuxer.on('data', (segment) => {
      // mux.js CoalesceStream allocates fresh Uint8Arrays per flush, so no extra copy is needed
      if (!hasInitSegment && segment.initSegment && segment.initSegment.byteLength > 0) {
        appendOutputChunk(segment.initSegment);
        hasInitSegment = true;
      }
      if (segment.data && segment.data.byteLength > 0) {
        appendOutputChunk(segment.data);
      }
    });
  }

  return {
    /**
     * Push one ordered segment into the streaming transmuxer.
     * Caller can drop its reference to `segment` immediately after this call.
     * @param {Uint8Array} segment
     */
    pushSegment(segment) {
      if (disposed) {
        throw new Error('Transmuxer 已被释放。');
      }
      if (!segment || segment.byteLength === 0) return;

      if (!mode) {
        initMode(segment);
      }

      if (mode === 'fmp4-passthrough') {
        appendOutputChunk(segment);
      } else {
        transmuxer.push(segment);
        transmuxer.flush();
      }
    },

    /**
     * Finalize transmuxing, release internal buffers, and return the final MP4 Blob / parts.
     */
    finish() {
      if (disposed) {
        throw new Error('Transmuxer 已被释放。');
      }

      flushPendingToBlob(true);

      // Drop mux.js pipeline references immediately to free memory before constructing final Blob
      transmuxer = null;
      pendingInitMap = null;
      pendingChunks = [];
      pendingBytes = 0;

      if (totalBytes === 0 || (mode === 'muxjs-transmux' && !hasInitSegment)) {
        outputParts = [];
        throw new Error(
          'mux.js 未能输出有效的 MP4 数据。可能原因：视频编码不是 H.264（例如 H.265/HEVC），或音频不是 AAC，或分片数据损坏。'
        );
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

    /**
     * Immediately drop all internal buffers (e.g., on abort or error).
     */
    dispose() {
      disposed = true;
      transmuxer = null;
      pendingInitMap = null;
      pendingChunks = [];
      pendingBytes = 0;
      outputParts = [];
    },
  };
}

/**
 * Batch helper: transmux an ordered list of segment Uint8Arrays into MP4 parts.
 * Nulls processed segment slots if mutable array is passed to reduce peak memory.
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
