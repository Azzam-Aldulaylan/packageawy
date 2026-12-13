package io.github.azzamaldulaylan.packageawy.webview

import com.google.gson.JsonParser
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class RequestTraceTest {
    @Test
    fun `bridge tracing retains only identity and action`() {
        val payload = JsonParser.parseString("""{"type":"refresh","request":{"id":"abc-123"},"secret":"private"}""")
        assertEquals("request id=abc-123 type=refresh stage=bridge-forward", bridgeRequestTrace(payload))
    }

    @Test
    fun `bridge tracing ignores malformed identity and trace traffic`() {
        for (text in listOf("null", "{}", """{"type":"refresh","request":{"id":"line\nbreak"}}""",
            """{"type":"request-trace","request":{"id":"abc"}}""")) {
            assertNull(bridgeRequestTrace(JsonParser.parseString(text)))
        }
    }
}
