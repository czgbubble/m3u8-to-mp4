import {
  compressVideoFile,
  computeBitrateFromTargetMB,
  computeTargetDimensions,
  estimateOutputBytes,
  inspectVideoFile,
  isWebCodecsSupported,
} from './video-compressor.js?v=1.5.0';

const APP_VERSION = 'v1.5.0';
const AUTO_PREVIEW_MAX_BYTES = 40 * 1024 * 1024;

let mp4boxPromise = null;
let mp4MuxerPromise = null;

function resolveGlobalMP4Box() {
  if (!globalThis.MP4Box) return null;
  return {
    createFile: globalThis.MP4Box.createFile,
    DataStream: globalThis.MP4Box.DataStream || globalThis.DataStream,
  };
}

function loadMP4Box() {
  const existing = resolveGlobalMP4Box();
  if (existing) return Promise.resolve(existing);
  if (mp4boxPromise) return mp4boxPromise;

  mp4boxPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = './vendor/mp4box.all.min.js?v=1.5.0';
    script.async = true;
    script.onload = () => {
      const resolved = resolveGlobalMP4Box();
      if (resolved && resolved.DataStream) {
        resolve(resolved);
      } else {
        mp4boxPromise = null;
        reject(new Error('MP4Box 模块加载失败，请刷新页面重试。'));
      }
    };
    script.onerror = () => {
      mp4boxPromise = null;
      reject(new Error('无法加载本地 MP4Box 解封装库，请检查网络或刷新重试。'));
    };
    document.head.appendChild(script);
  });
  return mp4boxPromise;
}

function loadMp4Muxer() {
  if (!mp4MuxerPromise) {
    mp4MuxerPromise = import('./vendor/mp4-muxer.mjs?v=1.5.0');
  }
  return mp4MuxerPromise;
}

