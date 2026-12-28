import test from "node:test";
import assert from "node:assert/strict";
import {
  attachmentKindForMime,
  decodeTextFile,
  evaluateAttachment,
  isPlainTextFile,
  openAiAttachmentPart,
  anthropicAttachmentPart
} from "../src/attachments.ts";
import { buildChatQueuePayload, isValidChatQueuePayload, messageHasMedia } from "../src/chat-queue.ts";

test("document is rejected for a model without file capability", () => {
  const decision = evaluateAttachment({
    kind: "file", mimeType: "application/pdf", fileName: "a.pdf",
    provider: "custom", inputModalities: ["text", "image"], declaredSize: 1000
  });
  assert.equal(decision.ok, false);
  assert.match(decision.errorFa, /پشتیبانی نمی‌کند/);
});

test("video for a capable model uses the video_url content part", () => {
  const decision = evaluateAttachment({
    kind: "video", mimeType: "video/mp4", fileName: "clip.mp4",
    provider: "gemini", inputModalities: ["text", "image", "video", "audio"], declaredSize: 5000
  });
  assert.equal(decision.ok, true);
  const part = openAiAttachmentPart({ kind: "video", mimeType: "video/mp4", dataBase64: "AAAA" });
  assert.equal(part.type, "video_url");
  assert.equal(part.video_url.url, "data:video/mp4;base64,AAAA");
});

test("audio and file parts use input_audio and file/file_data", () => {
  const audio = openAiAttachmentPart({ kind: "audio", mimeType: "audio/ogg", dataBase64: "BBBB" });
  assert.equal(audio.type, "input_audio");
  assert.equal(audio.input_audio.format, "ogg");
  const file = openAiAttachmentPart({
    kind: "file", mimeType: "application/pdf", dataBase64: "CCCC", fileName: "a.pdf"
  });
  assert.equal(file.type, "file");
  assert.equal(file.file.filename, "a.pdf");
  assert.match(file.file.file_data, /^data:application\/pdf;base64,/);
  const doc = anthropicAttachmentPart({ kind: "file", mimeType: "application/pdf", dataBase64: "CCCC" });
  assert.equal(doc.type, "document");
});

test("plain-text file is allowed even for a text-only model and decodes as text", () => {
  assert.equal(isPlainTextFile("text/plain", "notes.txt"), true);
  assert.equal(isPlainTextFile("application/octet-stream", "main.py"), true);
  const decision = evaluateAttachment({
    kind: "file", mimeType: "text/plain", fileName: "notes.txt",
    provider: "cloudflare", inputModalities: ["text"], declaredSize: 100
  });
  assert.equal(decision.ok, true);
  const { text, truncated } = decodeTextFile(Buffer.from("سلام دنیا\nline2", "utf8").toString("base64"));
  assert.match(text, /سلام دنیا/);
  assert.equal(truncated, false);
  const big = decodeTextFile(Buffer.from("x".repeat(70000), "utf8").toString("base64"));
  assert.equal(big.truncated, true);
  assert.equal(big.text.length, 60000);
});

test("oversize attachment gets a clear size message", () => {
  const decision = evaluateAttachment({
    kind: "video", mimeType: "video/mp4", provider: "gemini",
    inputModalities: ["text", "video"], declaredSize: 30 * 1024 * 1024
  });
  assert.equal(decision.ok, false);
  assert.match(decision.errorFa, /مگابایت/);
});

test("provider without a format for the kind is refused explicitly", () => {
  const decision = evaluateAttachment({
    kind: "video", mimeType: "video/mp4", provider: "cloudflare",
    inputModalities: ["text", "video"], declaredSize: 100
  });
  assert.equal(decision.ok, false);
  assert.match(decision.errorFa, /پروایدر/);
});

test("kind classification by mime and extension", () => {
  assert.equal(attachmentKindForMime("video/mp4"), "video");
  assert.equal(attachmentKindForMime("audio/ogg"), "audio");
  assert.equal(attachmentKindForMime("application/octet-stream", "x.mkv"), "video");
  assert.equal(attachmentKindForMime("application/zip", "x.zip"), "file");
});

test("queue payload carries video/voice/audio/video_note/animation metadata only", () => {
  for (const key of ["video", "voice", "audio", "video_note", "animation"]) {
    const update = {
      update_id: 9601,
      message: {
        message_id: 5,
        from: { id: 777 },
        chat: { id: 777, type: "private" },
        caption: "این چیه؟",
        [key]: { file_id: "fid-" + key, mime_type: "video/mp4", file_size: 123, extra: "drop" }
      }
    };
    assert.equal(messageHasMedia(update.message), true);
    const payload = buildChatQueuePayload(update, 1_700_000_000_000);
    assert.ok(payload, key);
    assert.equal(payload.message[key].file_id, "fid-" + key);
    assert.equal(payload.message[key].extra, undefined);
    assert.equal(isValidChatQueuePayload(payload), true);
  }
});
