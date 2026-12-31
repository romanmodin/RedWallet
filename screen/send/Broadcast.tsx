import React, { useCallback, useRef, useState } from 'react';
import * as bitcoin from 'bitcoinjs-lib';
import { ActivityIndicator, Keyboard, Linking, NativeModules, StyleSheet, TextInput, View, Text } from 'react-native';

import * as BlueElectrum from '../../blue_modules/BlueElectrum';
import { gatewayNetwork, sendViaReticulum } from '../../class/xbt/reticulum-gateway';
import triggerHapticFeedback, { HapticFeedbackTypes } from '../../blue_modules/hapticFeedback';
import { HDSegwitBech32Wallet } from '../../class/wallets/hd-segwit-bech32-wallet';
import presentAlert from '../../components/Alert';
import Button from '../../components/Button';
import { useTheme } from '../../components/themes';
import { SettingsSection, SettingsScrollView, settingsCardContent } from '../../components/SettingsSection';
import loc from '../../loc';
import { getTransactionExplorerUrl } from '../../models/blockExplorer';
import { majorTomToGroundControl } from '../../blue_modules/notifications';
import { scanQrHelper } from '../../helpers/scan-qr';
import { BlueSpacing10, BlueSpacing20 } from '../../components/BlueSpacing';
import { BlueBigCheckmark } from '../../components/BlueBigCheckmark';

const BROADCAST_RESULT = Object.freeze({
  none: 'Input transaction hex',
  pending: 'pending',
  success: 'success',
  error: 'error',
});

