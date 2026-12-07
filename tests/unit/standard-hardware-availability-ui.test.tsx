import React from 'react';
import { AppState } from 'react-native';
import confirm from '../../helpers/confirm';
import { act, fireEvent, render } from '@testing-library/react-native';
import SendDetails from '../../screen/send/SendDetails';
import WalletDetails from '../../screen/wallets/WalletDetails';
import { WatchOnlyWallet } from '../../class/wallets/watch-only-wallet';
import { STANDARD_HARDWARE_UNAVAILABLE_MESSAGE } from '../../class/xbt/standard-hardware';
import NetworkTransactionFees, { NetworkTransactionFee } from '../../models/networkTransactionFees';
import loc from '../../loc';
import fixture from '../fixtures/keystone3-btc-crypto-account.json';

jest.mock('../../helpers/confirm', () => ({
  __esModule: true,
  default: jest.fn(async () => false),
}));

const mockRoute = { params: { walletID: 'test-account', isEditable: true } };
const mockNavigation = {
  isFocused: () => true,
  navigate: jest.fn(),
  goBack: jest.fn(),
  setParams: jest.fn(),
  setOptions: jest.fn(),
};
const mockWallets: WatchOnlyWallet[] = [];
let mockEligible = false;
jest.mock('../../class/xbt/standard-hardware-platform', () => ({
  get STANDARD_HARDWARE_RELEASE_ENABLED() {
    return mockEligible;
  },
}));
jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useRoute: () => mockRoute,
  useLocale: () => ({ direction: 'ltr' }),
  useFocusEffect: () => {},
  usePreventRemove: () => {},
}));
jest.mock('react-native/Libraries/Components/Switch/Switch', () => ({
  __esModule: true,
  default: 'Switch',
}));
jest.mock('../../components/DismissKeyboardInputAccessory', () => ({
  DismissKeyboardInputAccessory: () => null,
}));
jest.mock('../../components/InputAccessoryAllFunds', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('../../hooks/useExtendedNavigation', () => ({
  useExtendedNavigation: () => mockNavigation,
}));
jest.mock('../../hooks/context/useStorage', () => ({
  useStorage: () => ({ wallets: mockWallets }),
}));
jest.mock('../../hooks/context/useSettings', () => ({
  useSettings: () => ({}),
}));
jest.mock('../../hooks/useBiometrics', () => ({ useBiometrics: () => ({}) }));
jest.mock('../../components/themes', () => {
  const actual = jest.requireActual('../../components/themes');
  return { ...actual, useTheme: () => actual.BlueDefaultTheme };
});
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('../../blue_modules/wallet-network', () => ({
  ...jest.requireActual('../../blue_modules/wallet-network'),
  selectWalletNetwork: jest.fn(),
}));

function savedWallet(mode: 'standard' | 'unified') {
  const wallet = new WatchOnlyWallet();
  const { path, xpub } = fixture.accounts[0];
  wallet.setSecret('[' + fixture.masterFingerprint.toLowerCase() + '/' + path.slice(2) + ']' + xpub);
  Object.assign(wallet, {
    xbt_network: true,
    xbt_signer_enabled: true,
    xbt_hardware_signing_mode: mode,
  });
  wallet.init();
  jest.spyOn(wallet, 'getID').mockReturnValue(mockRoute.params.walletID);
  jest.spyOn(wallet, 'fetchUtxo').mockResolvedValue(undefined);
  mockWallets.push(wallet);
  return wallet;
}

beforeEach(() => {
  mockWallets.length = 0;
  jest.clearAllMocks();
  mockEligible = false;
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
  jest.spyOn(NetworkTransactionFees, 'recommendedFees').mockResolvedValue(new NetworkTransactionFee());
});
afterEach(() => jest.restoreAllMocks());

test.each([
  {
    mode: 'standard' as const,
    eligible: false,
    blocked: true,
    override: false,
  },
  {
    mode: 'unified' as const,
    eligible: false,
    blocked: false,
    override: false,
  },
  { mode: 'standard' as const, eligible: true, blocked: false, override: true },
])(
  'saved $mode mode on eligible=$eligible build shows the appropriate send and settings controls',
  async ({ mode, eligible, blocked, override }) => {
    mockEligible = eligible;
    const wallet = savedWallet(mode);
    const send = render(<SendDetails />);
    await act(async () => {});
    expect(!!send.queryByTestId('CreateTransactionButton')).toBe(!blocked);
    expect(!!send.queryByTestId('SkipReplayCheckOnce')).toBe(override);
    expect(!!send.queryByText(STANDARD_HARDWARE_UNAVAILABLE_MESSAGE)).toBe(blocked);
    expect(!!send.queryByTestId('Transaction0')).toBe(!blocked);
    expect(!!send.queryByTestId('chooseFee')).toBe(!blocked);
    if (blocked) {
      expect(send.queryByText(loc.wallets.select_wallet)).toBeNull();
      expect(send.queryByPlaceholderText(loc.send.details_note_placeholder)).toBeNull();
      expect(NetworkTransactionFees.recommendedFees).not.toHaveBeenCalled();
      expect(wallet.fetchUtxo).not.toHaveBeenCalled();
      fireEvent.press(send.getByText(loc.cc.header));
      expect(mockNavigation.navigate).toHaveBeenCalledWith('CoinControl', {
        walletID: mockRoute.params.walletID,
      });
      expect(mockNavigation.goBack).not.toHaveBeenCalled();
    }
    send.unmount();
    const settings = render(<WalletDetails />);
    expect(!!settings.queryByText(STANDARD_HARDWARE_UNAVAILABLE_MESSAGE)).toBe(blocked);
    expect(!!settings.queryByTestId('XbtExternalSignerSwitch')).toBe(!blocked);
    expect(wallet.getHardwareSigningMode()).toBe(mode);
  },
);

test('a blocked account can explicitly select a different eligible wallet', () => {
  savedWallet('standard');
  const other = savedWallet('unified');
  jest.spyOn(other, 'getID').mockReturnValue('other-account');
  const send = render(<SendDetails />);
  expect(send.getByText(STANDARD_HARDWARE_UNAVAILABLE_MESSAGE)).toBeTruthy();
  fireEvent.press(send.getByText(loc.wallets.select_wallet));
  expect(mockNavigation.navigate).toHaveBeenCalledWith('SelectWallet', {
    chainType: other.chain,
    onChainRequireSend: true,
    selectedWalletID: mockRoute.params.walletID,
  });
});

test('the compact checkbox is explicit and consumed by a single attempt, including cancellation', async () => {
  mockEligible = true;
  const wallet = savedWallet('standard');
  jest.spyOn(wallet, 'getBalance').mockReturnValue(200000);
  jest.spyOn(wallet, 'isAddressValid').mockReturnValue(true);
  const create = jest.spyOn(wallet, 'createStandardHardwareSend');
  const params = {
    ...mockRoute.params,
    addRecipientParams: { address: 'synthetic-recipient', amount: '0.001' },
  };
  const originalParams = mockRoute.params;
  mockRoute.params = params;
  try {
    const view = render(<SendDetails />);
    await act(async () => {});
    const checkbox = () =>
      view.getByRole('checkbox', {
        name: 'Disable XBT-only replay protection for this transaction',
      });
    expect(checkbox().props.accessibilityState.checked).toBe(false);
    fireEvent.press(checkbox());
    expect(checkbox().props.accessibilityState.checked).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.press(view.getByTestId('CreateTransactionButton'));
    });
    expect(confirm).toHaveBeenCalledWith('Disable XBT-only protection for this send?', expect.any(String));
    expect(checkbox().props.accessibilityState.checked).toBe(false);
    await act(async () => {
      fireEvent.press(view.getByTestId('CreateTransactionButton'));
    });
    expect(confirm).toHaveBeenLastCalledWith('Confirm XBT payment', expect.any(String));
    expect(create).not.toHaveBeenCalled();
  } finally {
    mockRoute.params = originalParams;
  }
});

test('editing the draft or backgrounding the app clears a checked replay override', async () => {
  mockEligible = true;
  savedWallet('standard');
  const appState = jest.spyOn(AppState, 'addEventListener');
  const view = render(<SendDetails />);
  await act(async () => {});
  const checkbox = () => view.getByTestId('SkipReplayCheckOnce');
  fireEvent.press(checkbox());
  expect(checkbox().props.accessibilityState.checked).toBe(true);
  fireEvent.changeText(view.getByTestId('AddressInput'), 'new-synthetic-recipient');
  expect(checkbox().props.accessibilityState.checked).toBe(false);
  fireEvent.press(checkbox());
  const change = appState.mock.calls.find(([event]) => event === 'change')![1];
  act(() => {
    change('background');
  });
  expect(checkbox().props.accessibilityState.checked).toBe(false);
  expect(confirm).not.toHaveBeenCalled();
});
