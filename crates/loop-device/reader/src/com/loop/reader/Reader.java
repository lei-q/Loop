package com.loop.reader;

import android.app.UiAutomation;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.graphics.Rect;
import android.os.HandlerThread;
import android.os.Looper;
import android.util.Base64;
import android.view.accessibility.AccessibilityNodeInfo;

import java.io.ByteArrayOutputStream;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;

/**
 * Loop's resident screen reader.
 *
 * `uiautomator dump` waits for the screen to go idle before it reads, and a playing video never does: it
 * fails after ~12 s with "could not get idle state". This process connects to the accessibility system once
 * (UiAutomation, the same thing `uiautomator` uses) and answers each request with the window tree as it is
 * now, in the XML `uiautomator dump --compressed` writes, so the computer side parses it unchanged.
 *
 * It is started through app_process like scrcpy-server (no app to install, no accessibility permission to
 * switch on) and lives exactly as long as its stdin: when the computer closes the pipe, or adb drops, it
 * exits and the accessibility connection is released.
 *
 * Protocol, one request per line on stdin: `dump`, `dump-full`, `ping`, `quit`,
 * `open-qq-recent <package> <base64-title>` (reply OPENED, STALE or AMBIGUOUS).
 * Every answer starts a line with `LRD ` (anything else on stdout is noise and is skipped):
 *   `LRD READY 1`          once, when connected
 *   `LRD OK <n>` + "\n" + n bytes (UTF-8) + "\n"
 *   `LRD ERR <message>`
 */
public final class Reader {
    static final int VERSION = 1;
    /** Accessibility reads go through a binder call per node: a runaway tree must not hold a request for ever. */
    static final long BUDGET_MS = 8000;
    static final int MAX_NODES = 6000;

    static UiAutomation ua;
    static long deadline;
    static int count;

    public static void main(String[] args) {
        // Android 15：app_process 启动的进程默认没有主 Looper，而 UiAutomationConnection 在构造时要取它
        // （AccessibilityInteractionClient 用主 Looper 建 Handler），缺了就是 null → NPE 崩溃。
        Looper.prepareMainLooper();
        OutputStream out = new FileOutputStream(FileDescriptor.out);
        try {
            connect();
        } catch (Throwable t) {
            reply(out, "LRD ERR connect: " + describe(t));
            System.exit(2);
            return;
        }
        reply(out, "LRD READY " + VERSION);
        InputStream in = new FileInputStream(FileDescriptor.in);
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        try {
            int b;
            while ((b = in.read()) >= 0) {
                if (b != '\n') {
                    line.write(b);
                    continue;
                }
                String cmd = line.toString("UTF-8").trim();
                line.reset();
                if (cmd.equals("quit")) {
                    break;
                } else if (cmd.equals("ping")) {
                    reply(out, "LRD OK 0\n");
                } else if (cmd.startsWith("open-qq-recent ")) {
                    try {
                        reply(out, "LRD " + openQqRecent(cmd.split(" ")));
                    } catch (Throwable t) {
                        // The click may already have reached the app. Never replay it.
                        reply(out, "LRD ERR open-qq-recent");
                    }
                } else if (cmd.equals("dump") || cmd.equals("dump-full")) {
                    byte[] xml;
                    try {
                        xml = dump(cmd.equals("dump-full"));
                    } catch (Throwable t) {
                        reply(out, "LRD ERR dump: " + describe(t));
                        continue;
                    }
                    if (xml == null) {
                        reply(out, "LRD ERR dump: no active window");
                        continue;
                    }
                    reply(out, "LRD OK " + xml.length);
                    out.write(xml);
                    out.write('\n');
                    out.flush();
                } else if (!cmd.isEmpty()) {
                    reply(out, "LRD ERR unknown command: " + cmd);
                }
            }
        } catch (IOException e) {
            // The computer went away: nothing to answer to.
        }
        try {
            ua.getClass().getMethod("disconnect").invoke(ua);
        } catch (Throwable ignored) {
        }
        System.exit(0);
    }

    static void reply(OutputStream out, String s) {
        try {
            out.write((s.endsWith("\n") ? s : s + "\n").getBytes(StandardCharsets.UTF_8));
            out.flush();
        } catch (IOException e) {
            System.exit(0);
        }
    }

