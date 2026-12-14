/**
 * Client-side hardware-accelerated MP4/MOV video compressor powered by
 * WebCodecs (VideoDecoder + VideoEncoder), MP4Box.js (chunked streaming demuxer),
 * and mp4-muxer (standard faststart MP4 output compatible with iOS Photos).
 *
 * Audio tracks (AAC / Opus) are passed through losslessly without re-encoding,
 * ensuring reliable, fast compression on iOS 16.4+ Safari and desktop browsers.
 */

const READ_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB streaming slices
const MAX_QUEUE_DEPTH = 8;

/**
 * Extract clockwise rotation angle (0 | 90 | 180 | 270) from an MP4 tkhd 3x3 matrix.
 * @param {ArrayLike<number> | null | undefined} matrix
 * @returns {0 | 90 | 180 | 270}
 */
export function extractRotationFromMatrix(matrix) {
  if (!matrix || matrix.length < 4) return 0;
  const a = matrix[0] / 65536;
  const b = matrix[1] / 65536;
  if (!Number.isFinite(a) || !Number.isFinite(b) || (a === 0 && b === 0)) return 0;
  let deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
  deg = ((deg % 360) + 360) % 360;
  if (deg >= 45 && deg < 135) return 90;
  if (deg >= 135 && deg < 225) return 180;
  if (deg >= 225 && deg < 315) return 270;
  return 0;
}

/**
 * Compute even H.264-compatible target dimensions, optionally capping the short side.
 * @param {number} codedWidth
 * @param {number} codedHeight
 * @param {number} maxShortSide - 0 means keep original
 * @returns {{ width: number, height: number, scaled: boolean }}
 */
export function computeTargetDimensions(codedWidth, codedHeight, maxShortSide = 0) {
  const safeW = Math.max(2, Math.floor(codedWidth / 2) * 2);
  const safeH = Math.max(2, Math.floor(codedHeight / 2) * 2);

  if (!maxShortSide || maxShortSide <= 0) {
    return { width: safeW, height: safeH, scaled: false };
  }

  const shortSide = Math.min(safeW, safeH);
  if (shortSide <= maxShortSide) {
    return { width: safeW, height: safeH, scaled: false };
  }

  const scale = maxShortSide / shortSide;
  const width = Math.max(2, Math.round((safeW * scale) / 2) * 2);
  const height = Math.max(2, Math.round((safeH * scale) / 2) * 2);
  return {
    width,
    height,
    scaled: width !== safeW || height !== safeH,
  };
}

/**
 * Calculate target video bitrate (bps) needed to fit within targetMB.
 */
export function computeBitrateFromTargetMB({
  targetMB,
  durationSec,
  audioBitrateBps = 128_000,
  keepAudio = true,
}) {
  const safeDuration = Math.max(0.5, durationSec || 1);
  const effectiveBits = Math.max(0.2, targetMB) * 1024 * 1024 * 8 * 0.97;
  const totalBps = effectiveBits / safeDuration;
  const audioReserve = keepAudio ? Math.max(0, audioBitrateBps || 0) : 0;
  return Math.max(150_000, Math.round(totalBps - audioReserve));
}

/**
 * Estimate compressed MP4 size in bytes from target video bitrate and audio bitrate.
 */
export function estimateOutputBytes({
  videoBitrateBps,
  audioBitrateBps = 128_000,
  durationSec,
  keepAudio = true,
}) {
  const safeDuration = Math.max(0.1, durationSec || 0);
  const totalBps = Math.max(0, videoBitrateBps) + (keepAudio ? Math.max(0, audioBitrateBps) : 0);
  return Math.round((totalBps / 8) * safeDuration * 1.03);
}

/**
 * Choose appropriate H.264 codec profile/level candidates for a given resolution.
 */
export function selectH264CodecCandidates(width, height, { preferBaseline = false } = {}) {
  const pixels = width * height;
  if (pixels <= 921_600) {
    // Up to 720p (Level 3.1)
    return preferBaseline
      ? ['avc1.42c01f', 'avc1.42001f', 'avc1.4d001f', 'avc1.64001f', 'avc1.42c028']
      : ['avc1.64001f', 'avc1.4d001f', 'avc1.42c01f', 'avc1.42001f', 'avc1.640028'];
  }
  if (pixels <= 2_073_600) {
    // Up to 1080p (Level 4.0 / 4.2)
    return preferBaseline
      ? ['avc1.42c028', 'avc1.420028', 'avc1.4d4028', 'avc1.640028', 'avc1.64002a']
      : ['avc1.640028', 'avc1.4d4028', 'avc1.42c028', 'avc1.64002a', 'avc1.420028'];
  }
  // Above 1080p / 4K (Level 5.1 / 5.2)
  return preferBaseline
    ? ['avc1.42c033', 'avc1.4d4033', 'avc1.640033', 'avc1.640034', 'avc1.64002a']
    : ['avc1.640033', 'avc1.640034', 'avc1.4d4033', 'avc1.42c033', 'avc1.64002a'];
}

