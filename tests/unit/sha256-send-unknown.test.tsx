import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import * as bitcoin from 'bitcoinjs-lib';
import Confirm from '../../screen/send/Confirm';
import PsbtWithHardwareWallet from '../../screen/send/psbtWithHardwareWallet';
import { UnknownBroadcastOutcome } from '../../class/btc/broadcast-error';
import { BtcWatchOnlyWallet } from '../../class/wallets/btc-watch-only-wallet';
import { BtcSegwitBech32Wallet } from '../../class/wallets/btc-segwit-bech32-wallet';
import loc from '../../loc';

const mockRoute = { params: {} };
const mockWallets: Array<BtcWatchOnlyWallet | BtcSegwitBech32Wallet> = [];
const mockNavigation = {
  navigate: jest.fn(),
  goBack: jest.fn(),
  setOptions: jest.fn(),
};
const mockAlert = jest.fn();
jest.mock('../../blue_modules/hapticFeedback', () => ({
  __esModule: true,
  default: jest.fn(),
  HapticFeedbackTypes: { NotificationError: 'notificationError' },
}));
jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useRoute: () => mockRoute,
  useIsFocused: () => true,
}));
jest.mock('../../hooks/useExtendedNavigation', () => ({
  useExtendedNavigation: () => mockNavigation,
}));
jest.mock('../../hooks/context/useStorage', () => ({
  useStorage: () => ({ wallets: mockWallets }),
}));
jest.mock('../../hooks/context/useSettings', () => ({
  useSettings: () => ({ isElectrumDisabled: true }),
}));
jest.mock('../../hooks/useBiometrics', () => ({
  useBiometrics: () => ({ isBiometricUseCapableAndEnabled: async () => false }),
}));
jest.mock('../../components/Alert', () => ({
  __esModule: true,
  default: (...args: unknown[]) => mockAlert(...args),
}));
jest.mock('../../components/themes', () => {
  const actual = jest.requireActual('../../components/themes');
  return { ...actual, useTheme: () => actual.BlueDefaultTheme };
});
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

test.each(['software', 'hardware'])('%s Send stays disabled after an uncertain SHA-256 submission', async kind => {
  jest.clearAllMocks();
  const watch = new BtcWatchOnlyWallet();
  const wallet = kind === 'hardware' ? watch : new BtcSegwitBech32Wallet();
  jest.spyOn(wallet, 'getID').mockReturnValue('sha256-test');
  const broadcast = jest.spyOn(wallet, 'broadcastTx').mockRejectedValue(new UnknownBroadcastOutcome());
  mockWallets.splice(0, mockWallets.length, wallet);
  const tx = new bitcoin.Transaction();
  tx.addInput(new Uint8Array(32).fill(7), 0);
  tx.addOutput(new Uint8Array([0x51]), 1234n);
  const psbt = new bitcoin.Psbt();
  psbt.addInput({
    hash: tx.ins[0].hash,
    index: 0,
    witnessUtxo: { script: new Uint8Array([0x51]), value: 1235n },
  });
  // This component test starts after review. Signature verification has separate wallet tests.
  jest.spyOn(watch, 'getSigningReview').mockReturnValue('Synthetic review');
  jest.spyOn(watch, 'acceptSignedTransaction').mockReturnValue(tx);
  mockRoute.params = {
    walletID: 'sha256-test',
    recipients: [{ value: 1234 }],
    targets: [],
    tx: tx.toHex(),
    txhex: tx.toHex(),
    psbt,
    fee: 0,
    satoshiPerByte: 1,
  };
  const view = render(kind === 'hardware' ? <PsbtWithHardwareWallet /> : <Confirm />);
  const send = () => view.getByText(loc.send.confirm_sendNow);
  fireEvent.press(send());
  await waitFor(() =>
    expect(mockAlert).toHaveBeenCalledWith({
      message: new UnknownBroadcastOutcome().message,
    }),
  );
  expect(
    view.getByTestId(kind === 'hardware' ? 'PsbtWithHardwareWalletBroadcastTransactionButton' : 'ConfirmBroadcastButton'),
  ).toBeDisabled();
  fireEvent.press(send());
  expect(broadcast).toHaveBeenCalledTimes(1);
  expect(mockNavigation.navigate).not.toHaveBeenCalled();
});
