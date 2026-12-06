# 商品详情页分布式缓存

替换原先“每台机器各写一个本地文档”的缓存层。缓存集中放在 Redis，所有应用实例共用一份；
同一页面在短时间内只计算一次，小写入先在内存攒批，再通过同一条 TCP 连接以 pipeline 一次性发出。

## 痛点与对策

| 旧实现的问题 | 现在的做法 |
| --- | --- |
| 同一页瞬间 5 个请求，5 次全打数据库 | 进程内单飞去重 + Redis 分布式锁，同页并发只放一个 loader 执行 |
| 两台机器各自存、互相不认 | 数据写在共享 Redis，key 按页面地址（`request.url`）的 SHA1 归总，所有实例同 key |
| 进程重启缓存全空 | 数据在 Redis 独立存活，应用重启后直接命中；Redis 自身可用 RDB/AOF 持久化 |
| 升版后旧文档解不出、全盘作废 | 文档带魔数与版本头，`codec` 能读无版本头的老 JSON、v1 和当前 v2 |
| 写一半断电文档损坏，接口直接报错 | 校验和 + 结构化头；坏档抛 `CorruptDocumentError` 后被剔除并重算，不影响接口返回 |
| 后台改了商品，顾客端仍拿旧数据 | `invalidate(url)` 只删对应 key，未改的页不动；缓冲区内的旧值在落库前一并丢弃 |
| 小文件一天摊满一地 | 写入先进内存缓冲，凑够 `maxEntriesPerWrite` 或等 `maxWriteDelayMs` 后合并写 |
| 页面出口处排队越堆越多 | 一条常驻连接，合并后的命令用一次 pipeline 批量放行，而不是一条请求一条连接 |

## 目录

- `lib/redis-client.js`：零依赖 RESP 客户端，单连接、命令队列、pipeline、断线退避重连
- `lib/codec.js`：带魔数/版本头/校验和的文档编解码，兼容老文档
- `lib/page-cache.js`：单飞去重、分布式锁、写缓冲攒批、定向失效
- `index.js`：Fastify 插件，装饰 `fastify.pageCache`
- `server.js`：商品详情/更新的可运行示例
- `test/`：基于 `node:test` 的 23 个用例，测试时自动拉起独立 Redis（Unix socket）

## 用法

```js
const Fastify = require('fastify')
const pageCache = require('./index')

const app = Fastify()
app.register(pageCache, {
  redisOptions: { host: '127.0.0.1', port: 6379 },
  prefix: 'pagecache',
  ttlMs: 0,                 // 0 表示不过期，靠 invalidate 主动作废
  lockTtlMs: 30000,          // 分布式锁兜底过期，持有者宕机后可被回收
  maxEntriesPerWrite: 100,   // 凑满 100 个页面合并一次 pipeline
  maxWriteDelayMs: 200       // 不满 100 个，最迟 200ms 也落库
})

app.get('/products/:id', async (request, reply) => {
  const product = await app.pageCache.getOrLoad(request.url, () => db.findProduct(request.params.id))
  return product ?? reply.code(404).send({ error: 'not found' })
})

app.put('/products/:id', async (request) => {
  const product = await db.updateProduct(request.params.id, request.body)
  await app.pageCache.invalidate(`/products/${request.params.id}`)
  return product
})
```

### 关键约定

- key 以页面地址为准：带不同 query string 的 URL 视为不同页面；失效时要用与读取完全一致的 URL。
- 缓存层故障默认 fail-open：Redis 不可用时退回直接执行 loader，接口不报错，只是失去缓存收益。
- 锁带 TTL，实例宕机不会永久占锁；等待者会轮询同 key，锁消失后接管计算。
- `invalidate` 会先清掉缓冲区里尚未落库的同 key 旧值，防止旧数据覆盖新状态。

## 测试

```bash
npm test
```

需要本机存在 `redis-server`（测试通过 Unix socket 启动临时实例，不碰默认 6379 端口的数据）。
