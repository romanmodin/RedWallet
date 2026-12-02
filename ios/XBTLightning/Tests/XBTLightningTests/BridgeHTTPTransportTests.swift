import XCTest
@testable import XBTLightning

private final class BridgeProtocolFixture: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard request.url!.path != "/api/quote" else { return } // cancellation fixture
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [:])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if request.url!.path == "/api/pow" {
            client?.urlProtocol(self, didLoad: Data(repeating: 65, count: 20000))
            client?.urlProtocol(self, didLoad: Data(repeating: 65, count: 20000))
        } else { client?.urlProtocol(self, didLoad: Data("{\"open\":true}".utf8)) }
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
final class BridgeHTTPTransportTests: XCTestCase {
    let origin = "https://bridge.kilombino.com"
    let quoteBody = "{\"invoice\":\"lnbc1fixture\",\"pow\":{\"challenge\":\"challenge\",\"nonce\":\"0\"}}"
    func client() -> BridgeHTTPTransport {
        let config = BridgeHTTPTransport.configuration()
        config.protocolClasses = [BridgeProtocolFixture.self]
        return BridgeHTTPTransport(configuration: config)
    }
    func testIsolatedSessionHasNoSharedCookiesCredentialsOrCache() throws {
        let config = BridgeHTTPTransport.configuration()
        XCTAssertNil(config.httpCookieStorage)
        XCTAssertNil(config.urlCredentialStorage)
        XCTAssertNil(config.urlCache)
        XCTAssertFalse(config.httpShouldSetCookies)
        XCTAssertEqual(config.timeoutIntervalForResource, 15)
        let request = try BridgeHTTPTransport.request(url: origin + "/api/quote", method: "POST", body: quoteBody)
        XCTAssertFalse(request.httpShouldHandleCookies)
        XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
        XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
        XCTAssertEqual(request.value(forHTTPHeaderField: "User-Agent"), "RedWallet")
    }
    func testOnlyPinnedHTTPSAPIAndExpectedPayloadAreAllowed() throws {
        for url in ["http://bridge.kilombino.com/api/info", "https://other.example/api/info",
                    "https://bridge.kilombino.com.other.example/api/info", "https://user:pass@bridge.kilombino.com/api/info",
                    origin + ":443/api/info", origin + "/api/info?token=private", origin + "/api/info#fragment", origin + "/"] {
            XCTAssertThrowsError(try BridgeHTTPTransport.request(url: url, method: "GET", body: ""))
        }
        XCTAssertThrowsError(try BridgeHTTPTransport.request(url: origin + "/api/info", method: "POST", body: "{}"))
        XCTAssertThrowsError(try BridgeHTTPTransport.request(url: origin + "/api/quote", method: "POST", body: "{\"macaroon\":\"secret\"}"))
        let status = origin + "/api/swap/" + String(repeating: "ab", count: 32) + "?t=" + String(repeating: "cd", count: 16)
        XCTAssertNoThrow(try BridgeHTTPTransport.request(url: status, method: "GET", body: ""))
    }
    func testLightningForkAllowsOnlyThePublicLimitsRead() throws {
        let limits = "https://lightningfork.com/v2/swap/submarine"
        XCTAssertNoThrow(try BridgeHTTPTransport.request(url: limits, method: "GET", body: ""))
        for url in [limits + "?destination=private", limits + "/", "https://lightningfork.com/api/info",
                    "https://lightningfork.com/api/quote", limits + "/refund", "https://lightningfork.com.example/v2/swap/submarine"] {
            XCTAssertThrowsError(try BridgeHTTPTransport.request(url: url, method: "GET", body: ""))
        }
        XCTAssertThrowsError(try BridgeHTTPTransport.request(url: limits, method: "POST", body: "{}"))
        XCTAssertThrowsError(try BridgeHTTPTransport.request(url: limits, method: "GET", body: "invoice"))
    }
    func testRedirectIsRefusedBeforeAnyFollowUpRequest() {
        let transport = client()
        defer { transport.invalidate() }
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let task = session.dataTask(with: URL(string: origin + "/api/quote")!)
        let response = HTTPURLResponse(url: task.originalRequest!.url!, statusCode: 307, httpVersion: "HTTP/1.1", headerFields: ["Location": "https://other.example/invoice"])!
        var called = false
        transport.urlSession(session, task: task, willPerformHTTPRedirection: response,
                             newRequest: URLRequest(url: URL(string: "https://other.example/invoice")!)) { followUp in
            called = true
            XCTAssertNil(followUp)
        }
        XCTAssertTrue(called)
    }
    func testOfflineResponseCompletesOnceWithoutNetworkAccess() {
        let transport = client()
        defer { transport.invalidate() }
        let done = expectation(description: "response")
        done.assertForOverFulfill = true
        transport.request(id: "valid", url: origin + "/api/info", method: "GET", body: "") { result in
            switch result {
            case .success(let response):
                XCTAssertEqual(response["status"] as? Int, 200)
                XCTAssertEqual(response["body"] as? String, "{\"open\":true}")
            case .failure(let error): XCTFail(String(describing: error))
            }
            done.fulfill()
        }
        wait(for: [done], timeout: 3)
    }
    func testChunkedOversizedResponseIsRejectedBeforeAccumulatingIt() {
        let transport = client()
        defer { transport.invalidate() }
        let done = expectation(description: "oversized")
        done.assertForOverFulfill = true
        transport.request(id: "large", url: origin + "/api/pow", method: "GET", body: "") { result in
            if case .success = result { XCTFail("Oversized response accepted") }
            done.fulfill()
        }
        wait(for: [done], timeout: 3)
    }
    func testCanceledRequestCannotReturnSuccess() {
        let transport = client()
        defer { transport.invalidate() }
        let done = expectation(description: "canceled")
        done.assertForOverFulfill = true
        transport.request(id: "cancel", url: origin + "/api/quote", method: "POST", body: quoteBody) { result in
            if case .success = result { XCTFail("Canceled request accepted") }
            done.fulfill()
        }
        transport.cancel(id: "cancel")
        wait(for: [done], timeout: 3)
    }
}
