-- A new account on the same platform must never inherit an old submission.
UPDATE browser_post AS p
SET platform = coalesce(p.platform, b.platform),
    handle = coalesce(p.handle, b.handle)
FROM browser_binding AS b
WHERE b.id = p.binding AND b.owner = p.owner
  AND (p.platform IS NULL OR p.handle IS NULL);
