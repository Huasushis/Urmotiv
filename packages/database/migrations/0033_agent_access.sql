CREATE TABLE agent_tokens (
 id uuid PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id),
 digest text NOT NULL UNIQUE, expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
);
--> statement-breakpoint
CREATE INDEX agent_tokens_user_idx ON agent_tokens(user_id);
--> statement-breakpoint
CREATE TABLE agent_preferences (
 user_id bigint PRIMARY KEY REFERENCES users(id), notes text NOT NULL DEFAULT '',
 auto_review boolean NOT NULL DEFAULT false
);
--> statement-breakpoint
CREATE TABLE agent_review_feedback (
 id uuid PRIMARY KEY, user_id bigint NOT NULL REFERENCES users(id),
 problem_id bigint NOT NULL REFERENCES problems(id), round integer NOT NULL,
 revision integer NOT NULL, proposal jsonb NOT NULL, final_review jsonb,
 feedback text NOT NULL DEFAULT '', matched boolean,
 created_at timestamptz NOT NULL DEFAULT now(), confirmed_at timestamptz,
 UNIQUE(user_id,problem_id,round)
);
--> statement-breakpoint
CREATE INDEX agent_feedback_owner_idx ON agent_review_feedback(user_id,created_at DESC);
