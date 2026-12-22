package com.clarvy.android.ui;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.ObjectAnimator;
import android.animation.ValueAnimator;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.Context;
import android.content.DialogInterface;
import android.graphics.PorterDuff;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.text.Editable;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

import com.clarvy.android.R;
import com.clarvy.android.model.Models;

import java.util.ArrayList;
import java.util.Calendar;
import java.util.List;
import java.util.Locale;

/**
 * 304dp consumer-grade minimalist left slide-out drawer built purely on FrameLayout + ObjectAnimator.
 * Structure:
 * - Top: clean search box + new chat button
 * - Middle: pinned + lightweight time-grouped single-line conversation list (running/unread dot only)
 * - Bottom fixed area (strictly 3 items, zero duplicate entries, zero online/offline status):
 *   1. 待确认与提醒 (with numeric badge only when pendingCount > 0)
 *   2. 探索
 *   3. Personal account row (avatar + nickname + settings icon -> enters Settings)
 */
public final class DrawerController {

    public interface Host {
        void onSelectSession(Models.SessionMeta session);
        void onNewChat();
        void onSearchQueryChanged(String query);
        void onLoadMoreSessions();
        void onRenameSession(Models.SessionMeta session, String newTitle);
        void onTogglePinSession(Models.SessionMeta session, boolean pinned);
        void onDeleteSession(Models.SessionMeta session);
        void onOpenReminders();
        void onOpenExplore();
        void onOpenSettings();
    }

    private final Context ctx;
    private final Host host;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private ThemePalette palette;

    private final DrawerOverlayLayout overlayRoot;
    private final View scrimView;
    private final LinearLayout drawerPanel;
    private final View rightDivider;

    // Top search & new chat
    private LinearLayout topBar;
    private LinearLayout searchBox;
    private ImageView searchIcon;
    private EditText searchInput;
    private ImageView clearSearchBtn;
    private FrameLayout newChatBtn;
    private ImageView newChatIcon;

    // Session list container
    private ScrollView listScroll;
    private LinearLayout listColumn;
    private LinearLayout paginationFooter;

    // Bottom fixed area (strictly 3 entries)
    private View bottomDivider;
    private LinearLayout bottomArea;

    private LinearLayout remindersRow;
    private ImageView remindersIcon;
    private TextView remindersLabel;
    private TextView remindersBadge;

    private LinearLayout exploreRow;
    private ImageView exploreIcon;
    private TextView exploreLabel;
    private ImageView exploreChevron;

    private View accountDivider;
    private LinearLayout accountRow;
    private TextView avatarView;
    private TextView userNameView;
    private ImageView settingsIcon;

    private final int drawerWidthPx;
    private final int touchSlop;
    private final float flingVelocityThresholdPx;

    private boolean isOpen = false;
    private boolean edgeDragging = false;
    private boolean listDirty = true;
    private int insetTop = 0;
    private int insetBottom = 0;
    private int pendingCount = 0;

    private String activeSessionId = "";
    private String searchQuery = "";
    private String remoteSearchQuery = "";
    private List<Models.SessionMeta> remoteSearchResults = null;
    private boolean hasMoreSessions = false;
    private boolean loadingMoreSessions = false;
    private Models.UserProfile userProfile;

    private final List<Models.SessionMeta> allSessions = new ArrayList<Models.SessionMeta>();
    private final List<ObjectAnimator> runningPulseAnimators = new ArrayList<ObjectAnimator>();

    private ObjectAnimator activePanelAnim;
    private ObjectAnimator activeDivAnim;
    private ObjectAnimator activeScrimAnim;

    private Runnable pendingLocalSearchRunnable;
    private Runnable pendingRemoteSearchRunnable;

