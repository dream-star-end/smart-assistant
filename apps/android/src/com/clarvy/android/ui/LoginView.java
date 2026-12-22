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
import android.os.SystemClock;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import com.clarvy.android.R;
import com.clarvy.android.model.HumanCopy;
import com.clarvy.android.model.Models;
import com.clarvy.android.net.ClarvyApiClient;
import com.clarvy.android.storage.ClarvyStore;

import java.util.ArrayList;
import java.util.List;

/**
 * Minimalist consumer-grade Login view for Clarvy (从简).
 * First screen shows only brand identity + email/password + primary Login CTA,
 * while service switching and access-token login live cleanly inside a bottom sheet.
 */
public final class LoginView extends FrameLayout {

    public interface Host {
        void onLoginSuccess(Models.UserProfile user);
    }

    private final ClarvyApiClient api;
    private final ClarvyStore store;
    private final Host host;
    private ThemePalette palette;

    private ScrollView scrollView;
    private LinearLayout rootColumn;

    // Header
    private ImageView logoView;
    private TextView brandTitleView;
    private TextView brandSloganView;

    // Auth Card
    private LinearLayout authCard;
    private EditText emailInput;
    private LinearLayout passwordRow;
    private EditText passwordInput;
    private ImageView eyeBtn;

    private TextView errorBanner;
    private TextView errorWebActionBtn;
    private FrameLayout submitBtnContainer;
    private TextView submitBtnLabel;
    private ProgressBar submitSpinner;
    private TextView webLoginBtn;
    private LinearLayout secondaryLinksRow;
    private TextView registerLink;
    private TextView linksSep;
    private TextView forgotPwdLink;

    // Restrained consumer footer hint
    private TextView footerHintView;

    // Public server config (fetched from /api/public/config)
    private Models.PublicConfig publicConfig;

    // Hidden developer easter egg: 5 logo taps within 1.5s
    private static final int DEV_TAP_REQUIRED = 5;
    private static final long DEV_TAP_WINDOW_MS = 1500L;
    private final long[] logoTapTimes = new long[DEV_TAP_REQUIRED];
    private int logoTapCount = 0;

    private final List<Models.ServerPreset> presets = new ArrayList<Models.ServerPreset>();
    private boolean passwordVisible = false;
    private boolean submitting = false;
    private String selectedUrl = "";
    private int insetTop = 0;
    private int insetBottom = 0;

    public LoginView(Context ctx, ClarvyApiClient api, ClarvyStore store, ThemePalette palette, Host host) {
        super(ctx);
        this.api = api;
        this.store = store;
        this.palette = palette;
        this.host = host;

        List<Models.ServerPreset> loaded = store.getServerPresets();
        if (loaded != null && !loaded.isEmpty()) {
            presets.addAll(loaded);
        } else {
            presets.add(new Models.ServerPreset("从简默认服务", ClarvyStore.DEFAULT_BASE_URL));
            presets.add(new Models.ServerPreset("从简商业版", "https://congjianai.com"));
        }

        selectedUrl = store.getBaseUrl();
        if (selectedUrl == null || selectedUrl.trim().isEmpty()) {
            selectedUrl = ClarvyStore.DEFAULT_BASE_URL;
        }

        buildUi(ctx);
        applyTheme(palette);
        refreshPublicConfig();
    }

    private boolean matchesAnyPreset(String url) {
        String norm = api.normalizeOrigin(url);
        for (int i = 0; i < presets.size(); i++) {
            if (api.normalizeOrigin(presets.get(i).baseUrl).equalsIgnoreCase(norm)) {
                return true;
            }
        }
        return false;
    }

