package kilojoin.test
import com.kilombino.pyblockwatch.coinjoin.PoolSession
import com.kilombino.pyblockwatch.crypto.ScriptType
fun testPool(type: ScriptType, count: Int, paymentValues: List<Long>) = PoolSession.newPool(10000, 2.0, 5, 1, script = type, v3 = true, outputs = count, payments = paymentValues, async = true)
