import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

// Pure server-side suites opt into the node environment (`// @vitest-environment node`);
// the DOM globals below don't exist there, so skip the jsdom-only setup.
if (typeof Element !== 'undefined') {
  // jsdom doesn't implement scrollTo; components calling it shouldn't crash tests.
  Element.prototype.scrollTo = Element.prototype.scrollTo ?? (() => {});
}

afterEach(() => {
  cleanup();
});
