package fi.petplay.android;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import java.io.File;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.security.SecureRandom;
import java.util.Map;

/** Runs PetPlay, a program of its own (libpetplay.so), for as long as the service lives. */
public class PetPlayService extends Service {
  private static final String STOP = "stop";
  /** The page of the running PetPlay; null while there is none. */
  static volatile String url;
  /** Why PetPlay is not running, once it has ended by itself. */
  static volatile String ended;

  private Process process;

  static File log(Context context) {
    // Where PetPlay's own logs are, so that sharing the logs from its settings has this too.
    return new File(context.getFilesDir(), ".local/state/petplay/logs/current.log");
  }

  /** Keeps the log of the last run, which may say why it ended. */
  private static File newLog(Context context) {
    File log = log(context);
    log.getParentFile().mkdirs();
    log.renameTo(new File(log.getParentFile(), "petplay-previous.log"));
    return log;
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    if (intent != null && STOP.equals(intent.getAction())) {
      stopSelf();
      return START_NOT_STICKY;
    }
    showNotification();
    if (process == null) start();
    return START_NOT_STICKY;
  }

  private void showNotification() {
    NotificationManager manager = getSystemService(NotificationManager.class);
    manager.createNotificationChannel(
        new NotificationChannel("running", "PetPlay is running", NotificationManager.IMPORTANCE_LOW));
    PendingIntent open = PendingIntent.getActivity(
        this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
    PendingIntent stop = PendingIntent.getService(
        this, 1, new Intent(this, PetPlayService.class).setAction(STOP), PendingIntent.FLAG_IMMUTABLE);
    Notification notification = new Notification.Builder(this, "running")
        .setSmallIcon(android.R.drawable.ic_media_play)
        .setContentTitle("PetPlay is running")
        .setContentIntent(open)
        .addAction(new Notification.Action.Builder(null, "Stop", stop).build())
        .setOngoing(true)
        .build();
    if (Build.VERSION.SDK_INT >= 34) {
      startForeground(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
    } else {
      startForeground(1, notification);
    }
  }

  private void start() {
    ended = null;
    try {
      int port;
      try (ServerSocket free = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
        port = free.getLocalPort();
      }
      String token = newToken();

      String libraries = getApplicationInfo().nativeLibraryDir;
      ProcessBuilder builder = new ProcessBuilder(
          libraries + "/libpetplay.so",
          "--novr", "--agent-repl", "--no-update-check", "--no-log-file");
      Map<String, String> env = builder.environment();
      env.put("HOME", getFilesDir().getPath());
      env.put("TMPDIR", getCacheDir().getPath());
      env.put("DENO_DIR", new File(getCacheDir(), "deno").getPath());
      env.put("NO_COLOR", "1");
      env.put("PETPLAY_RAYLIB_LIBRARY", libraries + "/libraylib-gles.so");
      env.put("PETPLAY_SOUND", "1");
      env.put("PETPLAY_ANDROID_APK", getPackageCodePath());
      env.put("PETPLAY_ANDROID_UPDATE", Updates.file(this).getPath());
      env.put("PETPLAY_SCENE_STREAM_PORT", String.valueOf(port));
      env.put("PETPLAY_SCENE_STREAM_TOKEN", token);
      // The settings pages reach their mods this way; other apps must not.
      env.put("PETPLAY_AGENT_REPL_TOKEN", newToken());
      builder.directory(getFilesDir());
      builder.redirectErrorStream(true);
      builder.redirectOutput(newLog(this));
      Process started = builder.start();
      started.getOutputStream().close();
      process = started;
      url = "http://127.0.0.1:" + port + "/?view=fit&status=0&token=" + token;
      new Thread(() -> waitFor(started), "petplay-exit").start();
    } catch (Exception error) {
      ended = "PetPlay could not start: " + error;
      stopSelf();
    }
  }

  private static String newToken() {
    byte[] random = new byte[16];
    new SecureRandom().nextBytes(random);
    StringBuilder token = new StringBuilder();
    for (byte b : random) token.append(String.format("%02x", b));
    return token.toString();
  }

  private void waitFor(Process started) {
    try {
      int code = started.waitFor();
      if (process != started) return;
      ended = "PetPlay stopped (code " + code + ")";
      url = null;
      stopSelf();
    } catch (InterruptedException ignored) {
      // The app is going away.
    }
  }

  @Override
  public void onDestroy() {
    Process running = process;
    process = null;
    url = null;
    if (running != null) {
      running.destroy();
      if (ended == null) ended = "PetPlay is stopped";
    }
    super.onDestroy();
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }
}
