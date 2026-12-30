package io.github.azzamaldulaylan.packageawy

import com.google.gson.JsonPrimitive
import java.nio.file.Path

/** Keep fixture paths rooted on the current drive with native separators. */
fun testPath(value: String): String = Path.of("").toAbsolutePath().root.resolve(value.removePrefix("/")).toString()

fun testPathJson(value: String): String = JsonPrimitive(testPath(value)).toString()
