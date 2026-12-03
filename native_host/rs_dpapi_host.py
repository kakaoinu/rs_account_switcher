"""RED STONE アカウント切替: 補助プログラム（Native Messaging ホスト）

1. Windows の DPAPI（CryptProtectData / CryptUnprotectData）で文字列を暗号化・復号する。
   暗号化したデータは、同じ Windows ユーザーでログインしている間しか復号できない。
2. GitHub から最新版をダウンロードし、拡張機能のフォルダを上書きする。

拡張機能からのメッセージ（JSON）
  {"cmd": "ping"}                  -> {"ok": true, "version": "2"}
  {"cmd": "encrypt", "text": "..."} -> {"ok": true, "data": "<base64>"}
  {"cmd": "decrypt", "data": "..."} -> {"ok": true, "text": "..."}
  {"cmd": "update", "repo": "owner/name", "branch": "main"} -> {"ok": true, "version": "x.y.z"}

標準ライブラリのみ使用。
"""

import base64
import ctypes
import io
import json
import os
import re
import struct
import sys
import urllib.error
import urllib.request
import zipfile
from ctypes import wintypes

VERSION = "2"

# 拡張機能のフォルダ（このファイルは <拡張機能>/native_host/ にある）
EXT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# 上書きしないもの
SKIP_TOP = {".git", ".github"}


class UpdateError(Exception):
    """利用者に見せてよいメッセージを持つエラー"""

# この拡張機能専用の追加エントロピー（他のアプリが同じユーザー権限で
# CryptUnprotectData を呼んでも、これを知らなければ復号できない）
ENTROPY = b"rs_account_switcher/credentials/v1"

CRYPTPROTECT_UI_FORBIDDEN = 0x01


class DATA_BLOB(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]


crypt32 = ctypes.windll.crypt32
kernel32 = ctypes.windll.kernel32
kernel32.LocalFree.argtypes = [ctypes.c_void_p]
kernel32.LocalFree.restype = ctypes.c_void_p


def _blob(data: bytes):
    buf = ctypes.create_string_buffer(data, len(data))
    return DATA_BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))), buf


def _take(blob: DATA_BLOB) -> bytes:
    try:
        return ctypes.string_at(blob.pbData, blob.cbData)
    finally:
        kernel32.LocalFree(ctypes.cast(blob.pbData, ctypes.c_void_p))


def protect(data: bytes) -> bytes:
    src, _keep1 = _blob(data)
    ent, _keep2 = _blob(ENTROPY)
    out = DATA_BLOB()
    if not crypt32.CryptProtectData(
        ctypes.byref(src), None, ctypes.byref(ent), None, None,
        CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(out)
    ):
        raise OSError(ctypes.GetLastError(), "CryptProtectData failed")
    return _take(out)


def unprotect(data: bytes) -> bytes:
    src, _keep1 = _blob(data)
    ent, _keep2 = _blob(ENTROPY)
    out = DATA_BLOB()
    if not crypt32.CryptUnprotectData(
        ctypes.byref(src), None, ctypes.byref(ent), None, None,
        CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(out)
    ):
        raise OSError(ctypes.GetLastError(), "CryptUnprotectData failed")
    return _take(out)


def update(repo, branch):
    """GitHub のブランチの ZIP をダウンロードし、拡張機能のフォルダを上書きする"""
    repo, branch = str(repo or ""), str(branch or "")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo) or any(p in (".", "..") for p in repo.split("/")):
        raise UpdateError("リポジトリの指定が正しくありません")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", branch) or branch in (".", ".."):
        raise UpdateError("ブランチの指定が正しくありません")
    if os.path.isdir(os.path.join(EXT_DIR, ".git")):
        raise UpdateError("Git で管理しているフォルダのため、自動では更新しません（git pull で更新してください）")

    url = f"https://codeload.github.com/{repo}/zip/refs/heads/{branch}"
    req = urllib.request.Request(url, headers={"User-Agent": "rs-account-switcher-updater"})
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            data = res.read()
    except (urllib.error.URLError, OSError):
        raise UpdateError("GitHub からダウンロードできませんでした")

    # ZIP の中身を確かめる（全ファイルが1つのフォルダの下にあり、外に出るパスがないこと）
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise UpdateError("ダウンロードしたファイルが壊れています")
    names = [n for n in zf.namelist() if not n.endswith("/")]
    if not names:
        raise UpdateError("ダウンロードしたファイルが空です")
    root = names[0].split("/")[0] + "/"
    files = {}
    for n in names:
        if not n.startswith(root):
            raise UpdateError("ダウンロードしたファイルの構成が正しくありません")
        rel = n[len(root):]
        parts = rel.split("/")
        if any(p in ("", ".", "..") or ":" in p or "\\" in p for p in parts):
            raise UpdateError("ダウンロードしたファイルに不正なファイル名があります")
        if parts[0] in SKIP_TOP:
            continue
        files[rel] = zf.read(n)

    try:
        version = json.loads(files["manifest.json"].decode("utf-8"))["version"]
    except Exception:
        raise UpdateError("ダウンロードしたファイルに manifest.json がありません")

    # 上書きする（失敗したら、書き換えたファイルを元に戻す）
    backup = []
    try:
        for rel, content in files.items():
            dest = os.path.join(EXT_DIR, *rel.split("/"))
            old = None
            if os.path.isfile(dest):
                with open(dest, "rb") as f:
                    old = f.read()
                if old == content:
                    continue
            backup.append((dest, old))
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as f:
                f.write(content)
    except OSError:
        for dest, old in reversed(backup):
            try:
                if old is None:
                    os.remove(dest)
                else:
                    with open(dest, "wb") as f:
                        f.write(old)
            except OSError:
                pass
        raise UpdateError("ファイルを書き換えられなかったため、元に戻しました")

    return version


def read_message():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    (length,) = struct.unpack("<I", raw)
    return json.loads(sys.stdin.buffer.read(length).decode("utf-8"))


def send_message(obj):
    data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def handle(msg):
    cmd = msg.get("cmd") if isinstance(msg, dict) else None
    if cmd == "ping":
        return {"ok": True, "version": VERSION}
    if cmd == "encrypt":
        enc = protect(str(msg.get("text", "")).encode("utf-8"))
        return {"ok": True, "data": base64.b64encode(enc).decode("ascii")}
    if cmd == "decrypt":
        dec = unprotect(base64.b64decode(str(msg.get("data", ""))))
        return {"ok": True, "text": dec.decode("utf-8")}
    if cmd == "update":
        return {"ok": True, "version": update(msg.get("repo"), msg.get("branch"))}
    return {"ok": False, "error": "unknown command"}


def main():
    msg = read_message()
    if msg is None:
        return
    try:
        send_message(handle(msg))
    except UpdateError as e:
        send_message({"ok": False, "error": str(e)})
    except Exception as e:  # エラー内容に平文が含まれないよう、種類だけ返す
        send_message({"ok": False, "error": type(e).__name__})


if __name__ == "__main__":
    main()
