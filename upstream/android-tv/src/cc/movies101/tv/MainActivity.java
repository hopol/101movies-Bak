package cc.movies101.tv;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebBackForwardList;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

public class MainActivity extends Activity {

    private static final String HOME_URL = "https://101movies.cc/";
    private static final String BACKUP_URL = "https://101go.pages.dev/";
    private static final String[] UPDATE_MANIFEST_URLS = new String[]{
            "https://101movies.cc/downloads/tv-version.json",
            "https://101movies.pages.dev/downloads/tv-version.json",
            "https://101go.pages.dev/downloads/tv-version.json"
    };
    private static final String PREFS_UPDATE = "tv_update_prefs";
    private static final String KEY_SKIPPED_VERSION = "skipped_version_code";
    private static final int REQ_UNKNOWN_APP_SOURCES = 1001;
    private static final long UPDATE_CHECK_DELAY_MS = 2500L;
    private static final int MAX_APK_BYTES = 10 * 1024 * 1024;
    private static final int MIN_APK_BYTES = 10 * 1024;
    private static final String STATE_LAST_URL = "last_attempted_url";
    private static final long DOUBLE_BACK_EXIT_WINDOW_MS = 2000L;
    private static final int TARGET_TV_CSS_WIDTH = 1920;

    private static final Set<String> IN_APP_HOSTS = new HashSet<>(Arrays.asList(
            "101movies.cc",
            "www.101movies.cc",
            "101movies.pages.dev",
            "101movies-backup.pages.dev",
            "101go.pages.dev"
    ));

    private static final Set<String> ALLOWED_UPDATE_HOSTS = new HashSet<>(Arrays.asList(
            "101movies.cc",
            "www.101movies.cc",
            "101movies.pages.dev",
            "101movies-backup.pages.dev",
            "101go.pages.dev",
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "github-releases.githubusercontent.com"
    ));

    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private FrameLayout rootLayout;
    private WebView webView;
    private FrameLayout fullscreenContainer;
    private LinearLayout errorOverlay;
    private TextView errorDetailView;
    private Button retryButton;

    private FrameLayout updateOverlay;
    private TextView updateTitleView;
    private TextView updateNoteView;
    private TextView updateStatusView;
    private Button updateNowButton;
    private Button updateLaterButton;
    private Button updateSkipButton;

