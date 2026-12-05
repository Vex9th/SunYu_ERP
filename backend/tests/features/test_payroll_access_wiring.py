from backend.app.features.access_policy import POLICIES
from backend.app.features.permission_catalog import (
    PERMISSION_BY_KEY,
    validate_permission_keys,
)


def test_payroll_permissions_are_explicit_and_require_salary_access():
    keys = {"payroll.view", "payroll.pay", "payroll.initialize", "payroll.reverse"}
    assert keys <= PERMISSION_BY_KEY.keys()
    required = {"workforce.view", "sensitive.salary_costs"}
    assert required <= set(PERMISSION_BY_KEY["payroll.view"].dependencies)
    for key in keys - {"payroll.view"}:
        assert "payroll.view" in PERMISSION_BY_KEY[key].dependencies
    assert validate_permission_keys(["workforce.view"]) == ["workforce.view"]
    assert set(validate_permission_keys(sorted(keys | required))) == keys | required


def test_payroll_and_export_routes_have_explicit_policies():
    expected = {
        "list_payroll_workers": "payroll.view",
        "get_payroll_worker": "payroll.view",
        "list_payroll_entries": "payroll.view",
        "list_payroll_payments": "payroll.view",
        "preview_payroll_payment": "payroll.pay",
        "create_payroll_opening": "payroll.initialize",
        "create_payroll_payment": "payroll.pay",
        "void_payroll_payment": "payroll.reverse",
        "export_procurement_lists": "procurement.lines.export",
    }
    for name, permission in expected.items():
        assert name in POLICIES
        assert POLICIES[name].permission == permission
