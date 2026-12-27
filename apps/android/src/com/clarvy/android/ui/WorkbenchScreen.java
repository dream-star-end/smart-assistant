package com.clarvy.android.ui;

import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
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
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import com.clarvy.android.model.Models;
import com.clarvy.android.net.ClarvyApiClient;

import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Consumer-grade "探索" full-screen secondary page.
 * Default state: 3 curated native Explore cards (媒体工坊 / 专家与技能 / 网页版从简).
 * Web state: clean top bar + slim progress bar + full-screen WebView with full security baseline.
 */
public final class WorkbenchScreen extends FrameLayout {

    public interface FileChooserHandler {
        boolean onShowFileChooser(
                ValueCallback<Uri[]> callback,
                WebChromeClient.FileChooserParams params);
    }

    public interface Host {
        void onBack();
    }

    private static final String[] EXPLORE_TITLES = new String[] {
            "媒体工坊",
            "专家与技能",
            "网页版从简"
    };
    private static final String[] EXPLORE_SUBTITLES = new String[] {
            "AI 生图、视频剪辑与配音创作",
            "按场景挑选专属智能助手",
            "打开完整网页端，管理全部文件与项目"
    };
    private static final String[] EXPLORE_PATHS = new String[] {
            "/studio",
            "/experts",
            "/"
    };
    private static final int[] EXPLORE_ICONS = new int[] {
            VectorIconDrawable.ICON_STUDIO,
            VectorIconDrawable.ICON_EXPERTS,
            VectorIconDrawable.ICON_GLOBE
    };

    private final ExecutorService cookieIoExecutor = Executors.newSingleThreadExecutor(new ThreadFactory() {
        @Override
        public Thread newThread(Runnable r) {
            Thread t = new Thread(r, "clarvy-cookie-io");
            t.setDaemon(true);
            return t;
        }
    });

    private final ClarvyApiClient api;
    private final Host host;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private ThemePalette palette;
    private FileChooserHandler fileChooserHandler;

    private int topInsetPx = 0;
    private int bottomInsetPx = 0;

    private boolean inWebMode = false;
    private boolean openedFromExploreHome = false;
    private boolean pendingClearHistory = false;
    private boolean takeoverMode = false;
    private String takeoverHost = "";

    private String currentRoute = "/";
    private String currentTitle = "探索";
    private String currentLoadedUrl = "";
    private boolean sessionBridged = false;
    private String bridgedBaseUrl = "";
    private boolean pageLoaded = false;
    private boolean destroyed = false;
    private int loadToken = 0;

    // Mode 1: Explore Home views
    private LinearLayout exploreHomeRoot;
    private LinearLayout homeTopBarWrapper;
    private FrameLayout homeBackBtn;
    private ImageView homeBackIcon;
    private TextView homeTitleTv;
    private View homeTopDivider;
    private ScrollView exploreScroll;
    private LinearLayout exploreContent;
    private final LinearLayout[] cardViews = new LinearLayout[3];
    private final FrameLayout[] cardIconBadges = new FrameLayout[3];
    private final ImageView[] cardIcons = new ImageView[3];
    private final TextView[] cardTitleTvs = new TextView[3];
    private final TextView[] cardSubTvs = new TextView[3];
    private final ImageView[] cardChevrons = new ImageView[3];

    // Mode 2: WebView views
    private LinearLayout webModeRoot;
    private LinearLayout webTopBarWrapper;
    private FrameLayout webBackBtn;
    private ImageView webBackIcon;
    private TextView webTitleTv;
    private FrameLayout webRefreshBtn;
    private ImageView webRefreshIcon;
    private FrameLayout webExternalBtn;
    private ImageView webExternalIcon;
    private View webTopDivider;
    private ProgressBar progressBar;

    private FrameLayout webContainer;
    private WebView webView;

    private LinearLayout loadingOverlay;
    private ProgressBar loadingSpinner;
    private TextView loadingTextTv;

    private LinearLayout errorOverlay;
    private LinearLayout errorCard;
    private ImageView errorIcon;
    private TextView errorMsgTv;
    private TextView retryBtn;

    public WorkbenchScreen(Context ctx, ClarvyApiClient api, ThemePalette palette, Host host) {
        super(ctx);
        this.api = api;
        this.palette = palette;
        this.host = host;

        buildExploreHome();
        buildWebModeLayout();
        applyTheme(palette);
        showExploreHome();
    }

    // ==================== BUILD MODE 1: EXPLORE HOME ====================

