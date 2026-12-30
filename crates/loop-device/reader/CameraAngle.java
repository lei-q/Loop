import android.content.Context;
import android.hardware.Camera;
import android.os.Looper;
import android.view.OrientationEventListener;
import android.view.WindowManager;
import java.io.FileDescriptor;
import java.io.FileInputStream;

// Runs only while the corresponding scrcpy camera socket is open. CameraInfo
// reads the mount angle without opening a second camera or inspecting frames.
@SuppressWarnings("deprecation")
public final class CameraAngle extends OrientationEventListener {
    private final boolean front;
    private final int mount;
    private int last = -1;

    private CameraAngle(Context context, boolean front, int mount) {
        super(context);
        this.front = front;
        this.mount = mount;
    }

    public void onOrientationChanged(int degrees) {
        if (degrees == ORIENTATION_UNKNOWN) return;
        int quadrant = ((degrees + 45) / 90 * 90) % 360;
        // Keep the last stable quadrant near a diagonal or when lying flat.
        if (last >= 0 && Math.abs((degrees - quadrant + 540) % 360 - 180) > 32) return;
        int turn = (mount + (front ? -quadrant : quadrant) + 360) % 360;
        if (turn != last) {
            System.out.println("ANGLE " + turn);
            System.out.flush();
            last = turn;
        }
    }

    public static void main(String[] args) throws Exception {
        Looper.prepareMainLooper();
        Class<?> thread = Class.forName("android.app.ActivityThread");
        Object system = thread.getMethod("systemMain").invoke(null);
        Context context = (Context)thread.getMethod("getSystemContext").invoke(system);
        boolean front = args[0].equals("front");
        Camera.CameraInfo info = new Camera.CameraInfo();
        int mount = front ? 270 : 90;
        for (int i = 0; i < Camera.getNumberOfCameras(); ++i) {
            Camera.getCameraInfo(i, info);
            if ((info.facing == Camera.CameraInfo.CAMERA_FACING_FRONT) == front) {
                mount = info.orientation;
                break;
            }
        }
        CameraAngle listener = new CameraAngle(context, front, mount);
        WindowManager wm = (WindowManager)context.getSystemService(Context.WINDOW_SERVICE);
        listener.onOrientationChanged((4 - wm.getDefaultDisplay().getRotation()) * 90 % 360);
        listener.enable();
        new Thread(() -> {
            try {
                FileInputStream pipe = new FileInputStream(FileDescriptor.in);
                while (pipe.read() != -1) {}
            } catch (Exception ignored) {}
            System.exit(0);
        }).start();
        Looper.loop();
    }
}
