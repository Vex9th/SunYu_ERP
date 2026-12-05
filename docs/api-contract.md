# SunYu ERP API 接口契约

> **前端开发唯一真源。** 本文先冻结 URL、字段、枚举和业务口径，允许前端先写 TypeScript 类型与 Mock adapter。接口标记为“规划”时，页面必须显示“演示数据”，不得把 Mock 结果伪装成真实后端数据。

## 1. 状态说明

| 标记 | 含义 |
|---|---|
| 已实现 | 当前后端可以直接调用，前端不得改变既有请求和响应 |
| P0 | 第一批后端实现：项目经营主线、文件、报价合同、三段收款和仪表台 |
| P1 | 第二批后端实现：采购库存、人员排单、工时和现场费用 |
| P2 | 第三批后端实现：调试变更、验收质保、发票和售后 |

接口前缀统一为 `/api`。除健康检查和认证接口外，全部使用登录后的 HttpOnly Session Cookie。

### 1.1 当前真实可接入范围（2026-09-01）

除第 3 节原有接口外，当前后端已经实现并挂载以下子集：

- 项目阶段：阶段列表、计划修改、带幂等键的状态流转；
- 项目经营：文件版本、报价、合同、三段收款、项目仪表台与总仪表台；
- 采购：官方 `.xlsx` 模板、上传预检与确认、采购清单与采购行、采购单、付款、到货、进项票、反冲审计、项目采购概览和隐藏成本报价单；
- 库存：库存物品、期初库存、库存调整、不可变流水、项目领用和领用冲销；
- 人员：施工员、停用/启用、项目排单状态流转、当日上工查询和批量原子提交、单条上工新增/编辑/作废；
- 现场：施工日报确认与纠错审计、人员垫资、分次报销和作废；
- 交付：图纸会签、调试、工程变更、验收、质保、发票、售后和交付汇总。

本节只说明实现进度，不改变后文冻结的完整契约。上述接口均已连接真实后端，页面不得继续显示为“演示数据”。

## 2. 全局约定

### 2.1 请求和响应

- JSON 字段使用 `snake_case`，后端严格拒绝未知字段。
- 已有成功响应保持裸对象、裸数组或 `204`，不增加 `{code, data}` 外壳。
- 新增普通列表统一返回；`page` 默认 1，`page_size` 默认 50、最大 200：

```json
{
  "items": [],
  "total": 0,
  "page": 1,
  "page_size": 50
}
```

- 固定小集合，如项目阶段和图纸会签，直接返回数组。
- 新增可编辑资源响应包含 `revision: integer`；更新请求携带 `expected_revision`。版本不一致返回 `409`，并在错误中给出 `current_revision`。
- 对尚不存在的项目单例资源使用 `PUT` 创建时，`expected_revision` 传 `null`；资源已经存在后必须传当前整数版本。
- 除“已实现”遗留接口外，所有规划中的 `POST`（创建业务记录、上传版本或产生状态事件）都必须带请求头 `Idempotency-Key: <UUID>`；同一键、Method、Path 和请求内容返回第一次结果，相同键但内容不同返回 `409`。`GET`、`PUT` 和 `DELETE` 不使用该请求头。
- 创建成功返回 `201`；普通读取/更新/状态动作返回 `200`；无响应体的成功操作返回 `204`。

新增接口的错误响应在兼容现有 `detail` 的基础上增加稳定字段：

```json
{
  "detail": "Resource was modified",
  "error_code": "REVISION_CONFLICT",
  "field_errors": {},
  "current_revision": 3
}
```

前端优先识别 `error_code`，无法识别时显示 `detail`。常用状态码：`401` 未登录、`404` 不存在、`409` 状态/并发/幂等冲突、`422` 字段校验失败、`503` 本地服务或备份失败。

### 2.2 基础类型

| 类型 | 规则 | 示例 |
|---|---|---|
| 项目标识 | URL 使用 `{project_code}`，创建后不可修改 | `SY-2026-001` |
| 子资源标识 | SQLite 正整数 | `17` |
| 金额 | 人民币分，字段以 `_cents` 结尾，禁止浮点金额 | `1280000` 表示 ¥12,800.00 |
| 比例 | 基点 `basis_points`，`10000 = 100%` | `3000` 表示 30% |
| 数量 | 十进制字符串，最多 3 位小数 | `"2.500"` |
| 业务日期 | `YYYY-MM-DD`，按 `Asia/Shanghai` 理解 | `2026-09-30` |
| 时间戳 | 带时区 ISO 8601，后端按 UTC 保存 | `2026-08-28T08:30:00+00:00` |
| 可空文本 | 空白 trim 后转 `null` | `null` |

数据库可将数量换算为 `quantity_milli` 保存，但 API 始终收发十进制字符串 `quantity`。前端金额始终保留整数分，数量和日期始终保留字符串，不得先转为 JavaScript 浮点数再提交。

### 2.3 通用状态与业务原则

- 项目阶段：`pending | in_progress | blocked | completed | skipped`。
- 项目生命周期：现有 `active | archived` 保持不变；P0 新增可空的关闭类型 `closure_type: cancelled | completed | null`。新页面统一调用 `/close`；旧 `/archive` 永久兼容并产生 `closure_type = null`，不得猜成项目流产。两个入口都保留第一次关闭结果，重复关闭不改写原因。
- 项目归档、业务作废、库存冲销均保留历史，不物理删除事实记录。
- 报价被拒绝不会自动关闭项目；由用户另行确认是否关闭。
- 合同额、应收、实际到账、发票、采购成本、人员成本是不同事实，不互相代替。
- 到货确认才增加库存；上传采购 Excel 不直接入库。
- 图纸会签可以确认“无需图纸”，上传附件不是提交前提。
- 发票不是收款，报销不是二次成本，质保续费价格也不是收入。

## 3. 已实现接口

### 3.1 健康检查与认证

| Method | Path | 请求 | 成功响应 |
|---|---|---|---|
| GET | `/api/health` | 无 | `{"status":"ok"}` |
| GET | `/api/auth/session` | 无 | 登录状态、初始化状态、当前用户、权限和项目范围 |
| POST | `/api/auth/bootstrap` | `username`、`password`、`display_name`，旧库另需 `legacy_password` | `200` 会话；仅本机首次创建主账号 |
| POST | `/api/auth/setup` | 已退役 | `410` |
| POST | `/api/auth/login` | `username`、`password` | `204` 并写入 Session Cookie |
| POST | `/api/auth/logout` | 无 | `204` 并清除 Cookie |

新账号密码为 8–128 字符，保留空白，不沿用共享六位口令会话。前端根据 `/api/auth/session` 的 `bootstrap_required` 显示主账号初始化或账号登录；原六位口令仅用于旧库首次初始化的身份验证。

### 3.2 公司与联系人

`CompanyInput`：`name` 必填；`taxpayer_id`、`registered_address`、`registered_phone`、`bank_name`、`bank_account`、`notes` 可空。

