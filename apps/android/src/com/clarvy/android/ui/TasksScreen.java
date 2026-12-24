package com.clarvy.android.ui;

import android.app.DatePickerDialog;
import android.app.Dialog;
import android.app.TimePickerDialog;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.CompoundButton;
import android.widget.DatePicker;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.TimePicker;
import android.widget.Toast;

import com.clarvy.android.model.HumanCopy;
import com.clarvy.android.model.Models;
import com.clarvy.android.net.ClarvyApiClient;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Consumer-grade full-screen secondary page for Pending Confirmations & Scheduled Reminders.
 * Two clean sections only: "待确认" and "日程提醒". Zero Jira board, zero Cron expressions, zero运维 jargon.
 */
public final class TasksScreen extends FrameLayout {

    public interface Host {
        void onBack();
        void onPendingCountChanged(int count);
    }

    private static final int SECTION_PENDING = 0;
    private static final int SECTION_REMINDERS = 1;

    private static final long REFRESH_THROTTLE_MS = 15_000L;

    private static final int FREQ_ONCE = 0;
    private static final int FREQ_DAILY = 1;
    private static final int FREQ_WEEKDAYS = 2;
    private static final int FREQ_WEEKLY = 3;

    private static final String[] FREQ_LABELS = new String[] {
            "仅一次", "每天", "工作日", "每周"
    };
    private static final String[] WEEKDAY_LABELS = new String[] {
            "一", "二", "三", "四", "五", "六", "日"
    };
    private static final int[] WEEKDAY_CRON_VALUES = new int[] {
            1, 2, 3, 4, 5, 6, 0
    };

    private static final ThreadLocal<SimpleDateFormat> MONTH_DAY_TIME_FMT = new ThreadLocal<SimpleDateFormat>() {
        @Override
        protected SimpleDateFormat initialValue() {
            return new SimpleDateFormat("M月d日 HH:mm", Locale.CHINA);
        }
    };

    private final ClarvyApiClient api;
    private final Host host;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private ThemePalette palette;

    private int activeSection = SECTION_PENDING;
    private int topInsetPx = 0;
    private int bottomInsetPx = 0;

    private final List<Models.PendingDecision> pendingDecisions = new ArrayList<Models.PendingDecision>();
    private final List<Models.CronJob> reminders = new ArrayList<Models.CronJob>();
    private final Set<String> busyIds = new HashSet<String>();

    private boolean loadingPending = false;
    private boolean loadingReminders = false;
    private long lastPendingFetchMs = 0L;
    private long lastRemindersFetchMs = 0L;
    private String errorPending = "";
    private String errorReminders = "";

    // Fixed layout views
    private LinearLayout rootColumn;
    private LinearLayout topBarWrapper;
    private FrameLayout topBarRow;
    private FrameLayout backBtn;
    private ImageView backIcon;
    private TextView topTitleTv;
    private LinearLayout topActionsRow;
    private FrameLayout refreshBtn;
    private ImageView refreshIcon;
    private TextView newReminderBtn;
    private View topBarDivider;

    private FrameLayout segmentBarWrapper;
    private LinearLayout segmentedTrack;
    private TextView tabPendingBtn;
    private TextView tabRemindersBtn;

    private ScrollView contentScroll;
    private LinearLayout contentContainer;

    public TasksScreen(Context ctx, ClarvyApiClient api, ThemePalette palette, Host host) {
        super(ctx);
        this.api = api;
        this.palette = palette;
        this.host = host;

        buildSkeleton();
        applyTheme(palette);
        refreshAll();
    }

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

