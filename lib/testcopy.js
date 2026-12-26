// The test app (v268, Jonathan 2026-12-25: "we need to have the test app so it has everything the main app has so i can
// actually test it before it goes live"). Test links (Vercel "preview" builds) use their own jobs store,
// "aj-takeoff-TEST-only", and their own sign-in key. api/test-copy.js copies the live app's people, settings, jobs and
// sheets into it, one way only: the live store is only ever listed and read.
export const REAL_STORE = "RxlaSvRIHU4WVzaz"; // aj-commercial-takeoff-blob: the real jobs
export const TEST_STORE = "GQlSnHCu4AG3c2ZE"; // aj-takeoff-TEST-only
const store = () => String(process.env.BLOB_STORE_ID || "");
export const isLiveStore = () => store().includes(REAL_STORE);
export const isTestStore = () => store().includes(TEST_STORE);
// true on any build that isn't the live app (test links). Costly outside services stay off there.
export const isTestApp = () => !isLiveStore() && (isTestStore() || (!!process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "production"));
// A test link must never run against the real jobs or without its own sign-in key (2026-11-24, PR #33).
export function testCopyProblem() {
  const env = process.env.VERCEL_ENV;
  if (!env || env === "production") return "";
  if (isLiveStore()) return "This test copy is hooked to the REAL jobs, so it is switched off. Ask Claude to fix the test copy settings.";
  if (!store().trim()) return "This test copy has no test jobs store yet. Ask Claude to finish setting up the test copy.";
  if (!String(process.env.SESSION_SECRET || "").trim()) return "This test copy has no sign-in key yet. Ask Claude to finish setting up the test copy.";
  return "";
}
// Things that stay with each app and are never copied: the Drive helper's address and key, Bid inbox claims,
// watched Drive folders and Drive job folder links (so the test app can't reach the real Drive helper), and the copy's own notes.
export const NOT_COPIED = [/^team\/admin\/drive-/, /^team\/watch\//, /^team\/inbox\//, /^team\/toapp\//, /^team\/testcopy\//];
export const notCopied = p => NOT_COPIED.some(r => r.test(p));
// the public web address of a store's files
export const hostOf = id => String(id).replace(/^store_/, "").toLowerCase() + ".public.blob.vercel-storage.com";
