import { describe, it, expect } from 'vitest';
import { slugifyExercise, effectiveSlug } from '@/server/exercises/slug';

describe('slugifyExercise', () => {
  // Parity with the SQL migration expression
  // (drizzle/0005_busy_rawhide_kid.sql create+copy):
  //   trim(both '-' from substring(trim(both '-' from
  //     regexp_replace(translate(normalize(name,NFC),'ąćęłńóśźż','acelnoszz'),
  //     '[^a-z0-9]+','-','g')) for 100))
  // The SQL now also NFC-normalizes and caps at 100 chars, matching slugifyExercise;
  // only case folding remains TS-only (the migration's input is already lowercase
  // via normalizeExerciseName). So the '  Pull-Up  ' fixture diverges from the SQL
  // by design (case), while the 100-char cap and NFC tests now agree with it.
  // If you change the TS function, recompute the fixtures by hand against that SQL.
  it.each([
    ['podciąganie', 'podciaganie'],
    ['podciąganie  nachwytem', 'podciaganie-nachwytem'],
    ['wykrok z żółtą gumą (split squat)', 'wykrok-z-zolta-guma-split-squat'],
    ['ćwiczenie: ściana / źrebak', 'cwiczenie-sciana-zrebak'],
    ['  Pull-Up  ', 'pull-up'],
    ['pull-up-overhand', 'pull-up-overhand'], // idempotent on clean slugs
    ['---', ''],
    ['💪', ''],
  ])('%s → %s', (input, expected) => {
    expect(slugifyExercise(input)).toBe(expected);
  });

  it('caps at 100 chars without a trailing dash', () => {
    const long = 'a'.repeat(99) + ' bcd';
    const out = slugifyExercise(long);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out.endsWith('-')).toBe(false);
  });

  it('folds decomposed (NFD) diacritics to the same slug as precomposed', () => {
    // 'ą' as 'a' + combining ogonek (U+0328), built from an escape so the
    // literal is unambiguously NFD regardless of editor normalization. NFC
    // composes it to U+0105, after which the diacritic map applies. Without
    // NFC the bare 'a' survives and splits the global index key.
    const decomposed = 'podciąganie';
    expect(decomposed.normalize('NFC')).not.toBe(decomposed); // sanity: input is truly NFD
    expect(slugifyExercise(decomposed)).toBe('podciaganie');
  });

  it('is idempotent', () => {
    const once = slugifyExercise('Wykrok z żółtą gumą');
    expect(slugifyExercise(once)).toBe(once);
  });
});

describe('effectiveSlug', () => {
  it('prefers the authored slug', () => {
    expect(effectiveSlug('pull-up-overhand', 'podciąganie nachwytem')).toBe('pull-up-overhand');
  });
  it('repairs a malformed authored slug', () => {
    expect(effectiveSlug('Pull Up Overhand', 'podciąganie')).toBe('pull-up-overhand');
  });
  it('falls back to the name when slug is missing or slugifies to empty', () => {
    expect(effectiveSlug(undefined, 'podciąganie')).toBe('podciaganie');
    expect(effectiveSlug('💪', 'podciąganie')).toBe('podciaganie');
  });
  it('returns empty only when both inputs slugify to empty', () => {
    expect(effectiveSlug(undefined, '💪')).toBe('');
  });
});
