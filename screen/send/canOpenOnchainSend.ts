import { TWallet } from '../../class/wallets/types';
import { WatchOnlyWallet } from '../../class/wallets/watch-only-wallet';
import { Chain } from '../../models/bitcoinUnits';

export function canOpenOnchainSend(wallet: TWallet) {
  return wallet.chain === Chain.ONCHAIN && (wallet.allowSend() || (wallet instanceof WatchOnlyWallet && wallet.canUseStandardSignerOnce()));
}
