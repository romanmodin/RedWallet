describe('Keystone Send device and distribution eligibility', () => {
  it.each([
    ['ios', 'phone', { internalKeystone: true, keystoneOneSend: true }, true, true],
    ['ios', 'phone', { internalKeystone: false, keystoneOneSend: true }, false, true],
    ['ios', 'phone', { internalKeystone: false, keystoneOneSend: true, publicProtectedKeystone: true }, true, true],
    ['ios', 'phone', { internalKeystone: false, keystoneOneSend: true, publicProtectedKeystone: 'true' }, false, true],
    ['ios', 'phone', { internalKeystone: false, keystoneOneSend: false, publicProtectedKeystone: true }, false, false],
    ['ios', 'phone', { keystoneOneSend: true, publicProtectedKeystone: true }, false, true],
    ['ios', 'pad', { internalKeystone: false, keystoneOneSend: true, publicProtectedKeystone: true }, false, false],
    ['ios', undefined, { internalKeystone: false, keystoneOneSend: true, publicProtectedKeystone: true }, false, false],
    ['android', 'phone', { internalKeystone: false, keystoneOneSend: true, publicProtectedKeystone: true }, false, false],
    ['ios', 'phone', { internalKeystone: false, keystoneOneSend: false }, false, false],
    ['ios', 'phone', { internalKeystone: false, keystoneOneSend: 'true' }, false, false],
    ['ios', 'phone', { internalKeystone: true }, true, true],
    ['ios', 'phone', { internalKeystone: false }, false, false],
    ['ios', 'phone', { internalKeystone: 'true' }, false, false],
    ['ios', 'phone', undefined, false, false],
    ['ios', 'pad', { internalKeystone: true, keystoneOneSend: true }, false, false],
    ['ios', undefined, { internalKeystone: true, keystoneOneSend: true }, false, false],
    ['android', 'phone', { internalKeystone: true, keystoneOneSend: true }, false, false],
  ])('handles %s device %s with native capabilities %j', (os, idiom, capabilities, permanent, once) => {
    jest.isolateModules(() => {
      jest.doMock('react-native', () => ({
        Platform: { OS: os, constants: { interfaceIdiom: idiom } },
        NativeModules: { RedWalletSeparationHTTP: capabilities },
      }));
      const policy = require('../../class/xbt/standard-hardware-platform.ios');
      expect(policy.STANDARD_HARDWARE_RELEASE_ENABLED).toBe(permanent);
      expect(policy.STANDARD_HARDWARE_ONE_SEND_ENABLED).toBe(once);
    });
  });
});
