package com.clarvy.android.net;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.os.Handler;
import android.os.Looper;
import android.util.LruCache;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.Charset;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Comparator;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.atomic.AtomicLong;

public final class AuthImageLoader {

    public interface ImageCallback {
        void onLoaded(Bitmap bitmap);
        void onFailed();
    }

    private static final Charset UTF8 = Charset.forName("UTF-8");
    private static final String DISK_CACHE_DIR = "img_cache";
    private static final int DEFAULT_MAX_DIMENSION_PX = 1080;
    private static final long MAX_DISK_CACHE_BYTES = 32L * 1024L * 1024L;
    private static final int MAX_DISK_CACHE_FILES = 240;

    private final ClarvyApiClient api;
    private final File diskCacheDir;
    private final LruCache<String, Bitmap> memoryCache;
    private final ExecutorService executor;
    private final Handler mainHandler;
    private final Object diskLock = new Object();
    private final AtomicLong cacheGeneration = new AtomicLong(0L);

    public AuthImageLoader(Context ctx, ClarvyApiClient api) {
        this.api = api;
        Context appCtx = ctx != null ? ctx.getApplicationContext() : null;
        if (appCtx == null) {
            appCtx = ctx;
        }
        File filesDir = appCtx != null ? appCtx.getFilesDir() : null;
        this.diskCacheDir = filesDir != null ? new File(filesDir, DISK_CACHE_DIR) : null;
        this.mainHandler = new Handler(Looper.getMainLooper());

        int maxMemoryKb = (int) (Runtime.getRuntime().maxMemory() / 1024L);
        int cacheSizeKb = Math.min(16 * 1024, Math.max(4 * 1024, maxMemoryKb / 8));
        this.memoryCache = new LruCache<String, Bitmap>(cacheSizeKb) {
            @Override
            protected int sizeOf(String key, Bitmap value) {
                if (value == null) {
                    return 1;
                }
                return Math.max(1, value.getByteCount() / 1024);
            }
        };

        this.executor = Executors.newFixedThreadPool(3, new ThreadFactory() {
            @Override
            public Thread newThread(Runnable r) {
                Thread t = new Thread(r, "clarvy-img-loader");
                t.setDaemon(true);
                return t;
            }
        });
    }

