package io.bluewallet.bluewallet.lightning

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.*
import com.facebook.react.uimanager.ViewManager
import java.util.concurrent.Executors

class LightningPackage : ReactPackage {
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> =
        listOf<NativeModule>(LightningBridge(context)) + proofModules(context)
    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}

private val nodeThread = Executors.newSingleThreadExecutor()
class LightningBridge(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    override fun getName() = "XBTLightningBridge"
    // Display metadata only. The optional network() method is a different capability.
    override fun getConstants(): Map<String, Any> = mapOf("xbtNetwork" to MainnetConfiguration.network)
    private fun submit(promise: Promise, action: () -> Any) {
        nodeThread.execute {
            try { promise.resolve(action()) }
            catch (e: PaymentSubmissionException) { promise.reject(e.code, e.message) }
            catch (e: Exception) { promise.reject("xbt_node_failed", if (e is IllegalStateException) e.message ?: "Node operation failed." else "Node operation failed. Check the supplied values, connection and node state.") }
        }
    }
    @ReactMethod fun nodeName(action: String, value: String, promise: Promise) =
        submit(promise) { RegtestNode.nodeName(context, action, value) }
    @ReactMethod fun peer(promise: Promise) = submit(promise) { MainnetConfiguration.savedPeer(context) }
    @ReactMethod fun manage(operation: String, value: String, sats: String, feeRate: String, promise: Promise) =
        submit(promise) { NodeManagement.run(operation, value, sats, feeRate) }
    @ReactMethod fun run(action: String, peer: String, promise: Promise) = submit(promise) { RegtestNode.run(context,action,peer) }
    @ReactMethod fun wallet(operation: String, cursor: String, promise: Promise) =
        submit(promise) { RegtestNode.wallet(operation, cursor) }
    @ReactMethod fun invoice(operation: String, value: String, hash: String, sats: String, promise: Promise) =
        submit(promise) { RegtestNode.invoice(operation,value,hash,sats) }
    @ReactMethod fun payInvoice(invoice: String, hash: String, sats: String, feeLimit: String, promise: Promise) =
        submit(promise) { RegtestNode.payInvoice(invoice,hash,sats,feeLimit) }
    @ReactMethod fun recovery(operation: String, phrase: String, source: String, promise: Promise) =
        submit(promise) { RegtestNode.recovery(context,operation,phrase,source) }
}
