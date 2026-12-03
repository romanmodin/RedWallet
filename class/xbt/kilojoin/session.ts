import { ChainValidationError } from './chain-error';
import { rejectionReason, RejectionReason, rosterFailureCode, RosterInputFailure } from './feedback';
/** Participant-only v3/v4/v5 controller. Transport and secure persistence are injected.
 * This controller never automatically signs or broadcasts a transaction.
 */
import { script as bitcoinScript } from 'bitcoinjs-lib';
import ecc from '../../../blue_modules/noble_ecc';
import { blind, finalize, prepare, publicKey, RandomBytes } from './blind-rsa';
import { conversationKey, decrypt, encrypt, hash, hex, NostrEvent, signEvent, verifyEvent } from './crypto';
import type { OutputReceipt } from './relay';
import { IgnoredEnvelope, MessageInbox } from './messages';
import { changeMessage, memberMac, passwordKey, passwordProof, Terms, tokenHash, outputCount, termsHash, isPaymentPool } from './protocol';
import { ChainCoin, Seat, validateRoster, parseSeat } from './roster';
import { Journal, Round } from './round';
import { participantStageFailure } from './relay-error';
import {
  assemble,
  transaction,
  coinScript,
  isType,
  outpoint,
  Plan,
  plan,
  paymentOutputs,
  paymentAmounts,
  Output,
  Review,
  verifySignature,
} from './transaction';

type OutputState = {
  script: string;
  prepared: string;
  inverse: string;
  blinded: string;
  signature?: string;
  notBefore?: number;
  submitted?: boolean;
};
type Phase = 'joining' | 'open' | 'voting' | 'closing' | 'review' | 'signed' | 'aborted';
export type TerminalCause = 'creator-rejected' | 'creator-aborted';
type AsyncVote = {
  n: number;
  seq: number;
  deadline: number;
  by: string;
  voteId: string;
};
type PendingVote = { by: string; voteId: string; createdAt: number };
export type SessionState = {
  phase: Phase;
  phaseStartedAt?: number;
  welcomedAt?: number;
  outputProgress?: { total: number; submitted: number; prepared: boolean };
  terminalCause?: TerminalCause;
  terminalReason?: RejectionReason;
  lastRosterFailure?: string;
  lastRosterFailureInput?: { seat: number; coinPrefix: string };
  sequence: number;
  seats: Seat[];
  token?: string;
  poolSecret?: string;
  voteId?: string;
  requestedVote?: { voteId: string; seq: number };
  voteNumber?: number;
  voteSequence?: number;
  endedVoteNumber?: number;
  pendingAsyncVote?: AsyncVote;
  acknowledgedVote?: string;
  snapshotNumber?: number;
  retiredVoteIds?: string[];
  closingResponse?: { voteId: string; accept: boolean };
  roundId?: string;
  closingCreatedAt?: number;
  retiredRoundIds?: string[];
  deadline: number;
  prepared?: string;
  inverse?: string;
  blinded?: string;
  outputSignature?: string;
  outputNotBefore?: number;
  outputStates?: OutputState[];
  outputs?: string[];
  payments?: Output[];
  ownSignaturesAcknowledged?: boolean;
  signatures: Record<string, string>;
};
export interface SessionEnvironment {
  now(): number;
  random: RandomBytes;
  // Must use encrypted native storage. State includes membership secrets, never spending keys.
  saveEncrypted(state: SessionState): Promise<void>;
  observe(coins: Seat['coins']): Promise<ReadonlyMap<string, ChainCoin>>;
  walletOutpoints(): ReadonlySet<string>;
  publish(event: NostrEvent, isolatedOutputConnection: boolean, receipt?: OutputReceipt): Promise<void>;
}
const copy = (s: SessionState): SessionState => JSON.parse(JSON.stringify(s));
const identifier = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[0-9a-f]{16,64}$/.test(value)) throw new Error('Invalid round/vote identifier');
  return value;
};
export class ParticipantSession {
  private state: SessionState;
  private readonly inbox: MessageInbox;
  private readonly joinSecret: Buffer;
  private readonly terms: Readonly<Terms>;
  private readonly seat: Seat;
  private readonly mixScripts: string[];
  private welcomeCreatedAt?: number;
  private pendingInitialVotes = new Map<string, PendingVote>();
  private followingVotes = new Map<string, PendingVote>();

  private busy = false;
  private idle: Promise<void> = Promise.resolve();
  constructor(
    terms: Readonly<Terms>,
    seat: Seat,
    joinSecret: Uint8Array,
    mixScript: string | string[],
    private readonly maxFee: number,
    private readonly round: Round,
    private readonly env: SessionEnvironment,
    restored?: SessionState,
  ) {
    this.terms = Object.freeze({
      ...terms,
      ...(isPaymentPool(terms)
        ? {
            payments: Object.freeze(paymentAmounts(terms.payments, terms.denomination, outputCount(terms))),
          }
        : {}),
    });
    this.mixScripts = typeof mixScript === 'string' ? [mixScript] : [...mixScript];
    this.seat = JSON.parse(JSON.stringify(seat));
    this.joinSecret = Buffer.from(joinSecret);
    const joinPub = Buffer.from(ecc.pointFromScalar(joinSecret, true)!.slice(1)).toString('hex');
    const journal = round.snapshot();
    if (
      seat.join_pub !== joinPub ||
      this.mixScripts.length !== outputCount(terms) ||
      new Set(this.mixScripts).size !== this.mixScripts.length ||
      this.mixScripts.some(s => !isType(s, terms.script)) ||
      !Number.isSafeInteger(maxFee) ||
      maxFee < 0 ||
      journal.poolId !== terms.id ||
      (restored ? terms.v !== 6 || journal.protocol !== 6 || journal.attemptId !== joinPub : journal.phase !== 'joined') ||
      JSON.stringify([...journal.reserved].sort()) !== JSON.stringify(seat.coins.map(outpoint).sort()) ||
      seat.coins.some(c => this.mixScripts.includes(coinScript(c).toString('hex'))) ||
      this.mixScripts.includes(seat.change_script)
    )
      throw new Error('Invalid participant configuration');
    this.inbox = new MessageInbox(terms.creator, terms.public_key, joinSecret, env.now(), terms.v === 6);
    this.state = {
      phase: 'joining',
      phaseStartedAt: env.now(),
      sequence: -1,
      seats: [],
      signatures: {},
      deadline: journal.deadline,
    };
    if (restored) this.restoreMember(restored, journal);
  }

