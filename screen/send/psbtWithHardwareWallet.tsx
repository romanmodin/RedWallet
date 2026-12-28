import { UnknownBroadcastOutcome } from '../../class/btc/broadcast-error';
import Clipboard from '@react-native-clipboard/clipboard';
import { RouteProp, StackActions, useIsFocused, useRoute } from '@react-navigation/native';
import * as bitcoin from 'bitcoinjs-lib';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { walletElectrum, isBtcWallet } from '../../blue_modules/wallet-network';
import { BtcWatchOnlyWallet } from '../../class/wallets/btc-watch-only-wallet';
import triggerHapticFeedback, { HapticFeedbackTypes } from '../../blue_modules/hapticFeedback';
import BlueCard from '../../components/BlueCard';
import BlueText from '../../components/BlueText';
import presentAlert from '../../components/Alert';
import { DynamicQRCode } from '../../components/DynamicQRCode';
import SaveFileButton from '../../components/SaveFileButton';
import { SecondButton } from '../../components/SecondButton';
import { useTheme } from '../../components/themes';
import { authorizeInForeground, watchForegroundReview } from '../../blue_modules/foreground-authorization';
import { useBiometrics, unlockWithBiometrics } from '../../hooks/useBiometrics';
import loc from '../../loc';
import { useStorage } from '../../hooks/context/useStorage';
import { useExtendedNavigation } from '../../hooks/useExtendedNavigation';
import { useSettings } from '../../hooks/context/useSettings';
import { majorTomToGroundControl } from '../../blue_modules/notifications';
import { openSignedTransactionRaw } from '../../blue_modules/fs';
import { BlueSpacing20 } from '../../components/BlueSpacing';
import { SendDetailsStackParamList } from '../../navigation/SendDetailsStackParamList';
import confirm from '../../helpers/confirm';
import { requiresHighFeeApproval } from '../../class/xbt/fee-policy';
import { parseSignedScan } from '../../class/hardware/signed-scan';
import { WatchOnlyWallet } from '../../class/wallets/watch-only-wallet';

