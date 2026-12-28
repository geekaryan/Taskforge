INSERT INTO jobs (queue, payload, status, run_at)
SELECT 'bench', '{}'::jsonb,
        CASE WHEN g % 20 = 0 THEN 'delayed' ELSE 'completed' END,
        now() + (random()- 0.05 ) * interval '1 day'
FROM generate_series(1, 100000) AS g;

ANALYZE jobs;

EXPLAIN ANALYZE
SELECT id FROM jobs
WHERE status = 'delayed' AND run_at <= now()
ORDER BY run_at LIMIT 100;

DELETE FROM jobs WHERE queue = 'bench';