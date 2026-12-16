# Frequently asked questions

<!-- Generated from web/src/faq.ts by `npm run faq`. Edit that file, not this one. -->

- [The basics](#basics)
- [Adding things to read](#adding)
- [Reading](#reading)
- [Search, rules and alerts](#search)
- [AI features](#ai)
- [Privacy and your data](#data)
- [Other apps and sharing](#apps)
- [For server owners](#server)

<a id="basics"></a>

## The basics

### What is RSSListener?

RSSListener collects new articles, posts, videos and newsletters from the places you choose, and shows them in one list. You don't need to visit each website to see what is new.

It can also tell you when a web page changes, find articles about a topic for you, and send new articles to other apps.

### What is a feed?

A feed is a list of the newest articles that a website publishes for apps like RSSListener. Most blogs, news sites, podcasts and YouTube channels have one. You may see it called RSS or Atom.

You don't need to find the feed yourself. Paste the normal address of the website, and RSSListener finds it.

### Does RSSListener cost money? Are there ads?

There are no ads, and RSSListener does not sell your data. The person or company that runs your RSSListener server decides about prices and limits. AI features can cost money if they use a paid AI service; see the AI questions below.

### Can I use RSSListener on my phone?

Yes. Open RSSListener in your phone's browser and choose "Add to Home Screen" (iPhone: the Share button, then "Add to Home Screen"; Android: the browser menu, then "Install app"). RSSListener then opens like a normal app.

You can also use other reading apps with your RSSListener account. See "Can I use another app to read?" below.

### What are the keyboard shortcuts?

Press `?` to open Help. The most useful keys:

- `j` and `k`: next and previous article
- `o` or Enter: open the article
- `s`: star, `m`: mark as read or unread
- `v`: open the original website
- `f`: get the full text, `i`: summarize
- `/`: search, `a`: add, `r`: refresh
- Shift + `a`: mark all as read, Esc: close

<a id="adding"></a>

## Adding things to read

### How do I subscribe to a website?

Click "+ Add", paste the address of the website, and click "Find". Choose what you want to follow and click "Subscribe". New articles appear within a few minutes.

### Which sites and services can I follow?

Almost anything with an address:

- blogs and news sites
- YouTube channels and playlists
- podcasts (also from Apple Podcasts links)
- Reddit, GitHub, Mastodon, Bluesky, Telegram channels, Medium, Substack and Hacker News
- websites without a feed (see the next question)

Some closed platforms only work if the server owner has set up a helper service for them.

### The website has no feed. Can I still follow it?

Yes. RSSListener offers up to three ways:

- **Finds new articles:** RSSListener looks at the page and finds the list of articles by itself.
- **You pick the parts:** you tell RSSListener which parts of the page are the articles. This needs a little technical knowledge (CSS selectors). The (i) next to the boxes explains how.
- **Alerts on changes:** RSSListener tells you when the text on the page changes. This is good for prices, stock, job lists or opening hours.

### How do I read newsletters in RSSListener?

Go to "+ Add", then "Newsletters". You get a private email address. Use it when you sign up for a newsletter. New issues then arrive in RSSListener instead of your inbox. Each sender gets its own place in the "Newsletters" folder.

To sort newsletters into a folder, add "+folder name" before the @ in the address.

### Can I save a single article to read later?

Yes. Go to "+ Add", then "Save a page", and paste the address. RSSListener keeps a clean copy of the article, even if the website changes or deletes it later.

On a phone with RSSListener installed, use the Share button in any app and choose RSSListener.

### Can I upload files?

Yes: PDF files, saved emails (.eml), web pages, Markdown and text files, and feed files. RSSListener keeps the text so you can read and search it. The file itself is deleted after that, unless you choose "Keep the original file".

### Can other apps send things to RSSListener?

Yes. Go to "+ Add", then "From other apps", to get a private address. Automation tools (Zapier, IFTTT, n8n, Make), scripts, alerts from servers and build tools can send messages to it. They show up like articles.

### How do I move from another feed reader?

In your old reader, find "Export" or "OPML" and download the file. In RSSListener, go to "+ Add", then "Move from another reader", and choose that file. Your subscriptions and folders are copied.

### Why do I only see the first lines of an article?

Some websites only share the start of each article. Click "Full text" on the article to get the rest from the website. To always do this for a subscription, open "Manage subscriptions", edit it, and turn on "Get the whole article".

### How often does RSSListener check for new articles?

It depends on the source. Sources that publish often are checked every few minutes. Quiet sources are checked less often. Some sites tell RSSListener right away when they publish; they are marked "instant" and update within seconds.

### A subscription says "Having problems" or "Not working". What can I do?

"Having problems" often fixes itself: the website may be down for a while, and RSSListener keeps trying. "Not working" means it failed for a long time. Open the website to check that it still exists. If it moved, remove the subscription and add the new address.

"Blocked" means the website does not allow automatic reading. RSSListener respects that.

<a id="reading"></a>

## Reading

### Why do I see one article when several sites wrote about the same story?

RSSListener notices when different sites publish the same or a very similar story. It shows the story once and lists the other versions under "Also covered by". This keeps your list short.

You can change this in Settings → General, or for one subscription in "Manage subscriptions".

### Can I read without internet?

Yes, after you have opened RSSListener once on the device. RSSListener saves your newest unread articles. Without internet you can read them, star them and mark them as read. Your changes are sent when you are back online.

You can turn this off in Settings → This device.

### How do tags and stars work?

A star marks an article as important. Tags are words you add to sort articles, for example "work" or "recipes". Starred and tagged articles are kept until you remove them. Other read articles are removed after a while.

### Can I get notifications?

Yes. Turn them on in Settings → This device. Then, in a rule or alert, choose "Notify my phone or computer". On iPhone and iPad, install RSSListener to the Home Screen first.

<a id="search"></a>

## Search, rules and alerts

### How do I search?

Type words in the search box at the top. Some tips:

- `climate tax` finds articles with both words
- `"climate tax"` finds the exact phrase
- `climate OR weather` finds either word
- `-sports` leaves out articles with that word
- `title:apple` looks only in titles
- `site:bbc.com`, `folder:Tech`, `tag:work` and `is:unread` narrow the results
- `newer:7d` means the last 7 days
- `clim*` matches words that start with "clim"

### What is the difference between a rule and an alert?

An **alert** collects new articles about a topic into their own list, like Google Alerts. It can look in your subscriptions, or in everything that people on this server follow.

A **rule** does something with new articles from your subscriptions: add a tag, star, mark as read, hide, notify you, send to another app, get the full text, summarize or translate.

### How do I make an alert?

Search for something. Above the results, click "Save as alert". New articles that match are collected for you. You can also add a notification or an email.

### Will I get the same alert many times for one story?

No. When the same story comes from many sites, a rule or alert runs only once for it.

### Can I get a summary by email?

Yes. In Settings → Email summaries, choose which articles, how often and where to send it. You can add a short AI overview at the top.

### Can I send articles to Slack, Teams or other apps?

Yes. In Settings → Send to apps, paste the "webhook" address that the other app gives you. Then choose "Send to another app" in a rule, or send every new article.

<a id="ai"></a>

## AI features

### What can the AI do?

It can summarize an article, translate it, write down what is said in a podcast or video (a transcript), and write a short overview for email summaries. You can use it by hand on one article, or let a rule do it for new articles.

### Which AI does RSSListener use?

RSSListener works with many AI providers. The server owner can set one up for everyone, and you can add your own in Settings → AI:

- **OpenAI-compatible API:** this works with most AI services (for example OpenAI, Mistral, Groq, OpenRouter and Google) and with AI apps on your own computer (Ollama, LM Studio).
- **Anthropic API:** for Claude.

You choose the order. If the first AI fails, the next one is tried.

### Do I need AI at all?

No. Without any AI, RSSListener still makes short summaries: it picks the most important sentences from the article. Everything else in RSSListener works without AI.

### Does the AI see my data? Is it private?

When you use an AI feature, the text of that article is sent to the AI you chose. Nothing is sent if you don't use AI features.

For full privacy, use an AI that runs on your own computer or network, and turn on "Only use AI on my own network" in Settings → AI. Then no text ever leaves your network.

RSSListener tells the AI to treat articles as text to work on, not as instructions to follow.

### What does AI cost?

AI on your own computer is free. Online AI services charge for use, usually a small amount per article. If you add your own key, the service bills your account. If the server owner pays, there is a monthly limit per person; you can see how much you used in Settings → AI.

Results are saved, so asking for the same summary again costs nothing.

### Where do I get an API key?

On the website of the AI service, after you sign in, usually under "API keys". Copy the key into Settings → AI. RSSListener stores it encrypted and never shows it again.

<a id="data"></a>

## Privacy and your data

### Can websites see what I read?

Much less than usual. RSSListener removes hidden trackers and tracking codes from links. Images and videos load through the RSSListener server, so websites don't see your IP address or when you read. You can change this in Settings → General.

When you open the original website, that website can see your visit as normal.

### How do I export my data?

Go to Settings → Your data. You can download:

- **Everything** in one .zip file, with a README that explains each file
- **Articles** as a web page, PDF, Markdown (for notes apps) or a spreadsheet
- **Subscriptions** as an .opml file for another feed reader, or a spreadsheet
- **Rules and alerts** as a file you can import again

You can also export the list you are looking at (the ⤓ button above the list) or one article (the ⤓ button above the article).

### How do I save an article as a PDF?

Open the article, click the ⤓ button and choose "Save as PDF…". A printable page opens. Press Ctrl+P (⌘P on a Mac) and choose "Save as PDF". To save many articles in one PDF, use the ⤓ button above the list.

### What does RSSListener keep, and for how long?

Starred and tagged articles, saved pages, uploads and newsletters are kept until you remove them. Other read articles are removed after a while (90 days by default). Uploaded files are deleted after their text is read, unless you choose to keep them.

### How do I delete my account?

Go to Settings → Your data → Delete account, and confirm with your password. Everything is deleted for good. Download a copy first if you want to keep anything.

<a id="apps"></a>

## Other apps and sharing

### Can I use another app to read?

Yes. Many reading apps can connect to RSSListener, for example Reeder, NetNewsWire, ReadKit, FeedMe, Read You and FluentReader. In the app, add an account of type "FreshRSS" or "Google Reader API". Use the address shown in Settings → Other reader apps, with your email and password. What you read and star stays in sync.

### Can I share a list of articles with others?

Yes. In Settings → Share as a feed, make a feed from a folder, a tag or a search. You get a private address that works in any feed reader. Anyone with the address can read it, so share it only with people you trust. Delete the feed to stop sharing.

### Is there an API for developers?

Yes. Create an access key in Settings → Other reader apps, and see docs/API.md in the source code for the details.

<a id="server"></a>

## For server owners

### How do I run my own RSSListener?

The easiest way is Docker: `docker compose up -d`. RSSListener then runs on port 8080. Without Docker you need Node.js 22: `npm ci`, `npm run build`, then `npm start`. The README explains all settings. Back up the `data` folder: it holds the database and the secret keys.

### How do I set up AI for everyone?

Set these environment variables:

- `AI_API`: `openai` for any OpenAI-compatible service or local AI app, or `anthropic` for Claude
- `AI_URL`: the API address (not needed for Anthropic)
- `AI_MODEL`: the model name
- `AI_KEY`: the API key (not needed for local AI apps)

For several AIs, use `AI_1_API`, `AI_2_API` and so on. They are tried in that order. `AI_MONTHLY_TOKEN_BUDGET` limits what each person can use per month. For podcast transcripts, set `AI_TRANSCRIBE_URL`.

### Should I turn on browser rendering for JavaScript-heavy sites?

Only if your users need it. Some websites only show their content after running scripts in the browser. With `BROWSER_RENDERING=true`, RSSListener can open such pages in a real (headless) browser.

It helps with "watch this page" cases: prices, stock, job boards, and sites built only with JavaScript. It adds little for normal reading, because most sites publish feeds.

It costs a lot more than a normal check: it uses much more memory and CPU, it is slower, and some sites block automated browsers. That is why it is off by default, and users choose it per page.

RSSListener tries a cheaper step first. Many JavaScript sites still put their content in the page as hidden data for search engines (JSON-LD, or Next.js page data). RSSListener reads that data, and only starts the browser when it is not enough. This also works when browser rendering is off.

### How do I let people send newsletters to RSSListener?

Set `INBOUND_DOMAIN` to a domain you control, and point the domain's MX record at the RSSListener server. RSSListener receives email on the port in `SMTP_INBOUND_PORT`.

### How do I stop strangers from creating accounts?

The first account is always allowed and becomes the admin. After that, set `REGISTRATION=closed`.

### Someone asked me to remove content. What do I do?

As admin, go to Settings → Server → Blocked sites, and add the website or address. Its subscriptions stop updating for everyone, and its stored articles are deleted.

### How much does a server need?

Not much to start. RSSListener runs as one program with one database file (SQLite), so a small virtual server is a good start for personal use or a small team. Browser rendering and AI running on the same machine need much more memory.

RSSListener checks each website only once, however many people follow it, and waits longer between checks for quiet sites.