    private void buildExploreHome() {
        Context ctx = getContext();
        exploreHomeRoot = new LinearLayout(ctx);
        exploreHomeRoot.setOrientation(LinearLayout.VERTICAL);
        addView(exploreHomeRoot, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        // 52dp top bar
        homeTopBarWrapper = new LinearLayout(ctx);
        homeTopBarWrapper.setOrientation(LinearLayout.VERTICAL);
        exploreHomeRoot.addView(homeTopBarWrapper, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        FrameLayout barRow = new FrameLayout(ctx);
        homeTopBarWrapper.addView(barRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, dp(52)));

        homeBackBtn = new FrameLayout(ctx);
        homeBackBtn.setContentDescription("返回");
        homeBackBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (host != null) {
                    host.onBack();
                }
            }
        });
        FrameLayout.LayoutParams backLp = new FrameLayout.LayoutParams(dp(44), dp(44));
        backLp.gravity = Gravity.START | Gravity.CENTER_VERTICAL;
        backLp.leftMargin = dp(6);
        barRow.addView(homeBackBtn, backLp);

        homeBackIcon = new ImageView(ctx);
        homeBackIcon.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        FrameLayout.LayoutParams backIcLp = new FrameLayout.LayoutParams(dp(22), dp(22));
        backIcLp.gravity = Gravity.CENTER;
        homeBackBtn.addView(homeBackIcon, backIcLp);

        homeTitleTv = new TextView(ctx);
        homeTitleTv.setText("探索");
        homeTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        homeTitleTv.setTypeface(Typeface.DEFAULT_BOLD);
        homeTitleTv.setSingleLine(true);
        homeTitleTv.setGravity(Gravity.CENTER);
        FrameLayout.LayoutParams titleLp = new FrameLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        titleLp.gravity = Gravity.CENTER;
        barRow.addView(homeTitleTv, titleLp);

        homeTopDivider = new View(ctx);
        homeTopBarWrapper.addView(homeTopDivider, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, 1));

        // 3 curated cards list
        exploreScroll = new ScrollView(ctx);
        exploreScroll.setFillViewport(true);
        exploreScroll.setVerticalScrollBarEnabled(false);
        exploreHomeRoot.addView(exploreScroll, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, 0, 1f));

        exploreContent = new LinearLayout(ctx);
        exploreContent.setOrientation(LinearLayout.VERTICAL);
        exploreContent.setPadding(dp(16), dp(18), dp(16), dp(28));
        exploreScroll.addView(exploreContent, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        for (int i = 0; i < EXPLORE_TITLES.length; i++) {
            final String path = EXPLORE_PATHS[i];
            final String title = EXPLORE_TITLES[i];

            LinearLayout card = new LinearLayout(ctx);
            card.setOrientation(LinearLayout.HORIZONTAL);
            card.setGravity(Gravity.CENTER_VERTICAL);
            card.setPadding(dp(16), dp(18), dp(14), dp(18));
            card.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    openRouteInternal(path, title, true);
                }
            });
            LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            cardLp.bottomMargin = dp(12);
            exploreContent.addView(card, cardLp);
            cardViews[i] = card;

            FrameLayout iconBadge = new FrameLayout(ctx);
            LinearLayout.LayoutParams badgeLp = new LinearLayout.LayoutParams(dp(46), dp(46));
            badgeLp.rightMargin = dp(14);
            card.addView(iconBadge, badgeLp);
            cardIconBadges[i] = iconBadge;

            ImageView icon = new ImageView(ctx);
            icon.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
            FrameLayout.LayoutParams icLp = new FrameLayout.LayoutParams(dp(22), dp(22));
            icLp.gravity = Gravity.CENTER;
            iconBadge.addView(icon, icLp);
            cardIcons[i] = icon;

            LinearLayout textCol = new LinearLayout(ctx);
            textCol.setOrientation(LinearLayout.VERTICAL);
            card.addView(textCol, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

            TextView titleTv = new TextView(ctx);
            titleTv.setText(EXPLORE_TITLES[i]);
            titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
            titleTv.setTypeface(Typeface.DEFAULT_BOLD);
            titleTv.setSingleLine(true);
            titleTv.setEllipsize(TextUtils.TruncateAt.END);
            textCol.addView(titleTv);
            cardTitleTvs[i] = titleTv;

            TextView subTv = new TextView(ctx);
            subTv.setText(EXPLORE_SUBTITLES[i]);
            subTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            subTv.setLineSpacing(0f, 1.35f);
            LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            subLp.topMargin = dp(4);
            textCol.addView(subTv, subLp);
            cardSubTvs[i] = subTv;

            ImageView chevron = new ImageView(ctx);
            chevron.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
            LinearLayout.LayoutParams chLp = new LinearLayout.LayoutParams(dp(18), dp(18));
            chLp.leftMargin = dp(8);
            card.addView(chevron, chLp);
            cardChevrons[i] = chevron;
        }
    }

    // ==================== BUILD MODE 2: WEBVIEW ====================

    private void buildWebModeLayout() {
        Context ctx = getContext();
        webModeRoot = new LinearLayout(ctx);
        webModeRoot.setOrientation(LinearLayout.VERTICAL);
        webModeRoot.setVisibility(View.GONE);
        addView(webModeRoot, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        // 52dp minimal web top bar: ← | Title | Refresh + External
        webTopBarWrapper = new LinearLayout(ctx);
        webTopBarWrapper.setOrientation(LinearLayout.VERTICAL);
        webModeRoot.addView(webTopBarWrapper, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        LinearLayout barRow = new LinearLayout(ctx);
        barRow.setOrientation(LinearLayout.HORIZONTAL);
        barRow.setGravity(Gravity.CENTER_VERTICAL);
        barRow.setPadding(dp(6), 0, dp(6), 0);
        webTopBarWrapper.addView(barRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, dp(52)));

        webBackBtn = createTopBarIconButton("返回", new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (!handleBack() && host != null) {
                    host.onBack();
                }
            }
        });
        webBackIcon = (ImageView) webBackBtn.getChildAt(0);
        barRow.addView(webBackBtn, new LinearLayout.LayoutParams(dp(44), dp(44)));

        webTitleTv = new TextView(ctx);
        webTitleTv.setText("探索");
        webTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        webTitleTv.setTypeface(Typeface.DEFAULT_BOLD);
        webTitleTv.setSingleLine(true);
        webTitleTv.setEllipsize(TextUtils.TruncateAt.END);
        webTitleTv.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f);
        titleLp.leftMargin = dp(6);
        titleLp.rightMargin = dp(6);
        barRow.addView(webTitleTv, titleLp);

        webRefreshBtn = createTopBarIconButton("刷新", new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                reloadWithAuth();
            }
        });
        webRefreshIcon = (ImageView) webRefreshBtn.getChildAt(0);
        barRow.addView(webRefreshBtn, new LinearLayout.LayoutParams(dp(42), dp(42)));

        webExternalBtn = createTopBarIconButton("在浏览器打开", new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                openInExternalBrowser();
            }
        });
        webExternalIcon = (ImageView) webExternalBtn.getChildAt(0);
        barRow.addView(webExternalBtn, new LinearLayout.LayoutParams(dp(42), dp(42)));

        webTopDivider = new View(ctx);
        webTopBarWrapper.addView(webTopDivider, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, 1));

        // Slim loading progress bar
        progressBar = new ProgressBar(ctx, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setProgress(0);
        progressBar.setVisibility(View.GONE);
        webModeRoot.addView(progressBar, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, dp(2.5f)));

        // WebView + overlays container
        webContainer = new FrameLayout(ctx);
        webModeRoot.addView(webContainer, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, 0, 1f));

        // Clean loading overlay ("正在打开…")
        loadingOverlay = new LinearLayout(ctx);
        loadingOverlay.setOrientation(LinearLayout.VERTICAL);
        loadingOverlay.setGravity(Gravity.CENTER);
        loadingOverlay.setVisibility(View.GONE);
        loadingOverlay.setClickable(true);
        webContainer.addView(loadingOverlay, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        loadingSpinner = new ProgressBar(ctx);
        loadingOverlay.addView(loadingSpinner, new LinearLayout.LayoutParams(dp(30), dp(30)));

        loadingTextTv = new TextView(ctx);
        loadingTextTv.setText("正在打开…");
        loadingTextTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        LinearLayout.LayoutParams ltLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        ltLp.topMargin = dp(12);
        loadingOverlay.addView(loadingTextTv, ltLp);

        // Clean error overlay (zero raw URL/IP or error codes)
        errorOverlay = new LinearLayout(ctx);
        errorOverlay.setOrientation(LinearLayout.VERTICAL);
        errorOverlay.setGravity(Gravity.CENTER);
        errorOverlay.setPadding(dp(28), dp(24), dp(28), dp(24));
        errorOverlay.setVisibility(View.GONE);
        errorOverlay.setClickable(true);
        webContainer.addView(errorOverlay, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        errorCard = new LinearLayout(ctx);
        errorCard.setOrientation(LinearLayout.VERTICAL);
        errorCard.setGravity(Gravity.CENTER_HORIZONTAL);
        errorCard.setPadding(dp(24), dp(28), dp(24), dp(24));
        errorOverlay.addView(errorCard, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        errorIcon = new ImageView(ctx);
        errorIcon.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        errorCard.addView(errorIcon, new LinearLayout.LayoutParams(dp(36), dp(36)));

        errorMsgTv = new TextView(ctx);
        errorMsgTv.setText("页面加载失败，请检查网络后重试");
        errorMsgTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        errorMsgTv.setGravity(Gravity.CENTER);
        errorMsgTv.setLineSpacing(0f, 1.45f);
        LinearLayout.LayoutParams emLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        emLp.topMargin = dp(14);
        errorCard.addView(errorMsgTv, emLp);

        retryBtn = new TextView(ctx);
        retryBtn.setText("重试");
        retryBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        retryBtn.setTypeface(Typeface.DEFAULT_BOLD);
        retryBtn.setGravity(Gravity.CENTER);
        retryBtn.setPadding(dp(28), dp(10), dp(28), dp(10));
        retryBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                reloadWithAuth();
            }
        });
        LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, dp(42));
        rLp.topMargin = dp(20);
        errorCard.addView(retryBtn, rLp);
    }

    private FrameLayout createTopBarIconButton(String desc, OnClickListener listener) {
        Context ctx = getContext();
        FrameLayout btn = new FrameLayout(ctx);
        btn.setContentDescription(desc);
        btn.setOnClickListener(listener);

        ImageView icon = new ImageView(ctx);
        icon.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        FrameLayout.LayoutParams icLp = new FrameLayout.LayoutParams(dp(20), dp(20));
        icLp.gravity = Gravity.CENTER;
        btn.addView(icon, icLp);
        return btn;
    }

    private void ensureWebViewCreated() {
        if (destroyed || webView != null) {
            return;
        }
        webView = new WebView(getContext());
        if (palette != null) {
            webView.setBackgroundColor(palette.bg);
        }
        webContainer.addView(webView, 0, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
        configureWebView();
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
            try {
                settings.setAlgorithmicDarkeningAllowed(palette != null && palette.dark);
            } catch (Exception ignored) {
            }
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
                if (isEmbeddedDocument(uri.toString())) {
                    return false;
                }
                String scheme = uri.getScheme();
                if (scheme == null || scheme.trim().isEmpty()) {
                    return true;
                }
                if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
                    if (isSameHostWithBaseUrl(uri) || isTakeoverAllowedUri(uri)) {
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
                if (url != null && !url.isEmpty() && !isEmbeddedDocument(url)) {
                    currentLoadedUrl = url;
                }
                errorOverlay.setVisibility(View.GONE);
                progressBar.setVisibility(View.VISIBLE);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (destroyed) {
                    return;
                }
                if (url != null && !url.isEmpty() && !isEmbeddedDocument(url)) {
                    currentLoadedUrl = url;
                    pageLoaded = true;
                    if (pendingClearHistory && webView != null) {
                        webView.clearHistory();
                        pendingClearHistory = false;
                    }
                    syncThemeToWebPage(palette != null && palette.dark);
                }
                loadingOverlay.setVisibility(View.GONE);
                progressBar.setVisibility(View.GONE);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (destroyed) {
                    return;
                }
                if (request != null && request.isForMainFrame()) {
                    showErrorState();
                }
            }
        });
    }

    // ==================== PUBLIC CONTRACT METHODS ====================

    public void setFileChooserHandler(FileChooserHandler handler) {
        this.fileChooserHandler = handler;
    }

    public void applyTheme(ThemePalette palette) {
        if (palette == null) {
            return;
        }
        this.palette = palette;
        setBackgroundColor(palette.bg);

        // Explore Home styles
        exploreHomeRoot.setBackgroundColor(palette.bg);
        homeTopBarWrapper.setBackgroundColor(palette.surface);
        homeTopDivider.setBackgroundColor(palette.border);
        homeBackBtn.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(22), palette.accentSoft));
        homeBackIcon.setImageDrawable(new VectorIconDrawable(VectorIconDrawable.ICON_BACK, palette.fg, dp(1.9f)));
        homeTitleTv.setTextColor(palette.fg);
        exploreScroll.setBackgroundColor(palette.bg);

        int[] badgeBgs = new int[] { palette.accentSoft, palette.successSoft, palette.warningSoft };
        int[] badgeFgs = new int[] { palette.accent, palette.success, palette.warning };
        for (int i = 0; i < cardViews.length; i++) {
            cardViews[i].setBackground(ThemePalette.rippleRounded(
                    palette.surface, palette.border, 1, dp(16), palette.accentSoft));
            cardViews[i].setElevation(palette.dark ? 0f : dp(1.5f));
            cardIconBadges[i].setBackground(ThemePalette.circle(badgeBgs[i], 0, 0));
            cardIcons[i].setImageDrawable(new VectorIconDrawable(EXPLORE_ICONS[i], badgeFgs[i], dp(1.8f)));
            cardTitleTvs[i].setTextColor(palette.fg);
            cardSubTvs[i].setTextColor(palette.muted);
            cardChevrons[i].setImageDrawable(new VectorIconDrawable(
                    VectorIconDrawable.ICON_CHEVRON_RIGHT, palette.faint, dp(1.8f)));
        }

        // Web mode styles
        webModeRoot.setBackgroundColor(palette.bg);
        webTopBarWrapper.setBackgroundColor(palette.surface);
        webTopDivider.setBackgroundColor(palette.border);
        webBackBtn.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(22), palette.accentSoft));
        webBackIcon.setImageDrawable(new VectorIconDrawable(VectorIconDrawable.ICON_BACK, palette.fg, dp(1.9f)));
        webTitleTv.setTextColor(palette.fg);
        webRefreshBtn.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(21), palette.accentSoft));
        webRefreshIcon.setImageDrawable(new VectorIconDrawable(VectorIconDrawable.ICON_REFRESH, palette.fg, dp(1.8f)));
        webExternalBtn.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(21), palette.accentSoft));
        webExternalIcon.setImageDrawable(new VectorIconDrawable(VectorIconDrawable.ICON_EXTERNAL, palette.fg, dp(1.8f)));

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

        loadingOverlay.setBackgroundColor(palette.bg);
        loadingSpinner.setIndeterminateTintList(ColorStateList.valueOf(palette.accent));
        loadingTextTv.setTextColor(palette.muted);

        errorOverlay.setBackgroundColor(palette.bg);
        errorCard.setBackground(ThemePalette.rounded(palette.surface, palette.border, 1, dp(16)));
        errorCard.setElevation(palette.dark ? 0f : dp(1.5f));
        errorIcon.setImageDrawable(new VectorIconDrawable(VectorIconDrawable.ICON_ALERT, palette.faint, dp(1.8f)));
        errorMsgTv.setTextColor(palette.muted);
        retryBtn.setTextColor(palette.primaryFg);
        retryBtn.setBackground(ThemePalette.rippleRounded(
                palette.primary, 0, 0, dp(10), palette.accentSoft));
    }

    public void applyWindowInsets(int topInset, int bottomInset) {
        topInsetPx = Math.max(0, topInset);
        bottomInsetPx = Math.max(0, bottomInset);
        if (homeTopBarWrapper != null) {
            homeTopBarWrapper.setPadding(0, topInsetPx, 0, 0);
        }
        if (webTopBarWrapper != null) {
            webTopBarWrapper.setPadding(0, topInsetPx, 0, 0);
        }
        if (exploreContent != null) {
            exploreContent.setPadding(dp(16), dp(18), dp(16), dp(28) + bottomInsetPx);
        }
        if (webContainer != null) {
            webContainer.setPadding(0, 0, 0, bottomInsetPx);
        }
    }

    public void showExploreHome() {
        loadToken++;
        inWebMode = false;
        openedFromExploreHome = false;
        pendingClearHistory = false;
        if (webView != null && !destroyed) {
            try {
                webView.stopLoading();
                webView.onPause();
            } catch (Exception ignored) {
            }
        }
        loadingOverlay.setVisibility(View.GONE);
        errorOverlay.setVisibility(View.GONE);
        progressBar.setVisibility(View.GONE);
        webModeRoot.setVisibility(View.GONE);
        exploreHomeRoot.setVisibility(View.VISIBLE);
    }

    public void onHostPause() {
        if (webView != null && !destroyed) {
            try {
                webView.onPause();
            } catch (Exception ignored) {
            }
        }
    }

    public void onHostResume() {
        if (webView != null && !destroyed && inWebMode && getVisibility() == View.VISIBLE) {
            try {
                webView.onResume();
            } catch (Exception ignored) {
            }
        }
    }

    public void openRoute(String relativePath, String title) {
        takeoverMode = false;
        takeoverHost = "";
        openRouteInternal(relativePath, title, false);
    }

    /**
     * Opens a browser_handoff target URL directly inside the built-in SSO WebView so the user can
     * complete interactive login / 2FA / captcha verification safely inside the app.
     */
    public void openTakeoverUrl(String fullUrl, String title) {
        if (destroyed) {
            return;
        }
        String trimmed = fullUrl == null ? "" : fullUrl.trim();
        if (trimmed.isEmpty()) {
            openRoute("/", nonEmpty(title, "浏览器接管"));
            return;
        }
        if (trimmed.startsWith("/")) {
            takeoverMode = true;
            takeoverHost = "";
            openRouteInternal(trimmed, nonEmpty(title, "浏览器接管"), false);
            return;
        }
        Uri uri = Uri.parse(trimmed);
        if (!isHttpOrHttpsUri(uri)) {
            openRoute("/", nonEmpty(title, "浏览器接管"));
            return;
        }
        takeoverMode = true;
        takeoverHost = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.US) : "";
        currentRoute = trimmed;
        currentTitle = nonEmpty(title, "接管浏览器");
        openedFromExploreHome = false;
        inWebMode = true;
        pendingClearHistory = true;

        webTitleTv.setText(currentTitle);
        exploreHomeRoot.setVisibility(View.GONE);
        webModeRoot.setVisibility(View.VISIBLE);

        ensureWebViewCreated();
        if (webView != null) {
            if (isSameHostWithBaseUrl(uri)) {
                bridgeAndLoad(trimmed, false);
            } else {
                updateMixedContentPolicy();
                currentLoadedUrl = trimmed;
                errorOverlay.setVisibility(View.GONE);
                loadingOverlay.setVisibility(View.GONE);
                progressBar.setVisibility(View.VISIBLE);
                progressBar.setProgress(20);
                try {
                    webView.onResume();
                } catch (Exception ignored) {
                }
                webView.loadUrl(trimmed);
            }
        }
    }

    private boolean isTakeoverAllowedUri(Uri uri) {
        if (!takeoverMode || uri == null) {
            return false;
        }
        String scheme = uri.getScheme();
        return "http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme);
    }

    public boolean handleBack() {
        if (!inWebMode) {
            return false;
        }
        if (!destroyed && webView != null && webView.canGoBack()) {
            webView.goBack();
            return true;
        }
        if (openedFromExploreHome) {
            showExploreHome();
            return true;
        }
        return false;
    }

    public void reloadWithAuth() {
        if (destroyed) {
            return;
        }
        if (!inWebMode) {
            sessionBridged = false;
            bridgedBaseUrl = "";
            return;
        }
        ensureWebViewCreated();
        if (webView != null) {
            bridgeAndLoad(currentRoute, true);
        }
    }

    public void destroyWebView() {
        destroyed = true;
        pageLoaded = false;
        fileChooserHandler = null;
        loadToken++;
        mainHandler.removeCallbacksAndMessages(null);
        cookieIoExecutor.shutdownNow();
        if (webView != null) {
            try {
                webView.onPause();
                webView.stopLoading();
                webView.loadUrl("about:blank");
                ViewGroup parent = (ViewGroup) webView.getParent();
                if (parent != null) {
                    parent.removeView(webView);
                }
                webView.removeAllViews();
                webView.destroy();
            } catch (Exception ignored) {
            }
            webView = null;
        }
    }

    // ==================== INTERNAL WEB NAVIGATION & COOKIE BRIDGE ====================

    private void openRouteInternal(String relativePath, String title, boolean fromExploreHome) {
        if (destroyed) {
            return;
        }
        String normalized = normalizeRoute(relativePath);
        currentRoute = normalized;
        currentTitle = nonEmpty(title, inferTitleForRoute(normalized));
        openedFromExploreHome = fromExploreHome;
        inWebMode = true;
        pendingClearHistory = true;

        webTitleTv.setText(currentTitle);
        exploreHomeRoot.setVisibility(View.GONE);
        webModeRoot.setVisibility(View.VISIBLE);

        ensureWebViewCreated();
        if (webView != null) {
            bridgeAndLoad(normalized, false);
        }
    }

    private void bridgeAndLoad(String route, boolean forceBridge) {
        if (destroyed || webView == null || api == null) {
            return;
        }
        updateMixedContentPolicy();
        final String baseUrl = api.getBaseUrl();
        final String targetUrl = buildTargetUrl(baseUrl, route);
        Uri targetUri = Uri.parse(targetUrl);
        if (!isHttpOrHttpsUri(targetUri)) {
            showErrorState();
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
            loadingOverlay.setVisibility(View.GONE);
            webView.loadUrl(targetUrl);
            return;
        }

        final int token = ++loadToken;
        loadingOverlay.setVisibility(View.VISIBLE);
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
                        sessionBridged = true;
                        bridgedBaseUrl = baseUrl;
                        injectCookiesThenRun(baseUrl, data, new Runnable() {
                            @Override
                            public void run() {
                                if (destroyed || webView == null || token != loadToken) {
                                    return;
                                }
                                try {
                                    webView.onResume();
                                } catch (Exception ignored) {
                                }
                                webView.loadUrl(targetUrl);
                            }
                        });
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
                        try {
                            webView.onResume();
                        } catch (Exception ignored) {
                        }
                        // Silent graceful load without showing auth-bridge jargon
                        webView.loadUrl(targetUrl);
                    }
                });
            }
        });
    }

    private void injectCookiesThenRun(String baseUrl, Models.WebSessionCookies data, final Runnable onReady) {
        if (data == null || data.setCookies == null || data.setCookies.isEmpty()) {
            if (onReady != null) {
                onReady.run();
            }
            return;
        }
        try {
            final CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            if (webView != null) {
                cm.setAcceptThirdPartyCookies(webView, false);
            }
            int validCount = 0;
            for (int i = 0; i < data.setCookies.size(); i++) {
                String cookie = data.setCookies.get(i);
                if (cookie != null && !cookie.trim().isEmpty()) {
                    validCount++;
                }
            }
            if (validCount == 0) {
                if (onReady != null) {
                    onReady.run();
                }
                return;
            }
            final AtomicInteger remaining = new AtomicInteger(validCount);
            final ValueCallback<Boolean> doneCb = new ValueCallback<Boolean>() {
                @Override
                public void onReceiveValue(Boolean value) {
                    if (remaining.decrementAndGet() == 0) {
                        if (!cookieIoExecutor.isShutdown()) {
                            cookieIoExecutor.execute(new Runnable() {
                                @Override
                                public void run() {
                                    try {
                                        cm.flush();
                                    } catch (Exception ignored) {
                                    }
                                    if (onReady != null) {
                                        runOnUi(onReady);
                                    }
                                }
                            });
                        } else if (onReady != null) {
                            runOnUi(onReady);
                        }
                    }
                }
            };
            for (int i = 0; i < data.setCookies.size(); i++) {
                String cookie = data.setCookies.get(i);
                if (cookie != null && !cookie.trim().isEmpty()) {
                    cm.setCookie(baseUrl, cookie, doneCb);
                }
            }
        } catch (Exception ignored) {
            if (onReady != null) {
                onReady.run();
            }
        }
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
        }
    }

    private void showErrorState() {
        loadingOverlay.setVisibility(View.GONE);
        progressBar.setVisibility(View.GONE);
        errorOverlay.setVisibility(View.VISIBLE);
    }

    private void openInExternalBrowser() {
        String baseUrl = api != null ? api.getBaseUrl() : "";
        String url = (currentLoadedUrl != null && !currentLoadedUrl.isEmpty())
                ? currentLoadedUrl
                : buildTargetUrl(baseUrl, currentRoute);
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
            Toast.makeText(getContext(), "暂不支持下载此类型链接", Toast.LENGTH_SHORT).show();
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
            }
        }
        if (!enqueued) {
            try {
                DownloadManager.Request req = buildDownloadRequest(uri, fileName, userAgent, mimetype, cookie);
                req.setDestinationInExternalFilesDir(getContext(), Environment.DIRECTORY_DOWNLOADS, fileName);
                dm.enqueue(req);
                enqueued = true;
            } catch (Exception ignored) {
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

    private static boolean isEmbeddedDocument(String url) {
        return "about:blank".equals(url) || "about:srcdoc".equals(url) || url.startsWith("about:srcdoc#");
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

    private String inferTitleForRoute(String normalizedRoute) {
        if ("/studio".equals(normalizedRoute) || normalizedRoute.startsWith("/studio/")) {
            return "媒体工坊";
        }
        if ("/experts".equals(normalizedRoute) || normalizedRoute.startsWith("/experts/")) {
            return "专家与技能";
        }
        if ("/".equals(normalizedRoute)) {
            return "网页版从简";
        }
        if (normalizedRoute.startsWith("/s/")) {
            return "交互视图";
        }
        return "探索";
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

    private static String nonEmpty(String s, String fallback) {
        return (s == null || s.trim().isEmpty()) ? fallback : s.trim();
    }

    // ==================== CRISP VECTOR ICONS (API 24+ PURE JAVA) ====================

    private static final class VectorIconDrawable extends Drawable {
        static final int ICON_BACK = 1;
        static final int ICON_REFRESH = 2;
        static final int ICON_EXTERNAL = 3;
        static final int ICON_CHEVRON_RIGHT = 4;
        static final int ICON_STUDIO = 5;
        static final int ICON_EXPERTS = 6;
        static final int ICON_GLOBE = 7;
        static final int ICON_ALERT = 8;

        private final int kind;
        private final Paint paint;

        VectorIconDrawable(int kind, int color, float strokePx) {
            this.kind = kind;
            this.paint = new Paint(Paint.ANTI_ALIAS_FLAG);
            this.paint.setStyle(Paint.Style.STROKE);
            this.paint.setColor(color);
            this.paint.setStrokeWidth(strokePx);
            this.paint.setStrokeCap(Paint.Cap.ROUND);
            this.paint.setStrokeJoin(Paint.Join.ROUND);
        }

        private final Path path = new Path();
        private final RectF tempRect = new RectF();

        @Override
        public void draw(Canvas canvas) {
            Rect b = getBounds();
            float w = b.width();
            float h = b.height();
            if (w <= 0f || h <= 0f) {
                return;
            }
            float sx = w / 24f;
            float sy = h / 24f;
            float ox = b.left;
            float oy = b.top;

            path.rewind();
            if (kind == ICON_BACK) {
                path.moveTo(ox + 11.2f * sx, oy + 6f * sy);
                path.lineTo(ox + 5.2f * sx, oy + 12f * sy);
                path.lineTo(ox + 11.2f * sx, oy + 18f * sy);
                path.moveTo(ox + 5.8f * sx, oy + 12f * sy);
                path.lineTo(ox + 19f * sx, oy + 12f * sy);
                canvas.drawPath(path, paint);
            } else if (kind == ICON_CHEVRON_RIGHT) {
                path.moveTo(ox + 9.5f * sx, oy + 6.5f * sy);
                path.lineTo(ox + 15f * sx, oy + 12f * sy);
                path.lineTo(ox + 9.5f * sx, oy + 17.5f * sy);
                canvas.drawPath(path, paint);
            } else if (kind == ICON_REFRESH) {
                tempRect.set(ox + 4.8f * sx, oy + 4.8f * sy, ox + 19.2f * sx, oy + 19.2f * sy);
                canvas.drawArc(tempRect, -45f, 290f, false, paint);
                path.moveTo(ox + 16.5f * sx, oy + 4.5f * sy);
                path.lineTo(ox + 18.6f * sx, oy + 7.8f * sy);
                path.lineTo(ox + 14.8f * sx, oy + 8.4f * sy);
                canvas.drawPath(path, paint);
            } else if (kind == ICON_EXTERNAL) {
                path.moveTo(ox + 14f * sx, oy + 5f * sy);
                path.lineTo(ox + 19f * sx, oy + 5f * sy);
                path.lineTo(ox + 19f * sx, oy + 10f * sy);
                path.moveTo(ox + 18.5f * sx, oy + 5.5f * sy);
                path.lineTo(ox + 11f * sx, oy + 13f * sy);
                path.moveTo(ox + 17f * sx, oy + 14f * sy);
                path.lineTo(ox + 17f * sx, oy + 18f * sy);
                path.lineTo(ox + 6f * sx, oy + 18f * sy);
                path.lineTo(ox + 6f * sx, oy + 7f * sy);
                path.lineTo(ox + 10f * sx, oy + 7f * sy);
                canvas.drawPath(path, paint);
            } else if (kind == ICON_STUDIO) {
                // 4-point sparkle star
                path.moveTo(ox + 12f * sx, oy + 3.5f * sy);
                path.lineTo(ox + 14.3f * sx, oy + 9.7f * sy);
                path.lineTo(ox + 20.5f * sx, oy + 12f * sy);
                path.lineTo(ox + 14.3f * sx, oy + 14.3f * sy);
                path.lineTo(ox + 12f * sx, oy + 20.5f * sy);
                path.lineTo(ox + 9.7f * sx, oy + 14.3f * sy);
                path.lineTo(ox + 3.5f * sx, oy + 12f * sy);
                path.lineTo(ox + 9.7f * sx, oy + 9.7f * sy);
                path.close();
                canvas.drawPath(path, paint);
            } else if (kind == ICON_EXPERTS) {
                // Compass circle + needle
                canvas.drawCircle(ox + 12f * sx, oy + 12f * sy, 8.5f * Math.min(sx, sy), paint);
                path.moveTo(ox + 15.4f * sx, oy + 8.6f * sy);
                path.lineTo(ox + 13.3f * sx, oy + 13.3f * sy);
                path.lineTo(ox + 8.6f * sx, oy + 15.4f * sy);
                path.lineTo(ox + 10.7f * sx, oy + 10.7f * sy);
                path.close();
                canvas.drawPath(path, paint);
            } else if (kind == ICON_GLOBE) {
                // Globe outline + meridian + equator
                float r = 8.5f * Math.min(sx, sy);
                canvas.drawCircle(ox + 12f * sx, oy + 12f * sy, r, paint);
                tempRect.set(ox + 8.2f * sx, oy + 3.5f * sy, ox + 15.8f * sx, oy + 20.5f * sy);
                canvas.drawOval(tempRect, paint);
                path.moveTo(ox + 3.8f * sx, oy + 12f * sy);
                path.lineTo(ox + 20.2f * sx, oy + 12f * sy);
                canvas.drawPath(path, paint);
            } else if (kind == ICON_ALERT) {
                canvas.drawCircle(ox + 12f * sx, oy + 12f * sy, 8.8f * Math.min(sx, sy), paint);
                path.moveTo(ox + 12f * sx, oy + 8f * sy);
                path.lineTo(ox + 12f * sx, oy + 13f * sy);
                path.moveTo(ox + 12f * sx, oy + 16.2f * sy);
                path.lineTo(ox + 12f * sx, oy + 16.4f * sy);
                canvas.drawPath(path, paint);
            }
        }

        @Override
        public void setAlpha(int alpha) {
            paint.setAlpha(alpha);
        }

        @Override
        public void setColorFilter(ColorFilter colorFilter) {
            paint.setColorFilter(colorFilter);
        }

        @Override
        public int getOpacity() {
            return PixelFormat.TRANSLUCENT;
        }
    }
}