`ContactInput`：`name` 必填；`phone`、`email`、`position`、`notes` 可空。

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/companies` | 返回 `CompanySummary[]`，包含 `contact_count` |
| POST | `/api/companies` | 请求 `CompanyInput`，返回 `201 CompanyDetail` |
| GET | `/api/companies/{company_id}` | 返回 `CompanyDetail`，包含 `contacts` |
| GET | `/api/companies/{company_id}/ledger` | 返回只读公司往来汇总及项目、采购单、合同明细 |
| PUT | `/api/companies/{company_id}` | 完整 `CompanyInput`，返回 `CompanyDetail` |
| DELETE | `/api/companies/{company_id}` | 未被项目引用时返回 `204` |
| POST | `/api/companies/{company_id}/contacts` | 请求 `ContactInput`，返回 `201 Contact` |
| PUT | `/api/companies/{company_id}/contacts/{contact_id}` | 完整 `ContactInput`，返回 `Contact` |
| DELETE | `/api/companies/{company_id}/contacts/{contact_id}` | 返回 `204` |

公司往来响应为 `{company_id, supplier: {summary, orders}, customer: {summary, projects}}`，所有金额均为整数分。同一公司兼有客户与供应商身份时两侧分别汇总，不互相抵扣；读取不写入或补造历史账目。

- `supplier.orders` 按采购单列出 `order_id`、`order_no`、`project_id`、`project_code`、`project_name`、`ordered_on`、`status`，以及 `ordered_amount_cents`、`paid_amount_cents`、`unpaid_amount_cents`、`invoiced_amount_cents`、`uninvoiced_amount_cents`。仅计入已确认、部分到货和已到货采购单，付款与进项票仅计入未冲销记录；未付/未开票分别按每单差额取非负值。`summary` 为同名金额合计及 `project_count`、`order_count`。
- `customer.projects` 包含项目标识、名称及 `contracts`；有效合同额仅计入该公司作为合同客户的已签署/已完成合同，金额按项目分摊。已终止合同存在有效历史到账的分摊也保留明细和实收，但不计入有效合同额，未收为零。每份合同返回 `allocation_id`、`contract_id`、`contract_no`、`title`、`status`（`signed/completed/terminated`）、`signed_on`、`allocated_amount_cents`（原分摊额）、`received_amount_cents`、`unreceived_amount_cents`。
- 客户项目与 `summary` 的金额字段为 `contracted_amount_cents`、`allocated_received_amount_cents`、`unreceived_amount_cents`、`unallocated_received_amount_cents`、`invoiced_amount_cents`。未关联合同的有效收款按项目甲方单列；仅已登记销项发票按项目甲方汇总，不推断对应合同、不推算合同未开票。`summary` 另含 `project_count`、去重后的 `contract_count`。
- 页面筛选后的合计覆盖全部符合条件的记录，不受分页影响。供应商支持项目/下单日期/未付/未开票筛选，客户按项目筛选。

### 3.3 项目与备份

`ProjectInput`：`project_code`、`company_id`、`name` 必填，`description` 可空。新增可选 `project_category: standard | trade`，分别表示工程和贸易；省略时默认为 `standard`。显式传入 `null`、空字符串或其他值返回 `422`。项目创建、列表、详情、更新、关闭、恢复和仪表台项目对象均返回 `project_category`；项目创建后不允许通过更新接口修改类别。

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/projects?status=active\|archived\|all` | 返回 `ProjectSummary[]` |
| POST | `/api/projects` | 请求 `ProjectInput`，返回 `201 Project` |
| POST | `/api/projects/{project_code}/archive` | `{"reason": string|null}`，返回 `Project` |
| GET | `/api/projects/{project_code}/dashboard` | 返回 `project`、`company`、`contacts`、`documents` |
| GET | `/api/system/overview` | 返回数据目录、SQLite 路径、备份设置、调度状态和最后一次备份 |
| PUT | `/api/system/backup-settings` | `directory`、`interval_hours`、`retention_days`，返回保存后的设置 |
| POST | `/api/system/backups` | 立即备份，返回 `201 {path, created_at, warning?}` |
| POST | `/api/system/backup-tasks` | 提交后台备份，返回 `202 {task_id, status}`；已有手动任务运行时返回同一任务编号 |
| GET | `/api/system/backup-tasks/{task_id}` | 查询 `status`、`phase`、起止时间、`path`、`warning`、`error_code`；任务不存在返回 `404` |

备份目录是本机可访问文件夹，允许选择群晖同步目录；SQLite 主库仍放在本机 `Data` 目录。

后台备份状态为 `running | success | failed | interrupted`；运行阶段为 `queued | creating | cleaning`，结束阶段为 `finished | failed | interrupted`。状态查询超时不代表备份失败。手动和自动备份共用单进程互斥；重启时将遗留任务标记为中断。旧同步接口继续保留。

## 4. P0：项目经营主线

### 4.1 项目详情与阶段

工程项目（`project_category = standard`）固定阶段代码及顺序：

1. `planning` 项目规划
2. `site_survey` 现场测绘
3. `quotation` 我方报价
4. `technical_agreement` 技术协议
5. `contract` 合同签订/周期确认
6. `advance_payment` 预付款
7. `mechanical_design` 机械设计
8. `electrical_design` 电气设计
9. `procurement` 采购
10. `staffing` 人员排单
11. `mechanical_signoff` 机械图纸会签
12. `electrical_signoff` 电气图纸会签
13. `construction` 施工
14. `progress_payment` 进度款
15. `commissioning` 调试
16. `acceptance` 验收
17. `final_payment` 尾款
18. `closeout` 收尾

贸易项目（`project_category = trade`）仅初始化以下五个阶段，顺序为：

1. `contract` 合同签订
2. `advance_payment` 预付款
3. `procurement` 采购
4. `acceptance` 签收
5. `final_payment` 尾款

贸易签收复用现有 `acceptance` 阶段代码，前端按项目类别显示名称；工程项目仍显示“验收”。数据库在新建项目时按类别一次性初始化阶段。升级时所有旧项目保持 `standard` 和原有 18 阶段，阶段状态、计划、事件及历史记录不变。阶段列表按所属类别校验完整性；访问当前项目模板以外的已知阶段返回 `404 STAGE_NOT_FOUND`。

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/projects/{project_code}` | 返回 `ProjectDetail` |
| PUT | `/api/projects/{project_code}` | `company_id`、`name`、`description`、`expected_revision`；项目编号和类别不可改 |
| POST | `/api/projects/{project_code}/close` | Header `Idempotency-Key`；`closure_type`、`reason`、`expected_revision`；返回关闭后的项目 |
| GET | `/api/projects/{project_code}/stages` | 返回固定顺序的 `ProjectStage[]` |
| PUT | `/api/projects/{project_code}/stages/{stage_code}` | 修改 `planned_start_on`、`planned_end_on`、`notes`、`expected_revision` |
| POST | `/api/projects/{project_code}/stages/{stage_code}/transition` | `to_status`、`occurred_at`、`reason`、`expected_revision` |

`ProjectStage` 核心字段：`stage_code`、`status`、`status_reason`、`planned_start_on`、`planned_end_on`、`started_at`、`blocked_at`、`completed_at`、`notes`、`revision`。允许流转：`pending → in_progress/skipped`、`in_progress → blocked/completed/skipped`、`blocked → in_progress/skipped`；`completed/skipped → in_progress` 仅用于纠错。进入 `blocked/skipped` 或从终态纠错都必须填写原因，所有流转保留事件历史。

两类项目使用相同的手动状态流转、修订冲突及幂等规则；阶段顺序用于展示，不自动驱动合同、收款、采购或交付记录。正常完结（`closure_type = completed`）要求该项目的全部阶段为 `completed/skipped`，且项目应收与有效合同未收均为零。工程还要求最新最终验收记录为 `passed/passed_with_punch`；贸易以签收阶段为 `completed/skipped` 替代该工程验收条件，不要求额外最终验收记录。仪表台 `completion_check.final_acceptance_ready` 在工程表示最终验收通过，在贸易表示签收阶段完成或跳过；现有字段和阻塞代码保持兼容。取消归档、恢复以及其他业务功能保持原规则。

### 4.2 文件和版本归档（已实现）

文件类别：

`planning_minutes | site_survey | quotation | technical_agreement | contract | mechanical_design | electrical_design | procurement_list | procurement_contract | mechanical_signoff | electrical_signoff | construction | commissioning | acceptance | invoice | warranty | after_sales | other`

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/projects/{project_code}/documents?category=&page=&page_size=` | 返回文档分页列表 |
| POST | `/api/projects/{project_code}/documents` | `multipart/form-data`：`category`、`title`、`notes?`、`file`；返回 `201 DocumentDetail` |
| GET | `/api/projects/{project_code}/documents/{document_id}` | 返回文档及全部版本 |
| PUT | `/api/projects/{project_code}/documents/{document_id}` | JSON：`title`、`notes`、`expected_revision` |
| POST | `/api/projects/{project_code}/documents/{document_id}/versions` | multipart：`file`、`notes?`、`expected_revision`；返回 `201 DocumentVersion` |
| GET | `/api/projects/{project_code}/documents/{document_id}/versions/{version_id}/download` | 返回原文件流和安全文件名 |
| POST | `/api/projects/{project_code}/documents/{document_id}/archive` | `reason`、`expected_revision`；仅归档，不删磁盘文件 |