export function initCompressorUI({
  isIOS,
  isInAppBrowser,
  supportsMp4FileShare,
  formatBytes,
  formatDuration,
  showNotice,
  triggerBlobDownload,
}) {
  const dom = {
    compatNotice: document.getElementById('compress-compat-notice'),
    dropzone: document.getElementById('compress-dropzone'),
    fileInput: document.getElementById('compress-file-input'),
    fileNotice: document.getElementById('compress-notice'),

    configSection: document.getElementById('compress-config-section'),
    fileNameBadge: document.getElementById('compress-file-badge'),
    statSize: document.getElementById('compress-stat-size'),
    statRes: document.getElementById('compress-stat-res'),
    statDuration: document.getElementById('compress-stat-duration'),
    statBitrate: document.getElementById('compress-stat-bitrate'),

    modeSizeBtn: document.getElementById('compress-mode-size'),
    modeBitrateBtn: document.getElementById('compress-mode-bitrate'),
    sizeControlGroup: document.getElementById('compress-size-group'),
    bitrateControlGroup: document.getElementById('compress-bitrate-group'),

    targetMbInput: document.getElementById('compress-target-mb'),
    sizePresetBtns: document.querySelectorAll('[data-size-preset]'),
    bitrateSlider: document.getElementById('compress-bitrate-slider'),
    bitrateValueLabel: document.getElementById('compress-bitrate-label'),
    estimateHint: document.getElementById('compress-estimate-hint'),

    codecSelect: document.getElementById('compress-codec'),
    resolutionSelect: document.getElementById('compress-resolution'),
    audioSelect: document.getElementById('compress-audio-mode'),
    startBtn: document.getElementById('compress-start-btn'),
    cancelBtn: document.getElementById('compress-cancel-btn'),
    changeFileBtn: document.getElementById('compress-change-file-btn'),

    progressSection: document.getElementById('compress-progress-section'),
    stageText: document.getElementById('compress-stage-text'),
    stagePercent: document.getElementById('compress-stage-percent'),
    progressBar: document.getElementById('compress-progress-bar'),
    progressFill: document.getElementById('compress-progress-fill'),
    metricFrames: document.getElementById('compress-metric-frames'),
    metricSpeed: document.getElementById('compress-metric-speed'),
    metricEst: document.getElementById('compress-metric-est'),
    metricEta: document.getElementById('compress-metric-eta'),
    logDetails: document.getElementById('compress-log-details'),
    copyLogBtn: document.getElementById('compress-copy-log-btn'),
    logConsole: document.getElementById('compress-log-console'),

    resultSection: document.getElementById('compress-result-section'),
    resultTitle: document.getElementById('compress-result-title'),
    resultMeta: document.getElementById('compress-result-meta'),
    shareBtn: document.getElementById('compress-share-btn'),
    saveLink: document.getElementById('compress-save-link'),
    iosHint: document.getElementById('compress-ios-hint'),
    previewToggleWrap: document.getElementById('compress-preview-toggle-wrap'),
    loadPreviewBtn: document.getElementById('compress-load-preview-btn'),
    previewFrame: document.getElementById('compress-preview-frame'),
    previewVideo: document.getElementById('compress-preview-video'),
    resetBtn: document.getElementById('compress-reset-btn'),
  };

  if (!dom.dropzone) return;

  const state = {
    isBusy: false,
    abortController: null,
    file: null,
    meta: null,
    controlMode: 'size', // 'size' | 'bitrate'
    mp4Blob: null,
    mp4ObjectUrl: null,
    outputFilename: 'compressed.mp4',
  };

  if (!isWebCodecsSupported()) {
    showNotice(
      dom.compatNotice,
      'warning',
      '当前浏览器不支持 WebCodecs 硬件视频编码。请在 iOS 16.4+ Safari，或最新版 Chrome / Edge / Safari 浏览器中使用视频压缩功能。'
    );
  }

  function appendLog(msg) {
    const time = new Date().toTimeString().slice(0, 8);
    dom.logConsole.textContent += `[${time}] ${msg}\n`;
    dom.logConsole.scrollTop = dom.logConsole.scrollHeight;
  }

  function clearLogs() {
    dom.logConsole.textContent = '';
  }

  function setProgress(percent, label, statusClass = '') {
    const clamped = Math.max(0, Math.min(100, Math.round(percent)));
    dom.stageText.textContent = label;
    dom.stagePercent.textContent = `${clamped}%`;
    dom.progressFill.style.width = `${clamped}%`;
    dom.progressFill.className = `progress-fill${statusClass ? ` is-${statusClass}` : ''}`;
    dom.progressBar.setAttribute('aria-valuenow', String(clamped));
  }

  function revokeResultUrl() {
    if (state.mp4ObjectUrl) {
      URL.revokeObjectURL(state.mp4ObjectUrl);
      state.mp4ObjectUrl = null;
    }
    state.mp4Blob = null;
    dom.saveLink.setAttribute('href', '#');
    dom.shareBtn.classList.add('hidden');
    dom.previewToggleWrap.classList.add('hidden');
    dom.previewFrame.classList.add('hidden');
    showNotice(dom.iosHint, '', '');
    dom.previewVideo.removeAttribute('src');
    dom.previewVideo.load();
  }

  function setBusy(busy) {
    state.isBusy = busy;
    dom.fileInput.disabled = busy;
    dom.modeSizeBtn.disabled = busy;
    dom.modeBitrateBtn.disabled = busy;
    dom.targetMbInput.disabled = busy;
    dom.bitrateSlider.disabled = busy;
    if (dom.codecSelect) dom.codecSelect.disabled = busy;
    dom.resolutionSelect.disabled = busy;
    dom.audioSelect.disabled = busy;
    dom.startBtn.disabled = busy;
    dom.changeFileBtn.disabled = busy;
    dom.sizePresetBtns.forEach((btn) => {
      btn.disabled = busy;
    });
  }

  function getActiveTargetVideoBitrateBps() {
    if (!state.meta) return 1_500_000;
    const keepAudio = dom.audioSelect.value === 'copy' && Boolean(state.meta.audioTrack?.muxerCodec);
    const audioBps = state.meta.audioTrack?.bitrate || 128_000;

    if (state.controlMode === 'size') {
      const targetMB = Number.parseFloat(dom.targetMbInput.value) || 10;
      return computeBitrateFromTargetMB({
        targetMB,
        durationSec: state.meta.durationSec,
        audioBitrateBps: audioBps,
        keepAudio,
      });
    }

    const mbps = Number.parseFloat(dom.bitrateSlider.value) || 1.5;
    return Math.max(150_000, Math.round(mbps * 1_000_000));
  }

  function updateEstimateReadout() {
    if (!state.meta) return;
    const { videoTrack, audioTrack, durationSec, fileSize } = state.meta;
    const keepAudio = dom.audioSelect.value === 'copy' && Boolean(audioTrack?.muxerCodec);
    const audioBps = audioTrack?.bitrate || 128_000;
    const maxShort = Number.parseInt(dom.resolutionSelect.value, 10) || 0;
    const dims = computeTargetDimensions(videoTrack.codedWidth, videoTrack.codedHeight, maxShort);
    const dispW = videoTrack.rotation === 90 || videoTrack.rotation === 270 ? dims.height : dims.width;
    const dispH = videoTrack.rotation === 90 || videoTrack.rotation === 270 ? dims.width : dims.height;

    const targetVideoBps = getActiveTargetVideoBitrateBps();
    const estBytes = estimateOutputBytes({
      videoBitrateBps: targetVideoBps,
      audioBitrateBps: audioBps,
      durationSec,
      keepAudio,
    });

    const pctDiff = fileSize > 0 ? Math.round((1 - estBytes / fileSize) * 100) : 0;
    const diffText =
      pctDiff > 0 ? `预计缩小约 ${pctDiff}%` : '目标码率接近或高于原片，建议调低码率';

    dom.bitrateValueLabel.textContent = `${(targetVideoBps / 1_000_000).toFixed(2)} Mbps`;
    dom.estimateHint.textContent = `输出 ${dispW}×${dispH} · 视频码率 ${(targetVideoBps / 1_000_000).toFixed(2)} Mbps · 预估体积 ${formatBytes(estBytes)}（${diffText}）`;
  }

  function switchControlMode(mode) {
    state.controlMode = mode;
    dom.modeSizeBtn.classList.toggle('is-active', mode === 'size');
    dom.modeBitrateBtn.classList.toggle('is-active', mode === 'bitrate');
    dom.sizeControlGroup.classList.toggle('hidden', mode !== 'size');
    dom.bitrateControlGroup.classList.toggle('hidden', mode !== 'bitrate');

    if (mode === 'bitrate' && state.meta) {
      const currentBps = computeBitrateFromTargetMB({
        targetMB: Number.parseFloat(dom.targetMbInput.value) || 10,
        durationSec: state.meta.durationSec,
        audioBitrateBps: state.meta.audioTrack?.bitrate || 128_000,
        keepAudio: dom.audioSelect.value === 'copy',
      });
      const clampedMbps = Math.min(
        Number.parseFloat(dom.bitrateSlider.max),
        Math.max(Number.parseFloat(dom.bitrateSlider.min), currentBps / 1_000_000)
      );
      dom.bitrateSlider.value = clampedMbps.toFixed(1);
    }

    updateEstimateReadout();
  }

  function makeCompressedFilename(originalName) {
    const base = (originalName || 'video')
      .replace(/\.(mp4|mov|m4v)$/i, '')
      .replace(/[\\/:*?"<>|]+/g, '_');
    return `${base}_compressed.mp4`;
  }

  async function handleFileSelected(file) {
    if (!file || state.isBusy) return;

    showNotice(dom.fileNotice, '', '');
    dom.resultSection.classList.add('hidden');
    dom.progressSection.classList.add('hidden');
    revokeResultUrl();

    setBusy(true);
    dom.configSection.classList.add('hidden');

    try {
      const MP4Box = await loadMP4Box();
      const meta = await inspectVideoFile(file, MP4Box);
      state.file = file;
      state.meta = meta;
      state.outputFilename = makeCompressedFilename(file.name);

      const { videoTrack, audioTrack, durationSec, fileSize } = meta;
      const origMB = fileSize / (1024 * 1024);
      const origMbps = Math.max(0.3, videoTrack.bitrate / 1_000_000);

      dom.fileNameBadge.textContent = file.name;
      dom.statSize.textContent = formatBytes(fileSize);
      dom.statRes.textContent = `${videoTrack.displayWidth}×${videoTrack.displayHeight}`;
      dom.statDuration.textContent = `${formatDuration(durationSec)} · ${Math.round(videoTrack.frameRate)}fps`;
      dom.statBitrate.textContent = `${origMbps.toFixed(2)} Mbps`;

      // Configure sensible defaults: 40% of original file size
      const defaultTargetMB = Math.max(0.5, Number((origMB * 0.4).toFixed(origMB >= 20 ? 0 : 1)));
      dom.targetMbInput.value = String(defaultTargetMB);

      const sliderMax = Math.max(1, Math.min(20, Number(origMbps.toFixed(1))));
      dom.bitrateSlider.min = '0.2';
      dom.bitrateSlider.max = String(sliderMax);
      dom.bitrateSlider.step = '0.1';
      dom.bitrateSlider.value = String(
        Math.max(0.3, Math.min(sliderMax, Number((origMbps * 0.4).toFixed(1))))
      );

      // Update audio dropdown hint
      if (!audioTrack) {
        dom.audioSelect.value = 'mute';
        dom.audioSelect.disabled = true;
      } else if (!audioTrack.muxerCodec) {
        dom.audioSelect.value = 'mute';
        dom.audioSelect.disabled = true;
        showNotice(
          dom.fileNotice,
          'warning',
          `原视频音频编码（${audioTrack.codec}）暂不支持无损直通，压缩后将输出静音视频。`
        );
      } else {
        dom.audioSelect.disabled = false;
        dom.audioSelect.value = 'copy';
      }

      dom.configSection.classList.remove('hidden');
      updateEstimateReadout();
    } catch (err) {
      state.file = null;
      state.meta = null;
      showNotice(dom.fileNotice, 'error', err?.message || String(err));
    } finally {
      setBusy(false);
      // Re-apply audio select disabled state if no compatible audio track
      if (state.meta && (!state.meta.audioTrack || !state.meta.audioTrack.muxerCodec)) {
        dom.audioSelect.disabled = true;
      }
    }
  }

  async function handleStartCompress() {
    if (state.isBusy || !state.file || !state.meta) return;

    showNotice(dom.fileNotice, '', '');
    dom.resultSection.classList.add('hidden');
    revokeResultUrl();
    clearLogs();

    const targetVideoBitrate = getActiveTargetVideoBitrateBps();
    const maxShortSide = Number.parseInt(dom.resolutionSelect.value, 10) || 0;
    const keepAudio = dom.audioSelect.value === 'copy' && Boolean(state.meta.audioTrack?.muxerCodec);
    const codecPreference = dom.codecSelect ? dom.codecSelect.value : 'hevc';

    const estBytes = estimateOutputBytes({
      videoBitrateBps: targetVideoBitrate,
      audioBitrateBps: state.meta.audioTrack?.bitrate || 128_000,
      durationSec: state.meta.durationSec,
      keepAudio,
    });

    const abortController = new AbortController();
    state.abortController = abortController;

    setBusy(true);
    dom.cancelBtn.classList.remove('hidden');
    dom.progressSection.classList.remove('hidden');
    setProgress(0, '正在初始化硬件编码器...');
    dom.metricFrames.textContent = `0 / ${state.meta.videoTrack.sampleCount || '-'}`;
    dom.metricSpeed.textContent = '-';
    dom.metricEst.textContent = `~${formatBytes(estBytes)}`;
    dom.metricEta.textContent = '-';

    appendLog(`版本：${APP_VERSION} · 启动 WebCodecs 硬件压缩（偏好：${codecPreference}）`);

    try {
      const [MP4Box, Mp4Muxer] = await Promise.all([loadMP4Box(), loadMp4Muxer()]);

      const res = await compressVideoFile({
        file: state.file,
        targetVideoBitrate,
        maxShortSide,
        keepAudio,
        codecPreference,
        MP4Box,
        Mp4Muxer,
        signal: abortController.signal,
        onLog: appendLog,
        onProgress: ({ percent, encodedFrames, totalFrames, realtimeFactor, remainingSec }) => {
          setProgress(percent, `硬件压缩中 (${Math.round(percent)}%)...`);
          dom.metricFrames.textContent = `${encodedFrames} / ${totalFrames}`;
          dom.metricSpeed.textContent =
            realtimeFactor > 0 ? `${realtimeFactor.toFixed(1)}x 实时` : '-';
          dom.metricEta.textContent =
            remainingSec > 0 ? formatDuration(remainingSec) : '收尾中';
        },
      });

      state.mp4Blob = res.blob;
      state.mp4ObjectUrl = URL.createObjectURL(res.blob);

      const savedPct =
        res.originalSize > 0
          ? ((1 - res.compressedSize / res.originalSize) * 100).toFixed(1)
          : '0';
      const summaryDelta =
        res.compressedSize < res.originalSize
          ? `减小 ${savedPct}%`
          : `体积变化 +${Math.abs(Number(savedPct))}%`;

      setProgress(100, '视频压缩完成', 'success');
      dom.metricEta.textContent = `耗时 ${res.elapsedSec.toFixed(1)}s`;

      const codecBadge = res.codec?.startsWith('hv') ? 'H.265' : 'H.264';
      dom.resultTitle.textContent = `压缩完成（${codecBadge}）· ${summaryDelta}`;
      dom.resultMeta.textContent = `${formatBytes(res.originalSize)} → ${formatBytes(res.compressedSize)} · ${state.outputFilename} · 耗时 ${res.elapsedSec.toFixed(1)}s`;

      dom.saveLink.href = state.mp4ObjectUrl;
      dom.saveLink.download = state.outputFilename;

      const shareSupported = supportsMp4FileShare();
      dom.shareBtn.classList.toggle('hidden', !shareSupported);
      dom.saveLink.classList.toggle('btn-primary', !shareSupported);
      dom.saveLink.classList.toggle('btn-secondary', shareSupported);

      if (isIOS()) {
        if (isInAppBrowser()) {
          showNotice(
            dom.iosHint,
            'warning',
            '检测到当前为 App 内置浏览器，可能会拦截视频保存。请点击右上角选择「在 Safari 浏览器中打开」后再保存。'
          );
        } else if (shareSupported) {
          showNotice(
            dom.iosHint,
            'info',
            '已生成标准 MP4（兼容 iPhone 相册）。点击上方「存到相册 / 分享」选择「存储视频」即可存入相册，或选「存储到“文件”」。'
          );
        } else {
          showNotice(
            dom.iosHint,
            'info',
            '请点击上方「下载 MP4 文件」按钮保存压缩后的视频。'
          );
        }
      } else {
        showNotice(dom.iosHint, '', '');
      }

      if (isIOS() || res.compressedSize > AUTO_PREVIEW_MAX_BYTES) {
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
        triggerBlobDownload(state.mp4ObjectUrl, state.outputFilename);
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        setProgress(0, '已取消压缩');
        appendLog('用户取消了视频压缩任务。');
      } else {
        const msg = err?.message || String(err);
        setProgress(100, '压缩失败', 'error');
        appendLog(`错误：${msg}`);
        dom.logDetails.open = true;
        showNotice(dom.fileNotice, 'error', msg);
      }
    } finally {
      state.abortController = null;
      dom.cancelBtn.classList.add('hidden');
      setBusy(false);
      if (state.meta && (!state.meta.audioTrack || !state.meta.audioTrack.muxerCodec)) {
        dom.audioSelect.disabled = true;
      }
    }
  }

  function handleReset() {
    if (state.isBusy) return;
    revokeResultUrl();
    state.file = null;
    state.meta = null;
    dom.fileInput.value = '';
    showNotice(dom.fileNotice, '', '');
    dom.configSection.classList.add('hidden');
    dom.progressSection.classList.add('hidden');
    dom.resultSection.classList.add('hidden');
    clearLogs();
  }

  // Dropzone & file input events
  dom.fileInput.addEventListener('change', () => {
    const file = dom.fileInput.files?.[0];
    if (file) handleFileSelected(file);
  });

  dom.dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (!state.isBusy) dom.dropzone.classList.add('is-dragover');
  });

  dom.dropzone.addEventListener('dragleave', () => {
    dom.dropzone.classList.remove('is-dragover');
  });

  dom.dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dom.dropzone.classList.remove('is-dragover');
    if (state.isBusy) return;
    const file = e.dataTransfer?.files?.[0];
    if (file) handleFileSelected(file);
  });

  dom.changeFileBtn.addEventListener('click', () => {
    if (!state.isBusy) dom.fileInput.click();
  });

  dom.modeSizeBtn.addEventListener('click', () => switchControlMode('size'));
  dom.modeBitrateBtn.addEventListener('click', () => switchControlMode('bitrate'));

  dom.sizePresetBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.meta || state.isBusy) return;
      const preset = btn.dataset.sizePreset;
      const origMB = state.meta.fileSize / (1024 * 1024);
      let target;
      if (preset.endsWith('%')) {
        const ratio = Number.parseFloat(preset) / 100;
        target = Math.max(0.5, Number((origMB * ratio).toFixed(origMB >= 20 ? 1 : 2)));
      } else {
        target = Number.parseFloat(preset);
      }
      if (Number.isFinite(target) && target > 0) {
        dom.targetMbInput.value = String(target);
        updateEstimateReadout();
      }
    });
  });

  dom.targetMbInput.addEventListener('input', updateEstimateReadout);
  dom.bitrateSlider.addEventListener('input', updateEstimateReadout);
  dom.resolutionSelect.addEventListener('change', updateEstimateReadout);
  dom.audioSelect.addEventListener('change', updateEstimateReadout);

  dom.startBtn.addEventListener('click', handleStartCompress);
  dom.cancelBtn.addEventListener('click', () => {
    if (state.abortController) state.abortController.abort();
  });
  dom.resetBtn.addEventListener('click', handleReset);

  dom.loadPreviewBtn.addEventListener('click', () => {
    if (!state.mp4ObjectUrl) return;
    dom.previewToggleWrap.classList.add('hidden');
    dom.previewVideo.src = state.mp4ObjectUrl;
    dom.previewFrame.classList.remove('hidden');
  });

  dom.shareBtn.addEventListener('click', async () => {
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
          dom.iosHint,
          'warning',
          '当前环境无法调起系统分享菜单，请直接点击「下载 MP4 文件」按钮保存。'
        );
      }
    }
  });

  dom.saveLink.addEventListener('click', (event) => {
    if (!state.mp4ObjectUrl) event.preventDefault();
  });

  dom.copyLogBtn?.addEventListener('click', async () => {
    const text = dom.logConsole.textContent || '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      dom.copyLogBtn.textContent = '已复制';
      setTimeout(() => {
        dom.copyLogBtn.textContent = '一键复制日志';
      }, 1500);
    } catch {
      dom.copyLogBtn.textContent = '请手动长按日志复制';
    }
  });
}
