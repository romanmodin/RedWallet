import { NativeModules, Platform } from 'react-native';

const isPhone = Platform.OS === 'ios' && Platform.constants.interfaceIdiom === 'phone';
const capabilities = NativeModules.RedWalletSeparationHTTP;
const internalKeystone = capabilities?.internalKeystone;
const publicProtectedKeystone =
  internalKeystone === false && capabilities?.keystoneOneSend === true && capabilities?.publicProtectedKeystone === true;

// Only a recognized native iPhone build may offer an explicitly unprotected, single standard-signature request.
export const STANDARD_HARDWARE_ONE_SEND_ENABLED =
  isPhone && (NativeModules.RedWalletSeparationHTTP?.keystoneOneSend === true || internalKeystone === true);
export const STANDARD_HARDWARE_RELEASE_ENABLED = isPhone && (internalKeystone === true || publicProtectedKeystone);
