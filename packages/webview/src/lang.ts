import { setLang } from '@codemap/core';

// Extension đặt <html lang="vi|en"> theo setting codemap.language. Import file này đầu tiên trong main.ts.
setLang(document.documentElement.lang === 'vi' ? 'vi' : 'en');
