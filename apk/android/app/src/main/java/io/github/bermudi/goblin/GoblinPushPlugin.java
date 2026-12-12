package io.github.bermudi.goblin;

import android.Manifest;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.util.Log;
import androidx.core.app.NotificationManagerCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;
import java.util.UUID;

@CapacitorPlugin(name = "GoblinPush", permissions = {
    @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
})
public class GoblinPushPlugin extends Plugin {
    private static final String TAG = "GoblinPush";
    private static final String INSTALLATION = "push_installation_id";
    private static final String PUSH_SERVER = "push_server";

    private static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences(ServerAddress.PREFS, Context.MODE_PRIVATE);
    }

    static String installation(Context context) {
        SharedPreferences prefs = preferences(context);
        String server = ServerAddress.saved(context);
        return server != null && server.equals(prefs.getString(PUSH_SERVER, null))
            ? prefs.getString(INSTALLATION, null)
            : null;
    }

    static synchronized void clearBinding(Context context) {
        preferences(context).edit().remove(INSTALLATION).remove(PUSH_SERVER).apply();
        NotificationManagerCompat.from(context).cancelAll();
    }

    private boolean available() {
        return WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
            && !FirebaseApp.getApps(getContext()).isEmpty();
    }

    private boolean trustedPage() {
        String url = getBridge().getWebView().getUrl();
        String saved = ServerAddress.saved(getContext());
        if (url == null || saved == null) {
            return false;
        }
        String origin = ServerAddress.originOf(saved);
        return origin != null && origin.equals(ServerAddress.originOf(url));
    }

    @PluginMethod
    public void status(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            boolean available = available() && trustedPage();
            JSObject state = new JSObject();
            state.put("available", available);
            state.put("installationId", available ? installation(getContext()) : null);
            state.put("allowed", available && NotificationManagerCompat.from(getContext()).areNotificationsEnabled());
            call.resolve(state);
        });
    }

    @PluginMethod
    public void enable(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (!available() || !trustedPage()) {
                call.reject("Android notifications are not available.");
            } else if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
                requestPermissionForAlias("notifications", call, "onPermission");
            } else {
                onPermission(call);
            }
        });
    }

    @PermissionCallback
    private void onPermission(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (!trustedPage() || !NotificationManagerCompat.from(getContext()).areNotificationsEnabled()) {
                call.reject("Notifications are blocked for this Android app.");
                return;
            }
            String id = installation(getContext());
            if (id == null) {
                id = UUID.randomUUID().toString();
                preferences(getContext()).edit()
                    .putString(INSTALLATION, id)
                    .putString(PUSH_SERVER, ServerAddress.saved(getContext()))
                    .apply();
            }
            resolveRegistration(call, id);
        });
    }

    @PluginMethod
    public void registration(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (!available() || !trustedPage() || !NotificationManagerCompat.from(getContext()).areNotificationsEnabled()) {
                call.resolve();
                return;
            }
            String id = installation(getContext());
            if (id == null) {
                call.resolve();
            } else {
                resolveRegistration(call, id);
            }
        });
    }

    private void resolveRegistration(PluginCall call, String id) {
        FirebaseMessaging.getInstance().getToken().addOnCompleteListener(task -> {
            if (!task.isSuccessful()) {
                Log.w(TAG, "FCM registration token unavailable");
                call.reject("Android could not register for notifications.");
            } else if (!trustedPage() || !id.equals(installation(getContext()))) {
                call.reject("The notification registration changed.");
            } else {
                JSObject registration = new JSObject();
                registration.put("installationId", id);
                registration.put("token", task.getResult());
                call.resolve(registration);
            }
        });
    }

    @PluginMethod
    public void disable(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (!available() || !trustedPage()) {
                call.reject("Android notifications are not available.");
                return;
            }
            clearBinding(getContext());
            call.resolve();
        });
    }
}
