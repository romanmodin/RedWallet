import { isXbtAccount } from '../../blue_modules/xbt-account-groups';
import { STANDARD_HARDWARE_RELEASE_ENABLED, STANDARD_HARDWARE_UNAVAILABLE_MESSAGE } from '../../class/xbt/standard-hardware';
import { BtcWatchOnlyWallet } from '../../class/wallets/btc-watch-only-wallet';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { writeFileAndExport } from '../../blue_modules/fs';
import triggerHapticFeedback, { HapticFeedbackTypes } from '../../blue_modules/hapticFeedback';
import { uint8ArrayToHex } from '../../blue_modules/uint8array-extras';
import BlueCard from '../../components/BlueCard';
import BlueText from '../../components/BlueText';
import { XBT_REPLAY_NOTICE } from '../../class/xbt/replay-notice';
import { walletTicker } from '../../blue_modules/wallet-network';
import { XbtSegwitBech32Wallet } from '../../class/wallets/xbt-segwit-bech32-wallet';
import { XbtTaprootWallet } from '../../class/wallets/xbt-taproot-wallet';
import { HDAezeedWallet } from '../../class/wallets/hd-aezeed-wallet';
import { HDSegwitBech32Wallet } from '../../class/wallets/hd-segwit-bech32-wallet';
import { LegacyWallet } from '../../class/wallets/legacy-wallet';
import { LightningArkWallet } from '../../class/wallets/lightning-ark-wallet';
import { MultisigHDWallet } from '../../class/wallets/multisig-hd-wallet';
import { SegwitBech32Wallet } from '../../class/wallets/segwit-bech32-wallet';
import { SegwitP2SHWallet } from '../../class/wallets/segwit-p2sh-wallet';
import { WatchOnlyWallet } from '../../class/wallets/watch-only-wallet';
import { AbstractHDElectrumWallet } from '../../class/wallets/abstract-hd-electrum-wallet';
import { LightningCustodianWallet } from '../../class/wallets/lightning-custodian-wallet';
import presentAlert from '../../components/Alert';
import CopyTextToClipboard from '../../components/CopyTextToClipboard';
import { SettingsSection, SettingsListItem } from '../../components/SettingsSection';
import { SecondButton } from '../../components/SecondButton';
import { useTheme } from '../../components/themes';
import prompt from '../../helpers/prompt';
import confirm from '../../helpers/confirm';
import { unlockWithBiometrics, useBiometrics } from '../../hooks/useBiometrics';
import { useExtendedNavigation } from '../../hooks/useExtendedNavigation';
import loc, { formatBalanceWithoutSuffix } from '../../loc';
import { BitcoinUnit, Chain } from '../../models/bitcoinUnits';
import { useStorage } from '../../hooks/context/useStorage';
import { useFocusEffect, useRoute, RouteProp, usePreventRemove, useLocale } from '@react-navigation/native';
import { LightningTransaction, Transaction, TWallet } from '../../class/wallets/types';
import { DetailViewStackParamList } from '../../navigation/DetailViewStackParamList';
import ToolTipMenu from '../../components/TooltipMenu';
import { Action } from '../../components/types';
import { CommonToolTipActions } from '../../typings/CommonToolTipActions';
import SafeAreaScrollView from '../../components/SafeAreaScrollView';
import { BlueSpacing20 } from '../../components/BlueSpacing';
import { BlueLoading } from '../../components/BlueLoading';
import Icon from '../../components/Icon';

type RouteProps = RouteProp<DetailViewStackParamList, 'WalletDetails'>;

function getCoinControlStats(w: TWallet): {
  hasCoinControl: boolean;
  utxoCount: number | null;
} {
  if (typeof w.getUtxo !== 'function') return { hasCoinControl: false, utxoCount: null };
  try {
    return { hasCoinControl: true, utxoCount: w.getUtxo().length };
  } catch {
    return { hasCoinControl: false, utxoCount: null };
  }
}

