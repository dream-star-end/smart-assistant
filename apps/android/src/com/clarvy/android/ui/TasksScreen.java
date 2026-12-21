package com.clarvy.android.ui;

import android.app.AlertDialog;
import android.app.TimePickerDialog;
import android.content.Context;
import android.content.DialogInterface;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.text.Editable;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.CompoundButton;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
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
 * Native Tasks, Pending Approvals, and Scheduled Reminders screen.
 */
public final class TasksScreen extends FrameLayout {

    public interface Host {
        void onPendingCountChanged(int count);
        void onOpenInWorkbench(String path);
    }

    private static final int TAB_PENDING = 0;
    private static final int TAB_BOARD = 1;
    private static final int TAB_CRON = 2;

    private static final long REFRESH_THROTTLE_MS = 15_000L;

    private static final int FREQ_DAILY = 0;
    private static final int FREQ_WEEKDAYS = 1;
    private static final int FREQ_WEEKLY = 2;
    private static final int FREQ_HOURLY = 3;
    private static final int FREQ_ONCE = 4;

    private static final String[] FREQ_LABELS = new String[] {
            "每天", "工作日", "每周", "每小时", "仅一次"
    };
    private static final String[] WEEKDAY_LABELS = new String[] {
            "一", "二", "三", "四", "五", "六", "日"
    };
    private static final int[] WEEKDAY_CRON_VALUES = new int[] {
            1, 2, 3, 4, 5, 6, 0
    };

    private static final String[] STATUS_KEYS = new String[] {
            "", "todo", "in_progress", "pending_approval", "done"
    };
    private static final String[] STATUS_LABELS = new String[] {
            "全部", "待开始", "进行中", "待你确认", "已完成"
    };

    private static final String[] TICKET_TYPES = new String[] { "task", "feature", "bug", "research" };
    private static final String[] TICKET_TYPE_LABELS = new String[] { "任务", "需求", "缺陷", "调研" };

    private static final String[] PRIORITY_KEYS = new String[] { "low", "medium", "high", "urgent" };
    private static final String[] PRIORITY_LABELS = new String[] { "低", "中", "高", "紧急" };

    private static final ThreadLocal<SimpleDateFormat> FUTURE_DATE_TIME_FMT = new ThreadLocal<SimpleDateFormat>() {
        @Override
        protected SimpleDateFormat initialValue() {
            return new SimpleDateFormat("MM月dd日 HH:mm", Locale.CHINA);
        }
    };

    private static final ThreadLocal<SimpleDateFormat> TIME_ONLY_FMT = new ThreadLocal<SimpleDateFormat>() {
        @Override
        protected SimpleDateFormat initialValue() {
            return new SimpleDateFormat("HH:mm", Locale.CHINA);
        }
    };

    private final ClarvyApiClient api;
    private final Host host;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private ThemePalette palette;

    private int activeTab = TAB_PENDING;
    private String selectedProjectId = "";
    private String selectedStatus = "";

    private final List<Models.PendingDecision> pendingDecisions = new ArrayList<Models.PendingDecision>();
    private final List<Models.BoardProject> boardProjects = new ArrayList<Models.BoardProject>();
    private final List<Models.BoardTicket> boardTickets = new ArrayList<Models.BoardTicket>();
    private final List<Models.CronJob> cronJobs = new ArrayList<Models.CronJob>();

    private final Set<String> expandedPendingIds = new HashSet<String>();
    private final Set<String> expandedTicketIds = new HashSet<String>();
    private final Set<String> expandedCronIds = new HashSet<String>();
    private final Set<String> busyIds = new HashSet<String>();

    private boolean loadingPending = false;
    private boolean loadingBoard = false;
    private boolean loadingCron = false;
    private long lastPendingFetchMs = 0L;
    private long lastBoardFetchMs = 0L;
    private long lastCronFetchMs = 0L;
    private String errorPending = "";
    private String errorBoard = "";
    private String errorCron = "";

    private LinearLayout rootColumn;
    private LinearLayout headerBar;
    private View headerDivider;
    private LinearLayout segmentedTrack;
    private TextView tabPendingBtn;
    private TextView tabBoardBtn;
    private TextView tabCronBtn;
    private TextView refreshBtn;
    private ScrollView contentScroll;
    private LinearLayout contentContainer;

    public TasksScreen(Context ctx, ClarvyApiClient api, ThemePalette palette, Host host) {
        super(ctx);
        this.api = api;
        this.palette = palette;
        this.host = host;

        buildSkeleton();
        applyTheme(palette);
        loadPendingDecisions(false);
    }

    private void buildSkeleton() {
        Context ctx = getContext();
        rootColumn = new LinearLayout(ctx);
        rootColumn.setOrientation(LinearLayout.VERTICAL);
        addView(rootColumn, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        // Top segmented header bar
        headerBar = new LinearLayout(ctx);
        headerBar.setOrientation(LinearLayout.HORIZONTAL);
        headerBar.setGravity(Gravity.CENTER_VERTICAL);
        headerBar.setPadding(dp(14), dp(10), dp(14), dp(10));
        rootColumn.addView(headerBar, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        segmentedTrack = new LinearLayout(ctx);
        segmentedTrack.setOrientation(LinearLayout.HORIZONTAL);
        segmentedTrack.setPadding(dp(3), dp(3), dp(3), dp(3));
        LinearLayout.LayoutParams trackLp = new LinearLayout.LayoutParams(0, dp(40), 1f);
        headerBar.addView(segmentedTrack, trackLp);

        tabPendingBtn = createSegmentTab("待审批", TAB_PENDING);
        tabBoardBtn = createSegmentTab("任务看板", TAB_BOARD);
        tabCronBtn = createSegmentTab("定时提醒", TAB_CRON);
        segmentedTrack.addView(tabPendingBtn, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 1f));
        segmentedTrack.addView(tabBoardBtn, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 1f));
        segmentedTrack.addView(tabCronBtn, new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 1f));

