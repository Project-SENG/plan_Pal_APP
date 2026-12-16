-- One line per table: name|row count|content hash. Includes keys, so relations are compared too.
SET timezone = 'UTC';
SET datestyle = 'ISO, YMD';
SET intervalstyle = 'postgres';
SET extra_float_digits = 1;
SELECT format(
  'SELECT %L, count(*), md5(coalesce(string_agg(t::text, E''\n'' ORDER BY t::text COLLATE "C"), '''')) FROM %I.%I t',
  schemaname || '.' || tablename, schemaname, tablename)
FROM pg_tables
WHERE schemaname = ANY (string_to_array(:'schemas', ','))
ORDER BY schemaname COLLATE "C", tablename COLLATE "C"
\gexec
