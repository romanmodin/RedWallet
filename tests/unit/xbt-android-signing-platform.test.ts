describe('Android protected signing qualification', () => {
  const native = { androidQualification: true, get: jest.fn(), cancel: jest.fn() };
  it.each([
    { os: 'android', module: native, expected: true },
    { os: 'android', module: undefined, expected: false },
    { os: 'android', module: { ...native, androidQualification: false }, expected: false },
    { os: 'android', module: { ...native, androidQualification: 'true' }, expected: false },
    { os: 'android', module: { ...native, get: undefined }, expected: false },
    { os: 'android', module: { ...native, cancel: undefined }, expected: false },
    { os: 'android', module: { internalKeystone: true, publicProtectedKeystone: true, keystoneOneSend: true }, expected: false },
    { os: 'ios', module: native, expected: false },
    { os: 'other', module: native, expected: false },
  ])('requires Android and the complete native qualification capability %#', ({ os, module, expected }) => {
    jest.isolateModules(() => {
      jest.doMock('react-native', () => ({ Platform: { OS: os }, NativeModules: { RedWalletSeparationHTTP: module } }));
      const policy = require('../../class/xbt/standard-hardware-platform.android');
      expect(policy.STANDARD_HARDWARE_RELEASE_ENABLED).toBe(expected);
      expect(policy.STANDARD_HARDWARE_ONE_SEND_ENABLED).toBe(expected);
    });
  });
});
