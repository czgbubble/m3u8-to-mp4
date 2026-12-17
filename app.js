import { parseM3U8, suggestFilename } from './hls-parser.js?v=1.6.0';
import { createStreamingTransmuxer } from './transmuxer.js?v=1.6.0';
import { initCompressorUI } from './compress-ui.js?v=1.6.0';

const APP_VERSION = 'v1.6.0';
const SAMPLE_STREAM_URL = 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8';
const MAX_SEGMENT_RETRIES = 3;
const AUTO_PREVIEW_MAX_BYTES = 40 * 1024 * 1024; // 40 MB on desktop; always opt-in on iOS

const dom = {
  parseForm: document.getElementById('parse-form'),
  urlInput: document.getElementById('m3u8-url'),
  clearUrlBtn: document.getElementById('clear-url-btn'),
  sampleBtn: document.getElementById('sample-btn'),
  parseBtn: document.getElementById('parse-btn'),
  filenameInput: document.getElementById('output-filename'),
  concurrencySelect: document.getElementById('concurrency-select'),
  globalNotice: document.getElementById('global-notice'),

  variantsSection: document.getElementById('variants-section'),
  variantsCount: document.getElementById('variants-count'),
  variantList: document.getElementById('variant-list'),
  variantWarning: document.getElementById('variant-warning'),

  mediaSection: document.getElementById('media-section'),
  mediaFormatBadge: document.getElementById('media-format-badge'),
  statSegments: document.getElementById('stat-segments'),
  statDuration: document.getElementById('stat-duration'),
  statStreamType: document.getElementById('stat-stream-type'),
  statEngine: document.getElementById('stat-engine'),
  rangeStart: document.getElementById('range-start'),
  rangeEnd: document.getElementById('range-end'),
  rangeSummary: document.getElementById('range-summary'),
  mediaWarning: document.getElementById('media-warning'),
  downloadBtn: document.getElementById('download-btn'),
  cancelBtn: document.getElementById('cancel-btn'),

  progressSection: document.getElementById('progress-section'),
  stageText: document.getElementById('stage-text'),
  stagePercent: document.getElementById('stage-percent'),
  progressBar: document.getElementById('progress-bar'),
  progressFill: document.getElementById('progress-fill'),
  metricSegments: document.getElementById('metric-segments'),
  metricBytes: document.getElementById('metric-bytes'),
  metricSpeed: document.getElementById('metric-speed'),
  metricEta: document.getElementById('metric-eta'),
  logDetails: document.getElementById('log-details'),
  logConsole: document.getElementById('log-console'),

  resultSection: document.getElementById('result-section'),
  resultMeta: document.getElementById('result-meta'),
  shareMp4Btn: document.getElementById('share-mp4-btn'),
  saveMp4Link: document.getElementById('save-mp4-link'),
  resultIosHint: document.getElementById('result-ios-hint'),
  previewToggleWrap: document.getElementById('preview-toggle-wrap'),
  loadPreviewBtn: document.getElementById('load-preview-btn'),
  previewFrame: document.getElementById('preview-frame'),
  resetBtn: document.getElementById('reset-btn'),
  previewVideo: document.getElementById('preview-video'),
};

const state = {
  isBusy: false,
  abortController: null,
  masterPlaylist: null,
  selectedVariantIndex: -1,
  mediaPlaylist: null,
  mp4Blob: null,
  mp4ObjectUrl: null,
  outputFilename: 'video.mp4',
  filenameEditedByUser: false,
};

