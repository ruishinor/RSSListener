import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/api/server.js";
import type { App } from "../src/app.js";
import { csvCell, htmlToMarkdown, zip } from "../src/delivery/export.js";
import { LOREM, makeApp } from "./helpers.js";

describe("export helpers", () => {
  it("turns article HTML into readable Markdown", () => {
    const md = htmlToMarkdown(
      `<h2>Intro</h2><p>Some <strong>bold</strong> and <em>soft</em> text with a <a href="https://x.example/a b">link</a>.</p>
       <ul><li>One</li><li>Two<ul><li>Nested</li></ul></li></ul><ol start="3"><li>Three</li></ol>
       <blockquote><p>Quoted</p></blockquote><pre><code class="language-js">let a = 1 * 2;</code></pre>
       <img src="https://x.example/i.png" alt="pic"><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2|3</td></tr></table>
       <script>alert(1)</script><p>5 * 3 = 15_000</p>`,
    );
    expect(md).toContain("## Intro");
    expect(md).toContain("Some **bold** and *soft* text with a [link](https://x.example/a%20b).");
    expect(md).toMatch(/- One\n- Two\n {2}- Nested/);
    expect(md).toContain("3. Three");
    expect(md).toContain("> Quoted");
    expect(md).toContain("```js\nlet a = 1 * 2;\n```");
    expect(md).toContain("![pic](https://x.example/i.png)");
    expect(md).toContain("| A | B |\n| --- | --- |\n| 1 | 2\\|3 |");
    expect(md).not.toContain("alert");
    expect(md).toContain("5 \\* 3 = 15\\_000");
  });

  it("writes safe CSV cells", () => {
    expect(csvCell('say "hi", ok')).toBe('"say ""hi"", ok"');
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell(null)).toBe("");
  });

  it("writes ZIP files other tools can read", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsslistener-zip-"));
    const file = path.join(dir, "t.zip");
    fs.writeFileSync(file, zip([{ name: "a.txt", data: Buffer.from("hello ".repeat(100)) }, { name: "mappe/æøå.txt", data: Buffer.from("x") }]));
    const out = execFileSync("python3", ["-I", "-c", "import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print('|'.join(z.namelist()));print(z.read('a.txt').decode()[:11])", file]).toString();
    expect(out).toContain("a.txt|mappe/æøå.txt");
    expect(out).toContain("hello hello");
  });
});

