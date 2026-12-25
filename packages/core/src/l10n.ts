/**
 * Ngôn ngữ giao diện: tiếng Việt hoặc tiếng Anh. Thuần TypeScript, chạy được ở extension, webview và CLI.
 *
 * Mỗi chuỗi hiển thị viết kèm cả hai bản tại chỗ: `L('Quét lại', 'Rescan')`.
 * Mặc định là tiếng Việt để kết quả cũ (và test) không đổi; extension, webview và CLI
 * gọi `setLang` một lần lúc khởi động.
 */

export type Lang = 'vi' | 'en';

let current: Lang = 'vi';

export function setLang(lang: Lang): void {
  current = lang;
}

export function getLang(): Lang {
  return current;
}

/** Chọn chuỗi theo ngôn ngữ hiện tại. */
export function L(vi: string, en: string): string {
  return current === 'en' ? en : vi;
}

/** Locale bắt đầu bằng "vi" (vi, vi-VN, vi_VN.UTF-8) là tiếng Việt; còn lại, kể cả không rõ, là tiếng Anh. */
export function langFromLocale(locale: string | undefined | null): Lang {
  return locale && /^vi([-_.@]|$)/i.test(locale.trim()) ? 'vi' : 'en';
}

/** Đọc giá trị người dùng chọn ("vi", "en", "auto"...); trả undefined nếu là auto hoặc không hợp lệ. */
export function parseLang(value: unknown): Lang | undefined {
  return value === 'vi' || value === 'en' ? value : undefined;
}

/** Số đếm tiếng Anh: plural(1, 'file') = "1 file", plural(3, 'file') = "3 files". Tiếng Việt không cần. */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
