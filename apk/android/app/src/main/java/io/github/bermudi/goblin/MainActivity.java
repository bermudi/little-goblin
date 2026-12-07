package io.github.bermudi.goblin;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.text.TextUtils;
import android.util.Log;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;

public class MainActivity extends BridgeActivity {

    private static final String TAG = "Goblin";

    private String launchUrl;
    private boolean launching = true;
    private boolean launchFromLink = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (launchUrl == null) {
            startActivity(
                new Intent(this, SetupActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TASK)
            );
            finish();
        } else if (!launchFromLink) {
            handleLink(linkFrom(getIntent()));
        }
        launching = false;
    }

    @Override
    protected void load() {
        String url = ServerAddress.saved(this);
        String link = linkFrom(getIntent());
        if (url != null && link != null && ServerAddress.originOf(url).equals(ServerAddress.originOf(link))) {
            url = link;
            launchFromLink = true;
        }
        launchUrl = url;
        if (url == null) {
            Log.i(TAG, "No server address saved, opening setup");
            return;
        }
        Log.i(TAG, "Loading " + url);
        Uri target = Uri.parse(url);
        String origin = target.getScheme() + "://" + target.getEncodedAuthority();
        String startPath = target.getEncodedPath();
        if (TextUtils.isEmpty(startPath)) {
            startPath = "/";
        }
        if (target.getEncodedQuery() != null) {
            startPath += "?" + target.getEncodedQuery();
        }
        if (target.getEncodedFragment() != null) {
            startPath += "#" + target.getEncodedFragment();
        }
        registerPlugin(GoblinPushPlugin.class);
        this.config =
            new CapConfig.Builder(this)
                .setServerUrl(origin)
                .setStartPath(startPath)
                .setLoggingEnabled(false)
                .create();
        super.load();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (!launching) {
            handleLink(linkFrom(intent));
        }
    }

    private void handleLink(String link) {
        if (link == null) {
            return;
        }
        String origin = ServerAddress.originOf(link);
        if (launchUrl != null && origin != null && origin.equals(ServerAddress.originOf(launchUrl))) {
            Log.i(TAG, "Opening link " + link);
            if (bridge != null) {
                bridge.getWebView().loadUrl(link);
            }
            return;
        }
        Log.i(TAG, "Handing link to the browser " + link);
        Intent browser = Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_BROWSER);
        browser.setData(Uri.parse(link));
        try {
            startActivity(browser);
        } catch (ActivityNotFoundException ex) {
            Log.w(TAG, "No browser took the link", ex);
        }
    }

    private String linkFrom(Intent intent) {
        if (intent != null && GoblinMessagingService.ACTION_OPEN.equals(intent.getAction())) {
            return GoblinMessagingService.tapLink(this, intent);
        }
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction()) || intent.getData() == null) {
            return null;
        }
        String scheme = intent.getScheme();
        if (!"http".equals(scheme) && !"https".equals(scheme)) {
            return null;
        }
        return intent.getDataString();
    }
}
