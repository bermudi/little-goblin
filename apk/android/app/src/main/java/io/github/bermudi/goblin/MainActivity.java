package io.github.bermudi.goblin;

import android.content.ContentResolver;
import android.content.res.Configuration;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.text.TextUtils;
import android.util.Log;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import org.json.JSONObject;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends BridgeActivity {

    private static final String TAG = "Goblin";
    private static final int MAX_SHARED_IMAGE_BYTES = 32 * 1024 * 1024;

    private String launchUrl;
    private boolean launching = true;
    private boolean launchFromLink = false;
    private GoblinSharePlugin sharePlugin;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(GoblinSharePlugin.class);
        registerPlugin(GoblinFilesPlugin.class);
        registerPlugin(GoblinCameraPlugin.class);
        super.onCreate(savedInstanceState);
        if (launchUrl == null) {
            if (isNewShare(getIntent(), savedInstanceState)) {
                Toast.makeText(this, "Set the server address, then share again", Toast.LENGTH_LONG).show();
                Log.i(TAG, "Share dropped: no server address saved");
            }
            startActivity(
                new Intent(this, SetupActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TASK)
            );
            finish();
        } else {
            getOnBackPressedDispatcher().addCallback(this, backCallback());
            bridge.getWebView().getSettings().setUseWideViewPort(true);
            bridge.getWebView().getSettings().setLoadWithOverviewMode(true);
            sharePlugin = (GoblinSharePlugin) bridge.getPlugin("GoblinShare").getInstance();
            if (isShareIntent(getIntent())) {
                if (isNewShare(getIntent(), savedInstanceState)) {
                    handleShare(getIntent(), false);
                }
            } else if (!launchFromLink) {
                handleLink(linkFrom(getIntent()));
            }
        }
        launching = false;
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        boolean light = (newConfig.uiMode & Configuration.UI_MODE_NIGHT_MASK) != Configuration.UI_MODE_NIGHT_YES;
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        bars.setAppearanceLightStatusBars(light);
        bars.setAppearanceLightNavigationBars(light);
    }

    private OnBackPressedCallback backCallback() {
        return new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                OnBackPressedCallback self = this;
                WebView web = bridge.getWebView();
                boolean canGoBack = web.canGoBack();
                web.evaluateJavascript(
                    BackPress.ask(canGoBack),
                    answer -> {
                        BackPress.Step step = BackPress.next(answer, canGoBack);
                        Log.i(TAG, "Back: " + step);
                        if (step == BackPress.Step.HISTORY) {
                            web.goBack();
                        } else if (step == BackPress.Step.LEAVE) {
                            self.setEnabled(false);
                            getOnBackPressedDispatcher().onBackPressed();
                            self.setEnabled(true);
                        }
                    }
                );
            }
        };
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
            if (isShareIntent(intent)) {
                handleShare(intent, true);
            } else {
                handleLink(linkFrom(intent));
            }
        }
    }

    private void handleShare(Intent intent, boolean notifyPage) {
        if (launchUrl == null) {
            Toast.makeText(this, "Set the server address, then share again", Toast.LENGTH_LONG).show();
            Log.i(TAG, "Share dropped: no server address saved");
            return;
        }
        CharSequence sharedText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        CharSequence sharedSubject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT);
        String text = sharedText == null ? null : sharedText.toString();
        String subject = sharedSubject == null ? null : sharedSubject.toString();
        List<Uri> uris = sharedUris(intent);
        JSArray files = new JSArray();
        long totalBytes = 0;
        int accepted = 0;
        int tooLarge = 0;
        String noun = "photo";
        for (Uri uri : uris) {
            try {
                String type = getContentResolver().getType(uri);
                if ("file".equals(ShareIntent.noun(type))) {
                    noun = "file";
                }
                SharedFile file = readSharedFile(uri);
                if (file == null) {
                    String dropped = ShareIntent.noun(type).equals("photo") ? "Photo" : "File";
                    Log.i(TAG, "Share file dropped: over the 32 MB limit, type=" + type);
                    Toast.makeText(this, dropped + " too large to share (over 32 MB)", Toast.LENGTH_LONG).show();
                    tooLarge++;
                    continue;
                }
                JSObject item = new JSObject();
                item.put("name", file.name);
                item.put("mediaType", file.mediaType);
                item.put("id", file.stored.id);
                item.put("size", file.stored.size);
                files.put(item);
                accepted++;
                totalBytes += file.stored.size;
            } catch (IOException | SecurityException ex) {
                Log.w(TAG, "Share file dropped: could not read shared content", ex);
            }
        }
        JSObject share = new JSObject();
        share.put("text", text);
        share.put("subject", subject);
        share.put("files", files);
        String kind = uris.isEmpty() ? "text" : (text == null ? noun : "text and " + noun);
        Log.i(TAG, "Share received: kind=" + kind + ", files=" + accepted + ", bytes=" + totalBytes);
        if ((text == null || text.trim().isEmpty()) && (subject == null || subject.trim().isEmpty()) && accepted == 0) {
            Log.i(TAG, "Share dropped: no text or readable files");
            if (tooLarge == 0) {
                Toast.makeText(this, "Couldn't read the shared item. Share it again.", Toast.LENGTH_LONG).show();
            }
            return;
        }
        sharePlugin.store(share, notifyPage);
        sharePlugin.handedToPage(accepted, totalBytes);
        if (notifyPage) {
            leaveOpenedPicture();
        }
    }

    private void leaveOpenedPicture() {
        WebView web = bridge.getWebView();
        String shown = web.getUrl();
        if (shown != null && shown.startsWith("blob:") && web.canGoBack()) {
            Log.i(TAG, "Leaving the opened picture so the share shows");
            web.goBack();
        }
    }

    private SharedFile readSharedFile(Uri uri) throws IOException {
        if (!"content".equals(uri.getScheme())) {
            throw new IOException("Shared URI is not content-backed");
        }
        String authority = uri.getAuthority();
        if (authority != null) {
            ProviderInfo provider = getPackageManager().resolveContentProvider(authority, 0);
            if (provider != null && getPackageName().equals(provider.packageName)) {
                throw new IOException("Shared URI belongs to this app");
            }
        }
        ContentResolver resolver = getContentResolver();
        SharedCache.Entry stored;
        try (InputStream input = resolver.openInputStream(uri)) {
            if (input == null) {
                throw new IOException("No input stream for shared URI");
            }
            stored = sharePlugin.cache().save(input, MAX_SHARED_IMAGE_BYTES);
        }
        if (stored == null) {
            return null;
        }
        String name = displayName(uri);
        String mediaType = resolver.getType(uri);
        if (mediaType == null) {
            mediaType = "application/octet-stream";
        }
        return new SharedFile(name, mediaType, stored);
    }

    private String displayName(Uri uri) {
        try (Cursor cursor = getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (index >= 0) {
                    String name = cursor.getString(index);
                    if (name != null && !name.trim().isEmpty()) {
                        return name;
                    }
                }
            }
        } catch (RuntimeException ex) {
            Log.w(TAG, "Could not read shared file name", ex);
        }
        String type = getContentResolver().getType(uri);
        String ext = type != null && type.startsWith("image/") ? type.substring(6) : "bin";
        return "shared." + ext.replaceAll("[^A-Za-z0-9]", "");
    }

    private static List<Uri> sharedUris(Intent intent) {
        ArrayList<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(intent.getAction())) {
            Uri uri;
            if (Build.VERSION.SDK_INT >= 33) {
                uri = intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class);
            } else {
                Object stream = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                uri = stream instanceof Uri ? (Uri) stream : null;
            }
            if (uri != null) {
                uris.add(uri);
            }
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            ArrayList<Uri> values;
            if (Build.VERSION.SDK_INT >= 33) {
                values = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class);
            } else {
                values = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            }
            if (values != null) {
                uris.addAll(values);
            }
        }
        return uris;
    }

    private static boolean isShareIntent(Intent intent) {
        return intent != null && ShareIntent.isShare(intent.getAction());
    }

    private static boolean isNewShare(Intent intent, Bundle savedInstanceState) {
        return intent != null && ShareIntent.isNew(intent.getAction(), intent.getFlags(), savedInstanceState != null);
    }

    private static final class SharedFile {
        final String name;
        final String mediaType;
        final SharedCache.Entry stored;

        SharedFile(String name, String mediaType, SharedCache.Entry stored) {
            this.name = name;
            this.mediaType = mediaType;
            this.stored = stored;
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
                WebView web = bridge.getWebView();
                web.evaluateJavascript(
                    "Boolean(window.goblinOpen && window.goblinOpen(" + JSONObject.quote(link) + "))",
                    answer -> {
                        boolean opened = "true".equals(answer);
                        Log.i(TAG, opened ? "The page opened the link" : "Loading the link");
                        if (!opened) {
                            web.loadUrl(link);
                        }
                    }
                );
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
