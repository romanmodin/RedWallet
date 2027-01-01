import { verifyPublicExclusiveSeparation, verifyPublicFundingSeparation } from '../xbt/separation-service';
import * as BlueElectrum from '../../blue_modules/BlueElectrum';
import { UnknownBroadcastOutcome } from '../btc/broadcast-error';
import {
  assertStandardHardwareReleased,
  STANDARD_HARDWARE_ONE_SEND_ENABLED,
  STANDARD_HARDWARE_RELEASE_ENABLED,
  FundingInput,
  FundingProof,
  UnsupportedFundingSignatures,
  verifyStandardHardwareFunding,
  assertStandardHardwareResult,
  combineStandardHardwareResult,
  requestFundingInputs,
} from '../xbt/standard-hardware';
import BIP32Factory from 'bip32';
import * as bitcoin from 'bitcoinjs-lib';
import ecc from '../../blue_modules/noble_ecc';
import { AbstractWallet } from './abstract-wallet';
import { HDLegacyP2PKHWallet } from './hd-legacy-p2pkh-wallet';
import { HDSegwitBech32Wallet } from './hd-segwit-bech32-wallet';
import { HDSegwitP2SHWallet } from './hd-segwit-p2sh-wallet';
import { LegacyWallet } from './legacy-wallet';
import { CreateTransactionTarget, CreateTransactionUtxo, THDWalletForWatchOnly } from './types';
import { HDTaprootWallet } from './hd-taproot-wallet';
import { XbtTaprootWallet } from './xbt-taproot-wallet';
import { assertSignedUnifiedTaprootTransactionMatchesPsbt, finalizeUnifiedTaprootInput } from '../xbt/unified-taproot-psbt';
import { XbtSegwitBech32Wallet } from './xbt-segwit-bech32-wallet';
import { assertSignedUnifiedTransactionMatchesPsbt, finalizeUnifiedP2wpkhInput, SIGHASH_ALL_UNIFIED } from '../xbt/unified-psbt';

const bip32 = BIP32Factory(ecc);
type SigningRequest = {
  encoded: string;
  approvedHex?: string;
  mode: 'unified' | 'standard' | 'standard-once';
};
const pendingSigningRequests = new WeakMap<WatchOnlyWallet, SigningRequest>();
const standardBroadcastsInFlight = new WeakSet<WatchOnlyWallet>();
const proofGeneration = new WeakMap<WatchOnlyWallet, object>();
const hardwareSettingsRevision = new WeakMap<WatchOnlyWallet, object>();
const standardFunding = new WeakMap<WatchOnlyWallet, FundingProof>();

// A transport caller cannot authorize a skipped replay check with a bare boolean.
export function assertReviewedOneSend(wallet: WatchOnlyWallet | undefined, request: bitcoin.Psbt, hex: string): void {
  if (
    !wallet ||
    !standardBroadcastsInFlight.has(wallet) ||
    !wallet.canUseStandardSignerOnce() ||
    !wallet.replayCheckSkippedFor(request) ||
    pendingSigningRequests.get(wallet)?.approvedHex !== hex
  ) {
    throw new Error('Signing request changed; review this one-send exception again');
  }
}

export class WatchOnlyWallet extends LegacyWallet {
  static readonly type = 'watchOnly';
  static readonly typeReadable = 'Watch-only';
  // @ts-ignore: override
  public readonly type = WatchOnlyWallet.type;
  // @ts-ignore: override
  public readonly typeReadable = WatchOnlyWallet.typeReadable;
  public isWatchOnlyWarningVisible = true;

  public _hdWalletInstance?: THDWalletForWatchOnly;
  use_with_hardware_wallet = false;
  xbt_network = false;
  xbt_signer_enabled = false;
  masterFingerprint: number = 0;
  xbt_hardware_signing_mode: 'unified' | 'standard' = 'unified';

  getHardwareSigningMode() {
    return this.xbt_hardware_signing_mode === 'standard' ? 'standard' : 'unified';
  }

  isStandardHardwareSigningUnavailable() {
    return this.type === WatchOnlyWallet.type && this.getHardwareSigningMode() === 'standard' && !STANDARD_HARDWARE_RELEASE_ENABLED;
  }

  canUseStandardSignerOnce() {
    return (
      (STANDARD_HARDWARE_ONE_SEND_ENABLED || STANDARD_HARDWARE_RELEASE_ENABLED) &&
      this.type === WatchOnlyWallet.type &&
      this.xbt_network === true &&
      this._hdWalletInstance instanceof XbtSegwitBech32Wallet &&
      this.isXbtSigningCompatible() &&
      this.hasMasterFingerprint()
    );
  }

