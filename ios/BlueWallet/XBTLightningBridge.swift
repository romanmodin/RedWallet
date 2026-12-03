#if os(iOS) && !targetEnvironment(macCatalyst)
import Foundation
import UIKit
import React
import XBTLightning

@objc(XBTLightningBridge)
final class XBTLightningBridge: NSObject {
    @objc static func requiresMainQueueSetup() -> Bool { false }


    @objc(offers:value:sats:feeLimit:resolver:rejecter:)
    func offers(_ action: String, value: String, sats: String, feeLimit: String,
                resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                switch action {
                case "create":
                    guard let amount = UInt64(sats) else { throw Bolt12FailureBridge.invalidAmount }
                    resolve(try await RegtestNode.shared.createOffer(description: value, sats: amount))
                case "list":
                    resolve(try await RegtestNode.shared.listOffers())
                case "enable", "disable":
                    try await RegtestNode.shared.setOfferEnabled(id: value, enabled: action == "enable")
                    resolve(true)
                case "review":
                    guard let amount = UInt64(sats), let fee = UInt64(feeLimit) else { throw Bolt12FailureBridge.invalidAmount }
                    resolve(try await RegtestNode.shared.reviewOffer(value, sats: amount, feeSats: fee))
                case "pay":
                    guard await MainActor.run(body: { UIApplication.shared.applicationState == .active }) else {
                        reject("payment_not_submitted_canceled", "Action canceled. Nothing was submitted.", nil)
                        return
                    }
                    resolve(try await RegtestNode.shared.payOffer(token: value))
                case "pending":
                    resolve(try await RegtestNode.shared.savedOfferPayment())
                case "reset":
                    try await RegtestNode.shared.resetOfferPayment()
                    resolve(true)
                default: reject("unknown_action", "Unknown offer operation.", nil)
                }
            } catch let error as PaymentSubmissionFailure { reject(error.code, error.localizedDescription, nil) }
            catch { reject("offer_error", error.localizedDescription, nil) }
        }
    }

    @objc(bridgeRequest:url:method:body:resolver:rejecter:)
    func bridgeRequest(_ id: String, url: String, method: String, body: String,
                       resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        BridgeHTTPTransport.shared.request(id: id, url: url, method: method, body: body) { result in
            switch result {
            case .success(let response): resolve(response)
            case .failure: reject("bridge_transport", "Secure bridge request failed or was canceled.", nil)
            }
        }
    }

    @objc(cancelBridgeRequest:)
    func cancelBridgeRequest(_ id: String) { BridgeHTTPTransport.shared.cancel(id: id) }

    @objc(bridgePayment:value:resolver:rejecter:)
    func bridgePayment(_ operation: String, value: String, resolver resolve: @escaping RCTPromiseResolveBlock,
                       rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                switch operation {
                case "review": resolve(try await RegtestNode.shared.reviewBridgePayment(value))
                case "status": resolve(try await RegtestNode.shared.bridgePaymentStatus(hash: value))
                case "pay": resolve(try await RegtestNode.shared.payBridgeInvoice(value))
                default: reject("bridge_operation", "Unknown cross-chain payment operation.", nil)
                }
            } catch let error as PaymentSubmissionFailure { reject(error.code, error.localizedDescription, nil) }
            catch let error as BridgePaymentFailure { reject("bridge_liquidity", error.localizedDescription, nil) }
            catch { reject("bridge_payment_error", "The XBT node could not verify the bridge payment. Check payment status before trying again.", nil) }
        }
    }

    @objc(nodeName:value:resolver:rejecter:)
    func nodeName(_ action: String, value: String, resolver resolve: @escaping RCTPromiseResolveBlock,
                  rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                switch action {
                case "get": resolve(try await RegtestNode.shared.nodeNameState())
                case "save": resolve(try await RegtestNode.shared.saveNodeName(value))
                default: reject("unknown_action", "Unknown node name operation.", nil)
                }
            } catch { reject("node_name_failed", error.localizedDescription, nil) }
        }
    }

    @objc(network:value:resolver:rejecter:)
    func network(_ action: String, value: String, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                if action == "select" { try await RegtestNode.shared.selectTransport(value) }
                else if action != "get" && action != "resume" { throw NSError(domain: "Network", code: 1) }
                resolve(try await RegtestNode.shared.networkState(resume: action == "resume"))
            } catch { reject("network_failed", error.localizedDescription, nil) }
        }
    }

    @objc(watchtower:value:resolver:rejecter:)
    func watchtower(_ action: String, value: String, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                switch action {
                case "add": try await RegtestNode.shared.addWatchtower(value)
                case "remove": try await RegtestNode.shared.removeWatchtower(value)
                case "list": break
                default: throw NSError(domain: "Watchtower", code: 1)
                }
                resolve(try await RegtestNode.shared.watchtowers().map {
                    ["key": $0.key, "addresses": $0.addresses, "eligible": $0.eligible, "sessions": String($0.sessions),
                     "acknowledged": String($0.acknowledged), "pending": String($0.pending)] as [String: Any]
                })
            } catch { reject("watchtower_failed", error.localizedDescription, nil) }
        }
    }

    @objc(splice:value:resolver:rejecter:)
    func splice(_ action: String, value: String, resolver resolve: @escaping RCTPromiseResolveBlock,
                rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                if action == "confirm" { resolve(try await RegtestNode.shared.splice(token: value)); return }
                guard action == "review", let data = value.data(using: .utf8), data.count <= 1024,
                      let fields = try JSONSerialization.jsonObject(with: data) as? [String: String],
                      let point = fields["point"], let direction = fields["direction"],
                      let sats = fields["sats"].flatMap(UInt64.init), let rate = fields["feeRate"].flatMap(UInt64.init) else {
                    throw NSError(domain: "Splice", code: 1, userInfo: [NSLocalizedDescriptionKey: "Enter a valid channel resize amount and fee rate."])
                }
                resolve(try await RegtestNode.shared.reviewSplice(point: point, direction: direction, sats: sats, feeRate: rate).dictionary)
            } catch SpliceFailure.outcomeUnknown {
                reject("splice_unknown", SpliceFailure.outcomeUnknown.localizedDescription, nil)
            } catch { reject("splice_failed", error.localizedDescription, nil) }
        }
    }

    @objc(wallet:value:resolver:rejecter:)
    func wallet(_ action: String, value: String, resolver resolve: @escaping RCTPromiseResolveBlock,
                rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                if action == "overview" { resolve(try await RegtestNode.shared.walletOverview()); return }
                guard let offset = UInt64(value) else { throw NSError(domain: "Wallet", code: 1) }
                resolve(try await RegtestNode.shared.walletActivity(action, offset: offset))
            } catch { reject("wallet_snapshot_failed", error.localizedDescription, nil) }
        }
    }

    @objc(peer:rejecter:)
    func peer(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do { resolve(try await RegtestNode.shared.savedMainnetPeer()) }
            catch { reject("peer_settings_failed", "Could not read saved XBT peer settings.", nil) }
        }
    }

    @objc(recovery:phrase:source:resolver:rejecter:)
    func recovery(_ operation: String, phrase: String, source: String,
                  resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                switch operation {
                case "export":
                    let bytes = try await RegtestNode.shared.recoveryFile(phrase: phrase)
                    let file = FileManager.default.temporaryDirectory.appendingPathComponent("RedWallet-mainnet-" + UUID().uuidString + ".rwln")
                    try bytes.write(to: file, options: [.atomic, .completeFileProtection])
                    resolve(file.absoluteString)
                case "restore":
                    let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].resolvingSymlinksInPath()
                    guard let url = URL(string: source), url.isFileURL,
                          url.resolvingSymlinksInPath().path.hasPrefix(caches.path + "/") else {
                        reject("invalid_file", "Choose a local Lightning recovery file.", nil); return
                    }
                    let properties = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
                    guard properties.isRegularFile == true, let size = properties.fileSize, size <= 4 * 1024 * 1024 else {
                        reject("invalid_file", "Invalid Lightning recovery file.", nil); return
                    }
                    try await RegtestNode.shared.restore(file: Data(contentsOf: url), phrase: phrase)
                    resolve("Recovery submitted.")
                default: reject("unknown_action", "Unknown recovery operation.", nil)
                }
            } catch { reject("recovery_failed", "Recovery failed. Check the file, passphrase and node state.", nil) }
        }
    }

    @objc(manage:value:sats:feeRate:resolver:rejecter:)
    func manage(_ operation: String, value: String, sats: String, feeRate: String,
                resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                switch operation {
                case "channels":
                    let channels = try await RegtestNode.shared.listChannels()
                    resolve(channels.map { ["point": $0.point, "peer": $0.peer, "active": $0.active,
                                           "localSats": String($0.localSats)] as [String: Any] })
                case "channelStatus":
                    let channels = try await RegtestNode.shared.channelStatus()
                    resolve(channels.map { channel -> [String: Any] in
                        var item: [String: Any] = [
                            "point": channel.point, "peer": channel.peer, "state": channel.state,
                            "active": channel.state == "active", "localSats": String(channel.localSats)]
                        if let remote = channel.remoteSats { item["remoteSats"] = String(remote) }
                        item["sendLimits"] = channel.sendLimits
                        item["receiveLimits"] = channel.receiveLimits
                        item["peerAlias"] = channel.peerAlias
                        item["peerAddress"] = channel.peerAddress
                        item["originalPoint"] = channel.originalPoint
                        item["peerFunding"] = channel.peerFunding?.dictionary
                        if let splice = channel.splice {
                            var state: [String: Any] = ["status": splice.status, "progress": splice.progress, "txid": splice.txid,
                                                       "confirmations": String(splice.confirmations), "lockDepth": String(splice.lockDepth)]
                            if let count = splice.onchainConfirmations { state["onchainConfirmations"] = String(count) }
                            if let locked = splice.weLocked { state["weLocked"] = locked }
                            if let locked = splice.peerLocked { state["peerLocked"] = locked }
                            item["splice"] = state
                        }
                        if let remaining = channel.confirmationsRemaining {
                            item["confirmationsRemaining"] = remaining
                        }
                        return item
                    })
                case "openWithReceiveLimits":
                    struct OpenOptions: Decodable {
                        let peer: String
                        let minimum: UInt64?
                        let maximum: UInt64?
                    }
                    let options = try JSONDecoder().decode(OpenOptions.self, from: Data(value.utf8))
                    guard options.minimum != nil || options.maximum != nil else {
                        reject("invalid_limits", "Enter a receive limit for this channel.", nil)
                        return
                    }
                    resolve(try await RegtestNode.shared.openChannel(to: options.peer, sats: UInt64(sats) ?? 0,
                        feeRate: UInt64(feeRate) ?? 0, minReceiveSats: options.minimum, maxReceiveSats: options.maximum))
                case "withdrawReview":
                    let review = try await RegtestNode.shared.reviewWithdrawal(address: value, sats: UInt64(sats) ?? 0,
                                                                              feeRate: UInt64(feeRate) ?? 0)
                    resolve(["token": review.token, "address": review.address, "sats": String(review.sats),
                             "feeRate": String(review.feeRate)])
                case "withdraw":
                    resolve(try await RegtestNode.shared.withdraw(token: value))
                case "close":
                    resolve(try await RegtestNode.shared.closeChannel(point: value, feeRate: UInt64(feeRate) ?? 0))
                case "history":
                    resolve(try await RegtestNode.shared.onchainHistory())
                default: reject("unknown_action", "Unknown node management operation.", nil)
                }
            } catch { reject("management_failed", error.localizedDescription, nil) }
        }
    }

    @objc(payInvoice:hash:sats:feeLimit:resolver:rejecter:)
    func payInvoice(_ invoice: String, hash: String, sats: String, feeLimit: String,
                    resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                guard let amount = UInt64(sats), let fee = UInt64(feeLimit) else { throw PaymentSubmissionFailure.invalidReview }
                resolve(try await RegtestNode.shared.pay(invoice: invoice, expectedHash: hash, expectedSats: amount, feeLimit: fee))
            } catch let error as PaymentSubmissionFailure { reject(error.code, error.localizedDescription, nil) }
            catch { reject("invoice_error", error.localizedDescription, nil) }
        }
    }

    @objc(invoice:value:hash:sats:resolver:rejecter:)
    func invoice(_ operation: String, value: String, hash: String, sats: String,
                 resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                switch operation {
                case "connect":
                    try await RegtestNode.shared.connect(to: value)
                    resolve("Peer connected.")
                case "open":
                    resolve(try await RegtestNode.shared.openChannel(to: value, sats: UInt64(sats) ?? 0, feeRate: hash.isEmpty ? 1 : (UInt64(hash) ?? 0)))
                case "receive":
                    let invoice = try await RegtestNode.shared.receive(sats: UInt64(sats) ?? 0)
                    resolve(invoice)
                case "cancel":
                    try await RegtestNode.shared.cancelInvoice(hash: hash)
                    resolve(true)
                case "decode":
                    let info = try await RegtestNode.shared.decode(value)
                    resolve(["sats": String(info.sats), "destination": info.destination, "hash": info.hash])
                case "pay":
                    let settled = try await RegtestNode.shared.pay(invoice: value, expectedHash: hash, expectedSats: UInt64(sats) ?? 0)
                    resolve(settled)
                default: reject("unknown_action", "Unknown invoice operation.", nil)
                }
            } catch let error as PaymentSubmissionFailure { reject(error.code, error.localizedDescription, nil) }
            catch { reject("invoice_error", error.localizedDescription, nil) }
        }
    }

    @objc(firstSetup:value:resolver:rejecter:)
    func firstSetup(_ action: String, value: String, resolver resolve: @escaping RCTPromiseResolveBlock,
                    rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                switch action {
                case "get": break
                case "create": try await RegtestNode.shared.setupOrUnlock(firstSetup: value)
                case "apply": try await RegtestNode.shared.applyFirstSetup()
                default: throw NSError(domain: "LightningSetup", code: 1)
                }
                resolve(try await RegtestNode.shared.firstSetupOptions())
            } catch { reject("first_setup_failed", error.localizedDescription, nil) }
        }
    }

    @objc(run:peer:resolver:rejecter:)
    func run(_ action: String, peer: String, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        Task {
            do {
                switch action {
                case "start":
                    try await RegtestNode.shared.startSelectedMainnet(peer: peer)
                case "setup": try await RegtestNode.shared.setupOrUnlock()
                case "details":
                    resolve(try await RegtestNode.shared.details())
                    return
                case "fund":
                    resolve(try await RegtestNode.shared.fundingAddress())
                    return
                case "history":
                    resolve(try await RegtestNode.shared.recentPayments())
                    return
                case "backup":
                    let backup = try await RegtestNode.shared.channelBackup()
                    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("xbt-mainnet-channel-backup", isDirectory: true)
                    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                    let file = folder.appendingPathComponent("channel.backup")
                    try backup.write(to: file, options: [.atomic, .completeFileProtection])
                    resolve(file.absoluteString)
                    return
                case "progress":
                    resolve(await RegtestNode.shared.syncProgress())
                    return
                case "status": break
                default: reject("unknown_action", "Unknown Lightning operation.", nil); return
                }
                let status = try await RegtestNode.shared.status()
                resolve(status)
            } catch {
                reject("node_unavailable", error.localizedDescription, nil)
            }
        }
    }
}
private enum Bolt12FailureBridge: String, LocalizedError {
    case invalidAmount = "Enter a valid whole-sat amount and routing fee."
    var errorDescription: String? { rawValue }
}
#endif
