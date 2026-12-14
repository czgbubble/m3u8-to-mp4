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
