import { log } from '@/server/log';
import { getConfig } from '@/server/config';

// Single source of truth for the accepted-terms version. Bumping this value re-gates
// EVERY user to /terms on their next visit (the gate checks for an acceptance row at
// this exact version). Keep it in sync with the `Terms` namespace text in
// messages/pl.json: any material change to the terms means bumping this. The value is
// opaque — a date string is convention, not parsed.
export const TERMS_VERSION = '2026-06-23';

export interface ControllerIdentity {
  name: string | null;
  contact: string | null;
  location: string | null;
}

// Module-level guard so the production warning fires at most once per process, not on
// every /privacy render.
let controllerWarned = false;

// Reads the data-controller identity (GDPR Art. 13/14) purely from config —
// NO defaults, ever. A blank/unset value yields null; the /privacy page maps null to a
// localized "[nie skonfigurowano]" marker so the gap is visible rather than silently
// papered over with a placeholder identity. In production a missing field is a real
// compliance hole, so we log.warn once.
export function getControllerIdentity(): ControllerIdentity {
  const { legal } = getConfig();
  const identity: ControllerIdentity = {
    name: legal.controllerName,
    contact: legal.controllerContact,
    location: legal.controllerLocation,
  };

  if (
    process.env.NODE_ENV === 'production' &&
    !controllerWarned &&
    (identity.name === null || identity.contact === null || identity.location === null)
  ) {
    controllerWarned = true;
    log.warn(
      {
        nameSet: identity.name !== null,
        contactSet: identity.contact !== null,
        locationSet: identity.location !== null,
      },
      'controller identity incomplete: set legal.controllerName/Contact/Location for /privacy',
    );
  }

  return identity;
}