    static String describe(Throwable t) {
        Throwable c = t;
        while (c.getCause() != null) c = c.getCause();
        String m = c.getClass().getSimpleName() + (c.getMessage() != null ? ": " + c.getMessage() : "");
        return m.replace('\n', ' ');
    }

    /** UiAutomation is hidden API: reflection (a process started through app_process is not under the app restrictions). */
    static void connect() throws Exception {
        HandlerThread ht = new HandlerThread("loop-reader");
        ht.start();
        Class<?> iconn = Class.forName("android.app.IUiAutomationConnection");
        Object conn = Class.forName("android.app.UiAutomationConnection").getDeclaredConstructor().newInstance();
        Constructor<UiAutomation> k = UiAutomation.class.getDeclaredConstructor(Looper.class, iconn);
        k.setAccessible(true);
        ua = k.newInstance(ht.getLooper(), conn);
        try {
            // FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES: the user's own accessibility services keep running.
            Method m = UiAutomation.class.getDeclaredMethod("connect", int.class);
            m.setAccessible(true);
            m.invoke(ua, 1);
        } catch (NoSuchMethodException e) {
            UiAutomation.class.getMethod("connect").invoke(ua);
        }
        // Nobody listens for events here: ask for none, and for view ids (resource-id). Not asking for the views
        // that are "not important for accessibility" is what `--compressed` means.
        AccessibilityServiceInfo info = ua.getServiceInfo();
        if (info != null) {
            info.eventTypes = 0;
            info.flags = (info.flags | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS) & ~AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
            ua.setServiceInfo(info);
        }
    }

    // QQ reorders its recent chats on incoming messages. Click the actual row
    // after refreshing its identity, never a point from an earlier layout.
    static String openQqRecent(String[] args) {
        if (args.length != 3) return "STALE";
        String pkg = args[1];
        if (!pkg.equals("com.tencent.mobileqq") && !pkg.equals("com.tencent.tim")) return "STALE";
        String title = new String(Base64.decode(args[2], Base64.NO_WRAP), StandardCharsets.UTF_8);
        AccessibilityNodeInfo root = ua.getRootInActiveWindow();
        if (title.trim().isEmpty() || root == null || !pkg.contentEquals(root.getPackageName())
                || !root.findAccessibilityNodeInfosByViewId(pkg + ":id/input").isEmpty()) return "STALE";
        String id = pkg + ":id/aua";
        AccessibilityNodeInfo match = null;
        for (AccessibilityNodeInfo row : root.findAccessibilityNodeInfosByViewId(id)) {
            if (!matchesRecent(row, id, title)) continue;
            if (match != null) return "AMBIGUOUS";
            match = row;
        }
        if (match == null || !match.refresh() || !matchesRecent(match, id, title)
                || !match.isEnabled() || !match.isClickable()) return "STALE";
        return match.performAction(AccessibilityNodeInfo.ACTION_CLICK) ? "OPENED" : "ERR click";
    }

    static boolean matchesRecent(AccessibilityNodeInfo row, String id, String title) {
        CharSequence desc = row.getContentDescription();
        return row.isVisibleToUser() && id.equals(row.getViewIdResourceName()) && desc != null
                && title.equals(desc.toString().split(",", 2)[0].trim());
    }

    /** Some apps mark all message bubbles as unimportant. Set the mode per request
     * so a full read never changes the next regular dump on this connection. */
    static byte[] dump(boolean full) {
        AccessibilityServiceInfo info = ua.getServiceInfo();
        int flag = AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
        if (info != null && ((info.flags & flag) != 0) != full) {
            info.flags ^= flag;
            ua.setServiceInfo(info);
        }
        String display = displayAttributes();
        long observedUs = System.nanoTime() / 1000;
        AccessibilityNodeInfo root = ua.getRootInActiveWindow();
        if (root == null) return null;
        deadline = android.os.SystemClock.uptimeMillis() + BUDGET_MS;
        count = 0;
        StringBuilder sb = new StringBuilder(32 * 1024);
        sb.append("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy ").append(display)
          .append(" window-id=\"").append(root.getWindowId()).append("\"")
          .append(" observed-us=\"").append(observedUs).append("\">");
        node(sb, root, 0);
        if (!display.equals(displayAttributes())) throw new IllegalStateException("display changed during read");
        sb.append("</hierarchy>");
        return sb.toString().getBytes(StandardCharsets.UTF_8);
    }

