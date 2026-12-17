// Build-time stub for the `firebase/app` and `firebase/analytics` imports in
// opengamedata-log-js@3.0.0-rc1.
//
// WHY THIS EXISTS (upstream bug, present in BOTH 3.0.0-rc1 and 3.0.0-rc2):
// src/OGDLog.Firebase.js does
//     import { initializeApp, FirebaseOptions } from "firebase/app";
//     import { getAnalytics, Analytics, logEvent } from "firebase/analytics";
// but `FirebaseOptions` and `Analytics` are TYPES, not runtime exports, in
// firebase v9. Any real ES-module bundler therefore fails hard:
//     [ERROR] No matching export in ".../firebase/app/..." for import "FirebaseOptions"
//     [ERROR] No matching export in ".../firebase/analytics/..." for import "Analytics"
// (They should be `import type` / JSDoc-only.)
//
// Jo Wilder constructs OGDLogger with no firebaseConfig, so InitializeFirebase()
// is never called and nothing below is ever executed at runtime. Aliasing the
// two firebase entry points to this stub both works around the upstream bug and
// keeps ~1MB of unused firebase SDK out of the bundle.
//
// Remove this file, and the two --alias: flags in package.json, once upstream
// fixes the imports (https://github.com/opengamedata/ogd-log-js).

export const FirebaseOptions = undefined;
export const Analytics = undefined;

export function initializeApp() {
    throw new Error("[jowilder] Firebase is not bundled: construct OGDLogger without a firebaseConfig.");
}

export function getAnalytics() {
    throw new Error("[jowilder] Firebase is not bundled: construct OGDLogger without a firebaseConfig.");
}

export function logEvent() {
    /* no-op: Firebase is not bundled for this game */
}
