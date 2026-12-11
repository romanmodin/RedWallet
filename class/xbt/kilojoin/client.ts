/** Native experimental orchestration. Signing is restricted to the joined attempt and its validated plan. */
import { address, Transaction } from 'bitcoinjs-lib';
import { ECPairFactory } from 'ecpair';
import ecc from '../../../blue_modules/noble_ecc';
import * as BlueElectrum from '../../../blue_modules/BlueElectrum';
import { BlueApp } from '../../blue-app';
import { parseVerifiedParentTransaction } from '../verified-transaction';
import { NostrEvent, hex } from './crypto';
import { Seat, parseSeat } from './roster';
import { changeMessage, LIVE_JOIN_ENABLED, parsePool, Terms, outputCount } from './protocol';
import { KilojoinRelay, publishIsolated } from './relay';
import { relayFailureMessage } from './relay-error';
import { Journal, Round } from './round';
import { Coin, change, ownershipMessage } from './transaction';
import { MixingWallet, nativeEntropy, observeCoins, walletSigner } from './wallet-adapter';
import { SessionVault } from './vault';
import { ParticipantSession, SessionState } from './session';
import { reserveOutputAddresses } from './output-addresses';
import { reservedCoins } from './wallet-store';
import { Chain } from '../../../models/bitcoinUnits';
const ECPair = ECPairFactory(ecc);
const joining = new WeakSet<MixingWallet>();
const clock = () => Math.floor(Date.now() / 1000);
export type MemberContext = {
  poolEvent: NostrEvent;
  startedAt: number;
  joinSecret: string;
  seat: Seat;
  maxFee: number;
  mixAddresses: string[];
  changeAddress?: string;
};
export type SavedMember = { format: 1; member: MemberContext; state: SessionState };

export type ClientView = {
  session: SessionState;
  journal: Journal;
  error?: string;
  relayInterrupted?: boolean;
  broadcastId?: string;
  review?: ReturnType<ParticipantSession['reviewSummary']>;
};
export class MixingClient {
  private timer?: ReturnType<typeof setTimeout>;
  private submittingOutputs = false;
  private nextSync = 0;
  private nextSignatureRefresh = 0;
  private broadcastId?: string;
  private error?: string;
  private closed = false;
  private relayIssue?: string;
  private reconnecting = false;
  private catchupTimer?: ReturnType<typeof setTimeout>;
  private constructor(
    readonly terms: Readonly<Terms>,
    private readonly wallet: MixingWallet,
    private readonly session: ParticipantSession,
    private readonly round: Round,
    private relay: KilojoinRelay,
    private readonly makeRelay: () => KilojoinRelay,
    readonly maxFee: number,
    private readonly mixAddresses: string[],
    private readonly changeAddress: string | undefined,
    private readonly onUpdate: (view: ClientView) => void,
  ) {
    if (wallet.getID() !== round.snapshot().walletId) throw new Error('Round wallet mismatch');
  }

  view(): ClientView {
    const journal = this.round.snapshot();
    return {
      session: this.session.snapshot(),
      journal,
      // Only the persisted journal establishes whether reservations were released.
      error: ['aborted', 'complete'].includes(journal.phase) ? undefined : this.error || this.relayIssue,
      relayInterrupted: !!this.relayIssue && !this.error,
      broadcastId: this.broadcastId,
      review: this.session.reviewSummary(),
    };
  }

  private update(): void {
    this.onUpdate(this.view());
  }

  private fail(message: string): void {
    // Retain the first actionable failure; a later socket error must not hide it.
    if (this.closed || this.error || ['aborted', 'complete'].includes(this.round.snapshot().phase)) return;
    this.error = message;
    this.update();
  }