    public void load(final String urlOrPath, final int maxDimensionPx, final ImageCallback cb) {
        if (cb == null) {
            return;
        }
        if (urlOrPath == null || urlOrPath.trim().length() == 0 || api == null) {
            dispatchFailed(cb);
            return;
        }

        final String trimmed = urlOrPath.trim();
        final int targetMaxDim = maxDimensionPx > 0 ? maxDimensionPx : DEFAULT_MAX_DIMENSION_PX;
        final String memKey = trimmed + "@" + targetMaxDim;

        Bitmap cached = memoryCache.get(memKey);
        if (cached != null && !cached.isRecycled()) {
            dispatchLoaded(cb, cached);
            return;
        }

        final long gen = cacheGeneration.get();
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    Bitmap memAgain = memoryCache.get(memKey);
                    if (memAgain != null && !memAgain.isRecycled()) {
                        dispatchLoaded(cb, memAgain);
                        return;
                    }

                    byte[] rawBytes = readFromDiskCache(trimmed);
                    boolean fromNetwork = false;
                    if (rawBytes == null || rawBytes.length == 0) {
                        rawBytes = api.fetchBytesAuthenticated(trimmed);
                        fromNetwork = true;
                    }
                    if (rawBytes == null || rawBytes.length == 0) {
                        dispatchFailed(cb);
                        return;
                    }

                    Bitmap decoded = decodeSampledBitmap(rawBytes, targetMaxDim);
                    if (decoded == null) {
                        if (!fromNetwork) {
                            deleteDiskCacheEntry(trimmed);
                        }
                        dispatchFailed(cb);
                        return;
                    }

                    if (cacheGeneration.get() == gen) {
                        if (fromNetwork) {
                            writeToDiskCache(trimmed, rawBytes);
                        }
                        memoryCache.put(memKey, decoded);
                    }
                    dispatchLoaded(cb, decoded);
                } catch (Throwable t) {
                    dispatchFailed(cb);
                }
            }
        });
    }

    public void clearCache() {
        cacheGeneration.incrementAndGet();
        memoryCache.evictAll();
        executor.execute(new Runnable() {
            @Override
            public void run() {
                synchronized (diskLock) {
                    if (diskCacheDir != null && diskCacheDir.isDirectory()) {
                        File[] files = diskCacheDir.listFiles();
                        if (files != null) {
                            for (int i = 0; i < files.length; i++) {
                                File f = files[i];
                                if (f != null && f.isFile()) {
                                    f.delete();
                                }
                            }
                        }
                    }
                }
            }
        });
    }

    private void dispatchLoaded(final ImageCallback cb, final Bitmap bitmap) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            cb.onLoaded(bitmap);
        } else {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    cb.onLoaded(bitmap);
                }
            });
        }
    }

    private void dispatchFailed(final ImageCallback cb) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            cb.onFailed();
        } else {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    cb.onFailed();
                }
            });
        }
    }

    private static Bitmap decodeSampledBitmap(byte[] data, int maxDimensionPx) {
        if (data == null || data.length == 0) {
            return null;
        }
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(data, 0, data.length, bounds);

        int rawW = bounds.outWidth;
        int rawH = bounds.outHeight;
        if (rawW <= 0 || rawH <= 0) {
            return null;
        }

        int sampleSize = computeInSampleSize(rawW, rawH, maxDimensionPx);
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inJustDecodeBounds = false;
        opts.inSampleSize = sampleSize;
        opts.inPreferredConfig = Bitmap.Config.ARGB_8888;

        try {
            return BitmapFactory.decodeByteArray(data, 0, data.length, opts);
        } catch (OutOfMemoryError oom) {
            try {
                opts.inSampleSize = Math.max(2, sampleSize * 2);
                opts.inPreferredConfig = Bitmap.Config.RGB_565;
                return BitmapFactory.decodeByteArray(data, 0, data.length, opts);
            } catch (OutOfMemoryError ignored) {
                return null;
            }
        }
    }

    private static int computeInSampleSize(int rawWidth, int rawHeight, int maxDimPx) {
        int sample = 1;
        if (maxDimPx <= 0) {
            return 1;
        }
        int largest = Math.max(rawWidth, rawHeight);
        while ((largest / sample) > maxDimPx) {
            sample *= 2;
        }
        return Math.max(1, sample);
    }

    private File getDiskCacheFile(String key) {
        if (diskCacheDir == null || key == null || key.length() == 0) {
            return null;
        }
        return new File(diskCacheDir, sha256Hex(key) + ".img");
    }

    private byte[] readFromDiskCache(String key) {
        File file = getDiskCacheFile(key);
        if (file == null) {
            return null;
        }
        synchronized (diskLock) {
            if (!file.isFile()) {
                return null;
            }
            FileInputStream fis = null;
            try {
                fis = new FileInputStream(file);
                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = fis.read(buf)) != -1) {
                    baos.write(buf, 0, n);
                }
                file.setLastModified(System.currentTimeMillis());
                return baos.toByteArray();
            } catch (Exception e) {
                return null;
            } finally {
                if (fis != null) {
                    try {
                        fis.close();
                    } catch (Exception ignored) {
                    }
                }
            }
        }
    }

    private void writeToDiskCache(String key, byte[] data) {
        File target = getDiskCacheFile(key);
        if (target == null || data == null || data.length == 0) {
            return;
        }
        synchronized (diskLock) {
            try {
                if (!diskCacheDir.exists()) {
                    diskCacheDir.mkdirs();
                }
                File tmp = new File(diskCacheDir, target.getName() + ".tmp");
                FileOutputStream fos = null;
                try {
                    fos = new FileOutputStream(tmp);
                    fos.write(data);
                    fos.flush();
                } finally {
                    if (fos != null) {
                        try {
                            fos.close();
                        } catch (Exception ignored) {
                        }
                    }
                }
                if (!tmp.renameTo(target)) {
                    if (target.exists()) {
                        target.delete();
                    }
                    if (!tmp.renameTo(target)) {
                        tmp.delete();
                    }
                }
                pruneDiskCacheLocked();
            } catch (Exception ignored) {
            }
        }
    }

    private void deleteDiskCacheEntry(String key) {
        File f = getDiskCacheFile(key);
        if (f == null) {
            return;
        }
        synchronized (diskLock) {
            if (f.exists()) {
                f.delete();
            }
        }
    }

    private void pruneDiskCacheLocked() {
        if (diskCacheDir == null || !diskCacheDir.isDirectory()) {
            return;
        }
        File[] files = diskCacheDir.listFiles();
        if (files == null || files.length == 0) {
            return;
        }
        long totalBytes = 0L;
        for (int i = 0; i < files.length; i++) {
            if (files[i] != null && files[i].isFile()) {
                totalBytes += files[i].length();
            }
        }
        if (totalBytes <= MAX_DISK_CACHE_BYTES && files.length <= MAX_DISK_CACHE_FILES) {
            return;
        }
        Arrays.sort(files, new Comparator<File>() {
            @Override
            public int compare(File a, File b) {
                long la = a != null ? a.lastModified() : 0L;
                long lb = b != null ? b.lastModified() : 0L;
                if (la < lb) {
                    return -1;
                }
                if (la > lb) {
                    return 1;
                }
                return 0;
            }
        });
        int remaining = files.length;
        long targetBytes = (MAX_DISK_CACHE_BYTES * 3L) / 4L;
        for (int i = 0; i < files.length; i++) {
            if (totalBytes <= targetBytes && remaining <= MAX_DISK_CACHE_FILES) {
                break;
            }
            File f = files[i];
            if (f != null && f.isFile()) {
                long len = f.length();
                if (f.delete()) {
                    totalBytes -= len;
                    remaining--;
                }
            }
        }
    }

    private static String sha256Hex(String input) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(input.getBytes(UTF8));
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (int i = 0; i < digest.length; i++) {
                int v = digest[i] & 0xFF;
                if (v < 16) {
                    sb.append('0');
                }
                sb.append(Integer.toHexString(v));
            }
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(input.hashCode());
        }
    }
}
