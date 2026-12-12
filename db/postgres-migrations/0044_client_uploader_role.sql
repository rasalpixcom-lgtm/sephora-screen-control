ALTER TABLE public.auth_user
  DROP CONSTRAINT auth_user_supported_roles,
  DROP CONSTRAINT auth_user_staff_client_ids_check,
  ADD CONSTRAINT auth_user_supported_roles
    CHECK (role IN ('admin', 'controller', 'client_uploader') OR (role = 'wall' AND disabled = true)),
  ADD CONSTRAINT auth_user_staff_client_ids_check
    CHECK (controller_client_ids IS NULL OR (
      role IN ('admin', 'controller', 'client_uploader')
      AND cardinality(controller_client_ids) <= 500
      AND array_position(controller_client_ids, NULL) IS NULL
    )),
  ADD CONSTRAINT auth_user_client_uploader_assignment_check
    CHECK (role <> 'client_uploader' OR (
      controller_client_ids IS NOT NULL AND cardinality(controller_client_ids) > 0
    ));
