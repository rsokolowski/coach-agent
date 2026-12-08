import { describe, it, expect } from 'vitest';
import { extForMime, sniffImageMime } from '@/server/photos/validate';

describe('sniffImageMime', () => {
  it('detects JPEG by magic bytes', () => {
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toBe('image/jpeg');
  });

  it('detects PNG by magic bytes', () => {
    expect(
      sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])),
    ).toBe('image/png');
  });

  it('detects WEBP (RIFF....WEBP)', () => {
    const bytes = new Uint8Array(12);
    bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
    expect(sniffImageMime(bytes)).toBe('image/webp');
  });

  it('rejects RIFF that is not WEBP (e.g. WAVE)', () => {
    const bytes = new Uint8Array(12);
    bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    bytes.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
    expect(sniffImageMime(bytes)).toBeNull();
  });

  it('rejects non-image bytes and short buffers', () => {
    expect(sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toBeNull(); // GIF
    expect(sniffImageMime(new TextEncoder().encode('hello world!'))).toBeNull();
    expect(sniffImageMime(new Uint8Array([]))).toBeNull();
    expect(sniffImageMime(new Uint8Array([0xff]))).toBeNull();
  });
});

describe('extForMime', () => {
  it('maps the three allowed mimes and rejects others', () => {
    expect(extForMime('image/jpeg')).toBe('jpg');
    expect(extForMime('image/png')).toBe('png');
    expect(extForMime('image/webp')).toBe('webp');
    expect(extForMime('image/gif')).toBeNull();
    expect(extForMime('text/html')).toBeNull();
  });
});
