-- 一次性手机流程按实际提交类型继承本次对话的决定。已有任务沿用原审核方式。
ALTER TABLE run ADD COLUMN chat_grants TEXT NOT NULL DEFAULT '[]';
