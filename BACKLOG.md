# Backlog

Ý tưởng ngoài phạm vi giai đoạn đang làm. Ghi ngắn: ý tưởng, lý do, giai đoạn phát hiện.

## Từ giai đoạn 1

- Express chuỗi `app.route('/x').get(h).post(h)`: chưa nhận là route. (Giai đoạn 1)
- Gộp tiền tố khi mount router ở file khác (`app.use('/api', ordersRouter)`, `register_blueprint(url_prefix=...)`): cần biết liên kết giữa file, để giai đoạn 2. (Giai đoạn 1)
- NestJS (`@Controller('x')` + `@Get()`), Django `urls.py`, class-based view của Flask: chưa nhận là route. (Giai đoạn 1)
- `namespace`/`declare module` trong TS: hàm bên trong chưa được lấy. (Giai đoạn 1)
- Route path là biến hoặc regex (`router.get(PATHS.x, h)`, `/^\/x/`): bỏ qua. (Giai đoạn 1)
