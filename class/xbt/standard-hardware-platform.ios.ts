import { NativeModules, Platform } from 'react-native';

const isPhone = Platform.OS === 'ios' && Platform.constants.interfaceIdiom === 'phone';
const internalKeystone = NativeModules.RedWalletSeparationHTTP?.internalKeystone;

// Only a recognized native iPhone build may offer an explicitly unprotected, single standard-signature request.
export const STANDARD_HARDWARE_ONE_SEND_ENABLED =
  isPhone && (NativeModules.RedWalletSeparationHTTP?.keystoneOneSend === true || internalKeystone === true);
export const STANDARD_HARDWARE_RELEASE_ENABLED = isPhone && internalKeystone === true;
