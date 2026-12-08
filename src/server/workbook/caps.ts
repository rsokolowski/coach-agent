// Char-based proxies for the workbook token soft-caps (~3.5 chars/token for this
// mixed EN-prompt + PL-content stream). Both caps are soft/eventual — enforced only
// when a compaction actually runs. See the workbook A/B-compaction spec §8.
export const A_CAP_CHARS = 7000; // part A target (~2k tokens); compaction prunes toward this
export const B_CAP_CHARS = 3500; // live-notes (part B) threshold (~1k tokens); append_note trigger
