// Metro configuration for the standalone native project (DC-035).
// apps/mobile keeps its own lockfile, so React Native resolves its own React
// copy. Only the shared DC-004 design tokens are read from outside the app.
const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

config.watchFolders = [...(config.watchFolders ?? []), path.resolve(__dirname, '../../docs/design'),
  // DC-038: the WAV encoder shared with the web app (pure TypeScript).
  path.resolve(__dirname, '../web/src/features/voice'),
  // DC-062: the advertising rules shared with the web app (pure TypeScript).
  path.resolve(__dirname, '../web/src/features/ads'),
];

module.exports = config;