  private restoreMember(record: SessionState, journal: Journal): void {
    const state = copy(record);
    if (
      this.terms.v !== 6 ||
      !['open', 'voting', 'closing', 'review', 'signed'].includes(state.phase) ||
      !Number.isSafeInteger(state.welcomedAt) ||
      !Number.isSafeInteger(state.deadline) ||
      state.deadline > this.terms.async.final ||
      !Number.isSafeInteger(state.sequence) ||
      !Array.isArray(state.seats) ||
      state.seats.length > this.terms.max_peers ||
      !state.token ||
      !/^[0-9a-f]{32,128}$/.test(state.token) ||
      !state.poolSecret
    )
      throw new Error('Invalid saved v6 membership');
    const reviewing = state.phase === 'review',
      signed = state.phase === 'signed';
    if (signed ? !['signed', 'uncertain'].includes(journal.phase) : reviewing ? journal.phase !== 'review' : journal.phase !== 'joined')
      throw new Error('Saved session does not match reserved round');
    const seats = state.seats.map(s => parseSeat({ ...s, coin: s.coins[0] }, this.terms));
    const own = { ...this.seat, token_hash: tokenHash(state.token) };
    if (seats.length && !seats.some(s => this.rosterCommitment([s]) === this.rosterCommitment([own])))
      throw new Error('Saved seat changed');
    if (
      state.outputStates &&
      (state.outputStates.length !== this.mixScripts.length || state.outputStates.some((o, i) => o.script !== this.mixScripts[i]))
    )
      throw new Error('Saved output changed');
    if (reviewing || signed) {
      const tx = transaction(this.buildPlan(state));
      if (tx.toHex() !== journal.reviewedHex || tx.getId() !== journal.reviewedId) throw new Error('Saved transaction changed');
    }
    this.inbox.installPoolSecret(hex(state.poolSecret, 32));
    this.welcomeCreatedAt = state.welcomedAt;
    this.state = state;
  }

  async sendJoin(changeSignature: string, password?: string): Promise<void> {
    return this.exclusive(async () => {
      this.require(['joining']);
      const first = this.seat.coins[0];
      const compact = bitcoinScript.signature.decode(Buffer.concat([hex(changeSignature), Buffer.from([1])])).signature;
      if (
        !ecc.verify(
          changeMessage(this.terms.id, this.seat.coins, this.seat.change_script, this.seat.change_value),
          hex(first.pubkey, 33),
          compact,
          false,
        )
      )
        throw new Error('Invalid change authorization');
      if (this.terms.private && !password) throw new Error('Private pool password required');
      await this.save(this.state);
      const body = {
        type: 'join',
        seat: { ...this.seat, coin: first },
        proof: this.seat.proofs[0],
        proofs: this.seat.proofs,
        ...(this.terms.v === 6 ? { terms: termsHash(this.terms) } : {}),
        change_sig: changeSignature,
        ...(this.terms.private
          ? {
              pw: passwordProof(passwordKey(this.terms.id, password!), this.seat.join_pub),
            }
          : {}),
      };
      const recipient = this.terms.public_key;
      await this.env.publish(
        signEvent(
          {
            kind: 2023,
            created_at: this.env.now(),
            tags: [['p', recipient]],
            content: encrypt(JSON.stringify(body), conversationKey(this.joinSecret, recipient), this.env.random(32)),
          },
          this.joinSecret,
          this.env.random(32),
        ),
        false,
      );
    });
  }

  snapshot(): SessionState {
    // Never expose membership secrets to UI/logging through this method.
    const state = copy(this.state);
    delete state.token;
    delete state.poolSecret;
    delete state.prepared;
    delete state.inverse;
    if (state.outputStates)
      state.outputProgress = {
        total: state.outputStates.length,
        submitted: state.outputStates.filter(output => output.submitted).length,
        prepared: state.outputStates.every(output => !!output.signature),
      };
    delete state.outputStates;
    return state;
  }

  private async exclusive<T>(action: () => Promise<T>): Promise<T> {
    if (this.busy) throw new Error('Session action pending');
    this.busy = true;
    let release!: () => void;
    this.idle = new Promise(resolve => {
      release = resolve;
    });
    try {
      return await action();
    } finally {
      this.busy = false;
      release();
    }
  }

  private require(phases: Phase[]): void {
    if (
      !phases.includes(this.state.phase) ||
      (this.env.now() >= this.state.deadline && !(this.terms.v === 6 && this.state.phase === 'signed'))
    )
      throw new Error('Invalid or expired session phase');
  }

  private requireOpenPool(): void {
    // The vote deadline stops our votes, not the creator's resolution. Upstream
    // sends roster/reopen/closing after that deadline. Match its three-minute
    // resolution grace, without extending the pool's original deadline.
    const journal = this.round.snapshot();
    const deadline =
      this.terms.v === 6
        ? Math.min(journal.deadline, this.terms.async.final)
        : Math.min(journal.deadline, this.state.phase === 'voting' ? this.state.deadline + 180 : journal.deadline);
    if (!['open', 'voting'].includes(this.state.phase) || journal.phase !== 'joined' || this.env.now() >= deadline)
      throw new Error('Invalid or expired session phase');
  }

  private async save(next: SessionState): Promise<void> {
    // Local stage-entry time, never the creator's unknown pool opening time.
    const newStage = next.phase !== this.state.phase || (next.phase === 'voting' && next.voteId !== this.state.voteId);
    // A duplicated closing does not restart the original output-phase timer.
    next = {
      ...next,
      phaseStartedAt: newStage ? this.env.now() : this.state.phaseStartedAt,
    };

    try {
      await this.env.saveEncrypted(copy(next));
    } catch {
      // Persist no raw native error text: it can contain storage identifiers.
      throw new Error('Session persistence failed');
    }
    this.state = copy(next);
  }