function isIOS() {
  const ua = navigator.userAgent || '';
  return (
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

function isInAppBrowser() {
  const ua = navigator.userAgent || '';
  return /MicroMessenger|QQ\/|Weibo|DingTalk|AliApp|Aweme|BytedanceWebview|FBAN|FBAV|Line\//i.test(ua);
}

/**
 * Feature-detect Web Share API file sharing using a 1-byte dummy file
 * to avoid allocating/touching the real video Blob in memory.
 */
function supportsMp4FileShare() {
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
    return false;
  }
  if (typeof File !== 'function') return false;
  try {
    const dummy = new File([new Uint8Array(1)], 'test.mp4', { type: 'video/mp4' });
    return navigator.canShare({ files: [dummy] });
  } catch {
    return false;
  }
}

// Default to memory-safe concurrency on iOS
if (isIOS()) {
  dom.concurrencySelect.value = '3';
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value.toFixed(idx === 0 ? 0 : value >= 100 ? 1 : 2)} ${units[idx]}`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '00:00';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function formatBandwidth(bps) {
  if (!bps) return '未知码率';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

function normalizeOutputFilename(rawName) {
  const trimmed = (rawName || '').trim();
  if (!trimmed) return 'video.mp4';
  const safe = trimmed.replace(/[\\/:*?"<>|]+/g, '_');
  return /\.mp4$/i.test(safe) ? safe : `${safe}.mp4`;
}

function appendLog(message) {
  const now = new Date();
  const time = now.toTimeString().slice(0, 8);
  dom.logConsole.textContent += `[${time}] ${message}\n`;
  dom.logConsole.scrollTop = dom.logConsole.scrollHeight;
}

function clearLogs() {
  dom.logConsole.textContent = '';
}

function showNotice(element, type, message) {
  if (!message) {
    element.className = 'notice-box hidden';
    element.textContent = '';
    return;
  }
  const icon = type === 'error' ? '!' : type === 'warning' ? '▲' : 'i';
  element.className = `notice-box is-${type}`;
  element.innerHTML = '';
  const iconSpan = document.createElement('span');
  iconSpan.className = 'notice-icon';
  iconSpan.textContent = icon;
  const textSpan = document.createElement('span');
  textSpan.textContent = message;
  element.append(iconSpan, textSpan);
}

function classifyFetchError(err, url) {
  if (err && err.name === 'AbortError') {
    return '任务已取消。';
  }
  const msg = err?.message || String(err);
  if (err instanceof TypeError || /Failed to fetch|NetworkError|Load failed/i.test(msg)) {
    return `请求被浏览器拦截或网络不可达（${url}）。常见原因：目标服务器未开启 CORS 跨域响应头（Access-Control-Allow-Origin），或链接已失效/需 HTTPS 访问。`;
  }
  return msg;
}

function setProgress(percent, stageLabel, statusClass = '') {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  dom.stageText.textContent = stageLabel;
  dom.stagePercent.textContent = `${clamped}%`;
  dom.progressFill.style.width = `${clamped}%`;
  dom.progressFill.className = `progress-fill${statusClass ? ` is-${statusClass}` : ''}`;
  dom.progressBar.setAttribute('aria-valuenow', String(clamped));
}

function revokePreviewUrl() {
  if (state.mp4ObjectUrl) {
    URL.revokeObjectURL(state.mp4ObjectUrl);
    state.mp4ObjectUrl = null;
  }
  state.mp4Blob = null;
  dom.saveMp4Link.setAttribute('href', '#');
  dom.shareMp4Btn.classList.add('hidden');
  dom.previewToggleWrap.classList.add('hidden');
  dom.previewFrame.classList.add('hidden');
  showNotice(dom.resultIosHint, '', '');
  dom.previewVideo.removeAttribute('src');
  dom.previewVideo.load();
}

function setBusy(busy) {
  state.isBusy = busy;
  dom.urlInput.disabled = busy;
  dom.parseBtn.disabled = busy;
  dom.sampleBtn.disabled = busy;
  dom.concurrencySelect.disabled = busy;
  dom.downloadBtn.disabled = busy;
  dom.rangeStart.disabled = busy;
  dom.rangeEnd.disabled = busy;
  dom.clearUrlBtn.classList.toggle('hidden', busy || !dom.urlInput.value);

  const variantButtons = dom.variantList.querySelectorAll('button');
  variantButtons.forEach((btn) => {
    btn.disabled = busy;
  });
}

function triggerBlobDownload(blobUrl, filename) {
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function getSelectedRange() {
  if (!state.mediaPlaylist) return { startIdx: 0, endIdx: 0, count: 0, duration: 0 };
  const total = state.mediaPlaylist.segments.length;
  let start = Number.parseInt(dom.rangeStart.value, 10);
  let end = Number.parseInt(dom.rangeEnd.value, 10);

  if (!Number.isFinite(start) || start < 1) start = 1;
  if (!Number.isFinite(end) || end > total) end = total;
  if (start > total) start = total;
  if (end < start) end = start;

  let duration = 0;
  for (let i = start - 1; i < end; i++) {
    duration += state.mediaPlaylist.segments[i].duration || 0;
  }

  return {
    startIdx: start - 1,
    endIdx: end - 1,
    startNum: start,
    endNum: end,
    count: end - start + 1,
    duration,
    isPartial: start > 1 || end < total,
  };
}

function updateRangeSummary() {
  if (!state.mediaPlaylist) return;
  const r = getSelectedRange();
  dom.rangeSummary.textContent = `已选 ${r.count} 个分片（约 ${formatDuration(r.duration)}）`;
}

async function fetchText(url, signal) {
  let response;
  try {
    response = await fetch(url, { mode: 'cors', credentials: 'omit', signal });
  } catch (err) {
    throw new Error(classifyFetchError(err, url));
  }
  if (!response.ok) {
    throw new Error(`拉取播放列表失败：HTTP ${response.status} ${response.statusText || ''}`.trim());
  }
  return {
    text: await response.text(),
    finalUrl: response.url || url,
  };
}

async function fetchBinaryWithRetry(url, byteRange, signal, onRetryLog) {
  const headers = {};
  if (byteRange) {
    headers.Range = `bytes=${byteRange.start}-${byteRange.end}`;
  }

  let lastError = null;
  for (let attempt = 1; attempt <= MAX_SEGMENT_RETRIES; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('用户取消了操作', 'AbortError');
    }

    try {
      const response = await fetch(url, {
        mode: 'cors',
        credentials: 'omit',
        headers,
        signal,
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const buffer = await response.arrayBuffer();
      return new Uint8Array(buffer);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      lastError = err;
      if (attempt < MAX_SEGMENT_RETRIES) {
        if (onRetryLog) {
          onRetryLog(`分片下载重试 (${attempt}/${MAX_SEGMENT_RETRIES - 1})：${url}`);
        }
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
  }

  throw new Error(classifyFetchError(lastError, url));
}

function renderVariants(masterPlaylist) {
  dom.variantList.innerHTML = '';
  dom.variantsCount.textContent = `${masterPlaylist.variants.length} 个清晰度`;

  masterPlaylist.variants.forEach((variant, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'variant-item';
    btn.dataset.index = String(idx);

    const top = document.createElement('div');
    top.className = 'variant-top';

    const resSpan = document.createElement('span');
    resSpan.className = 'variant-res';
    resSpan.textContent = variant.resolution
      ? `${variant.resolution}${variant.frameRate ? ` · ${Math.round(variant.frameRate)}fps` : ''}`
      : variant.name || `轨道 #${idx + 1}`;

    const brSpan = document.createElement('span');
    brSpan.className = 'variant-bitrate';
    brSpan.textContent = formatBandwidth(variant.bandwidth);

    top.append(resSpan, brSpan);

    const codecsDiv = document.createElement('div');
    codecsDiv.className = 'variant-codecs';
    codecsDiv.textContent = variant.codecs || '标准 HLS 轨道';

    btn.append(top, codecsDiv);
    btn.addEventListener('click', () => {
      if (!state.isBusy) {
        selectVariant(idx);
      }
    });

    dom.variantList.appendChild(btn);
  });

  dom.variantsSection.classList.remove('hidden');
}

