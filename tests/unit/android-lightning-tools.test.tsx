import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';
import { NativeModules, Platform } from 'react-native';
import SettingsTools from '../../screen/settings/SettingsTools';

const mockNavigate = jest.fn();
jest.mock('../../hooks/context/useStorage', () => ({ useStorage: () => ({ wallets: [] }) }));
jest.mock('../../hooks/useExtendedNavigation', () => ({ useExtendedNavigation: () => ({ navigate: mockNavigate }) }));
jest.mock('../../blue_modules/wallet-network', () => ({ isBtcWallet: () => false }));
jest.mock('../../components/Alert', () => jest.fn());
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }),
}));
jest.mock('../../components/themes', () => {
  const real = jest.requireActual('../../components/themes');
  return { ...real, useTheme: () => real.BlueDefaultTheme };
});

const original = NativeModules.XBTLightningBridge;
const os = Platform.OS;
afterEach(() => {
  Platform.OS = os;
  NativeModules.XBTLightningBridge = original;
  jest.clearAllMocks();
});

test.each([
  ['mainnet', 'On-device XBT Lightning node · Mainnet'],
  ['regtest', 'On-device test node · Regtest'],
  ['unknown', 'Lightning network unavailable'],
  [undefined, 'Lightning network unavailable'],
  [' mainnet', 'Lightning network unavailable'],
])('Android displays the embedded node network for %s without starting it', (xbtNetwork, label) => {
  Platform.OS = 'android';
  const run = jest.fn();
  NativeModules.XBTLightningBridge = { xbtNetwork, run };
  const screen = render(<SettingsTools />);
  expect(screen.getByText(label!)).toBeTruthy();
  expect(run).not.toHaveBeenCalled();
  fireEvent.press(screen.getByTestId('XBTLightningSettingsTool'));
  expect(mockNavigate).toHaveBeenCalledWith('XBTLightning');
  expect(run).not.toHaveBeenCalled();
});

test('Android without an embedded node never advertises Lightning', () => {
  Platform.OS = 'android';
  NativeModules.XBTLightningBridge = undefined;
  const screen = render(<SettingsTools />);
  expect(screen.queryByTestId('XBTLightningSettingsTool')).toBeNull();
});