  private votingState(base: SessionState, vote: PendingVote): SessionState {
    if (base.seats.length < this.terms.min_peers || !base.seats.some(s => s.token_hash === vote.by)) throw new Error('Invalid vote caller');
    const deadline = Math.min(base.deadline, vote.createdAt + 600);
    if (this.env.now() >= deadline) throw new Error('Invalid or expired session phase');
    return { ...base, phase: 'voting', voteId: vote.voteId, deadline };
  }

  private liveVote(vote: PendingVote): boolean {
    return this.env.now() < Math.min(this.round.snapshot().deadline, vote.createdAt + 600);
  }

  private canFollowVote(vote: PendingVote, state = this.state): boolean {
    return state.seats.length >= this.terms.min_peers && state.seats.some(s => s.token_hash === vote.by) && this.liveVote(vote);
  }

  private followingState(base: SessionState, votes: Map<string, PendingVote>): { next: SessionState; following: Map<string, PendingVote> } {
    let next = base;
    const following = new Map(votes);
    for (const [id, vote] of following) {
      if (next.retiredVoteIds?.includes(id) || !this.liveVote(vote)) following.delete(id);
      else if (next.phase === 'open' && this.canFollowVote(vote, next)) {
        next = this.votingState(next, vote);
        following.delete(id);
      }
      // An authenticated request may precede the roster that establishes its
      // caller/quorum. Keep it bounded and inactive until that roster verifies.
    }
    return { next, following };
  }

  private async publish(body: Record<string, unknown>, isolated = false): Promise<void> {
    const secret = isolated ? this.freshSecret() : hex(this.state.poolSecret!, 32);
    const recipient = isolated ? this.terms.creator : this.terms.public_key;
    try {
      const event = signEvent(
        {
          kind: 2023,
          created_at: this.env.now(),
          tags: [['p', recipient]],
          content: encrypt(JSON.stringify(body), conversationKey(secret, recipient), this.env.random(32)),
        },
        secret,
        this.env.random(32),
      );
      if (isolated && this.terms.v === 6) {
        const creator = this.terms.creator;
        const key = conversationKey(secret, creator);
        try {
          await this.env.publish(event, true, {
            creator,
            accepts: reply => {
              if (
                !verifyEvent(reply) ||
                reply.kind !== 2023 ||
                reply.pubkey !== creator ||
                reply.created_at < event.created_at - 60 ||
                reply.created_at > this.env.now() + 60
              )
                return false;
              const to = reply.tags.filter(tag => tag[0] === 'p');
              if (to.length !== 1 || to[0].length !== 2 || to[0][1] !== event.pubkey) return false;
              try {
                const ack = JSON.parse(decrypt(reply.content, key));
                return ack.type === 'output_ack' && ack.round_id === body.round_id && ack.script === body.script;
              } catch {
                return false;
              }
            },
          });
        } finally {
          key.fill(0);
        }
      } else await this.env.publish(event, isolated);
    } finally {
      secret.fill(0);
    }
  }

  private freshSecret(): Buffer {
    for (let i = 0; i < 128; i++) {
      const key = Buffer.from(this.env.random(32));
      if (ecc.isPrivate(key)) return key;
    }
    throw new Error('Unable to generate fresh identity');
  }

  private ownSeat(): Seat {
    return { ...this.seat, token_hash: tokenHash(this.state.token!) };
  }

  private async checkedSeats(seats: unknown, seq: number): Promise<Seat[]> {
    try {
      return await this.validateSeats(seats, seq);
    } catch (error) {
      await this.save({
        ...this.state,
        lastRosterFailure: rosterFailureCode(error),
        lastRosterFailureInput: error instanceof RosterInputFailure ? { seat: error.seat, coinPrefix: error.coinPrefix } : undefined,
      });
      throw error;
    }
  }

  private async validateSeats(seats: unknown, seq: number): Promise<Seat[]> {
    // Parse/ownership-check first, before making network requests for arbitrary relay data.
    let parsed: Seat[];
    try {
      if (!Array.isArray(seats) || seats.length > this.terms.max_peers) throw new Error('Invalid seats');
      parsed = seats.map(s => parseSeat(s, this.terms));
    } catch (error) {
      throw participantStageFailure(error, 'KJ-ROSTER-PARSE');
    }
    let chain: ReadonlyMap<string, ChainCoin>;
    try {
      chain = await this.env.observe(parsed.flatMap(s => s.coins));
    } catch (error) {
      const failure = participantStageFailure(error, 'KJ-BACKEND');
      if (error instanceof ChainValidationError && Number.isSafeInteger(error.inputIndex) && error.inputIndex! >= 0) {
        const coin = parsed.flatMap(s => s.coins)[error.inputIndex!];
        const seat = parsed.findIndex(s => s.coins.includes(coin));
        if (coin && seat >= 0) throw new RosterInputFailure(error, seat + 1, coin.txid.slice(0, 12) + ':' + coin.vout);
      }
      throw failure;
    }
    let walletOutpoints: ReadonlySet<string>;
    try {
      walletOutpoints = this.env.walletOutpoints();
    } catch (error) {
      throw participantStageFailure(error, 'KJ-WALLET-INVENTORY');
    }
    try {
      return validateRoster({ type: 'roster', seq, seats }, this.terms, {
        previousSeq: this.state.sequence,
        ownSeat: this.ownSeat(),
        walletOutpoints,
        chain,
        now: this.env.now(),
      }).seats;
    } catch (error) {
      throw participantStageFailure(error, 'KJ-ROSTER-CHECK');
    }
  }

  async receive(event: NostrEvent): Promise<void> {
    // A welcome can arrive before the relay acknowledges our join publication.
    await this.idle;
    return this.exclusive(async () => {
      let message;
      try {
        message = this.inbox.receive(event, this.env.now());
      } catch (error) {
        if (error instanceof IgnoredEnvelope) return;
        throw error;
      }
      const body = message.body;
      // A fresh join identity cannot belong to a control cycle that predates
      // its creator-authenticated welcome. Rosters use their explicit sequence.
      if (
        message.channel === 'pool' &&
        body.type !== 'roster' &&
        this.welcomeCreatedAt !== undefined &&
        message.createdAt < this.welcomeCreatedAt
      )
        return;
      await this.applyMessage(body, message.createdAt);
    });
  }

