package com.clarvy.android.ui;

import android.app.Dialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Outline;
import android.graphics.PorterDuff;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.text.Editable;
import android.text.Layout;
import android.text.Spannable;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.TextPaint;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.text.method.ArrowKeyMovementMethod;
import android.text.style.BackgroundColorSpan;
import android.text.style.ClickableSpan;
import android.text.style.RelativeSizeSpan;
import android.text.style.StrikethroughSpan;
import android.text.style.StyleSpan;
import android.text.style.TypefaceSpan;
import android.util.DisplayMetrics;
import android.util.LruCache;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.view.ViewOutlineProvider;
import android.view.ViewTreeObserver;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.MediaController;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.TableLayout;
import android.widget.TableRow;
import android.widget.TextView;
import android.widget.Toast;
import android.widget.VideoView;

import com.clarvy.android.R;
import com.clarvy.android.model.HumanCopy;
import com.clarvy.android.model.Models;
import com.clarvy.android.model.TurnPresentation;
import com.clarvy.android.net.AuthImageLoader;
import com.clarvy.android.net.ChatStreamController;
import com.clarvy.android.net.MarkdownParser;
import com.clarvy.android.storage.ClarvyShareProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;

/**
 * Core streaming chat experience for Clarvy (从简).
 * Features:
 * - 60fps in-place streaming updates via updateStreamingMessage() (zero removeAllViews() churn)
 * - LruCache(120) for MarkdownParser.ParsedAssistant results (zero history re-parsing)
 * - Full HumanCopy de-engineering for tools, stages, permissions, and quick cards
 * - Downward scroll auto-dismisses soft keyboard, 160ms FAB animation, 240ms BottomSheet slide-in
 * - RippleDrawable + haptic feedback on all interactive surfaces
 */
public final class ChatScreen extends FrameLayout {

    public interface MediaSignCallback {
        void onSigned(String signedUrl);
        void onFailed();
    }

    public interface Host {
        void onSendMessage(String text, List<Models.MediaAttachment> attachments);
        void onStopGeneration();
        void onRequestTakePhoto();
        void onRequestPickImage();
        void onRequestPickFile();
        void onModelEffortChanged(String modelId, String effort);
        void onRespondPermission(String requestId, boolean allow, String message, Map<String, String> answers);
        void onOpenUrl(String url);
        void onSignMediaUrl(String path, MediaSignCallback cb);
        default void onInvalidateSignedMediaUrl(String path) {
        }
        void onOpenOrDownloadMedia(Models.MediaAttachment att, String resolvedUrl);
        void onRegenerateMessage(Models.ChatMessage assistantMsg);
        void onContinueFromRestart(Models.ChatMessage assistantMsg);
        void onRetryUserMessage(Models.ChatMessage failedUserMsg);
        void onOpenInWorkbench(String path, String title);
        default void onOpenBrowserHandoff(String url, String title) {
            onOpenUrl(url);
        }
    }

    private static final class InlineParseResult {
        final CharSequence text;
        final boolean hasLinks;

        InlineParseResult(CharSequence text, boolean hasLinks) {
            this.text = text;
            this.hasLinks = hasLinks;
        }
    }

    private static final class StreamingSanitizeResult {
        final String text;
        final boolean generatingInteractive;

        StreamingSanitizeResult(String text, boolean generatingInteractive) {
            this.text = text;
            this.generatingInteractive = generatingInteractive;
        }
    }

    /**
     * Custom MovementMethod extending ArrowKeyMovementMethod so paragraphs containing links
     * support BOTH single-tap link navigation AND long-press text selection/copying.
     */
    private static final class LinkTouchMovementMethod extends ArrowKeyMovementMethod {
        private static LinkTouchMovementMethod instance;
        private WeakReference<ClickableSpan> pendingSpanRef;
        private float downX;
        private float downY;

        static LinkTouchMovementMethod shared() {
            if (instance == null) {
                instance = new LinkTouchMovementMethod();
            }
            return instance;
        }

        private ClickableSpan findHitSpan(TextView widget, Spannable buffer, MotionEvent event) {
            Layout layout = widget.getLayout();
            if (layout == null) {
                return null;
            }
            int x = (int) event.getX() - widget.getTotalPaddingLeft() + widget.getScrollX();
            int y = (int) event.getY() - widget.getTotalPaddingTop() + widget.getScrollY();
            if (y < 0 || y > layout.getHeight()) {
                return null;
            }
            int line = layout.getLineForVertical(y);
            if (x < layout.getLineLeft(line) || x > layout.getLineRight(line)) {
                return null;
            }
            int off = layout.getOffsetForHorizontal(line, x);
            ClickableSpan[] links = buffer.getSpans(off, off, ClickableSpan.class);
            if (links != null && links.length > 0) {
                return links[0];
            }
            return null;
        }

        @Override
        public boolean onTouchEvent(TextView widget, Spannable buffer, MotionEvent event) {
            int action = event.getActionMasked();
            if (action == MotionEvent.ACTION_DOWN) {
                downX = event.getX();
                downY = event.getY();
                ClickableSpan hit = findHitSpan(widget, buffer, event);
                pendingSpanRef = hit != null ? new WeakReference<ClickableSpan>(hit) : null;
                return super.onTouchEvent(widget, buffer, event);
            }
            if (action == MotionEvent.ACTION_UP) {
                ClickableSpan hit = pendingSpanRef != null ? pendingSpanRef.get() : null;
                pendingSpanRef = null;
                if (hit != null && !widget.hasSelection()) {
                    int slop = ViewConfiguration.get(widget.getContext()).getScaledTouchSlop();
                    float dx = Math.abs(event.getX() - downX);
                    float dy = Math.abs(event.getY() - downY);
                    if (dx <= slop && dy <= slop) {
                        ClickableSpan upHit = findHitSpan(widget, buffer, event);
                        if (upHit == hit) {
                            hit.onClick(widget);
                            return true;
                        }
                    }
                }
                return super.onTouchEvent(widget, buffer, event);
            }
            if (action == MotionEvent.ACTION_CANCEL) {
                pendingSpanRef = null;
            }
            return super.onTouchEvent(widget, buffer, event);
        }
    }

    private static final class SignedMediaEntry {
        final String signedUrl;
        final long expiresAtMs;

        SignedMediaEntry(String signedUrl, long expiresAtMs) {
            this.signedUrl = signedUrl;
            this.expiresAtMs = expiresAtMs;
        }
    }

    private static final String[] SPECIAL_FENCE_KEYWORDS = new String[] {
            "options", "next", "openui", "ui"
    };

    private static final class MessageHolder {
        final String key;
        final LinearLayout container;
        String fingerprint = "";
        String structuralFingerprint = "";
        boolean isStreamingLayout = false;
        Models.ChatMessage boundMsg;

        // Live streaming subview references for zero-recreate updates
        LinearLayout thinkingCard;
        ImageView thinkingSparkIv;
        TextView thinkingTitleTv;
        ImageView thinkingChevIv;
        LinearLayout thinkingBodyWrap;
        TextView thinkingBodyTv;
        TextView thinkingPreviewTv;
        String lastThinkingRendered = "";
        LinearLayout toolsContainer;
        LinearLayout proseContainer;
        LinearLayout streamingBlocksContainer;
        String lastCommittedText = "";
        TextView streamingPlaceholderTv;
        TextView streamingTailTv;
        TextView streamingInteractiveHintTv;

        MessageHolder(String key, LinearLayout container) {
            this.key = key;
            this.container = container;
        }

        void clearStreamingRefs() {
            isStreamingLayout = false;
            structuralFingerprint = "";
            thinkingCard = null;
            thinkingSparkIv = null;
            thinkingTitleTv = null;
            thinkingChevIv = null;
            thinkingBodyWrap = null;
            thinkingBodyTv = null;
            thinkingPreviewTv = null;
            lastThinkingRendered = "";
            toolsContainer = null;
            proseContainer = null;
            streamingBlocksContainer = null;
            lastCommittedText = "";
            streamingPlaceholderTv = null;
            streamingTailTv = null;
            streamingInteractiveHintTv = null;
        }
    }

    private static final int MESSAGE_WINDOW_STEP = 40;
    private int visibleTailLimit = MESSAGE_WINDOW_STEP;

    private final Host host;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService mediaExportExecutor = Executors.newSingleThreadExecutor(new ThreadFactory() {
        @Override
        public Thread newThread(Runnable r) {
            Thread t = new Thread(r, "clarvy-media-export");
            t.setDaemon(true);
            return t;
        }
    });
    private final LruCache<String, MarkdownParser.ParsedAssistant> parsedCache =
            new LruCache<String, MarkdownParser.ParsedAssistant>(120);
    private final LruCache<String, SignedMediaEntry> signedMediaCache =
            new LruCache<String, SignedMediaEntry>(120);
    private boolean scrollBottomPending = false;
    private boolean pendingScrollSmooth = false;
    private final Runnable scrollBottomRunnable = new Runnable() {
        @Override
        public void run() {
            scrollBottomPending = false;
            boolean smooth = pendingScrollSmooth;
            pendingScrollSmooth = false;
            if (feedScroll == null) {
                return;
            }
            View child = feedScroll.getChildAt(0);
            if (child == null) {
                return;
            }
            int target = Math.max(0, child.getBottom() - feedScroll.getHeight());
            if (smooth) {
                feedScroll.smoothScrollTo(0, target);
            } else {
                feedScroll.scrollTo(0, target);
            }
        }
    };

    public void clearTransientCaches() {
        parsedCache.evictAll();
        signedMediaCache.evictAll();
        approvalUiDecisions.clear();
    }

