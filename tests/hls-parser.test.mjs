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
