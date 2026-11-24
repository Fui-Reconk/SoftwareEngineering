# 前端依赖的接口契约

本文记录当前已实现的业务接口，供页面与HTTP客户端使用。账号管理完整契约见 [AUTH.md](AUTH.md)，课程管理、事务与隐私假设见 [BACKEND.md](BACKEND.md)。字段变更须同步调用方并在末尾登记。

页面默认连接真实API；教师看板的“更新结果”重用统计接口，按数据/策略版本决定发布或复用，不对相同版本重复扣费；看板可导出当前快照，亦可输入已知发布编号导出历史快照；侧栏独立导出入口不请求统计发布接口。

统一约定：成功响应 `{"data": ...}`，错误响应 `{"error": {"code": "...", "message": "..."}}`。
登录请求携带 `X-TACES-Request: 1`；已登录员工的写操作带 `X-CSRF-Token`，值来自登录响应或 `/api/auth/me`。`/api` 前缀以外的请求返回 HTML 错误页。

**例外：学生端的两个写接口不带 CSRF。** `POST /api/evaluation-codes/verify` 与 `POST /api/submissions`
面向没有账号的学生，没有会话可绑 CSRF；它们的能力由一次性评价码本身承担。前端在这两个请求上不发
`X-CSRF-Token`，后端也不要因此拒绝它们。

## 已有

| 方法与路径 | 状态 | data 形状 |
| --- | --- | --- |
| `POST /api/auth/login` | 已有 | `{account, csrf_token, expires_at}` |
| `GET /api/auth/me` | 已有 | `{account, csrf_token, expires_at}` |
| `POST /api/auth/logout` | 已有 | `{logged_out: true}` |
| `POST /api/auth/password` | 已有 | `{login_required: true}`；撤销本人全部会话 |
| `GET /api/admin/accounts/filter-snapshot` | 已有 | 管理员专用；一次读取全部账号，返回 `{accounts}`，不接受查询参数 |
| `GET /api/admin/audit/filter-snapshot` | 已有 | 管理员/审计员；接受 `from`、`to`、`course`，分批返回 `{entries, watermark, next}` |
| `POST /api/admin/audit/filter-labels` | 已有 | 管理员/审计员 + CSRF；请求 `{rowids: ["123", ...]}`，仅返回这些留痕中出现的账号与课程名称及 `revision` |
| `GET /api/courses` | 已有 | `{courses: [{course_id, name, teacher_id, term}]}`，教师只看到本人的课 |
| `GET /api/admin/courses` | 已有 | 管理员专用 `{courses: [{course_id, name, teacher_id, term, closes_at, dimensions: [{name, weight}]}]}`，不返回评价码 |
| `GET /api/admin/terms` | 已有 | 管理员专用 `{terms: ["2027春", "2026秋"], course_counts: {"2027春": 0, "2026秋": 2}, legacy_terms: [{term: "旧学期", course_count: 1}]}` |
| `POST /api/admin/terms` | 已有 | 管理员与 CSRF；请求 `{year: 2026, season: "秋"}`，返回 `{term: "2026秋", created: true}`；已存在时 `created: false` |
| `DELETE /api/admin/terms/<term>` | 已有 | 管理员与 CSRF；无课程时返回 `{deleted: "2026秋"}`，有课程返回 409 `TERM_IN_USE` |

`account` 为 `{user_id, username, display_name, role, is_active, created_at}`；`username` 是职工号等登录账号，`display_name` 是姓名，旧账号未补齐时为空；`role` 取 `teacher` / `admin` / `auditor`。
**审计员调不了 `GET /api/courses`**（`list_courses` 只放行 admin 与有 `courses:own` 的教师），页面不要对审计员发这个请求。

学期采用自然年份 `0001`–`9999` 加 `春` 或 `秋`，例如 `2026秋`；新建和更改课程时服务端校验该格式，并将新值登记为可复用学期。`terms` 按年份倒序、同年秋季在前，`course_counts` 统计各规范学期的当前课程数；未登记的历史标签和课程数位于 `legacy_terms`。新建学期返回 201，重复创建返回 200；学期即使未用于课程也会保留。删除不存在的学期返回 404 `TERM_NOT_FOUND`，有课程时不删除；删除与审计在同一事务。历史课程的原学期和历史快照不会迁移改写；更新课程时可不传学期，或原样传回当前历史学期。