function renderMediaSummary(mediaPlaylist) {
  state.mediaPlaylist = mediaPlaylist;
  const total = mediaPlaylist.segments.length;

  dom.statSegments.textContent = `${total} 个`;
  dom.statDuration.textContent = formatDuration(mediaPlaylist.totalDuration);
  dom.statStreamType.textContent = mediaPlaylist.isLive ? '直播 / 滚动流' : '点播 VOD';
  dom.statEngine.textContent = mediaPlaylist.isFmp4 ? '转标准 MP4' : 'mux.js → 标准 MP4';
  dom.mediaFormatBadge.textContent = mediaPlaylist.isFmp4 ? 'fMP4 (.m4s)' : 'MPEG-TS (.ts)';

  dom.rangeStart.min = '1';
  dom.rangeStart.max = String(total);
  dom.rangeStart.value = '1';
  dom.rangeEnd.min = '1';
  dom.rangeEnd.max = String(total);
  dom.rangeEnd.value = String(total);
  updateRangeSummary();

  const warnings = [];
  if (mediaPlaylist.isLive) {
    warnings.push('该播放列表缺少 #EXT-X-ENDLIST（可能为直播流），仅会下载当前列表中的分片。');
  }
  if (mediaPlaylist.hasDiscontinuity) {
    warnings.push('播放列表包含 #EXT-X-DISCONTINUITY 断点标记，封装时会自动重置并对齐音画时间轴。');
  }
  if (isIOS() && (total > 150 || mediaPlaylist.totalDuration > 720)) {
    warnings.push(
      '提示：该视频分片较多。iOS 浏览器单标签页内存有限（通常约 150~250MB），如完整下载触发页面刷新，建议在上方「下载分片范围」里分段下载或选择较低清晰度。'
    );
  }

  showNotice(dom.mediaWarning, 'warning', warnings.join(' '));
  dom.mediaSection.classList.remove('hidden');
}