  setHardwareSigningMode(mode: 'unified' | 'standard') {
    if (mode === 'standard') assertStandardHardwareReleased();
    if (mode !== 'unified' && mode !== 'standard') throw new Error('Unknown signing mode');
    if (mode === 'standard' && (this.type !== WatchOnlyWallet.type || !(this._hdWalletInstance instanceof XbtSegwitBech32Wallet)))
      throw new Error('Standard XBT hardware signing currently requires Native SegWit');
    this.xbt_hardware_signing_mode = mode;
    this.hardwareSettingsChanged();
  }

  // Opaque, in-memory identity also detects a change away and back while a dialog is open.
  getHardwareSettingsRevision() {
    return hardwareSettingsRevision.get(this);
  }

  private hardwareSettingsChanged() {
    hardwareSettingsRevision.set(this, {});
    proofGeneration.set(this, {});
    standardFunding.delete(this);
    pendingSigningRequests.delete(this);
  }

  getProtectedHardwareSigningMode(): 'unified' | 'standard' {
    return this.getHardwareSigningMode() === 'standard' && !this.isStandardHardwareSigningUnavailable() ? 'standard' : 'unified';
  }

  async enableProtectedHardwareSigning(expectedMode: 'unified' | 'standard', save: () => Promise<void>) {
    if (this.type !== WatchOnlyWallet.type || !this.isXbtSigningCompatible())
      throw new Error('An XBT-compatible hardware account is required');
    if (expectedMode !== this.getProtectedHardwareSigningMode()) throw new Error('Signing mode changed; review again');
    const previous = {
      xbt_hardware_signing_mode: this.xbt_hardware_signing_mode,
      xbt_signer_enabled: this.xbt_signer_enabled,
      xbt_network: this.xbt_network,
      use_with_hardware_wallet: this.use_with_hardware_wallet,
    };
    let revision: object | undefined;
    try {
      this.setHardwareSigningMode(expectedMode);
      this.setUseWithHardwareWalletEnabled(true);
      revision = hardwareSettingsRevision.get(this);
      await save();
    } catch (error) {
      // A later settings change takes precedence over a failed earlier save.
      if (!revision || revision === hardwareSettingsRevision.get(this)) {
        Object.assign(this, previous);
        this.hardwareSettingsChanged();
        this.init();
      }
      throw error;
    }
    const assertEnrollmentCurrent = () => {
      if (revision !== hardwareSettingsRevision.get(this)) throw new Error('Signing mode changed; review again');
    };
    assertEnrollmentCurrent();
    return assertEnrollmentCurrent;
  }

  async prepareStandardHardwareSigning(inputs: FundingInput[]) {
    const generation = {};
    proofGeneration.set(this, generation);
    standardFunding.delete(this);
    pendingSigningRequests.delete(this);
    if (this.getHardwareSigningMode() !== 'standard') return;
    const proof = await this.verifySigningInputs(inputs, generation);
    if (proofGeneration.get(this) !== generation) throw new Error('Signing mode changed; review again');
    standardFunding.set(this, proof);
  }

  private async verifySigningInputs(inputs: FundingInput[], generation: object, assertActive?: () => void, skipReplayCheck = false) {
    this.assertStandardSendAllowed(skipReplayCheck);
    const assertCurrent = () => {
      assertActive?.();
      if (proofGeneration.get(this) !== generation) throw new Error('Signing mode changed; review again');
      this.assertStandardSendAllowed(skipReplayCheck);
    };
    assertCurrent();
    const proof = await verifyStandardHardwareFunding(
      inputs,
      {
        assertCurrent,
        raw: ids => {
          assertActive?.();
          return BlueElectrum.multiGetTransactionByTxid(ids, false);
        },
        history: addresses => {
          assertActive?.();
          return BlueElectrum.multiGetHistoryByAddress(addresses);
        },
        tip: () => {
          assertActive?.();
          return BlueElectrum.getReportedBlockTip(true);
        },
        separation: skipReplayCheck ? undefined : parents => verifyPublicFundingSeparation(parents, assertCurrent),
        exclusive: skipReplayCheck
          ? undefined
          : (point, path, height) => verifyPublicExclusiveSeparation(point, path, height, assertCurrent),
      },
      skipReplayCheck,
    );
    assertCurrent();
    return proof;
  }

  private assertStandardSendAllowed(once: boolean) {
    if (once) {
      if (!STANDARD_HARDWARE_ONE_SEND_ENABLED) assertStandardHardwareReleased();
      if (!this.canUseStandardSignerOnce()) throw new Error('This XBT account cannot use standard signing for one send');
      return;
    }
    assertStandardHardwareReleased();
    if (this.getHardwareSigningMode() !== 'standard' || !this.allowSend()) throw new Error('Enable standard hardware signing first');
  }

  replayCheckSkippedFor(request?: bitcoin.Psbt | string) {
    const pending = pendingSigningRequests.get(this);
    return (
      !!request &&
      pending?.mode === 'standard-once' &&
      standardFunding.get(this)?.replayCheckSkipped === true &&
      pending.encoded === (typeof request === 'string' ? request : request.toBase64())
    );
  }

