// Top-level route (NOT under (app)): the (app) layout is the terms gate, so a user
// reading this disclosure mid-consent would redirect-loop if it were nested there.
// Public per middleware's isPublicPath, so a logged-out visitor can read it too.
export default function SubProcessorsLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-dvh bg-neutral-950 text-neutral-100">
      <div className="mx-auto max-w-2xl px-6 py-10">{children}</div>
    </main>
  );
}
