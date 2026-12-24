// Tiện ích tiếng Việt 🇻🇳 — dòng này có emoji và dấu.

/** Bỏ dấu tiếng Việt: "Đơn hàng" -> "Don hang". */
export function boDau(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D");
}

const chao = "Xin chào 👋🏽 thế giới 🌏";

// Định dạng tiền: 1500000 -> "1.500.000 ₫"
export const dinhDangTien = (n: number) => `${n.toLocaleString("vi-VN")} ₫ ${chao.length}`;
