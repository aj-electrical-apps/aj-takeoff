import { handleUploadPresigned } from "@vercel/blob/client";
import { issueSignedToken } from "@vercel/blob";
import { whoIs } from "../lib/session.js";
import { jobOk } from "../lib/team-store.js";

// v246: hands the app a short-lived upload address for one job document (scope letter, addendum, spec...) or the words
// read out of it (see api/docs.js). Only for people who can open that job (middleware.js also checks who can add).
export async function POST(request) {
  try {
    const body = await request.json(), who = await whoIs(request);
    const json = await handleUploadPresigned({
      body,
      request,
      getSignedToken: async pathname => {
        const m = /^team\/docs\/([\w-]{1,80})\/(f-[\w-]{1,80}\.(pdf|png|jpe?g|gif|webp|heic|tiff?|docx?|xlsx?|csv|txt|rtf|eml|msg|zip)|t-[\w-]{1,80}\.json)$/i.exec(pathname);
        if (!m) throw new Error("Only AJ Takeoff job documents");
        if (!await jobOk(who, m[1], { shared: true })) throw new Error("Not your job");
        const r = { maximumSizeInBytes: 300 * 1024 * 1024 };
        const token = await issueSignedToken({ pathname, operations: ["put"], validUntil: Date.now() + 60 * 60 * 1000, ...r });
        return { token, urlOptions: { ...r, addRandomSuffix: true } };
      }
    });
    return Response.json(json);
  } catch (e) {
    return Response.json({ error: e.message }, { status: 400 });
  }
}