`DocumentVersion`：`id`、`version_number`、`original_filename`、`content_type`、`size_bytes`、`sha256`、`notes`、`created_at`。同一逻辑文档的物理路径固定为 `Data/Projects/<project_code>/<category>/<document_id>/...`，不能只按类别共用版本号。

API 的 `title` 映射现有数据库列 `documents.logical_name`，不新增第二个同义字段。所有 `document_version_ids` 必须存在、未归档并属于 URL 中的当前项目；请求中出现重复 ID 或跨项目 ID 均返回 `422`。

### 4.3 报价

> 实现状态：已实现。

报价状态：`draft | sent | accepted | rejected | withdrawn`。

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/projects/{project_code}/quotes?page=&page_size=` | 返回报价版本分页列表 |
| POST | `/api/projects/{project_code}/quotes` | `quote_date`、`amount_cents`、`valid_until`、`notes`、`document_version_ids`；返回 `201 Quote` |
| GET | `/api/projects/{project_code}/quotes/{quote_id}` | 返回 `Quote` |
| PUT | `/api/projects/{project_code}/quotes/{quote_id}` | 草稿可改字段加 `expected_revision` |
| POST | `/api/projects/{project_code}/quotes/{quote_id}/transition` | `to_status`、`occurred_at`、`reason`、`expected_revision` |

后端生成项目内连续的 `version_number`。被接受的报价金额仍只是报价事实；签订合同后，以合同分摊额作为经营收入基准。

### 4.4 合同与项目分摊

> 实现状态：已实现。

合同状态：`draft | signed | completed | terminated`。

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/projects/{project_code}/contracts?page=&page_size=` | 返回与项目关联的合同分页列表 |
| POST | `/api/projects/{project_code}/contracts` | `contract_no`、`title`、`customer_company_id`、`signed_on`、`total_amount_cents`、`final_delivery_on`、`allocations`、`notes`、`document_version_ids`；默认 `draft` |
| GET | `/api/projects/{project_code}/contracts/{contract_id}` | 返回合同、项目分摊和附件引用 |
| PUT | `/api/projects/{project_code}/contracts/{contract_id}` | 可编辑字段加 `expected_revision` |
| POST | `/api/projects/{project_code}/contracts/{contract_id}/transition` | `to_status`、`occurred_at`、`reason`、`expected_revision` |

草稿的 `signed_on`、`final_delivery_on` 允许为 `null`；转为 `signed` 时必须补齐签订日期、最终交付日期和完整分摊。`allocations` 为 `[{"project_code":"SY-2026-001","amount_cents":1280000}]`，已签合同时合计必须等于合同总额。前端第一版可只操作当前项目的一条分摊，但类型必须保留数组，避免以后一个合同对应多个项目时重做页面。

### 4.5 三段收款

> 实现状态：已实现。

固定收款节点：`advance | progress | final`。计划完成状态由金额自动计算：`unplanned | scheduled | partial | paid`，另返回只读 `is_overdue: boolean`，避免“部分到账且已逾期”无法表达。到账记录状态：`active | voided`。收款方式：`bank_transfer | cash | other`；P0 不把未兑付承兑票据计入实际到账。

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/projects/{project_code}/payments` | 返回合同基准、三个节点、总实收和总未收 |
| PUT | `/api/projects/{project_code}/payment-terms/{milestone}` | `due_on`、`planned_amount_cents`、`notes`、`expected_revision` |
| POST | `/api/projects/{project_code}/receipts` | Header `Idempotency-Key`；`contract_allocation_id`（可空）、`milestone`、`received_on`、`amount_cents`、`payment_method`、`reference_no`、`notes` |
| PUT | `/api/projects/{project_code}/receipts/{receipt_id}` | 仅可改说明类字段和 `expected_revision`；金额纠错使用作废后重录 |
| POST | `/api/projects/{project_code}/receipts/{receipt_id}/void` | `voided_on`、`reason`、`expected_revision` |

项目收款概览固定返回以下独立口径：

- `contracted_amount_cents`：有效 `signed/completed` 合同在当前项目的分摊合计；
- `receivable_amount_cents`：三个有效付款计划合计；
- `received_amount_cents`：当前项目全部未作废到账合计；
- `allocated_received_amount_cents`：已经核销到合同分摊的未作废到账；
- `unallocated_received_amount_cents`：`contract_allocation_id = null` 的待分配到账；
- `outstanding_receivable_cents = max(receivable_amount_cents - received_amount_cents, 0)`；
- `contract_collection_basis_points = allocated_received_amount_cents / contracted_amount_cents`；
- 每个节点另返回 `planned_amount_cents`、`received_amount_cents`、`outstanding_amount_cents`、`term_fulfillment_basis_points` 和 `is_overdue`。

任何分母为 0 时比例返回 `null`，不能除零或显示 100%。待分配到账可以降低项目总未收，但不得静默计入任一合同的回款比例。

### 4.6 总仪表台和项目仪表台（已实现）

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/dashboard` | 总览：项目阶段、三段收款、近期交付、待办、备份告警 |
| GET | `/api/projects/{project_code}/dashboard` | 在已有四个字段后增量加入 `stages`、`commercial`、`costs`、`profit`、`receivables`、`todos` |

项目仪表台不得删除当前已有的 `project`、`company`、`contacts`、`documents`。`costs` 分为 `material_consumed_cents`、`labor_cents`、`field_material_cents`、`total_cents`；另列 `procurement_committed_cents`、`procurement_received_cents` 和采购付款现金流，不重复计入利润。在 P1 成本模块接通前，成本和利润字段返回 `null`，并返回 `costs.completeness: "unavailable"`；接通后为 `complete | partial`，不显示伪造的零成本高利润。

### 4.7 P0 完整响应类型

以下 TypeScript 等价类型冻结 P0 响应字段。`readonly` 表示字段由后端计算或生成，不是对应写请求的一部分。

