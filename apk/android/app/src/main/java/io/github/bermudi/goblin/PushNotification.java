package io.github.bermudi.goblin;

import java.util.Map;
import java.util.regex.Pattern;

record PushNotification(String installationId, String path, String title, String body, String tag) {
    private static final Pattern CONVERSATION = Pattern.compile("/app/c/[A-Za-z0-9][A-Za-z0-9_-]{0,63}");

    static PushNotification from(Map<String, String> data) {
        String id = data.get("installationId");
        String path = data.get("url");
        String title = data.get("title");
        String body = data.get("body");
        String tag = data.get("tag");
        if (id == null || !validPath(path) || title == null || body == null || tag == null || tag.isEmpty()) {
            return null;
        }
        return new PushNotification(id, path, title, body, tag);
    }

    static String link(String origin, String path, String id, String currentId) {
        return origin != null && validPath(path) && id != null && id.equals(currentId) ? origin + path : null;
    }

    private static boolean validPath(String path) {
        return path != null && CONVERSATION.matcher(path).matches();
    }
}
