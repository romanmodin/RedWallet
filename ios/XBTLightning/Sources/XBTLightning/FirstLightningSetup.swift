import Foundation
import Lndmobile

struct FirstLightningSetup: Codable {
    // Kilombino's advertised Lightning peer, also used by TorSmokeTests.
    static let defaultPeer = "0222d36d7b634ead665c982145f6e4507ad65c4f369902ab3ca11e379d2139dc60@eu2pntt4zzsvm2fkcn5uaqxac2mj5t2fk5ecwyhhejp3deu7env2h2ad.onion:9735"
    let peer: String
    let tower: String
    let limit: UInt64
    var pendingPeer = true
    var pendingTower = true

    init(_ input: String) throws {
        guard input.utf8.count <= 2048,
              let fields = try JSONSerialization.jsonObject(with: Data(input.utf8)) as? [String: String],
              let peer = fields["peer"], let tower = fields["tower"],
              let amount = fields["limit"], let limit = UInt64(amount), limit > 0,
              limit <= LightningAmounts.maxChannelOpenSats else { throw NodeFailure.invalidAmount }
        _ = try LightningWatchtower.parse(peer, usingTor: true)
        _ = try LightningWatchtower.parse(tower, usingTor: true)
        self.peer = peer.lowercased()
        self.tower = tower.lowercased()
        self.limit = limit
    }

    var needsTor: Bool { peer.contains(".onion:") || tower.contains(".onion:") }

    static func load(_ url: URL) throws -> Self? {
        do { return try JSONDecoder().decode(Self.self, from: Data(contentsOf: url)) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return nil }
    }

    func save(_ url: URL) throws {
        try JSONEncoder().encode(self).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}

extension RegtestNode {
    func firstSetupFile() throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: false)
            .appendingPathComponent(directoryName).appendingPathComponent("channel-setup.json")
    }

    public func firstSetupOptions() throws -> [String: Any] {
        let settings = try FirstLightningSetup.load(firstSetupFile())
        return ["defaultPeer": FirstLightningSetup.defaultPeer, "defaultTower": LightningWatchtower.defaultURI,
                "peer": settings?.peer ?? "", "tower": settings?.tower ?? "",
                "limit": String(settings?.limit ?? LightningAmounts.maxChannelOpenSats),
                "pending": settings.map { $0.pendingPeer || $0.pendingTower } ?? false]
    }

    // Reconcile independently so a retry after a partial success is harmless.
    public func applyFirstSetup() async throws {
        if let running = firstSetupTask { return try await running.value }
        let task = Task { try await finishFirstSetup() }
        firstSetupTask = task
        defer { firstSetupTask = nil }
        try await task.value
    }

    private func finishFirstSetup() async throws {
        let file = try firstSetupFile()
        guard mainnet, var settings = try FirstLightningSetup.load(file),
              settings.pendingTower || settings.pendingPeer else { return }
        guard try await status() == "Running" else { throw NodeFailure.notSynced }
        if settings.needsTor && activeTransport != .tor { throw TransportFailure.restartRequired }
        var towerError: Error?
        if settings.pendingTower {
            do {
                let parts = settings.tower.components(separatedBy: "@")
                guard parts.count == 2 else { throw NodeFailure.invalidPeer }
                let towers = try await watchtowers()
                if !towers.contains(where: { $0.key == parts[0] && $0.addresses.contains(parts[1]) && $0.eligible }) {
                    try await addWatchtower(settings.tower)
                }
                settings.pendingTower = false
                try settings.save(file)
            } catch { towerError = error }
        }
        if settings.pendingPeer {
            let key = String(settings.peer.prefix(66))
            let peers = try ProtoFields(await rpc { LndmobileListPeers(Data(), $0) })
            let connected = try (peers.bytes[1] ?? []).map { try ProtoFields($0).string(1) }
            if !connected.contains(key) { try await connect(to: settings.peer) }
            settings.pendingPeer = false
            try settings.save(file)
        }
        if let towerError { throw towerError }
    }
}
