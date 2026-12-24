package com.clarvy.android.ui;

import android.app.Dialog;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputType;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.widget.CompoundButton;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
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
 * Consumer-grade full-screen "设置" secondary page.
 * Keeps strictly 5 clean consumer settings + Logout:
 * 1) Account card (avatar, nickname, email/"已登录", single remaining quota, silent refresh)
 * 2) Appearance (跟随系统 / 浅色 / 深色)
 * 3) Haptic feedback (native Switch)
 * 4) Clear cache (single tap row, zero KB/count exposed)
 * 5) About Clarvy (v1.0.0; hidden developer sheet on 5 rapid taps within 1.5s)
 * 6) Logout button
 */
public final class SettingsScreen extends FrameLayout {

    public interface Host {
        void onBack();
        void onThemeChanged(String newMode);
        void onServerChanged(String newBaseUrl);
        void onLoggedOut();
        default void onClearImageCache() {
        }
    }

    private static final String APP_VERSION = "1.0.0";
    private static final String[] THEME_MODES = new String[] { "system", "light", "dark" };
    private static final String[] THEME_LABELS = new String[] { "跟随系统", "浅色", "深色" };
    private static final int DEV_EASTER_EGG_TAPS = 5;
    private static final long DEV_EASTER_EGG_WINDOW_MS = 1500L;

    private final ExecutorService settingsIoExecutor = Executors.newSingleThreadExecutor(new ThreadFactory() {
        @Override
        public Thread newThread(Runnable r) {
            Thread t = new Thread(r, "clarvy-settings-io");
            t.setDaemon(true);
            return t;
        }
    });

    public void shutdown() {
        mainHandler.removeCallbacksAndMessages(null);
        settingsIoExecutor.shutdownNow();
    }

    private final ClarvyApiClient api;
    private final ClarvyStore store;
    private final ChatStreamController stream;
    private final Host host;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final List<Long> aboutTapTimestamps = new ArrayList<Long>();

    private ThemePalette palette;
    private Models.UserProfile userProfile;
    private boolean refreshingUser = false;
    private boolean loggingOut = false;
    private boolean updatingHapticSwitch = false;
    private int topInsetPx = 0;
    private int bottomInsetPx = 0;

    // Fixed skeleton views (in-place updates, zero full rebuilds)
    private LinearLayout rootColumn;
    private LinearLayout topBarWrapper;
    private FrameLayout backBtn;
    private ImageView backIcon;
    private TextView topTitleTv;
    private View topBarDivider;

    private ScrollView scrollView;
    private LinearLayout container;
    private final List<LinearLayout> cardContainers = new ArrayList<LinearLayout>();
    private final List<View> hairlineDividers = new ArrayList<View>();

    // 1. Account card
    private TextView avatarTv;
    private TextView userNameTv;
    private TextView userEmailTv;
    private TextView quotaTv;

    // 2. Appearance card
    private TextView appearanceTitleTv;
    private LinearLayout themeTrack;
    private final TextView[] themeSegments = new TextView[3];

    // 3-5. Preferences & About card
    private TextView hapticTitleTv;
    private Switch hapticSwitch;

    private LinearLayout clearCacheRow;
    private TextView clearCacheTitleTv;
    private ImageView clearCacheChevron;

    private LinearLayout aboutRow;
    private TextView aboutTitleTv;
    private TextView aboutVersionTv;

    // 6. Logout button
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

    // ==================== FIXED SKELETON ====================

