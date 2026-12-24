"""Add the app-group Share Extension to a freshly generated Tauri iOS project."""
import json
import plistlib
import subprocess
from pathlib import Path
import yaml

ROOT = Path(__file__).resolve().parents[1]
GROUP = "group.com.loop.mobile"


def configure(folder, version):
    spec = folder / "project.yml"
    project = yaml.safe_load(spec.read_text(encoding="utf8"))
    host = next(t for t in project["targets"].values()
                if t["type"] == "application" and t["platform"] == "iOS")
    app_ent = host.setdefault("entitlements", {"path": "Loop.entitlements"})
    groups = app_ent.setdefault("properties", {}).setdefault("com.apple.security.application-groups", [])
    if GROUP not in groups:
        groups.append(GROUP)
    deps = host.setdefault("dependencies", [])
    if not any(d.get("target") == "LoopShare" for d in deps):
        deps.append({"target": "LoopShare", "embed": True})
    plist = {
        "CFBundleDisplayName": "Loop",
        "CFBundleExecutable": "$(EXECUTABLE_NAME)",
        "CFBundleIdentifier": "$(PRODUCT_BUNDLE_IDENTIFIER)",
        "CFBundlePackageType": "XPC!",
        "CFBundleVersion": "$(CURRENT_PROJECT_VERSION)",
        "CFBundleShortVersionString": "$(MARKETING_VERSION)",
        "NSExtension": {
            "NSExtensionPointIdentifier": "com.apple.share-services",
            "NSExtensionPrincipalClass": "$(PRODUCT_MODULE_NAME).ShareViewController",
            "NSExtensionAttributes": {"NSExtensionActivationRule": {
                "NSExtensionActivationSupportsImageWithMaxCount": 30,
                "NSExtensionActivationSupportsMovieWithMaxCount": 30,
                "NSExtensionActivationSupportsFileWithMaxCount": 30,
            }},
        },
    }
    (folder / "LoopShare.plist").write_bytes(plistlib.dumps(plist))
    base = host.get("settings", {}).get("base", {})
    project["targets"]["LoopShare"] = {
        "type": "app-extension", "platform": "iOS", "deploymentTarget": "14.0",
        "sources": [{"path": "../../ios/ShareViewController.swift"}],
        "entitlements": {"path": "LoopShare.entitlements",
                         "properties": {"com.apple.security.application-groups": [GROUP]}},
        "settings": {"base": {
            "PRODUCT_BUNDLE_IDENTIFIER": "com.loop.mobile.share",
            "INFOPLIST_FILE": "LoopShare.plist", "SWIFT_VERSION": "5.0",
            "MARKETING_VERSION": base.get("MARKETING_VERSION", version),
            "CURRENT_PROJECT_VERSION": base.get("CURRENT_PROJECT_VERSION", "1"),
            "SKIP_INSTALL": "YES", "APPLICATION_EXTENSION_API_ONLY": "YES",
            "TARGETED_DEVICE_FAMILY": "1,2",
        }},
    }
    spec.write_text(yaml.safe_dump(project, sort_keys=False, allow_unicode=True), encoding="utf8")


if __name__ == "__main__":
    root = ROOT / "gen" / "apple"
    configure(root, json.loads((ROOT / "tauri.conf.json").read_text(encoding="utf8"))["version"])
    subprocess.run(["xcodegen", "generate"], cwd=root, check=True)
