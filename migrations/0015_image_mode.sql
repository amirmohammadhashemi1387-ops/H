-- Image mode: selecting an image model turns it on; plain text messages then
-- become image prompts until the user returns to chat models / main menu.
ALTER TABLE user_image_model_preferences ADD COLUMN image_mode INTEGER NOT NULL DEFAULT 0;