  static async join(config: Parameters<typeof MixingClient.start>[0]): Promise<MixingClient> {
    if (!LIVE_JOIN_ENABLED) throw new Error('Live CoinJoin is not enabled');
    if (config.experimentalAcknowledged !== true) throw new Error('Experimental CoinJoin acknowledgment required');
    if (joining.has(config.wallet)) throw new Error('Wallet is already joining a round');
    joining.add(config.wallet);
    try {
      return await MixingClient.start(config);
    } finally {
      joining.delete(config.wallet);
    }
  }

  private static async start(config: {
    poolEvent: NostrEvent;
    experimentalAcknowledged: boolean;
    wallet: MixingWallet;
    selected: string[];
    maxFee: number;
    password?: string;
    onUpdate(view: ClientView): void;
  }): Promise<MixingClient> {
    if (!LIVE_JOIN_ENABLED) throw new Error('Live CoinJoin is not enabled');
    if (config.experimentalAcknowledged !== true) throw new Error('Experimental CoinJoin acknowledgment required');
    const app = BlueApp.getInstance(),
      wallet = config.wallet,
      terms = parsePool(config.poolEvent, clock());
    if (!app.wallets.includes(wallet) || wallet.segwitType !== terms.script || reservedCoins(wallet).size)
      throw new Error('Select a compatible wallet without an active round');
    if (
      !Number.isSafeInteger(config.maxFee) ||
      config.maxFee < 0 ||
      config.selected.length < 1 ||
      config.selected.length > terms.max_inputs ||
      new Set(config.selected).size !== config.selected.length
    )
      throw new Error('Invalid coin selection or fee limit');
    await wallet.fetchUtxo();
    const available = wallet.getUtxo(),
      selected = config.selected.map(id => available.find(c => `${c.txid}:${c.vout}` === id));
    if (selected.some(c => !c)) throw new Error('Selected coins are no longer available');
    let joinSecret: Uint8Array;
    do {
      joinSecret = nativeEntropy(32);
    } while (!ecc.isPrivate(joinSecret));
    const joinPub = Buffer.from(ecc.pointFromScalar(joinSecret, true)!.slice(1)).toString('hex');
    const keys = selected.map(c => {
      const wif = wallet._getWifForAddress(c!.address);
      if (!wif) throw new Error('Selected coin spending key unavailable');
      return ECPair.fromWIF(wif);
    });
    const coins: Coin[] = selected.map((c, i) => ({
      txid: c!.txid,
      vout: c!.vout,
      value: c!.value,
      pubkey: Buffer.from(keys[i].publicKey).toString('hex'),
      type: terms.script,
    }));
    await observeCoins(coins);
    const total = coins.reduce((sum, c) => sum + c.value, 0),
      remainder = change(total, terms.denomination, terms.fee_rate, coins.length, terms.script, outputCount(terms));
    if (remainder === null || total - outputCount(terms) * terms.denomination - remainder > config.maxFee)
      throw new Error('Selected coins exceed the approved fee or are insufficient');
    const mixAddresses = await reserveOutputAddresses(
        wallet,
        outputCount(terms),
        addresses => BlueElectrum.multiGetHistoryByAddress(addresses),
        () => app.saveToDisk(true),
      ),
      changeAddress = remainder > 0 ? await wallet.getChangeAddressAsync() : undefined;
    const changeScript = changeAddress ? Buffer.from(address.toOutputScript(changeAddress)).toString('hex') : '';
    const seat = {
      token_hash: '00'.repeat(32),
      join_pub: joinPub,
      coins,
      change_script: changeScript,
      change_value: remainder,
      proofs: coins.map((c, i) => Buffer.from(ecc.signDER(ownershipMessage(terms.id, joinPub, c), keys[i].privateKey!)).toString('hex')),
    };
    const changeSignature = Buffer.from(ecc.signDER(changeMessage(terms.id, coins, changeScript, remainder), keys[0].privateKey!)).toString(
      'hex',
    );
    const store = app.createKilojoinJournalStore(wallet),
      start = clock();
    const round = await Round.join(
      wallet.getID(),
      terms.id,
      config.selected,
      terms.v === 6 ? terms.async.final : Math.min(terms.timeout + 1500, start + 7200),
      start,
      store,
      joinPub,
      terms.v === 6 ? 6 : undefined,
    );
    try {
      const member = {
        poolEvent: config.poolEvent,
        startedAt: start,
        joinSecret: Buffer.from(joinSecret).toString('hex'),
        seat,
        maxFee: config.maxFee,
        mixAddresses,
        changeAddress,
      };
      return await this.attach(wallet, round, terms, member, config.onUpdate, { changeSignature, password: config.password });
    } catch (error) {
      await round.cancel();
      throw error;
    } finally {
      joinSecret.fill(0);
    }
  }

