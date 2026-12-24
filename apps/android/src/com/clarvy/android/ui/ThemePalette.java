package com.clarvy.android.ui;

import android.app.Activity;
import android.content.Context;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.Window;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.animation.Interpolator;
import android.view.animation.PathInterpolator;
import android.widget.ProgressBar;
import android.widget.TextView;

/**
 * Clarvy (从简) visual design tokens, drawable helpers, haptics, and Edge-to-Edge system bar controller.
 * Strictly aligned with docs/design-system.md and docs/polish-plan-android.md.
 * Pure Android API 24-35 platform classes, Java 8 compatible.
 */
public final class ThemePalette {

    public static final Interpolator FAST_OUT_SLOW_IN = new PathInterpolator(0.22f, 1f, 0.36f, 1f);

    public static final Typeface FONT_SANS_REGULAR = Typeface.create("sans-serif", Typeface.NORMAL);
    public static final Typeface FONT_SANS_MEDIUM = Typeface.create("sans-serif-medium", Typeface.NORMAL);
    public static final Typeface FONT_SANS_BOLD = Typeface.create("sans-serif-medium", Typeface.BOLD);
    public static final Typeface FONT_MONO_REGULAR = Typeface.create(Typeface.MONOSPACE, Typeface.NORMAL);
    public static final Typeface FONT_MONO_MEDIUM = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD);

    private static volatile boolean hapticEnabled = true;

    public final boolean dark;

    // Required contract fields (§1.6)
    public final int bg;
    public final int surface;
    public final int elevated;
    public final int sidebar;
    public final int sidebarActive;
    public final int bubble;
    public final int code;
    public final int border;
    public final int borderStrong;
    public final int fg;
    public final int muted;
    public final int faint;
    public final int primary;
    public final int primaryFg;
    public final int accent;
    public final int accentSoft;
    public final int brand;
    public final int success;
    public final int successSoft;
    public final int warning;
    public final int warningSoft;
    public final int danger;
    public final int dangerSoft;

    // Additional tokens from web-react styles.css & V2 SSoT
    public final int skeleton;
    public final int hover;
    public final int active;
    public final int borderControl;
    public final int accentStrong;
    public final int accentFg;

    // V2 Web-Parity tokens (.oc-code-shell-header, .oc-composer-tray, .oc-surface-glass, .oc-sb-seg, Solar icons)
    public final int codeHeader;
    public final int composerTray;
    public final int glassBg;
    public final int glassBorder;
    public final int segBg;
    public final int railLine;
    public final int handoffBorder;
    public final int warningBannerBg;
    public final int warningBannerBorder;
    public final int solarNewChat;
    public final int solarLibrary;
    public final int solarTasks;
    public final int solarExplore;
    public final int solarSkills;
    public final int solarSites;

    private static final ThemePalette LIGHT = new ThemePalette(false);
    private static final ThemePalette DARK = new ThemePalette(true);

    private ThemePalette(boolean dark) {
        this.dark = dark;
        if (!dark) {
            this.bg = 0xFFF8F8F7;
            this.surface = 0xFFFFFFFF;
            this.elevated = 0xFFFFFFFF;
            this.sidebar = 0xFFF0F0F0;
            this.sidebarActive = 0xFFE6E6E4;
            this.bubble = 0xFFFFFFFF;
            this.code = 0xFFF4F4F2;
            this.skeleton = 0xFFE6E6E4;
            this.hover = 0x0A1A1A1A;
            this.active = 0x141A1A1A;
            this.border = 0x12000000;
            this.borderStrong = 0x20000000;
            this.borderControl = 0xFF82827F;
            this.fg = 0xFF1A1A1A;
            this.muted = 0xFF3D3D3C;
            this.faint = 0xFF595957;
            this.primary = 0xFF1A1A1A;
            this.primaryFg = 0xFFFFFFFF;
            this.accent = 0xFF0B66C3;
            this.accentStrong = 0xFF0853A1;
            this.accentSoft = 0x120B66C3;
            this.accentFg = 0xFFFFFFFF;
            this.brand = 0xFF2C84EC;
            this.success = 0xFF146F43;
            this.successSoft = 0x14146F43;
            this.warning = 0xFF8A520C;
            this.warningSoft = 0x148A520C;
            this.danger = 0xFFC22933;
            this.dangerSoft = 0x12C22933;

            this.codeHeader = 0xFFECECE9;
            this.composerTray = 0xFFF2F2F0;
            this.glassBg = 0xE2FFFFFF;
            this.glassBorder = 0x16000000;
            this.segBg = 0x0E1A1A1A;
            this.railLine = 0x1C000000;
            this.handoffBorder = 0x590B66C3;
            this.warningBannerBg = 0xFFFBF5EC;
            this.warningBannerBorder = 0x388A520C;
            this.solarNewChat = 0xFF2F9E44;
            this.solarLibrary = 0xFF4263EB;
            this.solarTasks = 0xFF0CA678;
            this.solarExplore = 0xFF7950F2;
            this.solarSkills = 0xFFE67700;
            this.solarSites = 0xFF1C7ED6;
        } else {
            this.bg = 0xFF161618;
            this.surface = 0xFF1E1E21;
            this.elevated = 0xFF28282C;
            this.sidebar = 0xFF111112;
            this.sidebarActive = 0x14FFFFFF;
            this.bubble = 0xFF242428;
            this.code = 0xFF121214;
            this.skeleton = 0xFF2E2E34;
            this.hover = 0x0FF5F5F4;
            this.active = 0x1AF5F5F4;
            this.border = 0x16FFFFFF;
            this.borderStrong = 0x26FFFFFF;
            this.borderControl = 0xFF80807D;
            this.fg = 0xFFF5F5F4;
            this.muted = 0xFFC6C6C4;
            this.faint = 0xFF929290;
            this.primary = 0xFFF5F5F4;
            this.primaryFg = 0xFF111112;
            this.accent = 0xFF66B0FF;
            this.accentStrong = 0xFF84C1FF;
            this.accentSoft = 0x1A66B0FF;
            this.accentFg = 0xFF111112;
            this.brand = 0xFF2C84EC;
            this.success = 0xFF45C485;
            this.successSoft = 0x1C45C485;
            this.warning = 0xFFE5A742;
            this.warningSoft = 0x1CE5A742;
            this.danger = 0xFFF4787F;
            this.dangerSoft = 0x16F4787F;

            this.codeHeader = 0xFF1A1A1D;
            this.composerTray = 0xFF1A1A1D;
            this.glassBg = 0xDB28282C;
            this.glassBorder = 0x22FFFFFF;
            this.segBg = 0x12F5F5F4;
            this.railLine = 0x1EFFFFFF;
            this.handoffBorder = 0x6266B0FF;
            this.warningBannerBg = 0xFF272118;
            this.warningBannerBorder = 0x45E5A742;
            this.solarNewChat = 0xFF51CF66;
            this.solarLibrary = 0xFF748FFC;
            this.solarTasks = 0xFF38D9A9;
            this.solarExplore = 0xFF9775FA;
            this.solarSkills = 0xFFFFA94D;
            this.solarSites = 0xFF4DABF7;
        }
    }

    public static final int WIDE_VIEWPORT_BREAKPOINT_DP = 600;
    public static final int MAX_READING_COLUMN_DP = 768;

    /**
     * Computes golden reading column width in pixels (V2-UI-4):
     * When viewport width >= 600dp (foldable unfolded / tablet / wide landscape),
     * centers content within maxWidth = 768dp (strictly matching web-react max-w-3xl).
     * Narrow phones (< 600dp) use full viewport width.
     */
    public static int computeReadingColumnWidthPx(int viewportWidthPx, float density) {
        return com.clarvy.android.model.HumanCopy.computeReadingColumnWidthPx(viewportWidthPx, density);
    }

    public static void setHapticEnabled(boolean enabled) {
        hapticEnabled = enabled;
    }

    public static boolean isHapticEnabled() {
        return hapticEnabled;
    }

    public static void hapticLight(View v) {
        if (!hapticEnabled || v == null) {
            return;
        }
        int feedback = Build.VERSION.SDK_INT >= 21
                ? HapticFeedbackConstants.CLOCK_TICK
                : HapticFeedbackConstants.KEYBOARD_TAP;
        v.performHapticFeedback(feedback, HapticFeedbackConstants.FLAG_IGNORE_VIEW_SETTING);
    }

    public static void hapticConfirm(View v) {
        if (!hapticEnabled || v == null) {
            return;
        }
        int feedback = Build.VERSION.SDK_INT >= 30
                ? Api30Helper.confirmConstant()
                : HapticFeedbackConstants.VIRTUAL_KEY;
        v.performHapticFeedback(feedback, HapticFeedbackConstants.FLAG_IGNORE_VIEW_SETTING);
    }

    public static ThemePalette resolve(Context ctx, String themeMode) {
        if ("dark".equals(themeMode)) {
            return DARK;
        }
        if ("light".equals(themeMode)) {
            return LIGHT;
        }
        if (ctx != null && ctx.getResources() != null) {
            int uiMode = ctx.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
            if (uiMode == Configuration.UI_MODE_NIGHT_YES) {
                return DARK;
            }
        }
        return LIGHT;
    }

    public static int dp(Context ctx, float dp) {
        if (ctx == null || ctx.getResources() == null) {
            return Math.round(dp * 2.5f);
        }
        return Math.round(dp * ctx.getResources().getDisplayMetrics().density);
    }

    public static GradientDrawable rounded(int fillColor, int strokeColor, int strokePx, float radiusPx) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setColor(fillColor);
        d.setCornerRadius(radiusPx);
        if (strokePx > 0 && strokeColor != 0) {
            d.setStroke(strokePx, strokeColor);
        }
        return d;
    }

    public static GradientDrawable roundedRadii(int fillColor, int strokeColor, int strokePx, float[] radii) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setColor(fillColor);
        d.setCornerRadii(radii);
        if (strokePx > 0 && strokeColor != 0) {
            d.setStroke(strokePx, strokeColor);
        }
        return d;
    }

    public static GradientDrawable circle(int fillColor, int strokeColor, int strokePx) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.OVAL);
        d.setColor(fillColor);
        if (strokePx > 0 && strokeColor != 0) {
            d.setStroke(strokePx, strokeColor);
        }
        return d;
    }

    public static Drawable rippleRounded(int fillColor, int strokeColor, int strokePx, float radiusPx, int rippleColor) {
        GradientDrawable content = rounded(fillColor, strokeColor, strokePx, radiusPx);
        GradientDrawable mask = rounded(0xFFFFFFFF, 0, 0, radiusPx);
        int effectiveRipple = rippleColor != 0 ? rippleColor : 0x1A000000;
        return new RippleDrawable(ColorStateList.valueOf(effectiveRipple), content, mask);
    }

    public static int withAlpha(int color, int alpha) {
        int clamped = Math.max(0, Math.min(255, alpha));
        return Color.argb(clamped, Color.red(color), Color.green(color), Color.blue(color));
    }

    public static void applyTnum(TextView tv) {
        if (tv != null && Build.VERSION.SDK_INT >= 21) {
            tv.setFontFeatureSettings("tnum");
        }
    }

    public static void tintProgress(ProgressBar pb, int color) {
        if (pb != null && Build.VERSION.SDK_INT >= 21) {
            pb.setIndeterminateTintList(ColorStateList.valueOf(color));
        }
    }

    /**
     * Full API 24-35 Edge-to-Edge system bar configuration with automatic light/dark icon tinting.
     * All API 29/30+ calls are strictly guarded and isolated for API 24-29 safety.
     */
    @SuppressWarnings("deprecation")
    public static void applySystemBars(Activity activity, ThemePalette palette) {
        if (activity == null || palette == null) {
            return;
        }
        Window window = activity.getWindow();
        if (window == null) {
            return;
        }
        if (Build.VERSION.SDK_INT >= 21) {
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS
                    | WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION);
            window.setStatusBarColor(Color.TRANSPARENT);
            window.setNavigationBarColor(Color.TRANSPARENT);
        }
        if (Build.VERSION.SDK_INT >= 29) {
            Api29Helper.disableBarContrast(window);
        }
        if (Build.VERSION.SDK_INT >= 30) {
            Api30Helper.applyEdgeToEdge(window, palette.dark);
            return;
        }
        View decor = window.getDecorView();
        if (decor != null && Build.VERSION.SDK_INT >= 23) {
            int flags = decor.getSystemUiVisibility();
            flags |= View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
            if (!palette.dark) {
                flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            } else {
                flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            }
            if (Build.VERSION.SDK_INT >= 26) {
                if (!palette.dark) {
                    flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                } else {
                    flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                }
            }
            decor.setSystemUiVisibility(flags);
        }
    }

    private static final class Api29Helper {
        static void disableBarContrast(Window window) {
            window.setNavigationBarContrastEnforced(false);
            window.setStatusBarContrastEnforced(false);
        }
    }

    private static final class Api30Helper {
        static int confirmConstant() {
            return HapticFeedbackConstants.CONFIRM;
        }

        static void applyEdgeToEdge(Window window, boolean dark) {
            window.setDecorFitsSystemWindows(false);
            WindowInsetsController controller = window.getInsetsController();
            if (controller != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(dark ? 0 : mask, mask);
            }
        }
    }
}
