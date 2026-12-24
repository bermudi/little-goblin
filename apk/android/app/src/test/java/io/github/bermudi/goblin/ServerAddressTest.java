package io.github.bermudi.goblin;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class ServerAddressTest {
    @Test
    public void anOriginDropsThePathTheCaseAndTheDefaultPort() {
        assertEquals("https://goblin.example", ServerAddress.originOf("HTTPS://Goblin.Example:443/app/"));
        assertEquals("http://192.168.1.4:8787", ServerAddress.originOf("http://192.168.1.4:8787/app/c/x"));
        assertEquals("http://[::1]:8787", ServerAddress.originOf("http://[::1]:8787/app/"));
    }

    @Test
    public void aHostNameWithAnUnderscoreOrAnotherScriptStillHasAnOrigin() {
        assertEquals("http://my_server.lan:8787", ServerAddress.originOf("http://my_server.lan:8787/app/"));
        assertEquals("https://my_server.lan", ServerAddress.originOf("https://My_Server.lan:443/app/"));
        assertEquals("https://xn--mnchen-3ya.example", ServerAddress.originOf("https://münchen.example/app/"));
    }

    @Test
    public void anAddressThatNamesNoPlainHostHasNoOrigin() {
        assertNull(ServerAddress.originOf("http://evil.example\\@my_server.lan/"));
        assertNull(ServerAddress.originOf("http://someone@my_server.lan/"));
        assertNull(ServerAddress.originOf("http://my_server.lan:port/"));
        assertNull(ServerAddress.originOf("mailto:someone@example.test"));
        assertNull(ServerAddress.originOf("not an address"));
    }
}
