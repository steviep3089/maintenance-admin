import test from "node:test";
import assert from "node:assert/strict";
import { driveFolderId, normalizeRecipientEmail } from "../src/regionalRoutingHelpers.js";

test("validates and normalizes recipient emails", () => {
  assert.equal(normalizeRecipientEmail(" Shared@Example.test "), "shared@example.test");
  assert.equal(normalizeRecipientEmail("bad@example.test\nBcc: other@example.test"), null);
  assert.equal(normalizeRecipientEmail("missing-domain"), null);
});

test("accepts Drive folder IDs and trusted Google Drive folder URLs only", () => {
  assert.equal(driveFolderId("folder_123-abc"), "folder_123-abc");
  assert.equal(driveFolderId("https://drive.google.com/drive/folders/folder_123-abc?usp=sharing"), "folder_123-abc");
  assert.equal(driveFolderId("https://drive.google.com/drive/u/0/folders/folder_123-abc"), "folder_123-abc");
  assert.equal(driveFolderId("https://drive.google.com/open?id=folder_123-abc"), "folder_123-abc");
  assert.equal(driveFolderId("https://drive.google.com.evil.example/drive/folders/123"), null);
  assert.equal(driveFolderId("http://drive.google.com/drive/folders/123"), null);
  assert.equal(driveFolderId("https://drive.google.com/file/d/123/view"), null);
});
