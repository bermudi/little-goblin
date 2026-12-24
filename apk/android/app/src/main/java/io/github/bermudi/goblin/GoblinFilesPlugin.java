package io.github.bermudi.goblin;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.webkit.MimeTypeMap;
import androidx.annotation.RequiresApi;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

@CapacitorPlugin(name = "GoblinFiles", permissions = {
    @Permission(alias = "storage", strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE })
})
public class GoblinFilesPlugin extends Plugin {
    private static final String TAG = "GoblinFiles";

    private final Map<String, Saving> saving = new HashMap<>();

    private static final class Saving {
        OutputStream output;
        Uri uri;
        File file;
        long bytes;
    }

    @PluginMethod
    public void begin(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (!ServerAddress.isSavedServer(getContext(), getBridge().getWebView().getUrl())) {
                call.reject("Only your Goblin server can save files.");
            } else if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && getPermissionState("storage") != PermissionState.GRANTED) {
                requestPermissionForAlias("storage", call, "onStorage");
            } else {
                getBridge().execute(() -> open(call));
            }
        });
    }

    @PermissionCallback
    private void onStorage(PluginCall call) {
        if (getPermissionState("storage") != PermissionState.GRANTED) {
            call.reject("Storage permission denied. Allow it in Android Settings, under Apps, Goblin, Permissions.");
            return;
        }
        getBridge().execute(() -> open(call));
    }

    private synchronized void open(PluginCall call) {
        String name = DownloadName.safe(call.getString("name"));
        Saving next = new Saving();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                openInStore(next, name);
            } else {
                openInDirectory(next, name);
            }
        } catch (IOException | RuntimeException ex) {
            Log.w(TAG, "Could not create a download", ex);
            drop(next);
            call.reject(reason(ex));
            return;
        }
        String id = UUID.randomUUID().toString();
        saving.put(id, next);
        JSObject result = new JSObject();
        result.put("id", id);
        call.resolve(result);
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private void openInStore(Saving next, String name) throws IOException {
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, name);
        values.put(MediaStore.Downloads.MIME_TYPE, mediaType(name));
        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
        values.put(MediaStore.Downloads.IS_PENDING, 1);
        ContentResolver resolver = getContext().getContentResolver();
        next.uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (next.uri == null) {
            throw new IOException("Android did not create the file.");
        }
        next.output = resolver.openOutputStream(next.uri);
        if (next.output == null) {
            throw new IOException("Android did not open the file.");
        }
    }

    private void openInDirectory(Saving next, String name) throws IOException {
        File directory = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
        if (!directory.isDirectory() && !directory.mkdirs()) {
            throw new IOException("The Downloads folder is missing.");
        }
        int number = 0;
        File file = new File(directory, name);
        while (!file.createNewFile()) {
            number++;
            file = new File(directory, DownloadName.numbered(name, number));
        }
        next.file = file;
        next.output = new FileOutputStream(file);
    }

    private static String mediaType(String name) {
        int dot = name.lastIndexOf('.');
        String type = dot < 0
            ? null
            : MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(dot + 1).toLowerCase(Locale.ROOT));
        return type == null ? "application/octet-stream" : type;
    }

    @PluginMethod
    public synchronized void write(PluginCall call) {
        String id = call.getString("id");
        Saving current = saving.get(id);
        String base64 = call.getString("base64");
        if (current == null || base64 == null) {
            call.reject("No such download.");
            return;
        }
        try {
            byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
            current.output.write(bytes);
            current.bytes += bytes.length;
            call.resolve();
        } catch (IOException | RuntimeException ex) {
            Log.w(TAG, "Could not write a download", ex);
            call.reject(reason(ex));
        }
    }

    @PluginMethod
    public synchronized void finish(PluginCall call) {
        String id = call.getString("id");
        Saving current = saving.get(id);
        if (current == null) {
            call.reject("No such download.");
            return;
        }
        try {
            current.output.close();
            String name;
            if (current.uri != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                name = publish(current.uri);
            } else {
                name = current.file.getName();
                MediaScannerConnection.scanFile(getContext(), new String[] { current.file.getPath() }, null, null);
            }
            saving.remove(id);
            Log.i(TAG, "Saved a download, bytes=" + current.bytes);
            JSObject result = new JSObject();
            result.put("name", name);
            call.resolve(result);
        } catch (IOException | RuntimeException ex) {
            Log.w(TAG, "Could not finish a download", ex);
            call.reject(reason(ex));
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private String publish(Uri uri) throws IOException {
        ContentResolver resolver = getContext().getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.IS_PENDING, 0);
        if (resolver.update(uri, values, null, null) != 1) {
            throw new IOException("Android did not keep the file.");
        }
        try (Cursor cursor = resolver.query(uri, new String[] { MediaStore.Downloads.DISPLAY_NAME }, null, null, null)) {
            if (cursor == null || !cursor.moveToFirst()) {
                throw new IOException("Android did not keep the file.");
            }
            return cursor.getString(0);
        }
    }

    @PluginMethod
    public synchronized void cancel(PluginCall call) {
        Saving current = saving.remove(call.getString("id"));
        if (current != null) {
            drop(current);
        }
        call.resolve();
    }

    @Override
    protected synchronized void handleOnDestroy() {
        for (Saving current : new ArrayList<>(saving.values())) {
            drop(current);
        }
        saving.clear();
    }

    private void drop(Saving current) {
        try {
            if (current.output != null) {
                current.output.close();
            }
        } catch (IOException ex) {
            Log.w(TAG, "Could not close a half-saved download", ex);
        }
        if (current.uri != null) {
            try {
                getContext().getContentResolver().delete(current.uri, null, null);
            } catch (RuntimeException ex) {
                Log.w(TAG, "Could not remove a half-saved download", ex);
            }
        } else if (current.file != null && !current.file.delete()) {
            Log.w(TAG, "Could not remove a half-saved download");
        }
    }

    private static String reason(Exception ex) {
        String message = ex.getMessage();
        return message == null ? ex.getClass().getSimpleName() : message;
    }
}
