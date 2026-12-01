"""Durable module records; a write transaction holds its snapshot through validation.
Cross-module associations for patrol, sampling, pollution, and rectification workflows."""
from __future__ import annotations

from contextlib import closing, contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3

from app.seed import SEED_ROWS


class Store:
    def __init__(self, db_path: str | None = None):
        if db_path:
            self.path = Path(db_path)
        else:
            self.path = Path(os.environ.get("WORKBENCH_DB", "runtime/workbench.sqlite3"))
        if not str(self.path).startswith(":memory:"):
            self.path.parent.mkdir(parents=True, exist_ok=True)
        self.active = ContextVar("workbench_transaction", default=None)
        with closing(self.connect()) as db, db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS modules (name TEXT PRIMARY KEY, records TEXT NOT NULL)"
            )
            db.execute(
                "CREATE TABLE IF NOT EXISTS cross_refs (source_module TEXT, source_id INTEGER, "
                "target_module TEXT, target_id INTEGER, ref_type TEXT, PRIMARY KEY (source_module, source_id, target_module, target_id, ref_type))"
            )
            db.execute(
                "CREATE TABLE IF NOT EXISTS sync_receipts (client_id TEXT PRIMARY KEY, module TEXT NOT NULL, "
                "entry_id INTEGER NOT NULL, receipt_no TEXT NOT NULL, proof_id TEXT, created_at TEXT NOT NULL)"
            )
            db.execute(
                "CREATE TABLE IF NOT EXISTS route_proofs (proof_id TEXT PRIMARY KEY, route_id INTEGER NOT NULL, "
                "issued_at TEXT NOT NULL, status TEXT NOT NULL)"
            )
            db.executemany(
                "INSERT OR IGNORE INTO modules VALUES (?,?)",
                [
                    (name, json.dumps(rows, ensure_ascii=False))
                    for name, rows in SEED_ROWS.items()
                ],
            )

    def connect(self):
        db_path = str(self.path)
        if db_path == ":memory:":
            db_path = "file::memory:?cache=shared"
        conn = sqlite3.connect(db_path, timeout=30, uri=db_path.startswith("file:"))
        conn.execute("PRAGMA journal_mode=WAL")
        return conn

    @contextmanager
    def edit(self, module):
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            records = self.read(db, module)
            token = self.active.set((db, module, records))
            try:
                yield db
                db.execute(
                    "UPDATE modules SET records=? WHERE name=?",
                    (json.dumps(records, ensure_ascii=False), module),
                )
            finally:
                self.active.reset(token)

    def _active_db(self):
        """获取当前事务的 db 连接，若无事务则自动创建。"""
        active = self.active.get()
        if active:
            return active[0]
        return None

    @staticmethod
    def read(db, module):
        row = db.execute(
            "SELECT records FROM modules WHERE name=?", (module,)
        ).fetchone()
        return json.loads(row[0]) if row else []

    def module_names(self):
        return sorted(SEED_ROWS)

    def rows(self, module):
        active = self.active.get()
        if active:
            db, current, records = active
            return records if module == current else self.read(db, module)
        with closing(self.connect()) as db:
            return self.read(db, module)

    def find(self, module, entry_id):
        return next((row for row in self.rows(module) if row["id"] == entry_id), None)

    # ── Cross-module association methods ──

    def link_ref(self, source_module, source_id, target_module, target_id, ref_type):
        """Create a cross-module reference."""
        db = self._active_db()
        if db:
            db.execute(
                "INSERT OR IGNORE INTO cross_refs VALUES (?,?,?,?,?)",
                (source_module, source_id, target_module, target_id, ref_type),
            )
        else:
            with closing(self.connect()) as conn:
                conn.execute(
                    "INSERT OR IGNORE INTO cross_refs VALUES (?,?,?,?,?)",
                    (source_module, source_id, target_module, target_id, ref_type),
                )
                conn.commit()

    def get_refs_from(self, source_module, source_id, ref_type=None):
        """Get targets referenced from a source entry."""
        db = self._active_db()
        if db:
            if ref_type:
                return [
                    {"target_module": r[0], "target_id": r[1], "ref_type": r[2]}
                    for r in db.execute(
                        "SELECT target_module, target_id, ref_type FROM cross_refs WHERE source_module=? AND source_id=? AND ref_type=?",
                        (source_module, source_id, ref_type),
                    ).fetchall()
                ]
            else:
                return [
                    {"target_module": r[0], "target_id": r[1], "ref_type": r[2]}
                    for r in db.execute(
                        "SELECT target_module, target_id, ref_type FROM cross_refs WHERE source_module=? AND source_id=?",
                        (source_module, source_id),
                    ).fetchall()
                ]
        with closing(self.connect()) as conn:
            if ref_type:
                rows = conn.execute(
                    "SELECT target_module, target_id, ref_type FROM cross_refs WHERE source_module=? AND source_id=? AND ref_type=?",
                    (source_module, source_id, ref_type),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT target_module, target_id, ref_type FROM cross_refs WHERE source_module=? AND source_id=?",
                    (source_module, source_id),
                ).fetchall()
        return [
            {"target_module": r[0], "target_id": r[1], "ref_type": r[2]} for r in rows
        ]

    def get_refs_to(self, target_module, target_id, ref_type=None):
        """Get sources that reference a target entry."""
        db = self._active_db()
        if db:
            if ref_type:
                return [
                    {"source_module": r[0], "source_id": r[1], "ref_type": r[2]}
                    for r in db.execute(
                        "SELECT source_module, source_id, ref_type FROM cross_refs WHERE target_module=? AND target_id=? AND ref_type=?",
                        (target_module, target_id, ref_type),
                    ).fetchall()
                ]
            else:
                return [
                    {"source_module": r[0], "source_id": r[1], "ref_type": r[2]}
                    for r in db.execute(
                        "SELECT source_module, source_id, ref_type FROM cross_refs WHERE target_module=? AND target_id=?",
                        (target_module, target_id),
                    ).fetchall()
                ]
        with closing(self.connect()) as conn:
            if ref_type:
                rows = conn.execute(
                    "SELECT source_module, source_id, ref_type FROM cross_refs WHERE target_module=? AND target_id=? AND ref_type=?",
                    (target_module, target_id, ref_type),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT source_module, source_id, ref_type FROM cross_refs WHERE target_module=? AND target_id=?",
                    (target_module, target_id),
                ).fetchall()
        return [
            {"source_module": r[0], "source_id": r[1], "ref_type": r[2]} for r in rows
        ]

    def auto_generate_dispatch(self, patrol_route_id):
        """Automatically generate dispatch tasks from a patrol route plan."""
        route = self.find("patrol_route", patrol_route_id)
        if route is None:
            return None
        db = self._active_db()
        if db:
            # 在活跃事务中操作
            dispatch_rows = self.read(db, "dispatch")
            new_id = max((int(r.get("id", 0)) for r in dispatch_rows), default=0) + 1
            task = {
                "id": new_id,
                "status": "草稿",
                "pending": True,
                "abnormal": False,
                "任务内容": f"巡护任务：{route.get('路线名称', '')}",
                "指派人员": route.get("负责人", ""),
                "执行时段": route.get("巡护频次", ""),
                "完成状态": "待执行",
                "登记编号": f"DISP-{new_id:04d}",
                "负责人": route.get("负责人", ""),
                "生效版本": "v1.0",
                "备注说明": f"由巡护路线「{route.get('路线名称', '')}」自动生成",
            }
            dispatch_rows.append(task)
            db.execute(
                "UPDATE modules SET records=? WHERE name=?",
                (json.dumps(dispatch_rows, ensure_ascii=False), "dispatch"),
            )
            db.execute(
                "INSERT OR IGNORE INTO cross_refs VALUES (?,?,?,?,?)",
                ("patrol_route", patrol_route_id, "dispatch", new_id, "auto_generate"),
            )
            return task
        else:
            with closing(self.connect()) as conn, conn:
                conn.execute("BEGIN IMMEDIATE")
                dispatch_rows = self.read(conn, "dispatch")
                new_id = max((int(r.get("id", 0)) for r in dispatch_rows), default=0) + 1
                task = {
                    "id": new_id,
                    "status": "草稿",
                    "pending": True,
                    "abnormal": False,
                    "任务内容": f"巡护任务：{route.get('路线名称', '')}",
                    "指派人员": route.get("负责人", ""),
                    "执行时段": route.get("巡护频次", ""),
                    "完成状态": "待执行",
                    "登记编号": f"DISP-{new_id:04d}",
                    "负责人": route.get("负责人", ""),
                    "生效版本": "v1.0",
                    "备注说明": f"由巡护路线「{route.get('路线名称', '')}」自动生成",
                }
                dispatch_rows.append(task)
                conn.execute(
                    "UPDATE modules SET records=? WHERE name=?",
                    (json.dumps(dispatch_rows, ensure_ascii=False), "dispatch"),
                )
                conn.execute(
                    "INSERT OR IGNORE INTO cross_refs VALUES (?,?,?,?,?)",
                    ("patrol_route", patrol_route_id, "dispatch", new_id, "auto_generate"),
                )
                return task

    def create_rectify_from_pollution(self, pollution_id):
        """Create a rectification order linked to a pollution event."""
        event = self.find("pollution", pollution_id)
        if event is None:
            return None
        db = self._active_db()
        if db:
            rectify_rows = self.read(db, "rectify")
            new_id = max((int(r.get("id", 0)) for r in rectify_rows), default=0) + 1
            rectify = self._build_rectify(new_id, event, pollution_id)
            rectify_rows.append(rectify)
            db.execute(
                "UPDATE modules SET records=? WHERE name=?",
                (json.dumps(rectify_rows, ensure_ascii=False), "rectify"),
            )
            db.execute(
                "INSERT OR IGNORE INTO cross_refs VALUES (?,?,?,?,?)",
                ("pollution", pollution_id, "rectify", new_id, "auto_rectify"),
            )
            return rectify
        else:
            with closing(self.connect()) as conn, conn:
                conn.execute("BEGIN IMMEDIATE")
                rectify_rows = self.read(conn, "rectify")
                new_id = max((int(r.get("id", 0)) for r in rectify_rows), default=0) + 1
                rectify = self._build_rectify(new_id, event, pollution_id)
                rectify_rows.append(rectify)
                conn.execute(
                    "UPDATE modules SET records=? WHERE name=?",
                    (json.dumps(rectify_rows, ensure_ascii=False), "rectify"),
                )
                conn.execute(
                    "INSERT OR IGNORE INTO cross_refs VALUES (?,?,?,?,?)",
                    ("pollution", pollution_id, "rectify", new_id, "auto_rectify"),
                )
                return rectify

    @staticmethod
    def _build_rectify(new_id, event, pollution_id):
        return {
            "id": new_id,
            "status": "草稿",
            "pending": True,
            "abnormal": False,
            "整改事项": f"污染整治：{event.get('事件描述', '')[:20]}",
            "责任单位": event.get("负责人", ""),
            "整改期限": "2026-12-15",
            "验收结果": "待验收",
            "登记编号": f"RECT-{new_id:04d}",
            "负责人": event.get("负责人", ""),
            "生效版本": "v1.0",
            "备注说明": f"关联污染事件 POLL-{pollution_id:04d}",
        }

    def link_sample_to_route(self, sample_id, route_id):
        """Link a water sample record to a patrol route."""
        return self.link_ref("water_sample", sample_id, "patrol_route", route_id, "sampled_on")

    def link_species_to_route(self, species_id, route_id):
        """Link a species observation to a patrol route."""
        return self.link_ref("species", species_id, "patrol_route", route_id, "observed_on")

    def link_photo_to_sample(self, photo_id, sample_id):
        """Link a photo to a water sample record."""
        return self.link_ref("photo", photo_id, "water_sample", sample_id, "photo_of_sample")

    def link_photo_to_bankline(self, photo_id, bankline_id):
        """Link a photo to a bankline record."""
        return self.link_ref("photo", photo_id, "bankline", bankline_id, "photo_of_bankline")

    def link_marker_to_route(self, marker_id, route_id):
        """Link a marker as waypoint on a patrol route."""
        return self.link_ref("marker", marker_id, "patrol_route", route_id, "waypoint_on")

    def get_route_samples(self, route_id):
        """Get all water samples for a patrol route."""
        refs = self.get_refs_to("patrol_route", route_id, "sampled_on")
        return [self.find(r["source_module"], r["source_id"]) for r in refs if self.find(r["source_module"], r["source_id"])]

    def get_route_species(self, route_id):
        """Get all species observations for a patrol route."""
        refs = self.get_refs_to("patrol_route", route_id, "observed_on")
        return [self.find(r["source_module"], r["source_id"]) for r in refs if self.find(r["source_module"], r["source_id"])]

    def get_route_waypoints(self, route_id):
        """Get all markers as waypoints on a patrol route."""
        refs = self.get_refs_to("patrol_route", route_id, "waypoint_on")
        return [self.find(r["source_module"], r["source_id"]) for r in refs if self.find(r["source_module"], r["source_id"])]

    def get_pollution_rectifications(self, pollution_id):
        """Get rectification orders for a pollution event."""
        refs = self.get_refs_from("pollution", pollution_id, "auto_rectify")
        return [self.find(r["target_module"], r["target_id"]) for r in refs if self.find(r["target_module"], r["target_id"])]

    def get_sample_photos(self, sample_id):
        """Get photos linked to a water sample."""
        refs = self.get_refs_to("water_sample", sample_id, "photo_of_sample")
        return [self.find(r["source_module"], r["source_id"]) for r in refs if self.find(r["source_module"], r["source_id"])]

    # ── 离线签收回执与路线接续证明 ──

    @staticmethod
    def _receipt_from_row(row):
        return {
            "client_id": row[0], "module": row[1], "entry_id": row[2],
            "receipt_no": row[3], "proof_id": row[4], "created_at": row[5],
        }

    @staticmethod
    def _proof_from_row(row):
        return {"proof_id": row[0], "route_id": row[1], "issued_at": row[2], "status": row[3]}

    def get_receipt(self, client_id):
        """按客户端条目 id 查签收回执；在模块事务内复用当前连接，保证读写同一快照。"""
        if not client_id:
            return None
        sql = ("SELECT client_id, module, entry_id, receipt_no, proof_id, created_at "
               "FROM sync_receipts WHERE client_id=?")
        db = self._active_db()
        if db:
            row = db.execute(sql, (client_id,)).fetchone()
            return self._receipt_from_row(row) if row else None
        with closing(self.connect()) as conn:
            row = conn.execute(sql, (client_id,)).fetchone()
        return self._receipt_from_row(row) if row else None

    def save_receipt(self, client_id, module, entry_id, proof_id=None):
        """为离线条目登记签收回执；同一 client_id 永远只出一份（幂等）。"""
        existing = self.get_receipt(client_id)
        if existing:
            return existing
        now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
        db = self._active_db()
        if db:
            seq = db.execute("SELECT COUNT(*) FROM sync_receipts").fetchone()[0] + 1
            receipt_no = f"RCPT-{seq:04d}"
            db.execute(
                "INSERT INTO sync_receipts VALUES (?,?,?,?,?,?)",
                (client_id, module, entry_id, receipt_no, proof_id, now),
            )
            return {"client_id": client_id, "module": module, "entry_id": entry_id,
                    "receipt_no": receipt_no, "proof_id": proof_id, "created_at": now}
        with closing(self.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT client_id, module, entry_id, receipt_no, proof_id, created_at "
                "FROM sync_receipts WHERE client_id=?", (client_id,),
            ).fetchone()
            if row:
                return self._receipt_from_row(row)
            seq = conn.execute("SELECT COUNT(*) FROM sync_receipts").fetchone()[0] + 1
            receipt_no = f"RCPT-{seq:04d}"
            conn.execute(
                "INSERT INTO sync_receipts VALUES (?,?,?,?,?,?)",
                (client_id, module, entry_id, receipt_no, proof_id, now),
            )
            return {"client_id": client_id, "module": module, "entry_id": entry_id,
                    "receipt_no": receipt_no, "proof_id": proof_id, "created_at": now}

    def list_receipts(self, client_ids=None):
        """列出签收回执；可按客户端条目 id 过滤，供复网后核对已办数据。"""
        sql = ("SELECT client_id, module, entry_id, receipt_no, proof_id, created_at "
               "FROM sync_receipts")
        with closing(self.connect()) as conn:
            if client_ids:
                marks = ",".join("?" for _ in client_ids)
                rows = conn.execute(
                    f"{sql} WHERE client_id IN ({marks}) ORDER BY receipt_no",
                    tuple(client_ids),
                ).fetchall()
            else:
                rows = conn.execute(f"{sql} ORDER BY receipt_no").fetchall()
        return [self._receipt_from_row(r) for r in rows]

    def find_proof(self, proof_id):
        """按证明编号查路线接续证明。"""
        if not proof_id:
            return None
        sql = "SELECT proof_id, route_id, issued_at, status FROM route_proofs WHERE proof_id=?"
        db = self._active_db()
        if db:
            row = db.execute(sql, (proof_id,)).fetchone()
            return self._proof_from_row(row) if row else None
        with closing(self.connect()) as conn:
            row = conn.execute(sql, (proof_id,)).fetchone()
        return self._proof_from_row(row) if row else None

    def get_active_proof(self, route_id):
        """取路线当前有效的接续证明；在途路线重开时返回同一份。"""
        sql = ("SELECT proof_id, route_id, issued_at, status FROM route_proofs "
               "WHERE route_id=? AND status='active' ORDER BY issued_at DESC, proof_id DESC LIMIT 1")
        db = self._active_db()
        if db:
            row = db.execute(sql, (route_id,)).fetchone()
            return self._proof_from_row(row) if row else None
        with closing(self.connect()) as conn:
            row = conn.execute(sql, (route_id,)).fetchone()
        return self._proof_from_row(row) if row else None

    def issue_proof(self, route_id):
        """为在途路线签发接续证明；已有有效证明时直接复用，不产生第二份。"""
        existing = self.get_active_proof(route_id)
        if existing:
            return existing
        now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
        with closing(self.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT proof_id, route_id, issued_at, status FROM route_proofs "
                "WHERE route_id=? AND status='active' ORDER BY issued_at DESC, proof_id DESC LIMIT 1",
                (route_id,),
            ).fetchone()
            if row:
                return self._proof_from_row(row)
            seq = conn.execute(
                "SELECT COUNT(*) FROM route_proofs WHERE route_id=?", (route_id,),
            ).fetchone()[0] + 1
            proof_id = f"PROOF-{route_id:04d}-{seq:03d}"
            conn.execute(
                "INSERT INTO route_proofs VALUES (?,?,?,?)",
                (proof_id, route_id, now, "active"),
            )
            return {"proof_id": proof_id, "route_id": route_id, "issued_at": now, "status": "active"}

    def overview(self):
        with closing(self.connect()) as db:
            modules = []
            for key, encoded in db.execute(
                "SELECT name, records FROM modules ORDER BY name"
            ):
                rows = json.loads(encoded)
                modules.append(
                    dict(
                        name=key,
                        created=len(rows),
                        pending=sum(bool(r.get("pending")) for r in rows),
                        abnormal=sum(bool(r.get("abnormal")) for r in rows),
                    )
                )
        cards = [{"label": "业务模块", "value": len(modules)}]
        for field, label in [
            ("created", "记录总数"),
            ("pending", "待处理"),
            ("abnormal", "异常量"),
        ]:
            cards.append({"label": label, "value": sum(row[field] for row in modules)})
        return {"cards": cards, "modules": modules}


store = Store()