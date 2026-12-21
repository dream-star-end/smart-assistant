package com.clarvy.android;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.Insets;
import android.graphics.PorterDuff;
import android.graphics.Typeface;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsAnimation;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.clarvy.android.model.HumanCopy;
import com.clarvy.android.model.Models;
import com.clarvy.android.net.AuthImageLoader;
import com.clarvy.android.net.ChatStreamController;
import com.clarvy.android.net.ClarvyApiClient;
import com.clarvy.android.storage.ClarvyStore;
import com.clarvy.android.ui.ChatScreen;
import com.clarvy.android.ui.DrawerController;
import com.clarvy.android.ui.LoginView;
import com.clarvy.android.ui.SettingsScreen;
import com.clarvy.android.ui.TasksScreen;
import com.clarvy.android.ui.ThemePalette;
import com.clarvy.android.ui.WorkbenchScreen;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Top-level single-Activity orchestrator for Clarvy (从简) Android app.
 * Coordinates Edge-to-Edge WindowInsets + IME keyboard adaptation, left-edge swipe drawer,
 * double-back exit guard, 60fps streaming deltas, async cache persistence, and 4 native tabs.
 */
public class MainActivity extends Activity {

    private static final int REQ_PICK_FILE = 1001;
    private static final int REQ_WEBVIEW_FILE_CHOOSER = 1002;
    private static final int MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MiB mobile safety cap
    private static final int SESSION_PAGE_SIZE = 60;

    private static final int TAB_CHAT = 0;
    private static final int TAB_TASKS = 1;
    private static final int TAB_WORKBENCH = 2;
    private static final int TAB_SETTINGS = 3;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private ClarvyStore store;
    private ClarvyApiClient api;
    private AuthImageLoader authImageLoader;
    private ChatStreamController stream;
    private ThemePalette palette;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private volatile Network lastDefaultNetwork;
    private volatile boolean networkCallbackPrimed = false;
    private ValueCallback<Uri[]> pendingWebFileCallback;

    private FrameLayout rootContainer;
    private LoginView loginView;

    // Main Workspace Shell (EdgeSwipeFrameLayout for 24dp left-edge drawer gesture)
    private EdgeSwipeFrameLayout workspaceRoot;
    private LinearLayout workspaceColumn;

    // 52dp Compact Top Bar (+ status bar inset)
    private LinearLayout topBar;
    private View topBarDivider;
    private FrameLayout menuBtn;
    private ImageView menuIcon;
    private View menuBadgeDot;
    private LinearLayout titleCluster;
    private TextView topTitleView;
    private TextView topModelPillView;
    private FrameLayout newChatBtn;
    private ImageView newChatIcon;
    private FrameLayout moreBtn;
    private ImageView moreIcon;

    // Content Screens
    private FrameLayout contentContainer;
    private ChatScreen chatScreen;
    private TasksScreen tasksScreen;
    private WorkbenchScreen workbenchScreen;
    private SettingsScreen settingsScreen;

    // 56dp Bottom 4-Tab Bar (+ navigation bar inset)
    private View bottomBarDivider;
    private LinearLayout bottomBar;
    private final LinearLayout[] tabItems = new LinearLayout[4];
    private final ImageView[] tabIcons = new ImageView[4];
    private final TextView[] tabLabels = new TextView[4];
    private TextView tasksBadgeView;

    // Left Slide-out Drawer
    private DrawerController drawer;

    // Edge-to-Edge & IME Insets state
    private int lastTopInset = 0;
    private int lastNavBottomInset = 0;
    private int lastImeBottomInset = 0;
    private int cachedBaselineNavBottom = 0;
    private boolean keyboardVisible = false;

    // Back-press & streaming persistence state
    private long lastBackPressMs = 0L;
    private long lastDeltaCacheScheduleMs = 0L;

    // App State
    private int activeTab = TAB_CHAT;
    private int pendingApprovalCount = 0;
    private String activeSessionId = "";
    private long sessionLoadSeq = 0L;
    private long sessionSearchSeq = 0L;
    private long sessionsNextCursor = 0L;
    private boolean sessionsHasMore = false;
    private boolean sessionsLoadingMore = false;
    private final List<Models.SessionMeta> sessions = new ArrayList<Models.SessionMeta>();
    private final List<Models.ChatProject> projects = new ArrayList<Models.ChatProject>();
    private final List<Models.ModelInfo> models = new ArrayList<Models.ModelInfo>();
    private final Set<String> knownServerSessionIds = new HashSet<String>();
    private boolean workbenchInitialized = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        store = new ClarvyStore(this);
        ThemePalette.setHapticEnabled(store.isHapticEnabled());
        api = new ClarvyApiClient(store);
        authImageLoader = new AuthImageLoader(this, api);
        stream = new ChatStreamController(api);
        palette = ThemePalette.resolve(this, store.getThemeMode());
        ThemePalette.applySystemBars(this, palette);

        registerNetworkCallbackSafe();

