import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  parseAttributes,
  parseByteRange,
  parseM3U8,
  suggestFilename,
} from '../hls-parser.js';
import {
  createStreamingTransmuxer,
  isIsoBmff,
  isMpegTs,
  peekFirstTsPts,
  transmuxToMp4Parts,
} from '../transmuxer.js';
import { createStandardMp4Builder } from '../mp4-standardizer.js';
import {
  computeBitrateFromTargetMB,
  computeTargetDimensions,
  estimateOutputBytes,
  extractRotationFromMatrix,
  extractVideoDescription,
  selectH264CodecCandidates,
  selectHevcCodecCandidates,
} from '../video-compressor.js';

test('parseAttributes parses quoted commas and unquoted values', () => {
  const attrs = parseAttributes(
    'BANDWIDTH=2149280,RESOLUTION=1280x720,FRAME-RATE=29.970,CODECS="avc1.64001f,mp4a.40.2",NAME="720p HD"'
  );
  assert.equal(attrs.BANDWIDTH, '2149280');
  assert.equal(attrs.RESOLUTION, '1280x720');
  assert.equal(attrs['FRAME-RATE'], '29.970');
  assert.equal(attrs.CODECS, 'avc1.64001f,mp4a.40.2');
  assert.equal(attrs.NAME, '720p HD');
});

test('parseByteRange calculates explicit and implicit offsets', () => {
  const first = parseByteRange('1024@0', 0);
  assert.deepEqual(first, { start: 0, end: 1023, length: 1024, nextOffset: 1024 });

  const second = parseByteRange('512', first.nextOffset);
  assert.deepEqual(second, { start: 1024, end: 1535, length: 512, nextOffset: 1536 });
});

test('parseM3U8 parses master playlist, resolves relative URIs, and sorts by resolution', () => {
  const manifest = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.640028,mp4a.40.2",AUDIO="aac"
high/index.m3u8
`;

  const parsed = parseM3U8(manifest, 'https://cdn.example.com/videos/demo/master.m3u8');
  assert.equal(parsed.type, 'master');
  assert.equal(parsed.variants.length, 2);

  assert.equal(parsed.variants[0].resolution, '1920x1080');
  assert.equal(parsed.variants[0].frameRate, 60);
  assert.equal(parsed.variants[0].url, 'https://cdn.example.com/videos/demo/high/index.m3u8');
  assert.equal(parsed.variants[0].hasExternalAudioUri, true);

  assert.equal(parsed.variants[1].resolution, '640x360');
  assert.equal(parsed.variants[1].url, 'https://cdn.example.com/videos/demo/low/index.m3u8');
  assert.equal(parsed.variants[1].hasExternalAudioUri, false);
});

test('parseM3U8 parses media playlist with byte ranges and discontinuity', () => {
  const manifest = `#EXTM3U
#EXT-X-VERSION:4
#EXT-X-TARGETDURATION:6
#EXT-X-KEY:METHOD=NONE
#EXTINF:5.5,
#EXT-X-BYTERANGE:1000@0
media.ts
#EXT-X-DISCONTINUITY
#EXTINF:4.5,
#EXT-X-BYTERANGE:2000
media.ts
#EXT-X-ENDLIST
`;

  const parsed = parseM3U8(manifest, 'https://cdn.example.com/hls/vod.m3u8');
  assert.equal(parsed.type, 'media');
  assert.equal(parsed.isLive, false);
  assert.equal(parsed.isFmp4, false);
  assert.equal(parsed.hasDiscontinuity, true);
  assert.equal(parsed.totalDuration, 10);
  assert.equal(parsed.segments.length, 2);
  assert.deepEqual(parsed.segments[0].byteRange, {
    start: 0,
    end: 999,
    length: 1000,
    nextOffset: 1000,
  });
  assert.deepEqual(parsed.segments[1].byteRange, {
    start: 1000,
    end: 2999,
    length: 2000,
    nextOffset: 3000,
  });
});

test('parseM3U8 parses fMP4 playlist with EXT-X-MAP', () => {
  const manifest = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"
#EXTINF:4.0,
seg1.m4s
#EXTINF:4.0,
seg2.m4s
#EXT-X-ENDLIST
`;

  const parsed = parseM3U8(manifest, 'https://cdn.example.com/fmp4/stream.m3u8');
  assert.equal(parsed.type, 'media');
  assert.equal(parsed.isFmp4, true);
  assert.equal(parsed.initMap.url, 'https://cdn.example.com/fmp4/init.mp4');
  assert.equal(parsed.initMap.byteRange.length, 720);
  assert.equal(parsed.segments.length, 2);
});

