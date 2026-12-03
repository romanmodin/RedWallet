import React, { useRef, useState } from 'react';
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { validLightningChannelOpenSats } from '../blue_modules/lightning-amounts';

export type SetupOptions = {
  defaultPeer: string;
  defaultTower: string;
  peer: string;
  tower: string;
  limit: string;
  pending: boolean;
};
type Choices = Pick<SetupOptions, 'peer' | 'tower' | 'limit'>;
const labels: Record<keyof Choices, string> = {
  peer: 'Starting node',
  limit: 'Channel opening limit',
  tower: 'Watchtower',
};

function parseLimit(xbt: string) {
  if (!/^(0|1)(\.\d{1,8})?$/.test(xbt)) return '';
  const [whole, fraction = ''] = xbt.split('.');
  return String(Number(whole) * 100000000 + Number(fraction.padEnd(8, '0')));
}

export default function XBTLightningFirstSetup({
  options,
  onClose,
  onContinue,
}: {
  options: SetupOptions;
  onClose: () => void;
  onContinue: (choice: Choices) => Promise<void>;
}) {
  const insets = useSafeAreaInsets();
  const [custom, setCustom] = useState(false);
  const [field, setField] = useState<keyof Choices>();
  const [peer, setPeer] = useState(options.peer || options.defaultPeer);
  const [tower, setTower] = useState(options.tower || options.defaultTower);
  const [limit, setLimit] = useState((Number(options.limit) / 100000000).toFixed(8).replace(/0+$/, '').replace(/\.$/, ''));
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState('');
  const values = { peer, tower, limit };
  const setters = { peer: setPeer, tower: setTower, limit: setLimit };
  const submit = async () => {
    if (submitting.current) return;
    const sats = parseLimit(limit.trim().replace(',', '.'));
    if (!validLightningChannelOpenSats(sats)) {
      setError('Enter an opening limit between 1 sat and 1 XBT.');
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      await onContinue({ peer: peer.trim(), tower: tower.trim(), limit: sats });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Setup could not finish. Try again.');
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  const summary = {
    peer: peer === options.defaultPeer ? 'Kilombino' : peer,
    tower: tower === options.defaultTower ? 'Kilombino’s watchtower' : tower,
    limit: limit + ' XBT',
  };
  return (
    <Modal presentationStyle="fullScreen" onRequestClose={() => !busy && onClose()}>
      <KeyboardAvoidingView behavior="padding" style={s.root}>
        <LinearGradient colors={['#B41F38', '#690B24']} style={[s.header, { paddingTop: insets.top + 8 }]}>
          <View style={s.nav}>
            <Pressable
              accessibilityLabel="Back to Lightning settings"
              accessibilityRole="button"
              disabled={busy}
              onPress={onClose}
              style={s.back}
            >
              <Text style={s.white}>‹</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="More Lightning settings and recovery"
              disabled={busy}
              onPress={onClose}
              style={s.back}
            >
              <Text style={s.dots}>•••</Text>
            </Pressable>
          </View>
          <Text accessibilityRole="header" style={s.title}>
            Set up Lightning
          </Text>
          <View style={s.modes}>
            {['Easy', 'Custom'].map((mode, i) => {
              const selected = custom === Boolean(i);
              return (
                <Pressable
                  key={mode}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  disabled={busy}
                  onPress={() => {
                    setCustom(Boolean(i));
                    setField(undefined);
                  }}
                  style={[s.mode, selected && s.selected]}
                >
                  <Text style={[s.modeText, selected && s.selectedText]}>{mode}</Text>
                </Pressable>
              );
            })}
          </View>
        </LinearGradient>
        <View style={[s.sheet, { paddingBottom: Math.max(16, insets.bottom) }]}>
          <ScrollView keyboardShouldPersistTaps="handled">
            <Text accessibilityRole="header" style={s.heading}>
              Channel setup
            </Text>
            {(['peer', 'limit', 'tower'] as const).map(key => (
              <View key={key} style={s.row}>
                <Pressable accessibilityRole="button" accessibilityLabel={labels[key]} disabled={busy} onPress={() => setField(key)}>
                  <Text style={s.label}>{labels[key]}</Text>
                  {!(custom || field === key) && (
                    <View style={s.summary}>
                      <Text numberOfLines={2} style={s.value}>
                        {summary[key]}
                      </Text>
                      <Text style={s.label}>›</Text>
                    </View>
                  )}
                </Pressable>
                {(custom || field === key) && (
                  <TextInput
                    style={s.value}
                    value={values[key]}
                    editable={!busy}
                    accessibilityLabel={labels[key] + (key === 'limit' ? ' in XBT' : ' address')}
                    onChangeText={setters[key]}
                    keyboardType={key === 'limit' ? 'decimal-pad' : 'url'}
                    autoCorrect={false}
                    autoCapitalize="none"
                    placeholder={key === 'limit' ? 'Limit in XBT' : 'pubkey@host:port'}
                  />
                )}
              </View>
            ))}
            <Text style={s.hint}>Tap any setting to change it.</Text>
            {error ? (
              <Text accessibilityRole="alert" style={s.error}>
                {error}
              </Text>
            ) : null}
          </ScrollView>
          <Pressable accessibilityRole="button" disabled={busy} onPress={submit} style={s.continue}>
            <Text style={s.selectedText}>{busy ? 'Setting up…' : 'Continue'}</Text>
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}
const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#690B24' },
  header: { paddingHorizontal: 16, paddingBottom: 24 },
  nav: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  dots: { fontSize: 17, color: '#fff' },
  back: {
    borderRadius: 24,
    backgroundColor: '#BA2038',
    alignItems: 'center',
    minHeight: 44,
    minWidth: 44,
    alignSelf: 'flex-start',
    justifyContent: 'center',
  },
  white: { color: '#fff', fontSize: 35 },
  title: {
    fontSize: 34,
    fontWeight: '800',
    color: '#fff',
    marginTop: 18,
    marginBottom: 16,
  },
  modes: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  mode: {
    flex: 1,
    minHeight: 46,
    borderRadius: 30,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#9B5A60',
  },
  selected: { minHeight: 50, backgroundColor: '#FAD7DF' },
  modeText: { fontSize: 19, fontWeight: '700', color: '#fff' },
  selectedText: { fontSize: 20, fontWeight: '700', color: '#780C24' },
  sheet: {
    flex: 1,
    backgroundColor: '#fff',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 16,
  },
  heading: {
    fontSize: 24,
    fontWeight: '800',
    color: '#321820',
    marginVertical: 22,
  },
  row: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#D8CDD1',
    paddingVertical: 12,
  },
  label: { fontSize: 15, color: '#61565A' },
  summary: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  value: {
    flexGrow: 1,
    flexShrink: 1,
    fontSize: 19,
    color: '#321820',
    fontWeight: '600',
    paddingVertical: 4,
  },
  hint: { color: '#61565A', marginVertical: 12 },
  error: { color: '#950B2C', marginVertical: 8 },
  continue: {
    backgroundColor: '#FAD7DF',
    borderRadius: 32,
    minHeight: 50,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 8,
  },
});