        refreshBtn = new TextView(ctx);
        refreshBtn.setText("\u21BB");
        refreshBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        refreshBtn.setGravity(Gravity.CENTER);
        refreshBtn.setMinWidth(dp(44));
        refreshBtn.setMinHeight(dp(44));
        refreshBtn.setContentDescription("刷新");
        refreshBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                refreshActiveTab(true);
            }
        });
        LinearLayout.LayoutParams refreshLp = new LinearLayout.LayoutParams(dp(40), dp(40));
        refreshLp.leftMargin = dp(8);
        headerBar.addView(refreshBtn, refreshLp);

        headerDivider = new View(ctx);
        rootColumn.addView(headerDivider, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 1));

        contentScroll = new ScrollView(ctx);
        contentScroll.setFillViewport(true);
        contentScroll.setVerticalScrollBarEnabled(false);
        rootColumn.addView(contentScroll, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f));

        contentContainer = new LinearLayout(ctx);
        contentContainer.setOrientation(LinearLayout.VERTICAL);
        contentContainer.setPadding(dp(16), dp(14), dp(16), dp(28));
        contentScroll.addView(contentContainer, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
    }

    private TextView createSegmentTab(String label, final int tabIndex) {
        TextView tv = new TextView(getContext());
        tv.setText(label);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        tv.setGravity(Gravity.CENTER);
        tv.setSingleLine(true);
        tv.setEllipsize(TextUtils.TruncateAt.END);
        tv.setFontFeatureSettings("tnum");
        tv.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                if (activeTab != tabIndex) {
                    ThemePalette.hapticLight(v);
                    activeTab = tabIndex;
                    updateHeaderStyles();
                    renderActiveTab();
                    refreshActiveTab(false);
                }
            }
        });
        return tv;
    }

    public void applyTheme(ThemePalette palette) {
        if (palette == null) {
            return;
        }
        this.palette = palette;
        setBackgroundColor(palette.bg);
        headerBar.setBackgroundColor(palette.surface);
        headerDivider.setBackgroundColor(palette.border);
        contentScroll.setBackgroundColor(palette.bg);
        updateHeaderStyles();
        renderActiveTab();
    }

    /**
     * Called when switching to the Tasks tab. Only refreshes the currently active
     * sub-tab with 15-second throttling so switching tabs avoids redundant fan-out requests.
     */
    public void refreshAll() {
        refreshActiveTab(false);
    }

    private void refreshActiveTab(boolean force) {
        if (activeTab == TAB_PENDING) {
            loadPendingDecisions(force);
        } else if (activeTab == TAB_BOARD) {
            loadBoardData(force);
        } else {
            loadCronJobs(force);
        }
    }

    private void updateHeaderStyles() {
        segmentedTrack.setBackground(ThemePalette.rounded(palette.sidebar, 0, 0, dp(10)));
        int pendingCount = pendingDecisions.size();
        tabPendingBtn.setText(pendingCount > 0 ? ("待审批 (" + pendingCount + ")") : "待审批");
        tabBoardBtn.setText("任务看板");
        tabCronBtn.setText("定时提醒");

        styleSegmentButton(tabPendingBtn, activeTab == TAB_PENDING);
        styleSegmentButton(tabBoardBtn, activeTab == TAB_BOARD);
        styleSegmentButton(tabCronBtn, activeTab == TAB_CRON);

        boolean loading = (activeTab == TAB_PENDING && loadingPending)
                || (activeTab == TAB_BOARD && loadingBoard)
                || (activeTab == TAB_CRON && loadingCron);
        refreshBtn.setText(loading ? "\u2026" : "\u21BB");
        refreshBtn.setTextColor(loading ? palette.accent : palette.fg);
        refreshBtn.setBackground(ThemePalette.rippleRounded(
                palette.bg, palette.border, 1, dp(10), palette.accentSoft));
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

    private void loadPendingDecisions(boolean force) {
        if (loadingPending) {
            return;
        }
        long now = System.currentTimeMillis();
        if (!force && lastPendingFetchMs > 0L && (now - lastPendingFetchMs) < REFRESH_THROTTLE_MS) {
            return;
        }
        loadingPending = true;
        errorPending = "";
        updateHeaderStyles();
        if (activeTab == TAB_PENDING && pendingDecisions.isEmpty()) {
            renderActiveTab();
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
                        updateHeaderStyles();
                        if (activeTab == TAB_PENDING) {
                            renderActiveTab();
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
                        updateHeaderStyles();
                        if (activeTab == TAB_PENDING) {
                            renderActiveTab();
                        }
                    }
                });
            }
        });
    }

    private void loadBoardData(boolean force) {
        if (loadingBoard) {
            return;
        }
        long now = System.currentTimeMillis();
        if (!force && lastBoardFetchMs > 0L && (now - lastBoardFetchMs) < REFRESH_THROTTLE_MS) {
            return;
        }
        loadingBoard = true;
        errorBoard = "";
        updateHeaderStyles();
        if (activeTab == TAB_BOARD && boardTickets.isEmpty()) {
            renderActiveTab();
        }
        api.listBoardProjects(new ClarvyApiClient.Callback<List<Models.BoardProject>>() {
            @Override
            public void onSuccess(final List<Models.BoardProject> data) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        boardProjects.clear();
                        if (data != null) {
                            boardProjects.addAll(data);
                        }
                        loadBoardTicketsOnly();
                    }
                });
            }

            @Override
            public void onError(int statusCode, String code, final String message) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        // Still attempt tickets even if project list failed
                        loadBoardTicketsOnly();
                    }
                });
            }
        });
    }

    private void loadBoardTicketsOnly() {
        loadingBoard = true;
        errorBoard = "";
        updateHeaderStyles();
        api.listBoardTickets(selectedProjectId, selectedStatus, new ClarvyApiClient.Callback<List<Models.BoardTicket>>() {
            @Override
            public void onSuccess(final List<Models.BoardTicket> data) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        loadingBoard = false;
                        lastBoardFetchMs = System.currentTimeMillis();
                        errorBoard = "";
                        boardTickets.clear();
                        if (data != null) {
                            boardTickets.addAll(data);
                        }
                        updateHeaderStyles();
                        if (activeTab == TAB_BOARD) {
                            renderActiveTab();
                        }
                    }
                });
            }

            @Override
            public void onError(final int statusCode, final String code, final String message) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        loadingBoard = false;
                        errorBoard = HumanCopy.friendlyError(statusCode, code, message);
                        updateHeaderStyles();
                        if (activeTab == TAB_BOARD) {
                            renderActiveTab();
                        }
                    }
                });
            }
        });
    }

    private void loadCronJobs(boolean force) {
        if (loadingCron) {
            return;
        }
        long now = System.currentTimeMillis();
        if (!force && lastCronFetchMs > 0L && (now - lastCronFetchMs) < REFRESH_THROTTLE_MS) {
            return;
        }
        loadingCron = true;
        errorCron = "";
        updateHeaderStyles();
        if (activeTab == TAB_CRON && cronJobs.isEmpty()) {
            renderActiveTab();
        }
        api.listCronJobs(new ClarvyApiClient.Callback<List<Models.CronJob>>() {
            @Override
            public void onSuccess(final List<Models.CronJob> data) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        loadingCron = false;
                        lastCronFetchMs = System.currentTimeMillis();
                        errorCron = "";
                        cronJobs.clear();
                        if (data != null) {
                            cronJobs.addAll(data);
                        }
                        updateHeaderStyles();
                        if (activeTab == TAB_CRON) {
                            renderActiveTab();
                        }
                    }
                });
            }

            @Override
            public void onError(final int statusCode, final String code, final String message) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        loadingCron = false;
                        errorCron = HumanCopy.friendlyError(statusCode, code, message);
                        updateHeaderStyles();
                        if (activeTab == TAB_CRON) {
                            renderActiveTab();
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

    private void renderActiveTab() {
        contentContainer.removeAllViews();
        if (activeTab == TAB_PENDING) {
            renderPendingTab();
        } else if (activeTab == TAB_BOARD) {
            renderBoardTab();
        } else {
            renderCronTab();
        }
    }

    // ==================== TAB 0: PENDING DECISIONS ====================

    private void renderPendingTab() {
        LinearLayout topRow = new LinearLayout(getContext());
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams topLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        topLp.bottomMargin = dp(12);
        contentContainer.addView(topRow, topLp);

        TextView summary = new TextView(getContext());
        summary.setText("待处理确认 · " + pendingDecisions.size() + " 项");
        summary.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        summary.setTextColor(palette.faint);
        summary.setFontFeatureSettings("tnum");
        topRow.addView(summary, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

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
            contentContainer.addView(createEmptyCard("\u2026", "正在加载待审批事项", "请稍候"));
            return;
        }

        if (pendingDecisions.isEmpty()) {
            contentContainer.addView(createEmptyCard(
                    "\u2713",
                    "暂无待确认事项",
                    "需要你批准的操作与任务确认会集中显示在这里。"));
            return;
        }

        for (int i = 0; i < pendingDecisions.size(); i++) {
            contentContainer.addView(buildPendingCard(pendingDecisions.get(i)));
        }
    }

    private View buildPendingCard(final Models.PendingDecision item) {
        Context ctx = getContext();
        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.HORIZONTAL);
        card.setBackground(ThemePalette.rounded(palette.surface, palette.border, 1, dp(12)));
        card.setElevation(palette.dark ? 0f : dp(2));
        card.setClipToOutline(true);
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = dp(12);
        card.setLayoutParams(cardLp);

        // 3dp left warning accent bar
        View leftBar = new View(ctx);
        GradientDrawable barBg = new GradientDrawable();
        barBg.setColor(palette.warning);
        float r = dp(12);
        barBg.setCornerRadii(new float[] { r, r, 0f, 0f, 0f, 0f, r, r });
        leftBar.setBackground(barBg);
        card.addView(leftBar, new LinearLayout.LayoutParams(dp(3), LayoutParams.MATCH_PARENT));

        LinearLayout body = new LinearLayout(ctx);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(14), dp(14), dp(14), dp(14));
        card.addView(body, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        // Meta row: source badge + timestamp
        LinearLayout metaRow = new LinearLayout(ctx);
        metaRow.setOrientation(LinearLayout.HORIZONTAL);
        metaRow.setGravity(Gravity.CENTER_VERTICAL);
        body.addView(metaRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        TextView sourcePill = createBadge(
                HumanCopy.decisionSourceLabel(item.source),
                palette.warningSoft,
                palette.warning,
                0);
        metaRow.addView(sourcePill);

        View spacer = new View(ctx);
        metaRow.addView(spacer, new LinearLayout.LayoutParams(0, 1, 1f));

        TextView timeTv = new TextView(ctx);
        timeTv.setText(formatPastTimestamp(item.createdAt));
        timeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        timeTv.setTextColor(palette.faint);
        timeTv.setFontFeatureSettings("tnum");
        metaRow.addView(timeTv);

        // Title
        TextView titleTv = new TextView(ctx);
        titleTv.setText(nonEmpty(item.title, "需要你的确认"));
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        titleTv.setTypeface(Typeface.DEFAULT_BOLD);
        titleTv.setTextColor(palette.fg);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        titleLp.topMargin = dp(8);
        body.addView(titleTv, titleLp);

        // Summary
        if (!isEmpty(item.summary)) {
            TextView summaryTv = new TextView(ctx);
            summaryTv.setText(item.summary);
            summaryTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            summaryTv.setTextColor(palette.muted);
            summaryTv.setLineSpacing(0f, 1.42f);
            LinearLayout.LayoutParams sumLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            sumLp.topMargin = dp(4);
            body.addView(summaryTv, sumLp);
        }

        // Optional detail block (expandable in-place without rebuilding list)
        if (!isEmpty(item.detail) && !item.detail.equals(item.summary)) {
            boolean expanded = expandedPendingIds.contains(item.id);
            LinearLayout detailWrapper = new LinearLayout(ctx);
            detailWrapper.setOrientation(LinearLayout.VERTICAL);
            detailWrapper.setBackground(ThemePalette.rippleRounded(
                    palette.code, palette.border, 1, dp(8), palette.accentSoft));
            detailWrapper.setPadding(dp(10), dp(8), dp(10), dp(8));

            final TextView detailBox = new TextView(ctx);
            detailBox.setText(item.detail);
            detailBox.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            detailBox.setTypeface(Typeface.MONOSPACE);
            detailBox.setTextColor(palette.muted);
            detailBox.setMaxLines(expanded ? 40 : 3);
            detailBox.setEllipsize(TextUtils.TruncateAt.END);
            detailWrapper.addView(detailBox, new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

            final TextView detailToggleHint = new TextView(ctx);
            detailToggleHint.setText(expanded ? "收起详情 \u25B4" : "展开全部 \u25BE");
            detailToggleHint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
            detailToggleHint.setTextColor(palette.faint);
            detailToggleHint.setGravity(Gravity.END);
            LinearLayout.LayoutParams hintLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            hintLp.topMargin = dp(4);
            detailWrapper.addView(detailToggleHint, hintLp);

            detailWrapper.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    boolean nowExpanded;
                    if (expandedPendingIds.contains(item.id)) {
                        expandedPendingIds.remove(item.id);
                        nowExpanded = false;
                    } else {
                        expandedPendingIds.add(item.id);
                        nowExpanded = true;
                    }
                    detailBox.setMaxLines(nowExpanded ? 40 : 3);
                    detailToggleHint.setText(nowExpanded ? "收起详情 \u25B4" : "展开全部 \u25BE");
                }
            });
            LinearLayout.LayoutParams detailLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            detailLp.topMargin = dp(8);
            body.addView(detailWrapper, detailLp);
        }

        // Actions row
        boolean isBusy = busyIds.contains("pending:" + item.id);
        LinearLayout actions = new LinearLayout(ctx);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams actLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        actLp.topMargin = dp(12);
        body.addView(actions, actLp);

        TextView denyBtn = createActionButton(isBusy ? "处理中..." : "拒绝", false, false);
        denyBtn.setEnabled(!isBusy);
        denyBtn.setAlpha(isBusy ? 0.55f : 1f);
        denyBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                showDenyReasonDialog(item);
            }
        });
        actions.addView(denyBtn, new LinearLayout.LayoutParams(0, dp(40), 1f));

        TextView approveBtn = createActionButton(isBusy ? "处理中..." : "批准", true, false);
        approveBtn.setEnabled(!isBusy);
        approveBtn.setAlpha(isBusy ? 0.55f : 1f);
        approveBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                resolveDecision(item, true, "");
            }
        });
        LinearLayout.LayoutParams approveLp = new LinearLayout.LayoutParams(0, dp(40), 1f);
        approveLp.leftMargin = dp(10);
        actions.addView(approveBtn, approveLp);

        return card;
    }

    private void showDenyReasonDialog(final Models.PendingDecision item) {
        Context ctx = getContext();
        LinearLayout wrap = new LinearLayout(ctx);
        wrap.setOrientation(LinearLayout.VERTICAL);
        wrap.setPadding(dp(20), dp(12), dp(20), dp(4));

        TextView desc = new TextView(ctx);
        desc.setText("拒绝「" + nonEmpty(item.title, "此事项") + "」，可选填拒绝原因：");
        desc.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        desc.setTextColor(palette.muted);
        wrap.addView(desc);

        final EditText input = createStyledInput("拒绝原因（可选）", false);
        LinearLayout.LayoutParams inLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        inLp.topMargin = dp(10);
        wrap.addView(input, inLp);

        new AlertDialog.Builder(ctx, dialogThemeRes())
                .setTitle("确认拒绝")
                .setView(wrap)
                .setNegativeButton("取消", null)
                .setPositiveButton("确认拒绝", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        ThemePalette.hapticConfirm(TasksScreen.this);
                        String reason = input.getText() != null ? input.getText().toString().trim() : "";
                        resolveDecision(item, false, reason);
                    }
                })
                .show();
    }

    private void resolveDecision(final Models.PendingDecision item, final boolean approve, String reason) {
        final String key = "pending:" + item.id;
        if (busyIds.contains(key)) {
            return;
        }
        busyIds.add(key);
        renderActiveTab();

        api.resolvePendingDecision(item.id, approve, reason, new ClarvyApiClient.Callback<Boolean>() {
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
                        updateHeaderStyles();
                        renderActiveTab();
                        showToast(approve ? "已批准" : "已拒绝");
                    }
                });
            }

            @Override
            public void onError(final int statusCode, final String code, final String message) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        busyIds.remove(key);
                        renderActiveTab();
                        showToast(HumanCopy.friendlyError(statusCode, code, message));
                    }
                });
            }
        });
    }

    // ==================== TAB 1: TASK BOARD ====================

    private void renderBoardTab() {
        Context ctx = getContext();

        // Project filter capsules
        HorizontalScrollView projScroll = new HorizontalScrollView(ctx);
        projScroll.setHorizontalScrollBarEnabled(false);
        LinearLayout projRow = new LinearLayout(ctx);
        projRow.setOrientation(LinearLayout.HORIZONTAL);
        projScroll.addView(projRow);

        projRow.addView(createFilterCapsule("全部项目", "".equals(selectedProjectId), new OnClickListener() {
            @Override
            public void onClick(View v) {
                if (!"".equals(selectedProjectId)) {
                    ThemePalette.hapticLight(v);
                    selectedProjectId = "";
                    renderActiveTab();
                    loadBoardTicketsOnly();
                }
            }
        }));
        for (int i = 0; i < boardProjects.size(); i++) {
            final Models.BoardProject proj = boardProjects.get(i);
            String label = !isEmpty(proj.name) ? proj.name : nonEmpty(proj.key, proj.id);
            projRow.addView(createFilterCapsule(label, proj.id.equals(selectedProjectId), new OnClickListener() {
                @Override
                public void onClick(View v) {
                    if (!proj.id.equals(selectedProjectId)) {
                        ThemePalette.hapticLight(v);
                        selectedProjectId = proj.id;
                        renderActiveTab();
                        loadBoardTicketsOnly();
                    }
                }
            }));
        }
        LinearLayout.LayoutParams projScrollLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        projScrollLp.bottomMargin = dp(8);
        contentContainer.addView(projScroll, projScrollLp);

        // Status filter capsules
        HorizontalScrollView statusScroll = new HorizontalScrollView(ctx);
        statusScroll.setHorizontalScrollBarEnabled(false);
        LinearLayout statusRow = new LinearLayout(ctx);
        statusRow.setOrientation(LinearLayout.HORIZONTAL);
        statusScroll.addView(statusRow);

        for (int i = 0; i < STATUS_KEYS.length; i++) {
            final String key = STATUS_KEYS[i];
            statusRow.addView(createFilterCapsule(STATUS_LABELS[i], key.equals(selectedStatus), new OnClickListener() {
                @Override
                public void onClick(View v) {
                    if (!key.equals(selectedStatus)) {
                        ThemePalette.hapticLight(v);
                        selectedStatus = key;
                        renderActiveTab();
                        loadBoardTicketsOnly();
                    }
                }
            }));
        }
        LinearLayout.LayoutParams statusScrollLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        statusScrollLp.bottomMargin = dp(12);
        contentContainer.addView(statusScroll, statusScrollLp);

        // Toolbar row: count + Open in Workbench + New Task
        LinearLayout actionBar = new LinearLayout(ctx);
        actionBar.setOrientation(LinearLayout.HORIZONTAL);
        actionBar.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams barLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        barLp.bottomMargin = dp(12);
        contentContainer.addView(actionBar, barLp);

        TextView countTv = new TextView(ctx);
        countTv.setText("任务 · " + boardTickets.size() + " 条");
        countTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        countTv.setTextColor(palette.faint);
        countTv.setFontFeatureSettings("tnum");
        actionBar.addView(countTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        TextView openWbBtn = new TextView(ctx);
        openWbBtn.setText("在工作台查看");
        openWbBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        openWbBtn.setTextColor(palette.accent);
        openWbBtn.setGravity(Gravity.CENTER);
        openWbBtn.setPadding(dp(10), dp(8), dp(10), dp(8));
        openWbBtn.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(8), palette.accentSoft));
        openWbBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (host != null) {
                    host.onOpenInWorkbench("/board");
                }
            }
        });
        actionBar.addView(openWbBtn);

        TextView newTaskBtn = new TextView(ctx);
        newTaskBtn.setText("+ 新建任务");
        newTaskBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        newTaskBtn.setTypeface(Typeface.DEFAULT_BOLD);
        newTaskBtn.setTextColor(palette.primaryFg);
        newTaskBtn.setGravity(Gravity.CENTER);
        newTaskBtn.setPadding(dp(14), dp(8), dp(14), dp(8));
        newTaskBtn.setBackground(ThemePalette.rippleRounded(
                palette.primary, 0, 0, dp(999), palette.accentSoft));
        newTaskBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                showCreateTicketDialog();
            }
        });
        LinearLayout.LayoutParams newLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        newLp.leftMargin = dp(8);
        actionBar.addView(newTaskBtn, newLp);

        if (!errorBoard.isEmpty()) {
            contentContainer.addView(createErrorBanner(errorBoard, new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    loadBoardData(true);
                }
            }));
        }

        if (loadingBoard && boardTickets.isEmpty()) {
            contentContainer.addView(createEmptyCard("\u2026", "正在加载任务看板", "请稍候"));
            return;
        }

        if (boardTickets.isEmpty()) {
            contentContainer.addView(createEmptyCard(
                    "\u25A1",
                    "当前筛选下暂无任务",
                    "点击「+ 新建任务」添加新事项，或前往工作台查看更多视图。"));
            return;
        }

        for (int i = 0; i < boardTickets.size(); i++) {
            contentContainer.addView(buildTicketCard(boardTickets.get(i)));
        }
    }

    private View buildTicketCard(final Models.BoardTicket ticket) {
        Context ctx = getContext();
        final boolean initialExpanded = expandedTicketIds.contains(ticket.id);
        final boolean approvable = isTicketPendingApproval(ticket);

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(14), dp(13), dp(14), dp(13));
        card.setBackground(ThemePalette.rippleRounded(
                palette.surface, palette.border, 1, dp(12), palette.accentSoft));
        card.setElevation(palette.dark ? 0f : dp(2));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = dp(10);
        card.setLayoutParams(cardLp);

        // Header meta row: identifier + priority + type + status pill
        LinearLayout topRow = new LinearLayout(ctx);
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        card.addView(topRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        if (!isEmpty(ticket.identifier)) {
            TextView idTv = new TextView(ctx);
            idTv.setText(ticket.identifier);
            idTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            idTv.setTypeface(Typeface.MONOSPACE);
            idTv.setTextColor(palette.faint);
            idTv.setFontFeatureSettings("tnum");
            LinearLayout.LayoutParams idLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            idLp.rightMargin = dp(8);
            topRow.addView(idTv, idLp);
        }

        if (!isEmpty(ticket.priority)) {
            TextView prioBadge = createPriorityBadge(ticket.priority);
            LinearLayout.LayoutParams pLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            pLp.rightMargin = dp(6);
            topRow.addView(prioBadge, pLp);
        }

        if (!isEmpty(ticket.type)) {
            TextView typeBadge = createBadge(mapTicketType(ticket.type), palette.code, palette.muted, palette.border);
            topRow.addView(typeBadge);
        }

        View spacer = new View(ctx);
        topRow.addView(spacer, new LinearLayout.LayoutParams(0, 1, 1f));

        topRow.addView(createStatusBadge(ticket.status));

        // Title
        TextView titleTv = new TextView(ctx);
        titleTv.setText(nonEmpty(ticket.title, "未命名任务"));
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        titleTv.setTypeface(Typeface.DEFAULT_BOLD);
        titleTv.setTextColor(palette.fg);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        titleLp.topMargin = dp(7);
        card.addView(titleTv, titleLp);

        // Body preview or expanded detail
        final TextView bodyTv;
        if (!isEmpty(ticket.body)) {
            bodyTv = new TextView(ctx);
            bodyTv.setText(ticket.body);
            bodyTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            bodyTv.setTextColor(palette.muted);
            bodyTv.setLineSpacing(0f, 1.45f);
            bodyTv.setMaxLines(initialExpanded ? 80 : 2);
            bodyTv.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams bLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            bLp.topMargin = dp(5);
            card.addView(bodyTv, bLp);
        } else {
            bodyTv = null;
        }

        // Sub-meta row: assignee / updatedAt / expand hint
        LinearLayout subRow = new LinearLayout(ctx);
        subRow.setOrientation(LinearLayout.HORIZONTAL);
        subRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(8);
        card.addView(subRow, subLp);

        StringBuilder metaSb = new StringBuilder();
        if (!isEmpty(ticket.assignee)) {
            metaSb.append("负责人: ").append(ticket.assignee);
        }
        if (ticket.updatedAt > 0) {
            if (metaSb.length() > 0) {
                metaSb.append("  ·  ");
            }
            metaSb.append(formatPastTimestamp(ticket.updatedAt));
        }
        TextView metaTv = new TextView(ctx);
        metaTv.setText(metaSb.length() > 0 ? metaSb.toString() : "点击查看详情");
        metaTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        metaTv.setTextColor(palette.faint);
        metaTv.setFontFeatureSettings("tnum");
        subRow.addView(metaTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        final TextView expandHint = new TextView(ctx);
        expandHint.setText(initialExpanded ? "收起 \u25B4" : "详情 \u25BE");
        expandHint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        expandHint.setTextColor(palette.faint);
        subRow.addView(expandHint);

        // Action row (always built, visibility toggled in-place on expand/collapse)
        final LinearLayout actions = new LinearLayout(ctx);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        actions.setVisibility((initialExpanded || approvable) ? View.VISIBLE : View.GONE);
        LinearLayout.LayoutParams actLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        actLp.topMargin = dp(10);
        card.addView(actions, actLp);

        TextView wbBtn = createActionButton("在工作台查看", false, false);
        wbBtn.setTextColor(palette.accent);
        wbBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (host != null) {
                    host.onOpenInWorkbench("/board");
                }
            }
        });
        actions.addView(wbBtn, new LinearLayout.LayoutParams(
                approvable ? 0 : LayoutParams.WRAP_CONTENT, dp(38), approvable ? 1f : 0f));

        if (approvable) {
            boolean isBusy = busyIds.contains("ticket:" + ticket.id);
            TextView approveBtn = createActionButton(isBusy ? "批准中..." : "批准", true, false);
            approveBtn.setEnabled(!isBusy);
            approveBtn.setAlpha(isBusy ? 0.55f : 1f);
            approveBtn.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticConfirm(v);
                    approveTicket(ticket);
                }
            });
            LinearLayout.LayoutParams apLp = new LinearLayout.LayoutParams(0, dp(38), 1f);
            apLp.leftMargin = dp(10);
            actions.addView(approveBtn, apLp);
        }

        card.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                boolean nowExpanded;
                if (expandedTicketIds.contains(ticket.id)) {
                    expandedTicketIds.remove(ticket.id);
                    nowExpanded = false;
                } else {
                    expandedTicketIds.add(ticket.id);
                    nowExpanded = true;
                }
                if (bodyTv != null) {
                    bodyTv.setMaxLines(nowExpanded ? 80 : 2);
                }
                expandHint.setText(nowExpanded ? "收起 \u25B4" : "详情 \u25BE");
                actions.setVisibility((nowExpanded || approvable) ? View.VISIBLE : View.GONE);
            }
        });

        return card;
    }

    private void approveTicket(final Models.BoardTicket ticket) {
        final String key = "ticket:" + ticket.id;
        if (busyIds.contains(key)) {
            return;
        }
        busyIds.add(key);
        renderActiveTab();

        api.approveBoardTicket(ticket.id, ticket.version, new ClarvyApiClient.Callback<Models.BoardTicket>() {
            @Override
            public void onSuccess(final Models.BoardTicket updated) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        busyIds.remove(key);
                        if (updated != null) {
                            for (int i = 0; i < boardTickets.size(); i++) {
                                if (ticket.id.equals(boardTickets.get(i).id)) {
                                    boardTickets.set(i, updated);
                                    break;
                                }
                            }
                        }
                        renderActiveTab();
                        showToast("任务已批准");
                        loadBoardTicketsOnly();
                        loadPendingDecisions(true);
                    }
                });
            }

            @Override
            public void onError(final int statusCode, final String code, final String message) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        busyIds.remove(key);
                        renderActiveTab();
                        showToast(HumanCopy.friendlyError(statusCode, code, message));
                    }
                });
            }
        });
    }

    private void showCreateTicketDialog() {
        final Context ctx = getContext();
        ScrollView scroll = new ScrollView(ctx);
        LinearLayout form = new LinearLayout(ctx);
        form.setOrientation(LinearLayout.VERTICAL);
        form.setPadding(dp(20), dp(12), dp(20), dp(8));
        scroll.addView(form);

        final String[] chosenProjectId = new String[] {
                !isEmpty(selectedProjectId) ? selectedProjectId
                        : (boardProjects.isEmpty() ? "" : boardProjects.get(0).id)
        };
        final String[] chosenType = new String[] { "task" };
        final String[] chosenPriority = new String[] { "medium" };

        if (!boardProjects.isEmpty()) {
            form.addView(createFormLabel("所属项目"));
            final LinearLayout projRow = new LinearLayout(ctx);
            projRow.setOrientation(LinearLayout.HORIZONTAL);
            HorizontalScrollView projScroll = new HorizontalScrollView(ctx);
            projScroll.setHorizontalScrollBarEnabled(false);
            projScroll.addView(projRow);
            form.addView(projScroll, marginBottom(dp(12)));

            final Runnable[] refreshProjPills = new Runnable[1];
            refreshProjPills[0] = new Runnable() {
                @Override
                public void run() {
                    projRow.removeAllViews();
                    for (int i = 0; i < boardProjects.size(); i++) {
                        final Models.BoardProject p = boardProjects.get(i);
                        String lbl = !isEmpty(p.name) ? p.name : nonEmpty(p.key, p.id);
                        projRow.addView(createFilterCapsule(lbl, p.id.equals(chosenProjectId[0]), new OnClickListener() {
                            @Override
                            public void onClick(View v) {
                                ThemePalette.hapticLight(v);
                                chosenProjectId[0] = p.id;
                                refreshProjPills[0].run();
                            }
                        }));
                    }
                }
            };
            refreshProjPills[0].run();
        }

        form.addView(createFormLabel("任务标题 *"));
        final EditText titleInput = createStyledInput("请输入任务标题", false);
        form.addView(titleInput, marginBottom(dp(12)));

        form.addView(createFormLabel("任务类型"));
        final LinearLayout typeRow = new LinearLayout(ctx);
        typeRow.setOrientation(LinearLayout.HORIZONTAL);
        form.addView(typeRow, marginBottom(dp(12)));
        final Runnable[] refreshTypePills = new Runnable[1];
        refreshTypePills[0] = new Runnable() {
            @Override
            public void run() {
                typeRow.removeAllViews();
                for (int i = 0; i < TICKET_TYPES.length; i++) {
                    final String val = TICKET_TYPES[i];
                    typeRow.addView(createFilterCapsule(TICKET_TYPE_LABELS[i], val.equals(chosenType[0]), new OnClickListener() {
                        @Override
                        public void onClick(View v) {
                            ThemePalette.hapticLight(v);
                            chosenType[0] = val;
                            refreshTypePills[0].run();
                        }
                    }));
                }
            }
        };
        refreshTypePills[0].run();

        form.addView(createFormLabel("优先级"));
        final LinearLayout prioRow = new LinearLayout(ctx);
        prioRow.setOrientation(LinearLayout.HORIZONTAL);
        form.addView(prioRow, marginBottom(dp(12)));
        final Runnable[] refreshPrioPills = new Runnable[1];
        refreshPrioPills[0] = new Runnable() {
            @Override
            public void run() {
                prioRow.removeAllViews();
                for (int i = 0; i < PRIORITY_KEYS.length; i++) {
                    final String val = PRIORITY_KEYS[i];
                    prioRow.addView(createFilterCapsule(PRIORITY_LABELS[i], val.equals(chosenPriority[0]), new OnClickListener() {
                        @Override
                        public void onClick(View v) {
                            ThemePalette.hapticLight(v);
                            chosenPriority[0] = val;
                            refreshPrioPills[0].run();
                        }
                    }));
                }
            }
        };
        refreshPrioPills[0].run();

        form.addView(createFormLabel("任务描述"));
        final EditText bodyInput = createStyledInput("背景说明、期望输出或完成标准（可选）", true);
        form.addView(bodyInput, marginBottom(dp(4)));

        final AlertDialog dialog = new AlertDialog.Builder(ctx, dialogThemeRes())
                .setTitle("新建任务")
                .setView(scroll)
                .setNegativeButton("取消", null)
                .setPositiveButton("创建", null)
                .create();

        dialog.setOnShowListener(new DialogInterface.OnShowListener() {
            @Override
            public void onShow(DialogInterface d) {
                dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        String title = titleInput.getText() != null ? titleInput.getText().toString().trim() : "";
                        String body = bodyInput.getText() != null ? bodyInput.getText().toString().trim() : "";
                        if (title.isEmpty()) {
                            showToast("请输入任务标题");
                            return;
                        }
                        ThemePalette.hapticConfirm(v);
                        dialog.dismiss();
                        api.createBoardTicket(chosenProjectId[0], chosenType[0], title, body, chosenPriority[0],
                                new ClarvyApiClient.Callback<Models.BoardTicket>() {
                                    @Override
                                    public void onSuccess(Models.BoardTicket created) {
                                        runOnUi(new Runnable() {
                                            @Override
                                            public void run() {
                                                showToast("任务已创建");
                                                loadBoardTicketsOnly();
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
        });
        dialog.show();
    }

    // ==================== TAB 2: SCHEDULED REMINDERS ====================

    private void renderCronTab() {
        Context ctx = getContext();

        LinearLayout actionBar = new LinearLayout(ctx);
        actionBar.setOrientation(LinearLayout.HORIZONTAL);
        actionBar.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams barLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        barLp.bottomMargin = dp(12);
        contentContainer.addView(actionBar, barLp);

        TextView countTv = new TextView(ctx);
        countTv.setText("定时提醒 · " + cronJobs.size() + " 条");
        countTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        countTv.setTextColor(palette.faint);
        countTv.setFontFeatureSettings("tnum");
        actionBar.addView(countTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        TextView newBtn = new TextView(ctx);
        newBtn.setText("+ 新建提醒");
        newBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        newBtn.setTypeface(Typeface.DEFAULT_BOLD);
        newBtn.setTextColor(palette.primaryFg);
        newBtn.setGravity(Gravity.CENTER);
        newBtn.setPadding(dp(14), dp(8), dp(14), dp(8));
        newBtn.setBackground(ThemePalette.rippleRounded(
                palette.primary, 0, 0, dp(999), palette.accentSoft));
        newBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                showCreateCronDialog();
            }
        });
        actionBar.addView(newBtn);

        if (!errorCron.isEmpty()) {
            contentContainer.addView(createErrorBanner(errorCron, new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    loadCronJobs(true);
                }
            }));
        }

        if (loadingCron && cronJobs.isEmpty()) {
            contentContainer.addView(createEmptyCard("\u2026", "正在加载定时提醒", "请稍候"));
            return;
        }

        if (cronJobs.isEmpty()) {
            contentContainer.addView(createEmptyCard(
                    "\u23F0",
                    "暂无定时提醒",
                    "点击右上角「+ 新建提醒」，到点自动为你整理日报、检查进度或发送提醒。"));
            return;
        }

        for (int i = 0; i < cronJobs.size(); i++) {
            contentContainer.addView(buildCronCard(cronJobs.get(i)));
        }
    }

    private View buildCronCard(final Models.CronJob job) {
        Context ctx = getContext();
        final boolean initialExpanded = expandedCronIds.contains(job.id);
        final String humanSchedule = HumanCopy.formatCronHuman(job.schedule);
        final boolean isCustomRule = "自定义计划".equals(humanSchedule) && !isEmpty(job.schedule);

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(14), dp(14), dp(14), dp(12));
        card.setBackground(ThemePalette.rippleRounded(
                palette.surface, palette.border, 1, dp(12), palette.accentSoft));
        card.setElevation(palette.dark ? 0f : dp(2));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = dp(10);
        card.setLayoutParams(cardLp);

        // Top row: Name + Switch
        LinearLayout topRow = new LinearLayout(ctx);
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        card.addView(topRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        LinearLayout titleCol = new LinearLayout(ctx);
        titleCol.setOrientation(LinearLayout.VERTICAL);
        topRow.addView(titleCol, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        TextView nameTv = new TextView(ctx);
        nameTv.setText(nonEmpty(job.label, "未命名提醒"));
        nameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        nameTv.setTypeface(Typeface.DEFAULT_BOLD);
        nameTv.setTextColor(job.enabled ? palette.fg : palette.muted);
        titleCol.addView(nameTv);

        // Badges row: human schedule + oneshot/loop + lastStatus
        LinearLayout badgeRow = new LinearLayout(ctx);
        badgeRow.setOrientation(LinearLayout.HORIZONTAL);
        badgeRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams badgeRowLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        badgeRowLp.topMargin = dp(6);
        titleCol.addView(badgeRow, badgeRowLp);

        TextView schedBadge = createBadge(humanSchedule, palette.code, palette.fg, palette.border);
        schedBadge.setFontFeatureSettings("tnum");
        LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        sLp.rightMargin = dp(6);
        badgeRow.addView(schedBadge, sLp);

        TextView modeBadge = createBadge(
                job.oneshot ? "仅一次" : "循环",
                job.oneshot ? palette.warningSoft : palette.accentSoft,
                job.oneshot ? palette.warning : palette.accent,
                0);
        LinearLayout.LayoutParams mLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        mLp.rightMargin = dp(6);
        badgeRow.addView(modeBadge, mLp);

        if (!isEmpty(job.lastStatus)) {
            badgeRow.addView(createCronStatusBadge(job.lastStatus));
        }

        final Switch toggle = new Switch(ctx);
        toggle.setChecked(job.enabled);
        styleSwitch(toggle);
        toggle.setOnCheckedChangeListener(new CompoundButton.OnCheckedChangeListener() {
            @Override
            public void onCheckedChanged(CompoundButton buttonView, final boolean isChecked) {
                if (isChecked == job.enabled) {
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
                                renderActiveTab();
                                showToast(job.enabled ? "已启用提醒" : "已暂停提醒");
                            }
                        });
                    }

                    @Override
                    public void onError(final int statusCode, final String code, final String message) {
                        runOnUi(new Runnable() {
                            @Override
                            public void run() {
                                renderActiveTab();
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

        // Prompt summary (expandable in-place)
        final TextView promptTv;
        if (!isEmpty(job.prompt)) {
            promptTv = new TextView(ctx);
            promptTv.setText(job.prompt);
            promptTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            promptTv.setTextColor(palette.muted);
            promptTv.setLineSpacing(0f, 1.42f);
            promptTv.setMaxLines(initialExpanded ? 40 : 3);
            promptTv.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams pLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            pLp.topMargin = dp(8);
            card.addView(promptTv, pLp);
        } else {
            promptTv = null;
        }

        // Optional raw schedule line for complex custom rules (only shown when expanded)
        final TextView rawRuleTv;
        if (isCustomRule) {
            rawRuleTv = new TextView(ctx);
            rawRuleTv.setText("自定义规则：" + job.schedule);
            rawRuleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            rawRuleTv.setTypeface(Typeface.MONOSPACE);
            rawRuleTv.setTextColor(palette.faint);
            rawRuleTv.setVisibility(initialExpanded ? View.VISIBLE : View.GONE);
            LinearLayout.LayoutParams rrLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            rrLp.topMargin = dp(6);
            card.addView(rawRuleTv, rrLp);
        } else {
            rawRuleTv = null;
        }

        // Run times meta
        if (job.nextRunAt > 0 || job.lastRunAt > 0) {
            StringBuilder sb = new StringBuilder();
            if (job.nextRunAt > 0) {
                sb.append("下次提醒：").append(formatFutureOrPastTimestamp(job.nextRunAt));
            }
            if (job.lastRunAt > 0) {
                if (sb.length() > 0) {
                    sb.append("  ·  ");
                }
                sb.append("上次执行：").append(formatPastTimestamp(job.lastRunAt));
            }
            TextView runMeta = new TextView(ctx);
            runMeta.setText(sb.toString());
            runMeta.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            runMeta.setTextColor(palette.faint);
            runMeta.setFontFeatureSettings("tnum");
            LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            rLp.topMargin = dp(6);
            card.addView(runMeta, rLp);
        }

        // Card tap toggles prompt/custom rule expansion in-place
        card.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                if (promptTv == null && rawRuleTv == null) {
                    return;
                }
                ThemePalette.hapticLight(v);
                boolean nowExpanded;
                if (expandedCronIds.contains(job.id)) {
                    expandedCronIds.remove(job.id);
                    nowExpanded = false;
                } else {
                    expandedCronIds.add(job.id);
                    nowExpanded = true;
                }
                if (promptTv != null) {
                    promptTv.setMaxLines(nowExpanded ? 40 : 3);
                }
                if (rawRuleTv != null) {
                    rawRuleTv.setVisibility(nowExpanded ? View.VISIBLE : View.GONE);
                }
            }
        });

        // Bottom actions: Run Now + Delete
        LinearLayout actions = new LinearLayout(ctx);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams actLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        actLp.topMargin = dp(10);
        card.addView(actions, actLp);

        boolean runningNow = busyIds.contains("cronrun:" + job.id);
        TextView runBtn = createActionButton(runningNow ? "执行中..." : "立即执行", false, false);
        runBtn.setTextColor(palette.accent);
        runBtn.setEnabled(!runningNow);
        runBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                runCronNow(job);
            }
        });
        actions.addView(runBtn, new LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, dp(36)));

        View spacer = new View(ctx);
        actions.addView(spacer, new LinearLayout.LayoutParams(0, 1, 1f));

        TextView delBtn = createActionButton("删除", false, true);
        delBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                confirmDeleteCron(job);
            }
        });
        actions.addView(delBtn, new LinearLayout.LayoutParams(LayoutParams.WRAP_CONTENT, dp(36)));

        return card;
    }

    private void runCronNow(final Models.CronJob job) {
        final String key = "cronrun:" + job.id;
        if (busyIds.contains(key)) {
            return;
        }
        busyIds.add(key);
        renderActiveTab();

        api.runCronJobNow(job.id, new ClarvyApiClient.Callback<Boolean>() {
            @Override
            public void onSuccess(Boolean data) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        busyIds.remove(key);
                        renderActiveTab();
                        showToast("已开始执行「" + nonEmpty(job.label, "提醒") + "」");
                    }
                });
            }

            @Override
            public void onError(final int statusCode, final String code, final String message) {
                runOnUi(new Runnable() {
                    @Override
                    public void run() {
                        busyIds.remove(key);
                        renderActiveTab();
                        showToast(HumanCopy.friendlyError(statusCode, code, message));
                    }
                });
            }
        });
    }

    private void confirmDeleteCron(final Models.CronJob job) {
        String title = nonEmpty(job.label, HumanCopy.formatCronHuman(job.schedule));
        new AlertDialog.Builder(getContext(), dialogThemeRes())
                .setTitle("删除定时提醒")
                .setMessage("确定要删除「" + title + "」吗？删除后将不再按计划提醒。")
                .setNegativeButton("取消", null)
                .setPositiveButton("删除", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        ThemePalette.hapticConfirm(TasksScreen.this);
                        api.deleteCronJob(job.id, new ClarvyApiClient.Callback<Boolean>() {
                            @Override
                            public void onSuccess(Boolean data) {
                                runOnUi(new Runnable() {
                                    @Override
                                    public void run() {
                                        for (int i = 0; i < cronJobs.size(); i++) {
                                            if (job.id.equals(cronJobs.get(i).id)) {
                                                cronJobs.remove(i);
                                                break;
                                            }
                                        }
                                        renderActiveTab();
                                        showToast("已删除定时提醒");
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
                })
                .show();
    }

    private void showCreateCronDialog() {
        final Context ctx = getContext();
        ScrollView scroll = new ScrollView(ctx);
        LinearLayout form = new LinearLayout(ctx);
        form.setOrientation(LinearLayout.VERTICAL);
        form.setPadding(dp(20), dp(12), dp(20), dp(8));
        scroll.addView(form);

        // State for natural frequency/time picker
        final int[] chosenFreq = new int[] { FREQ_WEEKDAYS };
        final int[] chosenHour = new int[] { 9 };
        final int[] chosenMinute = new int[] { 0 };
        final boolean[] selectedDays = new boolean[] { true, false, false, false, false, false, false }; // Mon default
        final boolean[] advancedExpanded = new boolean[] { false };

        form.addView(createFormLabel("提醒名称（可选）"));
        final EditText labelInput = createStyledInput("例如：工作日早报", false);
        form.addView(labelInput, marginBottom(dp(12)));

        form.addView(createFormLabel("重复频率"));
        HorizontalScrollView freqScroll = new HorizontalScrollView(ctx);
        freqScroll.setHorizontalScrollBarEnabled(false);
        final LinearLayout freqRow = new LinearLayout(ctx);
        freqRow.setOrientation(LinearLayout.HORIZONTAL);
        freqScroll.addView(freqRow);
        form.addView(freqScroll, marginBottom(dp(10)));

        // Weekly days selector (only visible when FREQ_WEEKLY is chosen)
        final LinearLayout weekdayRow = new LinearLayout(ctx);
        weekdayRow.setOrientation(LinearLayout.HORIZONTAL);
        weekdayRow.setGravity(Gravity.CENTER_VERTICAL);
        weekdayRow.setVisibility(View.GONE);
        form.addView(weekdayRow, marginBottom(dp(10)));

        // Time picker row
        final LinearLayout timeRow = new LinearLayout(ctx);
        timeRow.setOrientation(LinearLayout.HORIZONTAL);
        timeRow.setGravity(Gravity.CENTER_VERTICAL);
        timeRow.setPadding(dp(12), dp(11), dp(12), dp(11));
        timeRow.setBackground(ThemePalette.rippleRounded(
                palette.bg, palette.borderStrong, 1, dp(8), palette.accentSoft));

        final TextView timeLabelTv = new TextView(ctx);
        timeLabelTv.setText("提醒时间");
        timeLabelTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        timeLabelTv.setTextColor(palette.fg);
        timeRow.addView(timeLabelTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        final TextView timeValueTv = new TextView(ctx);
        timeValueTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        timeValueTv.setTypeface(Typeface.DEFAULT_BOLD);
        timeValueTv.setTextColor(palette.accent);
        timeValueTv.setFontFeatureSettings("tnum");
        timeRow.addView(timeValueTv);

        TextView timeArrowTv = new TextView(ctx);
        timeArrowTv.setText(" \u25B8");
        timeArrowTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        timeArrowTv.setTextColor(palette.faint);
        timeRow.addView(timeArrowTv);
        form.addView(timeRow, marginBottom(dp(10)));

        // Live Chinese schedule preview banner
        final TextView previewTv = new TextView(ctx);
        previewTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        previewTv.setTypeface(Typeface.DEFAULT_BOLD);
        previewTv.setTextColor(palette.accent);
        previewTv.setPadding(dp(12), dp(8), dp(12), dp(8));
        previewTv.setBackground(ThemePalette.rounded(palette.accentSoft, 0, 0, dp(8)));
        previewTv.setFontFeatureSettings("tnum");
        form.addView(previewTv, marginBottom(dp(12)));

        // What to do (Prompt)
        form.addView(createFormLabel("到点要做什么 *"));
        final EditText promptInput = createStyledInput("例如：汇总昨天的工作进度并生成简报", true);
        form.addView(promptInput, marginBottom(dp(12)));

        // Collapsible advanced custom rule section (collapsed by default)
        final TextView advancedToggle = new TextView(ctx);
        advancedToggle.setText("高级设置（自定义规则） \u25BE");
        advancedToggle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        advancedToggle.setTextColor(palette.faint);
        advancedToggle.setPadding(dp(2), dp(6), dp(2), dp(6));
        form.addView(advancedToggle, marginBottom(dp(4)));

        final LinearLayout advancedBox = new LinearLayout(ctx);
        advancedBox.setOrientation(LinearLayout.VERTICAL);
        advancedBox.setVisibility(View.GONE);
        advancedBox.setPadding(dp(12), dp(10), dp(12), dp(10));
        advancedBox.setBackground(ThemePalette.rounded(palette.code, palette.border, 1, dp(8)));

        TextView advHint = new TextView(ctx);
        advHint.setText("仅在需要特殊周期时填写 5 段定时规则，留空则按上方选择自动生成。");
        advHint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        advHint.setTextColor(palette.faint);
        advHint.setLineSpacing(0f, 1.35f);
        advancedBox.addView(advHint, marginBottom(dp(8)));

        final EditText customRuleInput = createStyledInput("留空则自动生成（例如 0 9 * * 1-5）", false);
        customRuleInput.setTypeface(Typeface.MONOSPACE);
        customRuleInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        advancedBox.addView(customRuleInput);
        form.addView(advancedBox, marginBottom(dp(4)));

        final Runnable updatePreviewAndTime = new Runnable() {
            @Override
            public void run() {
                String hhmm = String.format(Locale.US, "%02d:%02d", chosenHour[0], chosenMinute[0]);
                if (chosenFreq[0] == FREQ_HOURLY) {
                    timeLabelTv.setText("每小时触发分钟");
                    timeValueTv.setText(chosenMinute[0] == 0
                            ? "整点 (:00)"
                            : String.format(Locale.US, "第 %02d 分", chosenMinute[0]));
                } else {
                    timeLabelTv.setText("提醒时间");
                    timeValueTv.setText(hhmm);
                }

                String customRule = advancedExpanded[0] && customRuleInput.getText() != null
                        ? customRuleInput.getText().toString().trim()
                        : "";
                if (!customRule.isEmpty()) {
                    String human = HumanCopy.formatCronHuman(customRule);
                    previewTv.setText("自定义计划".equals(human)
                            ? "将按自定义规则执行提醒"
                            : (human + " 提醒"));
                } else {
                    previewTv.setText(buildNaturalPreview(
                            chosenFreq[0], chosenHour[0], chosenMinute[0], selectedDays));
                }
            }
        };

        final Runnable[] refreshWeekdayPills = new Runnable[1];
        refreshWeekdayPills[0] = new Runnable() {
            @Override
            public void run() {
                weekdayRow.removeAllViews();
                for (int i = 0; i < WEEKDAY_LABELS.length; i++) {
                    final int idx = i;
                    boolean checked = selectedDays[idx];
                    TextView dayBtn = new TextView(ctx);
                    dayBtn.setText(WEEKDAY_LABELS[idx]);
                    dayBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
                    dayBtn.setTypeface(checked ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
                    dayBtn.setTextColor(checked ? palette.accent : palette.muted);
                    dayBtn.setGravity(Gravity.CENTER);
                    dayBtn.setBackground(ThemePalette.rippleRounded(
                            checked ? palette.accentSoft : palette.surface,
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
                            refreshWeekdayPills[0].run();
                            updatePreviewAndTime.run();
                        }
                    });
                    LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(0, dp(34), 1f);
                    if (i < WEEKDAY_LABELS.length - 1) {
                        dlp.rightMargin = dp(5);
                    }
                    weekdayRow.addView(dayBtn, dlp);
                }
            }
        };

        final Runnable[] refreshFreqPills = new Runnable[1];
        refreshFreqPills[0] = new Runnable() {
            @Override
            public void run() {
                freqRow.removeAllViews();
                for (int i = 0; i < FREQ_LABELS.length; i++) {
                    final int freqIndex = i;
                    boolean active = chosenFreq[0] == freqIndex;
                    freqRow.addView(createFilterCapsule(FREQ_LABELS[i], active, new OnClickListener() {
                        @Override
                        public void onClick(View v) {
                            if (chosenFreq[0] != freqIndex) {
                                ThemePalette.hapticLight(v);
                                chosenFreq[0] = freqIndex;
                                weekdayRow.setVisibility(freqIndex == FREQ_WEEKLY ? View.VISIBLE : View.GONE);
                                refreshFreqPills[0].run();
                                updatePreviewAndTime.run();
                            }
                        }
                    }));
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
                                updatePreviewAndTime.run();
                            }
                        },
                        chosenHour[0],
                        chosenMinute[0],
                        true);
                picker.show();
            }
        });

        advancedToggle.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                advancedExpanded[0] = !advancedExpanded[0];
                advancedBox.setVisibility(advancedExpanded[0] ? View.VISIBLE : View.GONE);
                advancedToggle.setText(advancedExpanded[0]
                        ? "收起高级设置 \u25B4"
                        : "高级设置（自定义规则） \u25BE");
                updatePreviewAndTime.run();
            }
        });

        customRuleInput.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {}

            @Override
            public void afterTextChanged(Editable s) {
                updatePreviewAndTime.run();
            }
        });

        refreshFreqPills[0].run();
        refreshWeekdayPills[0].run();
        updatePreviewAndTime.run();

        final AlertDialog dialog = new AlertDialog.Builder(ctx, dialogThemeRes())
                .setTitle("新建定时提醒")
                .setView(scroll)
                .setNegativeButton("取消", null)
                .setPositiveButton("创建", null)
                .create();

        dialog.setOnShowListener(new DialogInterface.OnShowListener() {
            @Override
            public void onShow(DialogInterface d) {
                dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        String label = labelInput.getText() != null ? labelInput.getText().toString().trim() : "";
                        String prompt = promptInput.getText() != null ? promptInput.getText().toString().trim() : "";
                        if (prompt.isEmpty()) {
                            showToast("请填写到点要做什么");
                            return;
                        }
                        String customRule = advancedExpanded[0] && customRuleInput.getText() != null
                                ? customRuleInput.getText().toString().trim()
                                : "";
                        String schedule;
                        if (!customRule.isEmpty()) {
                            String[] parts = customRule.split("\\s+");
                            if (parts.length != 5) {
                                showToast("自定义规则需为 5 段格式，或留空自动生成");
                                return;
                            }
                            schedule = customRule;
                        } else {
                            schedule = buildCronExpression(
                                    chosenFreq[0], chosenHour[0], chosenMinute[0], selectedDays);
                        }
                        boolean oneshot = (chosenFreq[0] == FREQ_ONCE);
                        if (label.isEmpty()) {
                            label = prompt.length() > 16 ? prompt.substring(0, 16) : prompt;
                        }
                        ThemePalette.hapticConfirm(v);
                        dialog.dismiss();
                        api.createCronJob(label, schedule, prompt, oneshot, new ClarvyApiClient.Callback<Models.CronJob>() {
                            @Override
                            public void onSuccess(Models.CronJob created) {
                                runOnUi(new Runnable() {
                                    @Override
                                    public void run() {
                                        showToast("定时提醒已创建");
                                        loadCronJobs(true);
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
        });
        dialog.show();
    }

    private String buildCronExpression(int freq, int hour, int minute, boolean[] selectedDays) {
        if (freq == FREQ_HOURLY) {
            return minute + " * * * *";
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
        // FREQ_DAILY or FREQ_ONCE
        return minute + " " + hour + " * * *";
    }

    private String buildNaturalPreview(int freq, int hour, int minute, boolean[] selectedDays) {
        String hhmm = String.format(Locale.US, "%02d:%02d", hour, minute);
        if (freq == FREQ_DAILY) {
            return "每天 " + hhmm + " 提醒";
        }
        if (freq == FREQ_WEEKDAYS) {
            return "每个工作日 " + hhmm + " 提醒";
        }
        if (freq == FREQ_HOURLY) {
            return minute == 0
                    ? "每小时整点提醒"
                    : String.format(Locale.US, "每小时第 %02d 分提醒", minute);
        }
        if (freq == FREQ_ONCE) {
            return "下一次 " + hhmm + " 提醒（仅一次）";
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
            return "每天 " + hhmm + " 提醒";
        }
        if (weekdaysOnly) {
            return "每个工作日 " + hhmm + " 提醒";
        }
        if (count == 0) {
            return "每周一 " + hhmm + " 提醒";
        }
        return "每周" + sb.toString() + " " + hhmm + " 提醒";
    }

    // ==================== UI HELPERS ====================

    private View createFilterCapsule(String label, boolean active, OnClickListener listener) {
        TextView tv = new TextView(getContext());
        tv.setText(label);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        tv.setTypeface(active ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
        tv.setTextColor(active ? palette.accent : palette.muted);
        tv.setGravity(Gravity.CENTER);
        tv.setSingleLine(true);
        tv.setPadding(dp(12), dp(7), dp(12), dp(7));
        tv.setBackground(ThemePalette.rippleRounded(
                active ? palette.accentSoft : palette.surface,
                active ? palette.accent : palette.border,
                1,
                dp(999),
                palette.accentSoft));
        tv.setOnClickListener(listener);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        lp.rightMargin = dp(8);
        tv.setLayoutParams(lp);
        return tv;
    }

    private TextView createBadge(String text, int bgColor, int fgColor, int strokeColor) {
        TextView tv = new TextView(getContext());
        tv.setText(text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setTextColor(fgColor);
        tv.setPadding(dp(8), dp(3), dp(8), dp(3));
        tv.setBackground(ThemePalette.rounded(bgColor, strokeColor, strokeColor == 0 ? 0 : 1, dp(6)));
        return tv;
    }

    private TextView createPriorityBadge(String priority) {
        String p = priority != null ? priority.trim().toLowerCase(Locale.US) : "";
        if ("urgent".equals(p)) {
            return createBadge("紧急", palette.warningSoft, palette.warning, 0);
        } else if ("high".equals(p)) {
            return createBadge("高优", palette.warningSoft, palette.warning, 0);
        } else if ("medium".equals(p)) {
            return createBadge("中", palette.accentSoft, palette.accent, 0);
        } else if ("low".equals(p)) {
            return createBadge("低", palette.sidebar, palette.faint, 0);
        }
        return createBadge("常规", palette.sidebar, palette.muted, 0);
    }

    private TextView createStatusBadge(String status) {
        String label = HumanCopy.taskStatusLabel(status);
        String s = status != null ? status.trim().toLowerCase(Locale.US) : "";
        if ("done".equals(s) || "completed".equals(s) || "closed".equals(s)) {
            return createBadge(label, palette.successSoft, palette.success, 0);
        } else if ("in_progress".equals(s) || "running".equals(s) || "doing".equals(s)) {
            return createBadge(label, palette.accentSoft, palette.accent, 0);
        } else if (isTicketStatusApproval(s) || "blocked".equals(s) || "failed".equals(s) || "error".equals(s)) {
            return createBadge(label, palette.warningSoft, palette.warning, 0);
        }
        return createBadge(label, palette.sidebar, palette.muted, 0);
    }

    private TextView createCronStatusBadge(String lastStatus) {
        String label = HumanCopy.cronStatusLabel(lastStatus);
        String s = lastStatus != null ? lastStatus.trim().toLowerCase(Locale.US) : "";
        if ("ok".equals(s) || "success".equals(s) || "completed".equals(s)) {
            return createBadge(label, palette.successSoft, palette.success, 0);
        } else if ("running".equals(s)) {
            return createBadge(label, palette.accentSoft, palette.accent, 0);
        } else if ("failed".equals(s) || "error".equals(s) || "timeout".equals(s)) {
            return createBadge(label, palette.warningSoft, palette.warning, 0);
        }
        return createBadge(label, palette.sidebar, palette.muted, 0);
    }

    private TextView createActionButton(String label, boolean primary, boolean danger) {
        TextView btn = new TextView(getContext());
        btn.setText(label);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        btn.setTypeface(primary ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
        btn.setGravity(Gravity.CENTER);
        btn.setPadding(dp(14), dp(8), dp(14), dp(8));
        if (primary) {
            btn.setTextColor(palette.primaryFg);
            btn.setBackground(ThemePalette.rippleRounded(
                    palette.primary, 0, 0, dp(8), palette.accentSoft));
        } else if (danger) {
            btn.setTextColor(palette.danger);
            btn.setBackground(ThemePalette.rippleRounded(
                    palette.dangerSoft, 0, 0, dp(8), palette.dangerSoft));
        } else {
            btn.setTextColor(palette.fg);
            btn.setBackground(ThemePalette.rippleRounded(
                    palette.surface, palette.borderStrong, 1, dp(8), palette.accentSoft));
        }
        return btn;
    }

    private View createErrorBanner(String message, OnClickListener retryListener) {
        LinearLayout box = new LinearLayout(getContext());
        box.setOrientation(LinearLayout.HORIZONTAL);
        box.setGravity(Gravity.CENTER_VERTICAL);
        box.setPadding(dp(12), dp(10), dp(12), dp(10));
        box.setBackground(ThemePalette.rounded(palette.surface, palette.borderStrong, 1, dp(10)));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(12);
        box.setLayoutParams(lp);

        TextView msg = new TextView(getContext());
        msg.setText(message);
        msg.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        msg.setTextColor(palette.muted);
        box.addView(msg, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        TextView retry = new TextView(getContext());
        retry.setText("重试");
        retry.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        retry.setTypeface(Typeface.DEFAULT_BOLD);
        retry.setTextColor(palette.accent);
        retry.setPadding(dp(10), dp(6), dp(10), dp(6));
        retry.setBackground(ThemePalette.rippleRounded(0, 0, 0, dp(6), palette.accentSoft));
        retry.setOnClickListener(retryListener);
        box.addView(retry);
        return box;
    }

    private View createEmptyCard(String symbol, String title, String subtitle) {
        LinearLayout box = new LinearLayout(getContext());
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        box.setPadding(dp(24), dp(36), dp(24), dp(36));
        box.setBackground(ThemePalette.rounded(palette.surface, palette.border, 1, dp(14)));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(8);
        box.setLayoutParams(lp);

        TextView sym = new TextView(getContext());
        sym.setText(symbol);
        sym.setTextSize(TypedValue.COMPLEX_UNIT_SP, 26);
        sym.setTextColor(palette.faint);
        box.addView(sym);

        TextView titleTv = new TextView(getContext());
        titleTv.setText(title);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f);
        titleTv.setTypeface(Typeface.DEFAULT_BOLD);
        titleTv.setTextColor(palette.fg);
        LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        tLp.topMargin = dp(10);
        box.addView(titleTv, tLp);

        TextView subTv = new TextView(getContext());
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
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setTextColor(palette.muted);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = dp(6);
        tv.setLayoutParams(lp);
        return tv;
    }

    private EditText createStyledInput(String hint, boolean multiline) {
        EditText et = new EditText(getContext());
        et.setHint(hint);
        et.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        et.setTextColor(palette.fg);
        et.setHintTextColor(palette.faint);
        et.setBackground(ThemePalette.rounded(palette.bg, palette.borderStrong, 1, dp(8)));
        et.setPadding(dp(12), dp(10), dp(12), dp(10));
        if (multiline) {
            et.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
            et.setMinLines(3);
            et.setMaxLines(6);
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
                palette.accent, palette.faint
        }));
        sw.setTrackTintList(new ColorStateList(states, new int[] {
                palette.accentSoft, palette.borderStrong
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

    private boolean isTicketPendingApproval(Models.BoardTicket ticket) {
        if (ticket == null || ticket.status == null) {
            return false;
        }
        return isTicketStatusApproval(ticket.status.trim().toLowerCase(Locale.US));
    }

    private boolean isTicketStatusApproval(String lower) {
        return "waiting_human".equals(lower)
                || "pending_approval".equals(lower)
                || "awaiting_approval".equals(lower)
                || "review".equals(lower)
                || "needs_approval".equals(lower)
                || "pending".equals(lower);
    }

    private String mapTicketType(String type) {
        if (type == null) {
            return "任务";
        }
        String t = type.trim().toLowerCase(Locale.US);
        if ("feature".equals(t)) {
            return "需求";
        } else if ("bug".equals(t)) {
            return "缺陷";
        } else if ("research".equals(t)) {
            return "调研";
        } else if ("task".equals(t)) {
            return "任务";
        }
        return "事项";
    }

    private String formatPastTimestamp(long ts) {
        if (ts <= 0L) {
            return "";
        }
        return HumanCopy.formatChineseRelativeTime(ts);
    }

    private String formatFutureOrPastTimestamp(long ts) {
        if (ts <= 0L) {
            return "";
        }
        long ms = ts < 100000000000L ? ts * 1000L : ts;
        long now = System.currentTimeMillis();
        if (ms <= now) {
            return HumanCopy.formatChineseRelativeTime(ms);
        }
        Calendar targetCal = Calendar.getInstance();
        targetCal.setTimeInMillis(ms);
        Calendar nowCal = Calendar.getInstance();
        nowCal.setTimeInMillis(now);

        boolean sameYear = targetCal.get(Calendar.YEAR) == nowCal.get(Calendar.YEAR);
        int dayDiff = targetCal.get(Calendar.DAY_OF_YEAR) - nowCal.get(Calendar.DAY_OF_YEAR);
        SimpleDateFormat timeFmt = TIME_ONLY_FMT.get();
        if (sameYear && dayDiff == 0 && timeFmt != null) {
            return "今天 " + timeFmt.format(new Date(ms));
        }
        if (sameYear && dayDiff == 1 && timeFmt != null) {
            return "明天 " + timeFmt.format(new Date(ms));
        }
        SimpleDateFormat fullFmt = FUTURE_DATE_TIME_FMT.get();
        return fullFmt != null ? fullFmt.format(new Date(ms)) : "";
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