/**
 * Choose appropriate H.265 / HEVC (hvc1) codec strings for a given resolution.
 * Uses Main Profile (1.6) with hvc1 tag for native Apple QuickTime / iOS Photos support.
 */
export function selectHevcCodecCandidates(width, height) {
  const pixels = width * height;
  if (pixels <= 921_600) {
    // Up to 720p (Level 3.1 = 93)
    return ['hvc1.1.6.L93.B0', 'hvc1.1.6.L120.B0', 'hev1.1.6.L93.B0'];
  }
  if (pixels <= 2_073_600) {
    // Up to 1080p (Level 4.0/4.1 = 120/123)
    return ['hvc1.1.6.L120.B0', 'hvc1.1.6.L123.B0', 'hev1.1.6.L120.B0'];
  }
  // Above 1080p / 4K (Level 5.0/5.1 = 150/153)
  return ['hvc1.1.6.L150.B0', 'hvc1.1.6.L153.B0', 'hev1.1.6.L150.B0'];
}

/**
 * Recursively locate DecoderSpecificInfo (tag 0x05) inside an MP4Box esds descriptor tree.
 */
export function extractAudioSpecificConfig(entry) {
  if (!entry || !entry.esds || !entry.esds.esd) return null;

  function findDsi(desc) {
    if (!desc) return null;
    if (desc.tag === 5 && desc.data && desc.data.byteLength > 0) {
      return new Uint8Array(desc.data);
    }
    if (Array.isArray(desc.descs)) {
      for (const child of desc.descs) {
        const found = findDsi(child);
        if (found) return found;
      }
    }
    return null;
  }

  return findDsi(entry.esds.esd);
}

/**
 * Extract raw codec configuration record (avcC / hvcC / vpcC / av1C) from MP4Box trak.
 * Reads directly from the source File using box byte offsets so HEVC (hvcC), VP9 (vpcC),
 * and AV1 (av1C) work bit-accurately and guarantees a zero-offset Uint8Array.
 */
export async function extractVideoDescription(file, trak, MP4Box) {
  const entries = trak?.mdia?.minf?.stbl?.stsd?.entries;
  if (!entries || entries.length === 0) return null;
  const entry = entries[0];
  const isAvc = Boolean(entry.avcC);
  const cfgBox = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
  if (!cfgBox) return null;

  let desc = null;
  const hdrSize = typeof cfgBox.hdr_size === 'number' ? cfgBox.hdr_size : 8;
  if (
    file &&
    typeof file.slice === 'function' &&
    typeof cfgBox.start === 'number' &&
    typeof cfgBox.size === 'number' &&
    cfgBox.size > hdrSize
  ) {
    const ab = await file.slice(cfgBox.start + hdrSize, cfgBox.start + cfgBox.size).arrayBuffer();
    desc = new Uint8Array(ab);
  } else {
    const DataStreamCtor = MP4Box?.DataStream || globalThis.DataStream;
    if (!DataStreamCtor) {
      throw new Error('MP4Box DataStream 未加载，请刷新页面后重试。');
    }
    const stream = new DataStreamCtor(undefined, 0, DataStreamCtor.BIG_ENDIAN);
    cfgBox.write(stream);
    desc = new Uint8Array(stream.buffer.slice(8, stream.position));
  }

  // Ensure ISO/IEC 14496-15 reserved bits in avcC (some muxers omit 0xfc / 0xe0)
  if (isAvc && desc && desc.byteLength >= 6) {
    desc[4] = 0xfc | (desc[4] & 0x03);
    desc[5] = 0xe0 | (desc[5] & 0x1f);
  }

  return desc;
}

/**
 * Check if current browser supports WebCodecs video transcoding.
 */
export function isWebCodecsSupported() {
  return (
    typeof globalThis.VideoDecoder === 'function' &&
    typeof globalThis.VideoEncoder === 'function' &&
    typeof globalThis.EncodedVideoChunk === 'function' &&
    typeof globalThis.VideoFrame === 'function'
  );
}

/**
 * Read Phase 1 of an MP4/MOV file until MP4Box fires onReady (handles both faststart
 * and moov-at-end iPhone .mov files without loading the whole file into RAM).
 */
