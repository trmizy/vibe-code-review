// Thứ tự import quan trọng: mock acquireVsCodeApi phải có trước khi main.ts chạy.
import './mock.js';
import '../src/main.js';
