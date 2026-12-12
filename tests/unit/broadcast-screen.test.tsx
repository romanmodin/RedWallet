import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { NativeModules } from 'react-native';
import fixture from '../fixtures/xbt-knots-regtest-acceptance.json';
import * as bitcoin from 'bitcoinjs-lib';
import { gatewayNetwork } from '../../class/xbt/reticulum-gateway';
import Broadcast from '../../screen/send/Broadcast';
import * as BlueElectrum from '../../blue_modules/BlueElectrum';
import presentAlert from '../../components/Alert';
import { majorTomToGroundControl } from '../../blue_modules/notifications';
import loc from '../../loc';

jest.mock('../../blue_modules/BlueElectrum', () => ({
  ensureConnected: jest.fn(),
}));
jest.mock('../../class/wallets/hd-segwit-bech32-wallet', () => ({
  HDSegwitBech32Wallet: jest.fn().mockImplementation(() => ({ broadcastTx: mockBroadcastTx })),
}));
jest.mock('../../components/Alert', () => jest.fn());
jest.mock('../../blue_modules/hapticFeedback', () => ({
  __esModule: true,
  default: jest.fn(),
  HapticFeedbackTypes: {
    NotificationSuccess: 'notificationSuccess',
    NotificationError: 'notificationError',
  },
}));
jest.mock('../../blue_modules/notifications', () => ({
  majorTomToGroundControl: jest.fn(),
}));
jest.mock('../../helpers/scan-qr', () => ({ scanQrHelper: jest.fn() }));
jest.mock('../../components/BlueBigCheckmark', () => ({
  BlueBigCheckmark: () => null,
}));
jest.mock('../../components/themes', () => ({
  useTheme: () => ({ colors: {} }),
}));
jest.mock('../../components/SettingsSection', () => {
  const { View } = require('react-native');
  return {
    SettingsScrollView: View,
    SettingsSection: View,
    settingsCardContent: {},
  };
});
jest.mock('../../components/Button', () => {
  const { Pressable, Text } = require('react-native');
  return ({ title, ...props }: any) => (
    <Pressable {...props}>
      <Text>{title}</Text>
    </Pressable>
  );
});

const mockBroadcastTx = jest.fn();
const transaction = new bitcoin.Transaction();
transaction.addInput(new Uint8Array(32).fill(1), 0);
transaction.addOutput(new Uint8Array([0x51]), 1000n);
const hex = transaction.toHex();

beforeEach(() => {
  jest.clearAllMocks();
  (BlueElectrum.ensureConnected as jest.Mock).mockResolvedValue(true);
  mockBroadcastTx.mockResolvedValue(true);
});

function submit(input: string) {
  const view = render(<Broadcast />);
  fireEvent.changeText(view.getByTestId('TxHex'), input);
  fireEvent.press(view.getByTestId('BroadcastButton'));
  return view;
}

test.each(['invalid', '0', '00', hex.slice(0, -2), hex + '00', hex + 'f', hex + 'xx'])(
  'rejects malformed transaction %s locally even when the server cannot respond',
  async input => {
    (BlueElectrum.ensureConnected as jest.Mock).mockImplementation(() => new Promise(() => {}));
    const view = submit(input);
    await waitFor(() => expect(presentAlert).toHaveBeenCalled());
    expect(view.getByText(loc.send.broadcastError)).toBeTruthy();
    expect(BlueElectrum.ensureConnected).not.toHaveBeenCalled();
    expect(mockBroadcastTx).not.toHaveBeenCalled();
    expect(majorTomToGroundControl).not.toHaveBeenCalled();
  },
);

test('empty or whitespace-only input cannot start a broadcast', () => {
  const view = render(<Broadcast />);
  fireEvent.press(view.getByTestId('BroadcastButton'));
  fireEvent.changeText(view.getByTestId('TxHex'), '  \n ');
  fireEvent.press(view.getByTestId('BroadcastButton'));
  expect(BlueElectrum.ensureConnected).not.toHaveBeenCalled();
  expect(mockBroadcastTx).not.toHaveBeenCalled();
});

test('valid input still requires connectivity before broadcasting', async () => {
  (BlueElectrum.ensureConnected as jest.Mock).mockResolvedValue(false);
  const view = submit(hex);
  await waitFor(() =>
    expect(presentAlert).toHaveBeenCalledWith({
      title: loc.errors.error,
      message: loc.errors.network,
    }),
  );
  expect(view.getByText(loc.send.broadcastError)).toBeTruthy();
  expect(mockBroadcastTx).not.toHaveBeenCalled();
  expect(majorTomToGroundControl).not.toHaveBeenCalled();
});

