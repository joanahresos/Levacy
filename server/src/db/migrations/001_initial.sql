-- Levacy Billing Intelligence — initial schema
-- Conventions:
--   * Money is NUMERIC(14,2). Never float.
--   * Business dates are DATE (firm books kept in Eastern Time); timestamps are TIMESTAMPTZ.
--   * Source records (Clio, CSV, tracker) are versioned in source_records and never deleted.
--   * Financial history tables are append-only, enforced by triggers.

CREATE TABLE schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Users, sessions, audit
-- ---------------------------------------------------------------------------
CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('ADMINISTRATOR','BILLING_MANAGER','BILLING_STAFF','ATTORNEY','READ_ONLY')),
  -- For ATTORNEY role: matters are visible when matters.responsible_attorney matches this name.
  attorney_name TEXT,
  password_hash TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  failed_attempts INT NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,          -- SHA-256 of the session token; raw token only in the cookie
  user_id UUID NOT NULL REFERENCES users(id),
  csrf_token TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE audit_log (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_id UUID REFERENCES users(id),
  user_email TEXT,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  before JSONB,
  after JSONB,
  reason TEXT,
  ip TEXT
);
CREATE INDEX audit_log_entity ON audit_log(entity_type, entity_id);
CREATE INDEX audit_log_at ON audit_log(at DESC);

-- ---------------------------------------------------------------------------
-- Integration & sync provenance
-- ---------------------------------------------------------------------------
CREATE TABLE integration_credentials (
  provider TEXT PRIMARY KEY CHECK (provider IN ('CLIO','GOOGLE')),
  ciphertext TEXT NOT NULL,             -- AES-256-GCM, base64 (iv|tag|data); key from secrets manager
  account_label TEXT,
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sync_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source TEXT NOT NULL CHECK (source IN ('CLIO','CSV_IMPORT','TRACKER','SAMPLE')),
  kind TEXT NOT NULL CHECK (kind IN ('FULL','INCREMENTAL','HISTORICAL','MANUAL','SCHEDULED','IMPORT')),
  status TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING','SUCCEEDED','FAILED','PARTIAL')),
  triggered_by UUID REFERENCES users(id),
  params JSONB NOT NULL DEFAULT '{}',
  stats JSONB NOT NULL DEFAULT '{}',
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

-- Cursor per Clio resource for incremental sync (updated_since).
CREATE TABLE sync_cursors (
  source TEXT NOT NULL,
  resource TEXT NOT NULL,
  updated_since TIMESTAMPTZ,
  last_run_id UUID REFERENCES sync_runs(id),
  PRIMARY KEY (source, resource)
);

-- Every version of every source record ever received. Immutable.
CREATE TABLE source_records (
  id BIGSERIAL PRIMARY KEY,
  system TEXT NOT NULL,
  record_type TEXT NOT NULL,
  record_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  payload_hash TEXT NOT NULL,
  source_updated_at TIMESTAMPTZ,
  sync_run_id UUID REFERENCES sync_runs(id),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (system, record_type, record_id, payload_hash)
);
CREATE INDEX source_records_lookup ON source_records(system, record_type, record_id);

-- ---------------------------------------------------------------------------
-- Clients, matters, fee arrangements
-- ---------------------------------------------------------------------------
CREATE TABLE clients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  system TEXT NOT NULL,
  source_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT,
  clio_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (system, source_id)
);

CREATE TABLE matters (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID REFERENCES clients(id),
  system TEXT NOT NULL,
  source_id TEXT NOT NULL,
  matter_number TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  responsible_attorney TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','PENDING','CLOSED')),
  clio_trust_balance NUMERIC(14,2),
  clio_billing_method TEXT,             -- as reported by Clio (hourly/flat/contingency) — informational
  clio_url TEXT,
  last_synced_at TIMESTAMPTZ,
  sync_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (system, source_id)
);
CREATE INDEX matters_number ON matters(matter_number);
CREATE INDEX matters_attorney ON matters(responsible_attorney);

