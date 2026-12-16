import { api } from "./api";

/**
 * Finish a Web Share Target hand-off: upload files the service worker stashed and save
 * shared links to Read later. Returns a message and the stream to show, or null.
 */
export async function completeShare(): Promise<{ message: string; stream: string } | null> {
  if (location.pathname !== "/share") return null;
  const p = new URLSearchParams(location.search);
  history.replaceState(null, "", "/");
  const messages: string[] = [];
  let stream = "folder:Saved";

  if (Number(p.get("files")) > 0 && "caches" in window) {
    const cache = await caches.open("rsslistener-share");
    const form = new FormData();
    const keys = (await cache.keys()).filter((k) => new URL(k.url).pathname.startsWith("/__share/"));
    for (const k of keys) {
      const res = await cache.match(k);
      if (!res) continue;
      const name = decodeURIComponent(res.headers.get("x-filename") ?? "shared-file");
      form.append("file", new File([await res.blob()], name, { type: res.headers.get("content-type") ?? "" }));
    }
    if (keys.length) {
      const r = await api<{ results: Array<{ filename: string; type: string; imported?: number }> }>("/api/uploads", { body: form });
      for (const k of keys) await cache.delete(k);
      messages.push(r.results.map((x) => (x.type === "opml" ? `Imported ${x.imported ?? 0} subscriptions` : `Added ${x.filename}`)).join(", "));
      stream = r.results.some((x) => x.type === "opml") ? "all" : "folder:Uploads";
    }
  }

  // Android often puts the link in "text" rather than "url".
  const url = p.get("url") || (p.get("text") ?? "").match(/https?:\/\/\S+/)?.[0];
  if (url) {
    await api("/api/save", { body: { url } });
    messages.push("Saved to Read later");
    stream = "folder:Saved";
  }
  if (!messages.length) return { message: "Nothing to save in that share.", stream: "all" };
  return { message: messages.join(". "), stream };
}
