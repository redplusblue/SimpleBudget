ALTER TABLE `categories` ADD `flow` text;--> statement-breakpoint
-- The default "Transfer" category always meant "moving my own money", but nothing treated it that way, so everything
-- filed there counted as spending. Give it (and a hand-made "Transfers") its meaning.
UPDATE `categories` SET `flow` = 'transfer' WHERE lower(trim(`name`)) IN ('transfer', 'transfers');--> statement-breakpoint
-- Existing installs get the new "Sent to people" bucket. A fresh database has no categories yet; seeding adds it there.
INSERT INTO `categories` (`name`, `group_name`, `color`, `icon`, `is_income`, `sort_order`, `is_archived`, `flow`)
SELECT 'Sent to people', NULL, '#F472B6', 'gift', 0, `next`, 0, 'sent'
FROM (SELECT coalesce(max(`sort_order`), -1) + 1 AS `next`, count(*) AS `n` FROM `categories`)
WHERE `n` > 0 AND NOT EXISTS (SELECT 1 FROM `categories` WHERE lower(trim(`name`)) = 'sent to people');
