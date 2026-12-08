export type ProcessedPhoto = { blob: Blob; width: number; height: number };

export const MAX_EDGE_PX = 1536;
const JPEG_QUALITY = 0.82;

export function fitWithin(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width, height };
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

// Decode -> downscale -> JPEG re-encode. The re-encode also strips EXIF (incl. GPS)
// while the browser honors EXIF orientation during decode. Throws Error('decode_failed')
// for formats the browser cannot decode.
export async function processImageFile(file: File, maxEdge = MAX_EDGE_PX): Promise<ProcessedPhoto> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('decode_failed');
  }
  try {
    const { width, height } = fitWithin(bitmap.width, bitmap.height, maxEdge);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) throw new Error('decode_failed');
    ctx2d.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY),
    );
    if (!blob) throw new Error('decode_failed');
    return { blob, width, height };
  } finally {
    bitmap.close();
  }
}
