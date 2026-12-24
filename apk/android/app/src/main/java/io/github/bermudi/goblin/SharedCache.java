package io.github.bermudi.goblin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.util.UUID;

final class SharedCache {

    static final int CHUNK_BYTES = 1024 * 1024;

    private final File dir;

    SharedCache(File dir) {
        this.dir = dir;
    }

    static final class Entry {
        final String id;
        final long size;

        Entry(String id, long size) {
            this.id = id;
            this.size = size;
        }
    }

    Entry save(InputStream input, long limit) throws IOException {
        if (!dir.isDirectory() && !dir.mkdirs()) {
            throw new IOException("Could not create the share cache");
        }
        String id = UUID.randomUUID().toString();
        File file = new File(dir, id);
        long size = 0;
        boolean kept = false;
        try (OutputStream output = new FileOutputStream(file)) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = input.read(buffer)) != -1) {
                size += count;
                if (size > limit) {
                    return null;
                }
                output.write(buffer, 0, count);
            }
            kept = true;
        } finally {
            if (!kept) {
                file.delete();
            }
        }
        return new Entry(id, size);
    }

    byte[] chunk(String id, long offset) throws IOException {
        if (!id.matches("[0-9a-f-]+")) {
            throw new IOException("Not a shared file");
        }
        File file = new File(dir, id);
        byte[] bytes;
        boolean last;
        try (RandomAccessFile input = new RandomAccessFile(file, "r")) {
            long left = input.length() - offset;
            if (offset < 0 || left < 0) {
                throw new IOException("Offset outside the shared file");
            }
            bytes = new byte[(int) Math.min(CHUNK_BYTES, left)];
            input.seek(offset);
            input.readFully(bytes);
            last = left == bytes.length;
        }
        if (last) {
            file.delete();
        }
        return bytes;
    }

    void clear() {
        File[] files = dir.listFiles();
        if (files == null) {
            return;
        }
        for (File file : files) {
            file.delete();
        }
    }
}