```ts
type ISODate = string
type ISODateTime = string
type MoneyCents = number
type BasisPoints = number

interface PagedResult<T> {
  items: T[]
  total: number
  page: number
  page_size: number
}

interface CompanyRecord {
  id: number
  name: string
  taxpayer_id: string | null
  registered_address: string | null
  registered_phone: string | null
  bank_name: string | null
  bank_account: string | null
  notes: string | null
  created_at: ISODateTime
  updated_at: ISODateTime
}

interface ContactRecord {
  id: number
  company_id: number
  name: string
  phone: string | null
  email: string | null
  position: string | null
  notes: string | null
  created_at: ISODateTime
  updated_at: ISODateTime
}

type ProjectStatus = 'active' | 'archived'
type ProjectCategory = 'standard' | 'trade'
type ClosureType = 'cancelled' | 'completed'

interface ProjectDetail {
  id: number
  project_code: string
  project_category: ProjectCategory
  company_id: number
  company_name: string
  name: string
  description: string | null
  status: ProjectStatus
  closure_type: ClosureType | null
  archive_reason: string | null
  archived_at: ISODateTime | null
  revision: number
  created_at: ISODateTime
  updated_at: ISODateTime
}

type ProjectStageStatus =
  | 'pending'
  | 'in_progress'
  | 'blocked'
  | 'completed'
  | 'skipped'

interface ProjectStage {
  stage_code: string
  status: ProjectStageStatus
  status_reason: string | null
  planned_start_on: ISODate | null
  planned_end_on: ISODate | null
  started_at: ISODateTime | null
  blocked_at: ISODateTime | null
  completed_at: ISODateTime | null
  notes: string | null
  revision: number
}

interface DashboardDocumentSummary {
  document_count: number
  version_count: number
  categories: Array<{
    category: string
    document_count: number
    version_count: number
  }>
}

interface DocumentVersion {
  id: number
  version_number: number
  original_filename: string
  content_type: string
  size_bytes: number
  sha256: string
  notes: string | null
  created_at: ISODateTime
}

interface DocumentSummary {
  id: number
  project_code: string
  category: string
  title: string
  notes: string | null
  latest_version_number: number
  archived_at: ISODateTime | null
  revision: number
  created_at: ISODateTime
  updated_at: ISODateTime
}

interface DocumentDetail extends DocumentSummary {
  versions: DocumentVersion[]
}

type QuoteStatus = 'draft' | 'sent' | 'accepted' | 'rejected' | 'withdrawn'

interface Quote {
  id: number
  project_code: string
  version_number: number
  status: QuoteStatus
  quote_date: ISODate
  amount_cents: MoneyCents
  valid_until: ISODate | null
  notes: string | null
  document_version_ids: number[]
  revision: number
  created_at: ISODateTime
  updated_at: ISODateTime
}

type ContractStatus = 'draft' | 'signed' | 'completed' | 'terminated'

interface ContractAllocation {
  id: number
  contract_id: number
  project_code: string
  amount_cents: MoneyCents
}

interface Contract {
  id: number
  contract_no: string
  title: string
  customer_company_id: number
  customer_company_name: string
  status: ContractStatus
  signed_on: ISODate | null
  total_amount_cents: MoneyCents
  final_delivery_on: ISODate | null
  allocations: ContractAllocation[]
  notes: string | null
  document_version_ids: number[]
  revision: number
  created_at: ISODateTime
  updated_at: ISODateTime
}

type PaymentMilestone = 'advance' | 'progress' | 'final'
type PaymentTermStatus = 'unplanned' | 'scheduled' | 'partial' | 'paid'
type ReceiptStatus = 'active' | 'voided'
type PaymentMethod = 'bank_transfer' | 'cash' | 'other'

interface PaymentTerm {
  id: number | null
  milestone: PaymentMilestone
  due_on: ISODate | null
  planned_amount_cents: MoneyCents
  received_amount_cents: MoneyCents
  outstanding_amount_cents: MoneyCents
  term_fulfillment_basis_points: BasisPoints | null
  status: PaymentTermStatus
  is_overdue: boolean
  notes: string | null
  revision: number | null
}

interface Receipt {
  id: number
  project_code: string
  contract_allocation_id: number | null
  milestone: PaymentMilestone
  received_on: ISODate
  amount_cents: MoneyCents
  payment_method: PaymentMethod
  reference_no: string | null
  notes: string | null
  status: ReceiptStatus
  voided_on: ISODate | null
  void_reason: string | null
  revision: number
  created_at: ISODateTime
  updated_at: ISODateTime
}

interface PaymentOverview {
  contracted_amount_cents: MoneyCents
  receivable_amount_cents: MoneyCents
  received_amount_cents: MoneyCents
  allocated_received_amount_cents: MoneyCents
  unallocated_received_amount_cents: MoneyCents
  outstanding_receivable_cents: MoneyCents
  contract_collection_basis_points: BasisPoints | null
  terms: PaymentTerm[]
  receipts: Receipt[]
}

type CostCompleteness = 'unavailable' | 'partial' | 'complete'

interface ProjectCostSummary {
  material_consumed_cents: MoneyCents | null
  labor_cents: MoneyCents | null
  field_material_cents: MoneyCents | null
  total_cents: MoneyCents | null
  procurement_committed_cents: MoneyCents | null
  procurement_received_cents: MoneyCents | null
  procurement_paid_cents: MoneyCents | null
  completeness: CostCompleteness
}

interface ProjectProfitSummary {
  contracted_amount_cents: MoneyCents
  actual_cost_cents: MoneyCents | null
  actual_profit_cents: MoneyCents | null
  margin_basis_points: BasisPoints | null
}

interface DashboardTodo {
  code: string
  severity: 'info' | 'warning' | 'danger'
  project_code: string | null
  due_on: ISODate | null
  title: string
  description: string | null
}

interface ProjectDashboard {
  project: ProjectDetail
  company: CompanyRecord
  contacts: ContactRecord[]
  documents: DashboardDocumentSummary
  stages: ProjectStage[]
  commercial: {
    accepted_quote: Quote | null
    contracts: Contract[]
  }
  costs: ProjectCostSummary
  profit: ProjectProfitSummary
  receivables: PaymentOverview
  todos: DashboardTodo[]
}

interface DashboardProjectRow {
  project: ProjectDetail
  current_stage: ProjectStage | null
  contracted_amount_cents: MoneyCents
  received_amount_cents: MoneyCents
  outstanding_receivable_cents: MoneyCents
  final_delivery_on: ISODate | null
  actual_profit_cents: MoneyCents | null
}

interface GlobalDashboard {
  generated_at: ISODateTime
  summary: {
    active_project_count: number
    overdue_receivable_count: number
    upcoming_delivery_count: number
    contracted_amount_cents: MoneyCents
    received_amount_cents: MoneyCents
    outstanding_receivable_cents: MoneyCents
  }
  projects: DashboardProjectRow[]
  todos: DashboardTodo[]
  backup: {
    healthy: boolean
    last_success_at: ISODateTime | null
    message: string | null
  }
}
```

`GET /api/dashboard` 返回 `GlobalDashboard`，`GET /api/projects/{project_code}/dashboard` 返回 `ProjectDashboard`。普通项目列表在 P0 增量返回 `ProjectDetail[]`；字段只能新增，不能删除现有字段。

## 5. P1：采购与库存

### 5.1 采购清单与 Excel 导入（已实现）

采购清单状态：`draft | confirmed | superseded`。采购单状态：`draft | confirmed | partially_received | received | cancelled`。

采购行核心字段：`sequence_no`、`category`、`name`、`specification`、`brand`、`model`、`quantity`、`unit`、`unit_cost_cents`、`quoted_unit_price_cents`，以及只读派生状态：

- `order_status`: `not_ordered | partial | ordered | over_ordered`
- `payment_status`: `unpaid | partial | paid`
- `receipt_status`: `not_received | partial | received`
- `invoice_status`: `not_invoiced | partial | invoiced`
- `usage_status`: `unused | partial | used`

