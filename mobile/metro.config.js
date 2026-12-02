const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

// Enable inlineRequires so Expo Go / Android only evaluates unopened portals & heavy modules on demand,
// dramatically speeding up startup and Fast Refresh reloads without changing bundle behavior.
config.transformer = {
  ...config.transformer,
  getTransformOptions: async () => ({
    transform: {
      experimentalImportSupport: true,
      inlineRequires: true,
    },
  }),
};

module.exports = config;
