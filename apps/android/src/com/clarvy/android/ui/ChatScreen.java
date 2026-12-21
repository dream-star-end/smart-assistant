package com.clarvy.android.ui;

import android.app.Dialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.PorterDuff;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.text.Editable;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.TextPaint;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.text.method.LinkMovementMethod;
import android.text.style.BackgroundColorSpan;
import android.text.style.ClickableSpan;
import android.text.style.RelativeSizeSpan;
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
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import com.clarvy.android.R;
import com.clarvy.android.model.HumanCopy;
import com.clarvy.android.model.Models;
import com.clarvy.android.net.MarkdownParser;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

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

    public interface Host {
        void onSendMessage(String text, List<Models.MediaAttachment> attachments);
        void onStopGeneration();
        void onRequestAttachFile();
        void onModelEffortChanged(String modelId, String effort);
        void onRespondPermission(String requestId, boolean allow, String message, Map<String, String> answers);
        void onOpenUrl(String url);
    }

    private static final class InlineParseResult {
        final CharSequence text;
        final boolean hasLinks;

        InlineParseResult(CharSequence text, boolean hasLinks) {
            this.text = text;
            this.hasLinks = hasLinks;
        }
    }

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
        LinearLayout toolsContainer;
        LinearLayout proseContainer;
        TextView streamingPlaceholderTv;
        TextView streamingTailTv;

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
            toolsContainer = null;
            proseContainer = null;
            streamingPlaceholderTv = null;
            streamingTailTv = null;
        }
    }

    private final Host host;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final LruCache<String, MarkdownParser.ParsedAssistant> parsedCache =
            new LruCache<String, MarkdownParser.ParsedAssistant>(120);
    private ThemePalette palette;

    // Layout structure
    private LinearLayout rootColumn;
    private FrameLayout feedArea;
    private ScrollView feedScroll;
    private LinearLayout feedContent;
    private LinearLayout emptyStateContainer;
    private LinearLayout messageListContainer;
    private FrameLayout scrollBottomBtn;
    private ImageView scrollBottomIcon;

    // Status & Next Suggestion strips
    private LinearLayout stageBanner;
    private ProgressBar stageSpinner;
    private TextView stageText;
    private HorizontalScrollView nextChipsScroll;
    private LinearLayout nextChipsRow;

    // Floating Composer
    private LinearLayout composerCard;
    private HorizontalScrollView attachPreviewScroll;
    private LinearLayout attachPreviewRow;
    private EditText composerInput;
    private FrameLayout attachBtn;
    private ImageView attachIcon;
    private LinearLayout modelPillBtn;
    private ImageView modelPillIcon;
    private TextView modelPillText;
    private ImageView modelPillArrow;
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
    private int bottomNavInset = 0;
    private String selectedModelId = "";
    private String selectedEffort = "";
    private String currentStageDetail = "";

    public ChatScreen(Context ctx, ThemePalette palette, Host host) {
        super(ctx);
        this.palette = palette;
        this.host = host;

        buildUi(ctx);
        applyTheme(palette);
        updateSendButtonState();
        updateModelPillLabel();
    }

    public void setBottomNavInset(int navBottom) {
        this.bottomNavInset = Math.max(0, navBottom);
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
            copy.clientMessageId = src.clientMessageId;
            copy.role = src.role;
            copy.text = src.text;
            copy.thinkingText = src.thinkingText;
            copy.status = src.status;
            copy.errorCode = src.errorCode;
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
        feedScroll.addView(feedContent, new ScrollView.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Empty State Welcome Container
        emptyStateContainer = new LinearLayout(ctx);
        emptyStateContainer.setOrientation(LinearLayout.VERTICAL);
        emptyStateContainer.setGravity(Gravity.CENTER_HORIZONTAL);
        emptyStateContainer.setPadding(dp16, ThemePalette.dp(ctx, 36), dp16, ThemePalette.dp(ctx, 24));
        feedContent.addView(emptyStateContainer, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Message List Container
        messageListContainer = new LinearLayout(ctx);
        messageListContainer.setOrientation(LinearLayout.VERTICAL);
        messageListContainer.setPadding(dp16, dp12, dp16, ThemePalette.dp(ctx, 18));
        messageListContainer.setVisibility(GONE);
        feedContent.addView(messageListContainer, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Scroll to Bottom Floating Button
        scrollBottomBtn = new FrameLayout(ctx);
        scrollBottomBtn.setVisibility(GONE);
        scrollBottomBtn.setAlpha(0f);
        scrollBottomBtn.setScaleX(0.85f);
        scrollBottomBtn.setScaleY(0.85f);
        scrollBottomBtn.setClickable(true);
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
                ThemePalette.dp(ctx, 38), ThemePalette.dp(ctx, 38));
        fabLp.gravity = Gravity.BOTTOM | Gravity.END;
        fabLp.rightMargin = dp16;
        fabLp.bottomMargin = dp12;
        feedArea.addView(scrollBottomBtn, fabLp);

        scrollBottomIcon = new ImageView(ctx);
        scrollBottomIcon.setImageResource(R.drawable.ic_arrow_down);
        FrameLayout.LayoutParams fabIconLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18));
        fabIconLp.gravity = Gravity.CENTER;
        scrollBottomBtn.addView(scrollBottomIcon, fabIconLp);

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
        rootColumn.addView(stageBanner, stageLp);

        stageSpinner = new ProgressBar(ctx, null, android.R.attr.progressBarStyleSmall);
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
        rootColumn.addView(nextChipsScroll, ncsLp);

        nextChipsRow = new LinearLayout(ctx);
        nextChipsRow.setOrientation(LinearLayout.HORIZONTAL);
        nextChipsScroll.addView(nextChipsRow);

        // 4. Floating Composite Composer Card
        composerCard = new LinearLayout(ctx);
        composerCard.setOrientation(LinearLayout.VERTICAL);
        composerCard.setPadding(dp12, ThemePalette.dp(ctx, 10), dp12, dp8);
        LinearLayout.LayoutParams compLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        compLp.leftMargin = dp12;
        compLp.rightMargin = dp12;
        compLp.bottomMargin = dp8;
        rootColumn.addView(composerCard, compLp);

        // Pending Attachments Preview Row
        attachPreviewScroll = new HorizontalScrollView(ctx);
        attachPreviewScroll.setHorizontalScrollBarEnabled(false);
        attachPreviewScroll.setVisibility(GONE);
        LinearLayout.LayoutParams apLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        apLp.bottomMargin = dp8;
        composerCard.addView(attachPreviewScroll, apLp);

        attachPreviewRow = new LinearLayout(ctx);
        attachPreviewRow.setOrientation(LinearLayout.HORIZONTAL);
        attachPreviewScroll.addView(attachPreviewRow);

        // Multi-line Input
        composerInput = new EditText(ctx);
        composerInput.setHint(R.string.chat_input_hint);
        composerInput.setBackground(null);
        composerInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        composerInput.setMinLines(1);
        composerInput.setMaxLines(5);
        composerInput.setGravity(Gravity.TOP | Gravity.START);
        composerInput.setPadding(ThemePalette.dp(ctx, 4), ThemePalette.dp(ctx, 2),
                ThemePalette.dp(ctx, 4), ThemePalette.dp(ctx, 6));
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

        // Composer Bottom Action Row (40dp)
        LinearLayout bottomRow = new LinearLayout(ctx);
        bottomRow.setOrientation(LinearLayout.HORIZONTAL);
        bottomRow.setGravity(Gravity.CENTER_VERTICAL);
        composerCard.addView(bottomRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 40)));

        attachBtn = new FrameLayout(ctx);
        attachBtn.setClickable(true);
        attachBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (host != null) {
                    host.onRequestAttachFile();
                }
            }
        });
        LinearLayout.LayoutParams abLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 36));
        abLp.rightMargin = ThemePalette.dp(ctx, 6);
        bottomRow.addView(attachBtn, abLp);

        attachIcon = new ImageView(ctx);
        attachIcon.setImageResource(R.drawable.ic_attach);
        FrameLayout.LayoutParams aiLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 19), ThemePalette.dp(ctx, 19));
        aiLp.gravity = Gravity.CENTER;
        attachBtn.addView(attachIcon, aiLp);

        // Model & Effort Capsule Button
        modelPillBtn = new LinearLayout(ctx);
        modelPillBtn.setOrientation(LinearLayout.HORIZONTAL);
        modelPillBtn.setGravity(Gravity.CENTER_VERTICAL);
        modelPillBtn.setClickable(true);
        modelPillBtn.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 6),
                ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 6));
        modelPillBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                showModelEffortBottomSheet();
            }
        });
        bottomRow.addView(modelPillBtn, new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, ThemePalette.dp(ctx, 32)));

        modelPillIcon = new ImageView(ctx);
        modelPillIcon.setImageResource(R.drawable.ic_sparkle);
        LinearLayout.LayoutParams mpiLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 13), ThemePalette.dp(ctx, 13));
        mpiLp.rightMargin = ThemePalette.dp(ctx, 5);
        modelPillBtn.addView(modelPillIcon, mpiLp);

        modelPillText = new TextView(ctx);
        modelPillText.setText("默认模型");
        modelPillText.setSingleLine(true);
        modelPillText.setMaxWidth(ThemePalette.dp(ctx, 175));
        modelPillText.setEllipsize(TextUtils.TruncateAt.END);
        modelPillText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        modelPillBtn.addView(modelPillText);

        modelPillArrow = new ImageView(ctx);
        modelPillArrow.setImageResource(R.drawable.ic_chevron_down);
        LinearLayout.LayoutParams mpaLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 13), ThemePalette.dp(ctx, 13));
        mpaLp.leftMargin = ThemePalette.dp(ctx, 3);
        modelPillBtn.addView(modelPillArrow, mpaLp);

        // Spacer
        View spacer = new View(ctx);
        bottomRow.addView(spacer, new LinearLayout.LayoutParams(0, 1, 1f));

        // Send / Stop Circular Button (34x34dp)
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
                ThemePalette.dp(ctx, 34), ThemePalette.dp(ctx, 34)));

        sendStopIcon = new ImageView(ctx);
        sendStopIcon.setImageResource(R.drawable.ic_send);
        FrameLayout.LayoutParams ssiLp = new FrameLayout.LayoutParams(
                ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18));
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
        welcome.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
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
                { "制定项目推进方案", "帮我把目标拆解为清晰的阶段里程碑与本周行动项" },
                { "深度调研与对比分析", "梳理关键方案的优劣权衡，给出可执行推荐结论" },
                { "整理会议纪要与待办", "提炼讨论核心结论，自动拆解负责人与截止节点" },
                { "起草专业汇报与摘要", "将零散要点整理为重点突出、逻辑严谨的文档" }
        };

        for (int i = 0; i < prompts.length; i++) {
            final String title = prompts[i][0];
            final String desc = prompts[i][1];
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
                    composerInput.setText(title + "：" + desc);
                    composerInput.setSelection(composerInput.getText().length());
                    composerInput.requestFocus();
                }
            });
            LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            cardLp.bottomMargin = ThemePalette.dp(ctx, 10);
            emptyStateContainer.addView(card, cardLp);

            TextView t = new TextView(ctx);
            t.setText(title);
            t.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            t.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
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
        float rXl = ThemePalette.dp(ctx, 16);
        float rFull = ThemePalette.dp(ctx, 999);

        setBackgroundColor(p.bg);
        scrollBottomBtn.setBackground(ThemePalette.rippleRounded(
                p.elevated, p.borderStrong, stroke1, rFull, p.active));
        scrollBottomIcon.setColorFilter(p.fg, PorterDuff.Mode.SRC_IN);

        stageBanner.setBackground(ThemePalette.rounded(p.surface, p.border, stroke1, rFull));
        stageText.setTextColor(p.muted);

        composerCard.setBackground(ThemePalette.rounded(p.surface, p.borderStrong, stroke1, rXl));
        if (Build.VERSION.SDK_INT >= 21) {
            composerCard.setElevation(p.dark ? 0f : ThemePalette.dp(ctx, 6));
        }
        composerInput.setTextColor(p.fg);
        composerInput.setHintTextColor(p.faint);

        attachBtn.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rFull, p.active));
        attachIcon.setColorFilter(p.muted, PorterDuff.Mode.SRC_IN);

        modelPillBtn.setBackground(ThemePalette.rippleRounded(p.hover, p.border, stroke1, rFull, p.active));
        modelPillIcon.setColorFilter(p.accent, PorterDuff.Mode.SRC_IN);
        modelPillText.setTextColor(p.muted);
        modelPillArrow.setColorFilter(p.faint, PorterDuff.Mode.SRC_IN);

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

    public void setModels(List<Models.ModelInfo> models, String currentModelId, String currentEffort) {
        availableModels.clear();
        if (models != null) {
            availableModels.addAll(models);
        }
        this.selectedModelId = currentModelId == null ? "" : currentModelId;
        this.selectedEffort = currentEffort == null ? "" : currentEffort;
        updateModelPillLabel();
    }

    public void setModelAndEffort(String modelId, String effort) {
        this.selectedModelId = modelId == null ? "" : modelId;
        this.selectedEffort = effort == null ? "" : effort;
        updateModelPillLabel();
    }

    public String getModelPillSummary() {
        String name = findModelDisplayName(selectedModelId);
        String eff = formatEffortShort(selectedEffort);
        if (!eff.isEmpty()) {
            return name + " · " + eff;
        }
        return name;
    }

    private void updateModelPillLabel() {
        modelPillText.setText(getModelPillSummary());
    }

    private String findModelDisplayName(String modelId) {
        if (modelId != null && !modelId.isEmpty()) {
            for (int i = 0; i < availableModels.size(); i++) {
                Models.ModelInfo m = availableModels.get(i);
                if (modelId.equals(m.id)) {
                    return (m.displayName != null && !m.displayName.isEmpty()) ? m.displayName : m.id;
                }
            }
            return modelId;
        }
        if (!availableModels.isEmpty()) {
            Models.ModelInfo first = availableModels.get(0);
            return (first.displayName != null && !first.displayName.isEmpty()) ? first.displayName : first.id;
        }
        return "默认模型";
    }

    private String formatEffortShort(String effort) {
        if (effort == null || effort.trim().isEmpty()) {
            return "";
        }
        if ("low".equals(effort)) return "低";
        if ("medium".equals(effort)) return "中";
        if ("high".equals(effort)) return "高";
        if ("xhigh".equals(effort)) return "极高";
        if ("max".equals(effort)) return "最大";
        return effort;
    }

    public void openModelSelector() {
        showModelEffortBottomSheet();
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
        thinkingExpandedOverrides.clear();
        expandedToolKeys.clear();
        multiOptionSelections.clear();
        submittedOptionCardKeys.clear();
        pendingPermissionAnswers.clear();
        holdersByKey.clear();
        renderedKeys.clear();
        messageListContainer.removeAllViews();
        currentMessages.clear();
        isStreaming = false;
        userNearBottom = true;
        scrollBottomVisible = false;
        setStageStatus("", "");
        updateNextChips("");
        updateSendButtonState();
        emptyStateContainer.setVisibility(VISIBLE);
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

        if (msgId != null && !msgId.isEmpty()) {
            holder = holdersByKey.get(msgId);
            for (int i = currentMessages.size() - 1; i >= 0; i--) {
                Models.ChatMessage m = currentMessages.get(i);
                if (msgId.equals(m.id)) {
                    targetMsg = m;
                    break;
                }
            }
        }
        if (holder == null || targetMsg == null) {
            int lastIdx = currentMessages.size() - 1;
            Models.ChatMessage last = currentMessages.get(lastIdx);
            if ("assistant".equals(last.role) && last.streaming) {
                targetMsg = last;
                String k = lastIdx < renderedKeys.size() ? renderedKeys.get(lastIdx) : last.id;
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

        holder.fingerprint = computeFingerprint(holder.key, targetMsg);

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
            messageListContainer.setVisibility(GONE);
            setScrollBottomVisible(false);
            updateNextChips("");
            return;
        }
        emptyStateContainer.setVisibility(GONE);
        messageListContainer.setVisibility(VISIBLE);

        List<String> newKeys = new ArrayList<String>(currentMessages.size());
        Set<String> newKeySet = new HashSet<String>();
        for (int i = 0; i < currentMessages.size(); i++) {
            Models.ChatMessage m = currentMessages.get(i);
            String k = (m.id != null && !m.id.isEmpty()) ? m.id : ("pos_" + i);
            if (newKeySet.contains(k)) {
                k = k + "_" + i;
            }
            newKeys.add(k);
            newKeySet.add(k);
        }

        // Remove stale views if message list structure changed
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
            messageListContainer.removeAllViews();
            Map<String, MessageHolder> kept = new HashMap<String, MessageHolder>();
            for (int i = 0; i < newKeys.size(); i++) {
                String k = newKeys.get(i);
                MessageHolder existing = holdersByKey.get(k);
                if (existing != null) {
                    if (existing.container.getParent() instanceof ViewGroup) {
                        ((ViewGroup) existing.container.getParent()).removeView(existing.container);
                    }
                    messageListContainer.addView(existing.container);
                    kept.put(k, existing);
                } else {
                    LinearLayout row = createMessageRowContainer();
                    messageListContainer.addView(row);
                    kept.put(k, new MessageHolder(k, row));
                }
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

        for (int i = 0; i < currentMessages.size(); i++) {
            Models.ChatMessage msg = currentMessages.get(i);
            String k = newKeys.get(i);
            MessageHolder holder = holdersByKey.get(k);
            if (holder == null) {
                continue;
            }
            holder.boundMsg = msg;
            String fp = computeFingerprint(k, msg);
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
                    bindMessageHolder(holder, msg);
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
                            MarkdownParser.ParsedAssistant p = getParsedAssistant(newKeys.get(i), msg.text);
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
        sb.append(m.errorTitle == null ? "" : m.errorTitle).append(':');
        sb.append(m.errorMessage == null ? "" : m.errorMessage).append('|');
        if (m.media != null) {
            sb.append('M').append(m.media.size()).append('|');
        }
        if (m.tools != null) {
            sb.append('T').append(m.tools.size());
            for (int i = 0; i < m.tools.size(); i++) {
                Models.ToolItem t = m.tools.get(i);
                String tk = key + "_tool_" + i + "_" + (t.blockId == null ? "" : t.blockId);
                sb.append(',').append(t.running ? 'r' : 'd')
                        .append(t.isError ? 'e' : 'o')
                        .append(t.durationMs)
                        .append(t.output == null ? 0 : t.output.length())
                        .append(expandedToolKeys.contains(tk) ? 'E' : 'C');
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
                    .append(pr.behavior);
        }
        return sb.toString();
    }

    private String computeFingerprint(String key, Models.ChatMessage m) {
        StringBuilder sb = new StringBuilder(160);
        sb.append(computeStructuralFingerprint(key, m)).append('|');
        sb.append(m.text == null ? 0 : m.text.length()).append(':');
        sb.append(m.text == null ? 0 : m.text.hashCode()).append('|');
        sb.append(m.thinkingText == null ? 0 : m.thinkingText.length()).append(':');
        sb.append(m.thinkingDurationMs).append(':');
        Boolean expOverride = thinkingExpandedOverrides.get(key);
        sb.append(expOverride == null ? 'a' : (expOverride.booleanValue() ? 't' : 'f'));
        return sb.toString();
    }

    private void bindMessageHolder(MessageHolder holder, Models.ChatMessage msg) {
        holder.clearStreamingRefs();
        holder.container.removeAllViews();
        if ("user".equals(msg.role)) {
            renderUserMessage(holder.container, msg);
        } else if ("system".equals(msg.role)) {
            renderSystemMessage(holder.container, msg);
        } else if (msg.streaming) {
            renderStreamingAssistantSkeleton(holder, msg, computeStructuralFingerprint(holder.key, msg));
        } else {
            renderAssistantMessage(holder, msg);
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

        // 1. Live Thinking Disclosure Card (pre-attached, toggled GONE/VISIBLE in-place)
        LinearLayout thinkingCard = new LinearLayout(ctx);
        thinkingCard.setOrientation(LinearLayout.VERTICAL);
        thinkingCard.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, rLg));
        thinkingCard.setVisibility(GONE);
        LinearLayout.LayoutParams tCardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        tCardLp.bottomMargin = ThemePalette.dp(ctx, 10);
        holder.container.addView(thinkingCard, tCardLp);

        LinearLayout header = new LinearLayout(ctx);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
        header.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rLg, palette.active));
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
                holder.fingerprint = computeFingerprint(holder.key, cur);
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
                ThemePalette.dp(ctx, 15), ThemePalette.dp(ctx, 15)));

        LinearLayout bodyWrap = new LinearLayout(ctx);
        bodyWrap.setOrientation(LinearLayout.HORIZONTAL);
        bodyWrap.setPadding(ThemePalette.dp(ctx, 12), 0, ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 12));
        thinkingCard.addView(bodyWrap, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        View leftLine = new View(ctx);
        leftLine.setBackgroundColor(palette.borderStrong);
        LinearLayout.LayoutParams llLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 2), LayoutParams.MATCH_PARENT);
        llLp.rightMargin = ThemePalette.dp(ctx, 10);
        bodyWrap.addView(leftLine, llLp);

        TextView bodyTv = new TextView(ctx);
        bodyTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        bodyTv.setTextColor(palette.muted);
        bodyTv.setLineSpacing(0f, 1.55f);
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

        // 2. Tools container
        LinearLayout toolsContainer = new LinearLayout(ctx);
        toolsContainer.setOrientation(LinearLayout.VERTICAL);
        holder.toolsContainer = toolsContainer;
        if (msg.tools != null && !msg.tools.isEmpty()) {
            for (int i = 0; i < msg.tools.size(); i++) {
                Models.ToolItem tool = msg.tools.get(i);
                String toolKey = holder.key + "_tool_" + i + "_" + (tool.blockId == null ? "" : tool.blockId);
                toolsContainer.addView(buildToolPill(holder, msg, tool, toolKey));
            }
        } else {
            toolsContainer.setVisibility(GONE);
        }
        holder.container.addView(toolsContainer, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // 3. Prose streaming container (placeholder + live streamingTailTv)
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

        // 4. Permission Card (if any during stream)
        if (msg.permission != null) {
            holder.container.addView(buildPermissionCard(holder, msg, msg.permission));
        }

        // 5. Error Banner (if any)
        if (msg.errorMessage != null && !msg.errorMessage.trim().isEmpty()) {
            holder.container.addView(buildErrorBannerCard(msg.errorTitle, msg.errorMessage));
        }

        applyStreamingTextInPlace(holder, msg, msg.thinkingText, msg.text);
    }

    private void applyStreamingTextInPlace(MessageHolder holder,
                                           Models.ChatMessage msg,
                                           String thinkingText,
                                           String rawText) {
        String cleanThinking = thinkingText == null ? "" : thinkingText.trim();
        String displayProse = sanitizeStreamingDisplayText(rawText);
        boolean hasThinking = !cleanThinking.isEmpty();
        boolean hasProse = !displayProse.isEmpty();
        boolean hasTools = msg.tools != null && !msg.tools.isEmpty();
        boolean stillThinking = msg.streaming && !hasProse;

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
                    holder.thinkingBodyTv.setText(cleanThinking);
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
                holder.streamingTailTv.setVisibility(VISIBLE);
                holder.streamingTailTv.setText(displayProse);
            } else {
                holder.streamingTailTv.setVisibility(GONE);
                boolean showPlaceholder = msg.streaming && !hasThinking && !hasTools && msg.permission == null;
                holder.streamingPlaceholderTv.setVisibility(showPlaceholder ? VISIBLE : GONE);
            }
        }
    }

    /**
     * Lightweight O(N) guard so raw ```clarvy-options / ```clarvy-next fences
     * don't flash as raw JSON during streaming before final Markdown parsing.
     */
    private static String sanitizeStreamingDisplayText(String raw) {
        if (raw == null || raw.isEmpty()) {
            return "";
        }
        int idx = raw.indexOf("```clarvy-");
        if (idx < 0) {
            idx = raw.indexOf("~~~clarvy-");
        }
        if (idx >= 0) {
            return raw.substring(0, idx).trim();
        }
        return raw;
    }

    private void renderUserMessage(LinearLayout container, Models.ChatMessage msg) {
        Context ctx = getContext();
        container.setGravity(Gravity.END);
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        DisplayMetrics dm = ctx.getResources().getDisplayMetrics();
        int maxW = Math.round(dm.widthPixels * 0.82f);

        if (msg.media != null && !msg.media.isEmpty()) {
            LinearLayout mediaWrap = new LinearLayout(ctx);
            mediaWrap.setOrientation(LinearLayout.VERTICAL);
            mediaWrap.setGravity(Gravity.END);
            LinearLayout.LayoutParams mwLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            mwLp.bottomMargin = ThemePalette.dp(ctx, 6);
            container.addView(mediaWrap, mwLp);

            for (int i = 0; i < msg.media.size(); i++) {
                Models.MediaAttachment att = msg.media.get(i);
                TextView chip = new TextView(ctx);
                String fname = (att.filename != null && !att.filename.isEmpty()) ? att.filename : "附件";
                chip.setText("📎 " + fname);
                chip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
                chip.setTextColor(palette.muted);
                chip.setSingleLine(true);
                chip.setEllipsize(TextUtils.TruncateAt.MIDDLE);
                chip.setMaxWidth(maxW);
                chip.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 6),
                        ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 6));
                chip.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, ThemePalette.dp(ctx, 10)));
                LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(
                        LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
                cLp.bottomMargin = ThemePalette.dp(ctx, 4);
                mediaWrap.addView(chip, cLp);
            }
        }

        if (msg.text != null && !msg.text.isEmpty()) {
            float r16 = ThemePalette.dp(ctx, 16);
            float r4 = ThemePalette.dp(ctx, 5);
            float[] radii = new float[] { r16, r16, r16, r16, r4, r4, r16, r16 };

            TextView bubble = new TextView(ctx);
            bubble.setText(msg.text);
            bubble.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
            bubble.setTextColor(palette.fg);
            bubble.setLineSpacing(0f, 1.52f);
            bubble.setMaxWidth(maxW);
            bubble.setTextIsSelectable(true);
            bubble.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 10),
                    ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 10));
            bubble.setBackground(ThemePalette.roundedRadii(palette.bubble, palette.border, stroke1, radii));
            if (Build.VERSION.SDK_INT >= 21 && !palette.dark) {
                bubble.setElevation(ThemePalette.dp(ctx, 1));
            }
            container.addView(bubble, new LinearLayout.LayoutParams(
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

    private void renderAssistantMessage(final MessageHolder holder, final Models.ChatMessage msg) {
        holder.container.setGravity(Gravity.START);

        // 1. Thinking Disclosure Card
        if (msg.thinkingText != null && !msg.thinkingText.trim().isEmpty()) {
            holder.container.addView(buildThinkingCard(holder, msg));
        }

        // 2. Neutral, Restrained Tool Call Pills
        if (msg.tools != null && !msg.tools.isEmpty()) {
            for (int i = 0; i < msg.tools.size(); i++) {
                Models.ToolItem tool = msg.tools.get(i);
                String toolKey = holder.key + "_tool_" + i + "_" + (tool.blockId == null ? "" : tool.blockId);
                holder.container.addView(buildToolPill(holder, msg, tool, toolKey));
            }
        }

        // 3. Full Markdown Prose & Code Blocks (via LRU cache)
        List<Models.OptionGroup> collectedOptions = new ArrayList<Models.OptionGroup>();
        if (msg.optionGroups != null && !msg.optionGroups.isEmpty()) {
            collectedOptions.addAll(msg.optionGroups);
        }

        if (msg.text != null && !msg.text.trim().isEmpty()) {
            MarkdownParser.ParsedAssistant parsed = getParsedAssistant(holder.key, msg.text);
            if (parsed != null && parsed.blocks != null && !parsed.blocks.isEmpty()) {
                for (int i = 0; i < parsed.blocks.size(); i++) {
                    View blockView = buildMarkdownBlockView(parsed.blocks.get(i));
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

        // 6. Fatal Turn / Auth Error Notice (never used for normal tool failures)
        if (msg.errorMessage != null && !msg.errorMessage.trim().isEmpty()) {
            holder.container.addView(buildErrorBannerCard(msg.errorTitle, msg.errorMessage));
        }
    }

    private View buildThinkingCard(final MessageHolder holder, final Models.ChatMessage msg) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rLg = ThemePalette.dp(ctx, 12);

        Boolean override = thinkingExpandedOverrides.get(holder.key);
        final boolean expanded = override != null && override.booleanValue();

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, rLg));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = ThemePalette.dp(ctx, 10);
        card.setLayoutParams(cardLp);

        LinearLayout header = new LinearLayout(ctx);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
        header.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rLg, palette.active));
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
                ThemePalette.dp(ctx, 15), ThemePalette.dp(ctx, 15)));

        if (expanded) {
            LinearLayout bodyWrap = new LinearLayout(ctx);
            bodyWrap.setOrientation(LinearLayout.HORIZONTAL);
            bodyWrap.setPadding(ThemePalette.dp(ctx, 12), 0, ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 12));
            card.addView(bodyWrap, new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

            View leftLine = new View(ctx);
            leftLine.setBackgroundColor(palette.borderStrong);
            LinearLayout.LayoutParams llLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 2), LayoutParams.MATCH_PARENT);
            llLp.rightMargin = ThemePalette.dp(ctx, 10);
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
     * Neutral, restrained tool call pill using HumanCopy labels.
     * PLATFORM RULE: Non-zero exits / tool exceptions MUST stay neutral gray (surface + border + muted),
     * NEVER loud red danger cards.
     */
    private View buildToolPill(final MessageHolder holder, final Models.ChatMessage msg,
                               final Models.ToolItem tool, final String toolKey) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rMd = ThemePalette.dp(ctx, 8);
        final boolean expanded = expandedToolKeys.contains(toolKey);

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, rMd));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = ThemePalette.dp(ctx, 6);
        card.setLayoutParams(cardLp);

        LinearLayout pillRow = new LinearLayout(ctx);
        pillRow.setOrientation(LinearLayout.HORIZONTAL);
        pillRow.setGravity(Gravity.CENTER_VERTICAL);
        pillRow.setMinimumHeight(ThemePalette.dp(ctx, 36));
        pillRow.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 6),
                ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 6));
        pillRow.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, rMd, palette.active));
        pillRow.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                if (expandedToolKeys.contains(toolKey)) {
                    expandedToolKeys.remove(toolKey);
                } else {
                    expandedToolKeys.add(toolKey);
                }
                holder.fingerprint = "";
                bindMessageHolder(holder, msg);
            }
        });
        card.addView(pillRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Status micro-icon (running -> spinner, error -> neutral muted info icon, done -> neutral muted check)
        if (tool.running) {
            ProgressBar pb = new ProgressBar(ctx, null, android.R.attr.progressBarStyleSmall);
            LinearLayout.LayoutParams pbLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14));
            pbLp.rightMargin = ThemePalette.dp(ctx, 8);
            pillRow.addView(pb, pbLp);
        } else {
            ImageView icon = new ImageView(ctx);
            icon.setImageResource(tool.isError ? R.drawable.ic_info : R.drawable.ic_check);
            icon.setColorFilter(palette.muted, PorterDuff.Mode.SRC_IN);
            LinearLayout.LayoutParams icLp = new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14));
            icLp.rightMargin = ThemePalette.dp(ctx, 8);
            pillRow.addView(icon, icLp);
        }

        String humanToolName = HumanCopy.toolLabel(tool.toolName);
        String rawSum = tool.summary == null ? "" : tool.summary.trim();
        String summary;
        if (!rawSum.isEmpty() && (tool.toolName == null || !rawSum.equalsIgnoreCase(tool.toolName.trim()))) {
            summary = rawSum;
        } else {
            summary = humanToolName;
        }
        TextView sumTv = new TextView(ctx);
        sumTv.setText(summary);
        sumTv.setSingleLine(true);
        sumTv.setEllipsize(TextUtils.TruncateAt.END);
        sumTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        sumTv.setTextColor(palette.muted);
        pillRow.addView(sumTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        String statusText = HumanCopy.toolStatus(tool.running, tool.isError);
        if (tool.durationMs > 0) {
            TextView durTv = new TextView(ctx);
            durTv.setText(formatDurationMs(tool.durationMs));
            durTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
            durTv.setTextColor(palette.faint);
            ThemePalette.applyTnum(durTv);
            LinearLayout.LayoutParams dLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            dLp.leftMargin = ThemePalette.dp(ctx, 8);
            dLp.rightMargin = ThemePalette.dp(ctx, 4);
            pillRow.addView(durTv, dLp);
        } else if (!statusText.isEmpty()) {
            TextView stTv = new TextView(ctx);
            stTv.setText(statusText);
            stTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
            stTv.setTextColor(palette.faint);
            LinearLayout.LayoutParams dLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            dLp.leftMargin = ThemePalette.dp(ctx, 8);
            dLp.rightMargin = ThemePalette.dp(ctx, 4);
            pillRow.addView(stTv, dLp);
        }

        ImageView chev = new ImageView(ctx);
        chev.setImageResource(expanded ? R.drawable.ic_chevron_down : R.drawable.ic_chevron_right);
        chev.setColorFilter(palette.faint, PorterDuff.Mode.SRC_IN);
        pillRow.addView(chev, new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 14)));

        if (expanded) {
            LinearLayout details = new LinearLayout(ctx);
            details.setOrientation(LinearLayout.VERTICAL);
            details.setPadding(ThemePalette.dp(ctx, 10), 0, ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 10));
            card.addView(details, new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

            StringBuilder detailBuf = new StringBuilder();
            detailBuf.append("操作：").append(humanToolName);
            if (!statusText.isEmpty()) {
                detailBuf.append("（").append(statusText).append("）");
            }
            if (tool.inputPreview != null && !tool.inputPreview.trim().isEmpty()) {
                detailBuf.append("\n内容：").append(truncateLines(tool.inputPreview.trim(), 4, 320));
            }
            String outStr = (tool.output != null && !tool.output.trim().isEmpty())
                    ? tool.output.trim()
                    : (tool.preview != null ? tool.preview.trim() : "");
            if (!outStr.isEmpty()) {
                detailBuf.append("\n").append(truncateLines(outStr, 8, 600));
            }

            final String finalOutput = detailBuf.toString();
            TextView codeTv = new TextView(ctx);
            codeTv.setText(finalOutput);
            codeTv.setTypeface(Typeface.MONOSPACE);
            codeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            codeTv.setTextColor(palette.muted);
            codeTv.setLineSpacing(0f, 1.4f);
            codeTv.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 8),
                    ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 8));
            codeTv.setBackground(ThemePalette.rounded(palette.code, palette.border, stroke1, ThemePalette.dp(ctx, 6)));
            details.addView(codeTv, new LinearLayout.LayoutParams(
                    LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
        }

        return card;
    }

    private void applyInlineText(TextView tv, String raw) {
        InlineParseResult res = parseInlineMarkdown(raw == null ? "" : raw);
        tv.setText(res.text);
        tv.setTextIsSelectable(true);
        if (res.hasLinks) {
            tv.setMovementMethod(LinkMovementMethod.getInstance());
        }
    }

    private View buildMarkdownBlockView(Models.MarkdownBlock block) {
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
            tv.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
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
            bar.setBackgroundColor(ThemePalette.withAlpha(palette.accent, 150));
            row.addView(bar, new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 3), LayoutParams.MATCH_PARENT));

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
                items = new ArrayList<String>();
                String[] lines = block.text.split("\n");
                for (int i = 0; i < lines.length; i++) {
                    String ln = lines[i].trim();
                    if (!ln.isEmpty()) {
                        items.add(ln);
                    }
                }
            }
            if (items != null) {
                for (int i = 0; i < items.size(); i++) {
                    LinearLayout itemRow = new LinearLayout(ctx);
                    itemRow.setOrientation(LinearLayout.HORIZONTAL);
                    itemRow.setPadding(ThemePalette.dp(ctx, 6), 0, 0, ThemePalette.dp(ctx, 5));

                    TextView bullet = new TextView(ctx);
                    bullet.setText("•");
                    bullet.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
                    bullet.setTextColor(palette.faint);
                    LinearLayout.LayoutParams bLp = new LinearLayout.LayoutParams(
                            ThemePalette.dp(ctx, 16), LayoutParams.WRAP_CONTENT);
                    itemRow.addView(bullet, bLp);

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
            return listWrap;
        }

        if ("code".equals(block.type)) {
            return buildCodeCardView(block.language, block.text);
        }

        return buildParagraphView(block.text);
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

    private View buildCodeCardView(String language, final String codeText) {
        final Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rLg = ThemePalette.dp(ctx, 12);

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(ThemePalette.rounded(palette.code, palette.border, stroke1, rLg));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = ThemePalette.dp(ctx, 12);
        card.setLayoutParams(cardLp);

        // Top 34dp language & copy header bar
        LinearLayout topBar = new LinearLayout(ctx);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 6),
                ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 6));
        card.addView(topBar, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 34)));

        TextView langTv = new TextView(ctx);
        String langLabel = (language != null && !language.trim().isEmpty())
                ? language.trim().toLowerCase(Locale.US) : "code";
        langTv.setText(langLabel);
        langTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        langTv.setTypeface(Typeface.MONOSPACE);
        langTv.setTextColor(palette.faint);
        topBar.addView(langTv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        final LinearLayout copyBtn = new LinearLayout(ctx);
        copyBtn.setOrientation(LinearLayout.HORIZONTAL);
        copyBtn.setGravity(Gravity.CENTER_VERTICAL);
        copyBtn.setPadding(ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 4),
                ThemePalette.dp(ctx, 8), ThemePalette.dp(ctx, 4));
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
        copyLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        copyLabel.setTextColor(palette.muted);
        copyBtn.addView(copyLabel);

        copyBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                copyTextToClipboard(codeText == null ? "" : codeText);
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

        HorizontalScrollView hScroll = new HorizontalScrollView(ctx);
        hScroll.setHorizontalScrollBarEnabled(true);
        card.addView(hScroll, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        TextView codeTv = new TextView(ctx);
        codeTv.setText(codeText == null ? "" : codeText);
        codeTv.setTypeface(Typeface.MONOSPACE);
        codeTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        codeTv.setTextColor(palette.fg);
        codeTv.setLineSpacing(0f, 1.52f);
        codeTv.setTextIsSelectable(true);
        codeTv.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 12));
        hScroll.addView(codeTv, new HorizontalScrollView.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT));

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
            qTv.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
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
            submitBtn.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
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
        float rLg = ThemePalette.dp(ctx, 12);

        LinearLayout outer = new LinearLayout(ctx);
        outer.setOrientation(LinearLayout.HORIZONTAL);
        outer.setBackground(ThemePalette.rounded(palette.surface, palette.border, stroke1, rLg));
        LinearLayout.LayoutParams outerLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        outerLp.topMargin = ThemePalette.dp(ctx, 6);
        outerLp.bottomMargin = ThemePalette.dp(ctx, 10);
        outer.setLayoutParams(outerLp);

        // Left 3.5dp warning accent bar
        View accentBar = new View(ctx);
        accentBar.setBackground(ThemePalette.roundedRadii(
                perm.settled ? palette.borderStrong : palette.warning, 0, 0,
                new float[] { rLg, rLg, 0, 0, 0, 0, rLg, rLg }));
        outer.addView(accentBar, new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 3.5f), LayoutParams.MATCH_PARENT));

        LinearLayout inner = new LinearLayout(ctx);
        inner.setOrientation(LinearLayout.VERTICAL);
        inner.setPadding(ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 12),
                ThemePalette.dp(ctx, 14), ThemePalette.dp(ctx, 12));
        outer.addView(inner, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        // Title row
        LinearLayout titleRow = new LinearLayout(ctx);
        titleRow.setOrientation(LinearLayout.HORIZONTAL);
        titleRow.setGravity(Gravity.CENTER_VERTICAL);
        inner.addView(titleRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        ImageView shield = new ImageView(ctx);
        shield.setImageResource(R.drawable.ic_shield_alert);
        shield.setColorFilter(perm.settled ? palette.faint : palette.warning, PorterDuff.Mode.SRC_IN);
        LinearLayout.LayoutParams shLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 16));
        shLp.rightMargin = ThemePalette.dp(ctx, 6);
        titleRow.addView(shield, shLp);

        TextView titleTv = new TextView(ctx);
        titleTv.setText(perm.isAskUserQuestion ? "需要你做出选择" : "需要你的确认");
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        titleTv.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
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
                    perm.settled ? palette.hover : palette.warningSoft, 0, 0, ThemePalette.dp(ctx, 6)));
            titleRow.addView(tag);
        }

        // Body: either AskUserQuestion structured options or tool input preview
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

            for (int qi = 0; qi < perm.questions.size(); qi++) {
                final Models.OptionGroup q = perm.questions.get(qi);
                final String qKey = (q.question != null && !q.question.isEmpty()) ? q.question : ("q_" + qi);
                TextView qTitle = new TextView(ctx);
                qTitle.setText(qKey);
                qTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
                qTitle.setTextColor(palette.fg);
                LinearLayout.LayoutParams qtLp = new LinearLayout.LayoutParams(
                        LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                qtLp.topMargin = ThemePalette.dp(ctx, 10);
                qtLp.bottomMargin = ThemePalette.dp(ctx, 6);
                inner.addView(qTitle, qtLp);

                if (q.options != null) {
                    for (int oi = 0; oi < q.options.size(); oi++) {
                        final Models.OptionItem o = q.options.get(oi);
                        final String oLabel = o.label == null ? "" : o.label;
                        boolean picked = oLabel.equals(currentAnswers.get(qKey));
                        TextView oBtn = new TextView(ctx);
                        oBtn.setText((picked ? "● " : "○ ") + oLabel);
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
                                    currentAnswers.put(qKey, oLabel);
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
                        perm.settled = true;
                        perm.behavior = "allow";
                        holder.fingerprint = "";
                        bindMessageHolder(holder, msg);
                        if (host != null) {
                            host.onRespondPermission(perm.requestId, true, "", new HashMap<String, String>(currentAnswers));
                        }
                    }
                });
                btnRow.addView(okBtn, new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 40), 1f));
            }
        } else {
            if (perm.inputPreview != null && !perm.inputPreview.trim().isEmpty()) {
                TextView prevTv = new TextView(ctx);
                prevTv.setText(truncateLines(perm.inputPreview.trim(), 6, 400));
                prevTv.setTypeface(Typeface.MONOSPACE);
                prevTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
                prevTv.setTextColor(palette.muted);
                prevTv.setPadding(ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 8),
                        ThemePalette.dp(ctx, 10), ThemePalette.dp(ctx, 8));
                prevTv.setBackground(ThemePalette.rounded(palette.code, palette.border, stroke1, rMd));
                LinearLayout.LayoutParams pLp = new LinearLayout.LayoutParams(
                        LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
                pLp.topMargin = ThemePalette.dp(ctx, 10);
                inner.addView(prevTv, pLp);
            }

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
                        perm.behavior = "deny";
                        holder.fingerprint = "";
                        bindMessageHolder(holder, msg);
                        if (host != null) {
                            host.onRespondPermission(perm.requestId, false, "用户拒绝执行", null);
                        }
                    }
                });
                LinearLayout.LayoutParams dLp = new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 40), 1f);
                dLp.rightMargin = ThemePalette.dp(ctx, 8);
                btnRow.addView(denyBtn, dLp);

                TextView allowBtn = makeActionButton(ctx, ctx.getString(R.string.action_approve), true);
                allowBtn.setOnClickListener(new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        ThemePalette.hapticConfirm(v);
                        perm.settled = true;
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

        if (perm.settled) {
            boolean allowed = "allow".equalsIgnoreCase(perm.behavior);
            TextView settledTv = new TextView(ctx);
            settledTv.setText(allowed ? "✓ 已批准执行" : "已拒绝此操作");
            settledTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
            settledTv.setTextColor(allowed ? palette.success : palette.faint);
            LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
                    LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
            sLp.topMargin = ThemePalette.dp(ctx, 10);
            inner.addView(settledTv, sLp);
        }

        return outer;
    }

    private TextView makeActionButton(Context ctx, String text, boolean primary) {
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rMd = ThemePalette.dp(ctx, 8);
        TextView btn = new TextView(ctx);
        btn.setText(text);
        btn.setGravity(Gravity.CENTER);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        btn.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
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

    private View buildErrorBannerCard(String title, String message) {
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
        card.setBackground(ThemePalette.rounded(palette.dangerSoft, palette.danger, stroke1, ThemePalette.dp(ctx, 10)));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.topMargin = ThemePalette.dp(ctx, 6);
        card.setLayoutParams(lp);

        if (title != null && !title.trim().isEmpty()) {
            TextView t = new TextView(ctx);
            t.setText(title.trim());
            t.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            t.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
            t.setTextColor(palette.danger);
            card.addView(t);
        }
        TextView m = new TextView(ctx);
        m.setText(HumanCopy.friendlyError(0, "", message));
        m.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        m.setTextColor(palette.fg);
        LinearLayout.LayoutParams mLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        mLp.topMargin = ThemePalette.dp(ctx, 3);
        card.addView(m, mLp);
        return card;
    }

    /**
     * Inline Markdown parser supporting **bold**, `inline code`, and [label](url) links.
     * Reports whether any clickable links were parsed so non-link paragraphs skip LinkMovementMethod.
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
            // Link: [label](url)
            if (c == '[') {
                int closeBracket = src.indexOf(']', i + 1);
                if (closeBracket > i + 1 && closeBracket + 1 < n && src.charAt(closeBracket + 1) == '(') {
                    int closeParen = src.indexOf(')', closeBracket + 2);
                    if (closeParen > closeBracket + 2) {
                        String label = src.substring(i + 1, closeBracket);
                        final String url = src.substring(closeBracket + 2, closeParen).trim();
                        int startSpan = sb.length();
                        sb.append(label);
                        sb.setSpan(new ClickableSpan() {
                            @Override
                            public void onClick(View widget) {
                                openExternalOrWorkbenchUrl(url);
                            }

                            @Override
                            public void updateDrawState(TextPaint ds) {
                                ds.setColor(palette.accent);
                                ds.setUnderlineText(true);
                            }
                        }, startSpan, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                        hasLinks = true;
                        i = closeParen + 1;
                        continue;
                    }
                }
            }
            sb.append(c);
            i++;
        }
        return new InlineParseResult(sb, hasLinks);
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
        String[] parts = rawSuggestion.trim().split("\n");
        int added = 0;
        for (int i = 0; i < parts.length; i++) {
            final String chipText = parts[i].trim();
            if (chipText.isEmpty()) {
                continue;
            }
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
            return;
        }
        attachPreviewScroll.setVisibility(VISIBLE);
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

    private void showModelEffortBottomSheet() {
        final Context ctx = getContext();
        final Dialog dialog = new Dialog(ctx, R.style.ClarvyBottomSheetDialog);
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float r20 = ThemePalette.dp(ctx, 20);
        float rMd = ThemePalette.dp(ctx, 8);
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
                float dy = sheet.getHeight() > 0 ? sheet.getHeight() : ThemePalette.dp(ctx, 360);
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

        // Drag handle bar
        View handle = new View(ctx);
        handle.setBackground(ThemePalette.rounded(palette.borderStrong, 0, 0, rFull));
        LinearLayout.LayoutParams hLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 4));
        hLp.gravity = Gravity.CENTER_HORIZONTAL;
        hLp.bottomMargin = ThemePalette.dp(ctx, 14);
        sheet.addView(handle, hLp);

        TextView header = new TextView(ctx);
        header.setText("选择模型与思考强度");
        header.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        header.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        header.setTextColor(palette.fg);
        LinearLayout.LayoutParams hdrLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        hdrLp.bottomMargin = ThemePalette.dp(ctx, 12);
        sheet.addView(header, hdrLp);

        // Effort Selector Row
        final String[] tempSelection = new String[] { selectedModelId, selectedEffort };

        TextView effLabel = new TextView(ctx);
        effLabel.setText("思考强度");
        effLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        effLabel.setTextColor(palette.faint);
        sheet.addView(effLabel);

        final LinearLayout effortRow = new LinearLayout(ctx);
        effortRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams erLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        erLp.topMargin = ThemePalette.dp(ctx, 8);
        erLp.bottomMargin = ThemePalette.dp(ctx, 14);
        sheet.addView(effortRow, erLp);

        final Runnable[] refreshEffortsRef = new Runnable[1];
        refreshEffortsRef[0] = new Runnable() {
            @Override
            public void run() {
                effortRow.removeAllViews();
                List<String> efforts = getSupportedEffortsForModel(tempSelection[0]);
                List<String> displayEfforts = new ArrayList<String>();
                displayEfforts.add("");
                for (int i = 0; i < efforts.size(); i++) {
                    String e = efforts.get(i);
                    if (e != null && !e.trim().isEmpty() && !displayEfforts.contains(e.trim())) {
                        displayEfforts.add(e.trim());
                    }
                }
                for (int i = 0; i < displayEfforts.size(); i++) {
                    final String eff = displayEfforts.get(i);
                    boolean active = eff.equals(tempSelection[1]);
                    TextView pill = new TextView(ctx);
                    pill.setText(eff.isEmpty() ? "默认" : formatEffortShort(eff));
                    pill.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
                    pill.setGravity(Gravity.CENTER);
                    pill.setTextColor(active ? palette.accent : palette.muted);
                    pill.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 7),
                            ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 7));
                    pill.setBackground(ThemePalette.rippleRounded(
                            active ? palette.accentSoft : palette.bg,
                            active ? palette.accent : palette.border,
                            stroke1, rFull, palette.active));
                    pill.setOnClickListener(new OnClickListener() {
                        @Override
                        public void onClick(View v) {
                            ThemePalette.hapticLight(v);
                            tempSelection[1] = eff;
                            selectedModelId = tempSelection[0];
                            selectedEffort = tempSelection[1];
                            updateModelPillLabel();
                            if (host != null) {
                                host.onModelEffortChanged(selectedModelId, selectedEffort);
                            }
                            refreshEffortsRef[0].run();
                        }
                    });
                    LinearLayout.LayoutParams pLp = new LinearLayout.LayoutParams(
                            LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
                    pLp.rightMargin = ThemePalette.dp(ctx, 8);
                    effortRow.addView(pill, pLp);
                }
            }
        };
        refreshEffortsRef[0].run();

        // Model List
        TextView modelLabel = new TextView(ctx);
        modelLabel.setText("可用模型");
        modelLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        modelLabel.setTextColor(palette.faint);
        LinearLayout.LayoutParams mlLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        mlLp.bottomMargin = ThemePalette.dp(ctx, 8);
        sheet.addView(modelLabel, mlLp);

        ScrollView listScroll = new ScrollView(ctx);
        LinearLayout modelCol = new LinearLayout(ctx);
        modelCol.setOrientation(LinearLayout.VERTICAL);
        listScroll.addView(modelCol);

        int maxListHeight = ThemePalette.dp(ctx, 280);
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
                boolean active = m.id != null && m.id.equals(tempSelection[0]);

                LinearLayout row = new LinearLayout(ctx);
                row.setOrientation(LinearLayout.HORIZONTAL);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setMinimumHeight(ThemePalette.dp(ctx, 48));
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
                String name = (m.displayName != null && !m.displayName.isEmpty()) ? m.displayName : m.id;
                nameTv.setText(name);
                nameTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
                nameTv.setTextColor(active ? palette.accent : (m.locked ? palette.faint : palette.fg));
                nameTv.setTypeface(Typeface.create("sans-serif-medium", active ? Typeface.BOLD : Typeface.NORMAL));
                textCol.addView(nameTv);

                StringBuilder meta = new StringBuilder();
                if (m.contextWindow > 0) {
                    meta.append(m.contextWindow >= 1000 ? (m.contextWindow / 1000) + "K 上下文" : String.valueOf(m.contextWindow));
                }
                if (m.supportsVision) {
                    if (meta.length() > 0) meta.append(" · ");
                    meta.append("支持识图");
                }
                if (m.promoLabel != null && !m.promoLabel.isEmpty()) {
                    if (meta.length() > 0) meta.append(" · ");
                    meta.append(m.promoLabel);
                }
                if (m.locked && m.minPlanName != null && !m.minPlanName.isEmpty()) {
                    if (meta.length() > 0) meta.append(" · ");
                    meta.append("需 ").append(m.minPlanName);
                }
                if (meta.length() > 0) {
                    TextView metaTv = new TextView(ctx);
                    metaTv.setText(meta.toString());
                    metaTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
                    metaTv.setTextColor(palette.faint);
                    textCol.addView(metaTv);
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
                        tempSelection[0] = m.id == null ? "" : m.id;
                        List<String> sup = getSupportedEffortsForModel(tempSelection[0]);
                        if (!tempSelection[1].isEmpty() && !sup.contains(tempSelection[1])) {
                            tempSelection[1] = "";
                        }
                        selectedModelId = tempSelection[0];
                        selectedEffort = tempSelection[1];
                        updateModelPillLabel();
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

        // 240ms slide-up enter animation
        sheet.setAlpha(0f);
        sheet.post(new Runnable() {
            @Override
            public void run() {
                float startY = sheet.getHeight() > 0 ? sheet.getHeight() : ThemePalette.dp(ctx, 360);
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

    private List<String> getSupportedEffortsForModel(String modelId) {
        for (int i = 0; i < availableModels.size(); i++) {
            Models.ModelInfo m = availableModels.get(i);
            if (modelId != null && modelId.equals(m.id) && m.supportedEfforts != null && !m.supportedEfforts.isEmpty()) {
                return m.supportedEfforts;
            }
        }
        List<String> defaults = new ArrayList<String>();
        defaults.add("low");
        defaults.add("medium");
        defaults.add("high");
        return defaults;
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
        feedScroll.post(new Runnable() {
            @Override
            public void run() {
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
        });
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

    private static String truncateLines(String src, int maxLines, int maxChars) {
        if (src == null) return "";
        String s = src.length() > maxChars ? src.substring(0, maxChars) + "..." : src;
        String[] lines = s.split("\n");
        if (lines.length <= maxLines) {
            return s;
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < maxLines; i++) {
            if (i > 0) sb.append("\n");
            sb.append(lines[i]);
        }
        sb.append("\n...");
        return sb.toString();
    }

    private static String formatDurationMs(long ms) {
        if (ms < 1000) {
            return ms + "ms";
        }
        return String.format(Locale.US, "%.1fs", ms / 1000.0);
    }
}
