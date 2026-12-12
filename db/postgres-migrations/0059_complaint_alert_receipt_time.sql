-- Track new receipts so a wall can recover after its cursor is invalidated by a restore.
ALTER TABLE public.complaint_alerts ADD COLUMN received_at timestamptz;
ALTER TABLE public.complaint_alerts ALTER COLUMN received_at SET DEFAULT clock_timestamp();
CREATE INDEX complaint_alerts_received_at_idx ON public.complaint_alerts (received_at) WHERE received_at IS NOT NULL;