const Broadcast: React.FC = () => {
  const [tx, setTx] = useState<string | undefined>();
  const [txHex, setTxHex] = useState<string | undefined>();
  const [useGateway, setUseGateway] = useState(false);
  const [bluetooth, setBluetooth] = useState(false);
  const [gateway, setGateway] = useState('');
  const [code, setCode] = useState('');
  const inFlight = useRef(false);
  const { colors } = useTheme();
  const [broadcastResult, setBroadcastResult] = useState<string>(BROADCAST_RESULT.none);

  const handleScannedData = useCallback((scannedData: string) => {
    if (scannedData.indexOf('+') === -1 && scannedData.indexOf('=') === -1 && scannedData.indexOf('=') === -1) {
      // this looks like NOT base64, so maybe its transaction's hex
      return handleUpdateTxHex(scannedData);
    }

    try {
      // should be base64 encoded PSBT
      const validTx = bitcoin.Psbt.fromBase64(scannedData).extractTransaction();
      return handleUpdateTxHex(validTx.toHex());
    } catch (e) {}
  }, []);

  const handleUpdateTxHex = (nextValue: string) => setTxHex(nextValue.trim());

  const handleBroadcast = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    Keyboard.dismiss();
    setBroadcastResult(BROADCAST_RESULT.pending);
    try {
      // Reject malformed input locally, even when the Electrum server is offline.
      // Check complete byte pairs because hex decoding can ignore invalid suffixes.
      if (!txHex || !/^(?:[0-9a-f]{2})+$/i.test(txHex)) throw new Error(loc.errors.broadcast);
      if (useGateway) {
        const id = await sendViaReticulum(gateway, code, txHex, bluetooth);
        setTx(id);
        setCode('');
        setBroadcastResult(BROADCAST_RESULT.success);
        triggerHapticFeedback(HapticFeedbackTypes.NotificationSuccess);
        return;
      }
      const newTx = bitcoin.Transaction.fromHex(txHex);
      if (!(await BlueElectrum.ensureConnected())) {
        throw new Error(loc.errors.network);
      }
      const walletObj = new HDSegwitBech32Wallet();
      const result = await walletObj.broadcastTx(txHex);
      if (result) {
        const txid = newTx.getId();
        setTx(txid);

        setBroadcastResult(BROADCAST_RESULT.success);
        triggerHapticFeedback(HapticFeedbackTypes.NotificationSuccess);
        majorTomToGroundControl([], [], [txid]);
      } else {
        setBroadcastResult(BROADCAST_RESULT.error);
      }
    } catch (error: any) {
      presentAlert({ title: loc.errors.error, message: error.message });
      triggerHapticFeedback(HapticFeedbackTypes.NotificationError);
      setBroadcastResult(BROADCAST_RESULT.error);
    } finally {
      inFlight.current = false;
    }
  };

  const handleQRScan = async () => {
    const scannedData = await scanQrHelper();
    if (scannedData) {
      handleScannedData(scannedData);
    }
  };

  let status;
  switch (broadcastResult) {
    case BROADCAST_RESULT.none:
      status = loc.send.broadcastNone;
      break;
    case BROADCAST_RESULT.pending:
      status = loc.send.broadcastPending;
      break;
    case BROADCAST_RESULT.success:
      status = loc.send.broadcastSuccess;
      break;
    case BROADCAST_RESULT.error:
      status = loc.send.broadcastError;
      break;
    default:
      status = broadcastResult;
  }

  return (
    <SettingsScrollView testID="BroadcastView">
      <SettingsSection>
        <View style={settingsCardContent}>
          {BROADCAST_RESULT.success !== broadcastResult && (
            <>
              <View style={styles.topFormRow}>
                <Text style={[styles.labelText, { color: colors.foregroundColor }]}>{status}</Text>
                {BROADCAST_RESULT.pending === broadcastResult && <ActivityIndicator size="small" />}
              </View>

              <View
                style={[
                  styles.input,
                  {
                    borderColor: colors.formBorder,
                    borderBottomColor: colors.formBorder,
                    backgroundColor: colors.inputBackgroundColor,
                  },
                ]}
              >
                <TextInput
                  style={[styles.text, { color: colors.foregroundColor }]}
                  multiline
                  editable={broadcastResult !== BROADCAST_RESULT.pending}
                  placeholderTextColor={colors.placeholderTextColor}
                  value={txHex}
                  onChangeText={handleUpdateTxHex}
                  onSubmitEditing={Keyboard.dismiss}
                  testID="TxHex"
                />
              </View>

              <BlueSpacing20 />

              {NativeModules.ReticulumGateway && (
                <>
                  <Button
                    title={useGateway ? loc.send.regular_broadcast : loc.send.reticulum_gateway}
                    onPress={() => {
                      setUseGateway(!useGateway);
                      setCode('');
                      setBroadcastResult(BROADCAST_RESULT.none);
                    }}
                    disabled={broadcastResult === BROADCAST_RESULT.pending}
                  />
                  {useGateway && (
                    <>
                      {NativeModules.ReticulumBluetooth && (
                        <Button
                          title={bluetooth ? loc.send.reticulum_use_wifi : loc.send.reticulum_use_ble}
                          disabled={broadcastResult === BROADCAST_RESULT.pending}
                          onPress={() => {
                            setBluetooth(!bluetooth);
                            setCode('');
                          }}
                        />
                      )}
                      {!bluetooth && (
                        <TextInput
                          accessibilityLabel={loc.send.reticulum_address}
                          placeholder="https://gateway.local:8443"
                          style={{ color: colors.foregroundColor }}
                          placeholderTextColor={colors.placeholderTextColor}
                          autoCapitalize="none"
                          autoCorrect={false}
                          keyboardType="url"
                          value={gateway}
                          onChangeText={setGateway}
                          editable={broadcastResult !== BROADCAST_RESULT.pending}
                        />
                      )}
                      {bluetooth && gatewayNetwork(true) === 'regtest' && (
                        <Text style={{ color: colors.foregroundColor }}>{loc.send.reticulum_regtest}</Text>
                      )}
                      {bluetooth && (
                        <Button
                          title={loc.send.reticulum_scan_invite}
                          disabled={broadcastResult === BROADCAST_RESULT.pending}
                          onPress={async () => {
                            const invitation = await scanQrHelper();
                            if (invitation) setCode(invitation.trim());
                          }}
                        />
                      )}
                      <TextInput
                        accessibilityLabel={bluetooth ? loc.send.reticulum_invite : loc.send.reticulum_code}
                        placeholder={bluetooth ? loc.send.reticulum_invite : loc.send.reticulum_code}
                        style={{ color: colors.foregroundColor }}
                        placeholderTextColor={colors.placeholderTextColor}
                        autoCapitalize="none"
                        autoCorrect={false}
                        secureTextEntry
                        value={code}
                        onChangeText={setCode}
                        editable={broadcastResult !== BROADCAST_RESULT.pending}
                      />
                    </>
                  )}
                  <BlueSpacing10 />
                </>
              )}
              <Button
                title={useGateway ? loc.send.reticulum_send : loc.send.broadcastButton}
                onPress={handleBroadcast}
                disabled={
                  broadcastResult === BROADCAST_RESULT.pending ||
                  txHex?.length === 0 ||
                  txHex === undefined ||
                  (useGateway && ((!bluetooth && !gateway.trim()) || !code.trim()))
                }
                testID="BroadcastButton"
              />

              <BlueSpacing10 />

              <Button title={loc.multisig.scan_or_open_file} onPress={handleQRScan} disabled={broadcastResult === BROADCAST_RESULT.pending} />

              <BlueSpacing20 />
            </>
          )}
          {BROADCAST_RESULT.success === broadcastResult && tx && (
            <SuccessScreen tx={tx} viaGateway={useGateway} url={useGateway ? undefined : getTransactionExplorerUrl(tx)} />
          )}
        </View>
      </SettingsSection>
    </SettingsScrollView>
  );
};

const SuccessScreen: React.FC<{
  tx: string;
  url?: string;
  viaGateway: boolean;
}> = ({ tx, url, viaGateway }) => {
  const { colors } = useTheme();

  if (!tx) {
    return null;
  }

  return (
    <View style={styles.successWrapper}>
      <BlueBigCheckmark />
      <BlueSpacing20 />
      <Text style={[styles.successText, { color: colors.foregroundColor }]}>
        {viaGateway ? loc.send.reticulum_accepted : loc.settings.success_transaction_broadcasted}
      </Text>
      <BlueSpacing10 />
      <Text selectable style={[styles.successText, { color: colors.foregroundColor }]}>
        {tx}
      </Text>
      {url && <Button title={loc.settings.open_link_in_explorer} onPress={() => Linking.openURL(url)} />}
    </View>
  );
};

export default Broadcast;

const styles = StyleSheet.create({
  topFormRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: 10,
    paddingTop: 0,
    marginBottom: 10,
  },
  labelText: {
    fontSize: 14,
    fontWeight: '500',
  },
  input: {
    flexDirection: 'row',
    borderWidth: 1,
    borderBottomWidth: 0.5,
    alignItems: 'center',
    borderRadius: 4,
  },
  text: {
    flex: 1,
    padding: 8,
    maxHeight: 100,
    minHeight: 100,
  },
  successWrapper: {
    flexDirection: 'column',
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 16,
  },
  successText: {
    fontSize: 15,
    textAlign: 'center',
  },
});
