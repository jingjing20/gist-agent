---
status: approved
module: auth
---

# 账号与用户体系模块概要设计（Auth & User）

## 1. 模块定位与职责

本模块负责系统的用户身份认证、会话凭据签发与失效校验、一次性密码重置、个人基础资料维护以及协作成员邮箱检索。

- **负责**：邮箱注册与登录、全局 `JwtAuthGuard` 鉴权（默认保护全部 API，仅 `@Public()` 显式豁免）、基于密码哈希摘要的 JWT 凭据版本（`credentialsVersion`）吊销校验、SMTP 找回密码邮件发送与一次性令牌核销、修改昵称与密码、按邮箱片段搜索注册用户（供数据源授权选择器使用）。
- **不负责**：数据源与表的读写授权判定（归属 DataSource）、单用户生成任务并发配额控制（归属 Chat / Worker）。

## 2. 核心业务流程与机制

1. **注册与登录**：邮箱统一执行小写与去首尾空白归一化；密码要求不少于 6 位并采用 `bcrypt`（10 轮）哈希存储。签发的 Bearer JWT 载荷包含 `{ sub, email, credentialsVersion }`，其中 `credentialsVersion = sha256(password_hash)`。
2. **每次请求的凭据版本校验**：`JwtStrategy.validate` 在解出合法签名后，实时查询 `app_user` 并比对 `credentialsVersion`。一旦用户修改或重置了密码，此前签发的所有未过期 JWT 立即失效返回 `401`。
3. **密码重置闭环**：
   - `POST /api/auth/forgot-password`：若邮箱不存在则静默成功（防止枚举已注册邮箱）；若存在则生成 32 字节随机十六进制明文 `token` 拼入邮件链接，数据库仅存储 `sha256(token)` 摘要，有效期 15 分钟。生产环境强制要求配置 `APP_ORIGIN`，防止 Host/Origin 注入伪造重置域名。
   - `POST /api/auth/reset-password`：在单事务内对目标 `app_user` 加 `FOR UPDATE` 行锁，核验令牌未过期且 `used_at IS NULL`，更新密码哈希并将该用户所有未使用的重置令牌批量标记为已使用。
4. **主动修改密码**：要求校验 `currentPassword`，在同一行锁事务内更新密码并作废该用户全部未消费的密码重置令牌。

## 3. 数据归属与关键不变量

- **权威写入表**：`app_user`、`password_reset_token`（定义于 `packages/database/src/schema.ts`）。
- **核心不变量**：
  - 数据库不保存任何明文密码或明文重置令牌；`JWT_SECRET` 在生产环境必须为长度不少于 32 位的独立密钥，禁止使用示例默认值启动。
  - 前端 SSE 请求（`/api/chat/events`）复用同一 `fetch` + `Authorization: Bearer <token>` 链路，不依赖 URL Query 明文传 Token。

## 4. 跨模块协作契约

- **向全系统注入身份**：通过 `@CurrentUser()` 装饰器向所有受保护 Controller 提供经过数据库核验的 `{ id, email, name }`，下游模块以此 `user.id` 作为资源归属与权限校验的唯一身份输入。
- **为 DataSource 授权提供用户检索**：`GET /api/users/search?q=`（最少 2 个字符）返回匹配用户的 `{ id, email, name }`。
- **级联删除边界**：`app_user` 被删除时，其名下 `conversation`、`generation`、`datasource_permission`、`password_reset_token` 级联删除；其创建的 `data_source.created_by` 与 `datasource_table_catalog.created_by` 置 `NULL`（注意：置 `NULL` 会使私有源退化为公共源，现行产品未开放删号入口）。

## 5. 现存设计问题与演进方向

- **缺少登录/找回密码限流**：`/api/auth/login` 与 `/api/auth/forgot-password` 尚未接入基于 IP/邮箱的 Redis 速率限制，公网部署时存在撞库与邮件轰炸风险。
- **每次请求查库验 JWT**：当前无双令牌（Access + Refresh）机制，每次 HTTP 请求均查 `app_user` 校验 `credentialsVersion`，个人/小团队规模下开销极低，暂不引入复杂会话表。
- **`updateProfile` 异常类型不一致**：昵称空值直接抛普通 `Error`（触发 500）而非 `BadRequestException`（400），可在常规清理中顺手修正。

上游：[产品概要设计](../../product/overview.md)、[全局技术架构](../../architecture/overview.md)。
