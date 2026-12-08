import React from 'react';
import { render, waitFor } from '@testing-library/react-native';
import * as bitcoin from 'bitcoinjs-lib';
import PsbtWithHardwareWallet from '../../screen/send/psbtWithHardwareWallet';
import { WatchOnlyWallet } from '../../class/wallets/watch-only-wallet';
import loc from '../../loc';

const mockRoute = { params: {} };
const mockWallets: WatchOnlyWallet[] = [];
const mockNavigation = { goBack: jest.fn(), setParams: jest.fn() };
const mockAlert = jest.fn();
jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useRoute: () => mockRoute,
  useIsFocused: () => true,
}));
jest.mock('../../hooks/useExtendedNavigation', () => ({ useExtendedNavigation: () => mockNavigation }));
jest.mock('../../hooks/context/useStorage', () => ({ useStorage: () => ({ wallets: mockWallets }) }));
jest.mock('../../hooks/context/useSettings', () => ({ useSettings: () => ({ isElectrumDisabled: true }) }));
jest.mock('../../hooks/useBiometrics', () => ({ useBiometrics: () => ({ isBiometricUseCapableAndEnabled: async () => false }) }));
jest.mock('../../components/Alert', () => ({ __esModule: true, default: (...args: unknown[]) => mockAlert(...args) }));
jest.mock('../../components/themes', () => {
  const actual = jest.requireActual('../../components/themes');
  return { ...actual, useTheme: () => actual.BlueDefaultTheme };
});
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }));
jest.mock('../../components/DynamicQRCode', () => ({ DynamicQRCode: () => null }));

beforeEach(() => {
  mockRoute.params = {};
  mockWallets.length = 0;
  jest.clearAllMocks();
});

it('uses the exact reviewed exception on QR and returned transaction, then revokes it when the review closes', async () => {
  const wallet = new WatchOnlyWallet();
  jest.spyOn(wallet, 'getID').mockReturnValue('watch-fixture');
  const request = new bitcoin.Psbt().addInput({ hash: new Uint8Array(32).fill(1), index: 0 });
  request.addOutput({ script: new Uint8Array([0x51]), value: 1000n });
  const signed = request.toBase64();
  const tx = new bitcoin.Transaction();
  tx.addInput(request.txInputs[0].hash, 0);
  tx.addOutput(request.txOutputs[0].script, 1000n);
  // Wallet signature and transport checks have dedicated tests with signed fixtures.
  const auth = jest.spyOn(wallet, 'replayCheckSkippedFor').mockImplementation(value => value === request);
  const combine = jest.spyOn(wallet, 'combinePsbt').mockReturnValue(tx);
  const cancel = jest.spyOn(wallet, 'cancelStandardSignerOnce');
  mockWallets.push(wallet);
  mockRoute.params = { walletID: 'watch-fixture', psbt: request };
  const view = render(<PsbtWithHardwareWallet />);
  expect(wallet.getHardwareSigningMode()).toBe('unified');
  expect(view.getByTestId('StandardHardwareSigningNotice')).toBeTruthy();
  expect(view.getByText(/XBT-only protection is off for this send/)).toBeTruthy();

  mockRoute.params = { ...mockRoute.params, deepLinkPSBT: signed };
  view.rerender(<PsbtWithHardwareWallet />);
  await waitFor(() => expect(view.getByTestId('SignedTransactionHex').props.value).toBe(tx.toHex()));
  expect(auth).toHaveBeenCalledWith(request);
  expect(combine).toHaveBeenCalledWith(request, signed);
  expect(view.getByText(/XBT-only protection is off for this send/)).toBeTruthy();
  expect(cancel).not.toHaveBeenCalled();
  view.unmount();
  expect(cancel).toHaveBeenCalledWith(request);
});

it('refuses an unsolicited signing link with no original request', () => {
  mockRoute.params = { deepLinkPSBT: 'no-session' };
  const view = render(<PsbtWithHardwareWallet />);
  expect(mockAlert).toHaveBeenCalledWith({ message: loc.send.no_tx_signing_in_progress });
  expect(view.queryByTestId('SignedTransactionHex')).toBeNull();
  expect(view.queryByTestId('StandardHardwareSigningNotice')).toBeNull();
});
