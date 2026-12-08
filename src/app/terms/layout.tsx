// Deliberately NOT under (app): that layout is the terms gate, so nesting /terms there
// would redirect-loop. Still auth-gated by the middleware (it's not a public path).
export default function TermsLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-dvh bg-neutral-950 text-neutral-100">
      <div className="mx-auto max-w-2xl px-6 py-10">{children}</div>
    </main>
  );
}
