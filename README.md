# cloudflare-dyndns2

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/skauk/cloudflare-dyndns2)

cloudflare-dyndns2 is a [dyndns2](https://help.dyn.com/remote-access-api/perform-update/) API compatible server you can use in Cloudflare workers to update A/AAAA records with generic dyndns2 clients like [ddclient](https://github.com/ddclient/ddclient), [python-dyndnsc](https://github.com/infothrill/python-dyndnsc) and many others (like your consumer router, potentially).

## Setup
You need a Cloudflare account (free plan is fine) with a domain configured and an [API token](https://dash.cloudflare.com/profile/api-tokens) created:
* **CF_API_TOKEN**: With _Zone_ / _Zone_ / _Read_ and _Zone_ / _DNS_ / _Edit_ permissions, scoped to the domain(s) you want to update. [Create this token](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%5D&accountId=%2A&zoneId=all&name=cloudflare-dyndns2) (then narrow _Zone Resources_ to the domain(s) you want to update before creating it)

### Option 1: Deploy to Cloudflare button
Click the button above. Cloudflare will clone the repo into your account, prompt for the secrets below and deploy it. Afterwards, edit the `USERS` variable (the usernames) under the Worker's _Settings > Variables and Secrets_ (or in `wrangler.toml` of your cloned repo). Each user needs a secret named `SECRET_<UPPERCASE USERNAME>` (the default user `me` uses `SECRET_ME`).

### Option 2: Wrangler
```bash
npm install
# Edit the USERS variable in wrangler.toml to match your desired username(s)
npx wrangler login
# A password per username (from USERS variable in wrangler.toml)
npx wrangler secret put SECRET_<uppercase username>
# The Cloudflare API token you created
npx wrangler secret put CF_API_TOKEN
npm run deploy
```
For local development, copy `.dev.vars.example` to `.dev.vars`, fill it in and run `npm run dev`.

You now need to create the A/AAAA records you want to update with your desired settings via the Cloudflare UI (or API). cloudflare-dyndns2 will only update existing records and won't create new ones.

## Client configuration

There are two routes that currently do the same thing, `/nic/update` and `/v3/update`. For details, please see: https://help.dyn.com/remote-access-api/perform-update

Currently, only the parameters `hostname` and `myip` are supported (in addition to a `json` parameter that makes the API return JSON instead of dyndns2 compatible responses).
Multiple hostnames, as well as IPv4 and IPv6 are supported (separated by comma). If multiple IPs of the same type are provided, only the first one is used.

Update URLs:
* `https://<worker-fqdn>/v3/update?hostname=<your-fqdn1>,<your-fqdn2>&myip=<ipv4>,<ipv6>`
* `https://<worker-fqdn>/nic/update?hostname=<your-fqdn1>,<your-fqdn2>&myip=<ipv4>,<ipv6>`

A ddclient config for IPv6 might look something like:
```conf
protocol=dyndns2
usev6=if, if=eth0
ssl=yes
server=<worker-fqdn>
login=<BASIC_USER>
password='<BASIC_PASS>'
<your-fqdn>
```
