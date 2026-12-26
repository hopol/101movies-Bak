package cc.movies101.tv;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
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

import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

public class MainActivity extends Activity {

    private static final String HOME_URL = "https://101movies.cc/";
    private static final String BACKUP_URL = "https://101go.pages.dev/";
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

    private FrameLayout rootLayout;
    private WebView webView;
    private FrameLayout fullscreenContainer;
    private LinearLayout errorOverlay;
    private TextView errorDetailView;
    private Button retryButton;

    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private boolean pageLoadFailed = false;
    private String lastAttemptedUrl = HOME_URL;
    private long lastBackPressMs = 0L;
    private OnBackInvokedCallback backInvokedCallback;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        Window window = getWindow();
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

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

        FrameLayout.LayoutParams matchParent = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        );
        rootLayout.addView(webView, matchParent);
        rootLayout.addView(fullscreenContainer, matchParent);
        rootLayout.addView(errorOverlay, matchParent);
        setContentView(rootLayout);

        applyImmersiveMode();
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
                if (errorOverlay.getVisibility() != View.VISIBLE && customView == null && webView != null) {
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

    private void setErrorOverlayVisible(boolean visible) {
        if (errorOverlay != null) {
            errorOverlay.setVisibility(visible ? View.VISIBLE : View.GONE);
        }
        if (webView != null) {
            if (visible) {
                webView.setVisibility(View.INVISIBLE);
                webView.setFocusable(false);
                webView.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
            } else {
                webView.setVisibility(customView == null ? View.VISIBLE : View.INVISIBLE);
                webView.setFocusable(true);
                webView.setDescendantFocusability(ViewGroup.FOCUS_AFTER_DESCENDANTS);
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
                retryButton.requestFocus();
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
        if (webView == null || errorOverlay.getVisibility() == View.VISIBLE || customView != null) {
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
        if (webView != null) {
            webView.onResume();
            webView.resumeTimers();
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
                        "document.querySelectorAll('video').forEach(function(v){try{v.pause();}catch(e){}})",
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

    private boolean isZhLocale() {
        return Locale.getDefault().getLanguage().startsWith("zh");
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP,
                value,
                getResources().getDisplayMetrics()
        ));
    }
}
