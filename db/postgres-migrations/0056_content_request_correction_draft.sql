-- Keep provisional corrections apart from the submitted request and its linked CMS results.
ALTER TABLE public.content_requests ADD COLUMN correction_draft jsonb;

ALTER TABLE public.content_requests ADD CONSTRAINT content_requests_correction_draft_check
  CHECK (correction_draft IS NULL OR (
    jsonb_typeof(correction_draft) = 'object' AND
    jsonb_typeof(correction_draft->'targets') IS NOT DISTINCT FROM 'array'
  ));
