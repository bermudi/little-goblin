package io.github.bermudi.goblin;

import android.annotation.SuppressLint;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

public class GoblinMessagingService extends FirebaseMessagingService {
    static final String ACTION_OPEN = "dev.bermudi.little_goblin.OPEN_NOTIFICATION";
    private static final String INSTALLATION = "installationId";
    private static final String CHANNEL = "goblin-turns";
    private static final String TAG = "GoblinPush";

    static String tapLink(Context context, Intent intent) {
        String id = intent.getStringExtra(INSTALLATION);
        String path = intent.getDataString();
        String saved = ServerAddress.saved(context);
        String origin = saved == null ? null : ServerAddress.originOf(saved);
        return PushNotification.link(origin, path, id, GoblinPushPlugin.installation(context));
    }

    @Override
    @SuppressLint("MissingPermission")
    public void onMessageReceived(RemoteMessage message) {
        PushNotification data = PushNotification.from(message.getData());
        if (data == null) {
            Log.w(TAG, "Ignoring malformed Android notification");
            return;
        }
        synchronized (GoblinPushPlugin.class) {
            show(data);
        }
    }

    @SuppressLint("MissingPermission")
    private void show(PushNotification data) {
        if (!data.installationId().equals(GoblinPushPlugin.installation(this))) {
            Log.i(TAG, "Ignoring Android notification for an inactive registration");
            return;
        }
        NotificationManagerCompat manager = NotificationManagerCompat.from(this);
        if (!manager.areNotificationsEnabled()) {
            Log.i(TAG, "Android notification not shown — permission blocked");
            return;
        }
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "Goblin turn alerts", NotificationManager.IMPORTANCE_DEFAULT));
        Intent open = new Intent(this, MainActivity.class).setAction(ACTION_OPEN)
            .setData(Uri.parse(data.path()))
            .putExtra(INSTALLATION, data.installationId());
        PendingIntent tap = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        NotificationCompat.Builder notification = new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle(data.title())
            .setContentText(data.body())
            .setContentIntent(tap)
            .setAutoCancel(true);
        manager.notify(data.tag(), 0, notification.build());
        Log.i(TAG, "Android notification shown");
    }
}
