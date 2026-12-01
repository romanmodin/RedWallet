import Foundation
import Network
import React
import UIKit

// This bridge is compiled only into the separate foreground QA app.
@objc(KiloJoinFixtureRelay)
final class KiloJoinFixtureRelay: NSObject {
    @objc static func requiresMainQueueSetup() -> Bool { true }
    @objc var methodQueue: DispatchQueue { .main }

    private var listener: NWListener?
    private var connections: [NWConnection] = []
    private var observer: NSObjectProtocol?
    private var initialEvents: [[String: Any]] = []
    private var resumedEvents: [[String: Any]] = []
    private var backgrounded = false
    private var acknowledgement: [String: Any] = [:]

    @objc func start(_ json: String, resolver resolve: @escaping RCTPromiseResolveBlock,
                     rejecter reject: @escaping RCTPromiseRejectBlock) {
        guard Bundle.main.bundleIdentifier == "com.romanmodin.kilojoin-foreground-qa",
              listener == nil, let data = json.data(using: .utf8),
              let ack = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            reject("fixture", "Invalid fixture configuration", nil)
            return
        }
        do {
            let parameters = NWParameters.tcp
            parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
            let websocket = NWProtocolWebSocket.Options()
            websocket.autoReplyPing = true
            parameters.defaultProtocolStack.applicationProtocols.insert(websocket, at: 0)
            let server = try NWListener(using: parameters)
            listener = server
            acknowledgement = ack
            observer = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification,
                                                              object: nil, queue: .main) { [weak self] _ in
                if self?.initialEvents.isEmpty == false { self?.backgrounded = true }
            }
            var pending = true
            server.stateUpdateHandler = { state in
                guard pending else { return }
                switch state {
                case .ready:
                    pending = false
                    resolve(server.port.map { Int($0.rawValue) })
                case .failed(let error):
                    pending = false
                    reject("relay", "Loopback listener failed", error)
                default: break
                }
            }
            server.newConnectionHandler = { [weak self] socket in
                guard let self, self.connections.count < 8 else { socket.cancel(); return }
                // Classify at accept time. A pre-background socket can never receive the delayed ACK.
                let resumed = self.backgrounded
                self.connections.append(socket)
                socket.start(queue: .main)
                self.receive(socket, resumed: resumed)
            }
            server.start(queue: .main)
        } catch { reject("relay", "Could not start loopback listener", error) }
    }

    private func receive(_ socket: NWConnection, resumed: Bool) {
        socket.receiveMessage { [weak self] data, _, _, error in
            guard let self, error == nil, let data, data.count < 65536,
                  let frame = try? JSONSerialization.jsonObject(with: data) as? [Any],
                  frame.count >= 2 else { socket.cancel(); return }
            var replies: [[Any]] = []
            switch frame[0] as? String {
            case "REQ":
                guard let subscription = frame[1] as? String else { socket.cancel(); return }
                if resumed { replies.append(["EVENT", subscription, self.acknowledgement]) }
                replies.append(["EOSE", subscription])
            case "EVENT":
                guard let event = frame[1] as? [String: Any], let id = event["id"] as? String else {
                    socket.cancel(); return
                }
                if resumed {
                    if self.resumedEvents.count < 16 { self.resumedEvents.append(event) }
                } else if self.initialEvents.count < 16 { self.initialEvents.append(event) }
                replies.append(["OK", id, true])
            case "CLOSE": break
            default: socket.cancel(); return
            }
            for reply in replies {
                let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
                let context = NWConnection.ContentContext(identifier: "relay", metadata: [metadata])
                guard let bytes = try? JSONSerialization.data(withJSONObject: reply) else { socket.cancel(); return }
                socket.send(content: bytes, contentContext: context, isComplete: true, completion: .contentProcessed { err in
                    if err != nil { socket.cancel() }
                })
            }
            self.receive(socket, resumed: resumed)
        }
    }

    @objc func observations(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        resolve(["initial": initialEvents, "resumed": resumedEvents])
    }

    @objc func stop() {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        listener?.stateUpdateHandler = nil
        listener?.cancel()
        connections.forEach { $0.cancel() }
        connections.removeAll()
    }
}
