-- 工资付款独立于上工成本；期初仅登记累计事实，不伪造历史付款日期。
CREATE TABLE payroll_payments (
    id INTEGER PRIMARY KEY,
    worker_id INTEGER NOT NULL REFERENCES workers(id) ON DELETE RESTRICT,
    kind TEXT NOT NULL CHECK (kind IN ('opening', 'payment')),
    amount_cents INTEGER NOT NULL CHECK (
        typeof(amount_cents) = 'integer' AND amount_cents BETWEEN 0 AND 9007199254740991
    ),
    paid_on TEXT,
    cutoff_on TEXT,
    payment_method TEXT CHECK (payment_method IN ('bank_transfer', 'cash', 'other')),
    notes TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'voided')),
    void_reason TEXT,
    voided_at TEXT,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    actor_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    actor_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
        (kind = 'opening' AND cutoff_on IS NOT NULL AND paid_on IS NULL AND payment_method IS NULL)
        OR (kind = 'payment' AND cutoff_on IS NULL AND paid_on IS NOT NULL
            AND payment_method IS NOT NULL AND amount_cents > 0)
    ),
    CHECK (
        (status = 'active' AND void_reason IS NULL AND voided_at IS NULL)
        OR (status = 'voided' AND length(trim(void_reason)) > 0 AND voided_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX idx_payroll_one_active_opening
    ON payroll_payments(worker_id) WHERE kind = 'opening' AND status = 'active';
CREATE INDEX idx_payroll_worker ON payroll_payments(worker_id, id DESC);

-- 保存登记时的整笔项目范围，零元期初也有完整授权及审计归属。
CREATE TABLE payroll_payment_projects (
    payment_id INTEGER NOT NULL REFERENCES payroll_payments(id) ON DELETE RESTRICT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    PRIMARY KEY (payment_id, project_id)
);
CREATE TABLE payroll_payment_allocations (
    payment_id INTEGER NOT NULL REFERENCES payroll_payments(id) ON DELETE RESTRICT,
    entry_id INTEGER NOT NULL REFERENCES labor_entries(id) ON DELETE RESTRICT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    amount_cents INTEGER NOT NULL CHECK (
        typeof(amount_cents) = 'integer' AND amount_cents BETWEEN 1 AND 9007199254740991
    ),
    PRIMARY KEY (payment_id, entry_id),
    FOREIGN KEY (payment_id, project_id)
        REFERENCES payroll_payment_projects(payment_id, project_id) ON DELETE RESTRICT
);
CREATE INDEX idx_payroll_allocation_entry ON payroll_payment_allocations(entry_id, payment_id);

CREATE TRIGGER payroll_payment_facts_immutable
BEFORE UPDATE ON payroll_payments
WHEN NEW.worker_id IS NOT OLD.worker_id OR NEW.kind IS NOT OLD.kind
    OR NEW.amount_cents IS NOT OLD.amount_cents OR NEW.paid_on IS NOT OLD.paid_on
    OR NEW.cutoff_on IS NOT OLD.cutoff_on OR NEW.payment_method IS NOT OLD.payment_method
    OR NEW.notes IS NOT OLD.notes OR NEW.actor_id IS NOT OLD.actor_id
    OR NEW.actor_name IS NOT OLD.actor_name OR NEW.created_at IS NOT OLD.created_at
    OR OLD.status <> 'active' OR NEW.status <> 'voided' OR NEW.revision <> OLD.revision + 1
BEGIN
    SELECT RAISE(ABORT, 'payroll facts are immutable; reverse the payment');
END;
CREATE TRIGGER payroll_payments_no_delete BEFORE DELETE ON payroll_payments
BEGIN
    SELECT RAISE(ABORT, 'payroll payment cannot be deleted');
END;
CREATE TRIGGER payroll_allocations_no_update BEFORE UPDATE ON payroll_payment_allocations
BEGIN
    SELECT RAISE(ABORT, 'payroll allocation is immutable');
END;
CREATE TRIGGER payroll_allocations_no_delete BEFORE DELETE ON payroll_payment_allocations
BEGIN
    SELECT RAISE(ABORT, 'payroll allocation is immutable');
END;
CREATE TRIGGER payroll_projects_no_update BEFORE UPDATE ON payroll_payment_projects
BEGIN
    SELECT RAISE(ABORT, 'payroll project scope is immutable');
END;
CREATE TRIGGER payroll_projects_no_delete BEFORE DELETE ON payroll_payment_projects
BEGIN
    SELECT RAISE(ABORT, 'payroll project scope is immutable');
END;
