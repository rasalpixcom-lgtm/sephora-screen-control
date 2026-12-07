-- Legacy attempts have no recorded per-recipient result. Keep those rows unchanged.
ALTER TABLE public.email_alert_queue
  ADD COLUMN pending_recipients jsonb,
  ADD COLUMN accepted_recipients jsonb,
  ADD CONSTRAINT email_alert_queue_pending_recipients_check
    CHECK (pending_recipients IS NULL OR jsonb_typeof(pending_recipients) = 'array'),
  ADD CONSTRAINT email_alert_queue_accepted_recipients_check
    CHECK (accepted_recipients IS NULL OR jsonb_typeof(accepted_recipients) = 'array');
