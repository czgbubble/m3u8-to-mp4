/**
 * Pure JavaScript HLS (.m3u8) manifest parser.
 * Supports Master Playlists (#EXT-X-STREAM-INF, #EXT-X-MEDIA) and
 * Media Playlists (#EXTINF, #EXT-X-MAP, #EXT-X-BYTERANGE, #EXT-X-KEY, #EXT-X-DISCONTINUITY).
 */

/**
 * Parse an HLS attribute list string like:
 * BANDWIDTH=2149280,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"
 * @param {string} attrString
 * @returns {Record<string, string>}
 */
export function parseAttributes(attrString) {
  const attrs = {};
  if (!attrString) return attrs;

  let i = 0;
  const len = attrString.length;

  while (i < len) {
    // Skip leading commas or whitespace
    while (i < len && (attrString[i] === ',' || attrString[i] === ' ' || attrString[i] === '\t')) {
      i++;
    }
    if (i >= len) break;

    const eqIdx = attrString.indexOf('=', i);
    if (eqIdx === -1) break;

    const key = attrString.slice(i, eqIdx).trim();
    i = eqIdx + 1;

    let value = '';
    if (i < len && attrString[i] === '"') {
      i++; // skip opening quote
      const start = i;
      while (i < len && attrString[i] !== '"') {
        i++;
      }
      value = attrString.slice(start, i);
      if (i < len && attrString[i] === '"') i++; // skip closing quote
    } else {
      const start = i;
      while (i < len && attrString[i] !== ',') {
        i++;
      }
      value = attrString.slice(start, i).trim();
    }

    if (key) {
      attrs[key] = value;
    }
  }

  return attrs;
}

/**
 * Parse an HLS byte range expression "<length>[@<offset>]".
 * @param {string} rangeStr
 * @param {number} defaultOffset
 * @returns {{ start: number, end: number, length: number, nextOffset: number } | null}
 */
export function parseByteRange(rangeStr, defaultOffset = 0) {
  if (!rangeStr) return null;
  const match = /^(\d+)(?:@(\d+))?$/.exec(rangeStr.trim());
  if (!match) return null;

  const length = Number.parseInt(match[1], 10);
  const offset = match[2] !== undefined ? Number.parseInt(match[2], 10) : defaultOffset;
  if (!Number.isFinite(length) || length <= 0 || !Number.isFinite(offset) || offset < 0) {
    return null;
  }

  return {
    start: offset,
    end: offset + length - 1,
    length,
    nextOffset: offset + length,
  };
}

/**
 * Resolve a potentially relative URI against a base URL.
 * @param {string} uri
 * @param {string} baseUrl
 * @returns {string}
 */
export function resolveUrl(uri, baseUrl) {
  return new URL(uri, baseUrl).href;
}

/**
 * Derive a safe default .mp4 filename from an m3u8 URL.
 * @param {string} urlStr
 * @returns {string}
 */
