package io.github.azzamaldulaylan.packageawy.webview

import com.google.gson.JsonElement

private val REQUEST_ID = Regex("[a-zA-Z0-9-]{1,256}")
private val REQUEST_TYPE = Regex("[a-z-]{1,64}")

/** Only wire identity and action reach the log. */
internal fun bridgeRequestTrace(payload: JsonElement): String? = runCatching {
    val message = payload.asJsonObject
    val type = message.get("type").asString
    if (type == "request-trace") return null
    val id = message.getAsJsonObject("request").get("id").asString
    if (!id.matches(REQUEST_ID) || !type.matches(REQUEST_TYPE)) return null
    "request id=$id type=$type stage=bridge-forward"
}.getOrNull()
