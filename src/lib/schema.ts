/**
 * Relational schema (SQLite). Applied idempotently at runtime and by scripts/init-db.mjs.
 * All timestamps are ISO-8601 UTC strings.
 */
export const SCHEMA_SQL = `
-- Only statements that are valid on every historical database belong here.
-- Indexes on columns added by migrate() (e.g. customer_playlists.device_id,
-- outbox_emails.provider_id) are created inside migrate() after the column exists;
-- otherwise CREATE INDEX fails on an old database before migrate() can run.
-- PRAGMAs (busy_timeout, WAL, foreign_keys) setzt die Verbindungs-
-- initialisierung in db.ts bzw. scripts/init-db.mjs vor der Transaktion.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  locale TEXT NOT NULL DEFAULT 'de',
  role TEXT NOT NULL DEFAULT 'customer',
  email_verified INTEGER NOT NULL DEFAULT 0,
  marketing_opt_in INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT,
  disabled_at TEXT,
  credential_version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  mfa_ok INTEGER NOT NULL DEFAULT 0,
  auth_version INTEGER NOT NULL DEFAULT 0,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS auth_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,               -- 'verify_email' | 'reset_password'
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id, kind);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_hash ON auth_tokens(token_hash);

CREATE TABLE IF NOT EXISTS mfa_secrets (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret TEXT NOT NULL,
  confirmed_at TEXT,
  recovery_codes TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  app_version TEXT,
  status TEXT NOT NULL DEFAULT 'active',  -- 'active' | 'revoked'
  activated_at TEXT,
  last_seen_at TEXT,
  revoked_at TEXT,
  revoked_reason TEXT,  -- 'trial_ended' | 'subscription_ended' | 'legacy_cleanup' | 'admin' | 'customer'
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);

CREATE TABLE IF NOT EXISTS customer_playlists (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT REFERENCES devices(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  customer_requested INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Legacy-Tabelle: wird von älteren Geräteversionen erwartet und beim
-- Entkoppeln weiterhin mit markiert. Aktive Tokens laufen über device-auth.ts.
CREATE TABLE IF NOT EXISTS device_tokens (
  token_hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS pairing_requests (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  code_prefix TEXT NOT NULL,
  device_name TEXT NOT NULL,
  platform TEXT NOT NULL,
  app_version TEXT,
  poll_token_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_pairing_prefix ON pairing_requests(code_prefix);
CREATE INDEX IF NOT EXISTS idx_pairing_code_hash ON pairing_requests(code_hash);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  plan TEXT NOT NULL DEFAULT 'premium',
  status TEXT NOT NULL DEFAULT 'none',  -- none | pending | active | past_due | canceled | incomplete
  channel TEXT NOT NULL DEFAULT 'web', -- web | amazon | apple | apple
  provider TEXT NOT NULL DEFAULT 'none',
  provider_customer_id TEXT,
  provider_subscription_id TEXT,
  -- Maßgeblicher Beleg der wirksamen Berechtigung (WP03-02). Altbestände
  -- bleiben NULL, bis ein eindeutiger, geprüfter Beleg den Vertrag bindet.
  provider_receipt_id TEXT,
  current_period_end TEXT,
  cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  -- Tarif, Abrechnung und Trial. Der Status bleibt davon unberührt; ein Trial
  -- ist eine eigene Information und wird nicht als Status gespeichert.
  billing_interval TEXT,               -- month | year
  provider_price_id TEXT,
  price_cents INTEGER,
  started_at TEXT,
  canceled_at TEXT,
  trial_started_at TEXT,
  trial_ends_at TEXT,
  trial_source TEXT,                   -- web | app | admin
  trial_used_at TEXT,
  trial_converted_at TEXT,
  trial_reminder_sent_at TEXT,       -- Erinnerung vor Ablauf, einmal pro Trial
  trial_ended_at TEXT,               -- vom Ablauf-Job markiert (Status bleibt)
  coupon_id TEXT,                    -- Rabatt aus Checkout oder Kündigungs-Rettung
  retention_outcome TEXT,            -- accepted | declined (Kündigungs-Rettung)
  retention_decided_at TEXT,
  -- Jüngster angewendeter Zahlungs-/Abo-Ereigniszeitpunkt (ISO, Sekunden);
  -- ältere Ereignisse dürfen den Zustand nicht mehr zurücksetzen.
  event_watermark TEXT,
  -- Fachliche Revision des Abonnements (WP-01 R2): steigt bei jeder Änderung
  -- an Status, Anbieter, Identität, Laufzeit, Kündigung oder Wasserzeichen.
  -- Lang laufende externe Abfragen prüfen diesen Stand atomar vor dem Schreiben.
  state_version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Dauerhafte Reservierung eines logischen Checkout-Vorgangs (WP-01 R5).
-- Pro Konto ist höchstens ein aktiver Vorgang zulässig; eine wiederholte
-- Anfrage setzt den vorhandenen Vorgang fort, solange seine Parameter und
-- sein Zustimmungsnachweis gelten. Anbieteraufrufe verwenden ausschließlich
-- den gespeicherten Idempotenzschlüssel dieses Vorgangs.
CREATE TABLE IF NOT EXISTS checkout_attempts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'stripe',
  interval TEXT NOT NULL,               -- month | year
  price_id TEXT NOT NULL,
  coupon_id TEXT,
  email TEXT NOT NULL,
  locale TEXT NOT NULL,
  consent_accepted_at TEXT,
  consent_version TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'creating', -- creating | ready | expiring | completed | expired | aborted | superseded | failed
  provider_session_id TEXT UNIQUE,
  provider_session_url TEXT,
  claim_owner TEXT,
  claim_expires_at TEXT,
  subscription_state_version INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT,
  close_reason TEXT,
  expiry_attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  -- WP-01 R6: Ergebnis der Anbietererstellung darf nicht durch HTTP-Fehler
  -- als sicher gescheitert gelten. 1 = Anbieterzustand unbekannt (gleicher
  -- Schlüssel und gleiche Parameter bis zur bestätigten Klärung).
  provider_result_unknown INTEGER NOT NULL DEFAULT 0,
  provider_attempts INTEGER NOT NULL DEFAULT 0,
  -- Getrennte Lease für Ablauf-/Recovery-Anbieteraufrufe (überlappende Läufe).
  expiry_claim_owner TEXT,
  expiry_claim_expires_at TEXT,
  -- Persistente Fälligkeit und begrenzter automatischer Wiederanlauf (R5-02).
  next_attempt_at TEXT,
  auto_retry_exhausted INTEGER NOT NULL DEFAULT 0,
  -- WP-01 R7: Herkunft der Zeile. R7 schreibt 'r7'; Zeilen aus R5/R6 oder
  -- Defaults des Altcodes bleiben 'legacy' und dürfen nicht allein wegen
  -- provider_attempts=0 als nie gesendet gelten.
  attempt_origin TEXT NOT NULL DEFAULT 'legacy'
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_checkout_attempt_active
  ON checkout_attempts(user_id) WHERE status IN ('creating', 'ready', 'expiring');
CREATE INDEX IF NOT EXISTS idx_checkout_attempt_status
  ON checkout_attempts(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_checkout_attempt_session
  ON checkout_attempts(provider_session_id);

CREATE TABLE IF NOT EXISTS subscription_events (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  provider TEXT NOT NULL,
  event_type TEXT NOT NULL,
  provider_event_id TEXT UNIQUE,
  payload TEXT NOT NULL,
  -- NULL = noch nicht angewendet (Retry/Abstimmung offen).
  processed_at TEXT,
  -- pending | processing | done | legacy | ignored | ambiguous
  -- 'legacy' ist der Default für Altcode-Inserts und gilt als abgeschlossen.
  processing_state TEXT NOT NULL DEFAULT 'legacy',
  claim_owner TEXT,
  claim_expires_at TEXT,
  -- Ereigniszeitpunkt aus Stripe.created (ISO); für Wiederanlauf ohne Webhook-Body.
  event_created TEXT,
  -- Anzahl der Übernahmeversuche; begrenzt automatische Wiederholungen.
  processing_attempts INTEGER NOT NULL DEFAULT 0,
  -- Nächster automatischer Wiederholungszeitpunkt (R3); NULL = sofort fällig.
  next_attempt_at TEXT,
  last_error TEXT,
  -- Grund der Klassifikation/Abstimmung (z. B. legacy_without_attribution).
  reconciliation_note TEXT,
  -- Ursprünglicher processed_at-Wert vor einer R2-Reklassifikation.
  legacy_processed_at TEXT,
  created_at TEXT NOT NULL
);

-- Belege zur Rechnungsidentität (WP-01 R2): Ein bezahlter Rechnungsvorgang
-- darf nicht durch einen verspäteten Fehlversuch derselben Rechnung mit
-- gleichem oder älterem Zeitstempel zurückgesetzt werden. Unterschiedliche
-- Rechnungen bleiben unabhängig.
CREATE TABLE IF NOT EXISTS subscription_invoice_states (
  provider TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscription_id TEXT,
  paid_event_id TEXT,
  paid_created TEXT,
  paid_at TEXT,
  failed_event_id TEXT,
  failed_created TEXT,
  failed_attempt INTEGER,
  state TEXT NOT NULL DEFAULT 'open', -- open | paid | failed | conflict
  reconciliation_note TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, invoice_id)
);
CREATE INDEX IF NOT EXISTS idx_invoice_states_user ON subscription_invoice_states(user_id);

CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  email TEXT NOT NULL,
  subject TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',   -- open | pending | closed
  priority TEXT NOT NULL DEFAULT 'normal',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ticket_messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  author_type TEXT NOT NULL,  -- customer | staff | system
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ticket_messages_ticket ON ticket_messages(ticket_id);
CREATE INDEX IF NOT EXISTS idx_support_tickets_user ON support_tickets(user_id);
CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON support_tickets(status);

CREATE TABLE IF NOT EXISTS contact_messages (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  ip TEXT,
  created_at TEXT NOT NULL
);

-- Widerruf (§ 356a BGB) und Kündigung (§ 312k BGB) über die Website.
-- Die Zeile ist der Beleg: wann welche Erklärung zu welchem Vertrag einging.
CREATE TABLE IF NOT EXISTS contract_requests (
  id TEXT PRIMARY KEY,
  reference TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,                 -- withdrawal | cancellation
  email TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  contract TEXT NOT NULL DEFAULT '',
  note TEXT,
  status TEXT NOT NULL,               -- received | canceled_web | store_channel | no_subscription | no_account | failed
  channel TEXT,
  effective_at TEXT,
  handled_at TEXT,                    -- NULL = noch offen für den Support
  handled_by TEXT,
  ip TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contract_requests_created ON contract_requests(created_at);
CREATE INDEX IF NOT EXISTS idx_contract_requests_email ON contract_requests(email);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  actor_id TEXT,
  actor_email TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  ip TEXT,
  user_agent TEXT,
  meta TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox_emails (
  id TEXT PRIMARY KEY,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',  -- queued | sent | failed | suppressed | canceled
  provider_id TEXT,
  provider_status TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  -- Idempotenter Auftragsschlüssel (z. B. Mailmarker) und Bezug zum Ereignis.
  dedupe_key TEXT,
  correlation_id TEXT,
  -- Kurzzeitige Zustell-Lease gegen parallele Doppelzustellung (WP-01 R2).
  delivery_owner TEXT,
  delivery_expires_at TEXT,
  -- Nächster automatischer Zustellzeitpunkt (R3); NULL = sofort fällig.
  next_attempt_at TEXT
);

CREATE TABLE IF NOT EXISTS email_suppressions (
  email TEXT PRIMARY KEY,
  reason TEXT NOT NULL,          -- bounce | complaint | manual
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS faq_items (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  question_de TEXT NOT NULL,
  answer_de TEXT NOT NULL,
  question_en TEXT NOT NULL,
  answer_en TEXT NOT NULL,
  published INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS legal_acceptances (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document TEXT NOT NULL,
  version TEXT NOT NULL,
  accepted_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS data_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,       -- export | deletion
  status TEXT NOT NULL DEFAULT 'requested',
  note TEXT,
  created_at TEXT NOT NULL,
  processed_at TEXT
);

CREATE TABLE IF NOT EXISTS iap_receipts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'amazon',
  receipt_id TEXT NOT NULL,
  app_user_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  term_sku TEXT,
  product_type TEXT NOT NULL,
  status TEXT NOT NULL,            -- active | canceled | expired | invalid
  auto_renewing INTEGER NOT NULL DEFAULT 0,
  purchase_date TEXT,
  renewal_date TEXT,
  cancel_date TEXT,
  grace_period_end TEXT,
  test_transaction INTEGER NOT NULL DEFAULT 0,
  raw_response TEXT,
  verified_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_iap_receipt ON iap_receipts(provider, receipt_id);
CREATE INDEX IF NOT EXISTS idx_iap_user ON iap_receipts(user_id, provider);

-- One Amazon customer may only ever hold premium on one account.
CREATE UNIQUE INDEX IF NOT EXISTS idx_subs_amazon_customer
  ON subscriptions(provider_customer_id) WHERE provider = 'amazon';

-- Dasselbe fuer den App Store: eine Transaktion gehoert zu genau einem Konto.
CREATE UNIQUE INDEX IF NOT EXISTS idx_subs_apple_customer
  ON subscriptions(provider_customer_id) WHERE provider = 'apple';

CREATE INDEX IF NOT EXISTS idx_subscriptions_status ON subscriptions(status);
CREATE INDEX IF NOT EXISTS idx_devices_status ON devices(status);
CREATE INDEX IF NOT EXISTS idx_contact_status ON contact_messages(status);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox_emails(status, created_at);

CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

-- Cross-device resume for premium accounts: one position per title and user.
CREATE TABLE IF NOT EXISTS watch_progress (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  media_url TEXT NOT NULL,
  device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
  position_ms INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, media_url)
);
CREATE INDEX IF NOT EXISTS idx_watch_progress_user ON watch_progress(user_id, updated_at);

-- Cloud-Backup: der Snapshot selbst liegt verschlüsselt in R2, hier steht nur
-- der Zeiger darauf. Nur Konto und Besitzer werden gespeichert.
CREATE TABLE IF NOT EXISTS cloud_backups (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  restored_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cloud_backups_user ON cloud_backups(user_id, created_at);
`;
