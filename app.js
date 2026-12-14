import { parseM3U8, suggestFilename } from './hls-parser.js?v=1.1.0';
import { transmuxToMp4Parts } from './transmuxer.js?v=1.1.0';

const APP_VERSION = 'v1.1.0';
const SAMPLE_STREAM_URL = 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8';
const MAX_SEGMENT_RETRIES = 3;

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
  mediaWarning: document.getElementById('media-warning'),
  downloadBtn: document.getElementById('download-btn'),
  cancelBtn: document.getElementById('cancel-btn'),
  fallbackTsBtn: document.getElementById('fallback-ts-btn'),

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
  resetBtn: document.getElementById('reset-btn'),
  previewVideo: document.getElementById('preview-video'),
};

const state = {
  isBusy: false,
  abortController: null,
  masterPlaylist: null,
  selectedVariantIndex: -1,
  mediaPlaylist: null,
  lastDownloadedSegments: null,
  mp4Blob: null,
  mp4ObjectUrl: null,
  outputFilename: 'video.mp4',
  filenameEditedByUser: false,
};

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

function canShareMp4File(blob, filename) {
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
    return false;
  }
  if (typeof File !== 'function') return false;
  try {
    const file = new File([blob], filename, { type: 'video/mp4' });
    return navigator.canShare({ files: [file] });
  } catch {
    return false;
  }
}

