/**
 * Client-side HLS segment transmuxer powered by mux.js.
 * Converts MPEG-TS (.ts) / ADTS AAC segments into fragmented MP4 (.mp4),
 * or directly concatenates fMP4 (#EXT-X-MAP + .m4s) segments.
 */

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
  // Scan first 1024 bytes in case of leading padding/ID3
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
 * Transmux an ordered list of segment Uint8Arrays into an array of MP4 Uint8Array chunks.
 *
 * @param {Object} params
 * @param {Uint8Array[]} params.segments - Ordered media segment buffers
 * @param {Uint8Array | null} [params.initMapData] - Optional #EXT-X-MAP init segment for fMP4 streams
 * @param {boolean} [params.isFmp4] - Hint from playlist parser
 * @param {any} [params.muxLib] - Optional muxjs library reference (for Node testing)
 * @param {AbortSignal} [params.signal] - Optional abort signal
 * @param {(done: number, total: number) => void} [params.onProgress] - Progress callback
 * @param {(msg: string) => void} [params.onLog] - Optional log callback
 * @returns {Promise<{ parts: Uint8Array[], totalBytes: number, mode: 'fmp4-passthrough' | 'muxjs-transmux', trackInfo: { hasVideo: boolean, hasAudio: boolean } }>}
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

  const firstSegment = segments[0];
  const looksLikeFmp4 = Boolean(initMapData) || (isFmp4 && isIsoBmff(firstSegment)) || (!isMpegTs(firstSegment) && isIsoBmff(firstSegment));

  if (looksLikeFmp4) {
    if (onLog) onLog('检测到 fMP4 分片格式，直接执行无损合并...');
    const parts = [];
    let totalBytes = 0;

    if (initMapData && initMapData.byteLength > 0) {
      parts.push(initMapData);
      totalBytes += initMapData.byteLength;
    }

    for (let i = 0; i < segments.length; i++) {
      if (signal?.aborted) {
        throw new DOMException('用户取消了操作', 'AbortError');
      }
      const seg = segments[i];
      if (seg && seg.byteLength > 0) {
        parts.push(seg);
        totalBytes += seg.byteLength;
      }
      if (onProgress) onProgress(i + 1, segments.length);
    }

    return {
      parts,
      totalBytes,
      mode: 'fmp4-passthrough',
      trackInfo: { hasVideo: true, hasAudio: true },
    };
  }

  const Transmuxer = resolveTransmuxerCtor(muxLib);
  if (onLog) onLog('正在使用 mux.js 将 MPEG-TS 分片无损重封装为 MP4...');

  const transmuxer = new Transmuxer({
    remux: true,
    keepOriginalTimestamps: false,
  });

  const parts = [];
  let totalBytes = 0;
  let hasInitSegment = false;
  const trackInfo = { hasVideo: false, hasAudio: false };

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
    if (!hasInitSegment && segment.initSegment && segment.initSegment.byteLength > 0) {
      const initCopy = new Uint8Array(segment.initSegment);
      parts.push(initCopy);
      totalBytes += initCopy.byteLength;
      hasInitSegment = true;
    }
    if (segment.data && segment.data.byteLength > 0) {
      const dataCopy = new Uint8Array(segment.data);
      parts.push(dataCopy);
      totalBytes += dataCopy.byteLength;
    }
  });

  for (let i = 0; i < segments.length; i++) {
    if (signal?.aborted) {
      throw new DOMException('用户取消了操作', 'AbortError');
    }

    const seg = segments[i];
    if (seg && seg.byteLength > 0) {
      transmuxer.push(seg);
      transmuxer.flush();
    }

    if (onProgress) {
      onProgress(i + 1, segments.length);
    }

    // Yield periodically to keep browser UI responsive on long videos
    if (i % 8 === 7) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  if (totalBytes === 0 || !hasInitSegment) {
    throw new Error(
      'mux.js 未能输出有效的 MP4 数据。可能原因：视频编码不是 H.264（例如 H.265/HEVC），或音频不是 AAC，或分片数据损坏。'
    );
  }

  return {
    parts,
    totalBytes,
    mode: 'muxjs-transmux',
    trackInfo,
  };
}
