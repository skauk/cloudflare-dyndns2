# cloudflare-dyndns2

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/skauk/cloudflare-dyndns2)

cloudflare-dyndns2 is a [dyndns2](https://help.dyn.com/remote-access-api/perform-update/) API compatible server you can use in Cloudflare workers to update A/AAAA records with generic dyndns2 clients like [ddclient](https://github.com/ddclient/ddclient), [python-dyndnsc](https://github.com/infothrill/python-dyndnsc) and many others (like your consumer router, potentially).

## Setup
You need a Cloudflare account (free plan is fine) with a domain configured and an [API token](https://dash.cloudflare.com/profile/api-tokens) created:
* **CF_API_TOKEN** (optional, see [below](#using-a-cloudflare-api-token-as-the-password)): With _Zone_ / _Zone_ / _Read_ and _Zone_ / _DNS_ / _Edit_ permissions, scoped to the domain(s) you want to update. [Create this token](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%5D&accountId=%2A&zoneId=all&name=cloudflare-dyndns2) (then narrow _Zone Resources_ to the domain(s) you want to update before creating it)

### Option 1: Deploy to Cloudflare button
Click the button above. Cloudflare will clone the repo into your account and deploy it. The form asks for `USERNAME`, `PASSWORD` and `CF_API_TOKEN`. Your dyndns2 client logs in with that username and password.

### Option 2: Wrangler
```bash
npm install
# Edit the USERNAME variable in wrangler.toml
npx wrangler login
# The password your dyndns2 client logs in with (skip both secrets to use a Cloudflare API token as the password, see below)
npx wrangler secret put PASSWORD
# The Cloudflare API token you created
npx wrangler secret put CF_API_TOKEN
npm run deploy
```
For local development, copy `.dev.vars.example` to `.dev.vars`, fill it in and run `npm run dev`.

### Using a Cloudflare API token as the password
If `CF_API_TOKEN` is not set (or empty), no `USERNAME` or `PASSWORD` is needed at all: your dyndns2 client logs in with **any username** and a **Cloudflare API token as its password** (with the permissions above). The Worker passes that token on to the Cloudflare API, which rejects it if it is not valid, and the Worker answers with a 401. This way the Worker holds no secret, and anyone with the URL can only change what their own token allows. Note that:
* Requests of everybody who knows your Worker URL count against your Cloudflare account's Workers quota.
* The token is stored in your client (router, ddclient, ...) as its password, so anyone who gets hold of the client configuration or the update URL gets a token that can edit DNS records. Keep the token scoped to the domain(s) you update.
* If `CF_API_TOKEN` is set, it is always used for the Cloudflare API, and the client has to log in with `USERNAME` and `PASSWORD`.

cloudflare-dyndns2 updates existing A/AAAA records and creates them when they are missing (automatic TTL, not proxied). Adjust the TTL or proxy setting of a record afterwards in the Cloudflare UI, updates only change its IP (and its comment). Every record that is created or changed gets the comment `Updated by cloudflare-dyndns2 at <UTC time>`, replacing any existing comment. Records that are already up to date are left untouched.

## Client configuration

Any path (except `/`, which redirects to this repository) is treated as an update request. Dyndns2 clients use `/nic/update` or `/v3/update`, both are documented below. For details, please see: https://help.dyn.com/remote-access-api/perform-update

The first label of a hostname is the record and the rest is the zone, e.g. `ddns.example.co.uk` is the record `ddns` in the zone `example.co.uk`. Records at the apex of a zone (`example.co.uk` itself) can therefore not be updated.

Currently, only the parameters `hostname` and `myip` are supported (in addition to a `json` parameter that makes the API return JSON instead of dyndns2 compatible responses).
Multiple hostnames, as well as IPv4 and IPv6 are supported (separated by comma). If multiple IPs of the same type are provided, only the first one is used (as in the dyndns2 spec, round robins are not supported). Up to 20 hostnames can be updated per request, more are answered with `numhost`.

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