async function selectVariant(index) {
  if (!state.masterPlaylist) return;
  const variant = state.masterPlaylist.variants[index];
  if (!variant) return;

  state.selectedVariantIndex = index;
  const buttons = dom.variantList.querySelectorAll('.variant-item');
  buttons.forEach((btn, i) => {
    btn.classList.toggle('is-selected', i === index);
  });

  if (variant.hasExternalAudioUri) {
    showNotice(
      dom.variantWarning,
      'warning',
      '检测到该清晰度引用了独立分离的音轨（#EXT-X-MEDIA:TYPE=AUDIO）。当前 mux.js 模式仅封装视频轨道分片，导出文件可能没有声音。'
    );
  } else {
    showNotice(dom.variantWarning, '', '');
  }

  showNotice(dom.globalNotice, '', '');
  dom.resultSection.classList.add('hidden');
  revokePreviewUrl();

  setBusy(true);
  try {
    const { text, finalUrl } = await fetchText(variant.url);
    const parsed = parseM3U8(text, finalUrl);
    if (parsed.type !== 'media') {
      throw new Error('选中的清晰度地址未返回有效的媒体分片列表。');
    }
    renderMediaSummary(parsed);
  } catch (err) {
    dom.mediaSection.classList.add('hidden');
    showNotice(dom.globalNotice, 'error', err.message || String(err));
  } finally {
    setBusy(false);
  }
}

async function handleParseSubmit(event) {
  event.preventDefault();
  if (state.isBusy) return;

  const rawUrl = dom.urlInput.value.trim();
  if (!rawUrl) {
    showNotice(dom.globalNotice, 'error', '请先输入有效的 .m3u8 链接。');
    dom.urlInput.focus();
    return;
  }

  let validatedUrl;
  try {
    validatedUrl = new URL(rawUrl);
    if (validatedUrl.protocol !== 'http:' && validatedUrl.protocol !== 'https:') {
      throw new Error('unsupported protocol');
    }
  } catch {
    showNotice(dom.globalNotice, 'error', '链接格式不正确，请输入以 http:// 或 https:// 开头的完整 URL。');
    dom.urlInput.focus();
    return;
  }

  showNotice(dom.globalNotice, '', '');
  showNotice(dom.variantWarning, '', '');
  showNotice(dom.mediaWarning, '', '');
  dom.variantsSection.classList.add('hidden');
  dom.mediaSection.classList.add('hidden');
  dom.progressSection.classList.add('hidden');
  dom.resultSection.classList.add('hidden');
  revokePreviewUrl();

  state.masterPlaylist = null;
  state.selectedVariantIndex = -1;
  state.mediaPlaylist = null;

  if (!state.filenameEditedByUser || !dom.filenameInput.value.trim()) {
    dom.filenameInput.value = suggestFilename(validatedUrl.href);
  }

  setBusy(true);
  dom.parseBtn.textContent = '解析中...';

  try {
    const { text, finalUrl } = await fetchText(validatedUrl.href);
    const parsed = parseM3U8(text, finalUrl);

    if (parsed.type === 'master') {
      state.masterPlaylist = parsed;
      renderVariants(parsed);
      setBusy(false);
      dom.parseBtn.textContent = '解析链接';
      await selectVariant(0);
      return;
    }

    renderMediaSummary(parsed);
  } catch (err) {
    showNotice(dom.globalNotice, 'error', err.message || String(err));
  } finally {
    setBusy(false);
    dom.parseBtn.textContent = '解析链接';
  }
}

