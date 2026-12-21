package com.clarvy.android.ui;

import android.app.DownloadManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import com.clarvy.android.model.HumanCopy;
import com.clarvy.android.model.Models;
import com.clarvy.android.net.ClarvyApiClient;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;

/**
 * Embedded WebView Workbench screen with native web-session cookie bridging,
 * friendly error mapping, off-main-thread cookie flush, and seamless theme sync.
 */
public final class WorkbenchScreen extends FrameLayout {

    public interface FileChooserHandler {
        boolean onShowFileChooser(
                ValueCallback<Uri[]> callback,
                WebChromeClient.FileChooserParams params);
    }

    private static final String[] ROUTE_LABELS = new String[] {
            "媒体工坊", "站点托管", "完整看板", "专家技能", "自动化", "完整工作台"
    };
    private static final String[] ROUTE_PATHS = new String[] {
            "/studio", "/sites", "/board", "/experts", "/automations", "/"
    };

    private static final ExecutorService COOKIE_IO_EXECUTOR = Executors.newSingleThreadExecutor(new ThreadFactory() {
        @Override
        public Thread newThread(Runnable r) {
            Thread t = new Thread(r, "clarvy-cookie-io");
            t.setDaemon(true);
            return t;
        }
    });

    private final ClarvyApiClient api;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private ThemePalette palette;
    private FileChooserHandler fileChooserHandler;

    private String currentRoute = "/studio";
    private String currentLoadedUrl = "";
    private String lastErrorDiag = "";
    private boolean sessionBridged = false;
    private String bridgedBaseUrl = "";
    private boolean hasLoadedOnce = false;
    private boolean pageLoaded = false;
    private boolean destroyed = false;
    private int loadToken = 0;

    private LinearLayout rootColumn;
    private LinearLayout toolbarRow;
    private View toolbarDivider;
    private HorizontalScrollView routesScroll;
    private LinearLayout routesContainer;
    private final List<TextView> routeButtons = new ArrayList<TextView>();
    private TextView backBtn;
    private TextView refreshBtn;
    private TextView externalBtn;
    private ProgressBar progressBar;

    private FrameLayout webContainer;
    private WebView webView;

    private LinearLayout authOverlay;
    private ProgressBar authSpinner;
    private TextView authOverlayText;

    private LinearLayout errorOverlay;
    private LinearLayout errorCard;
    private TextView errorTitleTv;
    private TextView errorDetailTv;
    private TextView retryBtn;
    private TextView errorExternalBtn;

    public WorkbenchScreen(Context ctx, ClarvyApiClient api, ThemePalette palette) {
        super(ctx);
        this.api = api;
        this.palette = palette;

        buildLayout();
        configureWebView();
        applyTheme(palette);
    }

    public void setFileChooserHandler(FileChooserHandler handler) {
        this.fileChooserHandler = handler;
    }

