package com.clarvy.android.ui;

import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.DialogInterface;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.webkit.CookieManager;
import android.widget.CompoundButton;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import com.clarvy.android.model.HumanCopy;
import com.clarvy.android.model.Models;
import com.clarvy.android.net.ChatStreamController;
import com.clarvy.android.net.ClarvyApiClient;
import com.clarvy.android.storage.ClarvyStore;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;

/**
 * Consumer-grade grouped Settings screen with 5 clean sections and in-place partial updates
 * (zero full-page container.removeAllViews() rebuilds).
 */
public final class SettingsScreen extends FrameLayout {

    public interface Host {
        void onThemeChanged(String newMode);
        void onServerChanged(String newBaseUrl);
        void onLoggedOut();
    }

    private static final String APP_VERSION = "1.0.0";
    private static final String[] THEME_MODES = new String[] { "system", "light", "dark" };
    private static final String[] THEME_LABELS = new String[] { "跟随系统", "浅色", "深色" };

    private static final ExecutorService SETTINGS_IO_EXECUTOR = Executors.newSingleThreadExecutor(new ThreadFactory() {
        @Override
        public Thread newThread(Runnable r) {
            Thread t = new Thread(r, "clarvy-settings-io");
            t.setDaemon(true);
            return t;
        }
    });

    private final ClarvyApiClient api;
    private final ClarvyStore store;
    private final ChatStreamController stream;
    private final Host host;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private ThemePalette palette;
    private Models.UserProfile userProfile;
    private Models.HealthResult lastHealth;
    private boolean checkingHealth = false;
    private boolean refreshingUser = false;
    private boolean loggingOut = false;
    private boolean aboutExpanded = false;
    private boolean updatingHapticSwitch = false;
    private String lastCacheSizeText = "计算中\u2026";

    // Fixed skeleton view references (updated in-place, never rebuilt)
    private ScrollView scrollView;
    private LinearLayout container;
    private TextView pageTitleTv;
    private TextView pageSubtitleTv;

    private final List<TextView> sectionLabels = new ArrayList<TextView>();
    private final List<LinearLayout> cardContainers = new ArrayList<LinearLayout>();
    private final List<View> hairlineDividers = new ArrayList<View>();

    // Group 1: Account
    private TextView avatarTv;
    private TextView userNameTv;
    private TextView roleBadgeTv;
    private TextView userEmailTv;
    private TextView userRefreshBtn;
    private TextView totalCreditsLabelTv;
    private TextView totalCreditsValTv;
    private TextView walletCreditsLabelTv;
    private TextView walletCreditsValTv;
    private TextView periodCreditsLabelTv;
    private TextView periodCreditsValTv;

    // Group 2: Appearance
    private TextView appearanceTitleTv;
    private TextView appearanceHintTv;
    private LinearLayout themeTrack;
    private final TextView[] themeSegments = new TextView[3];

    // Group 3: Haptic Feedback
    private TextView hapticTitleTv;
    private TextView hapticSubtitleTv;
    private Switch hapticSwitch;

    // Group 4: Storage
    private LinearLayout clearCacheRow;
    private TextView clearCacheTitleTv;
    private TextView clearCacheSubtitleTv;
    private TextView cacheSizeTv;
    private TextView clearCacheChevronTv;

    // Group 5: Service & About
    private LinearLayout switchServerRow;
    private TextView switchServerTitleTv;
    private TextView serverNameTv;
    private TextView switchServerChevronTv;

    private LinearLayout aboutHeaderRow;
    private TextView aboutTitleTv;
    private TextView aboutSummaryTv;
    private TextView aboutChevronTv;

    private LinearLayout aboutDetailsContainer;
    private TextView versionLabelTv;
    private TextView versionValueTv;
    private TextView connLabelTv;
    private View connDotView;
    private TextView connStateTv;
    private TextView latencyLabelTv;
    private TextView latencyValueTv;
    private TextView reconnectBtn;
    private TextView copyDiagBtn;

    // Bottom: Logout
    private TextView logoutBtn;

    public SettingsScreen(
            Context ctx,
            ClarvyApiClient api,
            ClarvyStore store,
            ChatStreamController stream,
            ThemePalette palette,
            Host host) {
        super(ctx);
        this.api = api;
        this.store = store;
        this.stream = stream;
        this.palette = palette;
        this.host = host;
        this.userProfile = store != null ? store.getUser() : null;

        buildSkeleton();
        applyTheme(palette);
        bindAllDataInPlace();
        refreshStatus();
    }

    // ==================== FIXED SKELETON (BUILT ONCE) ====================