账号筛选快照在一次一致性读取中取得全部公开账号字段。留痕筛选首次请求确定记录水位线，后续请求同时传回十进制字符串 `watermark` 与上次的 `next` 作为 `before`；`next: null` 才表示读取完成。每批最多扫描 1000 条，读取期间新增的记录不会混入；日期/课程条件须在所有分批中保持一致，返回排序用的精确微秒、rowid 字符串及课程标识。每批单独验证权限；单批读取耗时超过 2 秒返回 503 `FILTER_SNAPSHOT_TIMEOUT`。前端收齐后以每批最多 200 条见证留痕查询当前名称，核对所有 `revision` 一致后再筛选；名称接口不能查询未在这些留痕中出现的账号。页面复用结果并允许主动刷新。

## 业务契约与实现状态

2026-10-27：统计、评价码校验、匿名提交、配置、审计查询及CSV/PDF导出均已实现。以下JSON展示data部分，请求体示例除外。

### 1. 统计发布（第 4 片）

`GET /api/courses/<course_id>/statistics`

**拒绝不是错误响应。** 样本不足且没有已发布快照时返回 `200`，`state` 为 `unpublished`，字段如下：

```json
{ "state": "unpublished", "reason": "below_threshold",
  "sample": 3, "threshold": 5, "shortfall": 2, "charged": false }
```

发布成功时（合成字段示例，默认三维、n=235、ε=0.1；每次实际发布值随机）：

```json
{ "state": "published", "publicationId": "0123456789abcdef0123456789abcdef", "charged": true,
  "courseCode": "SE201-03", "courseTitle": "数据结构", "term": "2026春", "teacherName": "李砚秋",
  "responses": 235, "enrolled": 287, "publishedAt": "2026-06-30T10:13:00+08:00",
  "budgetExhausted": false,
  "pooledMean": 3.86, "interval": 3.48, "spread": 0.30, "distinguishable": false,
  "dimensions": [{ "name": "教学内容", "value": 4.02 },
                 { "name": "教学方法", "value": 3.72 },
                 { "name": "考核方式", "value": 3.84 }],
  "distribution": [{ "score": 1, "count": 15 }, { "score": 2, "count": 30 },
                   { "score": 3, "count": 50 }, { "score": 4, "count": 90 },
                   { "score": 5, "count": 50 }],
  "openText": { "responses": 118, "terms": [{ "word": "作业", "count": 42 }] } }
```

三条硬要求：
- `interval`、`spread`、`distinguishable` **由后端算**。前端不重算差分隐私，两份实现迟早不一致。
- 扣费按发布。重复查看命中发布缓存，返回同一份 `publishedAt` 与数值，不再扣预算、不再加噪。
- 已有快照时，预算不足以再次发布仍是 `state: "published"`（返回最后一次发布）；`budgetExhausted` 为 `true`，页面在页脚提示当前预算不足以再次发布。没有任何历史快照时可以返回未发布，见下文。

后端补充：published含publicationId（已发布快照标识）及charged（本请求是否新发布）；新快照的teacherName为发布时姓名，迁移前快照可能没有该字段，未补齐姓名的新快照为空字符串。enrolled是该快照发布时已发行的评价码数量，不是学生名册人数。精确参与数不受差分隐私保护；interval是噪声误差界，模型假设见BACKEND.md第14节。若历史账本已耗尽却从未保存发布，则200 unpublished/reason=budget_exhausted，仍带sample/threshold/shortfall/charged=false。门槛升高也不会撤回已有公开结果。

### 2. 评价码校验（第 3 片）

`POST /api/evaluation-codes/verify`，请求 `{"code": "<32 位十六进制>"}`

```json
{ "valid": true,
  "course": { "code": "SE201-03", "title": "数据结构", "teacher": "李砚秋",
              "dimensions": [{ "name": "教学内容" }, { "name": "教学方法" }, { "name": "考核方式" }] } }
```

失败返回 `200` 且 `{"valid": false, "reason": "used" | "unknown" | "expired"}`，三种原因页面各有一句文案。
校验不消耗评价码；码在提交时作废。

### 3. 提交评价（第 3 片）

`POST /api/submissions`

```json
{ "code": "<同一串评价码>",
  "ratings": [{ "dimension": "教学内容", "score": 4 },
              { "dimension": "教学方法", "score": 4 },
              { "dimension": "考核方式", "score": 4 }],
  "openText": "选填，≤500 字" }
```

成功返回201，data为 `{"submissionId": "..."}`。必须按课程配置提交全部维度，示例为默认三维；评分为严格整数1–5，开放题可省略或为空，非法字段/评分/文本返回400 INVALID_INPUT且不耗码。评价码随同一次请求提交，**不放 URL**。
码已失效返回 `409` / `CODE_USED`，窗口关闭返回 `409` / `WINDOW_CLOSED`。

### 4. 隐私参数（第 5 片）