async function handleDownloadAndTransmux() {
  if (state.isBusy || !state.mediaPlaylist) return;

  const playlist = state.mediaPlaylist;
  const range = getSelectedRange();
  dom.rangeStart.value = String(range.startNum);
  dom.rangeEnd.value = String(range.endNum);
  updateRangeSummary();

  const targetSegments = playlist.segments.slice(range.startIdx, range.endIdx + 1);
  const totalSegments = targetSegments.length;
  const concurrency = Math.max(1, Number.parseInt(dom.concurrencySelect.value, 10) || 3);

  let outputFilename = normalizeOutputFilename(dom.filenameInput.value);
  if (range.isPartial && !/_p\d+-\d+\.mp4$/i.test(outputFilename)) {
    outputFilename = outputFilename.replace(/\.mp4$/i, `_p${range.startNum}-${range.endNum}.mp4`);
  }
  state.outputFilename = outputFilename;

  showNotice(dom.globalNotice, '', '');
  dom.resultSection.classList.add('hidden');
  revokePreviewUrl();
  clearLogs();

  const abortController = new AbortController();
  state.abortController = abortController;
  const { signal } = abortController;

  setBusy(true);
  dom.cancelBtn.classList.remove('hidden');
  dom.progressSection.classList.remove('hidden');
  setProgress(0, '准备边下边封装...');
  dom.metricSegments.textContent = `0 / ${totalSegments}`;
  dom.metricBytes.textContent = '0 MB';
  dom.metricSpeed.textContent = '-';
  dom.metricEta.textContent = '-';

  const startTime = performance.now();
  appendLog(`版本：${APP_VERSION} · 开始处理：${playlist.url}`);
  appendLog(
    `分片范围：${range.startNum}~${range.endNum}（共 ${totalSegments} 个），并发数：${concurrency}，输出：${outputFilename}`
  );

  let streamer = null;

  try {
    // 1. Optional fMP4 init map
    let initMapData = null;
    if (playlist.initMap) {
      appendLog(`下载 fMP4 初始化头（#EXT-X-MAP）：${playlist.initMap.url}`);
      initMapData = await fetchBinaryWithRetry(
        playlist.initMap.url,
        playlist.initMap.byteRange,
        signal,
        appendLog
      );
    }

    // 2. Create incremental streaming transmuxer (frees raw segments immediately as they arrive)
    streamer = createStreamingTransmuxer({
      initMapData,
      isFmp4: playlist.isFmp4,
      onLog: appendLog,
      // Smaller 4 MB blob compaction batches on iOS to keep JS heap minimal
      blobBatchBytes: isIOS() ? 4 * 1024 * 1024 : 8 * 1024 * 1024,
    });
    initMapData = null;

    // 3. Sliding-window concurrent download + sequential in-order transmux
    const readyMap = new Map();
    const maxWindow = Math.max(concurrency * 2, 4);
    let nextFetchIdx = 0;
    let nextTransmuxIdx = 0;
    let downloadedCount = 0;
    let downloadedBytes = 0;
    let fatalError = null;
    let draining = false;

    const windowWaiters = [];
    const wakeWindowWaiters = () => {
      while (windowWaiters.length > 0) {
        const resolve = windowWaiters.shift();
        resolve();
      }
    };

    const waitForWindowSlot = () =>
      new Promise((resolve) => {
        if (signal.aborted || fatalError || nextFetchIdx - nextTransmuxIdx < maxWindow) {
          resolve();
          return;
        }
        windowWaiters.push(resolve);
      });

    const updateProgressMetrics = () => {
      const elapsedSec = Math.max(0.05, (performance.now() - startTime) / 1000);
      const speedBps = downloadedBytes / elapsedSec;
      const pct = ((downloadedCount * 0.7 + nextTransmuxIdx * 0.3) / totalSegments) * 99;

      setProgress(
        pct,
        `边下边封装 · 已下 ${downloadedCount}/${totalSegments} · 已封 ${nextTransmuxIdx}/${totalSegments}`
      );
      dom.metricSegments.textContent = `${nextTransmuxIdx} / ${totalSegments}`;
      dom.metricBytes.textContent = formatBytes(downloadedBytes);
      dom.metricSpeed.textContent = `${formatBytes(speedBps)}/s`;

      if (downloadedCount > 0 && downloadedCount < totalSegments) {
        const remaining = totalSegments - downloadedCount;
        dom.metricEta.textContent = formatDuration((elapsedSec / downloadedCount) * remaining);
      } else {
        dom.metricEta.textContent = '收尾中';
      }
    };

    const drainReadySegments = async () => {
      if (draining) return;
      draining = true;
      try {
        while (readyMap.has(nextTransmuxIdx)) {
          if (signal.aborted || fatalError) break;
          const segData = readyMap.get(nextTransmuxIdx);
          readyMap.delete(nextTransmuxIdx);

          // Feed into mux.js immediately and drop reference right away
          const segMeta = targetSegments[nextTransmuxIdx];
          streamer.pushSegment(segData, {
            discontinuity: Boolean(segMeta?.discontinuity),
          });
          nextTransmuxIdx++;
          updateProgressMetrics();
          wakeWindowWaiters();

          // Yield every 2 segments so browser stays responsive and can GC promptly
          if (nextTransmuxIdx % 2 === 0) {
            await new Promise((r) => setTimeout(r, 0));
          }
        }
      } catch (err) {
        fatalError = err;
        abortController.abort();
        wakeWindowWaiters();
      } finally {
        draining = false;
      }
    };

    const worker = async () => {
      while (true) {
        if (signal.aborted || fatalError) break;

        while (nextFetchIdx - nextTransmuxIdx >= maxWindow && !signal.aborted && !fatalError) {
          await waitForWindowSlot();
        }
        if (signal.aborted || fatalError) break;

        const current = nextFetchIdx++;
        if (current >= totalSegments) break;

        const seg = targetSegments[current];
        let data;
        try {
          data = await fetchBinaryWithRetry(seg.url, seg.byteRange, signal, appendLog);
        } catch (err) {
          if (!fatalError) fatalError = err;
          abortController.abort();
          wakeWindowWaiters();
          throw err;
        }
        if (signal.aborted || fatalError) break;

        readyMap.set(current, data);
        downloadedCount++;
        downloadedBytes += data.byteLength;
        updateProgressMetrics();

        // Drain contiguous ready segments into mux.js immediately
        await drainReadySegments();
      }
    };

    const workerCount = Math.min(concurrency, totalSegments);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    // Final drain in case any segments arrived right as workers exited
    await drainReadySegments();
    readyMap.clear();

    if (fatalError) {
      throw fatalError;
    }
    if (signal.aborted) {
      throw new DOMException('用户取消了操作', 'AbortError');
    }

    // 4. Finalize MP4 Blob (internal mux.js buffers are freed inside finish())
    setProgress(99, '正在生成最终 MP4 文件...');
    const result = streamer.finish();
    streamer = null;

    const mp4Blob = result.blob;
    state.mp4Blob = mp4Blob;
    state.mp4ObjectUrl = URL.createObjectURL(mp4Blob);

    const totalElapsed = ((performance.now() - startTime) / 1000).toFixed(1);
    setProgress(100, 'MP4 封装完成', 'success');
    dom.metricEta.textContent = `耗时 ${totalElapsed}s`;

    const modeLabel =
      result.mode === 'muxjs-standard-mp4'
        ? 'mux.js → 标准 MP4 (faststart)'
        : result.mode === 'fmp4-standard-mp4'
          ? 'fMP4 → 标准 MP4 (faststart)'
          : 'fMP4 流式合并';

    appendLog(
      `封装成功！模式：${modeLabel}，最终大小：${formatBytes(mp4Blob.size)}，总耗时 ${totalElapsed} 秒。`
    );

    if (result.syncStats) {
      const s = result.syncStats;
      const syncParts = [];
      if (s.videoAdjustments > 0) syncParts.push(`视频时间戳校准 ${s.videoAdjustments} 次`);
      if (s.audioSilentFramesAdded > 0) syncParts.push(`音频补静音帧 ${s.audioSilentFramesAdded} 帧`);
      if (s.audioOverlapFramesSkipped > 0) syncParts.push(`音频去重叠帧 ${s.audioOverlapFramesSkipped} 帧`);
      if (s.discontinuities > 0) syncParts.push(`处理断点衔接 ${s.discontinuities} 处`);
      if (syncParts.length > 0) {
        appendLog(`音画同步校准：${syncParts.join('，')}。`);
      }
    }

    // Configure native <a download> link
    dom.saveMp4Link.href = state.mp4ObjectUrl;
    dom.saveMp4Link.download = outputFilename;

    const shareSupported = supportsMp4FileShare();
    dom.shareMp4Btn.classList.toggle('hidden', !shareSupported);
    dom.saveMp4Link.classList.toggle('btn-primary', !shareSupported);
    dom.saveMp4Link.classList.toggle('btn-secondary', shareSupported);

    if (isIOS()) {
      if (isInAppBrowser()) {
        showNotice(
          dom.resultIosHint,
          'warning',
          '检测到当前为 App 内置浏览器，可能会拦截视频保存。请点击右上角菜单选择「在 Safari 浏览器中打开」后再保存。'
        );
      } else if (shareSupported) {
        showNotice(
          dom.resultIosHint,
          'info',
          '已封装为标准 MP4（兼容 iPhone 相册）。点击上方「存到相册 / 分享」选择「存储视频」即可保存到相册，或选「存储到“文件”」。'
        );
      } else {
        showNotice(
          dom.resultIosHint,
          'info',
          '已封装为标准 MP4。iOS 浏览器不支持自动弹出下载，请直接点击上方「下载 MP4 文件」按钮保存。'
        );
      }
    } else {
      showNotice(dom.resultIosHint, '', '');
    }

    dom.resultMeta.textContent = `${outputFilename} · ${formatBytes(mp4Blob.size)} · 耗时 ${totalElapsed}s`;

    // On iOS or large files, keep <video> opt-in to avoid WebKit AVFoundation OOM reload!
    if (isIOS() || mp4Blob.size > AUTO_PREVIEW_MAX_BYTES) {
      dom.previewFrame.classList.add('hidden');
      dom.previewToggleWrap.classList.remove('hidden');
    } else {
      dom.previewToggleWrap.classList.add('hidden');
      dom.previewVideo.src = state.mp4ObjectUrl;
      dom.previewFrame.classList.remove('hidden');
    }

    dom.resultSection.classList.remove('hidden');
    dom.resultSection.scrollIntoView({ behavior: 'smooth', block: 'start' });

    if (!isIOS()) {
      triggerBlobDownload(state.mp4ObjectUrl, outputFilename);
    }
  } catch (err) {
    if (streamer) {
      streamer.dispose();
      streamer = null;
    }

    if (err?.name === 'AbortError') {
      setProgress(0, '任务已取消');
      appendLog('用户主动取消了下载/封装任务。');
    } else {
      const msg = err?.message || String(err);
      setProgress(100, '处理失败', 'error');
      appendLog(`错误：${msg}`);
      dom.logDetails.open = true;
      showNotice(dom.globalNotice, 'error', msg);
    }
  } finally {
    state.abortController = null;
    dom.cancelBtn.classList.add('hidden');
    setBusy(false);
  }
}

