import { UnknownBroadcastOutcome } from '../class/btc/broadcast-error';
import { verifyPublicExclusiveSeparation, verifyPublicFundingSeparation } from '../class/xbt/separation-service';
import {
  assertStandardHardwareReleased,
  assertStandardHardwareSendAvailable,
  assertStandardHardwareResult,
  requestFundingInputs,
  verifyStandardHardwareFunding,
  type ExclusiveAncestry,
} from '../class/xbt/standard-hardware';
import { Psbt } from 'bitcoinjs-lib';
import { validateBackupServers, serverKey } from '../class/xbt/server-backups';
import BigNumber from 'bignumber.js';
import * as bitcoin from 'bitcoinjs-lib';
import DefaultPreference from 'react-native-default-preference';
import RNFS from 'react-native-fs';
import Realm from 'realm';
import { openSecureRealm } from './secure-realm';
import { capSuggestedFeeRate } from '../class/xbt/fee-policy';
import { parseVerifiedParentTransaction } from '../class/xbt/verified-transaction';
import { isCoinbaseTransaction } from '../class/xbt/coinbase-maturity';
import { sha256 as _sha256 } from '@noble/hashes/sha256';

import type { WatchOnlyWallet } from '../class/wallets/watch-only-wallet';
import type { LegacyWallet as LegacyWalletT } from '../class/wallets/legacy-wallet';
import type { SegwitBech32Wallet as SegwitBech32WalletT } from '../class/wallets/segwit-bech32-wallet';
import type { SegwitP2SHWallet as SegwitP2SHWalletT } from '../class/wallets/segwit-p2sh-wallet';
import type { TaprootWallet as TaprootWalletT } from '../class/wallets/taproot-wallet';
import presentAlert from '../components/Alert';
import loc from '../loc';
import { isXbtMainnetCheckpointHeader, XBT_MAINNET_CHECKPOINT_HEIGHT } from '../class/xbt/electrum-checkpoint';
import { assertXbtUnifiedTransaction } from '../class/xbt/broadcast-validation';
import { GROUP_IO_BLUEWALLET } from './currency';
import { classifyElectrumConnectionError, ElectrumConnectionResult } from './electrum-connection-error';
import { XBT_ELECTRUM_PRESETS } from '../class/xbt/electrum-presets';
import { ElectrumServerItem } from '../screen/settings/ElectrumSettings';
import { triggerWarningHapticFeedback } from './hapticFeedback';
import { AlertButton } from 'react-native';
import { uint8ArrayToHex, stringToUint8Array, hexToUint8Array } from './uint8array-extras/index';

const ElectrumClient = require('electrum-client');
const net = require('net');
const tls = require('tls');

type Utxo = {
  height: number;
  value: number;
  address: string;
  txid: string;
  vout: number;
  wif?: string;
};

export type ElectrumTransaction = {
  rawHex?: string;
  txid: string;
  hash: string;
  version: number;
  size: number;
  vsize: number;
  weight: number;
  locktime: number;
  vin: {
    txid: string;
    vout: number;
    scriptSig: { asm: string; hex: string };
    txinwitness: string[];
    sequence: number;
    addresses?: string[];
    value?: number;
  }[];
  vout: {
    value: number;
    n: number;
    scriptPubKey: {
      asm: string;
      hex: string;
      reqSigs: number;
      type: string;
      addresses: string[];
      address?: string;
    };
  }[];
  // Confirmation-only fields: absent on mempool (unconfirmed) responses.
  blockhash?: string;
  confirmations?: number;
  time?: number;
  blocktime?: number;
};

export type ElectrumTransactionWithHex = ElectrumTransaction & {
  hex: string;
};

type MempoolTransaction = {
  height: 0;
  tx_hash: string;
  fee: number;
};

export type Peer = {
  host: string;
  ssl?: number;
  tlsCa?: string;
  tcp?: number;
};

export const ELECTRUM_HOST = 'electrum_host';
export const ELECTRUM_TCP_PORT = 'electrum_tcp_port';
export const ELECTRUM_SSL_PORT = 'electrum_ssl_port';
export const ELECTRUM_TLS_CA = 'electrum_tls_ca';
export const ELECTRUM_SERVER_HISTORY = 'electrum_server_history';
export const ELECTRUM_BACKUP_SERVERS = 'electrum_backup_servers';
export const validateBackupConfiguration = validateBackupServers;
const ELECTRUM_CONNECTION_DISABLED = 'electrum_disabled';
// RedWallet must be configured with an XBT-compatible Electrum server.
// Do not ship Bitcoin public peers or silently fall back to a different chain.
const DEFAULT_SERVER_DECLINED = 'electrum_default_server_declined';
export const hardcodedPeers: Peer[] = [];
export const suggestedServers: Peer[] = XBT_ELECTRUM_PRESETS.map(peer => ({ ...peer }));

let mainClient: typeof ElectrumClient | undefined;
let serverName: string | false = false;
let disableBatching: boolean = false;
let latestBlock: { height: number; time: number } | { height: undefined; time: undefined } = {
  height: undefined,
  time: undefined,
};

// --- Single source of truth for connection liveness -----------------------------
// We previously tracked `mainConnected` (boolean) separately from the client's own
// `mainClient.status`. They drifted on iOS suspend/resume: a transient `ping()`
// failure cleared the flag while the socket was still alive, then `waitTillConnected`
// blocked for ~30s on the stale flag and surfaced a false network-error alert. The
// state machine + `ensureConnected()` below is the only place that mutates the
// connection lifecycle, and UI is driven by subscribing to state changes.

export type ConnectionState = 'disabled' | 'disconnected' | 'connecting' | 'connected';
let connState: ConnectionState = 'disconnected';
type ConnectionListener = (state: ConnectionState) => void;
const connectionListeners = new Set<ConnectionListener>();

function setConnectionState(next: ConnectionState): void {
  if (connState === next) return;
  connState = next;
  for (const l of connectionListeners) {
    try {
      l(next);
    } catch (e) {
      console.warn('[electrum] connection listener threw:', e);
    }
  }
}

/** Current connection state for UI. */
export function getConnectionState(): ConnectionState {
  return connState;
}

/** Subscribe to state changes. Returns an unsubscribe function. */
export function subscribeConnectionState(listener: ConnectionListener): () => void {
  connectionListeners.add(listener);
  return () => {
    connectionListeners.delete(listener);
  };
}

/** Convenience: `true` iff a usable Electrum connection is currently believed to exist. */
export function isConnected(): boolean {
  return connState === 'connected';
}

// --- Connection lifecycle internals ---------------------------------------------
/** One liveness check (`server_ping`) wall-time before giving up and marking the socket dead. */
const PING_TIMEOUT_MS = 5_000;
/** One full connect attempt (TLS + `server_version` handshake) wall-time before retrying. */
const CONNECT_ATTEMPT_TIMEOUT_MS = 10_000;
/** Reconnect attempts inside a single `ensureConnected()` call before declaring failure. */
const CONNECT_MAX_ATTEMPTS = 5;
/** Backoff between attempts to avoid hammering a flaky server. */
const CONNECT_BACKOFF_MS = 500;
/** Delay before the auto-reconnect triggered by a live-socket `onError`. Onions are slower. */
const RECONNECT_ONION_DELAY_MS = 4_000;
const RECONNECT_TCP_DELAY_MS = 500;

/** Max wall time one `ensureConnected()` call may take when no live socket exists. */
export const ENSURE_CONNECTED_MAX_WALL_MS =
  CONNECT_MAX_ATTEMPTS * CONNECT_ATTEMPT_TIMEOUT_MS + (CONNECT_MAX_ATTEMPTS - 1) * CONNECT_BACKOFF_MS;

/** Coalesces concurrent `ensureConnected()` callers — at most one connect attempt at a time. */
let ensureInFlight: Promise<boolean> | null = null;
/** If any coalesced caller asked for the failure alert, honour it once the in-flight attempt finishes. */
let ensureInFlightShowAlert = false;

/**
 * Bumps every time the caller asks us to abandon the current connection
 * (`forceDisconnect()` or user disabling Electrum). In-flight `ensureConnected()`
 * checks this between attempts so it can bail out promptly instead of racing back
 * to `connected` after a disconnect was requested.
 */
let disconnectGeneration = 0;
const txhashHeightCache: Record<string, number> = {};
let _realm: Realm | undefined;

function bitcoinjs_crypto_sha256(buffer: Uint8Array): Uint8Array {
  return _sha256(buffer);
}

async function _getRealm() {
  if (_realm) return _realm;

  const cacheFolderPath = RNFS.CachesDirectoryPath; // Path to cache folder
  const password = uint8ArrayToHex(bitcoinjs_crypto_sha256(stringToUint8Array('fyegjitkyf[eqjnc.lf')));
  const buf = hexToUint8Array(password + password);
  const encryptionKey = Int8Array.from(buf);
  const path = `${cacheFolderPath}/electrumcache.realm`; // Use cache folder path

  const schema = [
    {
      name: 'Cache',
      primaryKey: 'cache_key',
      properties: {
        cache_key: { type: 'string', indexed: true },
        cache_value: 'string', // stringified json
      },
    },
  ];

  // @ts-ignore schema doesn't match Realm's schema type
  _realm = await openSecureRealm({
    // @ts-ignore schema string literals are widened by the legacy declaration
    schema,
    path,
    encryptionKey,
    excludeFromIcloudBackup: true,
  });

  return _realm;
}

