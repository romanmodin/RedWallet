import { NativeModules, Platform } from 'react-native';

// Android has its own native capability. No iOS distribution flags or JS preferences grant access.
const transport = NativeModules.RedWalletSeparationHTTP;
export const STANDARD_HARDWARE_RELEASE_ENABLED =
  Platform.OS === 'android' &&
  transport?.androidQualification === true &&
  typeof transport.get === 'function' &&
  typeof transport.cancel === 'function';
export const STANDARD_HARDWARE_ONE_SEND_ENABLED = STANDARD_HARDWARE_RELEASE_ENABLED;