  private async applyMessage(body: Readonly<Record<string, unknown>>, createdAt: number): Promise<void> {
    switch (body.type) {
      case 'welcome': {
        this.require(['joining']);
        if (this.terms.v === 6 && body.terms !== termsHash(this.terms)) throw new Error('Welcome changed the pool terms');
        // Kilowallet serializes this scalar with BigInteger.toString(16), without leading zeros.
        // Normalize only this field; all other protocol hex remains canonical.
        if (typeof body.pool_secret !== 'string' || !/^[0-9a-f]{1,64}$/.test(body.pool_secret)) throw new Error('Invalid welcome');
        const poolSecret = hex(body.pool_secret.padStart(64, '0'), 32);
        try {
          if (
            !ecc.isPrivate(poolSecret) ||
            Buffer.from(ecc.pointFromScalar(poolSecret, true)!.slice(1)).toString('hex') !== this.terms.public_key ||
            typeof body.token !== 'string' ||
            !/^[0-9a-f]{32,128}$/.test(body.token) ||
            !Number.isSafeInteger(body.seq) ||
            (body.seq as number) < 0
          )
            throw new Error('Invalid welcome');
          await this.save({
            ...this.state,
            phase: 'open',
            welcomedAt: createdAt,
            poolSecret: poolSecret.toString('hex'),
            token: body.token,
            sequence: (body.seq as number) - 1,
          });
          this.inbox.installPoolSecret(poolSecret);
          this.welcomeCreatedAt = createdAt;
        } finally {
          poolSecret.fill(0);
        }
        break;
      }
      case 'reject':
      case 'abort': {
        if (this.terms.v === 6 && ['signed', 'uncertain'].includes(this.round.snapshot().phase)) break;
        if (this.state.phase === 'aborted') break;
        const terminalCause: TerminalCause = body.type === 'reject' ? 'creator-rejected' : 'creator-aborted';
        await this.round.cancel();
        await this.save({
          ...this.state,
          phase: 'aborted',
          terminalCause,
          terminalReason: body.type === 'reject' ? rejectionReason(body.reason) : undefined,
        });
        break;
      }
      case 'roster': {
        if (!Number.isSafeInteger(body.seq) || (body.seq as number) < 0) throw new Error('Invalid roster sequence');
        // History and freshly re-encrypted duplicates cannot roll back a roster.
        // Only a newer sequence proceeds to ownership and chain validation.
        if ((body.seq as number) <= this.state.sequence) break;
        if (!['open', 'voting'].includes(this.state.phase)) break;
        this.requireOpenPool();
        const seats = await this.checkedSeats(body.seats, body.seq as number);
        const next: SessionState = {
          ...this.state,
          seats,
          lastRosterFailure: undefined,
          lastRosterFailureInput: undefined,
          sequence: body.seq as number,
        };
        if (this.terms.v === 6) {
          const pending = next.pendingAsyncVote;
          await this.save(next);
          if (pending && pending.seq <= next.sequence) await this.applyAsyncVote(pending);
          break;
        }
        // A fresh pool subscription can return stored vote_open before roster
        // (NIP-01 newest-first history, including timestamp ties). Accept the
        // vote only after all roster/ownership/chain checks, in one durable save.
        const queued = new Map(this.followingVotes);
        // Replay may begin with an expired cycle or an absent caller. Such a
        // request must not invalidate an otherwise verified roster or block a
        // later eligible request. The same strict eligibility checks apply to
        // every initial and following vote before any can become active.
        for (const vote of this.pendingInitialVotes.values()) {
          if (this.liveVote(vote)) queued.set(vote.voteId, vote);
        }
        const promoted = this.followingState(next, queued);
        await this.save(promoted.next);
        this.followingVotes = promoted.following;
        this.pendingInitialVotes.clear();
        break;
      }
      case 'vote_open': {
        if (this.terms.v === 6) {
          const { n, seq, deadline } = body;
          if (
            !Number.isSafeInteger(n) ||
            Number(n) <= 0 ||
            !Number.isSafeInteger(seq) ||
            Number(seq) < 0 ||
            !Number.isSafeInteger(deadline) ||
            Number(deadline) > Math.min(this.terms.async.final, createdAt + this.terms.async.vote)
          )
            break;
          await this.applyAsyncVote({
            n: Number(n),
            seq: Number(seq),
            deadline: Number(deadline),
            voteId: identifier(body.vote_id),
            by: hex(body.by as string, 32).toString('hex'),
          });
          break;
        }
        if (!['open', 'voting'].includes(this.state.phase)) break;
        const vote = {
          by: hex(body.by as string, 32).toString('hex'),
          voteId: identifier(body.vote_id),
          createdAt,
        };
        if (vote.voteId === this.state.voteId || this.state.retiredVoteIds?.includes(vote.voteId)) break;
        if (this.state.phase === 'voting' || this.state.seats.length > 0) {
          // A creator vote may precede either the current vote's cancellation
          // or a newer roster. Retain it without activating an unverified caller.
          this.requireOpenPool();
          const pending = this.followingVotes.get(vote.voteId);
          if (pending) {
            if (pending.by !== vote.by) throw new Error('Conflicting pending vote identity');
            break;
          }
          if (!this.liveVote(vote)) break;
          if (this.state.phase === 'open' && this.canFollowVote(vote)) await this.save(this.votingState(this.state, vote));
          else {
            if (this.followingVotes.size >= 32) throw new Error('Pending vote limit');
            this.followingVotes.set(vote.voteId, vote);
          }
          break;
        }
        this.require(['open']);
        if (this.state.seats.length === 0) {
          // Distinct creator vote IDs are replayed cycles, not an identity
          // conflict. Bound them without activating any before the roster.
          const pending = this.pendingInitialVotes.get(vote.voteId);
          if (pending) {
            if (vote.by !== pending.by) throw new Error('Conflicting initial vote identity');
            break;
          }
          if (this.pendingInitialVotes.size >= 32) throw new Error('Initial vote limit');
          this.pendingInitialVotes.set(vote.voteId, vote);
          break;
        }
        await this.save(this.votingState(this.state, vote));
        break;
      }
      case 'vote_ack': {
        if (
          this.terms.v !== 6 ||
          this.state.phase !== 'voting' ||
          body.n !== this.state.voteNumber ||
          body.vote_id !== this.state.voteId ||
          body.token_hash !== this.ownSeat().token_hash ||
          body.status !== 'recorded' ||
          this.state.closingResponse?.voteId !== this.state.voteId ||
          body.accept !== this.state.closingResponse?.accept
        )
          break;
        await this.save({ ...this.state, acknowledgedVote: this.state.voteId });
        break;
      }
      case 'state': {
        if (this.terms.v === 6) await this.applySnapshot(body, createdAt);
        break;
      }
      case 'reopen': {
        if (this.terms.v === 6) {
          if (
            !['open', 'voting', 'closing'].includes(this.state.phase) ||
            !Number.isSafeInteger(body.n) ||
            Number(body.n) < (this.state.voteNumber ?? 0) ||
            Number(body.n) <= (this.state.endedVoteNumber ?? 0) ||
            !['declined', 'withdrawn', 'timeout', 'outputs_timeout', 'roster_changed'].includes(String(body.outcome))
          )
            break;
          const voteId = identifier(body.vote_id);
          if (
            body.n === this.state.voteNumber &&
            (voteId !== this.state.voteId || (this.state.phase === 'closing' && body.round_id !== this.state.roundId))
          )
            break;
          await this.save({
            ...this.state,
            phase: 'open',
            endedVoteNumber: Number(body.n),
            voteId: undefined,
            closingResponse: undefined,
            acknowledgedVote: undefined,
            roundId: undefined,
            outputs: undefined,
            outputNotBefore: undefined,
            deadline: this.terms.async.final,
          });
          break;
        }
        if (!['open', 'voting'].includes(this.state.phase)) break;
        const voteId = identifier(body.vote_id);
        const retired = this.state.retiredVoteIds ?? [];
        if (retired.includes(voteId)) break;
        this.requireOpenPool();
        // Do not evict cancellations: replay must never revive an ended vote.
        // Bound this encrypted metadata independently of the envelope cache.
        if (retired.length >= 256) throw new Error('Session vote history limit');
        const active = this.state.voteId === voteId;
        const following = new Map(this.followingVotes);
        following.delete(voteId);
        const next: SessionState = {
          ...this.state,
          retiredVoteIds: [...retired, voteId],
          ...(active
            ? {
                phase: 'open',
                voteId: undefined,
                deadline: this.round.snapshot().deadline,
              }
            : {}),
        };
        const promoted = this.followingState(next, following);
        // Cancellation and promotion are one durable transition. Failed saves
        // leave both the active vote and the pending queue unchanged.
        await this.save(promoted.next);
        this.followingVotes = promoted.following;
        // Cancellation may precede vote_open or its required roster. Clear a
        // matching pending request only after the cancellation is durable.
        this.pendingInitialVotes.delete(voteId);
        break;
      }
      case 'closing': {
        if (
          this.terms.v === 6 &&
          (this.state.phase !== 'voting' ||
            body.n !== this.state.voteNumber ||
            body.vote_id !== this.state.voteId ||
            body.seq !== this.state.voteSequence ||
            body.seq !== this.state.sequence ||
            this.state.closingResponse?.voteId !== this.state.voteId ||
            this.state.closingResponse?.accept !== true ||
            (body.again !== undefined && body.again !== 0))
        )
          break;
        const replacing = this.state.phase === 'closing';
        if (replacing) {
          // Older creators can emit several initial closings before their
          // first relay echo returns. Recover only before receiving any blind
          // signature; intentional roster-shrinking ("again" > 0) is separate.
          // Upstream omits "again" on initial closings, meaning zero.
          if (
            (body.again !== undefined && body.again !== 0) ||
            this.round.snapshot().phase !== 'joined' ||
            this.state.outputSignature ||
            !this.state.outputStates?.length ||
            this.state.outputStates.some(o => o.signature || o.submitted || o.notBefore !== undefined) ||
            this.state.closingCreatedAt === undefined ||
            createdAt <= this.state.closingCreatedAt
          )
            break;
        } else {
          if (!['open', 'voting'].includes(this.state.phase)) break;
          this.requireOpenPool();
        }
        const roundId = identifier(body.round_id);
        const retired = this.state.retiredRoundIds ?? [];
        if (replacing && (roundId === this.state.roundId || retired.includes(roundId))) break;
        if (replacing) {
          this.require(['closing']);
          if (retired.length >= 256) throw new Error('Session closing history limit');
        }
        const seats = await this.checkedSeats(body.seats, this.state.sequence + 1);
        if ((replacing || this.terms.v === 6) && this.rosterCommitment(seats) !== this.rosterCommitment(this.state.seats))
          throw new Error('Replacement closing changed roster');
        if (seats.length < this.terms.min_peers) throw new Error('Too few participants');
        const outputWindow = this.terms.v === 6 ? this.terms.async.outputs : 300;
        const limit = this.terms.v === 6 ? Math.min(this.terms.async.final, createdAt + outputWindow) : createdAt + outputWindow;
        const deadline = this.terms.v === 6 ? body.deadline : (body.deadline ?? limit);
        if (!Number.isSafeInteger(deadline) || (deadline as number) <= this.env.now() || (deadline as number) > limit)
          throw new Error('Invalid closing deadline');
        // Chain checks are asynchronous. Recheck expiry before committing or
        // publishing, and never extend the first output-registration window.
        if (replacing) this.require(['closing']);
        else this.requireOpenPool();
        const reuseBlinding = this.terms.v === 6 && !!this.state.outputStates?.length;
        const outputStates: OutputState[] = reuseBlinding
          ? this.state.outputStates!.map(output => ({
              ...output,
              submitted: false,
              notBefore: output.signature ? this.env.now() + 3 + (this.env.random(1)[0] % 41) : undefined,
            }))
          : replacing
            ? this.state.outputStates!
            : this.mixScripts.map(script => {
                const prepared = prepare(hex(script), this.env.random);
                const blinded = blind(publicKey(this.terms.blind_key), prepared, this.env.random);
                return {
                  script,
                  prepared: prepared.toString('hex'),
                  inverse: blinded.inv.toString(16),
                  blinded: blinded.blinded.toString('hex'),
                };
              });
        await this.save({
          ...this.state,
          phase: 'closing',
          seats,
          lastRosterFailure: undefined,
          lastRosterFailureInput: undefined,
          roundId,
          closingCreatedAt: createdAt,
          ...(replacing ? { retiredRoundIds: [...retired, this.state.roundId!] } : {}),
          deadline: Math.min(deadline as number, this.round.snapshot().deadline, replacing ? this.state.deadline : Infinity),
          ...(reuseBlinding && outputStates.every(o => o.signature)
            ? {
                outputNotBefore: Math.min(...outputStates.map(o => o.notBefore!)),
              }
            : {}),
          prepared: outputStates[0].prepared,
          inverse: outputStates[0].inverse,
          blinded: outputStates[0].blinded,
          outputStates,
        });
        this.require(['closing']);
        if (!reuseBlinding || !this.state.outputSignature) await this.sendBlind();
        break;
      }
      case 'blind_sig': {
        if (
          this.state.phase !== 'closing' ||
          body.token_hash !== this.ownSeat().token_hash ||
          body.round_id !== this.state.roundId ||
          this.state.outputSignature
        )
          return;
        this.require(['closing']);
        const sigs = outputCount(this.terms) > 1 ? body.sigs : [body.sig];
        const pending = this.state.outputStates!;
        if (!Array.isArray(sigs) || sigs.length !== pending.length) throw new Error('Blind signature count mismatch');
        const outputStates = pending.map((output, i) => {
          const sig = finalize(
            publicKey(this.terms.blind_key),
            hex(output.prepared),
            hex(sigs[i] as string),
            BigInt('0x' + output.inverse),
          );
          const entropy = this.env.random(1);
          if (entropy.length !== 1) throw new Error('Invalid entropy');
          return {
            ...output,
            signature: sig.toString('hex'),
            notBefore: this.env.now() + 3 + (entropy[0] % 41),
          };
        });
        await this.save({
          ...this.state,
          outputStates,
          outputSignature: outputStates[0].signature,
          outputNotBefore: Math.min(...outputStates.map(o => o.notBefore)),
        });
        break;
      }
      case 'outputs': {
        if (this.state.phase !== 'closing' || body.round_id !== this.state.roundId) break;
        this.require(['closing']);
        if (
          !this.state.outputSignature ||
          body.round_id !== this.state.roundId ||
          !Array.isArray(body.scripts) ||
          body.scripts.length !== (this.state.seats.length - (isPaymentPool(this.terms) ? 1 : 0)) * outputCount(this.terms) ||
          !body.scripts.every(s => typeof s === 'string' && isType(s, this.terms.script))
        )
          throw new Error('Invalid outputs');
        const outputs = body.scripts as string[],
          next = {
            ...this.state,
            outputs,
            ...(isPaymentPool(this.terms)
              ? {
                  payments: paymentOutputs(body.payments, this.terms.payments!, this.terms.script),
                }
              : {}),
          };
        const p = this.buildPlan(next),
          expected = await this.reviewContext();
        if (this.terms.v === 6 && this.env.now() >= Math.min(createdAt + this.terms.async.sign, this.terms.async.final)) break;
        await this.round.review(p, expected, this.env.now());
        await this.save({
          ...next,
          phase: 'review',
          deadline: Math.min(
            this.round.snapshot().deadline,
            this.terms.v === 6 ? Math.min(createdAt + this.terms.async.sign, this.terms.async.final) : this.env.now() + 1200,
          ),
        });
        break;
      }
      case 'sig': {
        // Pool history contains signatures from previous rounds. They only
        // have meaning after we have independently reviewed the current plan.
        if (!['review', 'signed'].includes(this.state.phase)) break;
        this.require(['review', 'signed']);
        const p = this.buildPlan(),
          index = p.coins.findIndex(c => outpoint(c) === body.outpoint);
        if (index < 0 || typeof body.sig !== 'string' || !verifySignature(p, index, body.sig))
          throw new Error('Invalid participant signature');
        const old = this.state.signatures[body.outpoint as string];
        if (old && old !== body.sig) throw new Error('Conflicting signature');
        await this.save({
          ...this.state,
          signatures: {
            ...this.state.signatures,
            [body.outpoint as string]: body.sig,
          },
        });
        break;
      }
      // Peer transaction claims are never used as confirmation or to release reservations.
      case 'tx':
        break;
      default:
        break; // Coordinator-only member requests have no participant-side authority.
    }
  }