test('parseM3U8 rejects encrypted playlists with a clear message', () => {
  const manifest = `#EXTM3U
#EXT-X-TARGETDURATION:10
#EXT-X-KEY:METHOD=AES-128,URI="https://example.com/key"
#EXTINF:10.0,
seg0.ts
#EXT-X-ENDLIST
`;

  assert.throws(
    () => parseM3U8(manifest, 'https://example.com/enc.m3u8'),
    /METHOD=AES-128/
  );
});

test('suggestFilename derives readable .mp4 names', () => {
  assert.equal(
    suggestFilename('https://example.com/videos/my_clip.m3u8?token=abc'),
    'my_clip.mp4'
  );
  assert.equal(
    suggestFilename('https://example.com/videos/demo-reel/index.m3u8'),
    'demo-reel.mp4'
  );
});

test('transmuxToMp4Parts concatenates fMP4 segments with initMap cleanly', async () => {
  const ftyp = new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const moof1 = new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x66]);
  const moof2 = new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x66]);

  assert.equal(isIsoBmff(ftyp), true);
  assert.equal(isMpegTs(ftyp), false);

  const result = await transmuxToMp4Parts({
    initMapData: ftyp,
    segments: [moof1, moof2],
    isFmp4: true,
  });

  assert.equal(result.mode, 'fmp4-passthrough');
  assert.equal(result.parts.length, 3);
  assert.equal(result.totalBytes, 28);
});

test('vendored mux-mp4.min.js loads in browser global mode and exposes Transmuxer', () => {
  const code = readFileSync(new URL('../vendor/mux-mp4.min.js', import.meta.url), 'utf8');
  const sandbox = {
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int8Array,
    Int16Array,
    Int32Array,
    ArrayBuffer,
    DataView,
    console,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(code, sandbox);

  assert.equal(typeof sandbox.muxjs?.Transmuxer, 'function');
  const transmuxer = new sandbox.muxjs.Transmuxer({ remux: true, keepOriginalTimestamps: false });
  assert.equal(typeof transmuxer.push, 'function');
  assert.equal(typeof transmuxer.flush, 'function');
});

test('createStreamingTransmuxer compacts fMP4 segments into Blob batches', async () => {
  const ftyp = new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const moof1 = new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x66]);
  const moof2 = new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x66]);

  const streamer = createStreamingTransmuxer({
    initMapData: ftyp,
    isFmp4: true,
    blobBatchBytes: 16,
    compactToBlobs: true,
  });

  streamer.pushSegment(moof1);
  streamer.pushSegment(moof2);

  const result = streamer.finish();
  assert.equal(result.mode, 'fmp4-passthrough');
  assert.equal(result.totalBytes, 28);
  assert.ok(result.blob instanceof Blob);
  assert.equal(result.blob.size, 28);
  assert.equal(result.parts.length, 2);
});

