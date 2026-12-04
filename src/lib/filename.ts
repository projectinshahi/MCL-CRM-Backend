// Names of downloaded files: `<name>_<YYYY-MM-DD>_<HH-mm-ss>.<ext>` in India time (the CRM's time everywhere), where the
// time is when the file came to be: an attachment's upload, an import's upload, or a report's generation — never the
// moment it is downloaded (unless that is when it was generated). Used by every download the API sends.

const IST = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

/** "2026-12-04_10-55-30": `at` in India time. */
export function fileStamp(at: Date) {
  const p = Object.fromEntries(IST.formatToParts(at).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}_${p.hour}-${p.minute}-${p.second}`;
}

/**
 * `name` with the time before its extension: "Rate card.pdf" → "Rate card_2026-12-04_10-55-30.pdf". Characters
 * Windows forbids in file names become "_"; a name with no extension gets the time at the end.
 */
export function stampedName(name: string, at: Date) {
  const clean = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/^[\s.]+|[\s.]+$/g, "") || "download";
  const dot = clean.lastIndexOf(".");
  const [base, ext] = dot > 0 ? [clean.slice(0, dot), clean.slice(dot)] : [clean, ""];
  return `${base.slice(0, 150)}_${fileStamp(at)}${ext}`;
}

/** The Content-Disposition of a download named `name`: a plain-ASCII name, and the exact one for browsers (RFC 6266). */
export function attachmentHeader(name: string) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