    private void buildSkeleton() {
        Context ctx = getContext();
        rootColumn = new LinearLayout(ctx);
        rootColumn.setOrientation(LinearLayout.VERTICAL);
        addView(rootColumn, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        // 52dp top navigation bar + status bar inset wrapper
        topBarWrapper = new LinearLayout(ctx);
        topBarWrapper.setOrientation(LinearLayout.VERTICAL);
        rootColumn.addView(topBarWrapper, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        FrameLayout barRow = new FrameLayout(ctx);
        topBarWrapper.addView(barRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, dp(52)));

        backBtn = new FrameLayout(ctx);
        backBtn.setContentDescription("返回");
        backBtn.setOnClickListener(new OnClickListener() {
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
        barRow.addView(backBtn, backLp);

        backIcon = new ImageView(ctx);
        backIcon.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        FrameLayout.LayoutParams backIcLp = new FrameLayout.LayoutParams(dp(22), dp(22));
        backIcLp.gravity = Gravity.CENTER;
        backBtn.addView(backIcon, backIcLp);

        topTitleTv = new TextView(ctx);
        topTitleTv.setText("设置");
        topTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        topTitleTv.setTypeface(Typeface.DEFAULT_BOLD);
        topTitleTv.setSingleLine(true);
        topTitleTv.setGravity(Gravity.CENTER);
        FrameLayout.LayoutParams titleLp = new FrameLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        titleLp.gravity = Gravity.CENTER;
        barRow.addView(topTitleTv, titleLp);

        topBarDivider = new View(ctx);
        topBarWrapper.addView(topBarDivider, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, 1));

        // Scrollable content
        scrollView = new ScrollView(ctx);
        scrollView.setFillViewport(true);
        scrollView.setVerticalScrollBarEnabled(false);
        rootColumn.addView(scrollView, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, 0, 1f));

        container = new LinearLayout(ctx);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setPadding(dp(16), dp(16), dp(16), dp(32));
        scrollView.addView(container, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // 1. Account Card
        container.addView(buildAccountCardSkeleton());

        // 2. Appearance Card
        container.addView(buildAppearanceCardSkeleton());

        // 3, 4, 5. Haptic + Clear Cache + About Clarvy
        container.addView(buildPreferencesCardSkeleton());

        // 6. Logout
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
        avatarTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 19);
        avatarTv.setTypeface(Typeface.DEFAULT_BOLD);
        avatarTv.setTextColor(0xFFFFFFFF);
        avatarTv.setGravity(Gravity.CENTER);
        topRow.addView(avatarTv, new LinearLayout.LayoutParams(dp(48), dp(48)));

        LinearLayout infoCol = new LinearLayout(ctx);
        infoCol.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams infoLp = new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f);
        infoLp.leftMargin = dp(14);
        topRow.addView(infoCol, infoLp);

        userNameTv = new TextView(ctx);
        userNameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16.5f);
        userNameTv.setTypeface(Typeface.DEFAULT_BOLD);
        userNameTv.setSingleLine(true);
        userNameTv.setEllipsize(TextUtils.TruncateAt.END);
        infoCol.addView(userNameTv);

        userEmailTv = new TextView(ctx);
        userEmailTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        userEmailTv.setSingleLine(true);
        userEmailTv.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams eLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        eLp.topMargin = dp(3);
        infoCol.addView(userEmailTv, eLp);

        card.addView(createHairlineDivider(dp(14), dp(12)));

        quotaTv = new TextView(ctx);
        quotaTv.setText("剩余额度 --");
        quotaTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        quotaTv.setTypeface(Typeface.DEFAULT_BOLD);
        ThemePalette.applyTnum(quotaTv);
        card.addView(quotaTv, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        return card;
    }

    private View buildAppearanceCardSkeleton() {
        Context ctx = getContext();
        LinearLayout card = createCardContainer();

        appearanceTitleTv = new TextView(ctx);
        appearanceTitleTv.setText("外观");
        appearanceTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        appearanceTitleTv.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        tLp.bottomMargin = dp(12);
        card.addView(appearanceTitleTv, tLp);

        themeTrack = new LinearLayout(ctx);
        themeTrack.setOrientation(LinearLayout.HORIZONTAL);
        themeTrack.setPadding(dp(3), dp(3), dp(3), dp(3));
        card.addView(themeTrack, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, dp(40)));

