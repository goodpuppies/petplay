package fi.petplay.android;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.OutputStream;

/** Installs the update that PetPlay fetched (classes/androidUpdate.ts), and hears how that went. */
public class Updates extends BroadcastReceiver {
  /** Why the last installation failed. */
  static volatile String error;

  static File file(Context context) {
    return new File(context.getFilesDir(), "update.apk");
  }

  /** The version waiting to be installed, or null. Deletes a file that is not newer. */
  static String waiting(Context context) {
    File file = file(context);
    if (!file.exists()) return null;
    try {
      PackageInfo update = context.getPackageManager().getPackageArchiveInfo(file.getPath(), 0);
      PackageInfo installed =
          context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
      if (update != null && context.getPackageName().equals(update.packageName)
          && update.getLongVersionCode() > installed.getLongVersionCode()) {
        return update.versionName;
      }
    } catch (Exception unreadable) {
      // Deleted below.
    }
    file.delete();
    return null;
  }

  /** Off the main thread: it copies the file. The app closes when Android replaces it. */
  static void install(Context context) {
    error = null;
    if (!context.getPackageManager().canRequestPackageInstalls()) {
      context.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:" + context.getPackageName())));
      return;
    }
    PackageInstaller installer = context.getPackageManager().getPackageInstaller();
    PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(
        PackageInstaller.SessionParams.MODE_FULL_INSTALL);
    params.setAppPackageName(context.getPackageName());
    if (Build.VERSION.SDK_INT >= 31) {
      params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
    }
    File file = file(context);
    try (PackageInstaller.Session session = installer.openSession(installer.createSession(params))) {
      try (InputStream in = new FileInputStream(file);
          OutputStream out = session.openWrite("petplay", 0, file.length())) {
        byte[] buffer = new byte[1 << 16];
        for (int read; (read = in.read(buffer)) > 0; ) out.write(buffer, 0, read);
        session.fsync(out);
      }
      // Android adds the outcome to it, so it has to be mutable.
      int flags = PendingIntent.FLAG_UPDATE_CURRENT
          | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
      session.commit(PendingIntent
          .getBroadcast(context, 2, new Intent(context, Updates.class), flags).getIntentSender());
    } catch (Exception failure) {
      error = String.valueOf(failure.getMessage());
    }
  }

  @Override
  public void onReceive(Context context, Intent intent) {
    int status = intent.getIntExtra(
        PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
    if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
      Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
      if (confirm != null) context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    } else if (status != PackageInstaller.STATUS_SUCCESS
        && status != PackageInstaller.STATUS_FAILURE_ABORTED) {
      error = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
    }
  }
}