  static async resume(wallet: MixingWallet, poolId: string, onUpdate: (view: ClientView) => void): Promise<MixingClient> {
    const app = BlueApp.getInstance();
    if (joining.has(wallet) || !app.wallets.includes(wallet)) throw new Error('Wallet is unavailable');
    joining.add(wallet);
    try {
      reservedCoins(wallet);
      const journal = wallet._kilojoinJournals?.[poolId];
      if (journal?.protocol !== 6 || !journal.attemptId || ['aborted', 'complete'].includes(journal.phase))
        throw new Error('No saved v6 round');
      const saved = (await new SessionVault(wallet.getID(), poolId, journal.attemptId).load()) as SavedMember | null;
      if (saved?.format !== 1 || !saved.member || !saved.state) throw new Error('Saved v6 membership unavailable');
      const member = saved.member;
      const terms = parsePool(member.poolEvent, member.startedAt, true, true, true);
      if (
        terms.v !== 6 ||
        terms.id !== poolId ||
        terms.async.final !== journal.deadline ||
        terms.script !== wallet.segwitType ||
        !Array.isArray(member.mixAddresses) ||
        member.mixAddresses.length !== outputCount(terms) ||
        member.mixAddresses.some(a => !wallet.weOwnAddress(a)) ||
        (member.changeAddress && !wallet.weOwnAddress(member.changeAddress))
      ) {
        throw new Error('Saved pool or wallet addresses changed');
      }
      const seat = parseSeat({ ...member.seat, coin: member.seat.coins[0] }, terms);
      if (
        seat.join_pub !== journal.attemptId ||
        seat.change_script !== (member.changeAddress ? Buffer.from(address.toOutputScript(member.changeAddress)).toString('hex') : '')
      )
        throw new Error('Saved participant identity changed');
      const round = await Round.restore(journal, wallet.getID(), clock(), app.createKilojoinJournalStore(wallet));
      return await this.attach(wallet, round, terms, { ...member, seat }, onUpdate, { restored: saved.state });
    } finally {
      joining.delete(wallet);
    }
  }

