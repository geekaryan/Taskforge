-- Up Migration
CREATE TABLE jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    queue text NOT NULL DEFAULT 'default',
    payload jsonb NOT NULL,
    priority smallint NOT NULL DEFAULT 5 CHECK (priority BETWEEN 0 AND 9),
    status text NOT NULL CHECK (status IN('queued', 'delayed', 'active', 'completed', 'dead' )),
    attempts integer NOT NULL DEFAULT 0,
    max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
    run_at timestamptz NOT NULL DEFAULT now(),
    lease_token text,
    lease_expires_at timestamptz,
    idempotency_key text,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz
);

CREATE UNIQUE INDEX jobs_idempotency_key_idx ON jobs (queue, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE INDEX jobs_status_run_at_idx ON jobs (status, run_at);

-- Down Migration
DROP TABLE jobs;