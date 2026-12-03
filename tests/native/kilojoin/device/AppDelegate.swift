import UIKit
import React
import React_RCTAppDelegate
import ReactAppDependencyProvider

@main
final class AppDelegate: RCTAppDelegate {
    override func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        precondition(Bundle.main.bundleIdentifier == "com.romanmodin.kilojoin-foreground-qa")
        moduleName = "BlueWallet"
        dependencyProvider = RCTAppDependencyProvider()
        initialProps = [:]
        return super.application(application, didFinishLaunchingWithOptions: options)
    }

    override func sourceURL(for bridge: RCTBridge) -> URL? { bundleURL() }
    override func bundleURL() -> URL? { Bundle.main.url(forResource: "main", withExtension: "jsbundle") }
}
