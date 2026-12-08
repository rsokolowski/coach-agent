export const CLIP_MIMES = ['video/mp4', 'video/quicktime', 'video/webm'] as const;
export type ClipMime = (typeof CLIP_MIMES)[number];

export const MAX_CLIP_BYTES = 100 * 1024 * 1024; // 100 MB
export const MAX_CLIP_DURATION_SEC = 90;
export const CLIPS_INDEX_LIMIT = 30;

export const CLIP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EXT_BY_MIME: Record<ClipMime, string> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
};

export function extForClipMime(mime: string): string | null {
  return EXT_BY_MIME[mime as ClipMime] ?? null;
}

// Never trust the client's Content-Type; sniff the actual container bytes.
//   mp4/mov: the ISO-BMFF `ftyp` box — 4-byte size, then 'ftyp' at offset 4, then a
//            4-char major brand. Brands starting 'qt' are QuickTime (.mov); else mp4.
//   webm/mkv: the EBML magic 0x1A45DFA3 at offset 0.
export function sniffClipMime(buf: Uint8Array): ClipMime | null {
  if (
    buf.length >= 4 &&
    buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3
  ) {
    return 'video/webm';
  }
  if (
    buf.length >= 12 &&
    buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70 // 'ftyp'
  ) {
    // major brand at offset 8..11; 'qt  ' (0x71 0x74) → QuickTime/.mov.
    return buf[8] === 0x71 && buf[9] === 0x74 ? 'video/quicktime' : 'video/mp4';
  }
  return null;
}