test('broadcasts the exact validated bytes once and waits for acceptance before success', async () => {
  let finish!: (accepted: boolean) => void;
  mockBroadcastTx.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  );
  const input = hex.toUpperCase();
  const view = submit('  ' + input + '\n');
  await waitFor(() => expect(mockBroadcastTx).toHaveBeenCalledWith(input));
  expect(view.getByText(loc.send.broadcastPending)).toBeTruthy();
  expect(majorTomToGroundControl).not.toHaveBeenCalled();
  fireEvent.press(view.getByTestId('BroadcastButton'));
  expect(mockBroadcastTx).toHaveBeenCalledTimes(1);
  await act(async () => finish(true));
  expect(view.getByText(transaction.getId())).toBeTruthy();
  expect(majorTomToGroundControl).toHaveBeenCalledWith([], [], [transaction.getId()]);
});

test.each([false, new Error('Server rejected transaction')])('never shows success when broadcasting fails: %s', async outcome => {
  if (outcome instanceof Error) mockBroadcastTx.mockRejectedValueOnce(outcome);
  else mockBroadcastTx.mockResolvedValueOnce(outcome);
  const view = submit(hex);
  await waitFor(() => expect(view.getByText(loc.send.broadcastError)).toBeTruthy());
  expect(view.queryByText(transaction.getId())).toBeNull();
  expect(majorTomToGroundControl).not.toHaveBeenCalled();
  expect(mockBroadcastTx).toHaveBeenCalledTimes(1);
});

describe('Reticulum Wi-Fi gateway', () => {
  const signed = fixture.signed.goodHex;
  const txid = bitcoin.Transaction.fromHex(signed).getId();
  const sha256 = Buffer.from(bitcoin.crypto.sha256(Buffer.from(signed, 'hex'))).toString('hex');
  const receipt = { status: 'accepted', network: 'regtest', txid, sha256 };
  const gateway = jest.fn();
  const address = 'https://redwallet.local:8443';
  const code = 'synthetic-fixture-access-code';
  const original = NativeModules.ReticulumGateway;
  beforeEach(() => {
    NativeModules.ReticulumGateway = { submit: gateway };
  });
  afterEach(() => {
    NativeModules.ReticulumGateway = original;
  });
  function gatewayForm(value: string) {
    const view = render(<Broadcast />);
    fireEvent.press(view.getByText('Use Reticulum gateway'));
    fireEvent.changeText(view.getByLabelText('Gateway HTTPS address'), address);
    fireEvent.changeText(view.getByLabelText('Gateway access code'), code);
    fireEvent.changeText(view.getByTestId('TxHex'), value);
    fireEvent.press(view.getByTestId('BroadcastButton'));
    return view;
  }

  it('sends the reviewed bytes once, and displays acceptance after a matching receipt', async () => {
    let finish!: (value: typeof receipt) => void;
    gateway.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve;
        }),
    );
    const view = gatewayForm(signed);
    expect(gateway).toHaveBeenCalledWith(address, code, signed, 'regtest');
    fireEvent.press(view.getByTestId('BroadcastButton'));
    expect(gateway).toHaveBeenCalledTimes(1);
    await act(async () => finish(receipt));
    expect(view.getByText('Gateway reports XBT node acceptance')).toBeTruthy();
    expect(view.getByText(txid)).toBeTruthy();
    expect(BlueElectrum.ensureConnected).not.toHaveBeenCalled();
    expect(majorTomToGroundControl).not.toHaveBeenCalled();
  });

  it.each([
    { ...receipt, network: 'main' },
    { ...receipt, txid: '0'.repeat(64) },
    { ...receipt, sha256: '0'.repeat(64) },
    { status: 'queued' },
    { status: 'rejected' },
  ])('keeps an unverified or rejected receipt out of the success screen %#', async outcome => {
    gateway.mockResolvedValueOnce(outcome);
    const view = gatewayForm(signed);
    await waitFor(() => expect(view.getByText(loc.send.broadcastError)).toBeTruthy());
    expect(view.queryByText(txid)).toBeNull();
    expect(mockBroadcastTx).not.toHaveBeenCalled();
  });

  it('refuses a Standard signature before the gateway receives anything', async () => {
    const tx = bitcoin.Transaction.fromHex(signed);
    const sig = tx.ins[0].witness[0];
    sig[sig.length - 1] = bitcoin.Transaction.SIGHASH_ALL;
    const view = gatewayForm(tx.toHex());
    await waitFor(() => expect(view.getByText(loc.send.broadcastError)).toBeTruthy());
    expect(gateway).not.toHaveBeenCalled();
    expect(mockBroadcastTx).not.toHaveBeenCalled();
  });
});

