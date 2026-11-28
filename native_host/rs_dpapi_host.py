"""RED STONE アカウント切替: パスワード暗号化用の Native Messaging ホスト

Windows の DPAPI（CryptProtectData / CryptUnprotectData）で文字列を暗号化・復号する。
暗号化したデータは、同じ Windows ユーザーでログインしている間しか復号できない。

拡張機能からのメッセージ（JSON）
  {"cmd": "ping"}                  -> {"ok": true, "version": "1"}
  {"cmd": "encrypt", "text": "..."} -> {"ok": true, "data": "<base64>"}
  {"cmd": "decrypt", "data": "..."} -> {"ok": true, "text": "..."}

標準ライブラリのみ使用。
"""

import base64
import ctypes
import json
import struct
import sys
from ctypes import wintypes

VERSION = "1"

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
    return {"ok": False, "error": "unknown command"}


def main():
    msg = read_message()
    if msg is None:
        return
    try:
        send_message(handle(msg))
    except Exception as e:  # エラー内容に平文が含まれないよう、種類だけ返す
        send_message({"ok": False, "error": type(e).__name__})


if __name__ == "__main__":
    main()