        for (int i = 0; i < THEME_MODES.length; i++) {
            final String mode = THEME_MODES[i];
            TextView seg = new TextView(ctx);
            seg.setText(THEME_LABELS[i]);
            seg.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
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

    private View buildPreferencesCardSkeleton() {
        Context ctx = getContext();
        LinearLayout card = createCardContainer();
        card.setPadding(dp(4), dp(4), dp(4), dp(4));

        // 3. Haptic feedback row
        LinearLayout hapticRow = new LinearLayout(ctx);
        hapticRow.setOrientation(LinearLayout.HORIZONTAL);
        hapticRow.setGravity(Gravity.CENTER_VERTICAL);
        hapticRow.setPadding(dp(14), dp(12), dp(12), dp(12));
        card.addView(hapticRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        hapticTitleTv = new TextView(ctx);
        hapticTitleTv.setText("触感反馈");
        hapticTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        hapticRow.addView(hapticTitleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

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
        hapticRow.addView(hapticSwitch);

        View div1 = createHairlineDivider(0, 0);
        LinearLayout.LayoutParams d1Lp = (LinearLayout.LayoutParams) div1.getLayoutParams();
        d1Lp.leftMargin = dp(14);
        d1Lp.rightMargin = dp(14);
        card.addView(div1);

        // 4. Clear cache row (clean single line, no KB or conversation counts exposed)
        clearCacheRow = new LinearLayout(ctx);
        clearCacheRow.setOrientation(LinearLayout.HORIZONTAL);
        clearCacheRow.setGravity(Gravity.CENTER_VERTICAL);
        clearCacheRow.setPadding(dp(14), dp(14), dp(14), dp(14));
        clearCacheRow.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                confirmClearCache();
            }
        });
        card.addView(clearCacheRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        clearCacheTitleTv = new TextView(ctx);
        clearCacheTitleTv.setText("清理缓存");
        clearCacheTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        clearCacheRow.addView(clearCacheTitleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        clearCacheChevron = new ImageView(ctx);
        clearCacheChevron.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        clearCacheRow.addView(clearCacheChevron, new LinearLayout.LayoutParams(dp(18), dp(18)));

        View div2 = createHairlineDivider(0, 0);
        LinearLayout.LayoutParams d2Lp = (LinearLayout.LayoutParams) div2.getLayoutParams();
        d2Lp.leftMargin = dp(14);
        d2Lp.rightMargin = dp(14);
        card.addView(div2);

        // 5. About Clarvy row (hidden developer sheet on 5 taps within 1.5s)
        aboutRow = new LinearLayout(ctx);
        aboutRow.setOrientation(LinearLayout.HORIZONTAL);
        aboutRow.setGravity(Gravity.CENTER_VERTICAL);
        aboutRow.setPadding(dp(14), dp(14), dp(14), dp(14));
        aboutRow.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                handleAboutTap(v);
            }
        });
        card.addView(aboutRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        aboutTitleTv = new TextView(ctx);
        aboutTitleTv.setText("关于从简");
        aboutTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        aboutRow.addView(aboutTitleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        aboutVersionTv = new TextView(ctx);
        aboutVersionTv.setText("v" + APP_VERSION);
        aboutVersionTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        ThemePalette.applyTnum(aboutVersionTv);
        aboutRow.addView(aboutVersionTv);

        return card;
    }

    private View buildLogoutButtonSkeleton() {
        logoutBtn = new TextView(getContext());
        logoutBtn.setText("退出登录");
        logoutBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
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
                LayoutParams.MATCH_PARENT, dp(48));
        lp.topMargin = dp(6);
        logoutBtn.setLayoutParams(lp);
        return logoutBtn;
    }

    // ==================== PUBLIC CONTRACT METHODS ====================