    private void buildSkeleton() {
        Context ctx = getContext();

        scrollView = new ScrollView(ctx);
        scrollView.setFillViewport(true);
        scrollView.setVerticalScrollBarEnabled(false);
        addView(scrollView, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        container = new LinearLayout(ctx);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setPadding(dp(16), dp(14), dp(16), dp(32));
        scrollView.addView(container, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Page Header
        pageTitleTv = new TextView(ctx);
        pageTitleTv.setText("设置");
        pageTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        pageTitleTv.setTypeface(Typeface.DEFAULT_BOLD);
        container.addView(pageTitleTv);

        pageSubtitleTv = new TextView(ctx);
        pageSubtitleTv.setText("账号、外观、手感与偏好设置");
        pageSubtitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(4);
        subLp.bottomMargin = dp(16);
        container.addView(pageSubtitleTv, subLp);

        // 1. Account
        container.addView(createSectionLabel("账号"));
        container.addView(buildAccountCardSkeleton());

        // 2. Appearance
        container.addView(createSectionLabel("外观"));
        container.addView(buildAppearanceCardSkeleton());

        // 3. Haptic
        container.addView(createSectionLabel("交互手感"));
        container.addView(buildHapticCardSkeleton());

        // 4. Storage
        container.addView(createSectionLabel("存储空间"));
        container.addView(buildStorageCardSkeleton());

        // 5. Service & About
        container.addView(createSectionLabel("服务与关于"));
        container.addView(buildServiceAndAboutCardSkeleton());

        // Bottom Logout
        container.addView(buildLogoutButtonSkeleton());
    }

    private View buildAccountCardSkeleton() {
        Context ctx = getContext();
        LinearLayout card = createCardContainer();

        LinearLayout topRow = new LinearLayout(ctx);
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        card.addView(topRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        avatarTv = new TextView(ctx);
        avatarTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        avatarTv.setTypeface(Typeface.DEFAULT_BOLD);
        avatarTv.setTextColor(0xFFFFFFFF);
        avatarTv.setGravity(Gravity.CENTER);
        topRow.addView(avatarTv, new LinearLayout.LayoutParams(dp(46), dp(46)));

        LinearLayout infoCol = new LinearLayout(ctx);
        infoCol.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams infoLp = new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f);
        infoLp.leftMargin = dp(12);
        topRow.addView(infoCol, infoLp);

        LinearLayout nameRow = new LinearLayout(ctx);
        nameRow.setOrientation(LinearLayout.HORIZONTAL);
        nameRow.setGravity(Gravity.CENTER_VERTICAL);
        infoCol.addView(nameRow);

        userNameTv = new TextView(ctx);
        userNameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        userNameTv.setTypeface(Typeface.DEFAULT_BOLD);
        userNameTv.setSingleLine(true);
        userNameTv.setEllipsize(TextUtils.TruncateAt.END);
        nameRow.addView(userNameTv, new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));

        roleBadgeTv = new TextView(ctx);
        roleBadgeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        roleBadgeTv.setTypeface(Typeface.DEFAULT_BOLD);
        roleBadgeTv.setPadding(dp(7), dp(2), dp(7), dp(2));
        roleBadgeTv.setVisibility(View.GONE);
        LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        rLp.leftMargin = dp(8);
        nameRow.addView(roleBadgeTv, rLp);

        userEmailTv = new TextView(ctx);
        userEmailTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        userEmailTv.setSingleLine(true);
        userEmailTv.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams eLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        eLp.topMargin = dp(2);
        infoCol.addView(userEmailTv, eLp);

        userRefreshBtn = new TextView(ctx);
        userRefreshBtn.setText("\u21BB");
        userRefreshBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        userRefreshBtn.setGravity(Gravity.CENTER);
        userRefreshBtn.setContentDescription("刷新账号与额度");
        userRefreshBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                refreshUserProfile();
            }
        });
        LinearLayout.LayoutParams rbLp = new LinearLayout.LayoutParams(dp(38), dp(38));
        rbLp.leftMargin = dp(8);
        topRow.addView(userRefreshBtn, rbLp);

        card.addView(createHairlineDivider(dp(14), dp(14)));

        LinearLayout creditsRow = new LinearLayout(ctx);
        creditsRow.setOrientation(LinearLayout.HORIZONTAL);
        card.addView(creditsRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        TextView[] totalMetric = createCreditMetricColumn("总余额", true);
        totalCreditsLabelTv = totalMetric[0];
        totalCreditsValTv = totalMetric[1];
        creditsRow.addView((View) totalCreditsLabelTv.getParent());

        TextView[] walletMetric = createCreditMetricColumn("钱包积分", false);
        walletCreditsLabelTv = walletMetric[0];
        walletCreditsValTv = walletMetric[1];
        creditsRow.addView((View) walletCreditsLabelTv.getParent());

        TextView[] periodMetric = createCreditMetricColumn("周期额度", false);
        periodCreditsLabelTv = periodMetric[0];
        periodCreditsValTv = periodMetric[1];
        creditsRow.addView((View) periodCreditsLabelTv.getParent());

        return card;
    }

    private TextView[] createCreditMetricColumn(String label, boolean highlight) {
        LinearLayout col = new LinearLayout(getContext());
        col.setOrientation(LinearLayout.VERTICAL);
        col.setLayoutParams(new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        TextView lblTv = new TextView(getContext());
        lblTv.setText(label);
        lblTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        col.addView(lblTv);

        TextView valTv = new TextView(getContext());
        valTv.setText("--");
        valTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, highlight ? 17 : 15);
        valTv.setTypeface(highlight ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
        valTv.setFontFeatureSettings("tnum");
        valTv.setSingleLine(true);
        valTv.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams vLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        vLp.topMargin = dp(3);
        col.addView(valTv, vLp);

        return new TextView[] { lblTv, valTv };
    }

    private View buildAppearanceCardSkeleton() {
        Context ctx = getContext();
        LinearLayout card = createCardContainer();

        appearanceTitleTv = new TextView(ctx);
        appearanceTitleTv.setText("主题外观");
        appearanceTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        appearanceTitleTv.setTypeface(Typeface.DEFAULT_BOLD);
        card.addView(appearanceTitleTv);

        appearanceHintTv = new TextView(ctx);
        appearanceHintTv.setText("选择界面配色方案，切换后立即生效");
        appearanceHintTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        LinearLayout.LayoutParams hLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        hLp.topMargin = dp(2);
        hLp.bottomMargin = dp(12);
        card.addView(appearanceHintTv, hLp);

        themeTrack = new LinearLayout(ctx);
        themeTrack.setOrientation(LinearLayout.HORIZONTAL);
        themeTrack.setPadding(dp(3), dp(3), dp(3), dp(3));
        card.addView(themeTrack, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, dp(40)));

        for (int i = 0; i < THEME_MODES.length; i++) {
            final String mode = THEME_MODES[i];
            TextView seg = new TextView(ctx);
            seg.setText(THEME_LABELS[i]);
            seg.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            seg.setGravity(Gravity.CENTER);
            seg.setSingleLine(true);
            seg.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    if (store != null) {
                        store.setThemeMode(mode);
                    }
                    updateThemeSegmentStyles();
                    if (host != null) {
                        host.onThemeChanged(mode);
                    } else {
                        applyTheme(ThemePalette.resolve(getContext(), mode));
                    }
                }
            });
            themeSegments[i] = seg;
            themeTrack.addView(seg, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 1f));
        }

        return card;
    }

    private View buildHapticCardSkeleton() {
        Context ctx = getContext();
        LinearLayout card = createCardContainer();

        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        card.addView(row, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        LinearLayout textCol = new LinearLayout(ctx);
        textCol.setOrientation(LinearLayout.VERTICAL);
        row.addView(textCol, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        hapticTitleTv = new TextView(ctx);
        hapticTitleTv.setText("触感反馈");
        hapticTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        hapticTitleTv.setTypeface(Typeface.DEFAULT_BOLD);
        textCol.addView(hapticTitleTv);

        hapticSubtitleTv = new TextView(ctx);
        hapticSubtitleTv.setText("在切换标签、发送消息与确认操作时提供轻触震动");
        hapticSubtitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(2);
        textCol.addView(hapticSubtitleTv, subLp);

        hapticSwitch = new Switch(ctx);
        boolean enabled = store != null ? store.isHapticEnabled() : true;
        updatingHapticSwitch = true;
        hapticSwitch.setChecked(enabled);
        updatingHapticSwitch = false;
        ThemePalette.setHapticEnabled(enabled);
        hapticSwitch.setOnCheckedChangeListener(new CompoundButton.OnCheckedChangeListener() {
            @Override
            public void onCheckedChanged(CompoundButton buttonView, boolean isChecked) {
                if (updatingHapticSwitch) {
                    return;
                }
                if (store != null) {
                    store.setHapticEnabled(isChecked);
                }
                ThemePalette.setHapticEnabled(isChecked);
                if (isChecked) {
                    ThemePalette.hapticLight(buttonView);
                }
            }
        });
        LinearLayout.LayoutParams swLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        swLp.leftMargin = dp(12);
        row.addView(hapticSwitch, swLp);

        return card;
    }

    private View buildStorageCardSkeleton() {
        Context ctx = getContext();
        LinearLayout card = createCardContainer();
        card.setPadding(dp(4), dp(4), dp(4), dp(4));

        clearCacheRow = new LinearLayout(ctx);
        clearCacheRow.setOrientation(LinearLayout.HORIZONTAL);
        clearCacheRow.setGravity(Gravity.CENTER_VERTICAL);
        clearCacheRow.setPadding(dp(12), dp(11), dp(12), dp(11));
        clearCacheRow.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                confirmClearCache();
            }
        });
        card.addView(clearCacheRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        LinearLayout textCol = new LinearLayout(ctx);
        textCol.setOrientation(LinearLayout.VERTICAL);
        clearCacheRow.addView(textCol, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        clearCacheTitleTv = new TextView(ctx);
        clearCacheTitleTv.setText("清除本地缓存");
        clearCacheTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        clearCacheTitleTv.setTypeface(Typeface.DEFAULT_BOLD);
        textCol.addView(clearCacheTitleTv);

        clearCacheSubtitleTv = new TextView(ctx);
        clearCacheSubtitleTv.setText("清理离线记录与图片缓存，不影响云端对话与登录状态");
        clearCacheSubtitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(2);
        textCol.addView(clearCacheSubtitleTv, subLp);

        cacheSizeTv = new TextView(ctx);
        cacheSizeTv.setText(lastCacheSizeText);
        cacheSizeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        cacheSizeTv.setFontFeatureSettings("tnum");
        LinearLayout.LayoutParams szLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        szLp.leftMargin = dp(10);
        clearCacheRow.addView(cacheSizeTv, szLp);

        clearCacheChevronTv = new TextView(ctx);
        clearCacheChevronTv.setText("\u203A");
        clearCacheChevronTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        LinearLayout.LayoutParams chLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        chLp.leftMargin = dp(6);
        clearCacheRow.addView(clearCacheChevronTv, chLp);

        return card;
    }

    private View buildServiceAndAboutCardSkeleton() {
        Context ctx = getContext();
        LinearLayout card = createCardContainer();
        card.setPadding(dp(4), dp(4), dp(4), dp(4));

        // Row 1: Switch Service
        switchServerRow = new LinearLayout(ctx);
        switchServerRow.setOrientation(LinearLayout.HORIZONTAL);
        switchServerRow.setGravity(Gravity.CENTER_VERTICAL);
        switchServerRow.setPadding(dp(12), dp(12), dp(12), dp(12));
        switchServerRow.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                showSwitchServerDialog();
            }
        });
        card.addView(switchServerRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        switchServerTitleTv = new TextView(ctx);
        switchServerTitleTv.setText("切换服务");
        switchServerTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        switchServerTitleTv.setTypeface(Typeface.DEFAULT_BOLD);
        switchServerRow.addView(switchServerTitleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        serverNameTv = new TextView(ctx);
        serverNameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        serverNameTv.setSingleLine(true);
        serverNameTv.setEllipsize(TextUtils.TruncateAt.END);
        switchServerRow.addView(serverNameTv);

        switchServerChevronTv = new TextView(ctx);
        switchServerChevronTv.setText("\u203A");
        switchServerChevronTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        LinearLayout.LayoutParams sChLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        sChLp.leftMargin = dp(6);
        switchServerRow.addView(switchServerChevronTv, sChLp);

        View div1 = createHairlineDivider(0, 0);
        LinearLayout.LayoutParams d1Lp = (LinearLayout.LayoutParams) div1.getLayoutParams();
        d1Lp.leftMargin = dp(12);
        d1Lp.rightMargin = dp(12);
        card.addView(div1);

        // Row 2: Collapsible About & Network Status (collapsed by default)
        aboutHeaderRow = new LinearLayout(ctx);
        aboutHeaderRow.setOrientation(LinearLayout.HORIZONTAL);
        aboutHeaderRow.setGravity(Gravity.CENTER_VERTICAL);
        aboutHeaderRow.setPadding(dp(12), dp(12), dp(12), dp(12));
        aboutHeaderRow.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                aboutExpanded = !aboutExpanded;
                updateAboutExpansionInPlace();
                if (aboutExpanded && lastHealth == null && !checkingHealth) {
                    probeCurrentServerHealth();
                }
            }
        });
        card.addView(aboutHeaderRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        aboutTitleTv = new TextView(ctx);
        aboutTitleTv.setText("关于与网络状态");
        aboutTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        aboutTitleTv.setTypeface(Typeface.DEFAULT_BOLD);
        aboutHeaderRow.addView(aboutTitleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        aboutSummaryTv = new TextView(ctx);
        aboutSummaryTv.setText("v" + APP_VERSION);
        aboutSummaryTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        aboutSummaryTv.setFontFeatureSettings("tnum");
        aboutHeaderRow.addView(aboutSummaryTv);

        aboutChevronTv = new TextView(ctx);
        aboutChevronTv.setText("\u25BE");
        aboutChevronTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        LinearLayout.LayoutParams aChLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        aChLp.leftMargin = dp(6);
        aboutHeaderRow.addView(aboutChevronTv, aChLp);

        // Collapsible details section (initially GONE)
        aboutDetailsContainer = new LinearLayout(ctx);
        aboutDetailsContainer.setOrientation(LinearLayout.VERTICAL);
        aboutDetailsContainer.setPadding(dp(12), dp(2), dp(12), dp(12));
        aboutDetailsContainer.setVisibility(View.GONE);
        card.addView(aboutDetailsContainer, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        aboutDetailsContainer.addView(createHairlineDivider(0, dp(10)));

        // Version row
        LinearLayout verRow = createKeyValueRowSkeleton("应用版本", "v" + APP_VERSION);
        versionLabelTv = (TextView) verRow.getChildAt(0);
        versionValueTv = (TextView) verRow.getChildAt(1);
        aboutDetailsContainer.addView(verRow);

        aboutDetailsContainer.addView(createHairlineDivider(dp(10), dp(10)));

        // Connection status row
        LinearLayout connRow = new LinearLayout(ctx);
        connRow.setOrientation(LinearLayout.HORIZONTAL);
        connRow.setGravity(Gravity.CENTER_VERTICAL);
        aboutDetailsContainer.addView(connRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        connLabelTv = new TextView(ctx);
        connLabelTv.setText("连接状态");
        connLabelTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        connRow.addView(connLabelTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        connDotView = createStatusDot(0xFF999999);
        connRow.addView(connDotView);

        connStateTv = new TextView(ctx);
        connStateTv.setText("未连接");
        connStateTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        connStateTv.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams csLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        csLp.leftMargin = dp(7);
        connRow.addView(connStateTv, csLp);

        aboutDetailsContainer.addView(createHairlineDivider(dp(10), dp(10)));

        // Latency row
        LinearLayout latRow = createKeyValueRowSkeleton("网络延迟", "--");
        latencyLabelTv = (TextView) latRow.getChildAt(0);
        latencyValueTv = (TextView) latRow.getChildAt(1);
        aboutDetailsContainer.addView(latRow);

        // Action buttons row: Reconnect + Copy Diagnostics
        LinearLayout btnRow = new LinearLayout(ctx);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams brLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        brLp.topMargin = dp(14);
        aboutDetailsContainer.addView(btnRow, brLp);

        reconnectBtn = new TextView(ctx);
        reconnectBtn.setText("重新连接");
        reconnectBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        reconnectBtn.setTypeface(Typeface.DEFAULT_BOLD);
        reconnectBtn.setGravity(Gravity.CENTER);
        reconnectBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (stream != null) {
                    stream.disconnect();
                    stream.connect();
                }
                probeCurrentServerHealth();
                updateDiagnosticsViewsInPlace();
                showToast("正在重新连接\u2026");
                mainHandler.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        updateDiagnosticsViewsInPlace();
                    }
                }, 1200L);
            }
        });
        btnRow.addView(reconnectBtn, new LinearLayout.LayoutParams(0, dp(38), 1f));

        copyDiagBtn = new TextView(ctx);
        copyDiagBtn.setText("复制诊断信息");
        copyDiagBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        copyDiagBtn.setGravity(Gravity.CENTER);
        copyDiagBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                copyDiagnostics();
            }
        });
        LinearLayout.LayoutParams cdLp = new LinearLayout.LayoutParams(0, dp(38), 1f);
        cdLp.leftMargin = dp(10);
        btnRow.addView(copyDiagBtn, cdLp);

        return card;
    }

    private LinearLayout createKeyValueRowSkeleton(String label, String value) {
        LinearLayout row = new LinearLayout(getContext());
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);

        TextView lbl = new TextView(getContext());
        lbl.setText(label);
        lbl.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        row.addView(lbl, new LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));

        TextView val = new TextView(getContext());
        val.setText(value);
        val.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        val.setGravity(Gravity.END);
        val.setSingleLine(true);
        val.setEllipsize(TextUtils.TruncateAt.END);
        val.setFontFeatureSettings("tnum");
        LinearLayout.LayoutParams vLp = new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f);
        vLp.leftMargin = dp(12);
        row.addView(val, vLp);

        return row;
    }

    private View buildLogoutButtonSkeleton() {
        logoutBtn = new TextView(getContext());
        logoutBtn.setText("退出登录");
        logoutBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        logoutBtn.setTypeface(Typeface.DEFAULT_BOLD);
        logoutBtn.setGravity(Gravity.CENTER);
        logoutBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                confirmLogout();
            }
        });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, dp(46));
        lp.topMargin = dp(6);
        logoutBtn.setLayoutParams(lp);
        return logoutBtn;
    }

    // ==================== PUBLIC LIFECYCLE / THEME / REFRESH ====================

    public void applyTheme(ThemePalette palette) {
        if (palette == null) {
            return;
        }
        this.palette = palette;
        setBackgroundColor(palette.bg);
        scrollView.setBackgroundColor(palette.bg);

        pageTitleTv.setTextColor(palette.fg);
        pageSubtitleTv.setTextColor(palette.faint);

        for (int i = 0; i < sectionLabels.size(); i++) {
            sectionLabels.get(i).setTextColor(palette.faint);
        }
        for (int i = 0; i < cardContainers.size(); i++) {
            LinearLayout card = cardContainers.get(i);
            card.setBackground(ThemePalette.rounded(palette.surface, palette.border, 1, dp(12)));
            card.setElevation(palette.dark ? 0f : dp(2));
        }
        for (int i = 0; i < hairlineDividers.size(); i++) {
            hairlineDividers.get(i).setBackgroundColor(palette.border);
        }

        // Account styles
        GradientDrawable avatarBg = new GradientDrawable();
        avatarBg.setShape(GradientDrawable.OVAL);
        avatarBg.setColor(palette.brand);
        avatarTv.setBackground(avatarBg);
        userNameTv.setTextColor(palette.fg);
        roleBadgeTv.setTextColor(palette.accent);
        roleBadgeTv.setBackground(ThemePalette.rounded(palette.accentSoft, 0, 0, dp(6)));
        userEmailTv.setTextColor(palette.muted);
        updateUserRefreshButtonStyle();

        totalCreditsLabelTv.setTextColor(palette.faint);
        totalCreditsValTv.setTextColor(palette.fg);
        walletCreditsLabelTv.setTextColor(palette.faint);
        walletCreditsValTv.setTextColor(palette.muted);
        periodCreditsLabelTv.setTextColor(palette.faint);
        periodCreditsValTv.setTextColor(palette.muted);

        // Appearance styles
        appearanceTitleTv.setTextColor(palette.fg);
        appearanceHintTv.setTextColor(palette.faint);
        themeTrack.setBackground(ThemePalette.rounded(palette.sidebar, 0, 0, dp(10)));
        updateThemeSegmentStyles();

        // Haptic styles
        hapticTitleTv.setTextColor(palette.fg);
        hapticSubtitleTv.setTextColor(palette.faint);
        styleSwitch(hapticSwitch);

        // Storage styles
        clearCacheRow.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(10), palette.accentSoft));
        clearCacheTitleTv.setTextColor(palette.fg);
        clearCacheSubtitleTv.setTextColor(palette.faint);
        cacheSizeTv.setTextColor(palette.muted);
        clearCacheChevronTv.setTextColor(palette.faint);

        // Service & About styles
        switchServerRow.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(10), palette.accentSoft));
        switchServerTitleTv.setTextColor(palette.fg);
        serverNameTv.setTextColor(palette.muted);
        switchServerChevronTv.setTextColor(palette.faint);

        aboutHeaderRow.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(10), palette.accentSoft));
        aboutTitleTv.setTextColor(palette.fg);
        aboutSummaryTv.setTextColor(palette.faint);
        aboutChevronTv.setTextColor(palette.faint);

        versionLabelTv.setTextColor(palette.muted);
        versionValueTv.setTextColor(palette.fg);
        connLabelTv.setTextColor(palette.muted);
        connStateTv.setTextColor(palette.fg);
        latencyLabelTv.setTextColor(palette.muted);
        latencyValueTv.setTextColor(palette.fg);

        reconnectBtn.setTextColor(palette.accent);
        reconnectBtn.setBackground(ThemePalette.rippleRounded(
                palette.bg, palette.borderStrong, 1, dp(8), palette.accentSoft));
        copyDiagBtn.setTextColor(palette.fg);
        copyDiagBtn.setBackground(ThemePalette.rippleRounded(
                palette.bg, palette.borderStrong, 1, dp(8), palette.accentSoft));

        updateDiagnosticsViewsInPlace();
        updateLogoutButtonStyle();
    }

    public void refreshStatus() {
        if (store != null) {
            Models.UserProfile cached = store.getUser();
            if (cached != null) {
                userProfile = cached;
            }
            boolean hapticOn = store.isHapticEnabled();
            updatingHapticSwitch = true;
            hapticSwitch.setChecked(hapticOn);
            updatingHapticSwitch = false;
            ThemePalette.setHapticEnabled(hapticOn);
        }
        bindAllDataInPlace();
        refreshCacheSizeAsync();
        refreshUserProfile();
        if (aboutExpanded) {
            probeCurrentServerHealth();
        }
    }

    // ==================== IN-PLACE DATA UPDATES ====================

    private void bindAllDataInPlace() {
        updateAccountViewsInPlace();
        updateThemeSegmentStyles();
        updateServerViewsInPlace();
        updateAboutExpansionInPlace();
        updateDiagnosticsViewsInPlace();
        updateLogoutButtonStyle();
    }

    private void updateAccountViewsInPlace() {
        String displayName = userProfile != null ? nonEmpty(userProfile.displayName, "") : "";
        String email = userProfile != null ? nonEmpty(userProfile.email, "") : "";
        String role = userProfile != null ? nonEmpty(userProfile.role, "") : "";
        String fallbackName = !displayName.isEmpty() ? displayName : (!email.isEmpty() ? email : "从简用户");

        avatarTv.setText(extractInitial(fallbackName));
        userNameTv.setText(fallbackName);

        String roleLabel = mapRoleLabel(role);
        if (!roleLabel.isEmpty()) {
            roleBadgeTv.setText(roleLabel);
            roleBadgeTv.setVisibility(View.VISIBLE);
        } else {
            roleBadgeTv.setVisibility(View.GONE);
        }

        userEmailTv.setText(!email.isEmpty() ? email : "当前账号");
        updateUserRefreshButtonStyle();

        totalCreditsValTv.setText(userProfile != null ? nonEmpty(userProfile.credits, "--") : "--");
        walletCreditsValTv.setText(userProfile != null ? nonEmpty(userProfile.walletCredits, "--") : "--");
        periodCreditsValTv.setText(userProfile != null ? nonEmpty(userProfile.periodCredits, "--") : "--");
    }

    private void updateUserRefreshButtonStyle() {
        userRefreshBtn.setText(refreshingUser ? "\u2026" : "\u21BB");
        userRefreshBtn.setTextColor(refreshingUser ? palette.accent : palette.fg);
        userRefreshBtn.setBackground(ThemePalette.rippleRounded(
                palette.bg, palette.border, 1, dp(10), palette.accentSoft));
    }

    private void updateThemeSegmentStyles() {
        String currentMode = store != null ? nonEmpty(store.getThemeMode(), "system") : "system";
        for (int i = 0; i < THEME_MODES.length; i++) {
            TextView seg = themeSegments[i];
            boolean active = THEME_MODES[i].equals(currentMode);
            if (active) {
                seg.setBackground(ThemePalette.rounded(palette.surface, palette.border, 1, dp(8)));
                seg.setTextColor(palette.fg);
                seg.setTypeface(Typeface.DEFAULT_BOLD);
                seg.setElevation(palette.dark ? 0f : dp(1));
            } else {
                seg.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(8), palette.accentSoft));
                seg.setTextColor(palette.muted);
                seg.setTypeface(Typeface.DEFAULT);
                seg.setElevation(0f);
            }
        }
    }

    private void updateServerViewsInPlace() {
        serverNameTv.setText(HumanCopy.serverDisplayName(getCurrentBaseUrl()));
    }

    private void updateAboutExpansionInPlace() {
        aboutDetailsContainer.setVisibility(aboutExpanded ? View.VISIBLE : View.GONE);
        aboutChevronTv.setText(aboutExpanded ? "\u25B4" : "\u25BE");
    }

    private void updateDiagnosticsViewsInPlace() {
        ChatStreamController.ConnectionState wsState = stream != null
                ? stream.getState()
                : ChatStreamController.ConnectionState.DISCONNECTED;

        int dotColor;
        String stateText;
        if (wsState == ChatStreamController.ConnectionState.READY) {
            dotColor = palette.success;
            stateText = "正常";
        } else if (wsState == ChatStreamController.ConnectionState.CONNECTING) {
            dotColor = palette.accent;
            stateText = "连接中";
        } else if (wsState == ChatStreamController.ConnectionState.COLD_START) {
            dotColor = palette.warning;
            stateText = "准备中";
        } else if (wsState == ChatStreamController.ConnectionState.RECONNECTING) {
            dotColor = palette.warning;
            stateText = "连接中";
        } else {
            dotColor = palette.faint;
            stateText = "未连接";
        }

        setDotColor(connDotView, dotColor);
        connStateTv.setText(stateText);

        long pingMs = stream != null ? stream.getLastPingRttMs() : -1L;
        if (pingMs > 0L) {
            latencyValueTv.setText(pingMs + " ms");
        } else if (lastHealth != null && lastHealth.ok && lastHealth.latencyMs > 0L) {
            latencyValueTv.setText(lastHealth.latencyMs + " ms");
        } else if (checkingHealth) {
            latencyValueTv.setText("检测中\u2026");
        } else {
            latencyValueTv.setText("--");
        }
    }

    private void updateLogoutButtonStyle() {
        logoutBtn.setText(loggingOut ? "正在退出\u2026" : "退出登录");
        logoutBtn.setTextColor(palette.danger);
        logoutBtn.setEnabled(!loggingOut);
        logoutBtn.setAlpha(loggingOut ? 0.55f : 1f);
        logoutBtn.setBackground(ThemePalette.rippleRounded(
                palette.dangerSoft, palette.danger, 1, dp(12), palette.dangerSoft));
    }

    private void refreshCacheSizeAsync() {
        final Context appCtx = getContext().getApplicationContext();
        SETTINGS_IO_EXECUTOR.execute(new Runnable() {
            @Override
            public void run() {
                long totalBytes = (store != null ? store.getCacheSizeBytes() : 0L)
                        + getImageCacheSizeBytes(appCtx);
                final String formatted = formatCacheBytes(totalBytes);
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        lastCacheSizeText = nonEmpty(formatted, "暂无缓存");
                        cacheSizeTv.setText(lastCacheSizeText);
                    }
                });
            }
        });
    }

    // ==================== NETWORK ACTIONS ====================

    private void refreshUserProfile() {
        if (api == null || refreshingUser) {
            return;
        }
        refreshingUser = true;
        updateUserRefreshButtonStyle();
        api.fetchMe(new ClarvyApiClient.Callback<Models.UserProfile>() {
            @Override
            public void onSuccess(final Models.UserProfile data) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        refreshingUser = false;
                        if (data != null) {
                            userProfile = data;
                            if (store != null) {
                                store.saveUser(data);
                            }
                        }
                        updateAccountViewsInPlace();
                    }
                });
            }

            @Override
            public void onError(int statusCode, String code, String message) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        refreshingUser = false;
                        updateUserRefreshButtonStyle();
                    }
                });
            }
        });
    }

    private void probeCurrentServerHealth() {
        if (api == null) {
            return;
        }
        final String baseUrl = getCurrentBaseUrl();
        checkingHealth = true;
        updateDiagnosticsViewsInPlace();
        api.checkHealth(baseUrl, new ClarvyApiClient.Callback<Models.HealthResult>() {
            @Override
            public void onSuccess(final Models.HealthResult data) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        checkingHealth = false;
                        lastHealth = data;
                        updateDiagnosticsViewsInPlace();
                    }
                });
            }

            @Override
            public void onError(int statusCode, String code, final String message) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        checkingHealth = false;
                        lastHealth = null;
                        updateDiagnosticsViewsInPlace();
                    }
                });
            }
        });
    }

    // ==================== DIALOGS & ACTIONS ====================

    private void showSwitchServerDialog() {
        final Context ctx = getContext();
        ScrollView scroll = new ScrollView(ctx);
        LinearLayout body = new LinearLayout(ctx);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(20), dp(12), dp(20), dp(8));
        scroll.addView(body);

        TextView presetHdr = new TextView(ctx);
        presetHdr.setText("选择服务环境");
        presetHdr.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        presetHdr.setTypeface(Typeface.DEFAULT_BOLD);
        presetHdr.setTextColor(palette.muted);
        body.addView(presetHdr);

        final List<Models.ServerPreset> presets = store != null ? store.getServerPresets() : null;
        final String currentUrl = getCurrentBaseUrl();
        int initialSelected = -1; // -1 means custom
        if (presets != null) {
            for (int i = 0; i < presets.size(); i++) {
                Models.ServerPreset p = presets.get(i);
                if (p != null && p.baseUrl != null && p.baseUrl.equals(currentUrl)) {
                    initialSelected = i;
                    break;
                }
            }
        }
        final int[] selectedIndex = new int[] { initialSelected };

        final LinearLayout optionsContainer = new LinearLayout(ctx);
        optionsContainer.setOrientation(LinearLayout.VERTICAL);
        body.addView(optionsContainer, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Custom URL section (only expanded when "自定义地址" is chosen)
        final LinearLayout customSection = new LinearLayout(ctx);
        customSection.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams csLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        csLp.topMargin = dp(10);
        body.addView(customSection, csLp);

        final EditText urlInput = new EditText(ctx);
        urlInput.setText(initialSelected == -1 ? currentUrl : "");
        urlInput.setHint("输入自定义服务地址（https://...）");
        urlInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        urlInput.setTextColor(palette.fg);
        urlInput.setHintTextColor(palette.faint);
        urlInput.setSingleLine(true);
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        urlInput.setBackground(ThemePalette.rounded(palette.bg, palette.borderStrong, 1, dp(8)));
        urlInput.setPadding(dp(12), dp(10), dp(12), dp(10));
        customSection.addView(urlInput, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Connection test row (friendly: "服务可用" / "暂不可用" only)
        LinearLayout testRow = new LinearLayout(ctx);
        testRow.setOrientation(LinearLayout.HORIZONTAL);
        testRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams trLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        trLp.topMargin = dp(12);
        body.addView(testRow, trLp);

        final View testDot = createStatusDot(palette.faint);
        testRow.addView(testDot);

        final TextView testStatusTv = new TextView(ctx);
        testStatusTv.setText("可点击「测试连接」验证服务");
        testStatusTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        testStatusTv.setTextColor(palette.faint);
        LinearLayout.LayoutParams tsLp = new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f);
        tsLp.leftMargin = dp(8);
        testRow.addView(testStatusTv, tsLp);

        final Runnable runTest = new Runnable() {
            @Override
            public void run() {
                String targetUrl = resolveSelectedServerUrl(presets, selectedIndex[0], urlInput);
                if (targetUrl.isEmpty()) {
                    setDotColor(testDot, palette.danger);
                    testStatusTv.setText("请输入有效的服务地址");
                    testStatusTv.setTextColor(palette.danger);
                    return;
                }
                setDotColor(testDot, palette.warning);
                testStatusTv.setText("正在测试连接\u2026");
                testStatusTv.setTextColor(palette.muted);
                if (api == null) {
                    return;
                }
                api.checkHealth(targetUrl, new ClarvyApiClient.Callback<Models.HealthResult>() {
                    @Override
                    public void onSuccess(final Models.HealthResult data) {
                        runOnUi(new Runnable() {
                            @Override
                            public void run() {
                                if (data != null && data.ok) {
                                    setDotColor(testDot, palette.success);
                                    testStatusTv.setText("服务可用");
                                    testStatusTv.setTextColor(palette.success);
                                } else {
                                    setDotColor(testDot, palette.danger);
                                    testStatusTv.setText("暂不可用");
                                    testStatusTv.setTextColor(palette.danger);
                                }
                            }
                        });
                    }

                    @Override
                    public void onError(int statusCode, String code, String message) {
                        runOnUi(new Runnable() {
                            @Override
                            public void run() {
                                setDotColor(testDot, palette.danger);
                                testStatusTv.setText("暂不可用");
                                testStatusTv.setTextColor(palette.danger);
                            }
                        });
                    }
                });
            }
        };

        TextView testBtn = new TextView(ctx);
        testBtn.setText("测试连接");
        testBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        testBtn.setTypeface(Typeface.DEFAULT_BOLD);
        testBtn.setTextColor(palette.accent);
        testBtn.setPadding(dp(12), dp(7), dp(12), dp(7));
        testBtn.setBackground(ThemePalette.rippleRounded(
                palette.accentSoft, 0, 0, dp(8), palette.accentSoft));
        testBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                runTest.run();
            }
        });
        testRow.addView(testBtn);

        final Runnable[] renderOptions = new Runnable[1];
        renderOptions[0] = new Runnable() {
            @Override
            public void run() {
                optionsContainer.removeAllViews();
                if (presets != null) {
                    for (int i = 0; i < presets.size(); i++) {
                        final int idx = i;
                        final Models.ServerPreset p = presets.get(i);
                        boolean active = selectedIndex[0] == idx;
                        String title = HumanCopy.serverDisplayName(p.baseUrl);
                        if ("自定义服务".equals(title) && !isEmpty(p.name)) {
                            title = p.name;
                        }
                        optionsContainer.addView(createServerOptionCard(title, active, new OnClickListener() {
                            @Override
                            public void onClick(View v) {
                                ThemePalette.hapticLight(v);
                                selectedIndex[0] = idx;
                                setDotColor(testDot, palette.faint);
                                testStatusTv.setText("可点击「测试连接」验证服务");
                                testStatusTv.setTextColor(palette.faint);
                                renderOptions[0].run();
                            }
                        }));
                    }
                }
                boolean customActive = selectedIndex[0] == -1;
                optionsContainer.addView(createServerOptionCard("自定义地址", customActive, new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        ThemePalette.hapticLight(v);
                        selectedIndex[0] = -1;
                        setDotColor(testDot, palette.faint);
                        testStatusTv.setText("可点击「测试连接」验证服务");
                        testStatusTv.setTextColor(palette.faint);
                        renderOptions[0].run();
                    }
                }));
                customSection.setVisibility(customActive ? View.VISIBLE : View.GONE);
            }
        };
        renderOptions[0].run();

        final AlertDialog dialog = new AlertDialog.Builder(ctx, dialogThemeRes())
                .setTitle("切换服务")
                .setView(scroll)
                .setNegativeButton("取消", null)
                .setPositiveButton("确认切换", null)
                .create();

        dialog.setOnShowListener(new DialogInterface.OnShowListener() {
            @Override
            public void onShow(DialogInterface d) {
                dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        String normalized = resolveSelectedServerUrl(presets, selectedIndex[0], urlInput);
                        if (normalized.isEmpty()) {
                            showToast("请输入有效的服务地址");
                            return;
                        }
                        ThemePalette.hapticConfirm(v);
                        if (store != null) {
                            store.setBaseUrl(normalized);
                        }
                        dialog.dismiss();
                        lastHealth = null;
                        updateServerViewsInPlace();
                        updateDiagnosticsViewsInPlace();
                        if (aboutExpanded) {
                            probeCurrentServerHealth();
                        }
                        if (host != null) {
                            host.onServerChanged(normalized);
                        }
                        showToast("已切换至" + HumanCopy.serverDisplayName(normalized));
                    }
                });
            }
        });
        dialog.show();
    }

    private View createServerOptionCard(String title, boolean active, OnClickListener listener) {
        Context ctx = getContext();
        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(12), dp(11), dp(12), dp(11));
        row.setBackground(ThemePalette.rippleRounded(
                active ? palette.accentSoft : palette.bg,
                active ? palette.accent : palette.border,
                1,
                dp(10),
                palette.accentSoft));
        row.setOnClickListener(listener);

        TextView titleTv = new TextView(ctx);
        titleTv.setText(title);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        titleTv.setTypeface(active ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
        titleTv.setTextColor(active ? palette.accent : palette.fg);
        row.addView(titleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        if (active) {
            TextView check = new TextView(ctx);
            check.setText("\u2713");
            check.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            check.setTypeface(Typeface.DEFAULT_BOLD);
            check.setTextColor(palette.accent);
            row.addView(check);
        }

        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(8);
        row.setLayoutParams(lp);
        return row;
    }

    private String resolveSelectedServerUrl(List<Models.ServerPreset> presets, int idx, EditText urlInput) {
        if (presets != null && idx >= 0 && idx < presets.size()) {
            Models.ServerPreset p = presets.get(idx);
            if (p != null && !isEmpty(p.baseUrl)) {
                return api != null ? api.normalizeOrigin(p.baseUrl) : normalizeSimple(p.baseUrl);
            }
        }
        String raw = urlInput.getText() != null ? urlInput.getText().toString().trim() : "";
        return api != null ? api.normalizeOrigin(raw) : normalizeSimple(raw);
    }

    private void confirmClearCache() {
        new AlertDialog.Builder(getContext(), dialogThemeRes())
                .setTitle("清除本地缓存")
                .setMessage("清除后将释放本地离线与图片缓存，不影响云端历史对话与当前登录状态，确定要清除吗？")
                .setNegativeButton("取消", null)
                .setPositiveButton("清除", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        ThemePalette.hapticConfirm(SettingsScreen.this);
                        final Context appCtx = getContext().getApplicationContext();
                        SETTINGS_IO_EXECUTOR.execute(new Runnable() {
                            @Override
                            public void run() {
                                long storeBytes = store != null ? store.getCacheSizeBytes() : 0L;
                                if (store != null) {
                                    store.clearCaches();
                                }
                                long imgFreedBytes = clearImageCacheDir(appCtx);
                                final long totalFreed = storeBytes + imgFreedBytes;
                                long remainingBytes = (store != null ? store.getCacheSizeBytes() : 0L)
                                        + getImageCacheSizeBytes(appCtx);
                                final String remainingText = formatCacheBytes(remainingBytes);
                                runOnUi(new Runnable() {
                                    @Override
                                    public void run() {
                                        lastCacheSizeText = remainingText;
                                        cacheSizeTv.setText(lastCacheSizeText);
                                        if (totalFreed > 0L) {
                                            showToast("已清除本地缓存（释放 " + formatCacheBytes(totalFreed) + "）");
                                        } else {
                                            showToast("已清除本地缓存");
                                        }
                                    }
                                });
                            }
                        });
                    }
                })
                .show();
    }

    private static File getImageCacheDir(Context ctx) {
        if (ctx == null) {
            return null;
        }
        File filesDir = ctx.getFilesDir();
        if (filesDir == null) {
            return null;
        }
        return new File(filesDir, "img_cache");
    }

    private static long getImageCacheSizeBytes(Context ctx) {
        File dir = getImageCacheDir(ctx);
        if (dir == null || !dir.isDirectory()) {
            return 0L;
        }
        return computeDirSizeBytes(dir);
    }

    private static long computeDirSizeBytes(File dir) {
        long total = 0L;
        try {
            File[] files = dir.listFiles();
            if (files != null) {
                for (int i = 0; i < files.length; i++) {
                    File f = files[i];
                    if (f == null) {
                        continue;
                    }
                    if (f.isDirectory()) {
                        total += computeDirSizeBytes(f);
                    } else if (f.isFile()) {
                        total += f.length();
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return total;
    }

    private static long clearImageCacheDir(Context ctx) {
        File dir = getImageCacheDir(ctx);
        if (dir == null || !dir.isDirectory()) {
            return 0L;
        }
        return deleteChildrenRecursively(dir);
    }

    private static long deleteChildrenRecursively(File dir) {
        long freed = 0L;
        try {
            File[] files = dir.listFiles();
            if (files != null) {
                for (int i = 0; i < files.length; i++) {
                    File f = files[i];
                    if (f == null) {
                        continue;
                    }
                    if (f.isDirectory()) {
                        freed += deleteChildrenRecursively(f);
                        f.delete();
                    } else if (f.isFile()) {
                        long len = f.length();
                        if (f.delete()) {
                            freed += len;
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return freed;
    }

    private static String formatCacheBytes(long bytes) {
        if (bytes <= 0L) {
            return "暂无缓存";
        }
        if (bytes < 1024L) {
            return "1 KB";
        }
        if (bytes < 1024L * 1024L) {
            long kb = (bytes + 512L) / 1024L;
            if (kb < 1L) {
                kb = 1L;
            }
            return kb + " KB";
        }
        double mb = bytes / (1024.0 * 1024.0);
        return String.format(Locale.US, "%.1f MB", mb);
    }

    private void copyDiagnostics() {
        ChatStreamController.ConnectionState wsState = stream != null
                ? stream.getState()
                : ChatStreamController.ConnectionState.DISCONNECTED;
        long pingMs = stream != null ? stream.getLastPingRttMs() : -1L;
        String latency = pingMs > 0L
                ? (pingMs + " ms")
                : (lastHealth != null && lastHealth.ok ? (lastHealth.latencyMs + " ms") : "--");
        StringBuilder sb = new StringBuilder();
        sb.append("从简诊断信息\n");
        sb.append("版本：v").append(APP_VERSION).append("\n");
        sb.append("系统：Android API ").append(Build.VERSION.SDK_INT).append("\n");
        sb.append("服务：").append(HumanCopy.serverDisplayName(getCurrentBaseUrl())).append("\n");
        sb.append("连接状态：").append(connStateTv.getText()).append(" (").append(wsState.name()).append(")\n");
        sb.append("网络延迟：").append(latency).append("\n");
        sb.append("本地缓存：").append(lastCacheSizeText);
        try {
            ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
            if (clipboard != null) {
                clipboard.setPrimaryClip(ClipData.newPlainText("从简诊断信息", sb.toString()));
                showToast("已复制诊断信息");
            }
        } catch (Exception ignored) {
            showToast("复制失败");
        }
    }

    private void confirmLogout() {
        new AlertDialog.Builder(getContext(), dialogThemeRes())
                .setTitle("退出登录")
                .setMessage("退出后需要重新登录当前账号，确定要退出吗？")
                .setNegativeButton("取消", null)
                .setPositiveButton("退出登录", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        ThemePalette.hapticConfirm(SettingsScreen.this);
                        performLogout();
                    }
                })
                .show();
    }

    private void performLogout() {
        if (loggingOut) {
            return;
        }
        loggingOut = true;
        updateLogoutButtonStyle();

        final Runnable finalizeLocalLogout = new Runnable() {
            @Override
            public void run() {
                loggingOut = false;
                updateLogoutButtonStyle();
                try {
                    final CookieManager cm = CookieManager.getInstance();
                    cm.removeAllCookies(null);
                    SETTINGS_IO_EXECUTOR.execute(new Runnable() {
                        @Override
                        public void run() {
                            try {
                                cm.flush();
                            } catch (Exception ignored) {
                            }
                        }
                    });
                } catch (Exception ignored) {
                    // Safe fallback
                }
                if (stream != null) {
                    stream.disconnect();
                }
                if (store != null) {
                    store.clearAuth();
                }
                if (host != null) {
                    host.onLoggedOut();
                }
            }
        };

        if (api == null) {
            finalizeLocalLogout.run();
            return;
        }

        api.logout(new ClarvyApiClient.Callback<Boolean>() {
            @Override
            public void onSuccess(Boolean data) {
                runOnUi(finalizeLocalLogout);
            }

            @Override
            public void onError(int statusCode, String code, String message) {
                // Always complete local logout even when offline
                runOnUi(finalizeLocalLogout);
            }
        });
    }

    // ==================== UI HELPERS ====================

    private TextView createSectionLabel(String title) {
        TextView tv = new TextView(getContext());
        tv.setText(title);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setPadding(dp(4), 0, 0, dp(6));
        sectionLabels.add(tv);
        return tv;
    }

    private LinearLayout createCardContainer() {
        LinearLayout card = new LinearLayout(getContext());
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(16), dp(15), dp(16), dp(15));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(16);
        card.setLayoutParams(lp);
        cardContainers.add(card);
        return card;
    }

    private View createHairlineDivider(int topMargin, int bottomMargin) {
        View v = new View(getContext());
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 1);
        lp.topMargin = topMargin;
        lp.bottomMargin = bottomMargin;
        v.setLayoutParams(lp);
        hairlineDividers.add(v);
        return v;
    }

    private View createStatusDot(int color) {
        View dot = new View(getContext());
        setDotColor(dot, color);
        dot.setLayoutParams(new LinearLayout.LayoutParams(dp(8), dp(8)));
        return dot;
    }

    private void setDotColor(View dot, int color) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.OVAL);
        d.setColor(color);
        dot.setBackground(d);
    }

    private void styleSwitch(Switch sw) {
        int[][] states = new int[][] {
                new int[] { android.R.attr.state_checked },
                new int[] {}
        };
        sw.setThumbTintList(new ColorStateList(states, new int[] {
                palette.accent, palette.faint
        }));
        sw.setTrackTintList(new ColorStateList(states, new int[] {
                palette.accentSoft, palette.borderStrong
        }));
    }

    private String mapRoleLabel(String role) {
        if (isEmpty(role)) {
            return "";
        }
        String r = role.trim().toLowerCase(Locale.US);
        if ("admin".equals(r)) {
            return "管理员";
        }
        if ("owner".equals(r)) {
            return "所有者";
        }
        if ("pro".equals(r)) {
            return "专业版";
        }
        if ("plus".equals(r)) {
            return "高级版";
        }
        if ("enterprise".equals(r)) {
            return "企业版";
        }
        if ("free".equals(r)) {
            return "免费版";
        }
        if ("user".equals(r) || "member".equals(r)) {
            return "";
        }
        return role;
    }

    private String getCurrentBaseUrl() {
        if (store != null && !isEmpty(store.getBaseUrl())) {
            return store.getBaseUrl();
        }
        if (api != null && !isEmpty(api.getBaseUrl())) {
            return api.getBaseUrl();
        }
        return ClarvyStore.DEFAULT_BASE_URL;
    }

    private String normalizeSimple(String raw) {
        if (raw == null) {
            return "";
        }
        String s = raw.trim();
        if (s.isEmpty()) {
            return "";
        }
        if (!s.startsWith("http://") && !s.startsWith("https://")) {
            s = "https://" + s;
        }
        while (s.endsWith("/")) {
            s = s.substring(0, s.length() - 1);
        }
        return s;
    }

    private String extractInitial(String name) {
        if (isEmpty(name)) {
            return "C";
        }
        String trimmed = name.trim();
        return trimmed.substring(0, 1).toUpperCase(Locale.US);
    }

    private int dialogThemeRes() {
        return palette.dark
                ? android.R.style.Theme_Material_Dialog_Alert
                : android.R.style.Theme_Material_Light_Dialog_Alert;
    }

    private void runOnUi(Runnable r) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            r.run();
        } else {
            mainHandler.post(r);
        }
    }

    private void showToast(String msg) {
        Toast.makeText(getContext(), msg, Toast.LENGTH_SHORT).show();
    }

    private int dp(float v) {
        return ThemePalette.dp(getContext(), v);
    }

    private static boolean isEmpty(String s) {
        return s == null || s.trim().isEmpty();
    }

    private static String nonEmpty(String s, String fallback) {
        return isEmpty(s) ? fallback : s;
    }
}
