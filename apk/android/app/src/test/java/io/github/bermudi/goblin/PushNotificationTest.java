package io.github.bermudi.goblin;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

import java.util.Map;
import org.junit.Test;

public class PushNotificationTest {
    @Test
    public void tapOpensOnlyTheConversationForTheCurrentServerBinding() {
        String server = "https://goblin.example.test:4242";
        String id = "fixture-installation";
        assertEquals(server + "/app/c/chat_123", PushNotification.link(server, "/app/c/chat_123", id, id));
        assertNull(PushNotification.link(server, "/app/c/chat_123", id, "replacement"));
        assertNull(PushNotification.link(server, "/app/c/chat_123", id, null));
        assertNull(PushNotification.link(server, "https://elsewhere.example.test/app/c/chat_123", id, id));
        assertNull(PushNotification.link(server, "//elsewhere.example.test/app/c/chat_123", id, id));
        assertNull(PushNotification.link(server, "/app/c/abc%2Fdef", id, id));
        assertNull(PushNotification.link(server, "/app/c/abc?other=1", id, id));
    }

    @Test
    public void parsesOnlyCompleteNotificationDataWithAConversationPath() {
        var parsed = PushNotification.from(Map.of(
            "title", "goblin",
            "body", "Your reply is ready",
            "installationId", "fixture-installation",
            "tag", "fixture-tag",
            "url", "/app/c/chat_123"
        ));
        assertNotNull(parsed);
        assertEquals("Your reply is ready", parsed.body());
        assertEquals("/app/c/chat_123", parsed.path());
        assertNull(PushNotification.from(Map.of("url", "/app/c/chat_123")));
        assertNull(PushNotification.from(Map.of(
            "title", "goblin", "body", "Your reply is ready", "installationId", "fixture-installation",
            "tag", "fixture-tag", "url", "/app/c/../settings"
        )));
    }
}
