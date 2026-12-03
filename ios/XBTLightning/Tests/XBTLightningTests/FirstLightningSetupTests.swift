import XCTest
@testable import XBTLightning

final class FirstLightningSetupTests: XCTestCase {
    private let peer = "02" + String(repeating: "a", count: 64) + "@peer.example:9735"
    private let tower = "03" + String(repeating: "b", count: 64) + "@tower.example:9911"

    private func selection(limit: String, tower: String? = nil) throws -> FirstLightningSetup {
        let fields = ["peer": peer, "tower": tower ?? self.tower, "limit": limit]
        return try FirstLightningSetup(String(decoding: JSONEncoder().encode(fields), as: UTF8.self))
    }

    func testSettingsValidationAndResume() throws {
        XCTAssertThrowsError(try selection(limit: "0"))
        XCTAssertThrowsError(try selection(limit: "100000001"))
        XCTAssertThrowsError(try selection(limit: "1", tower: "invalid"))
        var settings = try selection(limit: "100000000")
        XCTAssertEqual(settings.limit, 100000000)
        XCTAssertFalse(settings.needsTor)
        XCTAssertTrue(try selection(limit: "1", tower: LightningWatchtower.defaultURI).needsTor)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        XCTAssertNil(try FirstLightningSetup.load(file))
        settings.pendingTower = false
        try settings.save(file)
        let saved = try XCTUnwrap(FirstLightningSetup.load(file))
        XCTAssertTrue(saved.pendingPeer)
        XCTAssertFalse(saved.pendingTower)
        XCTAssertEqual(saved.tower, tower)
        XCTAssertEqual(saved.peer, peer)
    }
}
