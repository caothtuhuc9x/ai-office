module.exports = {
  buildIdentifier: () => require('./package.json').version,
  packagerConfig: {
    name: 'AI Office',
    executableName: 'AI Office',
    asar: true,
    extraResource: ['assets'],
    ignore: [/^\/assets(?:\/|$)/, /^\/src(?:\/|$)/, /^\/tests(?:\/|$)/, /^\/out(?:\/|$)/, /^\/test-results(?:\/|$)/, /^\/\.git(?:\/|$)/]
  },
  makers: [{ name: '@electron-forge/maker-zip', platforms: ['win32'] }],
};