    public void applyTheme(ThemePalette palette) {
        if (palette == null) {
            return;
        }
        this.palette = palette;
        setBackgroundColor(palette.bg);
        topBarWrapper.setBackgroundColor(palette.surface);
        topBarDivider.setBackgroundColor(palette.border);
        backBtn.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(22), palette.accentSoft));
        backIcon.setImageDrawable(new VectorIconDrawable(VectorIconDrawable.ICON_BACK, palette.fg, dp(1.9f)));
        topTitleTv.setTextColor(palette.fg);
        scrollView.setBackgroundColor(palette.bg);

        for (int i = 0; i < cardContainers.size(); i++) {
            LinearLayout card = cardContainers.get(i);
            card.setBackground(ThemePalette.rounded(palette.surface, palette.border, 1, dp(14)));
            card.setElevation(palette.dark ? 0f : dp(1.5f));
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
        userEmailTv.setTextColor(palette.muted);
        quotaTv.setTextColor(palette.fg);

        // Appearance styles
        appearanceTitleTv.setTextColor(palette.fg);
        themeTrack.setBackground(ThemePalette.rounded(palette.sidebar, 0, 0, dp(10)));
        updateThemeSegmentStyles();

        // Preferences & About styles
        hapticTitleTv.setTextColor(palette.fg);
        styleSwitch(hapticSwitch);

        clearCacheRow.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(10), palette.accentSoft));
        clearCacheTitleTv.setTextColor(palette.fg);
        clearCacheChevron.setImageDrawable(new VectorIconDrawable(
                VectorIconDrawable.ICON_CHEVRON_RIGHT, palette.faint, dp(1.8f)));

        aboutRow.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(10), palette.accentSoft));
        aboutTitleTv.setTextColor(palette.fg);
        aboutVersionTv.setTextColor(palette.faint);

        updateLogoutButtonStyle();
    }

    public void applyWindowInsets(int topInset, int bottomInset) {
        topInsetPx = Math.max(0, topInset);
        bottomInsetPx = Math.max(0, bottomInset);
        if (topBarWrapper != null) {
            topBarWrapper.setPadding(0, topInsetPx, 0, 0);
        }
        if (container != null) {
            container.setPadding(dp(16), dp(16), dp(16), dp(32) + bottomInsetPx);
        }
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
        refreshUserProfileSilently();
    }

    // ==================== IN-PLACE DATA BINDING ====================

    private void bindAllDataInPlace() {
        updateAccountViewsInPlace();
        updateThemeSegmentStyles();
        updateLogoutButtonStyle();
    }

    private void updateAccountViewsInPlace() {
        String displayName = userProfile != null ? nonEmpty(userProfile.displayName, "") : "";
        String email = userProfile != null ? nonEmpty(userProfile.email, "") : "";
        String fallbackName = !displayName.isEmpty() ? displayName : (!email.isEmpty() ? email : "从简用户");

        avatarTv.setText(extractInitial(fallbackName));
        userNameTv.setText(fallbackName);
        userEmailTv.setText(!email.isEmpty() ? email : "已登录");

        String credits = userProfile != null ? nonEmpty(userProfile.credits, "") : "";
        quotaTv.setText(!credits.isEmpty() ? ("剩余额度 " + credits) : "剩余额度 --");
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

    private void updateLogoutButtonStyle() {
        logoutBtn.setText(loggingOut ? "正在退出…" : "退出登录");
        logoutBtn.setTextColor(palette.danger);
        logoutBtn.setEnabled(!loggingOut);
        logoutBtn.setAlpha(loggingOut ? 0.55f : 1f);
        logoutBtn.setBackground(ThemePalette.rippleRounded(
                palette.dangerSoft, 0, 0, dp(14), palette.dangerSoft));
    }

    private void refreshUserProfileSilently() {
        if (api == null || refreshingUser) {
            return;
        }
        refreshingUser = true;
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
                            updateAccountViewsInPlace();
                        }
                    }
                });
            }

            @Override
            public void onError(int statusCode, String code, String message) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        refreshingUser = false;
                    }
                });
            }
        });
    }

    // ==================== HIDDEN DEVELOPER EASTER EGG (5 TAPS / 1.5s) ====================

    private void handleAboutTap(View v) {
        long now = SystemClock.elapsedRealtime();
        aboutTapTimestamps.add(now);
        while (!aboutTapTimestamps.isEmpty()
                && (now - aboutTapTimestamps.get(0)) > DEV_EASTER_EGG_WINDOW_MS) {
            aboutTapTimestamps.remove(0);
        }
        if (aboutTapTimestamps.size() >= DEV_EASTER_EGG_TAPS) {
            aboutTapTimestamps.clear();
            ThemePalette.hapticConfirm(v);
            showDeveloperSheet();
        }
    }

    private void showDeveloperSheet() {
        final Context ctx = getContext();
        final Dialog sheet = new Dialog(ctx);
        sheet.requestWindowFeature(Window.FEATURE_NO_TITLE);

        LinearLayout sheetRoot = new LinearLayout(ctx);
        sheetRoot.setOrientation(LinearLayout.VERTICAL);
        float r = dp(20);
        sheetRoot.setBackground(ThemePalette.roundedRadii(
                palette.surface, palette.border, 1,
                new float[] { r, r, r, r, 0f, 0f, 0f, 0f }));

        // Handle
        View handle = new View(ctx);
        handle.setBackground(ThemePalette.rounded(palette.borderStrong, 0, 0, dp(2)));
        LinearLayout.LayoutParams hLp = new LinearLayout.LayoutParams(dp(36), dp(4));
        hLp.gravity = Gravity.CENTER_HORIZONTAL;
        hLp.topMargin = dp(10);
        hLp.bottomMargin = dp(8);
        sheetRoot.addView(handle, hLp);

        // Header
        LinearLayout header = new LinearLayout(ctx);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(dp(20), dp(4), dp(14), dp(12));
        sheetRoot.addView(header, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        TextView titleTv = new TextView(ctx);
        titleTv.setText("开发者选项");
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16.5f);
        titleTv.setTypeface(Typeface.DEFAULT_BOLD);
        titleTv.setTextColor(palette.fg);
        header.addView(titleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        TextView closeBtn = new TextView(ctx);
        closeBtn.setText("关闭");
        closeBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        closeBtn.setTextColor(palette.muted);
        closeBtn.setPadding(dp(10), dp(6), dp(10), dp(6));
        closeBtn.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(8), palette.accentSoft));
        closeBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                sheet.dismiss();
            }
        });
        header.addView(closeBtn);

        View topDiv = new View(ctx);
        topDiv.setBackgroundColor(palette.border);
        sheetRoot.addView(topDiv, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 1));

        ScrollView bodyScroll = new ScrollView(ctx);
        bodyScroll.setVerticalScrollBarEnabled(false);
        LinearLayout body = new LinearLayout(ctx);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(20), dp(16), dp(20), dp(22) + bottomInsetPx);
        bodyScroll.addView(body, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
        sheetRoot.addView(bodyScroll, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Part 1: Connection Status + Reconnect
        LinearLayout connCard = new LinearLayout(ctx);
        connCard.setOrientation(LinearLayout.VERTICAL);
        connCard.setPadding(dp(14), dp(12), dp(14), dp(12));
        connCard.setBackground(ThemePalette.rounded(palette.bg, palette.border, 1, dp(12)));
        LinearLayout.LayoutParams ccLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        ccLp.bottomMargin = dp(16);
        body.addView(connCard, ccLp);

        LinearLayout connRow = new LinearLayout(ctx);
        connRow.setOrientation(LinearLayout.HORIZONTAL);
        connRow.setGravity(Gravity.CENTER_VERTICAL);
        connCard.addView(connRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        TextView connLabel = new TextView(ctx);
        connLabel.setText("连接状态");
        connLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        connLabel.setTextColor(palette.muted);
        connRow.addView(connLabel, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        final View connDot = createStatusDot(palette.faint);
        connRow.addView(connDot);

        final TextView connStateTv = new TextView(ctx);
        connStateTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        connStateTv.setTypeface(Typeface.DEFAULT_BOLD);
        connStateTv.setTextColor(palette.fg);
        LinearLayout.LayoutParams csLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        csLp.leftMargin = dp(7);
        connRow.addView(connStateTv, csLp);

        final TextView currentServiceTv = new TextView(ctx);
        currentServiceTv.setText("当前服务：" + HumanCopy.serverDisplayName(getCurrentBaseUrl()));
        currentServiceTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        currentServiceTv.setTextColor(palette.faint);
        LinearLayout.LayoutParams curLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        curLp.topMargin = dp(6);
        connCard.addView(currentServiceTv, curLp);

        final Runnable refreshConnUi = new Runnable() {
            @Override
            public void run() {
                ChatStreamController.ConnectionState wsState = stream != null
                        ? stream.getState()
                        : ChatStreamController.ConnectionState.DISCONNECTED;
                if (wsState == ChatStreamController.ConnectionState.READY) {
                    setDotColor(connDot, palette.success);
                    connStateTv.setText("正常");
                } else if (wsState == ChatStreamController.ConnectionState.CONNECTING
                        || wsState == ChatStreamController.ConnectionState.RECONNECTING) {
                    setDotColor(connDot, palette.accent);
                    connStateTv.setText("连接中");
                } else if (wsState == ChatStreamController.ConnectionState.COLD_START) {
                    setDotColor(connDot, palette.warning);
                    connStateTv.setText("准备中");
                } else {
                    setDotColor(connDot, palette.faint);
                    connStateTv.setText("未连接");
                }
                currentServiceTv.setText("当前服务：" + HumanCopy.serverDisplayName(getCurrentBaseUrl()));
            }
        };
        refreshConnUi.run();

        TextView reconnectBtn = new TextView(ctx);
        reconnectBtn.setText("重新连接");
        reconnectBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        reconnectBtn.setTypeface(Typeface.DEFAULT_BOLD);
        reconnectBtn.setTextColor(palette.accent);
        reconnectBtn.setGravity(Gravity.CENTER);
        reconnectBtn.setBackground(ThemePalette.rippleRounded(
                palette.accentSoft, 0, 0, dp(10), palette.accentSoft));
        reconnectBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (stream != null) {
                    stream.disconnect();
                    stream.connect();
                }
                refreshConnUi.run();
                showToast("正在重新连接…");
                mainHandler.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        if (sheet.isShowing()) {
                            refreshConnUi.run();
                        }
                    }
                }, 1200L);
            }
        });
        LinearLayout.LayoutParams recLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, dp(40));
        recLp.topMargin = dp(12);
        connCard.addView(reconnectBtn, recLp);

        // Part 2: Switch Service
        TextView srvHdr = new TextView(ctx);
        srvHdr.setText("切换服务");
        srvHdr.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        srvHdr.setTypeface(Typeface.DEFAULT_BOLD);
        srvHdr.setTextColor(palette.muted);
        body.addView(srvHdr);

        final List<Models.ServerPreset> presets = store != null ? store.getServerPresets() : null;
        final String currentUrl = getCurrentBaseUrl();
        int initialSelected = -1;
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

        final LinearLayout customSection = new LinearLayout(ctx);
        customSection.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams cusLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cusLp.topMargin = dp(10);
        body.addView(customSection, cusLp);

        final EditText urlInput = new EditText(ctx);
        urlInput.setText(initialSelected == -1 ? currentUrl : "");
        urlInput.setHint("输入自定义服务地址（https://...）");
        urlInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        urlInput.setTextColor(palette.fg);
        urlInput.setHintTextColor(palette.faint);
        urlInput.setSingleLine(true);
        urlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        urlInput.setBackground(ThemePalette.rounded(palette.bg, palette.borderStrong, 1, dp(10)));
        urlInput.setPadding(dp(12), dp(11), dp(12), dp(11));
        customSection.addView(urlInput, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Health test row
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
        testStatusTv.setText("可点击测试所选服务");
        testStatusTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        testStatusTv.setTextColor(palette.faint);
        LinearLayout.LayoutParams tsLp = new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f);
        tsLp.leftMargin = dp(8);
        testRow.addView(testStatusTv, tsLp);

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
                String targetUrl = resolveSelectedServerUrl(presets, selectedIndex[0], urlInput);
                if (targetUrl.isEmpty()) {
                    setDotColor(testDot, palette.danger);
                    testStatusTv.setText("请输入有效的服务地址");
                    testStatusTv.setTextColor(palette.danger);
                    return;
                }
                setDotColor(testDot, palette.warning);
                testStatusTv.setText("正在测试…");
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
                                if (!sheet.isShowing()) {
                                    return;
                                }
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
                                if (!sheet.isShowing()) {
                                    return;
                                }
                                setDotColor(testDot, palette.danger);
                                testStatusTv.setText("暂不可用");
                                testStatusTv.setTextColor(palette.danger);
                            }
                        });
                    }
                });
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
                                testStatusTv.setText("可点击测试所选服务");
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
                        testStatusTv.setText("可点击测试所选服务");
                        testStatusTv.setTextColor(palette.faint);
                        renderOptions[0].run();
                    }
                }));
                customSection.setVisibility(customActive ? View.VISIBLE : View.GONE);
            }
        };
        renderOptions[0].run();

        // Confirm switch service button
        TextView applyServerBtn = new TextView(ctx);
        applyServerBtn.setText("确认切换服务");
        applyServerBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        applyServerBtn.setTypeface(Typeface.DEFAULT_BOLD);
        applyServerBtn.setTextColor(palette.primaryFg);
        applyServerBtn.setGravity(Gravity.CENTER);
        applyServerBtn.setBackground(ThemePalette.rippleRounded(
                palette.primary, 0, 0, dp(12), palette.accentSoft));
        applyServerBtn.setOnClickListener(new OnClickListener() {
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
                sheet.dismiss();
                if (host != null) {
                    host.onServerChanged(normalized);
                }
                showToast("已切换至" + HumanCopy.serverDisplayName(normalized));
            }
        });
        LinearLayout.LayoutParams applyLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, dp(44));
        applyLp.topMargin = dp(16);
        body.addView(applyServerBtn, applyLp);

        sheet.setContentView(sheetRoot);
        Window win = sheet.getWindow();
        if (win != null) {
            win.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            win.setGravity(Gravity.BOTTOM);
            win.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            win.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        }
        sheet.show();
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
            ImageView check = new ImageView(ctx);
            check.setImageDrawable(new VectorIconDrawable(
                    VectorIconDrawable.ICON_CHECK, palette.accent, dp(2f)));
            row.addView(check, new LinearLayout.LayoutParams(dp(18), dp(18)));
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

    // ==================== CLEAR CACHE & LOGOUT ====================

    private void confirmClearCache() {
        ClarvyDialogs.showConfirm(
                getContext(),
                palette,
                "清理缓存",
                "将清理本地消息与图片缓存，不影响云端对话与登录状态，确定要清理吗？",
                "取消",
                "清理",
                false,
                new Runnable() {
                    @Override
                    public void run() {
                        final Context appCtx = getContext().getApplicationContext();
                        if (host != null) {
                            host.onClearImageCache();
                        }
                        if (!settingsIoExecutor.isShutdown()) {
                            settingsIoExecutor.execute(new Runnable() {
                                @Override
                                public void run() {
                                    if (store != null) {
                                        store.clearCaches();
                                    }
                                    clearSharedMediaDir(appCtx);
                                    runOnUi(new Runnable() {
                                        @Override
                                        public void run() {
                                            showToast("已清理本地缓存");
                                        }
                                    });
                                }
                            });
                        }
                    }
                });
    }

    private static void clearSharedMediaDir(Context ctx) {
        if (ctx == null) {
            return;
        }
        File cacheDir = ctx.getCacheDir();
        if (cacheDir == null) {
            return;
        }
        File sharedDir = new File(cacheDir, "shared_media");
        if (sharedDir.isDirectory()) {
            deleteChildrenRecursively(sharedDir);
        }
    }

    private static void deleteChildrenRecursively(File dir) {
        try {
            File[] files = dir.listFiles();
            if (files != null) {
                for (int i = 0; i < files.length; i++) {
                    File f = files[i];
                    if (f == null) {
                        continue;
                    }
                    if (f.isDirectory()) {
                        deleteChildrenRecursively(f);
                        f.delete();
                    } else if (f.isFile()) {
                        f.delete();
                    }
                }
            }
        } catch (Exception ignored) {
        }
    }

    private void confirmLogout() {
        ClarvyDialogs.showConfirm(
                getContext(),
                palette,
                "退出登录",
                "退出后需要重新登录当前账号，确定要退出吗？",
                "取消",
                "退出登录",
                true,
                new Runnable() {
                    @Override
                    public void run() {
                        performLogout();
                    }
                });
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
                    if (!settingsIoExecutor.isShutdown()) {
                        settingsIoExecutor.execute(new Runnable() {
                            @Override
                            public void run() {
                                try {
                                    cm.flush();
                                } catch (Exception ignored) {
                                }
                            }
                        });
                    }
                } catch (Exception ignored) {
                }
                if (stream != null) {
                    stream.resetAll();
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
                runOnUi(finalizeLocalLogout);
            }
        });
    }

    // ==================== UI HELPERS ====================

    private LinearLayout createCardContainer() {
        LinearLayout card = new LinearLayout(getContext());
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(16), dp(15), dp(16), dp(15));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(14);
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
        int end = trimmed.offsetByCodePoints(0, 1);
        return trimmed.substring(0, end).toUpperCase(Locale.US);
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

    // ==================== CRISP VECTOR ICONS (API 24+ PURE JAVA) ====================

    private static final class VectorIconDrawable extends Drawable {
        static final int ICON_BACK = 1;
        static final int ICON_CHEVRON_RIGHT = 2;
        static final int ICON_CHECK = 3;

        private final int kind;
        private final Paint paint;
        private final Path path = new Path();

        VectorIconDrawable(int kind, int color, float strokePx) {
            this.kind = kind;
            this.paint = new Paint(Paint.ANTI_ALIAS_FLAG);
            this.paint.setStyle(Paint.Style.STROKE);
            this.paint.setColor(color);
            this.paint.setStrokeWidth(strokePx);
            this.paint.setStrokeCap(Paint.Cap.ROUND);
            this.paint.setStrokeJoin(Paint.Join.ROUND);
        }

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
            } else if (kind == ICON_CHECK) {
                path.moveTo(ox + 5.5f * sx, oy + 12.5f * sy);
                path.lineTo(ox + 10.2f * sx, oy + 17.2f * sy);
                path.lineTo(ox + 19f * sx, oy + 7.2f * sy);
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
