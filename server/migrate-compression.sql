-- 图片压缩与动态照片功能 - 数据库升级脚本
-- 在已有数据库上执行一次；旧图片仍使用原 display 对象，不回填衍生文件。

USE image_azurekiln_cn;

CREATE TABLE IF NOT EXISTS `image_settings` (
  `setting_key`   varchar(64)  NOT NULL,
  `setting_value` text         NOT NULL COMMENT 'JSON',
  `updated_by`    varchar(32)  DEFAULT NULL,
  `updated_at`    timestamp    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='全局设置表';

CREATE TABLE IF NOT EXISTS `image_variants` (
  `id`          int(11) unsigned NOT NULL AUTO_INCREMENT,
  `image_key`   varchar(255) NOT NULL COMMENT '关联 image_images.image_key',
  `variant`     varchar(16)  NOT NULL COMMENT 'thumb|archive|live',
  `object_name` varchar(255) NOT NULL COMMENT '如 abc.thumb.webp',
  `upload_path` varchar(512) NOT NULL,
  `mime_type`   varchar(50)  DEFAULT NULL,
  `file_size`   bigint(20)   DEFAULT NULL,
  `width`       int(11) unsigned DEFAULT NULL,
  `height`      int(11) unsigned DEFAULT NULL,
  `created_at`  timestamp    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_image_variant` (`image_key`, `variant`),
  KEY `idx_image_key` (`image_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='图片衍生文件表';

ALTER TABLE image_images
  ADD COLUMN `original_size` bigint(20) DEFAULT NULL COMMENT '压缩前大小（字节）',
  ADD COLUMN `is_live` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1=来源是动态照片',
  ADD COLUMN `process_mode` varchar(16) DEFAULT NULL COMMENT 'client|server|none',
  ADD COLUMN `width` int(11) unsigned DEFAULT NULL,
  ADD COLUMN `height` int(11) unsigned DEFAULT NULL;