  cancelStandardSignerOnce(request?: bitcoin.Psbt | string) {
    const pending = pendingSigningRequests.get(this);
    if (pending?.mode !== 'standard-once' || (request && !this.replayCheckSkippedFor(request))) return;
    proofGeneration.set(this, {});
    pendingSigningRequests.delete(this);
    standardFunding.delete(this);
  }

  private requireStandardProof(request: bitcoin.Psbt, requireFresh = true, once = false, bind = false) {
    this.assertStandardSendAllowed(once);
    const proof = standardFunding.get(this);
    if (
      !proof ||
      !!proof.replayCheckSkipped !== once ||
      (requireFresh && (Date.now() < proof.checkedAt || Date.now() - proof.checkedAt > 300000))
    )
      throw new Error('Protection unverified: refresh and review the selected coins again');
    const inputs = requestFundingInputs(request);
    const point = proof.exclusiveInput;
    if (point && !inputs.some(input => input.txid === point.txid && input.vout === point.vout))
      throw new Error('Protection unverified: the proven exclusive input is missing. Review the selected coins again.');
    inputs.forEach(input => {
      const raw = proof.parents[input.txid];
      if (!raw) throw new Error('Protection unverified for selected coin');
      const output = bitcoin.Transaction.fromHex(raw).outs[input.vout];
      if (!output || output.value !== BigInt(input.value) || bitcoin.address.fromOutputScript(output.script) !== input.address)
        throw new Error('Protection proof does not match selected coin');
    });
    const digest = Buffer.from(bitcoin.crypto.hash256(request.data.globalMap.unsignedTx.toBuffer())).toString('hex');
    if (proof.unsignedTransactionDigest !== digest) {
      if (!bind || proof.unsignedTransactionDigest !== undefined)
        throw new Error('Protection proof does not match the reviewed unsigned transaction');
      proof.unsignedTransactionDigest = digest;
    }
    return proof;
  }

