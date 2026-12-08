import { describe, it, expect } from 'vitest';
import { sniffClipMime, extForClipMime, CLIP_ID_RE, MAX_CLIP_BYTES } from '@/server/clips/validate';

// mp4: ....ftyp at offset 4 ; mov(quicktime): ....ftypqt   ; webm/mkv: EBML 1A45DFA3
const MP4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
const MOV = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00]);

describe('sniffClipMime', () => {
  it('detects mp4 via ftyp@4 (default mp4 brand)', () => {
    expect(sniffClipMime(MP4)).toBe('video/mp4');
  });
  it('detects quicktime via ftyp + qt brand', () => {
    expect(sniffClipMime(MOV)).toBe('video/quicktime');
  });
  it('detects webm/mkv via EBML header', () => {
    expect(sniffClipMime(WEBM)).toBe('video/webm');
  });
  it('rejects non-video bytes', () => {
    expect(sniffClipMime(new TextEncoder().encode('not a video at all xx'))).toBeNull();
  });
  it('rejects a too-short buffer', () => {
    expect(sniffClipMime(Buffer.from([0x66, 0x74]))).toBeNull();
  });
});

describe('extForClipMime', () => {
  it('maps known mimes', () => {
    expect(extForClipMime('video/mp4')).toBe('mp4');
    expect(extForClipMime('video/quicktime')).toBe('mov');
    expect(extForClipMime('video/webm')).toBe('webm');
  });
  it('returns null for unknown', () => {
    expect(extForClipMime('video/avi')).toBeNull();
  });
});

describe('constants', () => {
  it('id regex + byte cap', () => {
    expect(CLIP_ID_RE.test('0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b')).toBe(true);
    expect(CLIP_ID_RE.test('nope')).toBe(false);
    expect(MAX_CLIP_BYTES).toBe(100 * 1024 * 1024);
  });
});
