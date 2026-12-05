"""工资迁移仅新增台账，不回填或重算历史业务金额。"""

from pathlib import Path

from backend.app.core.database import connect_database
from backend.app.core.migrations import apply_migrations


def test_payroll_upgrade_preserves_existing_business_rows_and_is_repeatable(tmp_path):
    legacy = tmp_path / "legacy-migrations"
    legacy.mkdir()
    migrations = Path("backend/migrations")
    for source in sorted(migrations.glob("*.sql")):
        if source.name < "031":
            (legacy / source.name).write_bytes(source.read_bytes())
    config = tmp_path / "config.json"
    config.write_bytes(b'{"data_dir":"DATA","synthetic":"keep-original"}')
    connection = connect_database(tmp_path / "synthetic.sqlite")
    try:
        apply_migrations(connection, legacy)
        connection.execute("INSERT INTO companies(id,name,created_at,updated_at) VALUES(1,'合成客户','2026-11-01','2026-11-01')")
        connection.execute("INSERT INTO projects(id,project_code,project_code_key,company_id,name,created_at,updated_at) VALUES(1,'MIG-PAY','mig-pay',1,'历史项目','2026-11-01','2026-11-01')")
        connection.execute("INSERT INTO workers(id,name,created_at,updated_at) VALUES(1,'历史施工员','2026-11-01','2026-11-01')")
        connection.execute("""INSERT INTO crew_assignments(id,project_id,worker_id,role,scheduled_start_on,pay_basis,rate_cents,created_at,updated_at)
            VALUES(1,1,1,'电工','2026-11-01','daily',30000,'2026-11-01','2026-11-01')""")
        connection.execute("""INSERT INTO labor_entries(id,project_id,assignment_id,worker_id,work_date,attendance_status,day_fraction_milli,pay_basis,rate_cents,cost_cents,created_at,updated_at)
            VALUES(1,1,1,1,'2026-11-01','present',500,'daily',30000,15000,'2026-11-01','2026-11-01')""")
        tables = [row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('schema_migrations','sqlite_sequence')")]
        before = {table: [tuple(row) for row in connection.execute(f'SELECT * FROM "{table}"')] for table in tables}
        assert apply_migrations(connection, migrations) == ["031_payroll"]
        assert before == {table: [tuple(row) for row in connection.execute(f'SELECT * FROM "{table}"')] for table in tables}
        assert connection.execute("SELECT COUNT(*) FROM payroll_payments").fetchone()[0] == 0
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        assert apply_migrations(connection, migrations) == []
        assert config.read_bytes() == b'{"data_dir":"DATA","synthetic":"keep-original"}'
    finally:
        connection.close()