  private static async attach(
    wallet: MixingWallet,
    round: Round,
    terms: Readonly<Terms>,
    member: MemberContext,
    onUpdate: (view: ClientView) => void,
    action: { changeSignature: string; password?: string } | { restored: SessionState },
  ): Promise<MixingClient> {
    const app = BlueApp.getInstance();
    const { startedAt: start, seat, mixAddresses, changeAddress, maxFee } = member;
    const joinPub = seat.join_pub,
      joinSecret = hex(member.joinSecret, 32);
    const mixScripts = mixAddresses.map(a => Buffer.from(address.toOutputScript(a)).toString('hex'));
    const vault = new SessionVault(wallet.getID(), terms.id, joinPub);
    // Subscribe to the direct welcome first; pool history is unreadable until its key arrives.
    const subscribe = () =>
      session.snapshot().phase === 'joining'
        ? relay.subscribe([terms.creator], [joinPub], start - 60)
        : relay.subscribe([terms.creator, terms.public_key], [terms.public_key]);
    const makeRelay = () =>
      new KilojoinRelay(
        async event => {
          const before = session.snapshot().phase;
          await session.receive(event);
          if (before === 'joining' && session.snapshot().phase === 'open') subscribe();
          client?.scheduleOutputs();
          client?.update();
        },
        error => {
          if (error.message === 'Relay disconnected' || error.message === 'Relay connection error')
            client?.interruptRelay(relayFailureMessage(error));
          else client?.fail(relayFailureMessage(error));
        },
      );
    const relay = makeRelay();
    const session: ParticipantSession = new ParticipantSession(
      terms,
      seat,
      joinSecret,
      mixScripts,
      maxFee,
      round,
      {
        now: clock,
        random: nativeEntropy,
        saveEncrypted: state => vault.save(terms.v === 6 ? { format: 1, member, state } : state),
        observe: coinsToCheck => observeCoins(coinsToCheck),
        walletOutpoints: () =>
          new Set([
            ...round.snapshot().reserved,
            ...app.wallets.flatMap(w =>
              // Lightning wallets inherit this method but their payments have no on-chain outputs.
              w.chain !== Chain.OFFCHAIN && 'getDerivedUtxoFromOurTransaction' in w
                ? w.getDerivedUtxoFromOurTransaction(true).map(c => `${c.txid}:${c.vout}`)
                : [],
            ),
          ]),
        publish: (event, isolated, receipt) => (isolated ? publishIsolated(event, undefined, receipt) : client.relay.publish(event)),
      },
      'restored' in action ? action.restored : undefined,
    );
    const client: MixingClient = new MixingClient(
      terms,
      wallet,
      session,
      round,
      relay,
      makeRelay,
      maxFee,
      mixAddresses,
      changeAddress,
      onUpdate,
    );
    try {
      await relay.connect();
      subscribe();
      if ('restored' in action) await session.requestSync();
      else await session.sendJoin(action.changeSignature, action.password);
      client.update();
      return client;
    } catch (error) {
      relay.close();
      throw error;
    } finally {
      joinSecret.fill(0);
    }
  }

  interruptRelay(reason = 'Checking the CoinJoin relay after returning to RedWallet.'): void {
    if (this.closed || this.session.snapshot().phase === 'joining') {
      if (!this.closed) this.fail(reason);
      return;
    }
    this.relayIssue = reason;
    this.update();
  }

  async reconnectRelay(): Promise<void> {
    const journal = this.round.snapshot();
    if (
      this.closed ||
      this.error ||
      !this.relayIssue ||
      this.reconnecting ||
      (clock() >= journal.deadline && !(this.terms.v === 6 && ['signed', 'uncertain'].includes(journal.phase)))
    )
      return;
    this.reconnecting = true;
    this.relay.close();
    const relay = this.makeRelay();
    this.relay = relay;
    try {
      await relay.connect();
      if (this.closed || this.relay !== relay) return;
      await new Promise<void>((resolve, reject) => {
        this.catchupTimer = setTimeout(() => reject(new Error('Pool history unavailable')), 15000);
        relay.subscribe([this.terms.creator, this.terms.public_key], [this.terms.public_key], undefined, resolve);
      });
      if (this.closed || this.relay !== relay) return;
      if (this.terms.v === 6) await this.session.requestSync();
      this.relayIssue = undefined;
      this.scheduleOutputs();
    } catch {
      relay.close();
      this.relayIssue = 'Could not reconnect to the CoinJoin relay. Your coins remain reserved.';
    } finally {
      clearTimeout(this.catchupTimer);
      this.reconnecting = false;
      if (!this.closed) this.update();
    }
  }