  private async applyAsyncVote(vote: AsyncVote): Promise<void> {
    const state = this.state;
    if (
      !['open', 'voting', 'closing'].includes(state.phase) ||
      this.round.snapshot().phase !== 'joined' ||
      vote.n <= Math.max(state.voteNumber ?? 0, state.endedVoteNumber ?? 0) ||
      vote.seq < state.sequence ||
      this.env.now() >= vote.deadline
    )
      return;
    if (vote.seq > state.sequence) {
      if (!state.pendingAsyncVote || state.pendingAsyncVote.n < vote.n) await this.save({ ...state, pendingAsyncVote: vote });
      return;
    }
    if (state.seats.length < this.terms.min_peers || !state.seats.some(s => s.token_hash === vote.by)) return;
    const requestedHere =
      vote.by === this.ownSeat().token_hash && state.requestedVote?.voteId === vote.voteId && state.requestedVote.seq === vote.seq;
    await this.save({
      ...state,
      phase: 'voting',
      deadline: vote.deadline,
      voteNumber: vote.n,
      voteSequence: vote.seq,
      voteId: vote.voteId,
      pendingAsyncVote: (state.pendingAsyncVote?.n ?? 0) > vote.n ? state.pendingAsyncVote : undefined,
      closingResponse: requestedHere ? { voteId: vote.voteId, accept: true } : undefined,
      acknowledgedVote: requestedHere ? vote.voteId : undefined,
      roundId: undefined,
      outputNotBefore: undefined,
    });
  }

