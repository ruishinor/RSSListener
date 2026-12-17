# Run RSSListener for free on Oracle Cloud

This guide puts RSSListener on a free Oracle Cloud server. It runs day and night, checks
your feeds on schedule, and is reachable at a secure `https://` address from your phone or computer.

**What it costs:** nothing, as long as you stay inside Oracle's "Always Free" limits. This guide
stays inside them.

**Time needed:** about 30 minutes, most of it waiting.

**What you need:**
- An Oracle Cloud account. Signing up asks for a payment card to check who you are.
  Always Free resources are not charged.
- Access to the RSSListener repository on GitHub.
- A computer with a terminal (macOS, Linux, or Windows with PowerShell).

> Oracle changes its website from time to time, so button names may differ a little from this guide.

---

## Step 1. Create an Oracle Cloud account

1. Go to **cloud.oracle.com** and choose **Sign up**.
2. Choose your **home region** carefully, because you can't change it later. Free servers only run
   in the home region. Pick one near you.

> **Keep your free server from being stopped:** Oracle can take back free servers that it thinks
> are unused (very low CPU, network and memory use over 7 days). RSSListener is light, so this can
> happen. To prevent it, upgrade your account to **Pay As You Go** (Billing → Upgrade). You still
> pay nothing while you only use Always Free resources. To be safe, also set a budget alert of
> 1 (Billing → Budgets).

## Step 2. Create the server

In the Oracle Cloud menu, open **Compute → Instances → Create instance**.

| Setting | Choose |
|---|---|
| Name | `rsslistener` |
| Image | **Canonical Ubuntu 24.04** (choose "Change image"). Not "Minimal". |
| Shape | **Ampere → VM.Standard.A1.Flex** with **2 OCPUs and 12 GB memory** (free up to 4 OCPUs and 24 GB in total) |
| Networking | Create a new virtual cloud network with a **public subnet**, and keep **Assign a public IPv4 address** on |
| SSH keys | **Generate a key pair** and **download the private key**. Or upload your own public key. |
| Boot volume | Keep the default size (free up to 200 GB in total) |

Choose **Create**. When the server is running, write down its **Public IP address**.

> **"Out of capacity"?** Free Ampere servers are popular. Try another *Availability domain*
> in the same form, or try again later. Another option is the **VM.Standard.E2.1.Micro** shape,
> which is also free. It has only 1 GB of memory, which is enough for RSSListener but not for the
> `--browser` option below.

## Step 3. Open the web ports in Oracle's network settings

Oracle blocks all incoming traffic except SSH until you allow it.

1. Open your instance, then the **Subnet** link (under *Primary VNIC*).
2. Open **Security Lists → Default Security List → Add Ingress Rules**.
3. Add one rule:
   - **Source CIDR:** `0.0.0.0/0`
   - **IP Protocol:** TCP
   - **Destination Port Range:** `80,443`
4. Optional: add the same rule with **IP Protocol: UDP** and port `443` (faster HTTP/3).
5. Only if you want newsletters by email (see below): add another TCP rule for port `25`.

The setup script opens the same ports in the server's own firewall, so this is the only place you
need to do it by hand.

## Step 4. Connect to the server

On your computer, in a terminal (use the key file you downloaded and the public IP address):

```bash
chmod 600 ~/Downloads/ssh-key-*.key          # macOS/Linux only, once
ssh -i ~/Downloads/ssh-key-*.key ubuntu@YOUR.PUBLIC.IP
```

Type `yes` if it asks whether you trust the host. Run all the remaining commands **on the server**.

## Step 5. Get the code

The repository is private, so the server needs its own read-only key for it.

```bash
ssh-keygen -t ed25519 -N "" -f ~/.ssh/rsslistener -C rsslistener-server
cat ~/.ssh/rsslistener.pub
```

Copy the line it prints. On GitHub, open the repository → **Settings → Deploy keys → Add deploy key**.
Paste the line, call it `Oracle server`, and leave **Allow write access** off.

Then, back on the server:

```bash
cat >> ~/.ssh/config <<'EOF'
Host github-rsslistener
  HostName github.com
  User git
  IdentityFile ~/.ssh/rsslistener
  IdentitiesOnly yes
EOF
git clone github-rsslistener:ruishinor/RSSListener.git
cd RSSListener
```

Type `yes` if it asks whether you trust github.com.

## Step 6. Run the setup

```bash
sudo ./deploy/oracle/setup.sh --admin you@example.com
```

