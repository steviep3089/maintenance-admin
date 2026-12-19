const FOLDER_ID = /^[A-Za-z0-9_-]+$/;
const EMAIL = /^[^\s<>@"',;:\\]+@[^\s<>@"',;:\\]+\.[^\s<>@"',;:\\]+$/;

export function normalizeRecipientEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  return EMAIL.test(email) ? email : null;
}

export function driveFolderId(value) {
  const text = String(value || "").trim();
  if (FOLDER_ID.test(text)) return text;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "drive.google.com") return null;
  const match = url.pathname.match(/^\/drive\/(?:u\/\d+\/)?folders\/([A-Za-z0-9_-]+)\/?$/);
  if (match) return match[1];
  if (url.pathname === "/open") {
    const id = url.searchParams.get("id");
    return id && FOLDER_ID.test(id) ? id : null;
  }
  return null;
}
