package io.github.bermudi.goblin;

import android.content.Intent;

final class ShareIntent {

    private ShareIntent() {}

    static boolean isShare(String action) {
        return Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action);
    }

    static boolean isNew(String action, int flags, boolean restored) {
        return isShare(action) && !restored && (flags & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0;
    }

    static String noun(String mediaType) {
        return mediaType != null && mediaType.startsWith("image/") ? "photo" : "file";
    }
}