    public DrawerController(Context ctx, ThemePalette palette, Host host) {
        this.ctx = ctx;
        this.palette = palette;
        this.host = host;

        DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
        int maxW = Math.round(dm.widthPixels * 0.82f);
        this.drawerWidthPx = Math.min(ThemePalette.dp(ctx, 304), maxW);
        this.touchSlop = ViewConfiguration.get(ctx).getScaledTouchSlop();
        this.flingVelocityThresholdPx = ThemePalette.dp(ctx, 600);

        this.overlayRoot = new DrawerOverlayLayout(ctx);
        this.overlayRoot.setVisibility(View.GONE);
        this.overlayRoot.setClickable(true);

        this.scrimView = new View(ctx);
        this.scrimView.setBackgroundColor(0x66000000);
        this.scrimView.setAlpha(0f);
        this.scrimView.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                close();
            }
        });
        this.overlayRoot.addView(scrimView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        FrameLayout drawerShell = new FrameLayout(ctx);
        FrameLayout.LayoutParams shellLp = new FrameLayout.LayoutParams(
                drawerWidthPx, FrameLayout.LayoutParams.MATCH_PARENT);
        shellLp.gravity = Gravity.START;
        this.overlayRoot.addView(drawerShell, shellLp);

        this.drawerPanel = new LinearLayout(ctx);
        this.drawerPanel.setOrientation(LinearLayout.VERTICAL);
        this.drawerPanel.setClickable(true);
        this.drawerPanel.setTranslationX(-drawerWidthPx);
        drawerShell.addView(drawerPanel, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        this.rightDivider = new View(ctx);
        FrameLayout.LayoutParams divLp = new FrameLayout.LayoutParams(
                Math.max(1, ThemePalette.dp(ctx, 1)), FrameLayout.LayoutParams.MATCH_PARENT);
        divLp.gravity = Gravity.END;
        drawerShell.addView(rightDivider, divLp);
        rightDivider.setTranslationX(-drawerWidthPx);

        buildDrawerContent();
        applyTheme(palette);
    }

    /**
     * Intercepts horizontal left-drag gestures while open for follow-finger drawer dismissal.
     */
    private final class DrawerOverlayLayout extends FrameLayout {
        private float downX;
        private float downY;
        private boolean closeDragging = false;
        private VelocityTracker velocityTracker;

        DrawerOverlayLayout(Context context) {
            super(context);
        }

        @Override
        public boolean onInterceptTouchEvent(MotionEvent ev) {
            if (!isOpen || edgeDragging) {
                return false;
            }
            int action = ev.getActionMasked();
            if (action == MotionEvent.ACTION_DOWN) {
                downX = ev.getX();
                downY = ev.getY();
                closeDragging = false;
                resetTracker();
                velocityTracker = VelocityTracker.obtain();
                velocityTracker.addMovement(ev);
                return false;
            }
            if (action == MotionEvent.ACTION_MOVE) {
                if (velocityTracker != null) {
                    velocityTracker.addMovement(ev);
                }
                float dx = ev.getX() - downX;
                float dy = ev.getY() - downY;
                if (dx < -touchSlop && Math.abs(dx) > Math.abs(dy) * 1.2f) {
                    closeDragging = true;
                    cancelDrawerAnimators();
                    return true;
                }
            }
            if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
                closeDragging = false;
                resetTracker();
            }
            return false;
        }

        @Override
        public boolean onTouchEvent(MotionEvent ev) {
            if (!closeDragging) {
                return super.onTouchEvent(ev);
            }
            if (velocityTracker != null) {
                velocityTracker.addMovement(ev);
            }
            int action = ev.getActionMasked();
            if (action == MotionEvent.ACTION_MOVE) {
                float dx = ev.getX() - downX;
                float clampedTx = Math.max(-drawerWidthPx, Math.min(0f, dx));
                applyDragTranslation(clampedTx);
                return true;
            }
            if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
                closeDragging = false;
                float vx = 0f;
                if (velocityTracker != null) {
                    velocityTracker.computeCurrentVelocity(1000);
                    vx = velocityTracker.getXVelocity();
                }
                resetTracker();
                float currentTx = drawerPanel.getTranslationX();
                boolean shouldClose = vx < -flingVelocityThresholdPx
                        || currentTx < -drawerWidthPx * 0.35f;
                if (shouldClose) {
                    ThemePalette.hapticLight(drawerPanel);
                    finishCloseWithDynamicDuration();
                } else {
                    finishOpenWithDynamicDuration(false);
                }
                return true;
            }
            return true;
        }

        private void resetTracker() {
            if (velocityTracker != null) {
                velocityTracker.recycle();
                velocityTracker = null;
            }
        }
    }

    public View getOverlayView() {
        return overlayRoot;
    }

    public boolean isOpen() {
        return isOpen;
    }

    public void applyWindowInsets(int topInset, int bottomInset) {
        this.insetTop = Math.max(0, topInset);
        this.insetBottom = Math.max(0, bottomInset);
        int dp8 = ThemePalette.dp(ctx, 8);
        int dp10 = ThemePalette.dp(ctx, 10);
        int dp12 = ThemePalette.dp(ctx, 12);
        if (topBar != null) {
            topBar.setPadding(dp12, dp12 + this.insetTop, dp12, dp8);
        }
        if (bottomArea != null) {
            bottomArea.setPadding(dp8, dp8, dp8, dp10 + this.insetBottom);
        }
    }

    public void open() {
        if (isOpen) {
            return;
        }
        ensureRenderedIfDirty();
        isOpen = true;
        overlayRoot.setVisibility(View.VISIBLE);
        finishOpenWithDynamicDuration(false);
    }

    public void close() {
        if (!isOpen && overlayRoot.getVisibility() != View.VISIBLE) {
            return;
        }
        finishCloseWithDynamicDuration();
    }

    /**
     * Left-edge drag-to-open callbacks invoked by MainActivity's EdgeSwipeFrameLayout.
     */
    public void onEdgeDragStart() {
        if (isOpen) {
            return;
        }
        cancelDrawerAnimators();
        ensureRenderedIfDirty();
        edgeDragging = true;
        overlayRoot.setVisibility(View.VISIBLE);
        applyDragTranslation(-drawerWidthPx);
    }

    public void onEdgeDragMove(float dx) {
        if (!edgeDragging) {
            return;
        }
        float clamped = Math.max(0f, Math.min((float) drawerWidthPx, dx));
        applyDragTranslation(-drawerWidthPx + clamped);
    }

    public void onEdgeDragEnd(float vx) {
        if (!edgeDragging) {
            return;
        }
        edgeDragging = false;
        float progress = 1f + (drawerPanel.getTranslationX() / (float) Math.max(1, drawerWidthPx));
        boolean shouldOpen = vx > flingVelocityThresholdPx || progress >= 0.35f;
        if (shouldOpen) {
            isOpen = true;
            ThemePalette.hapticConfirm(drawerPanel);
            finishOpenWithDynamicDuration(false);
        } else {
            finishCloseWithDynamicDuration();
        }
    }

    private void applyDragTranslation(float tx) {
        drawerPanel.setTranslationX(tx);
        rightDivider.setTranslationX(tx);
        float progress = 1f + (tx / (float) Math.max(1, drawerWidthPx));
        scrimView.setAlpha(Math.max(0f, Math.min(1f, progress)));
    }

    private void finishOpenWithDynamicDuration(boolean triggerHaptic) {
        isOpen = true;
        overlayRoot.setVisibility(View.VISIBLE);
        if (triggerHaptic) {
            ThemePalette.hapticConfirm(drawerPanel);
        }
        float remaining = Math.abs(drawerPanel.getTranslationX()) / (float) Math.max(1, drawerWidthPx);
        int duration = computeDynamicDuration(remaining);
        animateDrawer(0f, 1f, duration, null);
    }

    private void finishCloseWithDynamicDuration() {
        isOpen = false;
        float remaining = Math.abs(-drawerWidthPx - drawerPanel.getTranslationX()) / (float) Math.max(1, drawerWidthPx);
        int duration = computeDynamicDuration(remaining);
        animateDrawer(-drawerWidthPx, 0f, duration, new Runnable() {
            @Override
            public void run() {
                if (!isOpen && !edgeDragging) {
                    overlayRoot.setVisibility(View.GONE);
                    stopPulseAnimators();
                    listDirty = true;
                }
            }
        });
    }

    private int computeDynamicDuration(float remainingRatio) {
        float clamped = Math.max(0f, Math.min(1f, remainingRatio));
        int ms = Math.round(120f + clamped * 120f);
        return Math.max(120, Math.min(240, ms));
    }

    private void cancelDrawerAnimators() {
        if (activePanelAnim != null) {
            activePanelAnim.cancel();
            activePanelAnim = null;
        }
        if (activeDivAnim != null) {
            activeDivAnim.cancel();
            activeDivAnim = null;
        }
        if (activeScrimAnim != null) {
            activeScrimAnim.cancel();
            activeScrimAnim = null;
        }
    }

    private void animateDrawer(float targetX, float targetAlpha, int durationMs, final Runnable onEnd) {
        cancelDrawerAnimators();

        activePanelAnim = ObjectAnimator.ofFloat(drawerPanel, "translationX", drawerPanel.getTranslationX(), targetX);
        activePanelAnim.setDuration(durationMs);
        activePanelAnim.setInterpolator(ThemePalette.FAST_OUT_SLOW_IN);

        activeDivAnim = ObjectAnimator.ofFloat(rightDivider, "translationX", rightDivider.getTranslationX(), targetX);
        activeDivAnim.setDuration(durationMs);
        activeDivAnim.setInterpolator(ThemePalette.FAST_OUT_SLOW_IN);

        activeScrimAnim = ObjectAnimator.ofFloat(scrimView, "alpha", scrimView.getAlpha(), targetAlpha);
        activeScrimAnim.setDuration(durationMs);
        activeScrimAnim.setInterpolator(ThemePalette.FAST_OUT_SLOW_IN);

        if (onEnd != null) {
            activePanelAnim.addListener(new AnimatorListenerAdapter() {
                private boolean cancelled = false;

                @Override
                public void onAnimationCancel(Animator animation) {
                    cancelled = true;
                }

                @Override
                public void onAnimationEnd(Animator animation) {
                    if (!cancelled) {
                        onEnd.run();
                    }
                }
            });
        }
        activePanelAnim.start();
        activeDivAnim.start();
        activeScrimAnim.start();
    }

    private void buildDrawerContent() {
        int dp8 = ThemePalette.dp(ctx, 8);
        int dp10 = ThemePalette.dp(ctx, 10);
        int dp12 = ThemePalette.dp(ctx, 12);

        // 1. Top Search & New Chat Row
        topBar = new LinearLayout(ctx);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setPadding(dp12, dp12 + insetTop, dp12, dp8);
        drawerPanel.addView(topBar, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        searchBox = new LinearLayout(ctx);
        searchBox.setOrientation(LinearLayout.HORIZONTAL);
        searchBox.setGravity(Gravity.CENTER_VERTICAL);
        searchBox.setPadding(dp10, 0, ThemePalette.dp(ctx, 6), 0);
        LinearLayout.LayoutParams sbLp = new LinearLayout.LayoutParams(
                0, ThemePalette.dp(ctx, 38), 1f);
        sbLp.rightMargin = dp8;
        topBar.addView(searchBox, sbLp);

        searchIcon = new ImageView(ctx);
        searchIcon.setImageResource(R.drawable.ic_search);
        LinearLayout.LayoutParams siLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 16));
        siLp.rightMargin = ThemePalette.dp(ctx, 6);
        searchBox.addView(searchIcon, siLp);

        searchInput = new EditText(ctx);
        searchInput.setHint(R.string.drawer_search_hint);
        searchInput.setSingleLine(true);
        searchInput.setBackground(null);
        searchInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        searchInput.setPadding(0, 0, 0, 0);
        searchInput.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {}

            @Override
            public void afterTextChanged(Editable s) {
                final String q = s == null ? "" : s.toString().trim();
                searchQuery = q;
                if (q.isEmpty() || !q.equals(remoteSearchQuery)) {
                    remoteSearchResults = null;
                    remoteSearchQuery = "";
                }
                clearSearchBtn.setVisibility(q.isEmpty() ? View.GONE : View.VISIBLE);
                scheduleDebouncedSearch(q);
            }
        });
        searchBox.addView(searchInput, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.MATCH_PARENT, 1f));

        clearSearchBtn = new ImageView(ctx);
        clearSearchBtn.setImageResource(R.drawable.ic_close);
        clearSearchBtn.setVisibility(View.GONE);
        int clearPad = ThemePalette.dp(ctx, 6);
        clearSearchBtn.setPadding(clearPad, clearPad, clearPad, clearPad);
        clearSearchBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                searchInput.setText("");
            }
        });
        searchBox.addView(clearSearchBtn, new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 28), ThemePalette.dp(ctx, 28)));

        newChatBtn = new FrameLayout(ctx);
        newChatBtn.setClickable(true);
        newChatBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                close();
                if (host != null) {
                    host.onNewChat();
                }
            }
        });
        topBar.addView(newChatBtn, new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 38), ThemePalette.dp(ctx, 38)));

        newChatIcon = new ImageView(ctx);
        newChatIcon.setImageResource(R.drawable.ic_new_chat);
        FrameLayout.LayoutParams nciLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18));
        nciLp.gravity = Gravity.CENTER;
        newChatBtn.addView(newChatIcon, nciLp);

        // 2. Scrollable Simplified Session List
        listScroll = new ScrollView(ctx);
        listScroll.setVerticalScrollBarEnabled(false);
        if (Build.VERSION.SDK_INT >= 23) {
            listScroll.setOnScrollChangeListener(new View.OnScrollChangeListener() {
                @Override
                public void onScrollChange(View v, int scrollX, int scrollY, int oldScrollX, int oldScrollY) {
                    maybeTriggerLoadMoreOnScroll();
                }
            });
        }
        drawerPanel.addView(listScroll, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));

        listColumn = new LinearLayout(ctx);
        listColumn.setOrientation(LinearLayout.VERTICAL);
        listColumn.setPadding(dp8, ThemePalette.dp(ctx, 4), dp8, dp12);
        listScroll.addView(listColumn, new ScrollView.LayoutParams(
                ScrollView.LayoutParams.MATCH_PARENT, ScrollView.LayoutParams.WRAP_CONTENT));

        // 3. Bottom Fixed Area (strictly 3 items: Reminders, Explore, Account -> Settings)
        bottomDivider = new View(ctx);
        drawerPanel.addView(bottomDivider, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, Math.max(1, ThemePalette.dp(ctx, 1))));

        bottomArea = new LinearLayout(ctx);
        bottomArea.setOrientation(LinearLayout.VERTICAL);
        bottomArea.setPadding(dp8, dp8, dp8, dp10 + insetBottom);
        drawerPanel.addView(bottomArea, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        // Item 1: 待确认与提醒
        remindersRow = new LinearLayout(ctx);
        remindersRow.setOrientation(LinearLayout.HORIZONTAL);
        remindersRow.setGravity(Gravity.CENTER_VERTICAL);
        remindersRow.setClickable(true);
        remindersRow.setPadding(dp10, 0, dp10, 0);
        remindersRow.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                close();
                if (host != null) {
                    host.onOpenReminders();
                }
            }
        });
        LinearLayout.LayoutParams remLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 44));
        remLp.bottomMargin = ThemePalette.dp(ctx, 2);
        bottomArea.addView(remindersRow, remLp);

        remindersIcon = new ImageView(ctx);
        remindersIcon.setImageResource(R.drawable.ic_bell);
        LinearLayout.LayoutParams riLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18));
        riLp.rightMargin = dp10;
        remindersRow.addView(remindersIcon, riLp);

        remindersLabel = new TextView(ctx);
        remindersLabel.setText(R.string.drawer_reminders);
        remindersLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        remindersLabel.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        remindersRow.addView(remindersLabel, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        remindersBadge = new TextView(ctx);
        remindersBadge.setVisibility(View.GONE);
        remindersBadge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        remindersBadge.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        remindersBadge.setTextColor(0xFFFFFFFF);
        remindersBadge.setGravity(Gravity.CENTER);
        remindersBadge.setMinWidth(ThemePalette.dp(ctx, 20));
        remindersBadge.setPadding(ThemePalette.dp(ctx, 6), ThemePalette.dp(ctx, 1),
                ThemePalette.dp(ctx, 6), ThemePalette.dp(ctx, 1));
        ThemePalette.applyTnum(remindersBadge);
        remindersRow.addView(remindersBadge, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, ThemePalette.dp(ctx, 20)));

        // Item 2: 探索
        exploreRow = new LinearLayout(ctx);
        exploreRow.setOrientation(LinearLayout.HORIZONTAL);
        exploreRow.setGravity(Gravity.CENTER_VERTICAL);
        exploreRow.setClickable(true);
        exploreRow.setPadding(dp10, 0, dp10, 0);
        exploreRow.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                close();
                if (host != null) {
                    host.onOpenExplore();
                }
            }
        });
        LinearLayout.LayoutParams expLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 44));
        expLp.bottomMargin = ThemePalette.dp(ctx, 6);
        bottomArea.addView(exploreRow, expLp);

        exploreIcon = new ImageView(ctx);
        exploreIcon.setImageResource(R.drawable.ic_compass);
        LinearLayout.LayoutParams eiLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18));
        eiLp.rightMargin = dp10;
        exploreRow.addView(exploreIcon, eiLp);

        exploreLabel = new TextView(ctx);
        exploreLabel.setText(R.string.drawer_explore);
        exploreLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        exploreLabel.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        exploreRow.addView(exploreLabel, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        exploreChevron = new ImageView(ctx);
        exploreChevron.setImageResource(R.drawable.ic_chevron_right);
        exploreRow.addView(exploreChevron, new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 15), ThemePalette.dp(ctx, 15)));

        // Subtle divider above account row
        accountDivider = new View(ctx);
        LinearLayout.LayoutParams adLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, Math.max(1, ThemePalette.dp(ctx, 1)));
        adLp.leftMargin = dp8;
        adLp.rightMargin = dp8;
        adLp.bottomMargin = ThemePalette.dp(ctx, 6);
        bottomArea.addView(accountDivider, adLp);

        // Item 3: Account row (Avatar + Nickname + Settings icon -> clicking whole row opens Settings)
        accountRow = new LinearLayout(ctx);
        accountRow.setOrientation(LinearLayout.HORIZONTAL);
        accountRow.setGravity(Gravity.CENTER_VERTICAL);
        accountRow.setClickable(true);
        accountRow.setPadding(dp8, ThemePalette.dp(ctx, 6), dp8, ThemePalette.dp(ctx, 6));
        accountRow.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                close();
                if (host != null) {
                    host.onOpenSettings();
                }
            }
        });
        bottomArea.addView(accountRow, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 48)));

        avatarView = new TextView(ctx);
        avatarView.setGravity(Gravity.CENTER);
        avatarView.setText("简");
        avatarView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        avatarView.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        LinearLayout.LayoutParams avLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 32), ThemePalette.dp(ctx, 32));
        avLp.rightMargin = dp10;
        accountRow.addView(avatarView, avLp);

        userNameView = new TextView(ctx);
        userNameView.setText("从简用户");
        userNameView.setSingleLine(true);
        userNameView.setEllipsize(TextUtils.TruncateAt.END);
        userNameView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        userNameView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        accountRow.addView(userNameView, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        settingsIcon = new ImageView(ctx);
        settingsIcon.setImageResource(R.drawable.ic_tab_settings);
        LinearLayout.LayoutParams setLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18));
        setLp.leftMargin = dp8;
        accountRow.addView(settingsIcon, setLp);
    }

    private void scheduleDebouncedSearch(final String query) {
        if (pendingLocalSearchRunnable != null) {
            mainHandler.removeCallbacks(pendingLocalSearchRunnable);
        }
        if (pendingRemoteSearchRunnable != null) {
            mainHandler.removeCallbacks(pendingRemoteSearchRunnable);
        }

        pendingLocalSearchRunnable = new Runnable() {
            @Override
            public void run() {
                if (isVisible()) {
                    renderSessionList();
                } else {
                    listDirty = true;
                }
            }
        };
        mainHandler.postDelayed(pendingLocalSearchRunnable, 120L);

        pendingRemoteSearchRunnable = new Runnable() {
            @Override
            public void run() {
                if (host != null && query.equals(searchQuery)) {
                    host.onSearchQueryChanged(query);
                }
            }
        };
        mainHandler.postDelayed(pendingRemoteSearchRunnable, 350L);
    }

    private boolean isVisible() {
        return isOpen || edgeDragging || overlayRoot.getVisibility() == View.VISIBLE;
    }

    private void ensureRenderedIfDirty() {
        if (listDirty) {
            listDirty = false;
            renderSessionList();
        }
    }

    public void applyTheme(ThemePalette p) {
        this.palette = p;
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rMd = ThemePalette.dp(ctx, 10);

        drawerPanel.setBackgroundColor(p.sidebar);
        rightDivider.setBackgroundColor(p.border);

        searchBox.setBackground(ThemePalette.rounded(p.surface, p.border, stroke1, rMd));
        searchIcon.setColorFilter(p.faint, PorterDuff.Mode.SRC_IN);
        searchInput.setTextColor(p.fg);
        searchInput.setHintTextColor(p.faint);
        clearSearchBtn.setColorFilter(p.faint, PorterDuff.Mode.SRC_IN);

        newChatBtn.setBackground(ThemePalette.rippleRounded(p.surface, p.border, stroke1, rMd, p.active));
        newChatIcon.setColorFilter(p.fg, PorterDuff.Mode.SRC_IN);

        bottomDivider.setBackgroundColor(p.border);

        remindersRow.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rMd, p.active));
        remindersIcon.setColorFilter(p.muted, PorterDuff.Mode.SRC_IN);
        remindersLabel.setTextColor(p.fg);
        updatePendingBadgeView();

        exploreRow.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rMd, p.active));
        exploreIcon.setColorFilter(p.muted, PorterDuff.Mode.SRC_IN);
        exploreLabel.setTextColor(p.fg);
        exploreChevron.setColorFilter(p.faint, PorterDuff.Mode.SRC_IN);

        accountDivider.setBackgroundColor(p.border);
        accountRow.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rMd, p.active));
        avatarView.setBackground(ThemePalette.circle(p.brand, 0, 0));
        avatarView.setTextColor(0xFFFFFFFF);
        userNameView.setTextColor(p.fg);
        settingsIcon.setColorFilter(p.faint, PorterDuff.Mode.SRC_IN);

        if (isVisible()) {
            listDirty = false;
            renderSessionList();
        } else {
            listDirty = true;
            stopPulseAnimators();
        }
    }

    public void setPendingCount(int count) {
        this.pendingCount = Math.max(0, count);
        updatePendingBadgeView();
    }

    private void updatePendingBadgeView() {
        if (remindersBadge == null || palette == null) {
            return;
        }
        if (pendingCount > 0) {
            remindersBadge.setVisibility(View.VISIBLE);
            remindersBadge.setText(pendingCount > 99 ? "99+" : String.valueOf(pendingCount));
            remindersBadge.setBackground(ThemePalette.rounded(palette.warning, 0, 0, ThemePalette.dp(ctx, 999)));
        } else {
            remindersBadge.setVisibility(View.GONE);
        }
    }

    public void setData(List<Models.SessionMeta> sessions, List<Models.ChatProject> projects, String activeSessionId) {
        allSessions.clear();
        if (sessions != null) {
            allSessions.addAll(sessions);
        }
        this.activeSessionId = activeSessionId == null ? "" : activeSessionId;
        if (isVisible()) {
            listDirty = false;
            renderSessionList();
        } else {
            listDirty = true;
            stopPulseAnimators();
        }
    }

    public void setActiveSessionId(String sessionId) {
        this.activeSessionId = sessionId == null ? "" : sessionId;
        if (isVisible()) {
            listDirty = false;
            renderSessionList();
        } else {
            listDirty = true;
            stopPulseAnimators();
        }
    }

    public void setPaginationState(boolean hasMore, boolean loadingMore) {
        this.hasMoreSessions = hasMore;
        this.loadingMoreSessions = loadingMore;
        if (isVisible()) {
            if (paginationFooter != null) {
                updatePaginationFooter();
            } else {
                listDirty = false;
                renderSessionList();
            }
        } else {
            listDirty = true;
        }
    }

    public void setSearchResults(String query, List<Models.SessionMeta> results) {
        String q = query == null ? "" : query.trim();
        if (!q.equals(searchQuery)) {
            return;
        }
        remoteSearchQuery = q;
        remoteSearchResults = results == null
                ? new ArrayList<Models.SessionMeta>()
                : new ArrayList<Models.SessionMeta>(results);
        if (isVisible()) {
            listDirty = false;
            renderSessionList();
        } else {
            listDirty = true;
            stopPulseAnimators();
        }
    }

    private void maybeTriggerLoadMoreOnScroll() {
        if (!searchQuery.isEmpty() || !hasMoreSessions || loadingMoreSessions || host == null) {
            return;
        }
        View child = listScroll != null ? listScroll.getChildAt(0) : null;
        if (child == null) {
            return;
        }
        int diff = child.getBottom() - (listScroll.getHeight() + listScroll.getScrollY());
        if (diff <= ThemePalette.dp(ctx, 48)) {
            loadingMoreSessions = true;
            updatePaginationFooter();
            host.onLoadMoreSessions();
        }
    }

    public void setUser(Models.UserProfile user) {
        this.userProfile = user;
        if (user == null) {
            userNameView.setText("从简用户");
            avatarView.setText("简");
            return;
        }
        String name = (user.displayName != null && !user.displayName.trim().isEmpty())
                ? user.displayName.trim()
                : (user.email != null && !user.email.trim().isEmpty() ? user.email.trim() : "从简用户");
        userNameView.setText(name);
        avatarView.setText(name.substring(0, 1).toUpperCase(Locale.US));
    }

    private void stopPulseAnimators() {
        for (int i = 0; i < runningPulseAnimators.size(); i++) {
            runningPulseAnimators.get(i).cancel();
        }
        runningPulseAnimators.clear();
    }

    private void renderSessionList() {
        stopPulseAnimators();
        listColumn.removeAllViews();
        paginationFooter = null;

        String qLower = searchQuery.toLowerCase(Locale.US);
        boolean useRemoteSearch = !qLower.isEmpty()
                && remoteSearchResults != null
                && qLower.equals(remoteSearchQuery.toLowerCase(Locale.US));

        List<Models.SessionMeta> filtered = new ArrayList<Models.SessionMeta>();
        if (useRemoteSearch) {
            // Render backend search results directly without secondary local filtering
            for (int i = 0; i < remoteSearchResults.size(); i++) {
                Models.SessionMeta s = remoteSearchResults.get(i);
                if (s == null || s.archived) {
                    continue;
                }
                filtered.add(s);
            }
        } else {
            for (int i = 0; i < allSessions.size(); i++) {
                Models.SessionMeta s = allSessions.get(i);
                if (s == null || s.archived) {
                    continue;
                }
                if (!qLower.isEmpty()) {
                    String t = s.title == null ? "" : s.title.toLowerCase(Locale.US);
                    String prev = s.lastMessagePreview == null ? "" : s.lastMessagePreview.toLowerCase(Locale.US);
                    if (!t.contains(qLower) && !prev.contains(qLower)) {
                        continue;
                    }
                }
                filtered.add(s);
            }
        }

        if (filtered.isEmpty()) {
            TextView empty = new TextView(ctx);
            empty.setText(qLower.isEmpty() ? ctx.getString(R.string.drawer_empty) : "未找到匹配的对话");
            empty.setTextColor(palette.faint);
            empty.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            empty.setGravity(Gravity.CENTER);
            empty.setPadding(0, ThemePalette.dp(ctx, 36), 0, ThemePalette.dp(ctx, 36));
            listColumn.addView(empty, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
            return;
        }

        // In search mode, render a clean flat list
        if (!qLower.isEmpty()) {
            for (int i = 0; i < filtered.size(); i++) {
                listColumn.addView(buildSessionRow(filtered.get(i)));
            }
            return;
        }

        // Partition cleanly into Pinned + lightweight Time Buckets (Today / Last 7 days / Earlier)
        List<Models.SessionMeta> pinned = new ArrayList<Models.SessionMeta>();
        List<Models.SessionMeta> today = new ArrayList<Models.SessionMeta>();
        List<Models.SessionMeta> week = new ArrayList<Models.SessionMeta>();
        List<Models.SessionMeta> earlier = new ArrayList<Models.SessionMeta>();

        long startOfTodayMs = computeStartOfTodayMs();
        long sevenDaysAgoMs = startOfTodayMs - 6L * 86400000L;

        for (int i = 0; i < filtered.size(); i++) {
            Models.SessionMeta s = filtered.get(i);
            if (s.pinned) {
                pinned.add(s);
                continue;
            }
            long ts = extractSessionMillis(s);
            if (ts <= 0L || ts >= startOfTodayMs) {
                today.add(s);
            } else if (ts >= sevenDaysAgoMs) {
                week.add(s);
            } else {
                earlier.add(s);
            }
        }

        if (!pinned.isEmpty()) {
            addSection(ctx.getString(R.string.drawer_pinned), pinned);
        }
        if (!today.isEmpty()) {
            addSection("今天", today);
        }
        if (!week.isEmpty()) {
            addSection("近 7 天", week);
        }
        if (!earlier.isEmpty()) {
            addSection("更早", earlier);
        }

        paginationFooter = new LinearLayout(ctx);
        paginationFooter.setOrientation(LinearLayout.HORIZONTAL);
        paginationFooter.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams fLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        fLp.topMargin = ThemePalette.dp(ctx, 6);
        fLp.bottomMargin = ThemePalette.dp(ctx, 6);
        listColumn.addView(paginationFooter, fLp);
        updatePaginationFooter();
    }

    private long computeStartOfTodayMs() {
        Calendar cal = Calendar.getInstance();
        cal.set(Calendar.HOUR_OF_DAY, 0);
        cal.set(Calendar.MINUTE, 0);
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);
        return cal.getTimeInMillis();
    }

    private long extractSessionMillis(Models.SessionMeta s) {
        long raw = s.lastAt > 0L ? s.lastAt : (s.updatedAt > 0L ? s.updatedAt : s.createdAt);
        if (raw <= 0L) {
            return 0L;
        }
        return raw < 100000000000L ? (raw * 1000L) : raw;
    }

    private void addSection(String title, List<Models.SessionMeta> sessions) {
        TextView header = new TextView(ctx);
        header.setText(title);
        header.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        header.setTextColor(palette.faint);
        header.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        header.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 10),
                ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 4));
        listColumn.addView(header, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        for (int i = 0; i < sessions.size(); i++) {
            listColumn.addView(buildSessionRow(sessions.get(i)));
        }
    }

    private void updatePaginationFooter() {
        if (paginationFooter == null) {
            return;
        }
        paginationFooter.removeAllViews();
        if (!searchQuery.isEmpty() || (!hasMoreSessions && !loadingMoreSessions)) {
            paginationFooter.setVisibility(View.GONE);
            return;
        }
        paginationFooter.setVisibility(View.VISIBLE);

        if (loadingMoreSessions) {
            LinearLayout row = new LinearLayout(ctx);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER);
            row.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 8),
                    ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 8));

            ProgressBar pb = new ProgressBar(ctx, null, android.R.attr.progressBarStyleSmall);
            LinearLayout.LayoutParams pbLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14));
            pbLp.rightMargin = ThemePalette.dp(ctx, 6);
            row.addView(pb, pbLp);

            TextView tv = new TextView(ctx);
            tv.setText("正在加载更多…");
            tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            tv.setTextColor(palette.faint);
            row.addView(tv);

            paginationFooter.addView(row, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
            return;
        }

        TextView loadMoreLink = new TextView(ctx);
        loadMoreLink.setText("加载更多历史对话");
        loadMoreLink.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        loadMoreLink.setTextColor(palette.faint);
        loadMoreLink.setGravity(Gravity.CENTER);
        loadMoreLink.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8));
        loadMoreLink.setBackground(ThemePalette.rippleRounded(
                0x00000000, 0, 0, ThemePalette.dp(ctx, 8), palette.active));
        loadMoreLink.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (!loadingMoreSessions && host != null) {
                    loadingMoreSessions = true;
                    updatePaginationFooter();
                    host.onLoadMoreSessions();
                }
            }
        });
        paginationFooter.addView(loadMoreLink, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));
    }

    private View buildSessionRow(final Models.SessionMeta s) {
        boolean selected = s.id != null && s.id.equals(activeSessionId);
        float rMd = ThemePalette.dp(ctx, 9);

        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(ThemePalette.dp(ctx, 10), 0, ThemePalette.dp(ctx, 10), 0);
        row.setBackground(ThemePalette.rippleRounded(
                selected ? palette.sidebarActive : 0x00000000,
                0, 0, rMd, palette.active));
        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 42));
        rowLp.bottomMargin = ThemePalette.dp(ctx, 2);
        row.setLayoutParams(rowLp);

        // Minimalist status dot: ONLY running breathing blue dot or unread subtle dot
        boolean isRunning = "running".equalsIgnoreCase(s.runState);
        boolean isUnread = s.unread;
        if (isRunning || isUnread) {
            View dot = new View(ctx);
            dot.setBackground(ThemePalette.circle(palette.accent, 0, 0));
            LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 6), ThemePalette.dp(ctx, 6));
            dotLp.rightMargin = ThemePalette.dp(ctx, 8);
            row.addView(dot, dotLp);
            if (isRunning && isVisible()) {
                ObjectAnimator pulse = ObjectAnimator.ofFloat(dot, "alpha", 1.0f, 0.35f);
                pulse.setDuration(1200);
                pulse.setRepeatMode(ValueAnimator.REVERSE);
                pulse.setRepeatCount(ValueAnimator.INFINITE);
                pulse.start();
                runningPulseAnimators.add(pulse);
            }
        }

        // Single-line title
        TextView titleTv = new TextView(ctx);
        String displayTitle = (s.title != null && !s.title.trim().isEmpty())
                ? s.title.trim()
                : ctx.getString(R.string.chat_new_session);
        titleTv.setText(displayTitle);
        titleTv.setSingleLine(true);
        titleTv.setEllipsize(TextUtils.TruncateAt.END);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        titleTv.setTextColor(selected ? palette.fg : palette.muted);
        if (selected) {
            titleTv.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        }
        row.addView(titleTv, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        row.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                close();
                if (host != null) {
                    host.onSelectSession(s);
                }
            }
        });

        row.setOnLongClickListener(new View.OnLongClickListener() {
            @Override
            public boolean onLongClick(View v) {
                ThemePalette.hapticLight(v);
                showSessionActionsSheet(s);
                return true;
            }
        });

        return row;
    }

    private void showSessionActionsSheet(final Models.SessionMeta s) {
        final Dialog dialog = new Dialog(ctx, R.style.ClarvyBottomSheetDialog);
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float r20 = ThemePalette.dp(ctx, 20);
        float rMd = ThemePalette.dp(ctx, 10);
        float rFull = ThemePalette.dp(ctx, 999);
        final int dp16 = ThemePalette.dp(ctx, 16);
        final int dp12 = ThemePalette.dp(ctx, 12);
        final int dp20 = ThemePalette.dp(ctx, 20);

        FrameLayout outer = new FrameLayout(ctx);

        final LinearLayout sheet = new LinearLayout(ctx);
        sheet.setOrientation(LinearLayout.VERTICAL);
        sheet.setClickable(true);
        sheet.setPadding(dp16, dp12, dp16, dp20 + insetBottom);
        sheet.setBackground(ThemePalette.roundedRadii(
                palette.elevated, palette.border, stroke1,
                new float[] { r20, r20, r20, r20, 0, 0, 0, 0 }));
        FrameLayout.LayoutParams sLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        sLp.gravity = Gravity.BOTTOM;
        outer.addView(sheet, sLp);

        outer.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                int navBottom = extractBottomInset(insets);
                int effectiveBottom = Math.max(insetBottom, navBottom);
                sheet.setPadding(dp16, dp12, dp16, dp20 + effectiveBottom);
                return insets;
            }
        });

        outer.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
            }
        });

        View handle = new View(ctx);
        handle.setBackground(ThemePalette.rounded(palette.borderStrong, 0, 0, rFull));
        LinearLayout.LayoutParams hLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 4));
        hLp.gravity = Gravity.CENTER_HORIZONTAL;
        hLp.bottomMargin = ThemePalette.dp(ctx, 12);
        sheet.addView(handle, hLp);

        String title = (s.title != null && !s.title.trim().isEmpty()) ? s.title.trim() : "对话操作";
        TextView titleTv = new TextView(ctx);
        titleTv.setText(title);
        titleTv.setSingleLine(true);
        titleTv.setEllipsize(TextUtils.TruncateAt.END);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        titleTv.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        titleTv.setTextColor(palette.fg);
        LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        tLp.bottomMargin = dp12;
        sheet.addView(titleTv, tLp);

        sheet.addView(buildActionSheetItem(ctx.getString(R.string.action_rename), palette.fg, rMd, new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
                showRenameDialog(s);
            }
        }));

        String pinLabel = s.pinned ? ctx.getString(R.string.action_unpin) : ctx.getString(R.string.action_pin);
        sheet.addView(buildActionSheetItem(pinLabel, palette.fg, rMd, new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
                ThemePalette.hapticLight(drawerPanel);
                if (host != null) {
                    host.onTogglePinSession(s, !s.pinned);
                }
            }
        }));

        sheet.addView(buildActionSheetItem(ctx.getString(R.string.action_delete), palette.danger, rMd, new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
                showDeleteConfirmDialog(s);
            }
        }));

        dialog.setContentView(outer);
        Window w = dialog.getWindow();
        if (w != null) {
            w.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
        }
        dialog.show();
    }

    private TextView buildActionSheetItem(String text, int color, float radius, View.OnClickListener listener) {
        TextView tv = new TextView(ctx);
        tv.setText(text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        tv.setTextColor(color);
        tv.setGravity(Gravity.CENTER_VERTICAL);
        tv.setMinimumHeight(ThemePalette.dp(ctx, 46));
        tv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
        tv.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, radius, palette.active));
        tv.setOnClickListener(listener);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = ThemePalette.dp(ctx, 4);
        tv.setLayoutParams(lp);
        return tv;
    }

    private void showRenameDialog(final Models.SessionMeta s) {
        final EditText input = new EditText(ctx);
        input.setSingleLine(true);
        input.setText(s.title == null ? "" : s.title);
        input.setSelection(input.getText().length());
        int pad = ThemePalette.dp(ctx, 16);
        FrameLayout wrap = new FrameLayout(ctx);
        wrap.setPadding(pad, ThemePalette.dp(ctx, 8), pad, 0);
        wrap.addView(input, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT));

        new AlertDialog.Builder(ctx)
                .setTitle("重命名对话")
                .setView(wrap)
                .setNegativeButton(R.string.action_cancel, null)
                .setPositiveButton(R.string.action_confirm, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        String newTitle = input.getText().toString().trim();
                        if (!newTitle.isEmpty() && host != null) {
                            ThemePalette.hapticConfirm(drawerPanel);
                            host.onRenameSession(s, newTitle);
                        }
                    }
                })
                .show();
    }

    private void showDeleteConfirmDialog(final Models.SessionMeta s) {
        new AlertDialog.Builder(ctx)
                .setTitle("删除对话")
                .setMessage("确定要永久删除此对话吗？删除后无法恢复。")
                .setNegativeButton(R.string.action_cancel, null)
                .setPositiveButton(R.string.action_delete, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        ThemePalette.hapticConfirm(drawerPanel);
                        if (host != null) {
                            host.onDeleteSession(s);
                        }
                    }
                })
                .show();
    }

    @SuppressWarnings("deprecation")
    private static int extractBottomInset(WindowInsets insets) {
        if (insets == null) {
            return 0;
        }
        if (Build.VERSION.SDK_INT >= 30) {
            return Api30DrawerInsets.getNavBottom(insets);
        }
        return insets.getSystemWindowInsetBottom();
    }

    private static final class Api30DrawerInsets {
        static int getNavBottom(WindowInsets insets) {
            return insets.getInsets(WindowInsets.Type.navigationBars()).bottom;
        }
    }

    public void destroy() {
        cancelDrawerAnimators();
        stopPulseAnimators();
        if (pendingLocalSearchRunnable != null) {
            mainHandler.removeCallbacks(pendingLocalSearchRunnable);
            pendingLocalSearchRunnable = null;
        }
        if (pendingRemoteSearchRunnable != null) {
            mainHandler.removeCallbacks(pendingRemoteSearchRunnable);
            pendingRemoteSearchRunnable = null;
        }
    }
}
