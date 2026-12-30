//! Desktop window policy. See UI_SPEC §26 and src/loop/windowFrame.ts.
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, WebviewUrl};

pub fn configure(config: &mut tauri::Config) {
    for window in &mut config.app.windows {
        // macOS puts traffic lights over the content with Overlay + hiddenTitle.
        window.decorations = cfg!(target_os = "macos");
        window.title_bar_style = tauri::TitleBarStyle::Overlay;
        window.hidden_title = true;
    }
}

// The local header and external account page occupy disjoint rectangles. Never
// inject controls into a provider page or grant it the header's permissions.
pub fn build_login(
    app: &AppHandle,
    url: tauri::Url,
    navigate: impl Fn(&tauri::Url) -> bool + Send + 'static,
) -> tauri::Result<tauri::Window> {
    const WIDTH: f64 = 460.;
    const HEADER: f64 = 44.; // --titlebar-height
    const PAGE: f64 = 680.;
    let mut builder = tauri::window::WindowBuilder::new(app, "login")
        .title("登录 Loop 账号")
        .decorations(false)
        .inner_size(WIDTH, HEADER + PAGE)
        .resizable(false)
        .maximizable(false)
        .visible(false)
        .center();
    if let Some(main) = app.get_window("main") {
        builder = builder.parent(&main)?;
    }
    let window = builder.build()?;
    let build = || -> tauri::Result<()> {
        window.add_child(
            tauri::webview::WebviewBuilder::new("login-bar", WebviewUrl::App("index.html".into()))
                .focused(false)
                .auto_resize(),
            LogicalPosition::new(0., 0.),
            LogicalSize::new(WIDTH, HEADER),
        )?;
        window.add_child(
            tauri::webview::WebviewBuilder::new("login-page", WebviewUrl::External(url))
                .on_navigation(navigate)
                .auto_resize(),
            LogicalPosition::new(0., HEADER),
            LogicalSize::new(WIDTH, PAGE),
        )?;
        Ok(())
    };
    let result = build();
    if result.is_err() {
        let _ = window.destroy();
    }
    result.map(|_| window)
}
