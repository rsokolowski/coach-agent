const PL_MAP: Record<string, string> = {
  ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z',
};

// The single keying function for the global exercise_videos table. Mirrored by
// the SQL expression in the create+copy migration — keep the two in sync (the
// fixtures in tests/server/exercises/slug.test.ts pin the parity).
export function slugifyExercise(input: string): string {
  return input
    .normalize('NFC')
    .trim()
    .toLocaleLowerCase('pl-PL')
    .replace(/[ąćęłńóśźż]/g, (c) => PL_MAP[c] ?? c)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)
    .replace(/-+$/g, '');
}

// Agent-authored slug wins when it survives slugify; otherwise derive from the
// Polish name. Empty result means "no video for this exercise", never an error.
export function effectiveSlug(exerciseSlug: string | undefined, exerciseName: string): string {
  const authored = exerciseSlug ? slugifyExercise(exerciseSlug) : '';
  return authored || slugifyExercise(exerciseName);
}