export const getPreferredServer = async (): Promise<ElectrumServerItem | undefined> => {
  try {
    await DefaultPreference.setName(GROUP_IO_BLUEWALLET);
    const host = (await DefaultPreference.get(ELECTRUM_HOST)) as string;
    const tcpPort = await DefaultPreference.get(ELECTRUM_TCP_PORT);
    const sslPort = await DefaultPreference.get(ELECTRUM_SSL_PORT);
    const tlsCa = (await DefaultPreference.get(ELECTRUM_TLS_CA)) as string | undefined;

    console.log('[electrum] Getting preferred server:', {
      host,
      tcpPort,
      sslPort,
    });

    if (!host) {
      if (!tcpPort && !sslPort && !tlsCa && !(await DefaultPreference.get(DEFAULT_SERVER_DECLINED))) {
        return { ...XBT_ELECTRUM_PRESETS[0] };
      }
      return;
    }

    return {
      host,
      tcp: tcpPort ? Number(tcpPort) : undefined,
      ssl: sslPort ? Number(sslPort) : undefined,
      tlsCa: sslPort ? tlsCa : undefined,
    };
  } catch (error) {
    console.error('[electrum] Error in getPreferredServer:', error);
    return undefined;
  }
};

export const removePreferredServer = async () => {
  try {
    await DefaultPreference.setName(GROUP_IO_BLUEWALLET);
    console.log('[electrum] Removing preferred server');
    await DefaultPreference.set(DEFAULT_SERVER_DECLINED, '1');
    await DefaultPreference.clear(ELECTRUM_HOST);
    await DefaultPreference.clear(ELECTRUM_TCP_PORT);
    await DefaultPreference.clear(ELECTRUM_SSL_PORT);
    await DefaultPreference.clear(ELECTRUM_TLS_CA);
  } catch (error) {
    console.error('[electrum] Error in removePreferredServer:', error);
  }
};

export async function isDisabled(): Promise<boolean> {
  let result;
  try {
    await DefaultPreference.setName(GROUP_IO_BLUEWALLET);
    const savedValue = await DefaultPreference.get(ELECTRUM_CONNECTION_DISABLED);
    console.log('[electrum] Getting Electrum connection disabled state:', savedValue);
    if (savedValue === null) {
      result = false;
    } else {
      result = savedValue;
    }
  } catch (error) {
    console.error('[electrum] Error getting Electrum connection disabled state:', error);
    result = false;
  }
  return !!result;
}

export async function setDisabled(disabled = true) {
  await DefaultPreference.setName(GROUP_IO_BLUEWALLET);
  console.log('[electrum] Setting Electrum connection disabled state to:', disabled);
  const result = await DefaultPreference.set(ELECTRUM_CONNECTION_DISABLED, disabled ? '1' : '');
  // Disabling must abort any in-flight ensureConnected() and tear down the live
  // socket so callers don't have to remember to pair this with forceDisconnect().
  // Without bumping the generation, an in-flight connect could race back to
  // 'connected' after the user toggled Electrum off.
  if (disabled) {
    disconnectGeneration += 1;
    if (mainClient) {
      try {
        mainClient.close();
      } catch {}
      mainClient = undefined;
    }
    setConnectionState('disabled');
  }
  return result;
}

async function getSavedPeer(): Promise<Peer | null> {
  try {
    await DefaultPreference.setName(GROUP_IO_BLUEWALLET);
    const host = (await DefaultPreference.get(ELECTRUM_HOST)) as string;
    const tcpPort = await DefaultPreference.get(ELECTRUM_TCP_PORT);
    const sslPort = await DefaultPreference.get(ELECTRUM_SSL_PORT);
    const tlsCa = (await DefaultPreference.get(ELECTRUM_TLS_CA)) as string | undefined;

    console.log('[electrum] Getting saved peer:', { host, tcpPort, sslPort });

    if (!host) {
      if (!tcpPort && !sslPort && !tlsCa && !(await DefaultPreference.get(DEFAULT_SERVER_DECLINED))) {
        return { ...XBT_ELECTRUM_PRESETS[0] };
      }
      return null;
    }

    if (sslPort) {
      return { host, ssl: Number(sslPort), tlsCa };
    }

    if (tcpPort) {
      return { host, tcp: Number(tcpPort) };
    }

    return null;
  } catch (error) {
    console.error('[electrum] Error in getSavedPeer:', error);
    return null;
  }
}

/** Backups are explicit opt-in configuration, never inferred from server history. */
export async function getBackupServers(): Promise<Peer[]> {
  await DefaultPreference.setName(GROUP_IO_BLUEWALLET);
  const raw = await DefaultPreference.get(ELECTRUM_BACKUP_SERVERS);
  if (!raw) return [];
  if (typeof raw !== 'string') throw new Error('Invalid backup server configuration');
  return validateBackupServers(JSON.parse(raw));
}

export async function setBackupServers(peers: Peer[]): Promise<void> {
  const validated = validateBackupServers(peers);
  await DefaultPreference.setName(GROUP_IO_BLUEWALLET);
  await DefaultPreference.set(ELECTRUM_BACKUP_SERVERS, JSON.stringify(validated));
  forceDisconnect();
}

async function connectionCandidates(): Promise<Peer[]> {
  const primary = await getSavedPeer();
  // An explicitly removed or incomplete primary requires setup; never substitute a public server.
  if (!primary) return [];
  const backups = await getBackupServers();
  return [primary, ...backups.filter(peer => serverKey(peer) !== serverKey(primary))];
}

function scheduleReconnectFromClient(client: typeof ElectrumClient, usingPeer: Peer, reason: string): void {
  if (connState !== 'connected' || mainClient !== client) return;

  console.log(`[electrum] scheduling Electrum reconnect after ${reason}`);
  try {
    // Also neutralises electrum-client's own timers/reconnect hooks for this instance.
    client.close();
  } catch {}
  if (mainClient === client) mainClient = undefined;
  setConnectionState('disconnected');

  const delay = usingPeer.host.endsWith('.onion') ? RECONNECT_ONION_DELAY_MS : RECONNECT_TCP_DELAY_MS;
  const generationAtSchedule = disconnectGeneration;
  setTimeout(() => {
    if (generationAtSchedule !== disconnectGeneration) return;
    // eslint-disable-next-line @typescript-eslint/no-use-before-define -- defined later in file
    ensureConnected().catch(() => {
      /* ensureConnected never throws, but be defensive */
    });
  }, delay);
}

