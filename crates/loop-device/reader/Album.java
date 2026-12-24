// Stateless shell helper. Reads a single requested shared-media file, never the screen.
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.media.MediaMetadataRetriever;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.File;

public class Album {
    public static void main(String[] args) throws Exception {
        String path = args[0];
        if (!path.startsWith("/sdcard/") || !new File(path).isFile()
            || !new File(path).getCanonicalPath().startsWith(new File("/sdcard").getCanonicalPath() + "/")) return;
        int width = "large".equals(args[1]) ? 1280 : 304;
        Bitmap image;
        long duration = 0;
        if ("video".equals(args[2])) {
            MediaMetadataRetriever reader = new MediaMetadataRetriever();
            try {
                reader.setDataSource(path);
                duration = Long.parseLong(reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION));
                image = reader.getFrameAtTime(0, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
            } finally { reader.release(); }
        } else {
            BitmapFactory.Options o = new BitmapFactory.Options();
            o.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(path, o);
            o.inSampleSize = 1;
            while (Math.max(o.outWidth, o.outHeight) / o.inSampleSize > width * 2) o.inSampleSize *= 2;
            o.inJustDecodeBounds = false;
            image = BitmapFactory.decodeFile(path, o);
            try {
                int rotation = new ExifInterface(path).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1);
                if (rotation >= 2 && rotation <= 8) {
                    Matrix m = new Matrix();
                    m.setRotate(new int[]{0,0,0,180,180,90,90,270,270}[rotation]);
                    if (rotation == 2 || rotation == 4 || rotation == 5 || rotation == 7) m.postScale(-1, 1);
                    image = Bitmap.createBitmap(image, 0, 0, image.getWidth(), image.getHeight(), m, true);
                }
            } catch (Exception ignored) {}
        }
        if (image == null) return;
        float scale = (float) width / Math.max(image.getWidth(), image.getHeight());
        if (scale < 1) image = Bitmap.createScaledBitmap(image, Math.max(1, Math.round(image.getWidth()*scale)),
            Math.max(1, Math.round(image.getHeight()*scale)), true);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        image.compress(Bitmap.CompressFormat.JPEG, 84, out);
        System.out.println("LOOP:" + duration + ":" + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
    }
}
