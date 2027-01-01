import React, { useEffect, useState } from 'react';
import { Alert, TextInput, View, StyleSheet } from 'react-native';
import { LAZARUS, KILOMBINO, getExplorer, saveExplorer, getHomeReference, setHomeReference } from '../blue_modules/chain-freshness';
import Button from './Button';
import { SettingsFootnote, SettingsSection, settingsCardContent } from './SettingsSection';
import { useTheme } from './themes';

export default function ChainReferenceSettings() {
  const [explorer, setExplorer] = useState(LAZARUS);
  const [ready, setReady] = useState(false);
  const [url, setUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const { colors } = useTheme();
  useEffect(() => {
    let mounted = true;
    getExplorer()
      .then(value => {
        if (mounted) setExplorer(value);
      })
      .catch(() => {
        if (mounted) Alert.alert('Could not read saved explorer', 'Save a new URL to replace it.');
      })
      .finally(() => {
        if (mounted) setReady(true);
      });
    getHomeReference()
      .then(reference => {
        if (mounted) setUrl(reference?.url || '');
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);
  const savePublic = async () => {
    setSaving(true);
    try {
      setExplorer(await saveExplorer(explorer));
      Alert.alert('Explorer saved', 'Chain checks will use this explorer. Your Electrum server stays the same.');
    } catch (error) {
      Alert.alert('Explorer not saved', error instanceof Error ? error.message : 'Unable to save explorer.');
    } finally {
      setSaving(false);
    }
  };
  const save = async () => {
    setSaving(true);
    try {
      await setHomeReference(url);
      Alert.alert(
        'Chain reference saved',
        'This optional Knots reference is linked to your selected Electrum server. Tap the chain indicator to retry verification.',
      );
    } catch (error) {
      Alert.alert('Reference not saved', error instanceof Error ? error.message : 'Unable to save reference.');
    } finally {
      setSaving(false);
    }
  };
  return (
    <SettingsSection title="Chain Freshness Checks">
      <View style={settingsCardContent}>
        <SettingsFootnote>
          XBT block explorer · Checks run on opening and hourly while active. Only public block data is requested. Wallet addresses are
          never sent.
        </SettingsFootnote>
        <TextInput
          testID="ChainExplorerURL"
          accessibilityLabel="XBT block explorer URL"
          value={explorer}
          onChangeText={setExplorer}
          editable={ready && !saving}
          keyboardType="url"
          autoCorrect={false}
          autoCapitalize="none"
          style={[styles.input, { color: colors.foregroundColor, borderColor: colors.formBorder }]}
        />
        <SettingsFootnote>
          Enter a compatible HTTPS mempool explorer or choose a preset. Clear and save to restore Lazarus.
        </SettingsFootnote>
        <View style={styles.presets}>
          <Button title="Lazarus" testID="UseLazarus" disabled={!ready || saving} onPress={() => setExplorer(LAZARUS)} />
          <Button title="Kilombino" testID="UseKilombino" disabled={!ready || saving} onPress={() => setExplorer(KILOMBINO)} />
        </View>
        <Button title="Save explorer" testID="SaveChainExplorer" disabled={!ready || saving} onPress={savePublic} />
        <SettingsFootnote>Optional Knots reference</SettingsFootnote>
        <TextInput
          testID="KnotsReferenceURL"
          accessibilityLabel="Optional read-only Knots HTTPS reference"
          placeholder="Optional Knots HTTPS reference URL"
          placeholderTextColor="#81868e"
          value={url}
          onChangeText={setUrl}
          editable={!saving}
          keyboardType="url"
          autoCorrect={false}
          autoCapitalize="none"
          style={[styles.input, { color: colors.foregroundColor, borderColor: colors.formBorder }]}
        />
        <SettingsFootnote>
          Optional: your own metadata-only endpoint, not a Knots RPC URL. No RPC passwords belong in this app. Being away from home does not
          block your receiving address. Clear the field to remove the optional reference.
        </SettingsFootnote>
        <Button title="Save chain reference" testID="SaveKnotsReference" disabled={saving} onPress={save} />
      </View>
    </SettingsSection>
  );
}

const styles = StyleSheet.create({
  presets: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-evenly',
    gap: 8,
  },
  input: { borderWidth: 1, borderRadius: 8, padding: 12 },
});