  private async applySnapshot(body: Readonly<Record<string, unknown>>, createdAt: number): Promise<void> {
    if (
      this.terms.v !== 6 ||
      !this.state.token ||
      !Number.isSafeInteger(body.n) ||
      Number(body.n) <= (this.state.snapshotNumber ?? 0) ||
      body.final !== this.terms.async.final ||
      !Array.isArray(body.replay) ||
      body.replay.length > 6
    )
      return;
    const allowed = new Set(['roster', 'vote_open', 'closing', 'outputs', 'reopen', 'abort']);
    // A snapshot can replay only the creator's normal control messages, never a local vote or signing consent.
    for (const item of body.replay) {
      if (!item || !Number.isSafeInteger(item.at) || item.at < 0 || item.at > createdAt + 60 || !item.msg || !allowed.delete(item.msg.type))
        throw new Error('Invalid snapshot replay');
    }
    for (const item of body.replay) {
      if (this.welcomeCreatedAt === undefined || item.at >= this.welcomeCreatedAt || item.msg.type === 'roster') {
        await this.applyMessage(item.msg, item.at);
      }
    }
    const sign = body.sign as { sigs?: Record<string, unknown> } | undefined;
    if (sign?.sigs && ['review', 'signed'].includes(this.state.phase)) {
      const entries = Object.entries(sign.sigs);
      if (entries.length > this.terms.max_peers * this.terms.max_inputs) throw new Error('Invalid snapshot signatures');
      for (const [point, sig] of entries) await this.applyMessage({ type: 'sig', outpoint: point, sig }, createdAt);
    }
    const vote = body.vote as { vote_id?: string; n?: number; seq?: number; accepted?: unknown[] } | undefined;
    const acknowledged =
      this.state.closingResponse?.accept === true &&
      this.state.phase === 'voting' &&
      vote &&
      vote.vote_id === this.state.voteId &&
      vote.n === this.state.voteNumber &&
      vote.seq === this.state.voteSequence &&
      Array.isArray(vote.accepted) &&
      vote.accepted.includes(this.ownSeat().token_hash);
    await this.save({
      ...this.state,
      snapshotNumber: Number(body.n),
      ...(acknowledged ? { acknowledgedVote: this.state.voteId } : {}),
    });
  }