    public void releaseActiveMediaPlayers() {
        if (activeAudioProgressRunnable != null) {
            mainHandler.removeCallbacks(activeAudioProgressRunnable);
            activeAudioProgressRunnable = null;
        }
        if (activeAudioPlayer != null) {
            try {
                if (activeAudioPlayer.isPlaying()) {
                    activeAudioPlayer.stop();
                }
            } catch (Exception ignored) {
            }
            try {
                activeAudioPlayer.reset();
            } catch (Exception ignored) {
            }
            try {
                activeAudioPlayer.release();
            } catch (Exception ignored) {
            }
            activeAudioPlayer = null;
        }
        activeAudioKey = "";
        if (activeAudioUiReset != null) {
            Runnable r = activeAudioUiReset;
            activeAudioUiReset = null;
            try {
                r.run();
            } catch (Exception ignored) {
            }
        }
        if (activeVideoView != null) {
            try {
                activeVideoView.stopPlayback();
            } catch (Exception ignored) {
            }
            activeVideoView = null;
        }
        if (activeVideoDialog != null) {
            Dialog d = activeVideoDialog;
            activeVideoDialog = null;
            try {
                if (d.isShowing()) {
                    d.dismiss();
                }
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    protected void onDetachedFromWindow() {
        releaseActiveMediaPlayers();
        super.onDetachedFromWindow();
    }

    public void shutdown() {
        releaseActiveMediaPlayers();
        mainHandler.removeCallbacksAndMessages(null);
        clearTransientCaches();
        mediaExportExecutor.shutdownNow();
    }
    private final Map<String, Map<String, Set<String>>> pendingMultiPermissionAnswers =
            new HashMap<String, Map<String, Set<String>>>();
    private final Map<String, Map<String, String>> pendingOtherPermissionAnswers =
            new HashMap<String, Map<String, String>>();
    private final Set<String> expandedCodeBlockKeys = new HashSet<String>();
    private final Set<String> wrappedCodeBlockKeys = new HashSet<String>();
    private final Map<String, String> approvalUiDecisions = new HashMap<String, String>();
    private MediaPlayer activeAudioPlayer = null;
    private String activeAudioKey = "";
    private Runnable activeAudioProgressRunnable = null;
    private Runnable activeAudioUiReset = null;
    private Dialog activeVideoDialog = null;
    private VideoView activeVideoView = null;

    private ThemePalette palette;
    private AuthImageLoader imageLoader;

    // Layout structure
    private LinearLayout rootColumn;
    private FrameLayout feedArea;
    private ScrollView feedScroll;
    private LinearLayout feedContent;
    private LinearLayout feedColumn;
    private LinearLayout emptyStateContainer;
    private TextView loadEarlierBtn;
    private LinearLayout messageListContainer;
    private FrameLayout scrollBottomBtn;
    private ImageView scrollBottomIcon;
    private View scrollBottomOrb;

    // Status & Next Suggestion strips + centered 768dp composer zone
    private LinearLayout composerZone;
    private LinearLayout stageBanner;
    private ProgressBar stageSpinner;
    private TextView stageText;
    private HorizontalScrollView nextChipsScroll;
    private LinearLayout nextChipsRow;

    // Floating 22dp Composer Dock + Recessed Tray
    private LinearLayout composerTray;
    private LinearLayout composerCard;
    private HorizontalScrollView attachPreviewScroll;
    private LinearLayout attachPreviewRow;
    private EditText composerInput;
    private FrameLayout attachBtn;
    private ImageView attachIcon;
    private LinearLayout deepThinkBtn;
    private ImageView deepThinkIcon;
    private TextView deepThinkText;
    private FrameLayout sendStopBtn;
    private ImageView sendStopIcon;

    // Data state
    private final List<Models.ChatMessage> currentMessages = new ArrayList<Models.ChatMessage>();
    private final List<Models.ModelInfo> availableModels = new ArrayList<Models.ModelInfo>();
    private final List<Models.MediaAttachment> pendingAttachments = new ArrayList<Models.MediaAttachment>();
    private final Map<String, MessageHolder> holdersByKey = new HashMap<String, MessageHolder>();
    private final List<String> renderedKeys = new ArrayList<String>();

    // Interactive UI state maps
    private final Map<String, Boolean> thinkingExpandedOverrides = new HashMap<String, Boolean>();
    private final Set<String> expandedToolKeys = new HashSet<String>();
    private final Map<String, Set<String>> multiOptionSelections = new HashMap<String, Set<String>>();
    private final Set<String> submittedOptionCardKeys = new HashSet<String>();
    private final Map<String, Map<String, String>> pendingPermissionAnswers = new HashMap<String, Map<String, String>>();

    private boolean isStreaming = false;
    private boolean userNearBottom = true;
    private boolean scrollBottomVisible = false;
    private int topInset = 0;
    private int bottomNavInset = 0;
    private String activeSessionId = "";
    private String selectedModelId = "";
    private String selectedEffort = "";
    private String currentStageDetail = "";

    public ChatScreen(Context ctx, ThemePalette palette, Host host) {
        super(ctx);
        this.palette = palette;
        this.host = host;

        buildUi(ctx);
        applyReadingColumnLayout();
        applyTheme(palette);
        updateSendButtonState();
        updateDeepThinkButtonStyle();
    }

    public void setActiveSessionId(String sessionId) {
        this.activeSessionId = sessionId == null ? "" : sessionId.trim();
    }

    public void setTopInset(int topInset) {
        this.topInset = Math.max(0, topInset);
    }

    public void setBottomNavInset(int navBottom) {
        this.bottomNavInset = Math.max(0, navBottom);
        if (rootColumn != null) {
            rootColumn.setPadding(0, 0, 0, this.bottomNavInset);
        }
    }

    public void onViewportChanged() {
        applyReadingColumnLayout();
        if (!currentMessages.isEmpty()) {
            for (MessageHolder h : holdersByKey.values()) {
                h.fingerprint = "";
                h.clearStreamingRefs();
            }
            renderMessages(false);
        }
    }

    private int getReadingColumnWidthPx() {
        DisplayMetrics dm = getContext().getResources().getDisplayMetrics();
        return HumanCopy.computeReadingColumnWidthPx(dm.widthPixels, dm.density);
    }

    private void applyReadingColumnLayout() {
        DisplayMetrics dm = getContext().getResources().getDisplayMetrics();
        int colW = HumanCopy.computeReadingColumnWidthPx(dm.widthPixels, dm.density);
        boolean constrained = colW > 0 && colW < dm.widthPixels;
        int targetW = constrained ? colW : LayoutParams.MATCH_PARENT;
        if (feedColumn != null) {
            ViewGroup.LayoutParams lp = feedColumn.getLayoutParams();
            if (lp instanceof LinearLayout.LayoutParams) {
                LinearLayout.LayoutParams llp = (LinearLayout.LayoutParams) lp;
                if (llp.width != targetW) {
                    llp.width = targetW;
                    llp.gravity = Gravity.CENTER_HORIZONTAL;
                    feedColumn.setLayoutParams(llp);
                }
            }
        }
        if (composerZone != null) {
            ViewGroup.LayoutParams lp = composerZone.getLayoutParams();
            if (lp instanceof LinearLayout.LayoutParams) {
                LinearLayout.LayoutParams llp = (LinearLayout.LayoutParams) lp;
                if (llp.width != targetW) {
                    llp.width = targetW;
                    llp.gravity = Gravity.CENTER_HORIZONTAL;
                    composerZone.setLayoutParams(llp);
                }
            }
        }
    }

    public void setImageLoader(AuthImageLoader loader) {
        this.imageLoader = loader;
        if (loader != null && !currentMessages.isEmpty()) {
            boolean hasMedia = false;
            for (MessageHolder h : holdersByKey.values()) {
                if (h.boundMsg != null && h.boundMsg.media != null && !h.boundMsg.media.isEmpty()) {
                    h.fingerprint = "";
                    hasMedia = true;
                }
            }
            if (hasMedia) {
                renderMessages(false);
            }
        }
        if (loader != null && !pendingAttachments.isEmpty()) {
            renderAttachmentsPreview();
        }
    }

    public void hideKeyboard() {
        if (composerInput == null) {
            return;
        }
        InputMethodManager imm = (InputMethodManager) getContext().getSystemService(Context.INPUT_METHOD_SERVICE);
        if (imm != null) {
            imm.hideSoftInputFromWindow(composerInput.getWindowToken(), 0);
        }
        composerInput.clearFocus();
    }

    public List<Models.ChatMessage> getMessagesSnapshot() {
        List<Models.ChatMessage> snap = new ArrayList<Models.ChatMessage>(currentMessages.size());
        for (int i = 0; i < currentMessages.size(); i++) {
            Models.ChatMessage src = currentMessages.get(i);
            Models.ChatMessage copy = new Models.ChatMessage();
            copy.id = src.id;
            copy.localKey = src.localKey;
            copy.clientMessageId = src.clientMessageId;
            copy.role = src.role;
            copy.text = src.text;
            copy.thinkingText = src.thinkingText;
            copy.status = src.status;
            copy.errorCode = src.errorCode;
            copy.dispatchOutcome = src.dispatchOutcome;
            copy.errorTitle = src.errorTitle;
            copy.errorMessage = src.errorMessage;
            copy.nextSuggestion = src.nextSuggestion;
            copy.ts = src.ts;
            copy.thinkingDurationMs = src.thinkingDurationMs;
            copy.thinkingExpanded = src.thinkingExpanded;
            copy.streaming = src.streaming;
            copy.permission = src.permission;
            if (src.media != null) {
                copy.media = new ArrayList<Models.MediaAttachment>(src.media);
            }
            if (src.tools != null) {
                copy.tools = new ArrayList<Models.ToolItem>(src.tools);
            }
            if (src.optionGroups != null) {
                copy.optionGroups = new ArrayList<Models.OptionGroup>(src.optionGroups);
            }
            snap.add(copy);
        }
        return snap;
    }

    private void buildUi(Context ctx) {
        int dp8 = ThemePalette.dp(ctx, 8);
        int dp12 = ThemePalette.dp(ctx, 12);
        int dp16 = ThemePalette.dp(ctx, 16);
        final int touchSlop = ViewConfiguration.get(ctx).getScaledTouchSlop();

        rootColumn = new LinearLayout(ctx);
        rootColumn.setOrientation(LinearLayout.VERTICAL);
        addView(rootColumn, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        // 1. Feed Area (ScrollView + scroll-to-bottom FAB)
        feedArea = new FrameLayout(ctx);
        rootColumn.addView(feedArea, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, 0, 1f));

        feedScroll = new ScrollView(ctx);
        feedScroll.setFillViewport(true);
        feedScroll.setClipToPadding(false);
        feedScroll.setVerticalScrollBarEnabled(false);
        if (Build.VERSION.SDK_INT >= 23) {
            feedScroll.setOnScrollChangeListener(new View.OnScrollChangeListener() {
                @Override
                public void onScrollChange(View v, int scrollX, int scrollY, int oldScrollX, int oldScrollY) {
                    checkScrollNearBottom();
                }
            });
        }
        // Auto-hide IME when user drags feed downward
        feedScroll.setOnTouchListener(new OnTouchListener() {
            private float downY = 0f;
            private boolean dismissedInGesture = false;

            @Override
            public boolean onTouch(View v, MotionEvent event) {
                int action = event.getActionMasked();
                if (action == MotionEvent.ACTION_DOWN) {
                    downY = event.getY();
                    dismissedInGesture = false;
                } else if (action == MotionEvent.ACTION_MOVE && !dismissedInGesture) {
                    if (event.getY() - downY > touchSlop && composerInput != null && composerInput.hasFocus()) {
                        dismissedInGesture = true;
                        hideKeyboard();
                    }
                }
                return false;
            }
        });
        feedArea.addView(feedScroll, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        feedContent = new LinearLayout(ctx);
        feedContent.setOrientation(LinearLayout.VERTICAL);
        feedContent.setGravity(Gravity.CENTER_HORIZONTAL);
        feedScroll.addView(feedContent, new ScrollView.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        feedColumn = new LinearLayout(ctx);
        feedColumn.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams fcLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        fcLp.gravity = Gravity.CENTER_HORIZONTAL;
        feedContent.addView(feedColumn, fcLp);

        // Empty State Welcome Container
        emptyStateContainer = new LinearLayout(ctx);
        emptyStateContainer.setOrientation(LinearLayout.VERTICAL);
        emptyStateContainer.setGravity(Gravity.CENTER_HORIZONTAL);
        emptyStateContainer.setPadding(dp16, ThemePalette.dp(ctx, 36), dp16, ThemePalette.dp(ctx, 24));
        feedColumn.addView(emptyStateContainer, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Load Earlier Messages Pill (visible only for long conversations > visibleTailLimit)
        loadEarlierBtn = new TextView(ctx);
        loadEarlierBtn.setVisibility(GONE);
        loadEarlierBtn.setGravity(Gravity.CENTER);
        loadEarlierBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        loadEarlierBtn.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        loadEarlierBtn.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 7),
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 7));
        loadEarlierBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                final View scrollChild = feedScroll != null ? feedScroll.getChildAt(0) : null;
                final int oldContentH = scrollChild != null ? scrollChild.getHeight() : 0;
                final int oldScrollY = feedScroll != null ? feedScroll.getScrollY() : 0;
                visibleTailLimit += MESSAGE_WINDOW_STEP;
                renderMessages(false);
                if (feedScroll != null && scrollChild != null && oldContentH > 0) {
                    final ViewTreeObserver vto = feedScroll.getViewTreeObserver();
                    if (vto != null && vto.isAlive()) {
                        vto.addOnPreDrawListener(new ViewTreeObserver.OnPreDrawListener() {
                            @Override
                            public boolean onPreDraw() {
                                ViewTreeObserver curVto = feedScroll.getViewTreeObserver();
                                if (curVto != null && curVto.isAlive()) {
                                    curVto.removeOnPreDrawListener(this);
                                }
                                int newContentH = scrollChild.getHeight();
                                int deltaH = newContentH - oldContentH;
                                if (deltaH > 0) {
                                    feedScroll.scrollTo(0, oldScrollY + deltaH);
                                }
                                return true;
                            }
                        });
                    }
                }
            }
        });
        LinearLayout.LayoutParams leLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        leLp.gravity = Gravity.CENTER_HORIZONTAL;
        leLp.topMargin = dp12;
        feedColumn.addView(loadEarlierBtn, leLp);

        // Message List Container
        messageListContainer = new LinearLayout(ctx);
        messageListContainer.setOrientation(LinearLayout.VERTICAL);
        messageListContainer.setPadding(dp16, dp12, dp16, ThemePalette.dp(ctx, 20));
        messageListContainer.setVisibility(GONE);
        feedColumn.addView(messageListContainer, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Centered .oc-surface-glass Scroll-to-Bottom Button (40dp circle + ChevronDown + subtle .oc-manus-orb)
        scrollBottomBtn = new FrameLayout(ctx);
        scrollBottomBtn.setVisibility(GONE);
        scrollBottomBtn.setAlpha(0f);
        scrollBottomBtn.setScaleX(0.85f);
        scrollBottomBtn.setScaleY(0.85f);
        scrollBottomBtn.setClickable(true);
        scrollBottomBtn.setContentDescription("回到底部");
        if (Build.VERSION.SDK_INT >= 21) {
            scrollBottomBtn.setElevation(ThemePalette.dp(ctx, 4));
        }
        scrollBottomBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                userNearBottom = true;
                scrollToBottom(true);
                setScrollBottomVisible(false);
            }
        });
        FrameLayout.LayoutParams fabLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 40), ThemePalette.dp(ctx, 40));
        fabLp.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
        fabLp.bottomMargin = dp12;
        feedArea.addView(scrollBottomBtn, fabLp);

        scrollBottomIcon = new ImageView(ctx);
        scrollBottomIcon.setImageResource(R.drawable.ic_chevron_down);
        FrameLayout.LayoutParams fabIconLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18));
        fabIconLp.gravity = Gravity.CENTER;
        scrollBottomBtn.addView(scrollBottomIcon, fabIconLp);

        scrollBottomOrb = new View(ctx);
        scrollBottomOrb.setVisibility(GONE);
        FrameLayout.LayoutParams orbLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 7));
        orbLp.gravity = Gravity.TOP | Gravity.END;
        orbLp.topMargin = ThemePalette.dp(ctx, 6);
        orbLp.rightMargin = ThemePalette.dp(ctx, 6);
        scrollBottomBtn.addView(scrollBottomOrb, orbLp);

        // Centered Composer Zone (maxWidth = 768dp on viewports >= 600dp)
        composerZone = new LinearLayout(ctx);
        composerZone.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams czLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        czLp.gravity = Gravity.CENTER_HORIZONTAL;
        rootColumn.addView(composerZone, czLp);

        // 2. Stage Status Banner
        stageBanner = new LinearLayout(ctx);
        stageBanner.setOrientation(LinearLayout.HORIZONTAL);
        stageBanner.setGravity(Gravity.CENTER_VERTICAL);
        stageBanner.setVisibility(GONE);
        stageBanner.setPadding(dp12, ThemePalette.dp(ctx, 6), dp12, ThemePalette.dp(ctx, 6));
        LinearLayout.LayoutParams stageLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        stageLp.gravity = Gravity.CENTER_HORIZONTAL;
        stageLp.bottomMargin = ThemePalette.dp(ctx, 6);
        composerZone.addView(stageBanner, stageLp);

        stageSpinner = new ProgressBar(ctx, null, android.R.attr.progressBarStyleSmall);
        ThemePalette.tintProgress(stageSpinner, palette.accent);
        LinearLayout.LayoutParams spLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14));
        spLp.rightMargin = ThemePalette.dp(ctx, 6);
        stageBanner.addView(stageSpinner, spLp);

        stageText = new TextView(ctx);
        stageText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        stageBanner.addView(stageText);

        // 3. Next Suggestion Chips Strip
        nextChipsScroll = new HorizontalScrollView(ctx);
        nextChipsScroll.setHorizontalScrollBarEnabled(false);
        nextChipsScroll.setVisibility(GONE);
        nextChipsScroll.setPadding(dp12, 0, dp12, 0);
        nextChipsScroll.setClipToPadding(false);
        LinearLayout.LayoutParams ncsLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        ncsLp.bottomMargin = dp8;
        composerZone.addView(nextChipsScroll, ncsLp);

        nextChipsRow = new LinearLayout(ctx);
        nextChipsRow.setOrientation(LinearLayout.HORIZONTAL);
        nextChipsScroll.addView(nextChipsRow);

        // 4. Recessed .oc-composer-tray + 22dp Floating .oc-composer-dock
        composerTray = new LinearLayout(ctx);
        composerTray.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams trayLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        trayLp.leftMargin = dp12;
        trayLp.rightMargin = dp12;
        trayLp.bottomMargin = dp8;
        composerZone.addView(composerTray, trayLp);

        // Pending Attachments Preview Row (sits inside recessed tray above floating dock)
        attachPreviewScroll = new HorizontalScrollView(ctx);
        attachPreviewScroll.setHorizontalScrollBarEnabled(false);
        attachPreviewScroll.setVisibility(GONE);
        attachPreviewScroll.setPadding(ThemePalette.dp(ctx, 6), ThemePalette.dp(ctx, 6),
                ThemePalette.dp(ctx, 6), ThemePalette.dp(ctx, 4));
        attachPreviewScroll.setClipToPadding(false);
        composerTray.addView(attachPreviewScroll, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        attachPreviewRow = new LinearLayout(ctx);
        attachPreviewRow.setOrientation(LinearLayout.HORIZONTAL);
        attachPreviewScroll.addView(attachPreviewRow);

        composerCard = new LinearLayout(ctx);
        composerCard.setOrientation(LinearLayout.VERTICAL);
        composerCard.setPadding(dp12, ThemePalette.dp(ctx, 11), dp12, ThemePalette.dp(ctx, 9));
        composerTray.addView(composerCard, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Multi-line Input
        composerInput = new EditText(ctx);
        composerInput.setHint(R.string.chat_input_hint);
        composerInput.setBackground(null);
        composerInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        composerInput.setMinLines(1);
        composerInput.setMaxLines(5);
        composerInput.setGravity(Gravity.TOP | Gravity.START);
        composerInput.setPadding(ThemePalette.dp(ctx, 4), ThemePalette.dp(ctx, 2),
                ThemePalette.dp(ctx, 4), ThemePalette.dp(ctx, 8));
        composerInput.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {}

            @Override
            public void afterTextChanged(Editable s) {
                updateSendButtonState();
            }
        });
        composerCard.addView(composerInput, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Composer Bottom Action Row: left 32dp circular '+' -> spacer -> right '深度思考' toggle + 32dp circular Send/Stop
        LinearLayout bottomRow = new LinearLayout(ctx);
        bottomRow.setOrientation(LinearLayout.HORIZONTAL);
        bottomRow.setGravity(Gravity.CENTER_VERTICAL);
        composerCard.addView(bottomRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 36)));

        attachBtn = new FrameLayout(ctx);
        attachBtn.setClickable(true);
        attachBtn.setContentDescription("添加附件");
        attachBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                showAttachmentActionSheet();
            }
        });
        LinearLayout.LayoutParams abLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 32), ThemePalette.dp(ctx, 32));
        abLp.rightMargin = ThemePalette.dp(ctx, 6);
        bottomRow.addView(attachBtn, abLp);

        attachIcon = new ImageView(ctx);
        attachIcon.setImageResource(R.drawable.ic_new_chat);
        FrameLayout.LayoutParams aiLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 16));
        aiLp.gravity = Gravity.CENTER;
        attachBtn.addView(attachIcon, aiLp);

        // Flexible Spacer
        View spacer = new View(ctx);
        bottomRow.addView(spacer, new LinearLayout.LayoutParams(0, 1, 1f));

        // Single-Toggle Deep Think Pill (strictly gated by model.supportedEfforts)
        deepThinkBtn = new LinearLayout(ctx);
        deepThinkBtn.setOrientation(LinearLayout.HORIZONTAL);
        deepThinkBtn.setGravity(Gravity.CENTER_VERTICAL);
        deepThinkBtn.setClickable(true);
        deepThinkBtn.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 5),
                ThemePalette.dp(ctx, 11), ThemePalette.dp(ctx, 5));
        deepThinkBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                selectedEffort = isDeepThinkEnabled() ? "" : "high";
                updateDeepThinkButtonStyle();
                if (host != null) {
                    host.onModelEffortChanged(selectedModelId, selectedEffort);
                }
            }
        });
        LinearLayout.LayoutParams dtLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, ThemePalette.dp(ctx, 32));
        dtLp.rightMargin = ThemePalette.dp(ctx, 8);
        bottomRow.addView(deepThinkBtn, dtLp);

        deepThinkIcon = new ImageView(ctx);
        deepThinkIcon.setImageResource(R.drawable.ic_sparkle);
        LinearLayout.LayoutParams dtiLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 13), ThemePalette.dp(ctx, 13));
        dtiLp.rightMargin = ThemePalette.dp(ctx, 5);
        deepThinkBtn.addView(deepThinkIcon, dtiLp);

        deepThinkText = new TextView(ctx);
        deepThinkText.setText(R.string.chat_deep_think);
        deepThinkText.setSingleLine(true);
        deepThinkText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        deepThinkBtn.addView(deepThinkText);

        // Send / Stop Circular Button (32x32dp)
        sendStopBtn = new FrameLayout(ctx);
        sendStopBtn.setClickable(true);
        sendStopBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                if (isStreaming) {
                    if (host != null) {
                        host.onStopGeneration();
                    }
                    return;
                }
                submitComposer();
            }
        });
        bottomRow.addView(sendStopBtn, new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 32), ThemePalette.dp(ctx, 32)));

        sendStopIcon = new ImageView(ctx);
        sendStopIcon.setImageResource(R.drawable.ic_send);
        FrameLayout.LayoutParams ssiLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 16));
        ssiLp.gravity = Gravity.CENTER;
        sendStopBtn.addView(sendStopIcon, ssiLp);

        rebuildEmptyState();
    }

    private void rebuildEmptyState() {
        emptyStateContainer.removeAllViews();
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rLg = ThemePalette.dp(ctx, 12);

        ImageView logo = new ImageView(ctx);
        logo.setImageResource(R.drawable.ic_clarvy_launcher);
        LinearLayout.LayoutParams logoLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 44), ThemePalette.dp(ctx, 44));
        logoLp.bottomMargin = ThemePalette.dp(ctx, 14);
        emptyStateContainer.addView(logo, logoLp);

        TextView welcome = new TextView(ctx);
        welcome.setText(R.string.chat_empty_title);
        welcome.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        welcome.setTypeface(ThemePalette.FONT_SANS_BOLD);
        welcome.setTextColor(palette.fg);
        welcome.setGravity(Gravity.CENTER);
        emptyStateContainer.addView(welcome);

        TextView slogan = new TextView(ctx);
        slogan.setText(R.string.brand_slogan);
        slogan.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        slogan.setTextColor(palette.faint);
        slogan.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams slLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        slLp.topMargin = ThemePalette.dp(ctx, 4);
        slLp.bottomMargin = ThemePalette.dp(ctx, 24);
        emptyStateContainer.addView(slogan, slLp);

        final String[][] prompts = new String[][] {
                { "帮我规划周末行程", "安排两天轻松不绕路的城市漫游与美食推荐", "send" },
                { "梳理思路与要点", "把零散想法整理成清晰有条理的提纲和步骤", "fill" },
                { "润色一段文字", "让表达更自然得体，适合日常沟通或邮件", "fill" },
                { "通俗解答一个问题", "用简单直白的方式拆解复杂概念并给出建议", "fill" }
        };

        for (int i = 0; i < prompts.length; i++) {
            final String title = prompts[i][0];
            final String desc = prompts[i][1];
            final boolean autoSend = "send".equals(prompts[i][2]);
            LinearLayout card = new LinearLayout(ctx);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 12),
                    ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 12));
            card.setBackground(ThemePalette.rippleRounded(
                    palette.surface, palette.border, stroke1, rLg, palette.active));
            card.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    if (autoSend && !isStreaming && host != null) {
                        String fullPrompt = title + "：" + desc;
                        userNearBottom = true;
                        host.onSendMessage(fullPrompt, new ArrayList<Models.MediaAttachment>());
                    } else {
                        fillComposerAndFocus(title + "：\n");
                    }
                }
            });
            LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            cardLp.bottomMargin = ThemePalette.dp(ctx, 10);
            emptyStateContainer.addView(card, cardLp);

            TextView t = new TextView(ctx);
            t.setText(title);
            t.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            t.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
            t.setTextColor(palette.fg);
            card.addView(t);

            TextView d = new TextView(ctx);
            d.setText(desc);
            d.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            d.setTextColor(palette.faint);
            LinearLayout.LayoutParams dLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            dLp.topMargin = ThemePalette.dp(ctx, 3);
            card.addView(d, dLp);
        }
    }

    public void applyTheme(ThemePalette p) {
        this.palette = p;
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rFull = ThemePalette.dp(ctx, 999);

        setBackgroundColor(p.bg);
        scrollBottomBtn.setBackground(ThemePalette.rippleRounded(
                p.glassBg, p.glassBorder, stroke1, rFull, p.active));
        scrollBottomIcon.setColorFilter(p.fg, PorterDuff.Mode.SRC_IN);
        if (scrollBottomOrb != null) {
            scrollBottomOrb.setBackground(ThemePalette.circle(p.accent, p.surface, stroke1));
        }

        stageBanner.setBackground(ThemePalette.rounded(p.surface, p.border, stroke1, rFull));
        stageText.setTextColor(p.muted);

        updateComposerTrayVisuals();
        composerInput.setTextColor(p.fg);
        composerInput.setHintTextColor(p.faint);

        attachBtn.setBackground(ThemePalette.rippleRounded(p.surface, p.border, stroke1, rFull, p.active));
        attachIcon.setColorFilter(p.muted, PorterDuff.Mode.SRC_IN);

        updateDeepThinkButtonStyle();

        updateSendButtonState();
        rebuildEmptyState();
        renderAttachmentsPreview();

        // Force full re-render of messages with new palette
        for (MessageHolder h : holdersByKey.values()) {
            h.fingerprint = "";
            h.clearStreamingRefs();
        }
        renderMessages(false);
    }

    private void updateComposerTrayVisuals() {
        if (composerTray == null || composerCard == null || palette == null) {
            return;
        }
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        boolean hasTray = !pendingAttachments.isEmpty();
        float r22 = ThemePalette.dp(ctx, 22);
        float r19 = ThemePalette.dp(ctx, 19);

        if (hasTray) {
            int pad = ThemePalette.dp(ctx, 4);
            composerTray.setPadding(pad, pad, pad, pad);
            composerTray.setBackground(ThemePalette.rounded(palette.composerTray, palette.border, stroke1, r22));
            composerCard.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, r19));
            if (Build.VERSION.SDK_INT >= 21) {
                composerCard.setElevation(palette.dark ? 0f : ThemePalette.dp(ctx, 2));
            }
        } else {
            composerTray.setPadding(0, 0, 0, 0);
            composerTray.setBackground(null);
            composerCard.setBackground(ThemePalette.rounded(
                    palette.surface, palette.dark ? palette.borderStrong : palette.border, stroke1, r22));
            if (Build.VERSION.SDK_INT >= 21) {
                composerCard.setElevation(palette.dark ? 0f : ThemePalette.dp(ctx, 5));
            }
        }
    }

    public void setModels(List<Models.ModelInfo> models, String currentModelId, String currentEffort) {
        availableModels.clear();
        if (models != null) {
            availableModels.addAll(models);
        }
        this.selectedModelId = currentModelId == null ? "" : currentModelId;
        this.selectedEffort = normalizeBinaryEffort(currentEffort);
        updateDeepThinkButtonStyle();
    }

    public void setModelAndEffort(String modelId, String effort) {
        this.selectedModelId = modelId == null ? "" : modelId;
        this.selectedEffort = normalizeBinaryEffort(effort);
        updateDeepThinkButtonStyle();
    }

    private static String normalizeBinaryEffort(String effort) {
        if (effort == null) {
            return "";
        }
        String e = effort.trim().toLowerCase(Locale.US);
        if ("high".equals(e) || "xhigh".equals(e) || "max".equals(e)) {
            return "high";
        }
        return "";
    }

    private boolean isDeepThinkEnabled() {
        return "high".equals(selectedEffort);
    }

    private void updateDeepThinkButtonStyle() {
        if (deepThinkBtn == null || palette == null) {
            return;
        }
        // Strictly check currently selected model's supportedEfforts (V2-UI-3):
        // hide Deep Think capsule when supportedEfforts is empty, auto-show on reasoning models.
        boolean supported = Models.ModelInfo.modelSupportsEffort(availableModels, selectedModelId);
        if (!supported) {
            deepThinkBtn.setVisibility(GONE);
            if (!selectedEffort.isEmpty()) {
                selectedEffort = "";
            }
            return;
        }
        deepThinkBtn.setVisibility(VISIBLE);
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rFull = ThemePalette.dp(ctx, 999);
        boolean active = isDeepThinkEnabled();
        deepThinkBtn.setBackground(ThemePalette.rippleRounded(
                active ? palette.accentSoft : palette.hover,
                active ? palette.accent : palette.border,
                stroke1, rFull, palette.active));
        deepThinkIcon.setColorFilter(active ? palette.accent : palette.faint, PorterDuff.Mode.SRC_IN);
        deepThinkText.setTextColor(active ? palette.accent : palette.muted);
        deepThinkText.setTypeface(active ? ThemePalette.FONT_SANS_BOLD : ThemePalette.FONT_SANS_MEDIUM);
    }

    public String getCurrentModelDisplayName() {
        return findModelDisplayName(selectedModelId);
    }

    public String getModelPillSummary() {
        return findModelDisplayName(selectedModelId);
    }

    private String findModelDisplayName(String modelId) {
        if (modelId != null && !modelId.isEmpty()) {
            for (int i = 0; i < availableModels.size(); i++) {
                Models.ModelInfo m = availableModels.get(i);
                if (modelId.equals(m.id)) {
                    return (m.displayName != null && !m.displayName.trim().isEmpty())
                            ? m.displayName.trim() : "智能模型";
                }
            }
        }
        if (!availableModels.isEmpty()) {
            Models.ModelInfo first = availableModels.get(0);
            return (first.displayName != null && !first.displayName.trim().isEmpty())
                    ? first.displayName.trim() : "智能模型";
        }
        return "默认模型";
    }

    public void openModelPicker() {
        showModelPickerBottomSheet();
    }

    public void openModelSelector() {
        openModelPicker();
    }

    public void addAttachment(Models.MediaAttachment attachment) {
        if (attachment == null) {
            return;
        }
        pendingAttachments.add(attachment);
        renderAttachmentsPreview();
        updateSendButtonState();
    }

    public void setStageStatus(String status, String detail) {
        String label = formatStageStatus(status, detail);
        currentStageDetail = label;
        if (label.isEmpty()) {
            if (stageBanner.getVisibility() == VISIBLE) {
                stageBanner.animate().cancel();
                stageBanner.setVisibility(GONE);
            }
        } else {
            Context ctx = getContext();
            int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
            float rFull = ThemePalette.dp(ctx, 999);
            String stLower = status == null ? "" : status.trim().toLowerCase(Locale.US);
            boolean isCompacting = "compacting".equals(stLower) || "compact".equals(stLower);
            if (isCompacting) {
                stageBanner.setBackground(ThemePalette.rounded(
                        palette.warningBannerBg, palette.warningBannerBorder, stroke1, rFull));
                ThemePalette.tintProgress(stageSpinner, palette.warning);
                stageText.setTextColor(palette.warning);
            } else {
                stageBanner.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, rFull));
                ThemePalette.tintProgress(stageSpinner, palette.accent);
                stageText.setTextColor(palette.muted);
            }
            stageText.setText(label);
            if (stageBanner.getVisibility() != VISIBLE) {
                stageBanner.setAlpha(0f);
                stageBanner.setVisibility(VISIBLE);
                stageBanner.animate()
                        .alpha(1f)
                        .setDuration(160)
                        .setInterpolator(ThemePalette.FAST_OUT_SLOW_IN)
                        .start();
            }
        }
    }

    private String formatStageStatus(String status, String detail) {
        if (status == null || status.trim().isEmpty()
                || "idle".equals(status) || "done".equals(status) || "completed".equals(status)) {
            return "";
        }
        return HumanCopy.stageStatus(status, detail);
    }

    public void resetSessionUi() {
        releaseActiveMediaPlayers();
        thinkingExpandedOverrides.clear();
        expandedToolKeys.clear();
        expandedCodeBlockKeys.clear();
        wrappedCodeBlockKeys.clear();
        multiOptionSelections.clear();
        submittedOptionCardKeys.clear();
        pendingPermissionAnswers.clear();
        pendingMultiPermissionAnswers.clear();
        pendingOtherPermissionAnswers.clear();
        holdersByKey.clear();
        renderedKeys.clear();
        messageListContainer.removeAllViews();
        currentMessages.clear();
        visibleTailLimit = MESSAGE_WINDOW_STEP;
        isStreaming = false;
        userNearBottom = true;
        scrollBottomVisible = false;
        setStageStatus("", "");
        updateNextChips("");
        updateSendButtonState();
        emptyStateContainer.setVisibility(VISIBLE);
        if (loadEarlierBtn != null) {
            loadEarlierBtn.setVisibility(GONE);
        }
        messageListContainer.setVisibility(GONE);
        scrollBottomBtn.animate().cancel();
        scrollBottomBtn.setVisibility(GONE);
    }

    public void setMessages(List<Models.ChatMessage> messages, boolean streaming) {
        boolean shouldAutoScroll = userNearBottom || currentMessages.isEmpty();
        currentMessages.clear();
        if (messages != null) {
            currentMessages.addAll(messages);
        }
        this.isStreaming = streaming;
        updateSendButtonState();
        renderMessages(shouldAutoScroll);
    }

    private static String stableMessageKey(Models.ChatMessage m, int index) {
        if (m != null && m.localKey != null && !m.localKey.isEmpty()) {
            return m.localKey;
        }
        if (m != null && m.id != null && !m.id.isEmpty()) {
            return m.id;
        }
        return "pos_" + index;
    }

    private int findLastAssistantIndex() {
        for (int i = currentMessages.size() - 1; i >= 0; i--) {
            if ("assistant".equals(currentMessages.get(i).role)) {
                return i;
            }
        }
        return -1;
    }

    private boolean isMessageLastAssistant(Models.ChatMessage msg) {
        int idx = findLastAssistantIndex();
        if (idx < 0 || msg == null) {
            return false;
        }
        Models.ChatMessage last = currentMessages.get(idx);
        if (last == msg) {
            return true;
        }
        String k1 = stableMessageKey(last, idx);
        String k2 = stableMessageKey(msg, idx);
        return k1.equals(k2);
    }

    /**
     * High-frequency 60fps streaming delta entry point.
     * Updates thinkingBodyTv and streamingTailTv strictly in-place with ZERO removeAllViews()
     * and ZERO full Markdown re-parsing until turn finalization.
     */
    public void updateStreamingMessage(String msgId, String thinkingText, String rawText) {
        if (currentMessages.isEmpty()) {
            return;
        }
        MessageHolder holder = null;
        Models.ChatMessage targetMsg = null;
        int matchedIdx = -1;

        int windowStart = Math.max(0, currentMessages.size() - visibleTailLimit);
        if (msgId != null && !msgId.isEmpty()) {
            for (int i = currentMessages.size() - 1; i >= windowStart; i--) {
                Models.ChatMessage m = currentMessages.get(i);
                if (msgId.equals(m.id) || msgId.equals(m.localKey)) {
                    targetMsg = m;
                    matchedIdx = i;
                    int visIdx = i - windowStart;
                    String k = (visIdx >= 0 && visIdx < renderedKeys.size())
                            ? renderedKeys.get(visIdx)
                            : stableMessageKey(m, i);
                    holder = holdersByKey.get(k);
                    break;
                }
            }
            if (holder == null) {
                holder = holdersByKey.get(msgId);
            }
        }
        if (holder == null || targetMsg == null) {
            int lastIdx = currentMessages.size() - 1;
            Models.ChatMessage last = currentMessages.get(lastIdx);
            if ("assistant".equals(last.role) && last.streaming) {
                targetMsg = last;
                matchedIdx = lastIdx;
                int visIdx = lastIdx - windowStart;
                String k = (visIdx >= 0 && visIdx < renderedKeys.size())
                        ? renderedKeys.get(visIdx)
                        : stableMessageKey(last, lastIdx);
                holder = holdersByKey.get(k);
            }
        }
        if (holder == null || targetMsg == null) {
            return;
        }

        targetMsg.thinkingText = thinkingText == null ? "" : thinkingText;
        targetMsg.text = rawText == null ? "" : rawText;
        targetMsg.streaming = true;
        holder.boundMsg = targetMsg;

        if (!this.isStreaming) {
            this.isStreaming = true;
            updateSendButtonState();
        }

        if (!holder.isStreamingLayout) {
            renderStreamingAssistantSkeleton(holder, targetMsg, computeStructuralFingerprint(holder.key, targetMsg));
        } else {
            applyStreamingTextInPlace(holder, targetMsg, targetMsg.thinkingText, targetMsg.text);
        }

        boolean isLastAssistant = matchedIdx >= 0 && matchedIdx == findLastAssistantIndex();
        holder.fingerprint = computeFingerprint(holder.key, targetMsg, isLastAssistant);

        if (userNearBottom) {
            scrollToBottom(false);
        }
    }

    private MarkdownParser.ParsedAssistant getParsedAssistant(String msgId, String text) {
        if (text == null || text.isEmpty()) {
            return new MarkdownParser.ParsedAssistant();
        }
        String cacheKey = (msgId == null ? "" : msgId) + ":" + text.length() + ":" + text.hashCode();
        MarkdownParser.ParsedAssistant cached = parsedCache.get(cacheKey);
        if (cached != null) {
            return cached;
        }
        MarkdownParser.ParsedAssistant parsed = MarkdownParser.parse(text);
        if (parsed != null) {
            parsedCache.put(cacheKey, parsed);
        }
        return parsed;
    }

    private void renderMessages(boolean autoScroll) {
        if (currentMessages.isEmpty()) {
            emptyStateContainer.setVisibility(VISIBLE);
            if (loadEarlierBtn != null) {
                loadEarlierBtn.setVisibility(GONE);
            }
            messageListContainer.setVisibility(GONE);
            setScrollBottomVisible(false);
            updateNextChips("");
            return;
        }
        emptyStateContainer.setVisibility(GONE);
        messageListContainer.setVisibility(VISIBLE);

        // Windowed rendering: mount only the recent tail window so 100+ turn conversations stay 60fps
        int totalCount = currentMessages.size();
        int windowStart = Math.max(0, totalCount - visibleTailLimit);
        int hiddenCount = windowStart;
        if (loadEarlierBtn != null) {
            if (hiddenCount > 0) {
                int stroke1 = Math.max(1, ThemePalette.dp(getContext(), 1));
                loadEarlierBtn.setText("查看更早的 " + hiddenCount + " 条消息");
                loadEarlierBtn.setTextColor(palette.accent);
                loadEarlierBtn.setBackground(ThemePalette.rippleRounded(
                        palette.surface, palette.border, stroke1, ThemePalette.dp(getContext(), 999), palette.active));
                loadEarlierBtn.setVisibility(VISIBLE);
            } else {
                loadEarlierBtn.setVisibility(GONE);
            }
        }

        int visibleCount = totalCount - windowStart;
        List<String> newKeys = new ArrayList<String>(visibleCount);
        Set<String> newKeySet = new HashSet<String>();
        for (int i = windowStart; i < totalCount; i++) {
            Models.ChatMessage m = currentMessages.get(i);
            String k = stableMessageKey(m, i);
            if (newKeySet.contains(k)) {
                k = k + "_" + i;
            }
            newKeys.add(k);
            newKeySet.add(k);
        }

        // Fast tail-append check
        boolean orderMatches = newKeys.size() >= renderedKeys.size();
        if (orderMatches) {
            for (int i = 0; i < renderedKeys.size(); i++) {
                if (!renderedKeys.get(i).equals(newKeys.get(i))) {
                    orderMatches = false;
                    break;
                }
            }
        }

        if (!orderMatches) {
            // In-place reconciliation: detach only removed keys and avoid tearing down unchanged rows
            Map<String, MessageHolder> kept = new HashMap<String, MessageHolder>(newKeys.size());
            for (Map.Entry<String, MessageHolder> entry : holdersByKey.entrySet()) {
                if (!newKeySet.contains(entry.getKey())) {
                    View v = entry.getValue().container;
                    if (v.getParent() == messageListContainer) {
                        messageListContainer.removeView(v);
                    }
                }
            }
            for (int i = 0; i < newKeys.size(); i++) {
                String k = newKeys.get(i);
                MessageHolder h = holdersByKey.get(k);
                if (h == null) {
                    LinearLayout row = createMessageRowContainer();
                    h = new MessageHolder(k, row);
                }
                kept.put(k, h);
                View targetView = h.container;
                View currentAtIdx = i < messageListContainer.getChildCount() ? messageListContainer.getChildAt(i) : null;
                if (currentAtIdx != targetView) {
                    if (targetView.getParent() instanceof ViewGroup) {
                        ((ViewGroup) targetView.getParent()).removeView(targetView);
                    }
                    int insertIdx = Math.min(i, messageListContainer.getChildCount());
                    messageListContainer.addView(targetView, insertIdx);
                }
            }
            while (messageListContainer.getChildCount() > newKeys.size()) {
                messageListContainer.removeViewAt(messageListContainer.getChildCount() - 1);
            }
            holdersByKey.clear();
            holdersByKey.putAll(kept);
        } else {
            // Fast path: only append new items at tail
            for (int i = renderedKeys.size(); i < newKeys.size(); i++) {
                String k = newKeys.get(i);
                LinearLayout row = createMessageRowContainer();
                messageListContainer.addView(row);
                holdersByKey.put(k, new MessageHolder(k, row));
            }
        }
        renderedKeys.clear();
        renderedKeys.addAll(newKeys);

        int lastAssistantIdx = findLastAssistantIndex();
        for (int vi = 0; vi < visibleCount; vi++) {
            int realIdx = windowStart + vi;
            Models.ChatMessage msg = currentMessages.get(realIdx);
            String k = newKeys.get(vi);
            MessageHolder holder = holdersByKey.get(k);
            if (holder == null) {
                continue;
            }
            holder.boundMsg = msg;
            boolean isLastAssistant = (realIdx == lastAssistantIdx);
            String fp = computeFingerprint(k, msg, isLastAssistant);
            if (!fp.equals(holder.fingerprint)) {
                holder.fingerprint = fp;
                if ("assistant".equals(msg.role) && msg.streaming) {
                    String structFp = computeStructuralFingerprint(k, msg);
                    if (holder.isStreamingLayout && structFp.equals(holder.structuralFingerprint)) {
                        applyStreamingTextInPlace(holder, msg, msg.thinkingText, msg.text);
                    } else {
                        renderStreamingAssistantSkeleton(holder, msg, structFp);
                    }
                } else {
                    bindMessageHolder(holder, msg, isLastAssistant);
                }
            }
        }

        // Only inspect the last assistant message (via LRU cache) for nextSuggestion
        String latestNext = "";
        if (!isStreaming) {
            for (int i = currentMessages.size() - 1; i >= 0; i--) {
                Models.ChatMessage msg = currentMessages.get(i);
                if ("assistant".equals(msg.role)) {
                    if (!msg.streaming) {
                        if (msg.nextSuggestion != null && !msg.nextSuggestion.trim().isEmpty()) {
                            latestNext = msg.nextSuggestion.trim();
                        } else if (msg.text != null && !msg.text.isEmpty()) {
                            MarkdownParser.ParsedAssistant p = getParsedAssistant(stableMessageKey(msg, i), msg.text);
                            if (p != null && p.nextSuggestion != null && !p.nextSuggestion.trim().isEmpty()) {
                                latestNext = p.nextSuggestion.trim();
                            }
                        }
                    }
                    break;
                }
            }
        }

        updateNextChips(latestNext);

        if (autoScroll) {
            scrollToBottom(false);
        }
    }

    private LinearLayout createMessageRowContainer() {
        LinearLayout box = new LinearLayout(getContext());
        box.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = ThemePalette.dp(getContext(), 18);
        box.setLayoutParams(lp);
        return box;
    }

    private String computeStructuralFingerprint(String key, Models.ChatMessage m) {
        StringBuilder sb = new StringBuilder(96);
        sb.append(palette.dark ? 'D' : 'L').append('|');
        sb.append(m.role).append('|');
        sb.append(m.streaming ? '1' : '0').append('|');
        sb.append(m.status == null ? "" : m.status).append('|');
        sb.append(m.errorCode).append(':').append(m.dispatchOutcome).append(':');
        sb.append(m.errorMessage == null ? "" : m.errorMessage).append('|');
        if (m.media != null) {
            sb.append('M').append(m.media.size());
            for (int i = 0; i < m.media.size(); i++) {
                Models.MediaAttachment att = m.media.get(i);
                sb.append(',').append(att.url == null ? 0 : att.url.hashCode());
            }
            sb.append('|');
        }
        if (m.tools != null && !m.tools.isEmpty()) {
            String toolsKey = key + "_tools";
            sb.append('T').append(m.tools.size())
                    .append(expandedToolKeys.contains(toolsKey) ? 'E' : 'C');
            for (int i = 0; i < m.tools.size(); i++) {
                Models.ToolItem t = m.tools.get(i);
                sb.append(',').append(t.running ? 'r' : 'd')
                        .append(t.isError ? 'e' : 'o')
                        .append(t.toolName == null ? 0 : t.toolName.hashCode());
            }
            sb.append('|');
        }
        if (m.optionGroups != null) {
            sb.append('O').append(m.optionGroups.size()).append('|');
        }
        if (m.permission != null) {
            Models.PermissionRequestItem pr = m.permission;
            sb.append('P').append(pr.requestId).append(':')
                    .append(pr.settled ? '1' : '0').append(':')
                    .append(pr.serverSettled ? '1' : '0').append(':')
                    .append(pr.behavior).append(':')
                    .append(pr.approvalInvalid ? '1' : '0').append(':')
                    .append(pr.expiresAt).append(':')
                    .append(pr.computerReason == null ? "" : pr.computerReason).append(':')
                    .append(pr.inputPreview == null ? 0 : pr.inputPreview.hashCode());
        }
        return sb.toString();
    }

    private String computeFingerprint(String key, Models.ChatMessage m, boolean isLastAssistant) {
        StringBuilder sb = new StringBuilder(160);
        sb.append(computeStructuralFingerprint(key, m)).append('|');
        sb.append(isLastAssistant ? 'L' : 'N').append(isStreaming ? 'S' : 'I').append('|');
        sb.append(m.text == null ? 0 : m.text.length()).append(':');
        sb.append(m.text == null ? 0 : m.text.hashCode()).append('|');
        sb.append(m.thinkingText == null ? 0 : m.thinkingText.length()).append(':');
        sb.append(m.thinkingDurationMs).append(':');
        Boolean expOverride = thinkingExpandedOverrides.get(key);
        sb.append(expOverride == null ? 'a' : (expOverride.booleanValue() ? 't' : 'f'));
        return sb.toString();
    }

    private void bindMessageHolder(MessageHolder holder, Models.ChatMessage msg) {
        bindMessageHolder(holder, msg, isMessageLastAssistant(msg));
    }

    private void bindMessageHolder(MessageHolder holder, Models.ChatMessage msg, boolean isLastAssistant) {
        holder.clearStreamingRefs();
        holder.container.removeAllViews();
        if ("user".equals(msg.role)) {
            if (TurnPresentation.callback(msg)) {
                if (!TurnPresentation.unstarted(msg)) {
                    Models.ChatMessage note = new Models.ChatMessage();
                    note.text = "后台任务跟进";
                    renderSystemMessage(holder.container, note);
                }
            } else {
                renderUserMessage(holder.container, msg);
            }
        } else if ("system".equals(msg.role)) {
            renderSystemMessage(holder.container, msg);
        } else if (msg.streaming) {
            renderStreamingAssistantSkeleton(holder, msg, computeStructuralFingerprint(holder.key, msg));
        } else {
            renderAssistantMessage(holder, msg, isLastAssistant);
        }
    }

    /**
     * Builds a stable view skeleton for an actively streaming assistant message so all
     * subsequent text/thinking deltas update strictly in-place without removeAllViews().
     */
    private void renderStreamingAssistantSkeleton(final MessageHolder holder,
                                                  final Models.ChatMessage msg,
                                                  String structuralFingerprint) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rLg = ThemePalette.dp(ctx, 12);

        holder.clearStreamingRefs();
        holder.container.removeAllViews();
        holder.container.setGravity(Gravity.START);
        holder.isStreamingLayout = true;
        holder.structuralFingerprint = structuralFingerprint;
        holder.boundMsg = msg;

        // 1. Frameless Live Thinking ProcessDisclosure (pre-attached, toggled GONE/VISIBLE in-place)
        LinearLayout thinkingCard = new LinearLayout(ctx);
        thinkingCard.setOrientation(LinearLayout.VERTICAL);
        thinkingCard.setBackground(null);
        thinkingCard.setVisibility(GONE);
        LinearLayout.LayoutParams tCardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        tCardLp.bottomMargin = ThemePalette.dp(ctx, 8);
        holder.container.addView(thinkingCard, tCardLp);

        LinearLayout header = new LinearLayout(ctx);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(ThemePalette.dp(ctx, 2), ThemePalette.dp(ctx, 6),
                ThemePalette.dp(ctx, 4), ThemePalette.dp(ctx, 6));
        header.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, ThemePalette.dp(ctx, 8), palette.hover));
        header.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                Models.ChatMessage cur = holder.boundMsg != null ? holder.boundMsg : msg;
                boolean stillThinking = cur.streaming && (cur.text == null || cur.text.isEmpty());
                Boolean ov = thinkingExpandedOverrides.get(holder.key);
                boolean wasExpanded = ov != null ? ov.booleanValue() : stillThinking;
                thinkingExpandedOverrides.put(holder.key, !wasExpanded);
                applyStreamingTextInPlace(holder, cur, cur.thinkingText, cur.text);
                holder.fingerprint = computeFingerprint(holder.key, cur, isMessageLastAssistant(cur));
            }
        });
        thinkingCard.addView(header, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        ImageView spark = new ImageView(ctx);
        spark.setImageResource(R.drawable.ic_sparkle);
        spark.setColorFilter(palette.accent, PorterDuff.Mode.SRC_IN);
        LinearLayout.LayoutParams spLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14));
        spLp.rightMargin = ThemePalette.dp(ctx, 7);
        header.addView(spark, spLp);

        TextView title = new TextView(ctx);
        title.setText(R.string.chat_thinking_live);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        title.setTextColor(palette.muted);
        ThemePalette.applyTnum(title);
        header.addView(title, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        ImageView chev = new ImageView(ctx);
        chev.setImageResource(R.drawable.ic_chevron_down);
        chev.setColorFilter(palette.faint, PorterDuff.Mode.SRC_IN);
        header.addView(chev, new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14)));

        LinearLayout bodyWrap = new LinearLayout(ctx);
        bodyWrap.setOrientation(LinearLayout.HORIZONTAL);
        bodyWrap.setPadding(ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 2), ThemePalette.dp(ctx, 4), ThemePalette.dp(ctx, 6));
        thinkingCard.addView(bodyWrap, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        View leftLine = new View(ctx);
        leftLine.setBackgroundColor(palette.railLine);
        LinearLayout.LayoutParams llLp = new LinearLayout.LayoutParams(
                stroke1, LayoutParams.MATCH_PARENT);
        llLp.rightMargin = ThemePalette.dp(ctx, 11);
        bodyWrap.addView(leftLine, llLp);

        TextView bodyTv = new TextView(ctx);
        bodyTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        bodyTv.setTextColor(palette.muted);
        bodyTv.setLineSpacing(0f, 1.55f);
        bodyTv.setText("", TextView.BufferType.EDITABLE);
        bodyWrap.addView(bodyTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        TextView previewTv = new TextView(ctx);
        previewTv.setVisibility(GONE);
        previewTv.setSingleLine(true);
        previewTv.setEllipsize(TextUtils.TruncateAt.END);
        previewTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        previewTv.setTextColor(palette.faint);
        previewTv.setPadding(ThemePalette.dp(ctx, 12), 0, ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
        thinkingCard.addView(previewTv);

        holder.thinkingCard = thinkingCard;
        holder.thinkingSparkIv = spark;
        holder.thinkingTitleTv = title;
        holder.thinkingChevIv = chev;
        holder.thinkingBodyWrap = bodyWrap;
        holder.thinkingBodyTv = bodyTv;
        holder.thinkingPreviewTv = previewTv;

        // 2. Consolidated minimalist tools capsule
        LinearLayout toolsContainer = new LinearLayout(ctx);
        toolsContainer.setOrientation(LinearLayout.VERTICAL);
        holder.toolsContainer = toolsContainer;
        if (msg.tools != null && !msg.tools.isEmpty()) {
            toolsContainer.addView(buildConsolidatedToolsCard(holder, msg));
        } else {
            toolsContainer.setVisibility(GONE);
        }
        holder.container.addView(toolsContainer, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // 3. Prose streaming container (placeholder + committed markdown blocks + live styled streamingTailTv)
        LinearLayout proseContainer = new LinearLayout(ctx);
        proseContainer.setOrientation(LinearLayout.VERTICAL);
        holder.proseContainer = proseContainer;
        holder.container.addView(proseContainer, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        TextView placeholder = new TextView(ctx);
        placeholder.setText("正在思考与整理回复…");
        placeholder.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        placeholder.setTextColor(palette.faint);
        placeholder.setVisibility(GONE);
        proseContainer.addView(placeholder);
        holder.streamingPlaceholderTv = placeholder;

        LinearLayout committedBlocks = new LinearLayout(ctx);
        committedBlocks.setOrientation(LinearLayout.VERTICAL);
        committedBlocks.setVisibility(GONE);
        proseContainer.addView(committedBlocks, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
        holder.streamingBlocksContainer = committedBlocks;
        holder.lastCommittedText = "";
        holder.lastThinkingRendered = "";

        TextView tailTv = new TextView(ctx);
        tailTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        tailTv.setTextColor(palette.fg);
        tailTv.setLineSpacing(0f, 1.65f);
        tailTv.setVisibility(GONE);
        LinearLayout.LayoutParams tailLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        tailLp.bottomMargin = ThemePalette.dp(ctx, 8);
        proseContainer.addView(tailTv, tailLp);
        holder.streamingTailTv = tailTv;

        TextView interactiveHintTv = new TextView(ctx);
        interactiveHintTv.setText("正在生成交互视图…");
        interactiveHintTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        interactiveHintTv.setTextColor(palette.muted);
        interactiveHintTv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8));
        interactiveHintTv.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, ThemePalette.dp(ctx, 10)));
        interactiveHintTv.setVisibility(GONE);
        LinearLayout.LayoutParams ihLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        ihLp.bottomMargin = ThemePalette.dp(ctx, 8);
        proseContainer.addView(interactiveHintTv, ihLp);
        holder.streamingInteractiveHintTv = interactiveHintTv;

        // 3.5 Media attachments (if arrived during stream)
        if (msg.media != null && !msg.media.isEmpty()) {
            DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
            int maxW = Math.round(dm.widthPixels * 0.86f);
            holder.container.addView(buildMediaListView(msg.media, false, maxW));
        }

        // 4. Permission Card (if any during stream)
        if (msg.permission != null) {
            holder.container.addView(buildPermissionCard(holder, msg, msg.permission));
        }

        // 5. Error Banner (if any)
        if (msg.errorMessage != null && !msg.errorMessage.trim().isEmpty()) {
            holder.container.addView(buildErrorBannerCard(msg));
        }

        applyStreamingTextInPlace(holder, msg, msg.thinkingText, msg.text);
    }

    private void applyStreamingTextInPlace(MessageHolder holder,
                                           Models.ChatMessage msg,
                                           String thinkingText,
                                           String rawText) {
        String cleanThinking = thinkingText == null ? "" : thinkingText.trim();
        StreamingSanitizeResult sanitized = sanitizeStreamingDisplayText(rawText);
        String displayProse = sanitized.text;
        boolean hasThinking = !cleanThinking.isEmpty();
        boolean hasProse = !displayProse.isEmpty();
        boolean hasInteractiveHint = sanitized.generatingInteractive;
        boolean hasTools = msg.tools != null && !msg.tools.isEmpty();
        boolean stillThinking = msg.streaming && !hasProse && !hasInteractiveHint;

        if (holder.thinkingCard != null) {
            if (hasThinking) {
                holder.thinkingCard.setVisibility(VISIBLE);
                Boolean ov = thinkingExpandedOverrides.get(holder.key);
                boolean expanded = ov != null ? ov.booleanValue() : stillThinking;
                holder.thinkingSparkIv.setColorFilter(stillThinking ? palette.accent : palette.muted, PorterDuff.Mode.SRC_IN);
                if (stillThinking) {
                    holder.thinkingTitleTv.setText(R.string.chat_thinking_live);
                } else if (msg.thinkingDurationMs > 0) {
                    holder.thinkingTitleTv.setText(String.format(Locale.US, "已深度思考 · %.1fs", msg.thinkingDurationMs / 1000.0));
                } else {
                    holder.thinkingTitleTv.setText(R.string.chat_thinking_done);
                }
                holder.thinkingChevIv.setImageResource(expanded ? R.drawable.ic_chevron_down : R.drawable.ic_chevron_right);
                if (expanded) {
                    holder.thinkingBodyWrap.setVisibility(VISIBLE);
                    if (!cleanThinking.equals(holder.lastThinkingRendered)) {
                        Editable ed = holder.thinkingBodyTv.getEditableText();
                        if (ed != null
                                && holder.lastThinkingRendered.length() > 0
                                && cleanThinking.length() > holder.lastThinkingRendered.length()
                                && cleanThinking.startsWith(holder.lastThinkingRendered)) {
                            ed.append(cleanThinking, holder.lastThinkingRendered.length(), cleanThinking.length());
                        } else {
                            holder.thinkingBodyTv.setText(cleanThinking, TextView.BufferType.EDITABLE);
                        }
                        holder.lastThinkingRendered = cleanThinking;
                    }
                    holder.thinkingPreviewTv.setVisibility(GONE);
                } else {
                    holder.thinkingBodyWrap.setVisibility(GONE);
                    if (stillThinking) {
                        String prev = extractLastLine(cleanThinking);
                        holder.thinkingPreviewTv.setText(prev);
                        holder.thinkingPreviewTv.setVisibility(prev.isEmpty() ? GONE : VISIBLE);
                    } else {
                        holder.thinkingPreviewTv.setVisibility(GONE);
                    }
                }
            } else {
                holder.thinkingCard.setVisibility(GONE);
            }
        }

        if (holder.streamingTailTv != null && holder.streamingPlaceholderTv != null) {
            if (hasProse) {
                holder.streamingPlaceholderTv.setVisibility(GONE);
                String[] parts = splitStreamingCommittedAndTail(displayProse);
                String committed = parts[0];
                String liveTail = parts[1];

                if (holder.streamingBlocksContainer != null) {
                    if (!committed.isEmpty()) {
                        holder.streamingBlocksContainer.setVisibility(VISIBLE);
                        if (!committed.equals(holder.lastCommittedText)) {
                            String prevCommitted = holder.lastCommittedText;
                            if (!prevCommitted.isEmpty()
                                    && committed.length() > prevCommitted.length()
                                    && committed.startsWith(prevCommitted)) {
                                // Monotonic block-boundary delta: append ONLY newly completed blocks (zero removeAllViews / image flicker)
                                String deltaSlice = committed.substring(prevCommitted.length());
                                MarkdownParser.ParsedAssistant deltaParsed = MarkdownParser.parse(deltaSlice);
                                if (deltaParsed != null && deltaParsed.blocks != null) {
                                    int baseIdx = holder.streamingBlocksContainer.getChildCount();
                                    for (int bi = 0; bi < deltaParsed.blocks.size(); bi++) {
                                        View bv = buildMarkdownBlockView(deltaParsed.blocks.get(bi), true,
                                                holder.key + "_sblk_" + (baseIdx + bi));
                                        if (bv != null) {
                                            holder.streamingBlocksContainer.addView(bv);
                                        }
                                    }
                                }
                            } else {
                                MarkdownParser.ParsedAssistant partialParsed = MarkdownParser.parse(committed);
                                holder.streamingBlocksContainer.removeAllViews();
                                if (partialParsed != null && partialParsed.blocks != null) {
                                    for (int bi = 0; bi < partialParsed.blocks.size(); bi++) {
                                        View bv = buildMarkdownBlockView(partialParsed.blocks.get(bi), true,
                                                holder.key + "_sblk_" + bi);
                                        if (bv != null) {
                                            holder.streamingBlocksContainer.addView(bv);
                                        }
                                    }
                                }
                            }
                            holder.lastCommittedText = committed;
                        }
                    } else {
                        if (!holder.lastCommittedText.isEmpty()) {
                            holder.lastCommittedText = "";
                            holder.streamingBlocksContainer.removeAllViews();
                        }
                        holder.streamingBlocksContainer.setVisibility(GONE);
                    }
                }

                if (!liveTail.isEmpty()) {
                    holder.streamingTailTv.setVisibility(VISIBLE);
                    holder.streamingTailTv.setText(formatStreamingTailSafe(liveTail));
                } else {
                    holder.streamingTailTv.setVisibility(GONE);
                }
            } else {
                if (holder.streamingBlocksContainer != null) {
                    holder.streamingBlocksContainer.setVisibility(GONE);
                }
                holder.streamingTailTv.setVisibility(GONE);
                boolean showPlaceholder = msg.streaming && !hasInteractiveHint && !hasThinking && !hasTools && msg.permission == null;
                holder.streamingPlaceholderTv.setVisibility(showPlaceholder ? VISIBLE : GONE);
            }
        }
        if (holder.streamingInteractiveHintTv != null) {
            holder.streamingInteractiveHintTv.setVisibility(hasInteractiveHint ? VISIBLE : GONE);
        }
    }

    /**
     * Splits live streaming Markdown into (committed complete blocks, live unfinished tail)
     * outside of any unclosed code fence, so headings/lists/code render smoothly without jump.
     */
    private static String[] splitStreamingCommittedAndTail(String displayProse) {
        if (displayProse == null || displayProse.isEmpty()) {
            return new String[] { "", "" };
        }
        int totalLen = displayProse.length();
        boolean inFence = false;
        char fenceChar = '`';
        int fenceLen = 3;
        int lastSplitOffset = -1;

        int pos = 0;
        int lineIdx = 0;
        while (pos <= totalLen) {
            int nl = displayProse.indexOf('\n', pos);
            int lineEnd = nl >= 0 ? nl : totalLen;
            boolean hasMoreLines = nl >= 0;
            String line = displayProse.substring(pos, lineEnd);

            if (!inFence) {
                int p = 0;
                int len = line.length();
                while (p < len && p < 3 && line.charAt(p) == ' ') {
                    p++;
                }
                if (p + 3 <= len && (line.charAt(p) == '`' || line.charAt(p) == '~')) {
                    char ch = line.charAt(p);
                    int run = 0;
                    while (p + run < len && line.charAt(p + run) == ch) {
                        run++;
                    }
                    if (run >= 3 && (ch != '`' || line.indexOf('`', p + run) < 0)) {
                        inFence = true;
                        fenceChar = ch;
                        fenceLen = run;
                        if (!hasMoreLines) break;
                        pos = nl + 1;
                        lineIdx++;
                        continue;
                    }
                }
                if (isWhitespaceOnly(line) && lineIdx > 0 && hasMoreLines) {
                    lastSplitOffset = lineEnd;
                }
            } else if (isFenceCloseLine(line, fenceChar, fenceLen)) {
                inFence = false;
                if (hasMoreLines) {
                    lastSplitOffset = lineEnd;
                }
            }
            if (!hasMoreLines) {
                break;
            }
            pos = nl + 1;
            lineIdx++;
        }

        if (lastSplitOffset < 0) {
            return new String[] { "", displayProse };
        }
        String committed = displayProse.substring(0, lastSplitOffset).trim();
        String tail = (lastSplitOffset + 1 <= totalLen) ? displayProse.substring(lastSplitOffset + 1).trim() : "";
        return new String[] { committed, tail };
    }

    private static boolean isWhitespaceOnly(String line) {
        int len = line.length();
        for (int i = 0; i < len; i++) {
            if (line.charAt(i) > ' ') {
                return false;
            }
        }
        return true;
    }

    /**
     * Formats the unfinished live streaming tail safely so raw ###, **, ` markers don't flash ugly.
     */
    private CharSequence formatStreamingTailSafe(String tail) {
        if (tail == null || tail.isEmpty()) {
            return "";
        }
        SpannableStringBuilder out = new SpannableStringBuilder();
        boolean inCode = false;
        int totalLen = tail.length();
        int pos = 0;
        int lineIdx = 0;
        while (pos <= totalLen) {
            int nl = tail.indexOf('\n', pos);
            int lineEnd = nl >= 0 ? nl : totalLen;
            String line = tail.substring(pos, lineEnd);
            if (lineIdx > 0) {
                out.append('\n');
            }
            String trimmed = line.trim();
            if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
                inCode = !inCode;
                if (nl < 0) break;
                pos = nl + 1;
                lineIdx++;
                continue;
            }
            if (inCode) {
                int s = out.length();
                out.append(line);
                out.setSpan(new TypefaceSpan("monospace"), s, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.setSpan(new RelativeSizeSpan(0.88f), s, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                if (nl < 0) break;
                pos = nl + 1;
                lineIdx++;
                continue;
            }
            // Heading line: ### Title
            int hashes = 0;
            while (hashes < trimmed.length() && hashes < 6 && trimmed.charAt(hashes) == '#') {
                hashes++;
            }
            if (hashes > 0 && hashes < trimmed.length() && trimmed.charAt(hashes) == ' ') {
                String hText = stripDanglingInlineMarkers(trimmed.substring(hashes + 1).trim());
                int s = out.length();
                out.append(parseInlineMarkdown(hText).text);
                float rel = hashes == 1 ? 1.28f : (hashes == 2 ? 1.16f : 1.07f);
                out.setSpan(new StyleSpan(Typeface.BOLD), s, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                out.setSpan(new RelativeSizeSpan(rel), s, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                if (nl < 0) break;
                pos = nl + 1;
                lineIdx++;
                continue;
            }
            // Bullet list line: - item or * item
            if ((trimmed.startsWith("- ") || trimmed.startsWith("* ")) && trimmed.length() > 2) {
                out.append("• ");
                String itemText = stripDanglingInlineMarkers(trimmed.substring(2));
                out.append(parseInlineMarkdown(itemText).text);
                if (nl < 0) break;
                pos = nl + 1;
                lineIdx++;
                continue;
            }
            // Blockquote line
            if (trimmed.startsWith("> ")) {
                int s = out.length();
                out.append(parseInlineMarkdown(stripDanglingInlineMarkers(trimmed.substring(2))).text);
                out.setSpan(new StyleSpan(Typeface.ITALIC), s, out.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                if (nl < 0) break;
                pos = nl + 1;
                lineIdx++;
                continue;
            }
            out.append(parseInlineMarkdown(stripDanglingInlineMarkers(line)).text);
            if (nl < 0) {
                break;
            }
            pos = nl + 1;
            lineIdx++;
        }
        return out;
    }

    private static String stripDanglingInlineMarkers(String line) {
        if (line == null || line.isEmpty()) {
            return "";
        }
        String s = line;
        // Hide trailing partial heading/bold/code symbols at the end of a streaming line
        if (s.endsWith("***") || s.endsWith("**")) {
            int count = 0;
            int idx = 0;
            while ((idx = s.indexOf("**", idx)) >= 0) {
                count++;
                idx += 2;
            }
            if ((count & 1) == 1) {
                s = s.substring(0, s.lastIndexOf("**"));
            }
        }
        return s;
    }

    /**
     * Line-based O(N) streaming fence guard matching line-start ```(options|next|ui|openui)\b
     * and ~~~(options|next|ui|openui)\b so raw JSON/DSL never flashes during streaming.
     */
    private static StreamingSanitizeResult sanitizeStreamingDisplayText(String raw) {
        if (raw == null || raw.isEmpty()) {
            return new StreamingSanitizeResult("", false);
        }
        int totalLen = raw.length();
        StringBuilder out = new StringBuilder(totalLen);
        boolean inFence = false;
        char fenceChar = '`';
        int fenceLen = 3;
        boolean inSpecialFence = false;
        boolean suppressedInteractive = false;

        boolean hasCr = raw.indexOf('\r') >= 0;
        int pos = 0;
        boolean endedWithNewline = false;

        while (pos <= totalLen) {
            final String line;
            final boolean isLastLine;
            if (pos == totalLen) {
                if (!endedWithNewline) {
                    break;
                }
                line = "";
                isLastLine = true;
                pos = totalLen + 1;
                endedWithNewline = false;
            } else if (!hasCr) {
                int nl = raw.indexOf('\n', pos);
                if (nl < 0) {
                    line = raw.substring(pos, totalLen);
                    isLastLine = true;
                    pos = totalLen + 1;
                    endedWithNewline = false;
                } else {
                    line = raw.substring(pos, nl);
                    isLastLine = false;
                    pos = nl + 1;
                    endedWithNewline = true;
                }
            } else {
                int lineEnd = pos;
                while (lineEnd < totalLen) {
                    char ch = raw.charAt(lineEnd);
                    if (ch == '\n' || ch == '\r') {
                        break;
                    }
                    lineEnd++;
                }
                line = raw.substring(pos, lineEnd);
                if (lineEnd >= totalLen) {
                    isLastLine = true;
                    pos = totalLen + 1;
                    endedWithNewline = false;
                } else if (raw.charAt(lineEnd) == '\r'
                        && lineEnd + 1 < totalLen
                        && raw.charAt(lineEnd + 1) == '\n') {
                    isLastLine = false;
                    pos = lineEnd + 2;
                    endedWithNewline = true;
                } else {
                    isLastLine = false;
                    pos = lineEnd + 1;
                    endedWithNewline = true;
                }
            }

            if (!inFence) {
                int p = 0;
                int len = line.length();
                while (p < len && p < 3 && line.charAt(p) == ' ') {
                    p++;
                }
                if (p + 3 <= len && (line.charAt(p) == '`' || line.charAt(p) == '~')) {
                    char ch = line.charAt(p);
                    int run = 0;
                    while (p + run < len && line.charAt(p + run) == ch) {
                        run++;
                    }
                    if (run >= 3 && (ch != '`' || line.indexOf('`', p + run) < 0)) {
                        String rest = line.substring(p + run).trim();
                        if (isSpecialStreamingFenceInfo(rest)) {
                            inFence = true;
                            fenceChar = ch;
                            fenceLen = run;
                            inSpecialFence = true;
                            String lower = rest.toLowerCase(Locale.US);
                            if (lower.startsWith("ui") || lower.startsWith("openui")) {
                                suppressedInteractive = true;
                            }
                            continue;
                        } else {
                            String lowerRest = rest.toLowerCase(Locale.US);
                            if (isLastLine && !lowerRest.isEmpty()
                                    && ("ui".startsWith(lowerRest) || "openui".startsWith(lowerRest)
                                    || "options".startsWith(lowerRest) || "next".startsWith(lowerRest))) {
                                suppressedInteractive = true;
                                break;
                            }
                            inFence = true;
                            fenceChar = ch;
                            fenceLen = run;
                            inSpecialFence = false;
                        }
                    }
                }
                if (out.length() > 0) {
                    out.append('\n');
                }
                out.append(line);
            } else {
                if (isFenceCloseLine(line, fenceChar, fenceLen)) {
                    boolean wasSpecial = inSpecialFence;
                    inFence = false;
                    inSpecialFence = false;
                    if (!wasSpecial) {
                        if (out.length() > 0) {
                            out.append('\n');
                        }
                        out.append(line);
                    }
                } else if (!inSpecialFence) {
                    if (out.length() > 0) {
                        out.append('\n');
                    }
                    out.append(line);
                }
            }
        }

        boolean generatingInteractive = (inFence && inSpecialFence) || suppressedInteractive;
        return new StreamingSanitizeResult(out.toString().trim(), generatingInteractive);
    }

    private static boolean isSpecialStreamingFenceInfo(String trimmedInfo) {
        if (trimmedInfo == null || trimmedInfo.isEmpty()) {
            return false;
        }
        String lower = trimmedInfo.toLowerCase(Locale.US);
        String[] keywords = SPECIAL_FENCE_KEYWORDS;
        for (int i = 0; i < keywords.length; i++) {
            String kw = keywords[i];
            if (lower.startsWith(kw)) {
                if (lower.length() == kw.length()) {
                    return true;
                }
                char next = lower.charAt(kw.length());
                if (!Character.isLetterOrDigit(next) && next != '_') {
                    return true;
                }
            }
        }
        return false;
    }

    private static boolean isFenceCloseLine(String line, char fenceChar, int minLen) {
        if (line == null) {
            return false;
        }
        int p = 0;
        int len = line.length();
        while (p < len && p < 3 && line.charAt(p) == ' ') {
            p++;
        }
        int run = 0;
        while (p + run < len && line.charAt(p + run) == fenceChar) {
            run++;
        }
        if (run < minLen) {
            return false;
        }
        for (int i = p + run; i < len; i++) {
            char c = line.charAt(i);
            if (c != ' ' && c != '\t') {
                return false;
            }
        }
        return true;
    }

    private void renderUserMessage(LinearLayout container, final Models.ChatMessage msg) {
        Context ctx = getContext();
        container.setGravity(Gravity.END);
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        int colW = getReadingColumnWidthPx();
        int maxW = Math.round(colW * 0.78f);

        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.END | Gravity.BOTTOM);
        container.addView(row, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Left status indicator (sending spinner or error red exclamation tap-to-retry)
        String st = msg.status == null ? "" : msg.status.trim().toLowerCase(Locale.US);
        if ("queued".equals(st) || "sending".equals(st)) {
            LinearLayout sendingWrap = new LinearLayout(ctx);
            sendingWrap.setOrientation(LinearLayout.HORIZONTAL);
            sendingWrap.setGravity(Gravity.CENTER_VERTICAL);
            LinearLayout.LayoutParams swLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            swLp.rightMargin = ThemePalette.dp(ctx, 8);
            swLp.bottomMargin = ThemePalette.dp(ctx, 8);
            row.addView(sendingWrap, swLp);

            ProgressBar pb = new ProgressBar(ctx, null, android.R.attr.progressBarStyleSmall);
            ThemePalette.tintProgress(pb, palette.accent);
            LinearLayout.LayoutParams pbLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14));
            pbLp.rightMargin = ThemePalette.dp(ctx, 4);
            sendingWrap.addView(pb, pbLp);

            TextView sendingTv = new TextView(ctx);
            sendingTv.setText("发送中");
            sendingTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
            sendingTv.setTextColor(palette.faint);
            sendingWrap.addView(sendingTv);
        } else if (("error".equals(st) || "failed".equals(st)) && !TurnPresentation.unstarted(msg)) {
            boolean waiting = TurnPresentation.waiting(msg);
            int tone = waiting ? palette.warning : palette.danger;
            LinearLayout retryWrap = new LinearLayout(ctx);
            retryWrap.setOrientation(LinearLayout.HORIZONTAL);
            retryWrap.setGravity(Gravity.CENTER_VERTICAL);
            retryWrap.setClickable(true);
            retryWrap.setPadding(ThemePalette.dp(ctx, 6), ThemePalette.dp(ctx, 4),
                    ThemePalette.dp(ctx, 6), ThemePalette.dp(ctx, 4));
            retryWrap.setBackground(ThemePalette.rippleRounded(
                    0x00000000, 0, 0, ThemePalette.dp(ctx, 8), waiting ? palette.warningSoft : palette.dangerSoft));
            retryWrap.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticConfirm(v);
                    if (host != null) {
                        host.onRetryUserMessage(msg);
                    }
                }
            });
            LinearLayout.LayoutParams rwLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            rwLp.rightMargin = ThemePalette.dp(ctx, 6);
            rwLp.bottomMargin = ThemePalette.dp(ctx, 4);
            row.addView(retryWrap, rwLp);

            TextView excl = new TextView(ctx);
            excl.setText(waiting ? "…" : "!");
            excl.setGravity(Gravity.CENTER);
            excl.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            excl.setTypeface(Typeface.DEFAULT_BOLD);
            excl.setTextColor(0xFFFFFFFF);
            excl.setBackground(ThemePalette.circle(tone, 0, 0));
            LinearLayout.LayoutParams exLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18));
            exLp.rightMargin = ThemePalette.dp(ctx, 4);
            retryWrap.addView(excl, exLp);

            TextView retryLbl = new TextView(ctx);
            retryLbl.setText(waiting ? "稍后重发" : "点按重发");
            retryLbl.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            retryLbl.setTextColor(tone);
            retryWrap.addView(retryLbl);
        }

        // Right column: media attachments + text bubble
        LinearLayout contentCol = new LinearLayout(ctx);
        contentCol.setOrientation(LinearLayout.VERTICAL);
        contentCol.setGravity(Gravity.END);
        row.addView(contentCol, new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));

        if (msg.media != null && !msg.media.isEmpty()) {
            contentCol.addView(buildMediaListView(msg.media, true, maxW));
        }

        if (msg.text != null && !msg.text.isEmpty()) {
            // Exact web-react .oc-user-bubble: #FFFFFF (light) / #242428 (dark), 1dp fine border,
            // bottom-right subtle corner tuck [12, 12, 12, 12, 4, 4, 12, 12] dp, soft shadow in light mode only.
            float r12 = ThemePalette.dp(ctx, 12);
            float r4 = ThemePalette.dp(ctx, 4);
            float[] radii = new float[] { r12, r12, r12, r12, r4, r4, r12, r12 };

            TextView bubble = new TextView(ctx);
            bubble.setText(msg.text);
            bubble.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
            bubble.setTextColor(palette.fg);
            bubble.setLineSpacing(0f, 1.52f);
            bubble.setMaxWidth(maxW);
            bubble.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 10),
                    ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 10));
            bubble.setBackground(ThemePalette.roundedRadii(palette.bubble, palette.border, stroke1, radii));
            if (Build.VERSION.SDK_INT >= 21) {
                bubble.setElevation(palette.dark ? 0f : ThemePalette.dp(ctx, 1.5f));
            }
            bubble.setLongClickable(true);
            bubble.setOnLongClickListener(new OnLongClickListener() {
                @Override
                public boolean onLongClick(View v) {
                    ThemePalette.hapticLight(v);
                    showMessageActionSheet(msg, true, msg.text);
                    return true;
                }
            });
            contentCol.addView(bubble, new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));
        }
    }

    private void renderSystemMessage(LinearLayout container, Models.ChatMessage msg) {
        Context ctx = getContext();
        container.setGravity(Gravity.CENTER_HORIZONTAL);
        TextView tv = new TextView(ctx);
        tv.setText(msg.text == null ? "" : msg.text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        tv.setTextColor(palette.faint);
        tv.setGravity(Gravity.CENTER);
        tv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 5),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 5));
        tv.setBackground(ThemePalette.rounded(palette.hover, 0, 0, ThemePalette.dp(ctx, 999)));
        container.addView(tv, new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));
    }

    private void renderAssistantMessage(final MessageHolder holder, final Models.ChatMessage msg, boolean isLastAssistant) {
        Context ctx = getContext();
        holder.container.setGravity(Gravity.START);

        // 1. Thinking Disclosure Card
        if (msg.thinkingText != null && !msg.thinkingText.trim().isEmpty()) {
            holder.container.addView(buildThinkingCard(holder, msg));
        }

        // 2. Consolidated minimalist tools capsule (zero raw JSON / logs / English toolName)
        if (msg.tools != null && !msg.tools.isEmpty()) {
            holder.container.addView(buildConsolidatedToolsCard(holder, msg));
        }

        // 3. Full Markdown Prose, Tables, UI Cards & Code Blocks (via LRU cache)
        List<Models.OptionGroup> collectedOptions = new ArrayList<Models.OptionGroup>();
        if (msg.optionGroups != null && !msg.optionGroups.isEmpty()) {
            collectedOptions.addAll(msg.optionGroups);
        }

        MarkdownParser.ParsedAssistant parsed = null;
        if (msg.text != null && !msg.text.trim().isEmpty()) {
            parsed = getParsedAssistant(holder.key, msg.text);
            if (parsed != null && parsed.blocks != null && !parsed.blocks.isEmpty()) {
                for (int i = 0; i < parsed.blocks.size(); i++) {
                    View blockView = buildMarkdownBlockView(parsed.blocks.get(i), msg.streaming, holder.key + "_blk_" + i);
                    if (blockView != null) {
                        holder.container.addView(blockView);
                    }
                }
            } else {
                holder.container.addView(buildParagraphView(msg.text));
            }
            if (collectedOptions.isEmpty() && parsed != null && parsed.optionGroups != null) {
                collectedOptions.addAll(parsed.optionGroups);
            }
        }

        // 3.5 Assistant Multimodal Media Attachments (images + video + audio + files)
        if (msg.media != null && !msg.media.isEmpty()) {
            int maxW = Math.round(getReadingColumnWidthPx() * 0.86f);
            holder.container.addView(buildMediaListView(msg.media, false, maxW));
        }

        // 4. Interactive Options Cards
        if (!collectedOptions.isEmpty()) {
            for (int i = 0; i < collectedOptions.size(); i++) {
                String cardKey = holder.key + "_opt_" + i;
                holder.container.addView(buildOptionGroupCard(holder, msg, collectedOptions.get(i), cardKey));
            }
        }

        // 5. Permission / AskUserQuestion Approval Card
        if (msg.permission != null) {
            holder.container.addView(buildPermissionCard(holder, msg, msg.permission));
        }

        // 6. Fatal Turn / Auth Error Notice with Retry button
        if (msg.errorMessage != null && !msg.errorMessage.trim().isEmpty()) {
            holder.container.addView(buildErrorBannerCard(msg));
        }

        // 7. Minimalist Bottom Action Bar (Copy Full + Regenerate on last assistant message)
        boolean hasCopyableText = msg.text != null && !msg.text.trim().isEmpty();
        boolean showRegen = isLastAssistant && !isStreaming && host != null && TurnPresentation.canRegenerate(msg);
        final String fullCopyText = (parsed != null && parsed.cleanedMarkdown != null && !parsed.cleanedMarkdown.trim().isEmpty())
                ? parsed.cleanedMarkdown.trim()
                : (msg.text == null ? "" : msg.text.trim());
        if (!msg.streaming && (hasCopyableText || showRegen)) {
            holder.container.addView(buildAssistantActionBar(msg, fullCopyText, hasCopyableText, showRegen));
        }
        if (!msg.streaming && (hasCopyableText || showRegen)) {
            holder.container.setLongClickable(true);
            holder.container.setOnLongClickListener(new OnLongClickListener() {
                @Override
                public boolean onLongClick(View v) {
                    ThemePalette.hapticLight(v);
                    showMessageActionSheet(msg, false, fullCopyText);
                    return true;
                }
            });
        } else {
            holder.container.setOnLongClickListener(null);
            holder.container.setLongClickable(false);
        }
    }

    private void fillComposerAndFocus(String text) {
        if (composerInput == null) {
            return;
        }
        composerInput.setText(text == null ? "" : text);
        composerInput.setSelection(composerInput.getText().length());
        composerInput.requestFocus();
        composerInput.postDelayed(new Runnable() {
            @Override
            public void run() {
                try {
                    InputMethodManager imm = (InputMethodManager) getContext().getSystemService(Context.INPUT_METHOD_SERVICE);
                    if (imm != null) {
                        imm.showSoftInput(composerInput, InputMethodManager.SHOW_IMPLICIT);
                    }
                } catch (Exception ignored) {
                }
            }
        }, 80L);
    }

    private void showMessageActionSheet(final Models.ChatMessage msg,
                                        final boolean isUser,
                                        final String cleanText) {
        final Context ctx = getContext();
        final Dialog dialog = new Dialog(ctx, R.style.ClarvyBottomSheetDialog);
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float r20 = ThemePalette.dp(ctx, 20);
        float rMd = ThemePalette.dp(ctx, 11);
        float rFull = ThemePalette.dp(ctx, 999);
        int dp16 = ThemePalette.dp(ctx, 16);
        int dp12 = ThemePalette.dp(ctx, 12);
        int dp20 = ThemePalette.dp(ctx, 20);

        FrameLayout outer = new FrameLayout(ctx);
        outer.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
            }
        });

        LinearLayout sheet = new LinearLayout(ctx);
        sheet.setOrientation(LinearLayout.VERTICAL);
        sheet.setClickable(true);
        sheet.setPadding(dp16, dp12, dp16, dp20 + bottomNavInset);
        sheet.setBackground(ThemePalette.roundedRadii(
                palette.elevated, palette.border, stroke1,
                new float[] { r20, r20, r20, r20, 0, 0, 0, 0 }));
        FrameLayout.LayoutParams sLp = new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        sLp.gravity = Gravity.BOTTOM;
        outer.addView(sheet, sLp);

        View handle = new View(ctx);
        handle.setBackground(ThemePalette.rounded(palette.borderStrong, 0, 0, rFull));
        LinearLayout.LayoutParams hLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 4));
        hLp.gravity = Gravity.CENTER_HORIZONTAL;
        hLp.bottomMargin = dp12;
        sheet.addView(handle, hLp);

        final String safeCopy = cleanText == null ? "" : cleanText.trim();
        if (!safeCopy.isEmpty()) {
            sheet.addView(buildMsgSheetItem(ctx, isUser ? "复制内容" : "复制干净正文", palette.fg, rMd, new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticConfirm(v);
                    dialog.dismiss();
                    copyTextToClipboard(safeCopy);
                    Toast.makeText(ctx, "已复制", Toast.LENGTH_SHORT).show();
                }
            }));

            sheet.addView(buildMsgSheetItem(ctx, "自由选词复制", palette.fg, rMd, new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    dialog.dismiss();
                    showSelectableTextDialog(safeCopy);
                }
            }));
        }

        if (isUser) {
            if (!safeCopy.isEmpty()) {
                sheet.addView(buildMsgSheetItem(ctx, "编辑并重发", palette.fg, rMd, new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        ThemePalette.hapticLight(v);
                        dialog.dismiss();
                        fillComposerAndFocus(safeCopy);
                    }
                }));
            }
            if (!isStreaming && host != null && !TurnPresentation.unstarted(msg)) {
                sheet.addView(buildMsgSheetItem(ctx, TurnPresentation.waiting(msg) ? "稍后重发" : "立即重发", palette.accent, rMd, new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        ThemePalette.hapticConfirm(v);
                        dialog.dismiss();
                        userNearBottom = true;
                        host.onRetryUserMessage(msg);
                    }
                }));
            }
        } else if (!isStreaming && host != null && TurnPresentation.canRegenerate(msg)) {
            sheet.addView(buildMsgSheetItem(ctx, "重新生成回复", palette.accent, rMd, new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticConfirm(v);
                    dialog.dismiss();
                    host.onRegenerateMessage(msg);
                }
            }));
        }

        dialog.setContentView(outer);
        Window w = dialog.getWindow();
        if (w != null) {
            w.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
        }
        dialog.show();
    }

    private TextView buildMsgSheetItem(Context ctx, String label, int color, float radius, OnClickListener listener) {
        TextView tv = new TextView(ctx);
        tv.setText(label);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        tv.setTextColor(color);
        tv.setGravity(Gravity.CENTER_VERTICAL);
        tv.setMinimumHeight(ThemePalette.dp(ctx, 48));
        tv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
        tv.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, radius, palette.active));
        tv.setOnClickListener(listener);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = ThemePalette.dp(ctx, 4);
        tv.setLayoutParams(lp);
        return tv;
    }

    private void showSelectableTextDialog(String text) {
        final Context ctx = getContext();
        final Dialog dialog = new Dialog(ctx, R.style.ClarvyBottomSheetDialog);
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        int dp16 = ThemePalette.dp(ctx, 16);
        int dp20 = ThemePalette.dp(ctx, 20);
        float r18 = ThemePalette.dp(ctx, 18);

        FrameLayout outer = new FrameLayout(ctx);
        outer.setPadding(dp16, dp20, dp16, dp20);
        outer.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
            }
        });

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setClickable(true);
        card.setPadding(dp16, dp16, dp16, dp16);
        card.setBackground(ThemePalette.rounded(palette.elevated, palette.border, stroke1, r18));
        FrameLayout.LayoutParams cLp = new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cLp.gravity = Gravity.CENTER;
        outer.addView(card, cLp);

        TextView header = new TextView(ctx);
        header.setText("长按文字可自由选择复制");
        header.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        header.setTextColor(palette.faint);
        LinearLayout.LayoutParams hLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        hLp.bottomMargin = ThemePalette.dp(ctx, 10);
        card.addView(header, hLp);

        ScrollView sv = new ScrollView(ctx);
        TextView tv = new TextView(ctx);
        tv.setText(text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        tv.setTextColor(palette.fg);
        tv.setLineSpacing(0f, 1.55f);
        tv.setTextIsSelectable(true);
        sv.addView(tv, new ScrollView.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
        DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
        card.addView(sv, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, Math.min(ThemePalette.dp(ctx, 360), Math.round(dm.heightPixels * 0.55f))));

        dialog.setContentView(outer);
        Window w = dialog.getWindow();
        if (w != null) {
            w.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
        }
        dialog.show();
    }

    private View buildAssistantActionBar(final Models.ChatMessage msg,
                                         final String copyContent,
                                         boolean showCopy,
                                         boolean showRegenerate) {
        Context ctx = getContext();
        float rMd = ThemePalette.dp(ctx, 8);

        LinearLayout bar = new LinearLayout(ctx);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams barLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        barLp.topMargin = ThemePalette.dp(ctx, 2);
        bar.setLayoutParams(barLp);

        if (showCopy) {
            LinearLayout copyBtn = new LinearLayout(ctx);
            copyBtn.setOrientation(LinearLayout.HORIZONTAL);
            copyBtn.setGravity(Gravity.CENTER_VERTICAL);
            copyBtn.setClickable(true);
            copyBtn.setPadding(ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 5),
                    ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 5));
            copyBtn.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rMd, palette.active));

            final ImageView copyIv = new ImageView(ctx);
            copyIv.setImageResource(R.drawable.ic_copy);
            copyIv.setColorFilter(palette.faint, PorterDuff.Mode.SRC_IN);
            LinearLayout.LayoutParams ivLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 13), ThemePalette.dp(ctx, 13));
            ivLp.rightMargin = ThemePalette.dp(ctx, 4);
            copyBtn.addView(copyIv, ivLp);

            final TextView copyTv = new TextView(ctx);
            copyTv.setText("复制全文");
            copyTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            copyTv.setTextColor(palette.faint);
            copyBtn.addView(copyTv);

            copyBtn.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticConfirm(v);
                    copyTextToClipboard(copyContent);
                    copyIv.setImageResource(R.drawable.ic_check);
                    copyIv.setColorFilter(palette.success, PorterDuff.Mode.SRC_IN);
                    copyTv.setText(R.string.chat_copied);
                    copyTv.setTextColor(palette.success);
                    mainHandler.postDelayed(new Runnable() {
                        @Override
                        public void run() {
                            copyIv.setImageResource(R.drawable.ic_copy);
                            copyIv.setColorFilter(palette.faint, PorterDuff.Mode.SRC_IN);
                            copyTv.setText("复制全文");
                            copyTv.setTextColor(palette.faint);
                        }
                    }, 1500L);
                }
            });
            LinearLayout.LayoutParams cbLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            cbLp.rightMargin = ThemePalette.dp(ctx, 6);
            bar.addView(copyBtn, cbLp);
        }

        if (showRegenerate) {
            TextView regenBtn = new TextView(ctx);
            regenBtn.setText("↻ 重新生成");
            regenBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            regenBtn.setTextColor(palette.faint);
            regenBtn.setClickable(true);
            regenBtn.setPadding(ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 5),
                    ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 5));
            regenBtn.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rMd, palette.active));
            regenBtn.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    if (host != null) {
                        host.onRegenerateMessage(msg);
                    }
                }
            });
            bar.addView(regenBtn, new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));
        }

        return bar;
    }

    private static boolean isImageAttachment(Models.MediaAttachment att) {
        if (att == null) {
            return false;
        }
        if ("image".equalsIgnoreCase(att.kind)) {
            return true;
        }
        if (att.mimeType != null && att.mimeType.toLowerCase(Locale.US).startsWith("image/")) {
            return true;
        }
        if (att.filename != null) {
            String lower = att.filename.toLowerCase(Locale.US);
            if (lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg")
                    || lower.endsWith(".webp") || lower.endsWith(".gif")) {
                return true;
            }
        }
        return false;
    }

    private View buildMediaListView(List<Models.MediaAttachment> mediaList, boolean alignEnd, int maxW) {
        Context ctx = getContext();
        LinearLayout mediaWrap = new LinearLayout(ctx);
        mediaWrap.setOrientation(LinearLayout.VERTICAL);
        mediaWrap.setGravity(alignEnd ? Gravity.END : Gravity.START);
        LinearLayout.LayoutParams mwLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        mwLp.bottomMargin = ThemePalette.dp(ctx, 8);
        mediaWrap.setLayoutParams(mwLp);

        for (int i = 0; i < mediaList.size(); i++) {
            Models.MediaAttachment att = mediaList.get(i);
            if (att == null) {
                continue;
            }
            if (isImageAttachment(att) && att.url != null && !att.url.trim().isEmpty()) {
                mediaWrap.addView(buildImageThumbnailCard(att, maxW));
            } else if (isVideoAttachment(att) && att.url != null && !att.url.trim().isEmpty()) {
                mediaWrap.addView(buildVideoAttachmentCard(att, maxW));
            } else if (isAudioAttachment(att) && att.url != null && !att.url.trim().isEmpty()) {
                mediaWrap.addView(buildAudioAttachmentCard(att, maxW));
            } else {
                mediaWrap.addView(buildFileAttachmentCard(att, maxW));
            }
        }
        return mediaWrap;
    }

    private static boolean isVideoAttachment(Models.MediaAttachment att) {
        if (att == null) {
            return false;
        }
        if ("video".equalsIgnoreCase(att.kind)) {
            return true;
        }
        if (att.mimeType != null && att.mimeType.trim().toLowerCase(Locale.US).startsWith("video/")) {
            return true;
        }
        String src = (att.filename != null && !att.filename.isEmpty()) ? att.filename : (att.url != null ? att.url : "");
        String lower = src.toLowerCase(Locale.US);
        int q = lower.indexOf('?');
        if (q >= 0) lower = lower.substring(0, q);
        return lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".mov")
                || lower.endsWith(".m4v") || lower.endsWith(".mkv");
    }

    private static boolean isAudioAttachment(Models.MediaAttachment att) {
        if (att == null) {
            return false;
        }
        if ("audio".equalsIgnoreCase(att.kind)) {
            return true;
        }
        if (att.mimeType != null && att.mimeType.trim().toLowerCase(Locale.US).startsWith("audio/")) {
            return true;
        }
        String src = (att.filename != null && !att.filename.isEmpty()) ? att.filename : (att.url != null ? att.url : "");
        String lower = src.toLowerCase(Locale.US);
        int q = lower.indexOf('?');
        if (q >= 0) lower = lower.substring(0, q);
        return lower.endsWith(".mp3") || lower.endsWith(".wav") || lower.endsWith(".ogg")
                || lower.endsWith(".oga") || lower.endsWith(".m4a") || lower.endsWith(".aac")
                || lower.endsWith(".flac");
    }

    /**
     * Native 16:9 dark-cover video delivery card (.oc-surface-card).
     * Tapping opens a fullscreen native VideoView dialog that cleanly stops and releases on dismiss.
     */
    private View buildVideoAttachmentCard(final Models.MediaAttachment att, int maxW) {
        final Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        final float r12 = ThemePalette.dp(ctx, 12);
        final String fname = (att.filename != null && !att.filename.isEmpty()) ? att.filename : "视频交付件.mp4";
        int cardW = Math.min(Math.max(ThemePalette.dp(ctx, 220), maxW), ThemePalette.dp(ctx, 360));
        int coverH = Math.round(cardW * 9f / 16f);

        LinearLayout shell = new LinearLayout(ctx);
        shell.setOrientation(LinearLayout.VERTICAL);
        shell.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, r12));
        if (Build.VERSION.SDK_INT >= 21) {
            shell.setElevation(palette.dark ? 0f : ThemePalette.dp(ctx, 1.5f));
            shell.setOutlineProvider(new ViewOutlineProvider() {
                @Override
                public void getOutline(View view, Outline outline) {
                    outline.setRoundRect(0, 0, view.getWidth(), view.getHeight(), r12);
                }
            });
            shell.setClipToOutline(true);
        }
        LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(cardW, LayoutParams.WRAP_CONTENT);
        sLp.bottomMargin = ThemePalette.dp(ctx, 8);
        shell.setLayoutParams(sLp);

        // 16:9 Deep slate cover stage with frosted circular play button + filename badge
        FrameLayout cover = new FrameLayout(ctx);
        GradientDrawable coverBg = new GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                new int[] { 0xFF1E293B, 0xFF0F172A });
        cover.setBackground(coverBg);
        cover.setClickable(true);
        shell.addView(cover, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, coverH));

        FrameLayout playBtn = new FrameLayout(ctx);
        playBtn.setBackground(ThemePalette.circle(0xAA161618, 0x44FFFFFF, stroke1));
        FrameLayout.LayoutParams pbLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 50), ThemePalette.dp(ctx, 50));
        pbLp.gravity = Gravity.CENTER;
        cover.addView(playBtn, pbLp);

        ImageView playIv = new ImageView(ctx);
        playIv.setImageResource(R.drawable.ic_play);
        playIv.setColorFilter(0xFFFFFFFF, PorterDuff.Mode.SRC_IN);
        FrameLayout.LayoutParams piLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 22), ThemePalette.dp(ctx, 22));
        piLp.gravity = Gravity.CENTER;
        piLp.leftMargin = ThemePalette.dp(ctx, 2);
        playBtn.addView(playIv, piLp);

        String metaTag = formatAttachmentMeta(att);
        TextView badgeTv = new TextView(ctx);
        badgeTv.setText(metaTag.isEmpty() ? "MP4 · 点按播放" : ("视频 · " + metaTag));
        badgeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        badgeTv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        badgeTv.setTextColor(0xFFF5F5F4);
        badgeTv.setPadding(ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 3),
                ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 3));
        badgeTv.setBackground(ThemePalette.rounded(0x99111112, 0x2AFFFFFF, stroke1, ThemePalette.dp(ctx, 999)));
        FrameLayout.LayoutParams bdgLp = new FrameLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        bdgLp.gravity = Gravity.BOTTOM | Gravity.START;
        bdgLp.leftMargin = ThemePalette.dp(ctx, 10);
        bdgLp.bottomMargin = ThemePalette.dp(ctx, 9);
        cover.addView(badgeTv, bdgLp);

        // Footer bar: filename + download button
        LinearLayout foot = new LinearLayout(ctx);
        foot.setOrientation(LinearLayout.HORIZONTAL);
        foot.setGravity(Gravity.CENTER_VERTICAL);
        foot.setPadding(ThemePalette.dp(ctx, 11), ThemePalette.dp(ctx, 8),
                ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 8));
        shell.addView(foot, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        TextView nameTv = new TextView(ctx);
        nameTv.setText(fname);
        nameTv.setSingleLine(true);
        nameTv.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        nameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        nameTv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        nameTv.setTextColor(palette.fg);
        foot.addView(nameTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        LinearLayout dlBtn = new LinearLayout(ctx);
        dlBtn.setOrientation(LinearLayout.HORIZONTAL);
        dlBtn.setGravity(Gravity.CENTER_VERTICAL);
        dlBtn.setClickable(true);
        dlBtn.setPadding(ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 4),
                ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 4));
        dlBtn.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, ThemePalette.dp(ctx, 7), palette.active));
        dlBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                triggerAttachmentDownload(att);
            }
        });
        foot.addView(dlBtn);

        ImageView dlIv = new ImageView(ctx);
        dlIv.setImageResource(R.drawable.ic_download);
        dlIv.setColorFilter(palette.muted, PorterDuff.Mode.SRC_IN);
        LinearLayout.LayoutParams diLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14));
        diLp.rightMargin = ThemePalette.dp(ctx, 4);
        dlBtn.addView(dlIv, diLp);

        TextView dlTv = new TextView(ctx);
        dlTv.setText("下载");
        dlTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        dlTv.setTextColor(palette.muted);
        dlBtn.addView(dlTv);

        cover.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                final String raw = att.url == null ? "" : att.url.trim();
                if (raw.isEmpty()) {
                    return;
                }
                if (MarkdownParser.isSignableContainerPath(raw)) {
                    Toast.makeText(ctx, "正在加载视频…", Toast.LENGTH_SHORT).show();
                    resolveMediaUrlAsync(raw, new MediaSignCallback() {
                        @Override
                        public void onSigned(String signedUrl) {
                            showFullscreenVideoDialog(signedUrl, fname, att);
                        }

                        @Override
                        public void onFailed() {
                            Toast.makeText(ctx, "暂时无法播放该视频，请稍后重试", Toast.LENGTH_SHORT).show();
                        }
                    });
                } else {
                    showFullscreenVideoDialog(raw, fname, att);
                }
            }
        });

        return shell;
    }

    private void showFullscreenVideoDialog(final String videoUrl, final String title, final Models.MediaAttachment att) {
        if (videoUrl == null || videoUrl.trim().isEmpty()) {
            return;
        }
        releaseActiveMediaPlayers();
        final Context ctx = getContext();
        final Dialog dialog = new Dialog(ctx, android.R.style.Theme_Black_NoTitleBar_Fullscreen);

        FrameLayout root = new FrameLayout(ctx);
        root.setBackgroundColor(0xFF0C0C0E);

        final VideoView vv = new VideoView(ctx);
        FrameLayout.LayoutParams vvLp = new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        vvLp.gravity = Gravity.CENTER;
        root.addView(vv, vvLp);

        final ProgressBar spinner = new ProgressBar(ctx);
        ThemePalette.tintProgress(spinner, 0xFFFFFFFF);
        FrameLayout.LayoutParams spLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 36));
        spLp.gravity = Gravity.CENTER;
        root.addView(spinner, spLp);

        // Top glass header with safe-area padding
        LinearLayout topBar = new LinearLayout(ctx);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10) + topInset,
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
        topBar.setBackgroundColor(0xB8141416);
        FrameLayout.LayoutParams tbLp = new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        tbLp.gravity = Gravity.TOP;
        root.addView(topBar, tbLp);

        FrameLayout backBtn = new FrameLayout(ctx);
        backBtn.setClickable(true);
        backBtn.setBackground(ThemePalette.rippleRounded(0x28FFFFFF, 0, 0, ThemePalette.dp(ctx, 999), 0x44FFFFFF));
        backBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
            }
        });
        LinearLayout.LayoutParams bkLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 36));
        bkLp.rightMargin = ThemePalette.dp(ctx, 10);
        topBar.addView(backBtn, bkLp);

        ImageView backIv = new ImageView(ctx);
        backIv.setImageResource(R.drawable.ic_back);
        backIv.setColorFilter(0xFFFFFFFF, PorterDuff.Mode.SRC_IN);
        FrameLayout.LayoutParams biLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18));
        biLp.gravity = Gravity.CENTER;
        backBtn.addView(backIv, biLp);

        TextView titleTv = new TextView(ctx);
        titleTv.setText(title == null || title.isEmpty() ? "视频播放" : title);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        titleTv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        titleTv.setTextColor(0xFFF5F5F4);
        titleTv.setSingleLine(true);
        titleTv.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        topBar.addView(titleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        FrameLayout dlBtn = new FrameLayout(ctx);
        dlBtn.setClickable(true);
        dlBtn.setBackground(ThemePalette.rippleRounded(0x28FFFFFF, 0, 0, ThemePalette.dp(ctx, 999), 0x44FFFFFF));
        dlBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                triggerAttachmentDownload(att);
            }
        });
        topBar.addView(dlBtn, new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 36)));

        ImageView dlIv = new ImageView(ctx);
        dlIv.setImageResource(R.drawable.ic_download);
        dlIv.setColorFilter(0xFFFFFFFF, PorterDuff.Mode.SRC_IN);
        FrameLayout.LayoutParams diLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18));
        diLp.gravity = Gravity.CENTER;
        dlBtn.addView(dlIv, diLp);

        MediaController mc = new MediaController(ctx);
        mc.setAnchorView(vv);
        vv.setMediaController(mc);
        vv.setOnPreparedListener(new MediaPlayer.OnPreparedListener() {
            @Override
            public void onPrepared(MediaPlayer mp) {
                spinner.setVisibility(GONE);
                vv.start();
            }
        });
        vv.setOnErrorListener(new MediaPlayer.OnErrorListener() {
            @Override
            public boolean onError(MediaPlayer mp, int what, int extra) {
                spinner.setVisibility(GONE);
                Toast.makeText(ctx, "视频播放失败，可尝试下载后打开", Toast.LENGTH_SHORT).show();
                return true;
            }
        });

        dialog.setOnDismissListener(new android.content.DialogInterface.OnDismissListener() {
            @Override
            public void onDismiss(android.content.DialogInterface d) {
                try {
                    vv.stopPlayback();
                } catch (Exception ignored) {
                }
                if (activeVideoView == vv) {
                    activeVideoView = null;
                }
                if (activeVideoDialog == dialog) {
                    activeVideoDialog = null;
                }
            }
        });

        activeVideoDialog = dialog;
        activeVideoView = vv;

        dialog.setContentView(root);
        Window w = dialog.getWindow();
        if (w != null) {
            w.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
        }
        dialog.show();
        vv.setVideoURI(Uri.parse(videoUrl.trim()));
    }

    /**
     * Compact native inline audio delivery card (.oc-surface-card) backed by Android MediaPlayer.
     * Enforces single active player instance and releases cleanly on pause/complete/session switch/destroy.
     */
    private View buildAudioAttachmentCard(final Models.MediaAttachment att, int maxW) {
        final Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float r12 = ThemePalette.dp(ctx, 12);
        final String fname = (att.filename != null && !att.filename.isEmpty()) ? att.filename : "音频文件";
        final String audioKey = (att.url != null ? att.url.trim() : fname);
        int cardW = Math.min(Math.max(ThemePalette.dp(ctx, 236), maxW), ThemePalette.dp(ctx, 360));

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.HORIZONTAL);
        card.setGravity(Gravity.CENTER_VERTICAL);
        card.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 9),
                ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 9));
        card.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, r12));
        if (Build.VERSION.SDK_INT >= 21 && !palette.dark) {
            card.setElevation(ThemePalette.dp(ctx, 1));
        }
        LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(cardW, LayoutParams.WRAP_CONTENT);
        cLp.bottomMargin = ThemePalette.dp(ctx, 6);
        card.setLayoutParams(cLp);

        final FrameLayout playBtn = new FrameLayout(ctx);
        playBtn.setClickable(true);
        playBtn.setBackground(ThemePalette.rippleRounded(
                palette.accentSoft, 0, 0, ThemePalette.dp(ctx, 999), palette.active));
        LinearLayout.LayoutParams pbLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 36));
        pbLp.rightMargin = ThemePalette.dp(ctx, 10);
        card.addView(playBtn, pbLp);

        final ImageView playIv = new ImageView(ctx);
        playIv.setImageResource(R.drawable.ic_play);
        playIv.setColorFilter(palette.accent, PorterDuff.Mode.SRC_IN);
        FrameLayout.LayoutParams piLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 16));
        piLp.gravity = Gravity.CENTER;
        playBtn.addView(playIv, piLp);

        LinearLayout midCol = new LinearLayout(ctx);
        midCol.setOrientation(LinearLayout.VERTICAL);
        card.addView(midCol, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        TextView nameTv = new TextView(ctx);
        nameTv.setText(fname);
        nameTv.setSingleLine(true);
        nameTv.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        nameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        nameTv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        nameTv.setTextColor(palette.fg);
        midCol.addView(nameTv);

        LinearLayout progRow = new LinearLayout(ctx);
        progRow.setOrientation(LinearLayout.HORIZONTAL);
        progRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams prLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        prLp.topMargin = ThemePalette.dp(ctx, 4);
        midCol.addView(progRow, prLp);

        final SeekBar seekBar = new SeekBar(ctx);
        seekBar.setMax(1000);
        seekBar.setProgress(0);
        seekBar.setPadding(0, 0, 0, 0);
        seekBar.setEnabled(false);
        LinearLayout.LayoutParams sbLp = new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 18), 1f);
        sbLp.rightMargin = ThemePalette.dp(ctx, 6);
        progRow.addView(seekBar, sbLp);

        final TextView timeTv = new TextView(ctx);
        timeTv.setText("00:00");
        timeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        timeTv.setTextColor(palette.faint);
        ThemePalette.applyTnum(timeTv);
        progRow.addView(timeTv);

        ImageView dlIv = new ImageView(ctx);
        dlIv.setImageResource(R.drawable.ic_download);
        dlIv.setColorFilter(palette.muted, PorterDuff.Mode.SRC_IN);
        int dlPad = ThemePalette.dp(ctx, 6);
        dlIv.setPadding(dlPad, dlPad, dlPad, dlPad);
        dlIv.setClickable(true);
        dlIv.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, ThemePalette.dp(ctx, 999), palette.active));
        dlIv.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                triggerAttachmentDownload(att);
            }
        });
        LinearLayout.LayoutParams dlLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 30), ThemePalette.dp(ctx, 30));
        dlLp.leftMargin = ThemePalette.dp(ctx, 4);
        card.addView(dlIv, dlLp);

        final Runnable resetThisRow = new Runnable() {
            @Override
            public void run() {
                playIv.setImageResource(R.drawable.ic_play);
                seekBar.setProgress(0);
                seekBar.setEnabled(false);
                timeTv.setText("00:00");
            }
        };

        seekBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override
            public void onProgressChanged(SeekBar bar, int progress, boolean fromUser) {
                if (fromUser && activeAudioPlayer != null && audioKey.equals(activeAudioKey)) {
                    try {
                        int dur = activeAudioPlayer.getDuration();
                        if (dur > 0) {
                            int target = (int) ((long) dur * progress / 1000L);
                            activeAudioPlayer.seekTo(target);
                            timeTv.setText(formatMediaClock(target) + " / " + formatMediaClock(dur));
                        }
                    } catch (Exception ignored) {
                    }
                }
            }

            @Override
            public void onStartTrackingTouch(SeekBar bar) {}

            @Override
            public void onStopTrackingTouch(SeekBar bar) {}
        });

        playBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                // Toggle pause/resume if this audio is already active
                if (activeAudioPlayer != null && audioKey.equals(activeAudioKey)) {
                    try {
                        if (activeAudioPlayer.isPlaying()) {
                            activeAudioPlayer.pause();
                            playIv.setImageResource(R.drawable.ic_play);
                            if (activeAudioProgressRunnable != null) {
                                mainHandler.removeCallbacks(activeAudioProgressRunnable);
                            }
                        } else {
                            activeAudioPlayer.start();
                            playIv.setImageResource(R.drawable.ic_pause);
                            if (activeAudioProgressRunnable != null) {
                                mainHandler.post(activeAudioProgressRunnable);
                            }
                        }
                        return;
                    } catch (Exception ignored) {
                        releaseActiveMediaPlayers();
                    }
                }

                releaseActiveMediaPlayers();
                final String rawUrl = att.url == null ? "" : att.url.trim();
                if (rawUrl.isEmpty()) {
                    return;
                }
                timeTv.setText("加载中…");
                resolveMediaUrlAsync(rawUrl, new MediaSignCallback() {
                    @Override
                    public void onSigned(String signedUrl) {
                        startInlineAudioPlayer(signedUrl, audioKey, playIv, seekBar, timeTv, resetThisRow);
                    }

                    @Override
                    public void onFailed() {
                        timeTv.setText("00:00");
                        Toast.makeText(ctx, "暂时无法播放该音频", Toast.LENGTH_SHORT).show();
                    }
                });
            }
        });

        return card;
    }

    @SuppressWarnings("deprecation")
    private void startInlineAudioPlayer(String streamUrl, final String audioKey,
                                        final ImageView playIv, final SeekBar seekBar,
                                        final TextView timeTv, final Runnable resetUi) {
        releaseActiveMediaPlayers();
        final MediaPlayer mp = new MediaPlayer();
        activeAudioPlayer = mp;
        activeAudioKey = audioKey;
        activeAudioUiReset = resetUi;
        try {
            mp.setAudioStreamType(AudioManager.STREAM_MUSIC);
            mp.setDataSource(streamUrl);
            mp.setOnPreparedListener(new MediaPlayer.OnPreparedListener() {
                @Override
                public void onPrepared(MediaPlayer player) {
                    if (activeAudioPlayer != player) {
                        try {
                            player.release();
                        } catch (Exception ignored) {
                        }
                        return;
                    }
                    player.start();
                    playIv.setImageResource(R.drawable.ic_pause);
                    seekBar.setEnabled(true);
                    final Runnable tick = new Runnable() {
                        @Override
                        public void run() {
                            if (activeAudioPlayer != mp) {
                                return;
                            }
                            try {
                                int dur = mp.getDuration();
                                int pos = mp.getCurrentPosition();
                                if (dur > 0) {
                                    seekBar.setProgress((int) Math.min(1000L, Math.max(0L, (long) pos * 1000L / dur)));
                                    timeTv.setText(formatMediaClock(pos) + " / " + formatMediaClock(dur));
                                } else {
                                    timeTv.setText(formatMediaClock(pos));
                                }
                                if (mp.isPlaying()) {
                                    mainHandler.postDelayed(this, 250L);
                                }
                            } catch (Exception ignored) {
                            }
                        }
                    };
                    activeAudioProgressRunnable = tick;
                    mainHandler.post(tick);
                }
            });
            mp.setOnCompletionListener(new MediaPlayer.OnCompletionListener() {
                @Override
                public void onCompletion(MediaPlayer player) {
                    releaseActiveMediaPlayers();
                }
            });
            mp.setOnErrorListener(new MediaPlayer.OnErrorListener() {
                @Override
                public boolean onError(MediaPlayer player, int what, int extra) {
                    releaseActiveMediaPlayers();
                    Toast.makeText(getContext(), "音频播放失败，可尝试下载播放", Toast.LENGTH_SHORT).show();
                    return true;
                }
            });
            mp.prepareAsync();
        } catch (Exception e) {
            releaseActiveMediaPlayers();
            Toast.makeText(getContext(), "音频播放失败，可尝试下载播放", Toast.LENGTH_SHORT).show();
        }
    }

    private void triggerAttachmentDownload(final Models.MediaAttachment att) {
        if (att == null || att.url == null || att.url.trim().isEmpty()) {
            return;
        }
        final String raw = att.url.trim();
        if (MarkdownParser.isSignableContainerPath(raw)) {
            Toast.makeText(getContext(), "正在获取下载链接…", Toast.LENGTH_SHORT).show();
            resolveMediaUrlAsync(raw, new MediaSignCallback() {
                @Override
                public void onSigned(String signedUrl) {
                    if (host != null) {
                        host.onOpenOrDownloadMedia(att, signedUrl);
                    }
                }

                @Override
                public void onFailed() {
                    Toast.makeText(getContext(), "获取链接失败，请稍后重试", Toast.LENGTH_SHORT).show();
                }
            });
        } else if (host != null) {
            host.onOpenOrDownloadMedia(att, raw);
        }
    }

    private static String formatMediaClock(int ms) {
        int totalSec = Math.max(0, ms / 1000);
        int min = totalSec / 60;
        int sec = totalSec % 60;
        return String.format(Locale.US, "%02d:%02d", min, sec);
    }

    private void resolveMediaUrlAsync(final String rawUrl, final MediaSignCallback cb) {
        if (cb == null) {
            return;
        }
        if (rawUrl == null || rawUrl.trim().isEmpty()) {
            cb.onFailed();
            return;
        }
        final String trimmed = rawUrl.trim();
        if (!MarkdownParser.isSignableContainerPath(trimmed)) {
            cb.onSigned(trimmed);
            return;
        }
        SignedMediaEntry cached = signedMediaCache.get(trimmed);
        long now = System.currentTimeMillis();
        if (cached != null && cached.signedUrl != null && !cached.signedUrl.isEmpty()
                && now < cached.expiresAtMs - 30000L) {
            cb.onSigned(cached.signedUrl);
            return;
        }
        if (cached != null) {
            signedMediaCache.remove(trimmed);
        }
        if (host == null) {
            cb.onFailed();
            return;
        }
        host.onSignMediaUrl(trimmed, new MediaSignCallback() {
            @Override
            public void onSigned(String signedUrl) {
                if (signedUrl != null && !signedUrl.trim().isEmpty()) {
                    String cleanUrl = signedUrl.trim();
                    long expMs = inferSignedUrlExpiryMs(trimmed, cleanUrl);
                    signedMediaCache.put(trimmed, new SignedMediaEntry(cleanUrl, expMs));
                    cb.onSigned(cleanUrl);
                } else {
                    cb.onFailed();
                }
            }

            @Override
            public void onFailed() {
                cb.onFailed();
            }
        });
    }

    private static long inferSignedUrlExpiryMs(String rawPath, String signedUrl) {
        long now = System.currentTimeMillis();
        int q = signedUrl.indexOf('?');
        if (q >= 0) {
            String query = signedUrl.substring(q + 1);
            int start = 0;
            int n = query.length();
            while (start <= n) {
                int amp = query.indexOf('&', start);
                int end = amp >= 0 ? amp : n;
                int eq = query.indexOf('=', start);
                if (eq > start && eq < end) {
                    String k = query.substring(start, eq);
                    if ("exp".equalsIgnoreCase(k) || "expires".equalsIgnoreCase(k)) {
                        try {
                            long v = Long.parseLong(query.substring(eq + 1, end).trim());
                            if (v > 0L) {
                                long ms = v < 100000000000L ? (v * 1000L) : v;
                                if (ms > now + 35000L) {
                                    return ms;
                                }
                            }
                        } catch (NumberFormatException ignored) {
                        }
                    }
                }
                if (amp < 0) {
                    break;
                }
                start = amp + 1;
            }
        }
        String lower = rawPath.toLowerCase(Locale.US);
        boolean streaming = lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".mov")
                || lower.endsWith(".mp3") || lower.endsWith(".wav") || lower.endsWith(".m4a")
                || lower.endsWith(".ogg") || lower.endsWith(".aac");
        return now + (streaming ? (2L * 60L * 60L * 1000L) : (4L * 60L * 1000L));
    }

    private View buildImageThumbnailCard(final Models.MediaAttachment att, int maxW) {
        final Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        final float r12 = ThemePalette.dp(ctx, 12);
        final int thumbW = Math.min(ThemePalette.dp(ctx, 224), maxW);
        final int initH = ThemePalette.dp(ctx, 156);

        final FrameLayout frame = new FrameLayout(ctx);
        frame.setBackground(ThemePalette.rounded(palette.code, palette.border, stroke1, r12));
        if (Build.VERSION.SDK_INT >= 21) {
            frame.setOutlineProvider(new ViewOutlineProvider() {
                @Override
                public void getOutline(View view, Outline outline) {
                    outline.setRoundRect(0, 0, view.getWidth(), view.getHeight(), r12);
                }
            });
            frame.setClipToOutline(true);
        }
        LinearLayout.LayoutParams fLp = new LinearLayout.LayoutParams(thumbW, initH);
        fLp.bottomMargin = ThemePalette.dp(ctx, 6);
        frame.setLayoutParams(fLp);

        final ImageView iv = new ImageView(ctx);
        iv.setScaleType(ImageView.ScaleType.CENTER_CROP);
        frame.addView(iv, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        final ProgressBar spinner = new ProgressBar(ctx, null, android.R.attr.progressBarStyleSmall);
        ThemePalette.tintProgress(spinner, palette.accent);
        FrameLayout.LayoutParams spLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 22), ThemePalette.dp(ctx, 22));
        spLp.gravity = Gravity.CENTER;
        frame.addView(spinner, spLp);

        final TextView fallbackTv = new TextView(ctx);
        String fname = (att.filename != null && !att.filename.isEmpty()) ? att.filename : "图片附件";
        fallbackTv.setText(fname);
        fallbackTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        fallbackTv.setTextColor(palette.faint);
        fallbackTv.setGravity(Gravity.CENTER);
        fallbackTv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8));
        fallbackTv.setVisibility(GONE);
        FrameLayout.LayoutParams fbLp = new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        fbLp.gravity = Gravity.CENTER;
        frame.addView(fallbackTv, fbLp);

        final Bitmap[] loadedRef = new Bitmap[1];
        final String[] resolvedUrlRef = new String[] { att.url != null ? att.url.trim() : "" };
        if (imageLoader != null && att.url != null && !att.url.trim().isEmpty()) {
            final int maxDimPx = Math.max(thumbW * 2, ThemePalette.dp(ctx, 420));
            resolveMediaUrlAsync(att.url.trim(), new MediaSignCallback() {
                @Override
                public void onSigned(String signedUrl) {
                    resolvedUrlRef[0] = signedUrl;
                    imageLoader.load(signedUrl, maxDimPx, new AuthImageLoader.ImageCallback() {
                        @Override
                        public void onLoaded(Bitmap bitmap) {
                            spinner.setVisibility(GONE);
                            if (bitmap != null) {
                                loadedRef[0] = bitmap;
                                fallbackTv.setVisibility(GONE);
                                iv.setImageBitmap(bitmap);
                                int bw = bitmap.getWidth();
                                int bh = bitmap.getHeight();
                                if (bw > 0 && bh > 0) {
                                    int computedH = Math.round((float) thumbW * ((float) bh / (float) bw));
                                    int clampedH = Math.max(ThemePalette.dp(ctx, 100),
                                            Math.min(ThemePalette.dp(ctx, 240), computedH));
                                    ViewGroup.LayoutParams lp = frame.getLayoutParams();
                                    if (lp != null && lp.height != clampedH) {
                                        boolean wasNearBottom = userNearBottom;
                                        lp.height = clampedH;
                                        frame.setLayoutParams(lp);
                                        if (wasNearBottom) {
                                            scrollToBottom(false);
                                        }
                                    }
                                }
                            } else {
                                fallbackTv.setVisibility(VISIBLE);
                            }
                        }

                        @Override
                        public void onFailed() {
                            String rawKey = att.url != null ? att.url.trim() : "";
                            if (!rawKey.isEmpty()) {
                                signedMediaCache.remove(rawKey);
                                if (host != null) {
                                    host.onInvalidateSignedMediaUrl(rawKey);
                                }
                            }
                            spinner.setVisibility(GONE);
                            fallbackTv.setText("图片加载失败 · " + ((att.filename != null && !att.filename.isEmpty()) ? att.filename : "点击重试"));
                            fallbackTv.setVisibility(VISIBLE);
                        }
                    });
                }

                @Override
                public void onFailed() {
                    spinner.setVisibility(GONE);
                    fallbackTv.setText("图片签名失败 · " + ((att.filename != null && !att.filename.isEmpty()) ? att.filename : "文件"));
                    fallbackTv.setVisibility(VISIBLE);
                }
            });
        } else {
            spinner.setVisibility(GONE);
            fallbackTv.setVisibility(VISIBLE);
        }

        frame.setClickable(true);
        frame.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                Models.MediaAttachment viewAtt = new Models.MediaAttachment();
                viewAtt.kind = att.kind;
                viewAtt.filename = att.filename;
                viewAtt.mimeType = att.mimeType;
                viewAtt.size = att.size;
                viewAtt.url = resolvedUrlRef[0];
                showFullscreenImageDialog(viewAtt, loadedRef[0]);
            }
        });
        return frame;
    }

    private View buildFileAttachmentCard(final Models.MediaAttachment att, int maxW) {
        final Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float r12 = ThemePalette.dp(ctx, 12);

        String fname = (att.filename != null && !att.filename.isEmpty()) ? att.filename : "附件文件";
        String badgeLabel = extractFileBadge(fname, att.kind);
        int badgeColor = resolveFileBadgeColor(att.kind, badgeLabel);
        int badgeBg = ThemePalette.withAlpha(badgeColor, palette.dark ? 38 : 22);

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.HORIZONTAL);
        card.setGravity(Gravity.CENTER_VERTICAL);
        card.setPadding(ThemePalette.dp(ctx, 11), ThemePalette.dp(ctx, 10),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
        card.setBackground(ThemePalette.rippleRounded(palette.surface, palette.border, stroke1, r12, palette.active));
        LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        cLp.bottomMargin = ThemePalette.dp(ctx, 6);
        card.setLayoutParams(cLp);

        // File type badge box (e.g. PDF / DOCX / MP4 / ZIP)
        TextView badgeTv = new TextView(ctx);
        badgeTv.setText(badgeLabel);
        badgeTv.setGravity(Gravity.CENTER);
        badgeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        badgeTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
        badgeTv.setTextColor(badgeColor);
        badgeTv.setBackground(ThemePalette.rounded(badgeBg, 0, 0, ThemePalette.dp(ctx, 8)));
        LinearLayout.LayoutParams ibLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 40), ThemePalette.dp(ctx, 36));
        ibLp.rightMargin = ThemePalette.dp(ctx, 10);
        card.addView(badgeTv, ibLp);

        LinearLayout textCol = new LinearLayout(ctx);
        textCol.setOrientation(LinearLayout.VERTICAL);
        card.addView(textCol, new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));

        TextView nameTv = new TextView(ctx);
        nameTv.setText(fname);
        nameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        nameTv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        nameTv.setTextColor(palette.fg);
        nameTv.setSingleLine(true);
        nameTv.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        nameTv.setMaxWidth(Math.max(ThemePalette.dp(ctx, 130), maxW - ThemePalette.dp(ctx, 114)));
        textCol.addView(nameTv);

        String sub = formatAttachmentMeta(att);
        if (sub.isEmpty()) {
            if ("video".equalsIgnoreCase(att.kind)) {
                sub = "视频成品 · 点按播放或下载";
            } else if ("audio".equalsIgnoreCase(att.kind)) {
                sub = "音频文件 · 点按播放或下载";
            } else {
                sub = "点按下载或打开";
            }
        }
        TextView subTv = new TextView(ctx);
        subTv.setText(sub);
        subTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        subTv.setTextColor(palette.faint);
        subTv.setSingleLine(true);
        textCol.addView(subTv);

        ImageView dlIv = new ImageView(ctx);
        dlIv.setImageResource(R.drawable.ic_download);
        dlIv.setColorFilter(palette.muted, PorterDuff.Mode.SRC_IN);
        LinearLayout.LayoutParams dlLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18));
        dlLp.leftMargin = ThemePalette.dp(ctx, 10);
        card.addView(dlIv, dlLp);

        if (att.url != null && !att.url.trim().isEmpty()) {
            card.setClickable(true);
            card.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    final String raw = att.url.trim();
                    if (MarkdownParser.isSignableContainerPath(raw)) {
                        Toast.makeText(ctx, "正在获取下载链接…", Toast.LENGTH_SHORT).show();
                        resolveMediaUrlAsync(raw, new MediaSignCallback() {
                            @Override
                            public void onSigned(String signedUrl) {
                                if (host != null) {
                                    host.onOpenOrDownloadMedia(att, signedUrl);
                                } else {
                                    openExternalOrWorkbenchUrl(signedUrl);
                                }
                            }

                            @Override
                            public void onFailed() {
                                Toast.makeText(ctx, "无法获取文件签名链接，请稍后重试", Toast.LENGTH_SHORT).show();
                            }
                        });
                    } else if (host != null) {
                        host.onOpenOrDownloadMedia(att, raw);
                    } else {
                        openExternalOrWorkbenchUrl(raw);
                    }
                }
            });
        }
        return card;
    }

    private static String extractFileBadge(String filename, String kind) {
        if (filename != null) {
            int dot = filename.lastIndexOf('.');
            if (dot >= 0 && dot + 1 < filename.length()) {
                String ext = filename.substring(dot + 1).trim().toUpperCase(Locale.US);
                if (ext.length() >= 1 && ext.length() <= 4) {
                    return ext;
                }
                if (ext.length() > 4) {
                    return ext.substring(0, 4);
                }
            }
        }
        if ("video".equalsIgnoreCase(kind)) return "MP4";
        if ("audio".equalsIgnoreCase(kind)) return "AUDIO";
        if ("image".equalsIgnoreCase(kind)) return "IMG";
        return "FILE";
    }

    private int resolveFileBadgeColor(String kind, String badge) {
        if ("PDF".equals(badge)) return palette.danger;
        if ("DOC".equals(badge) || "DOCX".equals(badge) || "MD".equals(badge)) return palette.accent;
        if ("XLS".equals(badge) || "XLSX".equals(badge) || "CSV".equals(badge)) return palette.success;
        if ("PPT".equals(badge) || "PPTX".equals(badge) || "ZIP".equals(badge) || "TAR".equals(badge) || "GZ".equals(badge)) {
            return palette.warning;
        }
        if ("video".equalsIgnoreCase(kind) || "audio".equalsIgnoreCase(kind)) return palette.brand;
        return palette.accent;
    }

    private static String formatAttachmentMeta(Models.MediaAttachment att) {
        StringBuilder sb = new StringBuilder();
        if (att.size > 0) {
            if (att.size < 1024L) {
                sb.append(att.size).append(" B");
            } else if (att.size < 1024L * 1024L) {
                sb.append(String.format(Locale.US, "%.1f KB", att.size / 1024.0));
            } else {
                sb.append(String.format(Locale.US, "%.1f MB", att.size / (1024.0 * 1024.0)));
            }
        }
        if (att.mimeType != null && !att.mimeType.trim().isEmpty()) {
            String mt = att.mimeType.trim();
            int slash = mt.indexOf('/');
            String shortType = slash >= 0 && slash + 1 < mt.length()
                    ? mt.substring(slash + 1).toUpperCase(Locale.US)
                    : mt.toUpperCase(Locale.US);
            if (shortType.length() > 16) {
                shortType = shortType.substring(0, 16);
            }
            if (sb.length() > 0) {
                sb.append(" · ");
            }
            sb.append(shortType);
        }
        return sb.toString();
    }

    private void showFullscreenImageDialog(final Models.MediaAttachment att, final Bitmap initialBitmap) {
        final Context ctx = getContext();
        final Dialog dialog = new Dialog(ctx, android.R.style.Theme_Black_NoTitleBar_Fullscreen);
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rFull = ThemePalette.dp(ctx, 999);

        // Charcoal canvas aligned with web ImageViewer (#0C0C0E)
        final FrameLayout root = new FrameLayout(ctx);
        root.setBackgroundColor(0xFF0C0C0E);

        final Bitmap[] currentBitmap = new Bitmap[] { initialBitmap };
        final ZoomableImageView fullIv = new ZoomableImageView(ctx);
        if (initialBitmap != null) {
            fullIv.setImageBitmap(initialBitmap);
        }
        root.addView(fullIv, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        final ProgressBar pb = new ProgressBar(ctx);
        ThemePalette.tintProgress(pb, 0xFFFFFFFF);
        pb.setVisibility(initialBitmap != null ? GONE : VISIBLE);
        FrameLayout.LayoutParams pbLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 36));
        pbLp.gravity = Gravity.CENTER;
        root.addView(pb, pbLp);

        // Top safe-area floating frosted-glass back bar
        final LinearLayout topBar = new LinearLayout(ctx);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10) + topInset,
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
        topBar.setBackground(new GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                new int[] { 0xD4111112, 0x80111112, 0x00111112 }));
        FrameLayout.LayoutParams tbLp = new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        tbLp.gravity = Gravity.TOP;
        root.addView(topBar, tbLp);

        FrameLayout backBtn = new FrameLayout(ctx);
        backBtn.setClickable(true);
        backBtn.setContentDescription("返回");
        backBtn.setBackground(ThemePalette.rippleRounded(0xCC242428, 0x26FFFFFF, stroke1, rFull, 0x44FFFFFF));
        backBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                dialog.dismiss();
            }
        });
        LinearLayout.LayoutParams bkLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 36));
        bkLp.rightMargin = ThemePalette.dp(ctx, 10);
        topBar.addView(backBtn, bkLp);

        ImageView backIv = new ImageView(ctx);
        backIv.setImageResource(R.drawable.ic_back);
        backIv.setColorFilter(0xFFF5F5F4, PorterDuff.Mode.SRC_IN);
        FrameLayout.LayoutParams biLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18));
        biLp.gravity = Gravity.CENTER;
        backBtn.addView(backIv, biLp);

        TextView titleTv = new TextView(ctx);
        final String displayName = (att != null && att.filename != null && !att.filename.isEmpty()) ? att.filename : "图片预览";
        titleTv.setText(displayName);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        titleTv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        titleTv.setTextColor(0xFFF5F5F4);
        titleTv.setSingleLine(true);
        titleTv.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        topBar.addView(titleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        FrameLayout closeBtn = new FrameLayout(ctx);
        closeBtn.setClickable(true);
        closeBtn.setContentDescription("关闭");
        closeBtn.setBackground(ThemePalette.rippleRounded(0xCC242428, 0x26FFFFFF, stroke1, rFull, 0x44FFFFFF));
        closeBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                dialog.dismiss();
            }
        });
        topBar.addView(closeBtn, new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 36)));

        ImageView closeIv = new ImageView(ctx);
        closeIv.setImageResource(R.drawable.ic_close);
        closeIv.setColorFilter(0xFFF5F5F4, PorterDuff.Mode.SRC_IN);
        FrameLayout.LayoutParams ciLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 17), ThemePalette.dp(ctx, 17));
        ciLp.gravity = Gravity.CENTER;
        closeBtn.addView(closeIv, ciLp);

        // Bottom centered .oc-surface-glass capsule bar: live zoom % / 保存相册 / 分享导出
        final FrameLayout bottomWrap = new FrameLayout(ctx);
        bottomWrap.setPadding(ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 10),
                ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 20) + bottomNavInset);
        FrameLayout.LayoutParams bbLp = new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        bbLp.gravity = Gravity.BOTTOM;
        root.addView(bottomWrap, bbLp);

        final LinearLayout glassCapsule = new LinearLayout(ctx);
        glassCapsule.setOrientation(LinearLayout.HORIZONTAL);
        glassCapsule.setGravity(Gravity.CENTER_VERTICAL);
        glassCapsule.setPadding(ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 6),
                ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 6));
        glassCapsule.setBackground(ThemePalette.rounded(0xDC222226, 0x2AFFFFFF, stroke1, rFull));
        if (Build.VERSION.SDK_INT >= 21) {
            glassCapsule.setElevation(ThemePalette.dp(ctx, 6));
        }
        FrameLayout.LayoutParams gcLp = new FrameLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        gcLp.gravity = Gravity.CENTER_HORIZONTAL;
        bottomWrap.addView(glassCapsule, gcLp);

        final TextView zoomBadge = new TextView(ctx);
        zoomBadge.setText("100%");
        zoomBadge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        zoomBadge.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        zoomBadge.setTextColor(0xFFF5F5F4);
        ThemePalette.applyTnum(zoomBadge);
        zoomBadge.setGravity(Gravity.CENTER);
        zoomBadge.setPadding(ThemePalette.dp(ctx, 11), ThemePalette.dp(ctx, 6),
                ThemePalette.dp(ctx, 11), ThemePalette.dp(ctx, 6));
        zoomBadge.setBackground(ThemePalette.rippleRounded(0x1FFFFFFF, 0, 0, rFull, 0x44FFFFFF));
        zoomBadge.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                fullIv.resetZoom();
            }
        });
        glassCapsule.addView(zoomBadge);

        fullIv.setOnZoomChangedListener(new ZoomableImageView.OnZoomChangedListener() {
            @Override
            public void onZoomChanged(float zoom) {
                int pct = Math.max(100, Math.round(zoom * 100f));
                zoomBadge.setText(pct + "%");
            }
        });

        View sep1 = new View(ctx);
        sep1.setBackgroundColor(0x28FFFFFF);
        LinearLayout.LayoutParams s1Lp = new LinearLayout.LayoutParams(stroke1, ThemePalette.dp(ctx, 16));
        s1Lp.leftMargin = ThemePalette.dp(ctx, 6);
        s1Lp.rightMargin = ThemePalette.dp(ctx, 6);
        glassCapsule.addView(sep1, s1Lp);

        LinearLayout savePill = buildFullscreenActionPill(ctx, R.drawable.ic_download, "保存相册", new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                Bitmap bm = currentBitmap[0];
                if (bm == null) {
                    Toast.makeText(ctx, "图片尚未加载完成", Toast.LENGTH_SHORT).show();
                    return;
                }
                saveBitmapToGallery(ctx, bm, displayName);
            }
        });
        LinearLayout.LayoutParams spBtnLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        spBtnLp.rightMargin = ThemePalette.dp(ctx, 4);
        glassCapsule.addView(savePill, spBtnLp);

        LinearLayout sharePill = buildFullscreenActionPill(ctx, R.drawable.ic_share, "分享导出", new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                Bitmap bm = currentBitmap[0];
                if (bm == null) {
                    Toast.makeText(ctx, "图片尚未加载完成", Toast.LENGTH_SHORT).show();
                    return;
                }
                shareBitmapViaProvider(ctx, bm, displayName);
            }
        });
        glassCapsule.addView(sharePill);

        final boolean[] chromeVisible = new boolean[] { true };
        fullIv.setOnSingleTapListener(new ZoomableImageView.OnSingleTapListener() {
            @Override
            public void onSingleTap() {
                chromeVisible[0] = !chromeVisible[0];
                int vis = chromeVisible[0] ? VISIBLE : GONE;
                topBar.setVisibility(vis);
                bottomWrap.setVisibility(vis);
            }
        });

        dialog.setContentView(root);
        Window w = dialog.getWindow();
        if (w != null) {
            w.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
        }
        dialog.show();

        // Load higher-resolution image for fullscreen viewing
        if (imageLoader != null && att != null && att.url != null && !att.url.trim().isEmpty()) {
            DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
            final int hiRes = Math.max(Math.max(dm.widthPixels, dm.heightPixels), 1280);
            resolveMediaUrlAsync(att.url.trim(), new MediaSignCallback() {
                @Override
                public void onSigned(String signedUrl) {
                    imageLoader.load(signedUrl, hiRes, new AuthImageLoader.ImageCallback() {
                        @Override
                        public void onLoaded(Bitmap bitmap) {
                            pb.setVisibility(GONE);
                            if (bitmap != null && dialog.isShowing()) {
                                currentBitmap[0] = bitmap;
                                fullIv.setImageBitmap(bitmap);
                            }
                        }

                        @Override
                        public void onFailed() {
                            pb.setVisibility(GONE);
                            if (initialBitmap == null && dialog.isShowing()) {
                                Toast.makeText(ctx, "图片加载失败", Toast.LENGTH_SHORT).show();
                            }
                        }
                    });
                }

                @Override
                public void onFailed() {
                    pb.setVisibility(GONE);
                    if (initialBitmap == null && dialog.isShowing()) {
                        Toast.makeText(ctx, "图片加载失败", Toast.LENGTH_SHORT).show();
                    }
                }
            });
        }
    }

    private LinearLayout buildFullscreenActionPill(Context ctx, int iconRes, String label, OnClickListener listener) {
        LinearLayout pill = new LinearLayout(ctx);
        pill.setOrientation(LinearLayout.HORIZONTAL);
        pill.setGravity(Gravity.CENTER_VERTICAL);
        pill.setClickable(true);
        pill.setPadding(ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 9),
                ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 9));
        pill.setBackground(ThemePalette.rippleRounded(0x33FFFFFF, 0x44FFFFFF, 1,
                ThemePalette.dp(ctx, 999), 0x55FFFFFF));
        pill.setOnClickListener(listener);

        ImageView iv = new ImageView(ctx);
        iv.setImageResource(iconRes);
        iv.setColorFilter(0xFFFFFFFF, PorterDuff.Mode.SRC_IN);
        LinearLayout.LayoutParams iLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 16));
        iLp.rightMargin = ThemePalette.dp(ctx, 6);
        pill.addView(iv, iLp);

        TextView tv = new TextView(ctx);
        tv.setText(label);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        tv.setTextColor(0xFFFFFFFF);
        tv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        pill.addView(tv);
        return pill;
    }

    @SuppressWarnings("deprecation")
    private void saveBitmapToGallery(final Context ctx, final Bitmap bitmap, final String rawName) {
        final String safeName = sanitizeExportImageName(rawName);
        if (mediaExportExecutor.isShutdown()) {
            return;
        }
        mediaExportExecutor.execute(new Runnable() {
            @Override
            public void run() {
                boolean ok = false;
                try {
                    ContentResolver cr = ctx.getContentResolver();
                    if (Build.VERSION.SDK_INT >= 29) {
                        ContentValues values = new ContentValues();
                        values.put(MediaStore.Images.Media.DISPLAY_NAME, safeName);
                        values.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
                        values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Clarvy");
                        values.put(MediaStore.Images.Media.IS_PENDING, 1);
                        Uri uri = cr.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                        if (uri != null) {
                            OutputStream os = cr.openOutputStream(uri);
                            if (os != null) {
                                try {
                                    ok = bitmap.compress(Bitmap.CompressFormat.JPEG, 94, os);
                                    os.flush();
                                } finally {
                                    os.close();
                                }
                            }
                            values.clear();
                            values.put(MediaStore.Images.Media.IS_PENDING, 0);
                            cr.update(uri, values, null, null);
                        }
                    } else {
                        String inserted = MediaStore.Images.Media.insertImage(cr, bitmap, safeName, "Clarvy");
                        ok = inserted != null && !inserted.isEmpty();
                    }
                } catch (Exception ignored) {
                    ok = false;
                }
                final boolean saved = ok;
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        Toast.makeText(ctx, saved ? "已保存到系统相册" : "保存失败，请检查相册权限", Toast.LENGTH_SHORT).show();
                    }
                });
            }
        });
    }

    private void shareBitmapViaProvider(final Context ctx, final Bitmap bitmap, final String rawName) {
        final String safeName = sanitizeExportImageName(rawName);
        if (mediaExportExecutor.isShutdown()) {
            return;
        }
        mediaExportExecutor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    File dir = ClarvyShareProvider.getSharedDir(ctx);
                    File outFile = new File(dir, "share_" + System.currentTimeMillis() + "_" + safeName);
                    FileOutputStream fos = new FileOutputStream(outFile);
                    try {
                        bitmap.compress(Bitmap.CompressFormat.JPEG, 94, fos);
                        fos.flush();
                    } finally {
                        fos.close();
                    }
                    final Uri uri = ClarvyShareProvider.getUriForFile(ctx, outFile);
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            try {
                                Intent share = new Intent(Intent.ACTION_SEND);
                                share.setType("image/jpeg");
                                share.putExtra(Intent.EXTRA_STREAM, uri);
                                share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                                ctx.startActivity(Intent.createChooser(share, "分享图片"));
                            } catch (Exception e) {
                                Toast.makeText(ctx, "无法打开系统分享", Toast.LENGTH_SHORT).show();
                            }
                        }
                    });
                } catch (Exception e) {
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            Toast.makeText(ctx, "准备分享图片失败", Toast.LENGTH_SHORT).show();
                        }
                    });
                }
            }
        });
    }

    private static String sanitizeExportImageName(String raw) {
        String src = (raw == null || raw.trim().isEmpty()) ? ("clarvy_" + System.currentTimeMillis()) : raw.trim();
        int max = Math.min(src.length(), 64);
        StringBuilder sb = new StringBuilder(max + 4);
        for (int i = 0; i < max; i++) {
            char c = src.charAt(i);
            if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
                    || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-') {
                sb.append(c);
            } else {
                sb.append('_');
            }
        }
        String base = sb.toString();
        String lower = base.toLowerCase(Locale.US);
        if (!lower.endsWith(".jpg") && !lower.endsWith(".jpeg")) {
            base = base + ".jpg";
        }
        return base;
    }

    private View buildThinkingCard(final MessageHolder holder, final Models.ChatMessage msg) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rMd = ThemePalette.dp(ctx, 8);

        Boolean override = thinkingExpandedOverrides.get(holder.key);
        final boolean expanded = override != null && override.booleanValue();

        // Frameless ProcessDisclosure (no heavy white card border)
        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(null);
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = ThemePalette.dp(ctx, 6);
        card.setLayoutParams(cardLp);

        LinearLayout header = new LinearLayout(ctx);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(ThemePalette.dp(ctx, 2), ThemePalette.dp(ctx, 6),
                ThemePalette.dp(ctx, 4), ThemePalette.dp(ctx, 6));
        header.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rMd, palette.hover));
        header.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                thinkingExpandedOverrides.put(holder.key, !expanded);
                holder.fingerprint = "";
                bindMessageHolder(holder, msg);
            }
        });
        card.addView(header, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        ImageView spark = new ImageView(ctx);
        spark.setImageResource(R.drawable.ic_sparkle);
        spark.setColorFilter(palette.muted, PorterDuff.Mode.SRC_IN);
        LinearLayout.LayoutParams spLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14));
        spLp.rightMargin = ThemePalette.dp(ctx, 7);
        header.addView(spark, spLp);

        TextView title = new TextView(ctx);
        String label;
        if (msg.thinkingDurationMs > 0) {
            label = String.format(Locale.US, "已深度思考 · %.1fs", msg.thinkingDurationMs / 1000.0);
        } else {
            label = ctx.getString(R.string.chat_thinking_done);
        }
        title.setText(label);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        title.setTextColor(palette.muted);
        ThemePalette.applyTnum(title);
        header.addView(title, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        ImageView chev = new ImageView(ctx);
        chev.setImageResource(expanded ? R.drawable.ic_chevron_down : R.drawable.ic_chevron_right);
        chev.setColorFilter(palette.faint, PorterDuff.Mode.SRC_IN);
        header.addView(chev, new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14)));

        if (expanded) {
            LinearLayout bodyWrap = new LinearLayout(ctx);
            bodyWrap.setOrientation(LinearLayout.HORIZONTAL);
            bodyWrap.setPadding(ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 2),
                    ThemePalette.dp(ctx, 4), ThemePalette.dp(ctx, 6));
            card.addView(bodyWrap, new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

            // 1dp .oc-codex-rail vertical timeline rail
            View leftLine = new View(ctx);
            leftLine.setBackgroundColor(palette.railLine);
            LinearLayout.LayoutParams llLp = new LinearLayout.LayoutParams(
                    stroke1, LayoutParams.MATCH_PARENT);
            llLp.rightMargin = ThemePalette.dp(ctx, 11);
            bodyWrap.addView(leftLine, llLp);

            TextView body = new TextView(ctx);
            body.setText(msg.thinkingText.trim());
            body.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            body.setTextColor(palette.muted);
            body.setLineSpacing(0f, 1.55f);
            body.setTextIsSelectable(true);
            bodyWrap.addView(body, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));
        }

        return card;
    }

    /**
     * Frameless ProcessDisclosure strictly mirroring web-react ProcessDisclosure.tsx + .oc-codex-rail:
     * - Collapsed: transparent single-line disclosure (sparkle/check/spinner + summary + N items + rotating chevron)
     * - Expanded: left 1dp vertical timeline rail (.oc-codex-rail) with natural Chinese verbs and sanitized basenames
     *   (zero heavy card border, zero absolute paths, zero raw JSON).
     */
    private View buildConsolidatedToolsCard(final MessageHolder holder, final Models.ChatMessage msg) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rMd = ThemePalette.dp(ctx, 8);
        final String toolsKey = holder.key + "_tools";
        final boolean expanded = expandedToolKeys.contains(toolsKey);

        List<Models.ToolItem> tools = msg.tools;
        boolean anyRunning = false;
        String runningLabel = "";
        long totalDurationMs = 0L;
        List<String> uniqueLabels = new ArrayList<String>();
        for (int i = 0; i < tools.size(); i++) {
            Models.ToolItem t = tools.get(i);
            String label = HumanCopy.toolLabelForItem(t.toolName, t.summary, t.inputPreview);
            if (!uniqueLabels.contains(label)) {
                uniqueLabels.add(label);
            }
            if (t.running) {
                anyRunning = true;
                runningLabel = label;
            }
            if (t.durationMs > 0L) {
                totalDurationMs += t.durationMs;
            }
        }

        String headerSummary;
        if (anyRunning) {
            if (!runningLabel.isEmpty() && !"处理请求".equals(runningLabel)) {
                headerSummary = "正在" + runningLabel + "…";
            } else {
                headerSummary = "正在处理你的请求…";
            }
        } else {
            StringBuilder joined = new StringBuilder();
            int limit = Math.min(2, uniqueLabels.size());
            for (int i = 0; i < limit; i++) {
                if (i > 0) {
                    joined.append("、");
                }
                joined.append(uniqueLabels.get(i));
            }
            String prefix;
            if (totalDurationMs >= 1000L) {
                long secs = Math.max(1L, Math.round(totalDurationMs / 1000.0));
                prefix = "已工作 " + secs + "s";
            } else {
                prefix = "已完成";
            }
            if (joined.length() > 0) {
                if (tools.size() > 2) {
                    headerSummary = prefix + " · " + joined.toString() + " 等 " + tools.size() + " 项";
                } else {
                    headerSummary = prefix + " · " + joined.toString();
                }
            } else {
                headerSummary = prefix + " · " + tools.size() + " 项步骤";
            }
        }

        // Frameless transparent container (goodbye heavy .tool-card border)
        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(null);
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = ThemePalette.dp(ctx, 8);
        card.setLayoutParams(cardLp);

        LinearLayout pillRow = new LinearLayout(ctx);
        pillRow.setOrientation(LinearLayout.HORIZONTAL);
        pillRow.setGravity(Gravity.CENTER_VERTICAL);
        pillRow.setMinimumHeight(ThemePalette.dp(ctx, 30));
        pillRow.setPadding(ThemePalette.dp(ctx, 2), ThemePalette.dp(ctx, 5),
                ThemePalette.dp(ctx, 4), ThemePalette.dp(ctx, 5));
        pillRow.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rMd, palette.hover));
        pillRow.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (expandedToolKeys.contains(toolsKey)) {
                    expandedToolKeys.remove(toolsKey);
                } else {
                    expandedToolKeys.add(toolsKey);
                }
                holder.fingerprint = "";
                bindMessageHolder(holder, msg);
            }
        });
        card.addView(pillRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        if (anyRunning) {
            ProgressBar pb = new ProgressBar(ctx, null, android.R.attr.progressBarStyleSmall);
            ThemePalette.tintProgress(pb, palette.accent);
            LinearLayout.LayoutParams pbLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14));
            pbLp.rightMargin = ThemePalette.dp(ctx, 7);
            pillRow.addView(pb, pbLp);
        } else {
            ImageView icon = new ImageView(ctx);
            icon.setImageResource(R.drawable.ic_sparkle);
            icon.setColorFilter(palette.accent, PorterDuff.Mode.SRC_IN);
            LinearLayout.LayoutParams icLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14));
            icLp.rightMargin = ThemePalette.dp(ctx, 7);
            pillRow.addView(icon, icLp);
        }

        TextView sumTv = new TextView(ctx);
        sumTv.setText(headerSummary);
        sumTv.setSingleLine(true);
        sumTv.setEllipsize(TextUtils.TruncateAt.END);
        sumTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        sumTv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        sumTv.setTextColor(palette.muted);
        ThemePalette.applyTnum(sumTv);
        pillRow.addView(sumTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        ImageView chev = new ImageView(ctx);
        chev.setImageResource(expanded ? R.drawable.ic_chevron_down : R.drawable.ic_chevron_right);
        chev.setColorFilter(palette.faint, PorterDuff.Mode.SRC_IN);
        LinearLayout.LayoutParams chLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14));
        chLp.leftMargin = ThemePalette.dp(ctx, 6);
        pillRow.addView(chev, chLp);

        if (expanded) {
            // Left 1dp vertical timeline rail (.oc-codex-rail)
            LinearLayout railContainer = new LinearLayout(ctx);
            railContainer.setOrientation(LinearLayout.HORIZONTAL);
            railContainer.setPadding(ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 2),
                    ThemePalette.dp(ctx, 4), ThemePalette.dp(ctx, 4));
            card.addView(railContainer, new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

            View railLine = new View(ctx);
            railLine.setBackgroundColor(palette.railLine);
            LinearLayout.LayoutParams rlLp = new LinearLayout.LayoutParams(
                    stroke1, LayoutParams.MATCH_PARENT);
            rlLp.rightMargin = ThemePalette.dp(ctx, 11);
            railContainer.addView(railLine, rlLp);

            LinearLayout stepsList = new LinearLayout(ctx);
            stepsList.setOrientation(LinearLayout.VERTICAL);
            railContainer.addView(stepsList, new LinearLayout.LayoutParams(
                    0, LayoutParams.WRAP_CONTENT, 1f));

            for (int i = 0; i < tools.size(); i++) {
                Models.ToolItem t = tools.get(i);
                LinearLayout stepRow = new LinearLayout(ctx);
                stepRow.setOrientation(LinearLayout.HORIZONTAL);
                stepRow.setGravity(Gravity.CENTER_VERTICAL);
                stepRow.setPadding(0, ThemePalette.dp(ctx, 3.5f), 0, ThemePalette.dp(ctx, 3.5f));
                stepsList.addView(stepRow, new LinearLayout.LayoutParams(
                        LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

                if (t.running) {
                    ProgressBar sp = new ProgressBar(ctx, null, android.R.attr.progressBarStyleSmall);
                    ThemePalette.tintProgress(sp, palette.accent);
                    LinearLayout.LayoutParams spLp = new LinearLayout.LayoutParams(
                            ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 12));
                    spLp.rightMargin = ThemePalette.dp(ctx, 7);
                    stepRow.addView(sp, spLp);
                } else {
                    ImageView stIc = new ImageView(ctx);
                    stIc.setImageResource(t.isError ? R.drawable.ic_info : R.drawable.ic_check);
                    stIc.setColorFilter(t.isError ? palette.warning : palette.success, PorterDuff.Mode.SRC_IN);
                    LinearLayout.LayoutParams stLp = new LinearLayout.LayoutParams(
                            ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 12));
                    stLp.rightMargin = ThemePalette.dp(ctx, 7);
                    stepRow.addView(stIc, stLp);
                }

                String verb = HumanCopy.toolLabelForItem(t.toolName, t.summary, t.inputPreview);
                String targetBase = HumanCopy.extractToolTargetBasename(t.toolName, t.summary, t.inputPreview);

                TextView actionTv = new TextView(ctx);
                actionTv.setText(verb);
                actionTv.setSingleLine(true);
                actionTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
                actionTv.setTextColor(palette.muted);
                LinearLayout.LayoutParams actLp = new LinearLayout.LayoutParams(
                        targetBase.isEmpty() ? 0 : LayoutParams.WRAP_CONTENT,
                        LayoutParams.WRAP_CONTENT,
                        targetBase.isEmpty() ? 1f : 0f);
                stepRow.addView(actionTv, actLp);

                if (!targetBase.isEmpty()) {
                    TextView targetTv = new TextView(ctx);
                    targetTv.setText(targetBase);
                    targetTv.setSingleLine(true);
                    targetTv.setEllipsize(TextUtils.TruncateAt.MIDDLE);
                    targetTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
                    targetTv.setTypeface(ThemePalette.FONT_MONO_REGULAR);
                    targetTv.setTextColor(palette.faint);
                    targetTv.setPadding(ThemePalette.dp(ctx, 5), ThemePalette.dp(ctx, 1),
                            ThemePalette.dp(ctx, 5), ThemePalette.dp(ctx, 1));
                    targetTv.setBackground(ThemePalette.rounded(palette.hover, 0, 0, ThemePalette.dp(ctx, 5)));
                    LinearLayout.LayoutParams tgLp = new LinearLayout.LayoutParams(
                            0, LayoutParams.WRAP_CONTENT, 1f);
                    tgLp.leftMargin = ThemePalette.dp(ctx, 6);
                    stepRow.addView(targetTv, tgLp);
                }

                TextView statusTv = new TextView(ctx);
                statusTv.setText(HumanCopy.toolStatus(t.running, t.isError));
                statusTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
                statusTv.setTextColor(palette.faint);
                LinearLayout.LayoutParams stvLp = new LinearLayout.LayoutParams(
                        LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
                stvLp.leftMargin = ThemePalette.dp(ctx, 8);
                stepRow.addView(statusTv, stvLp);
            }
        }

        return card;
    }

    private void applyInlineText(TextView tv, String raw) {
        InlineParseResult res = parseInlineMarkdown(raw == null ? "" : raw);
        tv.setText(res.text);
        tv.setTextIsSelectable(true);
        if (res.hasLinks) {
            tv.setMovementMethod(LinkTouchMovementMethod.shared());
        }
    }

    private View buildMarkdownBlockView(Models.MarkdownBlock block) {
        return buildMarkdownBlockView(block, false, "");
    }

    private View buildMarkdownBlockView(Models.MarkdownBlock block, boolean streaming, String blockKey) {
        if (block == null || block.type == null) {
            return null;
        }
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));

        if ("heading".equals(block.type)) {
            LinearLayout wrap = new LinearLayout(ctx);
            wrap.setOrientation(LinearLayout.VERTICAL);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            lp.topMargin = ThemePalette.dp(ctx, block.level <= 2 ? 10 : 6);
            lp.bottomMargin = ThemePalette.dp(ctx, 8);
            wrap.setLayoutParams(lp);

            TextView tv = new TextView(ctx);
            applyInlineText(tv, block.text);
            tv.setTextColor(palette.fg);
            tv.setTypeface(ThemePalette.FONT_SANS_BOLD);
            float sizeSp = block.level == 1 ? 20f : (block.level == 2 ? 18f : 16f);
            tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp);
            tv.setLineSpacing(0f, 1.32f);
            wrap.addView(tv);

            if (block.level == 2) {
                View line = new View(ctx);
                line.setBackgroundColor(palette.border);
                LinearLayout.LayoutParams lineLp = new LinearLayout.LayoutParams(
                        LayoutParams.MATCH_PARENT, stroke1);
                lineLp.topMargin = ThemePalette.dp(ctx, 5);
                wrap.addView(line, lineLp);
            }
            return wrap;
        }

        if ("math".equals(block.type)) {
            float r10 = ThemePalette.dp(ctx, 10);
            HorizontalScrollView hScroll = new HorizontalScrollView(ctx);
            hScroll.setHorizontalScrollBarEnabled(false);
            hScroll.setBackground(ThemePalette.rounded(palette.code, palette.border, stroke1, r10));
            LinearLayout.LayoutParams hsLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            hsLp.topMargin = ThemePalette.dp(ctx, 2);
            hsLp.bottomMargin = ThemePalette.dp(ctx, 12);
            hScroll.setLayoutParams(hsLp);

            TextView mathTv = new TextView(ctx);
            mathTv.setText(block.text == null ? "" : block.text);
            mathTv.setTypeface(ThemePalette.FONT_MONO_REGULAR);
            mathTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
            mathTv.setTextColor(palette.fg);
            mathTv.setGravity(Gravity.CENTER_HORIZONTAL);
            mathTv.setLineSpacing(0f, 1.5f);
            mathTv.setTextIsSelectable(true);
            mathTv.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 11),
                    ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 11));
            hScroll.addView(mathTv, new HorizontalScrollView.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));
            return hScroll;
        }

        if ("quote".equals(block.type)) {
            LinearLayout row = new LinearLayout(ctx);
            row.setOrientation(LinearLayout.HORIZONTAL);
            float r8 = ThemePalette.dp(ctx, 8);
            row.setBackground(ThemePalette.roundedRadii(
                    palette.hover, 0, 0, new float[] { 0, 0, r8, r8, r8, r8, 0, 0 }));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            lp.bottomMargin = ThemePalette.dp(ctx, 10);
            row.setLayoutParams(lp);

            View bar = new View(ctx);
            bar.setBackgroundColor(palette.borderStrong);
            row.addView(bar, new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 2), LayoutParams.MATCH_PARENT));

            TextView tv = new TextView(ctx);
            applyInlineText(tv, block.text);
            tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
            tv.setTextColor(palette.muted);
            tv.setLineSpacing(0f, 1.58f);
            tv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8),
                    ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8));
            row.addView(tv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));
            return row;
        }

        if ("list".equals(block.type)) {
            LinearLayout listWrap = new LinearLayout(ctx);
            listWrap.setOrientation(LinearLayout.VERTICAL);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            lp.bottomMargin = ThemePalette.dp(ctx, 10);
            listWrap.setLayoutParams(lp);

            List<String> items = block.items;
            if ((items == null || items.isEmpty()) && block.text != null && !block.text.isEmpty()) {
                items = splitNonEmptyTrimmed(block.text, '\n');
            }
            if (items != null) {
                int startNum = block.startNumber > 0 ? block.startNumber : 1;
                int topOrderSeq = startNum;
                for (int i = 0; i < items.size(); i++) {
                    int itemLevel = (block.itemLevels != null && i < block.itemLevels.size() && block.itemLevels.get(i) != null)
                            ? block.itemLevels.get(i).intValue()
                            : 0;
                    boolean nested = itemLevel >= 1;
                    int leftPad = ThemePalette.dp(ctx, nested ? 20 : 4);

                    LinearLayout itemRow = new LinearLayout(ctx);
                    itemRow.setOrientation(LinearLayout.HORIZONTAL);
                    itemRow.setPadding(leftPad, 0, 0, ThemePalette.dp(ctx, 5));

                    TextView bullet = new TextView(ctx);
                    if (block.ordered && !nested) {
                        bullet.setText((topOrderSeq++) + ".");
                        bullet.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
                        bullet.setTypeface(ThemePalette.FONT_MONO_REGULAR);
                        ThemePalette.applyTnum(bullet);
                        bullet.setGravity(Gravity.END);
                        bullet.setTextColor(palette.faint);
                        LinearLayout.LayoutParams bLp = new LinearLayout.LayoutParams(
                                ThemePalette.dp(ctx, 28), LayoutParams.WRAP_CONTENT);
                        bLp.rightMargin = ThemePalette.dp(ctx, 6);
                        itemRow.addView(bullet, bLp);
                    } else {
                        bullet.setText(nested ? "◦" : "•");
                        bullet.setTextSize(TypedValue.COMPLEX_UNIT_SP, nested ? 14f : 15f);
                        bullet.setTextColor(palette.faint);
                        LinearLayout.LayoutParams bLp = new LinearLayout.LayoutParams(
                                ThemePalette.dp(ctx, 16), LayoutParams.WRAP_CONTENT);
                        itemRow.addView(bullet, bLp);
                    }

                    TextView itemTv = new TextView(ctx);
                    applyInlineText(itemTv, items.get(i));
                    itemTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
                    itemTv.setTextColor(palette.fg);
                    itemTv.setLineSpacing(0f, 1.62f);
                    itemRow.addView(itemTv, new LinearLayout.LayoutParams(
                            0, LayoutParams.WRAP_CONTENT, 1f));

                    listWrap.addView(itemRow);
                }
            }
            if (block.inlineMedia != null && !block.inlineMedia.isEmpty()) {
                int maxW = Math.round(getReadingColumnWidthPx() * 0.86f);
                listWrap.addView(buildMediaListView(block.inlineMedia, false, maxW));
            }
            return listWrap;
        }

        if ("media".equals(block.type)) {
            int maxW = Math.round(getReadingColumnWidthPx() * 0.86f);
            Models.MediaAttachment att = new Models.MediaAttachment();
            att.kind = (block.mediaKind != null && !block.mediaKind.isEmpty()) ? block.mediaKind : "file";
            att.url = block.mediaUrl != null ? block.mediaUrl : "";
            att.filename = (block.filename != null && !block.filename.isEmpty())
                    ? block.filename
                    : (block.text != null ? block.text : "文件");
            List<Models.MediaAttachment> single = new ArrayList<Models.MediaAttachment>(1);
            single.add(att);
            return buildMediaListView(single, false, maxW);
        }

        if ("hr".equals(block.type)) {
            View hr = new View(ctx);
            hr.setBackgroundColor(palette.border);
            LinearLayout.LayoutParams hrLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, stroke1);
            hrLp.topMargin = ThemePalette.dp(ctx, 10);
            hrLp.bottomMargin = ThemePalette.dp(ctx, 12);
            hr.setLayoutParams(hrLp);
            return hr;
        }

        if ("table".equals(block.type)) {
            return buildTableView(null, block.tableHeaders, block.tableRows, null, null);
        }

        if ("ui_card".equals(block.type)) {
            return buildUiCardView(block.uiType, block.uiPayloadJson, block.text, blockKey);
        }

        if ("openui".equals(block.type)) {
            String raw = (block.uiPayloadJson != null && !block.uiPayloadJson.trim().isEmpty())
                    ? block.uiPayloadJson
                    : block.text;
            return buildInteractiveViewCard(extractInteractiveViewTitle(raw), extractInteractiveViewSummary(raw));
        }

        if ("code".equals(block.type)) {
            String langLower = block.language == null ? "" : block.language.trim().toLowerCase(Locale.US);
            if ("ui".equals(langLower)) {
                return buildUiCardView("", block.text, block.text, blockKey);
            }
            if ("openui".equals(langLower)) {
                return buildInteractiveViewCard(extractInteractiveViewTitle(block.text), extractInteractiveViewSummary(block.text));
            }
            return buildCodeCardView(block.language, block.text, streaming, blockKey);
        }

        View paraView = buildParagraphView(block.text);
        if (block.inlineMedia != null && !block.inlineMedia.isEmpty()) {
            LinearLayout wrap = new LinearLayout(ctx);
            wrap.setOrientation(LinearLayout.VERTICAL);
            if (paraView != null) {
                wrap.addView(paraView);
            }
            DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
            int maxW = Math.round(dm.widthPixels * 0.86f);
            wrap.addView(buildMediaListView(block.inlineMedia, false, maxW));
            return wrap;
        }
        return paraView;
    }

    private View buildTableView(String title,
                                List<String> headers,
                                List<List<String>> rows,
                                String source,
                                String note) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rLg = ThemePalette.dp(ctx, 12);

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, rLg));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.topMargin = ThemePalette.dp(ctx, 2);
        cardLp.bottomMargin = ThemePalette.dp(ctx, 12);
        card.setLayoutParams(cardLp);

        if (title != null && !title.trim().isEmpty()) {
            TextView titleTv = new TextView(ctx);
            titleTv.setText(title.trim());
            titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            titleTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
            titleTv.setTextColor(palette.fg);
            titleTv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                    ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8));
            card.addView(titleTv);

            View div = new View(ctx);
            div.setBackgroundColor(palette.border);
            card.addView(div, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, stroke1));
        }

        HorizontalScrollView hScroll = new HorizontalScrollView(ctx);
        hScroll.setHorizontalScrollBarEnabled(true);
        card.addView(hScroll, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        TableLayout table = new TableLayout(ctx);
        table.setStretchAllColumns(false);
        table.setShrinkAllColumns(false);
        hScroll.addView(table, new HorizontalScrollView.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));

        int padH = ThemePalette.dp(ctx, 12);
        int padV = ThemePalette.dp(ctx, 8);
        int maxCellW = ThemePalette.dp(ctx, 220);

        int colCount = headers != null ? headers.size() : 0;
        if (rows != null) {
            for (int r = 0; r < rows.size(); r++) {
                List<String> row = rows.get(r);
                if (row != null && row.size() > colCount) {
                    colCount = row.size();
                }
            }
        }

        if (headers != null && !headers.isEmpty()) {
            TableRow hdrRow = new TableRow(ctx);
            hdrRow.setBackgroundColor(palette.hover);
            for (int c = 0; c < colCount; c++) {
                String val = c < headers.size() && headers.get(c) != null ? headers.get(c) : "";
                TextView cell = new TextView(ctx);
                applyInlineText(cell, val);
                cell.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
                cell.setTypeface(ThemePalette.FONT_SANS_BOLD);
                cell.setTextColor(palette.fg);
                cell.setMaxWidth(maxCellW);
                cell.setPadding(padH, padV, padH, padV);
                hdrRow.addView(cell);
            }
            table.addView(hdrRow);

            View hDiv = new View(ctx);
            hDiv.setBackgroundColor(palette.borderStrong);
            table.addView(hDiv, new TableLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, stroke1));
        }

        if (rows != null) {
            for (int r = 0; r < rows.size(); r++) {
                List<String> rowData = rows.get(r);
                TableRow tr = new TableRow(ctx);
                if (r % 2 == 1) {
                    tr.setBackgroundColor(palette.hover);
                }
                for (int c = 0; c < colCount; c++) {
                    String val = (rowData != null && c < rowData.size() && rowData.get(c) != null)
                            ? rowData.get(c) : "";
                    TextView cell = new TextView(ctx);
                    applyInlineText(cell, val);
                    cell.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
                    cell.setTextColor(palette.fg);
                    cell.setLineSpacing(0f, 1.4f);
                    cell.setMaxWidth(maxCellW);
                    ThemePalette.applyTnum(cell);
                    cell.setPadding(padH, padV, padH, padV);
                    tr.addView(cell);
                }
                table.addView(tr);

                if (r < rows.size() - 1) {
                    View rDiv = new View(ctx);
                    rDiv.setBackgroundColor(palette.border);
                    table.addView(rDiv, new TableLayout.LayoutParams(
                            LayoutParams.MATCH_PARENT, stroke1));
                }
            }
        }

        String footer = combineSourceAndNote(source, note);
        if (!footer.isEmpty()) {
            View fDiv = new View(ctx);
            fDiv.setBackgroundColor(palette.border);
            card.addView(fDiv, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, stroke1));

            TextView fTv = new TextView(ctx);
            fTv.setText(footer);
            fTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            fTv.setTextColor(palette.faint);
            fTv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 6),
                    ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8));
            card.addView(fTv);
        }

        return card;
    }

    private View buildUiCardView(String uiType, String payloadJson, String fallbackText, String blockKey) {
        String raw = (payloadJson != null && !payloadJson.trim().isEmpty())
                ? payloadJson.trim()
                : (fallbackText == null ? "" : fallbackText.trim());
        JSONObject obj = null;
        try {
            if (raw.startsWith("{")) {
                obj = new JSONObject(raw);
            }
        } catch (Exception ignored) {
        }

        String rawType = (uiType != null && !uiType.trim().isEmpty())
                ? uiType.trim().toLowerCase(Locale.US)
                : (obj != null ? obj.optString("type", "").trim().toLowerCase(Locale.US) : "");
        String type = MarkdownParser.normalizeUiCardType(rawType);

        if (obj == null) {
            return buildInteractiveViewCard("交互视图", "包含交互式内容，点击前往查看完整体验。");
        }

        if ("browser_handoff".equals(type)) {
            return buildBrowserHandoffCard(obj);
        }
        if ("task_approval".equals(type) || "system_action".equals(type)
                || "system_proposal".equals(type) || "governance_approval".equals(type)) {
            return buildApprovalUiCard(type, obj, blockKey);
        }
        if ("callout".equals(type)) {
            return buildUiCalloutCard(obj);
        }
        if ("kv".equals(type) || "key_value".equals(type) || "keyvalue".equals(type)) {
            return buildUiKvCard(obj);
        }
        if ("stats".equals(type) || "metrics".equals(type) || "kpi".equals(type)) {
            return buildUiStatsCard(obj);
        }
        if ("steps".equals(type) || "timeline".equals(type)) {
            return buildUiStepsCard(obj);
        }
        if ("cards".equals(type) || "compare".equals(type)) {
            return buildUiCardsGroup(obj);
        }
        if ("table".equals(type)) {
            return buildUiTableCard(obj);
        }

        // Complex interactive cards (chart, calculator, tabs, unknown) -> clean Interactive View card
        String title = firstNonEmpty(obj.optString("title", ""), obj.optString("name", ""));
        if (title.isEmpty()) {
            if ("chart".equals(type)) {
                title = "数据图表";
            } else if ("calculator".equals(type)) {
                title = "交互计算器";
            } else if ("tabs".equals(type)) {
                title = "多标签视图";
            } else {
                title = "交互视图";
            }
        }
        String summary = buildComplexUiCardSummary(type, obj);
        return buildInteractiveViewCard(title, summary);
    }

    /**
     * Native .oc-iui-card[data-iui="browser_handoff"] strictly aligned with web WorkBlocks.tsx:
     * Fine blue 1dp border white card + HTTPS lock URL slot + reason + side-by-side dual buttons:
     * "放大并接管浏览器" (launches built-in SSO WebView) and "交还并继续" (resumes session).
     * Strictly zero misleading approve/deny buttons.
     */
    private View buildBrowserHandoffCard(JSONObject obj) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float r14 = ThemePalette.dp(ctx, 14);
        float r10 = ThemePalette.dp(ctx, 10);
        float r8 = ThemePalette.dp(ctx, 8);

        final String title = firstNonEmpty(obj.optString("title", ""), "需要你接管浏览器");
        final String targetUrl = firstNonEmpty(obj.optString("url", ""), obj.optString("targetUrl", ""),
                obj.optString("href", ""));
        String reason = firstNonEmpty(obj.optString("reason", ""), obj.optString("message", ""),
                obj.optString("description", ""), obj.optString("summary", ""),
                "请在内置浏览器中完成登录、验证码或人工确认，完成后点击「交还并继续」。");
        final String continuePrompt = firstNonEmpty(obj.optString("continuePrompt", ""),
                obj.optString("resumePrompt", ""), "我已完成浏览器接管操作，请交还控制权并继续。");

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 13),
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 13));
        card.setBackground(ThemePalette.rounded(palette.surface, palette.handoffBorder, stroke1, r14));
        if (Build.VERSION.SDK_INT >= 21 && !palette.dark) {
            card.setElevation(ThemePalette.dp(ctx, 1.5f));
        }
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.topMargin = ThemePalette.dp(ctx, 4);
        cardLp.bottomMargin = ThemePalette.dp(ctx, 12);
        card.setLayoutParams(cardLp);

        // Header row: lightweight accent icon badge + title + status tag
        LinearLayout headerRow = new LinearLayout(ctx);
        headerRow.setOrientation(LinearLayout.HORIZONTAL);
        headerRow.setGravity(Gravity.CENTER_VERTICAL);
        card.addView(headerRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        FrameLayout iconBadge = new FrameLayout(ctx);
        iconBadge.setBackground(ThemePalette.rounded(palette.accentSoft, 0, 0, r8));
        LinearLayout.LayoutParams ibLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 30), ThemePalette.dp(ctx, 30));
        ibLp.rightMargin = ThemePalette.dp(ctx, 9);
        headerRow.addView(iconBadge, ibLp);

        ImageView globeIv = new ImageView(ctx);
        globeIv.setImageResource(R.drawable.ic_compass);
        globeIv.setColorFilter(palette.accent, PorterDuff.Mode.SRC_IN);
        FrameLayout.LayoutParams giLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 16));
        giLp.gravity = Gravity.CENTER;
        iconBadge.addView(globeIv, giLp);

        TextView titleTv = new TextView(ctx);
        titleTv.setText(title);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        titleTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
        titleTv.setTextColor(palette.fg);
        headerRow.addView(titleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        TextView tagTv = new TextView(ctx);
        tagTv.setText("人工接管");
        tagTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        tagTv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        tagTv.setTextColor(palette.accent);
        tagTv.setPadding(ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 2.5f),
                ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 2.5f));
        tagTv.setBackground(ThemePalette.rounded(palette.accentSoft, 0, 0, ThemePalette.dp(ctx, 999)));
        headerRow.addView(tagTv);

        // HTTPS lock URL slot
        if (!targetUrl.isEmpty()) {
            LinearLayout urlSlot = new LinearLayout(ctx);
            urlSlot.setOrientation(LinearLayout.HORIZONTAL);
            urlSlot.setGravity(Gravity.CENTER_VERTICAL);
            urlSlot.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 7),
                    ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 7));
            urlSlot.setBackground(ThemePalette.rounded(palette.code, palette.border, stroke1, r10));
            LinearLayout.LayoutParams usLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            usLp.topMargin = ThemePalette.dp(ctx, 10);
            card.addView(urlSlot, usLp);

            ImageView lockIv = new ImageView(ctx);
            lockIv.setImageResource(R.drawable.ic_lock);
            lockIv.setColorFilter(targetUrl.startsWith("https://") ? palette.success : palette.faint, PorterDuff.Mode.SRC_IN);
            LinearLayout.LayoutParams lkLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 13), ThemePalette.dp(ctx, 13));
            lkLp.rightMargin = ThemePalette.dp(ctx, 6);
            urlSlot.addView(lockIv, lkLp);

            TextView urlTv = new TextView(ctx);
            urlTv.setText(targetUrl);
            urlTv.setSingleLine(true);
            urlTv.setEllipsize(TextUtils.TruncateAt.MIDDLE);
            urlTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            urlTv.setTypeface(ThemePalette.FONT_MONO_REGULAR);
            urlTv.setTextColor(palette.muted);
            urlSlot.addView(urlTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));
        }

        // Handoff reason text
        TextView reasonTv = new TextView(ctx);
        reasonTv.setText(reason);
        reasonTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        reasonTv.setTextColor(palette.muted);
        reasonTv.setLineSpacing(0f, 1.52f);
        LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        rLp.topMargin = ThemePalette.dp(ctx, 9);
        card.addView(reasonTv, rLp);

        // Side-by-side dual action buttons: "放大并接管浏览器" + "交还并继续"
        LinearLayout btnRow = new LinearLayout(ctx);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams brLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        brLp.topMargin = ThemePalette.dp(ctx, 12);
        card.addView(btnRow, brLp);

        TextView takeoverBtn = makeActionButton(ctx, "放大并接管浏览器", true);
        takeoverBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        takeoverBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                if (host != null) {
                    host.onOpenBrowserHandoff(targetUrl, title);
                }
            }
        });
        LinearLayout.LayoutParams tkLp = new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 38), 1.25f);
        tkLp.rightMargin = ThemePalette.dp(ctx, 8);
        btnRow.addView(takeoverBtn, tkLp);

        final TextView handbackBtn = makeActionButton(ctx, "交还并继续", false);
        handbackBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        handbackBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                handbackBtn.setEnabled(false);
                handbackBtn.setAlpha(0.6f);
                handbackBtn.setText("已交还");
                if (host != null) {
                    host.onSendMessage(continuePrompt, null);
                }
            }
        });
        btnRow.addView(handbackBtn, new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 38), 1f));

        return card;
    }

    private static boolean isApprovalStatusSettled(String localDecision, String statusRaw) {
        if (localDecision != null && !localDecision.isEmpty()) {
            return true;
        }
        String st = statusRaw == null ? "" : statusRaw.trim().toLowerCase(Locale.US);
        return "approved".equals(st)
                || "accepted".equals(st)
                || "applied".equals(st)
                || "confirmed".equals(st)
                || "done".equals(st)
                || "completed".equals(st)
                || "rejected".equals(st)
                || "denied".equals(st)
                || "cancelled".equals(st)
                || "canceled".equals(st)
                || "expired".equals(st);
    }

    private static boolean isApprovalStatusApproved(String localDecision, String statusRaw) {
        if ("approved".equals(localDecision)) {
            return true;
        }
        if ("rejected".equals(localDecision)) {
            return false;
        }
        String st = statusRaw == null ? "" : statusRaw.trim().toLowerCase(Locale.US);
        return "approved".equals(st)
                || "accepted".equals(st)
                || "applied".equals(st)
                || "confirmed".equals(st)
                || "done".equals(st)
                || "completed".equals(st);
    }

    private static String formatApprovalStatusLabel(String localDecision, String statusRaw) {
        if ("approved".equals(localDecision)) {
            return "已批准";
        }
        if ("rejected".equals(localDecision)) {
            return "已拒绝";
        }
        String st = statusRaw == null ? "" : statusRaw.trim().toLowerCase(Locale.US);
        if ("approved".equals(st)
                || "accepted".equals(st)
                || "applied".equals(st)
                || "confirmed".equals(st)
                || "done".equals(st)
                || "completed".equals(st)) {
            return "已批准";
        }
        if ("rejected".equals(st) || "denied".equals(st)) {
            return "已拒绝";
        }
        if ("cancelled".equals(st) || "canceled".equals(st)) {
            return "已取消";
        }
        if ("expired".equals(st)) {
            return "已过期";
        }
        if ("pending".equals(st) || "waiting".equals(st) || "waiting_human".equals(st) || "backlog".equals(st)) {
            return "待确认";
        }
        return "";
    }

    private String lookupApprovalDecision(String cardKey, String refKey) {
        if (refKey != null && !refKey.isEmpty()) {
            String byRef = approvalUiDecisions.get(refKey);
            if (byRef != null && !byRef.isEmpty()) {
                return byRef;
            }
        }
        if (cardKey != null && !cardKey.isEmpty()) {
            String byCard = approvalUiDecisions.get(cardKey);
            if (byCard != null && !byCard.isEmpty()) {
                return byCard;
            }
        }
        return "";
    }

    private void recordApprovalDecision(String cardKey, String refKey, String decision) {
        if (cardKey != null && !cardKey.isEmpty()) {
            approvalUiDecisions.put(cardKey, decision);
        }
        if (refKey != null && !refKey.isEmpty()) {
            approvalUiDecisions.put(refKey, decision);
        }
    }

    private void styleApprovalStatusBadge(TextView badgeTv, String label, boolean settled, boolean approved) {
        if (label == null || label.isEmpty()) {
            badgeTv.setVisibility(GONE);
            return;
        }
        badgeTv.setText(label);
        badgeTv.setVisibility(VISIBLE);
        int fg = approved ? palette.success : (settled ? palette.faint : palette.warning);
        int bg = approved ? palette.successSoft : (settled ? palette.hover : palette.warningSoft);
        badgeTv.setTextColor(fg);
        badgeTv.setBackground(ThemePalette.rounded(bg, 0, 0, ThemePalette.dp(getContext(), 999)));
    }

    private static boolean isSystemActionApprovalType(String type) {
        return "system_action".equals(type) || "system_proposal".equals(type);
    }

    private static String resolveApprovalFallbackTitle(String type) {
        if ("system_action".equals(type)) {
            return "系统操作确认";
        }
        if ("system_proposal".equals(type)) {
            return "系统设置变更确认";
        }
        if ("governance_approval".equals(type)) {
            return "高风险操作审批";
        }
        return "任务审批确认";
    }

    /**
     * Clean 1dp bordered .oc-iui-card approval block for task_approval / system_action / system_proposal / governance_approval.
     * System actions require server-verified web confirmation and never fake local approval or send plain chat text.
     */
    private View buildApprovalUiCard(String type, JSONObject obj, String blockKey) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float r14 = ThemePalette.dp(ctx, 14);
        float r8 = ThemePalette.dp(ctx, 8);

        final boolean isSystemAction = isSystemActionApprovalType(type);
        String fallbackTitle = resolveApprovalFallbackTitle(type);
        final String title = firstNonEmpty(obj.optString("title", ""), obj.optString("heading", ""),
                obj.optString("name", ""), fallbackTitle);
        String defaultSummary = isSystemAction
                ? "该系统操作需在网页端完成安全核验后才会生效，请前往网页端查看完整变更明细并确认。"
                : "该操作需要你确认后才会执行。";
        String summary = firstNonEmpty(obj.optString("summary", ""), obj.optString("impact", ""),
                obj.optString("description", ""), obj.optString("reason", ""), obj.optString("message", ""),
                defaultSummary);
        final String refId = isSystemAction
                ? firstNonEmpty(
                        obj.optString("proposalId", ""),
                        obj.optString("proposal_id", ""),
                        obj.optString("reference", ""),
                        obj.optString("id", ""))
                : firstNonEmpty(
                        obj.optString("ticketId", ""),
                        obj.optString("ticket_id", ""),
                        obj.optString("proposalId", ""),
                        obj.optString("proposal_id", ""),
                        obj.optString("identifier", ""),
                        obj.optString("reference", ""),
                        obj.optString("id", ""));
        final String rawStatus = obj.optString("status", "").trim();
        final String approveLabel = firstNonEmpty(obj.optString("approveLabel", ""),
                obj.optString("approve_label", ""), "批准执行");
        final String rejectLabel = firstNonEmpty(obj.optString("rejectLabel", ""),
                obj.optString("reject_label", ""), "拒绝");
        final String handoffUrl = firstNonEmpty(obj.optString("url", ""),
                obj.optString("route", ""), obj.optString("path", ""));

        String sidPrefix = (activeSessionId != null ? activeSessionId : "") + "|ap|";
        final String refKey = refId.isEmpty() ? "" : (sidPrefix + "ref|" + refId);
        final String cardKey = (blockKey != null && !blockKey.isEmpty())
                ? (sidPrefix + "blk|" + blockKey)
                : (sidPrefix + "sig|" + type + "|" + title + "|" + summary.hashCode());
        String localDecision = isSystemAction ? "" : lookupApprovalDecision(cardKey, refKey);
        boolean settled = isApprovalStatusSettled(localDecision, rawStatus);
        boolean approved = isApprovalStatusApproved(localDecision, rawStatus);
        String statusLabel = formatApprovalStatusLabel(localDecision, rawStatus);
        if (isSystemAction && !settled && statusLabel.isEmpty()) {
            statusLabel = "需网页确认";
        }

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 13),
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 13));
        card.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, r14));
        if (Build.VERSION.SDK_INT >= 21 && !palette.dark) {
            card.setElevation(ThemePalette.dp(ctx, 1.5f));
        }
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.topMargin = ThemePalette.dp(ctx, 4);
        cardLp.bottomMargin = ThemePalette.dp(ctx, 12);
        card.setLayoutParams(cardLp);

        LinearLayout titleRow = new LinearLayout(ctx);
        titleRow.setOrientation(LinearLayout.HORIZONTAL);
        titleRow.setGravity(Gravity.CENTER_VERTICAL);
        card.addView(titleRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        FrameLayout warnBadge = new FrameLayout(ctx);
        warnBadge.setBackground(ThemePalette.rounded(palette.warningSoft, 0, 0, r8));
        LinearLayout.LayoutParams wbLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 30), ThemePalette.dp(ctx, 30));
        wbLp.rightMargin = ThemePalette.dp(ctx, 9);
        titleRow.addView(warnBadge, wbLp);

        ImageView shield = new ImageView(ctx);
        shield.setImageResource(R.drawable.ic_shield_alert);
        shield.setColorFilter(palette.warning, PorterDuff.Mode.SRC_IN);
        FrameLayout.LayoutParams shLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 16));
        shLp.gravity = Gravity.CENTER;
        warnBadge.addView(shield, shLp);

        TextView titleTv = new TextView(ctx);
        titleTv.setText(title);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        titleTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
        titleTv.setTextColor(palette.fg);
        titleRow.addView(titleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        final TextView badgeTv = new TextView(ctx);
        badgeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        badgeTv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        badgeTv.setPadding(ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 2),
                ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 2));
        LinearLayout.LayoutParams bdgLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        bdgLp.leftMargin = ThemePalette.dp(ctx, 8);
        styleApprovalStatusBadge(badgeTv, statusLabel, settled, approved);
        titleRow.addView(badgeTv, bdgLp);

        TextView bodyTv = new TextView(ctx);
        bodyTv.setText(summary);
        bodyTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        bodyTv.setTextColor(palette.muted);
        bodyTv.setLineSpacing(0f, 1.52f);
        LinearLayout.LayoutParams bLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        bLp.topMargin = ThemePalette.dp(ctx, 8);
        card.addView(bodyTv, bLp);

        if (isSystemAction && !refId.isEmpty()) {
            TextView refTv = new TextView(ctx);
            refTv.setText("操作单号：" + refId);
            refTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            refTv.setTypeface(Typeface.MONOSPACE);
            refTv.setTextColor(palette.faint);
            LinearLayout.LayoutParams refLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            refLp.topMargin = ThemePalette.dp(ctx, 6);
            card.addView(refTv, refLp);
        }

        final TextView statusTv = new TextView(ctx);
        statusTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        statusTv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        LinearLayout.LayoutParams stLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        stLp.topMargin = ThemePalette.dp(ctx, 10);

        if (settled) {
            statusTv.setText(approved ? "✓ 已批准执行" : (statusLabel.isEmpty() ? "已处理" : statusLabel));
            statusTv.setTextColor(approved ? palette.success : palette.faint);
            statusTv.setVisibility(VISIBLE);
            card.addView(statusTv, stLp);
            return card;
        }

        final LinearLayout btnRow = new LinearLayout(ctx);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams brLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        brLp.topMargin = ThemePalette.dp(ctx, 12);
        card.addView(btnRow, brLp);

        statusTv.setVisibility(GONE);
        card.addView(statusTv, stLp);

        if (isSystemAction) {
            TextView refreshBtn = makeActionButton(ctx, "刷新状态", false);
            refreshBtn.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    Toast.makeText(ctx, "请下拉刷新会话以核对最新执行状态", Toast.LENGTH_SHORT).show();
                }
            });
            LinearLayout.LayoutParams rfLp = new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 38), 1f);
            rfLp.rightMargin = ThemePalette.dp(ctx, 8);
            btnRow.addView(refreshBtn, rfLp);

            TextView webConfirmBtn = makeActionButton(ctx, "前往网页端确认", true);
            webConfirmBtn.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticConfirm(v);
                    if (host == null) return;
                    if (handoffUrl.startsWith("http://") || handoffUrl.startsWith("https://")) {
                        host.onOpenBrowserHandoff(handoffUrl, title);
                    } else {
                        String targetPath = handoffUrl.startsWith("/") ? handoffUrl : resolveActiveSessionWebPath();
                        host.onOpenInWorkbench(targetPath, title);
                    }
                }
            });
            btnRow.addView(webConfirmBtn, new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 38), 1f));
            return card;
        }

        TextView rejectBtn = makeActionButton(ctx, rejectLabel, false);
        rejectBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                recordApprovalDecision(cardKey, refKey, "rejected");
                btnRow.setVisibility(GONE);
                styleApprovalStatusBadge(badgeTv, "已拒绝", true, false);
                statusTv.setText("已拒绝");
                statusTv.setTextColor(palette.faint);
                statusTv.setVisibility(VISIBLE);
                if (host != null) {
                    String suffix = refId.isEmpty() ? "" : (" (" + refId + ")");
                    host.onSendMessage("拒绝执行：" + title + suffix, null);
                }
            }
        });
        LinearLayout.LayoutParams rjLp = new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 38), 1f);
        rjLp.rightMargin = ThemePalette.dp(ctx, 8);
        btnRow.addView(rejectBtn, rjLp);

        TextView approveBtn = makeActionButton(ctx, approveLabel, true);
        approveBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                recordApprovalDecision(cardKey, refKey, "approved");
                btnRow.setVisibility(GONE);
                styleApprovalStatusBadge(badgeTv, "已批准", true, true);
                statusTv.setText("✓ 已批准执行");
                statusTv.setTextColor(palette.success);
                statusTv.setVisibility(VISIBLE);
                if (host != null) {
                    String suffix = refId.isEmpty() ? "" : (" (" + refId + ")");
                    host.onSendMessage("批准执行：" + title + suffix, null);
                }
            }
        });
        btnRow.addView(approveBtn, new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 38), 1f));

        return card;
    }

    private View buildUiCalloutCard(JSONObject obj) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rLg = ThemePalette.dp(ctx, 12);
        String tone = obj.optString("tone", obj.optString("variant", "info")).trim().toLowerCase(Locale.US);
        String title = firstNonEmpty(obj.optString("title", ""), obj.optString("heading", ""));
        String body = firstNonEmpty(obj.optString("body", ""), obj.optString("text", ""),
                obj.optString("content", ""), obj.optString("message", ""));

        int accentColor;
        int bgColor;
        if ("warning".equals(tone) || "warn".equals(tone)) {
            accentColor = palette.warning;
            bgColor = palette.warningSoft;
        } else if ("danger".equals(tone) || "error".equals(tone)) {
            accentColor = palette.danger;
            bgColor = palette.dangerSoft;
        } else if ("success".equals(tone) || "tip".equals(tone)) {
            accentColor = palette.success;
            bgColor = palette.successSoft;
        } else {
            accentColor = palette.accent;
            bgColor = palette.accentSoft;
        }

        // Clean 1dp fine-bordered callout (.oc-callout, zero thick 3dp left bar)
        LinearLayout outer = new LinearLayout(ctx);
        outer.setOrientation(LinearLayout.VERTICAL);
        outer.setPadding(ThemePalette.dp(ctx, 13), ThemePalette.dp(ctx, 11),
                ThemePalette.dp(ctx, 13), ThemePalette.dp(ctx, 11));
        outer.setBackground(ThemePalette.rounded(bgColor, ThemePalette.withAlpha(accentColor, 64), stroke1, rLg));
        LinearLayout.LayoutParams outerLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        outerLp.topMargin = ThemePalette.dp(ctx, 2);
        outerLp.bottomMargin = ThemePalette.dp(ctx, 12);
        outer.setLayoutParams(outerLp);

        if (!title.isEmpty()) {
            TextView tTv = new TextView(ctx);
            applyInlineText(tTv, title);
            tTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            tTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
            tTv.setTextColor(accentColor);
            outer.addView(tTv);
        }
        if (!body.isEmpty()) {
            TextView bTv = new TextView(ctx);
            applyInlineText(bTv, body);
            bTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            bTv.setTextColor(palette.fg);
            bTv.setLineSpacing(0f, 1.55f);
            LinearLayout.LayoutParams bLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            if (!title.isEmpty()) {
                bLp.topMargin = ThemePalette.dp(ctx, 4);
            }
            outer.addView(bTv, bLp);
        }
        return outer;
    }

    private View buildUiKvCard(JSONObject obj) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rLg = ThemePalette.dp(ctx, 12);
        String title = firstNonEmpty(obj.optString("title", ""), obj.optString("heading", ""));

        List<String[]> pairs = new ArrayList<String[]>();
        JSONArray arr = obj.optJSONArray("items");
        if (arr == null) arr = obj.optJSONArray("pairs");
        if (arr == null) arr = obj.optJSONArray("entries");
        if (arr == null) arr = obj.optJSONArray("rows");
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                Object elem = arr.opt(i);
                if (elem instanceof JSONObject) {
                    JSONObject it = (JSONObject) elem;
                    String k = firstNonEmpty(it.optString("key", ""), it.optString("label", ""), it.optString("name", ""));
                    String v = jsonValueToDisplay(it.opt("value"));
                    if (!k.isEmpty() || !v.isEmpty()) {
                        pairs.add(new String[] { k, v });
                    }
                } else if (elem instanceof JSONArray) {
                    JSONArray row = (JSONArray) elem;
                    if (row.length() >= 2) {
                        pairs.add(new String[] { jsonValueToDisplay(row.opt(0)), jsonValueToDisplay(row.opt(1)) });
                    }
                }
            }
        } else {
            JSONObject mapObj = obj.optJSONObject("data");
            if (mapObj == null) mapObj = obj.optJSONObject("pairs");
            if (mapObj == null) mapObj = obj.optJSONObject("fields");
            if (mapObj != null) {
                Iterator<String> keys = mapObj.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    pairs.add(new String[] { k, jsonValueToDisplay(mapObj.opt(k)) });
                }
            }
        }

        if (pairs.isEmpty()) {
            return buildInteractiveViewCard(title.isEmpty() ? "交互视图" : title, "点击前往查看完整信息。");
        }

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, rLg));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.topMargin = ThemePalette.dp(ctx, 2);
        cardLp.bottomMargin = ThemePalette.dp(ctx, 12);
        card.setLayoutParams(cardLp);

        if (!title.isEmpty()) {
            TextView tTv = new TextView(ctx);
            tTv.setText(title);
            tTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            tTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
            tTv.setTextColor(palette.fg);
            tTv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                    ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8));
            card.addView(tTv);

            View div = new View(ctx);
            div.setBackgroundColor(palette.border);
            card.addView(div, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, stroke1));
        }

        for (int i = 0; i < pairs.size(); i++) {
            String[] pair = pairs.get(i);
            LinearLayout row = new LinearLayout(ctx);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 9),
                    ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 9));
            if (i % 2 == 1) {
                row.setBackgroundColor(palette.hover);
            }
            card.addView(row, new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

            TextView kTv = new TextView(ctx);
            kTv.setText(pair[0]);
            kTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            kTv.setTextColor(palette.faint);
            LinearLayout.LayoutParams kLp = new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 0.38f);
            kLp.rightMargin = ThemePalette.dp(ctx, 10);
            row.addView(kTv, kLp);

            TextView vTv = new TextView(ctx);
            applyInlineText(vTv, pair[1]);
            vTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            vTv.setTextColor(palette.fg);
            ThemePalette.applyTnum(vTv);
            row.addView(vTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 0.62f));

            if (i < pairs.size() - 1) {
                View div = new View(ctx);
                div.setBackgroundColor(palette.border);
                card.addView(div, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, stroke1));
            }
        }
        return card;
    }

    private View buildUiStatsCard(JSONObject obj) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rLg = ThemePalette.dp(ctx, 12);
        String title = firstNonEmpty(obj.optString("title", ""), obj.optString("heading", ""));
        String source = obj.optString("source", "").trim();

        JSONArray items = obj.optJSONArray("items");
        if (items == null) items = obj.optJSONArray("stats");
        if (items == null) items = obj.optJSONArray("metrics");
        if (items == null || items.length() == 0) {
            return buildInteractiveViewCard(title.isEmpty() ? "数据概览" : title, "点击前往查看完整数据。");
        }

        LinearLayout wrap = new LinearLayout(ctx);
        wrap.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams wrapLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        wrapLp.topMargin = ThemePalette.dp(ctx, 2);
        wrapLp.bottomMargin = ThemePalette.dp(ctx, 12);
        wrap.setLayoutParams(wrapLp);

        if (!title.isEmpty()) {
            TextView tTv = new TextView(ctx);
            tTv.setText(title);
            tTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            tTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
            tTv.setTextColor(palette.fg);
            LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            tLp.bottomMargin = ThemePalette.dp(ctx, 8);
            wrap.addView(tTv, tLp);
        }

        int count = items.length();
        int cols = count == 1 ? 1 : 2;
        for (int i = 0; i < count; i += cols) {
            LinearLayout row = new LinearLayout(ctx);
            row.setOrientation(LinearLayout.HORIZONTAL);
            LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            if (i + cols < count) {
                rLp.bottomMargin = ThemePalette.dp(ctx, 8);
            }
            wrap.addView(row, rLp);

            for (int c = 0; c < cols; c++) {
                int idx = i + c;
                if (idx >= count) {
                    View spacer = new View(ctx);
                    LinearLayout.LayoutParams spLp = new LinearLayout.LayoutParams(0, 1, 1f);
                    spLp.leftMargin = ThemePalette.dp(ctx, 4);
                    row.addView(spacer, spLp);
                    continue;
                }
                JSONObject it = items.optJSONObject(idx);
                LinearLayout tile = new LinearLayout(ctx);
                tile.setOrientation(LinearLayout.VERTICAL);
                tile.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                        ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
                tile.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, rLg));
                LinearLayout.LayoutParams tileLp = new LinearLayout.LayoutParams(0, LayoutParams.MATCH_PARENT, 1f);
                if (cols > 1) {
                    if (c == 0) tileLp.rightMargin = ThemePalette.dp(ctx, 4);
                    else tileLp.leftMargin = ThemePalette.dp(ctx, 4);
                }
                row.addView(tile, tileLp);

                if (it == null) {
                    continue;
                }
                String label = firstNonEmpty(it.optString("label", ""), it.optString("title", ""), it.optString("name", ""));
                String valStr = jsonValueToDisplay(it.opt("value"));
                String unit = it.optString("unit", "").trim();
                String delta = it.optString("delta", "").trim();
                String tone = it.optString("tone", "").trim().toLowerCase(Locale.US);
                String basis = it.optString("basis", "").trim();

                if (!label.isEmpty()) {
                    TextView lTv = new TextView(ctx);
                    lTv.setText(label);
                    lTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
                    lTv.setTextColor(palette.faint);
                    tile.addView(lTv);
                }

                TextView vTv = new TextView(ctx);
                vTv.setText(unit.isEmpty() ? valStr : (valStr + " " + unit));
                vTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 19);
                vTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
                vTv.setTextColor(palette.fg);
                ThemePalette.applyTnum(vTv);
                LinearLayout.LayoutParams vLp = new LinearLayout.LayoutParams(
                        LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                vLp.topMargin = ThemePalette.dp(ctx, 4);
                tile.addView(vTv, vLp);

                if (!delta.isEmpty()) {
                    TextView dTv = new TextView(ctx);
                    dTv.setText(delta);
                    dTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
                    ThemePalette.applyTnum(dTv);
                    if ("up".equals(tone) || "positive".equals(tone) || "success".equals(tone)) {
                        dTv.setTextColor(palette.success);
                    } else if ("down".equals(tone) || "negative".equals(tone) || "danger".equals(tone)) {
                        dTv.setTextColor(palette.danger);
                    } else {
                        dTv.setTextColor(palette.muted);
                    }
                    LinearLayout.LayoutParams dLp = new LinearLayout.LayoutParams(
                            LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
                    dLp.topMargin = ThemePalette.dp(ctx, 3);
                    tile.addView(dTv, dLp);
                }

                if (!basis.isEmpty()) {
                    TextView bTv = new TextView(ctx);
                    bTv.setText(basis);
                    bTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
                    bTv.setTextColor(palette.faint);
                    LinearLayout.LayoutParams bLp = new LinearLayout.LayoutParams(
                            LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                    bLp.topMargin = ThemePalette.dp(ctx, 3);
                    tile.addView(bTv, bLp);
                }
            }
        }

        if (!source.isEmpty()) {
            TextView sTv = new TextView(ctx);
            sTv.setText("来源：" + source);
            sTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            sTv.setTextColor(palette.faint);
            LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            sLp.topMargin = ThemePalette.dp(ctx, 6);
            wrap.addView(sTv, sLp);
        }

        return wrap;
    }

    private View buildUiStepsCard(JSONObject obj) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rLg = ThemePalette.dp(ctx, 12);
        String title = firstNonEmpty(obj.optString("title", ""), obj.optString("heading", ""));

        JSONArray items = obj.optJSONArray("items");
        if (items == null) items = obj.optJSONArray("steps");
        if (items == null || items.length() == 0) {
            return buildInteractiveViewCard(title.isEmpty() ? "步骤清单" : title, "点击前往查看完整内容。");
        }

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 12),
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 10));
        card.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, rLg));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.topMargin = ThemePalette.dp(ctx, 2);
        cardLp.bottomMargin = ThemePalette.dp(ctx, 12);
        card.setLayoutParams(cardLp);

        if (!title.isEmpty()) {
            TextView tTv = new TextView(ctx);
            tTv.setText(title);
            tTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
            tTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
            tTv.setTextColor(palette.fg);
            LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            tLp.bottomMargin = ThemePalette.dp(ctx, 12);
            card.addView(tTv, tLp);
        }

        int n = items.length();
        for (int i = 0; i < n; i++) {
            Object rawItem = items.opt(i);
            String stepTitle;
            String stepDetail = "";
            String stepTime = "";
            boolean done = false;
            if (rawItem instanceof JSONObject) {
                JSONObject it = (JSONObject) rawItem;
                stepTitle = firstNonEmpty(it.optString("title", ""), it.optString("label", ""), it.optString("name", ""));
                stepDetail = firstNonEmpty(it.optString("detail", ""), it.optString("desc", ""),
                        it.optString("description", ""), it.optString("body", ""));
                stepTime = it.optString("time", "").trim();
                done = it.optBoolean("done", false);
            } else {
                stepTitle = jsonValueToDisplay(rawItem);
            }

            LinearLayout stepRow = new LinearLayout(ctx);
            stepRow.setOrientation(LinearLayout.HORIZONTAL);
            card.addView(stepRow, new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

            // Left timeline indicator column
            LinearLayout leftCol = new LinearLayout(ctx);
            leftCol.setOrientation(LinearLayout.VERTICAL);
            leftCol.setGravity(Gravity.CENTER_HORIZONTAL);
            LinearLayout.LayoutParams lcLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 24), LayoutParams.MATCH_PARENT);
            lcLp.rightMargin = ThemePalette.dp(ctx, 10);
            stepRow.addView(leftCol, lcLp);

            TextView badge = new TextView(ctx);
            badge.setText(done ? "✓" : String.valueOf(i + 1));
            badge.setGravity(Gravity.CENTER);
            badge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
            badge.setTypeface(ThemePalette.FONT_SANS_BOLD);
            ThemePalette.applyTnum(badge);
            badge.setTextColor(done ? 0xFFFFFFFF : palette.accent);
            badge.setBackground(ThemePalette.circle(
                    done ? palette.success : palette.accentSoft,
                    done ? 0 : ThemePalette.withAlpha(palette.accent, 80),
                    done ? 0 : stroke1));
            leftCol.addView(badge, new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 22), ThemePalette.dp(ctx, 22)));

            if (i < n - 1) {
                View line = new View(ctx);
                line.setBackgroundColor(palette.borderStrong);
                LinearLayout.LayoutParams lnLp = new LinearLayout.LayoutParams(
                        ThemePalette.dp(ctx, 1.5f), 0, 1f);
                lnLp.topMargin = ThemePalette.dp(ctx, 4);
                lnLp.bottomMargin = ThemePalette.dp(ctx, 4);
                leftCol.addView(line, lnLp);
            }

            // Right step content
            LinearLayout rightCol = new LinearLayout(ctx);
            rightCol.setOrientation(LinearLayout.VERTICAL);
            rightCol.setPadding(0, 0, 0, i < n - 1 ? ThemePalette.dp(ctx, 12) : ThemePalette.dp(ctx, 2));
            stepRow.addView(rightCol, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

            if (!stepTime.isEmpty()) {
                TextView timeTv = new TextView(ctx);
                timeTv.setText(stepTime);
                timeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
                timeTv.setTextColor(palette.accent);
                ThemePalette.applyTnum(timeTv);
                rightCol.addView(timeTv);
            }

            if (!stepTitle.isEmpty()) {
                TextView stTv = new TextView(ctx);
                applyInlineText(stTv, stepTitle);
                stTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
                stTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
                stTv.setTextColor(palette.fg);
                rightCol.addView(stTv);
            }

            if (!stepDetail.isEmpty()) {
                TextView sdTv = new TextView(ctx);
                applyInlineText(sdTv, stepDetail);
                sdTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
                sdTv.setTextColor(palette.muted);
                sdTv.setLineSpacing(0f, 1.48f);
                LinearLayout.LayoutParams sdLp = new LinearLayout.LayoutParams(
                        LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                sdLp.topMargin = ThemePalette.dp(ctx, 3);
                rightCol.addView(sdTv, sdLp);
            }
        }

        return card;
    }

    private View buildUiCardsGroup(JSONObject obj) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rLg = ThemePalette.dp(ctx, 12);
        String title = firstNonEmpty(obj.optString("title", ""), obj.optString("heading", ""));
        String verdict = obj.optString("verdict", "").trim();

        JSONArray items = obj.optJSONArray("items");
        if (items == null) items = obj.optJSONArray("cards");
        if (items == null || items.length() == 0) {
            return buildInteractiveViewCard(title.isEmpty() ? "交互视图" : title, "点击前往查看详情。");
        }

        LinearLayout wrap = new LinearLayout(ctx);
        wrap.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams wrapLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        wrapLp.topMargin = ThemePalette.dp(ctx, 2);
        wrapLp.bottomMargin = ThemePalette.dp(ctx, 12);
        wrap.setLayoutParams(wrapLp);

        if (!title.isEmpty()) {
            TextView tTv = new TextView(ctx);
            tTv.setText(title);
            tTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
            tTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
            tTv.setTextColor(palette.fg);
            LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            tLp.bottomMargin = ThemePalette.dp(ctx, 8);
            wrap.addView(tTv, tLp);
        }

        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null) {
                continue;
            }
            boolean recommended = it.optBoolean("recommended", false);
            String cTitle = firstNonEmpty(it.optString("title", ""), it.optString("name", ""), it.optString("label", ""));
            String tag = firstNonEmpty(it.optString("tag", ""), it.optString("badge", ""), recommended ? "推荐" : "");
            String summary = firstNonEmpty(it.optString("summary", ""), it.optString("desc", ""),
                    it.optString("description", ""), it.optString("body", ""));

            LinearLayout card = new LinearLayout(ctx);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setPadding(ThemePalette.dp(ctx, 13), ThemePalette.dp(ctx, 11),
                    ThemePalette.dp(ctx, 13), ThemePalette.dp(ctx, 11));
            card.setBackground(ThemePalette.rounded(
                    palette.surface,
                    recommended ? palette.accent : palette.border,
                    stroke1, rLg));
            LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            cLp.bottomMargin = ThemePalette.dp(ctx, 8);
            wrap.addView(card, cLp);

            LinearLayout headRow = new LinearLayout(ctx);
            headRow.setOrientation(LinearLayout.HORIZONTAL);
            headRow.setGravity(Gravity.CENTER_VERTICAL);
            card.addView(headRow, new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

            TextView ctTv = new TextView(ctx);
            applyInlineText(ctTv, cTitle);
            ctTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
            ctTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
            ctTv.setTextColor(palette.fg);
            headRow.addView(ctTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

            if (!tag.isEmpty()) {
                TextView tagTv = new TextView(ctx);
                tagTv.setText(tag);
                tagTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
                tagTv.setTextColor(recommended ? palette.accent : palette.muted);
                tagTv.setPadding(ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 2),
                        ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 2));
                tagTv.setBackground(ThemePalette.rounded(
                        recommended ? palette.accentSoft : palette.hover, 0, 0, ThemePalette.dp(ctx, 6)));
                headRow.addView(tagTv);
            }

            if (!summary.isEmpty()) {
                TextView sTv = new TextView(ctx);
                applyInlineText(sTv, summary);
                sTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
                sTv.setTextColor(palette.muted);
                sTv.setLineSpacing(0f, 1.5f);
                LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
                        LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                sLp.topMargin = ThemePalette.dp(ctx, 5);
                card.addView(sTv, sLp);
            }

            appendCardBulletList(card, it.optJSONArray("points"), "• ", palette.fg);
            appendCardBulletList(card, it.optJSONArray("pros"), "+ ", palette.success);
            appendCardBulletList(card, it.optJSONArray("cons"), "- ", palette.warning);
        }

        if (!verdict.isEmpty()) {
            TextView vTv = new TextView(ctx);
            applyInlineText(vTv, "结论：" + verdict);
            vTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            vTv.setTextColor(palette.fg);
            vTv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8),
                    ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 8));
            vTv.setBackground(ThemePalette.rounded(palette.accentSoft, 0, 0, ThemePalette.dp(ctx, 8)));
            wrap.addView(vTv, new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
        }

        return wrap;
    }

    private void appendCardBulletList(LinearLayout parent, JSONArray arr, String prefix, int color) {
        if (arr == null || arr.length() == 0) {
            return;
        }
        Context ctx = getContext();
        for (int i = 0; i < arr.length(); i++) {
            String txt = jsonValueToDisplay(arr.opt(i));
            if (txt.isEmpty()) {
                continue;
            }
            TextView tv = new TextView(ctx);
            applyInlineText(tv, prefix + txt);
            tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            tv.setTextColor(color);
            tv.setLineSpacing(0f, 1.45f);
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            lp.topMargin = ThemePalette.dp(ctx, 3);
            parent.addView(tv, lp);
        }
    }

    private View buildUiTableCard(JSONObject obj) {
        String title = firstNonEmpty(obj.optString("title", ""), obj.optString("heading", ""));
        String source = obj.optString("source", "").trim();
        String note = obj.optString("note", "").trim();

        List<String> headers = new ArrayList<String>();
        List<String> rawColKeys = new ArrayList<String>();
        JSONArray cols = obj.optJSONArray("columns");
        if (cols == null) cols = obj.optJSONArray("headers");
        if (cols != null) {
            for (int i = 0; i < cols.length(); i++) {
                Object c = cols.opt(i);
                if (c instanceof JSONObject) {
                    JSONObject co = (JSONObject) c;
                    String lbl = firstNonEmpty(co.optString("label", ""), co.optString("title", ""), co.optString("key", ""));
                    String unit = co.optString("unit", "").trim();
                    headers.add(unit.isEmpty() ? lbl : (lbl + " (" + unit + ")"));
                    rawColKeys.add(firstNonEmpty(co.optString("key", ""), lbl));
                } else {
                    String s = jsonValueToDisplay(c);
                    headers.add(s);
                    rawColKeys.add(s);
                }
            }
        }

        List<List<String>> rows = new ArrayList<List<String>>();
        JSONArray rowsArr = obj.optJSONArray("rows");
        if (rowsArr != null) {
            for (int r = 0; r < rowsArr.length(); r++) {
                Object rowObj = rowsArr.opt(r);
                List<String> rowCells = new ArrayList<String>();
                if (rowObj instanceof JSONArray) {
                    JSONArray ra = (JSONArray) rowObj;
                    for (int c = 0; c < ra.length(); c++) {
                        rowCells.add(jsonValueToDisplay(ra.opt(c)));
                    }
                } else if (rowObj instanceof JSONObject) {
                    JSONObject ro = (JSONObject) rowObj;
                    for (int c = 0; c < rawColKeys.size(); c++) {
                        rowCells.add(jsonValueToDisplay(ro.opt(rawColKeys.get(c))));
                    }
                }
                if (!rowCells.isEmpty()) {
                    rows.add(rowCells);
                }
            }
        }

        if (headers.isEmpty() && rows.isEmpty()) {
            return buildInteractiveViewCard(title.isEmpty() ? "交互视图" : title, "点击前往查看完整表格。");
        }
        return buildTableView(title, headers, rows, source, note);
    }

    private String resolveActiveSessionWebPath() {
        if (activeSessionId != null && !activeSessionId.trim().isEmpty()) {
            return "/s/" + activeSessionId.trim();
        }
        return "/";
    }

    private View buildInteractiveViewCard(String title, String summary) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rLg = ThemePalette.dp(ctx, 12);
        float rMd = ThemePalette.dp(ctx, 8);
        final String displayTitle = (title != null && !title.trim().isEmpty()) ? title.trim() : "交互视图";

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 12),
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 12));
        card.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, rLg));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.topMargin = ThemePalette.dp(ctx, 2);
        cardLp.bottomMargin = ThemePalette.dp(ctx, 12);
        card.setLayoutParams(cardLp);

        LinearLayout topRow = new LinearLayout(ctx);
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);
        card.addView(topRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        FrameLayout iconBox = new FrameLayout(ctx);
        iconBox.setBackground(ThemePalette.rounded(palette.accentSoft, 0, 0, ThemePalette.dp(ctx, 8)));
        LinearLayout.LayoutParams ibLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 32), ThemePalette.dp(ctx, 32));
        ibLp.rightMargin = ThemePalette.dp(ctx, 10);
        topRow.addView(iconBox, ibLp);

        ImageView iv = new ImageView(ctx);
        iv.setImageResource(R.drawable.ic_compass);
        iv.setColorFilter(palette.accent, PorterDuff.Mode.SRC_IN);
        FrameLayout.LayoutParams ivLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 17), ThemePalette.dp(ctx, 17));
        ivLp.gravity = Gravity.CENTER;
        iconBox.addView(iv, ivLp);

        LinearLayout textCol = new LinearLayout(ctx);
        textCol.setOrientation(LinearLayout.VERTICAL);
        topRow.addView(textCol, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        TextView titleTv = new TextView(ctx);
        titleTv.setText(displayTitle);
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        titleTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
        titleTv.setTextColor(palette.fg);
        textCol.addView(titleTv);

        if (summary != null && !summary.trim().isEmpty()) {
            TextView sumTv = new TextView(ctx);
            sumTv.setText(summary.trim());
            sumTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
            sumTv.setTextColor(palette.faint);
            sumTv.setMaxLines(3);
            sumTv.setEllipsize(TextUtils.TruncateAt.END);
            LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            sLp.topMargin = ThemePalette.dp(ctx, 2);
            textCol.addView(sumTv, sLp);
        }

        TextView openBtn = new TextView(ctx);
        openBtn.setText("前往查看");
        openBtn.setGravity(Gravity.CENTER);
        openBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        openBtn.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        openBtn.setTextColor(palette.accent);
        openBtn.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 9),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 9));
        openBtn.setBackground(ThemePalette.rippleRounded(
                palette.accentSoft, ThemePalette.withAlpha(palette.accent, 80), stroke1, rMd, palette.active));
        openBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                String targetPath = resolveActiveSessionWebPath();
                if (host != null) {
                    host.onOpenInWorkbench(targetPath, displayTitle);
                } else {
                    openExternalOrWorkbenchUrl(targetPath);
                }
            }
        });
        LinearLayout.LayoutParams btnLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        btnLp.topMargin = ThemePalette.dp(ctx, 10);
        card.addView(openBtn, btnLp);

        return card;
    }

    private static String buildComplexUiCardSummary(String type, JSONObject obj) {
        if ("chart".equals(type)) {
            String kind = obj.optString("kind", "").trim().toLowerCase(Locale.US);
            String kindLabel = "bar".equals(kind) ? "柱状图"
                    : ("line".equals(kind) ? "折线图"
                    : ("area".equals(kind) ? "面积图"
                    : ("pie".equals(kind) ? "饼图" : "数据图表")));
            JSONArray series = obj.optJSONArray("series");
            JSONArray labels = obj.optJSONArray("labels");
            StringBuilder sb = new StringBuilder(kindLabel);
            if (series != null && series.length() > 0) {
                sb.append(" · ").append(series.length()).append(" 组数据");
            }
            if (labels != null && labels.length() > 0) {
                sb.append(" · ").append(labels.length()).append(" 个维度");
            }
            return sb.toString();
        }
        if ("calculator".equals(type)) {
            JSONArray inputs = obj.optJSONArray("inputs");
            JSONArray outputs = obj.optJSONArray("outputs");
            return "交互计算器 · " + (inputs != null ? inputs.length() : 0) + " 项输入 / "
                    + (outputs != null ? outputs.length() : 0) + " 项结果";
        }
        if ("tabs".equals(type)) {
            JSONArray tabs = obj.optJSONArray("tabs");
            if (tabs != null && tabs.length() > 0) {
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < tabs.length() && i < 4; i++) {
                    JSONObject t = tabs.optJSONObject(i);
                    if (t != null) {
                        String l = t.optString("label", "").trim();
                        if (!l.isEmpty()) {
                            if (sb.length() > 0) sb.append(" · ");
                            sb.append(l);
                        }
                    }
                }
                if (sb.length() > 0) {
                    return sb.toString();
                }
            }
        }
        String desc = firstNonEmpty(obj.optString("subtitle", ""), obj.optString("summary", ""), obj.optString("note", ""));
        return desc.isEmpty() ? "包含交互式内容，点击前往查看完整体验。" : desc;
    }

    private static String extractInteractiveViewTitle(String raw) {
        if (raw == null || raw.trim().isEmpty()) {
            return "交互视图";
        }
        String trimmed = raw.trim();
        try {
            if (trimmed.startsWith("{")) {
                JSONObject obj = new JSONObject(trimmed);
                String t = firstNonEmpty(obj.optString("title", ""), obj.optString("name", ""));
                if (!t.isEmpty() && !t.toLowerCase(Locale.US).contains("openui")) {
                    return t;
                }
            }
        } catch (Exception ignored) {
        }
        int titleIdx = trimmed.indexOf("title:");
        if (titleIdx >= 0) {
            int start = titleIdx + 6;
            int end = trimmed.indexOf('\n', start);
            String line = (end > start ? trimmed.substring(start, end) : trimmed.substring(start)).trim();
            line = line.replace("\"", "").replace("'", "").replace(",", "").trim();
            if (!line.isEmpty() && line.length() <= 40 && !line.toLowerCase(Locale.US).contains("openui")) {
                return line;
            }
        }
        return "交互视图";
    }

    private static String extractInteractiveViewSummary(String raw) {
        return "包含交互式内容，点击前往查看完整体验。";
    }

    private static String combineSourceAndNote(String source, String note) {
        String s = source == null ? "" : source.trim();
        String n = note == null ? "" : note.trim();
        if (!s.isEmpty() && !n.isEmpty()) {
            return "来源：" + s + " · " + n;
        }
        if (!s.isEmpty()) {
            return "来源：" + s;
        }
        return n;
    }

    private static String firstNonEmpty(String... vals) {
        if (vals == null) return "";
        for (int i = 0; i < vals.length; i++) {
            if (vals[i] != null && !vals[i].trim().isEmpty()) {
                return vals[i].trim();
            }
        }
        return "";
    }

    private static String jsonValueToDisplay(Object val) {
        if (val == null || val == JSONObject.NULL) {
            return "—";
        }
        String s = String.valueOf(val).trim();
        return s.isEmpty() ? "—" : s;
    }

    private View buildParagraphView(String text) {
        Context ctx = getContext();
        TextView tv = new TextView(ctx);
        applyInlineText(tv, text);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        tv.setTextColor(palette.fg);
        tv.setLineSpacing(0f, 1.65f);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = ThemePalette.dp(ctx, 10);
        tv.setLayoutParams(lp);
        return tv;
    }

    private View buildCodeCardView(String language, final String codeText, final boolean streaming, final String blockKey) {
        final Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        final float rLg = ThemePalette.dp(ctx, 12);
        final String safeCode = codeText == null ? "" : codeText;
        final int totalLines = HumanCopy.countCodeLines(safeCode);
        final String stableKey = (blockKey != null && !blockKey.isEmpty())
                ? blockKey
                : ("code_" + safeCode.length() + "_" + safeCode.hashCode());
        final boolean collapsible = HumanCopy.shouldCollapseCodeBlock(safeCode, streaming);
        final boolean[] isCollapsed = new boolean[] { collapsible && !expandedCodeBlockKeys.contains(stableKey) };
        final boolean[] isWrapped = new boolean[] { wrappedCodeBlockKeys.contains(stableKey) };

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(ThemePalette.rounded(palette.code, palette.border, stroke1, rLg));
        if (Build.VERSION.SDK_INT >= 21) {
            if (!palette.dark) {
                card.setElevation(ThemePalette.dp(ctx, 1));
            }
            card.setOutlineProvider(new ViewOutlineProvider() {
                @Override
                public void getOutline(View view, Outline outline) {
                    outline.setRoundRect(0, 0, view.getWidth(), view.getHeight(), rLg);
                }
            });
            card.setClipToOutline(true);
        }
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = ThemePalette.dp(ctx, 12);
        card.setLayoutParams(cardLp);

        // .oc-code-shell-header: frosted subtle header bar (icon + language + line count + wrap toggle + copy)
        LinearLayout topBar = new LinearLayout(ctx);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 6),
                ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 6));
        topBar.setBackgroundColor(palette.codeHeader);
        card.addView(topBar, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 36)));

        String langLabel = (language != null && !language.trim().isEmpty())
                ? language.trim().toLowerCase(Locale.US) : "code";
        boolean isShellLang = "bash".equals(langLabel) || "sh".equals(langLabel) || "shell".equals(langLabel)
                || "zsh".equals(langLabel) || "console".equals(langLabel) || "terminal".equals(langLabel);

        ImageView langIcon = new ImageView(ctx);
        langIcon.setImageResource(isShellLang ? R.drawable.ic_terminal : R.drawable.ic_code);
        langIcon.setColorFilter(palette.muted, PorterDuff.Mode.SRC_IN);
        LinearLayout.LayoutParams liLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 13), ThemePalette.dp(ctx, 13));
        liLp.rightMargin = ThemePalette.dp(ctx, 6);
        topBar.addView(langIcon, liLp);

        TextView langTv = new TextView(ctx);
        langTv.setText(langLabel);
        langTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        langTv.setTypeface(ThemePalette.FONT_MONO_MEDIUM);
        langTv.setTextColor(palette.muted);
        topBar.addView(langTv, new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));

        TextView linesTagTv = new TextView(ctx);
        linesTagTv.setText(totalLines + " 行");
        linesTagTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f);
        linesTagTv.setTypeface(ThemePalette.FONT_MONO_REGULAR);
        linesTagTv.setTextColor(palette.faint);
        ThemePalette.applyTnum(linesTagTv);
        LinearLayout.LayoutParams ltLp = new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f);
        ltLp.leftMargin = ThemePalette.dp(ctx, 8);
        topBar.addView(linesTagTv, ltLp);

        // Wrap toggle button
        final LinearLayout wrapBtn = new LinearLayout(ctx);
        wrapBtn.setOrientation(LinearLayout.HORIZONTAL);
        wrapBtn.setGravity(Gravity.CENTER_VERTICAL);
        wrapBtn.setPadding(ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 4),
                ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 4));
        wrapBtn.setBackground(ThemePalette.rippleRounded(
                0x00000000, 0, 0, ThemePalette.dp(ctx, 6), palette.active));
        LinearLayout.LayoutParams wbLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        wbLp.rightMargin = ThemePalette.dp(ctx, 2);
        topBar.addView(wrapBtn, wbLp);

        final ImageView wrapIcon = new ImageView(ctx);
        wrapIcon.setImageResource(R.drawable.ic_wrap);
        wrapIcon.setColorFilter(isWrapped[0] ? palette.accent : palette.faint, PorterDuff.Mode.SRC_IN);
        LinearLayout.LayoutParams wiLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 13), ThemePalette.dp(ctx, 13));
        wiLp.rightMargin = ThemePalette.dp(ctx, 3);
        wrapBtn.addView(wrapIcon, wiLp);

        final TextView wrapLabel = new TextView(ctx);
        wrapLabel.setText("换行");
        wrapLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        wrapLabel.setTextColor(isWrapped[0] ? palette.accent : palette.muted);
        wrapBtn.addView(wrapLabel);

        // Copy button
        final LinearLayout copyBtn = new LinearLayout(ctx);
        copyBtn.setOrientation(LinearLayout.HORIZONTAL);
        copyBtn.setGravity(Gravity.CENTER_VERTICAL);
        copyBtn.setPadding(ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 4),
                ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 4));
        copyBtn.setBackground(ThemePalette.rippleRounded(
                0x00000000, 0, 0, ThemePalette.dp(ctx, 6), palette.active));
        topBar.addView(copyBtn);

        final ImageView copyIcon = new ImageView(ctx);
        copyIcon.setImageResource(R.drawable.ic_copy);
        copyIcon.setColorFilter(palette.faint, PorterDuff.Mode.SRC_IN);
        LinearLayout.LayoutParams ciLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 13), ThemePalette.dp(ctx, 13));
        ciLp.rightMargin = ThemePalette.dp(ctx, 4);
        copyBtn.addView(copyIcon, ciLp);

        final TextView copyLabel = new TextView(ctx);
        copyLabel.setText(R.string.chat_copy);
        copyLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        copyLabel.setTextColor(palette.muted);
        copyBtn.addView(copyLabel);

        copyBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                copyTextToClipboard(safeCode);
                copyIcon.setImageResource(R.drawable.ic_check);
                copyIcon.setColorFilter(palette.success, PorterDuff.Mode.SRC_IN);
                copyLabel.setText(R.string.chat_copied);
                copyLabel.setTextColor(palette.success);
                mainHandler.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        copyIcon.setImageResource(R.drawable.ic_copy);
                        copyIcon.setColorFilter(palette.faint, PorterDuff.Mode.SRC_IN);
                        copyLabel.setText(R.string.chat_copy);
                        copyLabel.setTextColor(palette.muted);
                    }
                }, 1500);
            }
        });

        View divider = new View(ctx);
        divider.setBackgroundColor(palette.border);
        card.addView(divider, new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, stroke1));

        // Body wrapper with optional bottom fade overlay for collapsed >40-line history code blocks
        final FrameLayout bodyWrap = new FrameLayout(ctx);
        card.addView(bodyWrap, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        final HorizontalScrollView hScroll = new HorizontalScrollView(ctx);
        hScroll.setHorizontalScrollBarEnabled(true);
        hScroll.setFillViewport(true);
        bodyWrap.addView(hScroll, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        final TextView codeTv = new TextView(ctx);
        codeTv.setTypeface(ThemePalette.FONT_MONO_REGULAR);
        codeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        codeTv.setTextColor(palette.fg);
        codeTv.setLineSpacing(0f, 1.56f);
        codeTv.setTextIsSelectable(true);
        codeTv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 12));
        hScroll.addView(codeTv, new HorizontalScrollView.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));

        // Wrapped-mode TextView (swaps seamlessly without re-inflating parent)
        final TextView wrappedCodeTv = new TextView(ctx);
        wrappedCodeTv.setTypeface(ThemePalette.FONT_MONO_REGULAR);
        wrappedCodeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        wrappedCodeTv.setTextColor(palette.fg);
        wrappedCodeTv.setLineSpacing(0f, 1.56f);
        wrappedCodeTv.setTextIsSelectable(true);
        wrappedCodeTv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 12));
        wrappedCodeTv.setVisibility(GONE);
        bodyWrap.addView(wrappedCodeTv, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Bottom soft fade overlay + "展开全部 N 行" button when collapsed
        final FrameLayout fadeOverlay = new FrameLayout(ctx);
        fadeOverlay.setBackground(new GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                new int[] {
                        ThemePalette.withAlpha(palette.code, 0),
                        ThemePalette.withAlpha(palette.code, 215),
                        palette.code
                }));
        FrameLayout.LayoutParams foLp = new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 68));
        foLp.gravity = Gravity.BOTTOM;
        bodyWrap.addView(fadeOverlay, foLp);

        final TextView expandBtn = new TextView(ctx);
        expandBtn.setText("展开全部 " + totalLines + " 行");
        expandBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        expandBtn.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        expandBtn.setTextColor(palette.fg);
        expandBtn.setGravity(Gravity.CENTER);
        expandBtn.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 6),
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 6));
        expandBtn.setBackground(ThemePalette.rippleRounded(
                palette.surface, palette.borderStrong, stroke1, ThemePalette.dp(ctx, 999), palette.active));
        FrameLayout.LayoutParams ebLp = new FrameLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        ebLp.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
        ebLp.bottomMargin = ThemePalette.dp(ctx, 10);
        fadeOverlay.addView(expandBtn, ebLp);

        // Subtle collapse footer shown when a >40-line code block is expanded
        final TextView collapseFooterBtn = new TextView(ctx);
        collapseFooterBtn.setText("收起代码");
        collapseFooterBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        collapseFooterBtn.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        collapseFooterBtn.setTextColor(palette.muted);
        collapseFooterBtn.setGravity(Gravity.CENTER);
        collapseFooterBtn.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 7),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 7));
        collapseFooterBtn.setBackground(ThemePalette.rippleRounded(
                palette.codeHeader, 0, 0, 0, palette.active));
        card.addView(collapseFooterBtn, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        final Runnable syncCodePresentation = new Runnable() {
            @Override
            public void run() {
                String shown = isCollapsed[0]
                        ? HumanCopy.sliceCodePreviewLines(safeCode, HumanCopy.CODE_COLLAPSE_PREVIEW_LINES)
                        : safeCode;
                int bottomPad = isCollapsed[0] ? ThemePalette.dp(ctx, 44) : ThemePalette.dp(ctx, 12);
                codeTv.setText(shown);
                codeTv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                        ThemePalette.dp(ctx, 12), bottomPad);
                wrappedCodeTv.setText(shown);
                wrappedCodeTv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                        ThemePalette.dp(ctx, 12), bottomPad);

                hScroll.setVisibility(isWrapped[0] ? GONE : VISIBLE);
                wrappedCodeTv.setVisibility(isWrapped[0] ? VISIBLE : GONE);
                wrapIcon.setColorFilter(isWrapped[0] ? palette.accent : palette.faint, PorterDuff.Mode.SRC_IN);
                wrapLabel.setTextColor(isWrapped[0] ? palette.accent : palette.muted);

                fadeOverlay.setVisibility(isCollapsed[0] ? VISIBLE : GONE);
                collapseFooterBtn.setVisibility((collapsible && !isCollapsed[0]) ? VISIBLE : GONE);
            }
        };
        syncCodePresentation.run();

        wrapBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                isWrapped[0] = !isWrapped[0];
                if (isWrapped[0]) {
                    wrappedCodeBlockKeys.add(stableKey);
                } else {
                    wrappedCodeBlockKeys.remove(stableKey);
                }
                syncCodePresentation.run();
            }
        });

        expandBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                isCollapsed[0] = false;
                expandedCodeBlockKeys.add(stableKey);
                syncCodePresentation.run();
            }
        });

        collapseFooterBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                isCollapsed[0] = true;
                expandedCodeBlockKeys.remove(stableKey);
                syncCodePresentation.run();
            }
        });

        return card;
    }

    private View buildOptionGroupCard(final MessageHolder holder, final Models.ChatMessage msg,
                                      final Models.OptionGroup group, final String cardKey) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rMd = ThemePalette.dp(ctx, 8);
        float rLg = ThemePalette.dp(ctx, 12);
        final boolean submitted = submittedOptionCardKeys.contains(cardKey);
        Set<String> selectedSet = multiOptionSelections.get(cardKey);
        if (selectedSet == null) {
            selectedSet = new HashSet<String>();
            multiOptionSelections.put(cardKey, selectedSet);
        }
        final Set<String> activeSelections = selectedSet;

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 12),
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 12));
        card.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, rLg));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.topMargin = ThemePalette.dp(ctx, 4);
        cardLp.bottomMargin = ThemePalette.dp(ctx, 10);
        card.setLayoutParams(cardLp);

        if (group.question != null && !group.question.trim().isEmpty()) {
            TextView qTv = new TextView(ctx);
            qTv.setText(group.question.trim());
            qTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            qTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
            qTv.setTextColor(palette.fg);
            LinearLayout.LayoutParams qLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            qLp.bottomMargin = ThemePalette.dp(ctx, 10);
            card.addView(qTv, qLp);
        }

        if (group.options != null) {
            for (int i = 0; i < group.options.size(); i++) {
                final Models.OptionItem opt = group.options.get(i);
                final String label = opt.label == null ? "" : opt.label.trim();
                final boolean isSelected = activeSelections.contains(label);

                LinearLayout optRow = new LinearLayout(ctx);
                optRow.setOrientation(LinearLayout.VERTICAL);
                optRow.setMinimumHeight(ThemePalette.dp(ctx, 44));
                optRow.setGravity(Gravity.CENTER_VERTICAL);
                optRow.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                        ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
                optRow.setBackground(ThemePalette.rippleRounded(
                        isSelected ? palette.accentSoft : palette.bg,
                        isSelected ? palette.accent : palette.border,
                        stroke1, rMd, palette.active));
                LinearLayout.LayoutParams oLp = new LinearLayout.LayoutParams(
                        LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                oLp.bottomMargin = ThemePalette.dp(ctx, 8);
                card.addView(optRow, oLp);

                TextView labelTv = new TextView(ctx);
                labelTv.setText((group.multi ? (isSelected ? "☑ " : "☐ ") : (isSelected ? "● " : "○ ")) + label);
                labelTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
                labelTv.setTextColor(isSelected ? palette.accent : palette.fg);
                optRow.addView(labelTv);

                if (opt.desc != null && !opt.desc.trim().isEmpty()) {
                    TextView descTv = new TextView(ctx);
                    descTv.setText(opt.desc.trim());
                    descTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
                    descTv.setTextColor(palette.faint);
                    LinearLayout.LayoutParams dLp = new LinearLayout.LayoutParams(
                            LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                    dLp.topMargin = ThemePalette.dp(ctx, 3);
                    optRow.addView(descTv, dLp);
                }

                if (!submitted) {
                    optRow.setOnClickListener(new OnClickListener() {
                        @Override
                        public void onClick(View v) {
                            ThemePalette.hapticLight(v);
                            if (group.multi) {
                                if (activeSelections.contains(label)) {
                                    activeSelections.remove(label);
                                } else {
                                    activeSelections.add(label);
                                }
                                holder.fingerprint = "";
                                bindMessageHolder(holder, msg);
                            } else {
                                activeSelections.clear();
                                activeSelections.add(label);
                                submittedOptionCardKeys.add(cardKey);
                                holder.fingerprint = "";
                                bindMessageHolder(holder, msg);
                                if (host != null) {
                                    host.onSendMessage(label, new ArrayList<Models.MediaAttachment>());
                                }
                            }
                        }
                    });
                }
            }
        }

        if (group.multi && !submitted) {
            TextView submitBtn = new TextView(ctx);
            submitBtn.setText(R.string.action_submit);
            submitBtn.setGravity(Gravity.CENTER);
            submitBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            submitBtn.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
            boolean enabled = !activeSelections.isEmpty();
            submitBtn.setTextColor(enabled ? palette.primaryFg : palette.faint);
            submitBtn.setBackground(ThemePalette.rippleRounded(
                    enabled ? palette.primary : palette.skeleton, 0, 0, rMd, palette.active));
            submitBtn.setPadding(0, ThemePalette.dp(ctx, 10), 0, ThemePalette.dp(ctx, 10));
            submitBtn.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    if (activeSelections.isEmpty()) {
                        return;
                    }
                    ThemePalette.hapticConfirm(v);
                    StringBuilder joined = new StringBuilder();
                    for (String s : activeSelections) {
                        if (joined.length() > 0) joined.append("、");
                        joined.append(s);
                    }
                    submittedOptionCardKeys.add(cardKey);
                    holder.fingerprint = "";
                    bindMessageHolder(holder, msg);
                    if (host != null) {
                        host.onSendMessage(joined.toString(), new ArrayList<Models.MediaAttachment>());
                    }
                }
            });
            card.addView(submitBtn, new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
        } else if (submitted) {
            TextView doneTv = new TextView(ctx);
            doneTv.setText("已提交选择");
            doneTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            doneTv.setTextColor(palette.faint);
            card.addView(doneTv);
        }

        return card;
    }

    private View buildPermissionCard(final MessageHolder holder, final Models.ChatMessage msg,
                                     final Models.PermissionRequestItem perm) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rMd = ThemePalette.dp(ctx, 8);
        float r14 = ThemePalette.dp(ctx, 14);

        // Clean 1dp fine-bordered .oc-iui-card (strictly zero 3dp thick left accent bar)
        LinearLayout outer = new LinearLayout(ctx);
        outer.setOrientation(LinearLayout.VERTICAL);
        outer.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 13),
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 13));
        outer.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, r14));
        if (Build.VERSION.SDK_INT >= 21 && !palette.dark) {
            outer.setElevation(ThemePalette.dp(ctx, 1.5f));
        }
        LinearLayout.LayoutParams outerLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        outerLp.topMargin = ThemePalette.dp(ctx, 6);
        outerLp.bottomMargin = ThemePalette.dp(ctx, 10);
        outer.setLayoutParams(outerLp);

        LinearLayout inner = outer;

        // Title row with .oc-icon-badge-warning lightweight badge
        LinearLayout titleRow = new LinearLayout(ctx);
        titleRow.setOrientation(LinearLayout.HORIZONTAL);
        titleRow.setGravity(Gravity.CENTER_VERTICAL);
        inner.addView(titleRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        FrameLayout warnBadge = new FrameLayout(ctx);
        warnBadge.setBackground(ThemePalette.rounded(
                perm.settled ? palette.hover : palette.warningSoft, 0, 0, rMd));
        LinearLayout.LayoutParams wbLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 30), ThemePalette.dp(ctx, 30));
        wbLp.rightMargin = ThemePalette.dp(ctx, 9);
        titleRow.addView(warnBadge, wbLp);

        ImageView shield = new ImageView(ctx);
        shield.setImageResource(R.drawable.ic_shield_alert);
        shield.setColorFilter(perm.settled ? palette.faint : palette.warning, PorterDuff.Mode.SRC_IN);
        FrameLayout.LayoutParams shLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 16));
        shLp.gravity = Gravity.CENTER;
        warnBadge.addView(shield, shLp);

        TextView titleTv = new TextView(ctx);
        titleTv.setText(perm.isAskUserQuestion ? "需要你做出选择" : "需要你的确认");
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        titleTv.setTypeface(ThemePalette.FONT_SANS_BOLD);
        titleTv.setTextColor(palette.fg);
        titleRow.addView(titleTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        if (perm.toolName != null && !perm.toolName.isEmpty()) {
            TextView tag = new TextView(ctx);
            tag.setText(HumanCopy.toolLabel(perm.toolName));
            tag.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
            tag.setTextColor(perm.settled ? palette.faint : palette.warning);
            tag.setPadding(ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 2),
                    ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 2));
            tag.setBackground(ThemePalette.rounded(
                    perm.settled ? palette.hover : palette.warningSoft, 0, 0, ThemePalette.dp(ctx, 999)));
            titleRow.addView(tag);
        }

        // Body: either AskUserQuestion structured options (single/multi + "其他" custom input) or tool input preview
        if (perm.isAskUserQuestion && perm.questions != null && !perm.questions.isEmpty()) {
            Map<String, String> ansMap = pendingPermissionAnswers.get(perm.requestId);
            if (ansMap == null) {
                ansMap = new HashMap<String, String>();
                if (perm.selectedAnswers != null) {
                    ansMap.putAll(perm.selectedAnswers);
                }
                pendingPermissionAnswers.put(perm.requestId, ansMap);
            }
            final Map<String, String> currentAnswers = ansMap;

            Map<String, Set<String>> multiMap = pendingMultiPermissionAnswers.get(perm.requestId);
            if (multiMap == null) {
                multiMap = new HashMap<String, Set<String>>();
                pendingMultiPermissionAnswers.put(perm.requestId, multiMap);
            }
            final Map<String, Set<String>> currentMulti = multiMap;

            Map<String, String> otherMap = pendingOtherPermissionAnswers.get(perm.requestId);
            if (otherMap == null) {
                otherMap = new HashMap<String, String>();
                pendingOtherPermissionAnswers.put(perm.requestId, otherMap);
            }
            final Map<String, String> currentOther = otherMap;

            for (int qi = 0; qi < perm.questions.size(); qi++) {
                final Models.OptionGroup q = perm.questions.get(qi);
                final String qKey = (q.question != null && !q.question.isEmpty()) ? q.question : ("q_" + qi);
                final boolean isMulti = q.multi;

                TextView qTitle = new TextView(ctx);
                qTitle.setText(isMulti ? (qKey + "（可多选）") : qKey);
                qTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
                qTitle.setTextColor(palette.fg);
                LinearLayout.LayoutParams qtLp = new LinearLayout.LayoutParams(
                        LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                qtLp.topMargin = ThemePalette.dp(ctx, 10);
                qtLp.bottomMargin = ThemePalette.dp(ctx, 6);
                inner.addView(qTitle, qtLp);

                Set<String> pickedSet = currentMulti.get(qKey);
                if (pickedSet == null) {
                    pickedSet = new LinkedHashSet<String>();
                    String existing = currentAnswers.get(qKey);
                    if (isMulti && existing != null && !existing.trim().isEmpty()) {
                        List<String> parts = splitNonEmptyTrimmed(existing, ',');
                        for (int pi = 0; pi < parts.size(); pi++) {
                            pickedSet.add(parts.get(pi));
                        }
                    }
                    currentMulti.put(qKey, pickedSet);
                }
                final Set<String> finalPickedSet = pickedSet;

                if (q.options != null) {
                    for (int oi = 0; oi < q.options.size(); oi++) {
                        final Models.OptionItem o = q.options.get(oi);
                        final String oLabel = o.label == null ? "" : o.label;
                        boolean picked = isMulti
                                ? finalPickedSet.contains(oLabel)
                                : oLabel.equals(currentAnswers.get(qKey));
                        String prefix = isMulti
                                ? (picked ? "☑ " : "☐ ")
                                : (picked ? "● " : "○ ");
                        TextView oBtn = new TextView(ctx);
                        oBtn.setText(prefix + oLabel);
                        oBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
                        oBtn.setTextColor(picked ? palette.accent : palette.muted);
                        oBtn.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 9),
                                ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 9));
                        oBtn.setBackground(ThemePalette.rippleRounded(
                                picked ? palette.accentSoft : palette.bg,
                                picked ? palette.accent : palette.border,
                                stroke1, rMd, palette.active));
                        if (!perm.settled) {
                            oBtn.setOnClickListener(new OnClickListener() {
                                @Override
                                public void onClick(View v) {
                                    ThemePalette.hapticLight(v);
                                    if (isMulti) {
                                        if (finalPickedSet.contains(oLabel)) {
                                            finalPickedSet.remove(oLabel);
                                        } else {
                                            finalPickedSet.add(oLabel);
                                        }
                                        currentAnswers.put(qKey, joinStringSet(finalPickedSet));
                                    } else {
                                        currentAnswers.put(qKey, oLabel);
                                    }
                                    holder.fingerprint = "";
                                    bindMessageHolder(holder, msg);
                                }
                            });
                        }
                        LinearLayout.LayoutParams obLp = new LinearLayout.LayoutParams(
                                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                        obLp.bottomMargin = ThemePalette.dp(ctx, 6);
                        inner.addView(oBtn, obLp);
                    }
                }

                // "其他" custom text input for every AskUserQuestion item
                if (!perm.settled) {
                    EditText otherEt = new EditText(ctx);
                    otherEt.setHint("其他（自定义说明，可选）");
                    otherEt.setSingleLine(true);
                    otherEt.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
                    otherEt.setTextColor(palette.fg);
                    otherEt.setHintTextColor(palette.faint);
                    String prevOther = currentOther.get(qKey);
                    if (prevOther != null && !prevOther.isEmpty()) {
                        otherEt.setText(prevOther);
                        otherEt.setSelection(prevOther.length());
                    }
                    otherEt.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 8),
                            ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 8));
                    otherEt.setBackground(ThemePalette.rounded(palette.bg, palette.borderStrong, stroke1, rMd));
                    otherEt.addTextChangedListener(new TextWatcher() {
                        @Override
                        public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

                        @Override
                        public void onTextChanged(CharSequence s, int start, int before, int count) {}

                        @Override
                        public void afterTextChanged(Editable s) {
                            currentOther.put(qKey, s == null ? "" : s.toString().trim());
                        }
                    });
                    LinearLayout.LayoutParams oeLp = new LinearLayout.LayoutParams(
                            LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                    oeLp.bottomMargin = ThemePalette.dp(ctx, 6);
                    inner.addView(otherEt, oeLp);
                } else {
                    String settledAns = currentAnswers.get(qKey);
                    if (settledAns != null && !settledAns.trim().isEmpty()) {
                        TextView ansSummary = new TextView(ctx);
                        ansSummary.setText("已回答：" + settledAns.trim());
                        ansSummary.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
                        ansSummary.setTextColor(palette.accent);
                        LinearLayout.LayoutParams asLp = new LinearLayout.LayoutParams(
                                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                        asLp.bottomMargin = ThemePalette.dp(ctx, 6);
                        inner.addView(ansSummary, asLp);
                    }
                }
            }

            if (!perm.settled) {
                LinearLayout btnRow = new LinearLayout(ctx);
                btnRow.setOrientation(LinearLayout.HORIZONTAL);
                LinearLayout.LayoutParams brLp = new LinearLayout.LayoutParams(
                        LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                brLp.topMargin = ThemePalette.dp(ctx, 6);
                inner.addView(btnRow, brLp);

                TextView denyBtn = makeActionButton(ctx, ctx.getString(R.string.action_deny), false);
                denyBtn.setOnClickListener(new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        ThemePalette.hapticConfirm(v);
                        perm.settled = true;
                        perm.serverSettled = false;
                        perm.behavior = "deny";
                        holder.fingerprint = "";
                        bindMessageHolder(holder, msg);
                        if (host != null) {
                            host.onRespondPermission(perm.requestId, false, "用户取消", null);
                        }
                    }
                });
                LinearLayout.LayoutParams dLp = new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 40), 1f);
                dLp.rightMargin = ThemePalette.dp(ctx, 8);
                btnRow.addView(denyBtn, dLp);

                TextView okBtn = makeActionButton(ctx, ctx.getString(R.string.action_submit), true);
                okBtn.setOnClickListener(new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        ThemePalette.hapticConfirm(v);
                        Map<String, String> merged = new HashMap<String, String>();
                        for (int qi = 0; qi < perm.questions.size(); qi++) {
                            Models.OptionGroup q = perm.questions.get(qi);
                            String qKey = (q.question != null && !q.question.isEmpty()) ? q.question : ("q_" + qi);
                            String otherText = currentOther.get(qKey);
                            String cleanOther = otherText == null ? "" : otherText.trim();
                            if (q.multi) {
                                Set<String> set = currentMulti.get(qKey);
                                LinkedHashSet<String> combined = new LinkedHashSet<String>();
                                if (set != null) {
                                    combined.addAll(set);
                                }
                                if (!cleanOther.isEmpty()) {
                                    combined.add(cleanOther);
                                }
                                String joined = joinStringSet(combined);
                                if (!joined.isEmpty()) {
                                    merged.put(qKey, joined);
                                }
                            } else {
                                String picked = currentAnswers.get(qKey);
                                String cleanPicked = picked == null ? "" : picked.trim();
                                if (!cleanOther.isEmpty()) {
                                    merged.put(qKey, cleanPicked.isEmpty() ? cleanOther : (cleanPicked + " · " + cleanOther));
                                } else if (!cleanPicked.isEmpty()) {
                                    merged.put(qKey, cleanPicked);
                                }
                            }
                        }
                        currentAnswers.clear();
                        currentAnswers.putAll(merged);
                        perm.settled = true;
                        perm.serverSettled = false;
                        perm.behavior = "allow";
                        perm.selectedAnswers.clear();
                        perm.selectedAnswers.putAll(merged);
                        holder.fingerprint = "";
                        bindMessageHolder(holder, msg);
                        if (host != null) {
                            host.onRespondPermission(perm.requestId, true, "", merged);
                        }
                    }
                });
                btnRow.addView(okBtn, new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 40), 1f));
            }
        } else {
            TextView summaryTv = new TextView(ctx);
            summaryTv.setText(buildHumanPermissionSummary(perm));
            summaryTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            summaryTv.setTextColor(palette.muted);
            summaryTv.setLineSpacing(0f, 1.5f);
            LinearLayout.LayoutParams pLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            pLp.topMargin = ThemePalette.dp(ctx, 8);
            inner.addView(summaryTv, pLp);

            if (!perm.settled) {
                LinearLayout btnRow = new LinearLayout(ctx);
                btnRow.setOrientation(LinearLayout.HORIZONTAL);
                LinearLayout.LayoutParams brLp = new LinearLayout.LayoutParams(
                        LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                brLp.topMargin = ThemePalette.dp(ctx, 12);
                inner.addView(btnRow, brLp);

                TextView denyBtn = makeActionButton(ctx, ctx.getString(R.string.action_deny), false);
                denyBtn.setOnClickListener(new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        ThemePalette.hapticConfirm(v);
                        perm.settled = true;
                        perm.serverSettled = false;
                        perm.behavior = "deny";
                        holder.fingerprint = "";
                        bindMessageHolder(holder, msg);
                        if (host != null) {
                            host.onRespondPermission(perm.requestId, false, "用户拒绝执行", null);
                        }
                    }
                });
                LinearLayout.LayoutParams dLp = new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 40), 1f);
                if (!perm.approvalInvalid) {
                    dLp.rightMargin = ThemePalette.dp(ctx, 8);
                }
                btnRow.addView(denyBtn, dLp);

                if (!perm.approvalInvalid) {
                    TextView allowBtn = makeActionButton(ctx, "批准执行", true);
                    allowBtn.setOnClickListener(new OnClickListener() {
                        @Override
                        public void onClick(View v) {
                            ThemePalette.hapticConfirm(v);
                            perm.settled = true;
                            perm.serverSettled = false;
                            perm.behavior = "allow";
                            holder.fingerprint = "";
                            bindMessageHolder(holder, msg);
                            if (host != null) {
                                host.onRespondPermission(perm.requestId, true, "", null);
                            }
                        }
                    });
                    btnRow.addView(allowBtn, new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 40), 1f));
                }
            }
        }

        if (perm.settled) {
            boolean allowed = "allow".equalsIgnoreCase(perm.behavior);
            TextView settledTv = new TextView(ctx);
            settledTv.setText(allowed ? "✓ 已同意" : "已拒绝");
            settledTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
            settledTv.setTextColor(allowed ? palette.success : palette.faint);
            LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            sLp.topMargin = ThemePalette.dp(ctx, 10);
            inner.addView(settledTv, sLp);
        }

        return outer;
    }

    private static String buildHumanPermissionSummary(Models.PermissionRequestItem perm) {
        return HumanCopy.permissionSummary(
                perm.toolName, perm.inputPreview, perm.computerReason, perm.approvalInvalid);
    }

    private static boolean isCleanNaturalSummary(String text) {
        if (text.startsWith("{") || text.startsWith("[")) {
            return false;
        }
        if (text.contains("\":") || text.contains("{\n") || text.contains("\\n")
                || text.contains("sudo ") || text.contains("rm ") || text.contains("--")) {
            return false;
        }
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c >= '\u4e00' && c <= '\u9fff') {
                return true;
            }
        }
        return false;
    }

    private TextView makeActionButton(Context ctx, String text, boolean primary) {
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rMd = ThemePalette.dp(ctx, 8);
        TextView btn = new TextView(ctx);
        btn.setText(text);
        btn.setGravity(Gravity.CENTER);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        btn.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        if (primary) {
            btn.setTextColor(palette.primaryFg);
            btn.setBackground(ThemePalette.rippleRounded(
                    palette.primary, 0, 0, rMd, ThemePalette.withAlpha(palette.primaryFg, 40)));
        } else {
            btn.setTextColor(palette.fg);
            btn.setBackground(ThemePalette.rippleRounded(
                    palette.surface, palette.borderStrong, stroke1, rMd, palette.active));
        }
        return btn;
    }

    private static String joinStringSet(Set<String> items) {
        if (items == null || items.isEmpty()) {
            return "";
        }
        StringBuilder sb = new StringBuilder();
        for (String s : items) {
            if (s == null || s.trim().isEmpty()) {
                continue;
            }
            if (sb.length() > 0) {
                sb.append(", ");
            }
            sb.append(s.trim());
        }
        return sb.toString();
    }

    private View buildErrorBannerCard(final Models.ChatMessage msg) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        if (TurnPresentation.unstarted(msg)) {
            TextView note = new TextView(ctx);
            note.setText("后台跟进未完成");
            note.setTextColor(palette.faint);
            note.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
            return note;
        }
        if (TurnPresentation.waiting(msg)) {
            // .oc-status-banner-warning: soft warm amber micro-gradient thin-border banner (never red error card)
            LinearLayout banner = new LinearLayout(ctx);
            banner.setOrientation(LinearLayout.HORIZONTAL);
            banner.setGravity(Gravity.CENTER_VERTICAL);
            banner.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 9),
                    ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 9));
            GradientDrawable bg = new GradientDrawable(
                    GradientDrawable.Orientation.LEFT_RIGHT,
                    new int[] { palette.warningBannerBg, palette.surface });
            bg.setCornerRadius(ThemePalette.dp(ctx, 11));
            bg.setStroke(stroke1, palette.warningBannerBorder);
            banner.setBackground(bg);
            LinearLayout.LayoutParams bLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            bLp.topMargin = ThemePalette.dp(ctx, 6);
            bLp.bottomMargin = ThemePalette.dp(ctx, 4);
            banner.setLayoutParams(bLp);

            ImageView icon = new ImageView(ctx);
            icon.setImageResource(R.drawable.ic_sparkle);
            icon.setColorFilter(palette.warning, PorterDuff.Mode.SRC_IN);
            LinearLayout.LayoutParams icLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 15), ThemePalette.dp(ctx, 15));
            icLp.rightMargin = ThemePalette.dp(ctx, 8);
            banner.addView(icon, icLp);

            TextView tv = new TextView(ctx);
            boolean pastWait = TurnPresentation.idleMinutes(msg.errorCode) > 0
                    && !TurnPresentation.waitWindowOpen(msg, System.currentTimeMillis());
            tv.setText(pastWait ? "当时对话正在整理，这条消息未处理。" : TurnPresentation.waitCopy(msg.errorCode));
            tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
            tv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
            tv.setTextColor(palette.warning);
            tv.setLineSpacing(0f, 1.4f);
            banner.addView(tv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));
            return banner;
        }

        final boolean isRestart = msg != null && ChatStreamController.isServiceRestartCode(msg.errorCode);
        int bgColor = isRestart ? palette.warningSoft : palette.dangerSoft;
        int accentColor = isRestart ? palette.warning : palette.danger;
        int borderColor = isRestart ? ThemePalette.withAlpha(palette.warning, 128) : palette.danger;

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
        card.setBackground(ThemePalette.rounded(bgColor, borderColor, stroke1, ThemePalette.dp(ctx, 10)));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.topMargin = ThemePalette.dp(ctx, 6);
        card.setLayoutParams(lp);

        TextView t = new TextView(ctx);
        t.setText(isRestart ? "服务刚刚完成更新" : "本次回复未能完成");
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        t.setTypeface(ThemePalette.FONT_SANS_BOLD);
        t.setTextColor(accentColor);
        card.addView(t);
        TextView m = new TextView(ctx);
        m.setText(TurnPresentation.waiting(msg.errorCode) ? "这次操作未完成，请检查执行情况。"
                : HumanCopy.friendlyError(0, msg.errorCode, msg.errorMessage));
        m.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        m.setTextColor(palette.fg);
        LinearLayout.LayoutParams mLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        mLp.topMargin = ThemePalette.dp(ctx, 3);
        card.addView(m, mLp);

        if (msg != null && !msg.streaming && host != null) {
            TextView retryBtn = new TextView(ctx);
            retryBtn.setText(isRestart ? "从断点继续" : "重试");
            retryBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
            retryBtn.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
            retryBtn.setTextColor(accentColor);
            retryBtn.setGravity(Gravity.CENTER);
            retryBtn.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 6),
                    ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 6));
            retryBtn.setBackground(ThemePalette.rippleRounded(
                    palette.surface, borderColor, stroke1, ThemePalette.dp(ctx, 8), bgColor));
            retryBtn.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticConfirm(v);
                    if (isRestart) {
                        host.onContinueFromRestart(msg);
                    } else {
                        host.onRegenerateMessage(msg);
                    }
                }
            });
            LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            rLp.topMargin = ThemePalette.dp(ctx, 8);
            card.addView(retryBtn, rLp);
        }
        return card;
    }

    /**
     * Inline Markdown parser supporting **bold**, *italic*, ***bold italic***, ~~strikethrough~~,
     * `inline code`, [label](url) links, and bare http(s):// URLs.
     * Reports whether any clickable links were parsed so non-link paragraphs skip LinkTouchMovementMethod.
     */
    private InlineParseResult parseInlineMarkdown(String src) {
        if (src == null || src.isEmpty()) {
            return new InlineParseResult("", false);
        }
        SpannableStringBuilder sb = new SpannableStringBuilder();
        boolean hasLinks = false;
        int i = 0;
        int n = src.length();
        while (i < n) {
            char c = src.charAt(i);
            // Inline code: `...`
            if (c == '`') {
                int end = src.indexOf('`', i + 1);
                if (end > i + 1) {
                    int startSpan = sb.length();
                    sb.append(" ").append(src.substring(i + 1, end)).append(" ");
                    int endSpan = sb.length();
                    sb.setSpan(new TypefaceSpan("monospace"), startSpan, endSpan, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                    sb.setSpan(new RelativeSizeSpan(0.88f), startSpan, endSpan, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                    sb.setSpan(new BackgroundColorSpan(palette.code), startSpan, endSpan, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                    i = end + 1;
                    continue;
                }
            }
            // Inline Math: $...$ (skip $$ and currency like $100)
            if (c == '$' && i + 1 < n && src.charAt(i + 1) != '$' && !Character.isWhitespace(src.charAt(i + 1))) {
                int end = findClosingInlineMath(src, i + 1);
                if (end > i + 1) {
                    String rawMath = src.substring(i + 1, end);
                    if (!isCurrencyLikeToken(rawMath)) {
                        String formatted = MarkdownParser.formatMathExpression(rawMath);
                        if (!formatted.isEmpty()) {
                            int startSpan = sb.length();
                            sb.append(formatted);
                            int endSpan = sb.length();
                            sb.setSpan(new TypefaceSpan("monospace"), startSpan, endSpan, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                            sb.setSpan(new RelativeSizeSpan(0.94f), startSpan, endSpan, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                            i = end + 1;
                            continue;
                        }
                    }
                }
            }
            // Bold Italic: ***...***
            if (c == '*' && i + 2 < n && src.charAt(i + 1) == '*' && src.charAt(i + 2) == '*') {
                int end = src.indexOf("***", i + 3);
                if (end > i + 3) {
                    int startSpan = sb.length();
                    sb.append(src.substring(i + 3, end));
                    sb.setSpan(new StyleSpan(Typeface.BOLD_ITALIC), startSpan, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                    i = end + 3;
                    continue;
                }
            }
            // Bold: **...**
            if (c == '*' && i + 1 < n && src.charAt(i + 1) == '*') {
                int end = src.indexOf("**", i + 2);
                if (end > i + 2) {
                    int startSpan = sb.length();
                    sb.append(src.substring(i + 2, end));
                    sb.setSpan(new StyleSpan(Typeface.BOLD), startSpan, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                    i = end + 2;
                    continue;
                }
            }
            // Strikethrough: ~~...~~
            if (c == '~' && i + 1 < n && src.charAt(i + 1) == '~') {
                int end = src.indexOf("~~", i + 2);
                if (end > i + 2) {
                    int startSpan = sb.length();
                    sb.append(src.substring(i + 2, end));
                    sb.setSpan(new StrikethroughSpan(), startSpan, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                    i = end + 2;
                    continue;
                }
            }
            // Italic: *...* (avoid matching "* " bullet or empty)
            if (c == '*' && i + 1 < n && src.charAt(i + 1) != '*' && !Character.isWhitespace(src.charAt(i + 1))) {
                int end = findClosingSingleStar(src, i + 1);
                if (end > i + 1) {
                    int startSpan = sb.length();
                    sb.append(src.substring(i + 1, end));
                    sb.setSpan(new StyleSpan(Typeface.ITALIC), startSpan, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                    i = end + 1;
                    continue;
                }
            }
            // Link: [label](url)
            if (c == '[') {
                int closeBracket = src.indexOf(']', i + 1);
                if (closeBracket > i + 1 && closeBracket + 1 < n && src.charAt(closeBracket + 1) == '(') {
                    int closeParen = findBalancedCloseParen(src, closeBracket + 2);
                    if (closeParen > closeBracket + 2) {
                        String label = src.substring(i + 1, closeBracket);
                        final String url = src.substring(closeBracket + 2, closeParen).trim();
                        int startSpan = sb.length();
                        sb.append(label);
                        sb.setSpan(createLinkSpan(url), startSpan, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                        hasLinks = true;
                        i = closeParen + 1;
                        continue;
                    }
                }
            }
            // Bare URL: http://... or https://...
            if ((c == 'h' || c == 'H') && isUrlStartBoundary(src, i)) {
                int urlEnd = scanBareUrlEnd(src, i);
                if (urlEnd > i) {
                    final String bareUrl = src.substring(i, urlEnd);
                    int startSpan = sb.length();
                    sb.append(bareUrl);
                    sb.setSpan(createLinkSpan(bareUrl), startSpan, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                    hasLinks = true;
                    i = urlEnd;
                    continue;
                }
            }
            sb.append(c);
            i++;
        }
        return new InlineParseResult(sb, hasLinks);
    }

    private ClickableSpan createLinkSpan(final String url) {
        return new ClickableSpan() {
            @Override
            public void onClick(View widget) {
                openExternalOrWorkbenchUrl(url);
            }

            @Override
            public void updateDrawState(TextPaint ds) {
                ds.setColor(palette.accent);
                ds.setUnderlineText(true);
            }
        };
    }

    private static int findClosingInlineMath(String src, int from) {
        int n = src.length();
        for (int i = from; i < n; i++) {
            char c = src.charAt(i);
            if (c == '\n') {
                return -1;
            }
            if (c == '\\' && i + 1 < n) {
                i++;
                continue;
            }
            if (c == '$') {
                // A new price or template is not a closing delimiter: $10-$20, ${a}/${b}.
                if (i + 1 < n) {
                    char next = src.charAt(i + 1);
                    if (next == '$' || next == '{' || (next >= '0' && next <= '9')) {
                        return -1;
                    }
                }
                if (i > from && !Character.isWhitespace(src.charAt(i - 1))) {
                    return i;
                }
                return -1;
            }
        }
        return -1;
    }

    private static boolean isCurrencyLikeToken(String raw) {
        if (raw == null || raw.isEmpty()) {
            return true;
        }
        // Preserve a partial price range and don't span prose into the next formula.
        char first = raw.charAt(0);
        if ((first == '{' || (first >= '0' && first <= '9'))
                && (raw.endsWith("-") || raw.endsWith("/") || raw.indexOf('，') >= 0
                || raw.indexOf('。') >= 0 || raw.indexOf('；') >= 0)) {
            return true;
        }
        boolean hasLetterOrSymbol = false;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '\\' || c == '^' || c == '_'
                    || c == '=' || c == '+' || c == '-' || c == '/' || c == '*' || c == '<' || c == '>') {
                hasLetterOrSymbol = true;
                break;
            }
        }
        return !hasLetterOrSymbol;
    }

    private static int findClosingSingleStar(String src, int from) {
        int n = src.length();
        for (int j = from; j < n; j++) {
            char ch = src.charAt(j);
            if (ch == '\n') {
                return -1;
            }
            if (ch == '*') {
                // Skip ** pairs inside
                if (j + 1 < n && src.charAt(j + 1) == '*') {
                    j++;
                    continue;
                }
                if (j > from && !Character.isWhitespace(src.charAt(j - 1))) {
                    return j;
                }
            }
        }
        return -1;
    }

    private static boolean isUrlStartBoundary(String src, int idx) {
        if (idx > 0) {
            char prev = src.charAt(idx - 1);
            if (Character.isLetterOrDigit(prev) || prev == '_' || prev == '/') {
                return false;
            }
        }
        return src.regionMatches(true, idx, "https://", 0, 8)
                || src.regionMatches(true, idx, "http://", 0, 7);
    }

    private static int scanBareUrlEnd(String src, int start) {
        int n = src.length();
        int prefixLen = src.regionMatches(true, start, "https://", 0, 8) ? 8 : 7;
        int i = start + prefixLen;
        while (i < n) {
            char ch = src.charAt(i);
            if (Character.isWhitespace(ch) || ch == '<' || ch == '>' || ch == '"' || ch == '\''
                    || ch == '`' || ch == '（' || ch == '）' || ch == '【' || ch == '】'
                    || ch == '，' || ch == '。' || ch == '；' || ch == '！' || ch == '？'
                    || ch == '、' || ch == '《' || ch == '》' || ch == '」' || ch == '』') {
                break;
            }
            i++;
        }
        while (i > start + prefixLen) {
            char last = src.charAt(i - 1);
            if (last == '.' || last == ',' || last == ';' || last == ':' || last == '!' || last == '?') {
                i--;
            } else if (last == ')' && countChar(src, start, i, '(') < countChar(src, start, i, ')')) {
                i--;
            } else if (last == ']' && countChar(src, start, i, '[') < countChar(src, start, i, ']')) {
                i--;
            } else {
                break;
            }
        }
        return i > start + prefixLen ? i : -1;
    }

    private static int countChar(String s, int start, int end, char target) {
        int c = 0;
        for (int i = start; i < end; i++) {
            if (s.charAt(i) == target) {
                c++;
            }
        }
        return c;
    }

    private void openExternalOrWorkbenchUrl(String url) {
        if (url == null || url.isEmpty()) {
            return;
        }
        if (host != null) {
            host.onOpenUrl(url);
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            getContext().startActivity(intent);
        } catch (Exception ignored) {
        }
    }

    private void updateNextChips(String rawSuggestion) {
        nextChipsRow.removeAllViews();
        if (rawSuggestion == null || rawSuggestion.trim().isEmpty()) {
            nextChipsScroll.setVisibility(GONE);
            return;
        }
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rFull = ThemePalette.dp(ctx, 999);
        List<String> parts = splitNonEmptyTrimmed(rawSuggestion.trim(), '\n');
        int added = 0;
        for (int i = 0; i < parts.size(); i++) {
            final String chipText = parts.get(i);
            TextView chip = new TextView(ctx);
            chip.setText("↳ " + chipText);
            chip.setSingleLine(true);
            chip.setEllipsize(TextUtils.TruncateAt.END);
            chip.setMaxWidth(ThemePalette.dp(ctx, 260));
            chip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
            chip.setTextColor(palette.muted);
            chip.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 7),
                    ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 7));
            chip.setBackground(ThemePalette.rippleRounded(
                    palette.surface, palette.border, stroke1, rFull, palette.active));
            chip.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    composerInput.setText(chipText);
                    composerInput.setSelection(composerInput.getText().length());
                    composerInput.requestFocus();
                }
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            lp.rightMargin = ThemePalette.dp(ctx, 8);
            nextChipsRow.addView(chip, lp);
            added++;
        }
        nextChipsScroll.setVisibility(added > 0 ? VISIBLE : GONE);
    }

    private void renderAttachmentsPreview() {
        attachPreviewRow.removeAllViews();
        if (pendingAttachments.isEmpty()) {
            attachPreviewScroll.setVisibility(GONE);
            updateComposerTrayVisuals();
            return;
        }
        attachPreviewScroll.setVisibility(VISIBLE);
        updateComposerTrayVisuals();
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rMd = ThemePalette.dp(ctx, 8);

        for (int i = 0; i < pendingAttachments.size(); i++) {
            final int idx = i;
            Models.MediaAttachment att = pendingAttachments.get(i);
            LinearLayout chip = new LinearLayout(ctx);
            chip.setOrientation(LinearLayout.HORIZONTAL);
            chip.setGravity(Gravity.CENTER_VERTICAL);
            chip.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 5),
                    ThemePalette.dp(ctx, 6), ThemePalette.dp(ctx, 5));
            chip.setBackground(ThemePalette.rounded(palette.bg, palette.border, stroke1, rMd));
            LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            cLp.rightMargin = ThemePalette.dp(ctx, 8);
            attachPreviewRow.addView(chip, cLp);

            if (isImageAttachment(att) && imageLoader != null && att.url != null && !att.url.trim().isEmpty()) {
                final ImageView thumbIv = new ImageView(ctx);
                thumbIv.setScaleType(ImageView.ScaleType.CENTER_CROP);
                thumbIv.setBackground(ThemePalette.rounded(palette.code, 0, 0, ThemePalette.dp(ctx, 5)));
                if (Build.VERSION.SDK_INT >= 21) {
                    final float r5 = ThemePalette.dp(ctx, 5);
                    thumbIv.setOutlineProvider(new ViewOutlineProvider() {
                        @Override
                        public void getOutline(View view, Outline outline) {
                            outline.setRoundRect(0, 0, view.getWidth(), view.getHeight(), r5);
                        }
                    });
                    thumbIv.setClipToOutline(true);
                }
                LinearLayout.LayoutParams thLp = new LinearLayout.LayoutParams(
                        ThemePalette.dp(ctx, 26), ThemePalette.dp(ctx, 26));
                thLp.rightMargin = ThemePalette.dp(ctx, 6);
                chip.addView(thumbIv, thLp);
                imageLoader.load(att.url.trim(), ThemePalette.dp(ctx, 96), new AuthImageLoader.ImageCallback() {
                    @Override
                    public void onLoaded(Bitmap bitmap) {
                        if (bitmap != null) {
                            thumbIv.setImageBitmap(bitmap);
                        }
                    }

                    @Override
                    public void onFailed() {}
                });
            }

            TextView nameTv = new TextView(ctx);
            String fname = (att.filename != null && !att.filename.isEmpty()) ? att.filename : "附件";
            nameTv.setText(fname);
            nameTv.setSingleLine(true);
            nameTv.setMaxWidth(ThemePalette.dp(ctx, 140));
            nameTv.setEllipsize(TextUtils.TruncateAt.MIDDLE);
            nameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            nameTv.setTextColor(palette.fg);
            chip.addView(nameTv);

            ImageView closeIv = new ImageView(ctx);
            closeIv.setImageResource(R.drawable.ic_close);
            closeIv.setColorFilter(palette.faint, PorterDuff.Mode.SRC_IN);
            int pad = ThemePalette.dp(ctx, 4);
            closeIv.setPadding(pad, pad, pad, pad);
            closeIv.setOnClickListener(new OnClickListener() {
                @Override
                public void onClick(View v) {
                    ThemePalette.hapticLight(v);
                    if (idx >= 0 && idx < pendingAttachments.size()) {
                        pendingAttachments.remove(idx);
                        renderAttachmentsPreview();
                        updateSendButtonState();
                    }
                }
            });
            chip.addView(closeIv, new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 22), ThemePalette.dp(ctx, 22)));
        }
    }

    private void updateSendButtonState() {
        float rFull = ThemePalette.dp(getContext(), 999);
        if (scrollBottomOrb != null) {
            scrollBottomOrb.setVisibility(isStreaming ? VISIBLE : GONE);
        }
        if (isStreaming) {
            sendStopBtn.setEnabled(true);
            sendStopBtn.setBackground(ThemePalette.rippleRounded(
                    palette.primary, 0, 0, rFull, ThemePalette.withAlpha(palette.primaryFg, 40)));
            sendStopIcon.setImageResource(R.drawable.ic_stop);
            sendStopIcon.setColorFilter(palette.primaryFg, PorterDuff.Mode.SRC_IN);
            return;
        }
        String txt = composerInput == null ? "" : composerInput.getText().toString().trim();
        boolean canSend = !txt.isEmpty() || !pendingAttachments.isEmpty();
        sendStopBtn.setEnabled(canSend);
        sendStopIcon.setImageResource(R.drawable.ic_send);
        if (canSend) {
            sendStopBtn.setBackground(ThemePalette.rippleRounded(
                    palette.primary, 0, 0, rFull, ThemePalette.withAlpha(palette.primaryFg, 40)));
            sendStopIcon.setColorFilter(palette.primaryFg, PorterDuff.Mode.SRC_IN);
        } else {
            sendStopBtn.setBackground(ThemePalette.rounded(palette.skeleton, 0, 0, rFull));
            sendStopIcon.setColorFilter(palette.faint, PorterDuff.Mode.SRC_IN);
        }
    }

    private void submitComposer() {
        String text = composerInput.getText().toString().trim();
        if (text.isEmpty() && pendingAttachments.isEmpty()) {
            return;
        }
        List<Models.MediaAttachment> toSend = new ArrayList<Models.MediaAttachment>(pendingAttachments);
        composerInput.setText("");
        pendingAttachments.clear();
        renderAttachmentsPreview();
        updateSendButtonState();
        userNearBottom = true;
        if (host != null) {
            host.onSendMessage(text, toSend);
        }
    }

    /**
     * Minimalist 2-item attachment action sheet: "相册图片" + "选择文件".
     */
    private void showAttachmentActionSheet() {
        final Context ctx = getContext();
        final Dialog dialog = new Dialog(ctx, R.style.ClarvyBottomSheetDialog);
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float r20 = ThemePalette.dp(ctx, 20);
        float rMd = ThemePalette.dp(ctx, 12);
        float rFull = ThemePalette.dp(ctx, 999);
        final int dp16 = ThemePalette.dp(ctx, 16);
        final int dp12 = ThemePalette.dp(ctx, 12);
        final int dp20 = ThemePalette.dp(ctx, 20);

        FrameLayout outer = new FrameLayout(ctx);

        final LinearLayout sheet = new LinearLayout(ctx);
        sheet.setOrientation(LinearLayout.VERTICAL);
        sheet.setClickable(true);
        sheet.setPadding(dp16, dp12, dp16, dp20 + bottomNavInset);
        sheet.setBackground(ThemePalette.roundedRadii(
                palette.elevated, palette.border, stroke1,
                new float[] { r20, r20, r20, r20, 0, 0, 0, 0 }));
        FrameLayout.LayoutParams sLp = new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        sLp.gravity = Gravity.BOTTOM;
        outer.addView(sheet, sLp);

        outer.setOnApplyWindowInsetsListener(new OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                int navBottom = extractBottomInset(insets);
                int effectiveBottom = Math.max(bottomNavInset, navBottom);
                sheet.setPadding(dp16, dp12, dp16, dp20 + effectiveBottom);
                return insets;
            }
        });

        final Runnable dismissWithAnim = new Runnable() {
            private boolean dismissing = false;

            @Override
            public void run() {
                if (dismissing) return;
                dismissing = true;
                float dy = sheet.getHeight() > 0 ? sheet.getHeight() : ThemePalette.dp(ctx, 240);
                sheet.animate()
                        .translationY(dy)
                        .setDuration(160)
                        .setInterpolator(ThemePalette.FAST_OUT_SLOW_IN)
                        .withEndAction(new Runnable() {
                            @Override
                            public void run() {
                                if (dialog.isShowing()) {
                                    dialog.dismiss();
                                }
                            }
                        })
                        .start();
            }
        };

        outer.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                dismissWithAnim.run();
            }
        });

        View handle = new View(ctx);
        handle.setBackground(ThemePalette.rounded(palette.borderStrong, 0, 0, rFull));
        LinearLayout.LayoutParams hLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 4));
        hLp.gravity = Gravity.CENTER_HORIZONTAL;
        hLp.bottomMargin = ThemePalette.dp(ctx, 14);
        sheet.addView(handle, hLp);

        LinearLayout actionRow = new LinearLayout(ctx);
        actionRow.setOrientation(LinearLayout.HORIZONTAL);
        sheet.addView(actionRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        LinearLayout cameraTile = buildAttachTile(ctx, R.drawable.ic_camera, "拍照", stroke1, rMd, new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                dialog.dismiss();
                if (host != null) {
                    host.onRequestTakePhoto();
                }
            }
        });
        LinearLayout.LayoutParams camLp = new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f);
        camLp.rightMargin = ThemePalette.dp(ctx, 10);
        actionRow.addView(cameraTile, camLp);

        LinearLayout photoTile = buildAttachTile(ctx, R.drawable.ic_image, "相册图片", stroke1, rMd, new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                dialog.dismiss();
                if (host != null) {
                    host.onRequestPickImage();
                }
            }
        });
        LinearLayout.LayoutParams ptLp = new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f);
        ptLp.rightMargin = ThemePalette.dp(ctx, 10);
        actionRow.addView(photoTile, ptLp);

        LinearLayout fileTile = buildAttachTile(ctx, R.drawable.ic_file, "选择文件", stroke1, rMd, new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                dialog.dismiss();
                if (host != null) {
                    host.onRequestPickFile();
                }
            }
        });
        actionRow.addView(fileTile, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        dialog.setContentView(outer);
        Window w = dialog.getWindow();
        if (w != null) {
            w.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
        }
        dialog.show();

        sheet.setAlpha(0f);
        sheet.post(new Runnable() {
            @Override
            public void run() {
                float startY = sheet.getHeight() > 0 ? sheet.getHeight() : ThemePalette.dp(ctx, 220);
                sheet.setTranslationY(startY);
                sheet.setAlpha(1f);
                sheet.animate()
                        .translationY(0f)
                        .setDuration(200)
                        .setInterpolator(ThemePalette.FAST_OUT_SLOW_IN)
                        .start();
            }
        });
    }

    private LinearLayout buildAttachTile(Context ctx, int iconRes, String label, int stroke1, float radius,
                                         OnClickListener listener) {
        LinearLayout tile = new LinearLayout(ctx);
        tile.setOrientation(LinearLayout.VERTICAL);
        tile.setGravity(Gravity.CENTER);
        tile.setClickable(true);
        tile.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 18),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 16));
        tile.setBackground(ThemePalette.rippleRounded(palette.bg, palette.border, stroke1, radius, palette.active));
        tile.setOnClickListener(listener);

        ImageView iv = new ImageView(ctx);
        iv.setImageResource(iconRes);
        iv.setColorFilter(palette.fg, PorterDuff.Mode.SRC_IN);
        LinearLayout.LayoutParams ivLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 24), ThemePalette.dp(ctx, 24));
        ivLp.bottomMargin = ThemePalette.dp(ctx, 8);
        tile.addView(iv, ivLp);

        TextView tv = new TextView(ctx);
        tv.setText(label);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        tv.setTypeface(ThemePalette.FONT_SANS_MEDIUM);
        tv.setTextColor(palette.fg);
        tile.addView(tv);

        return tile;
    }

    /**
     * Minimalist model picker BottomSheet (sole model entry in the entire app, invoked from top bar).
     * Displays ONLY clean model display names + concise Chinese capability tags + checkmark.
     * Hides underlying engine names, 6-level effort toggles, cost multipliers, and technical IDs.
     */
    private void showModelPickerBottomSheet() {
        final Context ctx = getContext();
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
        sheet.setPadding(dp16, dp12, dp16, dp20 + bottomNavInset);
        sheet.setBackground(ThemePalette.roundedRadii(
                palette.elevated, palette.border, stroke1,
                new float[] { r20, r20, r20, r20, 0, 0, 0, 0 }));
        FrameLayout.LayoutParams sLp = new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        sLp.gravity = Gravity.BOTTOM;
        outer.addView(sheet, sLp);

        outer.setOnApplyWindowInsetsListener(new OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                int navBottom = extractBottomInset(insets);
                int effectiveBottom = Math.max(bottomNavInset, navBottom);
                sheet.setPadding(dp16, dp12, dp16, dp20 + effectiveBottom);
                return insets;
            }
        });

        final Runnable dismissWithAnim = new Runnable() {
            private boolean dismissing = false;

            @Override
            public void run() {
                if (dismissing) return;
                dismissing = true;
                float dy = sheet.getHeight() > 0 ? sheet.getHeight() : ThemePalette.dp(ctx, 320);
                sheet.animate()
                        .translationY(dy)
                        .setDuration(180)
                        .setInterpolator(ThemePalette.FAST_OUT_SLOW_IN)
                        .withEndAction(new Runnable() {
                            @Override
                            public void run() {
                                if (dialog.isShowing()) {
                                    dialog.dismiss();
                                }
                            }
                        })
                        .start();
            }
        };

        outer.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                dismissWithAnim.run();
            }
        });

        View handle = new View(ctx);
        handle.setBackground(ThemePalette.rounded(palette.borderStrong, 0, 0, rFull));
        LinearLayout.LayoutParams hLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 4));
        hLp.gravity = Gravity.CENTER_HORIZONTAL;
        hLp.bottomMargin = ThemePalette.dp(ctx, 14);
        sheet.addView(handle, hLp);

        TextView header = new TextView(ctx);
        header.setText("选择模型");
        header.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        header.setTypeface(ThemePalette.FONT_SANS_BOLD);
        header.setTextColor(palette.fg);
        LinearLayout.LayoutParams hdrLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        hdrLp.bottomMargin = ThemePalette.dp(ctx, 14);
        sheet.addView(header, hdrLp);

        ScrollView listScroll = new ScrollView(ctx);
        listScroll.setVerticalScrollBarEnabled(false);
        LinearLayout modelCol = new LinearLayout(ctx);
        modelCol.setOrientation(LinearLayout.VERTICAL);
        listScroll.addView(modelCol);

        int maxListHeight = ThemePalette.dp(ctx, 320);
        LinearLayout.LayoutParams lsLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        if (availableModels.size() > 5) {
            lsLp.height = maxListHeight;
        }
        sheet.addView(listScroll, lsLp);

        if (availableModels.isEmpty()) {
            TextView empty = new TextView(ctx);
            empty.setText("当前使用默认模型");
            empty.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            empty.setTextColor(palette.faint);
            empty.setPadding(0, ThemePalette.dp(ctx, 12), 0, ThemePalette.dp(ctx, 12));
            modelCol.addView(empty);
        } else {
            for (int i = 0; i < availableModels.size(); i++) {
                final Models.ModelInfo m = availableModels.get(i);
                boolean active = m.id != null && m.id.equals(selectedModelId);

                LinearLayout row = new LinearLayout(ctx);
                row.setOrientation(LinearLayout.HORIZONTAL);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setMinimumHeight(ThemePalette.dp(ctx, 50));
                row.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                        ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
                row.setBackground(ThemePalette.rippleRounded(
                        active ? palette.accentSoft : palette.bg,
                        active ? palette.accent : palette.border,
                        stroke1, rMd, palette.active));
                LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                        LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                rLp.bottomMargin = ThemePalette.dp(ctx, 8);
                modelCol.addView(row, rLp);

                LinearLayout textCol = new LinearLayout(ctx);
                textCol.setOrientation(LinearLayout.VERTICAL);
                row.addView(textCol, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

                TextView nameTv = new TextView(ctx);
                String name = (m.displayName != null && !m.displayName.trim().isEmpty())
                        ? m.displayName.trim() : "智能模型";
                nameTv.setText(name);
                nameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
                nameTv.setTextColor(active ? palette.accent : (m.locked ? palette.faint : palette.fg));
                nameTv.setTypeface(active ? ThemePalette.FONT_SANS_BOLD : ThemePalette.FONT_SANS_MEDIUM);
                textCol.addView(nameTv);

                StringBuilder tags = new StringBuilder();
                if (m.supportsVision) {
                    tags.append("支持识图");
                }
                if (m.contextWindow >= 100000) {
                    if (tags.length() > 0) tags.append(" · ");
                    tags.append("长文本");
                }
                if (m.promoLabel != null && !m.promoLabel.trim().isEmpty()) {
                    if (tags.length() > 0) tags.append(" · ");
                    tags.append(m.promoLabel.trim());
                }
                if (m.locked && m.minPlanName != null && !m.minPlanName.trim().isEmpty()) {
                    if (tags.length() > 0) tags.append(" · ");
                    tags.append("需 ").append(m.minPlanName.trim());
                }
                if (tags.length() > 0) {
                    TextView metaTv = new TextView(ctx);
                    metaTv.setText(tags.toString());
                    metaTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
                    metaTv.setTextColor(palette.faint);
                    LinearLayout.LayoutParams mLp = new LinearLayout.LayoutParams(
                            LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
                    mLp.topMargin = ThemePalette.dp(ctx, 2);
                    textCol.addView(metaTv, mLp);
                }

                if (active) {
                    ImageView check = new ImageView(ctx);
                    check.setImageResource(R.drawable.ic_check);
                    check.setColorFilter(palette.accent, PorterDuff.Mode.SRC_IN);
                    row.addView(check, new LinearLayout.LayoutParams(
                            ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18)));
                }

                row.setOnClickListener(new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        if (m.locked) {
                            Toast.makeText(ctx, "当前套餐暂不支持此模型", Toast.LENGTH_SHORT).show();
                            return;
                        }
                        ThemePalette.hapticLight(v);
                        selectedModelId = m.id == null ? "" : m.id;
                        if (host != null) {
                            host.onModelEffortChanged(selectedModelId, selectedEffort);
                        }
                        dismissWithAnim.run();
                    }
                });
            }
        }

        dialog.setContentView(outer);
        Window w = dialog.getWindow();
        if (w != null) {
            w.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
        }
        dialog.show();

        sheet.setAlpha(0f);
        sheet.post(new Runnable() {
            @Override
            public void run() {
                float startY = sheet.getHeight() > 0 ? sheet.getHeight() : ThemePalette.dp(ctx, 320);
                sheet.setTranslationY(startY);
                sheet.setAlpha(1f);
                sheet.animate()
                        .translationY(0f)
                        .setDuration(240)
                        .setInterpolator(ThemePalette.FAST_OUT_SLOW_IN)
                        .start();
            }
        });
    }

    private void checkScrollNearBottom() {
        View child = feedScroll.getChildAt(0);
        if (child == null) {
            userNearBottom = true;
            setScrollBottomVisible(false);
            return;
        }
        int diff = child.getBottom() - (feedScroll.getHeight() + feedScroll.getScrollY());
        boolean near = diff <= ThemePalette.dp(getContext(), 72);
        userNearBottom = near;
        boolean shouldShowFab = !near && !currentMessages.isEmpty();
        setScrollBottomVisible(shouldShowFab);
    }

    private void setScrollBottomVisible(boolean show) {
        if (show == scrollBottomVisible) {
            return;
        }
        scrollBottomVisible = show;
        scrollBottomBtn.animate().cancel();
        if (show) {
            scrollBottomBtn.setVisibility(VISIBLE);
            scrollBottomBtn.setAlpha(0f);
            scrollBottomBtn.setScaleX(0.85f);
            scrollBottomBtn.setScaleY(0.85f);
            scrollBottomBtn.animate()
                    .alpha(1f)
                    .scaleX(1f)
                    .scaleY(1f)
                    .setDuration(160)
                    .setInterpolator(ThemePalette.FAST_OUT_SLOW_IN)
                    .start();
        } else {
            scrollBottomBtn.animate()
                    .alpha(0f)
                    .scaleX(0.85f)
                    .scaleY(0.85f)
                    .setDuration(160)
                    .setInterpolator(ThemePalette.FAST_OUT_SLOW_IN)
                    .withEndAction(new Runnable() {
                        @Override
                        public void run() {
                            if (!scrollBottomVisible) {
                                scrollBottomBtn.setVisibility(GONE);
                            }
                        }
                    })
                    .start();
        }
    }

    public void scrollToBottom(final boolean smooth) {
        if (feedScroll == null) {
            return;
        }
        if (smooth) {
            pendingScrollSmooth = true;
        }
        if (!scrollBottomPending) {
            scrollBottomPending = true;
            feedScroll.post(scrollBottomRunnable);
        }
    }

    private void copyTextToClipboard(String text) {
        ClipboardManager cm = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null) {
            cm.setPrimaryClip(ClipData.newPlainText("clarvy_code", text));
        }
    }

    @SuppressWarnings("deprecation")
    private static int extractBottomInset(WindowInsets insets) {
        if (insets == null) {
            return 0;
        }
        if (Build.VERSION.SDK_INT >= 30) {
            return Api30DialogInsets.getNavBottom(insets);
        }
        return insets.getSystemWindowInsetBottom();
    }

    private static final class Api30DialogInsets {
        static int getNavBottom(WindowInsets insets) {
            return insets.getInsets(WindowInsets.Type.navigationBars()).bottom;
        }
    }

    private static String extractLastLine(String text) {
        if (text == null) return "";
        String trimmed = text.trim();
        int idx = trimmed.lastIndexOf('\n');
        return idx >= 0 ? trimmed.substring(idx + 1).trim() : trimmed;
    }

    private static int findBalancedCloseParen(String src, int start) {
        int n = src.length();
        int depth = 1;
        for (int i = start; i < n; i++) {
            char ch = src.charAt(i);
            if (ch == '\n' || ch == '\r') {
                return -1;
            }
            if (ch == '\\' && i + 1 < n) {
                i++;
                continue;
            }
            if (ch == '(') {
                depth++;
            } else if (ch == ')') {
                depth--;
                if (depth == 0) {
                    return i;
                }
            }
        }
        return -1;
    }

    private static List<String> splitNonEmptyTrimmed(String src, char sep) {
        List<String> out = new ArrayList<String>();
        if (src == null || src.isEmpty()) {
            return out;
        }
        int n = src.length();
        int pos = 0;
        while (pos <= n) {
            int idx = src.indexOf(sep, pos);
            int end = idx >= 0 ? idx : n;
            String part = src.substring(pos, end).trim();
            if (!part.isEmpty()) {
                out.add(part);
            }
            if (idx < 0) {
                break;
            }
            pos = idx + 1;
        }
        return out;
    }

    private static String truncateLines(String src, int maxLines, int maxChars) {
        if (src == null) return "";
        String s = src.length() > maxChars ? src.substring(0, maxChars) + "..." : src;
        int len = s.length();
        int lineCount = 1;
        int pos = 0;
        while (pos < len) {
            int nl = s.indexOf('\n', pos);
            if (nl < 0) {
                return s;
            }
            if (lineCount >= maxLines) {
                return s.substring(0, nl) + "\n...";
            }
            lineCount++;
            pos = nl + 1;
        }
        return s;
    }

    private static String formatDurationMs(long ms) {
        if (ms < 1000) {
            return ms + "ms";
        }
        return String.format(Locale.US, "%.1fs", ms / 1000.0);
    }
}