async function boundedRequest<T>(request: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Electrum request timeout')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * One connect attempt: build a fresh `ElectrumClient`, run the version handshake,
 * subscribe to headers. No retries, no UI side effects. Returns the peer used
 * (for caller-side telemetry/alerts) and whether the attempt succeeded.
 */
async function attemptConnectOnce(usingPeer: Peer | undefined): Promise<{
  ok: boolean;
  peer?: Peer;
  missingPeer?: boolean;
}> {
  if (!usingPeer) return { ok: false, missingPeer: true };
  console.log('[electrum] Using peer:', {
    host: usingPeer.host,
    port: usingPeer.ssl || usingPeer.tcp,
  });

  // Drop any prior client before allocating a new one. Closing also neutralises
  // electrum-client's internal `reconnect()` loop on the old instance.
  if (mainClient) {
    try {
      mainClient.close();
    } catch {}
    mainClient = undefined;
  }

  let client: typeof ElectrumClient | undefined;
  try {
    console.log('[electrum] begin connection:', {
      host: usingPeer.host,
      port: usingPeer.ssl || usingPeer.tcp,
    });
    client = new ElectrumClient(
      net,
      tls,
      usingPeer.ssl || usingPeer.tcp,
      usingPeer.host,
      usingPeer.ssl ? 'tls' : 'tcp',
      usingPeer.ssl && usingPeer.tlsCa ? { ca: usingPeer.tlsCa } : undefined,
    );
    mainClient = client;

    // Live-socket errors after a successful handshake: schedule a single
    // `ensureConnected()` (deduped). Errors during this attempt's own handshake
    // are caught below — we must not double-handle them here.
    client.onError = function (e: { message: string }) {
      console.log('[electrum] electrum mainClient.onError():', e.message);
      scheduleReconnectFromClient(client, usingPeer, 'socket error');
    };

    const ver = await boundedRequest<[string, string]>(
      client.initElectrum(
        { client: 'bluewallet', version: '1.4' },
        {
          maxRetry: 0,
          callback: () => scheduleReconnectFromClient(client, usingPeer, 'socket close'),
        },
      ),
      CONNECT_ATTEMPT_TIMEOUT_MS,
    );

    if (mainClient !== client) {
      // Caller raced `forceDisconnect()` while we were awaiting. Bail.
      try {
        client.close();
      } catch {}
      return { ok: false, peer: usingPeer };
    }

    if (ver && ver[0]) {
      console.log('[electrum] connected to ', ver);
      serverName = ver[0];
      const checkpointHeader = await boundedRequest<string>(
        client.blockchainBlock_header(XBT_MAINNET_CHECKPOINT_HEIGHT),
        CONNECT_ATTEMPT_TIMEOUT_MS,
      );
      if (mainClient !== client) return { ok: false, peer: usingPeer };
      if (!isXbtMainnetCheckpointHeader(checkpointHeader)) {
        throw new Error('Electrum server is not on the verified XBT mainnet checkpoint');
      }
      if (ver[0].startsWith('ElectrumPersonalServer') || ver[0].startsWith('electrs') || ver[0].startsWith('Fulcrum')) {
        disableBatching = true;
        const [electrumImplementation, electrumVersion] = ver[0].split(' ');
        switch (electrumImplementation) {
          case 'electrs':
            if (semVerToInt(electrumVersion) >= semVerToInt('0.9.0')) {
              disableBatching = false;
            }
            break;
          case 'electrs-esplora':
            break;
          case 'Fulcrum':
            if (semVerToInt(electrumVersion) >= semVerToInt('1.9.0')) {
              disableBatching = false;
            }
            break;
        }
      }
      const header = await boundedRequest<{ height: number }>(client.blockchainHeaders_subscribe(), CONNECT_ATTEMPT_TIMEOUT_MS);
      if (mainClient !== client) return { ok: false, peer: usingPeer };
      if (header && header.height) {
        latestBlock = {
          height: header.height,
          time: Math.floor(+new Date() / 1000),
        };
      }
      return { ok: true, peer: usingPeer };
    }
    return { ok: false, peer: usingPeer };
  } catch (e) {
    console.log('[electrum] connection failed:', {
      host: usingPeer.host,
      port: usingPeer.ssl || usingPeer.tcp,
    });
    try {
      client?.close();
    } catch {}
    if (mainClient === client && mainClient) {
      try {
        mainClient.close();
      } catch {}
      mainClient = undefined;
    }
    return { ok: false, peer: usingPeer };
  }
}

/** Single liveness check on the current `mainClient`, bounded by `PING_TIMEOUT_MS`. */
async function pingWithTimeout(timeoutMs: number = PING_TIMEOUT_MS): Promise<boolean> {
  if (!mainClient) return false;
  const client = mainClient;
  try {
    await boundedRequest(client.server_ping(), timeoutMs);
    return mainClient === client; // server replied AND client wasn't swapped while we waited
  } catch {
    return false;
  }
}

export type EnsureConnectedOptions = {
  /**
   * Show the legacy "couldn't connect" alert (Try again / Reset / Cancel) on failure.
   * Used only for explicit disconnected help/retry. Startup and background callers
   * leave this false and report connection state without a blocking modal. Other
   * user actions surface their own screen-specific errors.
   */
  showAlertOnFailure?: boolean;
};

/**
 * Make sure a usable Electrum connection exists, healing if needed.
 *
 *   - If we already think we're connected, run one fast `ping` to verify. If the ping
 *     succeeds, we're done. If it fails the client is torn down and we fall through
 *     to a reconnect.
 *   - Otherwise run up to `CONNECT_MAX_ATTEMPTS` connect attempts (each with its own
 *     timeout + backoff).
 *
 * Concurrent callers share the same in-flight promise — there is at most one connect
 * attempt at a time per process. This replaces the old `mainConnected`-flag-polling
 * `waitTillConnected()`, which could block ~30s on a stale flag while the socket was
 * still alive.
 */
export async function ensureConnected(opts: EnsureConnectedOptions = {}): Promise<boolean> {
  const { showAlertOnFailure = false } = opts;

  if (await isDisabled()) {
    setConnectionState('disabled');
    return false;
  }

  if (ensureInFlight) {
    if (showAlertOnFailure) ensureInFlightShowAlert = true;
    return ensureInFlight;
  }

  ensureInFlightShowAlert = showAlertOnFailure;
  ensureInFlight = (async (): Promise<boolean> => {
    const myGeneration = disconnectGeneration;
    /** True iff the current generation no longer matches ours (i.e. `forceDisconnect()` ran). */
    const aborted = (where: string): boolean => {
      if (myGeneration === disconnectGeneration) return false;
      console.log(`[electrum] ensureConnected aborted by forceDisconnect at ${where} (gen ${myGeneration} → ${disconnectGeneration})`);
      return true;
    };
    let lastPeer: Peer | undefined;
    try {
      // Fast path: live ping on the existing client.
      if (mainClient && connState === 'connected') {
        if (await pingWithTimeout()) {
          // If a disconnect/disable raced us, the bumper already set the right
          // state ('disconnected' or 'disabled'); don't clobber it from here.
          if (aborted('post-ping')) return false;
          return true;
        }
        // Stale socket. Tear it down so the attempt loop starts fresh.
        try {
          mainClient.close();
        } catch {}
        mainClient = undefined;
        setConnectionState('disconnected');
      }

      if (aborted('pre-loop')) return false;
      setConnectionState('connecting');
      let candidates: Peer[];
      try {
        candidates = await connectionCandidates();
      } catch {
        if (!aborted('invalid configuration')) setConnectionState('disconnected');
        return false;
      }
      if (aborted('configuration loaded')) return false;
      const attempts = Math.max(CONNECT_MAX_ATTEMPTS, candidates.length);

      for (let i = 0; i < attempts; i++) {
        if (await isDisabled()) {
          setConnectionState('disabled');
          return false;
        }
        // Generation-bumper (`forceDisconnect` or `setDisabled(true)`) already
        // set the appropriate terminal state; we must not clobber 'disabled'
        // back to 'disconnected' here.
        if (aborted(`attempt ${i} start`)) return false;

        const { ok, peer, missingPeer } = await attemptConnectOnce(candidates[i % candidates.length]);
        lastPeer = peer;
        if (missingPeer) break;

        if (aborted(`attempt ${i} end`)) {
          if (mainClient) {
            try {
              mainClient.close();
            } catch {}
            mainClient = undefined;
          }
          return false;
        }
        if (ok) {
          setConnectionState('connected');
          return true;
        }
        if (i < attempts - 1) {
          await new Promise(resolve => setTimeout(resolve, CONNECT_BACKOFF_MS));
        }
      }

      setConnectionState('disconnected');
      // A missing preferred server is a normal first-run state for RedWallet:
      // users must configure an XBT-compatible endpoint before the wallet can sync.
      // Keep the wallet screen usable and let the disconnected-state help action
      // explain setup instead of blocking every launch with an alert.
      if (ensureInFlightShowAlert && lastPeer) {
        // eslint-disable-next-line @typescript-eslint/no-use-before-define -- defined later in file
        presentNetworkErrorAlert(lastPeer);
      }
      return false;
    } finally {
      ensureInFlight = null;
      ensureInFlightShowAlert = false;
    }
  })();

  return ensureInFlight;
}

export async function presentResetToDefaultsAlert(): Promise<boolean> {
  const hasPreferredServer = await getPreferredServer();
  const serverHistoryStr = await DefaultPreference.get(ELECTRUM_SERVER_HISTORY);
  const serverHistory = typeof serverHistoryStr === 'string' ? JSON.parse(serverHistoryStr) : [];
  return new Promise(resolve => {
    triggerWarningHapticFeedback();

    const buttons: AlertButton[] = [];

    if (hasPreferredServer?.host && (hasPreferredServer.tcp || hasPreferredServer.ssl)) {
      buttons.push({
        text: loc.settings.electrum_reset,
        onPress: async () => {
          try {
            await DefaultPreference.setName(GROUP_IO_BLUEWALLET);
            forceDisconnect();
            await DefaultPreference.clear(ELECTRUM_BACKUP_SERVERS);
            await DefaultPreference.clear(ELECTRUM_HOST);
            await DefaultPreference.clear(ELECTRUM_SSL_PORT);
            await DefaultPreference.clear(ELECTRUM_TLS_CA);
            await DefaultPreference.clear(ELECTRUM_TCP_PORT);
          } catch (e) {
            console.log('[electrum]', e); // Must be running on Android
          }
          resolve(true);
        },
        style: 'default',
      });
    }

    if (serverHistory.length > 0) {
      buttons.push({
        text: loc.settings.electrum_reset_to_default_and_clear_history,
        onPress: async () => {
          try {
            await DefaultPreference.setName(GROUP_IO_BLUEWALLET);
            await DefaultPreference.clear(ELECTRUM_SERVER_HISTORY);
            forceDisconnect();
            await DefaultPreference.clear(ELECTRUM_BACKUP_SERVERS);
            await DefaultPreference.clear(ELECTRUM_HOST);
            await DefaultPreference.clear(ELECTRUM_SSL_PORT);
            await DefaultPreference.clear(ELECTRUM_TLS_CA);
            await DefaultPreference.clear(ELECTRUM_TCP_PORT);
          } catch (e) {
            console.log('[electrum]', e); // Must be running on Android
          }
          resolve(true);
        },
        style: 'destructive',
      });
    }

    buttons.push({
      text: loc._.cancel,
      onPress: () => resolve(false),
      style: 'cancel',
    });

    presentAlert({
      title: loc.settings.electrum_reset,
      message: loc.settings.electrum_reset_to_default,
      buttons,
      options: { cancelable: true },
    });
  });
}

async function presentNetworkErrorAlert(usingPeer?: Peer, allowRepeat = false) {
  if (await isDisabled()) {
    console.log(
      '[electrum] Electrum connection disabled by user. Perhaps we are attempting to show this network error alert after the user disabled connections.',
    );
    return;
  }

  presentAlert({
    allowRepeat,
    title: loc.errors.network,
    message: usingPeer
      ? loc.formatString(loc.settings.electrum_unable_to_connect, {
          server: `${usingPeer.host}:${usingPeer.ssl ?? usingPeer.tcp}`,
        })
      : 'Add an XBT-compatible Electrum server in Settings. Bitcoin-only servers are rejected, and RedWallet does not fall back to Bitcoin.',
    buttons: [
      {
        text: loc.wallets.list_tryagain,
        onPress: () => {
          forceDisconnect();
          setTimeout(() => {
            ensureConnected({ showAlertOnFailure: true }).catch(() => {});
          }, 500);
        },
        style: 'default',
      },
      {
        text: loc.settings.electrum_reset,
        onPress: () => {
          presentResetToDefaultsAlert().then(result => {
            if (result) {
              forceDisconnect();
              setTimeout(() => {
                ensureConnected({ showAlertOnFailure: true }).catch(() => {});
              }, 500);
            }
          });
        },
        style: 'destructive',
      },
      {
        text: loc._.cancel,
        onPress: () => {
          forceDisconnect();
        },
        style: 'cancel',
      },
    ],
    options: { cancelable: false },
  });
}

/**
 * Wallets list header when Electrum looks disconnected: same actions as the internal timeout alert, with allowRepeat so the user can open it again after dismiss.
 */
export async function presentElectrumDisconnectedHelpAlert(): Promise<void> {
  await presentNetworkErrorAlert(undefined, true);
}

export const getBalanceByAddress = async function (address: string): Promise<{ confirmed: number; unconfirmed: number }> {
  try {
    if (!mainClient) throw new Error('Electrum client is not connected');
    const script = bitcoin.address.toOutputScript(address);
    const hash = bitcoinjs_crypto_sha256(script);
    const reversedHash = new Uint8Array(hash).reverse();
    const balance = await mainClient.blockchainScripthash_getBalance(uint8ArrayToHex(reversedHash));
    balance.addr = address;
    return balance;
  } catch (error) {
    console.error('[electrum] Error in getBalanceByAddress:', error);
    throw error;
  }
};

/** A read-only, bounded snapshot reader. Never reconnects, changes providers or opens an alert. */
export function createChainFreshnessReader() {
  const client = mainClient;
  if (!client || connState !== 'connected') throw new Error('Electrum unavailable');
  const assertCurrent = () => {
    if (client !== mainClient || connState !== 'connected') throw new Error('Electrum provider changed');
  };
  return {
    assertCurrent,
    async tip(): Promise<{ height: number }> {
      const result = await boundedRequest<{ height: number }>(client.blockchainHeaders_subscribe(), 8000);
      assertCurrent();
      return result;
    },
    async header(height: number): Promise<string> {
      const result = await boundedRequest<string>(client.blockchainBlock_header(height), 8000);
      assertCurrent();
      if (!/^[0-9a-f]{328}$/i.test(result)) throw new Error('Invalid XBT header');
      return result;
    },
  };
}

export const getConfig = async function () {
  if (!mainClient) {
    return {
      host: undefined,
      port: undefined,
      serverName: false as typeof serverName,
      connected: connState === 'connected' ? 1 : 0,
    };
  }
  return {
    host: mainClient.host,
    port: mainClient.port,
    serverName,
    // Drive UI "connected" indicator from the single state machine so the settings
    // screen agrees with the wallets-list header pill and with `ensureConnected()`.
    connected: connState === 'connected' ? 1 : 0,
  };
};

export const getSecondsSinceLastRequest = function () {
  return mainClient && mainClient.timeLastCall ? (+new Date() - mainClient.timeLastCall) / 1000 : -1;
};

export const getTransactionsByAddress = async function (address: string): Promise<ElectrumHistory[]> {
  if (!mainClient) throw new Error('Electrum client is not connected');
  const script = bitcoin.address.toOutputScript(address);
  const hash = bitcoinjs_crypto_sha256(script);
  const reversedHash = new Uint8Array(hash).reverse();
  const history = await mainClient.blockchainScripthash_getHistory(uint8ArrayToHex(reversedHash));
  for (const h of history || []) {
    if (h.tx_hash) txhashHeightCache[h.tx_hash] = h.height; // cache tx height
  }

  return history;
};

export const getMempoolTransactionsByAddress = async function (address: string): Promise<MempoolTransaction[]> {
  if (!mainClient) throw new Error('Electrum client is not connected');
  const script = bitcoin.address.toOutputScript(address);
  const hash = bitcoinjs_crypto_sha256(script);
  const reversedHash = new Uint8Array(hash).reverse();
  return mainClient.blockchainScripthash_getMempool(uint8ArrayToHex(reversedHash));
};

/**
 * Read-only liveness probe. Does NOT trigger reconnects (use `ensureConnected()`
 * for that). Updates the connection state machine to reflect the probe result so
 * subscribers (UI pill, settings screen) stay in sync.
 *
 * - `true`: server replied within `PING_TIMEOUT_MS`.
 * - `false`: client missing, timed out, or server errored.
 */
export const ping = async function (): Promise<boolean> {
  if (await isDisabled()) return false;
  const ok = await pingWithTimeout();
  if (ok) {
    // Heal stale `disconnected` state from a transient ping failure earlier.
    if (connState !== 'connected') setConnectionState('connected');
  } else if (connState === 'connected') {
    setConnectionState('disconnected');
  }
  return ok;
};

// exported only to be used in unit tests
export function txhexToElectrumTransaction(txhex: string): ElectrumTransactionWithHex {
  const tx = bitcoin.Transaction.fromHex(txhex);

  const ret: ElectrumTransactionWithHex = {
    txid: tx.getId(),
    hash: tx.getId(),
    version: tx.version,
    size: Math.ceil(txhex.length / 2),
    vsize: tx.virtualSize(),
    weight: tx.weight(),
    locktime: tx.locktime,
    vin: [],
    vout: [],
    hex: txhex,
    blockhash: '',
    confirmations: 0,
    time: 0,
    blocktime: 0,
  };

  if (txhashHeightCache[ret.txid]) {
    // got blockheight where this tx was confirmed
    ret.confirmations = estimateCurrentBlockheight() - txhashHeightCache[ret.txid];
    if (ret.confirmations < 0) {
      // ugly fix for when estimator lags behind
      ret.confirmations = 1;
    }
    ret.time = calculateBlockTime(txhashHeightCache[ret.txid]);
    ret.blocktime = calculateBlockTime(txhashHeightCache[ret.txid]);
  }

  for (const inn of tx.ins) {
    const txinwitness = [];
    if (inn.witness[0]) txinwitness.push(uint8ArrayToHex(inn.witness[0]));
    if (inn.witness[1]) txinwitness.push(uint8ArrayToHex(inn.witness[1]));

    ret.vin.push({
      txid: uint8ArrayToHex(new Uint8Array(inn.hash).reverse()),
      vout: inn.index,
      scriptSig: { hex: uint8ArrayToHex(inn.script), asm: '' },
      txinwitness,
      sequence: inn.sequence,
    });
  }

  let n = 0;
  for (const out of tx.outs) {
    const value = new BigNumber(out.value).dividedBy(100000000).toNumber();
    let address: false | string = false;
    let type: false | string = false;

    // Lazy require to avoid the module-scope cycle described above. These
    // modules are fully loaded by the time this function is actually invoked.
    const { SegwitBech32Wallet } = require('../class/wallets/segwit-bech32-wallet') as {
      SegwitBech32Wallet: typeof SegwitBech32WalletT;
    };
    const { SegwitP2SHWallet } = require('../class/wallets/segwit-p2sh-wallet') as {
      SegwitP2SHWallet: typeof SegwitP2SHWalletT;
    };
    const { LegacyWallet } = require('../class/wallets/legacy-wallet') as {
      LegacyWallet: typeof LegacyWalletT;
    };
    const { TaprootWallet } = require('../class/wallets/taproot-wallet') as {
      TaprootWallet: typeof TaprootWalletT;
    };

    if (SegwitBech32Wallet.scriptPubKeyToAddress(uint8ArrayToHex(out.script))) {
      address = SegwitBech32Wallet.scriptPubKeyToAddress(uint8ArrayToHex(out.script));
      type = 'witness_v0_keyhash';
    } else if (SegwitP2SHWallet.scriptPubKeyToAddress(uint8ArrayToHex(out.script))) {
      address = SegwitP2SHWallet.scriptPubKeyToAddress(uint8ArrayToHex(out.script));
      type = '???'; // TODO
    } else if (LegacyWallet.scriptPubKeyToAddress(uint8ArrayToHex(out.script))) {
      address = LegacyWallet.scriptPubKeyToAddress(uint8ArrayToHex(out.script));
      type = '???'; // TODO
    } else if (
      out.script.length === 34 &&
      out.script[0] === bitcoin.opcodes.OP_1 &&
      out.script[1] === 32 &&
      TaprootWallet.scriptPubKeyToAddress(uint8ArrayToHex(out.script))
    ) {
      address = TaprootWallet.scriptPubKeyToAddress(uint8ArrayToHex(out.script));
      type = 'witness_v1_taproot';
    } else {
      // History can include P2WSH destinations and outputs with no address,
      // including data and bare-key scripts. Retain their value, script and
      // index rather than aborting the entire transaction or inventing an address.
      try {
        address = bitcoin.address.fromOutputScript(out.script);
        type = uint8ArrayToHex(out.script).startsWith('0020') ? 'witness_v0_scripthash' : 'witness_unknown';
      } catch {
        type = out.script[0] === bitcoin.opcodes.OP_RETURN ? 'nulldata' : 'nonstandard';
      }
    }

    ret.vout.push({
      value,
      n,
      scriptPubKey: {
        asm: '',
        hex: uint8ArrayToHex(out.script),
        reqSigs: type === 'nulldata' ? 0 : 1, // todo
        type,
        addresses: address ? [address] : [],
      },
    });
    n++;
  }
  return ret;
}

export const getTransactionsFullByAddress = async (address: string): Promise<ElectrumTransaction[]> => {
  const txs = await getTransactionsByAddress(address);
  const ret: ElectrumTransaction[] = [];
  for (const tx of txs) {
    let full;
    try {
      full = await mainClient.blockchainTransaction_get(tx.tx_hash, true);
    } catch (error: any) {
      if (String(error?.message ?? error).startsWith('verbose transactions are currently unsupported')) {
        // apparently, stupid esplora instead of returning txhex when it cant return verbose tx started
        // throwing a proper exception. lets fetch txhex manually and decode on our end
        const txhex = await mainClient.blockchainTransaction_get(tx.tx_hash, false);
        full = txhexToElectrumTransaction(txhex);
      } else {
        // nope, its something else
        throw new Error(String(error?.message ?? error));
      }
    }
    full.address = address;
    // A coinbase input creates coins; its null outpoint has no parent to fetch.
    for (const input of isCoinbaseTransaction(full.vin) ? [] : full.vin) {
      // now we need to fetch previous TX where this VIN became an output, so we can see its amount
      let prevTxForVin;
      try {
        prevTxForVin = await mainClient.blockchainTransaction_get(input.txid, true);
      } catch (error: any) {
        if (String(error?.message ?? error).startsWith('verbose transactions are currently unsupported')) {
          // apparently, stupid esplora instead of returning txhex when it cant return verbose tx started
          // throwing a proper exception. lets fetch txhex manually and decode on our end
          const txhex = await mainClient.blockchainTransaction_get(input.txid, false);
          prevTxForVin = txhexToElectrumTransaction(txhex);
        } else {
          // nope, its something else
          throw new Error(String(error?.message ?? error));
        }
      }
      if (prevTxForVin && prevTxForVin.vout && prevTxForVin.vout[input.vout]) {
        input.value = prevTxForVin.vout[input.vout].value;
        // also, we extract destination address from prev output:
        if (prevTxForVin.vout[input.vout].scriptPubKey && prevTxForVin.vout[input.vout].scriptPubKey.addresses) {
          input.addresses = prevTxForVin.vout[input.vout].scriptPubKey.addresses;
        }
        // in bitcoin core 22.0.0+ they removed `.addresses` and replaced it with plain `.address`:
        if (prevTxForVin.vout[input.vout]?.scriptPubKey?.address) {
          input.addresses = [prevTxForVin.vout[input.vout].scriptPubKey.address];
        }
      }
    }

    for (const output of full.vout) {
      if (output?.scriptPubKey && output.scriptPubKey.addresses) output.addresses = output.scriptPubKey.addresses;
      // in bitcoin core 22.0.0+ they removed `.addresses` and replaced it with plain `.address`:
      if (output?.scriptPubKey?.address) output.addresses = [output.scriptPubKey.address];
    }
    full.inputs = full.vin;
    full.outputs = full.vout;
    delete full.vin;
    delete full.vout;
    delete full.hex; // compact
    delete full.hash; // compact
    ret.push(full);
  }

  return ret;
};

// Some servers reject a whole JSON-RPC batch without identifying individual requests.
// Recover only that explicit limit error with sequential requests on the same client.
async function recoverBatchLimit<T>(batch: () => Promise<T>, singles: () => Promise<T>): Promise<T> {
  try {
    return await batch();
  } catch (error) {
    const message = error instanceof Error ? error.message : String((error as { message?: unknown })?.message ?? error);
    if (message.trim().toLowerCase() !== 'batch limit exceeded') throw error;
    return singles();
  }
}

type MultiGetBalanceResponse = {
  balance: number;
  unconfirmed_balance: number;
  addresses: Record<string, { confirmed: number; unconfirmed: number }>;
};

export const multiGetBalanceByAddress = async (addresses: string[], batchsize: number = 200): Promise<MultiGetBalanceResponse> => {
  if (!mainClient) throw new Error('Electrum client is not connected');
  const ret = {
    balance: 0,
    unconfirmed_balance: 0,
    addresses: {} as Record<string, { confirmed: number; unconfirmed: number }>,
  };

  const chunks = splitIntoChunks(addresses, batchsize);
  for (const chunk of chunks) {
    const scripthashes: string[] = [];
    const scripthash2addr: Record<string, string> = {};
    for (const addr of chunk) {
      const script = bitcoin.address.toOutputScript(addr);
      const hash = bitcoinjs_crypto_sha256(script);
      const reversedHash = uint8ArrayToHex(new Uint8Array(hash).reverse());
      scripthashes.push(reversedHash);
      scripthash2addr[reversedHash] = addr;
    }

    let balances: {
      param: string;
      result: { confirmed: number; unconfirmed: number };
      error?: { code: number; message: string };
    }[] = [];

    if (disableBatching) {
      const promises = [];
      const index2scripthash: Record<number, string> = {};
      for (let promiseIndex = 0; promiseIndex < scripthashes.length; promiseIndex++) {
        promises.push(mainClient.blockchainScripthash_getBalance(scripthashes[promiseIndex]));
        index2scripthash[promiseIndex] = scripthashes[promiseIndex];
      }
      const promiseResults = await Promise.all(promises);
      for (let resultIndex = 0; resultIndex < promiseResults.length; resultIndex++) {
        balances.push({
          result: promiseResults[resultIndex],
          param: index2scripthash[resultIndex],
        });
      }
    } else {
      const client = mainClient;
      balances = await recoverBatchLimit(
        () => client.blockchainScripthash_getBalanceBatch(scripthashes),
        async () => {
          const recovered = [];
          for (const param of scripthashes) {
            recovered.push({
              param,
              result: await client.blockchainScripthash_getBalance(param),
            });
          }
          return recovered;
        },
      );
    }

    for (const bal of balances) {
      if (bal.error) console.warn('[electrum] multiGetBalanceByAddress():', bal.error);
      ret.balance += +bal.result.confirmed;
      ret.unconfirmed_balance += +bal.result.unconfirmed;
      ret.addresses[scripthash2addr[bal.param]] = bal.result;
    }
  }

  return ret;
};

export const multiGetUtxoByAddress = async function (addresses: string[], batchsize: number = 100): Promise<Record<string, Utxo[]>> {
  if (!mainClient) throw new Error('Electrum client is not connected');
  const ret: Record<string, any> = {};

  const chunks = splitIntoChunks(addresses, batchsize);
  for (const chunk of chunks) {
    const scripthashes: string[] = [];
    const scripthash2addr: Record<string, string> = {};
    for (const addr of chunk) {
      const script = bitcoin.address.toOutputScript(addr);
      const hash = bitcoinjs_crypto_sha256(script);
      const reversedHash = uint8ArrayToHex(new Uint8Array(hash).reverse());
      scripthashes.push(reversedHash);
      scripthash2addr[reversedHash] = addr;
    }

    let results: {
      param: string;
      result: any;
      error?: { code: number; message: string };
    }[] = [];

    if (disableBatching) {
      // ElectrumPersonalServer doesnt support `blockchain.scripthash.listunspent`
      // electrs OTOH supports it, but we dont know it we are currently connected to it or to EPS
      // so it is pretty safe to do nothing, as caller can derive UTXO from stored transactions
    } else {
      const client = mainClient;
      results = await recoverBatchLimit(
        () => client.blockchainScripthash_listunspentBatch(scripthashes),
        async () => {
          const recovered = [];
          for (const param of scripthashes) {
            recovered.push({
              param,
              result: await client.blockchainScripthash_listunspent(param),
            });
          }
          return recovered;
        },
      );
    }

    for (const utxos of results) {
      ret[scripthash2addr[utxos.param]] = utxos.result;
      for (const utxo of ret[scripthash2addr[utxos.param]]) {
        utxo.address = scripthash2addr[utxos.param];
        utxo.txid = utxo.tx_hash;
        utxo.vout = utxo.tx_pos;
        delete utxo.tx_pos;
        delete utxo.tx_hash;
      }
    }
  }

  return ret;
};

export type ElectrumHistory = {
  tx_hash: string;
  height: number;
  address: string;
};

export const multiGetHistoryByAddress = async function (
  addresses: string[],
  batchsize: number = 100,
): Promise<Record<string, ElectrumHistory[]>> {
  if (!mainClient) throw new Error('Electrum client is not connected');
  const ret: Record<string, ElectrumHistory[]> = {};

  const chunks = splitIntoChunks(addresses, batchsize);
  for (const chunk of chunks) {
    const scripthashes: string[] = [];
    const scripthash2addr: Record<string, string> = {};
    for (const addr of chunk) {
      const script = bitcoin.address.toOutputScript(addr);
      const hash = bitcoinjs_crypto_sha256(script);
      const reversedHash = uint8ArrayToHex(new Uint8Array(hash).reverse());
      scripthashes.push(reversedHash);
      scripthash2addr[reversedHash] = addr;
    }

    let results: {
      param: string;
      result: any;
      error?: { code: number; message: string };
    }[] = [];

    if (disableBatching) {
      const promises = [];
      const index2scripthash: Record<number, string> = {};
      for (let promiseIndex = 0; promiseIndex < scripthashes.length; promiseIndex++) {
        index2scripthash[promiseIndex] = scripthashes[promiseIndex];
        promises.push(mainClient.blockchainScripthash_getHistory(scripthashes[promiseIndex]));
      }
      const histories = await boundedRequest(Promise.all(promises), 20000);
      for (let historyIndex = 0; historyIndex < histories.length; historyIndex++) {
        results.push({
          result: histories[historyIndex],
          param: index2scripthash[historyIndex],
        });
      }
    } else {
      const client = mainClient;
      results = await boundedRequest(
        recoverBatchLimit(
          () => client.blockchainScripthash_getHistoryBatch(scripthashes),
          async () => {
            const recovered = [];
            for (const param of scripthashes) {
              recovered.push({
                param,
                result: await client.blockchainScripthash_getHistory(param),
              });
            }
            return recovered;
          },
        ),
        20000,
      );
    }

    if (results.length !== scripthashes.length || new Set(results.map(history => history.param)).size !== scripthashes.length) {
      throw new Error('Incomplete Electrum history response');
    }
    for (const history of results) {
      if (history.error) throw new Error(history.error.message || 'Electrum history request failed');
      if (!scripthash2addr[history.param] || !Array.isArray(history.result)) throw new Error('Invalid Electrum history response');
      ret[scripthash2addr[history.param]] = history.result;
      for (const result of history.result || []) {
        if (result.tx_hash) txhashHeightCache[result.tx_hash] = result.height; // cache tx height
      }

      for (const hist of ret[scripthash2addr[history.param]]) {
        hist.address = scripthash2addr[history.param];
      }
    }
  }

  return ret;
};

/**
 * Fresh, connection-bound verbose reads for CPFP graph discovery. Never use the
 * confirmed transaction cache or raw-only fallback to decide confirmation state.
 */
export function createCpfpTransactionReader() {
  const client = mainClient;
  const generation = disconnectGeneration;
  if (!client) throw new Error('Electrum client is not connected');
  return async (txid: string): Promise<unknown> => {
    const assertCurrent = () => {
      if (client !== mainClient || generation !== disconnectGeneration) throw new Error('Electrum connection changed during CPFP');
    };
    assertCurrent();
    const result = await client.blockchainTransaction_get(txid, true);
    assertCurrent();
    return result;
  };
}

// if verbose === true ? Record<string, ElectrumTransaction> : Record<string, string>
type MultiGetTransactionByTxidResult<T extends boolean> = T extends true ? Record<string, ElectrumTransaction> : Record<string, string>;

// TODO: this function returns different results based on the value of `verboseParam`, consider splitting it into two
export async function multiGetTransactionByTxid<T extends boolean>(
  txids: string[],
  verbose: T,
  batchsize: number = 45,
  verifyRaw: boolean = false,
): Promise<MultiGetTransactionByTxidResult<T>> {
  txids = txids.filter(txid => !!txid); // failsafe: removing 'undefined' or other falsy stuff from txids array
  // this value is fine-tuned so althrough wallets in test suite will occasionally
  // throw 'response too large (over 1,000,000 bytes', test suite will pass
  if (!mainClient) throw new Error('Electrum client is not connected');
  const ret: MultiGetTransactionByTxidResult<T> = {};
  txids = [...new Set(txids)]; // deduplicate just for any case

  // lets try cache first:
  const realm = await _getRealm();
  const cacheKeySuffix = verbose ? '_verbose' : '_non_verbose';
  const keysCacheMiss = [];
  for (const txid of txids) {
    const jsonString = realm.objectForPrimaryKey('Cache', txid + cacheKeySuffix); // search for a realm object with a primary key
    if (jsonString && jsonString.cache_value) {
      try {
        const cached = JSON.parse(jsonString.cache_value as string);
        // Older oversized-response recovery could cache decoded JSON under the raw key.
        // Treat that wrong shape as a miss; raw consumers must still verify the returned bytes.
        if (verbose || typeof cached === 'string') ret[txid] = cached;
      } catch (error) {
        console.log('[electrum]', error, 'cache failed to parse', jsonString.cache_value);
      }
    }

    if (!ret[txid]) keysCacheMiss.push(txid);
  }

  if (keysCacheMiss.length === 0) {
    // eslint-disable-next-line @typescript-eslint/no-use-before-define
    if (verifyRaw && verbose) await verifyRawTransactionResults(ret, batchsize);
    return ret;
  }

  txids = keysCacheMiss;
  // end cache

  const chunks = splitIntoChunks(txids, batchsize);
  for (const chunk of chunks) {
    let results: {
      param: string;
      result: any;
      error?: { code: number; message: string };
    }[] = [];

    if (disableBatching) {
      try {
        // in case of ElectrumPersonalServer it might not track some transactions (like source transactions for our transactions)
        // so we wrap it in try-catch. note, when `Promise.all` fails we will get _zero_ results, but we have a fallback for that
        const promises = [];
        const index2txid: Record<number, string> = {};
        for (let promiseIndex = 0; promiseIndex < chunk.length; promiseIndex++) {
          const txid = chunk[promiseIndex];
          index2txid[promiseIndex] = txid;
          promises.push(mainClient.blockchainTransaction_get(txid, verbose));
        }

        const transactionResults = await Promise.all(promises);
        for (let resultIndex = 0; resultIndex < transactionResults.length; resultIndex++) {
          let tx = transactionResults[resultIndex];
          if (typeof tx === 'string' && verbose) {
            // apparently electrum server (EPS?) didnt recognize VERBOSE parameter, and  sent us plain txhex instead of decoded tx.
            // lets decode it manually on our end then:
            tx = txhexToElectrumTransaction(tx);
          }
          const txid = index2txid[resultIndex];
          results.push({ result: tx, param: txid });
        }
      } catch (error: any) {
        if (String(error?.message ?? error).startsWith('verbose transactions are currently unsupported')) {
          // electrs-esplora. cant use verbose, so fetching txs one by one and decoding locally
          for (const txid of chunk) {
            try {
              let tx = await mainClient.blockchainTransaction_get(txid, false);
              tx = txhexToElectrumTransaction(tx);
              results.push({ result: tx, param: txid });
            } catch (err) {
              console.log('[electrum]', err);
            }
          }
        } else {
          // fallback. pretty sure we are connected to EPS.  we try getting transactions one-by-one. this way we wont
          // fail and only non-tracked by EPS transactions will be omitted
          for (const txid of chunk) {
            try {
              let tx = await mainClient.blockchainTransaction_get(txid, verbose);
              if (typeof tx === 'string' && verbose) {
                // apparently electrum server (EPS?) didnt recognize VERBOSE parameter, and  sent us plain txhex instead of decoded tx.
                // lets decode it manually on our end then:
                tx = txhexToElectrumTransaction(tx);
              }
              results.push({ result: tx, param: txid });
            } catch (err) {
              console.log('[electrum]', err);
            }
          }
        }
      }
    } else {
      const client = mainClient;
      results = await recoverBatchLimit(
        () => client.blockchainTransaction_getBatch(chunk, verbose),
        async () => {
          const recovered = [];
          for (const param of chunk) {
            let result = await client.blockchainTransaction_get(param, verbose);
            if (verbose && typeof result === 'string') result = txhexToElectrumTransaction(result);
            recovered.push({ param, result });
          }
          return recovered;
        },
      );
    }

    for (const txdata of results) {
      if (txdata.error && txdata.error.code === -32600) {
        // response too large
        // lets do single call, that should go through okay:
        txdata.result = await mainClient.blockchainTransaction_get(txdata.param, false);
        // Preserve the caller's requested format, including raw bytes for CoinJoin verification.
        if (verbose) txdata.result = txhexToElectrumTransaction(txdata.result);
      }
      ret[txdata.param] = txdata.result;
      // @ts-ignore: hex property
      if (ret[txdata.param]) delete ret[txdata.param].hex; // compact
    }
  }

  // in bitcoin core 22.0.0+ they removed `.addresses` and replaced it with plain `.address`:
  for (const txid of Object.keys(ret)) {
    const tx = ret[txid];
    if (typeof tx === 'string') continue;
    for (const vout of tx?.vout ?? []) {
      // @ts-ignore: address is not in type definition
      if (vout?.scriptPubKey?.address) vout.scriptPubKey.addresses = [vout.scriptPubKey.address];
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-use-before-define
  if (verifyRaw && verbose) await verifyRawTransactionResults(ret, batchsize);

  // saving cache:
  try {
    realm.write(() => {
      for (const txid of Object.keys(ret)) {
        const tx = ret[txid];
        // dont cache immature txs, but only for 'verbose', since its fully decoded tx jsons. non-verbose are just plain
        // strings txhex
        if (verbose && typeof tx !== 'string' && (!tx?.confirmations || tx.confirmations < 7)) {
          continue;
        }

        realm.create(
          'Cache',
          {
            cache_key: txid + cacheKeySuffix,
            cache_value: JSON.stringify(ret[txid]),
          },
          Realm.UpdateMode.Modified,
        );
      }
    });
  } catch (writeError) {
    console.error('[electrum] Failed to write transaction cache:', writeError);
  }

  return ret;
}

async function verifyRawTransactionResults<T extends boolean>(
  results: MultiGetTransactionByTxidResult<T>,
  batchsize: number,
): Promise<void> {
  const raw = await multiGetTransactionByTxid(Object.keys(results), false, batchsize);
  for (const txid of Object.keys(results)) {
    if (typeof raw[txid] !== 'string') throw new Error('Electrum did not return the raw parent transaction');
    parseVerifiedParentTransaction(txid, raw[txid]);
    const metadata = results[txid] as ElectrumTransaction;
    const decoded = txhexToElectrumTransaction(raw[txid]);
    // The server still supplies confirmation metadata; raw verification is not SPV.
    if (Number.isInteger(metadata?.confirmations) && metadata.confirmations! >= 0) decoded.confirmations = metadata.confirmations;
    if (Number.isFinite(metadata?.blocktime) && metadata.blocktime! > 0) decoded.blocktime = metadata.blocktime;
    if (Number.isFinite(metadata?.time) && metadata.time! > 0) decoded.time = metadata.time;
    delete (decoded as Partial<ElectrumTransactionWithHex>).hex;
    results[txid] = {
      ...decoded,
      rawHex: raw[txid],
    } as unknown as MultiGetTransactionByTxidResult<T>[string];
  }
}

// Returns the value at a given percentile in a sorted numeric array.
// "Linear interpolation between closest ranks" method
function percentile(arr: number[], p: number) {
  if (arr.length === 0) return 0;
  if (typeof p !== 'number') throw new TypeError('p must be a number');
  if (p <= 0) return arr[0];
  if (p >= 1) return arr[arr.length - 1];

  const index = (arr.length - 1) * p;
  const lower = Math.floor(index);
  const upper = lower + 1;
  const weight = index % 1;

  if (upper >= arr.length) return arr[lower];
  return arr[lower] * (1 - weight) + arr[upper] * weight;
}

/**
 * The histogram is an array of [fee, vsize] pairs, where vsizen is the cumulative virtual size of mempool transactions
 * with a fee rate in the interval [feen-1, feen], and feen-1 > feen.
 */
export const calcEstimateFeeFromFeeHistorgam = function (numberOfBlocks: number, feeHistorgram: number[][]) {
  // first, transforming histogram:
  let totalVsize = 0;
  const histogramToUse = [];
  for (const h of feeHistorgram) {
    let [fee, vsize] = h;
    let timeToStop = false;

    if (totalVsize + vsize >= 1000000 * numberOfBlocks) {
      vsize = 1000000 * numberOfBlocks - totalVsize; // only the difference between current summarized sige to tip of the block
      timeToStop = true;
    }

    histogramToUse.push({ fee, vsize });
    totalVsize += vsize;
    if (timeToStop) break;
  }

  // now we have histogram of precisely size for numberOfBlocks.
  // lets spread it into flat array so its easier to calculate percentile:
  let histogramFlat: number[] = [];
  for (const hh of histogramToUse) {
    histogramFlat = histogramFlat.concat(Array(Math.round(hh.vsize / 25000)).fill(hh.fee));
    // division is needed so resulting flat array is not too huge
  }

  histogramFlat = histogramFlat.sort(function (a, b) {
    return a - b;
  });

  return Math.round(percentile(histogramFlat, 0.5) || 1);
};

export const estimateFees = async function (): Promise<{
  fast: number;
  medium: number;
  slow: number;
}> {
  let histogram;
  let timeoutId;
  try {
    histogram = await Promise.race([
      mainClient.mempool_getFeeHistogram(),
      new Promise(resolve => (timeoutId = setTimeout(resolve, 15000))),
    ]);
  } finally {
    clearTimeout(timeoutId);
  }

  // fetching what electrum (which uses bitcoin core) thinks about fees:
  const _fast = await estimateFee(1);
  const _medium = await estimateFee(18);
  const _slow = await estimateFee(144);

  /**
   * sanity check, see
   * @see https://github.com/cculianu/Fulcrum/issues/197
   * (fallback to bitcoin core estimates)
   */
  if (!histogram || histogram?.[0]?.[0] > 1000) return { fast: _fast, medium: _medium, slow: _slow };

  // calculating fast fees from mempool:
  const fast = capSuggestedFeeRate(Math.max(2, calcEstimateFeeFromFeeHistorgam(1, histogram)));
  // recalculating medium and slow fees using bitcoincore estimations only like relative weights:
  // (minimum 1 sat, just for any case)
  const medium = capSuggestedFeeRate(Math.round((fast * _medium) / _fast));
  const slow = capSuggestedFeeRate(Math.round((fast * _slow) / _fast));
  return { fast, medium, slow };
};

/**
 * Returns the estimated transaction fee to be confirmed within a certain number of blocks
 *
 * @param numberOfBlocks {number} The number of blocks to target for confirmation
 * @returns {Promise<number>} Satoshis per byte
 */
export const estimateFee = async function (numberOfBlocks: number): Promise<number> {
  if (!mainClient) throw new Error('Electrum client is not connected');
  numberOfBlocks = numberOfBlocks || 1;
  const coinUnitsPerKilobyte = await mainClient.blockchainEstimatefee(numberOfBlocks);
  if (coinUnitsPerKilobyte === -1) return 1;
  return capSuggestedFeeRate(Math.ceil(new BigNumber(coinUnitsPerKilobyte).dividedBy(1024).multipliedBy(100000000).toNumber()));
};

export const serverFeatures = async function () {
  if (!mainClient) throw new Error('Electrum client is not connected');
  return mainClient.server_features();
};

export const broadcast = async function (hex: string) {
  assertXbtUnifiedTransaction(hex);
  if (!mainClient) throw new Error('Electrum client is not connected');
  try {
    const res = await mainClient.blockchainTransaction_broadcast(hex);
    return res;
  } catch (error) {
    return error;
  }
};

export const broadcastV2 = async function (hex: string): Promise<string> {
  assertXbtUnifiedTransaction(hex);
  if (!mainClient) throw new Error('Electrum client is not connected');
  return mainClient.blockchainTransaction_broadcast(hex);
};

export const estimateCurrentBlockheight = function (): number {
  if (latestBlock.height) {
    const timeDiff = Math.floor(+new Date() / 1000) - latestBlock.time;
    const extraBlocks = Math.floor(timeDiff / (9.93 * 60));
    return latestBlock.height + extraBlocks;
  }

  const baseTs = 1587570465609; // uS
  const baseHeight = 627179;
  return Math.floor(baseHeight + (+new Date() - baseTs) / 1000 / 60 / 9.93);
};

export const calculateBlockTime = function (height: number): number {
  if (latestBlock.height) {
    return Math.floor(latestBlock.time + (height - latestBlock.height) * 9.93 * 60);
  }

  const baseTs = 1585837504; // sec
  const baseHeight = 624083;
  return Math.floor(baseTs + (height - baseHeight) * 9.93 * 60);
};

/**
 * Test the transport and XBT checkpoint without changing the active connection.
 * The deadline covers authentication and every probe RPC.
 */
export const testConnectionDetailed = async function (
  host: string,
  tcpPort?: number,
  sslPort?: number,
  tlsCa?: string,
): Promise<ElectrumConnectionResult> {
  const client = new ElectrumClient(
    net,
    tls,
    sslPort || tcpPort,
    host,
    sslPort ? 'tls' : 'tcp',
    sslPort && tlsCa ? { ca: tlsCa } : undefined,
  );

  client.onError = () => {}; // mute
  let timeoutId: NodeJS.Timeout | undefined;
  let finished = false;
  // Certificate evaluation is part of TLS connection establishment; a short
  // TCP-only deadline can close a valid connection before trust completes.
  const timeoutMs = host.endsWith('.onion') ? 21_000 : sslPort ? 15_000 : 5_000;
  try {
    return await Promise.race([
      new Promise<ElectrumConnectionResult>(resolve => {
        timeoutId = setTimeout(() => {
          finished = true;
          resolve({ ok: false, reason: 'timeout' });
        }, timeoutMs);
      }),
      (async (): Promise<ElectrumConnectionResult> => {
        await client.connect();
        if (finished) return { ok: false, reason: 'timeout' };
        await client.server_version('2.7.11', '1.4');
        if (finished) return { ok: false, reason: 'timeout' };
        await client.server_ping();
        if (finished) return { ok: false, reason: 'timeout' };
        const checkpointHeader: string = await client.blockchainBlock_header(XBT_MAINNET_CHECKPOINT_HEIGHT);
        if (finished) return { ok: false, reason: 'timeout' };
        return isXbtMainnetCheckpointHeader(checkpointHeader) ? { ok: true } : { ok: false, reason: 'checkpoint' };
      })(),
    ]);
  } catch (error) {
    return { ok: false, reason: classifyElectrumConnectionError(error) };
  } finally {
    finished = true;
    if (timeoutId) clearTimeout(timeoutId);
    client.close();
  }
};

// Preserve the boolean API for existing callers.
export const testConnection = async function (host: string, tcpPort?: number, sslPort?: number, tlsCa?: string): Promise<boolean> {
  return (await testConnectionDetailed(host, tcpPort, sslPort, tlsCa)).ok;
};

/**
 * Drop the current connection and tell any in-flight `ensureConnected()` to abort
 * (so it doesn't race the disconnect by setting state back to `connected`).
 */
export const forceDisconnect = (): void => {
  disconnectGeneration += 1;
  if (mainClient) {
    try {
      mainClient.close();
    } catch {}
    mainClient = undefined;
  }
  setConnectionState('disconnected');
};

export const setBatchingDisabled = () => {
  disableBatching = true;
};

export const setBatchingEnabled = () => {
  disableBatching = false;
};

export function getServerBanner(): Promise<string> {
  return mainClient.request('server.banner', []);
}

/** Seconds before `getCurrentBlockTip()` re-requests the header from the server. */
const TIP_CACHE_TTL_SEC = 60;

/** Max blocks a cached tx height may lead the tip before we treat the cache entry as poisoned. */
const MAX_CACHE_AHEAD_OF_TIP = 6;

async function fetchBlockTipFromServer(): Promise<number | null> {
  if (!mainClient) {
    return latestBlock.height ?? null;
  }

  const now = Math.floor(+new Date() / 1000);
  try {
    const header = await mainClient.blockchainHeaders_subscribe();
    if (header && header.height) {
      latestBlock = { height: header.height, time: now };
      return header.height;
    }
  } catch (e) {
    console.warn('getCurrentBlockTip: subscribe failed', e);
  }

  return latestBlock.height ?? null;
}

/** Last reported tip for display, or a fresh connection-bound tip for spend authorization. */
export async function getReportedBlockTip(requireFresh = false): Promise<number | null> {
  if (requireFresh) {
    const client = mainClient;
    const generation = disconnectGeneration;
    if (!client) return null;
    const header = await boundedRequest<{ height: number }>(client.blockchainHeaders_subscribe(), 20000);
    if (client !== mainClient || generation !== disconnectGeneration)
      throw new Error('Electrum connection changed during tip verification');
    if (!Number.isSafeInteger(header?.height) || header.height <= 0) return null;
    latestBlock = { height: header.height, time: Math.floor(Date.now() / 1000) };
    return header.height;
  }
  const height = await fetchBlockTipFromServer();
  return height !== null && Number.isSafeInteger(height) && height > 0 ? height : null;
}

export async function getCurrentBlockTip(): Promise<number> {
  const now = Math.floor(+new Date() / 1000);
  if (latestBlock.height && now - latestBlock.time < TIP_CACHE_TTL_SEC) {
    return latestBlock.height;
  }

  if (!mainClient) {
    if (latestBlock.height) return latestBlock.height;
    throw new Error('Electrum client is not connected');
  }

  const refreshed = await fetchBlockTipFromServer();
  if (refreshed) return refreshed;
  return estimateCurrentBlockheight();
}

export type ConfirmedBlockInfo = { height: number; tip: number };

/**
 * Returns the confirmed block height and current tip for a given txHash.
 * Both values share the same tip source so callers never mix an estimated tip with a real height.
 * 1. Tries the in-memory txhashHeightCache (populated from address history).
 * 2. Falls back to a DIRECT server call (bypassing Realm cache) to get fresh confirmations.
 *    Uses standard Bitcoin convention: height = tip - confirmations + 1.
 */
export async function getConfirmedBlockHeight(txHash: string): Promise<ConfirmedBlockInfo | null> {
  let tip = await getCurrentBlockTip();

  const cached = txhashHeightCache[txHash];
  if (cached && cached > 0) {
    if (cached <= tip) {
      return { height: cached, tip };
    }

    // Cached height ahead of tip: refresh tip (TTL may be stale), then re-validate.
    const refreshedTip = await fetchBlockTipFromServer();
    if (refreshedTip != null) {
      tip = refreshedTip;
    }
    if (cached <= tip) {
      return { height: cached, tip };
    }

    const aheadBy = cached - tip;
    if (aheadBy <= MAX_CACHE_AHEAD_OF_TIP) {
      // Address-history height is trustworthy; our tip is just lagging.
      return { height: cached, tip };
    }

    delete txhashHeightCache[txHash];
  }

  if (!mainClient) return null;

  try {
    const verboseTx = await mainClient.blockchainTransaction_get(txHash, true);

    if (typeof verboseTx === 'string') {
      // Server didn't support verbose — decode locally.
      // Without txhashHeightCache entry we can't determine height.
      return null;
    }

    const confirmations = Number(verboseTx?.confirmations);
    if (!confirmations || confirmations <= 0) return null;

    const height = tip - confirmations + 1;
    if (height <= 0 || height > tip) {
      return null;
    }
    txhashHeightCache[txHash] = height;
    return { height, tip };
  } catch (e) {
    console.warn('getConfirmedBlockHeight: failed', e);
    return null;
  }
}

/**
 * Fetches actual block header timestamps from the Electrum server for the given heights.
 * Parses the 80-byte hex-encoded header to extract the 4-byte LE timestamp at byte offset 68.
 */
export async function getBlockTimestamps(heights: number[]): Promise<Record<number, number>> {
  if (!mainClient) throw new Error('Electrum client is not connected');
  const result: Record<number, number> = {};
  const promises = heights.map(async height => {
    try {
      const headerHex: string = await mainClient.blockchainBlock_header(height);
      // timestamp is at bytes 68–71 of the 80-byte header (hex chars 136–143), little-endian uint32
      const tsHex = headerHex.slice(136, 144);
      /* eslint-disable no-bitwise */
      const timestamp =
        parseInt(tsHex.slice(0, 2), 16) |
        (parseInt(tsHex.slice(2, 4), 16) << 8) |
        (parseInt(tsHex.slice(4, 6), 16) << 16) |
        ((parseInt(tsHex.slice(6, 8), 16) << 24) >>> 0);
      /* eslint-enable no-bitwise */
      result[height] = timestamp;
    } catch (e) {
      console.warn(`Failed to fetch block header for height ${height}:`, e);
    }
  });
  await Promise.all(promises);
  return result;
}

const splitIntoChunks = function (arr: any[], chunkSize: number) {
  const groups = [];
  let i;
  for (i = 0; i < arr.length; i += chunkSize) {
    groups.push(arr.slice(i, i + chunkSize));
  }
  return groups;
};

const semVerToInt = function (semver: string): number {
  if (!semver) return 0;
  if (semver.split('.').length !== 3) return 0;

  const ret = Number(semver.split('.')[0]) * 1000000 + Number(semver.split('.')[1]) * 1000 + Number(semver.split('.')[2]) * 1;

  if (isNaN(ret)) return 0;

  return ret;
};

/** Separate, proof-gated transport; existing Unified-only callers remain unchanged. */
export async function broadcastStandardHardware(
  hex: string,
  request: Psbt,
  assertStillAuthorized: () => void,
  skipReplayCheck = false,
  wallet?: WatchOnlyWallet,
  knownExclusive?: ExclusiveAncestry,
): Promise<string> {
  const client = mainClient;
  const generation = disconnectGeneration;
  // The wallet holds the reviewed request and signed bytes in memory. A bare
  // skip flag (including one supplied by an importer) cannot authorize a send.
  let assertOneSend: (() => void) | undefined;
  if (skipReplayCheck) {
    assertStandardHardwareSendAvailable(true);
    const { assertReviewedOneSend } = await import('../class/wallets/watch-only-wallet');
    assertOneSend = () => assertReviewedOneSend(wallet, request, hex);
    assertOneSend();
  } else {
    assertStandardHardwareReleased();
  }
  const reviewed = assertStandardHardwareResult(hex, request);
  if (!client || !isConnected()) throw new Error('Electrum client is not connected');
  const assertCurrent = () => {
    assertStillAuthorized();
    assertOneSend?.();
    if (client !== mainClient || generation !== disconnectGeneration || !isConnected())
      throw new Error('Electrum connection changed during protection verification');
  };
  const checked = async <T>(read: () => Promise<T>): Promise<T> => {
    assertCurrent();
    const result = await read();
    assertCurrent();
    return result;
  };
  await verifyStandardHardwareFunding(
    requestFundingInputs(request),
    {
      assertCurrent,
      raw: ids => checked(() => multiGetTransactionByTxid(ids, false)),
      history: addresses => checked(() => multiGetHistoryByAddress(addresses)),
      tip: () => checked(() => getReportedBlockTip(true)),
      separation: skipReplayCheck ? undefined : parents => verifyPublicFundingSeparation(parents, assertCurrent),
      exclusive: skipReplayCheck ? undefined : (point, path, height) => verifyPublicExclusiveSeparation(point, path, height, assertCurrent),
    },
    skipReplayCheck,
    knownExclusive,
  );
  assertCurrent();
  // Both protected and one-send paths use the same bounded, single submission.
  let returnedId: string;
  try {
    returnedId = await boundedRequest<string>(client.blockchainTransaction_broadcast(hex), 20000);
  } catch (error) {
    // electrum-client rejects with the JSON-RPC error object for a server
    // rejection, and an Error for socket closure or timeout after submission.
    if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'number')
      throw new Error('The XBT server rejected the transaction. Return to Send to review it again.');
    throw new UnknownBroadcastOutcome('XBT');
  }
  if (returnedId !== reviewed.getId()) throw new UnknownBroadcastOutcome('XBT');
  return returnedId;
}
