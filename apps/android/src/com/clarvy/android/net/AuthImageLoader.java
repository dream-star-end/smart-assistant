package com.clarvy.android.net;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.os.Handler;
import android.os.Looper;
import android.util.LruCache;

import java.io.File;
import java.nio.charset.Charset;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.atomic.AtomicInteger;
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
    private static final int PRUNE_EVERY_N_WRITES = 16;

    private final ClarvyApiClient api;
    private final File diskCacheDir;
    private final LruCache<String, Bitmap> memoryCache;
    private final ExecutorService executor;
    private final Handler mainHandler;
    private final Object diskLock = new Object();
    private final Object inFlightLock = new Object();
    private final Map<String, List<ImageCallback>> inFlight = new HashMap<String, List<ImageCallback>>();
    private final AtomicLong cacheGeneration = new AtomicLong(0L);
    private final AtomicInteger writesSincePrune = new AtomicInteger(0);
    private final AtomicLong tmpSeq = new AtomicLong(0L);
    private volatile boolean shutdownCalled = false;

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
        if (shutdownCalled || urlOrPath == null || urlOrPath.trim().length() == 0 || api == null) {
            dispatchFailed(cb);
            return;
        }

        final String trimmed = urlOrPath.trim();
        final int targetMaxDim = maxDimensionPx > 0 ? maxDimensionPx : DEFAULT_MAX_DIMENSION_PX;
        final String origin = api.getBaseUrl();
        final String diskKey = origin + "|" + trimmed;
        final String memKey = diskKey + "@" + targetMaxDim;

        Bitmap cached = memoryCache.get(memKey);
        if (cached != null && !cached.isRecycled()) {
            dispatchLoaded(cb, cached);
            return;
        }

        synchronized (inFlightLock) {
            List<ImageCallback> waiters = inFlight.get(memKey);
            if (waiters != null) {
                waiters.add(cb);
                return;
            }
            waiters = new ArrayList<ImageCallback>(2);
            waiters.add(cb);
            inFlight.put(memKey, waiters);
        }

        final long gen = cacheGeneration.get();
        try {
            executor.execute(new Runnable() {
                @Override
                public void run() {
                    Bitmap resultBitmap = null;
                    try {
                        Bitmap memAgain = memoryCache.get(memKey);
                        if (memAgain != null && !memAgain.isRecycled()) {
                            resultBitmap = memAgain;
                        } else {
                            File diskFile = getDiskCacheFile(diskKey);
                            boolean fromNetwork = false;
                            if (diskFile != null) {
                                boolean diskHit = false;
                                synchronized (diskLock) {
                                    if (diskFile.isFile() && diskFile.length() > 0L) {
                                        diskHit = true;
                                        diskFile.setLastModified(System.currentTimeMillis());
                                    }
                                }
                                if (diskHit) {
                                    resultBitmap = decodeSampledBitmapFromFile(diskFile, targetMaxDim);
                                    if (resultBitmap == null) {
                                        deleteDiskCacheEntry(diskKey);
                                    }
                                }
                                if (resultBitmap == null) {
                                    fromNetwork = true;
                                    if (diskCacheDir != null && !diskCacheDir.exists()) {
                                        synchronized (diskLock) {
                                            if (!diskCacheDir.exists()) {
                                                diskCacheDir.mkdirs();
                                            }
                                        }
                                    }
                                    File tmpFile = new File(diskCacheDir,
                                            diskFile.getName() + "." + tmpSeq.incrementAndGet() + ".tmp");
                                    boolean ok = api.downloadToFileAuthenticated(trimmed, tmpFile);
                                    if (ok && tmpFile.isFile() && tmpFile.length() > 0L) {
                                        File committed = commitTempFile(tmpFile, diskFile, gen);
                                        if (committed != null && committed.isFile()) {
                                            resultBitmap = decodeSampledBitmapFromFile(committed, targetMaxDim);
                                            if (resultBitmap == null) {
                                                deleteDiskCacheEntry(diskKey);
                                            }
                                        } else {
                                            resultBitmap = decodeSampledBitmapFromFile(tmpFile, targetMaxDim);
                                            tmpFile.delete();
                                        }
                                    } else {
                                        tmpFile.delete();
                                    }
                                }
                            } else {
                                byte[] rawBytes = api.fetchBytesAuthenticated(trimmed);
                                if (rawBytes != null && rawBytes.length > 0) {
                                    resultBitmap = decodeSampledBitmap(rawBytes, targetMaxDim);
                                }
                            }

                            if (resultBitmap != null && cacheGeneration.get() == gen) {
                                memoryCache.put(memKey, resultBitmap);
                            } else if (fromNetwork && resultBitmap == null) {
                                deleteDiskCacheEntry(diskKey);
                            }
                        }
                    } catch (Throwable ignored) {
                        resultBitmap = null;
                    } finally {
                        List<ImageCallback> callbacks;
                        synchronized (inFlightLock) {
                            callbacks = inFlight.remove(memKey);
                        }
                        if (callbacks != null) {
                            for (int i = 0; i < callbacks.size(); i++) {
                                ImageCallback waiter = callbacks.get(i);
                                if (resultBitmap != null && !resultBitmap.isRecycled()) {
                                    dispatchLoaded(waiter, resultBitmap);
                                } else {
                                    dispatchFailed(waiter);
                                }
                            }
                        }
                    }
                }
            });
        } catch (Throwable rejected) {
            List<ImageCallback> callbacks;
            synchronized (inFlightLock) {
                callbacks = inFlight.remove(memKey);
            }
            if (callbacks != null) {
                for (int i = 0; i < callbacks.size(); i++) {
                    dispatchFailed(callbacks.get(i));
                }
            }
        }
    }

    public void clearCache() {
        cacheGeneration.incrementAndGet();
        memoryCache.evictAll();
        if (shutdownCalled) {
            return;
        }
        try {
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
        } catch (Throwable ignored) {
        }
    }

    public void shutdown() {
        shutdownCalled = true;
        cacheGeneration.incrementAndGet();
        memoryCache.evictAll();
        synchronized (inFlightLock) {
            inFlight.clear();
        }
        executor.shutdownNow();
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

    private static Bitmap decodeSampledBitmapFromFile(File file, int maxDimensionPx) {
        if (file == null || !file.isFile()) {
            return null;
        }
        String path = file.getAbsolutePath();
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(path, bounds);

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
            return BitmapFactory.decodeFile(path, opts);
        } catch (OutOfMemoryError oom) {
            try {
                opts.inSampleSize = Math.max(2, sampleSize * 2);
                opts.inPreferredConfig = Bitmap.Config.RGB_565;
                return BitmapFactory.decodeFile(path, opts);
            } catch (OutOfMemoryError ignored) {
                return null;
            }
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

    private File commitTempFile(File tmp, File target, long gen) {
        if (tmp == null || target == null || cacheGeneration.get() != gen) {
            if (tmp != null) {
                tmp.delete();
            }
            return null;
        }
        synchronized (diskLock) {
            if (cacheGeneration.get() != gen) {
                tmp.delete();
                return null;
            }
            try {
                if (!tmp.renameTo(target)) {
                    if (target.exists()) {
                        target.delete();
                    }
                    if (!tmp.renameTo(target)) {
                        return null;
                    }
                }
                int writes = writesSincePrune.incrementAndGet();
                if (writes == 1 || writes % PRUNE_EVERY_N_WRITES == 0) {
                    pruneDiskCacheLocked();
                }
                return target;
            } catch (Exception ignored) {
                return null;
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