test('createStandardMp4Builder converts fMP4 init + moof/mdat into standard faststart MP4 without mvex', () => {
  // Build a minimal fMP4 init (ftyp + moov with mux.js-style avc1 0x1111 + avcC 0x01) + moof + mdat
  const mkBox = (type, ...payloads) => {
    const size = 8 + payloads.reduce((a, p) => a + p.byteLength, 0);
    const out = new Uint8Array(size);
    new DataView(out.buffer).setUint32(0, size, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    let off = 8;
    for (const p of payloads) {
      out.set(p, off);
      off += p.byteLength;
    }
    return out;
  };

  // Minimal avcC with mux.js bug (numOfSPS = 0x01 instead of 0xe1)
  const avcC = mkBox('avcC', new Uint8Array([0x01, 0x64, 0x00, 0x1f, 0xff, 0x01, 0x00, 0x02, 0x67, 0x64, 0x01, 0x00, 0x02, 0x68, 0xee]));
  const avc1Fixed = new Uint8Array(78);
  avc1Fixed[7] = 1; // data_reference_index
  avc1Fixed[24] = 0x02; avc1Fixed[25] = 0x80; // width 640
  avc1Fixed[26] = 0x01; avc1Fixed[27] = 0x68; // height 360
  avc1Fixed[74] = 0x00; avc1Fixed[75] = 0x18; // depth 24
  avc1Fixed[76] = 0x11; avc1Fixed[77] = 0x11; // mux.js pre_defined quirk
  const avc1 = mkBox('avc1', avc1Fixed, avcC);
  const stsd = mkBox('stsd', new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), avc1);

  const tkhdPayload = new Uint8Array(84);
  const tkhdView = new DataView(tkhdPayload.buffer);
  tkhdView.setUint32(12, 256, false); // trackId 256
  tkhdView.setUint32(76, 640 << 16, false);
  tkhdView.setUint32(80, 360 << 16, false);

  const mdhdPayload = new Uint8Array(24);
  const mdhdView = new DataView(mdhdPayload.buffer);
  mdhdView.setUint32(12, 90000, false); // timescale
  mdhdView.setUint16(20, 0x55c4, false);

  const hdlrPayload = new Uint8Array(25);
  hdlrPayload[8] = 'v'.charCodeAt(0);
  hdlrPayload[9] = 'i'.charCodeAt(0);
  hdlrPayload[10] = 'd'.charCodeAt(0);
  hdlrPayload[11] = 'e'.charCodeAt(0);

  const trak = mkBox(
    'trak',
    mkBox('tkhd', tkhdPayload),
    mkBox(
      'mdia',
      mkBox('mdhd', mdhdPayload),
      mkBox('hdlr', hdlrPayload),
      mkBox('minf', mkBox('stbl', stsd))
    )
  );
  const initMoov = mkBox('moov', trak, mkBox('mvex', mkBox('trex', new Uint8Array(24))));

  // Build 1 fragment with 2 video samples (first keyframe, second non-sync)
  const sample1 = new Uint8Array([0, 0, 0, 2, 0x65, 0x88]);
  const sample2 = new Uint8Array([0, 0, 0, 2, 0x41, 0x9a]);
  const tfhd = mkBox('tfhd', new Uint8Array([0, 0, 0, 0, 0, 0, 1, 0])); // trackId 256
  // trun: flags = 0x000f01 (data_offset + duration + size + flags + cto)
  const trunBody = new Uint8Array(12 + 2 * 16);
  const tv = new DataView(trunBody.buffer);
  tv.setUint32(0, 0x00000f01, false);
  tv.setUint32(4, 2, false); // sample_count
  // Sample 1: dur=3000, size=6, flags=0x02000000 (sync), cto=0
  tv.setUint32(12, 3000, false);
  tv.setUint32(16, sample1.byteLength, false);
  tv.setUint32(20, 0x02000000, false);
  tv.setInt32(24, 0, false);
  // Sample 2: dur=3000, size=6, flags=0x01010000 (non-sync), cto=3000
  tv.setUint32(28, 3000, false);
  tv.setUint32(32, sample2.byteLength, false);
  tv.setUint32(36, 0x01010000, false);
  tv.setInt32(40, 3000, false);

  const mfhd = mkBox('mfhd', new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]));
  const trafMeasure = mkBox('traf', tfhd, mkBox('trun', trunBody));
  const moofSize = 8 + mfhd.byteLength + trafMeasure.byteLength;
  tv.setInt32(8, moofSize + 8, false); // data_offset -> mdat payload

  const moof = mkBox('moof', mfhd, mkBox('traf', tfhd, mkBox('trun', trunBody)));
  const mdat = mkBox('mdat', sample1, sample2);
  const fragment = new Uint8Array(moof.byteLength + mdat.byteLength);
  fragment.set(moof, 0);
  fragment.set(mdat, moof.byteLength);

  const builder = createStandardMp4Builder({ compactToBlobs: false });
  builder.feedInitSegment(initMoov);
  builder.feedFragment(fragment);
  const res = builder.finish();

  const full = new Uint8Array(res.totalBytes);
  let off = 0;
  for (const p of res.parts) {
    full.set(p, off);
    off += p.byteLength;
  }

  // Verify top-level box order: ftyp -> moov -> mdat (faststart, non-fragmented)
  const view = new DataView(full.buffer);
  const boxTypes = [];
  let pos = 0;
  while (pos + 8 <= full.byteLength) {
    const sz = view.getUint32(pos, false);
    const t = String.fromCharCode(full[pos + 4], full[pos + 5], full[pos + 6], full[pos + 7]);
    boxTypes.push({ type: t, start: pos, size: sz });
    pos += sz;
  }
  assert.deepEqual(
    boxTypes.map((b) => b.type),
    ['ftyp', 'moov', 'mdat']
  );

  // Ensure moov has NO mvex and has sanitized avc1/avcC
  const moovBuf = Buffer.from(full.subarray(boxTypes[1].start, boxTypes[1].start + boxTypes[1].size));
  assert.equal(moovBuf.indexOf('mvex'), -1);
  assert.notEqual(moovBuf.indexOf('stss'), -1);
  assert.notEqual(moovBuf.indexOf('ctts'), -1);

  const avc1Pos = moovBuf.indexOf('avc1') - 4;
  assert.equal(moovBuf[avc1Pos + 84], 0xff);
  assert.equal(moovBuf[avc1Pos + 85], 0xff);

  const avcCPos = moovBuf.indexOf('avcC') - 4;
  assert.equal(moovBuf[avcCPos + 8 + 5], 0xe1);

  // Verify mdat contains exact sample1 + sample2 bytes
  const mdatStart = boxTypes[2].start + 8;
  assert.deepEqual(full.subarray(mdatStart, mdatStart + 6), sample1);
  assert.deepEqual(full.subarray(mdatStart + 6, mdatStart + 12), sample2);
});