    private void buildLayout() {
        Context ctx = getContext();
        rootColumn = new LinearLayout(ctx);
        rootColumn.setOrientation(LinearLayout.VERTICAL);
        addView(rootColumn, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        // Top compact toolbar
        toolbarRow = new LinearLayout(ctx);
        toolbarRow.setOrientation(LinearLayout.HORIZONTAL);
        toolbarRow.setGravity(Gravity.CENTER_VERTICAL);
        toolbarRow.setPadding(dp(10), dp(8), dp(8), dp(8));
        rootColumn.addView(toolbarRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        routesScroll = new HorizontalScrollView(ctx);
        routesScroll.setHorizontalScrollBarEnabled(false);
        routesContainer = new LinearLayout(ctx);
        routesContainer.setOrientation(LinearLayout.HORIZONTAL);
        routesContainer.setGravity(Gravity.CENTER_VERTICAL);
        routesScroll.addView(routesContainer);
        toolbarRow.addView(routesScroll, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        for (int i = 0; i < ROUTE_LABELS.length; i++) {
            final String path = ROUTE_PATHS[i];
            TextView pill = new TextView(ctx);
            pill.setText(ROUTE_LABELS[i]);
            pill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            pill.setGravity(Gravity.CENTER);
            pill.setSingleLine(true);
            pill.setPadding(dp(11), dp(7), dp(11), dp(7));
            pill.setMinHeight(dp(34));
            pill.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    openRoute(path);
                }
            });
            LinearLayout.LayoutParams pillLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            pillLp.rightMargin = dp(6);
            routesContainer.addView(pill, pillLp);
            routeButtons.add(pill);
        }

        // Toolbar right icon actions
        backBtn = createToolbarActionButton("\u2190", "后退");
        backBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                handleBack();
            }
        });
        LinearLayout.LayoutParams btnLp1 = new LinearLayout.LayoutParams(dp(34), dp(34));
        btnLp1.leftMargin = dp(4);
        toolbarRow.addView(backBtn, btnLp1);

        refreshBtn = createToolbarActionButton("\u21BB", "刷新");
        refreshBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                reloadWithAuth();
            }
        });
        LinearLayout.LayoutParams btnLp2 = new LinearLayout.LayoutParams(dp(34), dp(34));
        btnLp2.leftMargin = dp(4);
        toolbarRow.addView(refreshBtn, btnLp2);

        externalBtn = createToolbarActionButton("\u2197", "外部浏览器打开");
        externalBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                openInExternalBrowser();
            }
        });
        LinearLayout.LayoutParams btnLp3 = new LinearLayout.LayoutParams(dp(34), dp(34));
        btnLp3.leftMargin = dp(4);
        toolbarRow.addView(externalBtn, btnLp3);

        toolbarDivider = new View(ctx);
        rootColumn.addView(toolbarDivider, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 1));

        // Slim loading progress bar
        progressBar = new ProgressBar(ctx, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setProgress(0);
        progressBar.setVisibility(View.GONE);
        rootColumn.addView(progressBar, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, dp(2.5f)));

        // WebView + overlays container
        webContainer = new FrameLayout(ctx);
        rootColumn.addView(webContainer, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f));

        webView = new WebView(ctx);
        webContainer.addView(webView, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        // Loading overlay
        authOverlay = new LinearLayout(ctx);
        authOverlay.setOrientation(LinearLayout.VERTICAL);
        authOverlay.setGravity(Gravity.CENTER);
        authOverlay.setVisibility(View.GONE);
        authOverlay.setClickable(true);
        webContainer.addView(authOverlay, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        authSpinner = new ProgressBar(ctx);
        authOverlay.addView(authSpinner, new LinearLayout.LayoutParams(dp(32), dp(32)));

        authOverlayText = new TextView(ctx);
        authOverlayText.setText("正在打开工作台\u2026");
        authOverlayText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        LinearLayout.LayoutParams aoLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        aoLp.topMargin = dp(12);
        authOverlay.addView(authOverlayText, aoLp);

        // Friendly error overlay (no raw URL or Chromium error code exposed)
        errorOverlay = new LinearLayout(ctx);
        errorOverlay.setOrientation(LinearLayout.VERTICAL);
        errorOverlay.setGravity(Gravity.CENTER);
        errorOverlay.setPadding(dp(24), dp(24), dp(24), dp(24));
        errorOverlay.setVisibility(View.GONE);
        errorOverlay.setClickable(true);
        webContainer.addView(errorOverlay, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        errorCard = new LinearLayout(ctx);
        errorCard.setOrientation(LinearLayout.VERTICAL);
        errorCard.setGravity(Gravity.CENTER_HORIZONTAL);
        errorCard.setPadding(dp(22), dp(24), dp(22), dp(22));
        errorOverlay.addView(errorCard, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        errorTitleTv = new TextView(ctx);
        errorTitleTv.setText("工作台页面暂时无法打开");
        errorTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        errorTitleTv.setTypeface(Typeface.DEFAULT_BOLD);
        errorTitleTv.setLongClickable(true);
        errorTitleTv.setOnLongClickListener(new OnLongClickListener() {
            @Override
            public boolean onLongClick(View v) {
                ThemePalette.hapticConfirm(v);
                copyDiagnosticsToClipboard();
                return true;
            }
        });
        errorCard.addView(errorTitleTv);

        errorDetailTv = new TextView(ctx);
        errorDetailTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        errorDetailTv.setGravity(Gravity.CENTER);
        errorDetailTv.setLineSpacing(0f, 1.45f);
        LinearLayout.LayoutParams edLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        edLp.topMargin = dp(8);
        errorCard.addView(errorDetailTv, edLp);

        LinearLayout errActions = new LinearLayout(ctx);
        errActions.setOrientation(LinearLayout.HORIZONTAL);
        errActions.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams eaLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        eaLp.topMargin = dp(18);
        errorCard.addView(errActions, eaLp);

        retryBtn = new TextView(ctx);
        retryBtn.setText("重新加载");
        retryBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        retryBtn.setTypeface(Typeface.DEFAULT_BOLD);
        retryBtn.setGravity(Gravity.CENTER);
        retryBtn.setPadding(dp(20), dp(10), dp(20), dp(10));
        retryBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                reloadWithAuth();
            }
        });
        errActions.addView(retryBtn, new LinearLayout.LayoutParams(0, dp(42), 1f));

        errorExternalBtn = new TextView(ctx);
        errorExternalBtn.setText("在浏览器打开");
        errorExternalBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        errorExternalBtn.setGravity(Gravity.CENTER);
        errorExternalBtn.setPadding(dp(16), dp(10), dp(16), dp(10));
        errorExternalBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                openInExternalBrowser();
            }
        });
        LinearLayout.LayoutParams eeLp = new LinearLayout.LayoutParams(0, dp(42), 1f);
        eeLp.leftMargin = dp(10);
        errActions.addView(errorExternalBtn, eeLp);
    }

    private TextView createToolbarActionButton(String glyph, String desc) {
        TextView tv = new TextView(getContext());
        tv.setText(glyph);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f);
        tv.setGravity(Gravity.CENTER);
        tv.setContentDescription(desc);
        return tv;
    }

    private void configureWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setSupportZoom(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        updateMixedContentPolicy();
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        if (Build.VERSION.SDK_INT >= 33) {
            settings.setAlgorithmicDarkeningAllowed(palette != null && palette.dark);
        }

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(webView, false);

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(
                    String url,
                    String userAgent,
                    String contentDisposition,
                    String mimetype,
                    long contentLength) {
                handleDownload(url, userAgent, contentDisposition, mimetype);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (destroyed) {
                    return;
                }
                if (newProgress >= 100) {
                    progressBar.setProgress(100);
                    progressBar.setVisibility(View.GONE);
                } else {
                    if (progressBar.getVisibility() != View.VISIBLE) {
                        progressBar.setVisibility(View.VISIBLE);
                    }
                    progressBar.setProgress(Math.max(newProgress, 8));
                }
            }

            @Override
            public boolean onShowFileChooser(
                    WebView view,
                    ValueCallback<Uri[]> filePathCallback,
                    FileChooserParams fileChooserParams) {
                if (filePathCallback == null) {
                    return false;
                }
                if (destroyed) {
                    cancelFileChooserCallback(filePathCallback);
                    return true;
                }
                FileChooserHandler handler = fileChooserHandler;
                if (handler != null) {
                    try {
                        if (handler.onShowFileChooser(filePathCallback, fileChooserParams)) {
                            return true;
                        }
                    } catch (Exception ignored) {
                        // Fall through to cancel callback to prevent WebView deadlock
                    }
                }
                cancelFileChooserCallback(filePathCallback);
                return true;
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (request == null || request.getUrl() == null) {
                    return true;
                }
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                if (scheme == null || scheme.trim().isEmpty()) {
                    return true;
                }
                if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
                    if (isSameHostWithBaseUrl(uri)) {
                        return false;
                    }
                    if (request.isForMainFrame() || request.hasGesture()) {
                        openExternalUri(uri, "无法打开外部链接");
                    }
                    return true;
                }
                if ("mailto".equalsIgnoreCase(scheme) || "tel".equalsIgnoreCase(scheme)) {
                    openExternalUri(uri, "未找到可处理该操作的应用");
                    return true;
                }
                // Block file://, javascript:, content://, data:, intent:// and other schemes
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                if (destroyed) {
                    return;
                }
                pageLoaded = false;
                if (url != null && !url.isEmpty() && !"about:blank".equals(url)) {
                    currentLoadedUrl = url;
                    syncRouteFromUrl(url);
                }
                errorOverlay.setVisibility(View.GONE);
                progressBar.setVisibility(View.VISIBLE);
                updateBackButtonState();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (destroyed) {
                    return;
                }
                if (url != null && !url.isEmpty() && !"about:blank".equals(url)) {
                    currentLoadedUrl = url;
                    syncRouteFromUrl(url);
                    pageLoaded = true;
                    syncThemeToWebPage(palette != null && palette.dark);
                }
                progressBar.setVisibility(View.GONE);
                updateBackButtonState();
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (destroyed) {
                    return;
                }
                if (request != null && request.isForMainFrame()) {
                    int code = error != null ? error.getErrorCode() : 0;
                    String rawDesc = (error != null && error.getDescription() != null)
                            ? error.getDescription().toString()
                            : "";
                    String failedUrl = request.getUrl() != null ? request.getUrl().toString() : currentLoadedUrl;
                    String friendly = mapWebErrorToChinese(code, rawDesc);
                    lastErrorDiag = "服务：" + HumanCopy.serverDisplayName(api != null ? api.getBaseUrl() : "")
                            + "\n路径：" + currentRoute
                            + "\n地址：" + (failedUrl != null ? failedUrl : "")
                            + "\n错误码：" + code
                            + (rawDesc.isEmpty() ? "" : ("\n详情：" + rawDesc));
                    showErrorState(friendly);
                }
            }
        });
    }

    @Override
    protected void onAttachedToWindow() {
        super.onAttachedToWindow();
        if (getVisibility() == View.VISIBLE && !hasLoadedOnce && !destroyed) {
            reloadWithAuth();
        }
    }

    @Override
    protected void onVisibilityChanged(View changedView, int visibility) {
        super.onVisibilityChanged(changedView, visibility);
        if (visibility == View.VISIBLE && !hasLoadedOnce && !destroyed) {
            reloadWithAuth();
        }
    }

    public void applyTheme(ThemePalette palette) {
        if (palette == null) {
            return;
        }
        this.palette = palette;
        setBackgroundColor(palette.bg);
        toolbarRow.setBackgroundColor(palette.surface);
        toolbarDivider.setBackgroundColor(palette.border);
        webContainer.setBackgroundColor(palette.bg);
        if (webView != null) {
            webView.setBackgroundColor(palette.bg);
            if (Build.VERSION.SDK_INT >= 33) {
                try {
                    webView.getSettings().setAlgorithmicDarkeningAllowed(palette.dark);
                } catch (Exception ignored) {
                }
            }
            if (pageLoaded && !destroyed) {
                syncThemeToWebPage(palette.dark);
            }
        }

        progressBar.setProgressTintList(ColorStateList.valueOf(palette.accent));
        progressBar.setProgressBackgroundTintList(ColorStateList.valueOf(palette.border));

        updateRoutePillStyles();
        styleToolbarButton(backBtn);
        styleToolbarButton(refreshBtn);
        styleToolbarButton(externalBtn);
        updateBackButtonState();

        authOverlay.setBackgroundColor(palette.bg);
        authSpinner.setIndeterminateTintList(ColorStateList.valueOf(palette.accent));
        authOverlayText.setTextColor(palette.muted);

        errorOverlay.setBackgroundColor(palette.bg);
        errorCard.setBackground(ThemePalette.rounded(palette.surface, palette.border, 1, dp(16)));
        errorCard.setElevation(palette.dark ? 0f : dp(2));
        errorTitleTv.setTextColor(palette.fg);
        errorDetailTv.setTextColor(palette.muted);
        retryBtn.setTextColor(palette.primaryFg);
        retryBtn.setBackground(ThemePalette.rippleRounded(
                palette.primary, 0, 0, dp(10), palette.accentSoft));
        errorExternalBtn.setTextColor(palette.fg);
        errorExternalBtn.setBackground(ThemePalette.rippleRounded(
                palette.surface, palette.borderStrong, 1, dp(10), palette.accentSoft));
    }

    private void syncThemeToWebPage(boolean dark) {
        if (destroyed || webView == null) {
            return;
        }
        final String mode = dark ? "dark" : "light";
        final String js = "(function(){try{"
                + "var d=document.documentElement;"
                + "if(d){"
                + "d.classList.toggle('dark'," + dark + ");"
                + "d.setAttribute('data-theme','" + mode + "');"
                + "d.style.colorScheme='" + mode + "';"
                + "}"
                + "window.dispatchEvent(new CustomEvent('clarvy-theme-change',{detail:{theme:'" + mode + "'}}));"
                + "}catch(e){}})();";
        try {
            webView.evaluateJavascript(js, null);
        } catch (Exception ignored) {
            // Safe fallback if WebView is transitioning
        }
    }

    private void styleToolbarButton(TextView btn) {
        btn.setTextColor(palette.fg);
        btn.setBackground(ThemePalette.rippleRounded(
                palette.bg, palette.border, 1, dp(8), palette.accentSoft));
    }

    private void updateRoutePillStyles() {
        for (int i = 0; i < routeButtons.size(); i++) {
            TextView pill = routeButtons.get(i);
            boolean active = ROUTE_PATHS[i].equals(currentRoute);
            pill.setTextColor(active ? palette.accent : palette.muted);
            pill.setTypeface(active ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
            pill.setBackground(ThemePalette.rippleRounded(
                    active ? palette.accentSoft : palette.bg,
                    active ? palette.accent : palette.border,
                    1,
                    dp(999),
                    palette.accentSoft));
        }
    }

    private void updateBackButtonState() {
        boolean canBack = !destroyed && webView != null && webView.canGoBack();
        backBtn.setEnabled(canBack);
        backBtn.setAlpha(canBack ? 1f : 0.35f);
    }

    public void openRoute(String relativePath) {
        if (destroyed || webView == null) {
            return;
        }
        String normalized = normalizeRoute(relativePath);
        currentRoute = normalized;
        updateRoutePillStyles();
        bridgeAndLoad(normalized, false);
    }

    public boolean handleBack() {
        if (!destroyed && webView != null && webView.canGoBack()) {
            webView.goBack();
            updateBackButtonState();
            return true;
        }
        return false;
    }

    public void reloadWithAuth() {
        if (destroyed || webView == null) {
            return;
        }
        bridgeAndLoad(currentRoute, true);
    }

    public void destroyWebView() {
        destroyed = true;
        pageLoaded = false;
        fileChooserHandler = null;
        loadToken++;
        if (webView != null) {
            try {
                webView.stopLoading();
                webView.loadUrl("about:blank");
                ViewGroup parent = (ViewGroup) webView.getParent();
                if (parent != null) {
                    parent.removeView(webView);
                }
                webView.removeAllViews();
                webView.destroy();
            } catch (Exception ignored) {
                // Safe teardown
            }
            webView = null;
        }
    }

    private void bridgeAndLoad(String route, boolean forceBridge) {
        if (destroyed || webView == null) {
            return;
        }
        hasLoadedOnce = true;
        updateMixedContentPolicy();
        final String baseUrl = api.getBaseUrl();
        final String targetUrl = buildTargetUrl(baseUrl, route);
        Uri targetUri = Uri.parse(targetUrl);
        if (!isHttpOrHttpsUri(targetUri)) {
            return;
        }
        if (!isSameHostWithBaseUrl(targetUri)) {
            openExternalUri(targetUri, "无法打开外部浏览器");
            return;
        }
        currentLoadedUrl = targetUrl;
        errorOverlay.setVisibility(View.GONE);

        boolean needBridge = forceBridge || !sessionBridged || !baseUrl.equals(bridgedBaseUrl);
        if (!needBridge) {
            webView.loadUrl(targetUrl);
            return;
        }

        final int token = ++loadToken;
        authOverlay.setVisibility(View.VISIBLE);
        progressBar.setVisibility(View.VISIBLE);
        progressBar.setProgress(15);

        api.createWebSession(new ClarvyApiClient.Callback<Models.WebSessionCookies>() {
            @Override
            public void onSuccess(final Models.WebSessionCookies data) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        if (destroyed || webView == null || token != loadToken) {
                            return;
                        }
                        injectCookies(baseUrl, data);
                        sessionBridged = true;
                        bridgedBaseUrl = baseUrl;
                        authOverlay.setVisibility(View.GONE);
                        webView.loadUrl(targetUrl);
                    }
                });
            }

            @Override
            public void onError(int statusCode, String code, String message) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        if (destroyed || webView == null || token != loadToken) {
                            return;
                        }
                        // Graceful degradation: load target page even if web-session bridge failed
                        authOverlay.setVisibility(View.GONE);
                        webView.loadUrl(targetUrl);
                    }
                });
            }
        });
    }

    private void injectCookies(String baseUrl, Models.WebSessionCookies data) {
        if (data == null || data.setCookies == null || data.setCookies.isEmpty()) {
            return;
        }
        try {
            final CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            if (webView != null) {
                cm.setAcceptThirdPartyCookies(webView, false);
            }
            for (int i = 0; i < data.setCookies.size(); i++) {
                String cookie = data.setCookies.get(i);
                if (cookie != null && !cookie.trim().isEmpty()) {
                    cm.setCookie(baseUrl, cookie);
                }
            }
            // Offload synchronous disk IO flush to background thread
            COOKIE_IO_EXECUTOR.execute(new Runnable() {
                @Override
                public void run() {
                    try {
                        cm.flush();
                    } catch (Exception ignored) {
                    }
                }
            });
        } catch (Exception ignored) {
            // Do not crash on CookieManager platform quirks
        }
    }

    private String mapWebErrorToChinese(int errorCode, String rawDesc) {
        if (errorCode == WebViewClient.ERROR_HOST_LOOKUP
                || errorCode == WebViewClient.ERROR_CONNECT
                || errorCode == WebViewClient.ERROR_IO
                || errorCode == WebViewClient.ERROR_PROXY_AUTHENTICATION) {
            return "当前网络不可用，请检查网络连接后重试。";
        }
        if (errorCode == WebViewClient.ERROR_TIMEOUT) {
            return "页面加载超时，请稍后重试。";
        }
        if (errorCode == WebViewClient.ERROR_FAILED_SSL_HANDSHAKE
                || errorCode == WebViewClient.ERROR_AUTHENTICATION) {
            return "安全连接校验失败，请检查系统时间或网络环境。";
        }
        if (errorCode == WebViewClient.ERROR_REDIRECT_LOOP) {
            return "页面跳转异常，请稍后重试。";
        }
        if (errorCode == WebViewClient.ERROR_FILE_NOT_FOUND
                || errorCode == WebViewClient.ERROR_BAD_URL) {
            return "页面暂时无法访问，请稍后重试。";
        }
        if (rawDesc != null) {
            String lower = rawDesc.toLowerCase();
            if (lower.contains("timeout") || lower.contains("timed_out")) {
                return "页面加载超时，请稍后重试。";
            }
            if (lower.contains("disconnected") || lower.contains("name_not_resolved")
                    || lower.contains("refused") || lower.contains("network")) {
                return "当前网络不可用，请检查网络连接后重试。";
            }
            if (lower.contains("ssl") || lower.contains("cert")) {
                return "安全连接校验失败，请检查系统时间或网络环境。";
            }
        }
        return "工作台暂时无法加载，请检查网络后重试。";
    }

    private void showErrorState(String friendlyDetail) {
        authOverlay.setVisibility(View.GONE);
        progressBar.setVisibility(View.GONE);
        errorDetailTv.setText(friendlyDetail != null && !friendlyDetail.trim().isEmpty()
                ? friendlyDetail
                : "当前网络不可用，请检查网络连接后重试。");
        errorOverlay.setVisibility(View.VISIBLE);
    }

    private void copyDiagnosticsToClipboard() {
        String text = (lastErrorDiag != null && !lastErrorDiag.isEmpty())
                ? lastErrorDiag
                : ("路径：" + currentRoute + "\n服务：" + HumanCopy.serverDisplayName(api != null ? api.getBaseUrl() : ""));
        try {
            ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
            if (clipboard != null) {
                clipboard.setPrimaryClip(ClipData.newPlainText("工作台排障信息", text));
                Toast.makeText(getContext(), "已复制排障信息", Toast.LENGTH_SHORT).show();
            }
        } catch (Exception ignored) {
        }
    }

    private void openInExternalBrowser() {
        String url = (currentLoadedUrl != null && !currentLoadedUrl.isEmpty())
                ? currentLoadedUrl
                : buildTargetUrl(api.getBaseUrl(), currentRoute);
        if (url == null || url.trim().isEmpty()) {
            Toast.makeText(getContext(), "无法打开外部浏览器", Toast.LENGTH_SHORT).show();
            return;
        }
        Uri uri = Uri.parse(url.trim());
        if (!isHttpOrHttpsUri(uri)) {
            Toast.makeText(getContext(), "无法打开外部浏览器", Toast.LENGTH_SHORT).show();
            return;
        }
        openExternalUri(uri, "无法打开外部浏览器");
    }

    private void openExternalUri(Uri uri, String errorToast) {
        if (uri == null) {
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
        } catch (Exception e) {
            if (errorToast != null && !errorToast.isEmpty()) {
                Toast.makeText(getContext(), errorToast, Toast.LENGTH_SHORT).show();
            }
        }
    }

    private void updateMixedContentPolicy() {
        if (webView == null) {
            return;
        }
        String baseUrl = api != null ? api.getBaseUrl() : "";
        String lower = baseUrl != null ? baseUrl.trim().toLowerCase(Locale.US) : "";
        boolean isPlainHttp = lower.startsWith("http://");
        webView.getSettings().setMixedContentMode(
                isPlainHttp
                        ? WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                        : WebSettings.MIXED_CONTENT_NEVER_ALLOW);
    }

    private void cancelFileChooserCallback(ValueCallback<Uri[]> callback) {
        if (callback == null) {
            return;
        }
        try {
            callback.onReceiveValue(null);
        } catch (Exception ignored) {
        }
    }

    private void handleDownload(String url, String userAgent, String contentDisposition, String mimetype) {
        if (destroyed) {
            return;
        }
        if (url == null || url.trim().isEmpty()) {
            Toast.makeText(getContext(), "无效的下载链接", Toast.LENGTH_SHORT).show();
            return;
        }
        String cleanUrl = url.trim();
        Uri uri;
        try {
            uri = Uri.parse(cleanUrl);
        } catch (Exception e) {
            Toast.makeText(getContext(), "无效的下载链接", Toast.LENGTH_SHORT).show();
            return;
        }
        if (!isHttpOrHttpsUri(uri)) {
            Toast.makeText(getContext(), "仅支持下载 HTTP/HTTPS 文件", Toast.LENGTH_SHORT).show();
            return;
        }

        DownloadManager dm;
        try {
            dm = (DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE);
        } catch (Exception e) {
            dm = null;
        }
        if (dm == null) {
            Toast.makeText(getContext(), "当前设备不支持系统下载", Toast.LENGTH_SHORT).show();
            return;
        }

        String fileName = sanitizeDownloadFileName(
                URLUtil.guessFileName(cleanUrl, contentDisposition, mimetype));
        String cookie = null;
        if (isSameOriginWithBaseUrl(uri)) {
            try {
                cookie = CookieManager.getInstance().getCookie(cleanUrl);
            } catch (Exception ignored) {
            }
        }

        boolean enqueued = false;
        if (Build.VERSION.SDK_INT >= 29) {
            try {
                DownloadManager.Request req = buildDownloadRequest(uri, fileName, userAgent, mimetype, cookie);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
                dm.enqueue(req);
                enqueued = true;
            } catch (Exception ignored) {
                // Fallback to app-specific external files directory below
            }
        }
        if (!enqueued) {
            try {
                DownloadManager.Request req = buildDownloadRequest(uri, fileName, userAgent, mimetype, cookie);
                req.setDestinationInExternalFilesDir(getContext(), Environment.DIRECTORY_DOWNLOADS, fileName);
                dm.enqueue(req);
                enqueued = true;
            } catch (Exception ignored) {
                // Fallback to default DownloadManager cache below
            }
        }
        if (!enqueued) {
            try {
                DownloadManager.Request req = buildDownloadRequest(uri, fileName, userAgent, mimetype, cookie);
                dm.enqueue(req);
                enqueued = true;
            } catch (Exception ignored) {
            }
        }

        if (enqueued) {
            Toast.makeText(getContext(), "已开始下载：" + fileName, Toast.LENGTH_SHORT).show();
        } else {
            Toast.makeText(getContext(), "下载启动失败，请稍后重试", Toast.LENGTH_SHORT).show();
        }
    }

    private DownloadManager.Request buildDownloadRequest(
            Uri uri,
            String fileName,
            String userAgent,
            String mimetype,
            String cookie) {
        DownloadManager.Request req = new DownloadManager.Request(uri);
        if (mimetype != null && !mimetype.trim().isEmpty()) {
            req.setMimeType(mimetype.trim());
        }
        if (userAgent != null && !userAgent.trim().isEmpty()) {
            req.addRequestHeader("User-Agent", userAgent.trim());
        }
        if (cookie != null && !cookie.trim().isEmpty()) {
            req.addRequestHeader("Cookie", cookie.trim());
        }
        req.setTitle(fileName);
        req.setDescription("正在下载文件");
        req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        return req;
    }

    private boolean isHttpOrHttpsUri(Uri uri) {
        if (uri == null) {
            return false;
        }
        String scheme = uri.getScheme();
        if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) {
            return false;
        }
        String host = uri.getHost();
        return host != null && !host.trim().isEmpty();
    }

    private boolean isSameHostWithBaseUrl(Uri uri) {
        if (!isHttpOrHttpsUri(uri) || api == null) {
            return false;
        }
        String baseUrl = api.getBaseUrl();
        if (baseUrl == null || baseUrl.trim().isEmpty()) {
            return false;
        }
        Uri baseUri = Uri.parse(baseUrl.trim());
        String baseHost = baseUri.getHost();
        String targetHost = uri.getHost();
        if (baseHost == null || baseHost.trim().isEmpty()
                || targetHost == null || targetHost.trim().isEmpty()) {
            return false;
        }
        return baseHost.trim().equalsIgnoreCase(targetHost.trim());
    }

    private boolean isSameOriginWithBaseUrl(Uri uri) {
        if (!isSameHostWithBaseUrl(uri) || api == null) {
            return false;
        }
        String baseUrl = api.getBaseUrl();
        Uri baseUri = Uri.parse(baseUrl.trim());
        String baseScheme = baseUri.getScheme();
        String targetScheme = uri.getScheme();
        if (baseScheme == null || targetScheme == null
                || !baseScheme.equalsIgnoreCase(targetScheme)) {
            return false;
        }
        return effectivePort(baseUri) == effectivePort(uri);
    }

    private static int effectivePort(Uri uri) {
        int port = uri.getPort();
        if (port > 0) {
            return port;
        }
        String scheme = uri.getScheme();
        if ("https".equalsIgnoreCase(scheme)) {
            return 443;
        }
        if ("http".equalsIgnoreCase(scheme)) {
            return 80;
        }
        return -1;
    }

    private static String sanitizeDownloadFileName(String raw) {
        if (raw == null) {
            return "download";
        }
        String s = raw.trim();
        if (s.isEmpty()) {
            return "download";
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '/' || c == '\\' || c == ':' || c == '*' || c == '?'
                    || c == '"' || c == '<' || c == '>' || c == '|' || c < 32) {
                sb.append('_');
            } else {
                sb.append(c);
            }
        }
        String cleaned = sb.toString().trim();
        while (cleaned.startsWith(".")) {
            cleaned = cleaned.substring(1).trim();
        }
        if (cleaned.isEmpty()) {
            return "download";
        }
        if (cleaned.length() > 120) {
            int dot = cleaned.lastIndexOf('.');
            if (dot > 0 && cleaned.length() - dot <= 16) {
                String ext = cleaned.substring(dot);
                cleaned = cleaned.substring(0, 120 - ext.length()) + ext;
            } else {
                cleaned = cleaned.substring(0, 120);
            }
        }
        return cleaned;
    }

    private void syncRouteFromUrl(String url) {
        String baseUrl = api.getBaseUrl();
        if (url == null || baseUrl == null || !url.startsWith(baseUrl)) {
            return;
        }
        String rel = url.substring(baseUrl.length());
        int qIdx = rel.indexOf('?');
        if (qIdx >= 0) {
            rel = rel.substring(0, qIdx);
        }
        int hIdx = rel.indexOf('#');
        if (hIdx >= 0) {
            rel = rel.substring(0, hIdx);
        }
        if (rel.isEmpty()) {
            rel = "/";
        }
        String matched = null;
        for (int i = 0; i < ROUTE_PATHS.length; i++) {
            String candidate = ROUTE_PATHS[i];
            if ("/".equals(candidate)) {
                if ("/".equals(rel)) {
                    matched = "/";
                    break;
                }
            } else if (rel.equals(candidate) || rel.startsWith(candidate + "/")) {
                matched = candidate;
                break;
            }
        }
        if (matched != null && !matched.equals(currentRoute)) {
            currentRoute = matched;
            updateRoutePillStyles();
        }
    }

    private String normalizeRoute(String raw) {
        if (raw == null || raw.trim().isEmpty()) {
            return "/";
        }
        String s = raw.trim();
        if (s.startsWith("http://") || s.startsWith("https://")) {
            return s;
        }
        return s.startsWith("/") ? s : ("/" + s);
    }

    private String buildTargetUrl(String baseUrl, String route) {
        if (route != null && (route.startsWith("http://") || route.startsWith("https://"))) {
            return route;
        }
        String cleanBase = baseUrl != null ? baseUrl.trim() : "";
        while (cleanBase.endsWith("/")) {
            cleanBase = cleanBase.substring(0, cleanBase.length() - 1);
        }
        String rel = normalizeRoute(route);
        return cleanBase + rel;
    }

    private void runOnUi(Runnable r) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            r.run();
        } else {
            mainHandler.post(r);
        }
    }

    private int dp(float v) {
        return ThemePalette.dp(getContext(), v);
    }
}