  async requestSync(): Promise<void> {
    return this.exclusive(async () => {
      if (this.terms.v !== 6 || !this.state.token) throw new Error('No asynchronous membership');
      const at = this.env.now();
      await this.publish({
        type: 'sync',
        token_hash: this.ownSeat().token_hash,
        at,
        mac: memberMac(this.state.token, 'sync', at),
      });
    });
  }

  async requestClose(): Promise<void> {
    return this.exclusive(async () => {
      this.require(['open']);
      if (this.state.seats.length < this.terms.min_peers) throw new Error('Too few participants');
      const voteId = Buffer.from(this.env.random(8)).toString('hex');
      identifier(voteId);
      if (this.terms.v === 6) await this.save({ ...this.state, requestedVote: { voteId, seq: this.state.sequence } });
      await this.publish({
        type: 'close_request',
        token_hash: this.ownSeat().token_hash,
        vote_id: voteId,
        mac: memberMac(this.state.token!, 'close', voteId),
      });
    });
  }

  async retrySignatures(): Promise<void> {
    return this.exclusive(async () => {
      this.require(['signed']);
      const p = this.buildPlan();
      for (const coin of this.seat.coins) {
        const id = outpoint(coin),
          sig = this.state.signatures[id],
          index = p.coins.findIndex(c => outpoint(c) === id);
        if (!sig || !verifySignature(p, index, sig)) throw new Error('No persisted signature to retry');
        await this.publish({ type: 'sig', outpoint: id, sig });
      }
      await this.save({ ...this.state, ownSignaturesAcknowledged: true });
    });
  }