  /**
   * @inheritDoc
   */
  setSecret(secret: string): this {
    proofGeneration.set(this, {});
    standardFunding.delete(this);
    pendingSigningRequests.delete(this);
    if (
      secret.trim().startsWith('tr(') &&
      !/^tr\(\[[0-9a-fA-F]{8}(?:\/\d+['h]?)*\](?:xpub|zpub)[1-9A-HJ-NP-Za-km-z]+(?:\/(?:[01]|<0;1>)\/\*)?\)?(?:#[a-z0-9]{8})?$/.test(
        secret.trim(),
      )
    ) {
      throw new Error('Only single-key Taproot account descriptors are supported');
    }
    return super.setSecret(secret);
  }

  getLastTxFetch() {
    if (this._hdWalletInstance) return this._hdWalletInstance.getLastTxFetch();
    return super.getLastTxFetch();
  }

  timeToRefreshTransaction() {
    if (this._hdWalletInstance) return this._hdWalletInstance.timeToRefreshTransaction();
    return super.timeToRefreshTransaction();
  }

  timeToRefreshBalance() {
    if (this._hdWalletInstance) return this._hdWalletInstance.timeToRefreshBalance();
    return super.timeToRefreshBalance();
  }

  allowSend() {
    return (
      this.useWithHardwareWalletEnabled() &&
      !this.isStandardHardwareSigningUnavailable() &&
      (this.getHardwareSigningMode() !== 'standard' || this._hdWalletInstance instanceof XbtSegwitBech32Wallet) &&
      (this._hdWalletInstance instanceof XbtSegwitBech32Wallet || this._hdWalletInstance instanceof XbtTaprootWallet)
    );
  }

  allowRBF() {
    return this.getHardwareSigningMode() === 'unified' && this.allowSend() && this._hdWalletInstance instanceof XbtTaprootWallet;
  }

  allowSignVerifyMessage() {
    return false;
  }

  getAddress() {
    if (this.isAddressValid(this.secret)) return this.secret; // handling case when there is an XPUB there
    if (this._hdWalletInstance) throw new Error('Should not be used in watch-only HD wallets');
    throw new Error('Not initialized');
  }

  valid() {
    if (this.secret.startsWith('xpub') || this.secret.startsWith('ypub') || this.secret.startsWith('zpub')) return this.isXpubValid();

    try {
      bitcoin.address.toOutputScript(this.getAddress());
      return true;
    } catch (_) {
      return false;
    }
  }

  /**
   * this method creates appropriate HD wallet class, depending on whether we have xpub, ypub or zpub
   * as a property of `this`, and in case such property exists - it recreates it and copies data from old one.
   * this is needed after serialization/save/load/deserialization procedure.
   */
  init() {
    let hdWalletInstance: THDWalletForWatchOnly;

    // Check script type first (most reliable - parsed from descriptor)
    if (this.segwitType === 'p2tr') {
      hdWalletInstance = new HDTaprootWallet();
    } else if (this.segwitType === 'p2wpkh') {
      hdWalletInstance = new HDSegwitBech32Wallet();
    } else if (this.segwitType === 'p2sh(p2wpkh)') {
      hdWalletInstance = new HDSegwitP2SHWallet();
    } else if (this.segwitType === 'p2pkh') {
      hdWalletInstance = new HDLegacyP2PKHWallet();
    }
    // Fallback to path-based detection (for bare [fingerprint/path]xpub without descriptor wrapper)
    else if (this._derivationPath?.startsWith("m/86'")) {
      // if path is explicit taproot path - its definately BIP86
      hdWalletInstance = new HDTaprootWallet();
    } else if (this._derivationPath?.startsWith("m/84'")) {
      hdWalletInstance = new HDSegwitBech32Wallet();
    } else if (this._derivationPath?.startsWith("m/49'")) {
      hdWalletInstance = new HDSegwitP2SHWallet();
    }
    // Final fallback to xpub prefix (legacy behavior for bare xpub/ypub/zpub)
    else if (this.secret.startsWith('xpub')) {
      hdWalletInstance = new HDLegacyP2PKHWallet();
    } else if (this.secret.startsWith('ypub')) hdWalletInstance = new HDSegwitP2SHWallet();
    else if (this.secret.startsWith('zpub')) hdWalletInstance = new HDSegwitBech32Wallet();
    else return this;
    if (this.xbt_network) {
      if (hdWalletInstance instanceof HDTaprootWallet) hdWalletInstance = new XbtTaprootWallet();
      else if (hdWalletInstance instanceof HDSegwitBech32Wallet) hdWalletInstance = new XbtSegwitBech32Wallet();
      else throw new Error('XBT watch-only signing requires a BIP84 or BIP86 account');
    }
    hdWalletInstance._xpub = this.secret;

    // if derivation path recovered from JSON file it should be moved to hdWalletInstance
    if (this._derivationPath) {
      hdWalletInstance._derivationPath = this._derivationPath;
    }

    if (this._hdWalletInstance) {
      // now, porting all properties from old object to new one
      for (const k of Object.keys(this._hdWalletInstance)) {
        if (k === 'type' || k === 'typeReadable') continue;
        // @ts-ignore: JS magic here
        hdWalletInstance[k] = this._hdWalletInstance[k];
      }

      // deleting properties that cant survive serialization/deserialization:
      delete hdWalletInstance._node1;
      delete hdWalletInstance._node0;
    }
    this._hdWalletInstance = hdWalletInstance;

    return this;
  }

  prepareForSerialization() {
    if (this._hdWalletInstance) {
      delete this._hdWalletInstance._node0;
      delete this._hdWalletInstance._node1;
      delete this._hdWalletInstance._bip47_instance;
    }
  }

  getBalance() {
    if (this._hdWalletInstance) return this._hdWalletInstance.getBalance();
    return super.getBalance();
  }

  getTransactions() {
    if (this._hdWalletInstance) return this._hdWalletInstance.getTransactions();
    return super.getTransactions();
  }

  getDerivedUtxoFromOurTransaction(returnSpentUtxoAsWell = false) {
    // The single-address implementation calls getAddress(), which HD accounts reject.
    if (this._hdWalletInstance) return this._hdWalletInstance.getDerivedUtxoFromOurTransaction(returnSpentUtxoAsWell);
    return super.getDerivedUtxoFromOurTransaction(returnSpentUtxoAsWell);
  }

  async fetchBalance() {
    if (this.secret.startsWith('xpub') || this.secret.startsWith('ypub') || this.secret.startsWith('zpub')) {
      if (!this._hdWalletInstance) this.init();
      if (!this._hdWalletInstance) throw new Error('Internal error: _hdWalletInstance is not initialized');
      return this._hdWalletInstance.fetchBalance();
    } else {
      // return LegacyWallet.prototype.fetchBalance.call(this);
      return super.fetchBalance();
    }
  }

  async fetchTransactions() {
    if (this.secret.startsWith('xpub') || this.secret.startsWith('ypub') || this.secret.startsWith('zpub')) {
      if (!this._hdWalletInstance) this.init();
      if (!this._hdWalletInstance) throw new Error('Internal error: _hdWalletInstance is not initialized');
      return this._hdWalletInstance.fetchTransactions();
    } else {
      // return LegacyWallet.prototype.fetchBalance.call(this);
      return super.fetchTransactions();
    }
  }

  async getAddressAsync(): Promise<string> {
    if (this.isAddressValid(this.secret)) return new Promise(resolve => resolve(this.secret));
    if (this._hdWalletInstance) return this._hdWalletInstance.getAddressAsync();
    throw new Error('Not initialized');
  }

  _getExternalAddressByIndex(index: number) {
    if (this._hdWalletInstance) return this._hdWalletInstance._getExternalAddressByIndex(index);
    throw new Error('Not initialized');
  }

  _getInternalAddressByIndex(index: number) {
    if (this._hdWalletInstance) return this._hdWalletInstance._getInternalAddressByIndex(index);
    throw new Error('Not initialized');
  }

  getNextFreeAddressIndex() {
    if (this._hdWalletInstance) return this._hdWalletInstance.next_free_address_index;
    throw new Error('Not initialized');
  }

  getNextFreeChangeAddressIndex() {
    if (this._hdWalletInstance) return this._hdWalletInstance.next_free_change_address_index;
    throw new Error('Not initialized');
  }

  async getChangeAddressAsync() {
    if (this._hdWalletInstance) return this._hdWalletInstance.getChangeAddressAsync();
    throw new Error('Not initialized');
  }

  async fetchUtxo() {
    if (this._hdWalletInstance) return this._hdWalletInstance.fetchUtxo();
    // Single-address watch-only uses LegacyWallet UTXO + derivation from txs (no HD instance).
    return super.fetchUtxo();
  }

  getUtxo(...args: Parameters<THDWalletForWatchOnly['getUtxo']>) {
    if (this._hdWalletInstance) return this._hdWalletInstance.getUtxo(...args);
    return super.getUtxo(...args);
  }

  combinePsbt(..._args: Parameters<THDWalletForWatchOnly['combinePsbt']>): ReturnType<THDWalletForWatchOnly['combinePsbt']> {
    const pending = pendingSigningRequests.get(this);
    if (pending) delete pending.approvedHex;
    if (pending?.mode !== 'standard-once' && !this.allowSend()) throw new Error('Enable an XBT-compatible external signer first');
    const [one, two] = _args;
    const expected = typeof one === 'string' ? bitcoin.Psbt.fromBase64(one) : one.clone();
    if (!pending || pending.encoded !== expected.toBase64()) throw new Error('PSBT does not match the current reviewed signing request');
    if (pending.mode !== 'unified') {
      this.requireStandardProof(expected, false, pending.mode === 'standard-once');
      const signed = typeof two === 'string' ? bitcoin.Psbt.fromBase64(two) : two.clone();
      const tx = combineStandardHardwareResult(expected, signed);
      pending.approvedHex = tx.toHex();
      return tx;
    }
    if (!this.allowSend() || this.getHardwareSigningMode() !== 'unified') throw new Error('Enable an XBT-compatible external signer first');
    if (expected.data.inputs.some(input => input.sighashType !== SIGHASH_ALL_UNIFIED)) {
      throw new Error('Reviewed PSBT does not declare XBT Unified Sighash on every input');
    }
    const signed = typeof two === 'string' ? bitcoin.Psbt.fromBase64(two) : two.clone();
    const taproot = this._hdWalletInstance instanceof XbtTaprootWallet;
    if (
      taproot &&
      signed.data.inputs.some(
        input =>
          input.tapLeafScript?.length ||
          input.tapScriptSig?.length ||
          input.tapMerkleRoot ||
          input.redeemScript ||
          input.witnessScript ||
          input.partialSig?.length ||
          input.finalScriptSig ||
          (input.sighashType !== undefined && input.sighashType !== SIGHASH_ALL_UNIFIED),
      )
    ) {
      throw new Error('Only BIP86 Unified Taproot key-path signatures are supported');
    }
    const combined = expected.clone().combine(signed);
    combined.data.inputs.forEach((input, index) => {
      if (!input.finalScriptWitness) {
        if (taproot) {
          finalizeUnifiedTaprootInput(combined, index, (key, digest, signature) => ecc.verifySchnorr!(digest, key, signature));
          return;
        }
        const publicKey = input.partialSig?.[0]?.pubkey;
        if (!publicKey) throw new Error('External signer did not sign every input');
        finalizeUnifiedP2wpkhInput(combined, index, publicKey, (key, digest, signature) => ecc.verify(digest, key, signature));
      }
    });
    const transaction = combined.extractTransaction();
    if (taproot) {
      assertSignedUnifiedTaprootTransactionMatchesPsbt(transaction.toHex(), expected, (key, digest, signature) =>
        ecc.verifySchnorr!(digest, key, signature),
      );
    } else {
      assertSignedUnifiedTransactionMatchesPsbt(transaction.toHex(), expected, (key, digest, signature) =>
        ecc.verify(digest, key, signature),
      );
    }
    pending.approvedHex = transaction.toHex();
    return transaction;
  }

  async broadcastTx(hex: string): Promise<boolean> {
    const pending = pendingSigningRequests.get(this);
    if (!pending || !pending.approvedHex || pending.approvedHex !== hex)
      throw new Error('External transaction must match the verified signing request');
    if (pending.mode !== 'unified') {
      if (standardBroadcastsInFlight.has(this)) throw new Error('This transaction is already being submitted');
      standardBroadcastsInFlight.add(this);
      const once = pending.mode === 'standard-once';
      try {
        const request = bitcoin.Psbt.fromBase64(pending.encoded);
        const proof = this.requireStandardProof(request, false, once);
        const tx = assertStandardHardwareResult(hex, request);
        const assertCurrent = () => {
          if (pendingSigningRequests.get(this) !== pending || pending.approvedHex !== hex)
            throw new Error('Signing request changed during protection verification');
          this.assertStandardSendAllowed(once);
        };
        const result = proof.exclusiveAncestry
          ? await BlueElectrum.broadcastStandardHardware(
              hex,
              request,
              assertCurrent,
              once,
              once ? this : undefined,
              proof.exclusiveAncestry,
            )
          : await BlueElectrum.broadcastStandardHardware(hex, request, assertCurrent, once, once ? this : undefined);
        if (result !== tx.getId()) throw new Error('Unexpected XBT broadcast response');
        if (pendingSigningRequests.get(this) === pending) delete pending.approvedHex;
        return true;
      } catch (error) {
        if (error instanceof UnknownBroadcastOutcome && pendingSigningRequests.get(this) === pending) {
          // A submitted request may be on-chain even though its socket failed.
          // Discard the exact approval; never submit or re-combine it again.
          pendingSigningRequests.delete(this);
          standardFunding.delete(this);
        }
        throw error;
      } finally {
        standardBroadcastsInFlight.delete(this);
        if (once && pendingSigningRequests.get(this) === pending) this.cancelStandardSignerOnce();
      }
    }
    if (!this.allowSend() || this.getHardwareSigningMode() !== 'unified' || !this._hdWalletInstance)
      throw new Error('Enable an XBT-compatible external signer first');
    return this._hdWalletInstance.broadcastTx(hex);
  }

  /**
   * signature of this method is the same ad BIP84 createTransaction, BUT this method should be used to create
   * unsinged PSBT to be used with HW wallet (or other external signer)
   */
  createTransaction(
    ..._args: Parameters<THDWalletForWatchOnly['createTransaction']>
  ): ReturnType<THDWalletForWatchOnly['createTransaction']> {
    proofGeneration.set(this, {});
    pendingSigningRequests.delete(this);
    if (!this.allowSend() || !this._hdWalletInstance) throw new Error('Enable an XBT-compatible external signer first');
    const [utxos, targets, feeRate, changeAddress, sequence] = _args;
    const result = this._hdWalletInstance.createTransaction(
      utxos,
      targets,
      feeRate,
      changeAddress,
      sequence,
      true,
      this.getMasterFingerprint(),
    );
    if (this.getHardwareSigningMode() === 'standard') {
      const proof = this.requireStandardProof(result.psbt, true, false, true);
      result.psbt.txInputs.forEach((input, index) => {
        // Unsigned request only: never relabel a signature.
        result.psbt.data.inputs[index].sighashType = bitcoin.Transaction.SIGHASH_ALL;
        result.psbt.updateInput(index, {
          nonWitnessUtxo: Buffer.from(proof.parents[Buffer.from(input.hash).reverse().toString('hex')], 'hex'),
        });
      });
    }
    pendingSigningRequests.set(this, {
      encoded: result.psbt.toBase64(),
      mode: this.getHardwareSigningMode(),
    });
    return result;
  }

  /** Existing callers supply a specific input pool and never opt into reselection. */
  async createStandardHardwareTransaction(...args: Parameters<THDWalletForWatchOnly['createTransaction']>) {
    const [utxos, targets, feeRate, changeAddress, sequence] = args;
    return this.createStandardHardwareSend(utxos, targets, feeRate, changeAddress, sequence);
  }

  async createStandardHardwareSend(
    selected: CreateTransactionUtxo[] | null | undefined,
    targets: CreateTransactionTarget[],
    feeRate: number,
    changeAddress: string,
    sequence?: number,
    retry?: {
      skipReplayCheck?: boolean;
      isActive: () => boolean;
      reviewFee: (fee: number) => Promise<boolean>;
    },
  ) {
    const once = retry?.skipReplayCheck === true;
    pendingSigningRequests.delete(this);
    standardFunding.delete(this);
    const generation = {};
    proofGeneration.set(this, generation);
    this.assertStandardSendAllowed(once);
    const hd = this._hdWalletInstance;
    if (!hd) throw new Error('Missing signing account');

    const assertActive = () => {
      if (proofGeneration.get(this) !== generation || (retry && !retry.isActive())) throw new Error('Send request changed; review again');
    };
    const build = (coins: CreateTransactionUtxo[]) =>
      hd.createTransaction(coins, targets, feeRate, changeAddress, sequence, true, this.getMasterFingerprint());
    const pool = selected ?? this.getUtxo();
    const retryDeadline = performance.now() + 45_000;
    let result = build(pool);
    let verified: FundingProof;
    try {
      verified = await this.verifySigningInputs(requestFundingInputs(result.psbt), generation, assertActive, once);
    } catch (error) {
      if (
        once ||
        !(error instanceof UnsupportedFundingSignatures) ||
        selected != null ||
        !retry ||
        targets.some(t => t.value === undefined)
      )
        throw error;
      assertActive();
      if (performance.now() >= retryDeadline)
        throw new Error('Protection unverified: funding verification reached the time limit before another coin selection could be tried.');
      const alternatives = pool.filter(coin => !error.matches(coin) && !this.getUTXOMetadata(coin.txid, coin.vout).frozen);
      if (!alternatives.length)
        throw new Error(
          `Protection unverified: no other unfrozen coins were available to try after the funding signature check failed. ${error.message}`,
        );

      // One alternative only. Rebuild outputs and fee and verify every input before exporting.
      result = build(alternatives);
      const assertRetryActive = () => {
        assertActive();
        if (performance.now() >= retryDeadline) throw new Error('Coin selection timed out; review the payment again');
      };
      try {
        verified = await this.verifySigningInputs(requestFundingInputs(result.psbt), generation, assertRetryActive);
      } catch (retryError) {
        if (retryError instanceof UnsupportedFundingSignatures)
          throw new Error(`Protection unverified: both coin selections contained unsupported funding signatures. ${retryError.message}`);
        throw retryError;
      }
      assertRetryActive();
      if (!(await retry.reviewFee(result.fee))) throw new Error('Updated payment cancelled');
    }
    assertActive();
    if (selected == null && result.inputs.some(coin => this.getUTXOMetadata(coin.txid, coin.vout).frozen))
      throw new Error('A selected coin was frozen; review the payment again');
    standardFunding.set(this, verified);
    const proof = this.requireStandardProof(result.psbt, true, once, true);
    result.psbt.txInputs.forEach((input, index) => {
      result.psbt.data.inputs[index].sighashType = bitcoin.Transaction.SIGHASH_ALL;
      result.psbt.updateInput(index, {
        nonWitnessUtxo: Buffer.from(proof.parents[Buffer.from(input.hash).reverse().toString('hex')], 'hex'),
      });
    });
    pendingSigningRequests.set(this, {
      encoded: result.psbt.toBase64(),
      mode: once ? 'standard-once' : 'standard',
    });
    return result;
  }

  /** Staged BIP84 builder: fee-action UI remains disabled pending native/node qualification. */
  createAuthenticatedRBFTransaction(txid: string, feeRate: number) {
    if (this.getHardwareSigningMode() === 'standard') throw new Error('Compatibility mode replacement is not supported');
    proofGeneration.set(this, {});
    pendingSigningRequests.delete(this);
    if (!this.allowSend() || !(this._hdWalletInstance instanceof XbtSegwitBech32Wallet)) {
      throw new Error('Enable an XBT-compatible BIP84 external signer first');
    }
    const result = this._hdWalletInstance.createAuthenticatedRBFTransaction(txid, feeRate, true, this.getMasterFingerprint());
    pendingSigningRequests.set(this, {
      encoded: result.psbt.toBase64(),
      mode: 'unified',
    });
    return result;
  }

  createRBFTransaction(...args: Parameters<XbtTaprootWallet['createRBFTransaction']>) {
    if (this.getHardwareSigningMode() === 'standard') throw new Error('Compatibility mode replacement is not supported');
    proofGeneration.set(this, {});
    pendingSigningRequests.delete(this);
    if (!this.allowSend() || !(this._hdWalletInstance instanceof XbtTaprootWallet)) {
      throw new Error('Enable an XBT-compatible Taproot external signer first');
    }
    const result = this._hdWalletInstance.createRBFTransaction(args[0], args[1], args[2], true, this.getMasterFingerprint());
    pendingSigningRequests.set(this, {
      encoded: result.psbt.toBase64(),
      mode: 'unified',
    });
    return result;
  }

  getMasterFingerprint() {
    return this.masterFingerprint;
  }

  hasMasterFingerprint() {
    return Number.isInteger(this.masterFingerprint) && this.masterFingerprint > 0 && this.masterFingerprint <= 0xffffffff;
  }

  setMasterFingerprint(fingerprint: number) {
    proofGeneration.set(this, {});
    standardFunding.delete(this);
    pendingSigningRequests.delete(this);
    this.masterFingerprint = fingerprint;
  }

  matchesPublicAccount(other: WatchOnlyWallet) {
    const scriptType = this._hdWalletInstance?.segwitType;
    if (
      this.type !== other.type ||
      !scriptType ||
      scriptType !== other._hdWalletInstance?.segwitType ||
      this.getDerivationPath() !== other.getDerivationPath()
    ) {
      return false;
    }

    // A descriptor can encode the same BIP84/BIP86 account with xpub or zpub.
    const asXpub = (wallet: WatchOnlyWallet) => (wallet.secret.startsWith('zpub') ? wallet._zpubToXpub(wallet.secret) : wallet.secret);
    try {
      return asXpub(this) === asXpub(other);
    } catch {
      return false;
    }
  }

  getMasterFingerprintHex() {
    const fingerprint = Buffer.alloc(4);
    fingerprint.writeUInt32LE(this.masterFingerprint);
    return fingerprint.toString('hex');
  }

  isHd() {
    return this.secret.startsWith('xpub') || this.secret.startsWith('ypub') || this.secret.startsWith('zpub');
  }

  weOwnAddress(address: string) {
    if (this.isHd()) {
      if (this._hdWalletInstance) return this._hdWalletInstance.weOwnAddress(address);
      throw new Error('Not initialized');
    }

    if (address && address.startsWith('BC1')) address = address.toLowerCase();

    return this.getAddress() === address;
  }

  allowMasterFingerprint() {
    return this.getSecret().startsWith('zpub') || this.getSecret().startsWith('ypub') || this.getSecret().startsWith('xpub');
  }

  useWithHardwareWalletEnabled() {
    return this.xbt_signer_enabled === true && this.xbt_network === true;
  }

  setUseWithHardwareWalletEnabled(enabled: boolean) {
    if (enabled && this.isStandardHardwareSigningUnavailable()) assertStandardHardwareReleased();
    this.hardwareSettingsChanged();
    if (enabled && !this.isXbtSigningCompatible())
      throw new Error('XBT external signing requires a BIP84 Native SegWit or BIP86 Taproot account');
    if (enabled) this.xbt_network = true;
    this.xbt_signer_enabled = !!enabled;
    this.use_with_hardware_wallet = false; // Old BTC hardware flags never grant XBT signing permission.
    this.init();
  }

  isXbtSigningCompatible() {
    const purpose =
      this._hdWalletInstance instanceof HDTaprootWallet ? 86 : this._hdWalletInstance instanceof HDSegwitBech32Wallet ? 84 : undefined;
    if (!purpose) return false;
    const account = new RegExp('^m/' + purpose + "'/0'/(\\d+)'$").exec(this.getDerivationPath() ?? '');
    if (!account) return false;
    try {
      const node = bip32.fromBase58(this.secret.startsWith('zpub') ? this._zpubToXpub(this.secret) : this.secret);
      return node.depth === 3 && node.index === 0x80000000 + Number(account[1]);
    } catch {
      return false;
    }
  }

  /**
   * @inheritDoc
   */
  getAllExternalAddresses() {
    if (this._hdWalletInstance) return this._hdWalletInstance.getAllExternalAddresses();
    return super.getAllExternalAddresses();
  }

  isXpubValid() {
    let xpub;

    try {
      if (this.secret.startsWith('zpub')) {
        xpub = this._zpubToXpub(this.secret);
      } else if (this.secret.startsWith('ypub')) {
        xpub = AbstractWallet._ypubToXpub(this.secret);
      } else {
        xpub = this.secret;
      }

      const hdNode = bip32.fromBase58(xpub);
      hdNode.derive(0);
      return true;
    } catch (_) {}

    return false;
  }

  addressIsChange(...args: Parameters<THDWalletForWatchOnly['addressIsChange']>) {
    if (this._hdWalletInstance) return this._hdWalletInstance.addressIsChange(...args);
    return super.addressIsChange(...args);
  }

  getUTXOMetadata(...args: Parameters<THDWalletForWatchOnly['getUTXOMetadata']>) {
    if (this._hdWalletInstance) return this._hdWalletInstance.getUTXOMetadata(...args);
    return super.getUTXOMetadata(...args);
  }

  setUTXOMetadata(...args: Parameters<THDWalletForWatchOnly['setUTXOMetadata']>) {
    if (this._hdWalletInstance) return this._hdWalletInstance.setUTXOMetadata(...args);
    return super.setUTXOMetadata(...args);
  }

  getDerivationPath(...args: Parameters<THDWalletForWatchOnly['getDerivationPath']>) {
    if (this._hdWalletInstance) return this._hdWalletInstance.getDerivationPath(...args);
    throw new Error("Not a HD watch-only wallet, can't use derivation path");
  }

  setDerivationPath(...args: Parameters<THDWalletForWatchOnly['setDerivationPath']>) {
    if (this._hdWalletInstance) return this._hdWalletInstance.setDerivationPath(...args);
    throw new Error("Not a HD watch-only wallet, can't use derivation path");
  }

  isSegwit(): boolean {
    if (this._hdWalletInstance) return this._hdWalletInstance.isSegwit();
    return super.isSegwit();
  }

  wasEverUsed(): Promise<boolean> {
    if (this._hdWalletInstance) return this._hdWalletInstance.wasEverUsed();
    return super.wasEverUsed();
  }
}