        topBarRow = new FrameLayout(ctx);
        topBarWrapper.addView(topBarRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, dp(52)));

        // Left: Back arrow button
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
        topBarRow.addView(backBtn, backLp);

        backIcon = new ImageView(ctx);
        backIcon.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        FrameLayout.LayoutParams backIconLp = new FrameLayout.LayoutParams(dp(22), dp(22));
        backIconLp.gravity = Gravity.CENTER;
        backBtn.addView(backIcon, backIconLp);

        // Center: Page title
        topTitleTv = new TextView(ctx);
        topTitleTv.setText("待确认与提醒");
        topTitleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16.5f);
        topTitleTv.setTypeface(Typeface.DEFAULT_BOLD);
        topTitleTv.setSingleLine(true);
        topTitleTv.setEllipsize(TextUtils.TruncateAt.END);
        topTitleTv.setGravity(Gravity.CENTER);
        FrameLayout.LayoutParams titleLp = new FrameLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        titleLp.gravity = Gravity.CENTER;
        topBarRow.addView(topTitleTv, titleLp);

        // Right: Manual refresh icon button (bypasses 15s auto-throttle) + "+ 新建提醒" primary button
        topActionsRow = new LinearLayout(ctx);
        topActionsRow.setOrientation(LinearLayout.HORIZONTAL);
        topActionsRow.setGravity(Gravity.CENTER_VERTICAL);
        FrameLayout.LayoutParams actionsLp = new FrameLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        actionsLp.gravity = Gravity.END | Gravity.CENTER_VERTICAL;
        actionsLp.rightMargin = dp(10);
        topBarRow.addView(topActionsRow, actionsLp);

        refreshBtn = new FrameLayout(ctx);
        refreshBtn.setContentDescription("手动刷新");
        refreshBtn.setClickable(true);
        refreshBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                forceRefresh();
            }
        });
        LinearLayout.LayoutParams refLp = new LinearLayout.LayoutParams(dp(36), dp(36));
        refLp.rightMargin = dp(6);
        topActionsRow.addView(refreshBtn, refLp);

        refreshIcon = new ImageView(ctx);
        refreshIcon.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        FrameLayout.LayoutParams riLp = new FrameLayout.LayoutParams(dp(18), dp(18));
        riLp.gravity = Gravity.CENTER;
        refreshBtn.addView(refreshIcon, riLp);

        newReminderBtn = new TextView(ctx);
        newReminderBtn.setText("+ 新建提醒");
        newReminderBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        newReminderBtn.setTypeface(ThemePalette.FONT_SANS_BOLD);
        newReminderBtn.setGravity(Gravity.CENTER);
        newReminderBtn.setSingleLine(true);
        newReminderBtn.setPadding(dp(11), dp(6), dp(11), dp(6));
        newReminderBtn.setMinHeight(dp(34));
        newReminderBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                showCreateReminderSheet();
            }
        });
        topActionsRow.addView(newReminderBtn, new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));

        topBarDivider = new View(ctx);
        topBarWrapper.addView(topBarDivider, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, 1));

        // Two-segment pill switcher
        segmentBarWrapper = new FrameLayout(ctx);
        segmentBarWrapper.setPadding(dp(16), dp(12), dp(16), dp(6));
        rootColumn.addView(segmentBarWrapper, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        segmentedTrack = new LinearLayout(ctx);
        segmentedTrack.setOrientation(LinearLayout.HORIZONTAL);
        segmentedTrack.setPadding(dp(3), dp(3), dp(3), dp(3));
        segmentBarWrapper.addView(segmentedTrack, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, dp(40)));

        tabPendingBtn = createSegmentTab("待确认", SECTION_PENDING);
        tabRemindersBtn = createSegmentTab("日程提醒", SECTION_REMINDERS);
        segmentedTrack.addView(tabPendingBtn, new LinearLayout.LayoutParams(
                0, LayoutParams.MATCH_PARENT, 1f));
        segmentedTrack.addView(tabRemindersBtn, new LinearLayout.LayoutParams(
                0, LayoutParams.MATCH_PARENT, 1f));

        // Scrollable content area
        contentScroll = new ScrollView(ctx);
        contentScroll.setFillViewport(true);
        contentScroll.setVerticalScrollBarEnabled(false);
        rootColumn.addView(contentScroll, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, 0, 1f));

        contentContainer = new LinearLayout(ctx);
        contentContainer.setOrientation(LinearLayout.VERTICAL);
        contentContainer.setPadding(dp(16), dp(10), dp(16), dp(28));
        contentScroll.addView(contentContainer, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
    }

    private TextView createSegmentTab(String label, final int sectionIndex) {
        TextView tv = new TextView(getContext());
        tv.setText(label);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        tv.setGravity(Gravity.CENTER);
        tv.setSingleLine(true);
        tv.setEllipsize(TextUtils.TruncateAt.END);
        ThemePalette.applyTnum(tv);
        tv.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                if (activeSection != sectionIndex) {
                    ThemePalette.hapticLight(v);
                    openSection(sectionIndex);
                }
            }
        });
        return tv;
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
        segmentBarWrapper.setBackgroundColor(palette.bg);
        contentScroll.setBackgroundColor(palette.bg);

        backBtn.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(22), palette.accentSoft));
        backIcon.setImageDrawable(new VectorIconDrawable(VectorIconDrawable.ICON_BACK, palette.fg, dp(1.9f)));
        topTitleTv.setTextColor(palette.fg);

        refreshBtn.setBackground(ThemePalette.rippleRounded(palette.hover, palette.border, 1, dp(999), palette.active));
        refreshIcon.setImageDrawable(new VectorIconDrawable(VectorIconDrawable.ICON_REFRESH, palette.muted, dp(1.8f)));

        newReminderBtn.setTextColor(palette.primaryFg);
        newReminderBtn.setBackground(ThemePalette.rippleRounded(
                palette.primary, 0, 0, dp(999), palette.active));

        updateSegmentStyles();
        renderActiveSection();
    }

    public void forceRefresh() {
        lastPendingFetchMs = 0L;
        lastRemindersFetchMs = 0L;
        loadPendingDecisions(true);
        loadReminders(true);
        showToast("正在刷新…");
    }

    public void applyWindowInsets(int topInset, int bottomInset) {
        topInsetPx = Math.max(0, topInset);
        bottomInsetPx = Math.max(0, bottomInset);
        if (topBarWrapper != null) {
            topBarWrapper.setPadding(0, topInsetPx, 0, 0);
        }
        if (contentContainer != null) {
            contentContainer.setPadding(dp(16), dp(10), dp(16), dp(28) + bottomInsetPx);
        }
    }

    public void refreshAll() {
        loadPendingDecisions(false);
        loadReminders(false);
    }

    public void openSection(int sectionIndex) {
        int normalized = (sectionIndex == SECTION_REMINDERS) ? SECTION_REMINDERS : SECTION_PENDING;
        activeSection = normalized;
        updateSegmentStyles();
        renderActiveSection();
        if (activeSection == SECTION_PENDING) {
            loadPendingDecisions(false);
        } else {
            loadReminders(false);
        }
    }

    // ==================== DATA LOADING ====================

    private void loadPendingDecisions(boolean force) {
        if (api == null || loadingPending) {
            return;
        }
        long now = System.currentTimeMillis();
        if (!force && lastPendingFetchMs > 0L && (now - lastPendingFetchMs) < REFRESH_THROTTLE_MS) {
            return;
        }
        loadingPending = true;
        errorPending = "";
        if (activeSection == SECTION_PENDING && pendingDecisions.isEmpty()) {
            renderActiveSection();
        }
        api.listPendingDecisions(new ClarvyApiClient.Callback<List<Models.PendingDecision>>() {
            @Override
            public void onSuccess(final List<Models.PendingDecision> data) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        loadingPending = false;
                        lastPendingFetchMs = System.currentTimeMillis();
                        errorPending = "";
                        pendingDecisions.clear();
                        if (data != null) {
                            pendingDecisions.addAll(data);
                        }
                        notifyPendingCount();
                        updateSegmentStyles();
                        if (activeSection == SECTION_PENDING) {
                            renderActiveSection();
                        }
                    }
                });
            }

            @Override
            public void onError(final int statusCode, final String code, final String message) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        loadingPending = false;
                        errorPending = HumanCopy.friendlyError(statusCode, code, message);
                        if (activeSection == SECTION_PENDING) {
                            renderActiveSection();
                        }
                    }
                });
            }
        });
    }

    private void loadReminders(boolean force) {
        if (api == null || loadingReminders) {
            return;
        }
        long now = System.currentTimeMillis();
        if (!force && lastRemindersFetchMs > 0L && (now - lastRemindersFetchMs) < REFRESH_THROTTLE_MS) {
            return;
        }
        loadingReminders = true;
        errorReminders = "";
        if (activeSection == SECTION_REMINDERS && reminders.isEmpty()) {
            renderActiveSection();
        }
        api.listCronJobs(new ClarvyApiClient.Callback<List<Models.CronJob>>() {
            @Override
            public void onSuccess(final List<Models.CronJob> data) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        loadingReminders = false;
                        lastRemindersFetchMs = System.currentTimeMillis();
                        errorReminders = "";
                        reminders.clear();
                        if (data != null) {
                            reminders.addAll(data);
                        }
                        if (activeSection == SECTION_REMINDERS) {
                            renderActiveSection();
                        }
                    }
                });
            }

            @Override
            public void onError(final int statusCode, final String code, final String message) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        loadingReminders = false;
                        errorReminders = HumanCopy.friendlyError(statusCode, code, message);
                        if (activeSection == SECTION_REMINDERS) {
                            renderActiveSection();
                        }
                    }
                });
            }
        });
    }

    private void notifyPendingCount() {
        if (host != null) {
            host.onPendingCountChanged(pendingDecisions.size());
        }
    }

    // ==================== SEGMENT & CONTENT RENDERING ====================

    private void updateSegmentStyles() {
        segmentedTrack.setBackground(ThemePalette.rounded(palette.sidebar, 0, 0, dp(10)));
        int count = pendingDecisions.size();
        tabPendingBtn.setText(count > 0 ? ("待确认 (" + count + ")") : "待确认");
        tabRemindersBtn.setText("日程提醒");

        styleSegmentButton(tabPendingBtn, activeSection == SECTION_PENDING);
        styleSegmentButton(tabRemindersBtn, activeSection == SECTION_REMINDERS);
    }

    private void styleSegmentButton(TextView btn, boolean active) {
        if (active) {
            btn.setBackground(ThemePalette.rounded(palette.surface, palette.border, 1, dp(8)));
            btn.setTextColor(palette.fg);
            btn.setTypeface(Typeface.DEFAULT_BOLD);
            btn.setElevation(palette.dark ? 0f : dp(1));
        } else {
            btn.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(8), palette.accentSoft));
            btn.setTextColor(palette.muted);
            btn.setTypeface(Typeface.DEFAULT);
            btn.setElevation(0f);
        }
    }

    private void renderActiveSection() {
        contentContainer.removeAllViews();
        if (activeSection == SECTION_PENDING) {
            renderPendingSection();
        } else {
            renderRemindersSection();
        }
    }

    // ==================== SECTION 0: PENDING CONFIRMATIONS ====================

    private void renderPendingSection() {
        if (!errorPending.isEmpty()) {
            contentContainer.addView(createErrorBanner(errorPending, new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    loadPendingDecisions(true);
                }
            }));
        }

        if (loadingPending && pendingDecisions.isEmpty()) {
            contentContainer.addView(createEmptyCard(
                    VectorIconDrawable.ICON_CLOCK,
                    "正在加载…",
                    "请稍候"));
            return;
        }

        if (pendingDecisions.isEmpty()) {
            contentContainer.addView(createEmptyCard(
                    VectorIconDrawable.ICON_CHECK_CIRCLE,
                    "暂无待确认事项",
                    "需要你同意的操作会显示在这里"));
            return;
        }

        for (int i = 0; i < pendingDecisions.size(); i++) {
            contentContainer.addView(buildPendingCard(pendingDecisions.get(i)));
        }
    }

    private View buildPendingCard(final Models.PendingDecision item) {
        Context ctx = getContext();
        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(16), dp(15), dp(16), dp(15));
        card.setBackground(ThemePalette.rounded(palette.surface, palette.border, 1, dp(14)));
        card.setElevation(palette.dark ? 0f : dp(1.5f));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = dp(12);
        card.setLayoutParams(cardLp);

        // Header row: subtle warm indicator dot + title + relative time
        LinearLayout headerRow = new LinearLayout(ctx);
        headerRow.setOrientation(LinearLayout.HORIZONTAL);
        headerRow.setGravity(Gravity.CENTER_VERTICAL);
        card.addView(headerRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        View dot = new View(ctx);
        dot.setBackground(ThemePalette.circle(palette.warning, 0, 0));
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(8), dp(8));
        dotLp.rightMargin = dp(8);
        headerRow.addView(dot, dotLp);

        TextView titleTv = new TextView(ctx);
        titleTv.setText(nonEmpty(item.title, "需要你的确认"));
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f);
        titleTv.setTypeface(Typeface.DEFAULT_BOLD);
        titleTv.setTextColor(palette.fg);
        headerRow.addView(titleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        String relTime = HumanCopy.formatChineseRelativeTime(item.createdAt);
        if (!isEmpty(relTime)) {
            TextView timeTv = new TextView(ctx);
            timeTv.setText(relTime);
            timeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            timeTv.setTextColor(palette.faint);
            ThemePalette.applyTnum(timeTv);
            LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            tLp.leftMargin = dp(8);
            headerRow.addView(timeTv, tLp);
        }

        // Human-readable summary only (never expose raw JSON / monospace logs)
        String humanSummary = resolveHumanSummary(item);
        if (!isEmpty(humanSummary)) {
            TextView summaryTv = new TextView(ctx);
            summaryTv.setText(humanSummary);
            summaryTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            summaryTv.setTextColor(palette.muted);
            summaryTv.setLineSpacing(0f, 1.45f);
            LinearLayout.LayoutParams sumLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            sumLp.topMargin = dp(8);
            card.addView(summaryTv, sumLp);
        }

        // Action buttons: 拒绝 / 同意
        boolean isBusy = busyIds.contains("pending:" + item.id);
        LinearLayout actions = new LinearLayout(ctx);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams actLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        actLp.topMargin = dp(14);
        card.addView(actions, actLp);

        TextView rejectBtn = createActionButton(isBusy ? "处理中…" : "拒绝", false, false);
        rejectBtn.setEnabled(!isBusy);
        rejectBtn.setAlpha(isBusy ? 0.55f : 1f);
        rejectBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                resolveDecision(item, false);
            }
        });
        actions.addView(rejectBtn, new LinearLayout.LayoutParams(0, dp(40), 1f));

        TextView approveBtn = createActionButton(isBusy ? "处理中…" : "同意", true, false);
        approveBtn.setEnabled(!isBusy);
        approveBtn.setAlpha(isBusy ? 0.55f : 1f);
        approveBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                resolveDecision(item, true);
            }
        });
        LinearLayout.LayoutParams approveLp = new LinearLayout.LayoutParams(0, dp(40), 1f);
        approveLp.leftMargin = dp(10);
        actions.addView(approveBtn, approveLp);

        return card;
    }

    private String resolveHumanSummary(Models.PendingDecision item) {
        if (item == null) {
            return "";
        }
        if (!isEmpty(item.summary) && !looksLikeRawJson(item.summary)) {
            return item.summary.trim();
        }
        if (!isEmpty(item.detail) && !looksLikeRawJson(item.detail)
                && !item.detail.trim().equals(item.title != null ? item.title.trim() : "")) {
            String clean = item.detail.trim();
            return clean.length() > 160 ? (clean.substring(0, 160) + "…") : clean;
        }
        return "助手请求执行此项操作，请确认是否继续。";
    }

    private static boolean looksLikeRawJson(String text) {
        if (text == null) {
            return false;
        }
        String t = text.trim();
        return (t.startsWith("{") && t.endsWith("}"))
                || (t.startsWith("[") && t.endsWith("]"))
                || (t.contains("\":") && t.contains("{"));
    }

    private void resolveDecision(final Models.PendingDecision item, final boolean approve) {
        final String key = "pending:" + item.id;
        if (busyIds.contains(key) || api == null) {
            return;
        }
        busyIds.add(key);
        renderActiveSection();

        api.resolvePendingDecision(item.id, approve, "", new ClarvyApiClient.Callback<Boolean>() {
            @Override
            public void onSuccess(Boolean data) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        busyIds.remove(key);
                        for (int i = 0; i < pendingDecisions.size(); i++) {
                            if (item.id.equals(pendingDecisions.get(i).id)) {
                                pendingDecisions.remove(i);
                                break;
                            }
                        }
                        notifyPendingCount();
                        updateSegmentStyles();
                        renderActiveSection();
                        showToast(approve ? "已同意" : "已拒绝");
                    }
                });
            }

            @Override
            public void onError(final int statusCode, final String code, final String message) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        busyIds.remove(key);
                        renderActiveSection();
                        showToast(HumanCopy.friendlyError(statusCode, code, message));
                    }
                });
            }
        });
    }

    // ==================== SECTION 1: SCHEDULED REMINDERS ====================

    private void renderRemindersSection() {
        if (!errorReminders.isEmpty()) {
            contentContainer.addView(createErrorBanner(errorReminders, new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    loadReminders(true);
                }
            }));
        }

        if (loadingReminders && reminders.isEmpty()) {
            contentContainer.addView(createEmptyCard(
                    VectorIconDrawable.ICON_CLOCK,
                    "正在加载…",
                    "请稍候"));
            return;
        }

        if (reminders.isEmpty()) {
            contentContainer.addView(createEmptyCard(
                    VectorIconDrawable.ICON_BELL,
                    "暂无日程提醒",
                    "点击右上角「+ 新建提醒」，按时为你准备内容或发送提醒"));
            return;
        }

        for (int i = 0; i < reminders.size(); i++) {
            contentContainer.addView(buildReminderCard(reminders.get(i)));
        }
    }

    private View buildReminderCard(final Models.CronJob job) {
        Context ctx = getContext();
        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(16), dp(15), dp(16), dp(13));
        card.setBackground(ThemePalette.rounded(palette.surface, palette.border, 1, dp(14)));
        card.setElevation(palette.dark ? 0f : dp(1.5f));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = dp(12);
        card.setLayoutParams(cardLp);

        // Top row: natural Chinese schedule time + Switch
        LinearLayout topRow = new LinearLayout(ctx);
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        card.addView(topRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        ImageView clockIcon = new ImageView(ctx);
        clockIcon.setImageDrawable(new VectorIconDrawable(
                VectorIconDrawable.ICON_CLOCK,
                job.enabled ? palette.accent : palette.faint,
                dp(1.8f)));
        LinearLayout.LayoutParams iconLp = new LinearLayout.LayoutParams(dp(16), dp(16));
        iconLp.rightMargin = dp(7);
        topRow.addView(clockIcon, iconLp);

        TextView scheduleTv = new TextView(ctx);
        scheduleTv.setText(formatReminderSchedule(job));
        scheduleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        scheduleTv.setTypeface(Typeface.DEFAULT_BOLD);
        scheduleTv.setTextColor(job.enabled ? palette.fg : palette.faint);
        ThemePalette.applyTnum(scheduleTv);
        topRow.addView(scheduleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        final Switch toggle = new Switch(ctx);
        toggle.setChecked(job.enabled);
        styleSwitch(toggle);
        toggle.setOnCheckedChangeListener(new CompoundButton.OnCheckedChangeListener() {
            @Override
            public void onCheckedChanged(CompoundButton buttonView, final boolean isChecked) {
                if (isChecked == job.enabled || api == null) {
                    return;
                }
                ThemePalette.hapticLight(buttonView);
                toggle.setEnabled(false);
                api.toggleCronJob(job.id, isChecked, new ClarvyApiClient.Callback<Models.CronJob>() {
                    @Override
                    public void onSuccess(final Models.CronJob updated) {
                        runOnUi(new Runnable() {
                            @Override
                            public void run() {
                                job.enabled = updated != null ? updated.enabled : isChecked;
                                renderActiveSection();
                                showToast(job.enabled ? "已开启提醒" : "已暂停提醒");
                            }
                        });
                    }

                    @Override
                    public void onError(final int statusCode, final String code, final String message) {
                        runOnUi(new Runnable() {
                            @Override
                            public void run() {
                                renderActiveSection();
                                showToast(HumanCopy.friendlyError(statusCode, code, message));
                            }
                        });
                    }
                });
            }
        });
        LinearLayout.LayoutParams swLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        swLp.leftMargin = dp(8);
        topRow.addView(toggle, swLp);

        // Subtitle: next run + last run status (human-readable, zero raw cron)
        String metaSummary = formatReminderExecutionMeta(job);
        if (!metaSummary.isEmpty()) {
            LinearLayout metaRow = new LinearLayout(ctx);
            metaRow.setOrientation(LinearLayout.HORIZONTAL);
            metaRow.setGravity(Gravity.CENTER_VERTICAL);
            LinearLayout.LayoutParams mrLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            mrLp.topMargin = dp(6);
            card.addView(metaRow, mrLp);

            View statusDot = new View(ctx);
            int dotColor = resolveLastRunDotColor(job);
            statusDot.setBackground(ThemePalette.circle(dotColor, 0, 0));
            LinearLayout.LayoutParams sdLp = new LinearLayout.LayoutParams(dp(6), dp(6));
            sdLp.rightMargin = dp(6);
            metaRow.addView(statusDot, sdLp);

            TextView metaTv = new TextView(ctx);
            metaTv.setText(metaSummary);
            metaTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            metaTv.setTextColor(palette.faint);
            metaTv.setSingleLine(true);
            metaTv.setEllipsize(TextUtils.TruncateAt.END);
            ThemePalette.applyTnum(metaTv);
            metaRow.addView(metaTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));
        }

        // Reminder content
        String contentText = resolveReminderContent(job);
        TextView contentTv = new TextView(ctx);
        contentTv.setText(contentText);
        contentTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        contentTv.setTextColor(job.enabled ? palette.muted : palette.faint);
        contentTv.setLineSpacing(0f, 1.48f);
        contentTv.setMaxLines(4);
        contentTv.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cLp.topMargin = dp(8);
        card.addView(contentTv, cLp);

        // Subtle divider before bottom actions (.oc-surface-card footer)
        View footerDiv = new View(ctx);
        footerDiv.setBackgroundColor(palette.border);
        LinearLayout.LayoutParams fdLp = new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 1);
        fdLp.topMargin = dp(10);
        card.addView(footerDiv, fdLp);

        // Bottom row: lightweight "试运行" + "删除"
        LinearLayout bottomRow = new LinearLayout(ctx);
        bottomRow.setOrientation(LinearLayout.HORIZONTAL);
        bottomRow.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams bLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        bLp.topMargin = dp(10);
        card.addView(bottomRow, bLp);

        final boolean isRunningNow = busyIds.contains("run:" + job.id);
        final LinearLayout testRunBtn = new LinearLayout(ctx);
        testRunBtn.setOrientation(LinearLayout.HORIZONTAL);
        testRunBtn.setGravity(Gravity.CENTER_VERTICAL);
        testRunBtn.setPadding(dp(10), dp(6), dp(11), dp(6));
        testRunBtn.setBackground(ThemePalette.rippleRounded(
                palette.surface, palette.borderStrong, 1, dp(8), palette.active));
        testRunBtn.setEnabled(!isRunningNow);
        testRunBtn.setAlpha(isRunningNow ? 0.55f : 1f);
        testRunBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                if (api == null || isEmpty(job.id)) {
                    return;
                }
                ThemePalette.hapticConfirm(v);
                final String busyKey = "run:" + job.id;
                busyIds.add(busyKey);
                renderActiveSection();
                api.runCronJobNow(job.id, new ClarvyApiClient.Callback<Boolean>() {
                    @Override
                    public void onSuccess(Boolean ok) {
                        runOnUi(new Runnable() {
                            @Override
                            public void run() {
                                busyIds.remove(busyKey);
                                showToast("已触发试运行");
                                loadReminders(true);
                            }
                        });
                    }

                    @Override
                    public void onError(final int statusCode, final String code, final String message) {
                        runOnUi(new Runnable() {
                            @Override
                            public void run() {
                                busyIds.remove(busyKey);
                                renderActiveSection();
                                showToast(HumanCopy.friendlyError(statusCode, code, message));
                            }
                        });
                    }
                });
            }
        });
        LinearLayout.LayoutParams trLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        trLp.rightMargin = dp(8);
        bottomRow.addView(testRunBtn, trLp);

        ImageView playIv = new ImageView(ctx);
        playIv.setImageDrawable(new VectorIconDrawable(VectorIconDrawable.ICON_PLAY, palette.muted, dp(1.6f)));
        LinearLayout.LayoutParams piLp = new LinearLayout.LayoutParams(dp(12), dp(12));
        piLp.rightMargin = dp(5);
        testRunBtn.addView(playIv, piLp);

        TextView testRunTv = new TextView(ctx);
        testRunTv.setText(isRunningNow ? "运行中…" : "试运行");
        testRunTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        testRunTv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        testRunTv.setTextColor(palette.fg);
        testRunBtn.addView(testRunTv);

        TextView deleteBtn = new TextView(ctx);
        deleteBtn.setText("删除");
        deleteBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        deleteBtn.setTextColor(palette.danger);
        deleteBtn.setGravity(Gravity.CENTER);
        deleteBtn.setPadding(dp(11), dp(6), dp(11), dp(6));
        deleteBtn.setBackground(ThemePalette.rippleRounded(
                palette.dangerSoft, 0, 0, dp(8), palette.dangerSoft));
        deleteBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                confirmDeleteReminder(job);
            }
        });
        bottomRow.addView(deleteBtn);

        return card;
    }

    private String formatReminderExecutionMeta(Models.CronJob job) {
        if (job == null) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        if (job.nextRunAt > 0L && job.enabled) {
            long nextMs = job.nextRunAt < 100000000000L ? (job.nextRunAt * 1000L) : job.nextRunAt;
            SimpleDateFormat fmt = MONTH_DAY_TIME_FMT.get();
            if (fmt != null) {
                sb.append("下次：").append(fmt.format(new Date(nextMs)));
            }
        }
        String lastLabel = "";
        String rawStatus = job.lastStatus != null ? job.lastStatus.trim().toLowerCase(Locale.US) : "";
        if ("ok".equals(rawStatus) || "success".equals(rawStatus) || "succeeded".equals(rawStatus)
                || "completed".equals(rawStatus) || "done".equals(rawStatus)) {
            lastLabel = "上次执行成功";
        } else if ("failed".equals(rawStatus) || "error".equals(rawStatus)) {
            lastLabel = "上次执行失败";
        } else if ("timeout".equals(rawStatus) || "timed_out".equals(rawStatus)) {
            lastLabel = "上次执行超时";
        } else if ("running".equals(rawStatus) || "in_progress".equals(rawStatus)) {
            lastLabel = "正在执行";
        } else if (job.lastRunAt > 0L) {
            lastLabel = "上次已执行";
        } else {
            lastLabel = "暂未执行";
        }
        if (sb.length() > 0) {
            sb.append(" · ");
        }
        sb.append(lastLabel);
        return sb.toString();
    }

    private int resolveLastRunDotColor(Models.CronJob job) {
        if (job == null) {
            return palette.faint;
        }
        String rawStatus = job.lastStatus != null ? job.lastStatus.trim().toLowerCase(Locale.US) : "";
        if ("ok".equals(rawStatus) || "success".equals(rawStatus) || "succeeded".equals(rawStatus)
                || "completed".equals(rawStatus) || "done".equals(rawStatus)) {
            return palette.success;
        }
        if ("failed".equals(rawStatus) || "error".equals(rawStatus) || "timeout".equals(rawStatus)) {
            return palette.danger;
        }
        if ("running".equals(rawStatus) || "in_progress".equals(rawStatus)) {
            return palette.accent;
        }
        return job.enabled ? palette.faint : palette.borderStrong;
    }

    private String resolveReminderContent(Models.CronJob job) {
        if (job == null) {
            return "日程提醒";
        }
        if (!isEmpty(job.prompt)) {
            return job.prompt.trim();
        }
        if (!isEmpty(job.label)) {
            return job.label.trim();
        }
        return "日程提醒";
    }

    private String formatReminderSchedule(Models.CronJob job) {
        if (job == null) {
            return "日程提醒";
        }
        String cron = job.schedule != null ? job.schedule.trim() : "";
        // Handle specific one-time date: "min hour dom month *" -> "12月25日 10:00"
        String specificDate = parseSpecificDateCron(cron);
        if (!isEmpty(specificDate)) {
            return specificDate;
        }
        String human = HumanCopy.formatCronHuman(cron);
        if (!isEmpty(human) && !"自定义计划".equals(human)) {
            if (job.oneshot && human.startsWith("每天 ")) {
                return "仅一次 · " + human.substring(3);
            }
            return human;
        }
        if (job.nextRunAt > 0L) {
            long ms = job.nextRunAt < 100000000000L ? (job.nextRunAt * 1000L) : job.nextRunAt;
            SimpleDateFormat fmt = MONTH_DAY_TIME_FMT.get();
            if (fmt != null) {
                return fmt.format(new Date(ms));
            }
        }
        return "定时提醒";
    }

    private static String parseSpecificDateCron(String cron) {
        if (cron == null || cron.isEmpty()) {
            return "";
        }
        String[] parts = new String[5];
        int count = 0;
        int n = cron.length();
        int i = 0;
        while (i < n) {
            while (i < n && cron.charAt(i) <= ' ') {
                i++;
            }
            if (i >= n) {
                break;
            }
            int start = i;
            while (i < n && cron.charAt(i) > ' ') {
                i++;
            }
            if (count >= 5) {
                return "";
            }
            parts[count++] = cron.substring(start, i);
        }
        if (count != 5) {
            return "";
        }
        int min = parseStrictInt(parts[0]);
        int hour = parseStrictInt(parts[1]);
        int dom = parseStrictInt(parts[2]);
        int month = parseStrictInt(parts[3]);
        boolean allDow = "*".equals(parts[4]) || "?".equals(parts[4]);
        if (min >= 0 && min <= 59 && hour >= 0 && hour <= 23
                && dom >= 1 && dom <= 31 && month >= 1 && month <= 12 && allDow) {
            return month + "月" + dom + "日 "
                    + String.format(Locale.US, "%02d:%02d", hour, min);
        }
        return "";
    }

    private static int parseStrictInt(String raw) {
        if (raw == null || raw.isEmpty()) {
            return -1;
        }
        int val = 0;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c < '0' || c > '9') {
                return -1;
            }
            val = val * 10 + (c - '0');
            if (val > 1000) {
                return -1;
            }
        }
        return val;
    }

    private void confirmDeleteReminder(final Models.CronJob job) {
        String content = resolveReminderContent(job);
        String preview = content.length() > 24 ? (content.substring(0, 24) + "…") : content;
        ClarvyDialogs.showConfirm(
                getContext(),
                palette,
                "删除日程提醒",
                "确定要删除「" + preview + "」吗？删除后将不再提醒。",
                "取消",
                "删除",
                true,
                new Runnable() {
                    @Override
                    public void run() {
                        if (api == null) {
                            return;
                        }
                        api.deleteCronJob(job.id, new ClarvyApiClient.Callback<Boolean>() {
                            @Override
                            public void onSuccess(Boolean data) {
                                runOnUi(new Runnable() {
                                    @Override
                                    public void run() {
                                        for (int i = 0; i < reminders.size(); i++) {
                                            if (job.id.equals(reminders.get(i).id)) {
                                                reminders.remove(i);
                                                break;
                                            }
                                        }
                                        renderActiveSection();
                                        showToast("已删除提醒");
                                    }
                                });
                            }

                            @Override
                            public void onError(final int statusCode, final String code, final String message) {
                                runOnUi(new Runnable() {
                                    @Override
                                    public void run() {
                                        showToast(HumanCopy.friendlyError(statusCode, code, message));
                                    }
                                });
                            }
                        });
                    }
                });
    }

    // ==================== CREATE REMINDER BOTTOM SHEET ====================

    private void showCreateReminderSheet() {
        final Context ctx = getContext();
        final Dialog sheet = new Dialog(ctx);
        sheet.requestWindowFeature(Window.FEATURE_NO_TITLE);

        LinearLayout sheetRoot = new LinearLayout(ctx);
        sheetRoot.setOrientation(LinearLayout.VERTICAL);
        float r = dp(20);
        sheetRoot.setBackground(ThemePalette.roundedRadii(
                palette.surface, palette.border, 1,
                new float[] { r, r, r, r, 0f, 0f, 0f, 0f }));

        // Handle bar
        View handle = new View(ctx);
        handle.setBackground(ThemePalette.rounded(palette.borderStrong, 0, 0, dp(2)));
        LinearLayout.LayoutParams handleLp = new LinearLayout.LayoutParams(dp(36), dp(4));
        handleLp.gravity = Gravity.CENTER_HORIZONTAL;
        handleLp.topMargin = dp(10);
        handleLp.bottomMargin = dp(8);
        sheetRoot.addView(handle, handleLp);

        // Header: Title + Cancel
        LinearLayout header = new LinearLayout(ctx);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(dp(20), dp(4), dp(14), dp(12));
        sheetRoot.addView(header, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        TextView sheetTitle = new TextView(ctx);
        sheetTitle.setText("新建提醒");
        sheetTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        sheetTitle.setTypeface(Typeface.DEFAULT_BOLD);
        sheetTitle.setTextColor(palette.fg);
        header.addView(sheetTitle, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        TextView closeBtn = new TextView(ctx);
        closeBtn.setText("取消");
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

        View divider = new View(ctx);
        divider.setBackgroundColor(palette.border);
        sheetRoot.addView(divider, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 1));

        // Scrollable form body
        ScrollView formScroll = new ScrollView(ctx);
        formScroll.setVerticalScrollBarEnabled(false);
        LinearLayout form = new LinearLayout(ctx);
        form.setOrientation(LinearLayout.VERTICAL);
        form.setPadding(dp(20), dp(16), dp(20), dp(20) + bottomInsetPx);
        formScroll.addView(form, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
        sheetRoot.addView(formScroll, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Form state
        final Calendar nowCal = Calendar.getInstance();
        final Calendar defaultDateCal = Calendar.getInstance();
        final int[] chosenFreq = new int[] { FREQ_ONCE };
        final int[] chosenHour = new int[] { 9 };
        final int[] chosenMinute = new int[] { 0 };
        if (nowCal.get(Calendar.HOUR_OF_DAY) >= 9) {
            defaultDateCal.add(Calendar.DAY_OF_YEAR, 1);
        }
        final int[] chosenYear = new int[] { defaultDateCal.get(Calendar.YEAR) };
        final int[] chosenMonth = new int[] { defaultDateCal.get(Calendar.MONTH) }; // 0-based
        final int[] chosenDay = new int[] { defaultDateCal.get(Calendar.DAY_OF_MONTH) };
        final boolean[] selectedDays = new boolean[] { true, false, false, false, false, false, false };

        // Field 1: 提醒内容
        form.addView(createFormLabel("提醒内容"));
        final EditText contentInput = createStyledInput("例如：帮我整理今日工作重点", true);
        form.addView(contentInput, marginBottom(dp(16)));

        // Field 2: 重复频率 (仅一次 / 每天 / 工作日 / 每周)
        form.addView(createFormLabel("重复频率"));
        final LinearLayout freqRow = new LinearLayout(ctx);
        freqRow.setOrientation(LinearLayout.HORIZONTAL);
        form.addView(freqRow, marginBottom(dp(12)));

        // Conditional A: One-time date selector (visible when FREQ_ONCE)
        final LinearLayout onceDateBox = new LinearLayout(ctx);
        onceDateBox.setOrientation(LinearLayout.VERTICAL);
        form.addView(onceDateBox, marginBottom(dp(12)));

        final LinearLayout quickDateRow = new LinearLayout(ctx);
        quickDateRow.setOrientation(LinearLayout.HORIZONTAL);
        quickDateRow.setGravity(Gravity.CENTER_VERTICAL);
        onceDateBox.addView(quickDateRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Conditional B: Weekly weekday multi-select (visible when FREQ_WEEKLY)
        final LinearLayout weekdayRow = new LinearLayout(ctx);
        weekdayRow.setOrientation(LinearLayout.HORIZONTAL);
        weekdayRow.setGravity(Gravity.CENTER_VERTICAL);
        weekdayRow.setVisibility(View.GONE);
        form.addView(weekdayRow, marginBottom(dp(12)));

        // Field 3: 提醒时间
        form.addView(createFormLabel("提醒时间"));
        final LinearLayout timeRow = new LinearLayout(ctx);
        timeRow.setOrientation(LinearLayout.HORIZONTAL);
        timeRow.setGravity(Gravity.CENTER_VERTICAL);
        timeRow.setPadding(dp(14), dp(12), dp(14), dp(12));
        timeRow.setBackground(ThemePalette.rippleRounded(
                palette.bg, palette.borderStrong, 1, dp(10), palette.accentSoft));

        ImageView timeIcon = new ImageView(ctx);
        timeIcon.setImageDrawable(new VectorIconDrawable(VectorIconDrawable.ICON_CLOCK, palette.muted, dp(1.8f)));
        LinearLayout.LayoutParams tiLp = new LinearLayout.LayoutParams(dp(18), dp(18));
        tiLp.rightMargin = dp(10);
        timeRow.addView(timeIcon, tiLp);

        TextView timeLabelTv = new TextView(ctx);
        timeLabelTv.setText("选择时间");
        timeLabelTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        timeLabelTv.setTextColor(palette.fg);
        timeRow.addView(timeLabelTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        final TextView timeValueTv = new TextView(ctx);
        timeValueTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        timeValueTv.setTypeface(Typeface.DEFAULT_BOLD);
        timeValueTv.setTextColor(palette.accent);
        ThemePalette.applyTnum(timeValueTv);
        timeRow.addView(timeValueTv);

        ImageView timeChevron = new ImageView(ctx);
        timeChevron.setImageDrawable(new VectorIconDrawable(
                VectorIconDrawable.ICON_CHEVRON_RIGHT, palette.faint, dp(1.8f)));
        LinearLayout.LayoutParams tcLp = new LinearLayout.LayoutParams(dp(16), dp(16));
        tcLp.leftMargin = dp(6);
        timeRow.addView(timeChevron, tcLp);
        form.addView(timeRow, marginBottom(dp(14)));

        // Live Chinese preview banner
        final TextView previewTv = new TextView(ctx);
        previewTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        previewTv.setTypeface(Typeface.DEFAULT_BOLD);
        previewTv.setTextColor(palette.accent);
        previewTv.setPadding(dp(14), dp(10), dp(14), dp(10));
        previewTv.setBackground(ThemePalette.rounded(palette.accentSoft, 0, 0, dp(10)));
        ThemePalette.applyTnum(previewTv);
        form.addView(previewTv, marginBottom(dp(16)));

        // Submit button
        TextView submitBtn = new TextView(ctx);
        submitBtn.setText("保存提醒");
        submitBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        submitBtn.setTypeface(Typeface.DEFAULT_BOLD);
        submitBtn.setTextColor(palette.primaryFg);
        submitBtn.setGravity(Gravity.CENTER);
        submitBtn.setBackground(ThemePalette.rippleRounded(
                palette.primary, 0, 0, dp(12), palette.accentSoft));
        form.addView(submitBtn, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, dp(46)));

        final Runnable updatePreview = new Runnable() {
            @Override
            public void run() {
                String hhmm = String.format(Locale.US, "%02d:%02d", chosenHour[0], chosenMinute[0]);
                timeValueTv.setText(hhmm);
                previewTv.setText(buildNaturalPreview(
                        chosenFreq[0],
                        chosenYear[0],
                        chosenMonth[0],
                        chosenDay[0],
                        chosenHour[0],
                        chosenMinute[0],
                        selectedDays));
            }
        };

        final Runnable[] refreshDateRow = new Runnable[1];
        refreshDateRow[0] = new Runnable() {
            @Override
            public void run() {
                quickDateRow.removeAllViews();
                Calendar today = Calendar.getInstance();
                Calendar tomorrow = Calendar.getInstance();
                tomorrow.add(Calendar.DAY_OF_YEAR, 1);

                boolean isToday = isSameDay(chosenYear[0], chosenMonth[0], chosenDay[0], today);
                boolean isTomorrow = isSameDay(chosenYear[0], chosenMonth[0], chosenDay[0], tomorrow);
                boolean isCustomDate = !isToday && !isTomorrow;

                TextView todayChip = createDateOptionChip("今天", isToday, new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        ThemePalette.hapticLight(v);
                        Calendar c = Calendar.getInstance();
                        chosenYear[0] = c.get(Calendar.YEAR);
                        chosenMonth[0] = c.get(Calendar.MONTH);
                        chosenDay[0] = c.get(Calendar.DAY_OF_MONTH);
                        refreshDateRow[0].run();
                        updatePreview.run();
                    }
                });
                LinearLayout.LayoutParams lp1 = new LinearLayout.LayoutParams(0, dp(38), 1f);
                lp1.rightMargin = dp(8);
                quickDateRow.addView(todayChip, lp1);

                TextView tomorrowChip = createDateOptionChip("明天", isTomorrow, new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        ThemePalette.hapticLight(v);
                        Calendar c = Calendar.getInstance();
                        c.add(Calendar.DAY_OF_YEAR, 1);
                        chosenYear[0] = c.get(Calendar.YEAR);
                        chosenMonth[0] = c.get(Calendar.MONTH);
                        chosenDay[0] = c.get(Calendar.DAY_OF_MONTH);
                        refreshDateRow[0].run();
                        updatePreview.run();
                    }
                });
                LinearLayout.LayoutParams lp2 = new LinearLayout.LayoutParams(0, dp(38), 1f);
                lp2.rightMargin = dp(8);
                quickDateRow.addView(tomorrowChip, lp2);

                String dateChipLabel = isCustomDate
                        ? ((chosenMonth[0] + 1) + "月" + chosenDay[0] + "日")
                        : "选择日期";
                TextView pickDateChip = createDateOptionChip(dateChipLabel, isCustomDate, new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        ThemePalette.hapticLight(v);
                        DatePickerDialog dpDialog = new DatePickerDialog(
                                ctx,
                                dialogThemeRes(),
                                new DatePickerDialog.OnDateSetListener() {
                                    @Override
                                    public void onDateSet(DatePicker view, int year, int month, int dayOfMonth) {
                                        chosenYear[0] = year;
                                        chosenMonth[0] = month;
                                        chosenDay[0] = dayOfMonth;
                                        refreshDateRow[0].run();
                                        updatePreview.run();
                                    }
                                },
                                chosenYear[0],
                                chosenMonth[0],
                                chosenDay[0]);
                        try {
                            dpDialog.getDatePicker().setMinDate(System.currentTimeMillis() - 1000L);
                        } catch (Exception ignored) {
                        }
                        dpDialog.show();
                    }
                });
                ThemePalette.applyTnum(pickDateChip);
                quickDateRow.addView(pickDateChip, new LinearLayout.LayoutParams(0, dp(38), 1.35f));
            }
        };

        final Runnable[] refreshWeekdayRow = new Runnable[1];
        refreshWeekdayRow[0] = new Runnable() {
            @Override
            public void run() {
                weekdayRow.removeAllViews();
                for (int i = 0; i < WEEKDAY_LABELS.length; i++) {
                    final int idx = i;
                    boolean checked = selectedDays[idx];
                    TextView dayBtn = new TextView(ctx);
                    dayBtn.setText(WEEKDAY_LABELS[idx]);
                    dayBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
                    dayBtn.setTypeface(checked ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
                    dayBtn.setTextColor(checked ? palette.accent : palette.muted);
                    dayBtn.setGravity(Gravity.CENTER);
                    dayBtn.setBackground(ThemePalette.rippleRounded(
                            checked ? palette.accentSoft : palette.bg,
                            checked ? palette.accent : palette.border,
                            1,
                            dp(999),
                            palette.accentSoft));
                    dayBtn.setOnClickListener(new OnClickListener() {
                        @Override
                        public void onClick(View v) {
                            int count = 0;
                            for (int j = 0; j < selectedDays.length; j++) {
                                if (selectedDays[j]) {
                                    count++;
                                }
                            }
                            if (selectedDays[idx] && count <= 1) {
                                showToast("请至少选择一天");
                                return;
                            }
                            ThemePalette.hapticLight(v);
                            selectedDays[idx] = !selectedDays[idx];
                            refreshWeekdayRow[0].run();
                            updatePreview.run();
                        }
                    });
                    LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(0, dp(36), 1f);
                    if (i < WEEKDAY_LABELS.length - 1) {
                        dlp.rightMargin = dp(6);
                    }
                    weekdayRow.addView(dayBtn, dlp);
                }
            }
        };

        final Runnable[] refreshFreqRow = new Runnable[1];
        refreshFreqRow[0] = new Runnable() {
            @Override
            public void run() {
                freqRow.removeAllViews();
                for (int i = 0; i < FREQ_LABELS.length; i++) {
                    final int freqIdx = i;
                    boolean active = chosenFreq[0] == freqIdx;
                    TextView pill = new TextView(ctx);
                    pill.setText(FREQ_LABELS[i]);
                    pill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
                    pill.setTypeface(active ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
                    pill.setTextColor(active ? palette.accent : palette.muted);
                    pill.setGravity(Gravity.CENTER);
                    pill.setSingleLine(true);
                    pill.setBackground(ThemePalette.rippleRounded(
                            active ? palette.accentSoft : palette.bg,
                            active ? palette.accent : palette.border,
                            1,
                            dp(10),
                            palette.accentSoft));
                    pill.setOnClickListener(new OnClickListener() {
                        @Override
                        public void onClick(View v) {
                            if (chosenFreq[0] != freqIdx) {
                                ThemePalette.hapticLight(v);
                                chosenFreq[0] = freqIdx;
                                onceDateBox.setVisibility(freqIdx == FREQ_ONCE ? View.VISIBLE : View.GONE);
                                weekdayRow.setVisibility(freqIdx == FREQ_WEEKLY ? View.VISIBLE : View.GONE);
                                refreshFreqRow[0].run();
                                updatePreview.run();
                            }
                        }
                    });
                    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(38), 1f);
                    if (i < FREQ_LABELS.length - 1) {
                        lp.rightMargin = dp(8);
                    }
                    freqRow.addView(pill, lp);
                }
            }
        };

        timeRow.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                TimePickerDialog picker = new TimePickerDialog(
                        ctx,
                        dialogThemeRes(),
                        new TimePickerDialog.OnTimeSetListener() {
                            @Override
                            public void onTimeSet(TimePicker view, int hourOfDay, int minute) {
                                chosenHour[0] = hourOfDay;
                                chosenMinute[0] = minute;
                                updatePreview.run();
                            }
                        },
                        chosenHour[0],
                        chosenMinute[0],
                        true);
                picker.show();
            }
        });

        submitBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                String content = contentInput.getText() != null ? contentInput.getText().toString().trim() : "";
                if (content.isEmpty()) {
                    showToast("请填写提醒内容");
                    return;
                }
                if (api == null) {
                    sheet.dismiss();
                    return;
                }
                boolean oneshot = (chosenFreq[0] == FREQ_ONCE);
                String schedule = buildCronExpression(
                        chosenFreq[0],
                        chosenMonth[0],
                        chosenDay[0],
                        chosenHour[0],
                        chosenMinute[0],
                        selectedDays);
                String label = deriveReminderLabel(content);

                ThemePalette.hapticConfirm(v);
                sheet.dismiss();
                api.createCronJob(label, schedule, content, oneshot, new ClarvyApiClient.Callback<Models.CronJob>() {
                    @Override
                    public void onSuccess(Models.CronJob created) {
                        runOnUi(new Runnable() {
                            @Override
                            public void run() {
                                showToast("提醒已创建");
                                activeSection = SECTION_REMINDERS;
                                updateSegmentStyles();
                                loadReminders(true);
                            }
                        });
                    }

                    @Override
                    public void onError(final int statusCode, final String code, final String message) {
                        runOnUi(new Runnable() {
                            @Override
                            public void run() {
                                showToast(HumanCopy.friendlyError(statusCode, code, message));
                            }
                        });
                    }
                });
            }
        });

        refreshFreqRow[0].run();
        refreshDateRow[0].run();
        refreshWeekdayRow[0].run();
        updatePreview.run();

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

    private TextView createDateOptionChip(String label, boolean active, OnClickListener listener) {
        TextView tv = new TextView(getContext());
        tv.setText(label);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        tv.setTypeface(active ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
        tv.setTextColor(active ? palette.accent : palette.muted);
        tv.setGravity(Gravity.CENTER);
        tv.setSingleLine(true);
        tv.setEllipsize(TextUtils.TruncateAt.END);
        tv.setBackground(ThemePalette.rippleRounded(
                active ? palette.accentSoft : palette.bg,
                active ? palette.accent : palette.border,
                1,
                dp(10),
                palette.accentSoft));
        tv.setOnClickListener(listener);
        return tv;
    }

    private static boolean isSameDay(int year, int month, int day, Calendar cal) {
        return year == cal.get(Calendar.YEAR)
                && month == cal.get(Calendar.MONTH)
                && day == cal.get(Calendar.DAY_OF_MONTH);
    }

    private static String deriveReminderLabel(String content) {
        if (content == null) {
            return "日程提醒";
        }
        String firstLine = content.trim();
        int nl = firstLine.indexOf('\n');
        if (nl >= 0) {
            firstLine = firstLine.substring(0, nl).trim();
        }
        if (firstLine.isEmpty()) {
            return "日程提醒";
        }
        return firstLine.length() > 24 ? firstLine.substring(0, 24) : firstLine;
    }

    private String buildCronExpression(
            int freq,
            int monthZeroBased,
            int dayOfMonth,
            int hour,
            int minute,
            boolean[] selectedDays) {
        if (freq == FREQ_ONCE) {
            int month = monthZeroBased + 1;
            return minute + " " + hour + " " + dayOfMonth + " " + month + " *";
        }
        if (freq == FREQ_WEEKDAYS) {
            return minute + " " + hour + " * * 1-5";
        }
        if (freq == FREQ_WEEKLY) {
            StringBuilder days = new StringBuilder();
            int count = 0;
            for (int i = 0; i < WEEKDAY_CRON_VALUES.length; i++) {
                if (selectedDays[i]) {
                    if (days.length() > 0) {
                        days.append(",");
                    }
                    days.append(WEEKDAY_CRON_VALUES[i]);
                    count++;
                }
            }
            if (count == 0 || count == 7) {
                return minute + " " + hour + " * * *";
            }
            return minute + " " + hour + " * * " + days.toString();
        }
        // FREQ_DAILY
        return minute + " " + hour + " * * *";
    }

    private String buildNaturalPreview(
            int freq,
            int year,
            int monthZeroBased,
            int dayOfMonth,
            int hour,
            int minute,
            boolean[] selectedDays) {
        String hhmm = String.format(Locale.US, "%02d:%02d", hour, minute);
        if (freq == FREQ_ONCE) {
            Calendar today = Calendar.getInstance();
            Calendar tomorrow = Calendar.getInstance();
            tomorrow.add(Calendar.DAY_OF_YEAR, 1);
            String dateText;
            if (isSameDay(year, monthZeroBased, dayOfMonth, today)) {
                dateText = "今天";
            } else if (isSameDay(year, monthZeroBased, dayOfMonth, tomorrow)) {
                dateText = "明天";
            } else {
                dateText = (monthZeroBased + 1) + "月" + dayOfMonth + "日";
            }
            return "将在 " + dateText + " " + hhmm + " 提醒（仅一次）";
        }
        if (freq == FREQ_DAILY) {
            return "将在每天 " + hhmm + " 提醒";
        }
        if (freq == FREQ_WEEKDAYS) {
            return "将在每个工作日 " + hhmm + " 提醒";
        }
        // FREQ_WEEKLY
        int count = 0;
        boolean weekdaysOnly = true;
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < WEEKDAY_LABELS.length; i++) {
            if (selectedDays[i]) {
                count++;
                if (sb.length() > 0) {
                    sb.append("、");
                }
                sb.append(WEEKDAY_LABELS[i]);
            }
            if (i < 5 && !selectedDays[i]) {
                weekdaysOnly = false;
            }
            if (i >= 5 && selectedDays[i]) {
                weekdaysOnly = false;
            }
        }
        if (count == 7) {
            return "将在每天 " + hhmm + " 提醒";
        }
        if (weekdaysOnly) {
            return "将在每个工作日 " + hhmm + " 提醒";
        }
        if (count == 0) {
            return "将在每周一 " + hhmm + " 提醒";
        }
        return "将在每周" + sb.toString() + " " + hhmm + " 提醒";
    }

    // ==================== UI HELPERS ====================

    private TextView createActionButton(String label, boolean primary, boolean danger) {
        TextView btn = new TextView(getContext());
        btn.setText(label);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        btn.setTypeface(primary ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
        btn.setGravity(Gravity.CENTER);
        btn.setPadding(dp(14), dp(8), dp(14), dp(8));
        if (primary) {
            btn.setTextColor(palette.primaryFg);
            btn.setBackground(ThemePalette.rippleRounded(
                    palette.primary, 0, 0, dp(10), palette.accentSoft));
        } else if (danger) {
            btn.setTextColor(palette.danger);
            btn.setBackground(ThemePalette.rippleRounded(
                    palette.dangerSoft, 0, 0, dp(10), palette.dangerSoft));
        } else {
            btn.setTextColor(palette.fg);
            btn.setBackground(ThemePalette.rippleRounded(
                    palette.surface, palette.borderStrong, 1, dp(10), palette.accentSoft));
        }
        return btn;
    }

    private View createErrorBanner(String message, OnClickListener retryListener) {
        LinearLayout box = new LinearLayout(getContext());
        box.setOrientation(LinearLayout.HORIZONTAL);
        box.setGravity(Gravity.CENTER_VERTICAL);
        box.setPadding(dp(14), dp(11), dp(12), dp(11));
        box.setBackground(ThemePalette.rounded(palette.surface, palette.borderStrong, 1, dp(12)));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(12);
        box.setLayoutParams(lp);

        TextView msg = new TextView(getContext());
        msg.setText(message);
        msg.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        msg.setTextColor(palette.muted);
        box.addView(msg, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        TextView retry = new TextView(getContext());
        retry.setText("重试");
        retry.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        retry.setTypeface(Typeface.DEFAULT_BOLD);
        retry.setTextColor(palette.accent);
        retry.setPadding(dp(10), dp(6), dp(10), dp(6));
        retry.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(8), palette.accentSoft));
        retry.setOnClickListener(retryListener);
        box.addView(retry);
        return box;
    }

    private View createEmptyCard(int iconKind, String title, String subtitle) {
        Context ctx = getContext();
        LinearLayout box = new LinearLayout(ctx);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        box.setPadding(dp(24), dp(42), dp(24), dp(42));
        box.setBackground(ThemePalette.rounded(palette.surface, palette.border, 1, dp(16)));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(8);
        box.setLayoutParams(lp);

        FrameLayout badge = new FrameLayout(ctx);
        badge.setBackground(ThemePalette.circle(palette.sidebar, 0, 0));
        ImageView icon = new ImageView(ctx);
        icon.setImageDrawable(new VectorIconDrawable(iconKind, palette.faint, dp(1.8f)));
        FrameLayout.LayoutParams icLp = new FrameLayout.LayoutParams(dp(24), dp(24));
        icLp.gravity = Gravity.CENTER;
        badge.addView(icon, icLp);
        box.addView(badge, new LinearLayout.LayoutParams(dp(48), dp(48)));

        TextView titleTv = new TextView(ctx);
        titleTv.setText(title);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f);
        titleTv.setTypeface(Typeface.DEFAULT_BOLD);
        titleTv.setTextColor(palette.fg);
        LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        tLp.topMargin = dp(14);
        box.addView(titleTv, tLp);

        TextView subTv = new TextView(ctx);
        subTv.setText(subtitle);
        subTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        subTv.setTextColor(palette.faint);
        subTv.setGravity(Gravity.CENTER);
        subTv.setLineSpacing(0f, 1.45f);
        LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        sLp.topMargin = dp(6);
        box.addView(subTv, sLp);

        return box;
    }

    private TextView createFormLabel(String text) {
        TextView tv = new TextView(getContext());
        tv.setText(text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setTextColor(palette.muted);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(8);
        tv.setLayoutParams(lp);
        return tv;
    }

    private EditText createStyledInput(String hint, boolean multiline) {
        EditText et = new EditText(getContext());
        et.setHint(hint);
        et.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        et.setTextColor(palette.fg);
        et.setHintTextColor(palette.faint);
        et.setBackground(ThemePalette.rounded(palette.bg, palette.borderStrong, 1, dp(10)));
        et.setPadding(dp(14), dp(12), dp(14), dp(12));
        if (multiline) {
            et.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
            et.setMinLines(3);
            et.setMaxLines(5);
            et.setGravity(Gravity.TOP | Gravity.START);
        } else {
            et.setInputType(InputType.TYPE_CLASS_TEXT);
            et.setSingleLine(true);
        }
        return et;
    }

    private void styleSwitch(Switch sw) {
        int[][] states = new int[][] {
                new int[] { android.R.attr.state_checked },
                new int[] {}
        };
        sw.setThumbTintList(new ColorStateList(states, new int[] {
                0xFFFFFFFF, 0xFFFFFFFF
        }));
        sw.setTrackTintList(new ColorStateList(states, new int[] {
                palette.accent, palette.borderStrong
        }));
    }

    private LinearLayout.LayoutParams marginBottom(int px) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = px;
        return lp;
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
        static final int ICON_CLOCK = 2;
        static final int ICON_BELL = 3;
        static final int ICON_CHECK_CIRCLE = 4;
        static final int ICON_CHEVRON_RIGHT = 5;
        static final int ICON_REFRESH = 6;
        static final int ICON_PLAY = 7;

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
            } else if (kind == ICON_CLOCK) {
                canvas.drawCircle(ox + 12f * sx, oy + 12f * sy, 8.5f * Math.min(sx, sy), paint);
                path.moveTo(ox + 12f * sx, oy + 7.5f * sy);
                path.lineTo(ox + 12f * sx, oy + 12.2f * sy);
                path.lineTo(ox + 15.2f * sx, oy + 14.2f * sy);
                canvas.drawPath(path, paint);
            } else if (kind == ICON_CHECK_CIRCLE) {
                canvas.drawCircle(ox + 12f * sx, oy + 12f * sy, 8.5f * Math.min(sx, sy), paint);
                path.moveTo(ox + 8.3f * sx, oy + 12.3f * sy);
                path.lineTo(ox + 10.8f * sx, oy + 14.8f * sy);
                path.lineTo(ox + 16f * sx, oy + 9.5f * sy);
                canvas.drawPath(path, paint);
            } else if (kind == ICON_BELL) {
                tempRect.set(ox + 6.5f * sx, oy + 4.5f * sy, ox + 17.5f * sx, oy + 15.5f * sy);
                path.arcTo(tempRect, 180f, 180f, true);
                path.lineTo(ox + 17.5f * sx, oy + 14.5f * sy);
                path.lineTo(ox + 19.2f * sx, oy + 16.8f * sy);
                path.lineTo(ox + 4.8f * sx, oy + 16.8f * sy);
                path.lineTo(ox + 6.5f * sx, oy + 14.5f * sy);
                path.close();
                canvas.drawPath(path, paint);
                tempRect.set(ox + 9.8f * sx, oy + 17.2f * sy, ox + 14.2f * sx, oy + 20.4f * sy);
                canvas.drawArc(tempRect, 0f, 180f, false, paint);
            } else if (kind == ICON_REFRESH) {
                tempRect.set(ox + 4.8f * sx, oy + 4.8f * sy, ox + 19.2f * sx, oy + 19.2f * sy);
                canvas.drawArc(tempRect, -45f, 290f, false, paint);
                path.moveTo(ox + 16.5f * sx, oy + 4.5f * sy);
                path.lineTo(ox + 18.6f * sx, oy + 7.8f * sy);
                path.lineTo(ox + 14.8f * sx, oy + 8.4f * sy);
                canvas.drawPath(path, paint);
            } else if (kind == ICON_PLAY) {
                path.moveTo(ox + 7.5f * sx, oy + 5.2f * sy);
                path.lineTo(ox + 18.5f * sx, oy + 12f * sy);
                path.lineTo(ox + 7.5f * sx, oy + 18.8f * sy);
                path.close();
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
