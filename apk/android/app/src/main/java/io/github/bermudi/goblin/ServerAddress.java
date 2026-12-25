package io.github.bermudi.goblin;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.IDN;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class ServerAddress {

    static final String PREFS = "goblin";
    static final String KEY_SERVER_URL = "server_url";

    private static final int TIMEOUT_MS = 10_000;
    private static final int MAX_REDIRECTS = 5;
    private static final Pattern NAMED_HOST = Pattern.compile("([\\p{L}\\p{M}\\p{N}._-]+)(?::([0-9]{1,5}))?");

    private ServerAddress() {}

    static String saved(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String url = prefs.getString(KEY_SERVER_URL, null);
        return (url == null || url.trim().isEmpty()) ? null : url.trim();
    }

    static void save(Context context, String url) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        if (!url.equals(saved(context))) {
            GoblinPushPlugin.clearBinding(context);
        }
        prefs.edit().putString(KEY_SERVER_URL, url).commit();
    }

    static boolean isSavedServer(Context context, String url) {
        String server = saved(context);
        if (url == null || server == null) {
            return false;
        }
        String origin = originOf(server);
        return origin != null && origin.equals(originOf(url));
    }

    static String originOf(String url) {
        try {
            URI uri = new URI(url);
            String scheme = uri.getScheme();
            String authority = uri.getRawAuthority();
            if (scheme == null || authority == null) {
                return null;
            }
            String host = uri.getHost();
            int port = uri.getPort();
            if (host == null) {
                Matcher named = NAMED_HOST.matcher(authority);
                if (!named.matches()) {
                    return null;
                }
                host = IDN.toASCII(named.group(1));
                port = named.group(2) == null ? -1 : Integer.parseInt(named.group(2));
            }
            scheme = scheme.toLowerCase(Locale.US);
            host = host.toLowerCase(Locale.US);
            if (host.indexOf(':') >= 0 && !host.startsWith("[")) {
                host = "[" + host + "]";
            }
            if (port == ("https".equals(scheme) ? 443 : 80)) {
                port = -1;
            }
            return scheme + "://" + host + (port == -1 ? "" : ":" + port);
        } catch (URISyntaxException | IllegalArgumentException ex) {
            return null;
        }
    }

    static String normalize(String input) {
        try {
            String trimmed = input == null ? "" : input.trim();
            if (trimmed.isEmpty()) {
                return null;
            }
            URI uri = new URI(trimmed.contains("://") ? trimmed : "https://" + trimmed);
            String scheme = uri.getScheme();
            String authority = uri.getRawAuthority();
            if (scheme == null || authority == null || uri.getUserInfo() != null) {
                return null;
            }
            scheme = scheme.toLowerCase(Locale.US);
            if (!scheme.equals("http") && !scheme.equals("https")) {
                return null;
            }
            return scheme + "://" + authority + "/app/";
        } catch (URISyntaxException ex) {
            return null;
        }
    }

    static String check(String url) {
        try {
            HttpURLConnection connection = open(url);
            int code = connection.getResponseCode();
            if (code != HttpURLConnection.HTTP_OK) {
                return "Goblin did not answer at " + url + " (HTTP " + code + ")";
            }
            String type = connection.getContentType();
            if (type == null || !type.toLowerCase(Locale.US).startsWith("text/html")) {
                return "Goblin did not answer at " + url + " (HTTP 200, Content-Type " + type + ")";
            }
            return null;
        } catch (IOException ex) {
            String message = ex.getMessage() == null ? ex.getClass().getSimpleName() : ex.getMessage();
            return "Could not reach " + url + ": " + message;
        }
    }

    private static HttpURLConnection open(String url) throws IOException {
        URL target = new URL(url);
        for (int redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
            HttpURLConnection connection = (HttpURLConnection) target.openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setRequestProperty("Accept", "text/html");
            int code = connection.getResponseCode();
            if (code < 300 || code >= 400) {
                return connection;
            }
            String location = connection.getHeaderField("Location");
            if (location == null) {
                return connection;
            }
            target = new URL(target, location);
        }
        throw new IOException("Too many redirects");
    }
}