test('video-compressor helpers compute rotation, even scaled dimensions, bitrate, and codec levels', () => {
  // iPhone 90-degree clockwise portrait matrix
  assert.equal(extractRotationFromMatrix([0, 65536, 0, -65536, 0, 0, 0, 0, 1073741824]), 90);
  assert.equal(extractRotationFromMatrix([65536, 0, 0, 0, 65536, 0, 0, 0, 1073741824]), 0);
  assert.equal(extractRotationFromMatrix([0, -65536, 0, 65536, 0, 0, 0, 0, 1073741824]), 270);

  // Scaling 1920x1080 down to maxShortSide 720 -> 1280x720
  assert.deepEqual(computeTargetDimensions(1920, 1080, 720), {
    width: 1280,
    height: 720,
    scaled: true,
  });
  // Keep original when already <= 720
  assert.deepEqual(computeTargetDimensions(854, 480, 720), {
    width: 854,
    height: 480,
    scaled: false,
  });

  // Target MB -> bitrate calculation & roundtrip estimate
  const bps = computeBitrateFromTargetMB({
    targetMB: 20,
    durationSec: 60,
    audioBitrateBps: 128_000,
    keepAudio: true,
  });
  assert.ok(bps > 2_000_000 && bps < 2_800_000);
  const est = estimateOutputBytes({
    videoBitrateBps: bps,
    audioBitrateBps: 128_000,
    durationSec: 60,
    keepAudio: true,
  });
  assert.ok(Math.abs(est - 20 * 1024 * 1024) < 1.5 * 1024 * 1024);

  // Codec level selection (H.264 & HEVC)
  assert.equal(selectH264CodecCandidates(1280, 720)[0], 'avc1.64001f');
  assert.equal(selectH264CodecCandidates(1920, 1080)[0], 'avc1.640028');
  assert.equal(selectH264CodecCandidates(3840, 2160)[0], 'avc1.640033');
  assert.equal(selectH264CodecCandidates(1280, 720, { preferBaseline: true })[0], 'avc1.42c01f');
  assert.equal(selectHevcCodecCandidates(1280, 720)[0], 'hvc1.1.6.L93.B0');
  assert.equal(selectHevcCodecCandidates(1920, 1080)[0], 'hvc1.1.6.L120.B0');
  assert.equal(selectHevcCodecCandidates(3840, 2160)[0], 'hvc1.1.6.L150.B0');
});

test('vendored mp4-muxer.mjs imports cleanly and exposes Muxer and ArrayBufferTarget', async () => {
  const Mp4Muxer = await import('../vendor/mp4-muxer.mjs');
  assert.equal(typeof Mp4Muxer.Muxer, 'function');
  assert.equal(typeof Mp4Muxer.ArrayBufferTarget, 'function');
});