async function readUntilReady(file, mp4file, signal) {
  let readyInfo = null;
  let parseError = null;

  mp4file.onReady = (info) => {
    readyInfo = info;
  };
  mp4file.onError = (err) => {
    parseError = new Error(typeof err === 'string' ? err : err?.message || 'MP4 解析失败');
  };

  let pos = 0;
  let guardSteps = 0;
  const maxSteps = Math.ceil(file.size / (256 * 1024)) + 32;

  while (!readyInfo && !parseError && pos < file.size && guardSteps < maxSteps) {
    if (signal?.aborted) {
      throw new DOMException('用户取消了操作', 'AbortError');
    }
    guardSteps++;
    const end = Math.min(file.size, pos + READ_CHUNK_BYTES);
    const ab = await file.slice(pos, end).arrayBuffer();
    ab.fileStart = pos;
    const next = mp4file.appendBuffer(ab);

    if (typeof next === 'number' && next > pos && next < file.size) {
      pos = next;
    } else {
      pos = end;
    }
  }

  if (parseError) throw parseError;
  if (!readyInfo) {
    throw new Error('无法解析该视频文件的 MP4/MOV 结构（未找到有效 moov 信息）。请确认文件为标准 .mp4 或 .mov。');
  }

  return readyInfo;
}

/**
 * Build a normalized metadata summary from MP4Box onReady info.
 */
async function buildMetadataFromInfo(file, mp4file, info, MP4Box) {
  const videoTrackRaw = info.videoTracks?.[0];
  if (!videoTrackRaw) {
    throw new Error('未在文件中找到可用的视频轨道。');
  }

  const durationSec =
    info.duration && info.timescale
      ? info.duration / info.timescale
      : videoTrackRaw.duration && videoTrackRaw.timescale
        ? videoTrackRaw.duration / videoTrackRaw.timescale
        : 0;

  const codedWidth = videoTrackRaw.video?.width || videoTrackRaw.track_width || 0;
  const codedHeight = videoTrackRaw.video?.height || videoTrackRaw.track_height || 0;
  const rotation = extractRotationFromMatrix(videoTrackRaw.matrix);
  const isRotated90 = rotation === 90 || rotation === 270;
  const displayWidth = isRotated90 ? codedHeight : codedWidth;
  const displayHeight = isRotated90 ? codedWidth : codedHeight;

  const sampleCount = videoTrackRaw.nb_samples || 0;
  const frameRate =
    durationSec > 0 && sampleCount > 0 ? sampleCount / durationSec : 30;
  const videoBitrate =
    videoTrackRaw.bitrate ||
    (durationSec > 0 ? Math.round((file.size * 8) / durationSec) : 2_000_000);

  const videoTrak = mp4file.getTrackById(videoTrackRaw.id);
  const videoDescription = await extractVideoDescription(file, videoTrak, MP4Box);

  const audioTrackRaw = info.audioTracks?.[0] || null;
  let audioTrack = null;

  if (audioTrackRaw) {
    const codecLower = (audioTrackRaw.codec || '').toLowerCase();
    let muxerCodec = null;
    if (codecLower.startsWith('mp4a')) {
      muxerCodec = 'aac';
    } else if (codecLower.startsWith('opus')) {
      muxerCodec = 'opus';
    }

    const audioTrak = mp4file.getTrackById(audioTrackRaw.id);
    const audioEntry = audioTrak?.mdia?.minf?.stbl?.stsd?.entries?.[0];
    const audioDescription = muxerCodec === 'aac' ? extractAudioSpecificConfig(audioEntry) : null;

    audioTrack = {
      id: audioTrackRaw.id,
      codec: audioTrackRaw.codec || '',
      muxerCodec,
      sampleRate: audioTrackRaw.audio?.sample_rate || 48000,
      channelCount: audioTrackRaw.audio?.channel_count || 2,
      bitrate: audioTrackRaw.bitrate || 128_000,
      sampleCount: audioTrackRaw.nb_samples || 0,
      description: audioDescription,
    };
  }

  return {
    fileSize: file.size,
    durationSec,
    videoTrack: {
      id: videoTrackRaw.id,
      codec: videoTrackRaw.codec || '',
      codedWidth,
      codedHeight,
      displayWidth,
      displayHeight,
      rotation,
      frameRate,
      bitrate: videoBitrate,
      sampleCount,
      description: videoDescription,
    },
    audioTrack,
  };
}

/**
 * Inspect an MP4/MOV File without loading the full file into memory.
 */
export async function inspectVideoFile(file, MP4Box, signal = null) {
  const mp4file = MP4Box.createFile();
  const info = await readUntilReady(file, mp4file, signal);
  return await buildMetadataFromInfo(file, mp4file, info, MP4Box);
}

/**
 * Negotiate a supported VideoEncoder configuration for the requested codec preference
 * ('hevc' | 'h264-high' | 'h264-baseline'), enabling latencyMode: 'quality' and VBR
 * when supported, with automatic fallback from HEVC -> H.264 High -> Baseline.
 */