-- Versioned fee arrangements. The current arrangement is the latest row whose status is not SUPERSEDED.
CREATE TABLE fee_arrangements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  matter_id UUID NOT NULL REFERENCES matters(id),
  version INT NOT NULL,
  classification TEXT NOT NULL CHECK (classification IN ('ADVANCE_RETAINER_HOURLY','EARNED_UPON_RECEIPT','FLAT_FEE','HOURLY_NO_RETAINER','HYBRID')),
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','APPROVED','SUPERSEDED')),
  retainer_amount NUMERIC(14,2),
  flat_fee_amount NUMERIC(14,2),
  flat_fee_earned_on_receipt BOOLEAN,
  eur_amount NUMERIC(14,2),
  hourly_rate NUMERIC(14,2),
  hybrid_rules JSONB,
  agreement_reference TEXT,
  basis TEXT,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by UUID REFERENCES users(id),
  approved_at TIMESTAMPTZ,
  UNIQUE (matter_id, version)
);

-- ---------------------------------------------------------------------------
-- Financial source records (current snapshot; every version also in source_records)
-- ---------------------------------------------------------------------------
CREATE TABLE invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  matter_id UUID NOT NULL REFERENCES matters(id),
  system TEXT NOT NULL,
  source_id TEXT NOT NULL,
  number TEXT NOT NULL,
  issued_date DATE NOT NULL,
  due_date DATE,
  total NUMERIC(14,2) NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('DRAFT','AWAITING_APPROVAL','AWAITING_PAYMENT','PAID','VOID','DELETED')),
  voided_date DATE,
  clio_balance NUMERIC(14,2),
  line_kinds TEXT[],
  clio_url TEXT,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (system, source_id)
);
CREATE INDEX invoices_matter ON invoices(matter_id);
CREATE INDEX invoices_number ON invoices(number);

CREATE TABLE payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  matter_id UUID REFERENCES matters(id),
  client_id UUID REFERENCES clients(id),
  system TEXT NOT NULL,
  source_id TEXT NOT NULL,
  date DATE NOT NULL,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  account TEXT NOT NULL CHECK (account IN ('TRUST','OPERATING','UNKNOWN')),
  kind TEXT NOT NULL CHECK (kind IN ('RECEIPT','REFUND','REVERSAL')),
  reference TEXT,
  method TEXT,
  description TEXT,
  reverses_payment_id UUID REFERENCES payments(id),
  duplicate_of_id UUID REFERENCES payments(id),
  duplicate_reason TEXT,
  clio_url TEXT,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (system, source_id)
);
CREATE INDEX payments_matter ON payments(matter_id);
CREATE INDEX payments_date ON payments(date);

CREATE TABLE allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID NOT NULL REFERENCES invoices(id),
  payment_id UUID REFERENCES payments(id),
  system TEXT NOT NULL,
  source_id TEXT NOT NULL,
  funding_account TEXT NOT NULL CHECK (funding_account IN ('TRUST','OPERATING')),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  date DATE NOT NULL,
  authorization_status TEXT NOT NULL CHECK (authorization_status IN ('RECORDED_IN_CLIO','RECORDED_AND_APPROVED','PROPOSED')),
  authorized_by UUID REFERENCES users(id),
  authorized_at TIMESTAMPTZ,
  voided BOOLEAN NOT NULL DEFAULT FALSE,
  voided_date DATE,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (system, source_id)
);
CREATE INDEX allocations_invoice ON allocations(invoice_id);
CREATE INDEX allocations_payment ON allocations(payment_id);

CREATE TABLE time_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  matter_id UUID NOT NULL REFERENCES matters(id),
  system TEXT NOT NULL,
  source_id TEXT NOT NULL,
  date DATE NOT NULL,
  hours NUMERIC(8,2) NOT NULL,
  rate NUMERIC(14,2) NOT NULL,
  amount NUMERIC(14,2) NOT NULL,
  billable BOOLEAN NOT NULL,
  billed BOOLEAN NOT NULL,
  invoice_id UUID REFERENCES invoices(id),
  timekeeper TEXT,
  description TEXT,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (system, source_id)
);
CREATE INDEX time_entries_matter ON time_entries(matter_id);

