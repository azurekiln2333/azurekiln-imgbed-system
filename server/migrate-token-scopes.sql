-- ====================================================
-- Existing installations: run once to add API token scopes.
-- Existing tokens retain upload/read/write; new API tokens default to upload.
-- Fresh installations use database.sql instead of applying this migration.
-- ====================================================
USE image_azurekiln_cn;

ALTER TABLE user_api_tokens
  ADD COLUMN scopes varchar(64) NOT NULL DEFAULT 'upload,read,write' COMMENT '逗号分隔: upload,read,write';