describe("export API", () => {
  let app: App;
  let server: FastifyInstance;
  let cookie = "";
  const XRW = { "x-requested-with": "rsslistener" };
  const get = (url: string) => server.inject({ method: "GET", url, headers: { cookie } });
  beforeAll(async () => {
    app = makeApp();
    server = await buildServer(app);
    const r = await server.inject({ method: "POST", url: "/api/auth/register", payload: { email: "export@example.com", password: "correct horse" } });
    cookie = String(r.headers["set-cookie"]).split(";")[0];
    const push = await server.inject({ method: "POST", url: "/api/subscriptions/push", payload: { title: "Notes", folder: "Work" }, headers: { cookie, ...XRW } });
    await server.inject({
      method: "POST",
      url: new URL(push.json().pushUrl).pathname,
      payload: {
        items: [
          { id: "1", url: "https://notes.example/1", title: "Quarterly plan", content_html: `<p>${LOREM("plan", 30)}</p><h2>Budget</h2><p>Numbers here.</p>` },
          { id: "2", url: "https://notes.example/2", title: "=cmd|' /C calc'!A0", body: "<p>Short note.</p>" },
        ],
      },
    });
  });
  afterAll(async () => {
    await server.close();
    await app.stop();
  });

  it("exports a list as a web page, Markdown, spreadsheet or data", async () => {
    const html = await get("/api/export/items?stream=all&format=html&content=full&title=My%20export");
    expect(html.statusCode).toBe(200);
    expect(html.headers["content-disposition"]).toMatch(/attachment; filename="my-export-\d{4}-\d{2}-\d{2}\.html"/);
    expect(html.body).toContain("<h1>My export</h1>");
    expect(html.body).toContain("Quarterly plan");
    expect(html.body).toContain("Content-Security-Policy");
    expect(html.body).toContain("@media print");

    const md = await get("/api/export/items?format=md&content=full");
    expect(md.headers["content-type"]).toContain("text/markdown");
    expect(md.body).toContain("## [Quarterly plan](https://notes.example/1)");
    expect(md.body).toContain("## Budget");

    const csv = await get("/api/export/items?format=csv&content=titles");
    expect(csv.body.charCodeAt(0)).toBe(0xfeff);
    expect(csv.body).toContain("Title,Link,Source,Folder");
    expect(csv.body).toContain("\n'=cmd|' /C calc'!A0,");

    const json = (await get("/api/export/items?format=json&content=summary&limit=1")).json();
    expect(json.count).toBe(1);
    expect(json.items[0]).toHaveProperty("summary");
    expect(json.items[0]).not.toHaveProperty("contentHtml");
  });

  it("exports one article with properties for notes apps", async () => {
    const id = app.items.list(app.users.byEmail("export@example.com")!.id, { query: "quarterly" }).items[0].id;
    const md = await get(`/api/export/items/${id}?format=md`);
    expect(md.body).toMatch(/^---\ntitle: "Quarterly plan"\nsource_url: "https:\/\/notes.example\/1"/);
    expect((await get(`/api/export/items/999999?format=md`)).statusCode).toBe(404);
  });

  it("exports subscriptions per folder and rules that can be imported again", async () => {
    const csv = await get("/api/export/subscriptions?format=csv&folder=Work");
    expect(csv.body).toContain("Notes,Work,From an app");
    const opml = await get("/api/export/subscriptions?format=opml&folder=Nope");
    expect(opml.body).not.toContain("xmlUrl");

    await server.inject({ method: "POST", url: "/api/rules", payload: { name: "Budget", query: "budget", kind: "filter", actions: [{ type: "tag", tag: "money" }, { type: "webhook", webhookId: 42 }] }, headers: { cookie, ...XRW } });
    const rules = (await get("/api/export/rules")).json();
    expect(rules.format).toBe("rsslistener-rules");
    expect(rules.rules[0].actions).toEqual([{ type: "tag", tag: "money" }, { type: "webhook" }]);

    const again = await server.inject({ method: "POST", url: "/api/import/rules", payload: rules, headers: { cookie, ...XRW } });
    expect(again.json()).toEqual({ imported: 0, skipped: [{ name: "Budget", reason: "you already have it" }] });
    rules.rules.push({ name: "Bad", query: "/[/", actions: [] }, { name: "New", query: "plan", kind: "monitor", scope: "public", actions: [{ type: "star" }] });
    const r = (await server.inject({ method: "POST", url: "/api/import/rules", payload: rules, headers: { cookie, ...XRW } })).json();
    expect(r.imported).toBe(1);
    expect(r.skipped.map((s: { name: string }) => s.name)).toEqual(["Budget", "Bad"]);
    expect((await server.inject({ method: "POST", url: "/api/import/rules", payload: { hello: 1 }, headers: { cookie, ...XRW } })).statusCode).toBe(400);
  });

  it("downloads everything as one ZIP file", async () => {
    const r = await get("/api/export/all");
    expect(r.headers["content-type"]).toBe("application/zip");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsslistener-zip-"));
    const file = path.join(dir, "all.zip");
    fs.writeFileSync(file, r.rawPayload);
    const names = execFileSync("python3", ["-I", "-c", "import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print('\\n'.join(z.namelist()))", file]).toString().trim().split("\n");
    expect(names[0]).toBe("README.txt");
    expect(names).toEqual(expect.arrayContaining(["kept-articles.html", "kept-articles.md", "kept-articles.csv", "subscriptions.opml", "subscriptions.csv", "rules.json", "account.json"]));
    expect(execFileSync("python3", ["-I", "-c", "import sys,zipfile;print(zipfile.ZipFile(sys.argv[1]).read('kept-articles.md').decode())", file]).toString()).toContain("Quarterly plan");
  });
});