const WalletDetails: React.FC = () => {
  const { saveToDisk, wallets, txMetadata, handleWalletDeletion, fetchAndSaveWalletTransactions, sleep } = useStorage();
  const { isBiometricUseCapableAndEnabled } = useBiometrics();
  const { walletID } = useRoute<RouteProps>().params;
  const { direction } = useLocale();
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [backdoorPressed, setBackdoorPressed] = useState<number>(0);
  const walletRef = useRef<TWallet | undefined>(wallets.find(w => w.getID() === walletID));
  const wallet = walletRef.current as TWallet;
  const [externalSignerEnabled, setExternalSignerEnabled] = useState(
    wallet instanceof WatchOnlyWallet && wallet.useWithHardwareWalletEnabled(),
  );
  const [hardwareMode, setHardwareMode] = useState(wallet instanceof WatchOnlyWallet ? wallet.getHardwareSigningMode() : 'unified');
  const signerChangePending = useRef(false);
  const [savingSignerSettings, setSavingSignerSettings] = useState(false);
  const standardSelected = hardwareMode === 'standard';
  const canUseStandardSignerOnce = wallet instanceof WatchOnlyWallet && wallet.canUseStandardSignerOnce();

  const changeExternalSigner = async (enabled: boolean) => {
    if (!(wallet instanceof WatchOnlyWallet) || signerChangePending.current) return;
    const previous = wallet.useWithHardwareWalletEnabled();
    const mode = wallet.getHardwareSigningMode();
    if (previous !== externalSignerEnabled || mode !== hardwareMode || enabled === previous) {
      setHardwareMode(mode);
      setExternalSignerEnabled(previous);
      return;
    }
    const revision = wallet.getHardwareSettingsRevision();
    signerChangePending.current = true;
    setSavingSignerSettings(true);
    try {
      if (
        enabled &&
        !(await confirm(
          'Enable XBT external signing',
          hardwareMode === 'standard'
            ? 'Use standard Native SegWit signing. Only coins with verified separation can be used. Your recovery phrase stays on the device.'
            : canUseStandardSignerOnce
              ? loc.wallets.unified_hardware_or_once
              : 'Your signing device must support this account’s Native SegWit or Taproot PSBTs with Unified Sighash 0x21. Ordinary BTC signatures will be rejected. Confirm that your device has compatible XBT firmware.',
        ))
      )
        return;
      if (wallet.getHardwareSettingsRevision() !== revision) return;
      if (enabled) {
        await wallet.enableProtectedHardwareSigning(mode, () => saveToDisk(false, true));
      } else {
        wallet.setUseWithHardwareWalletEnabled(false);
        const disabledRevision = wallet.getHardwareSettingsRevision();
        try {
          await saveToDisk(false, true);
        } catch (error) {
          if (wallet.getHardwareSettingsRevision() === disabledRevision) wallet.setUseWithHardwareWalletEnabled(previous);
          throw error;
        }
      }
    } catch (error: any) {
      presentAlert({ message: error.message });
    } finally {
      setExternalSignerEnabled(wallet.useWithHardwareWalletEnabled());
      setHardwareMode(wallet.getHardwareSigningMode());
      signerChangePending.current = false;
      setSavingSignerSettings(false);
    }
  };

  const changeStandardMode = async (enabled: boolean) => {
    if (!(wallet instanceof WatchOnlyWallet) || signerChangePending.current) return;
    const revision = wallet.getHardwareSettingsRevision();
    const previous = wallet.getHardwareSigningMode();
    if (previous !== hardwareMode || enabled === standardSelected) {
      setHardwareMode(previous);
      return;
    }
    const next = enabled ? 'standard' : 'unified';
    signerChangePending.current = true;
    setSavingSignerSettings(true);
    try {
      if (
        enabled &&
        !(await confirm(
          'Standard hardware signing',
          'Enable this only for your Keystone. Your device will sign with 0x01. RedWallet traces confirmed Native SegWit funding and change back to Unified funding with a conflicting SHA-256 spend, before signing and again before broadcast. This uses Blockstream and mempool.space over HTTPS and reveals public transaction IDs and your IP to those services. Their agreement is trusted for the current SHA-256 chain; RedWallet does not validate that chain locally. Missing evidence or unavailable services will block sending. Taproot and replacement sends are not supported in this mode.',
        ))
      )
        return;
      // Another screen may have changed the wallet while the confirmation was open.
      if (wallet.getHardwareSettingsRevision() !== revision || wallet.getHardwareSigningMode() !== previous) return;
      wallet.setHardwareSigningMode(next);
      const appliedRevision = wallet.getHardwareSettingsRevision();
      try {
        await saveToDisk(false, true);
      } catch (error) {
        if (wallet.getHardwareSettingsRevision() === appliedRevision) wallet.setHardwareSigningMode(previous);
        throw error;
      }
    } catch (error: any) {
      presentAlert({ message: error.message });
    } finally {
      setExternalSignerEnabled(wallet.useWithHardwareWalletEnabled());
      setHardwareMode(wallet.getHardwareSigningMode());
      signerChangePending.current = false;
      setSavingSignerSettings(false);
    }
  };

  const standardHardwareUnavailable = wallet instanceof WatchOnlyWallet && wallet.isStandardHardwareSigningUnavailable();
  const [isBIP47Enabled, setIsBIP47Enabled] = useState<boolean>(wallet.isBIP47Enabled ? wallet.isBIP47Enabled() : false);

  const [isContactsVisible, setIsContactsVisible] = useState<boolean>(
    (wallet.allowBIP47 && wallet.allowBIP47() && wallet.isBIP47Enabled && wallet.isBIP47Enabled()) || false,
  );

  const [hideTransactionsInWalletsList, setHideTransactionsInWalletsList] = useState<boolean>(
    wallet.getHideTransactionsInWalletsList ? !wallet.getHideTransactionsInWalletsList() : true,
  );
  const { navigate, navigateToWalletsList } = useExtendedNavigation();
  const { colors } = useTheme();

  const [masterFingerprint, setMasterFingerprint] = useState<string | undefined>();
  const [arkAddress, setArkAddress] = useState<string>('');
  const [walletName, setWalletName] = useState<string>(wallet.getLabel());
  const walletTransactionsLength = useMemo<number>(() => wallet.getTransactions().length, [wallet]);
  const [coinControlStats, setCoinControlStats] = useState(() => getCoinControlStats(wallet));

  useEffect(() => {
    const w = walletRef.current;
    if (w) setCoinControlStats(getCoinControlStats(w));
  }, [walletID]);

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      const w = walletRef.current;
      if (!w || typeof w.getUtxo !== 'function') return;

      const refresh = async () => {
        if (typeof w.fetchUtxo === 'function') {
          try {
            await Promise.race([w.fetchUtxo(), sleep(12000)]);
          } catch {
            // Same pattern as CoinControl: timeout or network errors; still re-read getUtxo() below.
          }
        }
        if (!cancelled) setCoinControlStats(getCoinControlStats(w));
      };

      refresh().catch(() => {});
      return () => {
        cancelled = true;
      };
    }, [sleep]),
  );

  const { hasCoinControl, utxoCount } = coinControlStats;
  const derivationPath = useMemo<string | null>(() => {
    try {
      // @ts-expect-error: Need to fix later
      if (wallet.getDerivationPath) {
        // @ts-expect-error: Need to fix later
        const path = wallet.getDerivationPath();
        return path.length > 0 ? path : null;
      }
      return null;
    } catch (e) {
      return null;
    }
  }, [wallet]);
  const [isMasterFingerPrintVisible, setIsMasterFingerPrintVisible] = useState<boolean>(false);
  const [isAdvancedExpanded, setIsAdvancedExpanded] = useState<boolean>(false);

  // Fetch ark address when wallet is a LightningArkWallet
  useEffect(() => {
    const fetchArkAddress = async () => {
      if (wallet.type === LightningArkWallet.type && wallet.getArkAddress) {
        try {
          const address = await wallet.getArkAddress();
          setArkAddress(address);
        } catch (error: any) {
          setArkAddress(error.message);
        }
      }
    };

    fetchArkAddress();
  }, [wallet]);

  const [isRestoringSwaps, setIsRestoringSwaps] = useState<boolean>(false);
  const onRestoreSwapsPressed = useCallback(async () => {
    if (wallet.type !== LightningArkWallet.type || !(wallet as unknown as LightningArkWallet).restoreSwaps) return;
    setIsRestoringSwaps(true);
    try {
      await (wallet as unknown as LightningArkWallet).restoreSwaps();
      await fetchAndSaveWalletTransactions(wallet.getID());
      presentAlert({ message: loc.wallets.restore_swap_activity_done });
    } catch (e: any) {
      presentAlert({ message: e?.message ?? String(e) });
    } finally {
      setIsRestoringSwaps(false);
    }
  }, [wallet, fetchAndSaveWalletTransactions]);

  const navigateToOverviewAndDeleteWallet = useCallback(async () => {
    setIsLoading(true);
    const deletionSucceeded = await handleWalletDeletion(wallet.getID());
    if (deletionSucceeded) {
      navigateToWalletsList();
    } else {
      setIsLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const presentWalletHasBalanceAlert = useCallback(async () => {
    triggerHapticFeedback(HapticFeedbackTypes.NotificationWarning);
    try {
      const balance = formatBalanceWithoutSuffix(wallet.getBalance(), BitcoinUnit.SATS, true);
      const walletBalanceConfirmation = await prompt(
        loc.wallets.details_delete_wallet,
        loc.formatString(loc.wallets.details_del_wb_q, { balance }),
        {
          type: 'numeric',
          destructive: true,
          continueButtonText: loc.wallets.details_delete,
        },
      );
      // Remove any non-numeric characters before comparison
      const cleanedConfirmation = (walletBalanceConfirmation || '').replace(/[^0-9]/g, '');

      if (Number(cleanedConfirmation) === wallet.getBalance()) {
        navigateToOverviewAndDeleteWallet();
        triggerHapticFeedback(HapticFeedbackTypes.NotificationSuccess);
      } else {
        triggerHapticFeedback(HapticFeedbackTypes.NotificationError);
        setIsLoading(false);
        presentAlert({ message: loc.wallets.details_del_wb_err });
      }
    } catch (_) {}
  }, [navigateToOverviewAndDeleteWallet, wallet]);

  const handleDeleteButtonTapped = useCallback(() => {
    triggerHapticFeedback(HapticFeedbackTypes.NotificationWarning);
    presentAlert({
      title: loc.wallets.details_delete_wallet,
      message: loc.wallets.details_are_you_sure,
      buttons: [
        {
          text: loc.wallets.details_yes_delete,
          onPress: async () => {
            const isBiometricsEnabled = await isBiometricUseCapableAndEnabled();
            if (isBiometricsEnabled) {
              if (!(await unlockWithBiometrics())) {
                setIsLoading(false);
                return false;
              }
            }
            if (wallet.getBalance && wallet.getBalance() > 0 && wallet.allowSend && wallet.allowSend()) {
              presentWalletHasBalanceAlert();
            } else {
              navigateToOverviewAndDeleteWallet();
            }
          },
          style: 'destructive',
        },
        {
          text: loc._.cancel,
          onPress: () => {
            setIsLoading(false);
            return false;
          },
          style: 'cancel',
        },
      ],
      options: { cancelable: false },
    });
  }, [isBiometricUseCapableAndEnabled, navigateToOverviewAndDeleteWallet, presentWalletHasBalanceAlert, wallet]);

  const exportHistoryContent = useCallback(() => {
    const headers = [
      loc.transactions.date,
      loc.transactions.txid,
      `${loc.send.create_amount} (${walletTicker(wallet)})`,
      loc.send.create_memo,
    ];
    if (wallet.chain === Chain.OFFCHAIN) {
      headers.push(loc.lnd.payment);
    }

    const rows = [headers.join(',')];
    const transactions = wallet.getTransactions();

    transactions.forEach((transaction: Transaction & LightningTransaction) => {
      const value = formatBalanceWithoutSuffix(transaction.value || 0, BitcoinUnit.BTC, true);
      let hash: string = transaction.hash || '';
      let memo = (transaction.hash && txMetadata[transaction.hash]?.memo?.trim()) || '';
      let status = '';

      if (wallet.chain === Chain.OFFCHAIN) {
        hash = transaction.payment_hash ? transaction.payment_hash.toString() : '';
        memo = transaction.memo || '';
        status = transaction.ispaid ? loc._.success : loc.lnd.expired;
        if (typeof hash !== 'string' && (hash as any)?.type === 'Buffer' && (hash as any)?.data) {
          hash = uint8ArrayToHex(new Uint8Array((hash as any).data));
        }
      }

      const date = transaction.timestamp ? new Date(transaction.timestamp * 1000).toString() : '';
      const data = [date, hash, value, memo];

      if (wallet.chain === Chain.OFFCHAIN) {
        data.push(status);
      }

      rows.push(data.join(','));
    });

    return rows.join('\n');
  }, [wallet, txMetadata]);

  const fileName = useMemo(() => {
    const label = wallet.getLabel().replace(' ', '-');
    return `${label}-history.csv`;
  }, [wallet]);

  const toolTipOnPressMenuItem = useCallback(
    async (id: string) => {
      if (id === CommonToolTipActions.Share.id) {
        await writeFileAndExport(fileName, exportHistoryContent(), true);
      } else if (id === CommonToolTipActions.SaveFile.id) {
        await writeFileAndExport(fileName, exportHistoryContent(), false);
      }
    },
    [exportHistoryContent, fileName],
  );

  const transactionsBoxMenuActions = useMemo(
    (): Action[] => [
      {
        id: loc.wallets.details_export_history,
        text: loc.wallets.details_export_history,
        displayInline: true,
        hidden: walletTransactionsLength === 0,
        subactions: [CommonToolTipActions.Share, CommonToolTipActions.SaveFile],
      },
    ],
    [walletTransactionsLength],
  );

  useEffect(() => {
    setIsContactsVisible(wallet.allowBIP47 && wallet.allowBIP47() && isBIP47Enabled);
  }, [isBIP47Enabled, wallet]);

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      if (isMasterFingerPrintVisible && wallet.allowMasterFingerprint && wallet.allowMasterFingerprint()) {
        // @ts-expect-error: Need to fix later
        if (wallet.getMasterFingerprintHex && !cancelled) {
          if (wallet instanceof WatchOnlyWallet && !wallet.hasMasterFingerprint()) {
            setMasterFingerprint(loc.wallets.details_master_fingerprint_missing);
          } else {
            // @ts-expect-error: Need to fix later
            setMasterFingerprint(wallet.getMasterFingerprintHex());
          }
        }
      } else {
        setMasterFingerprint(undefined);
      }

      return () => {
        cancelled = true;
      };
    }, [isMasterFingerPrintVisible, wallet]),
  );

  const stylesHook = StyleSheet.create({
    textLabel1: {
      color: colors.alternativeTextColor,
      writingDirection: direction,
    },
    textLabel2: {
      color: colors.alternativeTextColor,
      writingDirection: direction,
    },
    textValue: {
      color: colors.outputValue,
    },
    walletNameText: {
      color: colors.outputValue,
      writingDirection: direction,
    },
    nameRow: {
      flexDirection: direction === 'rtl' ? 'row-reverse' : 'row',
      alignItems: 'center',
    },
    editButton: {
      backgroundColor: colors.lightButton,
      marginLeft: direction === 'rtl' ? 0 : 12,
      marginRight: direction === 'rtl' ? 12 : 0,
    },
    editButtonText: {
      color: colors.buttonTextColor,
    },
    detailsCard: {
      borderColor: colors.cardBorderColor,
    },
    advancedListItemTitle: {
      color: colors.feeText,
      writingDirection: direction,
    },
    advancedListItemRightTitle: {
      color: colors.foregroundColor,
    },
    statsBox: {
      backgroundColor: colors.cardSectionHeaderBackground,
    },
    statsBoxNumber: {
      color: colors.foregroundColor,
    },
  });

  const navigateToWalletExport = () => {
    navigate('WalletExport', {
      walletID,
    });
  };

  const navigateToMultisigCoordinationSetup = () => {
    navigate('ExportMultisigCoordinationSetupRoot', {
      screen: 'ExportMultisigCoordinationSetup',
      params: {
        walletID,
      },
    });
  };
  const navigateToViewEditCosigners = () => {
    navigate('ViewEditMultisigCosigners', {
      walletID,
    });
  };
  const navigateToXPub = () =>
    navigate('WalletXpub', {
      walletID,
      xpub: wallet.getXpub(),
    });

  const navigateToSignVerify = () =>
    navigate('SignVerifyRoot', {
      screen: 'SignVerify',
      params: {
        walletID,
        address: wallet.getAllExternalAddresses()[0], // works for both single address and HD wallets
      },
    });

  const navigateToAddresses = () =>
    navigate('WalletAddresses', {
      walletID,
    });

  const navigateToContacts = () => navigate('PaymentCodeList', { walletID });

  const exportInternals = async () => {
    if (backdoorPressed < 10) return setBackdoorPressed(backdoorPressed + 1);
    setBackdoorPressed(0);
    if (wallet.type !== HDSegwitBech32Wallet.type) return;
    const fileNameExternals = 'wallet-externals.json';
    const contents = JSON.stringify(
      {
        _balances_by_external_index: wallet._balances_by_external_index,
        _balances_by_internal_index: wallet._balances_by_internal_index,
        _txs_by_external_index: wallet._txs_by_external_index,
        _txs_by_internal_index: wallet._txs_by_internal_index,
        _utxo: wallet._utxo,
        next_free_address_index: wallet.next_free_address_index,
        next_free_change_address_index: wallet.next_free_change_address_index,
        internal_addresses_cache: wallet.internal_addresses_cache,
        external_addresses_cache: wallet.external_addresses_cache,
        _xpub: wallet._xpub,
        gap_limit: wallet.gap_limit,
        label: wallet.label,
        _lastTxFetch: wallet._lastTxFetch,
        _lastBalanceFetch: wallet._lastBalanceFetch,
      },
      null,
      2,
    );

    await writeFileAndExport(fileNameExternals, contents, false);
  };

  const purgeTransactions = async () => {
    if (backdoorPressed < 10) return setBackdoorPressed(backdoorPressed + 1);
    setBackdoorPressed(0);
    const msg = 'Transactions & balances purged. Pls go to main screen and back to rerender screen';

    if (wallet.type === HDSegwitBech32Wallet.type) {
      wallet._txs_by_external_index = {};
      wallet._txs_by_internal_index = {};
      presentAlert({ message: msg });

      wallet._balances_by_external_index = {};
      wallet._balances_by_internal_index = {};
      wallet._lastTxFetch = 0;
      wallet._lastBalanceFetch = 0;
    }

    // @ts-expect-error: Need to fix later
    if (wallet._hdWalletInstance) {
      // @ts-expect-error: Need to fix later
      wallet._hdWalletInstance._txs_by_external_index = {};
      // @ts-expect-error: Need to fix later
      wallet._hdWalletInstance._txs_by_internal_index = {};

      // @ts-expect-error: Need to fix later
      wallet._hdWalletInstance._balances_by_external_index = {};
      // @ts-expect-error: Need to fix later
      wallet._hdWalletInstance._balances_by_internal_index = {};
      // @ts-expect-error: Need to fix later
      wallet._hdWalletInstance._lastTxFetch = 0;
      // @ts-expect-error: Need to fix later
      wallet._hdWalletInstance._lastBalanceFetch = 0;
      presentAlert({ message: msg });
    }
  };

  const handleEditWalletName = useCallback(async () => {
    let newName: string;
    try {
      newName = await prompt(loc.wallets.add_wallet_name, '', {
        type: 'plain-text',
        defaultValue: wallet.getLabel(),
      });
    } catch (_) {
      // User cancelled
      return;
    }
    const trimmed = newName.trim();
    if (trimmed.length === 0) return;
    const previousLabel = wallet.getLabel();
    if (previousLabel === trimmed) return;
    wallet.setLabel(trimmed);
    setWalletName(trimmed);
    try {
      await saveToDisk();
    } catch (error: unknown) {
      wallet.setLabel(previousLabel);
      setWalletName(previousLabel);
      triggerHapticFeedback(HapticFeedbackTypes.NotificationError);
      presentAlert({
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }, [wallet, saveToDisk]);

  usePreventRemove(false, () => {});

  const onViewMasterFingerPrintPress = () => {
    setIsMasterFingerPrintVisible(true);
  };

  return (
    <SafeAreaScrollView centerContent={isLoading} testID="WalletDetailsScroll">
      <>
        {isLoading ? (
          <BlueLoading />
        ) : (
          <>
            {(wallet?.type === XbtSegwitBech32Wallet.type || wallet?.type === XbtTaprootWallet.type) && (
              <BlueCard>
                <BlueText testID="XbtReplayNotice">{XBT_REPLAY_NOTICE}</BlueText>
              </BlueCard>
            )}
            <BlueCard style={styles.address}>
              <Text style={[styles.textLabel2, stylesHook.textLabel2]}>{loc.wallets.add_wallet_name}</Text>
              <View style={[styles.nameRow, stylesHook.nameRow]}>
                <Text
                  style={[styles.nameValue, stylesHook.walletNameText]}
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  testID="WalletNameDisplay"
                  selectable
                >
                  {walletName}
                </Text>
                <Pressable
                  style={({ pressed }) => [styles.editButton, stylesHook.editButton, pressed && styles.pressablePressed]}
                  onPress={handleEditWalletName}
                  disabled={isLoading}
                  accessibilityRole="button"
                  testID="WalletNameEditButton"
                >
                  <BlueText style={[styles.editButtonText, stylesHook.editButtonText]}>{loc.wallets.details_edit}</BlueText>
                </Pressable>
              </View>
              {wallet.type === LightningCustodianWallet.type && (
                <>
                  <Text style={[styles.textLabel1, stylesHook.textLabel1]}>{loc.wallets.details_connected_to.toLowerCase()}</Text>
                  <BlueText>{wallet.getBaseURI()}</BlueText>
                </>
              )}

              {wallet.type === HDAezeedWallet.type && (
                <>
                  <Text style={[styles.textLabel1, stylesHook.textLabel1]}>{loc.wallets.identity_pubkey.toLowerCase()}</Text>
                  <BlueText>{wallet.getIdentityPubkey()}</BlueText>
                </>
              )}
            </BlueCard>

            {/* Address (watch-address wallets only) */}
            {([LegacyWallet.type, SegwitBech32Wallet.type, SegwitP2SHWallet.type].includes(wallet.type) ||
              (wallet.type === WatchOnlyWallet.type && !wallet.isHd())) && (
              <SettingsSection>
                <Text style={[styles.textLabel2, stylesHook.textLabel2, styles.optionsSubheader]}>{loc.wallets.details_address}</Text>
                <Text style={[styles.textValue, stylesHook.textValue, styles.addressSectionContent]} selectable>
                  {(() => {
                    try {
                      return wallet.getAddress ? wallet.getAddress() : '';
                    } catch (error: unknown) {
                      return (error as Error).message;
                    }
                  })()}
                </Text>
              </SettingsSection>
            )}

            {/* Stats */}
            <View style={[styles.detailsCard, stylesHook.detailsCard]}>
              <View style={styles.statsRow}>
                <View style={[styles.statsBox, stylesHook.statsBox]}>
                  <View style={styles.statsBoxTitleRow}>
                    <Text onPress={purgeTransactions} style={[styles.textLabel2, stylesHook.textLabel2]} testID="PurgeBackdoorButton">
                      {loc.transactions.list_title}
                    </Text>
                    {walletTransactionsLength > 0 && (
                      <ToolTipMenu
                        isButton
                        shouldOpenOnLongPress={false}
                        onPressMenuItem={toolTipOnPressMenuItem}
                        actions={transactionsBoxMenuActions}
                      >
                        <Icon name="more-horiz" type="material" size={20} color={colors.alternativeTextColor} />
                      </ToolTipMenu>
                    )}
                  </View>
                  <BlueText style={[styles.statsBoxNumber, stylesHook.statsBoxNumber]}>{wallet.getTransactions().length}</BlueText>
                </View>
                {hasCoinControl && utxoCount !== null && utxoCount > 0 ? (
                  <Pressable
                    style={({ pressed }) => [styles.statsBox, stylesHook.statsBox, pressed && styles.pressablePressed]}
                    onPress={() =>
                      navigate('SendDetailsRoot', {
                        screen: 'CoinControl',
                        params: { walletID },
                      })
                    }
                    testID="CoinsStatsBox"
                  >
                    <View style={styles.statsBoxTitleRow}>
                      <Text style={[styles.textLabel2, stylesHook.textLabel2]}>{loc.wallets.details_stats_coins}</Text>
                      <View style={styles.statsBoxTitleRowSpacer} />
                    </View>
                    <BlueText style={[styles.statsBoxNumber, stylesHook.statsBoxNumber]}>{utxoCount}</BlueText>
                  </Pressable>
                ) : (
                  <View style={[styles.statsBox, stylesHook.statsBox]} testID="CoinsStatsBox">
                    <View style={styles.statsBoxTitleRow}>
                      <Text style={[styles.textLabel2, stylesHook.textLabel2]}>{loc.wallets.details_stats_coins}</Text>
                      <View style={styles.statsBoxTitleRowSpacer} />
                    </View>
                    <BlueText style={[styles.statsBoxNumber, stylesHook.statsBoxNumber]}>
                      {hasCoinControl && utxoCount !== null ? utxoCount : '—'}
                    </BlueText>
                  </View>
                )}
              </View>
            </View>

            {/* Ark Address (Ark wallets only) */}
            {wallet.type === LightningArkWallet.type && (
              <SettingsSection>
                <Text style={[styles.textLabel2, stylesHook.textLabel2, styles.optionsSubheader]}>
                  {`Arkade ${loc.wallets.details_address}`}
                </Text>
                <CopyTextToClipboard
                  text={arkAddress}
                  style={[styles.textValue, stylesHook.textValue, styles.addressSectionContent]}
                  selectable
                />
              </SettingsSection>
            )}

            {/* Show addresses & Contacts */}
            {(wallet instanceof AbstractHDElectrumWallet ||
              (wallet.type === WatchOnlyWallet.type && wallet.isHd && wallet.isHd()) ||
              isContactsVisible) && (
              <SettingsSection>
                {(wallet instanceof AbstractHDElectrumWallet || (wallet.type === WatchOnlyWallet.type && wallet.isHd && wallet.isHd())) && (
                  <SettingsListItem
                    onPress={navigateToAddresses}
                    title={loc.wallets.details_show_addresses}
                    chevron
                    bottomDivider={!!isContactsVisible}
                  />
                )}
                {isContactsVisible ? (
                  <SettingsListItem onPress={navigateToContacts} title={loc.bip47.contacts} chevron bottomDivider={false} />
                ) : null}
              </SettingsSection>
            )}

            {/* Options container — header full width (single row so section background spans the card) */}
            <SettingsSection title={loc.wallets.details_options}>
              {wallet instanceof BtcWatchOnlyWallet && (
                <SettingsListItem
                  title="Use with hardware wallet (BTC SHA-256)"
                  switch={{
                    value: externalSignerEnabled,
                    testID: 'BtcExternalSignerSwitch',
                    onValueChange: async (enabled: boolean) => {
                      if (
                        enabled &&
                        !(await confirm(
                          'Enable BTC hardware signing',
                          'Use standard BTC Native SegWit signing on your Keystone. Verify each recipient, amount and fee on the device. Your recovery phrase stays on the device.',
                        ))
                      )
                        return;
                      const previous = wallet.useWithHardwareWalletEnabled();
                      try {
                        wallet.setUseWithHardwareWalletEnabled(enabled);
                        await saveToDisk(false, true);
                        setExternalSignerEnabled(enabled);
                      } catch (error: any) {
                        wallet.setUseWithHardwareWalletEnabled(previous);
                        presentAlert({ message: error.message });
                      }
                    },
                  }}
                  bottomDivider
                />
              )}
              {standardHardwareUnavailable && (
                <SettingsListItem
                  title="Standard hardware signing (Keystone)"
                  subtitle={canUseStandardSignerOnce ? loc.wallets.keystone_once_from_send : STANDARD_HARDWARE_UNAVAILABLE_MESSAGE}
                  subtitleNumberOfLines={0}
                  bottomDivider
                />
              )}
              {wallet instanceof WatchOnlyWallet && wallet.isXbtSigningCompatible() && !standardHardwareUnavailable && (
                <SettingsListItem
                  title={loc.wallets.details_use_with_hardware_wallet}
                  switch={{
                    value: externalSignerEnabled,
                    testID: 'XbtExternalSignerSwitch',
                    disabled: savingSignerSettings,
                    onValueChange: changeExternalSigner,
                  }}
                  bottomDivider
                />
              )}
              {STANDARD_HARDWARE_RELEASE_ENABLED &&
                wallet instanceof WatchOnlyWallet &&
                wallet.type === WatchOnlyWallet.type &&
                wallet._hdWalletInstance instanceof XbtSegwitBech32Wallet && (
                  <>
                    <Text style={[styles.textLabel2, stylesHook.textLabel2, styles.optionsSubheader]}>
                      {loc.wallets.details_signing_mode}
                    </Text>
                    <SettingsListItem
                      title={loc.wallets.details_signing_standard}
                      subtitle={loc.wallets.details_signing_standard_hint}
                      subtitleStyle={styles.signingModeDescription}
                      compact
                      switch={{
                        value: standardSelected,
                        testID: 'XbtStandardHardwareSwitch',
                        disabled: savingSignerSettings,
                        onValueChange: changeStandardMode,
                      }}
                      bottomDivider={false}
                    />
                    <SettingsListItem
                      title={loc.wallets.details_signing_unified}
                      subtitle={loc.wallets.details_signing_unified_hint}
                      subtitleStyle={styles.signingModeDescription}
                      compact
                      switch={{
                        value: !standardSelected,
                        testID: 'XbtUnifiedHardwareSwitch',
                        disabled: savingSignerSettings,
                        onValueChange: (enabled: boolean) => changeStandardMode(!enabled),
                      }}
                      bottomDivider
                    />
                  </>
                )}
              <Text onPress={exportInternals} style={[styles.textLabel2, stylesHook.textLabel2, styles.optionsSubheader]}>
                {loc.transactions.list_title}
              </Text>
              <SettingsListItem
                title={loc.wallets.details_display}
                switch={{
                  value: hideTransactionsInWalletsList,
                  onValueChange: async (value: boolean) => {
                    if (wallet.setHideTransactionsInWalletsList) {
                      wallet.setHideTransactionsInWalletsList(!value);
                      triggerHapticFeedback(HapticFeedbackTypes.ImpactLight);
                      setHideTransactionsInWalletsList(!wallet.getHideTransactionsInWalletsList());
                    }
                    try {
                      await saveToDisk();
                    } catch (error: any) {
                      triggerHapticFeedback(HapticFeedbackTypes.NotificationError);
                      console.error(error.message);
                    }
                  },
                }}
                bottomDivider
              />
              {wallet.allowBIP47 && wallet.allowBIP47() && (
                <>
                  <Text style={[styles.textLabel2, stylesHook.textLabel2, styles.optionsSubheader]}>{loc.bip47.payment_code}</Text>
                  <SettingsListItem
                    title={loc.bip47.purpose}
                    switch={{
                      value: isBIP47Enabled,
                      onValueChange: async (value: boolean) => {
                        setIsBIP47Enabled(value);
                        if (wallet.switchBIP47) {
                          wallet.switchBIP47(value);
                          triggerHapticFeedback(HapticFeedbackTypes.ImpactLight);
                        }
                        try {
                          await saveToDisk();
                        } catch (error: unknown) {
                          triggerHapticFeedback(HapticFeedbackTypes.NotificationError);
                          console.error((error as Error).message);
                        }
                      },
                    }}
                    switchTestID="BIP47Switch"
                    bottomDivider
                  />
                </>
              )}
              {isXbtAccount(wallet) && (
                <SettingsListItem
                  title={loc.xbt_accounts.settings_button}
                  testID="XbtAccountSettings"
                  chevron
                  onPress={() => navigate('XbtAccountGroup', { walletID, settings: true })}
                />
              )}
              {wallet.allowXpub && wallet.allowXpub() && (
                <SettingsListItem onPress={navigateToXPub} title={loc.wallets.details_show_xpub} testID="XpubButton" bottomDivider />
              )}
              {wallet.allowSignVerifyMessage && wallet.allowSignVerifyMessage() && (
                <SettingsListItem
                  onPress={navigateToSignVerify}
                  title={loc.addresses.sign_title}
                  testID="SignVerify"
                  bottomDivider={!!(wallet.type === MultisigHDWallet.type)}
                />
              )}
              {wallet.type === MultisigHDWallet.type && (
                <>
                  <SettingsListItem
                    onPress={navigateToMultisigCoordinationSetup}
                    title={loc.multisig.export_coordination_setup.replace(/^\w/, (c: string) => c.toUpperCase())}
                    chevron
                    testID="MultisigCoordinationSetup"
                    bottomDivider
                  />
                  <SettingsListItem
                    onPress={navigateToViewEditCosigners}
                    title={loc.multisig.view_edit_cosigners}
                    chevron
                    testID="ViewEditCosigners"
                    bottomDivider={false}
                  />
                </>
              )}
            </SettingsSection>

            {/* Advanced */}
            <SettingsSection
              title={loc.wallets.details_advanced}
              onHeaderPress={() => setIsAdvancedExpanded(prev => !prev)}
              headerRight={
                <Icon
                  name={isAdvancedExpanded ? 'chevron-up' : 'chevron-down'}
                  type="font-awesome"
                  size={16}
                  color={colors.alternativeTextColor}
                />
              }
            >
              {isAdvancedExpanded && (
                <>
                  <SettingsListItem
                    title={loc.wallets.details_type}
                    titleStyle={stylesHook.advancedListItemTitle}
                    rightTitle={wallet.typeReadable}
                    rightTitleStyle={stylesHook.advancedListItemRightTitle}
                    rightTitleSelectable
                    bottomDivider={
                      !!(
                        wallet.type === MultisigHDWallet.type ||
                        derivationPath ||
                        (wallet.allowMasterFingerprint && wallet.allowMasterFingerprint())
                      )
                    }
                  />
                  {wallet.type === MultisigHDWallet.type && (
                    <>
                      <SettingsListItem
                        title={loc.wallets.details_multisig_type}
                        titleStyle={stylesHook.advancedListItemTitle}
                        rightTitle={`${wallet.getM()} / ${wallet.getN()} (${
                          wallet.isNativeSegwit() ? 'native segwit' : wallet.isWrappedSegwit() ? 'wrapped segwit' : 'legacy'
                        })`}
                        rightTitleStyle={stylesHook.advancedListItemRightTitle}
                        bottomDivider={!!(derivationPath || (wallet.allowMasterFingerprint && wallet.allowMasterFingerprint()))}
                      />
                      <SettingsListItem
                        title={loc.multisig.how_many_signatures_can_bluewallet_make}
                        titleStyle={stylesHook.advancedListItemTitle}
                        rightTitle={String(wallet.howManySignaturesCanWeMake())}
                        rightTitleStyle={stylesHook.advancedListItemRightTitle}
                        bottomDivider={!!(derivationPath || (wallet.allowMasterFingerprint && wallet.allowMasterFingerprint()))}
                      />
                    </>
                  )}
                  {wallet.allowMasterFingerprint && wallet.allowMasterFingerprint() && (
                    <SettingsListItem
                      onPress={isMasterFingerPrintVisible ? undefined : onViewMasterFingerPrintPress}
                      title={loc.wallets.details_master_fingerprint}
                      titleStyle={stylesHook.advancedListItemTitle}
                      rightTitle={
                        isMasterFingerPrintVisible ? (masterFingerprint ?? loc.wallets.import_derivation_loading) : loc.multisig.view
                      }
                      rightTitleStyle={stylesHook.advancedListItemRightTitle}
                      rightTitleSelectable={isMasterFingerPrintVisible}
                      bottomDivider={!!derivationPath}
                    />
                  )}
                  {derivationPath && (
                    <SettingsListItem
                      title={loc.wallets.details_derivation_path}
                      titleStyle={stylesHook.advancedListItemTitle}
                      rightTitle={derivationPath}
                      rightTitleStyle={stylesHook.advancedListItemRightTitle}
                      rightTitleSelectable
                      bottomDivider={false}
                      testID="DerivationPath"
                    />
                  )}
                </>
              )}
            </SettingsSection>

            {(wallet?.type === XbtSegwitBech32Wallet.type || wallet?.type === XbtTaprootWallet.type) && (
              <BlueCard>
                <BlueText testID="XbtReplayNotice">{XBT_REPLAY_NOTICE}</BlueText>
              </BlueCard>
            )}
            <BlueCard style={styles.address}>
              <View>
                <SecondButton
                  onPress={navigateToWalletExport}
                  testID="WalletExport"
                  title={loc.wallets.details_export_backup}
                  backgroundColor={colors.mainColor}
                  textColor={colors.buttonTextColor}
                />
                <BlueSpacing20 />
                <SecondButton
                  onPress={handleDeleteButtonTapped}
                  testID="DeleteWallet"
                  title={loc.wallets.details_delete_wallet}
                  backgroundColor={colors.redBG}
                  textColor={colors.redText}
                />
                {wallet.type === LightningArkWallet.type && (
                  <>
                    <BlueSpacing20 />
                    <SecondButton
                      onPress={onRestoreSwapsPressed}
                      testID="RestoreSwapActivity"
                      title={loc.wallets.restore_swap_activity}
                      disabled={isRestoringSwaps}
                      loading={isRestoringSwaps}
                    />
                  </>
                )}
              </View>
            </BlueCard>
          </>
        )}
      </>
    </SafeAreaScrollView>
  );
};

const styles = StyleSheet.create({
  address: {
    alignItems: 'center',
    flex: 1,
  },
  addressSectionContent: {
    paddingTop: 4,
    paddingBottom: 16,
    paddingHorizontal: 12,
  },
  textLabel1: {
    fontWeight: '500',
    fontSize: 14,
    marginVertical: 12,
  },
  textLabel2: {
    fontWeight: '500',
    fontSize: 14,
    marginVertical: 8,
  },
  textValue: {
    fontWeight: '500',
    fontSize: 14,
  },
  nameRow: {
    marginBottom: 32,
  },
  nameValue: {
    flex: 1,
    fontWeight: '500',
    fontSize: 18,
  },
  editButton: {
    paddingVertical: 4,
    paddingHorizontal: 12,
    borderRadius: 6,
    minWidth: 50,
    alignItems: 'center',
    justifyContent: 'center',
  },
  editButtonText: {
    fontSize: 15,
    fontWeight: '500',
    lineHeight: 20,
  },
  detailsCard: {
    marginHorizontal: 16,
    marginBottom: 40,
    padding: 0,
    borderRadius: 12,
    overflow: 'hidden',
  },
  pressablePressed: {
    opacity: 0.75,
  },
  signingModeDescription: {
    fontSize: 12,
  },
  optionsSubheader: {
    paddingTop: 8,
    paddingHorizontal: 12,
  },
  statsRow: {
    flexDirection: 'row',
    gap: 12,
  },
  statsBox: {
    flex: 1,
    padding: 16,
    borderRadius: 12,
  },
  statsBoxTitleRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  statsBoxTitleRowSpacer: {
    width: 20,
    height: 20,
  },
  statsBoxNumber: {
    fontSize: 32,
    fontWeight: '700',
  },
});

export default WalletDetails;
