package fi.petplay.android;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Shows the page of the PetPlay that PetPlayService runs, and its log while there is none. */
public class MainActivity extends Activity {
  private static final int LOG_BYTES = 64 * 1024;

  private final Handler handler = new Handler(Looper.getMainLooper());
  private WebView web;
  private LinearLayout panel;
  private TextView status;
  private TextView log;
  private Button start;
  private LinearLayout updateBar;
  private TextView updateText;
  private Button update;
  private long updateSeen = -1;
  private volatile String updateVersion;
  private volatile boolean installing;
  private String shown;
  private volatile boolean checking;
  private boolean visible;

  @Override
  protected void onCreate(Bundle saved) {
    super.onCreate(saved);
    web = new WebView(this);
    web.setBackgroundColor(getColor(R.color.background));
    web.getSettings().setJavaScriptEnabled(true);
    web.getSettings().setDomStorageEnabled(true);
    web.setWebViewClient(new WebViewClient() {
      @Override
      public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        return !"127.0.0.1".equals(request.getUrl().getHost());
      }
    });

    int space = (int) (16 * getResources().getDisplayMetrics().density);
    status = new TextView(this);
    status.setTextSize(20);
    log = new TextView(this);
    log.setTypeface(Typeface.MONOSPACE);
    log.setTextSize(11);
    log.setTextIsSelectable(true);
    ScrollView scroll = new ScrollView(this);
    scroll.addView(log);
    start = new Button(this);
    start.setText("Start PetPlay");
    start.setOnClickListener((view) -> startPetPlay());
    Button copy = new Button(this);
    copy.setText("Copy log");
    copy.setOnClickListener((view) -> getSystemService(ClipboardManager.class)
        .setPrimaryClip(ClipData.newPlainText("PetPlay log", readLog())));
    LinearLayout buttons = new LinearLayout(this);
    buttons.addView(start);
    buttons.addView(copy);
    panel = new LinearLayout(this);
    panel.setOrientation(LinearLayout.VERTICAL);
    panel.setGravity(Gravity.START);
    panel.setPadding(space, space, space, space);
    panel.addView(status);
    panel.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
    panel.addView(buttons);

    updateText = new TextView(this);
    update = new Button(this);
    update.setText("Install");
    update.setOnClickListener((view) -> installUpdate());
    updateBar = new LinearLayout(this);
    updateBar.setGravity(Gravity.CENTER_VERTICAL);
    updateBar.setPadding(space, 0, space, 0);
    updateBar.setVisibility(View.GONE);
    updateBar.addView(updateText, new LinearLayout.LayoutParams(0, -2, 1));
    updateBar.addView(update);

    android.widget.FrameLayout content = new android.widget.FrameLayout(this);
    content.addView(web);
    content.addView(panel);
    LinearLayout root = new LinearLayout(this);
    root.setOrientation(LinearLayout.VERTICAL);
    root.addView(updateBar);
    root.addView(content, new LinearLayout.LayoutParams(-1, 0, 1));
    root.setOnApplyWindowInsetsListener((view, insets) -> {
      if (Build.VERSION.SDK_INT >= 30) {
        android.graphics.Insets bars = insets.getInsets(
            WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
        view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
      }
      return insets;
    });
    setContentView(root);

    if (Build.VERSION.SDK_INT >= 33) {
      requestPermissions(new String[] {"android.permission.POST_NOTIFICATIONS"}, 1);
    }
    if (saved == null) startPetPlay();
  }

  private void installUpdate() {
    if (installing) return;
    installing = true;
    new Thread(() -> {
      Updates.install(this);
      installing = false;
    }, "petplay-install").start();
  }

  /** The bar above the page, while there is an update to install. */
  private void refreshUpdate() {
    long changed = Updates.file(this).lastModified();
    if (changed != updateSeen) {
      updateSeen = changed;
      new Thread(() -> updateVersion = Updates.waiting(this), "petplay-update").start();
    }
    String version = updateVersion;
    updateBar.setVisibility(version == null ? View.GONE : View.VISIBLE);
    if (version == null) return;
    String error = Updates.error;
    updateText.setText(installing ? "Installing PetPlay " + version + "…"
        : error != null ? "Could not install PetPlay " + version + ": " + error
        : "PetPlay " + version + " is available. Installing closes the app.");
    update.setEnabled(!installing);
  }

  private void startPetPlay() {
    if (PetPlayService.url != null) return;
    PetPlayService.ended = null;
    startForegroundService(new Intent(this, PetPlayService.class));
  }

  @Override
  protected void onStart() {
    super.onStart();
    visible = true;
    web.onResume();
    handler.post(this::refresh);
  }

  @Override
  protected void onStop() {
    super.onStop();
    visible = false;
    web.onPause();
    handler.removeCallbacksAndMessages(null);
  }

  /** Twice a second: the page once PetPlay answers, else what it is doing. */
  private void refresh() {
    if (!visible) return;
    refreshUpdate();
    String url = PetPlayService.url;
    if (url == null) {
      if (shown != null) web.loadUrl("about:blank");
      shown = null;
    } else if (!url.equals(shown) && !checking) {
      checking = true;
      new Thread(() -> check(url), "petplay-check").start();
    }
    boolean running = shown != null;
    web.setVisibility(running ? View.VISIBLE : View.INVISIBLE);
    panel.setVisibility(running ? View.GONE : View.VISIBLE);
    if (!running) {
      String ended = PetPlayService.ended;
      status.setText(ended == null ? "Starting PetPlay…" : ended);
      start.setEnabled(url == null && ended != null);
      String text = readLog();
      if (!text.contentEquals(log.getText())) log.setText(text);
    }
    handler.postDelayed(this::refresh, 500);
  }

  private void check(String url) {
    boolean answers = false;
    try {
      HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
      connection.setConnectTimeout(1000);
      connection.setReadTimeout(2000);
      answers = connection.getResponseCode() == 200;
      connection.disconnect();
    } catch (Exception ignored) {
      // Not yet.
    }
    boolean ready = answers;
    handler.post(() -> {
      checking = false;
      if (!ready || !url.equals(PetPlayService.url)) return;
      shown = url;
      web.loadUrl(url);
    });
  }

  private String readLog() {
    try (RandomAccessFile file = new RandomAccessFile(PetPlayService.log(this), "r")) {
      long from = Math.max(0, file.length() - LOG_BYTES);
      byte[] bytes = new byte[(int) (file.length() - from)];
      file.seek(from);
      file.readFully(bytes);
      return new String(bytes, StandardCharsets.UTF_8);
    } catch (Exception none) {
      return "";
    }
  }

  @Override
  protected void onDestroy() {
    web.destroy();
    super.onDestroy();
  }
}