async function negotiateEncoderConfig({
  width,
  height,
  bitrate,
  framerate,
  codecPreference = 'hevc',
}) {
  const plan = [];
  if (codecPreference === 'hevc') {
    for (const c of selectHevcCodecCandidates(width, height)) {
      plan.push({ codec: c, muxerCodec: 'hevc' });
    }
    for (const c of selectH264CodecCandidates(width, height, { preferBaseline: false })) {
      plan.push({ codec: c, muxerCodec: 'avc' });
    }
  } else if (codecPreference === 'h264-baseline') {
    for (const c of selectH264CodecCandidates(width, height, { preferBaseline: true })) {
      plan.push({ codec: c, muxerCodec: 'avc' });
    }
  } else {
    // 'h264-high'
    for (const c of selectH264CodecCandidates(width, height, { preferBaseline: false })) {
      plan.push({ codec: c, muxerCodec: 'avc' });
    }
  }

  const hwModes = ['prefer-hardware', 'no-preference'];
  const safeFps = Math.min(60, Math.max(1, Math.round(framerate || 30)));

  for (const hardwareAcceleration of hwModes) {
    for (const item of plan) {
      const formatExtra =
        item.muxerCodec === 'hevc' ? { hevc: { format: 'hevc' } } : { avc: { format: 'avc' } };
      const baseConfig = {
        codec: item.codec,
        width,
        height,
        bitrate,
        framerate: safeFps,
        hardwareAcceleration,
        ...formatExtra,
      };

      const variants = [
        { ...baseConfig, latencyMode: 'quality', bitrateMode: 'variable' },
        { ...baseConfig, latencyMode: 'quality' },
        { ...baseConfig, bitrateMode: 'variable' },
        baseConfig,
      ];

      // Some browsers omit/reject the `hevc` sub-object while defaulting to hvcC format
      if (item.muxerCodec === 'hevc') {
        const bareHevc = {
          codec: item.codec,
          width,
          height,
          bitrate,
          framerate: safeFps,
          hardwareAcceleration,
        };
        variants.push(
          { ...bareHevc, latencyMode: 'quality', bitrateMode: 'variable' },
          bareHevc
        );
      }

      for (const cfg of variants) {
        try {
          const support = await VideoEncoder.isConfigSupported(cfg);
          if (support && support.supported) {
            return {
              config: support.config || cfg,
              muxerCodec: item.muxerCodec,
              fellBackFromHevc: codecPreference === 'hevc' && item.muxerCodec !== 'hevc',
            };
          }
        } catch {
          // Try next candidate
        }
      }
    }
  }

  throw new Error(
    `当前浏览器不支持将视频编码为 ${width}×${height} 的 MP4 格式，请尝试切换编码格式或降低分辨率后重试。`
  );
}

function toHexPreview(bytes, maxLen = 12) {
  if (!bytes || bytes.byteLength === 0) return '(empty)';
  return Array.from(bytes.slice(0, maxLen))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');
}

/**
 * Compress a local MP4/MOV File by lowering video bitrate (and optionally resolution)
 * using WebCodecs hardware acceleration, while keeping AAC/Opus audio lossless.
 */