    private int pendingUpdateVersionCode = -1;
    private List<String> pendingUpdateUrls = new ArrayList<>();
    private String pendingUpdateSha256 = "";
    private File pendingInstallApkFile;
    private boolean updateCheckScheduled = false;
    private boolean updateDownloading = false;
    private volatile int updateDownloadGen = 0;
    private boolean awaitingUnknownSourcesResult = false;

    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private boolean pageLoadFailed = false;
    private String lastAttemptedUrl = HOME_URL;
    private long lastBackPressMs = 0L;
    private OnBackInvokedCallback backInvokedCallback;
    private SSLSocketFactory legacySslSocketFactory;
    private final Runnable reapplyImmersiveRunnable = new Runnable() {
        @Override
        public void run() {
            if (isActivityAlive()) {
                applyImmersiveMode();
            }
        }
    };

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Window window = getWindow();
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        window.addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            window.setAttributes(lp);
        }

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(Color.BLACK);

        webView = new WebView(this);
        webView.setBackgroundColor(Color.BLACK);
        webView.setFocusable(true);
        webView.setFocusableInTouchMode(true);
        webView.setScrollBarStyle(View.SCROLLBARS_INSIDE_OVERLAY);

        fullscreenContainer = new FrameLayout(this);
        fullscreenContainer.setBackgroundColor(Color.BLACK);
        fullscreenContainer.setVisibility(View.GONE);

        errorOverlay = buildErrorOverlay();
        updateOverlay = buildUpdateOverlay();

        FrameLayout.LayoutParams matchParent = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        );
        rootLayout.addView(webView, matchParent);
        rootLayout.addView(fullscreenContainer, matchParent);
        rootLayout.addView(errorOverlay, matchParent);
        rootLayout.addView(updateOverlay, matchParent);
        setContentView(rootLayout);

        applyImmersiveMode();
        installImmersiveModeListeners();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
            legacySslSocketFactory = createLegacySslSocketFactory();
        }
        configureWebView();
        registerApi33BackHandler();

        if (savedInstanceState != null) {
            String savedUrl = savedInstanceState.getString(STATE_LAST_URL);
            if (savedUrl != null && !savedUrl.isEmpty()) {
                lastAttemptedUrl = savedUrl;
            }
            WebBackForwardList restored = webView.restoreState(savedInstanceState);
            if (restored == null || restored.getSize() == 0) {
                loadTargetUrl(lastAttemptedUrl != null && !lastAttemptedUrl.isEmpty()
                        ? lastAttemptedUrl
                        : resolveLaunchUrl(getIntent()));
            }
        } else {
            loadTargetUrl(resolveLaunchUrl(getIntent()));
        }

        cleanupStaleUpdateFilesAsync();
        scheduleUpdateCheck();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String launchUrl = resolveLaunchUrl(intent);
        if (!HOME_URL.equals(launchUrl)) {
            loadTargetUrl(launchUrl);
        }
    }

    private String resolveLaunchUrl(Intent intent) {
        if (intent != null && intent.getData() != null) {
            Uri uri = intent.getData();
            if (isAllowedInAppUri(uri)) {
                return uri.toString();
            }
        }
        return HOME_URL;
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void configureWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setTextZoom(100);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setSupportMultipleWindows(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            settings.setAllowFileAccessFromFileURLs(false);
            settings.setAllowUniversalAccessFromFileURLs(false);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        }

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            cookies.setAcceptThirdPartyCookies(webView, true);
        }

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimetype, long contentLength) {
                if (url != null && !url.isEmpty()) {
                    openExternalUri(Uri.parse(url));
                }
            }
        });

        final Bitmap blackPoster = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
        blackPoster.eraseColor(Color.BLACK);

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                super.onProgressChanged(view, newProgress);
                if (newProgress >= 20) {
                    applyTvViewportScale();
                }
            }

            @Override
            public Bitmap getDefaultVideoPoster() {
                return blackPoster;
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customView != null) {
                    if (callback != null) {
                        try {
                            callback.onCustomViewHidden();
                        } catch (Exception ignored) {}
                    }
                    return;
                }
                customView = view;
                customViewCallback = callback;
                fullscreenContainer.removeAllViews();
                fullscreenContainer.addView(
                        view,
                        new FrameLayout.LayoutParams(
                                ViewGroup.LayoutParams.MATCH_PARENT,
                                ViewGroup.LayoutParams.MATCH_PARENT
                        )
                );
                fullscreenContainer.setVisibility(View.VISIBLE);
                webView.setVisibility(View.INVISIBLE);
                applyImmersiveMode();
                fullscreenContainer.post(reapplyImmersiveRunnable);
                mainHandler.postDelayed(reapplyImmersiveRunnable, 300L);
                fullscreenContainer.requestFocus();
            }

            @Override
            public void onHideCustomView() {
                exitCustomFullscreen();
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP && request != null) {
                    return handleNavigationUri(request.getUrl());
                }
                return false;
            }

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return url != null && handleNavigationUri(Uri.parse(url));
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                pageLoadFailed = false;
                if (url != null && !url.isEmpty()) {
                    lastAttemptedUrl = url;
                }
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) {
                super.onPageCommitVisible(view, url);
                applyTvViewportScale();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                applyTvViewportScale();
                if (!pageLoadFailed && errorOverlay.getVisibility() == View.VISIBLE) {
                    setErrorOverlayVisible(false);
                }
                if (errorOverlay.getVisibility() != View.VISIBLE && !isUpdateOverlayVisible() && customView == null && webView != null) {
                    webView.requestFocus();
                }
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && request != null && errorResponse != null) {
                    if (!request.isForMainFrame()) return;
                    int status = errorResponse.getStatusCode();
                    if (status >= 500 || status == 403) {
                        showErrorOverlay("HTTP " + status);
                    }
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && request != null && error != null) {
                    if (!request.isForMainFrame()) return;
                    int code = error.getErrorCode();
                    if (code == ERROR_CONNECT || code == ERROR_HOST_LOOKUP || code == ERROR_TIMEOUT
                            || code == ERROR_UNKNOWN || code == ERROR_IO
                            || code == ERROR_FAILED_SSL_HANDSHAKE || code == ERROR_PROXY_AUTHENTICATION) {
                        if (code == ERROR_UNKNOWN && "net::ERR_ABORTED".equals(String.valueOf(error.getDescription()))) {
                            return;
                        }
                        showErrorOverlay(String.valueOf(error.getDescription()));
                    }
                }
            }

            @SuppressWarnings("deprecation")
            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
                    if (failingUrl == null || failingUrl.isEmpty()) return;
                    if (!failingUrl.equals(lastAttemptedUrl)) return;
                    if ("net::ERR_ABORTED".equals(description)) return;
                    showErrorOverlay(description);
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                if (handler != null) {
                    handler.cancel();
                }
                if (error == null) return;
                String failingUrl = error.getUrl();
                if (failingUrl == null || failingUrl.isEmpty()) return;
                boolean isMainFrame = failingUrl.equals(lastAttemptedUrl);
                if (!isMainFrame) {
                    try {
                        isMainFrame = isAllowedInAppUri(Uri.parse(failingUrl));
                    } catch (Exception ignored) {}
                }
                if (isMainFrame) {
                    showErrorOverlay("SSL " + error.getPrimaryError());
                }
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (legacySslSocketFactory != null
                        && Build.VERSION.SDK_INT < Build.VERSION_CODES.N
                        && request != null
                        && "GET".equalsIgnoreCase(request.getMethod())) {
                    Uri uri = request.getUrl();
                    if (uri != null && "https".equalsIgnoreCase(uri.getScheme()) && !isAllowedInAppUri(uri)) {
                        WebResourceResponse intercepted = fetchWithLegacyTrust(uri.toString(), request.getRequestHeaders());
                        if (intercepted != null) {
                            return intercepted;
                        }
                    }
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && view == webView) {
                    exitCustomFullscreen();
                    if (webView != null) {
                        ViewGroup parent = (ViewGroup) webView.getParent();
                        if (parent != null) {
                            parent.removeView(webView);
                        }
                        try {
                            webView.setWebViewClient(null);
                            webView.setWebChromeClient(null);
                            webView.setDownloadListener(null);
                            webView.destroy();
                        } catch (Exception ignored) {}
                    }
                    webView = new WebView(MainActivity.this);
                    webView.setBackgroundColor(Color.BLACK);
                    webView.setFocusable(true);
                    webView.setFocusableInTouchMode(true);
                    webView.setScrollBarStyle(View.SCROLLBARS_INSIDE_OVERLAY);
                    rootLayout.addView(
                            webView,
                            0,
                            new FrameLayout.LayoutParams(
                                    ViewGroup.LayoutParams.MATCH_PARENT,
                                    ViewGroup.LayoutParams.MATCH_PARENT
                            )
                    );
                    configureWebView();
                    setErrorOverlayVisible(false);
                    loadTargetUrl(lastAttemptedUrl != null && !lastAttemptedUrl.isEmpty() ? lastAttemptedUrl : HOME_URL);
                    return true;
                }
                return super.onRenderProcessGone(view, detail);
            }
        });
    }

    private LinearLayout buildErrorOverlay() {
        boolean zh = isZhLocale();

        LinearLayout container = new LinearLayout(this);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setGravity(Gravity.CENTER);
        container.setBackgroundColor(Color.BLACK);
        container.setPadding(dp(48), dp(32), dp(48), dp(32));
        container.setVisibility(View.GONE);

        TextView titleView = new TextView(this);
        titleView.setText(zh ? "无法连接到 101Movies" : "Unable to connect to 101Movies");
        titleView.setTextColor(Color.WHITE);
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setGravity(Gravity.CENTER);

        errorDetailView = new TextView(this);
        errorDetailView.setText(zh ? "请检查网络连接或稍后重试。" : "Check your internet connection and try again.");
        errorDetailView.setTextColor(Color.parseColor("#999999"));
        errorDetailView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        errorDetailView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams detailLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        detailLp.topMargin = dp(10);
        detailLp.bottomMargin = dp(24);
        errorDetailView.setLayoutParams(detailLp);

        LinearLayout buttonRow = new LinearLayout(this);
        buttonRow.setOrientation(LinearLayout.HORIZONTAL);
        buttonRow.setGravity(Gravity.CENTER);

        retryButton = createTvButton(zh ? "重试" : "Retry");
        retryButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                setErrorOverlayVisible(false);
                loadTargetUrl(lastAttemptedUrl != null && !lastAttemptedUrl.isEmpty() ? lastAttemptedUrl : HOME_URL);
            }
        });

        Button backupButton = createTvButton(zh ? "防迷路页面 (101go)" : "Backup (101go)");
        LinearLayout.LayoutParams backupLp = (LinearLayout.LayoutParams) backupButton.getLayoutParams();
        backupLp.leftMargin = dp(16);
        backupButton.setLayoutParams(backupLp);
        backupButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                setErrorOverlayVisible(false);
                loadTargetUrl(BACKUP_URL);
            }
        });

        buttonRow.addView(retryButton);
        buttonRow.addView(backupButton);

        container.addView(titleView);
        container.addView(errorDetailView);
        container.addView(buttonRow);
        return container;
    }

    private Button createTvButton(String label) {
        Button btn = new Button(this);
        btn.setText(label);
        btn.setAllCaps(false);
        btn.setTextColor(Color.WHITE);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setBackgroundResource(R.drawable.tv_btn_bg);
        btn.setPadding(dp(26), dp(12), dp(26), dp(12));
        btn.setFocusable(true);
        btn.setFocusableInTouchMode(true);
        btn.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        ));
        return btn;
    }

    private boolean isUpdateOverlayVisible() {
        return updateOverlay != null && updateOverlay.getVisibility() == View.VISIBLE;
    }

    private void setErrorOverlayVisible(boolean visible) {
        if (errorOverlay != null) {
            errorOverlay.setVisibility(visible ? View.VISIBLE : View.GONE);
            if (visible) {
                errorOverlay.setDescendantFocusability(
                        isUpdateOverlayVisible()
                                ? ViewGroup.FOCUS_BLOCK_DESCENDANTS
                                : ViewGroup.FOCUS_AFTER_DESCENDANTS
                );
            }
        }
        if (webView != null) {
            if (visible) {
                webView.setVisibility(View.INVISIBLE);
                webView.setFocusable(false);
                webView.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
            } else {
                webView.setVisibility(customView == null ? View.VISIBLE : View.INVISIBLE);
                if (!isUpdateOverlayVisible()) {
                    webView.setFocusable(true);
                    webView.setDescendantFocusability(ViewGroup.FOCUS_AFTER_DESCENDANTS);
                }
            }
        }
    }

    private void showErrorOverlay(String reason) {
        pageLoadFailed = true;
        boolean zh = isZhLocale();
        String baseMsg = zh
                ? "请检查网络连接，或打开防迷路备用页获取最新地址。"
                : "Please check your network connection or open the backup page.";
        if (reason != null && !reason.trim().isEmpty() && !"null".equals(reason)) {
            errorDetailView.setText(baseMsg + " (" + reason.trim() + ")");
        } else {
            errorDetailView.setText(baseMsg);
        }
        setErrorOverlayVisible(true);
        retryButton.post(new Runnable() {
            @Override
            public void run() {
                if (isActivityAlive() && errorOverlay.getVisibility() == View.VISIBLE && !isUpdateOverlayVisible()) {
                    retryButton.requestFocus();
                }
            }
        });
    }

    private void loadTargetUrl(String url) {
        pageLoadFailed = false;
        lastAttemptedUrl = url;
        if (webView != null) {
            webView.loadUrl(url);
        }
    }

    private boolean isAllowedInAppUri(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme();
        if (!"https".equalsIgnoreCase(scheme)) {
            return false;
        }
        String host = uri.getHost();
        if (host == null) return false;
        String lower = host.toLowerCase(Locale.ROOT);
        return IN_APP_HOSTS.contains(lower)
                || lower.endsWith(".101movies.pages.dev")
                || lower.endsWith(".101movies-backup.pages.dev");
    }

    private void openExternalUri(Uri uri) {
        if (uri == null) return;
        String scheme = uri.getScheme();
        String lowerScheme = scheme != null ? scheme.toLowerCase(Locale.ROOT) : "";
        if (!"http".equals(lowerScheme) && !"https".equals(lowerScheme) && !"mailto".equals(lowerScheme)) {
            return;
        }
        try {
            Intent external = new Intent(Intent.ACTION_VIEW, uri);
            external.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(external);
        } catch (Exception ignored) {
            // TV boxes without an external browser or mail app should fail safely
        }
    }

    private boolean handleNavigationUri(Uri uri) {
        if (uri == null) return false;
        if (isAllowedInAppUri(uri)) {
            String path = uri.getPath();
            if (path != null && path.toLowerCase(Locale.ROOT).endsWith(".apk")) {
                openExternalUri(uri);
                return true;
            }
            lastAttemptedUrl = uri.toString();
            return false;
        }
        openExternalUri(uri);
        return true;
    }

    private void exitCustomFullscreen() {
        if (customView == null && customViewCallback == null) return;
        WebChromeClient.CustomViewCallback cb = customViewCallback;
        customView = null;
        customViewCallback = null;
        fullscreenContainer.removeAllViews();
        fullscreenContainer.setVisibility(View.GONE);
        if (webView != null && errorOverlay.getVisibility() != View.VISIBLE) {
            webView.setVisibility(View.VISIBLE);
        }
        if (cb != null) {
            try {
                cb.onCustomViewHidden();
            } catch (Exception ignored) {}
        }
        applyImmersiveMode();
        if (webView != null && errorOverlay.getVisibility() != View.VISIBLE) {
            webView.requestFocus();
        }
    }

    private void registerApi33BackHandler() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            backInvokedCallback = new OnBackInvokedCallback() {
                @Override
                public void onBackInvoked() {
                    handleTvBack();
                }
            };
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                    backInvokedCallback
            );
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        handleTvBack();
    }

    private void handleTvBack() {
        if (updateOverlay != null && updateOverlay.getVisibility() == View.VISIBLE) {
            cancelUpdateDownloadAndDismiss();
            return;
        }
        if (customView != null) {
            exitCustomFullscreen();
            return;
        }
        if (webView == null) {
            triggerDoubleBackExit();
            return;
        }
        if (errorOverlay.getVisibility() == View.VISIBLE) {
            if (webView.canGoBack()) {
                setErrorOverlayVisible(false);
                webView.goBack();
            } else {
                triggerDoubleBackExit();
            }
            return;
        }

        // Let active web overlays/popovers/player handle Smart TV Back first (preserves focus restore)
        String js = "(function(){"
                + "if(document.fullscreenElement||document.webkitFullscreenElement){"
                + "if(document.exitFullscreen){document.exitFullscreen();}else if(document.webkitExitFullscreen){document.webkitExitFullscreen();}"
                + "return 'handled';"
                + "}"
                + "var hasOverlay=!!(document.querySelector('.modal-backdrop')||"
                + "document.querySelector('.episodes-popover')||"
                + "document.querySelector('.wp-popover:not([hidden])')||"
                + "document.querySelector('.now-playing-popover:not([hidden])')||"
                + "document.querySelector('.pctrl-menu:not([hidden])'));"
                + "var onPlayer=location.pathname.indexOf('/player/')===0;"
                + "if(hasOverlay||onPlayer){"
                + "var ev=new KeyboardEvent('keydown',{key:'XF86Back',code:'XF86Back',bubbles:true,cancelable:true});"
                + "try{Object.defineProperty(ev,'keyCode',{value:10009});Object.defineProperty(ev,'which',{value:10009});}catch(e){}"
                + "window.dispatchEvent(ev);"
                + "return 'handled';"
                + "}"
                + "return location.pathname==='/'&&!location.search&&location.hostname.toLowerCase()!=='101go.pages.dev'?'root':'sub';"
                + "})()";

        webView.evaluateJavascript(js, new ValueCallback<String>() {
            @Override
            public void onReceiveValue(String value) {
                if (webView == null || isFinishing() || isDestroyed()) {
                    return;
                }
                if ("\"handled\"".equals(value)) {
                    return;
                }
                if ("\"sub\"".equals(value) && webView.canGoBack()) {
                    webView.goBack();
                    return;
                }
                triggerDoubleBackExit();
            }
        });
    }

    private void triggerDoubleBackExit() {
        long now = System.currentTimeMillis();
        if (now - lastBackPressMs <= DOUBLE_BACK_EXIT_WINDOW_MS) {
            finish();
            return;
        }
        lastBackPressMs = now;
        String msg = isZhLocale() ? "再按一次返回退出应用" : "Press Back again to exit";
        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (event != null) {
            int action = event.getAction();
            int keyCode = event.getKeyCode();
            boolean isIntercepted = keyCode == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
                    || keyCode == KeyEvent.KEYCODE_MEDIA_PLAY
                    || keyCode == KeyEvent.KEYCODE_MEDIA_PAUSE
                    || keyCode == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD
                    || keyCode == KeyEvent.KEYCODE_MEDIA_REWIND
                    || keyCode == KeyEvent.KEYCODE_CHANNEL_UP
                    || keyCode == KeyEvent.KEYCODE_CHANNEL_DOWN
                    || keyCode == KeyEvent.KEYCODE_PAGE_UP
                    || keyCode == KeyEvent.KEYCODE_PAGE_DOWN;
            if (isIntercepted) {
                if (action == KeyEvent.ACTION_DOWN) {
                    boolean isRepeat = event.getRepeatCount() > 0;
                    if (keyCode == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE && !isRepeat) {
                        dispatchMediaKeyToWeb("MediaPlayPause", 10252);
                    } else if (keyCode == KeyEvent.KEYCODE_MEDIA_PLAY && !isRepeat) {
                        dispatchMediaKeyToWeb("MediaPlay", 415);
                    } else if (keyCode == KeyEvent.KEYCODE_MEDIA_PAUSE && !isRepeat) {
                        dispatchMediaKeyToWeb("MediaPause", 19);
                    } else if (keyCode == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD) {
                        dispatchMediaKeyToWeb("MediaFastForward", 417);
                    } else if (keyCode == KeyEvent.KEYCODE_MEDIA_REWIND) {
                        dispatchMediaKeyToWeb("MediaRewind", 412);
                    } else if (keyCode == KeyEvent.KEYCODE_CHANNEL_UP || keyCode == KeyEvent.KEYCODE_PAGE_DOWN) {
                        triggerBrowsePageStep(true);
                    } else if (keyCode == KeyEvent.KEYCODE_CHANNEL_DOWN || keyCode == KeyEvent.KEYCODE_PAGE_UP) {
                        triggerBrowsePageStep(false);
                    }
                }
                return true;
            }
        }
        return super.dispatchKeyEvent(event);
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        applyImmersiveMode();
        applyTvViewportScale();
    }

    private void applyTvViewportScale() {
        if (webView == null) return;
        DisplayMetrics dm = getResources().getDisplayMetrics();
        float dipWidth = Math.max(dm.widthPixels, dm.heightPixels) / Math.max(1f, dm.density);
        if (dipWidth >= TARGET_TV_CSS_WIDTH - 4f) return;
        float scale = dipWidth / TARGET_TV_CSS_WIDTH;
        String scaleStr = String.format(Locale.US, "%.4f", scale);
        String js = "(function(){"
                + "if(!document.head)return;"
                + "var h=location.hostname.toLowerCase();"
                + "if(h==='101go.pages.dev')return;"
                + "var list=document.querySelectorAll('meta[name=\"viewport\"]');"
                + "var m=list.length?list[list.length-1]:null;"
                + "if(list.length>1){for(var i=0;i<list.length-1;i++){if(list[i].parentNode)list[i].parentNode.removeChild(list[i]);}}"
                + "if(!m){m=document.createElement('meta');m.name='viewport';document.head.appendChild(m);}"
                + "if(m.getAttribute('data-tv-scale')==='" + scaleStr + "')return;"
                + "m.setAttribute('data-tv-scale','" + scaleStr + "');"
                + "m.setAttribute('content','width=" + TARGET_TV_CSS_WIDTH
                + ", initial-scale=" + scaleStr
                + ", minimum-scale=" + scaleStr
                + ", maximum-scale=" + scaleStr
                + ", user-scalable=no, viewport-fit=cover');"
                + "window.dispatchEvent(new Event('resize'));"
                + "})()";
        webView.evaluateJavascript(js, null);
    }

    private void triggerBrowsePageStep(boolean next) {
        if (webView == null || errorOverlay.getVisibility() == View.VISIBLE || isUpdateOverlayVisible() || customView != null) {
            return;
        }
        String dir = next ? "right" : "left";
        String js = "(function(){"
                + "if(document.querySelector('.modal-backdrop'))return;"
                + "if(location.pathname.indexOf('/player/')===0){window.scrollBy(0," + (next ? 360 : -360) + ");return;}"
                + "var bp=document.querySelector('.browse-page');"
                + "if(bp){bp.dispatchEvent(new CustomEvent('grid-edge-page',{detail:{dir:'" + dir + "'}}));return;}"
                + "var btns=document.querySelectorAll('.page-nav-btn');"
                + "if(btns.length){var b=btns[" + (next ? "btns.length-1" : "0") + "];if(b&&!b.disabled)b.click();}"
                + "})()";
        webView.evaluateJavascript(js, null);
    }

    private void dispatchMediaKeyToWeb(String code, int legacyKeyCode) {
        if (webView == null) return;
        String js = "(function(){"
                + "var ev=new KeyboardEvent('keydown',{key:'" + code + "',code:'" + code + "',bubbles:true,cancelable:true});"
                + "try{Object.defineProperty(ev,'keyCode',{value:" + legacyKeyCode + "});Object.defineProperty(ev,'which',{value:" + legacyKeyCode + "});}catch(e){}"
                + "window.dispatchEvent(ev);"
                + "})()";
        webView.evaluateJavascript(js, null);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applyImmersiveMode();
        }
    }

    private void scheduleReapplyImmersiveMode(long delayMs) {
        mainHandler.removeCallbacks(reapplyImmersiveRunnable);
        mainHandler.postDelayed(reapplyImmersiveRunnable, delayMs);
    }

    @SuppressWarnings("deprecation")
    private void installImmersiveModeListeners() {
        View decor = getWindow().getDecorView();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            decor.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
                @Override
                public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                    if (insets != null
                            && (insets.isVisible(WindowInsets.Type.statusBars())
                            || insets.isVisible(WindowInsets.Type.navigationBars()))
                            && isActivityAlive()) {
                        scheduleReapplyImmersiveMode(200L);
                    }
                    return v.onApplyWindowInsets(insets);
                }
            });
        } else {
            decor.setOnSystemUiVisibilityChangeListener(new View.OnSystemUiVisibilityChangeListener() {
                @Override
                public void onSystemUiVisibilityChange(int visibility) {
                    if ((visibility & View.SYSTEM_UI_FLAG_FULLSCREEN) == 0 && isActivityAlive()) {
                        scheduleReapplyImmersiveMode(150L);
                    }
                }
            });
        }
    }

    @SuppressWarnings("deprecation")
    private void applyImmersiveMode() {
        Window window = getWindow();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false);
            WindowInsetsController controller = window.getInsetsController();
            if (controller != null) {
                controller.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                controller.setSystemBarsBehavior(
                        WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                );
            }
        } else {
            window.addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
            View decor = window.getDecorView();
            decor.setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
            );
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        applyImmersiveMode();
        if (webView != null) {
            webView.onResume();
            webView.resumeTimers();
        }
        handlePendingUnknownSourcesReturn();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_UNKNOWN_APP_SOURCES) {
            handlePendingUnknownSourcesReturn();
        }
    }

    @Override
    protected void onPause() {
        if (customView != null) {
            exitCustomFullscreen();
        }
        if (webView != null) {
            try {
                webView.evaluateJavascript(
                        "var vs=document.querySelectorAll('video');for(var i=0;i<vs.length;i++){try{vs[i].pause();}catch(e){}}",
                        null
                );
            } catch (Exception ignored) {}
            webView.onPause();
            webView.pauseTimers();
        }
        super.onPause();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        outState.putString(STATE_LAST_URL, lastAttemptedUrl);
        if (webView != null) {
            webView.saveState(outState);
        }
    }

    @Override
    protected void onDestroy() {
        updateDownloadGen++;
        mainHandler.removeCallbacksAndMessages(null);
        exitCustomFullscreen();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && backInvokedCallback != null) {
            try {
                getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backInvokedCallback);
            } catch (Exception ignored) {}
        }
        if (webView != null) {
            ViewGroup parent = (ViewGroup) webView.getParent();
            if (parent != null) {
                parent.removeView(webView);
            }
            webView.setWebViewClient(null);
            webView.setWebChromeClient(null);
            webView.setDownloadListener(null);
            webView.stopLoading();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    private SSLSocketFactory createLegacySslSocketFactory() {
        try {
            TrustManagerFactory sysTmf = TrustManagerFactory.getInstance(
                    TrustManagerFactory.getDefaultAlgorithm()
            );
            sysTmf.init((KeyStore) null);
            final X509TrustManager sysTm = findX509TrustManager(sysTmf.getTrustManagers());

            KeyStore extraStore = KeyStore.getInstance(KeyStore.getDefaultType());
            extraStore.load(null, null);
            CertificateFactory cf = CertificateFactory.getInstance("X.509");
            int[] rawResIds = new int[]{
                    R.raw.isrg_root_x1,
                    R.raw.certum_trusted_network_ca,
                    R.raw.certum_trusted_root_ca
            };
            String[] aliases = new String[]{
                    "isrg_root_x1",
                    "certum_trusted_network_ca",
                    "certum_trusted_root_ca"
            };
            for (int i = 0; i < rawResIds.length; i++) {
                InputStream in = getResources().openRawResource(rawResIds[i]);
                try {
                    Certificate cert = cf.generateCertificate(in);
                    extraStore.setCertificateEntry(aliases[i], cert);
                } finally {
                    try {
                        in.close();
                    } catch (IOException ignored) {}
                }
            }

            TrustManagerFactory extraTmf = TrustManagerFactory.getInstance(
                    TrustManagerFactory.getDefaultAlgorithm()
            );
            extraTmf.init(extraStore);
            final X509TrustManager extraTm = findX509TrustManager(extraTmf.getTrustManagers());
            if (extraTm == null) {
                return null;
            }

            X509TrustManager compositeTm = new X509TrustManager() {
                @Override
                public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                    if (sysTm != null) {
                        sysTm.checkClientTrusted(chain, authType);
                    } else {
                        extraTm.checkClientTrusted(chain, authType);
                    }
                }

                @Override
                public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                    CertificateException firstErr = null;
                    if (sysTm != null) {
                        try {
                            sysTm.checkServerTrusted(chain, authType);
                            return;
                        } catch (CertificateException e) {
                            firstErr = e;
                        }
                    }
                    try {
                        extraTm.checkServerTrusted(chain, authType);
                    } catch (CertificateException e) {
                        if (firstErr != null) {
                            throw firstErr;
                        }
                        throw e;
                    }
                }

                @Override
                public X509Certificate[] getAcceptedIssuers() {
                    List<X509Certificate> merged = new ArrayList<>();
                    if (sysTm != null) {
                        X509Certificate[] sysIssuers = sysTm.getAcceptedIssuers();
                        if (sysIssuers != null) {
                            merged.addAll(Arrays.asList(sysIssuers));
                        }
                    }
                    X509Certificate[] extraIssuers = extraTm.getAcceptedIssuers();
                    if (extraIssuers != null) {
                        merged.addAll(Arrays.asList(extraIssuers));
                    }
                    return merged.toArray(new X509Certificate[0]);
                }
            };

            SSLContext ctx;
            try {
                ctx = SSLContext.getInstance("TLSv1.2");
            } catch (Exception ignored) {
                ctx = SSLContext.getInstance("TLS");
            }
            ctx.init(null, new TrustManager[]{compositeTm}, null);
            return ctx.getSocketFactory();
        } catch (Exception ignored) {
            return null;
        }
    }

    private X509TrustManager findX509TrustManager(TrustManager[] managers) {
        if (managers == null) return null;
        for (TrustManager tm : managers) {
            if (tm instanceof X509TrustManager) {
                return (X509TrustManager) tm;
            }
        }
        return null;
    }

    private WebResourceResponse fetchWithLegacyTrust(String initialUrl, Map<String, String> reqHeaders) {
        HttpURLConnection conn = null;
        try {
            URL currentUrl = new URL(initialUrl);
            int statusCode = -1;
            for (int hop = 0; hop <= 5; hop++) {
                HttpURLConnection nextConn = (HttpURLConnection) currentUrl.openConnection();
                if (nextConn instanceof HttpsURLConnection) {
                    ((HttpsURLConnection) nextConn).setSSLSocketFactory(legacySslSocketFactory);
                }
                nextConn.setRequestMethod("GET");
                nextConn.setInstanceFollowRedirects(false);
                nextConn.setConnectTimeout(10000);
                nextConn.setReadTimeout(15000);

                if (reqHeaders != null) {
                    for (Map.Entry<String, String> entry : reqHeaders.entrySet()) {
                        String key = entry.getKey();
                        String val = entry.getValue();
                        if (key == null || val == null) continue;
                        if (isSafeForwardedHeader(key)) {
                            nextConn.setRequestProperty(key, val);
                        }
                    }
                }

                statusCode = nextConn.getResponseCode();
                if (statusCode == HttpURLConnection.HTTP_MOVED_PERM
                        || statusCode == HttpURLConnection.HTTP_MOVED_TEMP
                        || statusCode == HttpURLConnection.HTTP_SEE_OTHER
                        || statusCode == 307
                        || statusCode == 308) {
                    String location = nextConn.getHeaderField("Location");
                    nextConn.disconnect();
                    if (location == null || location.trim().isEmpty() || hop == 5) {
                        return null;
                    }
                    URL resolved = new URL(currentUrl, location.trim());
                    String proto = resolved.getProtocol();
                    if (!"https".equalsIgnoreCase(proto) && !"http".equalsIgnoreCase(proto)) {
                        return null;
                    }
                    currentUrl = resolved;
                    continue;
                }

                conn = nextConn;
                break;
            }

            if (conn == null || statusCode <= 0) {
                return null;
            }

            String contentType = conn.getContentType();
            String mimeType = "application/octet-stream";
            String charset = null;
            if (contentType != null && !contentType.trim().isEmpty()) {
                String[] parts = contentType.split(";");
                if (parts.length > 0 && !parts[0].trim().isEmpty()) {
                    mimeType = parts[0].trim();
                }
                for (int i = 1; i < parts.length; i++) {
                    String p = parts[i].trim();
                    if (p.toLowerCase(Locale.ROOT).startsWith("charset=")) {
                        String cs = p.substring(8).trim();
                        if (cs.startsWith("\"") && cs.endsWith("\"") && cs.length() >= 2) {
                            cs = cs.substring(1, cs.length() - 1).trim();
                        }
                        if (!cs.isEmpty()) {
                            charset = cs;
                        }
                        break;
                    }
                }
            }

            String reasonPhrase = conn.getResponseMessage();
            if (reasonPhrase == null || reasonPhrase.trim().isEmpty()) {
                reasonPhrase = statusCode >= 400 ? "Error" : "OK";
            }

            boolean wasGzip = false;
            Map<String, List<String>> rawHeaders = conn.getHeaderFields();
            if (rawHeaders != null) {
                for (Map.Entry<String, List<String>> e : rawHeaders.entrySet()) {
                    if (e.getKey() != null && "content-encoding".equalsIgnoreCase(e.getKey()) && e.getValue() != null) {
                        for (String v : e.getValue()) {
                            if (v != null && v.toLowerCase(Locale.ROOT).contains("gzip")) {
                                wasGzip = true;
                                break;
                            }
                        }
                    }
                }
            }

            Map<String, String> responseHeaders = new HashMap<>();
            if (rawHeaders != null) {
                for (Map.Entry<String, List<String>> entry : rawHeaders.entrySet()) {
                    String key = entry.getKey();
                    List<String> values = entry.getValue();
                    if (key == null || values == null || values.isEmpty()) continue;
                    if ("transfer-encoding".equalsIgnoreCase(key)
                            || "connection".equalsIgnoreCase(key)
                            || "content-encoding".equalsIgnoreCase(key)) {
                        continue;
                    }
                    if (wasGzip && "content-length".equalsIgnoreCase(key)) {
                        continue;
                    }
                    StringBuilder joined = new StringBuilder();
                    for (int i = 0; i < values.size(); i++) {
                        String v = values.get(i);
                        if (v == null) continue;
                        if (joined.length() > 0) joined.append(", ");
                        joined.append(v);
                    }
                    if (joined.length() > 0) {
                        responseHeaders.put(key, joined.toString());
                    }
                }
            }

            InputStream rawStream = statusCode >= 400 ? conn.getErrorStream() : conn.getInputStream();
            final HttpURLConnection activeConn = conn;
            InputStream wrappedStream;
            if (rawStream != null) {
                wrappedStream = new FilterInputStream(rawStream) {
                    @Override
                    public void close() throws IOException {
                        try {
                            super.close();
                        } finally {
                            activeConn.disconnect();
                        }
                    }
                };
            } else {
                activeConn.disconnect();
                wrappedStream = new ByteArrayInputStream(new byte[0]);
            }

            return new WebResourceResponse(mimeType, charset, statusCode, reasonPhrase, responseHeaders, wrappedStream);
        } catch (Exception ignored) {
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Exception ignore2) {}
            }
            return null;
        }
    }

    private boolean isSafeForwardedHeader(String name) {
        return "origin".equalsIgnoreCase(name)
                || "referer".equalsIgnoreCase(name)
                || "range".equalsIgnoreCase(name)
                || "accept".equalsIgnoreCase(name)
                || "user-agent".equalsIgnoreCase(name)
                || "if-none-match".equalsIgnoreCase(name)
                || "if-modified-since".equalsIgnoreCase(name);
    }

    private boolean isZhLocale() {
        return Locale.getDefault().getLanguage().startsWith("zh");
    }

    private boolean isActivityAlive() {
        return !isFinishing() && !isDestroyed();
    }

    private FrameLayout buildUpdateOverlay() {
        boolean zh = isZhLocale();

        FrameLayout scrim = new FrameLayout(this);
        scrim.setBackgroundColor(Color.parseColor("#CC000000"));
        scrim.setClickable(true);
        scrim.setFocusable(false);
        scrim.setVisibility(View.GONE);
        scrim.setPadding(dp(32), dp(24), dp(32), dp(24));

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setGravity(Gravity.CENTER_HORIZONTAL);
        card.setPadding(dp(36), dp(28), dp(36), dp(26));

        GradientDrawable cardBg = new GradientDrawable();
        cardBg.setShape(GradientDrawable.RECTANGLE);
        cardBg.setColor(Color.parseColor("#141414"));
        cardBg.setCornerRadius(dp(16));
        cardBg.setStroke(dp(1), Color.parseColor("#26FFFFFF"));
        card.setBackground(cardBg);

        updateTitleView = new TextView(this);
        updateTitleView.setText(zh ? "发现新版本" : "Update Available");
        updateTitleView.setTextColor(Color.WHITE);
        updateTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 21);
        updateTitleView.setTypeface(Typeface.DEFAULT_BOLD);
        updateTitleView.setGravity(Gravity.CENTER);

        updateNoteView = new TextView(this);
        updateNoteView.setTextColor(Color.parseColor("#CCCCCC"));
        updateNoteView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        updateNoteView.setGravity(Gravity.CENTER);
        updateNoteView.setLineSpacing(dp(2), 1.0f);
        LinearLayout.LayoutParams noteLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        noteLp.topMargin = dp(12);
        updateNoteView.setLayoutParams(noteLp);

        updateStatusView = new TextView(this);
        updateStatusView.setTextColor(Color.parseColor("#999999"));
        updateStatusView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        updateStatusView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams statusLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        statusLp.topMargin = dp(10);
        statusLp.bottomMargin = dp(22);
        updateStatusView.setLayoutParams(statusLp);

        LinearLayout buttonRow = new LinearLayout(this);
        buttonRow.setOrientation(LinearLayout.HORIZONTAL);
        buttonRow.setGravity(Gravity.CENTER);

        updateNowButton = createTvButton(zh ? "立即更新" : "Update Now");
        updateNowButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                startUpdateDownload();
            }
        });

        updateLaterButton = createTvButton(zh ? "稍后" : "Later");
        LinearLayout.LayoutParams laterLp = (LinearLayout.LayoutParams) updateLaterButton.getLayoutParams();
        laterLp.leftMargin = dp(14);
        updateLaterButton.setLayoutParams(laterLp);
        updateLaterButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                cancelUpdateDownloadAndDismiss();
            }
        });

        updateSkipButton = createTvButton(zh ? "忽略此版本" : "Skip");
        LinearLayout.LayoutParams skipLp = (LinearLayout.LayoutParams) updateSkipButton.getLayoutParams();
        skipLp.leftMargin = dp(14);
        updateSkipButton.setLayoutParams(skipLp);
        updateSkipButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (updateDownloading) {
                    return;
                }
                if (pendingUpdateVersionCode > 0) {
                    getSharedPreferences(PREFS_UPDATE, MODE_PRIVATE)
                            .edit()
                            .putInt(KEY_SKIPPED_VERSION, pendingUpdateVersionCode)
                            .apply();
                }
                setUpdateOverlayVisible(false);
            }
        });

        buttonRow.addView(updateNowButton);
        buttonRow.addView(updateLaterButton);
        buttonRow.addView(updateSkipButton);

        card.addView(updateTitleView);
        card.addView(updateNoteView);
        card.addView(updateStatusView);
        card.addView(buttonRow);

        FrameLayout.LayoutParams cardLp = new FrameLayout.LayoutParams(
                dp(560),
                ViewGroup.LayoutParams.WRAP_CONTENT
        );
        cardLp.gravity = Gravity.CENTER;
        scrim.addView(card, cardLp);
        return scrim;
    }

    private void setUpdateOverlayVisible(boolean visible) {
        if (updateOverlay != null) {
            updateOverlay.setVisibility(visible ? View.VISIBLE : View.GONE);
        }
        if (visible) {
            if (errorOverlay != null) {
                errorOverlay.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
            }
            if (webView != null) {
                webView.setFocusable(false);
                webView.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
            }
            if (updateNowButton != null) {
                updateNowButton.post(new Runnable() {
                    @Override
                    public void run() {
                        if (isActivityAlive() && updateOverlay != null
                                && updateOverlay.getVisibility() == View.VISIBLE
                                && updateNowButton.isEnabled()) {
                            updateNowButton.requestFocus();
                        }
                    }
                });
            }
        } else {
            if (errorOverlay != null) {
                errorOverlay.setDescendantFocusability(ViewGroup.FOCUS_AFTER_DESCENDANTS);
            }
            if (errorOverlay != null && errorOverlay.getVisibility() == View.VISIBLE) {
                if (retryButton != null) {
                    retryButton.post(new Runnable() {
                        @Override
                        public void run() {
                            if (isActivityAlive() && errorOverlay.getVisibility() == View.VISIBLE) {
                                retryButton.requestFocus();
                            }
                        }
                    });
                }
            } else if (webView != null && customView == null) {
                webView.setFocusable(true);
                webView.setDescendantFocusability(ViewGroup.FOCUS_AFTER_DESCENDANTS);
                webView.requestFocus();
            }
        }
    }

    private void cancelUpdateDownloadAndDismiss() {
        updateDownloadGen++;
        updateDownloading = false;
        awaitingUnknownSourcesResult = false;
        pendingInstallApkFile = null;
        resetUpdateButtonsState(false);
        setUpdateOverlayVisible(false);
    }

    private void resetUpdateButtonsState(boolean downloading) {
        boolean zh = isZhLocale();
        if (updateNowButton != null) {
            updateNowButton.setEnabled(!downloading);
            updateNowButton.setAlpha(downloading ? 0.45f : 1.0f);
        }
        if (updateSkipButton != null) {
            updateSkipButton.setEnabled(!downloading);
            updateSkipButton.setAlpha(downloading ? 0.45f : 1.0f);
        }
        if (updateLaterButton != null) {
            updateLaterButton.setText(downloading
                    ? (zh ? "取消" : "Cancel")
                    : (zh ? "稍后" : "Later"));
        }
    }

    private void scheduleUpdateCheck() {
        if (updateCheckScheduled) {
            return;
        }
        updateCheckScheduled = true;
        mainHandler.postDelayed(new Runnable() {
            @Override
            public void run() {
                if (isActivityAlive()) {
                    checkForAppUpdate();
                }
            }
        }, UPDATE_CHECK_DELAY_MS);
    }

    private void cleanupStaleUpdateFilesAsync() {
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    deleteUpdateDirContents(new File(getCacheDir(), "update"));
                } catch (Exception ignored) {}
                try {
                    File extCache = getExternalCacheDir();
                    if (extCache != null) {
                        deleteUpdateDirContents(new File(extCache, "update"));
                    }
                } catch (Exception ignored) {}
            }
        }, "tv-update-cleanup");
        t.setDaemon(true);
        t.start();
    }

    private void deleteUpdateDirContents(File dir) {
        if (dir == null || !dir.isDirectory()) {
            return;
        }
        File[] files = dir.listFiles();
        if (files == null) {
            return;
        }
        for (File f : files) {
            if (f != null && f.isFile()) {
                if ("101movies-tv-update.apk".equals(f.getName()) && verifyDownloadedApk(f, 0)) {
                    continue;
                }
                try {
                    //noinspection ResultOfMethodCallIgnored
                    f.delete();
                } catch (Exception ignored) {}
            }
        }
    }

    @SuppressWarnings("deprecation")
    private int getInstalledVersionCode() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            return info != null ? info.versionCode : 0;
        } catch (Exception ignored) {
            return 0;
        }
    }

    private String getInstalledVersionName() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            return info != null && info.versionName != null ? info.versionName : "";
        } catch (Exception ignored) {
            return "";
        }
    }

    private boolean isAllowedUpdateUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            return false;
        }
        try {
            Uri uri = Uri.parse(rawUrl.trim());
            if (!"https".equalsIgnoreCase(uri.getScheme())) {
                return false;
            }
            String host = uri.getHost();
            return host != null && ALLOWED_UPDATE_HOSTS.contains(host.toLowerCase(Locale.ROOT));
        } catch (Exception ignored) {
            return false;
        }
    }

    private HttpURLConnection openValidatedUpdateConnection(String initialUrl, int connectTimeoutMs, int readTimeoutMs) throws IOException {
        String current = initialUrl != null ? initialUrl.trim() : "";
        for (int hop = 0; hop <= 5; hop++) {
            if (!isAllowedUpdateUrl(current)) {
                throw new IOException("Disallowed update URL");
            }
            URL url = new URL(current);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            if (conn instanceof HttpsURLConnection && legacySslSocketFactory != null) {
                ((HttpsURLConnection) conn).setSSLSocketFactory(legacySslSocketFactory);
            }
            conn.setRequestMethod("GET");
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(connectTimeoutMs);
            conn.setReadTimeout(readTimeoutMs);
            conn.setRequestProperty("Cache-Control", "no-cache");
            conn.setRequestProperty("User-Agent", "101MoviesTV/" + getInstalledVersionName());

            int status = conn.getResponseCode();
            if (status == HttpURLConnection.HTTP_MOVED_PERM
                    || status == HttpURLConnection.HTTP_MOVED_TEMP
                    || status == HttpURLConnection.HTTP_SEE_OTHER
                    || status == 307
                    || status == 308) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.trim().isEmpty() || hop == 5) {
                    throw new IOException("Invalid redirect");
                }
                URL resolved = new URL(url, location.trim());
                current = resolved.toString();
                continue;
            }
            if (status != HttpURLConnection.HTTP_OK) {
                conn.disconnect();
                throw new IOException("HTTP " + status);
            }
            return conn;
        }
        throw new IOException("Too many redirects");
    }

    private String fetchUpdateManifestJson(String url) {
        HttpURLConnection conn = null;
        InputStream in = null;
        try {
            conn = openValidatedUpdateConnection(url, 6000, 6000);
            in = conn.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int total = 0;
            int n;
            while ((n = in.read(buf)) != -1) {
                total += n;
                if (total > 64 * 1024) {
                    return null;
                }
                out.write(buf, 0, n);
            }
            return out.toString("UTF-8");
        } catch (Exception ignored) {
            return null;
        } finally {
            if (in != null) {
                try {
                    in.close();
                } catch (IOException ignored) {}
            }
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Exception ignored) {}
            }
        }
    }

    private void checkForAppUpdate() {
        final int installedCode = getInstalledVersionCode();
        final int skippedCode = getSharedPreferences(PREFS_UPDATE, MODE_PRIVATE)
                .getInt(KEY_SKIPPED_VERSION, -1);

        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                for (String manifestUrl : UPDATE_MANIFEST_URLS) {
                    String body = fetchUpdateManifestJson(manifestUrl);
                    if (body == null) {
                        continue;
                    }
                    try {
                        JSONObject json = new JSONObject(body);
                        final int remoteCode = json.optInt("versionCode", 0);
                        if (remoteCode <= 0) {
                            continue;
                        }
                        if (remoteCode <= installedCode || remoteCode == skippedCode) {
                            return;
                        }
                        final String rawSha256 = json.optString("sha256", "").trim().toLowerCase(Locale.ROOT);
                        if (!rawSha256.isEmpty() && !isValidSha256Hex(rawSha256)) {
                            continue;
                        }
                        final List<String> candidateUrls = new ArrayList<>();
                        String[] rawUrls = new String[]{
                                json.optString("url", "").trim(),
                                json.optString("mirrorUrl", "").trim(),
                                json.optString("fallbackUrl", "").trim()
                        };
                        for (String raw : rawUrls) {
                            if (isAllowedUpdateUrl(raw) && !candidateUrls.contains(raw)) {
                                candidateUrls.add(raw);
                            }
                        }
                        if (candidateUrls.isEmpty()) {
                            continue;
                        }
                        final String remoteName = json.optString("versionName", String.valueOf(remoteCode)).trim();
                        final String noteZh = json.optString("noteZh", "").trim();
                        final String noteEn = json.optString("noteEn", "").trim();

                        mainHandler.post(new Runnable() {
                            @Override
                            public void run() {
                                if (!isActivityAlive() || customView != null) {
                                    return;
                                }
                                showUpdateOverlay(remoteCode, remoteName, candidateUrls, rawSha256, noteZh, noteEn);
                            }
                        });
                        return;
                    } catch (Exception ignored) {
                        // Try next manifest host (e.g., ISP/registrar HTML block page)
                    }
                }
            }
        }, "tv-update-check");
        t.setDaemon(true);
        t.start();
    }

    private void showUpdateOverlay(int versionCode, String versionName, List<String> urls, String sha256, String noteZh, String noteEn) {
        boolean zh = isZhLocale();
        pendingUpdateVersionCode = versionCode;
        pendingUpdateUrls = new ArrayList<>(urls);
        pendingUpdateSha256 = sha256 != null ? sha256 : "";
        updateDownloading = false;
        updateDownloadGen++;

        String displayVer = versionName.startsWith("v") ? versionName : ("v" + versionName);
        updateTitleView.setText(zh
                ? ("发现新版本 " + displayVer)
                : ("Update Available " + displayVer));

        String note = zh ? (!noteZh.isEmpty() ? noteZh : noteEn) : (!noteEn.isEmpty() ? noteEn : noteZh);
        if (note.isEmpty()) {
            updateNoteView.setVisibility(View.GONE);
        } else {
            updateNoteView.setText(note);
            updateNoteView.setVisibility(View.VISIBLE);
        }

        String currentVer = getInstalledVersionName();
        if (!currentVer.isEmpty()) {
            String curDisplay = currentVer.startsWith("v") ? currentVer : ("v" + currentVer);
            updateStatusView.setText(zh
                    ? ("当前版本 " + curDisplay)
                    : ("Installed: " + curDisplay));
        } else {
            updateStatusView.setText("");
        }

        resetUpdateButtonsState(false);
        setUpdateOverlayVisible(true);
    }

    private File resolveUpdateApkTarget() {
        File target;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            target = ApkUpdateProvider.getInternalApkFile(this);
        } else {
            File extCache = getExternalCacheDir();
            if (extCache != null) {
                target = new File(new File(extCache, "update"), "101movies-tv-update.apk");
            } else {
                target = ApkUpdateProvider.getInternalApkFile(this);
            }
        }
        File parent = target.getParentFile();
        if (parent != null && !parent.exists()) {
            //noinspection ResultOfMethodCallIgnored
            parent.mkdirs();
        }
        return target;
    }

    private boolean isValidZipHeader(File file) {
        if (file == null || !file.isFile()) {
            return false;
        }
        FileInputStream fis = null;
        try {
            fis = new FileInputStream(file);
            byte[] header = new byte[4];
            int read = fis.read(header);
            return read == 4
                    && (header[0] & 0xFF) == 0x50
                    && (header[1] & 0xFF) == 0x4B
                    && (header[2] & 0xFF) == 0x03
                    && (header[3] & 0xFF) == 0x04;
        } catch (Exception ignored) {
            return false;
        } finally {
            if (fis != null) {
                try {
                    fis.close();
                } catch (IOException ignored) {}
            }
        }
    }

    private String withUpdateCacheBuster(String rawUrl, int versionCode) {
        if (versionCode <= 0 || rawUrl == null || rawUrl.trim().isEmpty()) {
            return rawUrl;
        }
        try {
            Uri uri = Uri.parse(rawUrl.trim());
            String host = uri.getHost();
            if (host == null) {
                return rawUrl;
            }
            String lower = host.toLowerCase(Locale.ROOT);
            boolean isFirstPartyHost = "101movies.cc".equals(lower)
                    || "www.101movies.cc".equals(lower)
                    || "101movies.pages.dev".equals(lower)
                    || "101movies-backup.pages.dev".equals(lower)
                    || "101go.pages.dev".equals(lower);
            if (!isFirstPartyHost) {
                return rawUrl;
            }
            String query = uri.getQuery();
            if (query != null && (query.equals("v") || query.startsWith("v=") || query.contains("&v="))) {
                return rawUrl;
            }
            return rawUrl.trim() + (rawUrl.contains("?") ? "&v=" : "?v=") + versionCode;
        } catch (Exception ignored) {
            return rawUrl;
        }
    }

    private void ensureLegacyInstallerReadable(File targetApk) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N || targetApk == null) {
            return;
        }
        File cacheDir = getCacheDir();
        if (cacheDir == null) {
            return;
        }
        File parent = targetApk.getParentFile();
        if (parent != null && parent.getAbsolutePath().startsWith(cacheDir.getAbsolutePath())) {
            File dataDir = cacheDir.getParentFile();
            if (dataDir != null) {
                //noinspection ResultOfMethodCallIgnored
                dataDir.setExecutable(true, false);
            }
            //noinspection ResultOfMethodCallIgnored
            cacheDir.setExecutable(true, false);
            //noinspection ResultOfMethodCallIgnored
            parent.setExecutable(true, false);
            //noinspection ResultOfMethodCallIgnored
            parent.setReadable(true, false);
            //noinspection ResultOfMethodCallIgnored
            targetApk.setReadable(true, false);
        }
    }

    private boolean isValidSha256Hex(String value) {
        if (value == null || value.length() != 64) {
            return false;
        }
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            boolean isHex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
            if (!isHex) {
                return false;
            }
        }
        return true;
    }

    private String computeFileSha256(File file) {
        FileInputStream fis = null;
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            fis = new FileInputStream(file);
            byte[] buf = new byte[8192];
            int n;
            while ((n = fis.read(buf)) != -1) {
                digest.update(buf, 0, n);
            }
            byte[] hash = digest.digest();
            char[] hexChars = "0123456789abcdef".toCharArray();
            char[] out = new char[hash.length * 2];
            for (int i = 0; i < hash.length; i++) {
                int v = hash[i] & 0xFF;
                out[i * 2] = hexChars[v >>> 4];
                out[i * 2 + 1] = hexChars[v & 0x0F];
            }
            return new String(out);
        } catch (Exception ignored) {
            return null;
        } finally {
            if (fis != null) {
                try {
                    fis.close();
                } catch (IOException ignored) {}
            }
        }
    }

    @SuppressWarnings("deprecation")
    private boolean verifyDownloadedApk(File apkFile) {
        return verifyDownloadedApk(apkFile, 0, "");
    }

    @SuppressWarnings("deprecation")
    private boolean verifyDownloadedApk(File apkFile, int minExpectedVersionCode) {
        return verifyDownloadedApk(apkFile, minExpectedVersionCode, "");
    }

    @SuppressWarnings("deprecation")
    private boolean verifyDownloadedApk(File apkFile, int minExpectedVersionCode, String expectedSha256) {
        if (apkFile == null || !apkFile.isFile()) {
            return false;
        }
        long len = apkFile.length();
        if (len < MIN_APK_BYTES || len > MAX_APK_BYTES) {
            return false;
        }
        if (!isValidZipHeader(apkFile)) {
            return false;
        }
        if (expectedSha256 != null && !expectedSha256.isEmpty()) {
            if (!isValidSha256Hex(expectedSha256)) {
                return false;
            }
            String actualSha256 = computeFileSha256(apkFile);
            if (!expectedSha256.equals(actualSha256)) {
                return false;
            }
        }
        try {
            PackageInfo pkg = getPackageManager().getPackageArchiveInfo(apkFile.getAbsolutePath(), 0);
            if (pkg == null || !getPackageName().equals(pkg.packageName)) {
                return false;
            }
            if (pkg.versionCode <= getInstalledVersionCode()) {
                return false;
            }
            return minExpectedVersionCode <= 0 || pkg.versionCode >= minExpectedVersionCode;
        } catch (Exception ignored) {
            return false;
        }
    }

    private void startUpdateDownload() {
        if (updateDownloading || pendingUpdateUrls == null || pendingUpdateUrls.isEmpty()) {
            return;
        }
        final boolean zh = isZhLocale();
        final int myGen = ++updateDownloadGen;
        final int expectedVersionCode = pendingUpdateVersionCode;
        final String expectedSha256 = pendingUpdateSha256 != null ? pendingUpdateSha256 : "";
        updateDownloading = true;
        resetUpdateButtonsState(true);
        updateStatusView.setText(zh ? "正在准备下载..." : "Preparing download...");
        if (updateLaterButton != null) {
            updateLaterButton.requestFocus();
        }

        final List<String> candidateUrls = new ArrayList<>();
        for (String u : pendingUpdateUrls) {
            String busted = withUpdateCacheBuster(u, expectedVersionCode);
            if (busted != null && !busted.isEmpty() && !candidateUrls.contains(busted)) {
                candidateUrls.add(busted);
            }
        }

        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                File targetApk = resolveUpdateApkTarget();
                if (targetApk.isFile() && verifyDownloadedApk(targetApk, expectedVersionCode, expectedSha256)) {
                    ensureLegacyInstallerReadable(targetApk);
                    final File readyApk = targetApk;
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            if (!isActivityAlive() || updateDownloadGen != myGen) return;
                            updateDownloading = false;
                            resetUpdateButtonsState(false);
                            updateStatusView.setText(zh ? "下载完成，正在打开安装..." : "Download complete. Launching installer...");
                            proceedToInstallApk(readyApk);
                        }
                    });
                    return;
                }

                File tmpFile = new File(targetApk.getParentFile(), "tmp-" + myGen + "-" + targetApk.getName());

                boolean success = false;
                boolean downloadedAny = false;
                for (String candidate : candidateUrls) {
                    if (updateDownloadGen != myGen) {
                        break;
                    }
                    if (tmpFile.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        tmpFile.delete();
                    }
                    if (downloadApkToFile(candidate, tmpFile, myGen, zh)) {
                        downloadedAny = true;
                        if (verifyDownloadedApk(tmpFile, expectedVersionCode, expectedSha256)) {
                            success = true;
                            break;
                        }
                    }
                    if (tmpFile.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        tmpFile.delete();
                    }
                }

                if (updateDownloadGen != myGen) {
                    if (tmpFile.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        tmpFile.delete();
                    }
                    return;
                }

                if (!success) {
                    final boolean verificationFailed = downloadedAny;
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            if (!isActivityAlive() || updateDownloadGen != myGen) return;
                            updateDownloading = false;
                            resetUpdateButtonsState(false);
                            updateStatusView.setText(verificationFailed
                                    ? (zh ? "安装包校验失败，请重试。" : "APK verification failed. Please retry.")
                                    : (zh ? "下载失败，请检查网络后重试。" : "Download failed. Please retry."));
                            if (updateNowButton != null) {
                                updateNowButton.requestFocus();
                            }
                        }
                    });
                    return;
                }

                if (targetApk.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    targetApk.delete();
                }
                boolean renamed = tmpFile.renameTo(targetApk);
                if (!renamed || !verifyDownloadedApk(targetApk, expectedVersionCode, expectedSha256)) {
                    if (tmpFile.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        tmpFile.delete();
                    }
                    if (targetApk.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        targetApk.delete();
                    }
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            if (!isActivityAlive() || updateDownloadGen != myGen) return;
                            updateDownloading = false;
                            resetUpdateButtonsState(false);
                            updateStatusView.setText(zh
                                    ? "安装包校验失败，请重试。"
                                    : "APK verification failed. Please retry.");
                            if (updateNowButton != null) {
                                updateNowButton.requestFocus();
                            }
                        }
                    });
                    return;
                }

                ensureLegacyInstallerReadable(targetApk);

                final File verifiedApk = targetApk;
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (!isActivityAlive() || updateDownloadGen != myGen) return;
                        updateDownloading = false;
                        resetUpdateButtonsState(false);
                        updateStatusView.setText(zh ? "下载完成，正在打开安装..." : "Download complete. Launching installer...");
                        proceedToInstallApk(verifiedApk);
                    }
                });
            }
        }, "tv-update-download");
        t.setDaemon(true);
        t.start();
    }

    private boolean downloadApkToFile(String url, File destFile, final int myGen, final boolean zh) {
        HttpURLConnection conn = null;
        InputStream in = null;
        OutputStream out = null;
        try {
            conn = openValidatedUpdateConnection(url, 10000, 20000);
            final long contentLength = conn.getContentLength();
            if (contentLength > MAX_APK_BYTES) {
                return false;
            }
            in = conn.getInputStream();
            out = new FileOutputStream(destFile);
            byte[] buf = new byte[8192];
            long total = 0L;
            int lastPercent = -1;
            long lastByteReport = 0L;
            int n;
            while ((n = in.read(buf)) != -1) {
                if (updateDownloadGen != myGen) {
                    return false;
                }
                total += n;
                if (total > MAX_APK_BYTES) {
                    return false;
                }
                out.write(buf, 0, n);

                if (contentLength > 0) {
                    final int pct = (int) Math.min(100L, (total * 100L) / contentLength);
                    if (pct != lastPercent) {
                        lastPercent = pct;
                        mainHandler.post(new Runnable() {
                            @Override
                            public void run() {
                                if (isActivityAlive() && updateDownloadGen == myGen && updateDownloading && updateStatusView != null) {
                                    updateStatusView.setText(zh
                                            ? ("正在下载... " + pct + "%")
                                            : ("Downloading... " + pct + "%"));
                                }
                            }
                        });
                    }
                } else if (total - lastByteReport >= 128 * 1024) {
                    lastByteReport = total;
                    final long kb = total / 1024L;
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            if (isActivityAlive() && updateDownloadGen == myGen && updateDownloading && updateStatusView != null) {
                                updateStatusView.setText(zh
                                        ? ("正在下载... " + kb + " KB")
                                        : ("Downloading... " + kb + " KB"));
                            }
                        }
                    });
                }
            }
            out.flush();
            if (total < MIN_APK_BYTES) {
                return false;
            }
            if (contentLength > 0 && total != contentLength) {
                return false;
            }
            return true;
        } catch (Exception ignored) {
            return false;
        } finally {
            if (out != null) {
                try {
                    out.close();
                } catch (IOException ignored) {}
            }
            if (in != null) {
                try {
                    in.close();
                } catch (IOException ignored) {}
            }
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Exception ignored) {}
            }
        }
    }

    private void proceedToInstallApk(File apkFile) {
        if (apkFile == null || !apkFile.isFile()) {
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {
            boolean zh = isZhLocale();
            pendingInstallApkFile = apkFile;
            awaitingUnknownSourcesResult = true;
            updateStatusView.setText(zh
                    ? "请先允许此应用安装未知来源应用，授权后将自动继续。"
                    : "Please allow installing unknown apps to continue.");
            try {
                Intent settingsIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName())
                );
                startActivityForResult(settingsIntent, REQ_UNKNOWN_APP_SOURCES);
            } catch (ActivityNotFoundException e) {
                awaitingUnknownSourcesResult = false;
                pendingInstallApkFile = null;
                updateStatusView.setText(zh
                        ? "无法打开安装权限设置，请在系统设置中允许安装。"
                        : "Unable to open install permission settings.");
            }
            return;
        }
        launchApkInstaller(apkFile);
    }

    private void handlePendingUnknownSourcesReturn() {
        if (!awaitingUnknownSourcesResult) {
            return;
        }
        File apkFile = pendingInstallApkFile;
        awaitingUnknownSourcesResult = false;
        pendingInstallApkFile = null;
        if (apkFile == null || !apkFile.isFile()) {
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && getPackageManager().canRequestPackageInstalls()) {
            launchApkInstaller(apkFile);
        } else {
            boolean zh = isZhLocale();
            if (updateStatusView != null) {
                updateStatusView.setText(zh
                        ? "未获得安装权限，请重试。"
                        : "Install permission not granted. Please retry.");
            }
            if (updateNowButton != null) {
                updateNowButton.requestFocus();
            }
        }
    }

    private void launchApkInstaller(File apkFile) {
        boolean zh = isZhLocale();
        try {
            Intent installIntent = new Intent(Intent.ACTION_VIEW);
            Uri uri;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                uri = ApkUpdateProvider.UPDATE_URI;
                installIntent.setFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            } else {
                uri = Uri.fromFile(apkFile);
                installIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            }
            installIntent.setDataAndType(uri, "application/vnd.android.package-archive");
            startActivity(installIntent);
            pendingInstallApkFile = null;
        } catch (Exception e) {
            if (updateStatusView != null) {
                updateStatusView.setText(zh
                        ? "无法启动系统安装器，请前往浏览器下载安装。"
                        : "Unable to launch package installer.");
            }
        }
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP,
                value,
                getResources().getDisplayMetrics()
        ));
    }
}
