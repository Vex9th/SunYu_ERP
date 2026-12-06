from backend.app.features.access_policy import POLICIES


def test_inventory_usage_routes_share_existing_project_inventory_view_policy():
    for name in ("list_project_inventory_usage", "export_project_inventory_usage"):
        assert name in POLICIES
        assert POLICIES[name].permission == "inventory.view"
        assert POLICIES[name].resource is None