        api.setAuthExpiredListener(new ClarvyApiClient.AuthExpiredListener() {
            @Override
            public void onAuthExpired(final String reason) {
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        String msg = (reason != null && !reason.trim().isEmpty())
                                ? HumanCopy.friendlyError(401, "AUTH_EXPIRED", reason)
                                : "登录状态已过期，请重新登录";
                        Toast.makeText(MainActivity.this, msg, Toast.LENGTH_LONG).show();
                        handleLoggedOut();
                    }
                });
            }
        });

        setupStreamListener();

        rootContainer = new FrameLayout(this);
        rootContainer.setBackgroundColor(palette.bg);
        setContentView(rootContainer);
        installWindowInsetsController();

        if (store.hasSession()) {
            showMainWorkspace();
        } else {
            showLoginView();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (stream != null && store != null && store.hasSession()) {
            stream.onAppForeground();
        }
    }

    private void registerNetworkCallbackSafe() {
        if (Build.VERSION.SDK_INT < 24) {
            return;
        }
        try {
            connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (connectivityManager == null) {
                return;
            }
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(final Network network) {
                    Network prev = lastDefaultNetwork;
                    lastDefaultNetwork = network;
                    if (!networkCallbackPrimed) {
                        networkCallbackPrimed = true;
                        return;
                    }
                    if (prev != null && prev.equals(network)) {
                        return;
                    }
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            if (!isFinishing() && !isDestroyed() && stream != null && store != null && store.hasSession()) {
                                stream.onNetworkAvailable();
                            }
                        }
                    });
                }

                @Override
                public void onLost(Network network) {
                    networkCallbackPrimed = true;
                    if (network != null && network.equals(lastDefaultNetwork)) {
                        lastDefaultNetwork = null;
                    }
                }
            };
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception ignored) {
            networkCallback = null;
        }
    }

    private void unregisterNetworkCallbackSafe() {
        if (connectivityManager != null && networkCallback != null) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {
            }
            networkCallback = null;
        }
    }

    @SuppressWarnings("deprecation")
    private void installWindowInsetsController() {
        rootContainer.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                int top;
                int navBottom;
                int imeBottom;
                if (Build.VERSION.SDK_INT >= 30) {
                    int[] vals = Api30InsetsHelper.extractInsets(insets);
                    top = vals[0];
                    navBottom = vals[1];
                    imeBottom = vals[2];
                } else {
                    top = insets.getSystemWindowInsetTop();
                    int sysBottom = insets.getSystemWindowInsetBottom();
                    int imeThreshold = ThemePalette.dp(MainActivity.this, 100);
                    if (sysBottom > imeThreshold) {
                        imeBottom = sysBottom;
                        navBottom = cachedBaselineNavBottom;
                    } else {
                        navBottom = sysBottom;
                        cachedBaselineNavBottom = sysBottom;
                        imeBottom = 0;
                    }
                }
                applyWindowInsetsToCurrentUi(top, navBottom, imeBottom);
                if (Build.VERSION.SDK_INT >= 30) {
                    return Api30InsetsHelper.consumed();
                }
                return insets.consumeSystemWindowInsets();
            }
        });

        if (Build.VERSION.SDK_INT >= 30) {
            Api30InsetsHelper.installImeAnimationCallback(rootContainer, new ImeProgressCallback() {
                @Override
                public void onImeProgress(int top, int navBottom, int imeBottom) {
                    applyWindowInsetsToCurrentUi(top, navBottom, imeBottom);
                }
            });
        }
    }

    private void applyWindowInsetsToCurrentUi(int top, int navBottom, int imeBottom) {
        lastTopInset = Math.max(0, top);
        lastNavBottomInset = Math.max(0, navBottom);
        lastImeBottomInset = Math.max(0, imeBottom);
        keyboardVisible = lastImeBottomInset > lastNavBottomInset;

        if (loginView != null) {
            loginView.applyWindowInsets(lastTopInset, Math.max(lastNavBottomInset, lastImeBottomInset));
        }

        if (workspaceRoot == null || workspaceColumn == null) {
            return;
        }

        // Top bar seamlessly extends into status bar
        if (topBar != null) {
            int dp6 = ThemePalette.dp(this, 6);
            int targetH = ThemePalette.dp(this, 52) + lastTopInset;
            ViewGroup.LayoutParams lp = topBar.getLayoutParams();
            if (lp != null && lp.height != targetH) {
                lp.height = targetH;
                topBar.setLayoutParams(lp);
            }
            topBar.setPadding(dp6, lastTopInset, dp6, 0);
        }

        if (drawer != null) {
            drawer.applyWindowInsets(lastTopInset, lastNavBottomInset);
        }

        if (chatScreen != null) {
            chatScreen.setBottomNavInset(lastNavBottomInset);
        }

        // Bottom bar vs Soft Keyboard (IME): hide bottomBar when keyboard opens so composer sits flush above IME
        if (bottomBar != null && bottomBarDivider != null) {
            if (keyboardVisible) {
                bottomBar.setVisibility(View.GONE);
                bottomBarDivider.setVisibility(View.GONE);
                if (workspaceColumn.getPaddingBottom() != lastImeBottomInset) {
                    workspaceColumn.setPadding(0, 0, 0, lastImeBottomInset);
                }
            } else {
                bottomBar.setVisibility(View.VISIBLE);
                bottomBarDivider.setVisibility(View.VISIBLE);
                if (workspaceColumn.getPaddingBottom() != 0) {
                    workspaceColumn.setPadding(0, 0, 0, 0);
                }
                int targetBottomH = ThemePalette.dp(this, 56) + lastNavBottomInset;
                ViewGroup.LayoutParams blp = bottomBar.getLayoutParams();
                if (blp != null && blp.height != targetBottomH) {
                    blp.height = targetBottomH;
                    bottomBar.setLayoutParams(blp);
                }
                bottomBar.setPadding(0, 0, 0, lastNavBottomInset);
            }
        }
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        if ("system".equals(store.getThemeMode())) {
            applyCurrentTheme();
        }
    }

    private void showLoginView() {
        rootContainer.removeAllViews();
        teardownWorkspaceViews();
        loginView = new LoginView(this, api, store, palette, new LoginView.Host() {
            @Override
            public void onLoginSuccess(Models.UserProfile user) {
                if (user != null) {
                    store.saveUser(user);
                }
                showMainWorkspace();
            }
        });
        rootContainer.addView(loginView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        applyWindowInsetsToCurrentUi(lastTopInset, lastNavBottomInset, lastImeBottomInset);
        rootContainer.requestApplyInsets();
    }

    private void showMainWorkspace() {
        rootContainer.removeAllViews();
        loginView = null;
        workbenchInitialized = false;
        buildWorkspaceUi();
        applyCurrentTheme();
        applyWindowInsetsToCurrentUi(lastTopInset, lastNavBottomInset, lastImeBottomInset);
        rootContainer.requestApplyInsets();

        // Hydrate from local cache first for zero-latency launch
        Models.UserProfile cachedUser = store.getUser();
        if (cachedUser != null) {
            drawer.setUser(cachedUser);
        }
        List<Models.SessionMeta> cachedSessions = store.getCachedSessions();
        sessions.clear();
        knownServerSessionIds.clear();
        if (cachedSessions != null) {
            sessions.addAll(cachedSessions);
            for (int i = 0; i < cachedSessions.size(); i++) {
                if (cachedSessions.get(i).id != null) {
                    knownServerSessionIds.add(cachedSessions.get(i).id);
                }
            }
        }
        drawer.setData(sessions, projects, activeSessionId);

        String savedSession = store.getActiveSessionId();
        if (savedSession != null && !savedSession.trim().isEmpty()) {
            selectSessionById(savedSession.trim(), false);
        } else if (!sessions.isEmpty()) {
            selectSession(sessions.get(0), false);
        } else {
            startFreshLocalSession();
        }

        switchTab(TAB_CHAT);
        stream.connect();
        bootstrapRemoteData();
    }

    /**
     * Workspace root container with 24dp left-edge horizontal swipe detection
     * that drives DrawerController follow-finger opening.
     */
    private final class EdgeSwipeFrameLayout extends FrameLayout {
        private final int edgeWidthPx;
        private final int touchSlop;
        private float downX;
        private float downY;
        private boolean edgeCandidate = false;
        private boolean edgeDragging = false;
        private VelocityTracker velocityTracker;

        EdgeSwipeFrameLayout(Context ctx) {
            super(ctx);
            this.edgeWidthPx = ThemePalette.dp(ctx, 24);
            this.touchSlop = ViewConfiguration.get(ctx).getScaledTouchSlop();
        }

        @Override
        public boolean onInterceptTouchEvent(MotionEvent ev) {
            if (drawer == null || drawer.isOpen()) {
                return false;
            }
            int action = ev.getActionMasked();
            if (action == MotionEvent.ACTION_DOWN) {
                downX = ev.getX();
                downY = ev.getY();
                edgeCandidate = downX <= edgeWidthPx;
                edgeDragging = false;
                resetTracker();
                if (edgeCandidate) {
                    velocityTracker = VelocityTracker.obtain();
                    velocityTracker.addMovement(ev);
                }
                return false;
            }
            if (action == MotionEvent.ACTION_MOVE && edgeCandidate) {
                if (velocityTracker != null) {
                    velocityTracker.addMovement(ev);
                }
                float dx = ev.getX() - downX;
                float dy = ev.getY() - downY;
                if (dx > touchSlop && Math.abs(dx) > Math.abs(dy) * 1.2f) {
                    edgeDragging = true;
                    drawer.onEdgeDragStart();
                    drawer.onEdgeDragMove(dx);
                    return true;
                }
                if (Math.abs(dy) > touchSlop && Math.abs(dy) >= Math.abs(dx)) {
                    edgeCandidate = false;
                    resetTracker();
                }
            }
            if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
                edgeCandidate = false;
                edgeDragging = false;
                resetTracker();
            }
            return false;
        }

        @Override
        public boolean onTouchEvent(MotionEvent ev) {
            if (!edgeDragging || drawer == null) {
                return super.onTouchEvent(ev);
            }
            if (velocityTracker != null) {
                velocityTracker.addMovement(ev);
            }
            int action = ev.getActionMasked();
            if (action == MotionEvent.ACTION_MOVE) {
                drawer.onEdgeDragMove(ev.getX() - downX);
                return true;
            }
            if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
                float vx = 0f;
                if (velocityTracker != null) {
                    velocityTracker.computeCurrentVelocity(1000);
                    vx = velocityTracker.getXVelocity();
                }
                resetTracker();
                edgeDragging = false;
                edgeCandidate = false;
                drawer.onEdgeDragEnd(vx);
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

    private void buildWorkspaceUi() {
        workspaceRoot = new EdgeSwipeFrameLayout(this);
        rootContainer.addView(workspaceRoot, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        workspaceColumn = new LinearLayout(this);
        workspaceColumn.setOrientation(LinearLayout.VERTICAL);
        workspaceRoot.addView(workspaceColumn, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        // 1. 52dp Compact Top Bar
        buildTopBar();

        // 2. Content Container (4 screens)
        contentContainer = new FrameLayout(this);
        workspaceColumn.addView(contentContainer, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));

        chatScreen = new ChatScreen(this, palette, new ChatScreen.Host() {
            @Override
            public void onSendMessage(String text, List<Models.MediaAttachment> attachments) {
                handleSendMessage(text, attachments);
            }

            @Override
            public void onStopGeneration() {
                if (!activeSessionId.isEmpty()) {
                    stream.stopGeneration(activeSessionId);
                }
            }

            @Override
            public void onRequestAttachFile() {
                openSystemFilePicker();
            }

            @Override
            public void onModelEffortChanged(String modelId, String effort) {
                store.setSelectedModelId(modelId);
                store.setSelectedEffort(effort);
                updateTopBarForCurrentState();
                if (!activeSessionId.isEmpty() && knownServerSessionIds.contains(activeSessionId)) {
                    api.patchSession(activeSessionId, null, modelId, null, null, null);
                }
            }

            @Override
            public void onRespondPermission(String requestId, boolean allow, String message, Map<String, String> answers) {
                if (!activeSessionId.isEmpty()) {
                    stream.respondPermission(activeSessionId, requestId, allow, message, answers);
                }
            }

            @Override
            public void onOpenUrl(String url) {
                openValidatedUrl(url);
            }

            @Override
            public void onRegenerateMessage(Models.ChatMessage assistantMsg) {
                handleRegenerateMessage(assistantMsg);
            }

            @Override
            public void onRetryUserMessage(Models.ChatMessage failedUserMsg) {
                handleRetryUserMessage(failedUserMsg);
            }

            @Override
            public void onOpenInWorkbench(String path) {
                openWorkbenchRoute(path != null && !path.isEmpty() ? path : "/");
            }
        });
        chatScreen.setImageLoader(authImageLoader);
        chatScreen.setModelAndEffort(store.getSelectedModelId(), store.getSelectedEffort());
        contentContainer.addView(chatScreen, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        tasksScreen = new TasksScreen(this, api, palette, new TasksScreen.Host() {
            @Override
            public void onPendingCountChanged(int count) {
                pendingApprovalCount = Math.max(0, count);
                updatePendingBadges();
            }

            @Override
            public void onOpenInWorkbench(String path) {
                openWorkbenchRoute(path);
            }
        });
        tasksScreen.setVisibility(View.GONE);
        contentContainer.addView(tasksScreen, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        workbenchScreen = new WorkbenchScreen(this, api, palette);
        workbenchScreen.setFileChooserHandler(new WorkbenchScreen.FileChooserHandler() {
            @Override
            public boolean onShowFileChooser(ValueCallback<Uri[]> callback,
                                             WebChromeClient.FileChooserParams params) {
                return handleWebViewFileChooser(callback, params);
            }
        });
        workbenchScreen.setVisibility(View.GONE);
        contentContainer.addView(workbenchScreen, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        settingsScreen = new SettingsScreen(this, api, store, stream, palette, new SettingsScreen.Host() {
            @Override
            public void onThemeChanged(String newMode) {
                store.setThemeMode(newMode);
                applyCurrentTheme();
            }

            @Override
            public void onServerChanged(String newBaseUrl) {
                store.setBaseUrl(newBaseUrl);
                stream.disconnect();
                stream.connect();
                bootstrapRemoteData();
                if (workbenchInitialized && workbenchScreen != null) {
                    workbenchScreen.reloadWithAuth();
                }
            }

            @Override
            public void onLoggedOut() {
                handleLoggedOut();
            }
        });
        settingsScreen.setVisibility(View.GONE);
        contentContainer.addView(settingsScreen, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        // 3. 56dp Bottom 4-Tab Bar
        buildBottomBar();

        // 4. Slide-out Drawer Overlay
        drawer = new DrawerController(this, palette, new DrawerController.Host() {
            @Override
            public void onSelectSession(Models.SessionMeta session) {
                switchTab(TAB_CHAT);
                selectSession(session, true);
            }

            @Override
            public void onNewChat() {
                switchTab(TAB_CHAT);
                startFreshLocalSession();
            }

            @Override
            public void onSearchQueryChanged(final String query) {
                final long qSeq = ++sessionSearchSeq;
                if (query != null && query.length() >= 2) {
                    api.searchSessions(query, new ClarvyApiClient.Callback<List<Models.SessionMeta>>() {
                        @Override
                        public void onSuccess(List<Models.SessionMeta> data) {
                            if (qSeq != sessionSearchSeq || drawer == null) {
                                return;
                            }
                            List<Models.SessionMeta> results = data == null
                                    ? new ArrayList<Models.SessionMeta>()
                                    : data;
                            for (int i = 0; i < results.size(); i++) {
                                Models.SessionMeta s = results.get(i);
                                if (s != null && s.id != null && !s.id.isEmpty()) {
                                    knownServerSessionIds.add(s.id);
                                }
                            }
                            drawer.setSearchResults(query, results);
                        }

                        @Override
                        public void onError(int statusCode, String code, String message) {}
                    });
                }
            }

            @Override
            public void onLoadMoreSessions() {
                loadMoreSessions();
            }

            @Override
            public void onRenameSession(final Models.SessionMeta session, final String newTitle) {
                if (session == null || session.id == null) return;
                api.patchSession(session.id, newTitle, null, null, null, new ClarvyApiClient.Callback<Boolean>() {
                    @Override
                    public void onSuccess(Boolean ok) {
                        session.title = newTitle;
                        store.saveCachedSessions(sessions);
                        drawer.setData(sessions, projects, activeSessionId);
                        updateTopBarForCurrentState();
                    }

                    @Override
                    public void onError(int statusCode, String code, String message) {
                        Toast.makeText(MainActivity.this, "重命名失败", Toast.LENGTH_SHORT).show();
                    }
                });
            }

            @Override
            public void onTogglePinSession(final Models.SessionMeta session, final boolean pinned) {
                if (session == null || session.id == null) return;
                api.patchSession(session.id, null, null, pinned, null, new ClarvyApiClient.Callback<Boolean>() {
                    @Override
                    public void onSuccess(Boolean ok) {
                        session.pinned = pinned;
                        store.saveCachedSessions(sessions);
                        drawer.setData(sessions, projects, activeSessionId);
                    }

                    @Override
                    public void onError(int statusCode, String code, String message) {
                        Toast.makeText(MainActivity.this, "操作失败", Toast.LENGTH_SHORT).show();
                    }
                });
            }

            @Override
            public void onDeleteSession(final Models.SessionMeta session) {
                if (session == null || session.id == null) return;
                api.deleteSession(session.id, new ClarvyApiClient.Callback<Boolean>() {
                    @Override
                    public void onSuccess(Boolean ok) {
                        removeSessionLocally(session.id);
                    }

                    @Override
                    public void onError(int statusCode, String code, String message) {
                        Toast.makeText(MainActivity.this, "删除失败", Toast.LENGTH_SHORT).show();
                    }
                });
            }

            @Override
            public void onOpenWorkbench() {
                switchTab(TAB_WORKBENCH);
            }

            @Override
            public void onOpenSettings() {
                switchTab(TAB_SETTINGS);
            }
        });
        workspaceRoot.addView(drawer.getOverlayView(), new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
    }

    private void buildTopBar() {
        topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setPadding(ThemePalette.dp(this, 6), 0, ThemePalette.dp(this, 6), 0);
        workspaceColumn.addView(topBar, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, ThemePalette.dp(this, 52)));

        // Left: Hamburger Drawer Button (44x44dp touch area)
        menuBtn = new FrameLayout(this);
        menuBtn.setClickable(true);
        menuBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (drawer != null) {
                    drawer.open();
                }
            }
        });
        topBar.addView(menuBtn, new LinearLayout.LayoutParams(
                ThemePalette.dp(this, 44), ThemePalette.dp(this, 44)));

        menuIcon = new ImageView(this);
        menuIcon.setImageResource(R.drawable.ic_menu);
        FrameLayout.LayoutParams miLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(this, 21), ThemePalette.dp(this, 21));
        miLp.gravity = Gravity.CENTER;
        menuBtn.addView(menuIcon, miLp);

        menuBadgeDot = new View(this);
        menuBadgeDot.setVisibility(View.GONE);
        FrameLayout.LayoutParams mbLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(this, 7), ThemePalette.dp(this, 7));
        mbLp.gravity = Gravity.TOP | Gravity.END;
        mbLp.topMargin = ThemePalette.dp(this, 10);
        mbLp.rightMargin = ThemePalette.dp(this, 9);
        menuBtn.addView(menuBadgeDot, mbLp);

        // Center: Session Title + Micro Model Capsule
        titleCluster = new LinearLayout(this);
        titleCluster.setOrientation(LinearLayout.VERTICAL);
        titleCluster.setGravity(Gravity.CENTER_VERTICAL);
        titleCluster.setPadding(ThemePalette.dp(this, 4), 0, ThemePalette.dp(this, 4), 0);
        topBar.addView(titleCluster, new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.MATCH_PARENT, 1f));

        topTitleView = new TextView(this);
        topTitleView.setText(R.string.chat_new_session);
        topTitleView.setSingleLine(true);
        topTitleView.setEllipsize(TextUtils.TruncateAt.END);
        topTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f);
        topTitleView.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        titleCluster.addView(topTitleView);

        topModelPillView = new TextView(this);
        topModelPillView.setSingleLine(true);
        topModelPillView.setEllipsize(TextUtils.TruncateAt.END);
        topModelPillView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        topModelPillView.setPadding(ThemePalette.dp(this, 6), ThemePalette.dp(this, 1),
                ThemePalette.dp(this, 6), ThemePalette.dp(this, 1));
        topModelPillView.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (activeTab == TAB_CHAT && chatScreen != null) {
                    chatScreen.openModelSelector();
                }
            }
        });
        LinearLayout.LayoutParams tmpLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        tmpLp.topMargin = ThemePalette.dp(this, 1);
        titleCluster.addView(topModelPillView, tmpLp);

        // Right: New Chat Button + More Button
        newChatBtn = new FrameLayout(this);
        newChatBtn.setClickable(true);
        newChatBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                switchTab(TAB_CHAT);
                startFreshLocalSession();
            }
        });
        topBar.addView(newChatBtn, new LinearLayout.LayoutParams(
                ThemePalette.dp(this, 44), ThemePalette.dp(this, 44)));

        newChatIcon = new ImageView(this);
        newChatIcon.setImageResource(R.drawable.ic_new_chat);
        FrameLayout.LayoutParams nciLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(this, 20), ThemePalette.dp(this, 20));
        nciLp.gravity = Gravity.CENTER;
        newChatBtn.addView(newChatIcon, nciLp);

        moreBtn = new FrameLayout(this);
        moreBtn.setClickable(true);
        moreBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                showMoreActionsMenu();
            }
        });
        topBar.addView(moreBtn, new LinearLayout.LayoutParams(
                ThemePalette.dp(this, 44), ThemePalette.dp(this, 44)));

        moreIcon = new ImageView(this);
        moreIcon.setImageResource(R.drawable.ic_more);
        FrameLayout.LayoutParams moiLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(this, 20), ThemePalette.dp(this, 20));
        moiLp.gravity = Gravity.CENTER;
        moreBtn.addView(moreIcon, moiLp);

        topBarDivider = new View(this);
        workspaceColumn.addView(topBarDivider, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, Math.max(1, ThemePalette.dp(this, 1))));
    }

    private void buildBottomBar() {
        bottomBarDivider = new View(this);
        workspaceColumn.addView(bottomBarDivider, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, Math.max(1, ThemePalette.dp(this, 1))));

        bottomBar = new LinearLayout(this);
        bottomBar.setOrientation(LinearLayout.HORIZONTAL);
        bottomBar.setGravity(Gravity.CENTER_VERTICAL);
        workspaceColumn.addView(bottomBar, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, ThemePalette.dp(this, 56)));

        int[] iconRes = new int[] {
                R.drawable.ic_tab_chat,
                R.drawable.ic_tab_tasks,
                R.drawable.ic_tab_workbench,
                R.drawable.ic_tab_settings
        };
        int[] labelRes = new int[] {
                R.string.tab_chat,
                R.string.tab_tasks,
                R.string.tab_workbench,
                R.string.tab_settings
        };

        for (int i = 0; i < 4; i++) {
            final int tabIndex = i;
            LinearLayout item = new LinearLayout(this);
            item.setOrientation(LinearLayout.VERTICAL);
            item.setGravity(Gravity.CENTER);
            item.setClickable(true);
            item.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    if (activeTab != tabIndex) {
                        ThemePalette.hapticLight(v);
                    }
                    switchTab(tabIndex);
                }
            });
            bottomBar.addView(item, new LinearLayout.LayoutParams(
                    0, LinearLayout.LayoutParams.MATCH_PARENT, 1f));

            FrameLayout iconHost = new FrameLayout(this);
            item.addView(iconHost, new LinearLayout.LayoutParams(
                    ThemePalette.dp(this, 44), ThemePalette.dp(this, 26)));

            ImageView iv = new ImageView(this);
            iv.setImageResource(iconRes[i]);
            FrameLayout.LayoutParams ivLp = new FrameLayout.LayoutParams(
                    ThemePalette.dp(this, 21), ThemePalette.dp(this, 21));
            ivLp.gravity = Gravity.CENTER;
            iconHost.addView(iv, ivLp);

            if (i == TAB_TASKS) {
                tasksBadgeView = new TextView(this);
                tasksBadgeView.setVisibility(View.GONE);
                tasksBadgeView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 9.5f);
                tasksBadgeView.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
                tasksBadgeView.setTextColor(0xFFFFFFFF);
                tasksBadgeView.setGravity(Gravity.CENTER);
                tasksBadgeView.setMinWidth(ThemePalette.dp(this, 16));
                tasksBadgeView.setPadding(ThemePalette.dp(this, 4), 0, ThemePalette.dp(this, 4), 0);
                ThemePalette.applyTnum(tasksBadgeView);
                FrameLayout.LayoutParams bLp = new FrameLayout.LayoutParams(
                        FrameLayout.LayoutParams.WRAP_CONTENT, ThemePalette.dp(this, 16));
                bLp.gravity = Gravity.TOP | Gravity.END;
                bLp.rightMargin = ThemePalette.dp(this, 2);
                iconHost.addView(tasksBadgeView, bLp);
            }

            TextView tv = new TextView(this);
            tv.setText(labelRes[i]);
            tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
            tv.setGravity(Gravity.CENTER);
            LinearLayout.LayoutParams tvLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            tvLp.topMargin = ThemePalette.dp(this, 2);
            item.addView(tv, tvLp);

            tabItems[i] = item;
            tabIcons[i] = iv;
            tabLabels[i] = tv;
        }
    }

    private void applyCurrentTheme() {
        palette = ThemePalette.resolve(this, store.getThemeMode());
        ThemePalette.applySystemBars(this, palette);
        rootContainer.setBackgroundColor(palette.bg);

        if (loginView != null) {
            loginView.applyTheme(palette);
            return;
        }
        if (workspaceRoot == null) {
            return;
        }
        int stroke1 = Math.max(1, ThemePalette.dp(this, 1));
        float rFull = ThemePalette.dp(this, 999);

        workspaceColumn.setBackgroundColor(palette.bg);
        topBar.setBackgroundColor(palette.bg);
        topBarDivider.setBackgroundColor(palette.border);
        menuBtn.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rFull, palette.active));
        menuIcon.setColorFilter(palette.fg, PorterDuff.Mode.SRC_IN);
        newChatBtn.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rFull, palette.active));
        newChatIcon.setColorFilter(palette.fg, PorterDuff.Mode.SRC_IN);
        moreBtn.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rFull, palette.active));
        moreIcon.setColorFilter(palette.muted, PorterDuff.Mode.SRC_IN);

        topTitleView.setTextColor(palette.fg);
        topModelPillView.setTextColor(palette.faint);
        topModelPillView.setBackground(ThemePalette.rounded(palette.hover, palette.border, stroke1, rFull));

        bottomBarDivider.setBackgroundColor(palette.border);
        bottomBar.setBackgroundColor(palette.surface);

        updateTabStyles();
        updatePendingBadges();

        if (chatScreen != null) chatScreen.applyTheme(palette);
        if (tasksScreen != null) tasksScreen.applyTheme(palette);
        if (workbenchScreen != null) workbenchScreen.applyTheme(palette);
        if (settingsScreen != null) settingsScreen.applyTheme(palette);
        if (drawer != null) drawer.applyTheme(palette);
    }

    private void switchTab(int tab) {
        activeTab = tab;
        if (chatScreen != null) chatScreen.setVisibility(tab == TAB_CHAT ? View.VISIBLE : View.GONE);
        if (tasksScreen != null) tasksScreen.setVisibility(tab == TAB_TASKS ? View.VISIBLE : View.GONE);
        if (workbenchScreen != null) workbenchScreen.setVisibility(tab == TAB_WORKBENCH ? View.VISIBLE : View.GONE);
        if (settingsScreen != null) settingsScreen.setVisibility(tab == TAB_SETTINGS ? View.VISIBLE : View.GONE);

        updateTabStyles();
        updateTopBarForCurrentState();
        applyWindowInsetsToCurrentUi(lastTopInset, lastNavBottomInset, lastImeBottomInset);

        if (tab == TAB_TASKS && tasksScreen != null) {
            tasksScreen.refreshAll();
        } else if (tab == TAB_WORKBENCH && workbenchScreen != null && !workbenchInitialized) {
            workbenchInitialized = true;
            workbenchScreen.reloadWithAuth();
        } else if (tab == TAB_SETTINGS && settingsScreen != null) {
            settingsScreen.refreshStatus();
        }
    }

    private void openWorkbenchRoute(String path) {
        switchTab(TAB_WORKBENCH);
        if (workbenchScreen != null) {
            if (!workbenchInitialized) {
                workbenchInitialized = true;
                workbenchScreen.reloadWithAuth();
            }
            if (path != null && !path.isEmpty()) {
                workbenchScreen.openRoute(path);
            }
        }
    }

    private void updateTabStyles() {
        for (int i = 0; i < 4; i++) {
            if (tabItems[i] == null) continue;
            boolean active = (i == activeTab);
            tabItems[i].setBackground(ThemePalette.rippleRounded(
                    0x00000000, 0, 0, ThemePalette.dp(this, 8), palette.active));
            tabIcons[i].setColorFilter(active ? palette.accent : palette.faint, PorterDuff.Mode.SRC_IN);
            tabLabels[i].setTextColor(active ? palette.fg : palette.faint);
            tabLabels[i].setTypeface(Typeface.create("sans-serif-medium", active ? Typeface.BOLD : Typeface.NORMAL));
        }
    }

    private void updateTopBarForCurrentState() {
        if (topTitleView == null) return;
        if (activeTab == TAB_CHAT) {
            String title = getString(R.string.chat_new_session);
            for (int i = 0; i < sessions.size(); i++) {
                Models.SessionMeta s = sessions.get(i);
                if (activeSessionId.equals(s.id) && s.title != null && !s.title.trim().isEmpty()) {
                    title = s.title.trim();
                    break;
                }
            }
            topTitleView.setText(title);
            topModelPillView.setVisibility(View.VISIBLE);
            topModelPillView.setText(chatScreen != null ? chatScreen.getModelPillSummary() : "默认模型");
            newChatBtn.setVisibility(View.VISIBLE);
        } else if (activeTab == TAB_TASKS) {
            topTitleView.setText("任务与提醒");
            topModelPillView.setVisibility(View.GONE);
            newChatBtn.setVisibility(View.GONE);
        } else if (activeTab == TAB_WORKBENCH) {
            topTitleView.setText("从简工作台");
            topModelPillView.setVisibility(View.GONE);
            newChatBtn.setVisibility(View.GONE);
        } else {
            topTitleView.setText("设置");
            topModelPillView.setVisibility(View.GONE);
            newChatBtn.setVisibility(View.GONE);
        }
    }

    private void updatePendingBadges() {
        if (tasksBadgeView != null) {
            if (pendingApprovalCount > 0) {
                tasksBadgeView.setVisibility(View.VISIBLE);
                tasksBadgeView.setText(pendingApprovalCount > 99 ? "99+" : String.valueOf(pendingApprovalCount));
                tasksBadgeView.setBackground(ThemePalette.rounded(palette.warning, 0, 0, ThemePalette.dp(this, 999)));
            } else {
                tasksBadgeView.setVisibility(View.GONE);
            }
        }
        if (menuBadgeDot != null) {
            boolean streamingAny = !activeSessionId.isEmpty() && stream.isStreaming(activeSessionId);
            if (pendingApprovalCount > 0) {
                menuBadgeDot.setVisibility(View.VISIBLE);
                menuBadgeDot.setBackground(ThemePalette.circle(palette.warning, 0, 0));
            } else if (streamingAny) {
                menuBadgeDot.setVisibility(View.VISIBLE);
                menuBadgeDot.setBackground(ThemePalette.circle(palette.accent, 0, 0));
            } else {
                menuBadgeDot.setVisibility(View.GONE);
            }
        }
    }

    private void showMoreActionsMenu() {
        String[] items = new String[] {
                "选择模型与思考强度",
                "精简对话记忆",
                "刷新当前对话消息",
                "在工作台打开"
        };
        new AlertDialog.Builder(this)
                .setTitle("更多操作")
                .setItems(items, new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface dialog, int which) {
                        if (which == 0) {
                            if (chatScreen != null) chatScreen.openModelSelector();
                        } else if (which == 1) {
                            if (!activeSessionId.isEmpty()) {
                                stream.compactSession(activeSessionId);
                                Toast.makeText(MainActivity.this, "正在整理历史对话，让回复更流畅…", Toast.LENGTH_SHORT).show();
                            }
                        } else if (which == 2) {
                            if (!activeSessionId.isEmpty()) {
                                loadSessionHistoryFromServer(activeSessionId);
                            }
                        } else if (which == 3) {
                            openWorkbenchRoute("/");
                        }
                    }
                })
                .show();
    }

    private void setupStreamListener() {
        stream.setListener(new ChatStreamController.Listener() {
            @Override
            public void onConnectionStateChanged(ChatStreamController.ConnectionState state, String detail) {
                if (drawer != null) {
                    drawer.setConnectionState(state);
                }
                if (chatScreen != null) {
                    if (state == ChatStreamController.ConnectionState.COLD_START) {
                        chatScreen.setStageStatus("cold_start", HumanCopy.stageStatus("cold_start", detail));
                    } else if (state == ChatStreamController.ConnectionState.RECONNECTING) {
                        chatScreen.setStageStatus("retrying", HumanCopy.stageStatus("retrying", detail));
                    } else if (state == ChatStreamController.ConnectionState.READY) {
                        chatScreen.setStageStatus("", "");
                    }
                }
                if (settingsScreen != null && activeTab == TAB_SETTINGS) {
                    settingsScreen.refreshStatus();
                }
            }

            @Override
            public void onTurnStatusChanged(String sessionId, String status, String detail) {
                if (activeSessionId.equals(sessionId) && chatScreen != null) {
                    chatScreen.setStageStatus(status, detail);
                }
                updatePendingBadges();
            }

            @Override
            public void onStreamingTextDelta(String sessionId, String msgId, String thinkingText, String rawText) {
                if (activeSessionId.equals(sessionId) && chatScreen != null) {
                    chatScreen.updateStreamingMessage(msgId, thinkingText, rawText);
                    long now = System.currentTimeMillis();
                    if (now - lastDeltaCacheScheduleMs >= 1500L) {
                        lastDeltaCacheScheduleMs = now;
                        store.saveCachedMessagesAsync(sessionId, chatScreen.getMessagesSnapshot(), false);
                    }
                }
            }

            @Override
            public void onMessagesUpdated(String sessionId, List<Models.ChatMessage> messages, boolean streaming) {
                if (messages != null) {
                    store.saveCachedMessagesAsync(sessionId, messages, !streaming);
                }
                if (activeSessionId.equals(sessionId) && chatScreen != null) {
                    chatScreen.setMessages(messages, streaming);
                    if (!streaming) {
                        chatScreen.setStageStatus("", "");
                    }
                }
                updatePendingBadges();
                if (!streaming) {
                    refreshSessionListSilently();
                }
            }

            @Override
            public void onPermissionRequest(String sessionId, Models.PermissionRequestItem request) {
                if (activeSessionId.equals(sessionId) && chatScreen != null) {
                    chatScreen.scrollToBottom(true);
                }
            }

            @Override
            public void onPermissionSettled(String sessionId, String requestId, String behavior) {
                // Updated messages will arrive via onMessagesUpdated
            }

            @Override
            public void onErrorNotice(String sessionId, String title, String message) {
                String raw = (message != null && !message.trim().isEmpty())
                        ? message.trim()
                        : ((title != null && !title.trim().isEmpty()) ? title.trim() : "");
                Toast.makeText(MainActivity.this, HumanCopy.friendlyError(0, "", raw), Toast.LENGTH_LONG).show();
            }

            @Override
            public void onCostCharged(String balanceAfter) {
                Models.UserProfile u = store.getUser();
                if (u != null && balanceAfter != null && !balanceAfter.trim().isEmpty()) {
                    u.credits = balanceAfter.trim();
                    store.saveUser(u);
                    if (drawer != null) {
                        drawer.setUser(u);
                    }
                }
            }

            @Override
            public void onNeedFullHistoryReload(String sessionId) {
                if (activeSessionId.equals(sessionId)) {
                    loadSessionHistoryFromServer(sessionId);
                }
            }
        });
    }

    private void bootstrapRemoteData() {
        api.fetchMe(new ClarvyApiClient.Callback<Models.UserProfile>() {
            @Override
            public void onSuccess(Models.UserProfile data) {
                if (data != null) {
                    store.saveUser(data);
                    if (drawer != null) {
                        drawer.setUser(data);
                    }
                }
            }

            @Override
            public void onError(int statusCode, String code, String message) {}
        });

        api.listModels(new ClarvyApiClient.Callback<List<Models.ModelInfo>>() {
            @Override
            public void onSuccess(List<Models.ModelInfo> data) {
                models.clear();
                if (data != null) {
                    models.addAll(data);
                }
                String selModel = store.getSelectedModelId();
                if ((selModel == null || selModel.isEmpty()) && !models.isEmpty()) {
                    selModel = models.get(0).id;
                    store.setSelectedModelId(selModel);
                }
                if (chatScreen != null) {
                    chatScreen.setModels(models, selModel, store.getSelectedEffort());
                }
                updateTopBarForCurrentState();
            }

            @Override
            public void onError(int statusCode, String code, String message) {}
        });

        api.listProjects(new ClarvyApiClient.Callback<List<Models.ChatProject>>() {
            @Override
            public void onSuccess(List<Models.ChatProject> data) {
                projects.clear();
                if (data != null) {
                    projects.addAll(data);
                }
                if (drawer != null) {
                    drawer.setData(sessions, projects, activeSessionId);
                }
            }

            @Override
            public void onError(int statusCode, String code, String message) {}
        });

        refreshSessionListSilently();

        api.listPendingDecisions(new ClarvyApiClient.Callback<List<Models.PendingDecision>>() {
            @Override
            public void onSuccess(List<Models.PendingDecision> data) {
                pendingApprovalCount = data == null ? 0 : data.size();
                updatePendingBadges();
            }

            @Override
            public void onError(int statusCode, String code, String message) {}
        });
    }

    private void refreshSessionListSilently() {
        api.listSessionsPage(SESSION_PAGE_SIZE, 0L, new ClarvyApiClient.Callback<Models.SessionPage>() {
            @Override
            public void onSuccess(Models.SessionPage page) {
                if (page == null || page.sessions == null) return;
                List<Models.SessionMeta> fresh = page.sessions;
                sessions.clear();
                sessions.addAll(fresh);
                knownServerSessionIds.clear();
                for (int i = 0; i < fresh.size(); i++) {
                    if (fresh.get(i).id != null) {
                        knownServerSessionIds.add(fresh.get(i).id);
                    }
                }
                sessionsNextCursor = page.nextCursor;
                sessionsHasMore = page.hasMore && page.nextCursor > 0L;
                sessionsLoadingMore = false;
                store.saveCachedSessions(sessions);
                if (drawer != null) {
                    drawer.setData(sessions, projects, activeSessionId);
                    drawer.setPaginationState(sessionsHasMore, false);
                }
                updateTopBarForCurrentState();
                // Cold-start running session hydration if metadata arrived after initial selection
                if (activeSessionId != null && !activeSessionId.isEmpty()
                        && isSessionRunning(activeSessionId)
                        && !stream.isStreaming(activeSessionId)) {
                    hydrateRunningSessionFromServer(activeSessionId, sessionLoadSeq);
                }
            }

            @Override
            public void onError(int statusCode, String code, String message) {}
        });
    }

    private void loadMoreSessions() {
        if (sessionsLoadingMore || !sessionsHasMore || sessionsNextCursor <= 0L) {
            if (drawer != null) {
                drawer.setPaginationState(sessionsHasMore, false);
            }
            return;
        }
        sessionsLoadingMore = true;
        final long requestedCursor = sessionsNextCursor;
        if (drawer != null) {
            drawer.setPaginationState(sessionsHasMore, true);
        }
        api.listSessionsPage(SESSION_PAGE_SIZE, requestedCursor, new ClarvyApiClient.Callback<Models.SessionPage>() {
            @Override
            public void onSuccess(Models.SessionPage page) {
                sessionsLoadingMore = false;
                if (page == null) {
                    if (drawer != null) {
                        drawer.setPaginationState(sessionsHasMore, false);
                    }
                    return;
                }
                Set<String> existingIds = new HashSet<String>();
                for (int i = 0; i < sessions.size(); i++) {
                    if (sessions.get(i).id != null) {
                        existingIds.add(sessions.get(i).id);
                    }
                }
                int added = 0;
                if (page.sessions != null) {
                    for (int i = 0; i < page.sessions.size(); i++) {
                        Models.SessionMeta s = page.sessions.get(i);
                        if (s != null && s.id != null && !existingIds.contains(s.id)) {
                            sessions.add(s);
                            existingIds.add(s.id);
                            knownServerSessionIds.add(s.id);
                            added++;
                        }
                    }
                }
                long next = page.nextCursor;
                boolean cursorAdvanced = next > 0L && next != requestedCursor;
                sessionsNextCursor = next;
                sessionsHasMore = page.hasMore && cursorAdvanced && added > 0;
                store.saveCachedSessions(sessions);
                if (drawer != null) {
                    drawer.setData(sessions, projects, activeSessionId);
                    drawer.setPaginationState(sessionsHasMore, false);
                }
            }

            @Override
            public void onError(int statusCode, String code, String message) {
                sessionsLoadingMore = false;
                if (drawer != null) {
                    drawer.setPaginationState(sessionsHasMore, false);
                }
            }
        });
    }

    private boolean isSessionRunning(String sessionId) {
        if (sessionId == null || sessionId.isEmpty()) {
            return false;
        }
        for (int i = 0; i < sessions.size(); i++) {
            Models.SessionMeta s = sessions.get(i);
            if (s != null && sessionId.equals(s.id)) {
                return "running".equalsIgnoreCase(s.runState);
            }
        }
        return false;
    }

    private void startFreshLocalSession() {
        sessionLoadSeq++;
        activeSessionId = "s_" + UUID.randomUUID().toString();
        store.setActiveSessionId(activeSessionId);
        List<Models.ChatMessage> empty = new ArrayList<Models.ChatMessage>();
        stream.setActiveSession(activeSessionId, empty);
        if (chatScreen != null) {
            chatScreen.resetSessionUi();
        }
        if (drawer != null) {
            drawer.setActiveSessionId(activeSessionId);
        }
        updateTopBarForCurrentState();
    }

    private void selectSession(Models.SessionMeta session, boolean fetchRemote) {
        if (session == null || session.id == null || session.id.trim().isEmpty()) {
            return;
        }
        if (session.modelId != null && !session.modelId.trim().isEmpty()) {
            store.setSelectedModelId(session.modelId.trim());
            if (chatScreen != null) {
                chatScreen.setModelAndEffort(session.modelId.trim(), store.getSelectedEffort());
            }
        }
        if (session.unread) {
            session.unread = false;
            api.markSessionRead(session.id, null);
        }
        selectSessionById(session.id.trim(), fetchRemote);
    }

    private void selectSessionById(String sessionId, boolean fetchRemote) {
        final long seq = ++sessionLoadSeq;
        activeSessionId = sessionId;
        store.setActiveSessionId(sessionId);
        if (drawer != null) {
            drawer.setActiveSessionId(sessionId);
        }
        if (chatScreen != null) {
            chatScreen.resetSessionUi();
        }

        // P0-2: Always inspect in-memory live stream snapshot first before disk cache
        boolean currentlyStreaming = stream.isStreaming(sessionId);
        List<Models.ChatMessage> memSnapshot = stream.getSessionMessagesSnapshot(sessionId);
        if (currentlyStreaming && memSnapshot != null && !memSnapshot.isEmpty()) {
            stream.setActiveSession(sessionId, memSnapshot);
            if (chatScreen != null) {
                chatScreen.setMessages(memSnapshot, true);
            }
            updateTopBarForCurrentState();
            updatePendingBadges();
            // Do NOT let stale REST history overwrite an active live stream!
            return;
        }

        List<Models.ChatMessage> initial;
        if (memSnapshot != null && !memSnapshot.isEmpty()) {
            initial = memSnapshot;
        } else {
            List<Models.ChatMessage> cached = store.getCachedMessages(sessionId);
            initial = cached != null ? cached : new ArrayList<Models.ChatMessage>();
        }
        stream.setActiveSession(sessionId, initial);
        if (chatScreen != null) {
            chatScreen.setMessages(initial, stream.isStreaming(sessionId));
        }
        updateTopBarForCurrentState();
        updatePendingBadges();

        if (fetchRemote || knownServerSessionIds.contains(sessionId)) {
            loadSessionHistoryFromServer(sessionId, seq);
        } else if (isSessionRunning(sessionId)) {
            hydrateRunningSessionFromServer(sessionId, seq);
        }
    }

    private void loadSessionHistoryFromServer(final String sessionId) {
        final long seq = ++sessionLoadSeq;
        loadSessionHistoryFromServer(sessionId, seq);
    }

    private void loadSessionHistoryFromServer(final String sessionId, final long seq) {
        if (stream.isStreaming(sessionId)) {
            return;
        }
        api.fetchSessionMessages(sessionId, new ClarvyApiClient.Callback<List<Models.ChatMessage>>() {
            @Override
            public void onSuccess(List<Models.ChatMessage> data) {
                if (data == null) return;
                // P1-6 & P0-2: Strict ABA sequence check and active-stream protection
                if (seq != sessionLoadSeq || !activeSessionId.equals(sessionId)) {
                    return;
                }
                if (stream.isStreaming(sessionId)) {
                    return;
                }
                store.saveCachedMessagesAsync(sessionId, data, true);
                stream.setActiveSession(sessionId, data);
                if (chatScreen != null) {
                    chatScreen.setMessages(data, false);
                }
                // P0-3: Auto-hydrate live units for in-flight running sessions
                if (isSessionRunning(sessionId)) {
                    hydrateRunningSessionFromServer(sessionId, seq);
                }
            }

            @Override
            public void onError(int statusCode, String code, String message) {
                if (seq == sessionLoadSeq && activeSessionId.equals(sessionId)
                        && isSessionRunning(sessionId) && !stream.isStreaming(sessionId)) {
                    hydrateRunningSessionFromServer(sessionId, seq);
                }
            }
        });
    }

    private void hydrateRunningSessionFromServer(final String sessionId, final long seq) {
        api.fetchLiveUnitsDetail(sessionId, new ClarvyApiClient.Callback<Models.LiveUnitsResult>() {
            @Override
            public void onSuccess(Models.LiveUnitsResult live) {
                if (live == null) {
                    return;
                }
                if (seq != sessionLoadSeq || !activeSessionId.equals(sessionId)) {
                    return;
                }
                if ((live.messages != null && !live.messages.isEmpty()) || live.openDispatch) {
                    stream.hydrateLiveUnits(sessionId, live);
                    List<Models.ChatMessage> hydrated = stream.getSessionMessagesSnapshot(sessionId);
                    if (hydrated != null && !hydrated.isEmpty() && chatScreen != null) {
                        chatScreen.setMessages(hydrated, stream.isStreaming(sessionId));
                    }
                    updatePendingBadges();
                }
            }

            @Override
            public void onError(int statusCode, String code, String message) {}
        });
    }

    private void openValidatedUrl(String rawUrl) {
        if (rawUrl == null) {
            return;
        }
        String url = rawUrl.trim();
        if (url.isEmpty()) {
            return;
        }
        if (url.startsWith("/")) {
            openWorkbenchRoute(url);
            return;
        }
        Uri uri;
        try {
            uri = Uri.parse(url);
        } catch (Exception e) {
            return;
        }
        String scheme = uri != null ? uri.getScheme() : null;
        if ("http".equalsIgnoreCase(scheme)
                || "https".equalsIgnoreCase(scheme)
                || "mailto".equalsIgnoreCase(scheme)) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (Exception ignored) {
                Toast.makeText(this, "无法打开此链接", Toast.LENGTH_SHORT).show();
            }
        } else {
            Toast.makeText(this, "已拦截不安全的链接协议", Toast.LENGTH_SHORT).show();
        }
    }

    private void handleRegenerateMessage(Models.ChatMessage assistantMsg) {
        if (activeSessionId == null || activeSessionId.isEmpty() || stream.isStreaming(activeSessionId)) {
            return;
        }
        if (chatScreen == null) {
            return;
        }
        List<Models.ChatMessage> snap = chatScreen.getMessagesSnapshot();
        if (snap.isEmpty()) {
            return;
        }
        int targetIdx = snap.size() - 1;
        if (assistantMsg != null) {
            for (int i = snap.size() - 1; i >= 0; i--) {
                Models.ChatMessage m = snap.get(i);
                if ((assistantMsg.localKey != null && !assistantMsg.localKey.isEmpty() && assistantMsg.localKey.equals(m.localKey))
                        || (assistantMsg.id != null && !assistantMsg.id.isEmpty() && assistantMsg.id.equals(m.id))) {
                    targetIdx = i;
                    break;
                }
            }
        }
        Models.ChatMessage prevUser = null;
        for (int i = targetIdx; i >= 0; i--) {
            Models.ChatMessage m = snap.get(i);
            if ("user".equals(m.role)) {
                prevUser = m;
                break;
            }
        }
        if (prevUser == null) {
            return;
        }
        String text = prevUser.text == null ? "" : prevUser.text;
        List<Models.MediaAttachment> media = prevUser.media != null
                ? new ArrayList<Models.MediaAttachment>(prevUser.media)
                : new ArrayList<Models.MediaAttachment>();
        if (text.trim().isEmpty() && media.isEmpty()) {
            return;
        }
        handleSendMessage(text, media);
    }

    private void handleRetryUserMessage(Models.ChatMessage failedUserMsg) {
        if (failedUserMsg == null || activeSessionId == null || activeSessionId.isEmpty()) {
            return;
        }
        if (stream.isStreaming(activeSessionId)) {
            return;
        }
        stream.retryUserMessage(activeSessionId, failedUserMsg,
                store.getSelectedModelId(), store.getSelectedEffort());
    }

    private void handleSendMessage(final String text, final List<Models.MediaAttachment> attachments) {
        if (activeSessionId == null || activeSessionId.isEmpty()) {
            startFreshLocalSession();
        }
        final String targetSessionId = activeSessionId;
        final String modelId = store.getSelectedModelId();
        final String effort = store.getSelectedEffort();

        if (!knownServerSessionIds.contains(targetSessionId)) {
            String initialTitle = buildAutoSessionTitle(text);
            knownServerSessionIds.add(targetSessionId);

            Models.SessionMeta localMeta = new Models.SessionMeta();
            localMeta.id = targetSessionId;
            localMeta.title = initialTitle;
            localMeta.modelId = modelId;
            localMeta.updatedAt = System.currentTimeMillis();
            localMeta.lastAt = localMeta.updatedAt;
            sessions.add(0, localMeta);
            store.saveCachedSessions(sessions);
            if (drawer != null) {
                drawer.setData(sessions, projects, activeSessionId);
            }
            updateTopBarForCurrentState();

            api.createSession(targetSessionId, initialTitle, modelId, "", new ClarvyApiClient.Callback<Boolean>() {
                @Override
                public void onSuccess(Boolean ok) {
                    stream.sendMessage(targetSessionId, text, modelId, effort, attachments);
                }

                @Override
                public void onError(int statusCode, String code, String message) {
                    stream.sendMessage(targetSessionId, text, modelId, effort, attachments);
                }
            });
            return;
        }

        stream.sendMessage(targetSessionId, text, modelId, effort, attachments);
    }

    private String buildAutoSessionTitle(String text) {
        if (text == null || text.trim().isEmpty()) {
            return "新对话";
        }
        String singleLine = text.trim().replace('\n', ' ');
        return singleLine.length() > 28 ? singleLine.substring(0, 28) + "…" : singleLine;
    }

    private void removeSessionLocally(String sessionId) {
        knownServerSessionIds.remove(sessionId);
        for (int i = sessions.size() - 1; i >= 0; i--) {
            if (sessionId.equals(sessions.get(i).id)) {
                sessions.remove(i);
            }
        }
        store.saveCachedSessions(sessions);
        if (activeSessionId.equals(sessionId)) {
            if (!sessions.isEmpty()) {
                selectSession(sessions.get(0), true);
            } else {
                startFreshLocalSession();
            }
        }
        if (drawer != null) {
            drawer.setData(sessions, projects, activeSessionId);
        }
        updateTopBarForCurrentState();
    }

    private void openSystemFilePicker() {
        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.setType("*/*");
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        try {
            startActivityForResult(Intent.createChooser(intent, "选择附件"), REQ_PICK_FILE);
        } catch (Exception e) {
            Toast.makeText(this, "无法打开文件选择器", Toast.LENGTH_SHORT).show();
        }
    }

    private boolean handleWebViewFileChooser(ValueCallback<Uri[]> callback,
                                             WebChromeClient.FileChooserParams params) {
        if (pendingWebFileCallback != null) {
            try {
                pendingWebFileCallback.onReceiveValue(null);
            } catch (Exception ignored) {
            }
            pendingWebFileCallback = null;
        }
        if (callback == null) {
            return false;
        }
        pendingWebFileCallback = callback;
        Intent intent = null;
        if (params != null && Build.VERSION.SDK_INT >= 21) {
            try {
                intent = params.createIntent();
            } catch (Exception ignored) {
                intent = null;
            }
        }
        if (intent == null) {
            intent = new Intent(Intent.ACTION_GET_CONTENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
        }
        if (params != null && Build.VERSION.SDK_INT >= 21
                && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        try {
            startActivityForResult(intent, REQ_WEBVIEW_FILE_CHOOSER);
            return true;
        } catch (Exception firstErr) {
            try {
                Intent fallback = new Intent(Intent.ACTION_GET_CONTENT);
                fallback.addCategory(Intent.CATEGORY_OPENABLE);
                fallback.setType("*/*");
                if (params != null && Build.VERSION.SDK_INT >= 21
                        && params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                    fallback.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                }
                startActivityForResult(Intent.createChooser(fallback, "选择文件"), REQ_WEBVIEW_FILE_CHOOSER);
                return true;
            } catch (Exception secondErr) {
                cancelPendingWebFileChooser();
                Toast.makeText(this, "无法打开文件选择器", Toast.LENGTH_SHORT).show();
                return false;
            }
        }
    }

    private void cancelPendingWebFileChooser() {
        if (pendingWebFileCallback != null) {
            ValueCallback<Uri[]> cb = pendingWebFileCallback;
            pendingWebFileCallback = null;
            try {
                cb.onReceiveValue(null);
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_WEBVIEW_FILE_CHOOSER) {
            ValueCallback<Uri[]> cb = pendingWebFileCallback;
            pendingWebFileCallback = null;
            if (cb != null) {
                Uri[] results = null;
                if (resultCode == RESULT_OK && data != null) {
                    ClipData clip = data.getClipData();
                    if (clip != null && clip.getItemCount() > 0) {
                        List<Uri> uris = new ArrayList<Uri>(clip.getItemCount());
                        for (int i = 0; i < clip.getItemCount(); i++) {
                            Uri u = clip.getItemAt(i).getUri();
                            if (u != null) {
                                uris.add(u);
                            }
                        }
                        if (!uris.isEmpty()) {
                            results = uris.toArray(new Uri[uris.size()]);
                        }
                    } else if (data.getData() != null) {
                        results = new Uri[] { data.getData() };
                    } else if (Build.VERSION.SDK_INT >= 21) {
                        results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
                    }
                }
                try {
                    cb.onReceiveValue(results);
                } catch (Exception ignored) {
                }
            }
            return;
        }
        if (requestCode == REQ_PICK_FILE && resultCode == RESULT_OK && data != null) {
            final Uri uri = data.getData();
            if (uri != null) {
                uploadPickedFile(uri);
            }
        }
    }

    private void uploadPickedFile(final Uri uri) {
        Toast.makeText(this, "正在上传附件…", Toast.LENGTH_SHORT).show();
        new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    ContentResolver cr = getContentResolver();
                    final String filename = resolveDisplayName(cr, uri);
                    String mime = cr.getType(uri);
                    if (mime == null || mime.trim().isEmpty()) {
                        mime = "application/octet-stream";
                    }
                    final byte[] bytes = readUriBytesJava8(cr, uri, MAX_UPLOAD_BYTES);
                    if (bytes == null) {
                        mainHandler.post(new Runnable() {
                            @Override
                            public void run() {
                                Toast.makeText(MainActivity.this, "文件超过 20MB 限制或无法读取", Toast.LENGTH_SHORT).show();
                            }
                        });
                        return;
                    }
                    final String finalMime = mime;
                    api.uploadFile(filename, finalMime, bytes, new ClarvyApiClient.Callback<Models.MediaAttachment>() {
                        @Override
                        public void onSuccess(Models.MediaAttachment att) {
                            if (att != null && chatScreen != null) {
                                if (att.filename == null || att.filename.isEmpty()) {
                                    att.filename = filename;
                                }
                                chatScreen.addAttachment(att);
                                Toast.makeText(MainActivity.this, "已添加附件：" + att.filename, Toast.LENGTH_SHORT).show();
                            }
                        }

                        @Override
                        public void onError(int statusCode, String code, String message) {
                            Toast.makeText(MainActivity.this,
                                    "附件上传失败：" + HumanCopy.friendlyError(statusCode, code, message),
                                    Toast.LENGTH_LONG).show();
                        }
                    });
                } catch (final Exception e) {
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            Toast.makeText(MainActivity.this, "读取附件失败", Toast.LENGTH_SHORT).show();
                        }
                    });
                }
            }
        }).start();
    }

    private String resolveDisplayName(ContentResolver cr, Uri uri) {
        Cursor cursor = null;
        try {
            cursor = cr.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null);
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String name = cursor.getString(idx);
                    if (name != null && !name.trim().isEmpty()) {
                        return name.trim();
                    }
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (cursor != null) {
                cursor.close();
            }
        }
        String last = uri.getLastPathSegment();
        return (last != null && !last.trim().isEmpty()) ? last.trim() : "attachment.bin";
    }

    /**
     * Java 8 & API 24 safe stream reader (never uses InputStream.readAllBytes).
     */
    private byte[] readUriBytesJava8(ContentResolver cr, Uri uri, int maxBytes) throws Exception {
        InputStream in = cr.openInputStream(uri);
        if (in == null) {
            return null;
        }
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            int read;
            while ((read = in.read(buf)) != -1) {
                total += read;
                if (total > maxBytes) {
                    return null;
                }
                out.write(buf, 0, read);
            }
            return out.toByteArray();
        } finally {
            try {
                in.close();
            } catch (Exception ignored) {
            }
        }
    }

    private void handleLoggedOut() {
        sessionLoadSeq++;
        sessionSearchSeq++;
        cancelPendingWebFileChooser();
        stream.disconnect();
        store.clearAuth();
        try {
            CookieManager cm = CookieManager.getInstance();
            cm.removeAllCookies(null);
            cm.flush();
        } catch (Exception ignored) {
        }
        if (authImageLoader != null) {
            authImageLoader.clearCache();
        }
        sessions.clear();
        projects.clear();
        knownServerSessionIds.clear();
        sessionsNextCursor = 0L;
        sessionsHasMore = false;
        sessionsLoadingMore = false;
        activeSessionId = "";
        pendingApprovalCount = 0;
        showLoginView();
    }

    private void teardownWorkspaceViews() {
        cancelPendingWebFileChooser();
        if (drawer != null) {
            drawer.destroy();
            drawer = null;
        }
        if (workbenchScreen != null) {
            workbenchScreen.destroyWebView();
            workbenchScreen = null;
        }
        chatScreen = null;
        tasksScreen = null;
        settingsScreen = null;
        workspaceRoot = null;
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (store != null && chatScreen != null && activeSessionId != null && !activeSessionId.isEmpty()) {
            List<Models.ChatMessage> snap = chatScreen.getMessagesSnapshot();
            if (!snap.isEmpty()) {
                store.saveCachedMessagesAsync(activeSessionId, snap, true);
            }
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (drawer != null && drawer.isOpen()) {
            drawer.close();
            return;
        }
        if (activeTab == TAB_WORKBENCH && workbenchScreen != null && workbenchScreen.handleBack()) {
            return;
        }
        if (workspaceRoot != null && activeTab != TAB_CHAT) {
            switchTab(TAB_CHAT);
            return;
        }
        if (workspaceRoot != null && activeTab == TAB_CHAT) {
            if (keyboardVisible && chatScreen != null) {
                chatScreen.hideKeyboard();
                return;
            }
            long now = System.currentTimeMillis();
            if (now - lastBackPressMs > 2000L) {
                lastBackPressMs = now;
                Toast.makeText(this, "再按一次退出从简", Toast.LENGTH_SHORT).show();
                return;
            }
        }
        super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        unregisterNetworkCallbackSafe();
        cancelPendingWebFileChooser();
        if (stream != null) {
            stream.disconnect();
        }
        teardownWorkspaceViews();
        if (api != null) {
            api.shutdown();
        }
        super.onDestroy();
    }

    private interface ImeProgressCallback {
        void onImeProgress(int top, int navBottom, int imeBottom);
    }

    private static final class Api30InsetsHelper {
        static int[] extractInsets(WindowInsets insets) {
            Insets status = insets.getInsets(WindowInsets.Type.statusBars());
            Insets cutout = insets.getInsets(WindowInsets.Type.displayCutout());
            Insets nav = insets.getInsets(WindowInsets.Type.navigationBars());
            Insets ime = insets.getInsets(WindowInsets.Type.ime());
            int top = Math.max(status.top, cutout.top);
            return new int[] { top, nav.bottom, ime.bottom };
        }

        static WindowInsets consumed() {
            return WindowInsets.CONSUMED;
        }

        static void installImeAnimationCallback(View target, final ImeProgressCallback callback) {
            target.setWindowInsetsAnimationCallback(new WindowInsetsAnimation.Callback(
                    WindowInsetsAnimation.Callback.DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
                @Override
                public WindowInsets onProgress(WindowInsets insets, List<WindowInsetsAnimation> runningAnimations) {
                    int[] vals = extractInsets(insets);
                    callback.onImeProgress(vals[0], vals[1], vals[2]);
                    return insets;
                }
            });
        }
    }
}