test('vendored mp4box.all.min.js loads in browser global mode with MP4Box.createFile and global DataStream', () => {
  const code = readFileSync(new URL('../vendor/mp4box.all.min.js', import.meta.url), 'utf8');
  const sandbox = {
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int8Array,
    Int16Array,
    Int32Array,
    ArrayBuffer,
    DataView,
    TextDecoder,
    TextEncoder,
    console,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(code, sandbox);

  assert.equal(typeof sandbox.MP4Box?.createFile, 'function');
  assert.equal(typeof sandbox.DataStream, 'function');
  assert.equal(sandbox.DataStream.BIG_ENDIAN, false);
});

test('extractVideoDescription reads exact raw hvcC bytes directly from File with zero byteOffset', async () => {
  const payload = new Uint8Array([0x01, 0x01, 0x60, 0x00, 0x00, 0x03, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x78]);
  const fullFileBytes = new Uint8Array(32 + 8 + payload.byteLength);
  // Put box header at offset 32, payload at 40
  fullFileBytes.set(payload, 40);
  const mockFile = new Blob([fullFileBytes]);
  const mockTrak = {
    mdia: {
      minf: {
        stbl: {
          stsd: {
            entries: [
              {
                hvcC: {
                  start: 32,
                  hdr_size: 8,
                  size: 8 + payload.byteLength,
                },
              },
            ],
          },
        },
      },
    },
  };

  const desc = await extractVideoDescription(mockFile, mockTrak, null);
  assert.equal(desc.byteOffset, 0);
  assert.equal(desc.byteLength, payload.byteLength);
  assert.deepEqual(desc, payload);
});

// ---- Helper to build synthetic fMP4 init + moof/mdat fragments for A/V sync tests ----
function makeTestBox(type, ...payloads) {
  const size = 8 + payloads.reduce((a, p) => a + p.byteLength, 0);
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, size, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let off = 8;
  for (const p of payloads) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function makeTestInitMoov({ videoTrackId = 1, audioTrackId = 2, videoTimescale = 90000, audioTimescale = 48000 } = {}) {
  const buildTrak = (trackId, handlerType, timescale) => {
    const tkhd = new Uint8Array(84);
    new DataView(tkhd.buffer).setUint32(12, trackId, false);
    const mdhd = new Uint8Array(24);
    new DataView(mdhd.buffer).setUint32(12, timescale, false);
    new DataView(mdhd.buffer).setUint16(20, 0x55c4, false);
    const hdlr = new Uint8Array(25);
    for (let i = 0; i < 4; i++) hdlr[8 + i] = handlerType.charCodeAt(i);

    let entry;
    if (handlerType === 'vide') {
      const avcC = makeTestBox('avcC', new Uint8Array([0x01, 0x64, 0x00, 0x1f, 0xff, 0xe1, 0x00, 0x02, 0x67, 0x64, 0x01, 0x00, 0x02, 0x68, 0xee]));
      const avc1Fixed = new Uint8Array(78);
      avc1Fixed[7] = 1;
      entry = makeTestBox('avc1', avc1Fixed, avcC);
    } else {
      const mp4aFixed = new Uint8Array(28);
      mp4aFixed[7] = 1;
      mp4aFixed[17] = 2; // stereo channelCount = 2
      mp4aFixed[19] = 16;
      new DataView(mp4aFixed.buffer).setUint32(24, audioTimescale << 16, false);
      entry = makeTestBox('mp4a', mp4aFixed);
    }
    const stsd = makeTestBox('stsd', new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), entry);
    return makeTestBox(
      'trak',
      makeTestBox('tkhd', tkhd),
      makeTestBox('mdia', makeTestBox('mdhd', mdhd), makeTestBox('hdlr', hdlr), makeTestBox('minf', makeTestBox('stbl', stsd)))
    );
  };

  const traks = [];
  if (videoTrackId) traks.push(buildTrak(videoTrackId, 'vide', videoTimescale));
  if (audioTrackId) traks.push(buildTrak(audioTrackId, 'soun', audioTimescale));
  return makeTestBox('moov', ...traks);
}

function makeTestFragment({ trackId, tfdt, samples }) {
  const tfhdBody = new Uint8Array(8);
  new DataView(tfhdBody.buffer).setUint32(4, trackId, false);
  const tfhd = makeTestBox('tfhd', tfhdBody);

  const tfdtBody = new Uint8Array(12);
  tfdtBody[0] = 1; // version 1 (64-bit)
  const tfdtView = new DataView(tfdtBody.buffer);
  tfdtView.setUint32(4, Math.floor(tfdt / 0x100000000) >>> 0, false);
  tfdtView.setUint32(8, tfdt >>> 0, false);
  const tfdtBox = makeTestBox('tfdt', tfdtBody);

  // trun flags: data_offset + duration + size + flags + cto = 0x000f01
  const trunBody = new Uint8Array(12 + samples.length * 16);
  const tv = new DataView(trunBody.buffer);
  tv.setUint32(0, 0x00000f01, false);
  tv.setUint32(4, samples.length, false);
  let totalPayload = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const base = 12 + i * 16;
    tv.setUint32(base, s.duration, false);
    tv.setUint32(base + 4, s.data.byteLength, false);
    tv.setUint32(base + 8, s.sync ? 0x02000000 : 0x01010000, false);
    tv.setInt32(base + 12, s.cto || 0, false);
    totalPayload += s.data.byteLength;
  }

  const mfhd = makeTestBox('mfhd', new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]));
  const trafMeasure = makeTestBox('traf', tfhd, tfdtBox, makeTestBox('trun', trunBody));
  const moofSize = 8 + mfhd.byteLength + trafMeasure.byteLength;
  tv.setInt32(8, moofSize + 8, false);

  const moof = makeTestBox('moof', mfhd, makeTestBox('traf', tfhd, tfdtBox, makeTestBox('trun', trunBody)));
  const payload = new Uint8Array(totalPayload);
  let off = 0;
  for (const s of samples) {
    payload.set(s.data, off);
    off += s.data.byteLength;
  }
  const mdat = makeTestBox('mdat', payload);
  const out = new Uint8Array(moof.byteLength + mdat.byteLength);
  out.set(moof, 0);
  out.set(mdat, moof.byteLength);
  return out;
}