  private scheduleOutputs(retryAfter = 0): void {
    const state = this.session.snapshot();
    if (
      this.closed ||
      this.relayIssue ||
      this.error ||
      this.timer ||
      this.submittingOutputs ||
      state.phase !== 'closing' ||
      state.outputNotBefore === undefined
    )
      return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        if (this.closed || this.relayIssue || this.error) return;
        this.submittingOutputs = true;
        this.session
          .submitOutput()
          .then(() => {
            this.submittingOutputs = false;
            this.update();
            this.scheduleOutputs();
          })
          .catch(() => {
            this.submittingOutputs = false;
            if (this.terms.v === 6 && clock() + 30 < state.deadline) this.scheduleOutputs(30);
            else this.fail('Output registration failed; retry or cancel the round.');
          });
      },
      Math.max(retryAfter, state.outputNotBefore - clock()) * 1000,
    );
  }

  async refreshAsyncRound(now: number): Promise<void> {
    if (this.terms.v !== 6 || this.closed || this.error || this.relayIssue) return;
    const state = this.session.snapshot();
    if (state.phase === 'joining' || state.phase === 'aborted') return;
    if (
      state.phase === 'voting' &&
      now < state.deadline &&
      state.closingResponse &&
      state.closingResponse.voteId === state.voteId &&
      state.acknowledgedVote !== state.voteId
    ) {
      await this.session.vote(state.closingResponse.accept);
    }
    if (now >= this.nextSync) {
      this.nextSync = now + 120;
      await this.session.requestSync();
    }
    if (state.phase === 'signed' && now >= this.nextSignatureRefresh) {
      await this.session.retrySignatures();
      this.nextSignatureRefresh = now + 86400;
    }
    this.update();
  }

  async requestClose(): Promise<void> {
    await this.session.requestClose();
    this.update();
  }

  async vote(accept: boolean): Promise<void> {
    await this.session.vote(accept);
    this.update();
  }

  async retryOutputPreparation(): Promise<void> {
    await this.session.retryBlind();
    this.update();
    this.scheduleOutputs();
  }

  async retryOutput(): Promise<void> {
    await this.session.submitOutput();
    this.update();
    this.scheduleOutputs();
  }

  async retrySignatures(): Promise<void> {
    try {
      await this.session.retrySignatures();
    } finally {
      this.update();
    }
  }

  async approve(commitment: string): Promise<void> {
    try {
      await this.session.signApproved(commitment, walletSigner(this.wallet, this.round));
    } finally {
      this.update();
    }
  }

  async broadcast(): Promise<void> {
    if (this.closed) throw new Error('Client closed');
    const raw = this.session.completedTransaction();
    if (!(await this.wallet.broadcastTx(raw))) throw new Error('Backend did not accept the transaction');
    this.broadcastId = Transaction.fromHex(raw).getId();
    this.update();
  }

  async checkConfirmation(): Promise<boolean> {
    const id = this.round.snapshot().reviewedId;
    if (!id || !['signed', 'uncertain'].includes(this.round.snapshot().phase)) throw new Error('No signed round to confirm');
    const [transactions, histories, tip] = await Promise.all([
      BlueElectrum.multiGetTransactionByTxid([id], false, 45, true),
      BlueElectrum.multiGetHistoryByAddress([this.mixAddresses[0]]),
      BlueElectrum.getReportedBlockTip(),
    ]);
    const tx = parseVerifiedParentTransaction(id, transactions[id]);
    const entries = (histories[this.mixAddresses[0]] || []).filter(h => h.tx_hash === id);
    if (
      tip === null ||
      !Number.isSafeInteger(tip) ||
      entries.length !== 1 ||
      !Number.isSafeInteger(entries[0].height) ||
      entries[0].height <= 0 ||
      entries[0].height > tip ||
      (this.terms.v === 6 && tip - entries[0].height + 1 < 6)
    )
      return false;
    // Keep change frozen to prevent immediate recombination with equal-denomination output.
    for (let index = 0; index < tx.outs.length; index++) {
      let a: string;
      try {
        a = address.fromOutputScript(tx.outs[index].script);
      } catch {
        continue;
      }
      if (this.mixAddresses.includes(a))
        this.wallet.setUTXOMetadata(id, index, {
          memo: 'CoinJoin output · Kilojoin',
        });
      if (a === this.changeAddress)
        this.wallet.setUTXOMetadata(id, index, {
          memo: 'CoinJoin change · frozen to avoid recombination',
          frozen: true,
        });
    }
    await this.round.confirm(id, tip - entries[0].height + 1);
    this.broadcastId = id;
    this.update();
    this.relay.close();
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.relay.close();
    if (!['complete', 'aborted'].includes(this.round.snapshot().phase)) await this.session.cancel();
    this.update();
  }
}

