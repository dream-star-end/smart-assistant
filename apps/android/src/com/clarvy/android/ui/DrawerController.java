package com.clarvy.android.ui;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.ObjectAnimator;
import android.animation.ValueAnimator;
import android.app.AlertDialog;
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
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

import com.clarvy.android.R;
import com.clarvy.android.model.Models;
import com.clarvy.android.net.ChatStreamController;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * 304dp left slide-out navigation drawer built purely on FrameLayout + ObjectAnimator.
 * Features:
 * - Interactive left-edge drag-to-open & drag-to-close with VelocityTracker + FAST_OUT_SLOW_IN
 * - Edge-to-Edge window insets padding for status bar & bottom gesture bar
 * - Dirty lazy rendering & zero idle pulse animators when drawer is hidden
 * - 120ms local filter debounce & 350ms remote search debounce
 * - Natural Chinese connection status ("在线 / 连接中 / 离线") & tactile haptic feedback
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
        void onOpenWorkbench();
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

    // Bottom user anchor
    private View bottomDivider;
    private LinearLayout bottomArea;
    private TextView avatarView;
    private TextView userNameView;
    private TextView userCreditsView;
    private View connDot;
    private TextView connLabelView;
    private TextView workbenchQuickBtn;
    private ImageView settingsQuickBtn;

    private final int drawerWidthPx;
    private final int touchSlop;
    private final float flingVelocityThresholdPx;

    private boolean isOpen = false;
    private boolean edgeDragging = false;
    private boolean listDirty = true;
    private int insetTop = 0;
    private int insetBottom = 0;

    private String activeSessionId = "";
    private String searchQuery = "";
    private String remoteSearchQuery = "";
    private List<Models.SessionMeta> remoteSearchResults = null;
    private boolean hasMoreSessions = false;
    private boolean loadingMoreSessions = false;
    private Models.UserProfile userProfile;
    private ChatStreamController.ConnectionState connState = ChatStreamController.ConnectionState.DISCONNECTED;

    private final List<Models.SessionMeta> allSessions = new ArrayList<Models.SessionMeta>();
    private final List<Models.ChatProject> allProjects = new ArrayList<Models.ChatProject>();
    private final Set<String> collapsedGroupKeys = new HashSet<String>();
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
            bottomArea.setPadding(dp12, dp10, dp12, dp12 + this.insetBottom);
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
        searchBox.setPadding(ThemePalette.dp(ctx, 10), 0, ThemePalette.dp(ctx, 6), 0);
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

        // 2. Scrollable Session Groups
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

        // 3. Bottom Fixed User Anchor
        bottomDivider = new View(ctx);
        drawerPanel.addView(bottomDivider, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, Math.max(1, ThemePalette.dp(ctx, 1))));

        bottomArea = new LinearLayout(ctx);
        bottomArea.setOrientation(LinearLayout.VERTICAL);
        bottomArea.setPadding(dp12, ThemePalette.dp(ctx, 10), dp12, dp12 + insetBottom);
        drawerPanel.addView(bottomArea, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        // User info row
        LinearLayout userRow = new LinearLayout(ctx);
        userRow.setOrientation(LinearLayout.HORIZONTAL);
        userRow.setGravity(Gravity.CENTER_VERTICAL);
        bottomArea.addView(userRow, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        avatarView = new TextView(ctx);
        avatarView.setGravity(Gravity.CENTER);
        avatarView.setText("简");
        avatarView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        avatarView.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        LinearLayout.LayoutParams avLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 34), ThemePalette.dp(ctx, 34));
        avLp.rightMargin = ThemePalette.dp(ctx, 10);
        userRow.addView(avatarView, avLp);

        LinearLayout userTextCol = new LinearLayout(ctx);
        userTextCol.setOrientation(LinearLayout.VERTICAL);
        userRow.addView(userTextCol, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        userNameView = new TextView(ctx);
        userNameView.setText("从简用户");
        userNameView.setSingleLine(true);
        userNameView.setEllipsize(TextUtils.TruncateAt.END);
        userNameView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        userNameView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        userTextCol.addView(userNameView);

        LinearLayout subInfoRow = new LinearLayout(ctx);
        subInfoRow.setOrientation(LinearLayout.HORIZONTAL);
        subInfoRow.setGravity(Gravity.CENTER_VERTICAL);
        userTextCol.addView(subInfoRow);

        connDot = new View(ctx);
        LinearLayout.LayoutParams cdLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 6), ThemePalette.dp(ctx, 6));
        cdLp.rightMargin = ThemePalette.dp(ctx, 5);
        subInfoRow.addView(connDot, cdLp);

        connLabelView = new TextView(ctx);
        connLabelView.setText("离线");
        connLabelView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        subInfoRow.addView(connLabelView);

        userCreditsView = new TextView(ctx);
        userCreditsView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        ThemePalette.applyTnum(userCreditsView);
        LinearLayout.LayoutParams crLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        crLp.leftMargin = ThemePalette.dp(ctx, 8);
        subInfoRow.addView(userCreditsView, crLp);

        // Quick actions row (Workbench + Settings)
        LinearLayout quickRow = new LinearLayout(ctx);
        quickRow.setOrientation(LinearLayout.HORIZONTAL);
        quickRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams qrLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        qrLp.topMargin = ThemePalette.dp(ctx, 10);
        bottomArea.addView(quickRow, qrLp);

        workbenchQuickBtn = new TextView(ctx);
        workbenchQuickBtn.setText("打开工作台");
        workbenchQuickBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        workbenchQuickBtn.setGravity(Gravity.CENTER);
        workbenchQuickBtn.setPadding(dp12, ThemePalette.dp(ctx, 8), dp12, ThemePalette.dp(ctx, 8));
        workbenchQuickBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                close();
                if (host != null) {
                    host.onOpenWorkbench();
                }
            }
        });
        LinearLayout.LayoutParams wbLp = new LinearLayout.LayoutParams(
                0, ThemePalette.dp(ctx, 36), 1f);
        wbLp.rightMargin = dp8;
        quickRow.addView(workbenchQuickBtn, wbLp);

        settingsQuickBtn = new ImageView(ctx);
        settingsQuickBtn.setImageResource(R.drawable.ic_tab_settings);
        int sPad = ThemePalette.dp(ctx, 9);
        settingsQuickBtn.setPadding(sPad, sPad, sPad, sPad);
        settingsQuickBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                close();
                if (host != null) {
                    host.onOpenSettings();
                }
            }
        });
        quickRow.addView(settingsQuickBtn, new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 36)));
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
        float rMd = ThemePalette.dp(ctx, 8);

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
        avatarView.setBackground(ThemePalette.circle(p.brand, 0, 0));
        avatarView.setTextColor(0xFFFFFFFF);
        userNameView.setTextColor(p.fg);
        userCreditsView.setTextColor(p.faint);
        updateConnectionBadge();

        workbenchQuickBtn.setBackground(ThemePalette.rippleRounded(p.surface, p.border, stroke1, rMd, p.active));
        workbenchQuickBtn.setTextColor(p.fg);

        settingsQuickBtn.setBackground(ThemePalette.rippleRounded(p.surface, p.border, stroke1, rMd, p.active));
        settingsQuickBtn.setColorFilter(p.muted, PorterDuff.Mode.SRC_IN);

        if (isVisible()) {
            listDirty = false;
            renderSessionList();
        } else {
            listDirty = true;
            stopPulseAnimators();
        }
    }

    public void setData(List<Models.SessionMeta> sessions, List<Models.ChatProject> projects, String activeSessionId) {
        allSessions.clear();
        if (sessions != null) {
            allSessions.addAll(sessions);
        }
        allProjects.clear();
        if (projects != null) {
            allProjects.addAll(projects);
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
            userCreditsView.setText("");
            return;
        }
        String name = (user.displayName != null && !user.displayName.trim().isEmpty())
                ? user.displayName.trim()
                : (user.email != null && !user.email.trim().isEmpty() ? user.email.trim() : "从简用户");
        userNameView.setText(name);
        avatarView.setText(name.substring(0, 1).toUpperCase());
        if (user.credits != null && !user.credits.trim().isEmpty()) {
            userCreditsView.setText("积分 " + user.credits.trim());
        } else {
            userCreditsView.setText("");
        }
    }

    public void setConnectionState(ChatStreamController.ConnectionState state) {
        this.connState = state == null ? ChatStreamController.ConnectionState.DISCONNECTED : state;
        updateConnectionBadge();
    }

    private void updateConnectionBadge() {
        int dotColor;
        String text;
        if (connState == ChatStreamController.ConnectionState.READY) {
            dotColor = palette.success;
            text = "在线";
        } else if (connState == ChatStreamController.ConnectionState.CONNECTING
                || connState == ChatStreamController.ConnectionState.COLD_START
                || connState == ChatStreamController.ConnectionState.RECONNECTING) {
            dotColor = palette.warning;
            text = "连接中";
        } else {
            dotColor = palette.faint;
            text = "离线";
        }
        connDot.setBackground(ThemePalette.circle(dotColor, 0, 0));
        connLabelView.setText(text);
        connLabelView.setTextColor(connState == ChatStreamController.ConnectionState.READY ? palette.success : palette.faint);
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
            empty.setPadding(0, ThemePalette.dp(ctx, 32), 0, ThemePalette.dp(ctx, 32));
            listColumn.addView(empty, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
            return;
        }

        // Partition into pinned, project groups, and ungrouped
        List<Models.SessionMeta> pinned = new ArrayList<Models.SessionMeta>();
        Map<String, List<Models.SessionMeta>> byProject = new HashMap<String, List<Models.SessionMeta>>();
        List<Models.SessionMeta> ungrouped = new ArrayList<Models.SessionMeta>();

        Set<String> validProjectIds = new HashSet<String>();
        for (int i = 0; i < allProjects.size(); i++) {
            Models.ChatProject p = allProjects.get(i);
            if (!p.archived && p.id != null && !p.id.isEmpty()) {
                validProjectIds.add(p.id);
            }
        }

        for (int i = 0; i < filtered.size(); i++) {
            Models.SessionMeta s = filtered.get(i);
            if (s.pinned) {
                pinned.add(s);
            } else if (s.projectId != null && validProjectIds.contains(s.projectId)) {
                List<Models.SessionMeta> list = byProject.get(s.projectId);
                if (list == null) {
                    list = new ArrayList<Models.SessionMeta>();
                    byProject.put(s.projectId, list);
                }
                list.add(s);
            } else {
                ungrouped.add(s);
            }
        }

        if (!pinned.isEmpty()) {
            addGroupSection("__pinned__", ctx.getString(R.string.drawer_pinned), pinned);
        }

        for (int i = 0; i < allProjects.size(); i++) {
            Models.ChatProject proj = allProjects.get(i);
            if (proj.archived) {
                continue;
            }
            List<Models.SessionMeta> groupSessions = byProject.get(proj.id);
            if (groupSessions != null && !groupSessions.isEmpty()) {
                String name = (proj.name != null && !proj.name.trim().isEmpty()) ? proj.name.trim() : "未命名项目";
                addGroupSection("proj_" + proj.id, name, groupSessions);
            }
        }

        if (!ungrouped.isEmpty()) {
            addGroupSection("__recent__", ctx.getString(R.string.drawer_ungrouped), ungrouped);
        }

        if (qLower.isEmpty()) {
            paginationFooter = new LinearLayout(ctx);
            paginationFooter.setOrientation(LinearLayout.HORIZONTAL);
            paginationFooter.setGravity(Gravity.CENTER);
            LinearLayout.LayoutParams fLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            fLp.topMargin = ThemePalette.dp(ctx, 8);
            fLp.bottomMargin = ThemePalette.dp(ctx, 6);
            listColumn.addView(paginationFooter, fLp);
            updatePaginationFooter();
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
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rMd = ThemePalette.dp(ctx, 8);

        if (loadingMoreSessions) {
            LinearLayout row = new LinearLayout(ctx);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER);
            row.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 10),
                    ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 10));

            ProgressBar pb = new ProgressBar(ctx, null, android.R.attr.progressBarStyleSmall);
            LinearLayout.LayoutParams pbLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14));
            pbLp.rightMargin = ThemePalette.dp(ctx, 6);
            row.addView(pb, pbLp);

            TextView tv = new TextView(ctx);
            tv.setText("正在加载更多历史对话…");
            tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            tv.setTextColor(palette.faint);
            row.addView(tv);

            paginationFooter.addView(row, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
            return;
        }

        TextView loadBtn = new TextView(ctx);
        loadBtn.setText("加载更多历史对话");
        loadBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        loadBtn.setTextColor(palette.muted);
        loadBtn.setGravity(Gravity.CENTER);
        loadBtn.setMinimumHeight(ThemePalette.dp(ctx, 38));
        loadBtn.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8));
        loadBtn.setBackground(ThemePalette.rippleRounded(
                palette.surface, palette.border, stroke1, rMd, palette.active));
        loadBtn.setOnClickListener(new View.OnClickListener() {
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
        paginationFooter.addView(loadBtn, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));
    }

    private void addGroupSection(final String groupKey, String title, List<Models.SessionMeta> sessions) {
        final boolean collapsed = collapsedGroupKeys.contains(groupKey);
        int dp8 = ThemePalette.dp(ctx, 8);

        LinearLayout header = new LinearLayout(ctx);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(dp8, ThemePalette.dp(ctx, 10), dp8, ThemePalette.dp(ctx, 6));
        header.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, ThemePalette.dp(ctx, 6), palette.active));
        header.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (collapsedGroupKeys.contains(groupKey)) {
                    collapsedGroupKeys.remove(groupKey);
                } else {
                    collapsedGroupKeys.add(groupKey);
                }
                renderSessionList();
            }
        });
        listColumn.addView(header, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        ImageView arrow = new ImageView(ctx);
        arrow.setImageResource(collapsed ? R.drawable.ic_chevron_right : R.drawable.ic_chevron_down);
        arrow.setColorFilter(palette.faint, PorterDuff.Mode.SRC_IN);
        LinearLayout.LayoutParams arrLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14));
        arrLp.rightMargin = ThemePalette.dp(ctx, 4);
        header.addView(arrow, arrLp);

        TextView titleTv = new TextView(ctx);
        titleTv.setText(title);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        titleTv.setTextColor(palette.faint);
        titleTv.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        header.addView(titleTv, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        TextView countTv = new TextView(ctx);
        countTv.setText(String.valueOf(sessions.size()));
        countTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        countTv.setTextColor(palette.faint);
        ThemePalette.applyTnum(countTv);
        header.addView(countTv);

        if (collapsed) {
            return;
        }

        for (int i = 0; i < sessions.size(); i++) {
            listColumn.addView(buildSessionRow(sessions.get(i)));
        }
    }

    private View buildSessionRow(final Models.SessionMeta s) {
        boolean selected = s.id != null && s.id.equals(activeSessionId);
        float rMd = ThemePalette.dp(ctx, 8);

        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(ThemePalette.dp(ctx, 10), 0, ThemePalette.dp(ctx, 10), 0);
        row.setBackground(ThemePalette.rippleRounded(
                selected ? palette.sidebarActive : 0x00000000,
                0, 0, rMd, palette.active));
        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 44));
        rowLp.bottomMargin = ThemePalette.dp(ctx, 2);
        row.setLayoutParams(rowLp);

        // 6dp status dot
        String dotKind = s.statusDotKind();
        View dot = new View(ctx);
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 6), ThemePalette.dp(ctx, 6));
        dotLp.rightMargin = ThemePalette.dp(ctx, 8);
        if ("running".equals(dotKind)) {
            dot.setBackground(ThemePalette.circle(palette.accent, 0, 0));
            if (isVisible()) {
                ObjectAnimator pulse = ObjectAnimator.ofFloat(dot, "alpha", 1.0f, 0.35f);
                pulse.setDuration(1200);
                pulse.setRepeatMode(ValueAnimator.REVERSE);
                pulse.setRepeatCount(ValueAnimator.INFINITE);
                pulse.start();
                runningPulseAnimators.add(pulse);
            }
        } else if ("error".equals(dotKind)) {
            dot.setBackground(ThemePalette.circle(palette.warning, 0, 0));
        } else if ("unread".equals(dotKind)) {
            dot.setBackground(ThemePalette.circle(palette.accent, 0, 0));
        } else {
            dot.setVisibility(View.INVISIBLE);
        }
        row.addView(dot, dotLp);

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

        // Compact age on right
        String age = s.formatCompactAge();
        if (age != null && !age.isEmpty()) {
            TextView ageTv = new TextView(ctx);
            ageTv.setText(age);
            ageTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
            ageTv.setTextColor(palette.faint);
            ThemePalette.applyTnum(ageTv);
            LinearLayout.LayoutParams ageLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            ageLp.leftMargin = ThemePalette.dp(ctx, 8);
            row.addView(ageTv, ageLp);
        }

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
                showSessionActionsDialog(s);
                return true;
            }
        });

        return row;
    }

    private void showSessionActionsDialog(final Models.SessionMeta s) {
        String pinLabel = s.pinned ? ctx.getString(R.string.action_unpin) : ctx.getString(R.string.action_pin);
        String[] actions = new String[] {
                ctx.getString(R.string.action_rename),
                pinLabel,
                ctx.getString(R.string.action_delete)
        };
        String title = (s.title != null && !s.title.trim().isEmpty()) ? s.title.trim() : "对话操作";
        new AlertDialog.Builder(ctx)
                .setTitle(title)
                .setItems(actions, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        if (which == 0) {
                            showRenameDialog(s);
                        } else if (which == 1) {
                            ThemePalette.hapticLight(drawerPanel);
                            if (host != null) {
                                host.onTogglePinSession(s, !s.pinned);
                            }
                        } else if (which == 2) {
                            showDeleteConfirmDialog(s);
                        }
                    }
                })
                .show();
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