function handleCancel() {
  if (state.abortController) {
    state.abortController.abort();
  }
}

function handleReset() {
  if (state.isBusy) return;
  revokePreviewUrl();
  state.masterPlaylist = null;
  state.selectedVariantIndex = -1;
  state.mediaPlaylist = null;
  state.filenameEditedByUser = false;

  dom.urlInput.value = '';
  dom.filenameInput.value = '';
  dom.clearUrlBtn.classList.add('hidden');
  showNotice(dom.globalNotice, '', '');
  showNotice(dom.variantWarning, '', '');
  showNotice(dom.mediaWarning, '', '');
  dom.variantsSection.classList.add('hidden');
  dom.mediaSection.classList.add('hidden');
  dom.progressSection.classList.add('hidden');
  dom.resultSection.classList.add('hidden');
  clearLogs();
  dom.urlInput.focus();
}

// Event bindings
dom.parseForm.addEventListener('submit', handleParseSubmit);
dom.downloadBtn.addEventListener('click', handleDownloadAndTransmux);
dom.cancelBtn.addEventListener('click', handleCancel);
dom.resetBtn.addEventListener('click', handleReset);

dom.rangeStart.addEventListener('input', updateRangeSummary);
dom.rangeEnd.addEventListener('input', updateRangeSummary);

