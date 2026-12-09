# Wedding Photo Album

A small Cloudflare site where wedding guests upload the snapshots they took on their phones.
Each guest gets a personal link, so there are no accounts or passwords for them, and every photo
is labeled with who shared it.

Live at **https://wedding.corndellfamily.com** (its own subdomain, separate from the family site).

## How it works

| Page | Who | What |
|---|---|---|
| `/u/<token>` | Guest | Personal upload page. Photos are resized on the phone (max 4000 px, JPEG) and uploaded with a thumbnail. |
| `/gallery?t=<token>` | Guest | Shared album of **approved** photos, with download buttons. |
| `/admin` | You | Import the guest spreadsheet, text/email invites, approve photos, download ZIPs. |

- **Storage:** Cloudflare R2 bucket `wedding-photos` (`full/…` and `thumb/…`)
- **Database:** Cloudflare D1 `wedding-album` (`guests`, `photos`)
- **Admin password:** Worker secret `ADMIN_KEY`
- Everything is marked `noindex`, so search engines won't list it.

## Setup (one time)

```bash
npm install
npx wrangler login
npx wrangler r2 bucket create wedding-photos
npx wrangler d1 create wedding-album        # copy the database_id into wrangler.toml
npm run db:init
npm run deploy
npx wrangler secret put ADMIN_KEY           # choose the admin password
```

Edit `COUPLE_NAMES` in `wrangler.toml` before deploying (e.g. `"Ben & Sarah"`).

## Local testing

```bash
echo ADMIN_KEY=testpass > .dev.vars
npm run db:init:local
npm run dev        # http://localhost:8787/admin
```

## Guest spreadsheet

Use `Wedding Guest List.xlsx`. Fill in Name plus an Email and/or Mobile Number. The importer finds the
header row automatically, skips the example row, and skips guests who are already on the list, so you
can import again whenever you add more names.
