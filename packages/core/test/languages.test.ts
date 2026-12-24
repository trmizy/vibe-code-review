import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RepoIndex } from '../src/node.js';
import { indexer } from './helpers.js';

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

async function repo(files: Record<string, string>): Promise<RepoIndex> {
  const root = mkdtempSync(join(tmpdir(), 'codemap-lang-'));
  temps.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return indexer().indexRepo(root);
}

const short = (id: string) => id.replace(/^[a-z]+:/, '');

/** Cạnh dạng `kind from -> to` (bỏ tiền tố loại node), lọc theo loại cạnh. */
function edges(index: RepoIndex, ...kinds: string[]): string[] {
  return index.edges
    .filter((e) => kinds.includes(e.kind))
    .map((e) => `${e.kind} ${short(e.from)} -> ${short(e.to)}${e.confidence === 'inferred' ? ' ?' : ''}`)
    .sort();
}

function symbols(index: RepoIndex, ...kinds: string[]): string[] {
  return index.nodes
    .filter((n) => kinds.includes(n.kind))
    .map((n) => `${n.kind} ${n.file}#${n.qualifiedName}`)
    .sort();
}

describe('Go', () => {
  it('tiền tố truyền qua hàm: users.Register(api.Group("/users")), nhiều tầng, cùng package', async () => {
    const index = await repo({
      'main.go': [
        'package main',
        '',
        'import (',
        '\t"github.com/gin-gonic/gin"',
        '\t"github.com/me/shop/users"',
        ')',
        '',
        'func main() {',
        '\tr := gin.Default()',
        '\tapi := r.Group("/api")',
        '\tusers.Register(api.Group("/users"))',
        '\tadmin(api)',
        '}',
        '',
        'func admin(g *gin.RouterGroup) {',
        '\tg.GET("/stats", stats)',
        '}',
        '',
        'func stats(c *gin.Context) {}',
      ].join('\n'),
      'users/routes.go': [
        'package users',
        '',
        'import "github.com/gin-gonic/gin"',
        '',
        'func Register(g *gin.RouterGroup) {',
        '\tg.GET("/", list)',
        '\tprofile(g.Group("/:id"))',
        '}',
        '',
        'func profile(g *gin.RouterGroup) {',
        '\tg.GET("/", show)',
        '}',
        '',
        'func Other(g *gin.RouterGroup) {',
        '\tg.GET("/", list)',
        '}',
        '',
        'func list(c *gin.Context) {}',
        'func show(c *gin.Context) {}',
      ].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual([
      'route main.go#GET /api/stats',
      'route users/routes.go#GET /',
      'route users/routes.go#GET /api/users',
      'route users/routes.go#GET /api/users/:id',
    ]);
  });

  it('package theo thư mục, import theo module path, method ở file khác, field của struct', async () => {
    const index = await repo({
      'go.mod': 'module github.com/me/shop\n',
      'internal/orders/service.go': [
        'package orders',
        '',
        'import "github.com/me/shop/internal/store"',
        '',
        '// Service xử lý đơn hàng.',
        'type Service struct {',
        '\trepo *store.Repo',
        '}',
        '',
        'func (s *Service) Create(id int) error {',
        '\tvalidate(id)',
        '\treturn s.repo.Save(id)',
        '}',
      ].join('\n'),
      'internal/orders/validate.go': ['package orders', '', 'func validate(id int) {}', '', 'func (s *Service) Cancel() { s.Create(1) }'].join('\n'),
      'internal/store/repo.go': ['package store', '', 'type Repo struct{}', '', 'func (r *Repo) Save(id int) error { return nil }'].join('\n'),
      'internal/orders/service_test.go': ['package orders', '', 'import "testing"', '', 'func TestCreate(t *testing.T) {', '\ts := &Service{}', '\ts.Create(1)', '}'].join('\n'),
    });
    expect(symbols(index, 'class', 'method')).toEqual([
      'class internal/orders/service.go#Service',
      'class internal/store/repo.go#Repo',
      'method internal/orders/service.go#Service.Create',
      'method internal/orders/validate.go#Service.Cancel',
      'method internal/store/repo.go#Repo.Save',
    ]);
    expect(edges(index, 'calls', 'tests')).toEqual([
      'calls internal/orders/service.go#Service.Create -> internal/orders/validate.go#validate',
      'calls internal/orders/service.go#Service.Create -> internal/store/repo.go#Repo.Save',
      'calls internal/orders/validate.go#Service.Cancel -> internal/orders/service.go#Service.Create',
      'tests internal/orders/service_test.go#TestCreate -> internal/orders/service.go#Service',
      'tests internal/orders/service_test.go#TestCreate -> internal/orders/service.go#Service.Create',
    ]);
    expect(edges(index, 'imports')).toContain('imports internal/orders/service.go -> internal/store/repo.go');
    expect(index.nodes.find((n) => n.qualifiedName === 'Service')?.doc).toBe('Service xử lý đơn hàng.');
  });

  it('route Gin (Group), net/http 1.22, chi Route, gorilla Methods; GORM và SQL', async () => {
    const index = await repo({
      'api/routes.go': [
        'package api',
        '',
        'import (',
        '\t"net/http"',
        '\t"github.com/gin-gonic/gin"',
        '\t"github.com/go-chi/chi/v5"',
        ')',
        '',
        'func Register(r *gin.Engine, h *Handler) {',
        '\tapi := r.Group("/api")',
        '\tv1 := api.Group("/v1")',
        '\tv1.GET("/orders/:id", h.GetOrder)',
        '\tv1.POST("/orders", auth, h.CreateOrder)',
        '\thttp.HandleFunc("GET /health", health)',
        '}',
        '',
        'func Chi(r chi.Router) {',
        '\tr.Route("/users", func(r chi.Router) {',
        '\t\tr.Get("/{id}", getUser)',
        '\t})',
        '}',
        '',
        'func health(w http.ResponseWriter, r *http.Request) {}',
        'func getUser(w http.ResponseWriter, r *http.Request) {}',
        'func auth(c *gin.Context) {}',
      ].join('\n'),
      'api/handler.go': [
        'package api',
        '',
        'import "gorm.io/gorm"',
        '',
        'type Handler struct { db *gorm.DB }',
        '',
        'type Order struct {',
        '\tgorm.Model',
        '\tTotal int',
        '}',
        '',
        'type AuditLog struct {',
        '\tID int `gorm:"primaryKey"`',
        '}',
        '',
        'func (AuditLog) TableName() string { return "audit_log" }',
        '',
        'func (h *Handler) GetOrder(c *gin.Context) {',
        '\tvar o Order',
        '\th.db.First(&o, c.Param("id"))',
        '}',
        '',
        'func (h *Handler) CreateOrder(c *gin.Context) {',
        '\th.db.Create(&Order{Total: 1})',
        '\th.db.Model(&AuditLog{}).Create(map[string]any{})',
        '\th.db.Exec("UPDATE orders SET total = 0")',
        '}',
      ].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual([
      'route api/routes.go#GET /api/v1/orders/:id',
      'route api/routes.go#GET /health',
      'route api/routes.go#GET /users/{id}',
      'route api/routes.go#POST /api/v1/orders',
    ]);
    expect(edges(index, 'handles', 'uses').filter((e) => e.includes('route:') || e.startsWith('handles') || e.startsWith('uses api/routes'))).toEqual([
      'handles api/routes.go#GET /api/v1/orders/:id -> api/handler.go#Handler.GetOrder',
      'handles api/routes.go#GET /health -> api/routes.go#health',
      'handles api/routes.go#GET /users/{id} -> api/routes.go#getUser',
      'handles api/routes.go#POST /api/v1/orders -> api/handler.go#Handler.CreateOrder',
      'uses api/routes.go#POST /api/v1/orders -> api/routes.go#auth',
    ]);
    expect(index.nodes.filter((n) => n.kind === 'table').map((n) => n.name).sort()).toEqual(['audit_log', 'orders']);
    expect(edges(index, 'reads', 'writes')).toEqual([
      'reads api/handler.go#Handler.GetOrder -> orders',
      'writes api/handler.go#Handler.CreateOrder -> audit_log',
      'writes api/handler.go#Handler.CreateOrder -> orders',
    ]);
  });
});

describe('Java', () => {
  it('Spring: controller + service + repository (Spring Data) + entity; import, field inject, overload', async () => {
    const index = await repo({
      'src/main/java/com/shop/orders/OrderController.java': [
        'package com.shop.orders;',
        '',
        'import com.shop.orders.service.OrderService;',
        'import org.springframework.web.bind.annotation.*;',
        '',
        '/** API đơn hàng. */',
        '@RestController',
        '@RequestMapping("/api/orders")',
        'public class OrderController {',
        '    private final OrderService service;',
        '    public OrderController(OrderService service) { this.service = service; }',
        '',
        '    @GetMapping("/{id}")',
        '    public Order get(@PathVariable Long id) { return service.find(id); }',
        '',
        '    @PostMapping',
        '    public Order create(@RequestBody Order o) { return service.save(o); }',
        '',
        '    @RequestMapping(value = {"/a", "/b"}, method = RequestMethod.DELETE)',
        '    public void remove() { helper(); }',
        '',
        '    private void helper() {}',
        '}',
      ].join('\n'),
      'src/main/java/com/shop/orders/Order.java': [
        'package com.shop.orders;',
        '',
        'import jakarta.persistence.*;',
        '',
        '@Entity',
        '@Table(name = "orders")',
        'public class Order { }',
      ].join('\n'),
      'src/main/java/com/shop/orders/AuditEntry.java': ['package com.shop.orders;', '', '@Entity', 'public class AuditEntry { }'].join('\n'),
      'src/main/java/com/shop/orders/OrderRepository.java': [
        'package com.shop.orders;',
        '',
        'import org.springframework.data.jpa.repository.JpaRepository;',
        '',
        'public interface OrderRepository extends JpaRepository<Order, Long> {}',
      ].join('\n'),
      'src/main/java/com/shop/orders/service/OrderService.java': [
        'package com.shop.orders.service;',
        '',
        'import com.shop.orders.*;',
        'import org.springframework.jdbc.core.JdbcTemplate;',
        '',
        'public class OrderService {',
        '    private final OrderRepository repo;',
        '    private JdbcTemplate jdbc;',
        '    public Order find(Long id) { return repo.findById(id).orElseThrow(); }',
        '    public Order save(Order o) {',
        '        jdbc.update("INSERT INTO audit_entry (x) VALUES (1)");',
        '        return repo.save(o);',
        '    }',
        '    public Order save(Order o, boolean flush) { return save(o); }',
        '}',
      ].join('\n'),
      'src/test/java/com/shop/orders/OrderControllerTest.java': [
        'package com.shop.orders;',
        '',
        'class OrderControllerTest {',
        '    private MockMvc mockMvc;',
        '    void getsOrder() throws Exception { mockMvc.perform(get("/api/orders/1")); }',
        '}',
      ].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual([
      'route src/main/java/com/shop/orders/OrderController.java#DELETE /api/orders/a',
      'route src/main/java/com/shop/orders/OrderController.java#DELETE /api/orders/b',
      'route src/main/java/com/shop/orders/OrderController.java#GET /api/orders/{id}',
      'route src/main/java/com/shop/orders/OrderController.java#POST /api/orders',
    ]);
    const base = 'src/main/java/com/shop/orders/';
    expect(edges(index, 'calls', 'tests').map((e) => e.replaceAll(base, ''))).toEqual([
      'calls OrderController.java#OrderController.create -> service/OrderService.java#OrderService.save',
      'calls OrderController.java#OrderController.get -> service/OrderService.java#OrderService.find',
      'calls OrderController.java#OrderController.remove -> OrderController.java#OrderController.helper',
      'calls service/OrderService.java#OrderService.save~2 -> service/OrderService.java#OrderService.save',
      'tests src/test/java/com/shop/orders/OrderControllerTest.java#OrderControllerTest.getsOrder -> OrderController.java#GET /api/orders/{id} ?',
    ]);
    expect(edges(index, 'reads', 'writes').map((e) => e.replaceAll(base, ''))).toEqual([
      'reads service/OrderService.java#OrderService.find -> orders',
      'writes service/OrderService.java#OrderService.save -> audit_entry',
      'writes service/OrderService.java#OrderService.save -> orders',
    ]);
    expect(index.nodes.find((n) => n.qualifiedName === 'OrderController')?.doc).toBe('API đơn hàng.');
  });

  it('JAX-RS, Kafka listener + KafkaTemplate, Feign client', async () => {
    const index = await repo({
      'a/UserResource.java': [
        'package a;',
        'import jakarta.ws.rs.*;',
        '@Path("/users")',
        'public class UserResource {',
        '    @GET @Path("/{id}") public String get() { return ""; }',
        '    @POST public void create() {}',
        '}',
      ].join('\n'),
      'a/Events.java': [
        'package a;',
        'public class Events {',
        '    private KafkaTemplate<String, String> kafkaTemplate;',
        '    @KafkaListener(topics = "orders.created")',
        '    public void onCreated(String msg) {}',
        '    public void publish() { kafkaTemplate.send("orders.created", "x"); }',
        '}',
      ].join('\n'),
      'b/UsersClient.java': [
        'package b;',
        '@FeignClient(name = "users")',
        'public interface UsersClient {',
        '    @GetMapping("/users/{id}") String byId(@PathVariable String id);',
        '}',
      ].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual([
      'route a/Events.java#KAFKA orders.created',
      'route a/UserResource.java#GET /users/{id}',
      'route a/UserResource.java#POST /users',
    ]);
    expect(edges(index, 'calls').filter((e) => e.includes('#KAFKA') || e.includes('#GET'))).toEqual([
      'calls a/Events.java#Events.publish -> a/Events.java#KAFKA orders.created ?',
      'calls b/UsersClient.java#UsersClient.byId -> a/UserResource.java#GET /users/{id} ?',
    ]);
  });
});
