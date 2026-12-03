// Standalone simulator bundle. The distribution entry point never imports this module.
import 'react-native-get-random-values';
import '../../../shim';
import React, { useEffect, useState } from 'react';
import { AppRegistry, Settings, Text, View } from 'react-native';
import { runForegroundRound, installLoopbackRelay } from './foreground-round';

async function run(show: (value: string) => void) {
  const poolId = Settings.get('KilojoinTestPool');
  const port = Number(Settings.get('KilojoinTestPort'));
  if (typeof poolId !== 'string' || !/^[a-f0-9]{32}$/.test(poolId) || !Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('Missing simulator relay');
  installLoopbackRelay(port);
  await runForegroundRound(poolId, show);
}
function Fixture() {
  const [status, show] = useState('starting');
  useEffect(() => {
    run(show).catch(error => show('failed ' + error.message));
  }, []);
  return (
    <View>
      <Text testID="KilojoinForegroundResult">{status}</Text>
    </View>
  );
}
AppRegistry.registerComponent('BlueWallet', () => Fixture);
