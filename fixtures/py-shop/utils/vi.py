# Tiện ích tiếng Việt 🇻🇳 — dòng này có emoji và dấu.
import unicodedata


def bo_dau(s):
    """Bỏ dấu: "Đơn hàng" -> "Don hang" 👍"""
    s = unicodedata.normalize("NFD", s)
    return "".join(c for c in s if unicodedata.category(c) != "Mn").replace("đ", "d")


CHAO = "Xin chào 👋🏽 thế giới 🌏"


def dinh_dang_tien(n):
    return f"{n:,} ₫ {len(CHAO)}"