CREATE TABLE credit_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  matter_id UUID NOT NULL REFERENCES matters(id),
  invoice_id UUID REFERENCES invoices(id),
  system TEXT NOT NULL,
  source_id TEXT NOT NULL,
  date DATE NOT NULL,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  reason TEXT,
  voided BOOLEAN NOT NULL DEFAULT FALSE,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (system, source_id)
);

-- ---------------------------------------------------------------------------
-- Human decisions and adjustments (append-only)
-- ---------------------------------------------------------------------------
CREATE TABLE classification_decisions (
  id BIGSERIAL PRIMARY KEY,
  payment_id UUID NOT NULL REFERENCES payments(id),
  classification TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('APPROVED','CORRECTED')),
  previous_classification TEXT,
  decided_by UUID NOT NULL REFERENCES users(id),
  decided_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reason TEXT NOT NULL
);
CREATE INDEX classification_decisions_payment ON classification_decisions(payment_id);

CREATE TABLE adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  matter_id UUID NOT NULL REFERENCES matters(id),
  date DATE NOT NULL,
  description TEXT NOT NULL,
  effects JSONB NOT NULL,               -- { bucket: "decimal string" }
  reason TEXT NOT NULL,
  discrepancy_id UUID,
  reverses_adjustment_id UUID REFERENCES adjustments(id),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  requested_by UUID NOT NULL REFERENCES users(id),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by UUID REFERENCES users(id),
  decided_at TIMESTAMPTZ,
  decision_reason TEXT
);

-- ---------------------------------------------------------------------------
-- Reconciliation
-- ---------------------------------------------------------------------------
CREATE TABLE reconciliation_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  triggered_by UUID REFERENCES users(id),
  stats JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE discrepancies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fingerprint TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('HIGH','MEDIUM','LOW','INFO')),
  matter_id UUID REFERENCES matters(id),
  matter_number TEXT,
  title TEXT NOT NULL,
  source_values JSONB NOT NULL,
  calculated_value NUMERIC(14,2),
  difference NUMERIC(14,2),
  explanation TEXT NOT NULL,
  proposed_correction TEXT NOT NULL,
  correction_action JSONB NOT NULL,
  evidence JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'DETECTED' CHECK (status IN ('DETECTED','UNDER_REVIEW','APPROVED','CORRECTED','VERIFIED')),
  currently_detected BOOLEAN NOT NULL DEFAULT TRUE,
  values_hash TEXT NOT NULL,
  assigned_to UUID REFERENCES users(id),
  first_detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_run_id UUID REFERENCES reconciliation_runs(id)
);
CREATE INDEX discrepancies_status ON discrepancies(status);
CREATE INDEX discrepancies_matter ON discrepancies(matter_id);

CREATE TABLE discrepancy_events (
  id BIGSERIAL PRIMARY KEY,
  discrepancy_id UUID NOT NULL REFERENCES discrepancies(id),
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_id UUID REFERENCES users(id),
  from_status TEXT,
  to_status TEXT,
  reason TEXT,
  before JSONB,
  after JSONB
);

-- ---------------------------------------------------------------------------
-- Legacy tracker (comparison / audit only)
-- ---------------------------------------------------------------------------
CREATE TABLE tracker_imports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sync_run_id UUID REFERENCES sync_runs(id),
  spreadsheet_id TEXT,
  source_name TEXT NOT NULL,
  file_sha256 TEXT,
  imported_by UUID REFERENCES users(id),
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  tabs JSONB NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE    -- only the latest active import is compared
);

