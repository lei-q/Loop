//! What the 手机 page shows about a device beyond its row in `phone`: system, language, carrier,
//! battery, storage, network, and the versions of the apps Loop's skills drive (checked against
//! the versions each skill was verified on). One `adb shell` call runs `PROBE`; `parse` reads it.

use crate::skill::Skill;
use serde::Serialize;

/// Apps the 手机 page reports on: package, name, region (cn / gl / "").
pub const KNOWN_APPS: &[(&str, &str, &str)] = &[
    ("com.xingin.xhs", "小红书", "cn"),
    ("com.ss.android.ugc.aweme", "抖音", "cn"),
    ("com.tencent.mm", "微信", "cn"),
    ("com.zhiliaoapp.musically", "TikTok", "gl"),
    ("com.instagram.android", "Instagram", "gl"),
    ("com.whatsapp", "WhatsApp", "gl"),
];

/// Shell for the phone; key=value lines (see `parse`).
pub fn probe_script() -> String {
    let pkgs: Vec<&str> = KNOWN_APPS.iter().map(|a| a.0).collect();
    format!(
        r#"echo "brand=$(getprop ro.product.brand)"
echo "model=$(getprop ro.product.model)"
echo "market=$(getprop ro.product.marketname)|$(getprop ro.vendor.oplus.market.name)|$(getprop ro.product.vendor.marketname)|$(getprop ro.product.odm.marketname)"
echo "android=$(getprop ro.build.version.release)"
echo "sdk=$(getprop ro.build.version.sdk)"
echo "rom=$(getprop ro.build.display.id)"
echo "locale=$(getprop persist.sys.locale)|$(getprop ro.product.locale)"
echo "tz=$(getprop persist.sys.timezone)"
echo "carrier=$(getprop gsm.operator.alpha)"
dumpsys battery 2>/dev/null | grep -E 'level:|powered:' | sed 's/^ */bat:/'
echo "df=$(df -k /data 2>/dev/null | tail -1)"
echo "screen=$(wm size 2>/dev/null | tail -1)"
echo "net=$(dumpsys connectivity 2>/dev/null | grep -m1 -oE 'ni\{{[A-Z_]+ CONNECTED')"
for p in {}; do v=$(dumpsys package $p 2>/dev/null | grep -m1 versionName= | sed 's/.*versionName=//'); [ -n "$v" ] && echo "app=$p|$v"; done
true"#,
        pkgs.join(" ")
    )
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub package: String,
    pub name: String,
    pub region: String,
    pub version: String,
    /// Skills that drive this app.
    pub skills: Vec<String>,
    /// The versions those skills were verified on (e.g. ">=8.0").
    pub verified_range: String,
    /// Whether `version` is inside every skill's range (None = no skill uses the app).
    pub verified: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub brand: String,
    pub model: String,
    /// The name people know (OPPO A57 5G), when the phone says it.
    pub market_name: String,
    pub android: String,
    pub sdk: u32,
    pub rom: String,
    pub locale: String,
    pub timezone: String,
    pub carrier: String,
    pub battery: Option<u8>,
    pub charging: bool,
    pub storage_total: Option<u64>,
    pub storage_free: Option<u64>,
    pub screen: String,
    /// wifi | cellular | ethernet | ""
    pub network: String,
    pub apps: Vec<AppInfo>,
}

pub fn parse(out: &str, skills: &[Skill]) -> DeviceInfo {
    let mut d = DeviceInfo::default();
    let first = |v: &str| v.split('|').map(str::trim).find(|x| !x.is_empty()).unwrap_or("").to_string();
    for line in out.lines() {
        let line = line.trim_end();
        if let Some(b) = line.strip_prefix("bat:") {
            let (k, v) = b.split_once(':').map(|(k, v)| (k.trim(), v.trim())).unwrap_or(("", ""));
            if k == "level" {
                d.battery = v.parse().ok();
            } else if k.ends_with("powered") && v == "true" {
                d.charging = true;
            }
            continue;
        }
        let Some((k, v)) = line.split_once('=') else { continue };
        let v = v.trim();
        match k {
            "brand" => d.brand = v.into(),
            "model" => d.model = v.into(),
            "market" => d.market_name = first(v),
            "android" => d.android = v.into(),
            "sdk" => d.sdk = v.parse().unwrap_or(0),
            "rom" => d.rom = v.into(),
            "locale" => d.locale = first(v),
            "tz" => d.timezone = v.into(),
            // No SIM: "" or ","
            "carrier" => d.carrier = v.split(',').map(str::trim).filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" / "),
            "df" => {
                // Filesystem 1K-blocks Used Available Use% Mounted
                let cols: Vec<&str> = v.split_whitespace().collect();
                if cols.len() >= 4 {
                    d.storage_total = cols[1].parse::<u64>().ok().map(|k| k * 1024);
                    d.storage_free = cols[3].parse::<u64>().ok().map(|k| k * 1024);
                }
            }
            "screen" => d.screen = v.rsplit(':').next().unwrap_or("").trim().to_string(),
            "net" => {
                d.network = match v.trim_start_matches("ni{").split_whitespace().next().unwrap_or("") {
                    "WIFI" => "wifi",
                    "MOBILE" | "CELLULAR" => "cellular",
                    "ETHERNET" => "ethernet",
                    _ => "",
                }
                .into()
            }
            "app" => {
                if let Some((pkg, ver)) = v.split_once('|') {
                    d.apps.push(app_info(pkg, ver, skills));
                }
            }
            _ => {}
        }
    }
    d
}