    // A dialog's root bounds are not the display size. Older devices can fall back to screencap.
    static String displayAttributes() {
        try {
            Class<?> global = Class.forName("android.hardware.display.DisplayManagerGlobal");
            Object manager = global.getMethod("getInstance").invoke(null);
            Object info = global.getMethod("getDisplayInfo", int.class).invoke(manager, 0);
            Class<?> type = info.getClass();
            int width = type.getField("logicalWidth").getInt(info);
            int height = type.getField("logicalHeight").getInt(info);
            int rotation = type.getField("rotation").getInt(info);
            return "rotation=\"" + rotation + "\" display-width=\"" + width + "\" display-height=\"" + height + "\"";
        } catch (ReflectiveOperationException | RuntimeException unavailable) {
            return "rotation=\"0\"";
        }
    }

    static void node(StringBuilder sb, AccessibilityNodeInfo n, int index) {
        if (n == null || !n.isVisibleToUser()) return;
        if (++count > MAX_NODES || android.os.SystemClock.uptimeMillis() > deadline)
            throw new IllegalStateException("incomplete accessibility tree");
        Rect r = new Rect();
        n.getBoundsInScreen(r);
        sb.append("<node index=\"").append(index).append('"');
        // Android can expose placeholder text as the value of an empty search field.
        // Keep the hint separate so checking the field never mistakes it for typed text.
        boolean hint = android.os.Build.VERSION.SDK_INT >= 26 && n.isEditable() && n.isShowingHintText();
        attr(sb, "text", hint ? "" : n.getText());
        if (hint) attr(sb, "hint", n.getText());
        attr(sb, "resource-id", n.getViewIdResourceName());
        attr(sb, "class", n.getClassName());
        attr(sb, "package", n.getPackageName());
        attr(sb, "content-desc", n.getContentDescription());
        flag(sb, "checkable", n.isCheckable());
        flag(sb, "checked", n.isChecked());
        flag(sb, "clickable", n.isClickable());
        flag(sb, "enabled", n.isEnabled());
        flag(sb, "focusable", n.isFocusable());
        flag(sb, "focused", n.isFocused());
        flag(sb, "scrollable", n.isScrollable());
        flag(sb, "long-clickable", n.isLongClickable());
        flag(sb, "password", n.isPassword());
        flag(sb, "selected", n.isSelected());
        sb.append(" bounds=\"[").append(r.left).append(',').append(r.top).append("][").append(r.right).append(',').append(r.bottom).append("]\"");
        int kids = n.getChildCount();
        if (kids == 0) {
            sb.append(" />");
            return;
        }
        sb.append('>');
        for (int i = 0; i < kids; i++) node(sb, n.getChild(i), i);
        sb.append("</node>");
    }

    static void flag(StringBuilder sb, String name, boolean v) {
        sb.append(' ').append(name).append("=\"").append(v ? "true" : "false").append('"');
    }

    static void attr(StringBuilder sb, String name, CharSequence v) {
        sb.append(' ').append(name).append("=\"");
        if (v != null) escape(sb, v);
        sb.append('"');
    }

    /** XML 1.0 attribute text: the five entities escaped, characters XML cannot hold dropped (as uiautomator does). */
    static void escape(StringBuilder sb, CharSequence s) {
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '&': sb.append("&amp;"); break;
                case '<': sb.append("&lt;"); break;
                case '>': sb.append("&gt;"); break;
                case '"': sb.append("&quot;"); break;
                case '\n': sb.append("&#10;"); break;
                case '\r': sb.append("&#13;"); break;
                case '\t': sb.append("&#9;"); break;
                default:
                    if (Character.isHighSurrogate(c) && i + 1 < s.length() && Character.isLowSurrogate(s.charAt(i + 1))) {
                        sb.append(c).append(s.charAt(++i));
                    } else if (c < 0x20 || Character.isSurrogate(c) || c == 0xFFFE || c == 0xFFFF) {
                        // not representable
                    } else {
                        sb.append(c);
                    }
            }
        }
    }
}
