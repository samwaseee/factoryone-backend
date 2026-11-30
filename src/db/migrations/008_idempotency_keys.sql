CREATE TABLE idempotency_keys (
  user_id INT NOT NULL REFERENCES users(id),
  request_id UUID NOT NULL,
  request_hash TEXT NOT NULL,
  response JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, request_id)
);
