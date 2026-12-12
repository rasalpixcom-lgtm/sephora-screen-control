ALTER TABLE public.email_alert_settings ADD COLUMN recovery_enabled_at timestamptz;
ALTER TABLE public.whatsapp_alert_settings ADD COLUMN recovery_enabled_at timestamptz;

-- Retain the previous cutoff for recovery alerts already enabled at upgrade.
UPDATE public.email_alert_settings SET recovery_enabled_at = updated_at WHERE enabled AND recovery_email;
UPDATE public.whatsapp_alert_settings SET recovery_enabled_at = updated_at WHERE enabled AND recovery_email;