describe('Reticulum Bluetooth gateway', () => {
  const previous = [NativeModules.ReticulumGateway, NativeModules.ReticulumBluetooth];
  const key = Buffer.alloc(32, 7);
  const signed = fixture.signed.goodHex;
  const raw = Buffer.from(signed, 'hex');
  const txid = bitcoin.Transaction.fromBuffer(raw).getId();
  const digest = Buffer.from(bitcoin.crypto.sha256(raw)).toString('hex');
  const exchange = jest.fn();
  beforeEach(() => {
    NativeModules.ReticulumGateway = { submit: jest.fn() };
    NativeModules.ReticulumBluetooth = { exchange };
    jest.spyOn(require('../../class/rng'), 'randomBytes').mockResolvedValue(Buffer.alloc(12, 1));
  });
  afterEach(() => {
    [NativeModules.ReticulumGateway, NativeModules.ReticulumBluetooth] = previous;
    jest.restoreAllMocks();
  });
  it.each(['accepted', 'wrong receipt', 'wrong request', 'tampered'])('checks the encrypted %s response', async variant => {
    const { gcm } = require('@noble/ciphers/aes');
    exchange.mockImplementationOnce(async (service, encoded) => {
      const expected = Buffer.from(bitcoin.crypto.sha256(key)).toString('hex').slice(0, 32);
      expect(service.replace(/-/g, '')).toEqual(expected);
      const packet = Buffer.from(encoded, 'base64');
      const iv = packet.subarray(0, 12);
      const context = Buffer.from('RedWallet BLE v1/regtest');
      expect(Buffer.from(gcm(key, iv, context).decrypt(packet.subarray(12)))).toEqual(raw);
      const responseNonce = Buffer.alloc(12, 2);
      const aad = Buffer.concat([context, Buffer.from('/receipt/'), variant === 'wrong request' ? responseNonce : iv]);
      const data = { network: 'regtest', txid, sha256: variant === 'wrong receipt' ? '' : digest, status: 'accepted' };
      const body = gcm(key, responseNonce, aad).encrypt(Buffer.from(JSON.stringify(data)));
      if (variant === 'tampered') body[body.length - 1] ^= 1;
      return Buffer.concat([responseNonce, body]).toString('base64');
    });
    const view = render(<Broadcast />);
    fireEvent.press(view.getByText('Use Reticulum gateway'));
    fireEvent.press(view.getByText('Use Bluetooth gateway'));
    fireEvent.changeText(view.getByLabelText('One-time Bluetooth invitation'), 'rwble1:' + key.toString('hex'));
    fireEvent.changeText(view.getByTestId('TxHex'), signed);
    fireEvent.press(view.getByTestId('BroadcastButton'));
    await waitFor(() => expect(view.getByText(variant === 'accepted' ? txid : loc.send.broadcastError)).toBeTruthy());
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(NativeModules.ReticulumGateway.submit).not.toHaveBeenCalled();
    expect(BlueElectrum.ensureConnected).not.toHaveBeenCalled();
  });
});

it('keeps the release Bluetooth regtest flag separate from the Wi-Fi and ordinary release networks', () => {
  const original = NativeModules.ReticulumBluetooth;
  const mode = (globalThis as typeof globalThis & { __DEV__: boolean }).__DEV__;
  try {
    (globalThis as typeof globalThis & { __DEV__: boolean }).__DEV__ = false;
    for (const value of [undefined, false, 'true', true]) {
      NativeModules.ReticulumBluetooth = { regtestOnly: value };
      expect(gatewayNetwork(true)).toBe(value === true ? 'regtest' : 'main');
      expect(gatewayNetwork(false)).toBe('main');
    }
  } finally {
    (globalThis as typeof globalThis & { __DEV__: boolean }).__DEV__ = mode;
    NativeModules.ReticulumBluetooth = original;
  }
});