前端不得提交或自行保存这些状态。

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/procurement/import-template.xlsx` | 下载官方采购模板 |
| POST | `/api/projects/{project_code}/procurement-imports/preview` | multipart `file`；返回 `201` 导入批次、预览行和逐格错误 |
| POST | `/api/projects/{project_code}/procurement-imports/{import_id}/confirm` | Header `Idempotency-Key`；`list_name`、`expected_revision`；原子生成正式清单 |
| GET | `/api/projects/{project_code}/procurement-lists?page=&page_size=` | 返回采购清单分页列表 |
| GET | `/api/projects/{project_code}/procurement-options` | 返回项目全部清单与物料的轻量选项目录 `{lists, lines}`，独立于列表分页 |
| POST | `/api/projects/{project_code}/procurement-lists` | `name`、`notes`；返回 `201 ProcurementList` |
| GET | `/api/projects/{project_code}/procurement-lists/{list_id}` | 返回清单、行和派生状态汇总 |
| PUT | `/api/projects/{project_code}/procurement-lists/{list_id}` | `name`、`notes`、`expected_revision` |
| POST | `/api/projects/{project_code}/procurement-lists/{list_id}/lines` | 采购行核心字段；返回 `201 ProcurementLine` |
| PUT | `/api/projects/{project_code}/procurement-lists/{list_id}/lines/{line_id}` | 可编辑字段加 `expected_revision` |
| DELETE | `/api/projects/{project_code}/procurement-lists/{list_id}/lines/{line_id}` | 删除草稿清单行；成功返回 `204` |
| POST | `/api/projects/{project_code}/procurement-lists/{list_id}/confirm` | `expected_revision`，确认后普通编辑受限 |
| GET | `/api/projects/{project_code}/procurement-overview` | 返回采购状态计数、金额和异常待办 |

Excel 限制：`.xlsx`、最大 20 MB、最多 10,000 条数据行；预检不写正式采购数据和库存；确认必须全有或全无。物料自动匹配只做规范化后的精确匹配，模糊匹配必须由用户确认。

选项目录保留所有清单状态用于历史名称展示，新采购单只选择已确认清单。已订足数量的物料仍允许补充采购，超量原因沿用采购单接口校验。

### 5.2 采购单、付款、到货与进项票（已实现）

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/projects/{project_code}/purchase-orders?page=&page_size=&status=` | 返回采购单分页列表 |
| GET | `/api/projects/{project_code}/purchase-order-number-preview?supplier_company_id=&ordered_on=YYYY-MM-DD` | 返回 `{order_no}`，只预览、不占号 |
| POST | `/api/projects/{project_code}/purchase-orders` | `order_no`、`supplier_company_id`、`ordered_on`、`expected_delivery_on`、`lines`、`notes`、`document_version_ids`；可选 `tax_rate_bps` |
| GET | `/api/projects/{project_code}/purchase-orders/{order_id}` | 返回采购单、付款、到货和发票汇总 |
| PUT | `/api/projects/{project_code}/purchase-orders/{order_id}` | 草稿可编辑字段加 `expected_revision` |
| POST | `/api/projects/{project_code}/purchase-orders/{order_id}/confirm` | `expected_revision` |
| POST | `/api/projects/{project_code}/purchase-orders/{order_id}/cancel` | `reason`、`expected_revision` |
| POST | `/api/projects/{project_code}/purchase-orders/{order_id}/supplier-payments` | Header `Idempotency-Key`；`paid_on`、`amount_cents`、`payment_method`、`reference_no`、`allocations`、`notes` |
| POST | `/api/projects/{project_code}/purchase-orders/{order_id}/goods-receipts` | Header `Idempotency-Key`；`received_on`、`warehouse_name`、`lines`、`notes` |
| POST | `/api/projects/{project_code}/purchase-orders/{order_id}/supplier-invoices` | Header `Idempotency-Key`；`invoice_no`、`invoiced_on`、`amount_cents`、`allocations`、`document_version_ids` |
| POST | `/api/projects/{project_code}/supplier-payments/{payment_id}/reverse` | `reason`、`expected_revision`；冲销供应商付款 |
| POST | `/api/projects/{project_code}/goods-receipts/{receipt_id}/reverse` | `reason`、`expected_revision`；冲销到货并反向写库存流水 |
| POST | `/api/projects/{project_code}/supplier-invoices/{invoice_id}/reverse` | `reason`、`expected_revision`；冲销进项票记录 |

P1 不允许超付款、超到货或超开票；超下单必须填写原因。到货确认和库存入库处于同一 SQLite 事务。

新建采购单时 `order_no` 为空字符串表示自动编号，手动非空编号仍沿用原校验。格式为 `PO_<项目名称缩写>_<YYYYMMDD>_<供应商名称缩写>_<至少三位流水号>`：中文取拼音首字母，英文和数字保留并转大写，名称片段最多 24 位；无法提取名称时用 `P<项目ID>` / `S<供应商ID>`。下单日期决定编号日期。预览不保证占号，保存时在同一写事务中分配最终唯一号码，响应中的 `order_no` 为准；相同幂等请求重试返回原订单及编号。编辑已有采购单仍须提供非空单号，不会自动重编号，历史编号保持不变。

税率采用未税加税口径：`unit_cost_cents` 为未税成本单价，订单可选 `tax_rate_bps` 为 `0..10000` 的整数，`1300` 表示 `13%`，`125` 表示 `1.25%`。禁止布尔值、字符串和小数类型。创建时省略或传 `null` 表示未设置、不加税；`0` 表示明确设置为零税率。草稿编辑省略该字段保留原税率，显式 `null` 清除税率；已确认订单不允许直接修改金额或税率。

金额逐行计算，以分为单位四舍五入：先由单价和数量得到 `net_amount_cents`，再计算 `tax_amount_cents = HALF_UP(net_amount_cents × tax_rate_bps / 10000)`。行 `line_amount_cents` 是未税金额与税额之和；订单返回 `tax_rate_bps`、`net_amount_cents`、`tax_amount_cents` 和含税 `ordered_amount_cents`，各合计取对应行金额之和。例：未税 `10000` 分、税率 `1300`，税额为 `1300` 分、含税采购额为 `11300` 分。后端校验每行及整单含税金额不得溢出 SQLite 整数范围。

采购单行可选 `gross_unit_cost_cents`（非负整数，单位分）。省略或 `null` 时继续按未税单价计价；有值时表示含税单价是原报价，`unit_cost_cents` 必须等于 `HALF_UP(gross_unit_cost_cents × 10000 / (10000 + tax_rate_bps))`。含税行金额为 `HALF_UP(gross_unit_cost_cents × quantity)`，未税行金额由含税行金额除以税率系数再四舍五入，税额为两者之差，避免从舍入后的未税单价重新加税。例：含税单价 `75000` 分，税率 `1300`，数量 `39`，未税单价 `66372` 分、未税合计 `2588496` 分、税额 `336504` 分、含税合计 `2925000` 分。单价均显示两位小数；未税行合计不必等于显示的未税单价乘数量。界面以最后手动输入的一侧作为计价依据，变更税率保留这一侧，编辑时从该可选字段恢复。前后端必须一起升级。新增列默认为 `null`，不回算旧单金额。

付款与进项票按含税行金额校验上限；公司供应商往来、项目采购概览及成本看板的采购承诺使用同一含税金额。设置过税率的订单以含税金额入库，分批到货分摊成本，最后一批吸收尾差；冲销保留原到货金额并反向写库存流水。未设置税率的历史订单保留原到货成本规则。

升级只新增字段，旧订单税率为 `null`、行税额为 `0`，不重算历史付款、开票和库存流水。旧请求省略税率时保持原请求指纹，升级前的幂等缓存仍原样返回；缓存响应可能没有新增税率字段，客户端应按未设置兼容。前后端应一起升级。

- 采购单 `lines`：`procurement_line_id`、`quantity`、`unit_cost_cents`、`overage_reason`。
- 到货 `lines`：`purchase_order_line_id`、`quantity`。
- 付款/发票 `allocations`：`purchase_order_line_id`、`amount_cents`；分摊合计必须等于单据金额，后端不猜一笔部分付款属于哪些物品。

### 5.3 库存

