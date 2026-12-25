# Goblin for Android

`apk/` builds the Goblin Android app. The app is a thin shell. It opens the
`/app/` page of your Goblin server in its own window.

The server address is not in this repo. The app asks for it at the first open.

## Prerequisites

- The Android SDK with `platforms;android-37.0` and `build-tools;37.0.0`.
  Set `ANDROID_HOME` to the SDK folder.
- [bun](https://bun.sh).
- JDK 21. You do not need to install it. Gradle gets it.

## Build

From the repo root:

```sh
bash apk/build.sh
```

The script installs the dependencies, copies the web folder, and builds a
debug APK. It prints the APK path:

```
apk/android/app/build/outputs/apk/debug/app-debug.apk
```

## Install

```sh
adb install -r apk/android/app/build/outputs/apk/debug/app-debug.apk
```

## First open

The app shows one screen: **Goblin server address**.

1. Type the address of your Goblin, for example `https://your-goblin-host`.
2. Tap **Connect**.

The app tests the address. Goblin must answer with a web page. If it does
not, the screen shows the reason. The app keeps the address that passes.

The debug APK can open `http://` addresses. A release APK can open `https://`
only.

## Android notifications

Build with the Android configuration from the `little-goblin` Firebase
project for `dev.bermudi.little_goblin`. Keep the file outside the checkout:

```sh
GOBLIN_ANDROID_GOOGLE_SERVICES_FILE=/absolute/path/to/google-services.json bash apk/build.sh
```

Without that variable, the APK builds and works without notifications.
With it, connect to a Goblin server that has
[the FCM sending key](../docs/operations.md#android-notifications), open
**Attention**, and tap **Enable on this device**. Allow Android to show
notifications. Tap a turn alert to open its conversation. If you change
the server address, enable alerts again on the new server. Installed web
apps still use the browser's separate notification controls.

## Downloads

**Download** in the app saves the file to the phone's Downloads folder.
Android 9 and older ask for the storage permission the first time.

## Camera

**Take a photo** in the add menu opens the phone's camera. Android asks for
the camera the first time. If you refuse, allow it in Android Settings,
under Apps, Goblin, Permissions.

## Change the server address

Touch and hold the Goblin icon. Tap **Change server address**.

## Open Goblin links in the app

A link such as `https://your-goblin-host/app/c/<id>` can open in the app.

1. Build with the link host set:

   ```sh
   GOBLIN_APK_LINK_HOST=your-goblin-host bash apk/build.sh
   ```

   Without it, the APK lists no real host.

2. On the phone, approve the host one time.
   Open Settings → Apps → Goblin → Open by default → Add link.

A link on the host of your saved address opens in the app. A link on any
other host opens in the browser.

## Debug builds

A debug APK is for tests. It permits plain `http://`.
