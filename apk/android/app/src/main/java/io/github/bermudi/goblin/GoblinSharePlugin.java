package io.github.bermudi.goblin;

import android.util.Base64;
import android.util.Log;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.IOException;

@CapacitorPlugin(name = "GoblinShare")
public class GoblinSharePlugin extends Plugin {

    private JSObject pending;
    private SharedCache cache;

    @Override
    public void load() {
        cache = new SharedCache(new File(getContext().getCacheDir(), "shared"));
        cache.clear();
    }

    SharedCache cache() {
        return cache;
    }

    @PluginMethod
    public void readChunk(PluginCall call) {
        String id = call.getString("id");
        Integer offset = call.getInt("offset");
        if (id == null || offset == null) {
            call.reject("id and offset are required");
            return;
        }
        try {
            JSObject result = new JSObject();
            result.put("base64", Base64.encodeToString(cache.chunk(id, offset), Base64.NO_WRAP));
            call.resolve(result);
        } catch (IOException ex) {
            Log.w("Goblin", "Could not read a shared file", ex);
            call.reject("Could not read the shared file", ex);
        }
    }

    @PluginMethod
    public synchronized void take(PluginCall call) {
        JSObject share = pending;
        pending = null;
        JSObject result = new JSObject();
        result.put("share", share);
        call.resolve(result);
    }

    synchronized void store(JSObject share, boolean notifyPage) {
        pending = share;
        if (notifyPage) {
            notifyListeners("share", new JSObject());
        }
    }

    void handedToPage(int fileCount, long totalBytes) {
        Log.i("Goblin", "Share handed to page: files=" + fileCount + ", bytes=" + totalBytes);
    }
}