`GET /api/admin/config` 与 `PATCH /api/admin/config`

```json
{ "values": { "epsilon": 0.1, "k": 5, "epsilonTotal": 4.0 },
  "ranges": { "epsilon": { "min": 0.01, "max": 1.0 },
              "k": { "min": 3, "max": 50 },
              "epsilonTotal": { "min": 0.1, "max": 20.0 } },
  "units": { "epsilon": "ε", "k": "份", "epsilonTotal": "ε" } }
```

范围与单位由接口给，页面不写死。`epsilonTotal` 是**每门课**的预算总量，不是全局一个。
`PATCH` 请求为顶层 `{"epsilon": 0.1, "k": 5, "epsilonTotal": 4.0}` 或其中非空子集，不加 `values` 包装；只接受这三个键，非法值返回 `422` / `INVALID_VALUE` 并带上 `field`。

预算数值最多六位小数；单次epsilon不超过epsilonTotal；总预算不能低于任一课程已消费金额。仅修改总预算不清零消费、不重采样已有缓存。epsilon或k实际变化将使下一次符合门槛的发布使用新策略并扣费。

### 5. 审计留痕（第 5 片）

`GET /api/admin/audit?from=&to=&course=&limit=50&offset=0`，管理员与审计员都可读。

```json
{ "entries": [{ "at": "2026-06-30T10:13:00+08:00", "actor": "001234",
                "actorId": "0123456789abcdef0123456789abcdef", "action": "登录", "target": "系统",
                "targetId": null, "courseId": null, "accountChange": null, "epsCost": 0 }],
  "next": 50,
  "courses": [{ "course_id": "SE201-03", "name": "数据结构" }] }
```

`actor` 是关联员工的当前登录账号，`actorId` 为不变的员工标识（系统或未知标识为 null）；账号操作另提供 `targetId`，课程操作提供 `courseId`。修改登录账号时 `accountChange` 记录 `{from, to}`，以便区分号码重新分配前后的记录；早期记录未保存当时账号，不能追溯出当时的登录账号。

- `actor`、`action` 已翻译成人与中文；`at` 是 `Asia/Shanghai` 的 ISO 时间。前端只填槽，不自建动作字典。
- `courses` 由这个接口自己返回，因为审计员只有 `audit:read`，调不了 `/api/courses`。
- 只读，没有删除或编辑入口。

from/to支持上海本地YYYY-MM-DD日期和带时区ISO时间（最多六位小数秒）；日期to含整天，ISO to含该时刻。limit默认50、上限100；offset非负。重复/未知查询键、非法或反向时间范围400。

### 6. 快照导出（第6片）

`GET /api/courses/<course_id>/export?format=csv|pdf&publication=<可选publicationId>`，仅课程所属教师。format默认csv，指定publicationId可取历史发布；省略则取最后一次发布。返回附件文件，不套JSON data。CSV为UTF-8 BOM；PDF支持中文。文件名为“课程名_学期_教师姓名”，课程名、学期和姓名取自发布快照。旧快照或姓名未设置的发布缺少姓名时使用当前任课教师姓名，并在文件中注明；当前姓名也未设置则显示“教师姓名待设置”。发布编号写在文件内容中；导出不触发发布、不扣预算，保留与看板相同的快照编号、时间和数值。
无发布409 NOT_PUBLISHED，指定快照不存在或不属于该课404 PUBLICATION_NOT_FOUND，非法/重复/未知查询参数400。看板按当前显示的 `publicationId` 导出，避免页面过期时误取较新的快照；也可输入已知的历史编号导出。教师侧栏的独立导出页只读取课程列表并调用导出接口，可直接下载最近一次或指定编号的已发布快照。Mock 模式不支持文件导出。

## 差异登记

后端实现与上面不一致时，在这里加一行：`日期 · 接口 · 改了什么 · 前端要跟着改哪里`。

2026-10-27 · GET /api/courses / GET /api/admin/audit · 课程列表保持course_id/name/teacher_id/term；审计筛选courses为course_id/name，以用户最新同步为准，不添加code/title别名。

2026-10-27 · 文档与实现对齐 · 补齐publicationId/charged、三维完整提交与五档分布示例，明确登录请求头、顶层配置请求及无历史快照预算耗尽例外；不更改API行为。

2026-11-03 · 学期管理 · 新增管理员学期列表与新建接口；新课程及变更后的学期使用四位年份加春/秋，旧课程保持原值。

2026-11-03 · 学期管理 · 列表增加课程数量及历史学期统计；新增仅可删除无关联课程学期的接口。

2026-11-03 · 表格筛选 · 新增账号与留痕完整筛选快照接口，原分页接口保持兼容。