dom.loadPreviewBtn.addEventListener('click', () => {
  if (!state.mp4ObjectUrl) return;
  dom.previewToggleWrap.classList.add('hidden');
  dom.previewVideo.src = state.mp4ObjectUrl;
  dom.previewFrame.classList.remove('hidden');
});

dom.shareMp4Btn.addEventListener('click', async () => {
  if (!state.mp4Blob) return;
  try {
    const file = new File([state.mp4Blob], state.outputFilename, { type: 'video/mp4' });
    await navigator.share({
      files: [file],
      title: state.outputFilename,
    });
  } catch (err) {
    if (err?.name !== 'AbortError') {
      appendLog(`系统分享失败（${err?.message || err}），请改用「下载 MP4 文件」按钮。`);
      showNotice(
        dom.resultIosHint,
        'warning',
        '当前环境无法调起系统分享菜单，请直接点击「下载 MP4 文件」按钮保存。'
      );
    }
  }
});

dom.saveMp4Link.addEventListener('click', (event) => {
  if (!state.mp4ObjectUrl) {
    event.preventDefault();
  }
});

dom.urlInput.addEventListener('input', () => {
  dom.clearUrlBtn.classList.toggle('hidden', !dom.urlInput.value || state.isBusy);
});

dom.clearUrlBtn.addEventListener('click', () => {
  dom.urlInput.value = '';
  dom.clearUrlBtn.classList.add('hidden');
  dom.urlInput.focus();
});

