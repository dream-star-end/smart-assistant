package com.clarvy.android.ui;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Matrix;
import android.graphics.PointF;
import android.graphics.RectF;
import android.graphics.drawable.Drawable;
import android.view.GestureDetector;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.widget.ImageView;

/**
 * Pure Android Platform API 24+ pinch-to-zoom, pan, and double-tap zoom ImageView
 * with zero third-party dependencies.
 */
public final class ZoomableImageView extends ImageView {

    public interface OnSingleTapListener {
        void onSingleTap();
    }

    public interface OnZoomChangedListener {
        void onZoomChanged(float zoom);
    }

    private static final float MIN_SCALE = 1.0f;
    private static final float DOUBLE_TAP_SCALE = 2.5f;
    private static final float MAX_SCALE = 4.5f;

    private final Matrix drawMatrix = new Matrix();
    private final float[] matrixVals = new float[9];
    private final PointF lastTouch = new PointF();

    private final ScaleGestureDetector scaleDetector;
    private final GestureDetector gestureDetector;

    private float baseScale = 1.0f;
    private float currentZoom = 1.0f;
    private boolean dragging = false;
    private boolean initialized = false;
    private OnSingleTapListener singleTapListener;
    private OnZoomChangedListener zoomChangedListener;

    public ZoomableImageView(Context context) {
        super(context);
        super.setScaleType(ScaleType.MATRIX);

        scaleDetector = new ScaleGestureDetector(context, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
            @Override
            public boolean onScale(ScaleGestureDetector detector) {
                float factor = detector.getScaleFactor();
                if (Float.isNaN(factor) || Float.isInfinite(factor) || factor <= 0f) {
                    return false;
                }
                float targetZoom = clamp(currentZoom * factor, MIN_SCALE, MAX_SCALE);
                float appliedFactor = targetZoom / currentZoom;
                if (Math.abs(appliedFactor - 1.0f) > 0.0005f) {
                    drawMatrix.postScale(appliedFactor, appliedFactor, detector.getFocusX(), detector.getFocusY());
                    currentZoom = targetZoom;
                    constrainTranslation();
                    setImageMatrix(drawMatrix);
                    notifyZoomChanged();
                }
                return true;
            }
        });

        gestureDetector = new GestureDetector(context, new GestureDetector.SimpleOnGestureListener() {
            @Override
            public boolean onDoubleTap(MotionEvent e) {
                if (currentZoom > 1.05f) {
                    resetZoom();
                } else {
                    float factor = DOUBLE_TAP_SCALE / currentZoom;
                    drawMatrix.postScale(factor, factor, e.getX(), e.getY());
                    currentZoom = DOUBLE_TAP_SCALE;
                    constrainTranslation();
                    setImageMatrix(drawMatrix);
                    notifyZoomChanged();
                }
                return true;
            }

            @Override
            public boolean onSingleTapConfirmed(MotionEvent e) {
                if (singleTapListener != null) {
                    singleTapListener.onSingleTap();
                }
                return true;
            }
        });
    }

    public void setOnSingleTapListener(OnSingleTapListener listener) {
        this.singleTapListener = listener;
    }

    public void setOnZoomChangedListener(OnZoomChangedListener listener) {
        this.zoomChangedListener = listener;
    }

    public float getCurrentZoom() {
        return currentZoom;
    }

    private void notifyZoomChanged() {
        if (zoomChangedListener != null) {
            zoomChangedListener.onZoomChanged(currentZoom);
        }
    }

    public boolean isZoomed() {
        return currentZoom > 1.02f;
    }

    public void resetZoom() {
        initialized = false;
        fitCenterImage();
        notifyZoomChanged();
    }

    @Override
    public void setImageBitmap(Bitmap bm) {
        super.setImageBitmap(bm);
        initialized = false;
        post(new Runnable() {
            @Override
            public void run() {
                fitCenterImage();
            }
        });
    }

    @Override
    protected void onSizeChanged(int w, int h, int oldw, int oldh) {
        super.onSizeChanged(w, h, oldw, oldh);
        if (w > 0 && h > 0) {
            initialized = false;
            fitCenterImage();
        }
    }

    private void fitCenterImage() {
        Drawable d = getDrawable();
        int vw = getWidth();
        int vh = getHeight();
        if (d == null || vw <= 0 || vh <= 0) {
            return;
        }
        int dw = d.getIntrinsicWidth();
        int dh = d.getIntrinsicHeight();
        if (dw <= 0 || dh <= 0) {
            return;
        }
        drawMatrix.reset();
        float sx = (float) vw / (float) dw;
        float sy = (float) vh / (float) dh;
        baseScale = Math.min(sx, sy);
        currentZoom = 1.0f;
        float dx = (vw - dw * baseScale) * 0.5f;
        float dy = (vh - dh * baseScale) * 0.5f;
        drawMatrix.postScale(baseScale, baseScale);
        drawMatrix.postTranslate(dx, dy);
        setImageMatrix(drawMatrix);
        initialized = true;
    }

    @Override
    public boolean onTouchEvent(MotionEvent event) {
        if (!initialized) {
            fitCenterImage();
        }
        scaleDetector.onTouchEvent(event);
        gestureDetector.onTouchEvent(event);

        int action = event.getActionMasked();
        switch (action) {
            case MotionEvent.ACTION_DOWN:
                lastTouch.set(event.getX(), event.getY());
                dragging = currentZoom > 1.02f;
                break;
            case MotionEvent.ACTION_POINTER_DOWN:
                dragging = false;
                break;
            case MotionEvent.ACTION_MOVE:
                if (dragging && !scaleDetector.isInProgress() && currentZoom > 1.02f && event.getPointerCount() == 1) {
                    float dx = event.getX() - lastTouch.x;
                    float dy = event.getY() - lastTouch.y;
                    drawMatrix.postTranslate(dx, dy);
                    constrainTranslation();
                    setImageMatrix(drawMatrix);
                    lastTouch.set(event.getX(), event.getY());
                }
                break;
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL:
                dragging = false;
                break;
            default:
                break;
        }
        return true;
    }

    private void constrainTranslation() {
        Drawable d = getDrawable();
        int vw = getWidth();
        int vh = getHeight();
        if (d == null || vw <= 0 || vh <= 0) {
            return;
        }
        RectF rect = new RectF(0f, 0f, d.getIntrinsicWidth(), d.getIntrinsicHeight());
        drawMatrix.mapRect(rect);

        float dx = 0f;
        float dy = 0f;
        if (rect.width() <= vw) {
            dx = (vw - rect.width()) * 0.5f - rect.left;
        } else if (rect.left > 0f) {
            dx = -rect.left;
        } else if (rect.right < vw) {
            dx = vw - rect.right;
        }

        if (rect.height() <= vh) {
            dy = (vh - rect.height()) * 0.5f - rect.top;
        } else if (rect.top > 0f) {
            dy = -rect.top;
        } else if (rect.bottom < vh) {
            dy = vh - rect.bottom;
        }

        if (dx != 0f || dy != 0f) {
            drawMatrix.postTranslate(dx, dy);
        }
        drawMatrix.getValues(matrixVals);
        if (baseScale > 0f) {
            currentZoom = Math.max(MIN_SCALE, matrixVals[Matrix.MSCALE_X] / baseScale);
        }
    }

    private static float clamp(float val, float min, float max) {
        return Math.max(min, Math.min(max, val));
    }
}