    private void buildUi(Context ctx) {
        int dp8 = ThemePalette.dp(ctx, 8);
        int dp12 = ThemePalette.dp(ctx, 12);
        int dp16 = ThemePalette.dp(ctx, 16);
        int dp20 = ThemePalette.dp(ctx, 20);
        int dp24 = ThemePalette.dp(ctx, 24);

        scrollView = new ScrollView(ctx);
        scrollView.setFillViewport(true);
        scrollView.setVerticalScrollBarEnabled(false);
        addView(scrollView, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        rootColumn = new LinearLayout(ctx);
        rootColumn.setOrientation(LinearLayout.VERTICAL);
        rootColumn.setGravity(Gravity.CENTER_HORIZONTAL);
        rootColumn.setPadding(dp20, ThemePalette.dp(ctx, 56), dp20, dp24);
        scrollView.addView(rootColumn, new ScrollView.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Top flexible spacer to visually balance hero + form
        View topSpacer = new View(ctx);
        rootColumn.addView(topSpacer, new LinearLayout.LayoutParams(1, 0, 0.35f));

        // 1. Minimalist Brand Header (Logo carries hidden 5-tap developer gesture)
        logoView = new ImageView(ctx);
        logoView.setImageResource(R.drawable.ic_clarvy_launcher);
        logoView.setSoundEffectsEnabled(false);
        logoView.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                onLogoTapped();
            }
        });
        LinearLayout.LayoutParams logoLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 64), ThemePalette.dp(ctx, 64));
        logoLp.bottomMargin = dp16;
        rootColumn.addView(logoView, logoLp);

        brandTitleView = new TextView(ctx);
        brandTitleView.setText(R.string.app_name);
        brandTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 26);
        brandTitleView.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        brandTitleView.setGravity(Gravity.CENTER);
        rootColumn.addView(brandTitleView);

        brandSloganView = new TextView(ctx);
        brandSloganView.setText(R.string.brand_slogan);
        brandSloganView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        brandSloganView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams sloganLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        sloganLp.topMargin = ThemePalette.dp(ctx, 6);
        sloganLp.bottomMargin = ThemePalette.dp(ctx, 32);
        rootColumn.addView(brandSloganView, sloganLp);

        // 2. Clean Account & Password Card
        authCard = new LinearLayout(ctx);
        authCard.setOrientation(LinearLayout.VERTICAL);
        authCard.setPadding(dp20, dp20, dp20, dp20);
        rootColumn.addView(authCard, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        emailInput = new EditText(ctx);
        emailInput.setHint(R.string.login_email_hint);
        emailInput.setSingleLine(true);
        emailInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        emailInput.setImeOptions(EditorInfo.IME_ACTION_NEXT);
        emailInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        emailInput.setPadding(dp12, dp12, dp12, dp12);
        LinearLayout.LayoutParams emailLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 48));
        emailLp.bottomMargin = dp12;
        authCard.addView(emailInput, emailLp);

        passwordRow = new LinearLayout(ctx);
        passwordRow.setOrientation(LinearLayout.HORIZONTAL);
        passwordRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams pwdRowLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 48));
        authCard.addView(passwordRow, pwdRowLp);

        passwordInput = new EditText(ctx);
        passwordInput.setHint(R.string.login_password_hint);
        passwordInput.setSingleLine(true);
        passwordInput.setBackground(null);
        passwordInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        passwordInput.setImeOptions(EditorInfo.IME_ACTION_DONE);
        passwordInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        passwordInput.setPadding(dp12, 0, dp8, 0);
        passwordInput.setOnEditorActionListener(new TextView.OnEditorActionListener() {
            @Override
            public boolean onEditorAction(TextView v, int actionId, KeyEvent event) {
                if (actionId == EditorInfo.IME_ACTION_DONE) {
                    handleSubmit();
                    return true;
                }
                return false;
            }
        });
        passwordRow.addView(passwordInput, new LinearLayout.LayoutParams(
                0, LayoutParams.MATCH_PARENT, 1f));

        eyeBtn = new ImageView(ctx);
        eyeBtn.setImageResource(R.drawable.ic_eye);
        int eyePad = ThemePalette.dp(ctx, 11);
        eyeBtn.setPadding(eyePad, eyePad, eyePad, eyePad);
        eyeBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                passwordVisible = !passwordVisible;
                int sel = passwordInput.getSelectionEnd();
                if (passwordVisible) {
                    passwordInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD);
                } else {
                    passwordInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
                }
                if (sel >= 0) {
                    passwordInput.setSelection(Math.min(sel, passwordInput.getText().length()));
                }
                eyeBtn.setColorFilter(passwordVisible ? palette.accent : palette.faint, PorterDuff.Mode.SRC_IN);
            }
        });
        passwordRow.addView(eyeBtn, new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 44), ThemePalette.dp(ctx, 44)));

        // Inline Error Banner
        errorBanner = new TextView(ctx);
        errorBanner.setVisibility(GONE);
        errorBanner.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        errorBanner.setPadding(dp12, ThemePalette.dp(ctx, 10), dp12, ThemePalette.dp(ctx, 10));
        LinearLayout.LayoutParams errLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        errLp.topMargin = dp12;
        authCard.addView(errorBanner, errLp);

        // Contextual Turnstile / verification browser login shortcut
        errorWebActionBtn = new TextView(ctx);
        errorWebActionBtn.setVisibility(GONE);
        errorWebActionBtn.setText("改用网页安全登录完成验证 →");
        errorWebActionBtn.setGravity(Gravity.CENTER);
        errorWebActionBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        errorWebActionBtn.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        errorWebActionBtn.setPadding(dp12, ThemePalette.dp(ctx, 10), dp12, ThemePalette.dp(ctx, 10));
        errorWebActionBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                launchBrowserPkceAuth();
            }
        });
        LinearLayout.LayoutParams ewaLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        ewaLp.topMargin = dp8;
        authCard.addView(errorWebActionBtn, ewaLp);

        // Primary Submit Button
        submitBtnContainer = new FrameLayout(ctx);
        submitBtnContainer.setClickable(true);
        submitBtnContainer.setFocusable(true);
        submitBtnContainer.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                handleSubmit();
            }
        });
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 48));
        subLp.topMargin = dp20;
        authCard.addView(submitBtnContainer, subLp);

        LinearLayout btnInner = new LinearLayout(ctx);
        btnInner.setOrientation(LinearLayout.HORIZONTAL);
        btnInner.setGravity(Gravity.CENTER);
        submitBtnContainer.addView(btnInner, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        submitSpinner = new ProgressBar(ctx, null, android.R.attr.progressBarStyleSmall);
        submitSpinner.setVisibility(GONE);
        LinearLayout.LayoutParams spLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 18), ThemePalette.dp(ctx, 18));
        spLp.rightMargin = dp8;
        btnInner.addView(submitSpinner, spLp);

        submitBtnLabel = new TextView(ctx);
        submitBtnLabel.setText(R.string.login_btn_submit);
        submitBtnLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f);
        submitBtnLabel.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        btnInner.addView(submitBtnLabel);

        // Secondary Browser OAuth / Turnstile Login Button
        webLoginBtn = new TextView(ctx);
        webLoginBtn.setText("网页安全登录 / 一键授权");
        webLoginBtn.setGravity(Gravity.CENTER);
        webLoginBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        webLoginBtn.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        webLoginBtn.setClickable(true);
        webLoginBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                launchBrowserPkceAuth();
            }
        });
        LinearLayout.LayoutParams webLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 44));
        webLp.topMargin = ThemePalette.dp(ctx, 10);
        authCard.addView(webLoginBtn, webLp);

        // Restrained commercial links row: Register & Forgot Password
        secondaryLinksRow = new LinearLayout(ctx);
        secondaryLinksRow.setOrientation(LinearLayout.HORIZONTAL);
        secondaryLinksRow.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams slLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        slLp.topMargin = ThemePalette.dp(ctx, 14);
        authCard.addView(secondaryLinksRow, slLp);

        registerLink = new TextView(ctx);
        registerLink.setText("注册账号");
        registerLink.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        registerLink.setPadding(dp12, ThemePalette.dp(ctx, 6), dp12, ThemePalette.dp(ctx, 6));
        registerLink.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                launchBrowserPkceAuth();
            }
        });
        secondaryLinksRow.addView(registerLink);

        linksSep = new TextView(ctx);
        linksSep.setText("·");
        linksSep.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        secondaryLinksRow.addView(linksSep);

        forgotPwdLink = new TextView(ctx);
        forgotPwdLink.setText("找回密码");
        forgotPwdLink.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        forgotPwdLink.setPadding(dp12, ThemePalette.dp(ctx, 6), dp12, ThemePalette.dp(ctx, 6));
        forgotPwdLink.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                openBrowserUrl(resolveNormalizedSelectedOrigin() + "/forgot-password");
            }
        });
        secondaryLinksRow.addView(forgotPwdLink);

        // Bottom flexible spacer
        View bottomSpacer = new View(ctx);
        rootColumn.addView(bottomSpacer, new LinearLayout.LayoutParams(1, 0, 1f));

        // 3. Minimalist Consumer Footer Guidance (no service switch or token leak)
        footerHintView = new TextView(ctx);
        footerHintView.setText(R.string.login_footer_hint);
        footerHintView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        footerHintView.setGravity(Gravity.CENTER);
        footerHintView.setPadding(dp12, ThemePalette.dp(ctx, 10), dp12, ThemePalette.dp(ctx, 10));
        LinearLayout.LayoutParams footerLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        footerLp.topMargin = dp24;
        rootColumn.addView(footerHintView, footerLp);
    }

    private void onLogoTapped() {
        long now = SystemClock.uptimeMillis();
        int idx = logoTapCount % DEV_TAP_REQUIRED;
        logoTapTimes[idx] = now;
        logoTapCount++;
        if (logoTapCount >= DEV_TAP_REQUIRED) {
            long earliest = logoTapTimes[logoTapCount % DEV_TAP_REQUIRED];
            if (now - earliest <= DEV_TAP_WINDOW_MS) {
                logoTapCount = 0;
                ThemePalette.hapticConfirm(logoView);
                showDeveloperBottomSheet();
            }
        }
    }

    public void applyWindowInsets(int topInset, int bottomInset) {
        this.insetTop = Math.max(0, topInset);
        this.insetBottom = Math.max(0, bottomInset);
        Context ctx = getContext();
        int dp20 = ThemePalette.dp(ctx, 20);
        int topPad = Math.max(ThemePalette.dp(ctx, 56), this.insetTop + ThemePalette.dp(ctx, 32));
        int bottomPad = Math.max(ThemePalette.dp(ctx, 24), this.insetBottom + ThemePalette.dp(ctx, 16));
        if (rootColumn != null) {
            rootColumn.setPadding(dp20, topPad, dp20, bottomPad);
        }
    }

    public void applyTheme(ThemePalette p) {
        this.palette = p;
        Context ctx = getContext();
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float rMd = ThemePalette.dp(ctx, 10);
        float rLg = ThemePalette.dp(ctx, 12);
        float rXl = ThemePalette.dp(ctx, 16);

        setBackgroundColor(p.bg);
        brandTitleView.setTextColor(p.fg);
        brandSloganView.setTextColor(p.faint);

        authCard.setBackground(ThemePalette.rounded(p.surface, p.border, stroke1, rXl));
        if (Build.VERSION.SDK_INT >= 21) {
            authCard.setElevation(p.dark ? 0f : ThemePalette.dp(ctx, 2));
        }

        emailInput.setBackground(ThemePalette.rounded(p.bg, p.borderStrong, stroke1, rMd));
        emailInput.setTextColor(p.fg);
        emailInput.setHintTextColor(p.faint);

        passwordRow.setBackground(ThemePalette.rounded(p.bg, p.borderStrong, stroke1, rMd));
        passwordInput.setTextColor(p.fg);
        passwordInput.setHintTextColor(p.faint);
        eyeBtn.setColorFilter(passwordVisible ? p.accent : p.faint, PorterDuff.Mode.SRC_IN);

        errorBanner.setBackground(ThemePalette.rounded(p.dangerSoft, p.danger, stroke1, rMd));
        errorBanner.setTextColor(p.danger);

        if (errorWebActionBtn != null) {
            errorWebActionBtn.setBackground(ThemePalette.rippleRounded(
                    p.accentSoft, p.accent, stroke1, rMd, p.active));
            errorWebActionBtn.setTextColor(p.accent);
        }

        submitBtnContainer.setBackground(ThemePalette.rippleRounded(
                p.primary, 0, 0, rLg, ThemePalette.withAlpha(p.primaryFg, 40)));
        submitBtnLabel.setTextColor(p.primaryFg);
        ThemePalette.tintProgress(submitSpinner, p.primaryFg);

        if (webLoginBtn != null) {
            boolean highlightWeb = publicConfig != null && !publicConfig.turnstileBypass;
            webLoginBtn.setBackground(ThemePalette.rippleRounded(
                    highlightWeb ? p.accentSoft : p.bg,
                    highlightWeb ? p.accent : p.borderStrong,
                    stroke1, rLg, p.active));
            webLoginBtn.setTextColor(highlightWeb ? p.accent : p.fg);
        }
        if (registerLink != null) {
            registerLink.setTextColor(p.muted);
        }
        if (linksSep != null) {
            linksSep.setTextColor(p.faint);
        }
        if (forgotPwdLink != null) {
            forgotPwdLink.setTextColor(p.muted);
        }

        footerHintView.setTextColor(p.faint);
    }

    private String resolveNormalizedSelectedOrigin() {
        String serverUrl = selectedUrl == null ? "" : selectedUrl.trim();
        if (serverUrl.isEmpty() || (!serverUrl.startsWith("http://") && !serverUrl.startsWith("https://"))) {
            serverUrl = ClarvyStore.DEFAULT_BASE_URL;
            selectedUrl = serverUrl;
        }
        return api.normalizeOrigin(serverUrl);
    }

    private void refreshPublicConfig() {
        final String targetOrigin = resolveNormalizedSelectedOrigin();
        api.fetchPublicConfig(targetOrigin, new ClarvyApiClient.Callback<Models.PublicConfig>() {
            @Override
            public void onSuccess(Models.PublicConfig data) {
                if (data == null || !targetOrigin.equalsIgnoreCase(resolveNormalizedSelectedOrigin())) {
                    return;
                }
                publicConfig = data;
                if (registerLink != null && linksSep != null) {
                    int regVis = data.allowRegistration ? VISIBLE : GONE;
                    registerLink.setVisibility(regVis);
                    linksSep.setVisibility(regVis);
                }
                applyTheme(palette);
            }

            @Override
            public void onError(int statusCode, String code, String message) {
                // Keep default links available if public config endpoint is unreachable
            }
        });
    }

    private void launchBrowserPkceAuth() {
        String origin = resolveNormalizedSelectedOrigin();
        String verifier = ClarvyApiClient.generatePkceVerifier();
        String challenge = ClarvyApiClient.computePkceS256(verifier);
        String state = ClarvyApiClient.generateOAuthState();
        if (challenge.isEmpty()) {
            showError("无法初始化安全登录参数，请稍后重试");
            return;
        }
        store.savePendingOAuth(state, verifier, origin);
        String authorizeUrl = api.buildBrowserAuthorizeUrl(origin, challenge, state);
        openBrowserUrl(authorizeUrl);
    }

    private void openBrowserUrl(String url) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
        } catch (Exception e) {
            Toast.makeText(getContext(), "无法打开系统浏览器", Toast.LENGTH_SHORT).show();
        }
    }

    public void setOAuthExchanging(boolean busy, String statusHint) {
        setSubmitting(busy);
        if (busy && statusHint != null && !statusHint.isEmpty()) {
            submitBtnLabel.setText(statusHint);
        }
    }

    public void showExternalError(String message) {
        showError(message);
    }

    private void handleSubmit() {
        if (submitting) {
            return;
        }
        clearError();
        String serverUrl = selectedUrl == null ? "" : selectedUrl.trim();
        if (serverUrl.isEmpty() || (!serverUrl.startsWith("http://") && !serverUrl.startsWith("https://"))) {
            serverUrl = ClarvyStore.DEFAULT_BASE_URL;
            selectedUrl = serverUrl;
        }
        final String normalizedUrl = api.normalizeOrigin(serverUrl);
        String email = emailInput.getText().toString().trim();
        String password = passwordInput.getText().toString();
        if (email.isEmpty()) {
            showError("请输入邮箱");
            return;
        }
        if (password.isEmpty()) {
            showError("请输入密码");
            return;
        }
        setSubmitting(true);
        api.loginWithPassword(normalizedUrl, email, password, new ClarvyApiClient.Callback<Models.UserProfile>() {
            @Override
            public void onSuccess(Models.UserProfile data) {
                setSubmitting(false);
                store.setBaseUrl(normalizedUrl);
                if (host != null) {
                    host.onLoginSuccess(data);
                }
            }

            @Override
            public void onError(int statusCode, String code, String message) {
                setSubmitting(false);
                String c = code != null ? code.toUpperCase(java.util.Locale.US) : "";
                String m = message != null ? message.toLowerCase(java.util.Locale.US) : "";
                boolean needsBrowserVerify = c.contains("TURNSTILE") || c.contains("CAPTCHA") || c.contains("CHALLENGE")
                        || m.contains("turnstile") || m.contains("captcha")
                        || (message != null && (message.contains("人机") || message.contains("安全验证")));
                showError(HumanCopy.friendlyError(statusCode, code, message));
                if (errorWebActionBtn != null) {
                    errorWebActionBtn.setVisibility(needsBrowserVerify ? VISIBLE : GONE);
                }
            }
        });
    }

    private void setSubmitting(boolean busy) {
        this.submitting = busy;
        submitBtnContainer.setEnabled(!busy);
        submitBtnContainer.setAlpha(busy ? 0.72f : 1.0f);
        submitSpinner.setVisibility(busy ? VISIBLE : GONE);
        if (busy) {
            submitBtnLabel.setText("正在登录...");
        } else {
            submitBtnLabel.setText(R.string.login_btn_submit);
        }
    }

    private void showError(String msg) {
        errorBanner.setText(msg);
        errorBanner.setVisibility(VISIBLE);
    }

    private void clearError() {
        errorBanner.setVisibility(GONE);
        errorBanner.setText("");
        if (errorWebActionBtn != null) {
            errorWebActionBtn.setVisibility(GONE);
        }
    }

    /**
     * Hidden developer options BottomSheet (triggered only by 5 rapid logo taps within 1.5s):
     * allows switching service presets, custom URL with connectivity test, and access-token sign-in.
     */
    private void showDeveloperBottomSheet() {
        final Context ctx = getContext();
        final Dialog dialog = new Dialog(ctx, R.style.ClarvyBottomSheetDialog);
        final int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        final float r20 = ThemePalette.dp(ctx, 20);
        final float rMd = ThemePalette.dp(ctx, 10);
        final float rLg = ThemePalette.dp(ctx, 12);
        final float rFull = ThemePalette.dp(ctx, 999);
        final int dp8 = ThemePalette.dp(ctx, 8);
        final int dp12 = ThemePalette.dp(ctx, 12);
        final int dp16 = ThemePalette.dp(ctx, 16);
        final int dp20 = ThemePalette.dp(ctx, 20);

        final FrameLayout outer = new FrameLayout(ctx);

        final LinearLayout sheet = new LinearLayout(ctx);
        sheet.setOrientation(LinearLayout.VERTICAL);
        sheet.setClickable(true);
        sheet.setPadding(dp16, dp12, dp16, dp20 + insetBottom);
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
                int effectiveBottom = Math.max(insetBottom, navBottom);
                sheet.setPadding(dp16, dp12, dp16, dp20 + effectiveBottom);
                return insets;
            }
        });

        final Runnable dismissWithAnim = new Runnable() {
            private boolean dismissing = false;

            @Override
            public void run() {
                if (dismissing) {
                    return;
                }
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

        // Handle bar
        View handle = new View(ctx);
        handle.setBackground(ThemePalette.rounded(palette.borderStrong, 0, 0, rFull));
        LinearLayout.LayoutParams hLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 36), ThemePalette.dp(ctx, 4));
        hLp.gravity = Gravity.CENTER_HORIZONTAL;
        hLp.bottomMargin = ThemePalette.dp(ctx, 14);
        sheet.addView(handle, hLp);

        ScrollView sheetScroll = new ScrollView(ctx);
        sheetScroll.setVerticalScrollBarEnabled(false);
        LinearLayout body = new LinearLayout(ctx);
        body.setOrientation(LinearLayout.VERTICAL);
        sheetScroll.addView(body, new ScrollView.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
        sheet.addView(sheetScroll, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Sheet Title
        TextView titleTv = new TextView(ctx);
        titleTv.setText("开发者选项");
        titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16.5f);
        titleTv.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        titleTv.setTextColor(palette.fg);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        titleLp.bottomMargin = dp16;
        body.addView(titleTv, titleLp);

        // Section 1: Service Environment
        TextView envLabel = new TextView(ctx);
        envLabel.setText("服务环境");
        envLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        envLabel.setTextColor(palette.faint);
        LinearLayout.LayoutParams elLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        elLp.bottomMargin = dp8;
        body.addView(envLabel, elLp);

        final boolean[] isCustomSelected = new boolean[] { !matchesAnyPreset(selectedUrl) };
        final String[] draftUrl = new String[] { selectedUrl };
        final int[] probeSeq = new int[] { 0 };

        final LinearLayout envList = new LinearLayout(ctx);
        envList.setOrientation(LinearLayout.VERTICAL);
        body.addView(envList, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        // Custom URL expandable area
        final LinearLayout customArea = new LinearLayout(ctx);
        customArea.setOrientation(LinearLayout.VERTICAL);
        customArea.setVisibility(isCustomSelected[0] ? VISIBLE : GONE);
        LinearLayout.LayoutParams caLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        caLp.topMargin = dp8;
        body.addView(customArea, caLp);

        final EditText customUrlInput = new EditText(ctx);
        customUrlInput.setHint(R.string.login_server_hint);
        customUrlInput.setSingleLine(true);
        customUrlInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        customUrlInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        customUrlInput.setTextColor(palette.fg);
        customUrlInput.setHintTextColor(palette.faint);
        customUrlInput.setPadding(dp12, ThemePalette.dp(ctx, 10), dp12, ThemePalette.dp(ctx, 10));
        customUrlInput.setBackground(ThemePalette.rounded(palette.bg, palette.borderStrong, stroke1, rMd));
        if (isCustomSelected[0]) {
            customUrlInput.setText(selectedUrl);
        }
        customArea.addView(customUrlInput, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 44)));

        LinearLayout customActionRow = new LinearLayout(ctx);
        customActionRow.setOrientation(LinearLayout.HORIZONTAL);
        customActionRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams carLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        carLp.topMargin = dp8;
        customArea.addView(customActionRow, carLp);

        final View testDot = new View(ctx);
        testDot.setVisibility(GONE);
        LinearLayout.LayoutParams tdLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 7), ThemePalette.dp(ctx, 7));
        tdLp.rightMargin = ThemePalette.dp(ctx, 6);
        customActionRow.addView(testDot, tdLp);

        final TextView testStatusTv = new TextView(ctx);
        testStatusTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        testStatusTv.setTextColor(palette.faint);
        customActionRow.addView(testStatusTv, new LinearLayout.LayoutParams(
                0, LayoutParams.WRAP_CONTENT, 1f));

        TextView testBtn = new TextView(ctx);
        testBtn.setText("测试连接");
        testBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        testBtn.setTextColor(palette.accent);
        testBtn.setPadding(dp12, ThemePalette.dp(ctx, 7), dp12, ThemePalette.dp(ctx, 7));
        testBtn.setBackground(ThemePalette.rippleRounded(
                palette.accentSoft, palette.accent, stroke1, rMd, palette.active));
        testBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                String u = customUrlInput.getText().toString().trim();
                if (u.isEmpty() || (!u.startsWith("http://") && !u.startsWith("https://"))) {
                    testDot.setVisibility(VISIBLE);
                    testDot.setBackground(ThemePalette.circle(palette.danger, 0, 0));
                    testStatusTv.setText("请输入完整服务地址");
                    testStatusTv.setTextColor(palette.danger);
                    return;
                }
                final int seq = ++probeSeq[0];
                testDot.setVisibility(VISIBLE);
                testDot.setBackground(ThemePalette.circle(palette.warning, 0, 0));
                testStatusTv.setText("检测中…");
                testStatusTv.setTextColor(palette.faint);
                api.checkHealth(u, new ClarvyApiClient.Callback<Models.HealthResult>() {
                    @Override
                    public void onSuccess(Models.HealthResult data) {
                        if (seq != probeSeq[0]) return;
                        if (data != null && data.ok) {
                            testDot.setBackground(ThemePalette.circle(palette.success, 0, 0));
                            testStatusTv.setText("服务可用");
                            testStatusTv.setTextColor(palette.success);
                        } else {
                            testDot.setBackground(ThemePalette.circle(palette.danger, 0, 0));
                            testStatusTv.setText("暂不可用");
                            testStatusTv.setTextColor(palette.danger);
                        }
                    }

                    @Override
                    public void onError(int statusCode, String code, String message) {
                        if (seq != probeSeq[0]) return;
                        testDot.setBackground(ThemePalette.circle(palette.danger, 0, 0));
                        testStatusTv.setText("暂不可用");
                        testStatusTv.setTextColor(palette.danger);
                    }
                });
            }
        });
        LinearLayout.LayoutParams tbLp = new LinearLayout.LayoutParams(
                LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        tbLp.rightMargin = dp8;
        customActionRow.addView(testBtn, tbLp);

        TextView applyCustomBtn = new TextView(ctx);
        applyCustomBtn.setText("使用地址");
        applyCustomBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        applyCustomBtn.setTextColor(palette.primaryFg);
        applyCustomBtn.setPadding(dp12, ThemePalette.dp(ctx, 7), dp12, ThemePalette.dp(ctx, 7));
        applyCustomBtn.setBackground(ThemePalette.rippleRounded(
                palette.primary, 0, 0, rMd, ThemePalette.withAlpha(palette.primaryFg, 40)));
        applyCustomBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                String u = customUrlInput.getText().toString().trim();
                if (u.isEmpty() || (!u.startsWith("http://") && !u.startsWith("https://"))) {
                    testDot.setVisibility(VISIBLE);
                    testDot.setBackground(ThemePalette.circle(palette.danger, 0, 0));
                    testStatusTv.setText("请输入以 http:// 或 https:// 开头的地址");
                    testStatusTv.setTextColor(palette.danger);
                    return;
                }
                draftUrl[0] = api.normalizeOrigin(u);
                selectedUrl = draftUrl[0];
                store.setBaseUrl(selectedUrl);
                Toast.makeText(ctx, "已切换为自定义服务", Toast.LENGTH_SHORT).show();
                dismissWithAnim.run();
            }
        });
        customActionRow.addView(applyCustomBtn);

        final Runnable[] renderEnvRowsRef = new Runnable[1];
        renderEnvRowsRef[0] = new Runnable() {
            @Override
            public void run() {
                envList.removeAllViews();
                String normDraft = api.normalizeOrigin(draftUrl[0]);
                for (int i = 0; i < presets.size(); i++) {
                    final Models.ServerPreset p = presets.get(i);
                    boolean active = !isCustomSelected[0]
                            && api.normalizeOrigin(p.baseUrl).equalsIgnoreCase(normDraft);
                    String label = HumanCopy.serverDisplayName(p.baseUrl);
                    LinearLayout row = buildSheetChoiceRow(ctx, label, active, stroke1, rMd);
                    row.setOnClickListener(new OnClickListener() {
                        @Override
                        public void onClick(View v) {
                            ThemePalette.hapticLight(v);
                            isCustomSelected[0] = false;
                            draftUrl[0] = api.normalizeOrigin(p.baseUrl);
                            selectedUrl = draftUrl[0];
                            store.setBaseUrl(selectedUrl);
                            customArea.setVisibility(GONE);
                            renderEnvRowsRef[0].run();
                        }
                    });
                    envList.addView(row);
                }

                LinearLayout customRow = buildSheetChoiceRow(ctx, "自定义地址", isCustomSelected[0], stroke1, rMd);
                customRow.setOnClickListener(new OnClickListener() {
                    @Override
                    public void onClick(View v) {
                        ThemePalette.hapticLight(v);
                        isCustomSelected[0] = true;
                        customArea.setVisibility(VISIBLE);
                        renderEnvRowsRef[0].run();
                        customUrlInput.requestFocus();
                    }
                });
                envList.addView(customRow);
            }
        };
        renderEnvRowsRef[0].run();

        // Divider between Service and More Ways
        View divider = new View(ctx);
        divider.setBackgroundColor(palette.border);
        LinearLayout.LayoutParams divLp = new LinearLayout.LayoutParams(LayoutParams.MATCH_PARENT, stroke1);
        divLp.topMargin = dp16;
        divLp.bottomMargin = dp12;
        body.addView(divider, divLp);

        // Section 2: Collapsible Access Token Login (collapsed by default)
        final boolean[] tokenExpanded = new boolean[] { false };
        LinearLayout tokenToggleRow = new LinearLayout(ctx);
        tokenToggleRow.setOrientation(LinearLayout.HORIZONTAL);
        tokenToggleRow.setGravity(Gravity.CENTER_VERTICAL);
        tokenToggleRow.setPadding(dp12, ThemePalette.dp(ctx, 11), dp12, ThemePalette.dp(ctx, 11));
        tokenToggleRow.setBackground(ThemePalette.rippleRounded(
                palette.bg, palette.border, stroke1, rMd, palette.active));
        body.addView(tokenToggleRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        TextView tokenToggleLabel = new TextView(ctx);
        tokenToggleLabel.setText(R.string.login_tab_token);
        tokenToggleLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        tokenToggleLabel.setTextColor(palette.fg);
        tokenToggleRow.addView(tokenToggleLabel, new LinearLayout.LayoutParams(
                0, LayoutParams.WRAP_CONTENT, 1f));

        final ImageView tokenChev = new ImageView(ctx);
        tokenChev.setImageResource(R.drawable.ic_chevron_right);
        tokenChev.setColorFilter(palette.faint, PorterDuff.Mode.SRC_IN);
        tokenToggleRow.addView(tokenChev, new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 16)));

        final LinearLayout tokenSection = new LinearLayout(ctx);
        tokenSection.setOrientation(LinearLayout.VERTICAL);
        tokenSection.setVisibility(GONE);
        LinearLayout.LayoutParams tsLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        tsLp.topMargin = dp12;
        body.addView(tokenSection, tsLp);

        LinearLayout tokenInputBox = new LinearLayout(ctx);
        tokenInputBox.setOrientation(LinearLayout.VERTICAL);
        tokenInputBox.setPadding(dp12, dp8, dp12, dp8);
        tokenInputBox.setBackground(ThemePalette.rounded(palette.bg, palette.borderStrong, stroke1, rMd));
        tokenSection.addView(tokenInputBox, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        final EditText sheetTokenInput = new EditText(ctx);
        sheetTokenInput.setHint(R.string.login_token_hint);
        sheetTokenInput.setBackground(null);
        sheetTokenInput.setMinLines(3);
        sheetTokenInput.setMaxLines(5);
        sheetTokenInput.setGravity(Gravity.TOP | Gravity.START);
        sheetTokenInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        sheetTokenInput.setTypeface(Typeface.MONOSPACE);
        sheetTokenInput.setTextColor(palette.fg);
        sheetTokenInput.setHintTextColor(palette.faint);
        tokenInputBox.addView(sheetTokenInput, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        LinearLayout pasteRow = new LinearLayout(ctx);
        pasteRow.setOrientation(LinearLayout.HORIZONTAL);
        pasteRow.setGravity(Gravity.END);
        tokenInputBox.addView(pasteRow, new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));

        TextView pasteBtn = new TextView(ctx);
        pasteBtn.setText("从剪贴板粘贴");
        pasteBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        pasteBtn.setTextColor(palette.accent);
        pasteBtn.setPadding(dp8, ThemePalette.dp(ctx, 5), dp8, ThemePalette.dp(ctx, 5));
        pasteBtn.setBackground(ThemePalette.rippleRounded(0x00000000, 0, 0, ThemePalette.dp(ctx, 6), palette.active));
        pasteBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                pasteIntoInput(sheetTokenInput);
            }
        });
        pasteRow.addView(pasteBtn);

        TextView tokenNote = new TextView(ctx);
        tokenNote.setText(R.string.login_token_note);
        tokenNote.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        tokenNote.setTextColor(palette.faint);
        LinearLayout.LayoutParams tnLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        tnLp.topMargin = dp8;
        tokenSection.addView(tokenNote, tnLp);

        final TextView tokenErrTv = new TextView(ctx);
        tokenErrTv.setVisibility(GONE);
        tokenErrTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        tokenErrTv.setTextColor(palette.danger);
        tokenErrTv.setPadding(dp12, dp8, dp12, dp8);
        tokenErrTv.setBackground(ThemePalette.rounded(palette.dangerSoft, palette.danger, stroke1, rMd));
        LinearLayout.LayoutParams teLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        teLp.topMargin = dp8;
        tokenSection.addView(tokenErrTv, teLp);

        final FrameLayout tokenSubmitBtn = new FrameLayout(ctx);
        tokenSubmitBtn.setClickable(true);
        tokenSubmitBtn.setBackground(ThemePalette.rippleRounded(
                palette.primary, 0, 0, rLg, ThemePalette.withAlpha(palette.primaryFg, 40)));
        LinearLayout.LayoutParams tsbLp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, ThemePalette.dp(ctx, 44));
        tsbLp.topMargin = dp12;
        tokenSection.addView(tokenSubmitBtn, tsbLp);

        LinearLayout tokenBtnInner = new LinearLayout(ctx);
        tokenBtnInner.setOrientation(LinearLayout.HORIZONTAL);
        tokenBtnInner.setGravity(Gravity.CENTER);
        tokenSubmitBtn.addView(tokenBtnInner, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        final ProgressBar tokenSpinner = new ProgressBar(ctx, null, android.R.attr.progressBarStyleSmall);
        ThemePalette.tintProgress(tokenSpinner, palette.primaryFg);
        tokenSpinner.setVisibility(GONE);
        LinearLayout.LayoutParams tspLp = new LinearLayout.LayoutParams(
                ThemePalette.dp(ctx, 16), ThemePalette.dp(ctx, 16));
        tspLp.rightMargin = dp8;
        tokenBtnInner.addView(tokenSpinner, tspLp);

        final TextView tokenSubmitLabel = new TextView(ctx);
        tokenSubmitLabel.setText(R.string.login_btn_token);
        tokenSubmitLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        tokenSubmitLabel.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        tokenSubmitLabel.setTextColor(palette.primaryFg);
        tokenBtnInner.addView(tokenSubmitLabel);

        final boolean[] tokenBusy = new boolean[] { false };
        tokenSubmitBtn.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                if (tokenBusy[0]) return;
                ThemePalette.hapticConfirm(v);
                tokenErrTv.setVisibility(GONE);

                String targetUrl = isCustomSelected[0]
                        ? customUrlInput.getText().toString().trim()
                        : draftUrl[0];
                if (targetUrl.isEmpty() || (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://"))) {
                    tokenErrTv.setText("请先选择或输入有效的服务地址");
                    tokenErrTv.setVisibility(VISIBLE);
                    return;
                }
                String token = sheetTokenInput.getText().toString().trim();
                if (token.isEmpty()) {
                    tokenErrTv.setText("请粘贴有效的访问令牌");
                    tokenErrTv.setVisibility(VISIBLE);
                    return;
                }
                final String normUrl = api.normalizeOrigin(targetUrl);
                tokenBusy[0] = true;
                tokenSubmitBtn.setEnabled(false);
                tokenSubmitBtn.setAlpha(0.72f);
                tokenSpinner.setVisibility(VISIBLE);
                tokenSubmitLabel.setText("正在验证...");

                api.loginWithToken(normUrl, token, new ClarvyApiClient.Callback<Models.UserProfile>() {
                    @Override
                    public void onSuccess(Models.UserProfile data) {
                        tokenBusy[0] = false;
                        selectedUrl = normUrl;
                        store.setBaseUrl(normUrl);
                        if (dialog.isShowing()) {
                            dialog.dismiss();
                        }
                        if (host != null) {
                            host.onLoginSuccess(data);
                        }
                    }

                    @Override
                    public void onError(int statusCode, String code, String message) {
                        tokenBusy[0] = false;
                        tokenSubmitBtn.setEnabled(true);
                        tokenSubmitBtn.setAlpha(1.0f);
                        tokenSpinner.setVisibility(GONE);
                        tokenSubmitLabel.setText(R.string.login_btn_token);
                        tokenErrTv.setText(HumanCopy.friendlyError(statusCode, code, message));
                        tokenErrTv.setVisibility(VISIBLE);
                    }
                });
            }
        });

        tokenToggleRow.setOnClickListener(new OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                tokenExpanded[0] = !tokenExpanded[0];
                tokenSection.setVisibility(tokenExpanded[0] ? VISIBLE : GONE);
                tokenChev.setImageResource(tokenExpanded[0] ? R.drawable.ic_chevron_down : R.drawable.ic_chevron_right);
            }
        });

        dialog.setContentView(outer);
        Window w = dialog.getWindow();
        if (w != null) {
            w.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
            w.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        }
        dialog.show();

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

    private LinearLayout buildSheetChoiceRow(Context ctx, String label, boolean active, int stroke1, float radius) {
        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setMinimumHeight(ThemePalette.dp(ctx, 44));
        row.setPadding(ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10),
                ThemePalette.dp(ctx, 12), ThemePalette.dp(ctx, 10));
        row.setBackground(ThemePalette.rippleRounded(
                active ? palette.accentSoft : palette.bg,
                active ? palette.accent : palette.border,
                stroke1, radius, palette.active));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        lp.bottomMargin = ThemePalette.dp(ctx, 8);
        row.setLayoutParams(lp);

        TextView tv = new TextView(ctx);
        tv.setText(label);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        tv.setTextColor(active ? palette.accent : palette.fg);
        tv.setTypeface(Typeface.create("sans-serif-medium", active ? Typeface.BOLD : Typeface.NORMAL));
        row.addView(tv, new LinearLayout.LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f));

        if (active) {
            ImageView check = new ImageView(ctx);
            check.setImageResource(R.drawable.ic_check);
            check.setColorFilter(palette.accent, PorterDuff.Mode.SRC_IN);
            row.addView(check, new LinearLayout.LayoutParams(
                    ThemePalette.dp(ctx, 17), ThemePalette.dp(ctx, 17)));
        }
        return row;
    }

    private void pasteIntoInput(EditText target) {
        ClipboardManager cm = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null && cm.hasPrimaryClip()) {
            ClipData clip = cm.getPrimaryClip();
            if (clip != null && clip.getItemCount() > 0) {
                CharSequence cs = clip.getItemAt(0).coerceToText(getContext());
                if (cs != null && cs.length() > 0) {
                    target.setText(cs.toString().trim());
                    target.setSelection(target.getText().length());
                    Toast.makeText(getContext(), "已粘贴访问令牌", Toast.LENGTH_SHORT).show();
                    return;
                }
            }
        }
        Toast.makeText(getContext(), "剪贴板为空", Toast.LENGTH_SHORT).show();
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
}