function readTrackMdhdDurations(mp4Bytes) {
  const view = new DataView(mp4Bytes.buffer, mp4Bytes.byteOffset, mp4Bytes.byteLength);
  const iter = (start, end) => {
    const res = [];
    let pos = start;
    while (pos + 8 <= end) {
      const sz = view.getUint32(pos, false);
      const type = String.fromCharCode(mp4Bytes[pos + 4], mp4Bytes[pos + 5], mp4Bytes[pos + 6], mp4Bytes[pos + 7]);
      if (sz < 8 || pos + sz > end) break;
      res.push({ type, start: pos, end: pos + sz, dataStart: pos + 8 });
      pos += sz;
    }
    return res;
  };
  const moov = iter(0, mp4Bytes.byteLength).find((b) => b.type === 'moov');
  const traks = iter(moov.dataStart, moov.end).filter((b) => b.type === 'trak');
  const out = {};
  for (const trak of traks) {
    const children = iter(trak.dataStart, trak.end);
    const hasEdts = children.some((b) => b.type === 'edts');
    const mdia = children.find((b) => b.type === 'mdia');
    const mKids = iter(mdia.dataStart, mdia.end);
    const mdhd = mKids.find((b) => b.type === 'mdhd');
    const hdlr = mKids.find((b) => b.type === 'hdlr');
    const handler = String.fromCharCode(
      mp4Bytes[hdlr.dataStart + 8],
      mp4Bytes[hdlr.dataStart + 9],
      mp4Bytes[hdlr.dataStart + 10],
      mp4Bytes[hdlr.dataStart + 11]
    );
    const ver = mp4Bytes[mdhd.dataStart];
    const timescale = ver === 1 ? view.getUint32(mdhd.dataStart + 20, false) : view.getUint32(mdhd.dataStart + 12, false);
    const duration =
      ver === 1
        ? view.getUint32(mdhd.dataStart + 24, false) * 0x100000000 + view.getUint32(mdhd.dataStart + 28, false)
        : view.getUint32(mdhd.dataStart + 16, false);
    out[handler] = { timescale, duration, durationSec: duration / timescale, hasEdts };
  }
  return out;
}

function concatParts(parts, totalBytes) {
  const full = new Uint8Array(totalBytes);
  let off = 0;
  for (const p of parts) {
    full.set(p, off);
    off += p.byteLength;
  }
  return full;
}