dom.filenameInput.addEventListener('input', () => {
  state.filenameEditedByUser = dom.filenameInput.value.trim().length > 0;
});

dom.sampleBtn.addEventListener('click', () => {
  if (state.isBusy) return;
  dom.urlInput.value = SAMPLE_STREAM_URL;
  dom.clearUrlBtn.classList.remove('hidden');
  state.filenameEditedByUser = true;
  dom.filenameInput.value = 'big_buck_bunny.mp4';
  dom.parseForm.requestSubmit();
});

// ================= Top Dual-Mode Tab Switcher =================
const tabM3u8 = document.getElementById('tab-m3u8');
const tabCompress = document.getElementById('tab-compress');
const panelM3u8 = document.getElementById('panel-m3u8');
const panelCompress = document.getElementById('panel-compress');

function switchMainTab(mode, updateHash = true) {
  const isCompress = mode === 'compress';
  tabM3u8.classList.toggle('is-active', !isCompress);
  tabM3u8.setAttribute('aria-selected', String(!isCompress));
  tabCompress.classList.toggle('is-active', isCompress);
  tabCompress.setAttribute('aria-selected', String(isCompress));

  panelM3u8.classList.toggle('hidden', isCompress);
  panelCompress.classList.toggle('hidden', !isCompress);

  if (updateHash && typeof history?.replaceState === 'function') {
    history.replaceState(null, '', isCompress ? '#compress' : '#m3u8');
  }
}

tabM3u8.addEventListener('click', () => switchMainTab('m3u8'));
tabCompress.addEventListener('click', () => switchMainTab('compress'));

if (location.hash === '#compress') {
  switchMainTab('compress', false);
}

// Initialize Video Compressor Tab UI
initCompressorUI({
  isIOS,
  isInAppBrowser,
  supportsMp4FileShare,
  formatBytes,
  formatDuration,
  showNotice,
  triggerBlobDownload,
});
