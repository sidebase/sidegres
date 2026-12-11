SELECT 'anchor-monday' AS id, 'anchor date is a Monday' AS title, extract(isodow FROM value::date) = 1 AS ok
FROM demo.meta WHERE key = 'anchor_date'
UNION ALL
SELECT 'items', 'three items exist', count(*) = 3 FROM demo.item
ORDER BY id;