const PsbtWithHardwareWallet = () => {
  const { txMetadata, fetchAndSaveWalletTransactions, wallets } = useStorage();
  const { isElectrumDisabled } = useSettings();
  const { isBiometricUseCapableAndEnabled } = useBiometrics();
  const navigation = useExtendedNavigation();
  const route = useRoute<RouteProp<SendDetailsStackParamList, 'PsbtWithHardwareWallet'>>();
  // Opening a signed file can replace the navigation params with just its payload.
  // Only the wallet and PSBT from the original review may authorize that return.
  const { walletID, memo, psbt, launchedBy } = useRef(route.params).current;
  const { deepLinkPSBT } = route.params;
  const wallet = wallets.find(w => w.getID() === walletID) as WatchOnlyWallet;
  const skippedReplayCheck = wallet?.type === WatchOnlyWallet.type && wallet.replayCheckSkippedFor(psbt);
  const initiallySkippedReplayCheck = useRef(skippedReplayCheck);
  const standardXbt = wallet?.type === WatchOnlyWallet.type && (skippedReplayCheck || wallet.getHardwareSigningMode() === 'standard');
  const routeParamsTXHex = route.params.txhex;
  const { colors } = useTheme();
  const [unknownOutcome, setUnknownOutcome] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [txHex, setTxHex] = useState<string | undefined>(route.params.txhex);
  const openScannerButton = useRef<View | null>(null);
  const dynamicQRCode = useRef<DynamicQRCode | null>(null);
  const isFocused = useIsFocused();

  const stylesHook = StyleSheet.create({
    scrollViewContent: {
      backgroundColor: colors.elevated,
    },
    rootPadding: {
      backgroundColor: colors.elevated,
    },
    hexWrap: {
      backgroundColor: colors.elevated,
    },
    hexLabel: {
      color: colors.foregroundColor,
    },
    hexInput: {
      borderColor: colors.formBorder,
      backgroundColor: colors.inputBackgroundColor,
      color: colors.foregroundColor,
    },
    hexText: {
      color: colors.foregroundColor,
    },
  });

  useEffect(() => {
    const request = psbt;
    return () => {
      if (request && wallet?.type === WatchOnlyWallet.type) wallet.cancelStandardSignerOnce(request);
    };
  }, [psbt, wallet]);

  const _combinePSBT = useCallback(
    (receivedPSBT: bitcoin.Psbt | string): bitcoin.Transaction | undefined => {
      if (!psbt || !wallet) throw new Error(loc.send.no_tx_signing_in_progress);
      return wallet.combinePsbt(psbt, receivedPSBT);
    },
    [psbt, wallet],
  );

  const onBarScanned = useCallback(
    (ret: string | { data: string }) => {
      const data = typeof ret === 'string' ? ret : ret.data;
      try {
        const scanned = parseSignedScan(data);
        const Tx =
          scanned.kind === 'transaction'
            ? wallet instanceof BtcWatchOnlyWallet && psbt
              ? wallet.acceptSignedTransaction(scanned.hex, psbt)
              : undefined
            : _combinePSBT(scanned.psbt);
        if (!Tx) throw new Error('Scan a signed PSBT for the current transaction.');
        setTxHex(Tx?.toHex());
        if (launchedBy) {
          // we must navigate back to the screen who requested psbt (instead of broadcasting it ourselves)
          // most likely for LN channel opening
          const popToAction = StackActions.popTo(launchedBy, { psbt }, { merge: true });
          navigation.dispatch(popToAction);
          // ^^^ we just use `psbt` variable sinse it was finalized in the above _combinePSBT()
          // (passed by reference)
        }
      } catch (Err) {
        setTxHex(undefined);
        console.log('error in _combinePSBT():', Err);
        const message = Err instanceof Error ? Err.message : typeof Err === 'string' ? Err : 'Unknown error';
        presentAlert({ message });
      }
    },
    [_combinePSBT, launchedBy, navigation, psbt, wallet],
  );

  useEffect(() => {
    if (isFocused) {
      dynamicQRCode.current?.startAutoMove();
    } else {
      dynamicQRCode.current?.stopAutoMove();
    }
  }, [isFocused]);

  useEffect(() => {
    if (deepLinkPSBT) {
      try {
        const tx = _combinePSBT(deepLinkPSBT);
        if (!tx) throw new Error(loc.send.no_tx_signing_in_progress);
        setTxHex(tx.toHex());
      } catch (Err) {
        setTxHex(undefined);
        console.log('error in wallet.combinePsbt():', Err);
        const message = Err instanceof Error ? Err.message : typeof Err === 'string' ? Err : 'Unknown error';
        presentAlert({ message });
      }
    } else if (routeParamsTXHex) {
      setTxHex(routeParamsTXHex);
    } else if (!psbt) {
      presentAlert({ message: loc.send.no_tx_signing_in_progress });
    }
  }, [_combinePSBT, deepLinkPSBT, psbt, routeParamsTXHex]);

  const replayWarning = skippedReplayCheck
    ? 'XBT-only protection is off for this send. This payment could also be replayed on the SHA-256 chain.'
    : undefined;

  const broadcast = async () => {
    if (unknownOutcome || isLoading) return;
    setIsLoading(true);
    let removeOneSendListeners: (() => void) | undefined;
    let protectedReview: ReturnType<typeof watchForegroundReview> | undefined;
    try {
      const request = psbt;
      if (!txHex || !request) throw new Error('No reviewed signing request available');
      if (initiallySkippedReplayCheck.current) {
        // Leaving this review while authorization or XBT funding checks are in
        // flight revokes the request. The QR scanner runs before this point.
        const cancel = () => wallet.cancelStandardSignerOnce(request);
        const removeBlur = navigation.addListener('blur', cancel);
        const appState = AppState.addEventListener('change', state => {
          if (state === 'background') cancel();
        });
        removeOneSendListeners = () => {
          removeBlur();
          appState.remove();
        };
      }
      if (!isBtcWallet(wallet) && !initiallySkippedReplayCheck.current) {
        protectedReview = watchForegroundReview(
          () => navigation.isFocused(),
          invalidate => navigation.addListener('blur', invalidate),
        );
        if (!protectedReview.isReady()) throw new Error(loc.send.no_tx_signing_in_progress);
      }
      const isBiometricsEnabled = await isBiometricUseCapableAndEnabled();
      if (isBiometricsEnabled) {
        const approved = await authorizeInForeground(unlockWithBiometrics, () =>
          protectedReview ? protectedReview.isCurrent() : navigation.isFocused(),
        );
        if (!approved) {
          setIsLoading(false);
          return;
        }
      }
      const reviewed = typeof request === 'string' ? bitcoin.Psbt.fromBase64(request) : request;
      const transaction = bitcoin.Transaction.fromHex(txHex);
      const inputValue = reviewed.data.inputs.reduce((sum, input) => {
        if (!input.witnessUtxo) throw new Error('Cannot verify transaction fee');
        return sum + input.witnessUtxo.value;
      }, 0n);
      const feeSats = Number(inputValue - transaction.outs.reduce((sum, output) => sum + output.value, 0n));
      const recipientValue = transaction.outs
        .filter(output => {
          try {
            return !wallet.weOwnAddress(bitcoin.address.fromOutputScript(output.script));
          } catch {
            return true;
          }
        })
        .reduce((sum, output) => sum + output.value, 0n);
      const amountSats = Number(recipientValue || transaction.outs.reduce((sum, output) => sum + output.value, 0n));
      const feeRate = feeSats / transaction.virtualSize();
      if (
        requiresHighFeeApproval({ feeSats, feeRate, amountSats }) &&
        !(await confirm(
          'High transaction fee',
          `The fee is ${feeSats} sats (${feeRate.toFixed(2)} sats/vB). Confirm this fee before sending.`,
        ))
      ) {
        setIsLoading(false);
        return;
      }
      if (wallet instanceof BtcWatchOnlyWallet) wallet.acceptSignedTransaction(txHex, reviewed);
      if (!isBtcWallet(wallet) && !(await walletElectrum(wallet).ensureConnected())) {
        throw new Error(loc.errors.network);
      }

      if (
        initiallySkippedReplayCheck.current &&
        (!navigation.isFocused() || AppState.currentState !== 'active' || !wallet.replayCheckSkippedFor(request))
      ) {
        wallet.cancelStandardSignerOnce(request);
        throw new Error(loc.send.no_tx_signing_in_progress);
      }
      // Protected evidence checks require an active, current review. Never
      // revive the attempt after a background or navigation exit.
      if (protectedReview && !protectedReview.isReady()) throw new Error(loc.send.no_tx_signing_in_progress);
      const result = await wallet.broadcastTx(txHex);
      if (result) {
        setIsLoading(false);
        const txDecoded = bitcoin.Transaction.fromHex(txHex);
        const txid = txDecoded.getId();
        if (!isBtcWallet(wallet)) majorTomToGroundControl([], [], [txid]);
        if (memo) {
          txMetadata[txid] = { memo };
        }
        navigation.navigate('Success', {
          amount: undefined,
          walletID,
          assetTicker: isBtcWallet(wallet) ? 'BTC' : 'XBT',
        });
        await new Promise(resolve => setTimeout(resolve, 3000)); // sleep to make sure network propagates
        fetchAndSaveWalletTransactions(wallet.getID());
      } else {
        triggerHapticFeedback(HapticFeedbackTypes.NotificationError);
        setIsLoading(false);
        presentAlert({ message: loc.errors.broadcast });
      }
    } catch (error) {
      triggerHapticFeedback(HapticFeedbackTypes.NotificationError);
      setIsLoading(false);
      if (error instanceof UnknownBroadcastOutcome) setUnknownOutcome(true);
      const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error';
      presentAlert({ message });
    } finally {
      protectedReview?.dispose();
      removeOneSendListeners?.();
    }
  };

  const handleOnVerifyPressed = () => {
    presentAlert({
      message: 'Transaction verification takes place on this device. Your transaction is not sent to a third-party website.',
    });
  };

  const copyHexToClipboard = () => {
    if (txHex) {
      Clipboard.setString(txHex);
    }
  };

  const _renderBroadcastHex = () => {
    return (
      <View style={[styles.rootPadding, stylesHook.rootPadding]}>
        <BlueCard style={[styles.hexWrap, stylesHook.hexWrap]}>
          {wallet instanceof BtcWatchOnlyWallet && psbt && (
            <BlueText testID="BtcSignedTransactionReview">{'Signature verified\n\n' + btcReview}</BlueText>
          )}
          {replayWarning && <BlueText>{replayWarning}</BlueText>}
          <BlueText style={[styles.hexLabel, stylesHook.hexLabel]}>{loc.send.create_this_is_hex}</BlueText>
          <TextInput
            testID="SignedTransactionHex"
            style={[styles.hexInput, stylesHook.hexInput]}
            multiline
            editable={false}
            value={txHex}
          />

          <TouchableOpacity accessibilityRole="button" style={styles.hexTouch} onPress={copyHexToClipboard}>
            <Text style={[styles.hexText, stylesHook.hexText]}>{loc.send.create_copy}</Text>
          </TouchableOpacity>
          <TouchableOpacity accessibilityRole="button" style={styles.hexTouch} onPress={handleOnVerifyPressed}>
            <Text style={[styles.hexText, stylesHook.hexText]}>{loc.send.create_verify}</Text>
          </TouchableOpacity>
          <BlueSpacing20 />
          <SecondButton
            disabled={unknownOutcome || isLoading || (!isBtcWallet(wallet) && isElectrumDisabled)}
            onPress={broadcast}
            title={loc.send.confirm_sendNow}
            testID="PsbtWithHardwareWalletBroadcastTransactionButton"
          />
        </BlueCard>
      </View>
    );
  };

  const saveFileButtonBeforeOnPress = () => {
    dynamicQRCode.current?.stopAutoMove();
  };

  const saveFileButtonAfterOnPress = () => {
    dynamicQRCode.current?.startAutoMove();
  };

  const onOpenSignedTransaction = async () => {
    const file = await openSignedTransactionRaw();
    file && onBarScanned({ data: file });
  };

  useEffect(() => {
    const data = route.params.onBarScanned;
    if (data) {
      onBarScanned({ data });
      navigation.setParams({ onBarScanned: undefined });
    }
  }, [navigation, onBarScanned, route.params.onBarScanned]);

  const openScanner = async () => {
    navigation.navigate('ScanQRCode', {
      walletID,
      showFileImportButton: true,
    });
  };

  if (initiallySkippedReplayCheck.current && !skippedReplayCheck && !isLoading) {
    return (
      <BlueCard>
        <BlueText>
          {unknownOutcome
            ? new UnknownBroadcastOutcome('XBT').message
            : 'This one-send request has ended. Return to Send to review another transaction.'}
        </BlueText>
        <SecondButton title={loc._.close} onPress={() => navigation.goBack()} />
      </BlueCard>
    );
  }

  let btcReview = '';
  if (wallet instanceof BtcWatchOnlyWallet) {
    try {
      if (!psbt) throw new Error('No current signing request.');
      btcReview = wallet.getSigningReview(psbt);
      if (txHex) wallet.acceptSignedTransaction(txHex, psbt);
    } catch {
      return (
        <BlueCard>
          <BlueText>
            Signing session expired or the returned transaction could not be verified. Return to your wallet and review a new transaction.
          </BlueText>
          <SecondButton title="Return to wallet" onPress={() => navigation.goBack()} />
        </BlueCard>
      );
    }
  }

  if (txHex) {
    return (
      <ScrollView testID="SignedTransactionScroll" style={stylesHook.scrollViewContent} contentInsetAdjustmentBehavior="automatic">
        {_renderBroadcastHex()}
      </ScrollView>
    );
  }

  const renderView = isLoading ? (
    <ActivityIndicator />
  ) : (
    <View style={styles.container}>
      {standardXbt && (
        <BlueCard>
          <BlueText testID="StandardHardwareSigningNotice">XBT · Standard hardware signing (0x01)</BlueText>
          <BlueText>
            {replayWarning ??
              'Coin separation checked against Blockstream and mempool.space. Sending depends on those services agreeing on the SHA-256 chain. RedWallet checks again before broadcast. Your device produces a standard signature, not Unified protection.'}
          </BlueText>
        </BlueCard>
      )}
      <BlueCard>
        {wallet instanceof BtcWatchOnlyWallet && psbt && <BlueText testID="BtcHardwareTransactionReview">{btcReview}</BlueText>}
        <BlueText testID="TextHelperForPSBT">{loc.send.psbt_this_is_psbt}</BlueText>
        <BlueSpacing20 />
        {psbt && (
          <>
            <SecondButton
              testID="CopyUnsignedPsbtButton"
              icon={{
                name: 'copy',
                type: 'font-awesome',
                color: colors.secondButtonTextColor,
              }}
              title={loc.send.psbt_clipboard}
              onPress={() => {
                Clipboard.setString(psbt.toBase64());
                triggerHapticFeedback(HapticFeedbackTypes.Selection);
              }}
            />
            <BlueSpacing20 />
          </>
        )}
        <Text testID="PSBTHex" style={styles.hidden}>
          {psbt?.toHex()}
        </Text>
        {psbt && (
          <DynamicQRCode
            hideControls={false}
            value={psbt.toHex()}
            ref={dynamicQRCode}
            walletID={walletID}
            forceProtocol={standardXbt || wallet instanceof BtcWatchOnlyWallet ? 'URv2' : undefined}
          />
        )}
        <BlueSpacing20 />
        <SecondButton
          testID="PsbtTxScanButton"
          icon={{
            name: 'qrcode',
            type: 'font-awesome',
            color: colors.secondButtonTextColor,
          }}
          onPress={openScanner}
          ref={openScannerButton}
          title={loc.send.psbt_tx_scan}
        />
        <BlueSpacing20 />
        <SecondButton
          icon={{
            name: 'login',
            type: 'entypo',
            color: colors.secondButtonTextColor,
          }}
          onPress={onOpenSignedTransaction}
          title={loc.send.psbt_tx_open}
        />
        <BlueSpacing20 />
        {psbt && (
          <SaveFileButton
            fileName={`${Date.now()}.psbt`}
            fileContent={psbt.toBase64()}
            fileEncoding="base64"
            beforeOnPress={saveFileButtonBeforeOnPress}
            afterOnPress={saveFileButtonAfterOnPress}
          >
            <SecondButton
              icon={{
                name: 'share-alternative',
                type: 'entypo',
                color: colors.secondButtonTextColor,
              }}
              title={loc.send.psbt_tx_export}
            />
          </SaveFileButton>
        )}
        <BlueSpacing20 />
      </BlueCard>
    </View>
  );

  return (
    <ScrollView
      centerContent
      style={stylesHook.scrollViewContent}
      automaticallyAdjustContentInsets
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={[styles.scrollViewContent, stylesHook.scrollViewContent]}
      testID="PsbtWithHardwareScrollView"
    >
      {renderView}
    </ScrollView>
  );
};

export default PsbtWithHardwareWallet;

const styles = StyleSheet.create({
  scrollViewContent: {
    flexGrow: 1,
    justifyContent: 'space-between',
  },
  container: {
    // Keep the standard-signing notice above the QR/actions on narrow screens.
    flexDirection: 'column',
    paddingTop: 16,
    paddingBottom: 16,
  },
  rootPadding: {
    flex: 1,
    paddingTop: 20,
  },
  hexWrap: {
    alignItems: 'center',
    flex: 1,
    width: '100%',
  },
  hexLabel: {
    fontWeight: '500',
  },
  hexInput: {
    alignSelf: 'stretch',
    borderRadius: 4,
    marginTop: 20,
    maxHeight: 220,
    minHeight: 120,
    fontWeight: '500',
    fontSize: 14,
    paddingHorizontal: 16,
    paddingBottom: 16,
    paddingTop: 16,
  },
  hexTouch: {
    marginVertical: 24,
  },
  hexText: {
    fontSize: 15,
    fontWeight: '500',
    alignSelf: 'center',
  },
  hidden: {
    width: 0,
    height: 0,
  },
});