  private rosterCommitment(seats: Seat[]): string {
    // Proofs are validated above; alternative valid proof encodings do not
    // change a seat's commitment. Ignore ordering, but bind every input/change.
    return JSON.stringify(
      seats
        .map(s => [
          s.token_hash,
          s.join_pub,
          s.coins.map(c => [c.txid, c.vout, c.value, c.pubkey, c.type]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
          s.change_script,
          s.change_value,
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
  }

  private async sendBlind(): Promise<void> {
    await this.publish({
      type: 'blind',
      token_hash: this.ownSeat().token_hash,
      round_id: this.state.roundId,
      blinded: outputCount(this.terms) > 1 ? this.state.outputStates!.map(o => o.blinded) : this.state.blinded,
      mac: memberMac(
        this.state.token!,
        'blind',
        this.state.roundId!,
        hash(Buffer.concat(this.state.outputStates!.map(o => hex(o.blinded)))).toString('hex'),
      ),
    });
  }

  async retryBlind(): Promise<void> {
    return this.exclusive(async () => {
      this.require(['closing']);
      if (!this.state.outputSignature) await this.sendBlind();
    });
  }

  async submitOutput(): Promise<void> {
    return this.exclusive(async () => {
      this.require(['closing']);
      if (!this.state.outputSignature || this.env.now() < this.state.outputNotBefore!) throw new Error('Output is not ready');
      const pending = this.state.outputStates!;
      for (let i = 0; i < pending.length; i++) {
        const output = pending[i];
        if (output.submitted || this.env.now() < output.notBefore!) continue;
        await this.publish(
          {
            type: 'output',
            round_id: this.state.roundId,
            script: output.script,
            prefix: output.prepared.slice(0, 64),
            sig: output.signature,
          },
          true,
        );
        const outputStates = this.state.outputStates!.map((o, index) => (index === i ? { ...o, submitted: true } : o));
        const remaining = outputStates.filter(o => !o.submitted);
        await this.save({
          ...this.state,
          outputStates,
          outputNotBefore: remaining.length ? Math.min(...remaining.map(o => o.notBefore!)) : undefined,
        });
      }
    });
  }

  async vote(accept: boolean): Promise<void> {
    return this.exclusive(async () => {
      this.require(['voting']);
      if (this.terms.v === 6) {
        if (this.state.voteSequence !== this.state.sequence) throw new Error('Vote roster changed');
        const previous = this.state.closingResponse;
        if (previous && (previous.voteId !== this.state.voteId || previous.accept !== accept)) throw new Error('Vote already answered');
        await this.save({
          ...this.state,
          closingResponse: { voteId: this.state.voteId!, accept },
        });
      }
      await this.publish({
        type: 'vote',
        token_hash: this.ownSeat().token_hash,
        vote_id: this.state.voteId,
        accept,
        mac: memberMac(this.state.token!, 'vote', this.state.voteId!, accept),
      });
      // Relay publication is not proof that the creator accepted or counted the vote.
      if (this.terms.v !== 6)
        await this.save({
          ...this.state,
          closingResponse: { voteId: this.state.voteId!, accept },
        });
    });
  }

  private buildPlan(state = this.state): Plan {
    if (!state.outputs) throw new Error('Outputs missing');
    return plan(
      state.seats.flatMap(s => s.coins),
      state.outputs,
      state.seats.filter(s => s.change_value > 0).map(s => ({ script: s.change_script, value: s.change_value })),
      this.terms.denomination,
      outputCount(this.terms),
      isPaymentPool(this.terms) ? paymentOutputs(state.payments, this.terms.payments!, this.terms.script) : [],
    );
  }

  private async reviewContext(): Promise<Review> {
    const coins = this.state.seats.flatMap(s => s.coins),
      chain = await this.env.observe(coins);
    // Recheck chain and ownership immediately before approving any signature operation.
    const seats = this.state.seats.map(s => ({ ...s, coin: s.coins[0] }));
    validateRoster({ type: 'roster', seq: this.state.sequence + 1, seats }, this.terms, {
      previousSeq: this.state.sequence,
      ownSeat: this.ownSeat(),
      walletOutpoints: this.env.walletOutpoints(),
      chain,
      now: this.env.now(),
    });
    return {
      mine: this.seat.coins,
      mixScript: this.mixScripts[0],
      mixScripts: this.mixScripts,
      changeScript: this.seat.change_script || undefined,
      maxFee: this.maxFee,
      feeRate: this.terms.fee_rate,
      seatInputs: this.state.seats.map(s => s.coins.length),
      ...(isPaymentPool(this.terms)
        ? {
            paymentPool: {
              amounts: this.terms.payments!,
              creatorIndex: this.state.seats.findIndex(s => s.join_pub === this.terms.public_key),
              changes: this.state.seats
                .filter(s => s.change_value > 0)
                .map(s => ({
                  script: s.change_script,
                  value: s.change_value,
                })),
            },
          }
        : {}),
      verified: chain,
    };
  }

  async signApproved(commitment: string, signer: (p: Plan, mine: Seat['coins']) => Promise<Map<string, string>>): Promise<void> {
    return this.exclusive(async () => {
      this.require(['review']);
      const p = this.buildPlan();
      const checked = await this.round.review(p, await this.reviewContext(), this.env.now());
      if (checked.commitment !== commitment) throw new Error('Displayed review changed');
      await this.round.approve(commitment, this.env.now());
      await this.round.beforeSigning(commitment, this.env.now());
      // Persist both journals before invoking spending-key code. Any failure leaves reservations locked.
      await this.save({ ...this.state, phase: 'signed' });
      const signatures = await signer(p, this.seat.coins);
      if (signatures.size !== this.seat.coins.length) throw new Error('Missing own signature');
      for (const coin of this.seat.coins) {
        const id = outpoint(coin),
          sig = signatures.get(id),
          index = p.coins.findIndex(c => outpoint(c) === id);
        if (!sig || !verifySignature(p, index, sig)) throw new Error('Invalid own signature');
      }
      await this.save({
        ...this.state,
        signatures: {
          ...this.state.signatures,
          ...Object.fromEntries(signatures),
        },
      });
      for (const [id, sig] of signatures) await this.publish({ type: 'sig', outpoint: id, sig });
      await this.save({ ...this.state, ownSignaturesAcknowledged: true });
    });
  }

  reviewSummary(): { count: number; amount: number; total: number; change: number } | undefined {
    if (!['review', 'signed'].includes(this.state.phase) || !this.round.snapshot().commitment) return undefined;
    const count = outputCount(this.terms);
    return {
      count,
      amount: this.terms.denomination,
      total: count * this.terms.denomination,
      change: this.seat.change_value,
    };
  }

  reviewed(): Journal {
    return this.round.snapshot();
  }

  completedTransaction(): string {
    this.require(['signed']);
    return assemble(this.buildPlan(), new Map(Object.entries(this.state.signatures)));
  }

  async cancel(): Promise<void> {
    // The client closes the relay first. Let the active action settle before
    // deciding whether its coins are unsigned or must remain reserved. A handler
    // already waiting on that action may acquire the session first, so recheck.
    while (this.busy) await this.idle;
    return this.exclusive(async () => {
      // The reservation journal can commit before the encrypted terminal write
      // fails. A later Stop must finish cleanup without re-cancelling that
      // already-aborted journal. Signed/uncertain reservations still use the
      // round's conservative cancellation path and are never released here.
      if (this.round.snapshot().phase !== 'aborted') await this.round.cancel();
      try {
        await this.save({ ...this.state, phase: 'aborted' });
      } finally {
        // Once journal cancellation is durable, late messages cannot revive
        // this attempt, even if native encrypted storage is unavailable.
        this.pendingInitialVotes.clear();
        this.followingVotes.clear();
        this.inbox.close();
        this.joinSecret.fill(0);
      }
    });
  }
}
