-- 用户ID改为varchar + 存储配置归属功能 - 数据库升级脚本
-- 请在现有数据库上执行以下 SQL

-- 1. Preserve existing identities, hashes, status and API tokens.
-- Historical versions used numeric IDs; converting in place preserves the
-- references held by image_images. Bootstrap a new admin with the startup-only
-- BOOTSTRAP_ADMIN_* environment variables, never a seeded SQL password.
ALTER TABLE `users`
  MODIFY COLUMN `id` varchar(32) NOT NULL COMMENT '用户ID，保留旧ID或 uid_xxxx',
  ADD COLUMN `role` varchar(20) NOT NULL DEFAULT 'user' COMMENT '角色: admin/user';
-- Existing administrators must be explicitly reviewed/promoted by the operator
-- using a parameterised admin tool or a reviewed SQL statement. No default
-- account is created and no existing password is replaced.

-- 2. 给 image_providers 表添加 is_public 和 owner_id 字段
ALTER TABLE `image_providers`
ADD COLUMN `is_public` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1=公共存储 0=私有存储' AFTER `is_backup`,
ADD COLUMN `owner_id` varchar(32) DEFAULT NULL COMMENT '所属用户ID，公共存储为NULL' AFTER `is_public`,
ADD INDEX `idx_owner_id` (`owner_id`),
ADD INDEX `idx_is_public` (`is_public`);

-- 3. 修改 image_images 表的 uploader_id 为 varchar
ALTER TABLE `image_images`
MODIFY COLUMN `uploader_id` varchar(32) DEFAULT NULL COMMENT '上传者 ID';

-- No default administrator credentials. See docs/security.md for secure bootstrap.
