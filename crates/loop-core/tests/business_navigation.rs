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
    let scenario = fs::read_to_string(&file).unwrap();
    if cmd.starts_with("dumpsys window") {
        let activity = if scenario.starts_with("qq-") {
            "com.tencent.mobileqq/.activity.SplashActivity"
        } else {
            "chat.app/.Main"
        };
        println!("mCurrentFocus=Window{{123 u0 {activity}}}");
    } else if cmd.starts_with("CLASSPATH=") {
        qq_reader(&file, scenario.lines().next().unwrap());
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

// Simulate a group moving into Alice's old position before the reader acts.
fn qq_reader(file: &std::path::Path, scenario: &str) {
    let mut trace = fs::OpenOptions::new().append(true).open(file).unwrap();
    let mut requests = 0;
    let mut opened = false;
    println!("LRD READY 1");
    for line in std::io::stdin().lines() {
        match line.unwrap().as_str() {
            "quit" => return,
            "dump-full" => {
                let nodes = if opened {
                    let title = if scenario == "qq-wrong" {
                        "Group"
                    } else {
                        "Alice"
                    };
                    format!(
                        r#"<node package="com.tencent.mobileqq" text="{title}" bounds="[300,50][600,120]"/>
                    <node package="com.tencent.mobileqq" class="android.widget.EditText" bounds="[30,1500][800,1600]"/>"#
                    )
                } else {
                    let (a, b) = if requests == 0 {
                        (400, 600)
                    } else {
                        (600, 400)
                    };
                    format!(
                        r#"<node package="com.tencent.mobileqq" resource-id="aua" content-desc="Alice, today" bounds="[0,{a}][1000,{}]"/>
                    <node package="com.tencent.mobileqq" resource-id="aua" content-desc="Group, today" bounds="[0,{b}][1000,{}]"/>"#,
                        a + 200,
                        b + 200
                    )
                };
                let xml = format!(
                    r#"<hierarchy><node package="com.tencent.mobileqq" bounds="[0,0][1000,2000]">{nodes}</node></hierarchy>"#
                );
                println!("LRD OK {}\n{xml}", xml.len());
            }
            "open-qq-recent com.tencent.mobileqq QWxpY2U=" => {
                requests += 1;
                writeln!(trace, "open Alice").unwrap();
                match scenario {
                    "qq-moved" if requests == 1 => println!("LRD STALE"),
                    "qq-duplicate" => println!("LRD AMBIGUOUS"),
                    "qq-lost" => return,
                    _ => {
                        opened = true;
                        println!("LRD OPENED");
                    }
                }
            }
            _ => panic!("unexpected reader command"),
        }
    }
}

fn main() {
    let args: Vec<_> = env::args().collect();
    if args.get(1).is_some_and(|arg| arg == "-s") {
        if args[3] == "push" {
            return;
        }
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

    reader::set_enabled(true);
    let mut qq = expected;
    qq.package = "com.tencent.mobileqq".into();
    for scenario in ["qq-moved", "qq-wrong", "qq-duplicate", "qq-lost"] {
        let file = trace(&serial);
        fs::write(&file, format!("{scenario}\n")).unwrap();
        let result = open_visible_conversation(&dev, &mgr, &qq, || Ok(())).await;
        reader::stop(&serial).await;
        let actions = fs::read_to_string(&file).unwrap();
        fs::remove_file(file).unwrap();
        let mut wanted = vec![scenario, "input keyevent 224", "open Alice"];
        match scenario {
            "qq-moved" => {
                wanted.push("open Alice");
                assert_eq!(result.unwrap(), qq);
            }
            "qq-wrong" => assert!(result.unwrap_err().contains("不一致")),
            "qq-duplicate" => assert!(result.unwrap_err().contains("同名")),
            _ => assert!(result.is_err()),
        }
        assert_eq!(actions.lines().collect::<Vec<_>>(), wanted);
        println!("PASS {scenario}, no coordinate taps or writes");
    }
}
