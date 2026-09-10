'use strict';

// Node entry point for the same dependency-free core that Chrome injects.
// Keeping the browser build at the extension root avoids a build step for
// people loading the unpacked extension.
module.exports = require('../../core.js');
