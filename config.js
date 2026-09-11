(function exposeEcouterConfig(root) {
  'use strict';

  // Set this after deploying services/study-map-api. Leaving it blank keeps
  // the extension completely local and hides the online-map control.
  root.EcouterConfig = Object.freeze({
    studyMapApiBaseUrl: '',
    // Optional same-origin endpoint on your own login service. It exchanges a
    // secure first-party session cookie for a short-lived bearer grant; tokens
    // are kept only in service-worker memory. Leave blank only for local/dev
    // StudyMap deployments configured with AUTH_REQUIRED=false.
    studyMapGrantPath: '',
    onlineLookupTimeoutMs: 2500,
    onlineGenerationTimeoutMs: 20000,
    // Audio capture remains entirely local when no StudyMap service URL is
    // configured. A configured service may receive only short rolling chunks
    // while the extension is active; raw audio is never written to storage.
    audioVerificationEnabled: true,
    audioChunkDurationMs: 4000,
    audioChunkOverlapMs: 1000,
    audioClockSampleIntervalMs: 125,
    localAudioTranscriptionEnabled: true,
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
