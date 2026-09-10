(function exposeEcouterConfig(root) {
  'use strict';

  // Set this after deploying services/study-map-api. Leaving it blank keeps
  // the extension completely local and hides the online-map control.
  root.EcouterConfig = Object.freeze({
    studyMapApiBaseUrl: '',
    onlineLookupTimeoutMs: 2500,
    onlineGenerationTimeoutMs: 20000,
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
