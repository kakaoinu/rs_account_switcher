"""RED STONE アカウント切替: パスワード暗号化用の補助プログラムを登録する

  python install.py              登録（拡張機能IDは自動で探す）
  python install.py --id <ID>    拡張機能IDを指定して登録
  python install.py --uninstall  登録を解除

Chrome / Edge / Brave の NativeMessagingHosts（HKEY_CURRENT_USER）に登録する。管理者権限は不要。
"""

import argparse
import json
import os
import sys
import winreg
from pathlib import Path

HOST_NAME = "com.rs_account_switcher.dpapi"
HERE = Path(__file__).resolve().parent
EXT_DIR = HERE.parent
HOST_SCRIPT = HERE / "rs_dpapi_host.py"
LAUNCHER = HERE / "rs_dpapi_host.bat"
HOST_MANIFEST = HERE / "host_manifest.json"

LOCAL = Path(os.environ.get("LOCALAPPDATA", ""))
BROWSERS = {
    "Chrome": (r"Software\Google\Chrome\NativeMessagingHosts", LOCAL / "Google" / "Chrome" / "User Data"),
    "Edge": (r"Software\Microsoft\Edge\NativeMessagingHosts", LOCAL / "Microsoft" / "Edge" / "User Data"),
    "Brave": (r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts", LOCAL / "BraveSoftware" / "Brave-Browser" / "User Data"),
}


def same_path(a, b):
    try:
        return os.path.normcase(os.path.realpath(a)) == os.path.normcase(os.path.realpath(b))
    except OSError:
        return False


def find_extension_ids():
    """ブラウザのプロファイル設定から、このフォルダを読み込んでいる拡張機能のIDを探す"""
    ids = set()
    for _name, (_reg, user_data) in BROWSERS.items():
        if not user_data.is_dir():
            continue
        for profile in user_data.iterdir():
            for fname in ("Secure Preferences", "Preferences"):
                f = profile / fname
                if not f.is_file():
                    continue
                try:
                    prefs = json.loads(f.read_text(encoding="utf-8"))
                except Exception:
                    continue
                settings = (prefs.get("extensions") or {}).get("settings") or {}
                for ext_id, info in settings.items():
                    path = (info or {}).get("path")
                    if path and same_path(path, EXT_DIR):
                        ids.add(ext_id)
    return sorted(ids)


def install(ext_ids):
    LAUNCHER.write_text(
        f'@echo off\r\n"{sys.executable}" "{HOST_SCRIPT}" %*\r\n', encoding="utf-8"
    )
    manifest = {
        "name": HOST_NAME,
        "description": "RED STONE アカウント切替: パスワード暗号化（Windows DPAPI）",
        "path": str(LAUNCHER),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{i}/" for i in ext_ids],
    }
    HOST_MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    for name, (reg, _ud) in BROWSERS.items():
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, rf"{reg}\{HOST_NAME}") as k:
            winreg.SetValueEx(k, "", 0, winreg.REG_SZ, str(HOST_MANIFEST))
        print(f"  {name} に登録しました")


def uninstall():
    for name, (reg, _ud) in BROWSERS.items():
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, rf"{reg}\{HOST_NAME}")
            print(f"  {name} の登録を解除しました")
        except FileNotFoundError:
            pass
    for f in (LAUNCHER, HOST_MANIFEST):
        try:
            f.unlink()
        except FileNotFoundError:
            pass


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--id", action="append", help="拡張機能ID（chrome://extensions に表示される32文字）")
    p.add_argument("--uninstall", action="store_true")
    args = p.parse_args()

    if args.uninstall:
        uninstall()
        print("完了しました")
        return 0

    ids = args.id or find_extension_ids()
    if not ids:
        print("拡張機能IDが見つかりませんでした。")
        print("先にブラウザで拡張機能を読み込むか、--id でIDを指定してください。")
        return 1
    print("拡張機能ID: " + ", ".join(ids))
    install(ids)
    print("完了しました。拡張機能のポップアップを開き直すと、保存済みのパスワードが暗号化されます。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
