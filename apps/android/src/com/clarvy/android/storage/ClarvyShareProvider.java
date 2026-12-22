package com.clarvy.android.storage;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.Locale;

/**
 * Zero-dependency scoped ContentProvider restricted strictly to `<cacheDir>/shared_media/`
 * for camera capture output (MediaStore.EXTRA_OUTPUT) and safe image/file sharing on API 24-35.
 */
public final class ClarvyShareProvider extends ContentProvider {

    public static final String AUTHORITY = "com.clarvy.android.share";
    private static final String DIR_NAME = "shared_media";

    public static File getSharedDir(Context ctx) {
        File dir = new File(ctx.getCacheDir(), DIR_NAME);
        if (!dir.exists()) {
            dir.mkdirs();
        }
        return dir;
    }

    public static Uri getUriForFile(Context ctx, File file) {
        String name = file != null ? file.getName() : "";
        return new Uri.Builder()
                .scheme("content")
                .authority(AUTHORITY)
                .appendPath(name)
                .build();
    }

    private File resolveSafeFile(Uri uri) throws FileNotFoundException {
        Context ctx = getContext();
        if (ctx == null || uri == null) {
            throw new FileNotFoundException("Invalid URI");
        }
        String seg = uri.getLastPathSegment();
        if (seg == null || seg.trim().isEmpty() || seg.contains("/") || seg.contains("\\") || seg.contains("..")) {
            throw new FileNotFoundException("Invalid path segment");
        }
        File dir = getSharedDir(ctx);
        File target = new File(dir, seg);
        try {
            String dirCanon = dir.getCanonicalPath();
            String targetCanon = target.getCanonicalPath();
            if (!targetCanon.startsWith(dirCanon + File.separator)) {
                throw new FileNotFoundException("Path escapes shared_media directory");
            }
        } catch (IOException e) {
            throw new FileNotFoundException("Cannot resolve canonical path");
        }
        return target;
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File file;
        try {
            file = resolveSafeFile(uri);
        } catch (FileNotFoundException e) {
            return null;
        }
        String[] cols = (projection != null && projection.length > 0)
                ? projection
                : new String[] { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE };
        MatrixCursor cursor = new MatrixCursor(cols, 1);
        Object[] row = new Object[cols.length];
        for (int i = 0; i < cols.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) {
                row[i] = file.getName();
            } else if (OpenableColumns.SIZE.equals(cols[i])) {
                row[i] = file.exists() ? Long.valueOf(file.length()) : Long.valueOf(0L);
            }
        }
        cursor.addRow(row);
        return cursor;
    }

    @Override
    public String getType(Uri uri) {
        String seg = uri != null ? uri.getLastPathSegment() : null;
        if (seg != null) {
            int dot = seg.lastIndexOf('.');
            if (dot >= 0 && dot + 1 < seg.length()) {
                String ext = seg.substring(dot + 1).toLowerCase(Locale.US);
                String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                if (mime != null && !mime.isEmpty()) {
                    return mime;
                }
            }
        }
        return "application/octet-stream";
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File file = resolveSafeFile(uri);
        int pfdMode = ParcelFileDescriptor.MODE_READ_ONLY;
        if (mode != null) {
            if (mode.contains("w") || mode.contains("W")) {
                pfdMode = ParcelFileDescriptor.MODE_READ_WRITE | ParcelFileDescriptor.MODE_CREATE;
                if (mode.contains("t")) {
                    pfdMode |= ParcelFileDescriptor.MODE_TRUNCATE;
                }
            }
        }
        return ParcelFileDescriptor.open(file, pfdMode);
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }
}
