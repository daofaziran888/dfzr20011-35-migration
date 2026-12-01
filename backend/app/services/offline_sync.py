"""离线同步领域服务：真实实现离线队列，处理断网回传数据。
回传按客户端条目 id 幂等签收：同一条离线数据重复回传只落一条记录、只出一份回执。"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from app.services.base import BaseModuleService
from app.store import store

# 业务主键：同一物理对象重复登记时按此字段去重（界桩按界桩编号核认）
NATURAL_KEYS = {"marker": "界桩编号"}


class OfflineSyncService(BaseModuleService):
    MODULE = "offline_sync"
    ENTITY = "同步队列"
    OPERATION_TERM = "触发同步"
    ACTION_HOLD = None
    LIST_FIELDS = ["同步类型", "数据条数", "创建时间", "完成时间", "登记编号", "负责人", "生效版本", "备注说明"]
    REQUIRED_FIELDS = ["同步类型", "数据条数", "创建时间"]
    STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
    ACTION_RULES = {"触发同步": "已确认", "提交确认": "待确认", "撤回记录": "已撤回"}
    NEGATIVE_ACTIONS = ["撤回记录"]

    @staticmethod
    def _find_duplicate(module_name: str, rows: list[dict[str, Any]], values: dict[str, Any]) -> dict[str, Any] | None:
        """按业务主键查重：界桩看界桩编号，各模块统一再看登记编号。"""
        for field in (NATURAL_KEYS.get(module_name), "登记编号"):
            if not field:
                continue
            marker = str(values.get(field) or "").strip()
            if not marker:
                continue
            hit = next((r for r in rows if str(r.get(field, "")).strip() == marker), None)
            if hit is not None:
                return hit
        return None

    def receive_offline_batch(self, batch_data: list[dict[str, Any]]) -> dict[str, Any]:
        """接收离线批量数据：按模块分类暂存，逐条写入目标模块并签发回执。

        幂等约定：
        - `_client_id` 是客户端离线条目的稳定 id，重复回传直接返回既有回执；
        - 无 `_client_id` 时按业务主键（界桩编号/登记编号）去重，不产生多余记录；
        - 携带 `_proof`（路线接续证明）的条目先核验证明有效性再落库。
        """
        now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
        results: dict[str, Any] = {"received": len(batch_data), "synced": 0, "failed": 0, "errors": [], "receipts": []}

        # 按模块分组，跳过无效项
        by_module: dict[str, list[dict[str, Any]]] = {}
        for item in batch_data:
            module_name = item.get("_module", "")
            if not module_name:
                results["failed"] += 1
                results["errors"].append(f"缺少 _module 字段")
                continue
            if module_name not in store.module_names():
                results["failed"] += 1
                results["errors"].append(f"未知模块 {module_name}")
                continue
            by_module.setdefault(module_name, []).append(item)

        # 逐模块写入（每个模块一个独立事务，回执与记录同事务落库）
        cross_links = []  # [(module_name, entry_id, route_id)]
        for module_name, items in by_module.items():
            try:
                with store.edit(module_name):
                    rows = store.rows(module_name)
                    for item in items:
                        values = {k: v for k, v in item.items() if not k.startswith("_")}
                        client_id = str(item.get("_client_id") or "").strip()
                        proof_id = str(item.get("_proof") or "").strip()
                        route_id = item.get("_route_id")

                        # ① 同一客户端条目重复回传：返回既有回执，不再落记录
                        if client_id:
                            existing = store.get_receipt(client_id)
                            if existing:
                                results["receipts"].append({**existing, "deduped": True})
                                results["synced"] += 1
                                continue

                        # ② 业务主键去重：同一界桩/同一登记编号只保留一条记录
                        duplicate = self._find_duplicate(module_name, rows, values)
                        if duplicate is not None:
                            receipt = store.save_receipt(
                                client_id or f"auto-{module_name}-{duplicate['id']}",
                                module_name, duplicate["id"], proof_id or None,
                            )
                            results["receipts"].append({**receipt, "deduped": True})
                            results["synced"] += 1
                            continue

                        # ③ 路线接续证明核验：带证明的条目必须对应在途路线的有效证明
                        if proof_id:
                            proof = store.find_proof(proof_id)
                            if (
                                proof is None
                                or proof.get("status") != "active"
                                or (route_id and int(proof.get("route_id")) != int(route_id))
                            ):
                                results["failed"] += 1
                                results["errors"].append(f"路线接续证明无效：{proof_id}")
                                continue

                        new_id = max((int(r.get("id", 0)) for r in rows), default=0) + 1
                        entry = {"id": new_id, "status": "草稿", "pending": True, "abnormal": False}
                        entry.update(values)
                        for field in ["登记编号", "负责人", "生效版本", "备注说明"]:
                            if field not in entry:
                                entry[field] = f"离线同步-{new_id}"
                        rows.append(entry)
                        receipt = store.save_receipt(
                            client_id or f"auto-{module_name}-{new_id}",
                            module_name, new_id, proof_id or None,
                        )
                        results["receipts"].append({**receipt, "deduped": False})
                        results["synced"] += 1
                        if route_id:
                            cross_links.append((module_name, new_id, route_id))
            except Exception as e:
                results["failed"] += len(items)
                results["errors"].append(f"写入 {module_name} 失败：{str(e)}")

        # 跨模块关联（在事务外进行）
        for module_name, entry_id, route_id in cross_links:
            try:
                if module_name == "water_sample":
                    store.link_sample_to_route(entry_id, route_id)
                elif module_name == "species":
                    store.link_species_to_route(entry_id, route_id)
                elif module_name == "marker":
                    store.link_marker_to_route(entry_id, route_id)
            except Exception as e:
                results["errors"].append(f"关联失败 {module_name}:{entry_id}->{route_id}: {str(e)}")

        # 记录同步日志
        with store.edit(self.MODULE):
            sync_rows = store.rows(self.MODULE)
            sync_id = max((int(r.get("id", 0)) for r in sync_rows), default=0) + 1
            sync_record = {
                "id": sync_id,
                "status": "已确认",
                "pending": False,
                "abnormal": results["failed"] > 0,
                "同步类型": "批量回传",
                "数据条数": str(len(batch_data)),
                "创建时间": now,
                "完成时间": now,
                "登记编号": f"OFFL-{sync_id:04d}",
                "负责人": "离线客户端",
                "生效版本": "v1.0",
                "备注说明": f"同步成功{results['synced']}条，失败{results['failed']}条，签收回执{len(results['receipts'])}份",
            }
            sync_rows.append(sync_record)
            results["sync_id"] = sync_id

        return results

    def get_receipts(self, client_ids: list[str] | None = None) -> list[dict[str, Any]]:
        """查询离线条目的签收回执，供复网后核对已办数据。"""
        return store.list_receipts(client_ids)

    def get_pending_syncs(self) -> list[dict[str, Any]]:
        """获取等待同步的队列。"""
        rows = store.rows(self.MODULE)
        return [r for r in rows if r.get("status") in ("草稿", "待确认")]

    def get_latest_syncs(self, limit: int = 10) -> list[dict[str, Any]]:
        """获取最近的同步记录。"""
        rows = store.rows(self.MODULE)
        confirmed = [r for r in rows if r.get("status") == "已确认"]
        return sorted(confirmed, key=lambda r: r.get("创建时间", ""), reverse=True)[:limit]
