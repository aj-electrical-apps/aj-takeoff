import { handleUploadPresigned } from "@vercel/blob/client";
import { issueSignedToken } from "@vercel/blob";

// v236: hands the app a short-lived upload address for one saved proposal / change order PDF (see api/props.js).
// Its own door (not team-upload) because project managers can make proposals without "Change the estimate".
export async function POST(request) {
  try {
    const body = await request.json();
    const json = await handleUploadPresigned({
      body,
      request,
      getSignedToken: async pathname => {
        if (!/^team\/props\/[\w-]{1,80}\/p-[\w-]{1,80}\.pdf$/.test(pathname)) throw new Error("Only AJ Takeoff proposal PDFs");
        const r = { allowedContentTypes: ["application/pdf"], maximumSizeInBytes: 150 * 1024 * 1024 };
        const token = await issueSignedToken({ pathname, operations: ["put"], validUntil: Date.now() + 60 * 60 * 1000, ...r });
        return { token, urlOptions: { ...r, addRandomSuffix: true } };
      }
    });
    return Response.json(json);
  } catch (e) {
    return Response.json({ error: e.message }, { status: 400 });
  }
}