test('peekFirstTsPts decodes 33-bit PES PTS from MPEG-TS packets and prefers video over audio', () => {
  const buildTsPacket = (streamId, pts, withAdaptation = false) => {
    const pkt = new Uint8Array(188);
    pkt[0] = 0x47;
    pkt[1] = 0x41; // PUSI = 1, PID high = 1
    pkt[2] = 0x00;
    let off = 4;
    if (withAdaptation) {
      pkt[3] = 0x30; // adaptation + payload
      pkt[4] = 5; // adaptation length = 5 bytes
      off = 10;
    } else {
      pkt[3] = 0x10; // payload only
    }
    pkt[off] = 0x00;
    pkt[off + 1] = 0x00;
    pkt[off + 2] = 0x01;
    pkt[off + 3] = streamId;
    pkt[off + 7] = 0x80; // PTS present
    pkt[off + 8] = 5;
    const hi3 = Math.floor(pts / 1073741824) & 0x07;
    const p29_22 = Math.floor(pts / 4194304) & 0xff;
    const p21_15 = Math.floor(pts / 32768) & 0x7f;
    const p14_7 = Math.floor(pts / 128) & 0xff;
    const p6_0 = pts & 0x7f;
    pkt[off + 9] = 0x21 | (hi3 << 1);
    pkt[off + 10] = p29_22;
    pkt[off + 11] = 0x01 | (p21_15 << 1);
    pkt[off + 12] = p14_7;
    pkt[off + 13] = 0x01 | (p6_0 << 1);
    return pkt;
  };

  const audioPkt = buildTsPacket(0xc0, 90000, false);
  const videoPts = 5_000_000_123; // > 2^32 to test 33-bit precision
  const videoPkt = buildTsPacket(0xe0, videoPts, true);
  const combined = new Uint8Array(376);
  combined.set(audioPkt, 0);
  combined.set(videoPkt, 188);

  assert.equal(peekFirstTsPts(combined), videoPts);
  assert.equal(peekFirstTsPts(audioPkt), 90000);
});

test('createStandardMp4Builder reconciles video tfdt drift and audio gaps/overlaps accurately', () => {
  const builder = createStandardMp4Builder({ compactToBlobs: false });
  builder.feedInitSegment(makeTestInitMoov({ videoTrackId: 1, audioTrackId: 2 }));

  const vFrame = new Uint8Array([0, 0, 0, 2, 0x65, 0x88]);
  const aFrame = new Uint8Array([0x21, 0x10, 0x04, 0x60]);

  // Video seg 1: 2 frames of 3000 ticks (ends at 6000), seg 2 starts at tfdt=9000 (+3000 gap!)
  builder.feedFragment(
    makeTestFragment({
      trackId: 1,
      tfdt: 0,
      samples: [
        { duration: 3000, data: vFrame, sync: true },
        { duration: 3000, data: vFrame, sync: false },
      ],
    })
  );
  builder.feedFragment(
    makeTestFragment({
      trackId: 1,
      tfdt: 9000,
      samples: [
        { duration: 3000, data: vFrame, sync: true },
        { duration: 3000, data: vFrame, sync: false },
      ],
    })
  );

  // Audio seg 1: 2 frames of 1024 ticks (ends at 2048)
  // Audio seg 2: starts at tfdt=5120 (+3072 = 3 missing silent AAC frames!)
  // Audio seg 3: starts at tfdt=6144 while seg 2 ended at 7168 (-1024 = 1 overlapping AAC frame!)
  builder.feedFragment(
    makeTestFragment({
      trackId: 2,
      tfdt: 0,
      samples: [
        { duration: 1024, data: aFrame, sync: true },
        { duration: 1024, data: aFrame, sync: true },
      ],
    })
  );
  builder.feedFragment(
    makeTestFragment({
      trackId: 2,
      tfdt: 5120,
      samples: [
        { duration: 1024, data: aFrame, sync: true },
        { duration: 1024, data: aFrame, sync: true },
      ],
    })
  );
  builder.feedFragment(
    makeTestFragment({
      trackId: 2,
      tfdt: 6144,
      samples: [
        { duration: 1024, data: aFrame, sync: true },
        { duration: 1024, data: aFrame, sync: true },
      ],
    })
  );

  const res = builder.finish();
  assert.equal(res.syncStats.videoAdjustments, 1);
  assert.equal(res.syncStats.audioSilentFramesAdded, 3);
  assert.equal(res.syncStats.audioOverlapFramesSkipped, 1);

  const mp4 = concatParts(res.parts, res.totalBytes);
  const meta = readTrackMdhdDurations(mp4);
  // Video should end at 9000 + 6000 = 15000 ticks
  assert.equal(meta.vide.duration, 15000);
  // Audio: 2048 + 3072 (3 silent) + 2048 + 1024 (1 kept, 1 overlap skipped) = 8192 ticks
  assert.equal(meta.soun.duration, 8192);
});

