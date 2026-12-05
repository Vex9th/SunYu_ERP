-- 独立工价只用于后续登记；既有工时、薪资快照及作废记录保持不变。
ALTER TABLE crew_assignments ADD COLUMN night_shift_rate_cents INTEGER
    CHECK (night_shift_rate_cents IS NULL OR
           (typeof(night_shift_rate_cents) = 'integer' AND night_shift_rate_cents >= 0));
ALTER TABLE crew_assignments ADD COLUMN business_trip_rate_cents INTEGER
    CHECK (business_trip_rate_cents IS NULL OR
           (typeof(business_trip_rate_cents) = 'integer' AND business_trip_rate_cents >= 0));
ALTER TABLE labor_entries ADD COLUMN work_type TEXT NOT NULL DEFAULT 'regular'
    CHECK (work_type IN ('regular', 'night_shift', 'business_trip'));
