package cc.movies101.tv;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;

public class ApkUpdateProvider extends ContentProvider {

    public static final String AUTHORITY = "cc.movies101.tv.apkprovider";
    public static final Uri UPDATE_URI = Uri.parse("content://" + AUTHORITY + "/update.apk");
    private static final String UPDATE_PATH = "/update.apk";
    private static final String MIME_APK = "application/vnd.android.package-archive";
    private static final String DISPLAY_NAME = "101movies-tv.apk";

    public static File getInternalApkFile(Context context) {
        File dir = new File(context.getCacheDir(), "update");
        return new File(dir, "101movies-tv-update.apk");
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public String getType(Uri uri) {
        if (uri != null && UPDATE_PATH.equals(uri.getPath())) {
            return MIME_APK;
        }
        return null;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        Context context = getContext();
        if (context == null || uri == null || !UPDATE_PATH.equals(uri.getPath())) {
            return null;
        }
        File file = getInternalApkFile(context);
        if (!file.isFile()) {
            return null;
        }
        String[] cols = projection != null && projection.length > 0
                ? projection
                : new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        Object[] row = new Object[cols.length];
        for (int i = 0; i < cols.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) {
                row[i] = DISPLAY_NAME;
            } else if (OpenableColumns.SIZE.equals(cols[i])) {
                row[i] = file.length();
            } else {
                row[i] = null;
            }
        }
        MatrixCursor cursor = new MatrixCursor(cols, 1);
        cursor.addRow(row);
        return cursor;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        Context context = getContext();
        if (context == null || uri == null || !UPDATE_PATH.equals(uri.getPath())) {
            throw new FileNotFoundException("Unsupported URI: " + uri);
        }
        if (!"r".equals(mode)) {
            throw new SecurityException("Read-only provider");
        }
        File file = getInternalApkFile(context);
        if (!file.isFile()) {
            throw new FileNotFoundException("Update APK not found");
        }
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("Read-only provider");
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("Read-only provider");
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("Read-only provider");
    }
}
