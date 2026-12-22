package com.clarvy.android.ui;

import android.app.Dialog;
import android.content.Context;
import android.graphics.Typeface;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.clarvy.android.R;

/**
 * Refined ThemePalette-aware rounded modal dialogs replacing legacy Android AlertDialog.
 */
public final class ClarvyDialogs {

    public interface OnTextSubmit {
        void onSubmit(String text);
    }

    private ClarvyDialogs() {
    }

    public static void showConfirm(final Context ctx,
                                   final ThemePalette palette,
                                   String title,
                                   String message,
                                   String cancelLabel,
                                   String confirmLabel,
                                   boolean destructive,
                                   final Runnable onConfirm) {
        final Dialog dialog = new Dialog(ctx, R.style.ClarvyBottomSheetDialog);
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float r18 = ThemePalette.dp(ctx, 18);
        float r11 = ThemePalette.dp(ctx, 11);
        int dp20 = ThemePalette.dp(ctx, 20);
        int dp18 = ThemePalette.dp(ctx, 18);

        FrameLayout outer = new FrameLayout(ctx);
        outer.setPadding(dp20, dp20, dp20, dp20);
        outer.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
            }
        });

        final LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setClickable(true);
        card.setPadding(dp20, dp20, dp20, dp18);
        card.setBackground(ThemePalette.rounded(palette.elevated, palette.border, stroke1, r18));
        FrameLayout.LayoutParams cLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        cLp.gravity = Gravity.CENTER;
        outer.addView(card, cLp);

        if (title != null && !title.trim().isEmpty()) {
            TextView titleTv = new TextView(ctx);
            titleTv.setText(title.trim());
            titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16.5f);
            titleTv.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
            titleTv.setTextColor(palette.fg);
            card.addView(titleTv);
        }

        if (message != null && !message.trim().isEmpty()) {
            TextView msgTv = new TextView(ctx);
            msgTv.setText(message.trim());
            msgTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
            msgTv.setTextColor(palette.muted);
            msgTv.setLineSpacing(0f, 1.48f);
            LinearLayout.LayoutParams mLp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
            mLp.topMargin = ThemePalette.dp(ctx, 8);
            card.addView(msgTv, mLp);
        }

        LinearLayout btnRow = new LinearLayout(ctx);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams brLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        brLp.topMargin = ThemePalette.dp(ctx, 20);
        card.addView(btnRow, brLp);

        TextView cancelBtn = new TextView(ctx);
        cancelBtn.setText(cancelLabel != null ? cancelLabel : "取消");
        cancelBtn.setGravity(Gravity.CENTER);
        cancelBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        cancelBtn.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        cancelBtn.setTextColor(palette.fg);
        cancelBtn.setBackground(ThemePalette.rippleRounded(
                palette.surface, palette.borderStrong, stroke1, r11, palette.active));
        cancelBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                dialog.dismiss();
            }
        });
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 42), 1f);
        clp.rightMargin = ThemePalette.dp(ctx, 10);
        btnRow.addView(cancelBtn, clp);

        TextView okBtn = new TextView(ctx);
        okBtn.setText(confirmLabel != null ? confirmLabel : "确定");
        okBtn.setGravity(Gravity.CENTER);
        okBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        okBtn.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        int fillColor = destructive ? palette.danger : palette.primary;
        int textColor = destructive ? 0xFFFFFFFF : palette.primaryFg;
        okBtn.setTextColor(textColor);
        okBtn.setBackground(ThemePalette.rippleRounded(
                fillColor, 0, 0, r11, ThemePalette.withAlpha(textColor, 48)));
        okBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                dialog.dismiss();
                if (onConfirm != null) {
                    onConfirm.run();
                }
            }
        });
        btnRow.addView(okBtn, new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 42), 1f));

        showAnimatedCardDialog(dialog, outer, card);
    }

    public static void showTextInput(final Context ctx,
                                     final ThemePalette palette,
                                     String title,
                                     String hint,
                                     String initialValue,
                                     String confirmLabel,
                                     final OnTextSubmit onSubmit) {
        final Dialog dialog = new Dialog(ctx, R.style.ClarvyBottomSheetDialog);
        int stroke1 = Math.max(1, ThemePalette.dp(ctx, 1));
        float r18 = ThemePalette.dp(ctx, 18);
        float r11 = ThemePalette.dp(ctx, 11);
        int dp20 = ThemePalette.dp(ctx, 20);
        int dp18 = ThemePalette.dp(ctx, 18);
        int dp12 = ThemePalette.dp(ctx, 12);

        FrameLayout outer = new FrameLayout(ctx);
        outer.setPadding(dp20, dp20, dp20, dp20);
        outer.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
            }
        });

        final LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setClickable(true);
        card.setPadding(dp20, dp20, dp20, dp18);
        card.setBackground(ThemePalette.rounded(palette.elevated, palette.border, stroke1, r18));
        FrameLayout.LayoutParams cLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        cLp.gravity = Gravity.CENTER;
        outer.addView(card, cLp);

        if (title != null && !title.trim().isEmpty()) {
            TextView titleTv = new TextView(ctx);
            titleTv.setText(title.trim());
            titleTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16.5f);
            titleTv.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
            titleTv.setTextColor(palette.fg);
            card.addView(titleTv);
        }

        final EditText input = new EditText(ctx);
        input.setSingleLine(true);
        input.setHint(hint != null ? hint : "");
        input.setText(initialValue != null ? initialValue : "");
        input.setSelection(input.getText().length());
        input.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f);
        input.setTextColor(palette.fg);
        input.setHintTextColor(palette.faint);
        input.setPadding(dp12, ThemePalette.dp(ctx, 11), dp12, ThemePalette.dp(ctx, 11));
        input.setBackground(ThemePalette.rounded(palette.bg, palette.borderStrong, stroke1, r11));
        LinearLayout.LayoutParams inLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        inLp.topMargin = ThemePalette.dp(ctx, 14);
        card.addView(input, inLp);

        LinearLayout btnRow = new LinearLayout(ctx);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams brLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        brLp.topMargin = ThemePalette.dp(ctx, 18);
        card.addView(btnRow, brLp);

        TextView cancelBtn = new TextView(ctx);
        cancelBtn.setText("取消");
        cancelBtn.setGravity(Gravity.CENTER);
        cancelBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        cancelBtn.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        cancelBtn.setTextColor(palette.fg);
        cancelBtn.setBackground(ThemePalette.rippleRounded(
                palette.surface, palette.borderStrong, stroke1, r11, palette.active));
        cancelBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticLight(v);
                dialog.dismiss();
            }
        });
        LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 42), 1f);
        clp.rightMargin = ThemePalette.dp(ctx, 10);
        btnRow.addView(cancelBtn, clp);

        TextView okBtn = new TextView(ctx);
        okBtn.setText(confirmLabel != null ? confirmLabel : "确定");
        okBtn.setGravity(Gravity.CENTER);
        okBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        okBtn.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        okBtn.setTextColor(palette.primaryFg);
        okBtn.setBackground(ThemePalette.rippleRounded(
                palette.primary, 0, 0, r11, ThemePalette.withAlpha(palette.primaryFg, 48)));
        okBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                ThemePalette.hapticConfirm(v);
                String val = input.getText().toString().trim();
                dialog.dismiss();
                if (onSubmit != null) {
                    onSubmit.onSubmit(val);
                }
            }
        });
        btnRow.addView(okBtn, new LinearLayout.LayoutParams(0, ThemePalette.dp(ctx, 42), 1f));

        showAnimatedCardDialog(dialog, outer, card);
        input.postDelayed(new Runnable() {
            @Override
            public void run() {
                try {
                    input.requestFocus();
                    InputMethodManager imm = (InputMethodManager) ctx.getSystemService(Context.INPUT_METHOD_SERVICE);
                    if (imm != null) {
                        imm.showSoftInput(input, InputMethodManager.SHOW_IMPLICIT);
                    }
                } catch (Exception ignored) {
                }
            }
        }, 120L);
    }

    private static void showAnimatedCardDialog(Dialog dialog, FrameLayout outer, final View card) {
        dialog.setContentView(outer);
        Window w = dialog.getWindow();
        if (w != null) {
            w.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
            w.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        }
        dialog.show();
        card.setAlpha(0f);
        card.setScaleX(0.95f);
        card.setScaleY(0.95f);
        card.animate()
                .alpha(1f)
                .scaleX(1f)
                .scaleY(1f)
                .setDuration(180)
                .setInterpolator(ThemePalette.FAST_OUT_SLOW_IN)
                .start();
    }
}
