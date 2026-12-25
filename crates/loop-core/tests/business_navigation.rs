//! The test executable doubles as a tiny ADB fixture. No phone or scrcpy required.
use loop_core::business::{Conversation, phone::open_visible_conversation};
use loop_device::{adb, device::Device, reader, scrcpy::SessionManager};
use std::{env, fs, io::Write, path::PathBuf, time::Instant};

fn trace(serial: &str) -> PathBuf {
    let id: u64 = serial.parse().unwrap();
    env::temp_dir().join(format!("loop-business-navigation-{id}.log"))
}

fn fixture(serial: &str, cmd: &str) {
    let file = trace(serial);
    if cmd.starts_with("dumpsys window") {
        println!("mCurrentFocus=Window{{123 u0 chat.app/.Main}}");
    } else if cmd.contains("uiautomator dump") {
        let actions = fs::read_to_string(file).unwrap();
        let nodes = if actions.contains("input tap") {
            r#"<node package="chat.app" text="Alice" bounds="[300,50][600,120]"/>
               <node package="chat.app" class="android.widget.EditText" bounds="[30,1500][800,1600]"/>"#
        } else if actions.contains("keyevent 4") {
            r#"<node package="chat.app" text="Alice" bounds="[200,400][600,500]"/>"#
        } else {
            r#"<node package="chat.app" text="Bob" bounds="[300,50][600,120]"/>
               <node package="chat.app" class="android.widget.EditText" bounds="[30,1500][800,1600]"/>"#
        };
        println!(
            r#"<hierarchy><node package="chat.app" bounds="[0,0][1000,2000]">{nodes}</node></hierarchy>"#
        );
    } else {
        let mut out = fs::OpenOptions::new().append(true).open(file).unwrap();
        writeln!(out, "{cmd}").unwrap();
    }
}

fn main() {
    let args: Vec<_> = env::args().collect();
    if args.get(1).is_some_and(|arg| arg == "-s") {
        assert_eq!(args[3], "shell");
        return fixture(&args[2], &args[4]);
    }
    adb::set_adb_path(Some(env::current_exe().unwrap()));
    reader::set_enabled(false);
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(check_navigation());
}

async fn check_navigation() {
    let serial = rand::random::<u64>().to_string();
    let file = trace(&serial);
    fs::File::create_new(&file).unwrap();
    let mgr = SessionManager::new("no-mirror-server".into());
    let dev = Device::new(&serial, mgr.clone());
    let expected: Conversation = serde_json::from_value(serde_json::json!({
        "phoneId":"test","package":"chat.app","title":"Alice","lines":[],"empty":true,"focused":false
    })).unwrap();
    let start = Instant::now();
    let result = open_visible_conversation(&dev, &mgr, &expected, || Ok(())).await;
    let actions = fs::read_to_string(&file).unwrap();
    fs::remove_file(file).unwrap();
    assert_eq!(result.unwrap(), expected);
    assert_eq!(
        actions.lines().collect::<Vec<_>>(),
        [
            "input keyevent 224",
            "input keyevent 4",
            "input tap 400 450"
        ]
    );
    assert!(mgr.get(&serial).is_none());
    println!(
        "PASS switch via visible list in {:?}, one wake, no mirror startup",
        start.elapsed()
    );
}
