# 水域生态巡护记录

巡护员、监测员和河长在移动端中记录水域生态巡护路线、水质采样与岸线变化，支持离线工作、断网回传和现场照片归档。

界面使用 Vue 3 + Vite + TypeScript，服务使用 FastAPI（Python）。
两边各自独立启动，前端 dev server 已关掉自动打开页面，启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/data/modules.ts              18个业务模块配置
│   ├── src/api/              统一请求封装
│   └── vite.config.ts        dev server 配置（open: false）
├── backend/                  FastAPI（Python） 后端
│   ├── app/routers/resource.py  通用查询/导出/登记/动作接口
│   ├── app/services/<key>.py    每个模块独立领域逻辑
│   ├── app/services/base.py     共享服务骨架
│   └── app/store.py          内存数据仓库与示例数据
├── .gitignore
└── docker-compose.yml
```

## 启动

### 后端

```bash
cd backend
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
./run.sh
```

健康检查：`curl http://127.0.0.1:8000/api/health`

### 前端

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，
需要自己访问。`/api` 由 vite 代理到后端 `http://127.0.0.1:8000`。

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 巡护路线 | `patrol_route` | 路线 | 路线名称、起止点位、巡护频次 |
| 水质采样 | `water_sample` | 采样记录 | 采样点、pH值、溶解氧 |
| 岸线变化 | `bankline` | 岸线记录 | 观测点位、变化类型、变化幅度 |
| 物种观察 | `species` | 物种记录 | 物种名称、个体数量、观察生境 |
| 气象观测 | `weather` | 气象记录 | 观测时间、气温、风速 |
| 现场影像 | `photo` | 影像记录 | 拍摄位置、拍摄时间、图片描述 |
| 污染事件 | `pollution` | 事件记录 | 事件描述、发现位置、污染类型 |
| 监测设备 | `device` | 设备 | 设备编号、设备类型、安装位置 |
| 离线同步 | `offline_sync` | 同步队列 | 同步类型、数据条数、创建时间 |
| 任务派发 | `dispatch` | 任务单 | 任务内容、指派人员、执行时段 |
| 月度简报 | `report` | 简报 | 简报周期、覆盖河段、异常项数 |
| 整改督办 | `rectify` | 整改单 | 整改事项、责任单位、整改期限 |
| 季度评估 | `season_report` | 评估报告 | 评估指标、数据来源、评分结果 |
| 本底调查 | `baseline` | 调查记录 | 调查区域、调查方法、调查人员 |
| 预警阈值 | `warning` | 阈值配置 | 监测指标、预警上限、预警下限 |
| 巡护船艇 | `vehicle` | 船艇记录 | 船艇编号、船艇类型、巡航里程 |
| 协调会议 | `meeting` | 会议记录 | 会议主题、参会单位、决议事项 |
| 界桩标识 | `marker` | 界桩 | 界桩编号、经纬度、设置日期 |

## 约定

- 全部模块共享`frontend/src/views/WorkbenchView.vue|tsx`和一套资源路由。
- 各模块的校验和状态流转位于对应的服务文件中。
- 列表接口统一返回 `{ items, total, page, size }`，动作接口统一返回 `{ ok, message }`。
- 状态流转只允许在 `app/services` 里改，路由层不做业务判断。

## 离线缓存版本迁移（watershed-patrol-v1 → v2）

旧版巡护离线应用向新版离线网页缓存迁移时，遵循以下约定：

- **版本化缓存、原子安装**：`frontend/public/sw.js` 每个版本使用独立缓存
  （`watershed-patrol-vN`），安装时原子预缓存页壳；预缓存失败则安装整体失败，
  旧版本继续服役，断网重开可接着尝试切换。
- **页面与资源完整对应**：导航请求只回本版本缓存的页壳，绝不跨版本拼合；
  旧版本缓存只读保留，后台旧页面的旧脚本/样式仍可命中，
  混搭的新页壳和旧脚本不会把界桩记录错列。
- **在途数据先办后切**：新版缓存就绪后，若本机还有待回传的离线登记
  （如旧版离线填的 18 桩），先回传再切换；在途路线会话存于 localStorage，
  新旧版本共享，断网重开、版本切换后都能回到正在巡的路线。
- **旧缓存显式清理**：待回传数据清空且在途路线结束后，页面才通知
  Service Worker（`RETIRE_LEGACY`）清理旧缓存，不会留下无法打开的在途路线。
- **路线接续证明**：`POST /api/cross/route/{id}/continuation-proof` 为在途路线
  签发接续证明，同一路线复用同一份；离线登记的界桩携带证明编号，
  复网回传时服务端据此核认。
- **幂等签收、唯一回执**：离线回传按客户端条目 id（`_client_id`）幂等签收，
  无 id 时按界桩编号/登记编号去重；同一桩重复回传只落一条记录、只出一份
  回执（`GET /api/offline/receipts` 可查），版本更换不产生多余的现场回执。

### 迁移相关校验

```bash
cd backend && .venv/bin/python -m unittest discover tests   # 后端业务与迁移测试
cd frontend && npm run test:sw                              # Service Worker 迁移行为
cd frontend && npm run e2e:offline                          # 端到端：18 桩离线迁移演练（需后端运行在 127.0.0.1:8123）
```