This installs Docker, opens the firewall, creates your settings, builds and starts RSSListener,
turns on daily backups, gets an HTTPS certificate and creates your admin account. The first time
it takes about 5–10 minutes.

At the end it shows your address and a **password**. Write the password down, because it isn't
shown again. Change it after you sign in.

**No domain needed:** without `--domain`, the address is like `https://203-0-113-7.sslip.io`.
This is a free name that always points to your server's IP address.

Done! Open the address in your browser. On a phone, use **Add to Home Screen** to install it like an app.

---

## Optional extras

Run the setup again at any time to change something. Your data and settings are kept.

### Use your own domain

1. At your domain provider, add an **A record**, for example `rss.example.com` → your server's
   public IP address.
2. Wait a few minutes, then run:
   ```bash
   sudo ./deploy/oracle/setup.sh --domain rss.example.com
   ```

### Receive newsletters by email

This needs your own domain and port 25 open (step 3).

1. Add an **MX record** for a mail domain, for example `in.example.com` → `rss.example.com`
   (priority 10).
2. Run:
   ```bash
   sudo ./deploy/oracle/setup.sh --email-domain in.example.com
   ```
3. In RSSListener, open **Settings** to find your personal newsletter address.

### Send email summaries and alerts

Oracle blocks *outgoing* mail on port 25, so use an email service that offers SMTP on port 465 or 587.
Most email services do, and many have a free plan. Put its details in `.env`:

```bash
nano .env      # add a line like: SMTP_URL=smtps://user:password@smtp.example.com:465
deploy/oracle/rsslistener start
```

Without this, summaries are saved as files on the server instead of being sent.

### Read sites that need JavaScript

Some websites only show their content after JavaScript runs. RSSListener first tries to read the
data such pages contain. When that's not enough, it can open them in a hidden browser:

```bash
sudo ./deploy/oracle/setup.sh --browser
```

This needs at least 2 GB of memory (the Ampere server is fine).

### Add AI

Add the AI settings from `.env.example` (any provider works, for example Claude) to `.env`, then run
`deploy/oracle/rsslistener start`.

---

## Everyday commands

Log out and back in once after setup. After that, run these from the `RSSListener` folder without `sudo`:

| Command | What it does |
|---|---|
| `deploy/oracle/rsslistener status` | Is it running and healthy? |
| `deploy/oracle/rsslistener logs` | Watch the app log (`logs caddy` for HTTPS) |
| `deploy/oracle/rsslistener update` | Get the newest version, back up, rebuild and restart |
| `deploy/oracle/rsslistener start` | Start, or apply changes you made in `.env` |
| `deploy/oracle/rsslistener stop` | Stop everything |
| `deploy/oracle/rsslistener add-user their@email` | Make an account for someone (sign-up is closed) |
| `deploy/oracle/rsslistener admin their@email` | Make an admin account |
| `deploy/oracle/rsslistener backup` | Make a backup now |
| `deploy/oracle/rsslistener restore FILE` | Put a backup back (replaces all data) |

RSSListener starts by itself when the server restarts.

## Backups

- A backup is made **every night** (around 03:30 server time), and before every update and restore.
- The newest **14** are kept in `~/rsslistener-backups`, together with your settings (`env`)
  and keys. The keys are needed to restore, so keep them with the backups.
- These copies are on the same server. Now and then, copy one to your own computer:
  ```bash
  scp -i ~/Downloads/ssh-key-*.key -r ubuntu@YOUR.PUBLIC.IP:rsslistener-backups .
  ```
- For extra safety, Oracle can also back up the whole disk on a schedule: open the instance's
  **Boot volume → Backup policies** and choose **Bronze**. A few disk backups are free.

## If something goes wrong

| Problem | What to do |
|---|---|
| The address doesn't open, or shows a certificate warning | Check step 3 (ports 80 and 443), wait a minute, then run `deploy/oracle/rsslistener logs caddy` |
| `permission denied` when running a command | Log out and back in once, or put `sudo` in front |
| "Out of capacity" when creating the server | See step 2 |
| The setup stopped halfway | Fix the problem it shows and run the same command again. It's safe to repeat. |
| You lost the admin password | `deploy/oracle/rsslistener admin another@email` creates a new admin account |

## What is installed

- **Docker**, which runs RSSListener and **Caddy** in containers. Caddy provides HTTPS and renews
  the certificate by itself.
- **Settings** in `RSSListener/.env`. This file is private: never share it or commit it.
- **Data** in a Docker volume called `rsslistener_rsslistener-data`.
- A **daily backup timer** called `rsslistener-backup.timer`.