function revokePreviewUrl() {
  if (state.mp4ObjectUrl) {
    URL.revokeObjectURL(state.mp4ObjectUrl);
    state.mp4ObjectUrl = null;
  }
  dom.saveMp4Link.setAttribute('href', '#');
  dom.shareMp4Btn.classList.add('hidden');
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
  dom.clearUrlBtn.classList.toggle('hidden', busy || !dom.urlInput.value);

  const variantButtons = dom.variantList.querySelectorAll('button');
  variantButtons.forEach((btn) => {
    btn.disabled = busy;
  });
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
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
  state.lastDownloadedSegments = null;
  dom.fallbackTsBtn.classList.add('hidden');

  dom.statSegments.textContent = `${mediaPlaylist.segments.length} 个`;
  dom.statDuration.textContent = formatDuration(mediaPlaylist.totalDuration);
  dom.statStreamType.textContent = mediaPlaylist.isLive ? '直播 / 滚动流' : '点播 VOD';
  dom.statEngine.textContent = mediaPlaylist.isFmp4 ? 'fMP4 直接合并' : 'mux.js 无损封装';
  dom.mediaFormatBadge.textContent = mediaPlaylist.isFmp4 ? 'fMP4 (.m4s)' : 'MPEG-TS (.ts)';

  const warnings = [];
  if (mediaPlaylist.isLive) {
    warnings.push('该播放列表缺少 #EXT-X-ENDLIST（可能为直播流），仅会下载当前列表中的分片。');
  }
  if (mediaPlaylist.hasDiscontinuity) {
    warnings.push('播放列表包含 #EXT-X-DISCONTINUITY 断点标记，部分播放器在断点处可能出现轻微时间轴跳变。');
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

  // Reset previous state
  showNotice(dom.globalNotice, '', '');
  showNotice(dom.variantWarning, '', '');
  showNotice(dom.mediaWarning, '', '');
  dom.variantsSection.classList.add('hidden');
  dom.mediaSection.classList.add('hidden');
  dom.progressSection.classList.add('hidden');
  dom.resultSection.classList.add('hidden');
  dom.fallbackTsBtn.classList.add('hidden');
  revokePreviewUrl();

  state.masterPlaylist = null;
  state.selectedVariantIndex = -1;
  state.mediaPlaylist = null;
  state.lastDownloadedSegments = null;
  state.mp4Blob = null;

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
      // Automatically load the highest quality variant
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
  const totalSegments = playlist.segments.length;
  const concurrency = Math.max(1, Number.parseInt(dom.concurrencySelect.value, 10) || 6);
  const outputFilename = normalizeOutputFilename(dom.filenameInput.value);
  state.outputFilename = outputFilename;
  dom.filenameInput.value = outputFilename;

  showNotice(dom.globalNotice, '', '');
  dom.resultSection.classList.add('hidden');
  dom.fallbackTsBtn.classList.add('hidden');
  revokePreviewUrl();
  clearLogs();

  const abortController = new AbortController();
  state.abortController = abortController;
  const { signal } = abortController;

  setBusy(true);
  dom.cancelBtn.classList.remove('hidden');
  dom.progressSection.classList.remove('hidden');
  setProgress(0, '准备下载分片...');
  dom.metricSegments.textContent = `0 / ${totalSegments}`;
  dom.metricBytes.textContent = '0 MB';
  dom.metricSpeed.textContent = '-';
  dom.metricEta.textContent = '-';

  const startTime = performance.now();
  appendLog(`版本：${APP_VERSION} · 开始处理：${playlist.url}`);
  appendLog(`分片总数：${totalSegments}，并发数：${concurrency}，输出文件：${outputFilename}`);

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

    // 2. Concurrent segment download
    const segmentBuffers = new Array(totalSegments);
    let nextIdx = 0;
    let completed = 0;
    let downloadedBytes = initMapData ? initMapData.byteLength : 0;

    const updateDownloadMetrics = () => {
      const elapsedSec = Math.max(0.05, (performance.now() - startTime) / 1000);
      const speedBps = downloadedBytes / elapsedSec;
      const downloadRatio = completed / totalSegments;
      const weightedPercent = downloadRatio * 85; // 0% -> 85% download, 85% -> 100% transmux

      setProgress(weightedPercent, `正在并发下载分片 (${completed}/${totalSegments})...`);
      dom.metricSegments.textContent = `${completed} / ${totalSegments}`;
      dom.metricBytes.textContent = formatBytes(downloadedBytes);
      dom.metricSpeed.textContent = `${formatBytes(speedBps)}/s`;

      if (completed > 0 && completed < totalSegments) {
        const remainingSegments = totalSegments - completed;
        const avgSecPerSeg = elapsedSec / completed;
        dom.metricEta.textContent = formatDuration(remainingSegments * avgSecPerSeg);
      } else if (completed === totalSegments) {
        dom.metricEta.textContent = '00:00';
      }
    };

    const worker = async () => {
      while (true) {
        if (signal.aborted) {
          throw new DOMException('用户取消了操作', 'AbortError');
        }
        const current = nextIdx++;
        if (current >= totalSegments) break;

        const seg = playlist.segments[current];
        const data = await fetchBinaryWithRetry(seg.url, seg.byteRange, signal, appendLog);
        segmentBuffers[current] = data;
        completed++;
        downloadedBytes += data.byteLength;
        updateDownloadMetrics();
      }
    };

    const workerCount = Math.min(concurrency, totalSegments);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    state.lastDownloadedSegments = segmentBuffers;
    appendLog(`分片全部下载完成，总大小 ${formatBytes(downloadedBytes)}。`);

    // 3. Transmux to MP4 using mux.js (or fMP4 passthrough)
    setProgress(86, '正在使用 mux.js 无损封装 MP4...');
    dom.metricEta.textContent = '封装中';

    const result = await transmuxToMp4Parts({
      segments: segmentBuffers,
      initMapData,
      isFmp4: playlist.isFmp4,
      signal,
      onLog: appendLog,
      onProgress: (done, total) => {
        const pct = 86 + (done / total) * 14;
        setProgress(pct, `正在无损封装 MP4 (${done}/${total})...`);
      },
    });

    const mp4Blob = new Blob(result.parts, { type: 'video/mp4' });
    state.mp4Blob = mp4Blob;
    state.mp4ObjectUrl = URL.createObjectURL(mp4Blob);
    // Free raw segment buffers immediately to reduce memory pressure on iOS Safari
    state.lastDownloadedSegments = null;

    const totalElapsed = ((performance.now() - startTime) / 1000).toFixed(1);
    setProgress(100, 'MP4 封装完成', 'success');
    dom.metricEta.textContent = `耗时 ${totalElapsed}s`;

    appendLog(
      `封装成功！模式：${result.mode === 'fmp4-passthrough' ? 'fMP4 直接合并' : 'mux.js 无损重封装'}，最终文件大小：${formatBytes(mp4Blob.size)}，总耗时 ${totalElapsed} 秒。`
    );

    // Configure native <a download> link using persistent object URL
    dom.saveMp4Link.href = state.mp4ObjectUrl;
    dom.saveMp4Link.download = outputFilename;

    // Show Web Share button (Save to Photos / Files) when supported (e.g. iOS Safari)
    const shareSupported = canShareMp4File(mp4Blob, outputFilename);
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
          'iOS 浏览器不支持自动弹出下载。请点击上方「存到相册 / 分享」（在系统菜单中选择「存储视频」或「存储到“文件”」），或点击「下载 MP4 文件」。'
        );
      } else {
        showNotice(
          dom.resultIosHint,
          'info',
          'iOS 浏览器不支持自动弹出下载，请手动点击上方「下载 MP4 文件」按钮保存。'
        );
      }
    } else {
      showNotice(dom.resultIosHint, '', '');
    }

    // Render result & preview and scroll into view on mobile
    dom.resultMeta.textContent = `${outputFilename} · ${formatBytes(mp4Blob.size)} · 耗时 ${totalElapsed}s`;
    dom.previewVideo.src = state.mp4ObjectUrl;
    dom.resultSection.classList.remove('hidden');
    dom.resultSection.scrollIntoView({ behavior: 'smooth', block: 'start' });

    // On desktop browsers, trigger automatic download (iOS blocks async programmatic downloads)
    if (!isIOS()) {
      triggerBlobDownload(mp4Blob, outputFilename);
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      setProgress(0, '任务已取消');
      appendLog('用户主动取消了下载/封装任务。');
    } else {
      const msg = err?.message || String(err);
      setProgress(100, '处理失败', 'error');
      appendLog(`错误：${msg}`);
      dom.logDetails.open = true;
      showNotice(dom.globalNotice, 'error', msg);

      // If all segments downloaded fine but mux.js failed (e.g. HEVC codec), offer raw TS download
      if (state.lastDownloadedSegments && !playlist.isFmp4) {
        dom.fallbackTsBtn.classList.remove('hidden');
      }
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

function handleFallbackTsDownload() {
  if (!state.lastDownloadedSegments) return;
  const tsBlob = new Blob(state.lastDownloadedSegments, { type: 'video/mp2t' });
  const tsFilename = state.outputFilename.replace(/\.mp4$/i, '.ts');
  triggerBlobDownload(tsBlob, tsFilename);
  appendLog(`已导出原始合并 TS 文件：${tsFilename}（${formatBytes(tsBlob.size)}）`);
}

function handleReset() {
  if (state.isBusy) return;
  revokePreviewUrl();
  state.masterPlaylist = null;
  state.selectedVariantIndex = -1;
  state.mediaPlaylist = null;
  state.lastDownloadedSegments = null;
  state.mp4Blob = null;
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
  dom.fallbackTsBtn.classList.add('hidden');
  clearLogs();
  dom.urlInput.focus();
}

// Event bindings
dom.parseForm.addEventListener('submit', handleParseSubmit);
dom.downloadBtn.addEventListener('click', handleDownloadAndTransmux);
dom.cancelBtn.addEventListener('click', handleCancel);
dom.fallbackTsBtn.addEventListener('click', handleFallbackTsDownload);
dom.resetBtn.addEventListener('click', handleReset);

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
