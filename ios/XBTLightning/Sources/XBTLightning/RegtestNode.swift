import Foundation
import CryptoKit
import Security
import Lndmobile

public actor RegtestNode {
    public static let shared = RegtestNode()
    private var startup: Task<Void, Error>?
    private var preparing: Task<Void, Error>?
    private var activeNodeName: String?
    private(set) var activeTransport: LightningTransport = .direct

    private func networkSelectionURL() throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
            appropriateFor: nil, create: true).appendingPathComponent("XBTLightning-mainnet-network.json")
    }
    public func selectedTransport() throws -> LightningTransport { try LightningNetworkStore.load(at: networkSelectionURL()) }
    public func selectTransport(_ value: String) throws {
        guard let mode = LightningTransport(rawValue: value), preparing == nil else { throw NodeFailure.invalidReply }
        if mode == .tor { guard #available(iOS 17.0, *) else { throw TransportFailure.requiresNewerSystem } }
        try LightningNetworkStore.save(mode, at: networkSelectionURL())
    }
    public func networkState(resume: Bool = false) async throws -> [String: Any] {
        if resume && activeTransport == .tor && startup != nil { _ = try await LightningTor.shared.start() }
        let selected = try selectedTransport()
        let running = startup != nil || preparing != nil
        return ["selected": selected.rawValue, "active": activeTransport.rawValue, "running": running,
                "restartRequired": running && selected != activeTransport,
                "status": activeTransport == .tor ? await LightningTor.shared.status() : "Direct connection",
                "defaultTower": LightningWatchtower.defaultURI]
    }
    private let daemonObservation = DaemonObservation()
    var offerOperationBusy = false
    var offerReview: Bolt12Review?
    var firstSetupTask: Task<Void, Error>?
    private var provisioning = false
    var spliceReviews = SpliceReviews()
    var splicingPoints: Set<String> = []
    var managementBusy = false
    var withdrawalReviews: [String: (WithdrawalReview, Date)] = [:]
    var closingPoints: Set<String> = []
    private(set) var mainnet = false
    private var service: String { mainnet ? MainnetConfiguration.credentialService : "com.redwallet.xbt-lightning.regtest.v1" }
    var directoryName: String { mainnet ? MainnetConfiguration.directoryName : "XBTLightning-regtest" }
    var units: String { mainnet ? "sats" : "test sats" }
    var invoicePrefix: String { mainnet ? "lnbc" : "lnbcrt" }
    var addressPrefix: String { mainnet ? "bc1" : "bcrt1" }

    private func peerSelectionURL() throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                    appropriateFor: nil, create: true).appendingPathComponent("XBTLightning-mainnet-peer.json")
    }

    public func savedMainnetPeer() throws -> String {
        try MainnetPeerStore.load(at: peerSelectionURL())
    }

    private func nodeNameURL() throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
            appropriateFor: nil, create: true).appendingPathComponent("XBTLightning-mainnet-name.json")
    }

    public func nodeNameState() throws -> [String: Any] {
        LightningNodeName.state(saved: try LightningNodeName.load(at: nodeNameURL()), active: activeNodeName)
    }

    public func saveNodeName(_ value: String) throws -> [String: Any] {
        guard preparing == nil else { throw NodeNameFailure.starting }
        try LightningNodeName.save(value, at: nodeNameURL())
        return try nodeNameState()
    }

    public func startSelectedMainnet(peer: String) async throws {
        if let preparing { return try await preparing.value }
        let mode = try selectedTransport()
        guard startup == nil else {
            guard mainnet else { throw NodeFailure.invalidReply }
            guard mode == activeTransport else { throw TransportFailure.restartRequired }
            if mode == .tor { _ = try await LightningTor.shared.start() }
            return
        }
        let selected = peer.trimmingCharacters(in: .whitespacesAndNewlines)
        let validated = selected.isEmpty ? "" : try MainnetConfiguration.endpoint(selected, usingTor: mode == .tor)
        try MainnetPeerStore.save(validated, at: peerSelectionURL())
        let peers = validated.isEmpty ? MainnetConfiguration.defaultPeers : [validated]
        let alias = try LightningNodeName.load(at: nodeNameURL())
        activeTransport = mode
        let task = Task<Void, Error> {
            let connection = mode == .tor ? try await LightningTor.shared.start() : nil
            let config = try MainnetConfiguration.text(peers: peers, torPort: connection?.port, torFeeURL: connection?.feeURL, alias: alias)
            mainnet = true
            activeNodeName = alias
            try await startConfiguration(config)
        }
        preparing = task
        do { try await task.value; preparing = nil }
        catch { preparing = nil; throw error }
    }

    public func startMainnet(peers: [String] = MainnetConfiguration.defaultPeers) async throws {
        if startup != nil {
            guard mainnet else { throw NodeFailure.invalidReply }
            return
        }
        let alias = try LightningNodeName.load(at: nodeNameURL())
        let config = try MainnetConfiguration.text(peers: peers, alias: alias)
        mainnet = true
        activeNodeName = alias
        try await startConfiguration(config)
    }

    // SERVER_ACTIVE alone does not establish that the chain has caught up.
    func requireSynced() async throws {
        let info = try ProtoFields(await XBTLightningNode.info())
        guard info.integers[9] == 1 else { throw NodeFailure.notSynced }
    }


    // Accept a literal local IPv4 address only. Neither a URL nor arbitrary LND
    // config text is accepted from the app.
    static func privatePeer(_ host: String) throws -> String {
        let components = host.split(separator: ".", omittingEmptySubsequences: false)
        let ip = components.compactMap { UInt8($0) }
        guard ip.count == 4, ip.map(String.init).joined(separator: ".") == host,
              ip[0] == 127 || ip[0] == 10 || (ip[0] == 192 && ip[1] == 168) ||
              (ip[0] == 172 && (16...31).contains(ip[1])) else { throw NodeFailure.invalidPeer }
        return host
    }

    public func start(peer: String = "127.0.0.1") async throws {
        let peer = try Self.privatePeer(peer)
        guard !mainnet else { throw NodeFailure.invalidReply }
        try await startConfiguration("""
        [Application Options]
        nolisten=true
        norest=true
        nobootstrap=true
        protocol.splice=true
        protocol.wumbo-channels=true
        maxchansize=\(LightningAmounts.maxSats)
        tlsdisableautofill=true
        [Bitcoin]
        bitcoin.regtest=true
        bitcoin.blake2b-activation-height=150
        bitcoin.node=neutrino
        [neutrino]
        neutrino.connect=\(peer):18444
        [wtclient]
        wtclient.active=true
        """)
    }

    private func startConfiguration(_ configuration: String) async throws {
        if startup != nil { return }
        let directory = directoryName
        let observation = daemonObservation
        let task = Task<Void, Error> {
            let manager = FileManager.default
            var folder = try manager.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
                .appendingPathComponent(directory, isDirectory: true)
            try manager.createDirectory(at: folder, withIntermediateDirectories: true,
                                        attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
            var flags = URLResourceValues()
            flags.isExcludedFromBackup = true
            try folder.setResourceValues(flags)
            let conf = folder.appendingPathComponent("lnd.conf")
            try configuration.write(to: conf, atomically: true, encoding: .utf8)
            _ = try await rpc { LndmobileStart("--lnddir=" + folder.path + " --configfile=" + conf.path, StartupCallback($0, observation: observation)) }
        }
        startup = task
        await LightningBackgroundTime.shared.setNodeRunning(true)
        // The Go engine is process-wide. A timeout does not establish it stopped.
        try await waitForLightningStartup(task) {
            observation.recordFailure()
            await LightningBackgroundTime.shared.setNodeRunning(false)
        }
        // The mobile startup callback only means that the transport is listening.
        for _ in 0..<30 {
            if try await status() != "Starting" { return }
            try await Task.sleep(nanoseconds: 250_000_000)
        }
    }

    public func status() async throws -> String {
        guard startup != nil else { return preparing != nil ? (activeTransport == .tor ? "Tor connecting" : "Starting") : "Stopped" }
        if daemonObservation.failed { return "Failed" }
        let fields = try ProtoFields(await rpc { LndmobileGetState(Data(), $0) })
        switch fields.integers[1] ?? 0 {
        case 0: return "Needs setup"
        case 1: return "Locked"
        case 2: return "Unlocked"
        case 3: return "RPC ready"
        case 4:
            if mainnet {
                let info = try ProtoFields(await XBTLightningNode.info())
                return info.integers[9] == 1 ? "Running" : "Syncing"
            }
            return "Running"
        case 255: return "Starting"
        default: throw NodeFailure.invalidReply
        }
    }

    // Bounded log inspection also works before the main RPC becomes available.
    public func syncProgress() async -> String {
        if preparing != nil && activeTransport == .tor { return await LightningTor.shared.status() }
        guard startup != nil else { return "Ready to start the XBT node." }
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return "Starting node…" }
        let chain = mainnet ? "mainnet" : "regtest"
        let url = base.appendingPathComponent(directoryName + "/logs/bitcoin/" + chain + "/lnd.log")
        guard let handle = try? FileHandle(forReadingFrom: url) else { return "Waiting for node startup…" }
        defer { try? handle.close() }
        guard let size = try? handle.seekToEnd() else { return "Starting node…" }
        do {
            try handle.seek(toOffset: size > 64_000 ? size - 64_000 : 0)
            let bytes = try handle.read(upToCount: 64_000) ?? Data()
            let text = String(decoding: bytes, as: UTF8.self)
            let pattern = try NSRegularExpression(pattern: "height[= ]([0-9]{3,7})")
            let ns = text as NSString
            let height = pattern.matches(in: text, range: NSRange(location: 0, length: ns.length))
                .compactMap { Int(ns.substring(with: $0.range(at: 1))) }.max()
            if let height { return "Last observed sync height: " + String(height) }
            return "Connecting to XBT chain peers. Initial sync may take several minutes."
        } catch { return "Waiting for sync progress…" }
    }

    private func pendingCreationURL() throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
            .appendingPathComponent(directoryName + "/pending-creation")
    }

    private struct Credentials: Codable {
        let password: Data
        let words: [Data]
    }

    private func credentials(create: Bool, restoring: [Data]? = nil) async throws -> Credentials {
        let match: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                     kSecAttrService as String: service, kSecAttrAccount as String: "node"]
        var query = match
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        let lookup = SecItemCopyMatching(query as CFDictionary, &item)
        if lookup == errSecSuccess, let data = item as? Data {
            let saved = try JSONDecoder().decode(Credentials.self, from: data)
            guard saved.words.count == 24 && saved.password.count == 32 else { throw NodeFailure.missingCredentials }
            // A previous installation can leave its Keychain entry behind.
            // Never silently initialize a second channel node with that identity.
            if create && restoring != saved.words {
                let pending = try? Data(contentsOf: pendingCreationURL())
                guard restoring == nil && pending == Data(SHA256.hash(data: saved.password)) else { throw NodeFailure.invalidRecovery }
            }
            return saved
        }
        guard lookup == errSecItemNotFound else { throw NodeFailure.keychain(lookup) }
        guard create else { throw NodeFailure.missingCredentials }
        let words: [Data]
        if let restoring { words = restoring }
        else {
            let fields = try ProtoFields(await rpc { LndmobileGenSeed(Data(), $0) })
            words = fields.bytes[1] ?? []
        }
        guard words.count == 24, words.allSatisfy({ !$0.isEmpty }) else { throw NodeFailure.invalidReply }
        var password = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, password.count, &password) == errSecSuccess else { throw NodeFailure.missingCredentials }
        let saved = Credentials(password: Data(password), words: words)
        var addition = match
        addition[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        addition[kSecValueData as String] = try JSONEncoder().encode(saved)
        if restoring == nil {
            try Data(SHA256.hash(data: saved.password)).write(to: pendingCreationURL(), options: [.atomic, .completeFileProtection])
        }
        let added = SecItemAdd(addition as CFDictionary, nil)
        guard added == errSecSuccess else { throw NodeFailure.keychain(added) }
        return saved
    }

    public func recoveryFile(phrase: String) async throws -> Data {
        let saved = try await credentials(create: false)
        let channels = try await channelBackup()
        return try RecoveryFile.seal(.init(words: saved.words, channelBackup: channels), phrase: phrase, mainnet: mainnet)
    }

    public func restore(file: Data, phrase: String) async throws {
        guard !provisioning else { throw NodeFailure.invalidRecovery }
        provisioning = true
        defer { provisioning = false }
        guard try await status() == "Needs setup" else { throw NodeFailure.invalidRecovery }
        let material = try RecoveryFile.open(file, phrase: phrase, mainnet: mainnet)
        if try FirstLightningSetup.load(firstSetupFile()) != nil {
            try FileManager.default.removeItem(at: firstSetupFile())
        }
        let saved = try await credentials(create: true, restoring: material.words)
        let snapshot = ProtoFields.field(2, data: ProtoFields.field(2, data: material.channelBackup))
        var request = ProtoFields.field(1, data: saved.password) + ProtoFields.field(4, integer: 2500) + ProtoFields.field(5, data: snapshot)
        for word in saved.words { request += ProtoFields.field(2, data: word) }
        _ = try await rpc { LndmobileInitWallet(request, $0) }
    }

    public func setupOrUnlock(firstSetup: String? = nil) async throws {
        guard !provisioning else { throw NodeFailure.invalidReply }
        provisioning = true
        defer { provisioning = false }
        switch try await status() {
        case "Needs setup":
            if let input = firstSetup {
                guard mainnet else { throw NodeFailure.invalidReply }
                let settings = try FirstLightningSetup(input)
                if settings.needsTor { try selectTransport("tor") }
                try settings.save(firstSetupFile())
            }
            let saved = try await credentials(create: true)
            var request = ProtoFields.field(1, data: saved.password)
            for word in saved.words { request += ProtoFields.field(2, data: word) }
            _ = try await rpc { LndmobileInitWallet(request, $0) }
            try? FileManager.default.removeItem(at: pendingCreationURL())
        case "Locked":
            guard firstSetup == nil else { throw NodeFailure.invalidReply }
            let saved = try await credentials(create: false)
            _ = try await rpc { LndmobileUnlockWallet(ProtoFields.field(1, data: saved.password), $0) }
        default: throw NodeFailure.invalidReply
        }
    }
}