/** Restart conservatively: unsigned rounds abort; potentially shared signatures stay reserved. */
export async function recoverWalletRounds(wallet: MixingWallet): Promise<Journal[]> {
  const app = BlueApp.getInstance(),
    store = app.createKilojoinJournalStore(wallet);
  reservedCoins(wallet); // Reject malformed state before any recovery mutations.
  const result: Journal[] = [];
  for (const journal of Object.values(wallet._kilojoinJournals || {})) {
    if (['complete', 'aborted'].includes(journal.phase)) continue;
    result.push((await Round.restore(journal, wallet.getID(), clock(), store)).snapshot());
  }
  return result;
}
export async function cancelUnsignedAsyncRound(wallet: MixingWallet, poolId: string): Promise<void> {
  reservedCoins(wallet);
  const stored = wallet._kilojoinJournals?.[poolId];
  if (stored?.protocol !== 6 || !['joined', 'review', 'approved'].includes(stored.phase)) throw new Error('Round may already be signed');
  const round = await Round.restore(stored, wallet.getID(), clock(), BlueApp.getInstance().createKilojoinJournalStore(wallet));
  await round.cancel();
}

export async function confirmRecoveredRound(wallet: MixingWallet, poolId: string): Promise<boolean> {
  reservedCoins(wallet);
  const stored = wallet._kilojoinJournals?.[poolId];
  if (!stored || !['signed', 'uncertain'].includes(stored.phase) || !stored.reviewedId || !stored.reviewedHex)
    throw new Error('No signed round to recover');
  const id = stored.reviewedId,
    expected = Transaction.fromHex(stored.reviewedHex);
  const own: { address: string; index: number }[] = [];
  expected.outs.forEach((output, index) => {
    try {
      const a = address.fromOutputScript(output.script);
      if (wallet.weOwnAddress(a)) own.push({ address: a, index });
    } catch {
      /* unsupported output */
    }
  });
  if (!own.length) throw new Error('Recovered transaction has no wallet output');
  const addresses = [...new Set(own.map(o => o.address))];
  const [raw, history, tip] = await Promise.all([
    BlueElectrum.multiGetTransactionByTxid([id], false, 45, true),
    BlueElectrum.multiGetHistoryByAddress(addresses),
    BlueElectrum.getReportedBlockTip(),
  ]);
  parseVerifiedParentTransaction(id, raw[id]);
  if (tip === null || !Number.isSafeInteger(tip)) return false;
  const heights = addresses.map(a => (history[a] || []).filter(h => h.tx_hash === id));
  if (
    heights.some(h => h.length !== 1 || !Number.isSafeInteger(h[0].height) || h[0].height < 1 || h[0].height > tip) ||
    new Set(heights.map(h => h[0].height)).size !== 1 ||
    (stored.protocol === 6 && tip - heights[0][0].height + 1 < 6)
  )
    return false;
  const store = BlueApp.getInstance().createKilojoinJournalStore(wallet);
  const round = await Round.restore(stored, wallet.getID(), clock(), store);
  // Role metadata might not survive an interrupted session. Freeze every recovered
  // wallet output instead of guessing which equal output/change should be combined.
  for (const output of own)
    wallet.setUTXOMetadata(id, output.index, {
      memo: 'Recovered CoinJoin output · review before unfreezing',
      frozen: true,
    });
  await round.confirm(id, tip - heights[0][0].height + 1);
  return true;
}
