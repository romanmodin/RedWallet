import React from 'react';
import { Psbt } from 'bitcoinjs-lib';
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

jest.mock('../../blue_modules/hapticFeedback', () => ({
  __esModule: true,
  ...jest.requireActual('../../blue_modules/hapticFeedback'),
  default: jest.fn(),
}));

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
let mockOneSend = false;
const mockSave = jest.fn(async () => {});
jest.mock('../../class/xbt/standard-hardware-platform', () => ({
  get STANDARD_HARDWARE_ONE_SEND_ENABLED() {
    return mockOneSend;
  },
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
  useStorage: () => ({ wallets: mockWallets, saveToDisk: mockSave, sleep: () => new Promise<void>(() => {}) }),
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
  mockOneSend = false;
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
    expect(!!settings.queryByText('Use with Hardware/Cold Wallet')).toBe(!blocked);
    expect(!!settings.queryByTestId('XbtStandardHardwareSwitch')).toBe(eligible);
    expect(!!settings.queryByTestId('XbtUnifiedHardwareSwitch')).toBe(eligible);
    expect(wallet.getHardwareSigningMode()).toBe(mode);
  },
);

describe('Wallet Details external XBT signer', () => {
  const signer = 'XbtExternalSignerSwitch';
  const standard = 'XbtStandardHardwareSwitch';
  const unified = 'XbtUnifiedHardwareSwitch';

  test.each([
    { mode: 'unified' as const, prior: false },
    { mode: 'unified' as const, prior: true },
    { mode: 'standard' as const, prior: false },
    { mode: 'standard' as const, prior: true },
  ])('failed $mode save restores enabled=$prior and permits retry', async ({ mode, prior }) => {
    mockEligible = true;
    const wallet = savedWallet(mode);
    wallet.setUseWithHardwareWalletEnabled(prior);
    const view = render(<WalletDetails />);
    const toggle = async () => {
      if (!prior) jest.mocked(confirm).mockResolvedValueOnce(true);
      await act(async () => {
        fireEvent(view.getByTestId(signer), 'valueChange', !prior);
      });
    };

    mockSave.mockRejectedValueOnce(new Error('Synthetic storage error'));
    await toggle();
    expect(wallet.useWithHardwareWalletEnabled()).toBe(prior);
    expect(view.getByTestId(signer).props.value).toBe(prior);
    expect(view.getByTestId(signer).props.disabled).toBe(false);
    expect(mockSave).toHaveBeenCalledWith(false, true);

    await toggle();
    expect(wallet.useWithHardwareWalletEnabled()).toBe(!prior);
    expect(view.getByTestId(signer).props.value).toBe(!prior);
    expect(wallet.getHardwareSigningMode()).toBe(mode);
    expect(mockSave).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledTimes(prior ? 0 : 2);
  });

  test.each(['cancel', 'mode changed', 'mode changed back'])('pending opt-in cannot authorize another edit (%s)', async scenario => {
    mockEligible = true;
    const wallet = savedWallet('unified');
    wallet.setUseWithHardwareWalletEnabled(false);
    const view = render(<WalletDetails />);
    let finish!: (accepted: boolean) => void;
    const confirmation = new Promise<boolean>(resolve => {
      finish = resolve;
    });
    jest.mocked(confirm).mockReturnValueOnce(confirmation);
    const request = view.getByTestId(signer).props.onValueChange;
    const selectStandard = view.getByTestId(standard).props.onValueChange;

    await act(async () => {
      request(true);
      request(true);
      selectStandard(true);
    });
    for (const id of [signer, standard, unified]) expect(view.getByTestId(id).props.disabled).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    if (scenario !== 'cancel') wallet.setHardwareSigningMode('standard');
    if (scenario === 'mode changed back') wallet.setHardwareSigningMode('unified');
    await act(async () => {
      finish(scenario !== 'cancel');
    });

    expect(mockSave).not.toHaveBeenCalled();
    expect(wallet.useWithHardwareWalletEnabled()).toBe(false);
    expect(view.getByTestId(signer).props.value).toBe(false);
    expect(view.getByTestId(standard).props.value).toBe(scenario === 'mode changed');
    for (const id of [signer, standard, unified]) expect(view.getByTestId(id).props.disabled).toBe(false);
  });

  test('failed disable cannot undo a newer decision to leave the signer off', async () => {
    mockEligible = true;
    const wallet = savedWallet('unified');
    const view = render(<WalletDetails />);
    mockSave.mockImplementationOnce(async () => {
      wallet.setUseWithHardwareWalletEnabled(false);
      throw new Error('Synthetic storage error');
    });
    await act(async () => {
      fireEvent(view.getByTestId(signer), 'valueChange', false);
    });
    expect(wallet.useWithHardwareWalletEnabled()).toBe(false);
    expect(view.getByTestId(signer).props.value).toBe(false);
  });
});

test('Standard and Unified stay complementary after confirmation, cancellation and changes from either switch', async () => {
  mockEligible = true;
  const wallet = savedWallet('unified');
  const view = render(<WalletDetails />);
  const change = async (id: string, enabled: boolean) => {
    await act(async () => {
      fireEvent(view.getByTestId(id), 'valueChange', enabled);
    });
  };
  const checkMode = (standard: boolean) => {
    const first = view.getByTestId('XbtStandardHardwareSwitch');
    const second = view.getByTestId('XbtUnifiedHardwareSwitch');
    expect(view.getByText('Signing mode used by this cold wallet')).toBeTruthy();
    expect(first.props.accessibilityLabel).toBe('Standard');
    expect(second.props.accessibilityLabel).toBe('Unified');
    expect(first.props.accessibilityHint).toBe(loc.wallets.details_signing_standard_hint);
    expect(second.props.accessibilityHint).toBe(loc.wallets.details_signing_unified_hint);
    expect(first.props.value).toBe(standard);
    expect(second.props.value).toBe(!standard);
    expect(wallet.getHardwareSigningMode()).toBe(standard ? 'standard' : 'unified');
    expect(view.getByTestId('XbtExternalSignerSwitch').props.value).toBe(true);
  };
  checkMode(false);
  jest.mocked(confirm).mockResolvedValueOnce(false);
  await change('XbtUnifiedHardwareSwitch', false);
  checkMode(false);
  expect(mockSave).not.toHaveBeenCalled();
  jest.mocked(confirm).mockResolvedValueOnce(true);
  await change('XbtStandardHardwareSwitch', true);
  checkMode(true);
  await change('XbtUnifiedHardwareSwitch', true);
  checkMode(false);
  jest.mocked(confirm).mockResolvedValueOnce(true);
  await change('XbtUnifiedHardwareSwitch', false);
  checkMode(true);
  await change('XbtStandardHardwareSwitch', false);
  checkMode(false);
  expect(confirm).toHaveBeenCalledTimes(3);
  expect(mockSave).toHaveBeenCalledTimes(4);
});

test.each([true, false])('a newer signing mode wins while confirmation is open (answer %s)', async answer => {
  mockEligible = true;
  const wallet = savedWallet('unified');
  const setMode = jest.spyOn(wallet, 'setHardwareSigningMode');
  const view = render(<WalletDetails />);
  let finish!: (accepted: boolean) => void;
  const confirmation = new Promise<boolean>(resolve => {
    finish = resolve;
  });
  jest.mocked(confirm).mockReturnValueOnce(confirmation);

  await act(async () => {
    fireEvent(view.getByTestId('XbtUnifiedHardwareSwitch'), 'valueChange', false);
  });
  expect(view.getByTestId('XbtStandardHardwareSwitch').props.disabled).toBe(true);
  expect(view.getByTestId('XbtUnifiedHardwareSwitch').props.disabled).toBe(true);
  wallet.setHardwareSigningMode('standard');
  await act(async () => {
    finish(answer);
  });

  expect(setMode).toHaveBeenCalledTimes(1);
  expect(mockSave).not.toHaveBeenCalled();
  expect(view.getByTestId('XbtStandardHardwareSwitch').props.value).toBe(true);
  expect(view.getByTestId('XbtUnifiedHardwareSwitch').props.value).toBe(false);
  expect(view.getByTestId('XbtStandardHardwareSwitch').props.disabled).toBe(false);
  expect(view.getByTestId('XbtUnifiedHardwareSwitch').props.disabled).toBe(false);
});

test('a failed mode save leaves a newer selection intact even if it returns to the same value', async () => {
  mockEligible = true;
  const wallet = savedWallet('unified');
  const view = render(<WalletDetails />);
  jest.mocked(confirm).mockResolvedValueOnce(true);
  mockSave.mockImplementationOnce(async () => {
    wallet.setHardwareSigningMode('unified');
    wallet.setHardwareSigningMode('standard');
    throw new Error('Synthetic storage error');
  });
  await act(async () => {
    fireEvent(view.getByTestId('XbtStandardHardwareSwitch'), 'valueChange', true);
  });
  expect(mockSave).toHaveBeenCalledTimes(1);
  expect(wallet.getHardwareSigningMode()).toBe('standard');
  expect(view.getByTestId('XbtStandardHardwareSwitch').props.value).toBe(true);
  expect(view.getByTestId('XbtUnifiedHardwareSwitch').props.value).toBe(false);
});

test('a stale switch event refreshes the saved mode without reapplying it', async () => {
  mockEligible = true;
  const wallet = savedWallet('unified');
  const view = render(<WalletDetails />);
  wallet.setHardwareSigningMode('standard');
  const setMode = jest.spyOn(wallet, 'setHardwareSigningMode');
  await act(async () => {
    fireEvent(view.getByTestId('XbtStandardHardwareSwitch'), 'valueChange', true);
  });
  expect(confirm).not.toHaveBeenCalled();
  expect(setMode).not.toHaveBeenCalled();
  expect(mockSave).not.toHaveBeenCalled();
  expect(view.getByTestId('XbtStandardHardwareSwitch').props.value).toBe(true);
  expect(view.getByTestId('XbtUnifiedHardwareSwitch').props.value).toBe(false);
});

test.each([true, false])('failed mode save resyncs both switches and permits retry (intervening change %s)', async changed => {
  mockEligible = true;
  const wallet = savedWallet('unified');
  const setMode = jest.spyOn(wallet, 'setHardwareSigningMode');
  const view = render(<WalletDetails />);
  jest.mocked(confirm).mockResolvedValueOnce(true);
  mockSave.mockImplementationOnce(async () => {
    if (changed) wallet.setHardwareSigningMode('unified');
    throw new Error('Could not save synthetic account');
  });
  await act(async () => {
    fireEvent(view.getByTestId('XbtStandardHardwareSwitch'), 'valueChange', true);
  });
  expect(mockSave).toHaveBeenCalledWith(false, true);
  expect(setMode.mock.calls).toEqual([['standard'], ['unified']]);
  expect(wallet.getHardwareSigningMode()).toBe('unified');
  expect(view.getByTestId('XbtStandardHardwareSwitch').props.value).toBe(false);
  expect(view.getByTestId('XbtUnifiedHardwareSwitch').props.value).toBe(true);
  jest.mocked(confirm).mockResolvedValueOnce(true);
  await act(async () => {
    fireEvent(view.getByTestId('XbtUnifiedHardwareSwitch'), 'valueChange', false);
  });
  expect(mockSave).toHaveBeenCalledTimes(2);
  expect(wallet.getHardwareSigningMode()).toBe('standard');
  expect(view.getByTestId('XbtStandardHardwareSwitch').props.value).toBe(true);
  expect(view.getByTestId('XbtUnifiedHardwareSwitch').props.value).toBe(false);
});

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

test.each([
  { mode: 'unified' as const, enabled: false },
  { mode: 'standard' as const, enabled: true },
])('a baseline iPhone prepares a confirmed single standard request in $mode mode, enabled=$enabled', async ({ mode, enabled }) => {
  mockOneSend = true;
  const wallet = savedWallet(mode);
  wallet.xbt_signer_enabled = enabled;
  jest.spyOn(wallet, 'getBalance').mockReturnValue(200000);
  jest.spyOn(wallet, 'getChangeAddressAsync').mockResolvedValue('synthetic-change');
  jest.spyOn(wallet, 'isAddressValid').mockReturnValue(true);
  const unsigned = new Psbt();
  const create = jest.spyOn(wallet, 'createStandardHardwareSend').mockResolvedValue({
    psbt: unsigned,
    tx: undefined,
    outputs: [],
    inputs: [],
    fee: 100,
  } as Awaited<ReturnType<typeof wallet.createStandardHardwareSend>>);
  const normal = jest.spyOn(wallet, 'createTransaction');
  const originalParams = mockRoute.params;
  mockRoute.params = { ...originalParams, ...{ addRecipientParams: { address: 'synthetic-recipient', amount: '0.001' } } };
  try {
    const view = render(<SendDetails />);
    await act(async () => {});
    const checkbox = view.getByTestId('SkipReplayCheckOnce');
    expect(view.getByTestId('SkipReplayCheckOnce').props.accessibilityState.checked).toBe(false);
    expect(view.getByTestId('SendCoinControl')).toBeTruthy();
    fireEvent.press(checkbox);
    jest.mocked(confirm).mockResolvedValueOnce(true);
    await act(async () => {
      fireEvent.press(view.getByTestId('CreateTransactionButton'));
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      undefined,
      [{ address: 'synthetic-recipient', value: 100000 }],
      expect.any(Number),
      'synthetic-change',
      expect.any(Number),
      expect.objectContaining({ skipReplayCheck: true }),
    );
    expect(mockNavigation.navigate).toHaveBeenCalledWith('PsbtWithHardwareWallet', expect.objectContaining({ psbt: unsigned }));
    expect(wallet.getHardwareSigningMode()).toBe(mode);
    expect(wallet.xbt_signer_enabled).toBe(enabled);
    expect(mockSave).not.toHaveBeenCalled();
    expect(view.getByTestId('SkipReplayCheckOnce').props.accessibilityState.checked).toBe(false);
    await act(async () => {
      fireEvent.press(view.getByTestId('CreateTransactionButton'));
    });
    expect(confirm).toHaveBeenLastCalledWith(loc.send.unified_enroll_title, loc.send.unified_enroll_body);
    expect(normal).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  } finally {
    mockRoute.params = originalParams;
  }
});

test.each([
  { internal: false, saved: true },
  { internal: false, saved: false },
  { internal: true, saved: true },
  { internal: true, saved: false },
])('explicit protected enrollment for saved Standard, internal=$internal and storage succeeds=$saved', async ({ internal, saved }) => {
  mockEligible = internal;
  mockOneSend = true;
  const wallet = savedWallet('standard');
  wallet.xbt_signer_enabled = !internal;
  const enroll = jest.spyOn(wallet, 'enableProtectedHardwareSigning');
  const signingMode = jest.spyOn(wallet, 'setHardwareSigningMode');
  jest.spyOn(wallet, 'getBalance').mockReturnValue(200000);
  jest.spyOn(wallet, 'getChangeAddressAsync').mockResolvedValue('synthetic-change');
  jest.spyOn(wallet, 'isAddressValid').mockReturnValue(true);
  const psbt = new Psbt();
  const request = {
    psbt,
    tx: undefined,
    outputs: [],
    inputs: [],
    fee: 100,
  } as ReturnType<typeof wallet.createTransaction>;
  const standard = jest.spyOn(wallet, 'createStandardHardwareSend').mockResolvedValue(request);
  const unified = jest.spyOn(wallet, 'createTransaction').mockReturnValue(request);
  const originalParams = mockRoute.params;
  mockRoute.params = { ...originalParams, ...{ addRecipientParams: { address: 'synthetic-recipient', amount: '0.001' } } };
  try {
    const view = render(<SendDetails />);
    await act(async () => {});
    jest.mocked(confirm).mockResolvedValueOnce(true);
    if (!saved) mockSave.mockRejectedValueOnce(new Error('Could not save synthetic account'));
    await act(async () => {
      fireEvent.press(view.getByTestId('CreateTransactionButton'));
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    const expectedMode = internal ? 'standard' : 'unified';
    expect(enroll).toHaveBeenCalledWith(expectedMode, expect.any(Function));
    expect(confirm).toHaveBeenCalledWith(
      internal ? loc.send.standard_enroll_title : loc.send.unified_enroll_title,
      internal ? loc.send.standard_enroll_body : loc.send.unified_enroll_body,
    );
    expect(mockSave).toHaveBeenCalledWith(false, true);
    expect(wallet.getHardwareSigningMode()).toBe(saved ? expectedMode : 'standard');
    if (internal) expect(signingMode).not.toHaveBeenCalledWith('unified');
    expect(wallet.allowSend()).toBe(saved);
    expect(standard).toHaveBeenCalledTimes(internal && saved ? 1 : 0);
    if (internal && saved) expect(standard.mock.calls[0][5]?.skipReplayCheck).toBe(false);
    expect(unified).toHaveBeenCalledTimes(!internal && saved ? 1 : 0);
    if (saved) expect(mockNavigation.navigate).toHaveBeenCalledWith('PsbtWithHardwareWallet', expect.objectContaining({ psbt }));
    else expect(mockNavigation.navigate).not.toHaveBeenCalled();
  } finally {
    mockRoute.params = originalParams;
  }
});

test('a settings edit during change-address lookup stops the previously confirmed enrollment from sending', async () => {
  mockEligible = true;
  mockOneSend = true;
  const wallet = savedWallet('standard');
  wallet.xbt_signer_enabled = false;
  jest.spyOn(wallet, 'getBalance').mockReturnValue(200000);
  jest.spyOn(wallet, 'isAddressValid').mockReturnValue(true);
  jest.spyOn(wallet, 'getChangeAddressAsync').mockImplementation(async () => {
    wallet.setHardwareSigningMode('unified');
    return 'synthetic-change';
  });
  const unified = jest.spyOn(wallet, 'createTransaction');
  const standard = jest.spyOn(wallet, 'createStandardHardwareSend');
  const originalParams = mockRoute.params;
  mockRoute.params = { ...originalParams, ...{ addRecipientParams: { address: 'synthetic-recipient', amount: '0.001' } } };
  try {
    const view = render(<SendDetails />);
    await act(async () => {});
    jest.mocked(confirm).mockResolvedValueOnce(true);
    await act(async () => {
      fireEvent.press(view.getByTestId('CreateTransactionButton'));
    });
    expect(confirm).toHaveBeenCalledWith(loc.send.standard_enroll_title, loc.send.standard_enroll_body);
    expect(wallet.getHardwareSigningMode()).toBe('unified');
    expect(standard).not.toHaveBeenCalled();
    expect(unified).not.toHaveBeenCalled();
    expect(mockNavigation.navigate).not.toHaveBeenCalled();
  } finally {
    mockRoute.params = originalParams;
  }
});
