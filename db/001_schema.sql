-- Files in this folder run once, in name order, when the Postgres volume is first created.
-- All money is integer minor units. All timestamps come from the database clock (now()),
-- never from a replica, so clock skew between replicas cannot change an outcome.

-- Immutable, numbered rule-set versions. The live version is the highest one.
CREATE TABLE rule_sets (
  version      integer     PRIMARY KEY CHECK (version > 0),
  rules        jsonb       NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now()
);

-- A priced cart: a promise to sell at this total until expires_at.
-- ctx is the customer context it was priced with (visit number, live claims) and engine the
-- search budgets. With version, cart, ctx and engine stored, a replay reprices it exactly.
CREATE TABLE quotes (
  id          uuid        PRIMARY KEY,
  version     integer     NOT NULL REFERENCES rule_sets (version),
  customer_id text,
  -- cart and result run to kilobytes each; lz4 compresses them for a fraction of default pglz's CPU
  -- (Postgres was the second-largest CPU user at 200 quotes/s).
  cart        jsonb       COMPRESSION lz4 NOT NULL,
  ctx         jsonb       NOT NULL,
  engine      jsonb       NOT NULL,
  result      jsonb       COMPRESSION lz4 NOT NULL,
  total       bigint      NOT NULL CHECK (total >= 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);

-- A redeemed quote. UNIQUE (quote_id) is what makes checkout idempotent.
-- repriced: the customer's state changed between quote and checkout (for example another branch
-- redeemed a once-per-30-days offer first), so result is the price at checkout, not quoted_total.
CREATE TABLE orders (
  id           uuid        PRIMARY KEY,
  quote_id     uuid        NOT NULL UNIQUE REFERENCES quotes (id),
  customer_id  text,
  version      integer     NOT NULL REFERENCES rule_sets (version),
  result       jsonb       NOT NULL,
  total        bigint      NOT NULL CHECK (total >= 0),
  quoted_total bigint      NOT NULL CHECK (quoted_total >= 0),
  repriced     boolean     NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_customer_month ON orders (customer_id, created_at);

-- One row per limited rule a customer used: enforces oncePerCustomerDays.
CREATE TABLE claims (
  customer_id text        NOT NULL,
  rule_id     text        NOT NULL,
  order_id    uuid        NOT NULL REFERENCES orders (id),
  claimed_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  PRIMARY KEY (customer_id, rule_id, order_id)
);
CREATE INDEX claims_live ON claims (customer_id, expires_at);

-- Returned lines. The primary key stops a line being refunded twice.
CREATE TABLE returns (
  order_id    uuid        NOT NULL REFERENCES orders (id),
  line        integer     NOT NULL,
  refund      bigint      NOT NULL CHECK (refund >= 0),
  returned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, line)
);