test('createStandardMp4Builder stitches discontinuity epochs with new trackIds and emits edts for initial offset', () => {
  const builder = createStandardMp4Builder({ compactToBlobs: false });
  builder.feedInitSegment(makeTestInitMoov({ videoTrackId: 10, audioTrackId: 20 }));

  const vFrame = new Uint8Array([0, 0, 0, 2, 0x65, 0x88]);
  const aFrame = new Uint8Array([0x21, 0x10, 0x04, 0x60]);

  // Epoch 1: video starts at 0s (dur 1.0s), audio starts at 0.2s (9600 ticks, dur 0.8s -> ends at 1.0s)
  builder.feedFragment(
    makeTestFragment({
      trackId: 10,
      tfdt: 0,
      samples: [{ duration: 90000, data: vFrame, sync: true }],
    })
  );
  builder.feedFragment(
    makeTestFragment({
      trackId: 20,
      tfdt: 9600,
      samples: Array.from({ length: 37 }, () => ({ duration: 1024, data: aFrame, sync: true })),
    })
  );

  // Discontinuity! New muxer resets tfdt to 0 and uses different trackIds (101 & 102)
  builder.beginDiscontinuity();
  builder.feedInitSegment(makeTestInitMoov({ videoTrackId: 101, audioTrackId: 102 }));

  builder.feedFragment(
    makeTestFragment({
      trackId: 101,
      tfdt: 0,
      samples: [{ duration: 90000, data: vFrame, sync: true }],
    })
  );
  builder.feedFragment(
    makeTestFragment({
      trackId: 102,
      tfdt: 0,
      samples: Array.from({ length: 47 }, () => ({ duration: 1024, data: aFrame, sync: true })),
    })
  );

  const res = builder.finish();
  assert.equal(res.syncStats.discontinuities, 1);

  const mp4 = concatParts(res.parts, res.totalBytes);
  const meta = readTrackMdhdDurations(mp4);
  // Video total = 2.0s; audio starts at 0.2s (so hasEdts = true) and ends right near 2.0s
  assert.equal(meta.vide.hasEdts, false);
  assert.equal(meta.soun.hasEdts, true);
  assert.ok(Math.abs(meta.vide.durationSec - 2.0) < 0.01);
  assert.ok(Math.abs((0.2 + meta.soun.durationSec) - 2.0) < 0.03);
});

test('createStandardMp4Builder strips mux.js GOP-fusion duplicate leading video frames', () => {
  const builder = createStandardMp4Builder({ compactToBlobs: false });
  builder.feedInitSegment(makeTestInitMoov({ videoTrackId: 1, audioTrackId: null }));

  const vFrame = new Uint8Array([0, 0, 0, 2, 0x65, 0x88]);
  // Seg 1: 2 frames (0..6000)
  builder.feedFragment(
    makeTestFragment({
      trackId: 1,
      tfdt: 0,
      samples: [
        { duration: 3000, data: vFrame, sync: true },
        { duration: 3000, data: vFrame, sync: false },
      ],
    })
  );
  // Seg 2: mux.js prepended the 2 frames (6000 ticks) before 2 new frames (6000..12000)
  builder.feedFragment(
    makeTestFragment({
      trackId: 1,
      tfdt: 0,
      samples: [
        { duration: 3000, data: vFrame, sync: true },
        { duration: 3000, data: vFrame, sync: false },
        { duration: 3000, data: vFrame, sync: false },
        { duration: 3000, data: vFrame, sync: false },
      ],
    }),
    { prependedVideoTicks: 6000 }
  );

  const res = builder.finish();
  const mp4 = concatParts(res.parts, res.totalBytes);
  const meta = readTrackMdhdDurations(mp4);
  assert.equal(meta.vide.duration, 12000);
});

