import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RepoIndex } from '../src/node.js';
import { prepareSwiftSource } from '../src/parse/swift.js';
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

describe('C#', () => {
  it('controller + service + EF Core (DbSet, [Table]), namespace/using, minimal API, HttpClient', async () => {
    const index = await repo({
      'Shop.Api/Controllers/OrdersController.cs': [
        'using Microsoft.AspNetCore.Mvc;',
        'using Shop.Core.Services;',
        '',
        'namespace Shop.Api.Controllers;',
        '',
        '/// <summary>API đơn hàng.</summary>',
        '[ApiController]',
        '[Route("api/[controller]")]',
        'public class OrdersController : ControllerBase',
        '{',
        '    private readonly IOrderService _service;',
        '    public OrdersController(IOrderService service) { _service = service; }',
        '',
        '    [HttpGet("{id}")]',
        '    public IActionResult Get(int id) => Ok(_service.Find(id));',
        '',
        '    [HttpPost]',
        '    public IActionResult Create() { _service.Save(); return Ok(); }',
        '}',
      ].join('\n'),
      'Shop.Core/Services/OrderService.cs': [
        'using Shop.Core.Data;',
        '',
        'namespace Shop.Core.Services',
        '{',
        '    public interface IOrderService { object Find(int id); void Save(); }',
        '',
        '    public class OrderService : IOrderService',
        '    {',
        '        private readonly ShopDb _db;',
        '        public object Find(int id) => _db.Orders.Where(o => o.Id == id).First();',
        '        public void Save() { _db.Audit.Add(new AuditEntry()); _db.SaveChanges(); }',
        '    }',
        '}',
      ].join('\n'),
      'Shop.Core/Data/ShopDb.cs': [
        'using Microsoft.EntityFrameworkCore;',
        '',
        'namespace Shop.Core.Data;',
        '',
        'public class ShopDb : DbContext',
        '{',
        '    public DbSet<Order> Orders { get; set; }',
        '    public DbSet<AuditEntry> Audit { get; set; }',
        '}',
        '',
        '[Table("orders")]',
        'public class Order { public int Id { get; set; } }',
        '',
        'public class AuditEntry { }',
      ].join('\n'),
      'Shop.Api/Program.cs': [
        'var app = WebApplication.Create(args);',
        'var api = app.MapGroup("/api");',
        'api.MapGet("/health", () => "ok");',
        'app.Run();',
      ].join('\n'),
      'Shop.Web/OrdersClient.cs': [
        'namespace Shop.Web;',
        'public class OrdersClient',
        '{',
        '    private readonly HttpClient _http;',
        '    public Task<string> Load(int id) => _http.GetStringAsync($"api/Orders/{id}");',
        '}',
      ].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual([
      'route Shop.Api/Controllers/OrdersController.cs#GET /api/Orders/{id}',
      'route Shop.Api/Controllers/OrdersController.cs#POST /api/Orders',
      'route Shop.Api/Program.cs#GET /api/health',
    ]);
    expect(edges(index, 'calls')).toEqual([
      'calls Shop.Api/Controllers/OrdersController.cs#OrdersController.Create -> Shop.Core/Services/OrderService.cs#IOrderService.Save',
      'calls Shop.Api/Controllers/OrdersController.cs#OrdersController.Get -> Shop.Core/Services/OrderService.cs#IOrderService.Find',
      'calls Shop.Core/Services/OrderService.cs#OrderService.Save -> Shop.Core/Data/ShopDb.cs#AuditEntry',
      'calls Shop.Web/OrdersClient.cs#OrdersClient.Load -> Shop.Api/Controllers/OrdersController.cs#GET /api/Orders/{id} ?',
    ]);
    expect(edges(index, 'reads', 'writes')).toEqual([
      'reads Shop.Core/Services/OrderService.cs#OrderService.Find -> orders',
      'writes Shop.Core/Services/OrderService.cs#OrderService.Save -> Audit',
    ]);
    expect(index.nodes.find((n) => n.qualifiedName === 'OrdersController')?.doc).toBe('API đơn hàng.');
  });
});

describe('PHP', () => {
  it('Laravel: route (resource, group, chuỗi C@m), controller, Eloquent, DB::table, Job dispatch, feature test', async () => {
    const index = await repo({
      'routes/api.php': [
        '<?php',
        'use App\\Http\\Controllers\\OrderController;',
        'use Illuminate\\Support\\Facades\\Route;',
        '',
        "Route::get('/orders/{id}', [OrderController::class, 'show'])->middleware('auth');",
        "Route::prefix('admin')->group(function () {",
        "    Route::post('/users', 'UserController@store');",
        '});',
        "Route::apiResource('photos', OrderController::class);",
      ].join('\n'),
      'app/Http/Controllers/OrderController.php': [
        '<?php',
        'namespace App\\Http\\Controllers;',
        '',
        'use App\\Models\\Order;',
        'use App\\Jobs\\ShipOrder;',
        '',
        '/** Đơn hàng. */',
        'class OrderController extends Controller',
        '{',
        '    public function show($id)',
        '    {',
        '        $order = Order::findOrFail($id);',
        "        Order::where('id', $id)->update(['seen' => true]);",
        "        DB::table('audit_log')->insert([]);",
        '        ShipOrder::dispatch($order);',
        '        return $order;',
        '    }',
        '    public function index() {}',
        '}',
      ].join('\n'),
      'app/Http/Controllers/UserController.php': ['<?php', 'namespace App\\Http\\Controllers;', 'class UserController { public function store() {} }'].join('\n'),
      'app/Models/Order.php': ['<?php', 'namespace App\\Models;', 'use Illuminate\\Database\\Eloquent\\Model;', 'class Order extends Model {}'].join('\n'),
      'app/Jobs/ShipOrder.php': ['<?php', 'namespace App\\Jobs;', 'class ShipOrder { public function handle() {} }'].join('\n'),
      'tests/Feature/OrderTest.php': [
        '<?php',
        'class OrderTest extends TestCase',
        '{',
        "    public function test_show() { $this->getJson('/api/orders/1')->assertOk(); }",
        '}',
      ].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual([
      'route routes/api.php#DELETE /api/photos/{id}',
      'route routes/api.php#GET /api/orders/{id}',
      'route routes/api.php#GET /api/photos',
      'route routes/api.php#GET /api/photos/{id}',
      'route routes/api.php#POST /api/admin/users',
      'route routes/api.php#POST /api/photos',
      'route routes/api.php#PUT /api/photos/{id}',
    ]);
    expect(edges(index, 'handles')).toEqual([
      'handles routes/api.php#GET /api/orders/{id} -> app/Http/Controllers/OrderController.php#OrderController.show',
      'handles routes/api.php#GET /api/photos -> app/Http/Controllers/OrderController.php#OrderController.index',
      'handles routes/api.php#GET /api/photos/{id} -> app/Http/Controllers/OrderController.php#OrderController.show',
      'handles routes/api.php#POST /api/admin/users -> app/Http/Controllers/UserController.php#UserController.store',
    ]);
    expect(edges(index, 'reads', 'writes')).toEqual([
      'reads app/Http/Controllers/OrderController.php#OrderController.show -> orders',
      'writes app/Http/Controllers/OrderController.php#OrderController.show -> audit_log',
      'writes app/Http/Controllers/OrderController.php#OrderController.show -> orders',
    ]);
    expect(edges(index, 'calls', 'tests')).toEqual([
      'calls app/Http/Controllers/OrderController.php#OrderController.show -> app/Jobs/ShipOrder.php#ShipOrder.handle',
      'tests tests/Feature/OrderTest.php#OrderTest.test_show -> routes/api.php#GET /api/orders/{id} ?',
    ]);
  });

  it('Symfony #[Route] + Doctrine entity/repository', async () => {
    const index = await repo({
      'src/Controller/OrderController.php': [
        '<?php',
        'namespace App\\Controller;',
        'use App\\Repository\\OrderRepository;',
        'use Symfony\\Component\\Routing\\Attribute\\Route;',
        "#[Route('/api/orders')]",
        'class OrderController',
        '{',
        '    public function __construct(private OrderRepository $orders) {}',
        "    #[Route('/{id}', methods: ['GET'])]",
        '    public function show(int $id) { return $this->orders->find($id); }',
        '}',
      ].join('\n'),
      'src/Repository/OrderRepository.php': [
        '<?php',
        'namespace App\\Repository;',
        'use App\\Entity\\Order;',
        'class OrderRepository extends ServiceEntityRepository',
        '{',
        '    public function __construct(ManagerRegistry $registry) { parent::__construct($registry, Order::class); }',
        '}',
      ].join('\n'),
      'src/Entity/Order.php': [
        '<?php',
        'namespace App\\Entity;',
        'use Doctrine\\ORM\\Mapping as ORM;',
        '#[ORM\\Entity(repositoryClass: OrderRepository::class)]',
        "#[ORM\\Table(name: 'shop_orders')]",
        'class Order {}',
      ].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual(['route src/Controller/OrderController.php#GET /api/orders/{id}']);
    expect(edges(index, 'reads')).toEqual(['reads src/Controller/OrderController.php#OrderController.show -> shop_orders']);
  });
});

describe('Ruby', () => {
  it('Rails: routes (resources lồng, member, namespace, to:), controller, model ActiveRecord, job, request spec', async () => {
    const index = await repo({
      'config/routes.rb': [
        'Rails.application.routes.draw do',
        "  root 'home#index'",
        '  resources :orders, only: [:index, :show, :update] do',
        '    resources :items, only: [:index]',
        '    member do',
        '      post :cancel',
        '    end',
        '  end',
        '  namespace :api do',
        "    get 'health', to: 'health#check'",
        '  end',
        "  post '/login' => 'sessions#create'",
        'end',
      ].join('\n'),
      'app/controllers/orders_controller.rb': [
        '# Đơn hàng.',
        'class OrdersController < ApplicationController',
        '  before_action :load_order',
        '',
        '  def index',
        '    @orders = Order.where(paid: true).order(:id)',
        '  end',
        '',
        '  def show; end',
        '',
        '  def update',
        '    @order.update!(params[:order])',
        '    ShipOrderJob.perform_later(@order.id)',
        '  end',
        '',
        '  def cancel',
        '    OrderCanceller.new.call(@order)',
        '  end',
        '',
        '  private',
        '',
        '  def load_order',
        '    @order = Order.find(params[:id])',
        '  end',
        'end',
      ].join('\n'),
      'app/controllers/api/health_controller.rb': ['module Api', '  class HealthController < ApplicationController', '    def check; end', '  end', 'end'].join('\n'),
      'app/models/order.rb': ['class Order < ApplicationRecord', "  self.table_name = 'shop_orders'", 'end'].join('\n'),
      'app/jobs/ship_order_job.rb': ['class ShipOrderJob < ApplicationJob', '  def perform(id); end', 'end'].join('\n'),
      'app/services/order_canceller.rb': ['class OrderCanceller', '  def call(order)', '    order.cancel!', '  end', 'end'].join('\n'),
      'spec/requests/orders_spec.rb': ["RSpec.describe 'Orders' do", "  it 'lists' do", "    get '/orders'", '  end', 'end'].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual([
      'route config/routes.rb#GET /',
      'route config/routes.rb#GET /api/health',
      'route config/routes.rb#GET /orders',
      'route config/routes.rb#GET /orders/:id',
      'route config/routes.rb#GET /orders/:order_id/items',
      'route config/routes.rb#PATCH /orders/:id',
      'route config/routes.rb#POST /login',
      'route config/routes.rb#POST /orders/:id/cancel',
      'route config/routes.rb#PUT /orders/:id',
    ]);
    expect(edges(index, 'handles')).toEqual([
      'handles config/routes.rb#GET /api/health -> app/controllers/api/health_controller.rb#Api.HealthController.check',
      'handles config/routes.rb#GET /orders -> app/controllers/orders_controller.rb#OrdersController.index',
      'handles config/routes.rb#GET /orders/:id -> app/controllers/orders_controller.rb#OrdersController.show',
      'handles config/routes.rb#PATCH /orders/:id -> app/controllers/orders_controller.rb#OrdersController.update',
      'handles config/routes.rb#POST /orders/:id/cancel -> app/controllers/orders_controller.rb#OrdersController.cancel',
      'handles config/routes.rb#PUT /orders/:id -> app/controllers/orders_controller.rb#OrdersController.update',
    ]);
    expect(edges(index, 'reads', 'writes')).toEqual([
      'reads app/controllers/orders_controller.rb#OrdersController.index -> shop_orders',
      'reads app/controllers/orders_controller.rb#OrdersController.load_order -> shop_orders',
    ]);
    expect(edges(index, 'calls', 'tests', 'uses').filter((e) => !e.includes('table:') && !e.includes('-> shop_orders'))).toEqual([
      'calls app/controllers/orders_controller.rb#OrdersController.cancel -> app/services/order_canceller.rb#OrderCanceller',
      'calls app/controllers/orders_controller.rb#OrdersController.cancel -> app/services/order_canceller.rb#OrderCanceller.call',
      'calls app/controllers/orders_controller.rb#OrdersController.update -> app/jobs/ship_order_job.rb#ShipOrderJob.perform',
      'tests spec/requests/orders_spec.rb -> config/routes.rb#GET /orders ?',
      'uses app/controllers/orders_controller.rb#OrdersController -> app/controllers/orders_controller.rb#OrdersController.load_order',
    ]);
    expect(index.nodes.find((n) => n.qualifiedName === 'OrdersController')?.doc).toBe('Đơn hàng.');
  });
});

describe('Rust', () => {
  it('module theo file, use crate::/super::, impl ở file khác, field của struct; Axum nest; SQLx + Diesel', async () => {
    const index = await repo({
      'Cargo.toml': '[package]\nname = "shop"\n',
      'src/main.rs': [
        'mod routes;',
        'mod orders;',
        'mod schema;',
        'use axum::{Router, routing::get};',
        '',
        'fn app() -> Router {',
        '    Router::new().route("/health", get(health)).nest("/api", routes::api())',
        '}',
        '',
        'async fn health() -> &\'static str { "ok" }',
      ].join('\n'),
      'src/routes.rs': [
        'use axum::{Router, routing::{get, post}};',
        'use crate::orders::handlers::{get_order, create_order};',
        '',
        'pub fn api() -> Router {',
        '    Router::new().route("/orders/:id", get(get_order).post(create_order))',
        '}',
      ].join('\n'),
      'src/orders/mod.rs': ['pub mod handlers;', 'pub mod service;'].join('\n'),
      'src/orders/handlers.rs': [
        'use super::service::OrderService;',
        '',
        '/// Lấy đơn hàng.',
        'pub async fn get_order() { let s = OrderService::new(); s.find(1); }',
        'pub async fn create_order() { super::service::validate(); }',
      ].join('\n'),
      'src/orders/service.rs': [
        'use sqlx::PgPool;',
        '',
        'pub struct OrderService { pool: PgPool, repo: Repo }',
        'pub struct Repo;',
        'impl Repo { pub fn save(&self) {} }',
        'pub fn validate() {}',
      ].join('\n'),
      'src/orders/service_impl.rs': [
        'use super::service::OrderService;',
        '',
        'impl OrderService {',
        '    pub fn new() -> Self { todo!() }',
        '    pub async fn find(&self, id: i64) {',
        '        sqlx::query!("SELECT * FROM orders WHERE id = $1", id).fetch_one(&self.pool).await;',
        '    }',
        '}',
      ].join('\n'),
      'src/schema.rs': ['diesel::table! {', '    orders (id) {', '        id -> Int8,', '    }', '}'].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual([
      'route src/main.rs#GET /health',
      'route src/routes.rs#GET /api/orders/:id',
      'route src/routes.rs#POST /api/orders/:id',
    ]);
    expect(edges(index, 'handles')).toEqual([
      'handles src/main.rs#GET /health -> src/main.rs#health',
      'handles src/routes.rs#GET /api/orders/:id -> src/orders/handlers.rs#get_order',
      'handles src/routes.rs#POST /api/orders/:id -> src/orders/handlers.rs#create_order',
    ]);
    expect(edges(index, 'calls')).toEqual([
      'calls src/main.rs#app -> src/routes.rs#api',
      'calls src/orders/handlers.rs#create_order -> src/orders/service.rs#validate',
      'calls src/orders/handlers.rs#get_order -> src/orders/service_impl.rs#OrderService.find',
      'calls src/orders/handlers.rs#get_order -> src/orders/service_impl.rs#OrderService.new',
    ]);
    expect(edges(index, 'reads')).toEqual(['reads src/orders/service_impl.rs#OrderService.find -> orders']);
    expect(index.nodes.find((n) => n.qualifiedName === 'get_order')?.doc).toBe('Lấy đơn hàng.');
  });

  it('Actix: #[get] + web::scope("/api").service(f)', async () => {
    const index = await repo({
      'src/main.rs': [
        'use actix_web::{web, App, get, HttpResponse};',
        '',
        '#[get("/users/{id}")]',
        'async fn get_user() -> HttpResponse { HttpResponse::Ok().finish() }',
        '',
        'fn config(cfg: &mut web::ServiceConfig) {',
        '    cfg.service(web::scope("/api").service(get_user));',
        '}',
      ].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual(['route src/main.rs#GET /api/users/{id}']);
    expect(edges(index, 'handles')).toEqual(['handles src/main.rs#GET /api/users/{id} -> src/main.rs#get_user']);
  });
});

describe('C/C++', () => {
  it('#include, class + method ngoài class (A::f), field ->, new, namespace; cpp-httplib route; SQL chuỗi; file .c', async () => {
    const index = await repo({
      'include/shop/repo.h': [
        '#pragma once',
        'namespace shop {',
        'class Repo {',
        ' public:',
        '  void persist(int id);',
        '};',
        '}',
      ].join('\n'),
      'src/repo.cpp': [
        '#include "shop/repo.h"',
        'namespace shop {',
        'void Repo::persist(int id) {',
        '  exec("INSERT INTO orders (id) VALUES (?)");',
        '}',
        '}',
      ].join('\n'),
      'src/orders.h': [
        '#pragma once',
        '#include <memory>',
        '#include "shop/repo.h"',
        'namespace shop {',
        '/// Dịch vụ đơn hàng.',
        'class OrderService {',
        ' public:',
        '  OrderService();',
        '  void create(int id);',
        '  int count() { return helper(); }',
        ' private:',
        '  int helper();',
        '  Repo* repo_;',
        '};',
        '}',
      ].join('\n'),
      'src/orders.cpp': [
        '#include "orders.h"',
        'namespace shop {',
        'OrderService::OrderService() : repo_(new Repo()) {}',
        '// Tạo đơn.',
        'void OrderService::create(int id) {',
        '  validate(id);',
        '  repo_->persist(id);',
        '}',
        'int OrderService::helper() { return query("SELECT count(*) FROM orders"); }',
        '}',
      ].join('\n'),
      'src/main.cpp': [
        '#include "orders.h"',
        '#include "httplib.h"',
        '',
        'static void handle_create(const httplib::Request& req, httplib::Response& res) {',
        '  auto s = new shop::OrderService();',
        '  s->create(1);',
        '}',
        '',
        'int main() {',
        '  httplib::Server svr;',
        '  svr.Post("/orders", handle_create);',
        '  svr.Get("/health", [](const httplib::Request&, httplib::Response& res) { res.set_content("ok", "text/plain"); });',
        '  std::cout << "up";',
        '  return 0;',
        '}',
      ].join('\n'),
      'src/util.c': ['#include <stdio.h>', 'int validate(int id) { return id > 0; }'].join('\n'),
      'db/schema.sql': 'CREATE TABLE orders (id INT PRIMARY KEY);',
    });
    expect(symbols(index, 'class')).toEqual(['class include/shop/repo.h#Repo', 'class src/orders.h#OrderService']);
    expect(symbols(index, 'route')).toEqual(['route src/main.cpp#GET /health', 'route src/main.cpp#POST /orders']);
    expect(edges(index, 'handles')).toEqual(['handles src/main.cpp#POST /orders -> src/main.cpp#handle_create']);
    expect(edges(index, 'calls')).toEqual([
      'calls src/main.cpp#handle_create -> src/orders.cpp#OrderService.constructor',
      'calls src/main.cpp#handle_create -> src/orders.cpp#OrderService.create',
      // kiểu của field repo_ nằm ở header, method định nghĩa ở .cpp: chỉ đoán theo tên.
      'calls src/orders.cpp#OrderService.create -> src/repo.cpp#Repo.persist ?',
      'calls src/orders.cpp#OrderService.create -> src/util.c#validate',
      'calls src/orders.h#OrderService.count -> src/orders.cpp#OrderService.helper',
    ]);
    expect(edges(index, 'imports')).toEqual([
      'imports src/main.cpp -> src/orders.h',
      'imports src/orders.cpp -> src/orders.h',
      'imports src/orders.h -> include/shop/repo.h',
      'imports src/repo.cpp -> include/shop/repo.h',
    ]);
    expect(edges(index, 'reads', 'writes')).toEqual([
      'reads src/orders.cpp#OrderService.helper -> orders',
      'writes src/repo.cpp#Repo.persist -> orders',
    ]);
    expect(index.nodes.find((n) => n.qualifiedName === 'OrderService')?.doc).toBe('Dịch vụ đơn hàng.');
    expect(index.nodes.find((n) => n.qualifiedName === 'OrderService.create')?.doc).toBe('Tạo đơn.');
  });

  it('Crow: CROW_ROUTE, .methods(nhiều method, HTTPMethod::Post), CROW_BP_ROUTE; template specialization', async () => {
    const index = await repo({
      'main.cpp': [
        '#include "crow.h"',
        'template <bool B> struct Flag {};',
        'template <> struct Flag<true> { void on() {} };',
        'crow::response list_items() { return crow::response(200); }',
        'int main() {',
        '  crow::SimpleApp app;',
        '  crow::Blueprint bp("api");',
        '  CROW_ROUTE(app, "/")([]() { return "hi"; });',
        '  CROW_ROUTE(app, "/items").methods("GET"_method, "POST"_method)([]() { return list_items(); });',
        '  CROW_ROUTE(app, "/json").methods(crow::HTTPMethod::Post)([](const crow::request& req) { return list_items(); });',
        '  CROW_BP_ROUTE(bp, "/ping")([]() { return "pong"; });',
        '  app.port(18080).run();',
        '}',
      ].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual([
      'route main.cpp#ANY /',
      'route main.cpp#ANY /ping',
      'route main.cpp#GET /items',
      'route main.cpp#POST /items',
      'route main.cpp#POST /json',
    ]);
    expect(edges(index, 'calls')).toEqual([
      'calls main.cpp#GET /items -> main.cpp#list_items',
      'calls main.cpp#POST /items -> main.cpp#list_items',
      'calls main.cpp#POST /json -> main.cpp#list_items',
    ]);
    expect(symbols(index, 'class')).toEqual(['class main.cpp#Flag', 'class main.cpp#Flag~2']);
  });
});

describe('Kotlin', () => {
  it('Spring: controller + service + Spring Data + JPA entity; annotation class ở dòng riêng; object; MockMvc test', async () => {
    const index = await repo({
      'src/main/kotlin/com/shop/orders/OrderController.kt': [
        'package com.shop.orders',
        '',
        'import org.springframework.web.bind.annotation.*',
        '',
        '/** Cổng API đơn hàng. */',
        '@RestController',
        '@RequestMapping("/api/orders")',
        'class OrderController(private val service: OrderService) {',
        '    @GetMapping("/{id}")',
        '    fun get(@PathVariable id: Long) = service.find(id)',
        '',
        '    // Tạo đơn.',
        '    @PostMapping',
        '    fun create(@RequestBody o: Order): Order {',
        '        validate(o)',
        '        return service.save(o)',
        '    }',
        '',
        '    private fun validate(o: Order) {}',
        '}',
      ].join('\n'),
      'src/main/kotlin/com/shop/orders/OrderService.kt': [
        'package com.shop.orders',
        '',
        'import com.shop.repo.OrderRepository',
        'import com.shop.audit.Audit',
        '',
        '@Service',
        'class OrderService(private val repo: OrderRepository) {',
        '    fun find(id: Long) = repo.findById(id)',
        '    fun save(o: Order): Order {',
        '        Audit.log("save")',
        '        return repo.save(o)',
        '    }',
        '}',
      ].join('\n'),
      'src/main/kotlin/com/shop/orders/Order.kt': ['package com.shop.orders', '', '@Entity', '@Table(name = "orders")', 'data class Order(@Id val id: Long)'].join('\n'),
      'src/main/kotlin/com/shop/repo/OrderRepository.kt': [
        'package com.shop.repo',
        '',
        'import com.shop.orders.Order',
        '',
        'interface OrderRepository : JpaRepository<Order, Long>',
      ].join('\n'),
      'src/main/kotlin/com/shop/audit/Audit.kt': ['package com.shop.audit', '', 'object Audit {', '    fun log(s: String) {}', '}'].join('\n'),
      'src/test/kotlin/com/shop/orders/OrderControllerTest.kt': [
        'package com.shop.orders',
        '',
        'class OrderControllerTest(val mockMvc: MockMvc) {',
        '    fun getsOrder() { mockMvc.get("/api/orders/1") }',
        '}',
      ].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual([
      'route src/main/kotlin/com/shop/orders/OrderController.kt#GET /api/orders/{id}',
      'route src/main/kotlin/com/shop/orders/OrderController.kt#POST /api/orders',
    ]);
    expect(edges(index, 'handles')).toEqual([
      'handles src/main/kotlin/com/shop/orders/OrderController.kt#GET /api/orders/{id} -> src/main/kotlin/com/shop/orders/OrderController.kt#OrderController.get',
      'handles src/main/kotlin/com/shop/orders/OrderController.kt#POST /api/orders -> src/main/kotlin/com/shop/orders/OrderController.kt#OrderController.create',
    ]);
    expect(edges(index, 'calls')).toEqual([
      'calls src/main/kotlin/com/shop/orders/OrderController.kt#OrderController.create -> src/main/kotlin/com/shop/orders/OrderController.kt#OrderController.validate',
      'calls src/main/kotlin/com/shop/orders/OrderController.kt#OrderController.create -> src/main/kotlin/com/shop/orders/OrderService.kt#OrderService.save',
      'calls src/main/kotlin/com/shop/orders/OrderController.kt#OrderController.get -> src/main/kotlin/com/shop/orders/OrderService.kt#OrderService.find',
      'calls src/main/kotlin/com/shop/orders/OrderService.kt#OrderService.save -> src/main/kotlin/com/shop/audit/Audit.kt#Audit.log',
    ]);
    expect(edges(index, 'reads', 'writes')).toEqual([
      'reads src/main/kotlin/com/shop/orders/OrderService.kt#OrderService.find -> orders',
      'writes src/main/kotlin/com/shop/orders/OrderService.kt#OrderService.save -> orders',
    ]);
    expect(edges(index, 'tests')).toContain(
      'tests src/test/kotlin/com/shop/orders/OrderControllerTest.kt#OrderControllerTest.getsOrder -> src/main/kotlin/com/shop/orders/OrderController.kt#GET /api/orders/{id} ?',
    );
    expect(index.nodes.find((n) => n.qualifiedName === 'OrderController')?.doc).toBe('Cổng API đơn hàng.');
    expect(index.nodes.find((n) => n.qualifiedName === 'OrderController.create')?.doc).toBe('Tạo đơn.');
  });

  it('Ktor: routing + route lồng + hàm Route ở file khác; Exposed; Room; Retrofit', async () => {
    const index = await repo({
      'src/main/kotlin/app/Application.kt': [
        'package app',
        '',
        'import io.ktor.server.routing.*',
        'import app.routes.orderRoutes',
        '',
        'fun Application.module() {',
        '    routing {',
        '        get("/health") { call.respondText("ok") }',
        '        route("/api") {',
        '            orderRoutes()',
        '        }',
        '    }',
        '}',
      ].join('\n'),
      'src/main/kotlin/app/routes/OrderRoutes.kt': [
        'package app.routes',
        '',
        'import io.ktor.server.routing.*',
        'import app.db.Orders',
        '',
        'fun Route.orderRoutes() {',
        '    route("/orders") {',
        '        get { listOrders() }',
        '        post("/{id}") { Orders.insert { } }',
        '    }',
        '}',
        '',
        'fun listOrders() = Orders.selectAll()',
      ].join('\n'),
      'src/main/kotlin/app/db/Orders.kt': [
        'package app.db',
        '',
        'import org.jetbrains.exposed.sql.Table',
        '',
        'object Orders : Table("orders") {',
        '    val id = integer("id")',
        '}',
      ].join('\n'),
      'android/src/main/kotlin/shop/ItemDao.kt': [
        'package shop',
        '',
        '@Entity(tableName = "items")',
        'data class Item(@PrimaryKey val id: Int)',
        '',
        '@Dao',
        'interface ItemDao {',
        '    @Query("SELECT * FROM items")',
        '    fun all(): List<Item>',
        '    @Insert',
        '    fun add(item: Item)',
        '}',
        '',
        'interface ShopApi {',
        '    @POST("api/orders/{id}")',
        '    suspend fun createOrder(@Path("id") id: Long)',
        '}',
      ].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual([
      'route src/main/kotlin/app/Application.kt#GET /health',
      'route src/main/kotlin/app/routes/OrderRoutes.kt#GET /api/orders',
      'route src/main/kotlin/app/routes/OrderRoutes.kt#POST /api/orders/{id}',
    ]);
    expect(edges(index, 'calls')).toEqual([
      'calls android/src/main/kotlin/shop/ItemDao.kt#ShopApi.createOrder -> src/main/kotlin/app/routes/OrderRoutes.kt#POST /api/orders/{id} ?',
      'calls src/main/kotlin/app/Application.kt#module -> src/main/kotlin/app/routes/OrderRoutes.kt#orderRoutes',
      'calls src/main/kotlin/app/routes/OrderRoutes.kt#GET /api/orders -> src/main/kotlin/app/routes/OrderRoutes.kt#listOrders',
    ]);
    expect(edges(index, 'reads', 'writes')).toEqual([
      'reads android/src/main/kotlin/shop/ItemDao.kt#ItemDao.all -> items',
      'reads src/main/kotlin/app/routes/OrderRoutes.kt#listOrders -> orders',
      'writes android/src/main/kotlin/shop/ItemDao.kt#ItemDao.add -> items',
      'writes src/main/kotlin/app/routes/OrderRoutes.kt#POST /api/orders/{id} -> orders',
    ]);
  });
});

describe('Dart', () => {
  it('lớp dịch vụ + repository sqflite, import package:, alias http, dio; shelf_router (mount cục bộ, Api().router); dart_frog', async () => {
    const index = await repo({
      'app/lib/services/order_service.dart': [
        "import 'package:shop/repo/order_repo.dart';",
        "import 'package:http/http.dart' as http;",
        '',
        '/// Dịch vụ đơn hàng.',
        'class OrderService {',
        '  final OrderRepo repo;',
        '  OrderService(this.repo);',
        '',
        '  Future<void> place(int id) async {',
        '    validate(id);',
        '    await repo.save(id);',
        '    final r = OrderRepo.local();',
        '    r.load(id);',
        "    await http.post(Uri.parse('https://api.shop.io/api/orders/$id'));",
        '  }',
        '',
        '  void validate(int id) {}',
        '}',
      ].join('\n'),
      'app/lib/repo/order_repo.dart': [
        'class OrderRepo {',
        '  final Database db;',
        '  OrderRepo(this.db);',
        '  OrderRepo.local() : db = openDb();',
        "  Future<void> save(int id) => db.insert('orders', {'id': id});",
        "  Future<List> load(int id) => db.rawQuery('SELECT * FROM orders WHERE id = ?', [id]);",
        '}',
      ].join('\n'),
      'app/lib/api/client.dart': [
        'class ApiClient {',
        '  final Dio dio;',
        '  ApiClient(this.dio);',
        "  Future<void> orders() => dio.get('/api/orders');",
        '}',
      ].join('\n'),
      'server/bin/server.dart': [
        "import 'package:shelf_router/shelf_router.dart';",
        "import 'package:shop_server/users_api.dart';",
        '',
        'Router buildRouter() {',
        '  final app = Router();',
        '  final api = Router();',
        "  app.get('/health', health);",
        "  api.get('/orders', (Request req) async { return listOrders(); });",
        "  api.post('/orders/<id>', createOrder);",
        "  app.mount('/api/', api);",
        "  app.mount('/users/', UsersApi().router);",
        '  return app;',
        '}',
        '',
        "Response health(Request r) => Response.ok('ok');",
        "Future<Response> listOrders() async => Response.ok('');",
        "Future<Response> createOrder(Request r, String id) async => Response.ok('');",
      ].join('\n'),
      'server/lib/users_api.dart': [
        'class UsersApi {',
        "  @Route.get('/<id>')",
        "  Future<Response> user(Request request, String id) async => Response.ok('');",
        '',
        '  Router get router => _$UsersApiRouter(this);',
        '}',
      ].join('\n'),
      'frog/routes/users/[id].dart': [
        "import 'package:dart_frog/dart_frog.dart';",
        '',
        "Response onRequest(RequestContext context, String id) => Response(body: id);",
      ].join('\n'),
    });
    expect(symbols(index, 'route')).toEqual([
      'route frog/routes/users/[id].dart#ANY /users/:id',
      'route server/bin/server.dart#GET /api/orders',
      'route server/bin/server.dart#GET /health',
      'route server/bin/server.dart#POST /api/orders/<id>',
      'route server/lib/users_api.dart#GET /users/<id>',
    ]);
    expect(edges(index, 'handles')).toEqual([
      'handles frog/routes/users/[id].dart#ANY /users/:id -> frog/routes/users/[id].dart#onRequest',
      'handles server/bin/server.dart#GET /health -> server/bin/server.dart#health',
      'handles server/bin/server.dart#POST /api/orders/<id> -> server/bin/server.dart#createOrder',
      'handles server/lib/users_api.dart#GET /users/<id> -> server/lib/users_api.dart#UsersApi.user',
    ]);
    expect(edges(index, 'calls')).toEqual([
      'calls app/lib/api/client.dart#ApiClient.orders -> server/bin/server.dart#GET /api/orders ?',
      'calls app/lib/services/order_service.dart#OrderService.place -> app/lib/repo/order_repo.dart#OrderRepo.load',
      'calls app/lib/services/order_service.dart#OrderService.place -> app/lib/repo/order_repo.dart#OrderRepo.local',
      'calls app/lib/services/order_service.dart#OrderService.place -> app/lib/repo/order_repo.dart#OrderRepo.save',
      'calls app/lib/services/order_service.dart#OrderService.place -> app/lib/services/order_service.dart#OrderService.validate',
      'calls app/lib/services/order_service.dart#OrderService.place -> server/bin/server.dart#POST /api/orders/<id> ?',
      'calls server/bin/server.dart#GET /api/orders -> server/bin/server.dart#listOrders',
      'calls server/bin/server.dart#buildRouter -> server/lib/users_api.dart#UsersApi',
    ]);
    expect(edges(index, 'imports')).toEqual(['imports app/lib/services/order_service.dart -> app/lib/repo/order_repo.dart', 'imports server/bin/server.dart -> server/lib/users_api.dart']);
    expect(edges(index, 'reads', 'writes')).toEqual([
      'reads app/lib/repo/order_repo.dart#OrderRepo.load -> orders',
      'writes app/lib/repo/order_repo.dart#OrderRepo.save -> orders',
    ]);
    expect(index.nodes.find((n) => n.qualifiedName === 'OrderService')?.doc).toBe('Dịch vụ đơn hàng.');
  });

  it('drift (Table + select/into), Floor (@Entity, @Query, @insert), Firestore', async () => {
    const index = await repo({
      'lib/db/tables.dart': ['class Todos extends Table {', '  IntColumn get id => integer()();', '}'].join('\n'),
      'lib/db/app_db.dart': [
        "import 'tables.dart';",
        'class AppDb {',
        '  Future all() => select(todos).get();',
        '  Future add(x) => into(todos).insert(x);',
        '}',
      ].join('\n'),
      'lib/floor/item.dart': [
        "@Entity(tableName: 'items')",
        'class Item {',
        '  final int id;',
        '  Item(this.id);',
        '}',
        '',
        '@dao',
        'abstract class ItemDao {',
        "  @Query('SELECT * FROM items')",
        '  Future<List<Item>> all();',
        '  @insert',
        '  Future<void> add(Item item);',
        '}',
      ].join('\n'),
      'lib/fire.dart': [
        'class Profiles {',
        "  Future save(String id) => FirebaseFirestore.instance.collection('users').doc(id).set({});",
        "  Stream watch() => FirebaseFirestore.instance.collection('users').snapshots();",
        '}',
      ].join('\n'),
    });
    expect(edges(index, 'reads', 'writes')).toEqual([
      'reads lib/db/app_db.dart#AppDb.all -> todos',
      'reads lib/fire.dart#Profiles.watch -> users',
      'reads lib/floor/item.dart#ItemDao.all -> items',
      'writes lib/db/app_db.dart#AppDb.add -> todos',
      'writes lib/fire.dart#Profiles.save -> users',
      'writes lib/floor/item.dart#ItemDao.add -> items',
    ]);
  });
});

describe('Swift', () => {
  it('Vapor: RouteCollection + register(collection:), grouped/group, use:; Fluent; extension ở file khác; XCTVapor test', async () => {
    const index = await repo({
      'Package.swift': '// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: "todo")',
      'Sources/App/routes.swift': [
        'import Vapor',
        '',
        'func routes(_ app: Application) throws {',
        '    app.get("hello", ":name") { req -> String in',
        '        greeting(for: req.parameters.get("name")!)',
        '    }',
        '    let api = app.grouped("api", "v1")',
        '    try api.register(collection: TodoController(service: TodoService(client: app.client)))',
        '}',
        '',
        'func greeting(for name: String) -> String { "Hello, \\(name)" }',
      ].join('\n'),
      'Sources/App/Controllers/TodoController.swift': [
        'import Vapor',
        'import Fluent',
        '',
        '/// Quản lý todo.',
        'struct TodoController: RouteCollection {',
        '    let service: TodoService',
        '',
        '    func boot(routes: RoutesBuilder) throws {',
        '        let todos = routes.grouped("todos")',
        '        todos.get(use: index)',
        '        todos.post(use: self.create)',
        '        todos.group(":todoID") { todo in',
        '            todo.delete(use: delete)',
        '            todo.patch(use: rename)',
        '        }',
        '    }',
        '',
        '    func index(req: Request) async throws -> [Todo] {',
        '        try await Todo.query(on: req.db).all()',
        '    }',
        '',
        '    func create(req: Request) async throws -> Todo {',
        '        let todo = try req.content.decode(Todo.self)',
        '        try await todo.save(on: req.db)',
        '        service.notify(todo)',
        '        return todo',
        '    }',
        '',
        '    #if DEBUG',
        '    func rename(req: Request) async throws -> HTTPStatus {',
        '        try await Todo.query(on: req.db).set(\\.$title, to: "x").update()',
        '        return .ok',
        '    }',
        '    #endif',
        '',
        '    func delete(req: Request) async throws -> HTTPStatus {',
        '        if let todo = try await Todo.find(req.parameters.get("todoID"), on: req.db) {',
        '            try await todo.delete(on: req.db)',
        '        }',
        '        return .noContent',
        '    }',
        '}',
      ].join('\n'),
      'Sources/App/Models/Todo.swift': [
        'import Fluent',
        'import Vapor',
        '',
        'final class Todo: Model, Content, @unchecked Sendable {',
        '    static let schema = "todos"',
        '    @ID(key: .id) var id: UUID?',
        '    @Field(key: "title") var title: String',
        '    init() { }',
        '}',
      ].join('\n'),
      'Sources/App/Services/TodoService.swift': [
        'import Vapor',
        '',
        'final class TodoService {',
        '    private let client: Client',
        '    init(client: Client) { self.client = client }',
        '    func notify(_ todo: Todo) {',
        '        audit(todo)',
        '    }',
        '}',
      ].join('\n'),
      'Sources/App/Services/TodoService+Audit.swift': [
        'import Vapor',
        '',
        'extension TodoService {',
        '    /// Ghi nhật ký.',
        '    func audit(_ todo: Todo) {',
        '        let sql = "INSERT INTO audit_log (todo_id) VALUES ($1)"',
        '        _ = sql',
        '    }',
        '}',
      ].join('\n'),
      'db/schema.sql': 'CREATE TABLE audit_log (todo_id uuid);',
      'Tests/AppTests/TodoTests.swift': [
        '@testable import App',
        'import XCTVapor',
        '',
        'final class TodoTests: XCTestCase {',
        '    func testIndex() async throws {',
        '        let app = try await Application.make(.testing)',
        '        try await app.test(.GET, "api/v1/todos") { res async in',
        '            #expect(res.status == .ok)',
        '        }',
        '    }',
        '}',
      ].join('\n'),
    });
    expect(index.problems).toEqual([]);
    expect(symbols(index, 'route')).toEqual([
      'route Sources/App/Controllers/TodoController.swift#DELETE /api/v1/todos/:todoID',
      'route Sources/App/Controllers/TodoController.swift#GET /api/v1/todos',
      'route Sources/App/Controllers/TodoController.swift#PATCH /api/v1/todos/:todoID',
      'route Sources/App/Controllers/TodoController.swift#POST /api/v1/todos',
      'route Sources/App/routes.swift#GET /hello/:name',
    ]);
    expect(edges(index, 'handles', 'reads', 'writes', 'calls', 'tests')).toEqual([
      'calls Sources/App/Controllers/TodoController.swift#TodoController.create -> Sources/App/Services/TodoService.swift#TodoService.notify',
      'calls Sources/App/Services/TodoService.swift#TodoService.notify -> Sources/App/Services/TodoService+Audit.swift#TodoService.audit',
      'calls Sources/App/routes.swift#GET /hello/:name -> Sources/App/routes.swift#greeting',
      'calls Sources/App/routes.swift#routes -> Sources/App/Controllers/TodoController.swift#TodoController',
      'calls Sources/App/routes.swift#routes -> Sources/App/Services/TodoService.swift#TodoService.constructor',
      'handles Sources/App/Controllers/TodoController.swift#DELETE /api/v1/todos/:todoID -> Sources/App/Controllers/TodoController.swift#TodoController.delete',
      'handles Sources/App/Controllers/TodoController.swift#GET /api/v1/todos -> Sources/App/Controllers/TodoController.swift#TodoController.index',
      'handles Sources/App/Controllers/TodoController.swift#PATCH /api/v1/todos/:todoID -> Sources/App/Controllers/TodoController.swift#TodoController.rename',
      'handles Sources/App/Controllers/TodoController.swift#POST /api/v1/todos -> Sources/App/Controllers/TodoController.swift#TodoController.create',
      'reads Sources/App/Controllers/TodoController.swift#TodoController.delete -> todos',
      'reads Sources/App/Controllers/TodoController.swift#TodoController.index -> todos',
      'tests Tests/AppTests/TodoTests.swift#TodoTests.testIndex -> Sources/App/Controllers/TodoController.swift#GET /api/v1/todos ?',
      'writes Sources/App/Controllers/TodoController.swift#TodoController.create -> todos',
      'writes Sources/App/Controllers/TodoController.swift#TodoController.delete -> todos',
      'writes Sources/App/Controllers/TodoController.swift#TodoController.rename -> todos',
      'writes Sources/App/Services/TodoService+Audit.swift#TodoService.audit -> audit_log',
    ]);
    const byQn = (qn: string) => index.nodes.find((n) => n.qualifiedName === qn);
    expect(byQn('TodoController')?.doc).toBe('Quản lý todo.');
    expect(byQn('TodoService.audit')?.doc).toBe('Ghi nhật ký.');
    expect(byQn('TodoService.audit')?.parentId).toBe('file:Sources/App/Services/TodoService+Audit.swift');
  });

  it('SwiftData, GRDB, Alamofire/URLSession sang service khác; đường dẫn từ hằng, on(.GET), X.parameter', async () => {
    const index = await repo({
      'server/Package.swift': '// swift-tools-version:5.9\nimport PackageDescription',
      'server/Sources/App/OrderController.swift': [
        'import Vapor',
        '',
        'struct OrderController: RouteCollection {',
        '    fileprivate let ordersPath = "orders"',
        '    func boot(routes: RoutesBuilder) throws {',
        '        routes.get(ordersPath, Order.parameter, use: show)',
        '        routes.on(.POST, "orders", use: create)',
        '    }',
        '    func show(req: Request) throws -> String { "" }',
        '    func create(req: Request) throws -> String { "" }',
        '}',
      ].join('\n'),
      'ios/Package.swift': '// swift-tools-version:5.9\nimport PackageDescription',
      'ios/Sources/Shop/Item.swift': [
        'import SwiftData',
        '',
        '@Model',
        'final class Item {',
        '    var name: String',
        '    init(name: String) { self.name = name }',
        '}',
      ].join('\n'),
      'ios/Sources/Shop/Player.swift': [
        'import GRDB',
        '',
        'struct Player: Codable, FetchableRecord, PersistableRecord {',
        '    static let databaseTableName = "players"',
        '    var name: String',
        '}',
        '',
        'final class PlayerStore {',
        '    func all(db: Database) throws -> [Player] { try Player.filter(Column("name") != "").fetchAll(db) }',
        '    func add(db: Database) throws {',
        '        let p = Player(name: "a")',
        '        try p.insert(db)',
        '    }',
        '}',
      ].join('\n'),
      'ios/Sources/Shop/ShopView.swift': [
        'import SwiftUI',
        'import SwiftData',
        'import Alamofire',
        '',
        'struct ShopView: View {',
        '    @Query var items: [Item]',
        '    @Environment(\\.modelContext) private var modelContext',
        '    func add() {',
        '        let item = Item(name: "x")',
        '        modelContext.insert(item)',
        '    }',
        '    func load(id: Int) async throws {',
        '        AF.request("https://api.example.com/orders/\\(id)")',
        '        var request = URLRequest(url: URL(string: "https://api.example.com/orders")!)',
        '        request.httpMethod = "POST"',
        '        let (_, _) = try await URLSession.shared.data(for: request)',
        '    }',
        '}',
        '',
        '#Preview { ShopView() }',
      ].join('\n'),
    });
    expect(index.problems).toEqual([]);
    expect(symbols(index, 'route', 'table')).toEqual([
      'route server/Sources/App/OrderController.swift#GET /orders/:p',
      'route server/Sources/App/OrderController.swift#POST /orders',
      'table ios/Sources/Shop/Item.swift#Item',
      'table ios/Sources/Shop/Player.swift#players',
    ]);
    expect(edges(index, 'reads', 'writes', 'calls', 'handles').filter((e) => !e.includes('constructor') && !/ -> \S+#(Item|Player)$/.test(e))).toEqual([
      // #Preview { ShopView() } ở cấp file
      'calls ios/Sources/Shop/ShopView.swift -> ios/Sources/Shop/ShopView.swift#ShopView',
      'calls ios/Sources/Shop/ShopView.swift#ShopView.load -> server/Sources/App/OrderController.swift#GET /orders/:p ?',
      'calls ios/Sources/Shop/ShopView.swift#ShopView.load -> server/Sources/App/OrderController.swift#POST /orders ?',
      'handles server/Sources/App/OrderController.swift#GET /orders/:p -> server/Sources/App/OrderController.swift#OrderController.show',
      'handles server/Sources/App/OrderController.swift#POST /orders -> server/Sources/App/OrderController.swift#OrderController.create',
      'reads ios/Sources/Shop/Player.swift#PlayerStore.all -> players',
      'reads ios/Sources/Shop/ShopView.swift#ShopView -> Item',
      'writes ios/Sources/Shop/Player.swift#PlayerStore.add -> players',
      'writes ios/Sources/Shop/ShopView.swift#ShopView.add -> Item',
    ]);
  });

  it('vá văn bản Swift giữ nguyên độ dài và xuống dòng', () => {
    const src = [
      '#if DEBUG',
      '#warning("todo")',
      'nonisolated(unsafe) var x = 1',
      'func f() throws(Abort) -> sending T { unsafe g(consume y) }',
      'func h(r: consuming sending R) {}',
      '@_lifetime(borrow self)',
      'if let c = try? await r.decode(C.self) { #expect(c == nil) }',
      'switch try await v() { default: break }',
      'let s = #"{"a":1}"#; let p = #filePath; let k = #selector(f)',
      'q.success(())',
      '#endif',
    ].join('\n');
    const out = prepareSwiftSource(src);
    expect(out.length).toBe(src.length);
    expect(out.split('\n').map((l) => l.length)).toEqual(src.split('\n').map((l) => l.length));
    expect(out.split('\n')).toEqual([
      '//f DEBUG',
      '//arning("todo")',
      'nonisolated         var x = 1',
      'func f() throws        ->         T {        g(        y) }',
      'func h(r:                   R) {}',
      '                       ',
      'if let c =      await r.decode(C.self) {  expect(c == nil) }',
      'switch           v() { default: break }',
      'let s =  "{\'a\':1}" ; let p =  filePath; let k = #selector(f)',
      'q.success( 0)',
      '//ndif',
    ]);
  });
});
