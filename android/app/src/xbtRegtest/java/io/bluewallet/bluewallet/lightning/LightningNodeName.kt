package io.bluewallet.bluewallet.lightning

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.StandardCopyOption

// A public Lightning alias, stored only in this network's private app directory.
internal object LightningNodeName {
    const val defaultValue = "RedWallet"

    fun validate(input: String): String {
        require(input.length <= 128 && Charsets.UTF_8.newEncoder().canEncode(input))
        require(input.codePoints().noneMatch { cp ->
            Character.isISOControl(cp) || Character.getType(cp) == Character.FORMAT.toInt() ||
                cp == 0x2028 || cp == 0x2029 || "\"'\\[]#;=".indexOf(cp.toChar()) >= 0 && cp <= 0xffff
        })
        return input.trim().also { require(it.toByteArray(Charsets.UTF_8).size in 1..32) }
    }

    fun load(file: File): String {
        val bytes = try { Files.readAllBytes(file.toPath()) } catch (_: NoSuchFileException) { return defaultValue }
        require(bytes.size in 1..32)
        return validate(bytes.decodeToString(throwOnInvalidSequence = true))
    }

    fun save(file: File, input: String) {
        val value = validate(input)
        val tmp = File.createTempFile("alias-", ".tmp", requireNotNull(file.parentFile))
        try {
            FileOutputStream(tmp).use { it.write(value.toByteArray(Charsets.UTF_8)); it.fd.sync() }
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } finally { tmp.delete() }
    }

    fun state(saved: String, active: String?): Map<String, Any> =
        mapOf("saved" to saved, "active" to (active ?: ""), "restartRequired" to (active != null && saved != active))
}
