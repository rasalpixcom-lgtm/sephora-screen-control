CREATE TABLE public.content_media (
  id text PRIMARY KEY,
  client_id text NOT NULL DEFAULT public.pixcom_workspace() REFERENCES public.clients(id) ON DELETE RESTRICT,
  uploaded_by text NOT NULL,
  upload_key text NOT NULL,
  name text NOT NULL,
  size bigint NOT NULL CHECK (size BETWEEN 1 AND 9007199254740991),
  received_bytes bigint NOT NULL DEFAULT 0 CHECK (received_bytes BETWEEN 0 AND size),
  status text NOT NULL DEFAULT 'uploading',
  width integer,
  height integer,
  error text,
  storage_released boolean NOT NULL DEFAULT false CHECK (NOT storage_released OR status = 'rejected'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT content_media_scope_key UNIQUE (client_id, id),
  CONSTRAINT content_media_upload_key UNIQUE (client_id, uploaded_by, upload_key),
  CONSTRAINT content_media_status_check CHECK (
    (status = 'uploading' AND received_bytes < size AND width IS NULL AND height IS NULL AND error IS NULL)
    OR (status = 'ready' AND received_bytes = size AND width IS NOT NULL AND height IS NOT NULL AND width > 0 AND height > 0 AND error IS NULL)
    OR (status = 'rejected' AND width IS NULL AND height IS NULL AND error IS NOT NULL)
  )
);

CREATE INDEX content_media_ready_idx ON public.content_media (client_id, created_at DESC, id DESC) WHERE status = 'ready';
CREATE INDEX content_media_owner_idx ON public.content_media (client_id, uploaded_by, created_at DESC, id DESC) WHERE status <> 'ready';
ALTER TABLE public.content_media ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_media FORCE ROW LEVEL SECURITY;
CREATE POLICY client_workspace ON public.content_media
  USING (client_id = public.pixcom_workspace()) WITH CHECK (client_id = public.pixcom_workspace());