库存物品核心字段：`id`、`brand`、`name`、`model`、`specification`、`unit`、`quantity`、`average_unit_cost_cents`、`inventory_value_cents`、`revision`。

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/inventory/items?page=&page_size=&query=&status=` | 展示全部库存和搜索结果 |
| POST | `/api/inventory/items` | `brand`、`name`、`model`、`specification`、`unit`、`opening_quantity`、`opening_unit_cost_cents`、`notes`；初始数量在同一事务生成期初流水 |
| GET | `/api/inventory/items/{item_id}` | 返回物品、余额和最近流水 |
| PUT | `/api/inventory/items/{item_id}` | 档案字段加 `expected_revision` |
| GET | `/api/inventory/items/{item_id}/movements?page=&page_size=` | 返回不可变库存流水 |
| POST | `/api/inventory/adjustments` | Header `Idempotency-Key`；`item_id`、`quantity_delta`、`unit_cost_cents`、`reason`、`occurred_on` |
| POST | `/api/projects/{project_code}/inventory-issues` | Header `Idempotency-Key`；`issued_on`、`worker_id`、`lines`、`notes` |
| POST | `/api/projects/{project_code}/inventory-issues/{issue_id}/reverse` | Header `Idempotency-Key`；`reason`、`expected_revision` |

所有库存增减都产生不可变 `InventoryMovement`。采购入库使用移动加权平均成本；项目领用按出库时平均成本固化项目成本；默认禁止负库存。

手工新建库存物品时，`opening_quantity` 使用十进制字符串；数量为 `"0"` 时 `opening_unit_cost_cents` 可为 `null`，数量大于 0 时必须提供非负成本价。

项目领用 `lines`：`inventory_item_id`、`procurement_line_id`（可空）、`quantity`。若填写采购行，它必须属于当前项目；实际出库成本始终由库存流水计算，前端不提交成本。

### 5.4 隐藏成本价的报价单（已实现）

| Method | Path | 请求/响应 |
|---|---|---|
| POST | `/api/projects/{project_code}/procurement-lists/{list_id}/quote-exports` | `title`、`customer_company_id`、`notes`；返回 `201 QuoteExport` |
| GET | `/api/projects/{project_code}/quote-exports/{export_id}/download` | 下载 `.xlsx` 报价单 |

导出必须从独立的客户 DTO 新建工作簿，只写报价字段；不得把成本价放入隐藏列、隐藏工作表或公式缓存。

## 6. P1：施工员、排单与现场成本

### 6.1 施工员和项目排单

计薪方式：`daily | hourly`。施工员状态：`active | inactive`。排单状态：`planned | active | completed | cancelled`。上工状态：`present | absent | leave`。

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/workers?page=&page_size=&status=&query=` | 返回施工员分页列表 |
| POST | `/api/workers` | `name`、`phone`、`notes`；返回 `201 Worker` |
| GET | `/api/workers/{worker_id}` | 返回 `Worker` |
| PUT | `/api/workers/{worker_id}` | 档案字段加 `expected_revision` |
| POST | `/api/workers/{worker_id}/deactivate` | Header `Idempotency-Key`；`effective_on`、`reason`、`expected_revision` |
| POST | `/api/workers/{worker_id}/reactivate` | Header `Idempotency-Key`；`expected_revision` |
| GET | `/api/projects/{project_code}/crew-assignments?page=&page_size=&status=` | 返回项目排单分页列表 |
| POST | `/api/projects/{project_code}/crew-assignments` | `worker_id`、`role`、`scheduled_start_on`、`scheduled_end_on`、`pay_basis`、`rate_cents`、`notes` |
| PUT | `/api/projects/{project_code}/crew-assignments/{assignment_id}` | 排单字段加 `expected_revision` |
| POST | `/api/projects/{project_code}/crew-assignments/{assignment_id}/transition` | Header `Idempotency-Key`；`to_status`、`effective_at`、`reason`、`expected_revision`；`effective_at` 不得晚于当前时间，取消排单时 `reason` 必填 |

`rate_cents` 在排单中固化：`daily` 表示分/日，`hourly` 表示分/小时。修改施工员档案不改写历史项目工资。

排单新增可选字段 `night_shift_rate_cents`（夜班工价）、`business_trip_rate_cents`（出差工价），单位随 `pay_basis`。二者为非负整数分；`null` 表示未设置，`0` 表示明确零价。更新时省略字段保留原值，传 `null` 清空。独立工价替代普通工价，不与普通工价相加；更改安排工价不会重算已有上工记录。

排单状态变更与不可变事件记录在同一事务内提交；事件保留 `from_status`、`to_status`、`effective_at` 和 `reason`，不得更新或删除。

### 6.2 当日上工和施工日报

> 实现状态：批量上工、单条上工维护和施工日报均已实现。

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/projects/{project_code}/labor-entries?page=&page_size=&from=&to=&worker_id=` | 返回上工记录分页列表 |
| POST | `/api/projects/{project_code}/labor-entries/batch` | Header `Idempotency-Key`；`work_date` 和 `entries[]`；按人员批量新增或覆盖当天上工记录，整批原子提交 |
| POST | `/api/projects/{project_code}/labor-entries` | Header `Idempotency-Key`；`assignment_id`、`work_date`、`attendance_status`、`day_fraction` 或 `work_minutes`、`work_summary`、`notes` |
| PUT | `/api/projects/{project_code}/labor-entries/{entry_id}` | 同上加 `expected_revision` |
| POST | `/api/projects/{project_code}/labor-entries/{entry_id}/void` | Header `Idempotency-Key`；`reason`、`expected_revision` |
| GET | `/api/projects/{project_code}/site-daily-reports?page=&page_size=&from=&to=` | 返回施工日报分页列表 |
| PUT | `/api/projects/{project_code}/site-daily-reports/{work_date}` | `location`、`weather`、`work_summary`、`blockers`、`next_plan`、`notes`、`expected_revision`；首次传 `null` |
| POST | `/api/projects/{project_code}/site-daily-reports/{work_date}/confirm` | `confirmed_at`、`expected_revision` |
| POST | `/api/projects/{project_code}/site-daily-reports/{work_date}/reopen` | `reason`、`expected_revision` |

日薪普通记录的 UI 提供 `day_fraction: "0.500" | "1.000"`；API 兼容既有大于 0 且不超过 1 的三位小数上工量。时薪记录使用整数 `work_minutes`（1～1440）。后端按选定工价计算并固化 `pay_basis`、`rate_cents` 和 `cost_cents`，金额按分四舍五入。

单条新增、编辑和批量条目支持可选 `work_type: regular | night_shift | business_trip`。新增缺省为普通；编辑省略时保留原类型。夜班和出差日薪按一整天计算，时薪沿用分钟计薪。到场登记选择未配置的独立工价返回 `422`，不会默认为普通工资或零价。

历史记录 `PUT` 额外支持可选 `rate_cents`，仅修改本条计薪单价；批量及新增接口不接受该覆盖字段。同安排、同类型默认保留历史计薪快照，明确更换安排或类型时使用新安排的对应工价。作废记录仍不可更正，`expected_revision` 继续防止覆盖他人修改。修改类型、工价和成本记录在操作历史中，新工价字段与普通薪资同样按权限脱敏。

缺勤或请假要求 `day_fraction`、`work_minutes` 均为 `null`，成本为零且不要求特殊工价。新记录按普通类型保存；同安排的已有记录保留原类型和计薪快照，不因临时选择其他类型而改变原工价。

### 6.3 现场补买和人员垫资

> 实现状态：已实现。

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/projects/{project_code}/material-advances?page=&page_size=&status=&worker_id=` | 返回垫资单分页列表 |
| POST | `/api/projects/{project_code}/material-advances` | `worker_id`、`spent_on`、`vendor_name`、`items`、`notes`、`document_version_ids` |
| GET | `/api/projects/{project_code}/material-advances/{advance_id}` | 返回垫资明细和报销记录 |
| PUT | `/api/projects/{project_code}/material-advances/{advance_id}` | 未报销前可编辑字段加 `expected_revision` |
| POST | `/api/projects/{project_code}/material-advances/{advance_id}/reimbursements` | Header `Idempotency-Key`；`amount_cents`、`reimbursed_on`、`payment_method`、`notes` |
| POST | `/api/projects/{project_code}/material-advances/{advance_id}/void` | `reason`、`expected_revision` |

`items`：`name`、`specification`、`brand`、`quantity`、`unit`、`unit_price_cents`、`line_amount_cents`。垫资单金额计入现场材料成本；后续报销只是偿还施工员，不再次计入项目成本。

垫资状态由报销累计自动计算：`unreimbursed | partial | reimbursed | voided`，前端不得手填。

## 7. P2：调试、验收、发票与售后

