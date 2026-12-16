-- Keep the repair owner outside the fields accepted by earlier builds.
ALTER TABLE public.screen_ppm_inspections ADD COLUMN repair_owner text;

UPDATE public.screen_ppm_inspections
SET repair_owner = NULLIF(fields->>'repairOwner', ''), fields = fields - 'repairOwner'
WHERE fields ? 'repairOwner';
