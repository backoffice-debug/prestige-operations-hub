// Serves a dashboard page at /view/<tab>. Anyone with the link can view it (same as Operational Excellence).
// The stored data is written into the page when it is served. Nothing here checks sign-in.
import { getStore } from "@netlify/blobs";
import views from "./views-bundle.mjs";
import tabsLib from "../../lib/tabs.js";

export const config = { path: "/view/*" };
const { byId } = tabsLib;

const safe = (v) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
const page = (title, msg) =>
  new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;padding:40px;color:#222"><h2>${title}</h2><p>${msg}</p></body></html>`,
    { status: 404, headers: { "content-type": "text/html; charset=utf-8" } });

export default async (req) => {
  const id = new URL(req.url).pathname.replace(/^\/view\//, "").replace(/\/$/, "");
  if (!byId[id] || !views[id]) return page("Not found", "This dashboard does not exist.");
  const s = getStore({ name: "operational-hub", consistency: "strong" });
  const data = await s.get("data/" + id, { type: "json" });
  if (!data) return page(byId[id].label, "No data has been uploaded for this dashboard yet.");
  const meta = (await s.get("meta/" + id, { type: "json" })) || null;
  // Only the public fields go to the page (never who uploaded it or file names).
  const pageMeta = meta ? { version: meta.version, updatedAt: meta.updatedAt, updatedText: meta.updatedAt ? new Date(meta.updatedAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: process.env.DISPLAY_TZ || "America/Los_Angeles" }) : "" } : null;
  let html = views[id].replace("/*@@META@@*/null", safe(pageMeta)).replace("/*@@DATA@@*/", safe(data));
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-robots-tag": "noindex, nofollow", "referrer-policy": "no-referrer" },
  });
};
