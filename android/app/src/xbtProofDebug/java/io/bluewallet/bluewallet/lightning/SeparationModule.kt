package io.bluewallet.bluewallet.lightning

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import io.bluewallet.bluewallet.BuildConfig

internal class SeparationModule(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context), LifecycleEventListener {
    private val transport = SeparationTransport()
    private val qualification = SeparationPolicy.qualified(
        BuildConfig.DEBUG, BuildConfig.XBT_HARDWARE_QUALIFICATION, BuildConfig.XBT_LIGHTNING_MAINNET,
        BuildConfig.APPLICATION_ID, context.packageName
    )

    override fun getName() = "RedWalletSeparationHTTP"
    override fun getConstants(): Map<String, Any> = mapOf("androidQualification" to qualification)
    override fun initialize() {
        super.initialize()
        context.addLifecycleEventListener(this)
    }
    override fun onHostResume() = transport.foreground(qualification)
    override fun onHostPause() = transport.foreground(false)
    override fun onHostDestroy() = transport.foreground(false)
    override fun invalidate() {
        transport.close()
        context.removeLifecycleEventListener(this)
        super.invalidate()
    }

    @ReactMethod fun cancel(id: String) = transport.cancel(id)
    @ReactMethod fun get(id: String, url: String, limit: Double, promise: Promise) {
        transport.get(id, url, limit) { value, error ->
            if (value != null) promise.resolve(Arguments.makeNativeMap(value))
            else promise.reject(error ?: "proof_http_failed", "Coin separation evidence request failed.")
        }
    }
}