### 7.1 图纸会签、调试和技术变更（已实现）

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/projects/{project_code}/drawing-signoffs` | 固定返回 `mechanical`、`electrical` 两项 |
| PUT | `/api/projects/{project_code}/drawing-signoffs/{discipline}` | `status`、`confirmed_on`、`not_required_reason`、`notes`、`document_version_ids`、`expected_revision` |
| GET | `/api/projects/{project_code}/commissioning-sessions?page=&page_size=&status=` | 返回调试记录分页列表 |
| POST | `/api/projects/{project_code}/commissioning-sessions` | `started_at`、`ended_at`、`status`、`summary`、`issues`、`next_action`、`notes`、`document_version_ids` |
| PUT | `/api/projects/{project_code}/commissioning-sessions/{session_id}` | 可编辑字段加 `expected_revision` |
| GET | `/api/projects/{project_code}/engineering-changes?page=&page_size=&status=` | 返回变更分页列表 |
| POST | `/api/projects/{project_code}/engineering-changes` | `source`、`title`、`description`、`reason`、`contract_delta_cents`、`estimated_cost_delta_cents`、`schedule_delta_days`、`proposed_on`、`notes`、`document_version_ids` |
| PUT | `/api/projects/{project_code}/engineering-changes/{change_id}` | 可编辑字段加 `expected_revision` |
| POST | `/api/projects/{project_code}/engineering-changes/{change_id}/transition` | `to_status`、`effective_on`、`reason`、`expected_revision` |

会签状态：`pending | confirmed | not_required`。调试状态：`planned | in_progress | blocked | completed | cancelled`。变更状态：`proposed | approved | rejected | implemented | cancelled`。变更来源：`commissioning | customer_request | site_condition | technical_agreement | other`。`issues`、`next_action` 都是可空文本。变更的预估成本只进入预测，不冒充已发生成本。

### 7.2 验收和质保（已实现）

验收类型：`pre_acceptance | final | reinspection`。验收状态：`scheduled | passed | passed_with_punch | failed | cancelled`。质保状态 `not_started | active | expiring | expired` 由日期实时计算，不由前端提交。

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/projects/{project_code}/acceptances?page=&page_size=` | 返回历次验收分页列表 |
| POST | `/api/projects/{project_code}/acceptances` | `acceptance_type`、`scheduled_on`、`notes`；返回 `201 AcceptanceRecord` |
| POST | `/api/projects/{project_code}/acceptances/{acceptance_id}/complete` | `performed_on`、`result`、`notes`、`document_version_ids`、`warranty`、`expected_revision`；返回 `{acceptance,warranty}` |
| GET | `/api/projects/{project_code}/warranty` | 返回 `WarrantyTerm` 或 `null` |
| PUT | `/api/projects/{project_code}/warranty` | `starts_on`、`duration_months`、`renewal_price_cents`、`notes`、`expected_revision` |

最终验收通过和质保创建必须处于同一事务。`ends_on` 按日历月计算，遇到短月取月末；`days_remaining=0` 表示今天到期，1 至 30 天为 `expiring`。

### 7.3 发票和售后（已实现）

发票类型：`contract_payment | additional_work | warranty_service | other`。发票状态：`planned | requested | recorded | void`。售后保障方式：`warranty | paid | goodwill`。售后状态：`open | in_progress | completed | cancelled`。

| Method | Path | 请求/响应 |
|---|---|---|
| GET | `/api/projects/{project_code}/invoices?page=&page_size=&invoice_type=&status=` | 返回发票分页列表 |
| POST | `/api/projects/{project_code}/invoices` | `invoice_type`、`status`、`requested_on`、`recorded_on`、`invoice_number`、`amount_cents`、`counterparty_name`、`notes`、`document_version_ids` |
| PUT | `/api/projects/{project_code}/invoices/{invoice_id}` | 可编辑字段加 `expected_revision` |
| POST | `/api/projects/{project_code}/invoices/{invoice_id}/void` | `reason`、`expected_revision` |
| GET | `/api/projects/{project_code}/after-sales?page=&page_size=&status=` | 返回售后案件分页列表 |
| POST | `/api/projects/{project_code}/after-sales` | `reported_on`、`service_on`、`reason`、`contact_name`、`contact_phone`、`coverage_type`、`notes` |
| PUT | `/api/projects/{project_code}/after-sales/{case_id}` | 可编辑字段加 `expected_revision` |
| POST | `/api/projects/{project_code}/after-sales/{case_id}/transition` | `to_status`、`effective_at`、`resolution`、`reason`、`expected_revision` |
| GET | `/api/projects/{project_code}/delivery-summary` | 聚合施工、调试、验收、质保、尾款、发票、售后和待办 |

发票图片是可选附件。尾款计划和实收继续使用 P0 的 `payment-terms/final` 与 `receipts`，不另建第二套尾款接口。

## 8. 前端 TypeScript 边界

前端应分成两层：

```text
页面 / 组件
    ↓ 只依赖领域类型
ProjectRepository / ProcurementRepository / WorkforceRepository
    ├── Http...Repository   调真实 API
    └── Mock...Repository   仅开发预览，显式标记“演示数据”
```

当前契约不使用 `PATCH`。必须先扩展现有请求工具以支持自定义 Header、`multipart/form-data`、文件下载、`204`、分页和结构化错误。页面组件不得直接调用 `fetch`，也不得按“接口失败就偷偷返回 Mock”降级。

前端可以立即固定以下公共类型：`MoneyCents = number`、`DecimalString = string`、`ISODate = string`、`ISODateTime = string`、`Revision = number`、`PagedResult<T>`、`ApiErrorPayload`。金额展示统一由格式化函数处理，表单提交前保留分值整数。

## 9. 契约变更规则

1. 后端实现必须与本文一致，并以生成的 OpenAPI 做自动契约测试。
2. 已实现接口只能向后兼容扩展；需要破坏性修改时新增版本路径，不静默改字段。
3. 新状态、新字段和新错误码先更新本文和前端类型，再实现业务代码。
4. OpenAPI 与本文冲突时，在同一变更内修正，禁止把兼容分支永久留在前端。
5. 本文不承诺尚未标记“已实现”的接口已经可调用；Mock 只用于页面预览。

### 采购逐项确认与报价快照（2026-10-31）

- 采购明细新增 `confirmation_status: draft|confirmed`、`confirmed_at`、`can_reopen`、`edit_block_reason`；清单新增 `confirmed_line_count`，原 `line_count` 保留。头部 `status/confirmed_at` 仅汇总：非空且全部行确认才为 `confirmed`；`superseded` 仍只读。
- `POST /api/projects/{project_code}/procurement-lists/{list_id}/lines/{line_id}/confirm` 接受 `{expected_revision}`；`/reopen` 接受 `{expected_revision, reason}`。两者要求 `Idempotency-Key`，响应为更新后的明细 DTO，含行 `revision` 和 `list_revision`。撤回原因不得为空；其他行的 revision 不变化。
- `DELETE /api/projects/{project_code}/procurement-lists/{list_id}/lines/{line_id}?expected_revision=N` 必须提供当前行 revision。已确认行需先撤回；任何采购单历史引用（含草稿、取消或从草稿移除的引用）及库存历史引用均阻止撤回、编辑和删除，并返回 `PROCUREMENT_LINE_REFERENCED`。
- 未被替代的清单始终可追加新行及维护名称/说明。原整单 `/confirm` 保留为事务性批量兼容接口，仅确认尚未确认的行，不允许部分提交。
- `procurement-options.lines` 只返回已确认且清单未被替代的明细，增加 `confirmation_status`、`quoted_total_cents`。创建、修改和确认采购单均重新读取行确认状态；原价税、超采、付款、发票和库存核算规则保留。
- `POST .../procurement-lists/{list_id}/quote-exports` 可附 `procurement_line_ids: number[]`；省略时纳入该清单全部已确认行。显式空数组、重复 ID 或未确认/其他清单行被拒绝；没有已确认项返回 `PROCUREMENT_LIST_NOT_QUOTABLE`。报价响应增加 `line_count`。
- 报价生成在同一事务中保存客户名、物料身份、数量、报价单价快照；下载只读取该快照。修改客户名称或原清单后旧报价不变。迁移为旧报价回填现存锁定内容，不生成历史操作人。
- 采购报价生成及下载同时要求 `procurement.lines.export` 与 `sensitive.procurement_prices`。下载工作簿成功生成后、响应流发送前记录 `quote_export` 的“请求下载报价”，不声称客户端接收完成；失败和权限拒绝不记下载请求。
- 文件列表、搜索、分页总数与版本候选在查询阶段排除无权文件；详情及两种原件下载路径复用项目、分类和业务来源授权。进项发票与采购报价附件使用实际采购来源权限，存在客户发票或商业报价等其他来源时需同时满足各来源权限。通用上传仍按提交分类授权，分类不能通过文件资料更新接口修改。
- 文件原件成功打开后、响应流发送前记录 `document_version` 的“请求下载文件”；权限拒绝、缺失文件和审计写入失败不发送文件。

