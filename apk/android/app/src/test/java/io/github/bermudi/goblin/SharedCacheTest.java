package io.github.bermudi.goblin;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.util.Random;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class SharedCacheTest {
    @Rule
    public final TemporaryFolder folder = new TemporaryFolder();

    @Test
    public void aFileIsHandedOverInSmallPiecesAndThenDeleted() throws IOException {
        SharedCache cache = new SharedCache(new File(folder.getRoot(), "shared"));
        byte[] photo = new byte[SharedCache.CHUNK_BYTES * 2 + 17];
        new Random(1).nextBytes(photo);
        SharedCache.Entry entry = cache.save(new ByteArrayInputStream(photo), photo.length);
        assertEquals(photo.length, entry.size);
        ByteArrayOutputStream received = new ByteArrayOutputStream();
        while (received.size() < entry.size) {
            byte[] chunk = cache.chunk(entry.id, received.size());
            assertEquals(Math.min(SharedCache.CHUNK_BYTES, photo.length - received.size()), chunk.length);
            received.write(chunk);
        }
        assertArrayEquals(photo, received.toByteArray());
        assertThrows(IOException.class, () -> cache.chunk(entry.id, 0));
    }

    @Test
    public void aFileOverTheLimitIsNotKept() throws IOException {
        File dir = new File(folder.getRoot(), "shared");
        SharedCache cache = new SharedCache(dir);
        assertNull(cache.save(new ByteArrayInputStream(new byte[11]), 10));
        assertEquals(0, dir.list().length);
    }

    @Test
    public void onlyItsOwnFilesCanBeReadAndClearingDropsThem() throws IOException {
        File dir = new File(folder.getRoot(), "shared");
        SharedCache cache = new SharedCache(dir);
        folder.newFile("secret");
        assertThrows(IOException.class, () -> cache.chunk("../secret", 0));
        SharedCache.Entry entry = cache.save(new ByteArrayInputStream(new byte[3]), 10);
        cache.clear();
        assertFalse(new File(dir, entry.id).exists());
    }
}
