package io.github.bermudi.goblin;

import java.nio.charset.StandardCharsets;

final class DownloadName {

    static final int MAX_BYTES = 200;

    private static final String FALLBACK = "download";
    private static final int MAX_ENDING_BYTES = 20;

    private DownloadName() {}

    static String safe(String name) {
        String given = name == null ? "" : name;
        String last = given.substring(Math.max(given.lastIndexOf('/'), given.lastIndexOf('\\')) + 1);
        StringBuilder kept = new StringBuilder();
        last.codePoints().forEach(c -> {
            if (isDirectionControl(c)) {
                return;
            }
            kept.appendCodePoint(Character.isISOControl(c) || "\"*:<>?|".indexOf(c) >= 0 ? '_' : c);
        });
        String trimmed = trim(kept.toString());
        if (trimmed.isEmpty()) {
            return FALLBACK;
        }
        if (bytes(trimmed) <= MAX_BYTES) {
            return trimmed;
        }
        String ending = ending(trimmed);
        if (bytes(ending) > MAX_ENDING_BYTES) {
            ending = "";
        }
        StringBuilder stem = new StringBuilder();
        int room = MAX_BYTES - bytes(ending);
        for (int at = 0; at < trimmed.length() - ending.length(); ) {
            int c = trimmed.codePointAt(at);
            String next = new String(Character.toChars(c));
            room -= bytes(next);
            if (room < 0) {
                break;
            }
            stem.append(next);
            at += Character.charCount(c);
        }
        return trim(stem.toString()) + ending;
    }

    static String numbered(String name, int number) {
        if (number == 0) {
            return name;
        }
        String ending = ending(name);
        return name.substring(0, name.length() - ending.length()) + " (" + number + ")" + ending;
    }

    private static String ending(String name) {
        int dot = name.lastIndexOf('.');
        return dot > 0 ? name.substring(dot) : "";
    }

    private static String trim(String name) {
        int from = 0;
        int to = name.length();
        while (from < to && isEdge(name.charAt(from))) {
            from++;
        }
        while (to > from && isEdge(name.charAt(to - 1))) {
            to--;
        }
        return name.substring(from, to);
    }

    private static boolean isEdge(char c) {
        return c == '.' || Character.isWhitespace(c);
    }

    private static boolean isDirectionControl(int c) {
        return c == 0x200E || c == 0x200F || (c >= 0x202A && c <= 0x202E) || (c >= 0x2066 && c <= 0x2069);
    }

    private static int bytes(String text) {
        return text.getBytes(StandardCharsets.UTF_8).length;
    }
}
