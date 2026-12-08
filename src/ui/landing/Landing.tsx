import {
  Nav,
  Hero,
  HowItWorks,
  Features,
  OutputsTrio,
  Extras,
  AccessRequestSection,
  Footer,
} from './sections';

export function Landing() {
  return (
    <div className="min-h-screen bg-[#0b0a12] text-[#e9e7f0]">
      <Nav />
      <main>
        <Hero />
        <HowItWorks />
        <Features />
        <OutputsTrio />
        <Extras />
        <AccessRequestSection />
      </main>
      <Footer />
    </div>
  );
}