fn app_info(pkg: &str, version: &str, skills: &[Skill]) -> AppInfo {
    let (name, region) = KNOWN_APPS.iter().find(|a| a.0 == pkg).map(|a| (a.1, a.2)).unwrap_or((pkg, ""));
    let using: Vec<&Skill> = skills.iter().filter(|s| s.app == pkg).collect();
    let mut ranges: Vec<String> = using.iter().map(|s| s.app_versions.trim().to_string()).filter(|r| !r.is_empty() && r != "*").collect();
    ranges.sort();
    ranges.dedup();
    AppInfo {
        package: pkg.into(),
        name: name.into(),
        region: region.into(),
        version: version.trim().into(),
        skills: using.iter().map(|s| if s.title.is_empty() { s.id.clone() } else { s.title.clone() }).collect(),
        verified: if using.is_empty() { None } else { Some(using.iter().all(|s| version_ok(&s.app_versions, version))) },
        verified_range: ranges.join("，"),
    }
}

fn nums(v: &str) -> Vec<u64> {
    v.trim().split(|c: char| c == '.' || c == '-' || c == '_').map_while(|p| p.chars().take_while(char::is_ascii_digit).collect::<String>().parse().ok()).collect()
}

fn cmp(a: &[u64], b: &[u64]) -> std::cmp::Ordering {
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x.cmp(&y);
        }
    }
    std::cmp::Ordering::Equal
}

/// `">=8.50 <8.60"`, `"*"` and the like against a version name like `8.63.1`.
pub fn version_ok(range: &str, version: &str) -> bool {
    use std::cmp::Ordering::*;
    let v = nums(version);
    if v.is_empty() {
        return false;
    }
    range.split_whitespace().filter(|c| *c != "*").all(|c| {
        let (op, rest) = ["<=", ">=", "<", ">", "="].iter().find_map(|op| c.strip_prefix(op).map(|r| (*op, r))).unwrap_or(("=", c));
        let o = cmp(&v, &nums(rest));
        match op {
            ">=" => o != Less,
            ">" => o == Greater,
            "<=" => o != Greater,
            "<" => o == Less,
            _ => o == Equal,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // An OPPO A57 5G (ColorOS, Android 14) without a SIM card, as `probe_script` reports it.
    const OPPO: &str = "brand=OPPO
model=PFTM20
market=|OPPO A57 5G||
android=14
sdk=34
rom=PFTM20_14.0.0.2400(CN01)
locale=zh-CN|zh-CN
tz=Asia/Shanghai
carrier=,
bat:AC powered: false
bat:USB powered: true
bat:Wireless powered: false
bat:level: 100
df=/dev/block/dm-63 236247008 27425232 208352128  12% /data/user/0
screen=Physical size: 720x1612
net=ni{WIFI CONNECTED
app=com.xingin.xhs|8.63.1
app=com.tencent.mm|8.0.80
";

    fn skill(app: &str, range: &str) -> Skill {
        Skill::parse(&format!("id: xhs.t\napp: {app}\napp_versions: \"{range}\"\nversion: 1\ntitle: 读数据\nsteps: []\n")).unwrap()
    }

    #[test]
    fn reads_a_real_phone() {
        let d = parse(OPPO, &[skill("com.xingin.xhs", ">=8.0")]);
        assert_eq!((d.brand.as_str(), d.market_name.as_str(), d.android.as_str(), d.sdk), ("OPPO", "OPPO A57 5G", "14", 34));
        assert_eq!((d.locale.as_str(), d.timezone.as_str(), d.carrier.as_str()), ("zh-CN", "Asia/Shanghai", ""));
        assert_eq!((d.battery, d.charging), (Some(100), true));
        assert_eq!(d.storage_free, Some(208352128 * 1024));
        assert_eq!((d.screen.as_str(), d.network.as_str()), ("720x1612", "wifi"));
        let xhs = &d.apps[0];
        assert_eq!((xhs.name.as_str(), xhs.version.as_str(), xhs.verified), ("小红书", "8.63.1", Some(true)));
        assert_eq!(xhs.skills, ["读数据"]);
        assert_eq!(d.apps[1].verified, None, "no skill uses 微信");
    }

    #[test]
    fn version_ranges() {
        assert!(version_ok(">=8.50 <8.60", "8.55.2"));
        assert!(!version_ok(">=8.50 <8.60", "8.63.1"));
        assert!(version_ok("*", "1.0"));
        assert!(version_ok(">=8.0", "8.63.1"));
        assert!(!version_ok(">=8.0", "7.99"));
        assert!(version_ok("<=8.6", "8.6.0"));
        assert!(!version_ok(">=8.0", "beta"));
    }
}