CREATE TABLE tracker_rows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  import_id UUID NOT NULL REFERENCES tracker_imports(id),
  tab TEXT NOT NULL,
  role TEXT NOT NULL,
  row_number INT NOT NULL,
  ref TEXT NOT NULL,
  month_group TEXT,
  matter_number TEXT,
  client_name TEXT,
  reported_billing_type TEXT,
  mapped JSONB NOT NULL,
  money JSONB NOT NULL,                  -- reported values as decimal strings (NOT verified)
  dates JSONB NOT NULL,
  original JSONB NOT NULL,               -- original cell values and formulas, verbatim
  superseded_fields JSONB NOT NULL DEFAULT '{}',   -- { field: { by, at, reason, value } }
  UNIQUE (import_id, ref)
);
CREATE INDEX tracker_rows_matter ON tracker_rows(matter_number);

CREATE TABLE tracker_issues (
  id BIGSERIAL PRIMARY KEY,
  import_id UUID NOT NULL REFERENCES tracker_imports(id),
  code TEXT NOT NULL,
  tab TEXT NOT NULL,
  ref TEXT,
  matter_number TEXT,
  message TEXT NOT NULL,
  values JSONB
);

-- ---------------------------------------------------------------------------
-- Settings and report exports
-- ---------------------------------------------------------------------------
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE report_exports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id TEXT NOT NULL,
  format TEXT NOT NULL,
  params JSONB NOT NULL,
  reconciliation_status TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  generated_by UUID REFERENCES users(id),
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Immutability guards
-- ---------------------------------------------------------------------------
CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only (% not permitted)', TG_TABLE_NAME, TG_OP;
END $$;

CREATE TRIGGER audit_log_immutable BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER source_records_immutable BEFORE UPDATE OR DELETE ON source_records FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER classification_decisions_immutable BEFORE UPDATE OR DELETE ON classification_decisions FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER discrepancy_events_immutable BEFORE UPDATE OR DELETE ON discrepancy_events FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER report_exports_immutable BEFORE UPDATE OR DELETE ON report_exports FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Financial records are never deleted: Clio deletions/voids are recorded as state changes.
CREATE TRIGGER payments_no_delete BEFORE DELETE ON payments FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER invoices_no_delete BEFORE DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER allocations_no_delete BEFORE DELETE ON allocations FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER credit_notes_no_delete BEFORE DELETE ON credit_notes FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER time_entries_no_delete BEFORE DELETE ON time_entries FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER fee_arrangements_no_delete BEFORE DELETE ON fee_arrangements FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER adjustments_no_delete BEFORE DELETE ON adjustments FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Approved adjustments are immutable; correct them with a reversing adjustment.
CREATE FUNCTION adjustments_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'PENDING' THEN
    RAISE EXCEPTION 'Adjustment % is % and cannot be modified; post a reversing adjustment', OLD.id, OLD.status;
  END IF;
  IF NEW.effects IS DISTINCT FROM OLD.effects OR NEW.matter_id IS DISTINCT FROM OLD.matter_id OR NEW.date IS DISTINCT FROM OLD.date THEN
    RAISE EXCEPTION 'Adjustment effects cannot be edited after submission';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER adjustments_update_guard BEFORE UPDATE ON adjustments FOR EACH ROW EXECUTE FUNCTION adjustments_guard();

-- Approved fee arrangements are immutable (only status → SUPERSEDED allowed).
CREATE FUNCTION fee_arrangements_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'APPROVED' AND (NEW.status <> 'SUPERSEDED' OR
     ROW(NEW.classification, NEW.retainer_amount, NEW.flat_fee_amount, NEW.eur_amount, NEW.hourly_rate, NEW.hybrid_rules, NEW.flat_fee_earned_on_receipt)
     IS DISTINCT FROM ROW(OLD.classification, OLD.retainer_amount, OLD.flat_fee_amount, OLD.eur_amount, OLD.hourly_rate, OLD.hybrid_rules, OLD.flat_fee_earned_on_receipt)) THEN
    RAISE EXCEPTION 'Approved fee arrangement % is immutable; create a new version', OLD.id;
  END IF;
  IF OLD.status = 'SUPERSEDED' THEN
    RAISE EXCEPTION 'Superseded fee arrangement % is immutable', OLD.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fee_arrangements_update_guard BEFORE UPDATE ON fee_arrangements FOR EACH ROW EXECUTE FUNCTION fee_arrangements_guard();
