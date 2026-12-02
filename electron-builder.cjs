// Packaging, from the settings every neriftafu app shares: an installer on Windows, an AppImage and a .deb on Linux.
// The NDI addon has to sit outside the asar to load. Linux has no NDI runtime to install, so the Linux packages carry
// libndi.so from the NDI SDK: put it in ndi-runtime/ first (the core's fetch-sdk-linux.sh does) and the app loads it
// from resources/ndi.
const { builderConfig } = require('@neriftafu/app-core/build');

module.exports = builderConfig({
  appId: 'com.neriftafu.presentation-player',
  productName: 'Presentation Player',
  repo: 'presentation-player',
  artifact: 'PresentationPlayer-Setup',
  linuxName: 'presentation-player',
  category: 'AudioVideo',
  extra: {
    files: ['dist/**/*', '!dist/**/*.map', 'static/**/*', 'build/Release/*.node', 'package.json'],
    asarUnpack: ['build/Release/*.node'],
    linux: { extraResources: [{ from: 'ndi-runtime', to: 'ndi', filter: ['libndi.so*'] }] },
  },
});
