-- Les workspaces sont desormais des namespaces Kubernetes (ws-<id de session>).
-- instance_id contient le nom du namespace ; Terraform et l'enrolement des
-- workers (mTLS) ne sont plus utilises.

BEGIN;

ALTER TABLE sessions
  DROP COLUMN IF EXISTS terraform_directory,
  DROP COLUMN IF EXISTS worker_enrollment_token_hash,
  DROP COLUMN IF EXISTS worker_enrollment_issued_at,
  DROP COLUMN IF EXISTS worker_enrollment_expires_at,
  DROP COLUMN IF EXISTS worker_enrollment_consumed_at,
  DROP COLUMN IF EXISTS worker_enrollment_csr_sha256,
  DROP COLUMN IF EXISTS worker_certificate_pem;

COMMIT;
