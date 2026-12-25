use super::*;
use std::{fs, sync::Mutex};

const EMPTY: &str = "package:android\n";
const READY: &str = "package:android\r\npackage:io.appium.uiautomator2.server\r\npackage:io.appium.uiautomator2.server.test\r\ninstrumentation:io.appium.uiautomator2.server.test/androidx.test.runner.AndroidJUnitRunner (target=io.appium.uiautomator2.server)\r\n";

#[test]
fn cache_expires_on_disconnect_or_rebinding() -> Result<()> {
    let store = loop_core::Store::memory()?;
    loop_core::spaces::add_phone(&store, "A", "cn", "测试手机", None)?;
    let phones = loop_core::view::phones(&store)?;
    let phone = phones.iter().find(|p| p.serial == "A").unwrap();
    for status in ["error", "ready", "installing"] {
        let mut view = json!({"phoneSetup":{"A":{"id":phone.id,"status":status}}});
        assert!(!retain_connected(&mut view, &[phone]));
        assert!(retain_connected(&mut view, &[]));
        assert!(view["phoneSetup"]["A"].is_null());
        view["phoneSetup"]["A"] = json!({"id":"old"});
        assert!(retain_connected(&mut view, &[phone]));
    }
    Ok(())
}

#[tokio::test]
async fn ready_phone_only_checks_and_invalid_data_never_installs() {
    for (output, ok) in [
        (READY, true),
        ("", false),
        ("Error: device offline", false),
        (READY.split("instrumentation").next().unwrap(), false),
    ] {
        let result = prepare(None, |action| async move {
            assert!(matches!(action, Action::Check));
            Ok(output.to_owned())
        })
        .await;
        assert_eq!(result.is_ok(), ok);
    }
    assert_eq!(
        missing(&format!("{EMPTY}package:{TEST}\n")).unwrap(),
        [true, false]
    );
    assert!(
        missing(&format!("{EMPTY}--disabled--\r\npackage:{TEST}\r\n"))
            .unwrap_err()
            .is::<Disabled>()
    );
}

#[tokio::test]
async fn task_waits_for_preparation_on_its_own_phone() {
    let serial = "sma-preparation-A";
    let preflight = reader::read_permit(serial).unwrap();
    let task = tokio::spawn(reader::exclusive(serial));
    tokio::task::yield_now().await;
    assert!(!task.is_finished());
    assert!(reader::read_permit("sma-preparation-B").is_ok());
    drop(preflight);
    let _lease = timeout(Duration::from_secs(2), task)
        .await
        .unwrap()
        .unwrap();
    assert!(reader::read_permit(serial).is_err());
}

#[tokio::test]
async fn installs_only_missing_apks_and_verifies_the_result() -> Result<()> {
    let dir = std::env::temp_dir().join(loop_core::runlog::new_id("loop-sma-apks"));
    for nested in [true, false] {
        let driver = dir
            .join(if nested { "nested" } else { "flat" })
            .join("node_modules/appium-uiautomator2-driver");
        let modules = if nested {
            driver.join("node_modules")
        } else {
            driver.parent().unwrap().to_owned()
        };
        let server = modules.join("appium-uiautomator2-server");
        fs::create_dir_all(server.join("apks"))?;
        fs::write(
            server.join("package.json"),
            br#"{"name":"appium-uiautomator2-server","version":"7.7.1"}"#,
        )?;
        let files = apks(&driver)?;
        for file in &files {
            fs::write(file, [])?;
        }
        for (initial, expected) in [
            (EMPTY.to_string(), files.to_vec()),
            (format!("{EMPTY}package:{SERVER}\n"), vec![files[1].clone()]),
            (format!("{EMPTY}package:{TEST}\n"), vec![files[0].clone()]),
        ] {
            let calls = Mutex::new(Vec::new());
            let simulate = |action| {
                let mut calls = calls.lock().unwrap();
                let output = match action {
                    Action::Check if calls.is_empty() => initial.as_str(),
                    Action::Check => READY,
                    Action::Install(path) => {
                        calls.push(path);
                        "Performing Streamed Install\nSuccess\n"
                    }
                };
                std::future::ready(Ok(output.into()))
            };
            prepare(Some(&driver), simulate).await?;
            prepare(Some(&driver), simulate).await?;
            assert_eq!(*calls.lock().unwrap(), expected);
        }
        for (result, reason) in [
            ("Success", "未启用"),
            ("Failure [INSTALL_FAILED_USER_RESTRICTED]", "手机拒绝"),
        ] {
            let err = prepare(Some(&driver), |action| async move {
                Ok(match action {
                    Action::Check => EMPTY,
                    Action::Install(_) => result,
                }
                .into())
            })
            .await
            .unwrap_err();
            assert!(err.to_string().contains(reason), "{err}");
        }
    }
    fs::remove_dir_all(dir)?;
    Ok(())
}

#[tokio::test]
#[ignore = "只读验证指定手机和驱动目录，不执行安装或启动会话"]
async fn connected_phone_read_only() -> Result<()> {
    let serial = std::env::var("LOOP_CHECK_SERIAL")?;
    ensure!(sma_mcp::catalog::safe_serial(&serial));
    let driver = PathBuf::from(std::env::var_os("LOOP_CHECK_DRIVER").context("driver")?);
    ensure!(apks(&driver)?.iter().all(|file| file.is_file()));
    prepare(Some(&driver), |action| {
        run(&serial, action, &|| panic!("read only"))
    })
    .await
}
