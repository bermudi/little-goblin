package io.github.bermudi.goblin;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.content.Intent;
import org.junit.Test;

public class ShareIntentTest {
    @Test
    public void aShareIsTakenOnceAndNotAgainFromRecents() {
        assertTrue(ShareIntent.isNew(Intent.ACTION_SEND, 0, false));
        assertTrue(ShareIntent.isNew(Intent.ACTION_SEND_MULTIPLE, Intent.FLAG_ACTIVITY_NEW_TASK, false));
        assertFalse(ShareIntent.isNew(Intent.ACTION_SEND, 0, true));
        assertFalse(ShareIntent.isNew(Intent.ACTION_SEND, Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY, false));
        assertFalse(ShareIntent.isNew(Intent.ACTION_MAIN, 0, false));
    }

    @Test
    public void onlyAnImageIsCalledAPhoto() {
        assertEquals("photo", ShareIntent.noun("image/png"));
        assertEquals("file", ShareIntent.noun("text/plain"));
        assertEquals("file", ShareIntent.noun(null));
    }
}