export function suggestFilename(urlStr) {
  try {
    const url = new URL(urlStr);
    const parts = url.pathname.split('/').filter(Boolean);
    let base = parts.pop() || 'video';
    base = decodeURIComponent(base).replace(/\.m3u8?$/i, '');

    // If the filename is generic like index / playlist / master, use parent segment if available
    if (/^(index|playlist|master|manifest|stream|chunklist)$/i.test(base) && parts.length > 0) {
      base = decodeURIComponent(parts[parts.length - 1]);
    }

    const sanitized = base
      .replace(/[\\/:*?"<>|\s]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 80);

    return `${sanitized || 'video'}.mp4`;
  } catch {
    return 'video.mp4';
  }
}

/**
 * Parse an M3U8 manifest string into either a Master Playlist or Media Playlist structure.
 * @param {string} content
 * @param {string} baseUrl
 */
export function parseM3U8(content, baseUrl) {
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('M3U8 内容为空，请检查链接是否正确。');
  }

  const lines = content
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (!lines.some((line) => line.startsWith('#EXTM3U'))) {
    throw new Error('返回内容不是有效的 M3U8 播放列表（缺少 #EXTM3U 标识）。');
  }

  const isMaster = lines.some((line) => line.startsWith('#EXT-X-STREAM-INF:'));

  if (isMaster) {
    return parseMasterPlaylist(lines, baseUrl);
  }

  return parseMediaPlaylist(lines, baseUrl);
}

function parseMasterPlaylist(lines, baseUrl) {
  const variants = [];
  const audioGroups = new Map();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      if (attrs.TYPE === 'AUDIO' && attrs['GROUP-ID']) {
        const list = audioGroups.get(attrs['GROUP-ID']) || [];
        list.push({
          groupId: attrs['GROUP-ID'],
          name: attrs.NAME || attrs.LANGUAGE || 'Audio',
          language: attrs.LANGUAGE || '',
          uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : null,
          isDefault: attrs.DEFAULT === 'YES',
        });
        audioGroups.set(attrs['GROUP-ID'], list);
      }
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      // Find the next non-comment line as the variant URI
      let uriLine = '';
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].startsWith('#')) {
          uriLine = lines[j];
          i = j;
          break;
        }
      }
      if (!uriLine) continue;

      const bandwidth = Number.parseInt(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0;
      const resolution = attrs.RESOLUTION || '';
      const [widthStr, heightStr] = resolution.split('x');
      const width = Number.parseInt(widthStr, 10) || 0;
      const height = Number.parseInt(heightStr, 10) || 0;
      const frameRate = attrs['FRAME-RATE'] ? Number.parseFloat(attrs['FRAME-RATE']) : null;
      const audioGroupId = attrs.AUDIO || null;
      const externalAudioList = audioGroupId ? audioGroups.get(audioGroupId) || [] : [];
      const hasExternalAudioUri = externalAudioList.some((item) => Boolean(item.uri));

      variants.push({
        url: resolveUrl(uriLine, baseUrl),
        bandwidth,
        resolution,
        width,
        height,
        frameRate: Number.isFinite(frameRate) ? frameRate : null,
        codecs: attrs.CODECS || '',
        name: attrs.NAME || (height ? `${height}p` : ''),
        audioGroupId,
        hasExternalAudioUri,
      });
    }
  }

  // Sort from highest resolution / bandwidth to lowest
  variants.sort((a, b) => {
    if (b.height !== a.height) return b.height - a.height;
    return b.bandwidth - a.bandwidth;
  });

  if (variants.length === 0) {
    throw new Error('主播放列表中未解析到任何可用的清晰度流。');
  }

  return {
    type: 'master',
    url: baseUrl,
    variants,
  };
}

function parseMediaPlaylist(lines, baseUrl) {
  const segments = [];
  const lastOffsetByUrl = new Map();
  let targetDuration = 0;
  let totalDuration = 0;
  let hasEndList = false;
  let hasDiscontinuity = false;
  let initMap = null;
  let encryptionMethod = null;

  let pendingDuration = 0;
  let pendingTitle = '';
  let pendingByteRange = null;
  let pendingDiscontinuity = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number.parseFloat(line.slice('#EXT-X-TARGETDURATION:'.length)) || 0;
      continue;
    }

    if (line.startsWith('#EXT-X-ENDLIST')) {
      hasEndList = true;
      continue;
    }

    if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      hasDiscontinuity = true;
      pendingDiscontinuity = true;
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || '').toUpperCase();
      if (method && method !== 'NONE') {
        encryptionMethod = method;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI && !initMap) {
        initMap = {
          url: resolveUrl(attrs.URI, baseUrl),
          byteRange: attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, 0) : null,
        };
      }
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const body = line.slice('#EXTINF:'.length);
      const commaIdx = body.indexOf(',');
      const durStr = commaIdx === -1 ? body : body.slice(0, commaIdx);
      pendingDuration = Number.parseFloat(durStr) || 0;
      pendingTitle = commaIdx === -1 ? '' : body.slice(commaIdx + 1).trim();
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    // Segment URI line
    const segUrl = resolveUrl(line, baseUrl);
    let byteRange = null;
    if (pendingByteRange) {
      const prevOffset = lastOffsetByUrl.get(segUrl) || 0;
      byteRange = parseByteRange(pendingByteRange, prevOffset);
      if (byteRange) {
        lastOffsetByUrl.set(segUrl, byteRange.nextOffset);
      }
    }

    segments.push({
      index: segments.length,
      url: segUrl,
      duration: pendingDuration,
      title: pendingTitle,
      byteRange,
      discontinuity: pendingDiscontinuity,
    });

    totalDuration += pendingDuration;
    pendingDuration = 0;
    pendingTitle = '';
    pendingByteRange = null;
    pendingDiscontinuity = false;
  }

  if (encryptionMethod) {
    throw new Error(
      `检测到加密流（#EXT-X-KEY: METHOD=${encryptionMethod}）。本工具仅支持未加密、无 DRM 保护的标准 HLS 流。`
    );
  }

  if (segments.length === 0) {
    throw new Error('播放列表中未找到任何媒体分片（#EXTINF）。');
  }

  const isFmp4 =
    Boolean(initMap) ||
    segments.every((seg) => /\.(m4s|mp4|m4v|m4a)(\?|$)/i.test(seg.url));

  return {
    type: 'media',
    url: baseUrl,
    segments,
    initMap,
    isFmp4,
    targetDuration,
    totalDuration,
    isLive: !hasEndList,
    hasDiscontinuity,
  };
}
