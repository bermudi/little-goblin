package io.github.bermudi.goblin;

import android.util.Log;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "GoblinShare")
public class GoblinSharePlugin extends Plugin {

    private JSObject pending;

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
