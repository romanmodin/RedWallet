package io.bluewallet.bluewallet.lightning

import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext

internal fun proofModules(context: ReactApplicationContext): List<NativeModule> = listOf(SeparationModule(context))
