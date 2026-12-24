CREATE TABLE research_analysis (
  account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  summary TEXT NOT NULL,
  review_id TEXT,
  batch TEXT NOT NULL
);
CREATE INDEX research_analysis_by_account ON research_analysis(account_id,at DESC);
