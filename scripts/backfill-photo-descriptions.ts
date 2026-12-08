import 'dotenv/config';
import { db } from '@/server/db/client';
import { users } from '@/server/db/schema';
import {
  listSentPhotosWithoutDescription,
  savePhotoDescription,
} from '@/server/photos/store';
import { describeNewPhoto } from '@/server/photos/describe';
import { eyesModelId } from '@/server/llm/gemini';

// One-shot: describe sent photos that predate the describer. Idempotent — only rows
// with a null description are touched. Needs DATABASE_URL, DATA_ROOT, GEMINI_API_KEY.
async function main() {
  const allUsers = await db.select({ id: users.id }).from(users);
  let done = 0;
  for (const u of allUsers) {
    const pending = await listSentPhotosWithoutDescription(u.id);
    for (const p of pending) {
      const desc = await describeNewPhoto({
        userId: u.id,
        photo: { id: p.id, mime: p.mime },
        userMessage: '(backfill — brak kontekstu wiadomości)',
      });
      if (desc) {
        await savePhotoDescription(u.id, p.id, { ...desc, describerModel: eyesModelId() });
        done++;
        console.log(`described ${p.id} [${desc.kind}]`);
      } else {
        console.warn(`skipped ${p.id} (file missing or unparseable)`);
      }
    }
  }
  console.log(`backfill complete: ${done} photos described`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
