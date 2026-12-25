import { handleUploadPresigned } from "@vercel/blob/client";
import { issueSignedToken } from "@vercel/blob";

// v267: a short-lived upload address for one PDF on its way to the From App Drive folder (api/drive-out.js then has the
// Drive helper copy it into Drive). team/out/<job>/<stamp>-<name>.pdf
export async function POST(request) {
  try {
    const body = await request.json();
    const json = await handleUploadPresigned({
      body,
      request,
      getSignedToken: async pathname => {
        if (!/^team\/out\/[\w-]{1,80}\/[\w.-]{1,160}\.pdf$/.test(pathname)) throw new Error("Only AJ Takeoff PDFs for the From App folder");
        const r = { allowedContentTypes: ["application/pdf"], maximumSizeInBytes: 300 * 1024 * 1024 };
        const token = await issueSignedToken({ pathname, operations: ["put"], validUntil: Date.now() + 60 * 60 * 1000, ...r });
        return { token, urlOptions: { ...r, addRandomSuffix: true } };
      }
    });
    return Response.json(json);
  } catch (e) {
    return Response.json({ error: e.message }, { status: 400 });
  }
}
