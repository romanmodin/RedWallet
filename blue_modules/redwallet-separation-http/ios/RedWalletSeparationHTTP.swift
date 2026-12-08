import Foundation
import React
import UIKit

@objc(RedWalletSeparationHTTP)
final class RedWalletSeparationHTTP: NSObject, RCTInvalidating {
    // Read once so editing a preference cannot switch sources during a signing session.
    private static let referencePreferences = UserDefaults(suiteName: "com.romanmodin.redwallet.chain-reference")
    private static let referenceKey = "selectedHttpsEndpoint"
    private static var configuredReference: String? {
        referencePreferences?.string(forKey: referenceKey)
            ?? (Bundle.main.object(forInfoDictionaryKey: "RedWalletIndependentXbtTipURL") as? String)
    }
    private let transport = SeparationHTTPTransport(independentTipEndpoint:
        RedWalletSeparationHTTP.configuredReference.flatMap { URL(string: $0) })
    private var referenceProbe: SeparationHTTPTransport?
    private var backgroundObserver: NSObjectProtocol?
    // Calls from JS register and cancel on one queue, in bridge order.
    @objc var methodQueue: DispatchQueue { DispatchQueue.main }
    @objc static func requiresMainQueueSetup() -> Bool { false }
    @objc func constantsToExport() -> [AnyHashable: Any] {
        let scope = Bundle.main.object(forInfoDictionaryKey: "RedWalletKeystoneScope") as? String
        return ["internalKeystone": scope == "internal-testing"]
    }
    override init() {
        super.init()
        backgroundObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
        ) { [weak self] _ in
            self?.transport.cancelAll()
            self?.referenceProbe?.cancelAll()
        }
    }

    @objc(get:url:limit:resolver:rejecter:)
    func get(_ identifier: String, url: String, limit: Double,
             resolver resolve: @escaping RCTPromiseResolveBlock,
             rejecter reject: @escaping RCTPromiseRejectBlock) {
        guard UIApplication.shared.applicationState == .active, limit.isFinite, limit >= 1, limit <= 2_000_000, limit.rounded(.down) == limit else {
            reject("proof_http_invalid", "Invalid separation evidence request.", nil); return
        }
        transport.get(id: identifier, url: url, limit: Int(limit)) { result in
            switch result {
            case .success(let value): resolve(["status": 200, "url": value.url, "body": value.body, "serverTime": value.serverTime])
            case .failure: reject("proof_http_failed", "Coin separation evidence request failed.", nil)
            }
        }
    }

    @objc(readXbtTip:resolver:rejecter:)
    func readXbtTip(_ identifier: String, resolver resolve: @escaping RCTPromiseResolveBlock,
                    rejecter reject: @escaping RCTPromiseRejectBlock) {
        guard UIApplication.shared.applicationState == .active else {
            reject("proof_tip_inactive", "Tip unavailable while inactive.", nil); return
        }
        transport.readXbtTip(id: identifier) { result in
            switch result {
            case .success(let tip): resolve(["height": tip.height, "hash": tip.hash])
            case .failure: reject("proof_tip_failed", "Independent XBT tip unavailable.", nil)
            }
        }
    }
    // No URL argument crosses the bridge. Only an explicit native user action can save a reference.
    @objc(editXbtReference:rejecter:)
    func editXbtReference(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        guard UIApplication.shared.applicationState == .active,
              let presenter = RCTPresentedViewController(), presenter.viewIfLoaded?.window != nil,
              !(presenter is UIAlertController), referenceProbe == nil, let preferences = Self.referencePreferences else {
            reject("reference_busy", "Open the reference settings again.", nil); return
        }
        let editor = UIAlertController(title: "Independent XBT node",
            message: "Enter the HTTPS chain-reference endpoint of a validating node you trust. It must run separately from your wallet’s history server.",
            preferredStyle: .alert)
        editor.addTextField { field in
            field.text = Self.configuredReference
            field.placeholder = "https://your-node/chain-reference"
            field.keyboardType = .URL
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
        }
        editor.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in resolve(nil) })
        if preferences.object(forKey: Self.referenceKey) != nil {
            editor.addAction(UIAlertAction(title: "Clear personal reference", style: .destructive) { _ in
                preferences.removeObject(forKey: Self.referenceKey)
                resolve("Personal reference cleared. Quit and reopen RedWallet to apply.")
            })
        }
        editor.addAction(UIAlertAction(title: "Test and save", style: .default) { [weak editor] _ in
            let value = editor?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard let url = URL(string: value), SeparationHTTPTransport.tipComponents(url) != nil else {
                reject("invalid_reference", "Enter an HTTPS root or /chain-reference URL without credentials or a query.", nil); return
            }
            let probe = SeparationHTTPTransport(independentTipEndpoint: url)
            self.referenceProbe = probe
            probe.readXbtTip(id: "settings-probe") { result in
                DispatchQueue.main.async {
                    defer { probe.invalidate(); self.referenceProbe = nil }
                    guard self.referenceProbe === probe, UIApplication.shared.applicationState == .active,
                          case .success(let tip) = result else {
                        reject("reference_failed", "The node did not return a fresh XBT tip. Check the endpoint and try again.", nil); return
                    }
                    preferences.set(url.absoluteString, forKey: Self.referenceKey)
                    resolve("Reference responded at block " + String(tip.height) + ". Quit and reopen RedWallet to use it.")
                }
            }
        })
        presenter.present(editor, animated: true)
    }

    @objc func cancel(_ identifier: String) { transport.cancel(id: identifier) }
    @objc func invalidate() {
        if let backgroundObserver { NotificationCenter.default.removeObserver(backgroundObserver) }
        backgroundObserver = nil
        referenceProbe?.invalidate()
        referenceProbe = nil
        transport.invalidate()
    }
    deinit {
        if let backgroundObserver { NotificationCenter.default.removeObserver(backgroundObserver) }
        transport.invalidate()
    }
}
