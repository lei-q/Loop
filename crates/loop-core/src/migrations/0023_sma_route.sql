-- 保留原 job/skill 标识和统计；分发前另记实际执行器，重启时禁止把 SMA 当作 YAML 重放。
ALTER TABLE run ADD COLUMN sma_script TEXT;
