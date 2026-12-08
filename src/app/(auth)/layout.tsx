export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen flex items-center justify-center px-6 bg-neutral-950 text-neutral-100">
      {children}
    </main>
  );
}
