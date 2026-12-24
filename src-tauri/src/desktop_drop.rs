//! Resolve internal drags against the actual foreground window at the cursor.
//! Never deliver a file to a phone covered by another program.
#[cfg(windows)]
#[tauri::command]
pub fn desktop_drop_target(window: tauri::WebviewWindow) -> Option<(String, i32, i32)> {
    use tauri::Manager;
    if window.label() != "main" {
        return None;
    }
    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Point {
        x: i32,
        y: i32,
    }
    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetCursorPos(point: *mut Point) -> i32;
        fn WindowFromPoint(point: Point) -> isize;
        fn GetAncestor(hwnd: isize, flags: u32) -> isize;
    }
    let mut pt = Point::default();
    // SAFETY: POINT is two LONGs. The OS writes to a live stack value, and
    // consumes its own opaque handles. A vanished window yields a null HWND.
    let root = unsafe {
        if GetCursorPos(&mut pt) == 0 {
            return None;
        }
        GetAncestor(WindowFromPoint(pt), 2 /* GA_ROOT */)
    };
    for (name, target) in window.webview_windows() {
        if (name.starts_with("canvas-") || name.starts_with("phone-pip-"))
            && target.hwnd().is_ok_and(|h| h.0 as isize == root)
        {
            let at = target.inner_position().ok()?;
            return Some((name, pt.x - at.x, pt.y - at.y));
        }
    }
    None
}