### 账号、工作组与数据范围

- `GET /api/auth/session` 返回 `bootstrap_required`、`user`、`permissions`、`project_ids` 和 `access_revision`。旧共享口令 Cookie 不再作为业务身份；旧库须在服务本机通过原口令初始化主账号（`POST /api/auth/bootstrap`），不重建业务数据。
- `POST /api/auth/login` 接收 `username`、`password`，使用服务端可撤销会话；禁用账号和重置密码立即使已有会话失效。账号密码保留输入中的空白，长度 8–128 字符。
- 主账号使用 `/api/accounts`、`/api/workgroups` 和 `/api/permissions/catalog` 管理成员与权限；成员 `group_id` 只能是一个组或为空。`PATCH /api/accounts/{id}` 转组，`PUT /api/workgroups/{id}/access` 设置项目与模块/动作权限，均要求 `expected_revision`。
- 无工作组的账号无业务数据权限；旧项目初始由主账号管理，普通账号新建的项目自动加入其当前组。授权变化在下一请求生效，响应带 `X-Access-Revision`。接口、原件下载、导出、汇总和幂等回放均执行后端授权。
- 共享公司、人员和物料目录按模块授权；项目流水、往来账、看板先过滤项目再汇总。跨项目合同的部分可见者只能读取本组项目分摊摘要，完整资料、附件和修改要求全部关联项目权限。
- 隐藏金额/银行字段使用 `null` 和 `restricted_fields` 表明权限限制，不伪装成零。无银行资料权限编辑公司时可省略银行字段，保留原值。

### 业务界面操作记录

- `GET /api/operation-history/{resource_type}/{resource_id}?before_id=...&limit=20` 返回 `items` 和 `next_before_id`（最多 50 项）。`project_stage` 也接受 `项目ID:stage_code`。
- 事件包含 `action`、`actor_name`、`group_name`、`occurred_at`、`summary`、`reason`、`changes`。备注名和工作组名为操作时快照；历史业务数据不补造操作人。
- 写入与操作记录在同一事务提交；同一次保存的多条 SQL 合并为真实的修改前/后值。失败写入无事件，幂等重试不重复建单或记事件。凭据、原文件内容和内部路径不进入记录。
- 业务响应带可选 `activity_summary`，包含 `created_by`、`last_actor`、`last_action`、`last_at`。采购单历史同时显示到货、付款、进项发票等子记录操作；记录列表、摘要和字段遵循同一权限范围。
- 文件及报价原件在成功准备读取后记录“请求下载”，不把发出下载请求视为文件传输完成。账户切换或授权变化会清空前端旧身份缓存和待重试提交。

### 采购清单 Excel 复用（2026-12-05）

- `GET /api/projects/{project_code}/procurement-list-export.xlsx`：导出本项目全部清单；重复 `list_ids=1&list_ids=2` 参数可选择多份，导出范围不受列表当前分页影响。要求项目权限、`procurement.lines.export` 和 `sensitive.procurement_prices`。
- 导出工作簿保留原十列物料字段，追加 `清单分组`、`清单名称`、`清单备注`，包含成本单价和报价单价。分组键区分同名清单，支持空清单；文本按字面导出，禁止导入公式。仅支持单工作表，最多 10,000 数据行。
- 原 `POST .../procurement-imports/preview` 和确认接口继续使用。预览增加 `lists: [{group_key,name,notes,rows}]`；新格式确认提交 `{expected_revision}`，旧十列模板仍提交 `{expected_revision,list_name}`。
- 确认响应增加 `procurement_lists` 和 `confirmed_list_ids`，原首项 `procurement_list`、`confirmed_list_id` 保留。所有分组在同一事务中创建，任一失败全体回滚。每份清单及明细均生成新 ID、待确认状态，原项目采购、付款、到货、库存和操作事实不复制。重复请求沿用原幂等键。

### 人员工资与薪资结算（2026-12-05）

入口为 `/payroll` 和 `/payroll/workers/{worker_id}`；施工人员姓名在有权限时链接至工资台账。新增 `payroll.view`、`payroll.initialize`、`payroll.pay`、`payroll.reverse` 四项权限，查看依赖 `workforce.view`、`sensitive.salary_costs`。旧组不会自动获得这些权限，主账号在“账号与权限”分配。

| 方法 | 路径（前缀 `/api/payroll`） | 作用 |
| --- | --- | --- |
| GET | `/workers?query=&from=&to=&project_code=&page=&page_size=` | 按工人汇总可见项目工资 |
| GET | `/workers/{id}?from=&to=&project_code=` | 工人、汇总、期初状态、可见项目 |
| GET | `/workers/{id}/entries` | 上工明细，支持同样筛选和分页 |
| GET | `/workers/{id}/payments` | 期初与后续付款，支持同样筛选和分页 |
| POST | `/workers/{id}/opening` | `{cutoff_on,amount_cents,notes}`，登记期初累计已付 |
| POST | `/workers/{id}/preview` | `{amount_cents,from_date,to_date,project_code}`，预览较早优先的分配 |
| POST | `/workers/{id}/payments` | `{paid_on,amount_cents,payment_method,notes,allocations:[{entry_id,expected_revision,amount_cents}]}` |
| POST | `/payments/{id}/void` | `{expected_revision,reason}`，留痕冲销付款 |

除预览外，POST 均要求 `Idempotency-Key`。预览金额 0 返回全部未付候选、分配金额为 0；正金额默认先旧后新并返回剩余候选，允许用户调整后确认。实际提交分配只包含正金额行，付款方式为 `bank_transfer|cash|other`。

- 应付按有效、到场的 `labor_entries.cost_cents` 快照汇总。`day_milli` 是日薪工日千分数，`attendance_days` 是跨项目去重的出勤日期数；出差、夜班日期另计，小时工资只累计 `work_minutes`，不擅自折算天数。
- `earned_cents` 为应付，`paid_cents` 为有效期初及付款分配，`balance_cents` 为两者之差；`unpaid_cents` 累加各上工记录正余额，`credit_cents` 单列负余额绝对值。未初始化显示“历史已付待补录”，不能把已知应付当作真实欠款。
- 期初全部对应现有上工记录，金额不得超过截止日有效工资，允许填 0 启用。期初的 `paid_on`、`payment_method` 为 null，不编造历史付款日期或经手人；`actor_name` 是本次实际补录人。补录需覆盖该人员所有相关项目，零元无项目期初仅主账号可见。
- 后续付款日期必须晚于期初截止日；支持跨项目、分次付款，不能超付。同事务内重查版本、余额、权限并保存分配、操作人和审计。付款不修改上工成本，也不增加项目人工成本。
- 付款原始事实不可改删，错误付款通过冲销更正；更正期初前须先冲销后续有效付款。历史上工减少或作废时已付事实保留，多付余额单列并阻止继续付款。已经存在分配的上工记录（含付款已冲销）不能换人，返回 `LABOR_PAYROLL_WORKER_IMMUTABLE`；应核对原人员已付后作废旧上工、另建正确记录。
- 金额按上工日期和项目归属筛选，付款另显示实际日期。部分可见跨项目付款仅返回可见分配金额，`partially_visible=true`，不返回整笔备注、冲销原因或整笔操作历史。
- 曾经结果未知的请求遇到权限变化拒绝仍保留原请求标识，恢复权限后原样确认；账号切换清理旧账号载荷。`operation-history/payroll_payment/{id}` 展示期初、付款、冲销的实际操作人和时间。
- 迁移 `031_payroll.sql` 仅新增工资付款、项目范围和分配表，不修改或回填历史人工成本和采购金额。