export async function compressVideoFile({
  file,
  targetVideoBitrate,
  maxShortSide = 0,
  keepAudio = true,
  codecPreference = 'hevc',
  MP4Box,
  Mp4Muxer,
  signal = null,
  onProgress = null,
  onLog = null,
}) {
  if (!isWebCodecsSupported()) {
    throw new Error(
      '当前浏览器不支持 WebCodecs 硬件视频编码。请使用 iOS 16.4+ Safari，或最新版 Chrome / Edge / Safari 浏览器。'
    );
  }

  const startTime = performance.now();
  const mp4file = MP4Box.createFile();
  if (onLog) onLog(`读取视频元信息：${file.name} (${(file.size / 1024 / 1024).toFixed(2)} MB)`);

  const info = await readUntilReady(file, mp4file, signal);
  const meta = await buildMetadataFromInfo(file, mp4file, info, MP4Box);
  const { videoTrack, audioTrack } = meta;

  const { width: targetWidth, height: targetHeight, scaled: needsResize } =
    computeTargetDimensions(videoTrack.codedWidth, videoTrack.codedHeight, maxShortSide);

  if (onLog) {
    onLog(
      `源视频：${videoTrack.displayWidth}×${videoTrack.displayHeight} (${videoTrack.codec}，${videoTrack.frameRate.toFixed(1)}fps，旋转 ${videoTrack.rotation}°，配置头 ${videoTrack.description ? videoTrack.description.byteLength : 0}B [${toHexPreview(videoTrack.description, 8)}])`
    );
    onLog(
      `目标参数：${targetWidth}×${targetHeight}${needsResize ? '（已缩放）' : '（保持原分辨率）'}，目标视频码率 ${(targetVideoBitrate / 1_000_000).toFixed(2)} Mbps`
    );
  }

  // Verify decoder support (omit codedWidth/codedHeight when avcC/hvcC description exists to avoid SPS mismatch)
  const rawDecoderConfig = {
    codec: videoTrack.codec,
    ...(videoTrack.description && videoTrack.description.byteLength > 0
      ? { description: videoTrack.description }
      : { codedWidth: videoTrack.codedWidth, codedHeight: videoTrack.codedHeight }),
  };

  let decSupport;
  try {
    decSupport = await VideoDecoder.isConfigSupported(rawDecoderConfig);
  } catch (err) {
    throw new Error(`视频解码配置检测失败（${videoTrack.codec}）：${err?.message || err}`);
  }
  if (!decSupport || !decSupport.supported) {
    throw new Error(
      `当前浏览器不支持硬件解码该视频编码格式（${videoTrack.codec}）。提示：iPhone 拍摄的 HEVC/H.265 视频请在 Safari 浏览器中压缩。`
    );
  }
  const activeDecoderConfig = decSupport.config || rawDecoderConfig;

  // Negotiate encoder config (HEVC -> H.264 High -> Baseline depending on preference)
  const negotiated = await negotiateEncoderConfig({
    width: targetWidth,
    height: targetHeight,
    bitrate: targetVideoBitrate,
    framerate: videoTrack.frameRate,
    codecPreference,
  });
  const encoderConfig = negotiated.config;
  const muxerVideoCodec = negotiated.muxerCodec;

  if (onLog) {
    if (negotiated.fellBackFromHevc) {
      onLog('提示：当前浏览器不支持 H.265(HEVC) 硬件编码，已自动回退为 H.264 High 高画质模式。');
    }
    onLog(
      `编码器就绪：${encoderConfig.codec} (${encoderConfig.hardwareAcceleration || 'default'}${encoderConfig.latencyMode ? ` · ${encoderConfig.latencyMode}` : ''}${encoderConfig.bitrateMode ? ` · ${encoderConfig.bitrateMode}` : ''})`
    );
  }

  const canKeepAudio = Boolean(keepAudio && audioTrack && audioTrack.muxerCodec);
  if (keepAudio && audioTrack && !audioTrack.muxerCodec && onLog) {
    onLog(`提示：源音频编码（${audioTrack.codec}）暂不支持无损直通，本次将仅输出视频轨。`);
  }

  const target = new Mp4Muxer.ArrayBufferTarget();
  const muxer = new Mp4Muxer.Muxer({
    target,
    video: {
      codec: muxerVideoCodec,
      width: targetWidth,
      height: targetHeight,
      rotation: videoTrack.rotation,
    },
    ...(canKeepAudio
      ? {
          audio: {
            codec: audioTrack.muxerCodec,
            numberOfChannels: audioTrack.channelCount,
            sampleRate: audioTrack.sampleRate,
          },
        }
      : {}),
    fastStart: 'in-memory',
    firstTimestampBehavior: 'cross-track-offset',
  });

  let fatalError = null;
  let decodedCount = 0;
  let encodedCount = 0;
  let audioPassedCount = 0;
  let audioMetaSent = false;

  const totalVideoSamples = Math.max(1, videoTrack.sampleCount);
  // 5-second keyframe interval allocates far more bits to visual detail than 2-second GOP
  const keyFrameInterval = Math.max(30, Math.round((videoTrack.frameRate || 30) * 5));

  // Lazy reusable resize canvas (used when scaling OR when decoded frame dims differ from target)
  let resizeCanvas = null;
  let resizeCtx = null;
  const ensureResizeCanvas = () => {
    if (resizeCanvas && resizeCtx) return;
    if (typeof OffscreenCanvas === 'function') {
      resizeCanvas = new OffscreenCanvas(targetWidth, targetHeight);
      resizeCtx = resizeCanvas.getContext('2d');
    } else {
      resizeCanvas = document.createElement('canvas');
      resizeCanvas.width = targetWidth;
      resizeCanvas.height = targetHeight;
      resizeCtx = resizeCanvas.getContext('2d');
    }
  };

  // Track input PTS queue to cleanly support B-frame out-of-order output (HEVC / H.264 High)
  const inputPtsQueue = [];
  const pendingEncodedProbe = [];
  let probeResolved = false;
  let hasBFrames = false;
  let bFrameDtsShiftUs = 0;
  let lastMuxedDtsUs = -1;

  const writeEncodedChunkToMuxer = (data, type, ptsUs, durationUs, metaObj, rawDtsUs) => {
    if (!hasBFrames) {
      const safeTs = Math.max(lastMuxedDtsUs >= 0 ? lastMuxedDtsUs : 0, ptsUs);
      lastMuxedDtsUs = safeTs;
      muxer.addVideoChunkRaw(data, type, safeTs, durationUs, metaObj, 0);
      return;
    }

    const shiftedDts = Math.max(
      lastMuxedDtsUs >= 0 ? lastMuxedDtsUs : 0,
      Math.max(0, rawDtsUs - bFrameDtsShiftUs)
    );
    const safePts = Math.max(shiftedDts, ptsUs);
    const cto = safePts - shiftedDts;
    lastMuxedDtsUs = shiftedDts;
    muxer.addVideoChunkRaw(data, type, safePts, durationUs, metaObj, cto);
  };

  const flushEncodedProbe = () => {
    if (probeResolved || pendingEncodedProbe.length === 0) return;
    probeResolved = true;

    let maxNegCto = 0;
    let prevPts = -1;
    for (const item of pendingEncodedProbe) {
      if (prevPts >= 0 && item.ptsUs < prevPts) {
        hasBFrames = true;
      }
      prevPts = item.ptsUs;
      if (item.rawDtsUs > item.ptsUs) {
        maxNegCto = Math.max(maxNegCto, item.rawDtsUs - item.ptsUs);
      }
    }

    if (hasBFrames) {
      const frameDurUs = Math.round(1_000_000 / Math.max(1, videoTrack.frameRate || 30));
      bFrameDtsShiftUs = maxNegCto + frameDurUs * 2;
      if (onLog) onLog('检测到 B 帧重排输出，自动启用标准 CTTS 时间戳对齐。');
    }

    for (const item of pendingEncodedProbe) {
      writeEncodedChunkToMuxer(
        item.data,
        item.type,
        item.ptsUs,
        item.durationUs,
        item.metaObj,
        item.rawDtsUs
      );
    }
    pendingEncodedProbe.length = 0;
  };

  const encoder = new VideoEncoder({
    output: (chunk, chunkMeta) => {
      try {
        const ptsUs = Math.max(0, chunk.timestamp);
        const durationUs = Math.max(1, chunk.duration || Math.round(1_000_000 / Math.max(1, videoTrack.frameRate || 30)));
        const rawDtsUs = inputPtsQueue.length > 0 ? inputPtsQueue.shift() : ptsUs;
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);

        if (!probeResolved) {
          pendingEncodedProbe.push({
            data,
            type: chunk.type,
            ptsUs,
            durationUs,
            metaObj: chunkMeta,
            rawDtsUs,
          });
          if (pendingEncodedProbe.length >= 10) {
            flushEncodedProbe();
          }
        } else {
          writeEncodedChunkToMuxer(data, chunk.type, ptsUs, durationUs, chunkMeta, rawDtsUs);
        }
        encodedCount++;
      } catch (err) {
        if (!fatalError) fatalError = err;
      }
    },
    error: (err) => {
      const detail = [err?.name, err?.message].filter(Boolean).join(': ') || String(err);
      if (!fatalError) {
        fatalError = new Error(
          `视频编码出错（${encoderConfig.codec}，已解码 ${decodedCount} / 已编码 ${encodedCount}）：${detail}`
        );
      }
    },
  });
  encoder.configure(encoderConfig);

  const MAX_DECODER_RECOVERIES = 20;
  let recoveryCount = 0;
  let needsDecoderRecovery = false;
  let awaitingRecoveryKey = false;
  let forceNextKeyFrame = false;
  let fedToCurrentDecoder = 0;

  let extractedVideo = 0;
  let extractedAudio = 0;
  let seenFirstVideoKey = false;
  let loggedFirstSample = false;

  const createDecoderInstance = () => {
    fedToCurrentDecoder = 0;
    const dec = new VideoDecoder({
      output: (frame) => {
        try {
          if (fatalError || signal?.aborted) {
            return;
          }
          const keyFrame = forceNextKeyFrame || decodedCount % keyFrameInterval === 0;
          forceNextKeyFrame = false;
          decodedCount++;

          const frameTs = Math.max(0, frame.timestamp);
          const frameW = frame.displayWidth || frame.codedWidth;
          const frameH = frame.displayHeight || frame.codedHeight;
          const mustDraw = needsResize || frameW !== targetWidth || frameH !== targetHeight;

          if (mustDraw) {
            ensureResizeCanvas();
            resizeCtx.drawImage(frame, 0, 0, targetWidth, targetHeight);
            const resized = new VideoFrame(resizeCanvas, {
              timestamp: frameTs,
              duration: frame.duration ?? undefined,
            });
            try {
              inputPtsQueue.push(frameTs);
              encoder.encode(resized, { keyFrame });
            } finally {
              resized.close();
            }
          } else {
            inputPtsQueue.push(frameTs);
            encoder.encode(frame, { keyFrame });
          }
        } catch (err) {
          if (!fatalError) fatalError = err;
        } finally {
          frame.close();
        }
      },
      error: (err) => {
        const detail = [err?.name, err?.message].filter(Boolean).join(': ') || String(err);
        // If we already decoded frames, recover automatically by recreating decoder at next keyframe
        // (common at HLS segment boundaries, discontinuities, or truncated tail frames).
        if (decodedCount > 0 && recoveryCount < MAX_DECODER_RECOVERIES && !signal?.aborted) {
          recoveryCount++;
          needsDecoderRecovery = true;
          awaitingRecoveryKey = true;
          forceNextKeyFrame = true;
          if (onLog) {
            onLog(
              `警告：第 ${extractedVideo} 帧附近解码异常（${detail}），自动跳过坏帧并在下一关键帧恢复（第 ${recoveryCount} 次）...`
            );
          }
        } else if (!fatalError) {
          fatalError = new Error(
            `视频解码出错（${videoTrack.codec}，已送入 ${extractedVideo} / 已解码 ${decodedCount}）：${detail}`
          );
        }
      },
    });
    dec.configure(activeDecoderConfig);
    return dec;
  };

  let decoder = createDecoderInstance();

  const sampleBatches = [];

  mp4file.onSamples = (id, user, samples) => {
    sampleBatches.push({ id, user, samples });
  };

  mp4file.setExtractionOptions(videoTrack.id, 'video', { nbSamples: 45 });
  if (canKeepAudio) {
    mp4file.setExtractionOptions(audioTrack.id, 'audio', { nbSamples: 150 });
  }

  const seekInfo = mp4file.seek(0, true);
  mp4file.start();

  const waitForQueues = async () => {
    while (
      !fatalError &&
      !signal?.aborted &&
      !needsDecoderRecovery &&
      ((decoder.state === 'configured' && decoder.decodeQueueSize > MAX_QUEUE_DEPTH) ||
        encoder.encodeQueueSize > MAX_QUEUE_DEPTH)
    ) {
      await new Promise((r) => setTimeout(r, 8));
    }
  };

  const reportProgress = () => {
    if (!onProgress) return;
    const elapsedSec = Math.max(0.05, (performance.now() - startTime) / 1000);
    const progressRatio = Math.min(0.99, (decodedCount * 0.4 + encodedCount * 0.6) / totalVideoSamples);
    const fps = encodedCount / elapsedSec;
    const videoProcessedSec = (encodedCount / totalVideoSamples) * (meta.durationSec || 0);
    const realtimeFactor = videoProcessedSec / elapsedSec;
    const remainingSec =
      encodedCount > 5 && encodedCount < totalVideoSamples
        ? (totalVideoSamples - encodedCount) / Math.max(1, fps)
        : 0;

    onProgress({
      percent: progressRatio * 100,
      encodedFrames: encodedCount,
      totalFrames: totalVideoSamples,
      fps,
      realtimeFactor,
      remainingSec,
    });
  };

  const drainBatches = async () => {
    while (sampleBatches.length > 0) {
      if (signal?.aborted) {
        throw new DOMException('用户取消了操作', 'AbortError');
      }
      if (fatalError) throw fatalError;

      const batch = sampleBatches.shift();
      const { id, user, samples } = batch;
      if (!samples || samples.length === 0) continue;

      if (user === 'audio') {
        for (let i = 0; i < samples.length; i++) {
          const sample = samples[i];
          const tsUs = Math.max(0, Math.round((sample.cts / sample.timescale) * 1_000_000));
          const durUs = Math.max(1, Math.round((sample.duration / sample.timescale) * 1_000_000));

          let chunkMeta;
          if (!audioMetaSent) {
            audioMetaSent = true;
            chunkMeta = {
              decoderConfig: {
                codec: audioTrack.codec || (audioTrack.muxerCodec === 'aac' ? 'mp4a.40.2' : 'opus'),
                sampleRate: audioTrack.sampleRate,
                numberOfChannels: audioTrack.channelCount,
                ...(audioTrack.description ? { description: audioTrack.description } : {}),
              },
            };
          }

          const audioBytes =
            sample.data.byteOffset === 0 && sample.data.byteLength === sample.data.buffer.byteLength
              ? sample.data
              : sample.data.slice();
          muxer.addAudioChunkRaw(audioBytes, 'key', tsUs, durUs, chunkMeta);
          audioPassedCount++;
        }
        extractedAudio += samples.length;
        mp4file.releaseUsedSamples(id, samples[samples.length - 1].number);
      } else if (user === 'video') {
        for (let i = 0; i < samples.length; i++) {
          if (signal?.aborted) {
            throw new DOMException('用户取消了操作', 'AbortError');
          }
          if (fatalError) throw fatalError;

          const sample = samples[i];
          extractedVideo++;

          if (needsDecoderRecovery || decoder.state === 'closed') {
            try {
              if (decoder.state !== 'closed') decoder.close();
            } catch {
              // ignore
            }
            decoder = createDecoderInstance();
            needsDecoderRecovery = false;
            awaitingRecoveryKey = true;
          }

          if (!seenFirstVideoKey || awaitingRecoveryKey) {
            if (!sample.is_sync) {
              continue;
            }
            seenFirstVideoKey = true;
            awaitingRecoveryKey = false;
          }

          await waitForQueues();
          if (signal?.aborted) {
            throw new DOMException('用户取消了操作', 'AbortError');
          }
          if (fatalError) throw fatalError;
          if (needsDecoderRecovery || decoder.state === 'closed') {
            i--; // re-evaluate this sample after recreating decoder
            extractedVideo--;
            continue;
          }

          const tsUs = Math.max(0, Math.round((sample.cts / sample.timescale) * 1_000_000));
          const durUs = Math.max(1, Math.round((sample.duration / sample.timescale) * 1_000_000));
          const sampleBytes =
            sample.data.byteOffset === 0 && sample.data.byteLength === sample.data.buffer.byteLength
              ? sample.data
              : sample.data.slice();

          if (!loggedFirstSample && onLog) {
            loggedFirstSample = true;
            onLog(
              `首帧样本：sync=${sample.is_sync}，len=${sampleBytes.byteLength}B，ts=${tsUs}us，头字节=[${toHexPreview(sampleBytes, 8)}]`
            );
          }

          const chunk = new EncodedVideoChunk({
            type: sample.is_sync ? 'key' : 'delta',
            timestamp: tsUs,
            duration: durUs,
            data: sampleBytes,
          });
          try {
            decoder.decode(chunk);
            fedToCurrentDecoder++;
          } catch (err) {
            if (decodedCount > 0 && recoveryCount < MAX_DECODER_RECOVERIES) {
              recoveryCount++;
              needsDecoderRecovery = true;
              awaitingRecoveryKey = true;
              forceNextKeyFrame = true;
              if (onLog) {
                onLog(`警告：第 ${extractedVideo} 帧送入解码器异常，自动跳至下一关键帧恢复...`);
              }
            } else {
              throw err;
            }
          }

          if (i % 10 === 9) {
            reportProgress();
          }
        }
        mp4file.releaseUsedSamples(id, samples[samples.length - 1].number);
        reportProgress();
      }
    }
  };

  try {
    // Drain any initial samples already buffered during Phase 1 (faststart files)
    await drainBatches();

    let pos = seekInfo && typeof seekInfo.offset === 'number' ? seekInfo.offset : 0;
    const expectedAudio = canKeepAudio ? audioTrack.sampleCount : 0;

    while (
      pos < file.size &&
      (extractedVideo < totalVideoSamples || extractedAudio < expectedAudio)
    ) {
      if (signal?.aborted) {
        throw new DOMException('用户取消了操作', 'AbortError');
      }
      if (fatalError) throw fatalError;

      const end = Math.min(file.size, pos + READ_CHUNK_BYTES);
      const ab = await file.slice(pos, end).arrayBuffer();
      ab.fileStart = pos;
      mp4file.appendBuffer(ab);
      pos = end;

      await drainBatches();
    }

    mp4file.flush();
    await drainBatches();

    if (fatalError) throw fatalError;
    if (signal?.aborted) {
      throw new DOMException('用户取消了操作', 'AbortError');
    }

    if (onLog) onLog('等待硬件编解码器输出剩余帧并写入标准 MP4 索引...');
    if (fedToCurrentDecoder > 0 && decoder.state === 'configured') {
      try {
        await decoder.flush();
      } catch (err) {
        // Ignore a corrupted trailing frame at EOF if we already decoded the video
        if (decodedCount === 0) throw err;
        if (onLog) {
          onLog(`提示：视频末尾个别帧解码异常已自动跳过（已成功解码 ${decodedCount} 帧）。`);
        }
      }
    }
    try {
      if (decoder.state !== 'closed') decoder.close();
    } catch {
      // ignore
    }

    if (fatalError) throw fatalError;
    await encoder.flush();
    encoder.close();
    flushEncodedProbe();

    if (fatalError) throw fatalError;
    if (encodedCount === 0) {
      throw new Error('视频编码器未输出任何有效帧，请确认源文件没有损坏。');
    }

    muxer.finalize();
    const mp4Blob = new Blob([target.buffer], { type: 'video/mp4' });
    const elapsedSec = (performance.now() - startTime) / 1000;

    if (onLog) {
      onLog(
        `压缩完成！编码：${encoderConfig.codec}，输出 ${encodedCount} 帧视频${canKeepAudio ? ` + ${audioPassedCount} 帧原音轨` : ''}${recoveryCount > 0 ? `（自动容错跳过 ${recoveryCount} 处坏帧）` : ''}，耗时 ${elapsedSec.toFixed(1)} 秒。`
      );
    }

    return {
      blob: mp4Blob,
      originalSize: file.size,
      compressedSize: mp4Blob.size,
      videoFrames: encodedCount,
      audioFrames: audioPassedCount,
      codec: encoderConfig.codec,
      width: targetWidth,
      height: targetHeight,
      elapsedSec,
    };
  } catch (err) {
    try {
      if (decoder.state !== 'closed') decoder.close();
    } catch {
      // ignore cleanup error
    }
    try {
      if (encoder.state !== 'closed') encoder.close();
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}
